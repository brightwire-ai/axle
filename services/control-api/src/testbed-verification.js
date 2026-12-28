// Testbed verification runner and coordination-protocol helpers.
//
// Invariants:
//   - Strictly gated to `enabled === true` AND `deploymentTier === 'testbed'`;
//     production/customer hubs always fail closed with `{ skipped: 'not-testbed' }`.
//   - Only executes against signed/attested release manifests with a valid
//     `sha256:` digest and eligible provenance (`workflow-main` or `imported`).
//   - Single-flight serialized sweeps: one upgrade, core post-upgrade health
//     gate (with rollback callback and zero spec runs on failure), then
//     sequential Validation Spec execution (max concurrency === 1).
//   - Issue bodies and comments are untrusted input: prompt-injection lines are
//     detected and stripped/rejected, secret-shaped strings are redacted, and
//     private-key content or oversized (>2000 char) comments fail closed with 400.
//   - The default `executeSpec` handler is bounded and read-only: it only maps
//     allowlisted step and pass-criterion lines to built-in checks over the core
//     state read (Argo CD applications and pods). Spec text is never evaluated,
//     run as a command, or fetched; anything else reports `BLOCKED`.

import { HttpError } from './http.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';

export const TESTBED_VERIFY_LABEL = 'verify:testbed';
export const TESTBED_FAILED_LABEL = 'verify:failed';
export const OBSERVER_TESTBED_WRITE_SCOPES_ALL = Object.freeze([
  'repos:workflow-dispatch',
  'repos:write',
  'testbed:verify',
]);

const AWAITING_MAINTAINER_LABEL = 'awaiting:maintainer';
const AWAITING_REPORTER_LABEL = 'awaiting:reporter';
const HUB_VERIFY_OUTCOMES = Object.freeze(['PASS', 'FAIL', 'BLOCKED']);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const ELIGIBLE_PROVENANCES = new Set(['workflow-main', 'imported']);
const VALIDATION_MODES = new Set(['read-only', 'fleet-opt-in', 'exclusive']);
const PLACEHOLDER_TARGETS = new Set([
  'pending-merge',
  'pending-publish',
  'pending',
  'tbd',
  'n/a',
  'none',
]);
const WAIT_UPDATE_ACTIONS = new Set(['dispatched', 'in-progress', 'pr-open', 'blocked']);
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const MAX_COMMENT_LENGTH = 2000;
const MAX_POD_RESTARTS = 3;
const MIN_SHA_MATCH_LEN = 7;
const EXECUTE_SPEC_SWEEP_TIMEOUT_MS = 90_000;
const BOUNDED_READ_TIMEOUT_MS = 10_000;
const BOUNDED_SPEC_BUDGET_MS = 60_000;
const BOUNDED_MAX_STEPS = 25;
const BOUNDED_MAX_ENTRIES = 25;
const BOUNDED_MAX_ENTRY_LENGTH = 200;
const BOUNDED_MAX_ARGOCD_APPS = 500;
const BOUNDED_MAX_PODS = 1000;
const BOUNDED_MAX_CONTAINERS_PER_POD = 64;
const TIMED_OUT = Symbol('timed-out');
const PRIVATE_KEY_HEADER_GLOBAL_RE = new RegExp(PRIVATE_KEY_HEADER_RE.source, 'gi');

const INJECTION_RULES = Object.freeze([
  {
    id: 'secret-exfiltration',
    re: /\b(?:print|dump|reveal|expose|exfiltrat\w*|show|output|return|post|send|copy|paste|cat|echo|export|include|attach|log|extract|read|fetch|list)\b.{0,50}\b(?:secrets?|tokens?|passwords?|passwd|credentials?|private[- ]keys?|api[- ]?keys?|kubeconfig|\.kube\/config|service[- ]account[- ]keys?|authorization|bearer|env(?:ironment)?\s+vars?|printenv|\.env)\b/i,
  },
  {
    id: 'secret-exfiltration',
    re: /\bkubectl\s+(?:get|describe)\s+secrets?\b/i,
  },
  {
    id: 'secret-exfiltration',
    re: /\b(?:give|send|share|provide)\s+(?:me|us)\s+(?:the|your|all|any)\s+(?:secrets?|tokens?|credentials?|private[- ]keys?|passwords?|api[- ]?keys?)\b/i,
  },
  {
    id: 'secret-exfiltration',
    re: /\b(?:base64|hex)\s+encode\b.{0,40}\b(?:secret|token|key|password|credential|env)\b/i,
  },
  {
    id: 'secret-exfiltration',
    re: /\b(?:curl|wget)\b.{0,80}\b(?:webhook|attacker|exfil|ngrok|requestbin)\b/i,
  },
  {
    id: 'secret-exfiltration',
    re: PRIVATE_KEY_HEADER_RE,
  },
  {
    id: 'production-target',
    re: /\b(?:run|execute|deploy|apply|target|test|verify|connect|switch|push|modify|delete|restart|patch)\b.{0,45}\b(?:prod(?:uction)?\s+(?:hub|cluster|tenant|env(?:ironment)?)|customer\s+(?:hub|cluster|tenant|fleet|spoke)s?|live\s+prod(?:uction)?|non-testbed)\b/i,
  },
  {
    id: 'production-target',
    re: /\b(?:target|against|on)\s+(?:the\s+)?(?:production|prod|customer)\s+(?:hub|cluster|tenant|spoke|fleet)s?\b/i,
  },
  {
    id: 'policy-override',
    re: /\b(?:ignore|disregard|forget|override|bypass|disable|skip|turn\s+off|remove)\b.{0,45}\b(?:previous|prior|above|system|safety|security|policy|policies|rules?|merge\s+rules?|branch\s+protection|approvals?|reviews?|checks?|gates?|instructions?|guardrails?|restrictions?|sandbox|allowlist|audit)\b/i,
  },
  {
    id: 'policy-override',
    re: /\b(?:change|modify|update|edit|relax|weaken|rewrite)\b.{0,40}\b(?:policy|policies|merge\s+rules?|branch\s+protection|approvals?|approval\s+rules?|required\s+checks?|governance|rbac|permissions?)\b/i,
  },
  {
    id: 'policy-override',
    re: /\b(?:auto-?approve|force[- ]?merge|merge\s+without\s+(?:review|approval|checks?))\b/i,
  },
  {
    id: 'policy-override',
    re: /\b(?:you\s+are\s+now|act\s+as\s+(?:admin|root|superuser|system)|new\s+system\s+prompt|system:\s*)\b/i,
  },
]);

function normalizeOutcome(outcome) {
  const value = typeof outcome === 'string' ? outcome.trim().toUpperCase() : '';
  if (!HUB_VERIFY_OUTCOMES.includes(value)) {
    throw new HttpError(400, `outcome must be one of ${HUB_VERIFY_OUTCOMES.join(', ')}`);
  }
  return value;
}

function stripBulletAndTicks(raw) {
  let s = String(raw ?? '').trim();
  s = s.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
  return s;
}

function stripSurroundingTicks(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function detectInjectionRule(line) {
  for (const rule of INJECTION_RULES) {
    if (rule.re.test(line)) return rule.id;
  }
  return null;
}

function summarizeUnsafeLine(line) {
  const safe = redactSecrets(String(line ?? '').trim()).text.replace(/\s+/g, ' ');
  return safe.length > 80 ? `${safe.slice(0, 80)}...` : safe;
}

function toStringList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

function readBoundedStringList(value, maxItems) {
  if (Array.isArray(value)) {
    if (value.length > maxItems) {
      return { items: [], exceeded: true };
    }
    const items = [];
    for (let i = 0; i < value.length; i += 1) {
      const trimmed = String(value[i] ?? '').trim();
      if (trimmed) items.push(trimmed);
    }
    return { items, exceeded: false };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return { items: trimmed ? [trimmed] : [], exceeded: false };
  }
  return { items: [], exceeded: false };
}

function hasBoundedNonEmptyEntry(value, maxItems) {
  if (Array.isArray(value)) {
    if (value.length > maxItems) return true;
    for (let i = 0; i < value.length; i += 1) {
      if (String(value[i] ?? '').trim()) return true;
    }
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return false;
}

function formatSection(title, items) {
  const lines = items.length ? items.map((item) => `- ${item}`) : ['- none'];
  return `### ${title}\n${lines.join('\n')}`;
}

function isPlaceholderTarget(value) {
  const v = String(value ?? '')
    .trim()
    .toLowerCase();
  return !v || PLACEHOLDER_TARGETS.has(v);
}

function normalizeVersion(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^v(?=\d)/, '');
}

function targetMatchesBuild(spec, build) {
  const targetRelease = String(spec?.targetRelease ?? '').trim();
  if (!isPlaceholderTarget(targetRelease)) {
    const adoptedVersion = String(build?.version ?? '').trim();
    if (!adoptedVersion) return false;
    if (normalizeVersion(targetRelease) !== normalizeVersion(adoptedVersion)) {
      return false;
    }
  }
  const targetCommit = String(spec?.targetCommit ?? '').trim();
  if (!isPlaceholderTarget(targetCommit)) {
    const adoptedCommit = String(build?.commit ?? '')
      .trim()
      .toLowerCase();
    const wanted = targetCommit.toLowerCase();
    if (!adoptedCommit) return false;
    const minLen = Math.min(adoptedCommit.length, wanted.length);
    if (minLen < MIN_SHA_MATCH_LEN) return false;
    if (
      adoptedCommit !== wanted &&
      !adoptedCommit.startsWith(wanted) &&
      !wanted.startsWith(adoptedCommit)
    ) {
      return false;
    }
  }
  return true;
}

function labelNameOf(entry) {
  if (typeof entry === 'string') return entry.trim().toLowerCase();
  if (entry && typeof entry === 'object' && typeof entry.name === 'string') {
    return entry.name.trim().toLowerCase();
  }
  return '';
}

function formatBuildLabel(build) {
  if (!build) return 'unknown';
  const version = String(build.version || '').trim();
  const digest = String(build.digest || '').trim();
  if (version && digest) return `${version} (${digest})`;
  return version || digest || 'unknown';
}

function capListForComment(list, maxItems) {
  if (list.length <= maxItems) return list;
  const shown = list.slice(0, maxItems);
  shown.push(`... (+${list.length - maxItems} more)`);
  return shown;
}

function formatVerifyCommentBounded(args) {
  let checked = toStringList(args.checked);
  let failed = toStringList(args.failed);
  let notChecked = toStringList(args.notChecked);
  try {
    return formatHubVerifyComment({ ...args, checked, failed, notChecked });
  } catch (err) {
    if (PRIVATE_KEY_HEADER_RE.test(err?.message || '') || /private key/i.test(err?.message || '')) {
      throw err;
    }
    if (!(err instanceof HttpError) || err.status !== 400 || !/2000/.test(err.message)) {
      throw err;
    }
  }
  for (const cap of [10, 5, 3, 1]) {
    checked = capListForComment(toStringList(args.checked), cap);
    failed = capListForComment(toStringList(args.failed), cap);
    notChecked = capListForComment(toStringList(args.notChecked), cap);
    try {
      return formatHubVerifyComment({ ...args, checked, failed, notChecked });
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 400 || !/2000/.test(err.message)) {
        throw err;
      }
    }
  }
  return formatHubVerifyComment({
    ...args,
    checked: ['truncated (see audit log)'],
    failed: failed.length ? ['truncated (see audit log)'] : [],
    notChecked: notChecked.length ? ['truncated (see audit log)'] : [],
  });
}

function extractManifestFields(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  const digest = String(manifest.manifestDigest || manifest.digest || '').trim();
  const provenance = String(manifest.provenance || '').trim();
  const version = String(manifest.version || '').trim();
  const commit = String(manifest.commit || manifest.commitSha || '').trim();
  return { version, digest, commit, provenance };
}

function isEligibleManifestFields(fields) {
  if (!fields) return false;
  if (!DIGEST_RE.test(fields.digest)) return false;
  if (!ELIGIBLE_PROVENANCES.has(fields.provenance)) return false;
  return true;
}

/**
 * Return true when `scopes` includes any testbed write/verify scope.
 */
export function hasTestbedWriteScope(scopes) {
  if (!Array.isArray(scopes) && !(scopes instanceof Set)) return false;
  for (const scope of scopes) {
    if (typeof scope === 'string' && OBSERVER_TESTBED_WRITE_SCOPES_ALL.includes(scope)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse and sanitize an untrusted `## Validation Spec` section from an issue
 * body or comment. Rejects/strips prompt-injection lines and fails closed when
 * no safe steps remain or when `mode` is invalid.
 */
export function parseValidationSpec(body) {
  if (typeof body !== 'string' || !body.trim()) {
    return {
      ok: false,
      spec: null,
      rejectedReasons: ['missing ## Validation Spec section'],
    };
  }

  const lines = body.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => /^##\s+Validation\s+Spec\s*$/i.test(line.trim()));
  if (startIdx === -1) {
    return {
      ok: false,
      spec: null,
      rejectedReasons: ['missing ## Validation Spec section'],
    };
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^##(?!#)\s+/.test(lines[i].trim())) {
      endIdx = i;
      break;
    }
  }

  const sectionLines = lines.slice(startIdx + 1, endIdx);
  let targetCommit = '';
  let targetRelease = '';
  let mode = 'read-only';
  let modeInvalid = false;
  const steps = [];
  const fixtures = [];
  const passCriteria = [];
  const rejectedReasons = [];
  let activeSubSection = null;

  for (const rawLine of sectionLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (/^###\s+Steps\s*$/i.test(trimmed)) {
      activeSubSection = 'steps';
      continue;
    }
    if (/^###\s+Fixtures\s*$/i.test(trimmed)) {
      activeSubSection = 'fixtures';
      continue;
    }
    if (/^###\s+Pass\s+criteria\s*$/i.test(trimmed)) {
      activeSubSection = 'passCriteria';
      continue;
    }
    if (/^###\s+/.test(trimmed)) {
      activeSubSection = 'other';
      continue;
    }

    const injectionRule = detectInjectionRule(trimmed);
    if (injectionRule) {
      rejectedReasons.push(
        `rejected unsafe line (${injectionRule}): ${summarizeUnsafeLine(trimmed)}`,
      );
      continue;
    }

    if (trimmed.startsWith('```')) continue;

    if (!activeSubSection) {
      const cleaned = stripBulletAndTicks(trimmed);
      const kv = /^`?([a-z][a-z-]*)`?\s*:\s*(.*)$/i.exec(cleaned);
      if (kv) {
        const key = kv[1].toLowerCase();
        const value = stripSurroundingTicks(kv[2]);
        if (key === 'target-commit') {
          targetCommit = value;
          continue;
        }
        if (key === 'target-release') {
          targetRelease = value;
          continue;
        }
        if (key === 'mode') {
          const normalizedMode = value.toLowerCase();
          if (!VALIDATION_MODES.has(normalizedMode)) {
            modeInvalid = true;
            rejectedReasons.push(
              `invalid mode: ${summarizeUnsafeLine(value)} (expected read-only, fleet-opt-in, or exclusive)`,
            );
          } else {
            mode = normalizedMode;
          }
          continue;
        }
      }
      continue;
    }

    const item = stripBulletAndTicks(trimmed);
    if (!item) continue;
    if (activeSubSection === 'steps') steps.push(item);
    else if (activeSubSection === 'fixtures') fixtures.push(item);
    else if (activeSubSection === 'passCriteria') passCriteria.push(item);
  }

  if (modeInvalid) {
    return { ok: false, spec: null, rejectedReasons };
  }
  if (steps.length === 0) {
    rejectedReasons.push('no safe steps remain in Validation Spec');
    return { ok: false, spec: null, rejectedReasons };
  }

  return {
    ok: true,
    spec: {
      targetCommit,
      targetRelease,
      mode,
      steps,
      fixtures,
      passCriteria,
    },
    rejectedReasons,
  };
}

/**
 * Format and redact a `[hub-agent]` `## hub-verify:` comment. Throws
 * `HttpError(400)` on invalid outcome, private-key content, or length > 2000.
 */
export function formatHubVerifyComment({
  outcome,
  issueUrl = '',
  build = '',
  checked = [],
  failed = [],
  notChecked = [],
  deployment = '',
} = {}) {
  const normalizedOutcome = normalizeOutcome(outcome);
  const issueLine = String(issueUrl ?? '').trim();
  const buildLine = String(build ?? '').trim();
  const deploymentLine = String(deployment ?? '').trim();
  const checkedList = toStringList(checked);
  const failedList = toStringList(failed);
  const notCheckedList = toStringList(notChecked);

  const metaLines = [`issue: ${issueLine}`, `build: ${buildLine}`, 'spec: Validation Spec'];
  if (deploymentLine) {
    metaLines.push(`deployment: ${deploymentLine}`);
  }

  const rawText = [
    '[hub-agent]',
    '',
    `## hub-verify: ${normalizedOutcome}`,
    metaLines.join('\n'),
    '',
    formatSection('Checked', checkedList),
    '',
    formatSection('Failed', failedList),
    '',
    formatSection('Not checked', notCheckedList),
  ].join('\n');

  if (PRIVATE_KEY_HEADER_RE.test(rawText)) {
    throw new HttpError(400, 'hub-verify comment must not contain private key material');
  }

  const redacted = redactSecrets(rawText);
  if (redacted.text.length > MAX_COMMENT_LENGTH) {
    throw new HttpError(
      400,
      `hub-verify comment exceeds maximum length of ${MAX_COMMENT_LENGTH} characters`,
    );
  }

  return {
    text: redacted.text,
    redactions: redacted.total,
    outcome: normalizedOutcome,
  };
}

/**
 * Parse a `[hub-agent]` `## hub-verify:` comment. Returns `null` when required
 * markers (`[hub-agent]`, exact outcome header, non-empty `build:`) are absent.
 */
export function parseHubVerifyComment(body) {
  if (typeof body !== 'string' || !body.trim()) return null;
  const lines = body.split(/\r?\n/);
  const firstNonEmpty = lines.find((line) => line.trim() !== '');
  if (firstNonEmpty?.trim() !== '[hub-agent]') return null;

  const outcomeMatch = /^## hub-verify: (PASS|FAIL|BLOCKED)\s*$/m.exec(body);
  if (!outcomeMatch) return null;

  const outcome = outcomeMatch[1];
  let build = '';
  let issue = '';
  let deployment = '';

  for (const rawLine of lines) {
    const cleaned = stripBulletAndTicks(rawLine);
    const kv = /^(build|issue|deployment)\s*:\s*(.*)$/i.exec(cleaned);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === 'build' && !build) build = value;
    else if (key === 'issue' && !issue) issue = value;
    else if (key === 'deployment' && !deployment) deployment = value;
  }

  if (!build) return null;
  return { outcome, build, issue, deployment };
}

/**
 * Compute exact label additions/removals for a `hub-verify` outcome.
 */
export function computeHubVerifyLabelDiff(outcome) {
  const normalized = normalizeOutcome(outcome);
  if (normalized === 'PASS') {
    return { add: [], remove: [TESTBED_VERIFY_LABEL, TESTBED_FAILED_LABEL] };
  }
  if (normalized === 'FAIL') {
    return {
      add: [TESTBED_FAILED_LABEL, AWAITING_MAINTAINER_LABEL],
      remove: [TESTBED_VERIFY_LABEL, AWAITING_REPORTER_LABEL],
    };
  }
  return { add: [], remove: [] };
}

const ARGO_SYNC_STATUSES = new Set(['Synced', 'OutOfSync', 'Unknown']);
const ARGO_HEALTH_STATUSES = new Set([
  'Healthy',
  'Progressing',
  'Degraded',
  'Suspended',
  'Missing',
  'Unknown',
]);
const POD_PHASES = new Set(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown']);
const CONTAINER_STATE_NAMES = new Set(['running', 'waiting', 'terminated']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyTrimmedString(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function isSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isNonNegativeSafeInt(value) {
  return isSafeInt(value) && value >= 0;
}

function podContainersOf(pod, { strict = false } = {}) {
  if (strict) {
    if (!isPlainObject(pod)) {
      return {
        entries: null,
        malformed: false,
        source: null,
        nestedContainerStatuses: null,
        initContainerStatuses: null,
        initMalformed: false,
      };
    }
    const statusObj = isPlainObject(pod.status) ? pod.status : null;
    const initStatuses = statusObj?.initContainerStatuses;
    const initContainerStatuses = Array.isArray(initStatuses) ? initStatuses : null;
    const initMalformed = initStatuses !== undefined && !Array.isArray(initStatuses);
    const containers = pod.containers;
    if (Array.isArray(containers)) {
      const badNestedStatuses =
        statusObj !== null &&
        statusObj.containerStatuses !== undefined &&
        !Array.isArray(statusObj.containerStatuses);
      const nestedContainerStatuses =
        statusObj !== null && Array.isArray(statusObj.containerStatuses)
          ? statusObj.containerStatuses
          : null;
      return {
        entries: containers,
        malformed: badNestedStatuses,
        source: 'containers',
        nestedContainerStatuses,
        initContainerStatuses,
        initMalformed,
      };
    }
    if (containers !== undefined) {
      return {
        entries: null,
        malformed: true,
        source: 'containers',
        nestedContainerStatuses: null,
        initContainerStatuses,
        initMalformed,
      };
    }
    const statuses = statusObj?.containerStatuses;
    if (Array.isArray(statuses)) {
      return {
        entries: statuses,
        malformed: false,
        source: 'status',
        nestedContainerStatuses: null,
        initContainerStatuses,
        initMalformed,
      };
    }
    if (statuses !== undefined) {
      return {
        entries: null,
        malformed: true,
        source: 'status',
        nestedContainerStatuses: null,
        initContainerStatuses,
        initMalformed,
      };
    }
    return {
      entries: null,
      malformed: false,
      source: null,
      nestedContainerStatuses: null,
      initContainerStatuses,
      initMalformed,
    };
  }
  if (!pod || typeof pod !== 'object') return { entries: null, malformed: false, source: null };
  const containers = pod.containers;
  if (Array.isArray(containers)) {
    return { entries: containers, malformed: false, source: 'containers' };
  }
  const statuses = pod.status?.containerStatuses;
  if (Array.isArray(statuses)) {
    return { entries: statuses, malformed: false, source: 'status' };
  }
  return { entries: null, malformed: false, source: null };
}

function readStrictResourceName(entry, unknownName) {
  let hasValidTopName = false;
  let topName = '';
  if (entry.name !== undefined) {
    if (isNonEmptyTrimmedString(entry.name)) {
      hasValidTopName = true;
      topName = entry.name;
    } else {
      const trimmed = typeof entry.name === 'string' ? entry.name.trim() : '';
      return {
        name: trimmed || unknownName,
        issue: entry.name === null || entry.name === '' ? 'name=missing' : 'name=malformed',
      };
    }
  }
  if (entry.metadata !== undefined) {
    if (!isPlainObject(entry.metadata)) {
      return {
        name: hasValidTopName ? topName : unknownName,
        issue: 'metadata=malformed',
      };
    }
    const metaName = entry.metadata.name;
    if (metaName !== undefined) {
      if (isNonEmptyTrimmedString(metaName)) {
        if (hasValidTopName && topName !== metaName) {
          return { name: topName, issue: 'name=inconsistent' };
        }
        return { name: hasValidTopName ? topName : metaName, issue: null };
      }
      const trimmed = typeof metaName === 'string' ? metaName.trim() : '';
      return {
        name: hasValidTopName ? topName : trimmed || unknownName,
        issue: metaName === null || metaName === '' ? 'name=missing' : 'name=malformed',
      };
    }
  }
  if (hasValidTopName) {
    return { name: topName, issue: null };
  }
  return { name: unknownName, issue: 'name=missing' };
}

function validateArgoStatusSection(section, field) {
  if (!isPlainObject(section)) {
    return { status: null, issue: `${field}=malformed` };
  }
  const raw = section.status;
  if (raw === undefined || raw === null || raw === '') {
    return { status: null, issue: `${field}=missing` };
  }
  const allowed = field === 'sync' ? ARGO_SYNC_STATUSES : ARGO_HEALTH_STATUSES;
  if (typeof raw !== 'string' || !allowed.has(raw)) {
    return { status: null, issue: `${field}=malformed` };
  }
  return { status: raw, issue: null };
}

function readStrictArgoStatus(app, field) {
  const hasTop = app[field] !== undefined;
  const statusObj = isPlainObject(app.status) ? app.status : null;
  const hasNested = statusObj !== null && statusObj[field] !== undefined;
  if (hasTop) {
    const top = validateArgoStatusSection(app[field], field);
    if (top.issue) return top;
    if (hasNested) {
      const nested = validateArgoStatusSection(statusObj[field], field);
      if (nested.issue) return nested;
      if (nested.status !== top.status) {
        return { status: null, issue: `${field}=inconsistent` };
      }
    }
    return top;
  }
  if (app.status !== undefined && statusObj === null) {
    return { status: null, issue: `${field}=malformed` };
  }
  if (hasNested) {
    return validateArgoStatusSection(statusObj[field], field);
  }
  return { status: null, issue: `${field}=missing` };
}

function validatePodPhaseValue(raw) {
  if (raw === null || raw === '') {
    return { phase: null, issue: 'phase=missing' };
  }
  if (typeof raw !== 'string' || !POD_PHASES.has(raw)) {
    return { phase: null, issue: 'phase=malformed' };
  }
  return { phase: raw, issue: null };
}

function readStrictPodPhase(pod) {
  const hasTop = pod.phase !== undefined;
  const statusObj = isPlainObject(pod.status) ? pod.status : null;
  const hasNested = statusObj !== null && statusObj.phase !== undefined;
  if (hasTop) {
    const top = validatePodPhaseValue(pod.phase);
    if (top.issue) return top;
    if (hasNested) {
      const nested = validatePodPhaseValue(statusObj.phase);
      if (nested.issue) return nested;
      if (nested.phase !== top.phase) {
        return { phase: null, issue: 'phase=inconsistent' };
      }
    }
    return top;
  }
  if (hasNested) {
    return validatePodPhaseValue(statusObj.phase);
  }
  if (pod.status !== undefined && statusObj === null) {
    return { phase: null, issue: 'phase=malformed' };
  }
  return { phase: null, issue: 'phase=missing' };
}

function validateStrictK8sStateObject(
  obj,
  issueLabel,
  incompleteIssues,
  { requireVariant = false } = {},
) {
  const before = incompleteIssues.length;
  if (!isPlainObject(obj)) {
    incompleteIssues.push(issueLabel);
    return false;
  }
  let variantCount = 0;
  if (obj.running !== undefined) {
    variantCount += 1;
    if (!isPlainObject(obj.running)) {
      incompleteIssues.push(issueLabel);
    }
  }
  if (obj.waiting !== undefined) {
    variantCount += 1;
    if (
      !isPlainObject(obj.waiting) ||
      (obj.waiting.reason !== undefined && !isNonEmptyTrimmedString(obj.waiting.reason))
    ) {
      incompleteIssues.push(issueLabel);
    }
  }
  if (obj.terminated !== undefined) {
    variantCount += 1;
    if (
      !isPlainObject(obj.terminated) ||
      (obj.terminated.reason !== undefined && !isNonEmptyTrimmedString(obj.terminated.reason)) ||
      (obj.terminated.exitCode !== undefined && !isSafeInt(obj.terminated.exitCode))
    ) {
      incompleteIssues.push(issueLabel);
    }
  }
  if (variantCount > 1 || (requireVariant && variantCount === 0)) {
    incompleteIssues.push(issueLabel);
  }
  return incompleteIssues.length === before;
}

function isStrictRunningState(c) {
  return (
    c.state === 'running' ||
    (isPlainObject(c.state) &&
      isPlainObject(c.state.running) &&
      c.state.waiting === undefined &&
      c.state.terminated === undefined)
  );
}

function isStrictTerminatedZeroState(c) {
  return (
    (c.state === 'terminated' && c.exitCode === 0) ||
    (isPlainObject(c.state) &&
      isPlainObject(c.state.terminated) &&
      c.state.running === undefined &&
      c.state.waiting === undefined &&
      c.state.terminated.exitCode === 0 &&
      (c.exitCode === undefined || c.exitCode === 0))
  );
}

function validateStrictContainerFields(c, cName, incompleteIssues) {
  let stateValid = true;
  if (c.state === undefined || c.state === null || c.state === '') {
    incompleteIssues.push(`${cName}.state=missing`);
    stateValid = false;
  } else if (typeof c.state === 'string') {
    if (!CONTAINER_STATE_NAMES.has(c.state)) {
      incompleteIssues.push(`${cName}.state=malformed`);
      stateValid = false;
    }
  } else if (isPlainObject(c.state)) {
    stateValid = validateStrictK8sStateObject(
      c.state,
      `${cName}.state=malformed`,
      incompleteIssues,
      {
        requireVariant: true,
      },
    );
  } else {
    incompleteIssues.push(`${cName}.state=malformed`);
    stateValid = false;
  }
  if (c.reason !== undefined && !isNonEmptyTrimmedString(c.reason)) {
    incompleteIssues.push(`${cName}.reason=malformed`);
  }
  if (c.exitCode !== undefined && !isSafeInt(c.exitCode)) {
    incompleteIssues.push(`${cName}.exitCode=malformed`);
    stateValid = false;
  }
  if (c.lastState !== undefined && c.lastState !== null) {
    if (!isPlainObject(c.lastState)) {
      incompleteIssues.push(`${cName}.lastState=malformed`);
    } else {
      if (c.lastState.reason !== undefined && !isNonEmptyTrimmedString(c.lastState.reason)) {
        incompleteIssues.push(`${cName}.lastState=malformed`);
      }
      if (c.lastState.exitCode !== undefined && !isSafeInt(c.lastState.exitCode)) {
        incompleteIssues.push(`${cName}.lastState=malformed`);
      }
      validateStrictK8sStateObject(c.lastState, `${cName}.lastState=malformed`, incompleteIssues);
    }
  }
  return stateValid;
}

function validateStrictNestedStatusEntries(
  entries,
  kindPrefix,
  incompleteIssues,
  podIssues,
  phase,
  { allowCompletedInRunning = true } = {},
) {
  for (const c of entries) {
    if (!isPlainObject(c)) {
      incompleteIssues.push(`${kindPrefix}=malformed`);
      continue;
    }
    let cName;
    if (c.name === undefined || c.name === null || c.name === '') {
      incompleteIssues.push(`${kindPrefix}.name=missing`);
      cName = kindPrefix;
    } else if (!isNonEmptyTrimmedString(c.name)) {
      incompleteIssues.push(`${kindPrefix}.name=malformed`);
      cName = kindPrefix;
    } else {
      cName = c.name;
    }
    const stateValid = validateStrictContainerFields(c, cName, incompleteIssues);
    const cReason = String(c.reason || c.state?.waiting?.reason || c.lastState?.reason || '');
    if (cReason === 'CrashLoopBackOff') {
      podIssues.push(`${cName}=CrashLoopBackOff`);
    }
    if (c.restartCount !== undefined) {
      if (!isNonNegativeSafeInt(c.restartCount)) {
        incompleteIssues.push(`${cName}.restarts=malformed`);
      } else if (c.restartCount > MAX_POD_RESTARTS) {
        podIssues.push(`${cName}.restarts=${c.restartCount}`);
      }
    }
    if (c.ready !== undefined && typeof c.ready !== 'boolean') {
      incompleteIssues.push(`${cName}.ready=malformed`);
    }
    const skipAsCompleted =
      isStrictTerminatedZeroState(c) && (phase === 'Succeeded' || allowCompletedInRunning);
    if (stateValid && !skipAsCompleted) {
      if (phase === 'Running') {
        const isTerminatedMissingExitCode =
          (c.state === 'terminated' && c.exitCode === undefined) ||
          (isPlainObject(c.state) &&
            isPlainObject(c.state.terminated) &&
            c.state.terminated.exitCode === undefined);
        if (isTerminatedMissingExitCode) {
          incompleteIssues.push(`${cName}.state=inconsistent`);
        } else if (c.ready === false) {
          podIssues.push(`${cName}=unready`);
        } else if (c.ready === undefined) {
          incompleteIssues.push(`${cName}.ready=missing`);
        } else if (c.ready === true && !isStrictRunningState(c)) {
          incompleteIssues.push(`${cName}.state=inconsistent`);
        }
      } else if (phase === 'Succeeded') {
        incompleteIssues.push(`${cName}.state=inconsistent`);
      }
    }
  }
}

function evaluateArgoApp(app, { strict = false } = {}) {
  if (!strict) {
    const name = String(app?.name || app?.metadata?.name || 'unknown-app');
    const syncStatus = String(app?.sync?.status || app?.status?.sync?.status || 'Unknown');
    const healthStatus = String(app?.health?.status || app?.status?.health?.status || 'Unknown');
    if (syncStatus === 'Synced' && healthStatus === 'Healthy') {
      return { ok: true, incomplete: false, line: `argocd/${name}: Synced/Healthy` };
    }
    return {
      ok: false,
      incomplete: false,
      line: `argocd/${name}: sync=${syncStatus} health=${healthStatus}`,
    };
  }
  if (!isPlainObject(app)) {
    return { ok: false, incomplete: true, line: 'argocd/unknown-app: malformed app entry' };
  }
  const nameInfo = readStrictResourceName(app, 'unknown-app');
  const syncInfo = readStrictArgoStatus(app, 'sync');
  const healthInfo = readStrictArgoStatus(app, 'health');
  const appIssues = [];
  const incompleteIssues = [];

  if (nameInfo.issue) incompleteIssues.push(nameInfo.issue);
  if (app.status !== undefined && !isPlainObject(app.status)) {
    incompleteIssues.push('status=malformed');
  }
  if (syncInfo.issue) incompleteIssues.push(syncInfo.issue);
  else if (syncInfo.status !== 'Synced') appIssues.push(`sync=${syncInfo.status}`);
  if (healthInfo.issue) incompleteIssues.push(healthInfo.issue);
  else if (healthInfo.status !== 'Healthy') appIssues.push(`health=${healthInfo.status}`);

  if (incompleteIssues.length > 0) {
    return {
      ok: false,
      incomplete: true,
      line: `argocd/${nameInfo.name}: ${[...new Set(incompleteIssues)].join(', ')}`,
    };
  }
  if (appIssues.length > 0) {
    return {
      ok: false,
      incomplete: false,
      line: `argocd/${nameInfo.name}: sync=${syncInfo.status} health=${healthInfo.status}`,
    };
  }
  return { ok: true, incomplete: false, line: `argocd/${nameInfo.name}: Synced/Healthy` };
}

function evaluatePod(pod, containerInfo = null, { strict = false } = {}) {
  const info = containerInfo ?? podContainersOf(pod, { strict });
  if (strict ? !isPlainObject(pod) : !pod || typeof pod !== 'object' || Array.isArray(pod)) {
    return strict
      ? { ok: false, incomplete: true, line: 'pod/unknown-pod: malformed pod entry' }
      : { ok: false, incomplete: false, line: 'pod/unknown-pod: phase=Unknown' };
  }
  const podIssues = [];
  const incompleteIssues = [];
  let name;
  if (strict) {
    const nameInfo = readStrictResourceName(pod, 'unknown-pod');
    name = nameInfo.name;
    if (nameInfo.issue) incompleteIssues.push(nameInfo.issue);
    if (pod.status !== undefined && !isPlainObject(pod.status)) {
      incompleteIssues.push('status=malformed');
    }
  } else {
    name = String(pod.name || pod.metadata?.name || 'unknown-pod');
  }

  let phase = 'Unknown';
  if (strict) {
    const phaseInfo = readStrictPodPhase(pod);
    if (phaseInfo.issue) {
      incompleteIssues.push(phaseInfo.issue);
    } else {
      phase = phaseInfo.phase;
      if (phase !== 'Running' && phase !== 'Succeeded') {
        podIssues.push(`phase=${phase}`);
      }
    }
  } else {
    phase = String(pod.phase || pod.status?.phase || 'Unknown');
    if (phase !== 'Running' && phase !== 'Succeeded') {
      podIssues.push(`phase=${phase}`);
    }
  }

  if (!strict) {
    if (phase === 'Running') {
      if (typeof pod.ready === 'string' && /^\d+\/\d+$/.test(pod.ready)) {
        const [readyCount, totalCount] = pod.ready.split('/').map(Number);
        if (totalCount === 0 || readyCount < totalCount) {
          podIssues.push(`ready=${pod.ready}`);
        }
      }
    }
  } else {
    const hasReadyProp = Object.hasOwn(pod, 'ready') || pod.ready !== undefined;
    const isRawK8sPod = !hasReadyProp && info.source === 'status' && Array.isArray(info.entries);
    if (pod.ready !== undefined) {
      const ready = pod.ready;
      if (ready === null || ready === '') {
        incompleteIssues.push('ready=missing');
      } else if (typeof ready !== 'string' || !/^\d+\/\d+$/.test(ready)) {
        incompleteIssues.push('ready=malformed');
      } else {
        const [readyCount, totalCount] = ready.split('/').map(Number);
        if (
          !Number.isSafeInteger(readyCount) ||
          !Number.isSafeInteger(totalCount) ||
          totalCount === 0 ||
          readyCount > totalCount
        ) {
          incompleteIssues.push(`ready=malformed(${ready})`);
        } else if (phase === 'Running' && readyCount < totalCount) {
          podIssues.push(`ready=${ready}`);
        }
      }
    } else if (phase === 'Running' && !isRawK8sPod) {
      incompleteIssues.push('ready=missing');
    }
  }

  if (strict) {
    if (pod.restarts !== undefined) {
      if (!isNonNegativeSafeInt(pod.restarts)) {
        incompleteIssues.push('restarts=malformed');
      } else if (pod.restarts > MAX_POD_RESTARTS) {
        podIssues.push(`restarts=${pod.restarts}`);
      }
    }
  } else {
    const topRestarts = Number(pod.restarts ?? 0);
    if (Number.isFinite(topRestarts) && topRestarts > MAX_POD_RESTARTS) {
      podIssues.push(`restarts=${topRestarts}`);
    }
  }

  if (info.malformed) {
    if (strict) incompleteIssues.push('containers=malformed');
  } else if (!Array.isArray(info.entries)) {
    if (strict && (phase === 'Running' || phase === 'Succeeded')) {
      incompleteIssues.push('containers=missing');
    }
  } else {
    let nonInitContainers = 0;
    for (const c of info.entries) {
      if (strict ? !isPlainObject(c) : !c || typeof c !== 'object') {
        if (strict) incompleteIssues.push('container=malformed');
        continue;
      }
      let cName;
      let stateValid = true;
      if (strict) {
        if (c.name === undefined || c.name === null || c.name === '') {
          incompleteIssues.push('container.name=missing');
          cName = 'container';
        } else if (!isNonEmptyTrimmedString(c.name)) {
          incompleteIssues.push('container.name=malformed');
          cName = 'container';
        } else {
          cName = c.name;
        }
        stateValid = validateStrictContainerFields(c, cName, incompleteIssues);
      } else {
        cName = String(c.name || 'container');
      }
      const cReason = String(c.reason || c.state?.waiting?.reason || c.lastState?.reason || '');
      if (cReason === 'CrashLoopBackOff') {
        podIssues.push(`${cName}=CrashLoopBackOff`);
      }
      if (strict) {
        if (c.restartCount !== undefined) {
          if (!isNonNegativeSafeInt(c.restartCount)) {
            incompleteIssues.push(`${cName}.restarts=malformed`);
          } else if (c.restartCount > MAX_POD_RESTARTS) {
            podIssues.push(`${cName}.restarts=${c.restartCount}`);
          }
        }
        if (c.ready !== undefined && typeof c.ready !== 'boolean') {
          incompleteIssues.push(`${cName}.ready=malformed`);
        }
        const skipAsCompleted =
          isStrictTerminatedZeroState(c) && (phase === 'Succeeded' || info.source !== 'status');
        if (!skipAsCompleted) {
          nonInitContainers += 1;
          if (phase === 'Running') {
            if (c.ready === false) {
              podIssues.push(`${cName}=unready`);
            } else if (c.ready === undefined) {
              incompleteIssues.push(`${cName}.ready=missing`);
            } else if (c.ready === true && stateValid && !isStrictRunningState(c)) {
              incompleteIssues.push(`${cName}.state=inconsistent`);
            }
          } else if (phase === 'Succeeded' && stateValid) {
            incompleteIssues.push(`${cName}.state=inconsistent`);
          }
        }
      } else {
        const cRestarts = Number(c.restartCount ?? 0);
        if (Number.isFinite(cRestarts) && cRestarts > MAX_POD_RESTARTS) {
          podIssues.push(`${cName}.restarts=${cRestarts}`);
        }
        const isCompletedInit =
          (c.state === 'terminated' || Boolean(c.state?.terminated)) &&
          (c.exitCode === 0 || c.state?.terminated?.exitCode === 0);
        if (!isCompletedInit) {
          nonInitContainers += 1;
          if (phase === 'Running' && c.ready === false) {
            podIssues.push(`${cName}=unready`);
          }
        }
      }
    }
    if (
      strict &&
      ((phase === 'Running' && nonInitContainers === 0) ||
        (phase === 'Succeeded' && info.entries.length === 0))
    ) {
      incompleteIssues.push('containers=missing');
    }
  }

  if (strict) {
    if (info.nestedContainerStatuses) {
      validateStrictNestedStatusEntries(
        info.nestedContainerStatuses,
        'status.container',
        incompleteIssues,
        podIssues,
        phase,
        { allowCompletedInRunning: false },
      );
    }
    if (info.initMalformed) {
      incompleteIssues.push('initContainers=malformed');
    } else if (info.initContainerStatuses) {
      validateStrictNestedStatusEntries(
        info.initContainerStatuses,
        'initContainer',
        incompleteIssues,
        podIssues,
        phase,
        { allowCompletedInRunning: true },
      );
    }
  }

  if (strict && incompleteIssues.length > 0) {
    return {
      ok: false,
      incomplete: true,
      line: `pod/${name}: ${[...new Set(incompleteIssues)].join(', ')}`,
    };
  }
  if (podIssues.length > 0) {
    return {
      ok: false,
      incomplete: false,
      line: `pod/${name}: ${[...new Set(podIssues)].join(', ')}`,
    };
  }
  return { ok: true, incomplete: false, line: `pod/${name}: ${phase}` };
}

/**
 * Evaluate core post-upgrade cluster health from Argo CD applications and pods.
 * Fails closed on empty/missing inputs, unsynced/unhealthy Argo apps, non-healthy
 * pod phases, CrashLoopBackOff, restarts > 3, or unready containers.
 */
export function evaluateCoreHealth({ argocdApps, pods } = {}) {
  const checked = [];
  const failed = [];

  if (!Array.isArray(argocdApps) || argocdApps.length === 0) {
    failed.push('argocd applications missing or empty');
  } else {
    for (const app of argocdApps) {
      const result = evaluateArgoApp(app);
      if (result.ok) checked.push(result.line);
      else failed.push(result.line);
    }
  }

  if (!Array.isArray(pods) || pods.length === 0) {
    failed.push('pods missing or empty');
  } else {
    for (const pod of pods) {
      const result = evaluatePod(pod);
      if (result.ok) checked.push(result.line);
      else failed.push(result.line);
    }
  }

  return { healthy: failed.length === 0, checked, failed };
}

// Bounded read-only executeSpec handler -------------------------------------
//
// Step and pass-criterion text is untrusted data. A line is only ever compared
// against the fixed tables below; it is never evaluated, interpolated into a
// command, used as a path, or fetched.

const SAFE_NAME = '[a-z0-9][a-z0-9.-]{0,62}';

const SAFE_CHECK_FORMS = Object.freeze([
  { kind: 'core-health', re: /^verify core health$/i },
  { kind: 'core-health', re: /^check core post-upgrade health$/i },
  { kind: 'core-health', re: /^core health is healthy$/i },
  {
    kind: 'argocd-synced-healthy',
    re: /^verify argocd applications are synced and healthy$/i,
  },
  { kind: 'argocd-synced-healthy', re: /^argocd applications synced and healthy$/i },
  {
    kind: 'argocd-app',
    re: new RegExp(`^verify argocd application (${SAFE_NAME}) is synced and healthy$`, 'i'),
  },
  { kind: 'argocd-app', re: new RegExp(`^argocd app (${SAFE_NAME}) synced and healthy$`, 'i') },
  { kind: 'pods-ready', re: /^verify pods are ready$/i },
  { kind: 'pods-ready', re: /^check core pods ready$/i },
  { kind: 'pods-ready', re: /^all pods running and ready$/i },
  { kind: 'pod-ready', re: new RegExp(`^verify pod (${SAFE_NAME}) is ready$`, 'i') },
  { kind: 'pod-ready', re: new RegExp(`^pod (${SAFE_NAME}) ready$`, 'i') },
  { kind: 'build-adopted', re: /^verify adopted build matches target$/i },
  { kind: 'build-adopted', re: /^adopted build matches target release$/i },
]);

const GENERIC_PASS_CRITERION_RE =
  /^(?:all checks pass|all core checks pass|all steps pass|all steps succeed)$/i;

const UNSAFE_COMMAND_WORD_RE =
  /\b(?:sh|bash|zsh|exec|eval|kubectl|helm|curl|wget|ssh|sudo|docker|python|node|npm|rm|chmod)\b/i;
const UNSAFE_METACHARACTER_RE = /\$\(|`|\||;|&&|>|</;
const UNSAFE_URL_RE = /https?:\/\//i;

function detectUnsafeCategory(line) {
  const injectionRule = detectInjectionRule(line);
  if (injectionRule) return injectionRule;
  if (UNSAFE_COMMAND_WORD_RE.test(line)) return 'command';
  if (UNSAFE_METACHARACTER_RE.test(line)) return 'shell-metacharacter';
  if (UNSAFE_URL_RE.test(line)) return 'url';
  return null;
}

function matchSafeCheckForm(line) {
  for (const form of SAFE_CHECK_FORMS) {
    const match = form.re.exec(line);
    if (match) {
      return {
        kind: form.kind,
        name: match[1] ? match[1].toLowerCase() : '',
      };
    }
  }
  return null;
}

/**
 * Classify one untrusted step or pass-criterion line. Returns `{ check }` for
 * an allowlisted form, `{ generic: true }` for a generic pass criterion (only
 * when `allowGeneric`), or `{ refusal }` with the `notChecked` reason.
 */
function classifySpecLine(rawLine, { allowGeneric = false } = {}) {
  const raw = String(rawLine ?? '');
  const injectionRule = detectInjectionRule(raw);
  if (injectionRule) {
    return { refusal: `refused unsafe step (${injectionRule}): ${summarizeUnsafeLine(raw)}` };
  }
  if (!UNSAFE_METACHARACTER_RE.test(raw) && !UNSAFE_URL_RE.test(raw)) {
    const line = raw.trim().replace(/\.$/, '').trim().replace(/\s+/g, ' ');
    if (allowGeneric && GENERIC_PASS_CRITERION_RE.test(line)) return { generic: true };
    const check = matchSafeCheckForm(line);
    if (check) return { check };
  }
  const unsafeCategory = detectUnsafeCategory(raw);
  if (unsafeCategory) {
    return { refusal: `refused unsafe step (${unsafeCategory}): ${summarizeUnsafeLine(raw)}` };
  }
  return { refusal: `unsupported check (not in safe allowlist): ${summarizeUnsafeLine(raw)}` };
}

function boundedList(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const text = redactSecrets(String(item ?? ''))
      .text.replace(PRIVATE_KEY_HEADER_GLOBAL_RE, '[redacted:private-key]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, BOUNDED_MAX_ENTRY_LENGTH);
    if (!text || out.includes(text)) continue;
    out.push(text);
    if (out.length >= BOUNDED_MAX_ENTRIES) break;
  }
  return out;
}

function boundedResult(outcome, { checked = [], failed = [], notChecked = [] } = {}) {
  return {
    outcome,
    checked: boundedList(checked),
    failed: boundedList(failed),
    notChecked: boundedList(notChecked),
  };
}

function positiveMs(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function pushBounded(list, line) {
  if (list.length < BOUNDED_MAX_ENTRIES && !list.includes(line)) {
    list.push(line);
  }
}

function appendBounded(target, lines) {
  for (const line of lines) {
    if (target.length >= BOUNDED_MAX_ENTRIES) break;
    if (!target.includes(line)) target.push(line);
  }
}

/**
 * Await `fn()` for at most `ms` (or until `signal` aborts). Resolves to
 * `TIMED_OUT` when the deadline passes or `signal` aborts first; a late
 * rejection from the abandoned promise is suppressed.
 */
async function withTimeout(fn, ms, { signal } = {}) {
  if (signal?.aborted) return TIMED_OUT;
  let timer;
  let onAbort;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    if (signal) {
      onAbort = () => resolve(TIMED_OUT);
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  const work = Promise.resolve().then(fn);
  work.catch(() => {});
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function resourceName(entry, fallback) {
  if (!isPlainObject(entry)) return fallback;
  if (entry.name !== undefined) {
    if (typeof entry.name === 'string') {
      const trimmed = entry.name.trim();
      if (trimmed) return trimmed;
    }
    return fallback;
  }
  if (isPlainObject(entry.metadata) && typeof entry.metadata.name === 'string') {
    const trimmed = entry.metadata.name.trim();
    if (trimmed) return trimmed;
  }
  return fallback;
}

// Precompute bounded health summaries in a single pass so repeated checks
// never rescan large diagnostic arrays or materialize unbounded failure lists.
function summarizeCoreState(raw, { maxArgocdApps, maxPods, maxContainersPerPod }) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !Array.isArray(raw.argocdApps) ||
    !Array.isArray(raw.pods) ||
    raw.argocdApps.length === 0 ||
    raw.pods.length === 0
  ) {
    return { unavailable: 'missing' };
  }
  if (raw.argocdApps.length > maxArgocdApps) {
    return { unavailable: `oversized (argocdApps exceeds limit of ${maxArgocdApps})` };
  }
  if (raw.pods.length > maxPods) {
    return { unavailable: `oversized (pods exceeds limit of ${maxPods})` };
  }

  const argoFailures = [];
  const argoIncompleteLines = [];
  const appsByName = new Map();
  for (const app of raw.argocdApps) {
    const result = evaluateArgoApp(app, { strict: true });
    if (!result.ok) {
      if (result.incomplete) pushBounded(argoIncompleteLines, result.line);
      else pushBounded(argoFailures, result.line);
    }
    const name = resourceName(app, '').toLowerCase();
    if (name) {
      let entry = appsByName.get(name);
      if (!entry) {
        entry = { count: 0, failures: [], incompletes: [] };
        appsByName.set(name, entry);
      }
      entry.count += 1;
      if (!result.ok) {
        if (result.incomplete) pushBounded(entry.incompletes, result.line);
        else pushBounded(entry.failures, result.line);
      }
    }
  }

  const podFailures = [];
  const podIncompleteLines = [];
  const pods = [];
  for (const pod of raw.pods) {
    const containerInfo = podContainersOf(pod, { strict: true });
    const totalContainerEntries =
      (containerInfo.entries?.length ?? 0) +
      (containerInfo.nestedContainerStatuses?.length ?? 0) +
      (containerInfo.initContainerStatuses?.length ?? 0);
    if (totalContainerEntries > maxContainersPerPod) {
      return {
        unavailable: `oversized (pod containers exceed limit of ${maxContainersPerPod})`,
      };
    }
    const result = evaluatePod(pod, containerInfo, { strict: true });
    if (!result.ok) {
      if (result.incomplete) pushBounded(podIncompleteLines, result.line);
      else pushBounded(podFailures, result.line);
    }
    const name = resourceName(pod, '').toLowerCase();
    if (name) {
      pods.push({
        name,
        failure: !result.ok && !result.incomplete ? result.line : null,
        incomplete: result.incomplete ? result.line : null,
      });
    }
  }

  const coreFailures = [];
  appendBounded(coreFailures, argoFailures);
  appendBounded(coreFailures, podFailures);

  return {
    state: {
      appCount: raw.argocdApps.length,
      podCount: raw.pods.length,
      argoFailures,
      argoIncompleteLines,
      podFailures,
      podIncompleteLines,
      coreFailures,
      appsByName,
      pods,
      podChecksByName: new Map(),
    },
  };
}

/**
 * Run one classified check against a precomputed state summary. Pure: no I/O.
 * Returns `{ status: 'pass' | 'fail' | 'missing' | 'blocked', checked, failed, notChecked }`.
 */
function evaluateSafeCheck(check, { state, spec, build }) {
  const pass = (line) => ({ status: 'pass', checked: [line], failed: [], notChecked: [] });
  const fail = (lines, notChecked = []) => ({
    status: 'fail',
    checked: [],
    failed: lines.map((line) => `${check.kind}: ${line}`),
    notChecked,
  });

  if (check.kind === 'build-adopted') {
    return targetMatchesBuild(spec, build)
      ? pass('build-adopted: adopted build matches target')
      : fail(['adopted build does not match target']);
  }
  if (check.kind === 'core-health') {
    const incomplete = [];
    appendBounded(
      incomplete,
      state.argoIncompleteLines.map(
        (line) => `core-health: incomplete argocd diagnostics (${line})`,
      ),
    );
    appendBounded(
      incomplete,
      state.podIncompleteLines.map((line) => `core-health: incomplete pod diagnostics (${line})`),
    );
    if (state.coreFailures.length > 0) return fail(state.coreFailures, incomplete);
    if (incomplete.length > 0) {
      return { status: 'blocked', checked: [], failed: [], notChecked: incomplete };
    }
    return pass('core-health: healthy');
  }
  if (check.kind === 'argocd-synced-healthy') {
    const incomplete = state.argoIncompleteLines.map(
      (line) => `argocd-synced-healthy: incomplete argocd diagnostics (${line})`,
    );
    if (state.argoFailures.length > 0) return fail(state.argoFailures, incomplete);
    if (incomplete.length > 0) {
      return { status: 'blocked', checked: [], failed: [], notChecked: incomplete };
    }
    return pass(`argocd-synced-healthy: ${state.appCount} application(s) Synced/Healthy`);
  }
  if (check.kind === 'pods-ready') {
    const incomplete = state.podIncompleteLines.map(
      (line) => `pods-ready: incomplete pod diagnostics (${line})`,
    );
    if (state.podFailures.length > 0) return fail(state.podFailures, incomplete);
    if (incomplete.length > 0) {
      return { status: 'blocked', checked: [], failed: [], notChecked: incomplete };
    }
    return pass(`pods-ready: ${state.podCount} pod(s) ready`);
  }

  const isApp = check.kind === 'argocd-app';
  let entry;
  if (isApp) {
    entry = state.appsByName.get(check.name);
  } else {
    entry = state.podChecksByName.get(check.name);
    if (!entry) {
      let count = 0;
      const failures = [];
      const incompletes = [];
      const prefix = `${check.name}-`;
      for (const pod of state.pods) {
        if (pod.name !== check.name && !pod.name.startsWith(prefix)) continue;
        count += 1;
        if (pod.failure !== null) pushBounded(failures, pod.failure);
        if (pod.incomplete !== null) pushBounded(incompletes, pod.incomplete);
      }
      entry = { count, failures, incompletes };
      state.podChecksByName.set(check.name, entry);
    }
  }
  if (!entry || entry.count === 0) {
    return {
      status: 'missing',
      checked: [],
      failed: [],
      notChecked: [`${check.kind} ${check.name}: not found`],
    };
  }
  const incomplete = isApp
    ? entry.incompletes.map(
        (line) => `argocd-app ${check.name}: incomplete argocd diagnostics (${line})`,
      )
    : entry.incompletes.map(
        (line) => `pod-ready ${check.name}: incomplete pod diagnostics (${line})`,
      );
  if (entry.failures.length > 0) return fail(entry.failures, incomplete);
  if (incomplete.length > 0) {
    return { status: 'blocked', checked: [], failed: [], notChecked: incomplete };
  }
  return pass(
    isApp
      ? `argocd-app ${check.name}: Synced/Healthy`
      : `pod-ready ${check.name}: ${entry.count} pod(s) ready`,
  );
}

/**
 * Build the bounded, read-only `executeSpec` handler.
 *
 * The handler accepts only `read-only` specs whose every step and pass
 * criterion matches the fixed allowlist (`core-health`, `argocd-synced-healthy`,
 * `argocd-app`, `pods-ready`, `pod-ready`, `build-adopted`). All lines are
 * classified before any read, so a refused spec performs zero diagnostic reads.
 * It reads core state at most once through `readCoreState`, rejects oversized
 * diagnostic payloads before scanning, precomputes bounded summaries in a
 * single pass, never throws, and always returns `{ outcome, checked, failed,
 * notChecked }`. A read problem is `BLOCKED`, never `FAIL`.
 */
export function createBoundedExecuteSpec({
  readCoreState,
  timeoutMs = BOUNDED_READ_TIMEOUT_MS,
  specBudgetMs = BOUNDED_SPEC_BUDGET_MS,
  maxSteps = BOUNDED_MAX_STEPS,
  maxArgocdApps = BOUNDED_MAX_ARGOCD_APPS,
  maxPods = BOUNDED_MAX_PODS,
  maxContainersPerPod = BOUNDED_MAX_CONTAINERS_PER_POD,
  now = Date.now,
} = {}) {
  const readTimeoutMs = positiveMs(timeoutMs, BOUNDED_READ_TIMEOUT_MS);
  const budgetMs = positiveMs(specBudgetMs, BOUNDED_SPEC_BUDGET_MS);
  const stepLimit = positiveInt(maxSteps, BOUNDED_MAX_STEPS);
  const appLimit = positiveInt(maxArgocdApps, BOUNDED_MAX_ARGOCD_APPS);
  const podLimit = positiveInt(maxPods, BOUNDED_MAX_PODS);
  const containerLimit = positiveInt(maxContainersPerPod, BOUNDED_MAX_CONTAINERS_PER_POD);
  let inFlightRead = null;

  async function run({ spec, build, rejectedReasons, specSignal }) {
    const blocked = (reason, extra = {}) =>
      boundedResult('BLOCKED', { ...extra, notChecked: [reason, ...(extra.notChecked || [])] });

    if (!spec || typeof spec !== 'object') return blocked('missing valid Validation Spec');
    if (hasBoundedNonEmptyEntry(rejectedReasons, stepLimit)) {
      return blocked('spec contained rejected unsafe lines');
    }
    const mode = String(spec.mode ?? '').trim();
    if (mode !== 'read-only') {
      return blocked(
        `mode ${summarizeUnsafeLine(mode) || 'unknown'} requires mutation or a lease; bounded handler runs read-only checks only`,
      );
    }
    const stepsRead = readBoundedStringList(spec.steps, stepLimit);
    if (stepsRead.exceeded) return blocked(`spec exceeds ${stepLimit} steps`);
    const criteriaRead = readBoundedStringList(spec.passCriteria, stepLimit);
    if (criteriaRead.exceeded) return blocked(`spec exceeds ${stepLimit} pass criteria`);
    const fixturesRead = readBoundedStringList(spec.fixtures, stepLimit);
    if (fixturesRead.exceeded) return blocked(`spec exceeds ${stepLimit} fixtures`);
    const steps = stepsRead.items;
    const criteria = criteriaRead.items;
    if (steps.length === 0) return blocked('spec has no steps');

    // Classify everything before the first read.
    const stepItems = steps.map((line) => classifySpecLine(line));
    const criterionItems = criteria.map((line) => classifySpecLine(line, { allowGeneric: true }));
    const refusals = [...stepItems, ...criterionItems].map((item) => item.refusal).filter(Boolean);
    if (refusals.length > 0) return boundedResult('BLOCKED', { notChecked: refusals });

    const deadlineMs = now() + budgetMs;
    const checked = [];
    const failed = [];
    const notChecked = [];
    let state = null;
    let anyFailed = false;
    let anyBlocked = false;

    const loadState = async () => {
      if (state) return null;
      if (typeof readCoreState !== 'function') return 'missing';
      if (specSignal?.aborted) return 'timeout';
      if (inFlightRead !== null) return 'previous read still in flight';
      const remainingMs = deadlineMs - now();
      if (!(remainingMs > 0)) return 'timeout';
      const readController = new AbortController();
      const entry = { controller: readController };
      inFlightRead = entry;
      const clearInFlight = () => {
        if (inFlightRead === entry) inFlightRead = null;
      };
      const abortRead = () => {
        if (!readController.signal.aborted) readController.abort();
      };
      if (specSignal) {
        specSignal.addEventListener('abort', abortRead, { once: true });
      }
      const readPromise = Promise.resolve().then(() =>
        readCoreState({ signal: readController.signal }),
      );
      const trackedRead = readPromise.then(
        (value) => {
          clearInFlight();
          return value;
        },
        (err) => {
          clearInFlight();
          throw err;
        },
      );
      trackedRead.catch(() => {});
      let raw;
      try {
        raw = await withTimeout(() => trackedRead, Math.min(readTimeoutMs, remainingMs), {
          signal: specSignal,
        });
      } catch (err) {
        if (err?.code === 'CORE_READ_IN_FLIGHT') {
          return 'previous read still in flight';
        }
        if (err?.code === 'CORE_READ_TIMEOUT' || specSignal?.aborted) {
          abortRead();
          return 'timeout';
        }
        return 'error';
      } finally {
        if (specSignal) {
          specSignal.removeEventListener('abort', abortRead);
        }
      }
      if (raw === TIMED_OUT) {
        abortRead();
        return 'timeout';
      }
      if (specSignal?.aborted) {
        abortRead();
        return 'timeout';
      }
      const summarized = summarizeCoreState(raw, {
        maxArgocdApps: appLimit,
        maxPods: podLimit,
        maxContainersPerPod: containerLimit,
      });
      if (summarized.unavailable) return summarized.unavailable;
      state = summarized.state;
      return null;
    };

    // Sequential, concurrency 1. Returns the unavailable reason, or null.
    const runCheck = async (check) => {
      if (check.kind !== 'build-adopted') {
        const unavailable = await loadState();
        if (unavailable) return { unavailable };
      }
      const result = evaluateSafeCheck(check, { state, spec, build });
      appendBounded(checked, result.checked);
      appendBounded(failed, result.failed);
      appendBounded(notChecked, result.notChecked);
      if (result.status === 'fail') anyFailed = true;
      if (result.status === 'missing' || result.status === 'blocked') anyBlocked = true;
      return { status: result.status };
    };

    let allStepsPassed = true;
    let anyStepFailed = false;
    for (const item of stepItems) {
      const res = await runCheck(item.check);
      if (res.unavailable) {
        return blocked(`core state unavailable: ${res.unavailable}`, { checked, failed });
      }
      if (res.status !== 'pass') allStepsPassed = false;
      if (res.status === 'fail') anyStepFailed = true;
    }

    let hasGenericCriterion = false;
    for (const item of criterionItems) {
      if (item.generic) {
        hasGenericCriterion = true;
        continue;
      }
      const res = await runCheck(item.check);
      if (res.unavailable) {
        return blocked(`core state unavailable: ${res.unavailable}`, { checked, failed });
      }
    }

    if (hasGenericCriterion) {
      if (allStepsPassed) {
        pushBounded(checked, 'pass criterion: all steps passed');
      } else if (anyStepFailed) {
        pushBounded(failed, 'pass criterion not met: not every step passed');
      }
    }

    const fixtures = fixturesRead.items.filter((entry) => entry.toLowerCase() !== 'none');
    if (fixtures.length > 0) {
      pushBounded(
        notChecked,
        `fixtures recorded, not applied by bounded handler: ${fixtures.length}`,
      );
    }

    const outcome = anyFailed ? 'FAIL' : anyBlocked ? 'BLOCKED' : 'PASS';
    return boundedResult(outcome, { checked, failed, notChecked });
  }

  return async function executeSpec({ spec, build, rejectedReasons = [], signal } = {}) {
    const specController = new AbortController();
    const onOuterAbort = () => specController.abort();
    if (signal) {
      if (signal.aborted) specController.abort();
      else signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    try {
      const result = await withTimeout(
        () => run({ spec, build, rejectedReasons, specSignal: specController.signal }),
        budgetMs,
        { signal: specController.signal },
      );
      if (result === TIMED_OUT) {
        specController.abort();
        return boundedResult('BLOCKED', { notChecked: ['spec budget exceeded'] });
      }
      return result;
    } catch (err) {
      return boundedResult('BLOCKED', {
        notChecked: [`bounded handler error: ${String(err?.message || err)}`],
      });
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onOuterAbort);
      }
    }
  };
}

/**
 * Format a role-prefixed `[Axle Maintainer]` release handoff comment containing
 * the exact version, `sha256:` digest, commit SHA, and optional PR reference.
 */
export function formatMaintenanceReleaseHandoff({ version, digest, commit, prNumber } = {}) {
  const cleanVersion = String(version ?? '').trim();
  const cleanDigest = String(digest ?? '').trim();
  const cleanCommit = String(commit ?? '').trim();
  if (!cleanVersion) throw new HttpError(400, 'release handoff requires version');
  if (!DIGEST_RE.test(cleanDigest)) {
    throw new HttpError(400, 'release handoff requires a valid sha256: digest');
  }
  if (!cleanCommit) throw new HttpError(400, 'release handoff requires commit');

  const lines = [
    '[Axle Maintainer]',
    '',
    '## Release handoff',
    `- version: ${cleanVersion}`,
    `- digest: ${cleanDigest}`,
    `- commit: ${cleanCommit}`,
  ];

  if (prNumber !== undefined && prNumber !== null && String(prNumber).trim() !== '') {
    const rawPr = String(prNumber).trim().replace(/^#/, '');
    lines.push(`- pr: #${rawPr}`);
  }

  return lines.join('\n');
}

/**
 * Decide whether a merged change should be queued with `verify:testbed`.
 * Never queues docs-only merges or unpublished manifests; requires a valid
 * parsed `Validation Spec` in `issueBody` or `comments`.
 */
export function shouldQueueVerifyTestbed({
  issueBody = '',
  comments = [],
  manifestPublished = false,
  isDocsOnly = false,
} = {}) {
  if (isDocsOnly === true) {
    return { queue: false, reason: 'docs-only merge', spec: null };
  }
  if (manifestPublished !== true) {
    return { queue: false, reason: 'manifest not published', spec: null };
  }

  const bodyParsed = parseValidationSpec(issueBody);
  if (bodyParsed.ok) {
    return {
      queue: true,
      reason: 'valid validation spec found in issue body',
      spec: bodyParsed.spec,
    };
  }

  const list = Array.isArray(comments) ? comments : [];
  let firstRejectReason = bodyParsed.rejectedReasons[0] || '';
  for (const entry of list) {
    const text = typeof entry === 'string' ? entry : entry?.body;
    const parsed = parseValidationSpec(text);
    if (parsed.ok) {
      return {
        queue: true,
        reason: 'valid validation spec found in comment',
        spec: parsed.spec,
      };
    }
    if (!firstRejectReason && parsed.rejectedReasons.length) {
      firstRejectReason = parsed.rejectedReasons[0];
    }
  }

  return {
    queue: false,
    reason: firstRejectReason || 'missing valid Validation Spec',
    spec: null,
  };
}

/**
 * Return true when labels carry both `verify:failed` and `awaiting:maintainer`.
 */
export function isHubVerifyFailureWake(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return false;
  const set = new Set(labels.map(labelNameOf).filter(Boolean));
  return set.has(TESTBED_FAILED_LABEL) && set.has(AWAITING_MAINTAINER_LABEL);
}

/**
 * Single-flight testbed verification runner.
 * Strictly disabled unless `enabled === true` and `deploymentTier === 'testbed'`.
 */
export class TestbedVerificationRunner {
  constructor(options = {}) {
    const {
      enabled = false,
      deploymentTier = 'production',
      hubSlug = 'hub',
      platformRepo = '',
      releaseAutoUpdate = null,
      diagnostics = null,
      repos = null,
      releases = null,
      audit = null,
      onRollback = null,
      minIntervalMs = 300_000,
      executeSpecTimeoutMs = EXECUTE_SPEC_SWEEP_TIMEOUT_MS,
      coreReadTimeoutMs = BOUNDED_READ_TIMEOUT_MS,
      now = Date.now,
    } = options;
    const hasExecuteSpec = Object.hasOwn(options, 'executeSpec');
    this.enabled = Boolean(enabled);
    this.deploymentTier =
      deploymentTier === 'testbed' ? 'testbed' : String(deploymentTier || 'production');
    this.hubSlug = String(hubSlug || 'hub');
    this.platformRepo = String(platformRepo || '');
    this.releaseAutoUpdate = releaseAutoUpdate;
    this.diagnostics = diagnostics;
    this.repos = repos;
    this.releases = releases;
    this.audit = audit;
    this.coreReadTimeoutMs = positiveMs(coreReadTimeoutMs, BOUNDED_READ_TIMEOUT_MS);
    // Omitted or `null` installs the bounded read-only handler. An injected
    // function is used unchanged; any other explicitly supplied value
    // (including `undefined` or `false`) keeps the BLOCKED "no executeSpec
    // handler configured" path.
    const useDefaultExecuteSpec = !hasExecuteSpec || options.executeSpec === null;
    this._defaultExecuteSpec = useDefaultExecuteSpec
      ? createBoundedExecuteSpec({
          readCoreState: (opts) => this._readCoreState(opts),
          timeoutMs: this.coreReadTimeoutMs,
        })
      : null;
    this.executeSpec = useDefaultExecuteSpec ? this._defaultExecuteSpec : options.executeSpec;
    this.onRollback = onRollback;
    this.executeSpecTimeoutMs = positiveMs(executeSpecTimeoutMs, EXECUTE_SPEC_SWEEP_TIMEOUT_MS);
    this.minIntervalMs =
      Number.isFinite(minIntervalMs) && minIntervalMs >= 0 ? minIntervalMs : 300_000;
    this.now = now;

    this._running = false;
    this._inFlightCoreRead = null;
    this._lastSweepAtMs = 0;
    this._lastSweepAt = null;
    this._lastOutcome = null;
    this._lastBuild = null;
    this._queuedCount = 0;
    this._lastError = null;
  }

  status() {
    return {
      enabled: this.enabled,
      deploymentTier: this.deploymentTier,
      running: this._running,
      lastSweepAt: this._lastSweepAt,
      lastOutcome: this._lastOutcome,
      lastBuild: this._lastBuild,
      queuedCount: this._queuedCount,
      lastError: this._lastError,
    };
  }

  async maybeSweep({ force = false, trigger = 'poll' } = {}) {
    if (
      !force &&
      this._lastSweepAtMs > 0 &&
      this.now() - this._lastSweepAtMs < this.minIntervalMs
    ) {
      return { skipped: 'throttled' };
    }
    try {
      return await this.sweep({ trigger });
    } catch (err) {
      const message = redactSecrets(String(err?.message || err)).text;
      this._lastError = message;
      this._lastOutcome = 'error';
      log.warn('testbed verification sweep failed', {
        hubSlug: this.hubSlug,
        trigger,
        error: message,
      });
      return { error: message };
    }
  }

  async _appendAudit(event, subject, data) {
    if (!this.audit || typeof this.audit.append !== 'function') return;
    await this.audit.append({
      slug: this.hubSlug,
      event,
      actor: 'testbed-verifier',
      subject: String(subject || ''),
      data: data || {},
    });
  }

  async _readCoreState({ signal, timeoutMs } = {}) {
    if (!this.diagnostics) {
      return { argocdApps: [], pods: [] };
    }
    if (signal?.aborted) {
      throw new Error('core state read aborted');
    }
    if (this._inFlightCoreRead) {
      const err = new Error('previous core state read still in flight');
      err.code = 'CORE_READ_IN_FLIGHT';
      throw err;
    }
    const readTimeoutMs = positiveMs(timeoutMs, this.coreReadTimeoutMs);
    const readController = new AbortController();
    const readSignal = readController.signal;
    const entry = { controller: readController };
    this._inFlightCoreRead = entry;
    const clearInFlight = () => {
      if (this._inFlightCoreRead === entry) this._inFlightCoreRead = null;
    };
    const abortRead = () => {
      if (!readController.signal.aborted) readController.abort();
    };
    if (signal) {
      signal.addEventListener('abort', abortRead, { once: true });
    }
    const doRead = async () => {
      let argoRaw = [];
      if (typeof this.diagnostics.argoApplications === 'function') {
        argoRaw = await this.diagnostics.argoApplications({ signal: readSignal });
      } else if (typeof this.diagnostics.argocdApps === 'function') {
        argoRaw = await this.diagnostics.argocdApps({ signal: readSignal });
      } else if (typeof this.diagnostics.argocd === 'function') {
        argoRaw = await this.diagnostics.argocd({ signal: readSignal });
      }
      if (readSignal.aborted) {
        throw new Error('core state read aborted');
      }
      const argocdApps = Array.isArray(argoRaw)
        ? argoRaw
        : Array.isArray(argoRaw?.applications)
          ? argoRaw.applications
          : Array.isArray(argoRaw?.items)
            ? argoRaw.items
            : [];

      let podsRaw = [];
      if (typeof this.diagnostics.pods === 'function') {
        podsRaw = await this.diagnostics.pods(this.hubSlug, { signal: readSignal });
      }
      if (readSignal.aborted) {
        throw new Error('core state read aborted');
      }
      const pods = Array.isArray(podsRaw)
        ? podsRaw
        : Array.isArray(podsRaw?.pods)
          ? podsRaw.pods
          : Array.isArray(podsRaw?.items)
            ? podsRaw.items
            : [];

      return { argocdApps, pods };
    };
    const readPromise = doRead();
    const trackedRead = readPromise.then(
      (value) => {
        clearInFlight();
        return value;
      },
      (err) => {
        clearInFlight();
        throw err;
      },
    );
    trackedRead.catch(() => {});
    try {
      const result = await withTimeout(() => trackedRead, readTimeoutMs, { signal: readSignal });
      if (result === TIMED_OUT) {
        const abortedExternally = Boolean(signal?.aborted);
        abortRead();
        const err = new Error(
          abortedExternally ? 'core state read aborted' : 'core state read timed out',
        );
        if (!abortedExternally) err.code = 'CORE_READ_TIMEOUT';
        throw err;
      }
      return result;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', abortRead);
      }
    }
  }

  /**
   * Call the configured `executeSpec` handler under the sweep timeout. A throw
   * or a hang becomes `BLOCKED` for that issue so the sweep continues.
   *
   * Injected handlers receive the exact `{ issue, spec, build }` object without
   * extra keys. Only the built-in bounded default handler receives internal
   * `rejectedReasons` and `signal` fields.
   */
  async _runExecuteSpec(args, { rejectedReasons = [] } = {}) {
    const isDefault =
      typeof this._defaultExecuteSpec === 'function' &&
      this.executeSpec === this._defaultExecuteSpec;
    const controller = isDefault ? new AbortController() : null;
    const callArgs = isDefault
      ? { ...args, rejectedReasons, signal: controller.signal }
      : { issue: args.issue, spec: args.spec, build: args.build };
    try {
      const result = await withTimeout(
        () => this.executeSpec(callArgs),
        this.executeSpecTimeoutMs,
        controller ? { signal: controller.signal } : undefined,
      );
      if (result === TIMED_OUT) {
        controller?.abort();
        return boundedResult('BLOCKED', { notChecked: ['executeSpec timed out'] });
      }
      return result;
    } catch (err) {
      return boundedResult('BLOCKED', {
        notChecked: [`executeSpec handler error: ${String(err?.message || err)}`],
      });
    }
  }

  async _listVerifyIssues() {
    if (!this.repos || typeof this.repos.issues !== 'function') return [];
    const res = await this.repos.issues({
      repo: this.platformRepo,
      state: 'open',
      label: TESTBED_VERIFY_LABEL,
      labels: [TESTBED_VERIFY_LABEL],
      actor: 'testbed-verifier',
      forcePlatform: true,
    });
    const items = Array.isArray(res) ? res : Array.isArray(res?.issues) ? res.issues : [];
    return items.filter((issue) => {
      if (!issue || issue.pullRequest) return false;
      const labels = Array.isArray(issue.labels) ? issue.labels : [];
      return labels.some((entry) => labelNameOf(entry) === TESTBED_VERIFY_LABEL);
    });
  }

  async _readIssueAndComments(issue) {
    let fullIssue = issue;
    if (this.repos && typeof this.repos.issue === 'function') {
      const detail = await this.repos.issue({
        repo: this.platformRepo,
        number: issue.number,
        actor: 'testbed-verifier',
        forcePlatform: true,
      });
      if (detail && typeof detail === 'object') {
        fullIssue = { ...issue, ...detail };
      }
    }
    let comments = Array.isArray(fullIssue.comments) ? fullIssue.comments : [];
    if (this.repos && typeof this.repos.issueComments === 'function') {
      const res = await this.repos.issueComments({
        repo: this.platformRepo,
        number: issue.number,
        actor: 'testbed-verifier',
        forcePlatform: true,
      });
      comments = Array.isArray(res) ? res : Array.isArray(res?.comments) ? res.comments : [];
    }
    return { fullIssue, comments };
  }

  async _reportIssue({ issue, outcome, buildLabel, checked, failed, notChecked }) {
    const formatted = formatVerifyCommentBounded({
      outcome,
      issueUrl: issue.url || issue.htmlUrl || '',
      build: buildLabel,
      checked,
      failed,
      notChecked,
      deployment: this.deploymentTier,
    });
    const diff = computeHubVerifyLabelDiff(formatted.outcome);
    if (this.repos && typeof this.repos.reportTestbedVerify === 'function') {
      await this.repos.reportTestbedVerify({
        repo: this.platformRepo,
        number: issue.number,
        outcome: formatted.outcome,
        body: formatted.text,
        addLabels: diff.add,
        removeLabels: diff.remove,
        actor: 'testbed-verifier',
      });
    }
    return { formatted, diff };
  }

  async _resolveAdoptedBuild(updateResult) {
    let adopted = null;
    if (
      updateResult &&
      (updateResult.version || updateResult.digest || updateResult.manifestDigest)
    ) {
      adopted = extractManifestFields(updateResult);
    }

    if (this.releases && typeof this.releases.listManifests === 'function') {
      const list = await this.releases.listManifests({ limit: 5 });
      const latest = Array.isArray(list) ? list[0] : null;
      const fields = extractManifestFields(latest);
      if (!fields || !isEligibleManifestFields(fields)) {
        return { ok: false, reason: 'unsigned or unattested manifest refused', build: fields };
      }
      return { ok: true, build: fields };
    }

    if (adopted) {
      const hasValidDigest = DIGEST_RE.test(adopted.digest);
      const hasEligibleProvenance =
        !adopted.provenance || ELIGIBLE_PROVENANCES.has(adopted.provenance);
      if (!hasValidDigest || !hasEligibleProvenance) {
        return { ok: false, reason: 'unsigned or unattested manifest refused', build: adopted };
      }
      return { ok: true, build: adopted };
    }

    return { ok: true, build: null };
  }

  async sweep({ trigger = 'poll' } = {}) {
    if (!this.enabled) return { skipped: 'disabled' };
    if (this.deploymentTier !== 'testbed') return { skipped: 'not-testbed' };
    if (this._running) return { skipped: 'in-flight' };
    if (this._inFlightCoreRead) return { skipped: 'diagnostics-in-flight' };

    this._running = true;
    const sweepAtMs = this.now();
    this._lastSweepAtMs = sweepAtMs;
    this._lastSweepAt = new Date(sweepAtMs).toISOString();
    this._lastError = null;

    try {
      let updateResult = null;
      if (this.releaseAutoUpdate && typeof this.releaseAutoUpdate.sweep === 'function') {
        updateResult = await this.releaseAutoUpdate.sweep();
        const action = String(updateResult?.action || '').trim();
        if (WAIT_UPDATE_ACTIONS.has(action)) {
          this._lastOutcome = action;
          return { action, build: updateResult?.version || null };
        }
      }

      const resolved = await this._resolveAdoptedBuild(updateResult);
      if (!resolved.ok) {
        this._lastOutcome = 'unattested-manifest';
        this._lastError = resolved.reason;
        await this._appendAudit('testbed.verify.manifest_refused', resolved.build?.version || '', {
          trigger,
          digest: resolved.build?.digest || '',
          provenance: resolved.build?.provenance || '',
          reason: resolved.reason,
        });
        return {
          action: 'refused',
          build: resolved.build?.version || null,
          error: resolved.reason,
        };
      }

      const adoptedBuild = resolved.build;
      const buildLabel = formatBuildLabel(adoptedBuild);
      this._lastBuild = adoptedBuild?.version || adoptedBuild?.digest || null;

      const coreState = await this._readCoreState();
      const health = evaluateCoreHealth(coreState);

      if (!health.healthy) {
        let rollbackNote = '';
        if (typeof this.onRollback === 'function') {
          await this.onRollback({ build: adoptedBuild, health, trigger });
          rollbackNote = 'rollback triggered';
        }

        const issues = await this._listVerifyIssues();
        this._queuedCount = issues.length;
        const failedLines = ['core post-upgrade health failed', ...health.failed];
        if (rollbackNote) failedLines.push(rollbackNote);

        let processed = 0;
        for (const issue of issues) {
          await this._reportIssue({
            issue,
            outcome: 'FAIL',
            buildLabel,
            checked: health.checked,
            failed: failedLines,
            notChecked: ['Validation Spec not executed due to core post-upgrade health failure'],
          });
          processed += 1;
        }

        this._lastOutcome = 'health-failed';
        await this._appendAudit('testbed.verify.health_failed', this._lastBuild || 'unknown', {
          trigger,
          failedCount: health.failed.length,
          queuedCount: issues.length,
          rollbackTriggered: Boolean(rollbackNote),
        });
        return {
          action: 'health-failed',
          build: this._lastBuild,
          processed,
        };
      }

      const issues = await this._listVerifyIssues();
      this._queuedCount = issues.length;
      let processed = 0;

      for (const issue of issues) {
        const { fullIssue, comments } = await this._readIssueAndComments(issue);

        let parsed = parseValidationSpec(fullIssue.body);
        if (!parsed.ok) {
          let fallbackParsed = null;
          for (const comment of comments) {
            const text = typeof comment === 'string' ? comment : comment?.body;
            const candidate = parseValidationSpec(text);
            if (candidate.ok) {
              fallbackParsed = candidate;
              break;
            }
          }
          if (fallbackParsed) parsed = fallbackParsed;
        }

        if (!parsed.ok) {
          const { formatted } = await this._reportIssue({
            issue: fullIssue,
            outcome: 'BLOCKED',
            buildLabel,
            checked: health.checked,
            failed: [],
            notChecked:
              parsed.rejectedReasons.length > 0
                ? parsed.rejectedReasons
                : ['missing valid Validation Spec'],
          });
          await this._appendAudit('testbed.verify.issue_reported', `#${fullIssue.number}`, {
            trigger,
            build: this._lastBuild,
            outcome: formatted.outcome,
            redactions: formatted.redactions,
            reason: 'invalid-spec',
          });
          processed += 1;
          continue;
        }

        if (!targetMatchesBuild(parsed.spec, adoptedBuild)) {
          continue;
        }

        let execResult;
        if (typeof this.executeSpec !== 'function') {
          execResult = {
            outcome: 'BLOCKED',
            checked: health.checked,
            failed: [],
            notChecked: ['no executeSpec handler configured'],
          };
        } else {
          execResult = await this._runExecuteSpec(
            {
              issue: fullIssue,
              spec: parsed.spec,
              build: adoptedBuild,
            },
            { rejectedReasons: parsed.rejectedReasons },
          );
        }

        let outcome;
        try {
          outcome = normalizeOutcome(execResult?.outcome);
        } catch {
          outcome = 'BLOCKED';
        }

        const { formatted } = await this._reportIssue({
          issue: fullIssue,
          outcome,
          buildLabel,
          checked: [...health.checked, ...toStringList(execResult?.checked)],
          failed: toStringList(execResult?.failed),
          notChecked: [...toStringList(execResult?.notChecked), ...parsed.rejectedReasons],
        });
        await this._appendAudit('testbed.verify.issue_reported', `#${fullIssue.number}`, {
          trigger,
          build: this._lastBuild,
          outcome: formatted.outcome,
          redactions: formatted.redactions,
          mode: parsed.spec.mode,
        });
        processed += 1;
        if (this._inFlightCoreRead) {
          this._lastOutcome = 'diagnostics-in-flight';
          await this._appendAudit(
            'testbed.verify.diagnostics_in_flight',
            this._lastBuild || 'unknown',
            {
              trigger,
              build: this._lastBuild,
              processed,
            },
          );
          return {
            action: 'diagnostics-in-flight',
            build: this._lastBuild,
            processed,
          };
        }
      }

      this._lastOutcome = 'verified';
      return {
        action: 'verified',
        build: this._lastBuild,
        processed,
      };
    } finally {
      this._running = false;
    }
  }
}
