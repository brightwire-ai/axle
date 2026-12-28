// Software Factory Phase 2 (unit S205, PRD decisions 28-30, N1, N2, N3).
// Strict allowlisted validator and append-only audit recorder for paired blind
// eval runs reported by tools/runner-eval.
//
// validateEvalRun never throws and returns a freshly constructed allowlisted
// object or null for malformed, oversized, or secret-bearing input. No tokens,
// API keys, model keys, brief text, or prompt bodies are ever stored.

import { HttpError } from './http.js';

export const EVAL_RECORDED_EVENT = 'sf.eval-recorded';
export const EVAL_REGRESSION_FLAGGED_EVENT = 'sf.eval-regression-flagged';
export const EVAL_BUDGET_STOPPED_EVENT = 'sf.eval-budget-stopped';

export const DEFAULT_EVAL_SCHEMA = 'runner-eval-compare.v1';
export const EVAL_STOP_REASONS = Object.freeze(['completed', 'budget_cap', 'error']);
export const EVAL_CAP_TRIGGERS = Object.freeze(['budget_usd', 'tokens', 'requests', 'monthly_cap']);

export const MAX_EVAL_INPUT_BYTES = 65536;
export const MAX_EVAL_RECORD_BYTES = 8192;
export const MAX_EVAL_ARMS = 8;
export const MAX_EVAL_REPEATS = 1000;
export const MAX_EVAL_TASKS = 10000;

const VALID_STOP_REASONS = new Set(EVAL_STOP_REASONS);
const VALID_CAP_TRIGGERS = new Set(EVAL_CAP_TRIGGERS);
const SCHEMA_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const EVAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ARM_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const SHA_RE = /^[0-9a-f]{40}$/i;
const MAX_TASK_ID_LENGTH = 128;
const MAX_ACTOR_LENGTH = 128;

const SECRET_PATTERNS = Object.freeze([
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])(?:axh|axt|axr|axm)_[A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{3,}/,
  /\bBearer\s+/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s/]+/i,
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function looksLikeSecret(str) {
  for (const re of SECRET_PATTERNS) {
    if (re.test(str)) return true;
  }
  return false;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isUnitInterval(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function readOwn(obj, ...keys) {
  for (const key of keys) {
    if (Object.hasOwn(obj, key)) return { present: true, value: obj[key] };
  }
  return { present: false, value: undefined };
}

function parseOptionalNonNegInt(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isNonNegativeInt(value)) return { ok: false, value: null };
  return { ok: true, value };
}

function parseOptionalNonNegNumber(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!isNonNegativeNumber(value)) return { ok: false, value: null };
  return { ok: true, value };
}

function parseArmTokens(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (isNonNegativeInt(raw)) return { ok: true, value: raw };
  if (!isPlainObject(raw)) return { ok: false, value: null };

  const inp = parseOptionalNonNegInt(raw.input);
  const out = parseOptionalNonNegInt(raw.output);
  const total = parseOptionalNonNegInt(raw.total);
  if (!inp.ok || !out.ok || !total.ok) return { ok: false, value: null };

  return {
    ok: true,
    value: {
      input: inp.value,
      output: out.value,
      total: total.value,
    },
  };
}

function parseArmCost(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (raw === 'unknown') return { ok: true, value: 'unknown' };
  if (isNonNegativeNumber(raw)) return { ok: true, value: raw };
  return { ok: false, value: null };
}

function parseArm(raw) {
  if (!isPlainObject(raw)) return null;

  const rateField = readOwn(raw, 'passRate', 'pass_rate');
  if (!rateField.present) return null;
  if (rateField.value !== null && !isUnitInterval(rateField.value)) return null;

  const tokensField = readOwn(raw, 'tokens');
  const parsedTokens = parseArmTokens(tokensField.value);
  if (!parsedTokens.ok) return null;

  const requestsField = readOwn(raw, 'requests');
  const parsedRequests = parseOptionalNonNegInt(requestsField.value);
  if (!parsedRequests.ok) return null;

  const costField = readOwn(raw, 'cost', 'costUsd', 'cost_usd');
  const parsedCost = parseArmCost(costField.value);
  if (!parsedCost.ok) return null;

  const out = {
    passRate: rateField.value,
    tokens: parsedTokens.value,
    requests: parsedRequests.value,
    cost: parsedCost.value,
  };

  for (const countKey of ['runs', 'passed', 'failed']) {
    if (Object.hasOwn(raw, countKey) && raw[countKey] !== undefined) {
      if (!isNonNegativeInt(raw[countKey])) return null;
      out[countKey] = raw[countKey];
    }
  }

  return out;
}

function parseCap(raw) {
  if (raw === undefined || raw === null) {
    return {
      ok: true,
      value: {
        maxBudgetUsd: null,
        maxTokens: null,
        maxRequests: null,
        monthlyCap: null,
      },
    };
  }
  if (!isPlainObject(raw)) return { ok: false, value: null };

  const maxBudgetUsd = parseOptionalNonNegNumber(
    readOwn(raw, 'maxBudgetUsd', 'max_budget_usd').value,
  );
  const maxTokens = parseOptionalNonNegInt(readOwn(raw, 'maxTokens', 'max_tokens').value);
  const maxRequests = parseOptionalNonNegInt(readOwn(raw, 'maxRequests', 'max_requests').value);
  const monthlyCap = parseOptionalNonNegNumber(
    readOwn(raw, 'monthlyCap', 'monthly_cap', 'monthlyCapUsd', 'monthly_cap_usd').value,
  );

  if (!maxBudgetUsd.ok || !maxTokens.ok || !maxRequests.ok || !monthlyCap.ok) {
    return { ok: false, value: null };
  }

  return {
    ok: true,
    value: {
      maxBudgetUsd: maxBudgetUsd.value,
      maxTokens: maxTokens.value,
      maxRequests: maxRequests.value,
      monthlyCap: monthlyCap.value,
    },
  };
}

function parseTaskCount(input) {
  const countField = readOwn(input, 'taskCount', 'task_count');
  if (countField.present && countField.value !== undefined) {
    if (
      !isNonNegativeInt(countField.value) ||
      countField.value < 1 ||
      countField.value > MAX_EVAL_TASKS
    ) {
      return null;
    }
    return countField.value;
  }

  const idsField = readOwn(input, 'task_ids', 'taskIds');
  if (idsField.present && Array.isArray(idsField.value)) {
    const ids = idsField.value;
    if (ids.length < 1 || ids.length > MAX_EVAL_TASKS) return null;
    for (let i = 0; i < ids.length; i += 1) {
      const tid = ids[i];
      if (
        typeof tid !== 'string' ||
        tid.length === 0 ||
        tid.length > MAX_TASK_ID_LENGTH ||
        hasControlChars(tid) ||
        looksLikeSecret(tid)
      ) {
        return null;
      }
    }
    return ids.length;
  }

  return null;
}

function sanitizeActor(actor) {
  if (typeof actor !== 'string') return 'control-api';
  const trimmed = actor.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ACTOR_LENGTH ||
    hasControlChars(trimmed) ||
    looksLikeSecret(trimmed)
  ) {
    return 'control-api';
  }
  return trimmed;
}

/**
 * Validate and sanitize an eval run report from tools/runner-eval.
 * Accepts both camelCase API payloads and raw runner-eval compare blind packets.
 * Strips all unlisted keys, rejects secret-shaped or malformed fields, and never throws.
 */
export function validateEvalRun(input) {
  try {
    if (!isPlainObject(input)) return null;

    const rawSerialized = JSON.stringify(input);
    if (
      typeof rawSerialized !== 'string' ||
      Buffer.byteLength(rawSerialized, 'utf8') > MAX_EVAL_INPUT_BYTES
    ) {
      return null;
    }

    let schema = DEFAULT_EVAL_SCHEMA;
    if (Object.hasOwn(input, 'schema') && input.schema !== undefined && input.schema !== null) {
      if (
        typeof input.schema !== 'string' ||
        !SCHEMA_RE.test(input.schema) ||
        hasControlChars(input.schema) ||
        looksLikeSecret(input.schema)
      ) {
        return null;
      }
      schema = input.schema;
    }

    const idField = readOwn(input, 'evalRunId', 'comparison_id');
    if (
      !idField.present ||
      typeof idField.value !== 'string' ||
      !EVAL_ID_RE.test(idField.value) ||
      hasControlChars(idField.value) ||
      looksLikeSecret(idField.value)
    ) {
      return null;
    }
    const evalRunId = idField.value;

    const armsField = readOwn(input, 'arms');
    if (!armsField.present || !isPlainObject(armsField.value)) return null;
    const armKeys = Object.keys(armsField.value);
    if (armKeys.length < 1 || armKeys.length > MAX_EVAL_ARMS) return null;

    const arms = {};
    for (let i = 0; i < armKeys.length; i += 1) {
      const armKey = armKeys[i];
      if (!ARM_KEY_RE.test(armKey) || hasControlChars(armKey) || looksLikeSecret(armKey)) {
        return null;
      }
      const cleanArm = parseArm(armsField.value[armKey]);
      if (!cleanArm) return null;
      arms[armKey] = cleanArm;
    }

    const repeatsField = readOwn(input, 'repeats');
    if (
      !repeatsField.present ||
      !isNonNegativeInt(repeatsField.value) ||
      repeatsField.value < 1 ||
      repeatsField.value > MAX_EVAL_REPEATS
    ) {
      return null;
    }
    const repeats = repeatsField.value;

    const taskCount = parseTaskCount(input);
    if (taskCount === null) return null;

    const noiseField = readOwn(input, 'noiseFloor', 'noise_floor');
    let noiseFloor = null;
    if (noiseField.present && noiseField.value !== undefined && noiseField.value !== null) {
      if (!isUnitInterval(noiseField.value)) return null;
      noiseFloor = noiseField.value;
    }

    const regressionField = readOwn(input, 'regressionFlagged', 'regression_flagged');
    if (!regressionField.present || typeof regressionField.value !== 'boolean') return null;
    const regressionFlagged = regressionField.value;

    const capField = readOwn(input, 'cap', 'caps');
    const parsedCap = parseCap(capField.value);
    if (!parsedCap.ok) return null;

    const stopField = readOwn(input, 'stopReason', 'stop_reason');
    if (
      !stopField.present ||
      typeof stopField.value !== 'string' ||
      !VALID_STOP_REASONS.has(stopField.value)
    ) {
      return null;
    }
    const stopReason = stopField.value;

    const out = {
      schema,
      evalRunId,
      arms,
      repeats,
      taskCount,
      noiseFloor,
      regressionFlagged,
      cap: parsedCap.value,
      stopReason,
    };

    const capTriggeredField = readOwn(input, 'capTriggered', 'cap_triggered');
    if (
      capTriggeredField.present &&
      capTriggeredField.value !== undefined &&
      capTriggeredField.value !== null
    ) {
      if (
        typeof capTriggeredField.value !== 'string' ||
        !VALID_CAP_TRIGGERS.has(capTriggeredField.value)
      ) {
        return null;
      }
      out.capTriggered = capTriggeredField.value;
    }

    const shaField = readOwn(input, 'commitSha', 'commit_sha');
    if (
      shaField.present &&
      shaField.value !== undefined &&
      shaField.value !== null &&
      shaField.value !== ''
    ) {
      if (typeof shaField.value !== 'string' || !SHA_RE.test(shaField.value.trim())) return null;
      out.commitSha = shaField.value.trim().toLowerCase();
    }

    const prField = readOwn(input, 'prNumber', 'pr_number');
    if (prField.present && prField.value !== undefined && prField.value !== null) {
      if (!isNonNegativeInt(prField.value) || prField.value < 1) return null;
      out.prNumber = prField.value;
    }

    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_EVAL_RECORD_BYTES) return null;
    return out;
  } catch {
    return null;
  }
}

/**
 * Record an eval run append-only into the hub audit stream when
 * `softwareFactory.enabled && softwareFactory.evalGate` is true.
 * When flag is off, performs no writes and returns `{ enabled: false, recorded: false }`.
 */
export async function recordEvalRun({
  audit,
  softwareFactory,
  body,
  actor = 'control-api',
  slug = 'hub',
} = {}) {
  const enabled = Boolean(softwareFactory?.enabled && softwareFactory?.evalGate);
  if (!enabled) {
    return { enabled: false, recorded: false };
  }

  const sanitized = validateEvalRun(body);
  if (!sanitized) {
    throw new HttpError(400, 'invalid eval run payload');
  }

  if (!audit || typeof audit.append !== 'function') {
    throw new HttpError(503, 'audit stream is not configured');
  }

  const targetSlug = typeof slug === 'string' && slug.trim() ? slug.trim() : 'hub';
  const safeActor = sanitizeActor(actor);

  const events = [EVAL_RECORDED_EVENT];
  const recorded = await audit.append({
    slug: targetSlug,
    event: EVAL_RECORDED_EVENT,
    actor: safeActor,
    subject: sanitized.evalRunId,
    data: sanitized,
  });

  if (sanitized.regressionFlagged === true) {
    events.push(EVAL_REGRESSION_FLAGGED_EVENT);
    await audit.append({
      slug: targetSlug,
      event: EVAL_REGRESSION_FLAGGED_EVENT,
      actor: safeActor,
      subject: sanitized.evalRunId,
      data: {
        evalRunId: sanitized.evalRunId,
        schema: sanitized.schema,
        repeats: sanitized.repeats,
        taskCount: sanitized.taskCount,
        noiseFloor: sanitized.noiseFloor,
        regressionFlagged: true,
        stopReason: sanitized.stopReason,
        ...(sanitized.commitSha !== undefined ? { commitSha: sanitized.commitSha } : {}),
        ...(sanitized.prNumber !== undefined ? { prNumber: sanitized.prNumber } : {}),
      },
    });
  }

  if (sanitized.stopReason === 'budget_cap') {
    events.push(EVAL_BUDGET_STOPPED_EVENT);
    await audit.append({
      slug: targetSlug,
      event: EVAL_BUDGET_STOPPED_EVENT,
      actor: safeActor,
      subject: sanitized.evalRunId,
      data: {
        evalRunId: sanitized.evalRunId,
        schema: sanitized.schema,
        repeats: sanitized.repeats,
        taskCount: sanitized.taskCount,
        cap: sanitized.cap,
        stopReason: 'budget_cap',
        ...(sanitized.capTriggered !== undefined ? { capTriggered: sanitized.capTriggered } : {}),
        ...(sanitized.commitSha !== undefined ? { commitSha: sanitized.commitSha } : {}),
        ...(sanitized.prNumber !== undefined ? { prNumber: sanitized.prNumber } : {}),
      },
    });
  }

  return {
    enabled: true,
    recorded: true,
    evalRunId: sanitized.evalRunId,
    auditId: recorded?.id ?? null,
    events,
    evalRun: sanitized,
  };
}
