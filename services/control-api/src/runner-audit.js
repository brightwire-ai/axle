// Secure software factory phase 9 (F6, F12). One append-only record per coding
// run. The control plane writes it. The coding agent has no API that updates
// it. The record stores scopes, aliases, and shas. It does not store the
// GitHub token, the model key, or the brief body.

import { createHash } from 'node:crypto';
import {
  CHECK_RESULTS_EVENT,
  EVIDENCE_RECORDED_EVENT,
  PREVIEW_RECORDED_EVENT,
  validateCheckResults,
  validatePreviewPush,
  validateVerifyEvidence,
} from './run-evidence.js';

export const AUDIT_RECORD_EVENT = 'runner.audit-record';

/** CI gaps on an unverified merge skip (F1). */
export const CI_MERGE_KINDS = Object.freeze(['missing', 'pending', 'failed']);

/** Review and approval gaps on an unverified merge skip (F1). */
export const REVIEW_MERGE_KINDS = Object.freeze(['review', 'sha', 'approval']);

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** sha256 of the policy that bound the run. Paths and flags only. No secrets. */
export function policyDigest(policy) {
  const body = {
    paths: Array.isArray(policy?.paths) ? [...policy.paths] : null,
    ops: Array.isArray(policy?.ops) ? [...policy.ops] : null,
    draft: policy?.draft === true,
    principals: Array.isArray(policy?.principals) ? [...policy.principals] : null,
    readyPaths: Array.isArray(policy?.readyPaths) ? [...policy.readyPaths] : null,
  };
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/** The runner container image digest, or '' when the template has none. */
export function imageDigestFromJob(manifest) {
  const containers = manifest?.spec?.template?.spec?.containers;
  const list = Array.isArray(containers) ? containers : [];
  const image = (list.find((c) => c?.name === 'runner') || list[0])?.image || '';
  const match = String(image).match(/@(sha256:[a-fA-F0-9]{64})$/);
  return match ? match[1] : '';
}

/** Permissions the claim will request. The token itself is not stored. */
export function tokenScopeRecord(permissions) {
  const out = {};
  for (const key of Object.keys(permissions || {}).sort()) {
    const value = permissions[key];
    if (typeof value === 'string' && value) out[key] = value;
  }
  return out;
}

/** Parent recorded by the control plane, never a line from the brief. */
export function parentRecord(task) {
  const parent = task?.parent;
  if (!parent || typeof parent !== 'object' || Array.isArray(parent)) return null;
  const cardId = typeof parent.cardId === 'string' && parent.cardId ? parent.cardId : null;
  const runnerId = typeof parent.runnerId === 'string' && parent.runnerId ? parent.runnerId : null;
  if (!cardId && !runnerId) return null;
  return { cardId, runnerId };
}

/**
 * The opening record. Checkpoint shas, the final sha, the pull request number,
 * and the model-key alias are filled by later append-only events that carry
 * the same run id. They are not an update of this object.
 */
export function openingRecord({
  runId,
  cardId = null,
  runnerId,
  parent = null,
  requester,
  repo,
  owns = [],
  tokenScopes,
  budgetUsd = null,
  model = '',
  imageDigest = '',
  coderVersion = '',
  policyDigest: digest,
  buildId = null,
  parentRunId = null,
  target = null,
  track = null,
}) {
  return {
    runId,
    cardId: cardId || null,
    runnerId,
    parent: parent || null,
    requester,
    repo,
    owns: Array.isArray(owns) ? [...owns] : [],
    tokenScopes: tokenScopeRecord(tokenScopes),
    modelKeyAlias: null,
    budgetUsd: budgetUsd ?? null,
    model: model || '',
    imageDigest: imageDigest || '',
    coderVersion: coderVersion || '',
    policyDigest: digest,
    checkpointShas: [],
    finalSha: null,
    pullRequestNumber: null,
    ...(buildId ? { buildId } : {}),
    ...(parentRunId ? { parentRunId } : {}),
    ...(target ? { target } : {}),
    ...(track ? { track } : {}),
  };
}

const CODING_TURN_EVENT = 'runner.coding-turn';
const CODING_TURN_FAILED_EVENT = 'runner.coding-turn-failed';
const TERMINAL_EVENTS = new Set([
  'runner.succeeded',
  'runner.failed',
  'runner.timed-out',
  'runner.cancelled',
]);
const TOKEN_SUMS = Object.freeze([
  ['prompt_tokens', 'promptTokens'],
  ['completion_tokens', 'completionTokens'],
  ['total_tokens', 'totalTokens'],
]);

/** A non-negative safe integer from a successful turn, or null. */
function countedTokens(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Parse a Date or ISO timestamp into epoch milliseconds, or null. */
function parseTimestampMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Strictly positive finite USD figure rounded to 4 decimals, or null (never 0). */
function positiveUsd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value * 10000) / 10000;
}

/**
 * Requests and tokens of this run's coding turns. Cost stays unknown: the turn
 * uses the subscription sign-ins. A run with no coding turn is null. Counts
 * only. Message content, error text, a token, and a header are not copied.
 */
function codingTurnUsageRecord(events, runId, runnerId = null) {
  let requests = 0;
  let failed = 0;
  const sums = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let hasCacheRead = false;
  let hasCacheWrite = false;
  for (const event of events) {
    const kind = event?.event;
    if (kind !== CODING_TURN_EVENT && kind !== CODING_TURN_FAILED_EVENT) continue;
    const data = event?.data || {};
    const matches = runId
      ? data.runId === runId
      : Boolean(runnerId && (data.runnerId === runnerId || event?.subject === runnerId));
    if (!matches) continue;
    requests += 1;
    if (kind === CODING_TURN_FAILED_EVENT) {
      failed += 1;
      continue;
    }
    const usage = data.usage;
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) continue;
    for (const [from, to] of TOKEN_SUMS) {
      const count = countedTokens(usage[from]);
      if (count != null) sums[to] += count;
    }
    const cacheRead =
      countedTokens(usage.cache_read_input_tokens) ??
      countedTokens(usage.cache_read_tokens) ??
      countedTokens(usage.prompt_tokens_details?.cached_tokens);
    if (cacheRead != null) {
      hasCacheRead = true;
      cacheReadTokens += cacheRead;
    }
    const cacheWrite =
      countedTokens(usage.cache_creation_input_tokens) ??
      countedTokens(usage.cache_write_input_tokens) ??
      countedTokens(usage.cache_write_tokens);
    if (cacheWrite != null) {
      hasCacheWrite = true;
      cacheWriteTokens += cacheWrite;
    }
  }
  if (!requests) return null;
  return {
    requests,
    failed,
    ...sums,
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheWrite ? { cacheWriteTokens } : {}),
    cost: 'unknown',
  };
}

/** Fold later boundary events into the opening record. Never writes. */
export function assembleRunRecord(opening, events = []) {
  const record = { ...opening, checkpointShas: [...(opening?.checkpointShas || [])] };
  const shas = new Set(record.checkpointShas.filter(Boolean));
  let alias = record.modelKeyAlias || null;
  let finalSha = record.finalSha || (record.kind === 'preview-push' ? record.sha || null : null);
  let pull = record.pullRequestNumber ?? null;
  let verify = null;
  let checkResults = null;
  let previewPush = null;
  let openingMs = null;
  let createdMs = null;
  let endMs = null;
  let keySpendUsd = null;
  let reportedSpendUsd = null;
  const list = Array.isArray(events) ? events : [];
  for (const event of list) {
    const data = event?.data || {};
    if (data.runId && record.runId && data.runId !== record.runId) continue;
    if (event?.event === AUDIT_RECORD_EVENT) {
      if (!record.runId || data.runId === record.runId) {
        const ts = parseTimestampMs(event.ts);
        if (ts != null && openingMs == null) openingMs = ts;
      }
    }
    if (event?.event === 'runner.created') {
      const ts = parseTimestampMs(event.ts);
      if (ts != null && createdMs == null) createdMs = ts;
    }
    if (event?.event === 'runner.progress' && data.sha) shas.add(String(data.sha));
    if (event?.event === 'runner.llm-key-minted' && data.alias) alias = String(data.alias);
    if (event?.event === 'runner.llm-key-revoked') {
      const usd = positiveUsd(data.spendUsd ?? data.keySpendUsd ?? data.costUsd);
      if (usd != null) keySpendUsd = usd;
    }
    if (TERMINAL_EVENTS.has(event?.event)) {
      const ts = parseTimestampMs(event.ts);
      if (ts != null) endMs = ts;
      if (event.event === 'runner.succeeded' || event.event === 'runner.failed') {
        if (data.sha) finalSha = String(data.sha);
        if (data.pullRequestNumber != null) pull = data.pullRequestNumber;
        else if (data.pr?.number) pull = data.pr.number;
      }
      const usd = positiveUsd(data.spendUsd ?? data.keySpendUsd ?? data.costUsd);
      if (usd != null) reportedSpendUsd = usd;
    }
    if (event?.event === EVIDENCE_RECORDED_EVENT && record.runId && data.runId === record.runId) {
      const parsed = validateVerifyEvidence(data);
      if (parsed) verify = parsed;
    }
    if (event?.event === PREVIEW_RECORDED_EVENT) {
      const matches =
        (record.runId && data.runId === record.runId) ||
        (record.runnerId && data.runnerId === record.runnerId);
      if (matches) {
        const parsed = validatePreviewPush(data);
        if (parsed) {
          previewPush = {
            runnerId: parsed.runnerId,
            sha: parsed.sha,
            ref: parsed.ref,
            repo: parsed.repo,
          };
          if (!finalSha) finalSha = parsed.sha;
        }
      }
    }
    if (event?.event === CHECK_RESULTS_EVENT) {
      const matches =
        (record.runId && data.runId === record.runId) ||
        (!data.runId && record.runnerId && data.runnerId === record.runnerId);
      if (matches) {
        const parsed = validateCheckResults(data);
        if (parsed) checkResults = parsed;
      }
    }
  }
  const startMs =
    openingMs ??
    createdMs ??
    parseTimestampMs(opening?.openedAt ?? opening?.createdAt ?? opening?.ts);
  if (startMs != null && endMs != null) {
    record.elapsedSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  }
  const meteredUsd =
    keySpendUsd ?? reportedSpendUsd ?? positiveUsd(opening?.costUsd ?? opening?.spendUsd);
  record.costUsd = meteredUsd != null ? meteredUsd : 'unknown';
  record.checkpointShas = [...shas];
  record.modelKeyAlias = alias;
  record.finalSha = finalSha;
  record.pullRequestNumber = pull;
  const usage = codingTurnUsageRecord(list, record.runId, record.runnerId);
  if (usage && meteredUsd != null) {
    usage.cost = meteredUsd;
  }
  record.usage = usage;
  if (verify) record.verify = verify;
  if (previewPush) {
    record.kind = 'preview-push';
    record.previewPush = previewPush;
  }
  if (checkResults) record.checkResults = checkResults;
  return record;
}
