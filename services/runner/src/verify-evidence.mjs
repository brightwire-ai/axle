// Bounded, secret-free VERIFY evidence payload builder (SF Phase 1, unit S101).
// Carries per-line outcomes ('pass' | 'fail' | 'not-run'), counts, optional
// 40-hex headSha, and allowlisted safe pointers (ciRunId, commitSha, logObject).
// Never includes VERIFY line text, command stdout/stderr, brief text, or secrets.

import { TOKEN_RE } from './lib.mjs';

export const MAX_VERIFY_LINES = 50;
export const MAX_VERIFY_BYTES = 4096;

const VALID_OUTCOMES = new Set(['pass', 'fail', 'not-run']);
const SHA_RE = /^[0-9a-f]{40}$/i;
const SECRET_RE = new RegExp(TOKEN_RE.source, 'i');
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const CTRL_RE = /[\r\n\0]/;
const CI_RUN_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const MAX_LOG_OBJECT_LEN = 512;

function looksSensitive(str) {
  return SECRET_RE.test(str) || JWT_RE.test(str);
}

function sanitizeHeadSha(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SHA_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function sanitizePointers(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  if (typeof raw.ciRunId === 'number' && Number.isSafeInteger(raw.ciRunId) && raw.ciRunId >= 0) {
    out.ciRunId = String(raw.ciRunId);
  } else if (typeof raw.ciRunId === 'string') {
    const v = raw.ciRunId.trim();
    if (v.length > 0 && CI_RUN_ID_RE.test(v) && !looksSensitive(v)) out.ciRunId = v;
  }
  const commitSha = sanitizeHeadSha(raw.commitSha);
  if (commitSha) out.commitSha = commitSha;
  if (typeof raw.logObject === 'string') {
    const v = raw.logObject.trim();
    if (v.length > 0 && v.length <= MAX_LOG_OBJECT_LEN && !CTRL_RE.test(v) && !looksSensitive(v)) {
      out.logObject = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function summarizeOutcomes(outcomes, truncated) {
  let passed = 0;
  let failed = 0;
  let notRun = 0;
  for (const outcome of outcomes) {
    if (outcome === 'pass') passed += 1;
    else if (outcome === 'fail') failed += 1;
    else notRun += 1;
  }
  return {
    outcomes,
    total: outcomes.length,
    passed,
    failed,
    notRun,
    truncated,
  };
}

/**
 * Build the bounded, secret-free `verify` evidence payload sent on coding runner
 * result posts. Caps outcomes at MAX_VERIFY_LINES (50) and guarantees the serialized
 * UTF-8 JSON size is at most MAX_VERIFY_BYTES (4096).
 */
export function buildVerifyEvidence(input = {}) {
  const { outcomes, headSha, pointers, maxBytes } = input && typeof input === 'object' ? input : {};
  const byteCap =
    Number.isInteger(maxBytes) && maxBytes > 0
      ? Math.min(maxBytes, MAX_VERIFY_BYTES)
      : MAX_VERIFY_BYTES;

  const rawList = Array.isArray(outcomes) ? outcomes : [];
  let truncated = rawList.length > MAX_VERIFY_LINES;
  const kept = rawList
    .slice(0, MAX_VERIFY_LINES)
    .map((item) => (VALID_OUTCOMES.has(item) ? item : 'not-run'));

  const cleanSha = sanitizeHeadSha(headSha);
  const cleanPointers = sanitizePointers(pointers);

  const assemble = (list, isTruncated, includePointers, includeSha) => ({
    ...summarizeOutcomes(list, isTruncated),
    ...(includeSha && cleanSha ? { headSha: cleanSha } : {}),
    ...(includePointers && cleanPointers ? { pointers: cleanPointers } : {}),
  });

  let includePointers = Boolean(cleanPointers);
  let includeSha = Boolean(cleanSha);
  let payload = assemble(kept, truncated, includePointers, includeSha);

  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > byteCap && includePointers) {
    includePointers = false;
    payload = assemble(kept, truncated, includePointers, includeSha);
  }
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(payload), 'utf8') > byteCap) {
    kept.pop();
    truncated = true;
    payload = assemble(kept, truncated, includePointers, includeSha);
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > byteCap && includeSha) {
    includeSha = false;
    payload = assemble(kept, truncated, includePointers, includeSha);
  }

  return payload;
}
