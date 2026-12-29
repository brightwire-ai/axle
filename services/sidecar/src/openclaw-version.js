// Observed gateway OpenClaw runtime version vs chart declaration (brightwire-ai/axle#2583).
//
// The spoke chart's `.Chart.AppVersion` (AXLE_CHART_OPENCLAW_VERSION / legacy AXLE_OPENCLAW_VERSION)
// is only a chart-time declaration. An image-only pin update or rollback changes the gateway's
// installed OpenClaw package without changing the chart. This module observes the live running
// gateway (WebSocket RPC `hello-ok` server.version, else the pod-ephemeral boot-sync package stamp
// written by the gateway container on startup) and NEVER silently substitutes the chart declaration
// when the observed version cannot be determined.

import { promises as fs, constants as fsConstants } from 'node:fs';

export const UNKNOWN_OPENCLAW_VERSION = 'unknown';
export const DEFAULT_SUPPORTED_OPENCLAW_RANGE = '>=2026.9.5 <2027.0.0';
// OpenClaw 2026.9.5 restarts on SIGUSR1. From 2026.9.6 the restart listener is
// SIGUSR2, and SIGUSR1 starts the Node inspector. An unknown or unsupported
// observed version returns null so the restart handler can refuse to guess.
export const OPENCLAW_SIGUSR2_RESTART_SINCE = '2026.9.6';

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const EMBEDDED_SEMVER_RE =
  /(?:^|[\svV])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:$|[\s(])/;
const STAMP_MAX_BYTES = 8192;

/**
 * Normalize an observed OpenClaw version string (e.g. "2026.10.35", "v2026.9.5",
 * "OpenClaw 2026.10.35 (eff307f)") into a clean version token, or null when missing/invalid.
 * Rejects placeholders such as "unknown" or "dev" so callers never treat them as observed releases.
 */
export function normalizeOpenclawVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (/[\0\r\n]/.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'unknown' || lower === 'dev' || lower === 'null' || lower === 'undefined') {
    return null;
  }
  const stripped = trimmed.replace(/^v(?=\d)/i, '');
  if (SEMVER_RE.test(stripped)) return stripped;
  const embedded = EMBEDDED_SEMVER_RE.exec(trimmed);
  if (embedded && SEMVER_RE.test(embedded[1])) return embedded[1];
  return null;
}

/** Parse a normalized `MAJOR.MINOR.PATCH[-prerelease][+build]` string. */
export function parseSemver(version) {
  const norm = normalizeOpenclawVersion(version);
  if (!norm) return null;
  const m = SEMVER_RE.exec(norm);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** Standard semver ordering (-1, 0, 1). */
export function compareSemver(a, b) {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa || !pb) throw new TypeError('compareSemver requires valid semver values');
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const ai = pa.pre[i];
    const bi = pb.pre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function parseComparator(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token.trim());
  if (!m) return null;
  const op = m[1] || '=';
  const target = parseSemver(m[2]);
  if (!target) return null;
  return { op, target };
}

function matchesComparator(ver, { op, target }) {
  const cmp = compareSemver(ver, target);
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  if (op === '=') return cmp === 0;
  if (op === '~') {
    const upper = { major: target.major, minor: target.minor + 1, patch: 0, pre: [] };
    return cmp >= 0 && compareSemver(ver, upper) < 0;
  }
  if (op === '^') {
    const upper =
      target.major > 0
        ? { major: target.major + 1, minor: 0, patch: 0, pre: [] }
        : target.minor > 0
          ? { major: 0, minor: target.minor + 1, patch: 0, pre: [] }
          : { major: 0, minor: 0, patch: target.patch + 1, pre: [] };
    return cmp >= 0 && compareSemver(ver, upper) < 0;
  }
  return false;
}

function sameTuple(a, b) {
  return a.major === b.major && a.minor === b.minor && a.patch === b.patch;
}

function parseSemverRange(range) {
  if (typeof range !== 'string' || !range.trim()) return null;
  const rawClauses = range.split('||');
  const parsedClauses = [];
  for (const rawClause of rawClauses) {
    const trimmed = rawClause.trim();
    if (!trimmed) return null;
    const tokens = trimmed.split(/\s+/);
    const comps = [];
    for (const tok of tokens) {
      const comp = parseComparator(tok);
      if (!comp) return null;
      comps.push(comp);
    }
    parsedClauses.push(comps);
  }
  return parsedClauses.length > 0 ? parsedClauses : null;
}

/**
 * Evaluate a Node-style semver range (space-separated AND comparators, `||`-separated OR clauses).
 * Always fails closed (false) on unknown, empty, or malformed version or range (including any
 * malformed clause in an OR range). Follows standard semver prerelease matching: a prerelease
 * version only satisfies a clause if every comparator matches AND at least one comparator in that
 * clause specifies a prerelease tag on the same [major, minor, patch] tuple.
 */
export function satisfiesOpenclawRange(version, range = DEFAULT_SUPPORTED_OPENCLAW_RANGE) {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const clauses = parseSemverRange(range);
  if (!clauses) return false;
  for (const comps of clauses) {
    if (!comps.every((comp) => matchesComparator(parsed, comp))) continue;
    if (parsed.pre.length > 0) {
      const allowsPreTuple = comps.some(
        ({ target }) => target.pre.length > 0 && sameTuple(parsed, target),
      );
      if (!allowsPreTuple) continue;
    }
    return true;
  }
  return false;
}

/**
 * Judge runtime support strictly from `observedVersion`, never from `chartVersion`.
 */
export function evaluateOpenclawRuntimeSupport({
  observedVersion,
  chartVersion = '',
  supportedRange = DEFAULT_SUPPORTED_OPENCLAW_RANGE,
} = {}) {
  const normObserved = normalizeOpenclawVersion(observedVersion);
  const chart =
    typeof chartVersion === 'string' && chartVersion.trim() ? chartVersion.trim() : null;
  const range =
    typeof supportedRange === 'string' && supportedRange.trim()
      ? supportedRange.trim()
      : DEFAULT_SUPPORTED_OPENCLAW_RANGE;
  const chartSuffix = chart ? ` (chart declares ${chart})` : '';
  if (!normObserved) {
    return {
      observedVersion: UNKNOWN_OPENCLAW_VERSION,
      chartVersion: chart,
      supportedRange: range,
      supported: false,
      reason: `observed OpenClaw runtime version is unknown${chartSuffix}`,
    };
  }
  const supported = satisfiesOpenclawRange(normObserved, range);
  return {
    observedVersion: normObserved,
    chartVersion: chart,
    supportedRange: range,
    supported,
    reason: supported
      ? null
      : `observed OpenClaw runtime ${normObserved} is outside supported range ${range}${chartSuffix}`,
  };
}

function cmdlineMatchesGateway(raw) {
  const argv = String(raw || '')
    .split('\0')
    .filter(Boolean);
  if (argv.length === 0) return false;
  const exe = argv[0].split('/').pop() || '';
  if (exe === 'tini') {
    return argv.slice(1).some((arg) => /(?:^|\/)openclaw(?:-gateway)?$/.test(arg));
  }
  if (/^openclaw(?:-gateway)?$/.test(exe)) return true;
  if (exe === 'node') {
    return argv.slice(1).some((arg) => /(?:^|\/)openclaw(?:[./-]|$)/.test(arg));
  }
  return false;
}

async function procPidMatchesGateway(procRoot, pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    const cmdline = await fs.readFile(`${procRoot}/${pid}/cmdline`, 'utf8');
    return cmdlineMatchesGateway(cmdline);
  } catch {
    return false;
  }
}

async function procHasEntries(procRoot) {
  try {
    const entries = await fs.readdir(procRoot);
    return entries.some((e) => /^\d+$/.test(e));
  } catch {
    return false;
  }
}

async function readRegularFileNoFollow(filePath, maxBytes) {
  let fh;
  try {
    fh = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total <= 0 || total > maxBytes) return null;
    return buf.subarray(0, total).toString('utf8');
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Read and verify the pod-ephemeral gateway package version stamp (`/axle/boot-sync/gateway-version.json`).
 * Opens with `O_NOFOLLOW` + `fstat` (avoiding symlink TOCTOU), refuses oversized/malformed files and
 * invalid versions, and when the shared PID namespace is visible requires a valid gateway wrapper PID
 * (not PID 1 or the sidecar itself) whose `/proc/<pid>/cmdline` still matches the gateway runtime.
 */
export async function readGatewayVersionStamp(
  filePath,
  { procRoot = '/proc', gatewayPid = null } = {},
) {
  if (!filePath) return null;
  const raw = await readRegularFileNoFollow(filePath, STAMP_MAX_BYTES);
  if (!raw) return null;
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const version = normalizeOpenclawVersion(doc.version);
  if (!version) return null;

  // When shared PID namespace is active (we saw a gateway PID or an explicit non-default procRoot
  // fixture has PID directories), require a live gateway wrapper PID matching tini/openclaw/node so
  // a stale stamp left by a previous container start or a reused PID cannot pass.
  const sharedProcVisible =
    gatewayPid !== null || (procRoot !== '/proc' && (await procHasEntries(procRoot)));
  if (sharedProcVisible) {
    if (!Number.isInteger(doc.pid) || !(await procPidMatchesGateway(procRoot, doc.pid))) {
      return null;
    }
  }
  return {
    version,
    source: 'gateway-package',
    packagePath: typeof doc.packagePath === 'string' ? doc.packagePath : null,
    pid: Number.isInteger(doc.pid) && doc.pid > 0 ? doc.pid : null,
    recordedAt: typeof doc.recordedAt === 'string' ? doc.recordedAt : null,
  };
}

/**
 * Observe the running gateway container's OpenClaw version without ever falling back to the chart
 * declaration.
 *
 * Precedence:
 *   1. If gateway health is 'down', return 'unknown' immediately (prevents stale startup/crash stamps).
 *   2. Live gateway WebSocket RPC (`hello-ok` `server.version`, else `status`).
 *   3. Verified pod-ephemeral `/axle/boot-sync/gateway-version.json` written from `package.json` on
 *      gateway container startup (checked for symlink safety and live wrapper PID).
 *   4. Explicit `'unknown'` (NEVER substitutes `chartVersion`).
 */
export async function observeOpenclawVersion({
  gateway = null,
  health = null,
  versionFile = '',
  chartVersion = '',
  supportedRange = DEFAULT_SUPPORTED_OPENCLAW_RANGE,
  procRoot = '/proc',
} = {}) {
  const chart =
    typeof chartVersion === 'string' && chartVersion.trim() ? chartVersion.trim() : null;
  const range =
    typeof supportedRange === 'string' && supportedRange.trim()
      ? supportedRange.trim()
      : DEFAULT_SUPPORTED_OPENCLAW_RANGE;

  let gwHealth = health?.health ?? null;
  if (!gwHealth && typeof gateway?.health === 'function') {
    try {
      gwHealth = (await gateway.health())?.health ?? null;
    } catch {
      gwHealth = 'down';
    }
  }

  if (gwHealth === 'down') {
    const chartSuffix = chart ? `; chart declares ${chart}` : '';
    return {
      observedVersion: UNKNOWN_OPENCLAW_VERSION,
      chartVersion: chart,
      source: 'unknown',
      supportedRange: range,
      supported: false,
      reason: `observed OpenClaw runtime version is unknown (gateway health is down${chartSuffix})`,
    };
  }

  let observedVersion = null;
  let source = 'unknown';

  if (gateway?.rpc?.enabled && typeof gateway.rpc.serverInfo === 'function') {
    try {
      const info = await gateway.rpc.serverInfo();
      const v = normalizeOpenclawVersion(info?.version);
      if (v) {
        observedVersion = v;
        source = info.source || 'gateway-rpc';
      }
    } catch {
      /* fall through to verified gateway package stamp */
    }
  }

  if (!observedVersion && versionFile) {
    const gwPid =
      typeof gateway?.findPid === 'function' ? await gateway.findPid().catch(() => null) : null;
    const stamp = await readGatewayVersionStamp(versionFile, {
      procRoot: gateway?.procRoot || procRoot,
      gatewayPid: gwPid,
    });
    if (stamp?.version) {
      observedVersion = stamp.version;
      source = stamp.source;
    }
  }

  const evaluated = evaluateOpenclawRuntimeSupport({
    observedVersion,
    chartVersion: chart,
    supportedRange: range,
  });
  return {
    ...evaluated,
    source: evaluated.observedVersion === UNKNOWN_OPENCLAW_VERSION ? 'unknown' : source,
  };
}

/** Restart signal for an observed OpenClaw version. Unknown or unsupported versions return null. */
export function restartSignalForOpenclawVersion(
  version,
  supportedRange = DEFAULT_SUPPORTED_OPENCLAW_RANGE,
) {
  const norm = normalizeOpenclawVersion(version);
  if (!norm || !satisfiesOpenclawRange(norm, supportedRange)) return null;
  if (compareSemver(norm, OPENCLAW_SIGUSR2_RESTART_SINCE) < 0) return 'SIGUSR1';
  return 'SIGUSR2';
}
