// Software Factory Phase 1 (unit S103, PRD N2).
// Pure validator and event builders for runner VERIFY evidence.
// Validation returns null for malformed, oversized, secret-bearing, or throwing
// input and never throws. Event payloads carry only allowlisted keys and never
// store token-shaped strings, model key aliases, brief text, or VERIFY line text.

export const EVIDENCE_RECORDED_EVENT = 'runner.evidence-recorded';
export const EVIDENCE_MISSING_EVENT = 'runner.evidence-missing';
export const CHECK_RESULTS_EVENT = 'runner.check-results';
export const PREVIEW_RECORDED_EVENT = 'runner.preview-recorded';

export const MAX_VERIFY_LINES = 50;
export const MAX_VERIFY_BYTES = 4096;
export const MAX_POINTER_LENGTH = 512;
export const MAX_CHECK_RESULTS = 100;
export const MAX_CHECK_NAME_LENGTH = 160;
export const MAX_CHECK_RESULTS_BYTES = 8192;

export const VERIFY_OUTCOMES = Object.freeze(['pass', 'fail', 'not-run']);
export const CHECK_CONCLUSIONS = Object.freeze([
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
  'error',
]);

const VALID_OUTCOMES = new Set(VERIFY_OUTCOMES);
const VALID_CHECK_CONCLUSIONS = new Set(CHECK_CONCLUSIONS);
const SHA_RE = /^[0-9a-f]{40}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const REF_RE = /^[A-Za-z0-9._/-]+$/;
const MAX_ID_LENGTH = 128;
const MAX_REASON_LENGTH = 80;
const MAX_REPO_LENGTH = 160;
const MAX_REF_LENGTH = 200;

const SECRET_PATTERNS = Object.freeze([
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])(?:axh|axt|axr)_[A-Za-z0-9_-]{4,}/,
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

function parseHeadSha(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, value: undefined };
  const trimmed = value.trim();
  if (!SHA_RE.test(trimmed)) return { ok: false, value: undefined };
  return { ok: true, value: trimmed.toLowerCase() };
}

function parseSafePointerString(value, { allowNonNegativeInt = false } = {}) {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  if (allowNonNegativeInt && isNonNegativeInt(value)) {
    return { ok: true, value: String(value) };
  }
  if (typeof value !== 'string') return { ok: false, value: undefined };
  if (value.length > MAX_POINTER_LENGTH || hasControlChars(value) || looksLikeSecret(value)) {
    return { ok: false, value: undefined };
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_POINTER_LENGTH) return { ok: false, value: undefined };
  return { ok: true, value: trimmed };
}

function validatePointers(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, value: undefined };

  const out = {};

  if (Object.hasOwn(raw, 'ciRunId')) {
    const ciRunId = parseSafePointerString(raw.ciRunId, { allowNonNegativeInt: true });
    if (!ciRunId.ok) return { ok: false, value: undefined };
    if (ciRunId.value !== undefined) out.ciRunId = ciRunId.value;
  }

  if (Object.hasOwn(raw, 'commitSha')) {
    const commitSha = parseHeadSha(raw.commitSha);
    if (!commitSha.ok) return { ok: false, value: undefined };
    if (commitSha.value !== undefined) out.commitSha = commitSha.value;
  }

  if (Object.hasOwn(raw, 'logObject')) {
    const logObject = parseSafePointerString(raw.logObject);
    if (!logObject.ok) return { ok: false, value: undefined };
    if (logObject.value !== undefined) out.logObject = logObject.value;
  }

  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

function validateId(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, value: null };
  if (
    value.length > MAX_ID_LENGTH ||
    /\s/.test(value) ||
    hasControlChars(value) ||
    looksLikeSecret(value)
  ) {
    return { ok: false, value: null };
  }
  return { ok: true, value };
}

function sanitizeReason(value) {
  if (typeof value !== 'string') return 'missing';
  if (value.length > MAX_REASON_LENGTH || hasControlChars(value) || looksLikeSecret(value)) {
    return 'missing';
  }
  const trimmed = value.trim();
  return trimmed || 'missing';
}

/**
 * Validate and sanitize a `verify` evidence payload.
 * Returns an allowlisted object `{ outcomes, total, passed, failed, notRun,
 * truncated, headSha?, pointers? }` or `null` for malformed, non-object,
 * bad-outcome, secret-bearing, or oversized input. Never throws.
 */
export function validateVerifyEvidence(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;

    const rawSerialized = JSON.stringify(input);
    if (
      typeof rawSerialized !== 'string' ||
      Buffer.byteLength(rawSerialized, 'utf8') > MAX_VERIFY_BYTES
    ) {
      return null;
    }

    if (!Object.hasOwn(input, 'outcomes')) return null;
    const rawOutcomes = input.outcomes;
    if (!Array.isArray(rawOutcomes) || rawOutcomes.length > MAX_VERIFY_LINES) return null;

    const outcomes = [];
    let obsPass = 0;
    let obsFail = 0;
    let obsNotRun = 0;
    for (let i = 0; i < rawOutcomes.length; i += 1) {
      const item = rawOutcomes[i];
      if (typeof item !== 'string' || !VALID_OUTCOMES.has(item)) return null;
      outcomes.push(item);
      if (item === 'pass') obsPass += 1;
      else if (item === 'fail') obsFail += 1;
      else obsNotRun += 1;
    }

    if (
      !Object.hasOwn(input, 'total') ||
      !Object.hasOwn(input, 'passed') ||
      !Object.hasOwn(input, 'failed') ||
      !Object.hasOwn(input, 'notRun') ||
      !Object.hasOwn(input, 'truncated')
    ) {
      return null;
    }

    const { total, passed, failed, notRun, truncated } = input;
    if (
      !isNonNegativeInt(total) ||
      !isNonNegativeInt(passed) ||
      !isNonNegativeInt(failed) ||
      !isNonNegativeInt(notRun) ||
      typeof truncated !== 'boolean'
    ) {
      return null;
    }

    if (!truncated) {
      if (
        total !== outcomes.length ||
        passed !== obsPass ||
        failed !== obsFail ||
        notRun !== obsNotRun
      ) {
        return null;
      }
    } else {
      const sum = passed + failed + notRun;
      if (
        total < outcomes.length ||
        passed < obsPass ||
        failed < obsFail ||
        notRun < obsNotRun ||
        (sum !== total && sum !== outcomes.length)
      ) {
        return null;
      }
    }

    let headSha;
    if (Object.hasOwn(input, 'headSha')) {
      const parsedSha = parseHeadSha(input.headSha);
      if (!parsedSha.ok) return null;
      headSha = parsedSha.value;
    }

    let pointers;
    if (Object.hasOwn(input, 'pointers')) {
      const parsedPointers = validatePointers(input.pointers);
      if (!parsedPointers.ok) return null;
      pointers = parsedPointers.value;
    }

    const out = {
      outcomes,
      total,
      passed,
      failed,
      notRun,
      truncated,
    };
    if (headSha !== undefined) out.headSha = headSha;
    if (pointers !== undefined) out.pointers = pointers;

    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_VERIFY_BYTES) return null;
    return out;
  } catch {
    return null;
  }
}

/**
 * Build an allowlisted `runner.evidence-recorded` event payload, or `null` if
 * `verify` (or any explicit override) is invalid. Never throws.
 */
export function buildEvidenceEvent(params) {
  try {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;

    const valid = validateVerifyEvidence(params.verify);
    if (!valid) return null;

    const cleanRunId = validateId(params.runId);
    if (!cleanRunId.ok) return null;

    const cleanRunnerId = validateId(params.runnerId);
    if (!cleanRunnerId.ok) return null;

    let headSha = valid.headSha ?? null;
    if (Object.hasOwn(params, 'headSha')) {
      const parsedSha = parseHeadSha(params.headSha);
      if (!parsedSha.ok) return null;
      if (parsedSha.value !== undefined) headSha = parsedSha.value;
    }

    let mergedPointers = valid.pointers ? { ...valid.pointers } : {};
    if (
      Object.hasOwn(params, 'pointers') &&
      params.pointers !== undefined &&
      params.pointers !== null
    ) {
      const parsedPointers = validatePointers(params.pointers);
      if (!parsedPointers.ok) return null;
      if (parsedPointers.value) {
        mergedPointers = { ...mergedPointers, ...parsedPointers.value };
      }
    }
    const pointers = Object.keys(mergedPointers).length > 0 ? mergedPointers : null;

    const event = {
      runId: cleanRunId.value,
      runnerId: cleanRunnerId.value,
      outcomes: valid.outcomes,
      total: valid.total,
      passed: valid.passed,
      failed: valid.failed,
      notRun: valid.notRun,
      truncated: valid.truncated,
      headSha,
      pointers,
    };

    if (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_VERIFY_BYTES) return null;
    return event;
  } catch {
    return null;
  }
}

/**
 * Build an allowlisted `runner.evidence-missing` event payload. Strips unlisted
 * keys and sanitizes any secret-shaped or malformed fields. Never throws.
 */
export function buildEvidenceMissingEvent(params) {
  try {
    const src = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
    const cleanRunId = validateId(src.runId);
    const cleanRunnerId = validateId(src.runnerId);
    const parsedSha = parseHeadSha(src.headSha);
    const reason = sanitizeReason(src.reason);
    const expectedLines = isNonNegativeInt(src.expectedLines) ? src.expectedLines : null;

    return {
      runId: cleanRunId.ok ? cleanRunId.value : null,
      runnerId: cleanRunnerId.ok ? cleanRunnerId.value : null,
      headSha: parsedSha.ok && parsedSha.value !== undefined ? parsedSha.value : null,
      reason,
      expectedLines,
    };
  } catch {
    return {
      runId: null,
      runnerId: null,
      headSha: null,
      reason: 'missing',
      expectedLines: null,
    };
  }
}

function parseCommitSha(value) {
  if (typeof value !== 'string') return { ok: false, value: undefined };
  const trimmed = value.trim();
  if (!COMMIT_SHA_RE.test(trimmed)) return { ok: false, value: undefined };
  return { ok: true, value: trimmed.toLowerCase() };
}

function parseRepo(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, value: null };
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_REPO_LENGTH ||
    hasControlChars(trimmed) ||
    looksLikeSecret(trimmed) ||
    !REPO_RE.test(trimmed)
  ) {
    return { ok: false, value: null };
  }
  return { ok: true, value: trimmed };
}

function parseRef(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, value: null };
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_REF_LENGTH ||
    hasControlChars(trimmed) ||
    looksLikeSecret(trimmed) ||
    !REF_RE.test(trimmed)
  ) {
    return { ok: false, value: null };
  }
  return { ok: true, value: trimmed };
}

function validateCheckEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.name !== 'string') return null;
  const name = raw.name.trim();
  if (
    !name ||
    name.length > MAX_CHECK_NAME_LENGTH ||
    hasControlChars(name) ||
    looksLikeSecret(name)
  ) {
    return null;
  }
  const rawConclusion = raw.conclusion ?? raw.state;
  if (typeof rawConclusion !== 'string') return null;
  const conclusion = rawConclusion.trim().toLowerCase();
  if (!VALID_CHECK_CONCLUSIONS.has(conclusion)) return null;

  const rawRunId = raw.runId ?? raw.checkRunId ?? raw.id;
  const parsedRunId = parseSafePointerString(rawRunId, { allowNonNegativeInt: true });
  if (!parsedRunId.ok) return null;

  return {
    name,
    conclusion,
    runId: parsedRunId.value ?? null,
  };
}

/**
 * Validate and sanitize a check-results payload (`{ sha, checks }`).
 * Each check keeps only allowlisted `{ name, conclusion, runId }` with no logs,
 * output, or secret-shaped strings. Returns `null` on invalid input. Never throws.
 */
export function validateCheckResults(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const parsedSha = parseCommitSha(input.sha);
    if (!parsedSha.ok) return null;
    if (!Array.isArray(input.checks) || input.checks.length === 0) return null;

    const bounded = input.checks.slice(0, MAX_CHECK_RESULTS);
    const checks = [];
    for (let i = 0; i < bounded.length; i += 1) {
      const entry = validateCheckEntry(bounded[i]);
      if (!entry) return null;
      checks.push(entry);
    }

    const out = { sha: parsedSha.value, checks };
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_CHECK_RESULTS_BYTES) return null;
    return out;
  } catch {
    return null;
  }
}

/**
 * Build an allowlisted `runner.check-results` event payload for a ready runner
 * pull request's head SHA, or `null` if invalid/empty/secret-bearing. Never throws.
 */
export function buildCheckResultsEvent(params) {
  try {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;

    const cleanRunId = validateId(params.runId);
    if (!cleanRunId.ok) return null;
    const cleanRunnerId = validateId(params.runnerId);
    if (!cleanRunnerId.ok) return null;
    if (!cleanRunId.value && !cleanRunnerId.value) return null;

    const valid = validateCheckResults({ sha: params.sha, checks: params.checks });
    if (!valid) return null;

    const event = {
      runId: cleanRunId.value,
      runnerId: cleanRunnerId.value,
      sha: valid.sha,
      checks: valid.checks,
    };
    if (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_CHECK_RESULTS_BYTES) return null;
    return event;
  } catch {
    return null;
  }
}

/**
 * Validate a `runner.preview-recorded` payload (`{ kind: 'preview-push', runnerId, sha, ref, repo }`).
 * Returns an allowlisted object or `null`. Never throws.
 */
export function validatePreviewPush(input) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    if (input.kind !== 'preview-push') return null;

    const cleanRunnerId = validateId(input.runnerId);
    if (!cleanRunnerId.ok || !cleanRunnerId.value) return null;

    const parsedSha = parseCommitSha(input.sha);
    if (!parsedSha.ok) return null;

    const cleanRepo = parseRepo(input.repo);
    if (!cleanRepo.ok) return null;

    const cleanRef = parseRef(input.ref);
    if (!cleanRef.ok) return null;

    const out = {
      kind: 'preview-push',
      runnerId: cleanRunnerId.value,
      repo: cleanRepo.value,
      ref: cleanRef.value,
      sha: parsedSha.value,
    };
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_VERIFY_BYTES) return null;
    return out;
  } catch {
    return null;
  }
}

/**
 * Build an allowlisted `runner.preview-recorded` event payload keyed by `runnerId`
 * carrying `kind: 'preview-push'` and the pushed `sha`. Returns `null` on invalid
 * input and never throws.
 */
export function buildPreviewPushEvent(params) {
  try {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;

    const cleanRunId = validateId(params.runId);
    if (!cleanRunId.ok) return null;

    const valid = validatePreviewPush({
      kind: 'preview-push',
      runnerId: params.runnerId,
      repo: params.repo,
      ref: params.ref,
      sha: params.sha,
    });
    if (!valid) return null;

    const event = {
      kind: valid.kind,
      runId: cleanRunId.value || valid.runnerId,
      runnerId: valid.runnerId,
      repo: valid.repo,
      ref: valid.ref,
      sha: valid.sha,
    };
    if (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_VERIFY_BYTES) return null;
    return event;
  } catch {
    return null;
  }
}
