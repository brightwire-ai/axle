// Shared typed contract for hub-mediated cross-spoke handoffs (#2266) and
// cross-hub observer MCP handoffs (#2263). Pure Node stdlib + redact.js so
// both Control API services enforce identical validation, redaction, private-key
// refusal, and untrusted-evidence framing.

import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';

export const HANDOFF_KINDS = Object.freeze([
  'verify_build',
  'diagnostic_question',
  'fleet_action_proposal',
]);

export const HANDOFF_STATUSES = Object.freeze([
  'pending',
  'replied',
  'needs_human',
  'declined',
  'closed',
]);

export const HANDOFF_REPLY_STATUSES = Object.freeze(['replied', 'needs_human', 'declined']);

export const HANDOFF_REPLY_RESULTS = Object.freeze(['pass', 'fail', 'blocked', 'info']);

export const HANDOFF_ARTIFACT_KINDS = Object.freeze(['pr', 'card', 'issue']);

export const HANDOFF_MAX_SUMMARY_CHARS = 2000;
export const HANDOFF_MAX_CHECKS = 10;
export const HANDOFF_MAX_CHECK_CHARS = 200;
export const HANDOFF_MAX_ARTIFACTS = 10;
export const HANDOFF_DEFAULT_MAX_EXCHANGES = 2;
export const HANDOFF_MIN_EXCHANGES = 1;
export const HANDOFF_MAX_EXCHANGES = 3;

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const PERSONA_ID_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const UPSTREAM_REF_RE =
  /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]{0,7}|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/[1-9][0-9]{0,7})$/;
export const BUILD_REF_RE =
  /^(?:@?sha256:[0-9a-f]{64}|v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9._-]+)?|[a-z0-9][a-z0-9._-]{1,79})$/i;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,120}$/;

const CREATE_KEYS_BASE = new Set([
  'kind',
  'summary',
  'upstreamRef',
  'buildRef',
  'checks',
  'idempotencyKey',
]);

const FOLLOWUP_KEYS = new Set(['summary', 'checks', 'idempotencyKey']);

const REPLY_KEYS = new Set(['status', 'result', 'summary', 'artifacts']);

function stripControl(s) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-whitespace control chars from untrusted text
  return String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
}

function assertPlainObject(body, label) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, `${label} must be a JSON object`);
  }
}

function rejectUnknownKeys(body, allowed) {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new HttpError(400, `unexpected field ${key}`);
    }
  }
}

/**
 * Redact secret-shaped substrings and refuse any private-key-shaped payload outright.
 */
export function redactAndCheckText(
  raw,
  { fieldName = 'summary', maxChars = HANDOFF_MAX_SUMMARY_CHARS } = {},
) {
  if (typeof raw !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  const cleaned = stripControl(raw).trim();
  if (!cleaned) {
    throw new HttpError(400, `${fieldName} is required`);
  }
  if (cleaned.length > maxChars) {
    throw new HttpError(400, `${fieldName} must be at most ${maxChars} characters`);
  }
  const redacted = redactSecrets(cleaned);
  if ((redacted.redactions['private-key'] || 0) > 0) {
    throw new HttpError(400, `${fieldName} must not contain private keys`);
  }
  return {
    text: redacted.text.slice(0, maxChars),
    redactionCount: redacted.total,
  };
}

function parseChecks(raw) {
  if (raw === undefined || raw === null) return { checks: [], redactionCount: 0 };
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'checks must be an array of strings');
  }
  if (raw.length > HANDOFF_MAX_CHECKS) {
    throw new HttpError(400, `checks may contain at most ${HANDOFF_MAX_CHECKS} items`);
  }
  const checks = [];
  let redactionCount = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const item = redactAndCheckText(raw[i], {
      fieldName: `checks[${i}]`,
      maxChars: HANDOFF_MAX_CHECK_CHARS,
    });
    checks.push(item.text);
    redactionCount += item.redactionCount;
  }
  return { checks, redactionCount };
}

function parseOptionalUpstreamRef(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, 'upstreamRef must be a string');
  const clean = raw.trim();
  if (clean.length > 240 || !UPSTREAM_REF_RE.test(clean)) {
    throw new HttpError(
      400,
      'upstreamRef must be owner/repo#N or a https://github.com/owner/repo/(issues|pull)/N URL',
    );
  }
  return clean;
}

function parseOptionalBuildRef(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, 'buildRef must be a string');
  const clean = raw.trim();
  if (clean.length > 120 || !BUILD_REF_RE.test(clean)) {
    throw new HttpError(400, 'buildRef must be a release tag, version, or sha256 digest');
  }
  return clean;
}

function parseOptionalIdempotencyKey(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, 'idempotencyKey must be a string');
  const clean = raw.trim();
  if (!IDEMPOTENCY_KEY_RE.test(clean)) {
    throw new HttpError(400, 'idempotencyKey must be 1 to 120 safe identifier characters');
  }
  return clean;
}

function parseArtifacts(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, 'artifacts must be an array');
  if (raw.length > HANDOFF_MAX_ARTIFACTS) {
    throw new HttpError(400, `artifacts may contain at most ${HANDOFF_MAX_ARTIFACTS} items`);
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpError(400, `artifacts[${i}] must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (key !== 'kind' && key !== 'url') {
        throw new HttpError(400, `unexpected field artifacts[${i}].${key}`);
      }
    }
    const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
    if (!HANDOFF_ARTIFACT_KINDS.includes(kind)) {
      throw new HttpError(
        400,
        `artifacts[${i}].kind must be one of ${HANDOFF_ARTIFACT_KINDS.join(', ')}`,
      );
    }
    const urlStr = typeof item.url === 'string' ? item.url.trim() : '';
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new HttpError(400, `artifacts[${i}].url must be a valid https URL`);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || urlStr.length > 500) {
      throw new HttpError(
        400,
        `artifacts[${i}].url must be an https URL without embedded credentials`,
      );
    }
    out.push({ kind, url: urlStr });
  }
  return out;
}

/** Validate a typed handoff creation payload (shared by spoke and observer handoffs). */
export function validateHandoffCreateInput(body, { requireTargetSlug = false } = {}) {
  assertPlainObject(body, 'handoff body');
  const allowed = requireTargetSlug
    ? new Set([...CREATE_KEYS_BASE, 'targetSlug'])
    : CREATE_KEYS_BASE;
  rejectUnknownKeys(body, allowed);

  let targetSlug = '';
  if (requireTargetSlug) {
    targetSlug = typeof body.targetSlug === 'string' ? body.targetSlug.trim().toLowerCase() : '';
    if (!SLUG_RE.test(targetSlug)) {
      throw new HttpError(400, 'targetSlug must be a valid tenant slug');
    }
  }

  const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
  if (!HANDOFF_KINDS.includes(kind)) {
    throw new HttpError(400, `kind must be one of ${HANDOFF_KINDS.join(', ')}`);
  }

  const summary = redactAndCheckText(body.summary, {
    fieldName: 'summary',
    maxChars: HANDOFF_MAX_SUMMARY_CHARS,
  });
  const checks = parseChecks(body.checks);
  const upstreamRef = parseOptionalUpstreamRef(body.upstreamRef);
  const buildRef = parseOptionalBuildRef(body.buildRef);
  const idempotencyKey = parseOptionalIdempotencyKey(body.idempotencyKey);

  return {
    ...(requireTargetSlug ? { targetSlug } : {}),
    kind,
    summary: summary.text,
    checks: checks.checks,
    upstreamRef,
    buildRef,
    idempotencyKey,
    redactionCount: summary.redactionCount + checks.redactionCount,
  };
}

/** Validate a bounded follow-up payload from the original sender. */
export function validateHandoffFollowupInput(body) {
  assertPlainObject(body, 'followup body');
  rejectUnknownKeys(body, FOLLOWUP_KEYS);

  const summary = redactAndCheckText(body.summary, {
    fieldName: 'summary',
    maxChars: HANDOFF_MAX_SUMMARY_CHARS,
  });
  const checks = parseChecks(body.checks);
  const idempotencyKey = parseOptionalIdempotencyKey(body.idempotencyKey);

  return {
    summary: summary.text,
    checks: checks.checks,
    idempotencyKey,
    redactionCount: summary.redactionCount + checks.redactionCount,
  };
}

/** Validate a structured reply payload from the target responder / hub admin. */
export function validateHandoffReplyInput(body) {
  assertPlainObject(body, 'reply body');
  rejectUnknownKeys(body, REPLY_KEYS);

  const status = typeof body.status === 'string' ? body.status.trim() : '';
  if (!HANDOFF_REPLY_STATUSES.includes(status)) {
    throw new HttpError(400, `status must be one of ${HANDOFF_REPLY_STATUSES.join(', ')}`);
  }
  const result = typeof body.result === 'string' ? body.result.trim() : '';
  if (!HANDOFF_REPLY_RESULTS.includes(result)) {
    throw new HttpError(400, `result must be one of ${HANDOFF_REPLY_RESULTS.join(', ')}`);
  }
  const summary = redactAndCheckText(body.summary, {
    fieldName: 'summary',
    maxChars: HANDOFF_MAX_SUMMARY_CHARS,
  });
  const artifacts = parseArtifacts(body.artifacts);

  return {
    status,
    result,
    summary: summary.text,
    artifacts,
    redactionCount: summary.redactionCount,
  };
}

/**
 * Clamp `maxExchanges` to the safe [1, 3] window (default 2).
 */
export function normalizeMaxExchanges(raw, fallback = HANDOFF_DEFAULT_MAX_EXCHANGES) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < HANDOFF_MIN_EXCHANGES || n > HANDOFF_MAX_EXCHANGES) {
    return fallback;
  }
  return n;
}

/**
 * Stamp explicit untrusted-evidence & private-content framing onto every handoff view.
 */
export function decorateHandoffView(row) {
  if (!row) return null;
  return {
    ...row,
    untrusted: true,
    publicSafe: false,
  };
}
