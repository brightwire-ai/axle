// Spoke build lane run ledger, cost per accepted build, and daily seat spend
// (units L217, L220, L305, L401; PRD G3, F9, F12, Q15, N4).
//
// Builds live on the existing Control API `runners`, `reviews`, and `build_acceptances` tables
// (no new always-on workload, database, or volume). Cost per build and cost per accepted build
// report runner usage only (`usageScope: 'runner_only'`) and keep unknown dollars as `null`
// (never `0`). Daily seat spend and tokens are reported beside the ledger by date range
// (`usageScope: 'seat_daily'`), not attributed to individual builds (Q15a).

import { evaluateAcceptance } from './build-acceptance.js';
import {
  gatewayTenantOfAlias,
  HUB_AGENTS_KEY,
  tenantOfKeyAlias,
  UNATTRIBUTED,
} from './fleetspend.js';
import { HttpError } from './http.js';
import { classifySpendTag, personaOfRow, rowMatchesTenant } from './spend.js';
import { utcDate } from './spendaggregate.js';

export const USAGE_SCOPE_RUNNER_ONLY = 'runner_only';
export const USAGE_SCOPE_SEAT_DAILY = 'seat_daily';

export const LANE_TARGETS = Object.freeze([
  'dashboard',
  'site',
  'automation',
  'app-bundle',
  'wiki',
  'other',
]);
export const LANE_TRACKS = Object.freeze(['quick', 'full']);

const TARGET_RE = /^[a-z][a-z0-9-]{0,31}$/;
const LANE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const OUTCOME_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const DEFAULT_SEAT_WINDOW_DAYS = 7;

const SECRET_RE =
  /(?:gh[pousr]_|github_pat_|(?:axh|axt|axr)_[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{3,}|Bearer\s+|eyJ[A-Za-z0-9_-]{4,}\.)/i;

const round2 = (n) => Math.round(n * 100) / 100;
const roundUsd4 = (n) => Math.round(n * 10_000) / 10_000;
const roundUsd6 = (n) => Math.round(n * 1_000_000) / 1_000_000;

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseNonNegativeInt(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new HttpError(400, `${field} must be a non-negative integer`);
  }
  return n;
}

export function validateLaneId(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, `${field} must be a string`);
  const s = value.trim();
  if (!s) return undefined;
  if (!LANE_ID_RE.test(s) || SECRET_RE.test(s)) {
    throw new HttpError(400, `${field} is invalid`);
  }
  return s;
}

export function validateLaneTarget(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'target must be a string');
  const s = value.trim().toLowerCase();
  if (!s) return undefined;
  if (!TARGET_RE.test(s) || SECRET_RE.test(s)) {
    throw new HttpError(
      400,
      `target must be a lowercase identifier (e.g. ${LANE_TARGETS.join(', ')})`,
    );
  }
  return s;
}

export function validateLaneTrack(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'track must be quick or full');
  const s = value.trim().toLowerCase();
  if (!s) return undefined;
  if (!LANE_TRACKS.includes(s)) {
    throw new HttpError(400, `track must be one of ${LANE_TRACKS.join(', ')}`);
  }
  return s;
}

export function validateLaneOutcome(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'outcome must be a string');
  const s = value.trim().toLowerCase();
  if (!s) return undefined;
  if (!OUTCOME_RE.test(s) || SECRET_RE.test(s)) {
    throw new HttpError(400, 'outcome is invalid');
  }
  return s;
}

/**
 * Validate optional spoke build lane fields on runner create input.
 * Returns only explicitly provided fields so callers without lane metadata keep identical shapes.
 */
export function validateLaneInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const out = {};
  const target = validateLaneTarget(body.target);
  if (target !== undefined) out.target = target;
  const track = validateLaneTrack(body.track);
  if (track !== undefined) out.track = track;
  const buildId = validateLaneId(body.buildId ?? body.build_id, 'buildId');
  if (buildId !== undefined) out.buildId = buildId;
  const parentRunId = validateLaneId(body.parentRunId ?? body.parent_run_id, 'parentRunId');
  if (parentRunId !== undefined) out.parentRunId = parentRunId;
  const reviewId = validateLaneId(body.reviewId ?? body.review_id, 'reviewId');
  if (reviewId !== undefined) out.reviewId = reviewId;
  const coderRuns = parseNonNegativeInt(body.coderRuns ?? body.coder_runs, 'coderRuns');
  if (coderRuns !== undefined) out.coderRuns = coderRuns;
  const changeRounds = parseNonNegativeInt(body.changeRounds ?? body.change_rounds, 'changeRounds');
  if (changeRounds !== undefined) out.changeRounds = changeRounds;
  const elapsedMs = parseNonNegativeInt(body.elapsedMs ?? body.elapsed_ms, 'elapsedMs');
  if (elapsedMs !== undefined) out.elapsedMs = elapsedMs;
  const outcome = validateLaneOutcome(body.outcome);
  if (outcome !== undefined) out.outcome = outcome;
  return out;
}

function readTokenInt(obj, keys) {
  for (const key of keys) {
    if (obj && Object.hasOwn(obj, key) && obj[key] != null) {
      const n = Number(obj[key]);
      if (Number.isSafeInteger(n) && n >= 0) return n;
    }
  }
  return null;
}

/**
 * Validate optional token/request usage submitted on a runner result post.
 * Never throws on absent or null input; rejects malformed shapes with 400.
 */
export function validateUsageInput(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'usage must be an object');
  }
  const tokensObj =
    raw.tokens && typeof raw.tokens === 'object' && !Array.isArray(raw.tokens) ? raw.tokens : raw;
  const promptDetails =
    raw.prompt_tokens_details && typeof raw.prompt_tokens_details === 'object'
      ? raw.prompt_tokens_details
      : null;

  const input = readTokenInt(tokensObj, ['input', 'input_tokens', 'promptTokens', 'prompt_tokens']);
  const cacheRead =
    readTokenInt(tokensObj, [
      'cacheRead',
      'cache_read',
      'cacheReadTokens',
      'cache_read_tokens',
      'cache_read_input_tokens',
    ]) ?? readTokenInt(promptDetails, ['cached_tokens', 'cache_read_tokens']);
  const cacheWrite = readTokenInt(tokensObj, [
    'cacheWrite',
    'cache_write',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cache_creation_input_tokens',
    'cache_write_input_tokens',
  ]);
  const output = readTokenInt(tokensObj, [
    'output',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const total = readTokenInt(tokensObj, ['total', 'totalTokens', 'total_tokens']);
  const requests = readTokenInt(raw, ['requests', 'turns']);
  const failed = readTokenInt(raw, ['failed']);

  if (
    input == null &&
    cacheRead == null &&
    cacheWrite == null &&
    output == null &&
    total == null &&
    requests == null
  ) {
    throw new HttpError(400, 'usage must contain at least one non-negative token or request count');
  }

  const promptTokens = input ?? 0;
  const completionTokens = output ?? 0;
  const computedTotal =
    total ?? promptTokens + completionTokens + (cacheRead ?? 0) + (cacheWrite ?? 0);

  return {
    requests: requests ?? 0,
    ...(failed != null ? { failed } : {}),
    promptTokens,
    completionTokens,
    totalTokens: computedTotal,
    ...(cacheRead != null ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite != null ? { cacheWriteTokens: cacheWrite } : {}),
    cost: raw.cost === 'unknown' || raw.cost == null ? 'unknown' : raw.cost,
  };
}

function allUnderPrefix(paths, prefix) {
  return (
    Array.isArray(paths) &&
    paths.length > 0 &&
    paths.every((p) => typeof p === 'string' && p.startsWith(prefix))
  );
}

/**
 * Infer a lane target when none was explicitly provided.
 * Site preview pushes (`pullRequest === false`, `site-preview/*`, or `site/**` paths) always
 * resolve to `'site'` (L401). Dashboard, wiki, and kiosk paths infer their targets as well.
 */
export function inferLaneTarget({
  target = null,
  pullRequest = true,
  branch = '',
  owns = [],
  task = null,
} = {}) {
  if (typeof target === 'string' && target.trim()) return target.trim().toLowerCase();
  if (pullRequest === false) return 'site';
  if (typeof branch === 'string' && branch.startsWith('site-preview/')) return 'site';
  const opPaths =
    task?.kind === 'edit' && Array.isArray(task.ops)
      ? task.ops.map((op) => op?.path).filter((p) => typeof p === 'string' && p)
      : [];
  const paths = Array.isArray(owns) && owns.length > 0 ? owns : opPaths;
  if (allUnderPrefix(paths, 'site/')) return 'site';
  if (allUnderPrefix(paths, 'dashboards/')) return 'dashboard';
  if (allUnderPrefix(paths, 'wiki/')) return 'wiki';
  if (allUnderPrefix(paths, 'kiosk/')) return 'app-bundle';
  return null;
}

/**
 * Resolve a stable build identifier that ties child runs, retries, reviews, and site preview runs
 * together. Explicit `buildId` wins, then an inherited parent `buildId`, then `card:<cardId>`,
 * then `site:<runnerId>` for cardless site preview/build runs.
 */
export function resolveBuildId({
  buildId = null,
  parentBuildId = null,
  cardId = null,
  target = null,
  runnerId = null,
} = {}) {
  if (typeof buildId === 'string' && buildId.trim()) return buildId.trim();
  if (typeof parentBuildId === 'string' && parentBuildId.trim()) return parentBuildId.trim();
  if (typeof cardId === 'string' && cardId.trim()) return `card:${cardId.trim()}`;
  if (target === 'site' && typeof runnerId === 'string' && runnerId.trim()) {
    return `site:${runnerId.trim()}`;
  }
  return null;
}

function parseTimestampMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Elapsed wall-clock milliseconds for one run, or null when not yet known. */
export function computeElapsedMs(row) {
  const explicit = row?.elapsedMs ?? row?.elapsed_ms ?? row?.result?.elapsedMs;
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const n = Number(explicit);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  const start = parseTimestampMs(row?.createdAt ?? row?.created_at);
  const end = parseTimestampMs(row?.completedAt ?? row?.completed_at ?? row?.result?.reportedAt);
  if (start != null && end != null) return Math.max(0, Math.round(end - start));
  return null;
}

/**
 * Strictly positive metered USD for one run, or `null` when unknown / subscription / zero.
 * NEVER returns `0` for unknown spend (PRD F12).
 */
export function normalizeRunSpendUsd(row) {
  const candidates = [
    row?.result?.keySpendUsd,
    row?.result?.spendUsd,
    row?.keySpendUsd,
    row?.spendUsd,
    row?.costUsd,
  ];
  for (const cand of candidates) {
    if (cand === null || cand === undefined || cand === 'unknown') continue;
    const n = typeof cand === 'number' ? cand : Number(cand);
    if (Number.isFinite(n) && n > 0) return roundUsd4(n);
  }
  return null;
}

/**
 * Normalize one run's token and request usage into F12's `{ input, cacheRead, cacheWrite, output }`.
 * When no usage is recorded on the run, returns `{ known: false, requests: null, tokens: { all null } }`.
 */
export function normalizeRunTokens(row) {
  const usage = row?.result?.usage ?? row?.usage ?? null;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return {
      known: false,
      requests: null,
      tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
    };
  }
  const src =
    usage.tokens && typeof usage.tokens === 'object' && !Array.isArray(usage.tokens)
      ? usage.tokens
      : usage;
  const promptDetails =
    usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object'
      ? usage.prompt_tokens_details
      : null;

  const input = readTokenInt(src, ['input', 'input_tokens', 'promptTokens', 'prompt_tokens']);
  const cacheRead =
    readTokenInt(src, [
      'cacheRead',
      'cache_read',
      'cacheReadTokens',
      'cache_read_tokens',
      'cache_read_input_tokens',
    ]) ?? readTokenInt(promptDetails, ['cached_tokens', 'cache_read_tokens']);
  const cacheWrite = readTokenInt(src, [
    'cacheWrite',
    'cache_write',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cache_creation_input_tokens',
    'cache_write_input_tokens',
  ]);
  const output = readTokenInt(src, [
    'output',
    'output_tokens',
    'completionTokens',
    'completion_tokens',
  ]);
  const requests = readTokenInt(usage, ['requests', 'turns']);

  const anyPresent =
    input != null || cacheRead != null || cacheWrite != null || output != null || requests != null;
  if (!anyPresent) {
    return {
      known: false,
      requests: null,
      tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
    };
  }
  return {
    known: true,
    requests: requests ?? 0,
    tokens: {
      input: input ?? 0,
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      output: output ?? 0,
    },
  };
}

function validCommitSha(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!COMMIT_SHA_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/**
 * Latest valid git commit SHA produced by the build's ordered (oldest-first) runner rows.
 * Checks PR head SHA, preview push SHA, verify headSha, and direct sha fields on the newest
 * commit-producing run so a later content commit voids an earlier acceptance (L305, PL F9).
 */
export function latestCommitShaOf(orderedRows) {
  if (!Array.isArray(orderedRows)) return null;
  for (let i = orderedRows.length - 1; i >= 0; i -= 1) {
    const r = orderedRows[i];
    if (!r || typeof r !== 'object') continue;
    const candidates = [
      r.pr?.sha,
      r.result?.push?.sha,
      r.result?.pr?.sha,
      r.result?.verify?.headSha,
      r.result?.headSha,
      r.result?.sha,
      r.headSha,
      r.commitSha,
    ];
    for (const c of candidates) {
      const sha = validCommitSha(c);
      if (sha) return sha;
    }
  }
  return null;
}

function indexAcceptances(acceptances) {
  const bySlugAndId = new Map();
  const unscopedById = new Map();
  const isMap = acceptances instanceof Map;
  const isObj =
    !isMap && acceptances && typeof acceptances === 'object' && !Array.isArray(acceptances);

  if (Array.isArray(acceptances)) {
    for (const rec of acceptances) {
      if (!rec || typeof rec !== 'object') continue;
      const bid = String(rec.buildId ?? rec.build_id ?? '').trim();
      if (!bid) continue;
      const recSlug = String(rec.slug ?? '').trim();
      if (recSlug) bySlugAndId.set(`${recSlug}\0${bid}`, rec);
      else unscopedById.set(bid, rec);
    }
  }

  return function lookup(slug, buildId) {
    const cleanSlug = String(slug ?? '').trim();
    const cleanId = String(buildId ?? '').trim();
    if (!cleanId) return null;

    if (Array.isArray(acceptances)) {
      if (cleanSlug) {
        return bySlugAndId.get(`${cleanSlug}\0${cleanId}`) ?? unscopedById.get(cleanId) ?? null;
      }
      return unscopedById.get(cleanId) ?? null;
    }

    if (isMap || isObj) {
      const getKey = (k) =>
        isMap ? acceptances.get(k) : Object.hasOwn(acceptances, k) ? acceptances[k] : undefined;
      const cand = (cleanSlug ? getKey(`${cleanSlug}\0${cleanId}`) : undefined) ?? getKey(cleanId);
      if (!cand || typeof cand !== 'object') return null;
      const candSlug = String(cand.slug ?? '').trim();
      // Strict tenant isolation: a record bound to a slug NEVER matches a different slug or slugless build.
      if (candSlug && candSlug !== cleanSlug) return null;
      return cand;
    }

    return null;
  };
}

function projectBuildAcceptance(record, { slug = '', buildId = '', currentCommitSha = null } = {}) {
  const evaluated = evaluateAcceptance(record, {
    slug: slug || '',
    buildId: buildId || '',
    currentCommitSha: currentCommitSha || null,
  });
  const status =
    evaluated.status === 'accepted'
      ? 'accepted'
      : evaluated.status === 'voided'
        ? 'voided'
        : 'unaccepted';
  return {
    status,
    accepted: evaluated.accepted === true && status === 'accepted',
    commitSha: evaluated.commitSha || null,
    acceptedBy: evaluated.acceptedBy || null,
    role: evaluated.role || null,
    acceptedAt: evaluated.acceptedAt || null,
    voidedByCommit: evaluated.voidedByCommit || null,
  };
}

function emptyRollupBucket() {
  return {
    builds: 0,
    succeeded: 0,
    failed: 0,
    coderRuns: 0,
    changeRounds: 0,
    elapsedMs: null,
    _hasElapsed: false,
    _elapsedSum: 0,
    requests: null,
    _hasUsage: false,
    _requestsSum: 0,
    _inputSum: 0,
    _cacheReadSum: 0,
    _cacheWriteSum: 0,
    _outputSum: 0,
    _spendKnownCount: 0,
    _spendUnknownCount: 0,
    _meteredSum: 0,
    // L305 accepted-build counters and cost accumulators (only accepted builds enter the averages).
    _acceptedBuilds: 0,
    _voidedBuilds: 0,
    _unacceptedBuilds: 0,
    _acceptedCoderRunsSum: 0,
    _acceptedChangeRoundsSum: 0,
    _acceptedElapsedCount: 0,
    _acceptedElapsedSum: 0,
    _acceptedUsageCount: 0,
    _acceptedRequestsSum: 0,
    _acceptedInputSum: 0,
    _acceptedCacheReadSum: 0,
    _acceptedCacheWriteSum: 0,
    _acceptedOutputSum: 0,
    _acceptedSpendKnownCount: 0,
    _acceptedSpendSum: 0,
  };
}

function addBuildToBucket(bucket, build) {
  bucket.builds += 1;
  if (build.outcome === 'succeeded' || build.outcome === 'accepted') bucket.succeeded += 1;
  else if (
    build.outcome === 'failed' ||
    build.outcome === 'timed-out' ||
    build.outcome === 'stopped'
  ) {
    bucket.failed += 1;
  }
  bucket.coderRuns += build.coderRuns;
  bucket.changeRounds += build.changeRounds;
  if (build.elapsedMs != null) {
    bucket._hasElapsed = true;
    bucket._elapsedSum += build.elapsedMs;
  }
  if (build.requests != null) {
    bucket._hasUsage = true;
    bucket._requestsSum += build.requests;
    bucket._inputSum += build.tokens.input ?? 0;
    bucket._cacheReadSum += build.tokens.cacheRead ?? 0;
    bucket._cacheWriteSum += build.tokens.cacheWrite ?? 0;
    bucket._outputSum += build.tokens.output ?? 0;
  }
  if (build.spendUsd != null) {
    bucket._spendKnownCount += 1;
    bucket._meteredSum += build.spendUsd;
  } else {
    bucket._spendUnknownCount += 1;
    if (build.meteredSpendUsd != null) bucket._meteredSum += build.meteredSpendUsd;
  }

  const accStatus = build.acceptance?.status;
  if (build.acceptance?.accepted === true && accStatus === 'accepted') {
    bucket._acceptedBuilds += 1;
    bucket._acceptedCoderRunsSum += build.coderRuns;
    bucket._acceptedChangeRoundsSum += build.changeRounds;
    if (build.elapsedMs != null) {
      bucket._acceptedElapsedCount += 1;
      bucket._acceptedElapsedSum += build.elapsedMs;
    }
    if (build.requests != null) {
      bucket._acceptedUsageCount += 1;
      bucket._acceptedRequestsSum += build.requests;
      bucket._acceptedInputSum += build.tokens.input ?? 0;
      bucket._acceptedCacheReadSum += build.tokens.cacheRead ?? 0;
      bucket._acceptedCacheWriteSum += build.tokens.cacheWrite ?? 0;
      bucket._acceptedOutputSum += build.tokens.output ?? 0;
    }
    if (build.spendUsd != null) {
      bucket._acceptedSpendKnownCount += 1;
      bucket._acceptedSpendSum += build.spendUsd;
    }
  } else if (accStatus === 'voided') {
    bucket._voidedBuilds += 1;
  } else {
    bucket._unacceptedBuilds += 1;
  }
}

function finalizeCostPerAcceptedBuild(bucket) {
  const n = bucket._acceptedBuilds;
  if (n <= 0) return null;
  const hasUsage = bucket._acceptedUsageCount > 0;
  const totalTokensSum =
    bucket._acceptedInputSum +
    bucket._acceptedCacheReadSum +
    bucket._acceptedCacheWriteSum +
    bucket._acceptedOutputSum;
  // Unknown/subscription spend on ANY accepted build keeps spendUsd null (NEVER 0).
  const spendUsd =
    bucket._acceptedSpendKnownCount === n ? roundUsd4(bucket._acceptedSpendSum / n) : null;
  return {
    usageScope: USAGE_SCOPE_RUNNER_ONLY,
    tokens: hasUsage
      ? {
          input: round2(bucket._acceptedInputSum / n),
          cacheRead: round2(bucket._acceptedCacheReadSum / n),
          cacheWrite: round2(bucket._acceptedCacheWriteSum / n),
          output: round2(bucket._acceptedOutputSum / n),
          total: round2(totalTokensSum / n),
        }
      : { input: null, cacheRead: null, cacheWrite: null, output: null, total: null },
    requests: hasUsage ? round2(bucket._acceptedRequestsSum / n) : null,
    spendUsd,
    coderRuns: round2(bucket._acceptedCoderRunsSum / n),
    changeRounds: round2(bucket._acceptedChangeRoundsSum / n),
    elapsedMs:
      bucket._acceptedElapsedCount > 0
        ? Math.round(bucket._acceptedElapsedSum / bucket._acceptedElapsedCount)
        : null,
  };
}

function finalizeAcceptedRollup(bucket) {
  return {
    totalBuilds: bucket.builds,
    acceptedBuilds: bucket._acceptedBuilds,
    voidedBuilds: bucket._voidedBuilds,
    unacceptedBuilds: bucket._unacceptedBuilds,
    costPerAcceptedBuild: finalizeCostPerAcceptedBuild(bucket),
  };
}

function finalizeBucket(bucket) {
  const spendUsd =
    bucket._spendKnownCount > 0 && bucket._spendUnknownCount === 0
      ? roundUsd4(bucket._meteredSum)
      : null;
  const out = {
    builds: bucket.builds,
    succeeded: bucket.succeeded,
    failed: bucket.failed,
    coderRuns: bucket.coderRuns,
    changeRounds: bucket.changeRounds,
    elapsedMs: bucket._hasElapsed ? bucket._elapsedSum : null,
    requests: bucket._hasUsage ? bucket._requestsSum : null,
    tokens: bucket._hasUsage
      ? {
          input: bucket._inputSum,
          cacheRead: bucket._cacheReadSum,
          cacheWrite: bucket._cacheWriteSum,
          output: bucket._outputSum,
        }
      : { input: null, cacheRead: null, cacheWrite: null, output: null },
    spendUsd,
    acceptedBuilds: bucket._acceptedBuilds,
    voidedBuilds: bucket._voidedBuilds,
    unacceptedBuilds: bucket._unacceptedBuilds,
    costPerAcceptedBuild: finalizeCostPerAcceptedBuild(bucket),
  };
  if (spendUsd === null && bucket._meteredSum > 0) {
    out.meteredSpendUsd = roundUsd4(bucket._meteredSum);
  }
  return out;
}

function parentIdOf(row) {
  return (
    row?.parentRunId ??
    row?.parent_run_id ??
    row?.task?.parent?.runnerId ??
    row?.supersedesRunnerId ??
    row?.supersedes_runner_id ??
    null
  );
}

function targetOf(row) {
  return inferLaneTarget({
    target: row?.target ?? null,
    pullRequest: row?.pullRequest ?? row?.pull_request ?? true,
    branch: row?.branch ?? '',
    owns: row?.owns ?? [],
    task: row?.task ?? null,
  });
}

function resolveGroupKey(row, byId) {
  const visited = new Set();
  let cur = row;
  let firstExplicit = null;
  let firstCardId = null;
  let rootId = row?.id || null;
  let rootTarget = targetOf(row);

  while (cur) {
    if (cur.id) {
      if (visited.has(cur.id)) break;
      visited.add(cur.id);
      rootId = cur.id;
    }
    const explicitBuild = cur.buildId ?? cur.build_id;
    if (!firstExplicit && typeof explicitBuild === 'string' && explicitBuild.trim()) {
      firstExplicit = explicitBuild.trim();
    }
    const cid = cur.cardId ?? cur.card_id;
    if (!firstCardId && typeof cid === 'string' && cid.trim()) {
      firstCardId = cid.trim();
    }
    const t = targetOf(cur);
    if (t) rootTarget = t;

    const pid = parentIdOf(cur);
    if (pid && byId.has(pid) && !visited.has(pid)) {
      const parent = byId.get(pid);
      // Never link parent/child runs across different tenants.
      if (cur.slug && parent?.slug && cur.slug !== parent.slug) break;
      cur = parent;
    } else {
      break;
    }
  }

  if (firstExplicit) return firstExplicit;
  if (firstCardId) return `card:${firstCardId}`;
  if (rootTarget === 'site' && rootId) return `site:${rootId}`;
  return rootId ? `run:${rootId}` : 'run:unknown';
}

/**
 * Compute the deduplicated list of canonical build IDs for a set of runner rows so callers
 * can batch-fetch L303 acceptance records in one query without N+1 round-trips (L305).
 */
export function buildIdsForRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byId = new Map();
  for (const row of list) {
    if (row?.id) byId.set(row.id, row);
  }
  const ids = new Set();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const key = resolveGroupKey(row, byId);
    if (key) ids.add(key);
  }
  return [...ids];
}

/**
 * Group runner rows into per-build ledger records, join L303 commit-bound acceptance records,
 * and compute cost per build and cost per accepted build (L217, L305, L401; PL G3, F9, F12).
 *
 * Grouping rules:
 * - Explicit `buildId` groups rows directly.
 * - A child run linked via `parentRunId`, `task.parent.runnerId`, or `supersedesRunnerId`
 *   transitively joins its ancestor's build group (cycle-safe, same-tenant only).
 * - Runs sharing a `cardId` (without distinct explicit buildIds) group under `card:<cardId>`.
 * - Site preview pushes (`pullRequest === false`, `site-preview/*`, or `target === 'site'`)
 *   group under their `buildId`, `card:<cardId>`, or `site:<runnerId>` with `target: 'site'`.
 * - Any remaining standalone runner row groups under `run:<runnerId>`.
 * - Multi-tenant queries isolate identical `buildId`s by `(slug, buildId)`.
 *
 * Usage and spend rules:
 * - Always labeled `usageScope: 'runner_only'` (Q15).
 * - Unknown / subscription spend stays `null` (NEVER `0`).
 * - Unavailable token/request usage stays `null` (NEVER `0`).
 * - Unaccepted and voided builds are excluded from `acceptedBuilds` and `costPerAcceptedBuild`.
 */
export function summarizeBuilds(
  rows,
  {
    reviews = [],
    acceptances = null,
    from = null,
    to = null,
    target = null,
    track = null,
    cardId = null,
    buildId = null,
  } = {},
) {
  const list = Array.isArray(rows) ? rows : [];
  const reviewList = Array.isArray(reviews) ? reviews : [];
  const lookupAcceptance = indexAcceptances(acceptances);

  // Index rows by runner id for transitive parent resolution.
  const byId = new Map();
  for (const row of list) {
    if (row?.id) byId.set(row.id, row);
  }

  // Index reviews by runnerId.
  const reviewsByRunner = new Map();
  for (const rev of reviewList) {
    const rid = rev?.runnerId ?? rev?.runner_id;
    if (!rid) continue;
    const arr = reviewsByRunner.get(rid) || [];
    arr.push(rev);
    reviewsByRunner.set(rid, arr);
  }

  // Group rows by (slug, canonical build key) so multi-tenant hub queries never collide.
  const groups = new Map();
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const key = resolveGroupKey(row, byId);
    const rowSlug = typeof row.slug === 'string' ? row.slug.trim() : '';
    const compositeKey = `${rowSlug}\0${key}`;
    let entry = groups.get(compositeKey);
    if (!entry) {
      entry = { buildId: key, rows: [] };
      groups.set(compositeKey, entry);
    }
    entry.rows.push(row);
  }

  const builds = [];
  for (const { buildId: key, rows: groupRows } of groups.values()) {
    // Sort chronologically (oldest first) so latest run sets outcome/review/commit cleanly.
    const ordered = [...groupRows].sort((a, b) => {
      const ta = parseTimestampMs(a?.createdAt ?? a?.created_at) ?? 0;
      const tb = parseTimestampMs(b?.createdAt ?? b?.created_at) ?? 0;
      if (ta !== tb) return ta - tb;
      return String(a?.id || '').localeCompare(String(b?.id || ''));
    });

    const runIds = ordered.map((r) => r.id).filter(Boolean);
    const runIdSet = new Set(runIds);

    let slug = null;
    let card = null;
    let resolvedCardId = null;
    let resolvedTarget = null;
    let resolvedTrack = null;
    let externalParentRunId = null;
    const childRunIds = [];
    const reviewIdSet = new Set();
    let latestReviewId = null;
    let countedLlmRuns = 0;
    let explicitCoderRuns = 0;
    let explicitChangeRounds = 0;
    let reviewChangeRounds = 0;
    let checkFixRounds = 0;
    let elapsedSum = 0;
    let hasElapsed = false;
    let hasUsage = false;
    let requestsSum = 0;
    let inputSum = 0;
    let cacheReadSum = 0;
    let cacheWriteSum = 0;
    let outputSum = 0;
    let meteredSum = 0;
    let hasMetered = false;
    let hasUnknownSpend = false;
    let startedAtMs = null;
    let completedAtMs = null;

    for (const r of ordered) {
      if (!slug && r.slug) slug = r.slug;
      if (!card && r.card) card = r.card;
      const cid = r.cardId ?? r.card_id ?? null;
      if (!resolvedCardId && cid) resolvedCardId = cid;
      const t = targetOf(r);
      if (!resolvedTarget && t) resolvedTarget = t;
      const tr = r.track ?? null;
      if (!resolvedTrack && tr) resolvedTrack = tr;

      const pid = parentIdOf(r);
      if (pid) {
        if (runIdSet.has(pid)) {
          if (r.id && !childRunIds.includes(r.id)) childRunIds.push(r.id);
        } else if (!externalParentRunId) {
          externalParentRunId = pid;
        }
      }

      const rowReviewId = r.reviewId ?? r.review_id ?? null;
      if (rowReviewId) {
        reviewIdSet.add(rowReviewId);
        latestReviewId = rowReviewId;
      }

      const tiedReviews = r.id ? reviewsByRunner.get(r.id) || [] : [];
      for (const rev of tiedReviews) {
        if (rev.id) {
          reviewIdSet.add(rev.id);
          latestReviewId = rev.id;
        }
        if (rev.status === 'changes-requested' || rev.verdict === 'request_changes') {
          reviewChangeRounds += 1;
        }
      }

      const isLlm = r.task?.kind === 'llm';
      if (isLlm) countedLlmRuns += 1;
      const cr = r.coderRuns ?? r.coder_runs;
      if (isNonNegativeInt(Number(cr)) && cr != null) {
        explicitCoderRuns = Math.max(explicitCoderRuns, Number(cr));
      }

      const chg = r.changeRounds ?? r.change_rounds;
      if (isNonNegativeInt(Number(chg)) && chg != null) {
        explicitChangeRounds = Math.max(explicitChangeRounds, Number(chg));
      }
      const cfr = r.checkFixRounds ?? r.check_fix_rounds;
      if (isNonNegativeInt(Number(cfr)) && cfr != null) {
        checkFixRounds = Math.max(checkFixRounds, Number(cfr));
      }

      const el = computeElapsedMs(r);
      if (el != null) {
        hasElapsed = true;
        elapsedSum += el;
      }

      const createdMs = parseTimestampMs(r.createdAt ?? r.created_at);
      if (createdMs != null && (startedAtMs == null || createdMs < startedAtMs)) {
        startedAtMs = createdMs;
      }
      const doneMs = parseTimestampMs(r.completedAt ?? r.completed_at ?? r.result?.reportedAt);
      if (doneMs != null && (completedAtMs == null || doneMs > completedAtMs)) {
        completedAtMs = doneMs;
      }

      const tok = normalizeRunTokens(r);
      if (tok.known) {
        hasUsage = true;
        requestsSum += tok.requests ?? 0;
        inputSum += tok.tokens.input ?? 0;
        cacheReadSum += tok.tokens.cacheRead ?? 0;
        cacheWriteSum += tok.tokens.cacheWrite ?? 0;
        outputSum += tok.tokens.output ?? 0;
      }

      const usd = normalizeRunSpendUsd(r);
      if (usd != null) {
        hasMetered = true;
        meteredSum += usd;
      } else if (isLlm || tok.known || !hasMetered) {
        // Subscription LLM runs, runs with usage but no dollars, and unmetered site/edit runs
        // keep spend unknown (never 0).
        hasUnknownSpend = true;
      }
    }

    // If any LLM run in the build had unknown spend (subscription path), or no run had metered
    // spend, total build spendUsd MUST stay null (never 0!). If a build has metered LLM run(s)
    // alongside a non-LLM edit step that had no token usage, only LLM/usage runs count toward
    // unknown-spend taint.
    let anyLlmOrUsageUnknown = false;
    for (const r of ordered) {
      const usd = normalizeRunSpendUsd(r);
      if (usd != null) continue;
      const isLlm = r.task?.kind === 'llm';
      const tok = normalizeRunTokens(r);
      if (isLlm || tok.known) {
        anyLlmOrUsageUnknown = true;
        break;
      }
    }
    const spendUsd = hasMetered && !anyLlmOrUsageUnknown ? roundUsd4(meteredSum) : null;

    const latest = ordered[ordered.length - 1];
    const outcome = latest?.outcome || latest?.status || 'unknown';
    const coderRuns = Math.max(countedLlmRuns, explicitCoderRuns);
    const changeRounds = Math.max(reviewChangeRounds, explicitChangeRounds, checkFixRounds);
    const latestCommitSha = latestCommitShaOf(ordered);
    const acceptanceRecord = lookupAcceptance(slug, key);
    const acceptance = projectBuildAcceptance(acceptanceRecord, {
      slug: slug || '',
      buildId: key,
      currentCommitSha: latestCommitSha,
    });

    const item = {
      buildId: key,
      slug,
      card,
      cardId: resolvedCardId,
      target: resolvedTarget,
      track: resolvedTrack,
      parentRunId: externalParentRunId,
      childRunIds,
      runIds,
      reviewId: latestReviewId,
      reviewIds: [...reviewIdSet],
      runs: ordered.length,
      coderRuns,
      changeRounds,
      elapsedMs: hasElapsed ? elapsedSum : null,
      outcome,
      tokens: hasUsage
        ? {
            input: inputSum,
            cacheRead: cacheReadSum,
            cacheWrite: cacheWriteSum,
            output: outputSum,
          }
        : { input: null, cacheRead: null, cacheWrite: null, output: null },
      requests: hasUsage ? requestsSum : null,
      spendUsd,
      ...(spendUsd === null && hasMetered && hasUnknownSpend
        ? { meteredSpendUsd: roundUsd4(meteredSum) }
        : {}),
      usageScope: USAGE_SCOPE_RUNNER_ONLY,
      acceptance,
      startedAt: startedAtMs != null ? new Date(startedAtMs).toISOString() : null,
      completedAt: completedAtMs != null ? new Date(completedAtMs).toISOString() : null,
    };

    if (target && item.target !== target) continue;
    if (track && item.track !== track) continue;
    if (cardId && item.cardId !== cardId) continue;
    if (buildId && item.buildId !== buildId) continue;
    builds.push(item);
  }

  // Newest started build first, deterministic tie-break on buildId then slug.
  builds.sort((a, b) => {
    const ta = parseTimestampMs(a.startedAt) ?? 0;
    const tb = parseTimestampMs(b.startedAt) ?? 0;
    if (ta !== tb) return tb - ta;
    const byBuild = a.buildId.localeCompare(b.buildId);
    if (byBuild !== 0) return byBuild;
    return String(a.slug || '').localeCompare(String(b.slug || ''));
  });

  const overallBucket = emptyRollupBucket();
  const targetBuckets = new Map();
  const trackBuckets = new Map();
  for (const b of builds) {
    addBuildToBucket(overallBucket, b);

    const tKey = b.target || 'unspecified';
    const tb = targetBuckets.get(tKey) || emptyRollupBucket();
    addBuildToBucket(tb, b);
    targetBuckets.set(tKey, tb);

    const trKey = b.track || 'unspecified';
    const trb = trackBuckets.get(trKey) || emptyRollupBucket();
    addBuildToBucket(trb, b);
    trackBuckets.set(trKey, trb);
  }

  const byTarget = {};
  const acceptedByTarget = {};
  for (const k of [...targetBuckets.keys()].sort()) {
    const bucket = targetBuckets.get(k);
    byTarget[k] = finalizeBucket(bucket);
    acceptedByTarget[k] = finalizeAcceptedRollup(bucket);
  }
  const byTrack = {};
  const acceptedByTrack = {};
  for (const k of [...trackBuckets.keys()].sort()) {
    const bucket = trackBuckets.get(k);
    byTrack[k] = finalizeBucket(bucket);
    acceptedByTrack[k] = finalizeAcceptedRollup(bucket);
  }

  const fromIso = from ? new Date(from).toISOString() : null;
  const toIso = to ? new Date(to).toISOString() : null;
  const overallAccepted = finalizeAcceptedRollup(overallBucket);

  return {
    usageScope: USAGE_SCOPE_RUNNER_ONLY,
    note: 'Build cost counts runner usage only; seat usage is reported separately per day.',
    range: { from: fromIso, to: toIso },
    totalBuilds: builds.length,
    acceptedBuilds: overallAccepted.acceptedBuilds,
    voidedBuilds: overallAccepted.voidedBuilds,
    unacceptedBuilds: overallAccepted.unacceptedBuilds,
    costPerAcceptedBuild: overallAccepted.costPerAcceptedBuild,
    acceptedSummary: {
      usageScope: USAGE_SCOPE_RUNNER_ONLY,
      ...overallAccepted,
      byTarget: acceptedByTarget,
      byTrack: acceptedByTrack,
    },
    byTarget,
    byTrack,
    builds,
  };
}

// ---------------------------------------------------------------------------
// L220: Daily seat spend and tokens per day by date range (PRD Q15a)
// ---------------------------------------------------------------------------

function seatBucketNew() {
  return {
    requests: 0,
    tokens: 0,
    _meteredUsd: 0,
    _hasKnown: false,
    _hasUnknown: false,
  };
}

function addSeatEntry(bucket, entry) {
  const reqs = Number(entry.requests) || 0;
  const toks = Number(entry.tokens) || 0;
  bucket.requests += reqs;
  bucket.tokens += toks;

  const rawUsd = entry.spendUsd;
  const explicitlyUnknown =
    rawUsd === null ||
    rawUsd === undefined ||
    rawUsd === 'unknown' ||
    entry.spendUnknown === true ||
    entry.subscription === true;
  const numUsd = explicitlyUnknown ? NaN : Number(rawUsd);
  const zeroWithActivity = Number.isFinite(numUsd) && numUsd <= 0 && (reqs > 0 || toks > 0);

  if (explicitlyUnknown || !Number.isFinite(numUsd) || numUsd < 0 || zeroWithActivity) {
    bucket._hasUnknown = true;
  } else if (numUsd > 0) {
    bucket._hasKnown = true;
    bucket._meteredUsd += numUsd;
  }
}

function finalizeSeatBucket(bucket) {
  const spendUsd = bucket._hasKnown && !bucket._hasUnknown ? roundUsd6(bucket._meteredUsd) : null;
  const out = {
    spendUsd,
    requests: bucket.requests,
    tokens: bucket.tokens,
  };
  if (spendUsd === null && bucket._hasKnown && bucket._meteredUsd > 0) {
    out.meteredSpendUsd = roundUsd6(bucket._meteredUsd);
  }
  return out;
}

/**
 * Pure daily seat spend & tokens aggregator (L220, Q15a).
 * Each entry has `{ day: 'YYYY-MM-DD', seat: string, spendUsd: number|null, requests: number, tokens: number }`.
 * Unknown dollars stay `null` (NEVER `0`).
 */
export function summarizeDailySeatSpend(
  entries,
  { slug = null, from = null, to = null, source = 'direct', truncated = false } = {},
) {
  const startDate =
    typeof from === 'string' && DATE_RE.test(from.slice(0, 10))
      ? from.slice(0, 10)
      : from instanceof Date
        ? utcDate(from.getTime())
        : null;
  const endDate =
    typeof to === 'string' && DATE_RE.test(to.slice(0, 10))
      ? to.slice(0, 10)
      : to instanceof Date
        ? utcDate(to.getTime())
        : null;

  const byDay = new Map();
  const seatTotals = new Map();
  const grandTotal = seatBucketNew();

  for (const e of entries || []) {
    if (!e || typeof e !== 'object') continue;
    const day = typeof e.day === 'string' ? e.day.slice(0, 10) : '';
    if (!DATE_RE.test(day)) continue;
    if (startDate && day < startDate) continue;
    if (endDate && day > endDate) continue;
    const seat = typeof e.seat === 'string' && e.seat.trim() ? e.seat.trim() : UNATTRIBUTED;

    let dayEntry = byDay.get(day);
    if (!dayEntry) {
      dayEntry = { total: seatBucketNew(), seats: new Map() };
      byDay.set(day, dayEntry);
    }
    const sb = dayEntry.seats.get(seat) || seatBucketNew();
    addSeatEntry(sb, e);
    dayEntry.seats.set(seat, sb);
    addSeatEntry(dayEntry.total, e);

    const st = seatTotals.get(seat) || seatBucketNew();
    addSeatEntry(st, e);
    seatTotals.set(seat, st);

    addSeatEntry(grandTotal, e);
  }

  const days = [...byDay.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((day) => {
      const d = byDay.get(day);
      const bySeat = {};
      const seats = [...d.seats.keys()]
        .sort((a, b) => a.localeCompare(b))
        .map((seat) => {
          const fin = finalizeSeatBucket(d.seats.get(seat));
          bySeat[seat] = fin;
          return { seat, ...fin };
        });
      return {
        day,
        ...finalizeSeatBucket(d.total),
        bySeat,
        seats,
      };
    });

  const bySeat = {};
  for (const seat of [...seatTotals.keys()].sort((a, b) => a.localeCompare(b))) {
    bySeat[seat] = finalizeSeatBucket(seatTotals.get(seat));
  }

  return {
    usageScope: USAGE_SCOPE_SEAT_DAILY,
    note: 'Daily seat usage reported beside the run ledger (Q15a); not attributed to individual builds.',
    slug: slug || null,
    source,
    range: { from: startDate, to: endDate },
    truncated: Boolean(truncated),
    days,
    bySeat,
    totals: finalizeSeatBucket(grandTotal),
  };
}

function isNonSeatKeyAlias(alias) {
  if (!alias || typeof alias !== 'string') return false;
  if (alias.startsWith('runner-') || alias === 'reviewer') return true;
  if (alias.endsWith('-chat')) return true;
  return false;
}

function aliasMatchesSeatScope(alias, { slug, slugs, hubSlug }) {
  if (isNonSeatKeyAlias(alias)) return false;
  if (!slug) {
    // Fleet/hub-wide: accept hub-agents and exact tenant-<slug> gateway keys (or any non-runner/chat key).
    if (!alias) return false;
    return gatewayTenantOfAlias(alias, slugs, hubSlug) !== null;
  }
  if (slug === hubSlug) {
    return alias === HUB_AGENTS_KEY;
  }
  return alias === `tenant-${slug}`;
}

function resolveSeatDateRange({ from = null, to = null, now = Date.now } = {}) {
  const nowMs = now();
  const isBareDate = (v) => typeof v === 'string' && DATE_RE.test(v.trim());

  let fromMs = from instanceof Date ? from.getTime() : from ? Date.parse(String(from)) : null;
  let toMs = to instanceof Date ? to.getTime() : to ? Date.parse(String(to)) : null;

  if (fromMs != null && !Number.isFinite(fromMs))
    throw new HttpError(400, 'invalid from timestamp');
  if (toMs != null && !Number.isFinite(toMs)) throw new HttpError(400, 'invalid to timestamp');
  if (to != null && isBareDate(to)) {
    toMs = Date.parse(`${String(to).trim()}T23:59:59.999Z`);
  }

  if (fromMs == null && toMs == null) {
    toMs = nowMs;
    fromMs = nowMs - (DEFAULT_SEAT_WINDOW_DAYS - 1) * DAY_MS;
  } else if (fromMs == null) {
    fromMs = toMs - (DEFAULT_SEAT_WINDOW_DAYS - 1) * DAY_MS;
  } else if (toMs == null) {
    toMs = Math.max(nowMs, fromMs);
  }
  if (toMs < fromMs) throw new HttpError(400, 'to must not be before from');

  return {
    fromMs,
    toMs,
    startDate: utcDate(fromMs),
    endDate: utcDate(toMs),
  };
}

/**
 * Read daily seat spend and tokens over [from, to] from LiteLLM daily aggregates (primary) or
 * LiteLLM spend logs (fallback), keeping unknown dollars as `null` (never `0`).
 */
export async function readDailySeatSpend({
  slug = null,
  from = null,
  to = null,
  aggregate = null,
  spend = null,
  slugs = [],
  hubSlug = 'hub',
  now = Date.now,
} = {}) {
  if (!aggregate?.enabled && !spend?.enabled) {
    throw new HttpError(
      503,
      'seat spend is not configured (LITELLM_ADMIN_KEY for daily aggregates, LITELLM_SPEND_KEY for spend logs)',
    );
  }
  const { fromMs, toMs, startDate, endDate } = resolveSeatDateRange({ from, to, now });
  const allSlugs = [...new Set([...(slugs || []), ...(slug ? [slug] : [])])];
  const orderedSlugs = [...allSlugs].sort((a, b) => b.length - a.length);

  // 1. Primary: SpendAggregate (`/user/daily/activity` + `/tag/daily/activity`).
  if (aggregate?.enabled) {
    try {
      const agg = await aggregate.rowsFor(startDate, endDate);
      const dayTotals = new Map();
      for (const r of agg.rows || []) {
        if (!aliasMatchesSeatScope(r.keyAlias, { slug, slugs: allSlugs, hubSlug })) continue;
        const b = dayTotals.get(r.day) || { spendUsd: 0, requests: 0, tokens: 0 };
        b.spendUsd += r.spendUsd || 0;
        b.requests += r.requests || 0;
        b.tokens += r.tokens || 0;
        dayTotals.set(r.day, b);
      }

      const entries = [];
      let truncated = Boolean(agg.truncated);
      const coveredByDay = new Map();

      if (typeof aggregate.tagsFor === 'function') {
        const tags = await aggregate.tagsFor(startDate, endDate, agg.aliases || {});
        if (tags?.truncated) truncated = true;
        for (const e of tags?.entries || []) {
          const cls = classifySpendTag(e.tag);
          if (cls?.kind !== 'agent') continue;
          if (!aliasMatchesSeatScope(e.keyAlias, { slug, slugs: allSlugs, hubSlug })) continue;
          const tenant = tenantOfKeyAlias(e.keyAlias, orderedSlugs, hubSlug);
          if (slug && tenant !== slug) continue;
          entries.push({
            day: e.day,
            seat: cls.id,
            spendUsd: e.spendUsd,
            requests: e.requests,
            tokens: e.tokens,
          });
          const cov = coveredByDay.get(e.day) || { spendUsd: 0, requests: 0, tokens: 0 };
          cov.spendUsd += Number(e.spendUsd) || 0;
          cov.requests += Number(e.requests) || 0;
          cov.tokens += Number(e.tokens) || 0;
          coveredByDay.set(e.day, cov);
        }
      }

      // Add any untagged gateway remainder per day under `unattributed` so daily totals match.
      for (const [day, tot] of dayTotals.entries()) {
        const cov = coveredByDay.get(day) || { spendUsd: 0, requests: 0, tokens: 0 };
        const remSpend = roundUsd6(Math.max(0, tot.spendUsd - cov.spendUsd));
        const remReqs = Math.max(0, tot.requests - cov.requests);
        const remToks = Math.max(0, tot.tokens - cov.tokens);
        if (remSpend > 1e-9 || remReqs > 0 || remToks > 0) {
          entries.push({
            day,
            seat: UNATTRIBUTED,
            spendUsd: remSpend > 0 ? remSpend : null,
            requests: remReqs,
            tokens: remToks,
          });
        }
      }

      return summarizeDailySeatSpend(entries, {
        slug,
        from: startDate,
        to: endDate,
        source: 'aggregate',
        truncated,
      });
    } catch (err) {
      if (!spend?.enabled) throw err;
    }
  }

  // 2. Fallback: SpendClient (`windowRollup` or `rowsFor`).
  const entries = [];
  let truncated = false;
  if (typeof spend.windowRollup === 'function') {
    const rollup = await spend.windowRollup(fromMs, toMs);
    truncated = Boolean(rollup?.truncated);
    for (const c of rollup?.cells || []) {
      if (isNonSeatKeyAlias(c.alias)) continue;
      if (slug) {
        const matchesAlias = aliasMatchesSeatScope(c.alias, { slug, slugs: allSlugs, hubSlug });
        const matchesTagged =
          !c.alias &&
          ((c.tenantTags || []).includes(`tenant:${slug}`) ||
            c.keyTenant === slug ||
            c.slugUser === slug ||
            c.slugEndUser === slug);
        if (!matchesAlias && !matchesTagged) continue;
      } else if (
        c.alias &&
        !aliasMatchesSeatScope(c.alias, { slug: null, slugs: allSlugs, hubSlug })
      ) {
        continue;
      }
      entries.push({
        day: c.day,
        seat: c.persona || UNATTRIBUTED,
        spendUsd: c.spend,
        requests: c.requests,
        tokens: c.total,
      });
    }
  } else if (typeof spend.rowsFor === 'function') {
    const res = await spend.rowsFor(fromMs, toMs);
    truncated = Boolean(res?.truncated);
    for (const r of res?.rows || []) {
      if (r.startMs !== null && (r.startMs < fromMs || r.startMs > toMs)) continue;
      const alias = r.metadata?.user_api_key_alias || '';
      if (isNonSeatKeyAlias(alias)) continue;
      if (slug) {
        const matchesAlias = aliasMatchesSeatScope(alias, { slug, slugs: allSlugs, hubSlug });
        const matchesTenant = !alias && rowMatchesTenant(r, slug);
        if (!matchesAlias && !matchesTenant) continue;
      } else if (alias && !aliasMatchesSeatScope(alias, { slug: null, slugs: allSlugs, hubSlug })) {
        continue;
      }
      entries.push({
        day: utcDate(r.startMs ?? toMs),
        seat: personaOfRow(r) || UNATTRIBUTED,
        spendUsd: r.spend,
        requests: 1,
        tokens: r.totalTokens,
      });
    }
  }

  return summarizeDailySeatSpend(entries, {
    slug,
    from: startDate,
    to: endDate,
    source: 'spend-logs',
    truncated,
  });
}
