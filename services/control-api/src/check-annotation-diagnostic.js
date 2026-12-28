// First-failure diagnostic for the checks on a pull request head commit.
//
// A hosted job that fails before any step runs can leave a check run with one annotation and no
// title or summary, so the governed pull request read shows a failed check and no reason. This
// module turns what was already read (check outcomes, the annotations fetched per check run, and any
// access error) into one bounded, sanitized failure text per failed check, or into an actionable
// access error that names the missing read grants.
//
// It is pure: no network read, no clock, no mutation of its input. It never widens what may merge;
// `blocksMerge` mirrors the merge gate (failed, unavailable, pending, or no completed checks) and
// fails closed on a missing or malformed check summary.

import { redactSecrets } from './redact.js';

export const ANNOTATION_TEXT_LIMIT = 500;

const NAME_LIMIT = 200;
const STATE_LIMIT = 64;
const ID_LIMIT = 64;
const PATH_LIMIT = 300;
const GRANT_LIMIT = 80;
const MAX_GRANTS = 10;

const ELLIPSIS = '…';
const REDACTION_MARKER_RE = /\[redacted:[A-Za-z0-9_-]+\]/g;
const NOT_FAILED_STATES = new Set(['success', 'neutral', 'skipped', 'pending']);
const ANNOTATION_UNAVAILABLE_TEXT =
  'The annotation for this failed check could not be read, so the first failure text is unknown.';

/** True for a character that is dropped: C0/C1 controls, zero-width and bidi format characters. */
function isDropped(code) {
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2060 && code <= 0x2069) return true;
  return code === 0xfeff;
}

/** Drop control characters (line breaks and tabs become spaces), collapse whitespace, trim. */
function normalize(value) {
  if (typeof value !== 'string' || !value) return '';
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x09 && code <= 0x0d) out += ' ';
    else if (!isDropped(code)) out += value[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Cut to at most `limit` characters, ellipsis included, never inside a redaction marker. */
function cut(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  let end = limit - 1;
  for (const m of text.matchAll(REDACTION_MARKER_RE)) {
    if (m.index >= end) break;
    if (m.index + m[0].length > end) {
      end = m.index;
      break;
    }
  }
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return { text: text.slice(0, end).trimEnd() + ELLIPSIS, truncated: true };
}

/**
 * Make untrusted check text safe to show: control characters dropped, whitespace collapsed,
 * secret-shaped substrings redacted, and the result cut to `limit` characters.
 * Returns { text, truncated, redactions } where `redactions` is the number of replaced substrings.
 */
export function sanitizeDiagnosticText(text, limit = ANNOTATION_TEXT_LIMIT) {
  const normalized = normalize(text);
  if (!normalized) return { text: '', truncated: false, redactions: 0 };
  const max = Number.isInteger(limit) && limit >= 1 ? limit : ANNOTATION_TEXT_LIMIT;
  const redacted = redactSecrets(normalized);
  return { ...cut(redacted.text, max), redactions: redacted.total };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Own-property read, so a check run id such as `constructor` never resolves to a prototype key. */
function own(map, key) {
  if (!isObject(map) || key === null || !Object.hasOwn(map, key)) return undefined;
  return map[key];
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function hasUnavailable(checks) {
  return isObject(checks) && checks.unavailable !== undefined;
}

/** Mirror of the merge gate, first match wins. A missing or malformed summary blocks. */
function blockReasonFor(checks) {
  if (!isObject(checks) || checks.failed > 0) return 'checks-failed';
  if (hasUnavailable(checks)) return 'ci-unavailable';
  if (checks.pending > 0) return 'checks-pending';
  if (
    !checks.total ||
    !isCount(checks.total) ||
    !isCount(checks.failed) ||
    !isCount(checks.pending)
  )
    return 'no-completed-checks';
  return null;
}

function grantList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const { text } = sanitizeDiagnosticText(item, GRANT_LIMIT);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= MAX_GRANTS) break;
  }
  return out;
}

function accessErrorFor(checks) {
  if (!hasUnavailable(checks)) return null;
  const missing = grantList(checks.missing);
  const missingPermissions = grantList(checks.missingPermissions);
  if (checks.unavailable !== 'permission') {
    return {
      code: 'checks-error',
      missing,
      missingPermissions,
      message: 'The check lookup failed, so CI state is unknown and the merge stays blocked.',
    };
  }
  const grants = missingPermissions.length ? missingPermissions : missing;
  const named = grants.length
    ? `Accept these read grants on the App installation: ${grants.join(', ')}.`
    : 'Accept the read grants for checks and commit statuses on the App installation.';
  return {
    code: 'checks-permission',
    missing,
    missingPermissions,
    message: `The read of check results was refused, so CI state is unknown and the merge stays blocked. ${named}`,
  };
}

function idOf(outcome) {
  const raw = outcome.id;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw !== 'string') return null;
  return sanitizeDiagnosticText(raw, ID_LIMIT).text || null;
}

/** The first failure-level annotation that carries text, else the first annotation that does. */
function annotationText(entries) {
  if (!Array.isArray(entries)) return null;
  let picked = null;
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    const text = [normalize(entry.title), normalize(entry.message)].filter(Boolean).join(': ');
    if (!text) continue;
    const candidate = { text, entry };
    if (entry.annotation_level === 'failure') return candidate;
    picked ??= candidate;
  }
  return picked;
}

function failureFor(outcome, annotations, annotationReadErrors) {
  const id = idOf(outcome);
  const base = {
    name: sanitizeDiagnosticText(outcome.name, NAME_LIMIT).text,
    id,
    state: sanitizeDiagnosticText(outcome.state, STATE_LIMIT).text || 'unknown',
  };
  const build = (source, text, path = null, line = null) => ({
    ...base,
    source,
    ...sanitizeDiagnosticText(text),
    path,
    line,
  });

  if (outcome.kind === 'status') {
    return normalize(outcome.description)
      ? build('description', outcome.description)
      : build('none', '');
  }

  const fetched = own(annotations, id);
  const annotation = annotationText(fetched);
  if (annotation) {
    const { path, start_line: line } = annotation.entry;
    return build(
      'annotation',
      annotation.text,
      sanitizeDiagnosticText(path, PATH_LIMIT).text || null,
      Number.isInteger(line) && line > 0 ? line : null,
    );
  }
  if (normalize(outcome.summary)) return build('summary', outcome.summary);
  if (normalize(outcome.title)) return build('title', outcome.title);
  // Fetched but unreadable (null, a read error, or a malformed value) is not "no failure".
  const unreadable =
    own(annotationReadErrors, id) !== undefined ||
    fetched === null ||
    (fetched !== undefined && !Array.isArray(fetched));
  return unreadable
    ? build('annotation-unavailable', ANNOTATION_UNAVAILABLE_TEXT)
    : build('none', '');
}

/**
 * Build the failure diagnostic for a check summary.
 *
 * input: { checks, annotations?, annotationReadErrors? } where `checks` is the commit check summary
 * (failed, pending, total, unavailable, missing, missingPermissions, outcomes), `annotations` maps a
 * check run id to the annotations read for it (null when the read failed), and
 * `annotationReadErrors` maps a check run id to the error of a failed annotation read.
 *
 * Returns { blocksMerge, blockReason, accessError, failures }.
 */
export function buildCheckFailureDiagnostic(input) {
  const source = isObject(input) ? input : {};
  const checks = isObject(source.checks) ? source.checks : null;
  const blockReason = blockReasonFor(checks);
  const outcomes = checks && Array.isArray(checks.outcomes) ? checks.outcomes : [];
  const failures = [];
  for (const outcome of outcomes) {
    if (!isObject(outcome) || NOT_FAILED_STATES.has(outcome.state)) continue;
    failures.push(failureFor(outcome, source.annotations, source.annotationReadErrors));
  }
  return {
    blocksMerge: blockReason !== null,
    blockReason,
    accessError: accessErrorFor(checks),
    failures,
  };
}
