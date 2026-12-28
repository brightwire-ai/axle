// Decisions for the coder outer loop and the typed review (issue #2132, Batch 1).
// Pure: no process, filesystem, git, or network access, and no imports. Every result
// carries a decision and a reason code only, never coder output, a diff, or a credential.
// Invalid configuration fails closed.

/** A coder pass that is finished prints this marker on a line of its own. */
export const COMPLETION_MARKER = 'AXLE_RUN_COMPLETE';

export const LOOP_DEFAULTS = Object.freeze({ maxPasses: 3, hangGraceMs: 60_000 });

export const REVIEW_SCORE_MIN = 0;
export const REVIEW_SCORE_MAX = 10;

const MAX_PASSES_LIMIT = 10;
const EXITS = new Set(['exited', 'timeout', 'hang', 'error']);

const CHECKLIST_MAX_ITEMS = 200;
const LIST_MAX_ITEMS = 100;
const ITEM_MAX_BYTES = 1_000;
const BRIEF_MAX_BYTES = 7_500;
// Indices scanned per list, so a huge or sparse array can not spin the loop.
const LIST_SCAN_MAX = 10_000;

const REVIEW_KEYS = Object.freeze(['summary', 'score', 'blockingFindings']);
const REVIEW_TEXT_MAX_CHARS = 200_000;
const SUMMARY_MAX_CHARS = 2_000;
const FINDING_MAX_CHARS = 500;
const FINDINGS_MAX = 50;

/** Never throws: Array.isArray throws on a revoked proxy, which is not a usable object. */
function isObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** True when one line of the coder output, trimmed, is exactly the marker. */
export function hasCompletionMarker(output) {
  if (typeof output !== 'string') return false;
  return output.split(/\r?\n|\r/).some((line) => line.trim() === COMPLETION_MARKER);
}

function decision(action, reason, nextPass = null) {
  return { action, reason, nextPass };
}

/**
 * Decide what follows coder pass `pass` (1-based): complete, continue with a fresh pass, or fail.
 * `exit` is 'exited', 'timeout', 'hang', or 'error'. The result is exactly { action, reason, nextPass }.
 */
export function decideNextPass(input) {
  let fields;
  try {
    if (!isObject(input)) return decision('fail', 'invalid-input');
    const {
      pass,
      maxPasses = LOOP_DEFAULTS.maxPasses,
      output,
      exit,
      markerSeenBefore = false,
    } = input;
    fields = { pass, maxPasses, output, exit, markerSeenBefore };
  } catch {
    return decision('fail', 'invalid-input');
  }
  const { pass, maxPasses, output, exit, markerSeenBefore } = fields;
  if (!Number.isInteger(maxPasses) || maxPasses < 1 || maxPasses > MAX_PASSES_LIMIT) {
    return decision('fail', 'invalid-max-passes');
  }
  if (!Number.isInteger(pass) || pass < 1 || pass > maxPasses) {
    return decision('fail', 'invalid-pass');
  }
  if (typeof exit !== 'string' || !EXITS.has(exit)) return decision('fail', 'invalid-exit');

  if (markerSeenBefore === true || hasCompletionMarker(output)) {
    // A hang or a timeout after the marker is still a finished run. A coder error is not.
    return exit === 'error'
      ? decision('fail', 'coder-error-after-marker')
      : decision('complete', 'marker');
  }
  if (exit === 'error') return decision('fail', 'coder-error');
  if (exit === 'exited' && (typeof output !== 'string' || output.trim() === '')) {
    return decision('fail', 'silence-before-marker');
  }
  // 'exited' with output, 'timeout', or 'hang': the next pass starts fresh from durable card state.
  if (pass >= maxPasses) return decision('fail', 'pass-cap');
  return decision('continue', exit === 'exited' ? 'no-marker' : exit, pass + 1);
}

function utf8Bytes(codePoint) {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** Longest prefix of `text` that fits `maxBytes` of UTF-8 without splitting a character. */
function truncateUtf8(text, maxBytes) {
  if (text.length <= maxBytes / 4) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    bytes += utf8Bytes(ch.codePointAt(0));
    if (bytes > maxBytes) return text.slice(0, end);
    end += ch.length;
  }
  return text;
}

/**
 * Up to `maxItems` strings from `value`, each capped. The length is read once and at most
 * LIST_SCAN_MAX indices are scanned; an entry past that bound is dropped.
 */
function stringList(value, maxItems) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const { length } = value;
  const end = Number.isInteger(length) && length > 0 ? Math.min(length, LIST_SCAN_MAX) : 0;
  for (let i = 0; i < end && out.length < maxItems; i += 1) {
    const item = value[i];
    if (typeof item === 'string') out.push(truncateUtf8(item, ITEM_MAX_BYTES));
  }
  return out;
}

/**
 * Context for a fresh coder pass, built only from durable card state: checklist, brief,
 * verify, and owns, each copied and capped. Every other key is ignored, so a prior
 * transcript can not pass through. Never throws.
 */
export function freshPassContext(input) {
  const state = { checklist: [], brief: '', verify: [], owns: [] };
  let pass = 1;
  try {
    if (isObject(input)) {
      const { pass: requested, cardState: card } = input;
      if (Number.isInteger(requested) && requested >= 1) pass = requested;
      if (isObject(card)) {
        state.checklist = stringList(card.checklist, CHECKLIST_MAX_ITEMS);
        const { brief } = card;
        if (typeof brief === 'string') state.brief = truncateUtf8(brief, BRIEF_MAX_BYTES);
        state.verify = stringList(card.verify, LIST_MAX_ITEMS);
        state.owns = stringList(card.owns, LIST_MAX_ITEMS);
      }
    }
  } catch {
    return { pass: 1, state: { checklist: [], brief: '', verify: [], owns: [] } };
  }
  return { pass, state };
}

const FENCE_OPEN = /^[ \t]*```([^`\r\n]*)$/;
const FENCE_CLOSE = /^[ \t]*```[ \t]*$/;

/**
 * The last closed fenced block tagged `json` or untagged, or the whole text when there is
 * none. Fences are paired line by line: any info tag opens a fence, so a quoted ```js or
 * ```diff block is skipped as a unit, and only a line of bare backticks closes one, so
 * backticks inside a JSON string do not. A fence that never closes is not a candidate: a
 * truncated reply fails closed instead of being parsed to the end of the text.
 */
function reviewPayload(text) {
  let last = null;
  let open = null;
  for (const line of text.split(/\r?\n|\r/)) {
    if (open === null) {
      const match = FENCE_OPEN.exec(line);
      if (match) open = { tag: match[1].trim().toLowerCase(), lines: [] };
    } else if (FENCE_CLOSE.test(line)) {
      if (open.tag === '' || open.tag === 'json') last = open.lines.join('\n');
      open = null;
    } else {
      open.lines.push(line);
    }
  }
  return (last === null ? text : last).trim();
}

/**
 * Validate `value` as a review object. Returns { error, review }: a reason code and null, or
 * null and a validated copy. Each property, the findings length, and each finding are read
 * once, and callers use only the copy, so a stateful getter can not change what was checked.
 * A throwing getter or proxy trap yields a reason code. Never echoes the value.
 */
function checkReview(value) {
  const fail = (error) => ({ error, review: null });
  try {
    if (!isObject(value)) return fail('not-an-object');
    const keys = Object.keys(value);
    if (keys.some((key) => !REVIEW_KEYS.includes(key))) return fail('unknown-key');
    if (REVIEW_KEYS.some((key) => !keys.includes(key))) return fail('missing-key');
    const { summary, score, blockingFindings } = value;
    if (
      typeof summary !== 'string' ||
      summary.trim() === '' ||
      summary.length > SUMMARY_MAX_CHARS
    ) {
      return fail('invalid-summary');
    }
    if (!Number.isInteger(score) || score < REVIEW_SCORE_MIN || score > REVIEW_SCORE_MAX) {
      return fail('invalid-score');
    }
    if (!Array.isArray(blockingFindings)) return fail('invalid-blocking-findings');
    const { length } = blockingFindings;
    if (!Number.isInteger(length) || length < 0 || length > FINDINGS_MAX) {
      return fail('invalid-blocking-findings');
    }
    const findings = [];
    for (let i = 0; i < length; i += 1) {
      const finding = blockingFindings[i];
      if (
        typeof finding !== 'string' ||
        finding.trim() === '' ||
        finding.length > FINDING_MAX_CHARS
      ) {
        return fail('invalid-blocking-findings');
      }
      findings.push(finding);
    }
    // -0 is an integer in range; report it as 0.
    return {
      error: null,
      review: { summary, score: score === 0 ? 0 : score, blockingFindings: findings },
    };
  } catch {
    return fail('unreadable');
  }
}

/**
 * Parse the reviewer's reply into { summary, score, blockingFindings }.
 * Returns { ok: true, review } or { ok: false, error }, where error is a reason code.
 */
export function parseTypedReview(text) {
  if (typeof text !== 'string') return { ok: false, error: 'not-a-string' };
  if (text.length > REVIEW_TEXT_MAX_CHARS) return { ok: false, error: 'too-large' };
  let value;
  try {
    value = JSON.parse(reviewPayload(text));
  } catch {
    return { ok: false, error: 'not-json' };
  }
  const { error, review } = checkReview(value);
  return error ? { ok: false, error } : { ok: true, review };
}

/**
 * Decide what follows review attempt `attempt` (1-based), given the parseTypedReview result.
 * One retry on a bad object, then fail closed. A valid review is accepted, and `blocking`
 * reports whether it has blocking findings. An unreadable input fails closed.
 */
export function decideReviewRetry(input) {
  try {
    if (!isObject(input)) return { action: 'fail', reason: 'invalid-input' };
    const { attempt, parsed } = input;
    if (!Number.isInteger(attempt) || attempt < 1) {
      return { action: 'fail', reason: 'invalid-attempt' };
    }
    if (!isObject(parsed)) return { action: 'fail', reason: 'invalid-parsed' };
    const { ok } = parsed;
    if (typeof ok !== 'boolean') return { action: 'fail', reason: 'invalid-parsed' };
    if (ok) {
      const { error, review } = checkReview(parsed.review);
      if (error) return { action: 'fail', reason: 'invalid-parsed' };
      return { action: 'accept', blocking: review.blockingFindings.length > 0 };
    }
    if (attempt > 1) return { action: 'fail', reason: 'review-schema' };
    return { action: 'retry', reason: 'review-schema' };
  } catch {
    return { action: 'fail', reason: 'invalid-input' };
  }
}

/**
 * True when the pull request must not open as ready: runner-owned VERIFY failed, or the
 * accepted review has blocking findings. Anything but a clean pass on both blocks, and so
 * does an unreadable input.
 */
export function reviewBlocksPullRequest(input) {
  try {
    if (!isObject(input)) return true;
    const { verifyFailed, review } = input;
    if (verifyFailed !== false) return true;
    const checked = checkReview(review);
    if (checked.error) return true;
    return checked.review.blockingFindings.length > 0;
  } catch {
    return true;
  }
}
