// Opt-in pull-request Class and Playbook metadata validation for the runner image.
// Zero npm dependencies; runs before cloning or starting any coding/edit work.
// Keep strict validation rules in sync with services/control-api/src/pr-brief-metadata.js.

/** Merge-class tokens a pull-request brief may name. Exact, lowercase. */
export const PULL_REQUEST_CLASSES = Object.freeze(['green', 'a', 'b', 'core']);

/** Playbook values a pull-request runner may name. Exact, lowercase. */
export const PULL_REQUEST_PLAYBOOKS = Object.freeze(['bug-fix', 'feature', 'refactor', 'babysit']);

/** Server-derived claim marker for verified review/check-fix continuations. */
export const PR_METADATA_EXEMPT_REVIEW_CONTINUATION = 'review-continuation';

const FAILING_COMMAND = new RegExp(
  '^(?:\\.[/]|node|npm|npx|pnpm|yarn|bun|deno|make|just|go|pytest|python3?|' +
    'cargo|mvn|gradle|bash|sh|git|helm|kubectl|ruby|perl|php|composer|rake|mix|dotnet|java)\\b',
);

const OPTIONAL_BULLET_PREFIX = /^[ \t]*(?:(?:[-*+]|\d+[.)])\s+)?/;
const TOKEN_AND_REST_RE =
  /^([^\s,;:\u2014\u2013(]+?)(?=$|[ \t]|(?<![.,;:])[.,;:](?:$|[ \t])|[\u2014\u2013(])(.*)$/;
const REASON_WORD_RE = /[\p{L}\p{N}]/u;
const MAX_ECHO_LEN = 40;

function sanitizeToken(value) {
  let out = '';
  let lastSpace = false;
  for (const ch of String(value ?? '')) {
    const code = ch.charCodeAt(0);
    const isControl = code <= 0x1f || code === 0x7f;
    if (isControl || /\s/.test(ch)) {
      if (!lastSpace && out.length > 0) {
        out += ' ';
        lastSpace = true;
      }
      continue;
    }
    out += ch;
    lastSpace = false;
  }
  return out.trim().slice(0, MAX_ECHO_LEN);
}

/**
 * Strict opt-in check. Defaults strictly off unless RUNNER_VALIDATE_PR_METADATA === 'true'.
 */
export function prMetadataEnforcementEnabled(env = process.env) {
  return env?.RUNNER_VALIDATE_PR_METADATA === 'true';
}

/**
 * Replace lines inside fenced code blocks (``` or ~~~) with empty strings so
 * quoted examples cannot satisfy Class/Playbook/ACCEPTANCE/waiver checks and
 * lines before/after a fence are never treated as adjacent.
 */
export function stripFencedCodeBlocks(text) {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  return lines.map((line) => {
    const trimmed = line.replace(/^ {0,3}/, '');
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        return '';
      }
      return line;
    }
    const close = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`);
    if (close.test(trimmed)) {
      fenceChar = '';
      fenceLen = 0;
    }
    return '';
  });
}

function stripBullet(line) {
  return String(line)
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '');
}

function stripWrappingBackticks(text) {
  const m = /^(`+)([\s\S]*?)\1$/.exec(text);
  return m ? m[2].trim() : text;
}

/**
 * Parse a metadata field value into `{ kind, token, reason, rawRest }`.
 * Trailing prose/reason is permitted after whitespace or common delimiters
 * (`. `, `, `, `; `, `: `, `—`, `–`, ` - `, `(...)`) when it contains at least
 * one letter or digit.
 */
export function parseMetadataToken(rawValue) {
  const raw = String(rawValue ?? '').replace(/^[ \t]+|[ \t]+$/g, '');
  if (!raw) return { kind: 'empty', token: '', reason: '', rawRest: '' };
  const m = TOKEN_AND_REST_RE.exec(raw);
  if (!m) {
    return { kind: 'malformed', token: raw.split(/[ \t]+/)[0], reason: '', rawRest: raw };
  }
  const token = m[1];
  const rawRest = m[2].trim();
  if (rawRest && rawRest !== '.' && !REASON_WORD_RE.test(rawRest)) {
    return { kind: 'dangling-separator', token, reason: '', rawRest };
  }
  const reason = rawRest.replace(/^[.,;:\u2014\u2013-]+[ \t]*/, '').trim();
  return { kind: 'ok', token, reason, rawRest };
}

function findFirstHeaderLine(lineSources, label) {
  const re = new RegExp(`^[ \\t]*${label}:[ \\t]*(.*)$`);
  for (const lines of lineSources) {
    for (const line of lines) {
      const match = re.exec(line);
      if (match) return match[1];
    }
  }
  return null;
}

function isFailingCommand(line) {
  const stripped = stripWrappingBackticks(stripBullet(line));
  if (!stripped) return false;
  if (FAILING_COMMAND.test(stripped)) return true;
  if (/^cd\s+\S/.test(stripped) && stripped.includes('&&')) {
    const rest = stripped
      .split('&&')
      .slice(1)
      .map((part) => part.trim())
      .find(Boolean);
    return Boolean(rest && FAILING_COMMAND.test(rest));
  }
  return false;
}

/** True when an ACCEPTANCE section's first content is a failing command. */
function acceptanceStartsWithCommand(lines) {
  let capture = false;
  for (const raw of lines) {
    const line = raw.trim();
    const heading = /^##\s+([A-Za-z][A-Za-z0-9-]*)\s*$/.exec(line);
    if (heading) {
      if (capture) return false;
      capture = heading[1].toUpperCase() === 'ACCEPTANCE';
      continue;
    }
    const inline = /^ACCEPTANCE\s*:\s*(.*)$/.exec(line);
    if (!capture && inline) {
      if (!inline[1].trim()) {
        capture = true;
        continue;
      }
      return isFailingCommand(inline[1]);
    }
    if (!capture || !line) continue;
    return isFailingCommand(line);
  }
  return false;
}

function waiverLink(text) {
  return /https?:\/\/[^\s)]+/i.test(text) || /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b/.test(text);
}

/** The link has to sit with the waiver. The Card URL the API appends is not one. */
function recordedRepro(lines) {
  const re = new RegExp(`${OPTIONAL_BULLET_PREFIX.source}repro:[ \\t]+recorded\\b(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = re.exec(lines[i]);
    if (!match) continue;
    const next = (lines[i + 1] || '').trim();
    const window = `${match[1]}\n${/^Card:/i.test(next) ? '' : next}`;
    if (waiverLink(window)) return true;
  }
  return false;
}

function noAutomatedRepro(lines) {
  const re = new RegExp(`${OPTIONAL_BULLET_PREFIX.source}no-automated-repro\\b(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = re.exec(lines[i]);
    if (!match) continue;
    let reason = match[1].replace(/^[\s:.-]+/, '').trim();
    if (reason.length < 3) {
      const next = (lines[i + 1] || '').trim();
      if (next && !next.startsWith('##') && !/^Card:/i.test(next)) reason = next;
    }
    if (reason.length >= 3 && !reason.startsWith('##') && !/^Card:/i.test(reason)) return true;
  }
  return false;
}

function validateClass(lineSources, errors) {
  const raw = findFirstHeaderLine(lineSources, 'Class');
  if (raw === null) {
    errors.push({
      field: 'Class',
      code: 'missing',
      message:
        'a pull request runner needs a Class line with a valid class (green, a, b, or core), ' +
        'optionally followed by a reason (e.g. "Class: a. Reviewer merges on approve plus green checks.")',
    });
    return null;
  }
  const parsed = parseMetadataToken(raw);
  if (parsed.kind === 'empty') {
    errors.push({
      field: 'Class',
      code: 'empty',
      message:
        'Class line is empty; a pull request runner needs Class: green, a, b, or core, ' +
        'optionally followed by a reason (e.g. "Class: a. Reviewer merges on approve plus green checks.")',
    });
    return null;
  }
  if (parsed.kind === 'malformed' || !PULL_REQUEST_CLASSES.includes(parsed.token)) {
    const safeToken = sanitizeToken(parsed.token);
    errors.push({
      field: 'Class',
      code: 'invalid',
      message:
        `invalid Class line value "${safeToken}"; expected one of green, a, b, or core, ` +
        'optionally followed by a reason (e.g. "Class: b — human merges")',
    });
    return null;
  }
  if (parsed.kind === 'dangling-separator') {
    errors.push({
      field: 'Class',
      code: 'malformed-reason',
      message:
        `malformed Class line for "${parsed.token}": trailing separator without a reason; ` +
        `omit the separator or add a reason (e.g. "Class: ${parsed.token} — reason")`,
    });
    return null;
  }
  return parsed.token;
}

function validatePlaybook(claim, lineSources, errors) {
  const structured = claim?.task?.playbook;
  if (structured != null) {
    if (typeof structured === 'string' && PULL_REQUEST_PLAYBOOKS.includes(structured.trim())) {
      const value = structured.trim();
      if (value === structured) return value;
    }
    const safeToken = sanitizeToken(structured);
    errors.push({
      field: 'Playbook',
      code: 'invalid',
      message:
        `invalid Playbook value "${safeToken}"; ` +
        'a pull request runner needs Playbook: bug-fix, feature, refactor, or babysit',
    });
    return null;
  }

  const raw = findFirstHeaderLine(lineSources, 'Playbook');
  if (raw === null) {
    errors.push({
      field: 'Playbook',
      code: 'missing',
      message:
        'a pull request runner needs a Playbook line ' +
        '(Playbook: bug-fix, feature, refactor, or babysit)',
    });
    return null;
  }
  const parsed = parseMetadataToken(raw);
  if (parsed.kind === 'empty') {
    errors.push({
      field: 'Playbook',
      code: 'empty',
      message:
        'Playbook line is empty; a pull request runner needs ' +
        'Playbook: bug-fix, feature, refactor, or babysit',
    });
    return null;
  }
  if (parsed.kind === 'malformed' || !PULL_REQUEST_PLAYBOOKS.includes(parsed.token)) {
    const safeToken = sanitizeToken(parsed.token);
    errors.push({
      field: 'Playbook',
      code: 'invalid',
      message:
        `invalid Playbook value "${safeToken}"; ` +
        'a pull request runner needs Playbook: bug-fix, feature, refactor, or babysit',
    });
    return null;
  }
  if (parsed.kind === 'dangling-separator') {
    errors.push({
      field: 'Playbook',
      code: 'malformed-reason',
      message:
        `malformed Playbook line for "${parsed.token}": trailing separator without a reason; ` +
        `omit the separator or add a reason (e.g. "Playbook: ${parsed.token} — reason")`,
    });
    return null;
  }
  return parsed.token;
}

/**
 * Validate pull-request Class and Playbook metadata on a runner claim without throwing.
 * Returns `{ ok, skipped, skipReason?, errors, message }`.
 *
 * A claim's `reviewId` alone never skips validation; only the Control API's
 * server-derived `prMetadataExempt: 'review-continuation'` marker paired with
 * a non-empty `reviewId` exempts a verified review continuation.
 */
export function validatePullRequestMetadata(claim) {
  if (!claim || claim.pullRequest === false) {
    return { ok: true, skipped: true, skipReason: 'non-pr', errors: [], message: '' };
  }
  if (claim.task?.kind === 'edit') {
    return { ok: true, skipped: true, skipReason: 'edit-task', errors: [], message: '' };
  }
  if (
    claim.prMetadataExempt === PR_METADATA_EXEMPT_REVIEW_CONTINUATION &&
    typeof claim.reviewId === 'string' &&
    claim.reviewId.trim()
  ) {
    return {
      ok: true,
      skipped: true,
      skipReason: 'review-continuation',
      errors: [],
      message: '',
    };
  }
  const lineSources = [];
  if (claim.task?.brief != null && typeof claim.task.brief === 'string') {
    lineSources.push(stripFencedCodeBlocks(claim.task.brief));
  }
  if (claim.body != null || lineSources.length === 0) {
    lineSources.push(stripFencedCodeBlocks(claim.body == null ? '' : String(claim.body)));
  }

  const errors = [];
  validateClass(lineSources, errors);
  const playbook = validatePlaybook(claim, lineSources, errors);

  if (playbook === 'bug-fix') {
    const bugFixOk = lineSources.some(
      (lines) =>
        acceptanceStartsWithCommand(lines) || recordedRepro(lines) || noAutomatedRepro(lines),
    );
    if (!bugFixOk) {
      errors.push({
        field: 'Playbook',
        code: 'bug-fix-repro-missing',
        message:
          'a bug-fix pull request needs ACCEPTANCE to start with a failing command, ' +
          'or a waiver (repro: recorded plus a link, or no-automated-repro plus a reason)',
      });
    }
  }

  if (errors.length === 0) {
    return { ok: true, skipped: false, errors: [], message: '' };
  }
  const message =
    errors.length === 1
      ? errors[0].message
      : `pull request brief metadata invalid: ${errors.map((e) => e.message).join('; ')}`;
  return { ok: false, skipped: false, errors, message };
}

/**
 * Enforce pull-request metadata when opt-in enforcement is enabled.
 * Defaults strictly off unless RUNNER_VALIDATE_PR_METADATA === 'true' or `enabled: true`.
 */
export function assertPullRequestMetadata(claim, { enabled, env = process.env } = {}) {
  const active = typeof enabled === 'boolean' ? enabled : prMetadataEnforcementEnabled(env);
  if (!active) {
    return { ok: true, skipped: true, skipReason: 'disabled', errors: [], message: '' };
  }
  const result = validatePullRequestMetadata(claim);
  if (!result.ok) {
    const err = new Error(result.message);
    err.code = 'invalid-pr-metadata';
    err.details = result.errors;
    throw err;
  }
  return result;
}
