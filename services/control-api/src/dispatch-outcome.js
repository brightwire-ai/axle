// Dispatch outcome classification: one pure decision over a submission result plus the
// authoritative runner rows for a card.
//
// The problem it closes: "resubmit once on failed or timed-out" cannot tell a confirmed terminal
// `timed-out` runner from a submission whose response was lost (client or transport timeout, no
// acknowledgement, no runner id). After a lost response the original dispatch may already be queued
// or running, so a resubmission can duplicate work. This module answers HOLD whenever the outcome
// is not proven, and `retry-once` in exactly one case: a confirmed terminal failure of an
// acknowledged runner, a complete well-formed inventory, no sibling runner active or in an
// unrecognized status, a recovery that is known to be unused, and passing ownership and policy
// checks.
//
// Pure by construction: no imports, no I/O, no clock. It never mutates its input, never calls the
// Control API and never changes authorization. Nothing calls it yet; wiring is a later change.

// Frozen copies of the admission.js lists (RUNNER_ACTIVE_STATES, RUNNER_TERMINAL_STATES); a test
// pins them to the originals. `partial` is active. `needs-input` and `cancelled` release the lease.
export const ACTIVE_STATES = Object.freeze(['queued', 'running', 'partial']);
export const TERMINAL_STATES = Object.freeze(['succeeded', 'failed', 'timed-out', 'cancelled']);

const FAILED_STATES = Object.freeze(['failed', 'timed-out']);
const KNOWN_STATES = Object.freeze([...ACTIVE_STATES, ...TERMINAL_STATES, 'needs-input']);

// The runner ledger spells the state `timed-out`; notices may carry `timed_out`.
export function normalizeRunnerStatus(status) {
  if (typeof status !== 'string') return '';
  const normalized = status.trim().toLowerCase();
  return normalized === 'timed_out' ? 'timed-out' : normalized;
}

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isId = isNonEmptyString;
// A well-formed row names its runner (`id`), its card (`cardId`), and its `status`, all as
// non-empty strings. `card_id` is not a spelling of `cardId`: a row that carries only `card_id`,
// or whose `status` is missing, non-string, or blank, is malformed and makes the inventory
// incomplete.
const isRow = (row) =>
  row !== null &&
  typeof row === 'object' &&
  !Array.isArray(row) &&
  isId(row.id) &&
  isId(row.cardId) &&
  isNonEmptyString(row.status);

// The number of distinct runner ids recorded for a card. Duplicate notices and repeated rows with
// one id count once. 0 when `cardId` is not a usable id: no card can match it. null when the rows
// are not an array, cannot be read, or include a malformed row (see isRow): a ledger that was not
// read reliably has no count, so a malformed row is never skipped silently.
export function countDistinctAttempts(rows, cardId) {
  if (!Array.isArray(rows)) return null;
  if (!isId(cardId)) return 0;
  try {
    const ids = new Set();
    for (const row of rows) {
      if (!isRow(row)) return null;
      if (row.cardId === cardId) ids.add(row.id);
    }
    return ids.size;
  } catch {
    return null;
  }
}

// Canonical runner-row contract:
//   - Required: `id` (non-empty string), `cardId` (non-empty string; `card_id` alone is malformed
//     so missing card bindings fail closed), and `status` (non-empty string, normalized by
//     normalizeRunnerStatus; missing, non-string, or blank status makes the row malformed and the
//     inventory incomplete).
//   - Optional lease-scope fields (consulted only on the unacknowledged path when a card has
//     multiple rows): `slug` and `branch` (non-empty strings when present). When any row on the
//     card carries `slug` or `branch`, every row on the card must carry the same non-empty string
//     for that field; differing, partial, or unusable values fail closed (`unknown` / `hold` /
//     `ambiguous-rows`).
//
// Unacknowledged multi-row and terminal-failure contract:
// Because this classifier is pure (no I/O, no clock, no pre-submission snapshot), it neither guesses
// a newest row from ordering metadata nor authorizes a retry without an acknowledged runner id:
//   - Any unacknowledged card rows that disagree on status (even if they carry generation or
//     creation-time metadata), name multiple distinct active or failed runners, or mix/partially
//     carry `slug` or `branch` hold with `unknown` / `hold` / `ambiguous-rows`.
//   - An unacknowledged submission that sees a `failed` or `timed-out` row holds with
//     `unknown` / `hold` / `unacknowledged-terminal-failure` and `retriesLeft: null`: without
//     acknowledgement or enforceable submission correlation, that terminal row may predate the
//     lost submission.
//   - Only an acknowledged runner (`submission.acknowledged === true` with a non-empty `runnerId`)
//     can return `retry-once` or `blocked`, and only after every fail-closed guard passes.
const isPresent = (value) => value !== undefined && value !== null;

// Lease scope check: when any row in a multi-row unacknowledged card inventory carries `slug` or
// `branch`, every row on the card must carry the same non-empty string for that field; differing,
// partial, or unusable values fail closed as `ambiguous-rows`.
function hasConsistentScopeField(rows, field) {
  if (!rows.some((row) => isPresent(row[field]))) return true;
  let expected = null;
  for (const row of rows) {
    const value = row[field];
    if (!isId(value)) return false;
    if (expected === null) expected = value;
    else if (value !== expected) return false;
  }
  return true;
}

function hasSameLeaseScope(rows) {
  return hasConsistentScopeField(rows, 'slug') && hasConsistentScopeField(rows, 'branch');
}

// `retriesLeft` is 1 only for `retry-once` and 0 only for `blocked`. Every other result reports
// null: no retry budget was verified for it, so none is stated.
function result(outcome, action, reason, runnerId = null, attempts = null, retriesLeft = null) {
  return { outcome, action, runnerId, attempts, retriesLeft, reason };
}

// Rule 7: a confirmed terminal failure. `retry-once` and `blocked` both require every fail-closed
// guard to pass; otherwise the caller holds instead of retrying or treating an incomplete
// reconciliation as permanently blocked.
function classifyTerminalFailure(
  input,
  runnerId,
  attempts,
  complete,
  otherRunnerActive,
  otherRunnerUnknown = false,
) {
  const terminal = (action, reason, retriesLeft = null) =>
    result('terminal-failed', action, reason, runnerId, attempts, retriesLeft);
  // A partial read cannot rule out a newer runner for the card, so it neither retries nor blocks.
  if (!complete) return terminal('hold', 'inventory-incomplete');
  if (otherRunnerActive) return terminal('hold', 'other-runner-active');
  if (otherRunnerUnknown) return terminal('hold', 'other-runner-status-unknown');
  if (input.ownershipOk !== true) return terminal('hold', 'ownership');
  if (input.policyOk !== true) return terminal('hold', 'policy');
  const recovery = input.recoveryAttempts;
  if (!Number.isInteger(recovery) || recovery < 0) return terminal('hold', 'recovery-unknown');
  if (recovery >= 1) return terminal('blocked', 'recovery-used', 0);
  return terminal('retry-once', 'confirmed-terminal-failure', 1);
}

function classify(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return result('unknown', 'hold', 'invalid-input');
  }
  const { cardId, submission, inventory } = input;
  if (!isId(cardId)) return result('unknown', 'hold', 'missing-card-id');
  if (submission === null || typeof submission !== 'object' || Array.isArray(submission)) {
    return result('unknown', 'hold', 'invalid-submission');
  }
  // Acknowledged means both: the flag and a runner id. An acknowledgement without an id, or an id
  // without an acknowledgement, is handled as unacknowledged.
  const acknowledged = submission.acknowledged === true && isId(submission.runnerId);
  const ackId = acknowledged ? submission.runnerId : null;

  // A read is complete only when it says so and every row is well formed. A malformed row means
  // the ledger was not read reliably, which is the same as a partial read.
  const rows = Array.isArray(inventory) ? inventory.filter(isRow) : [];
  const complete =
    Array.isArray(inventory) &&
    input.inventoryComplete === true &&
    rows.length === inventory.length;
  const attempts = complete ? countDistinctAttempts(inventory, cardId) : null;
  const cardRows = rows.filter((row) => row.cardId === cardId);

  let matched;
  if (acknowledged) {
    // Only the acknowledged runner is the original. When it is absent (even from a complete read),
    // or recorded under another card, no other row for the card stands in for it.
    // The raw entries are checked first: a malformed row is dropped from `rows`, and one that
    // names the acknowledged runner (for example, a notice without a usable `cardId` or with a
    // missing, non-string, or blank `status`) is evidence about that runner that cannot be read,
    // so it holds.
    const isMalformedAckRow = (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      entry.id === ackId &&
      !isRow(entry);
    if (Array.isArray(inventory) && inventory.some(isMalformedAckRow)) {
      return result('unknown', 'hold', 'acknowledged-runner-malformed-row', ackId, attempts);
    }
    const ackRows = rows.filter((row) => row.id === ackId);
    if (ackRows.length === 0) {
      return result(
        'unknown',
        'hold',
        complete ? 'acknowledged-runner-missing' : 'inventory-unavailable',
        ackId,
        attempts,
      );
    }
    if (ackRows.some((row) => row.cardId !== cardId)) {
      return result('unknown', 'hold', 'acknowledged-runner-card-mismatch', ackId, attempts);
    }
    matched = ackRows;
  } else {
    // Rule 1: a stale or empty partial read is never evidence that nothing was created.
    if (!complete) return result('unknown', 'hold', 'inventory-unavailable');
    // Rule 2: not a terminal failure, and it consumes no retry.
    if (cardRows.length === 0) {
      return result('unacknowledged', 'hold', 'no-runner-for-card', null, attempts);
    }
    // Rule 3: without an acknowledged runner id, never guess or order a newest row. Rows that
    // disagree on status or name multiple distinct active/failed runners hold as `ambiguous-rows`.
    matched = cardRows;
  }

  // The matched rows are used only when they agree on one status. Rows that disagree (several
  // runners, or one id reported in two states) hold as `ambiguous-rows`.
  const statuses = new Set(matched.map((row) => normalizeRunnerStatus(row.status)));
  const ids = new Set(matched.map((row) => row.id));
  // Several runners in one agreed state: the state is known, which runner is the original is not.
  const runnerId = ids.size === 1 ? matched[0].id : null;
  if (!acknowledged && rows.some((row) => ids.has(row.id) && row.cardId !== cardId)) {
    return result('unknown', 'hold', 'runner-card-mismatch', runnerId, attempts);
  }
  if (
    statuses.size !== 1 ||
    (!acknowledged && cardRows.length > 1 && !hasSameLeaseScope(cardRows))
  ) {
    return result('unknown', 'hold', 'ambiguous-rows', runnerId, attempts);
  }
  const [status] = statuses;
  const at = (outcome, action, reason) => result(outcome, action, reason, runnerId, attempts);
  // `adopt`, `wait`, `retry-once` and `blocked` act on one runner. Several runners that are all
  // active, or all failed, name none: there is nothing to adopt and no confirmed runner to retry.
  if (runnerId === null && (ACTIVE_STATES.includes(status) || FAILED_STATES.includes(status))) {
    return at('unknown', 'hold', 'ambiguous-rows');
  }

  if (ACTIVE_STATES.includes(status)) {
    // Never start another runner: adopt a late acceptance, wait on an acknowledged one.
    return acknowledged
      ? at('active', 'wait', 'runner-active')
      : at('active', 'adopt', 'late-acceptance');
  }
  if (status === 'needs-input') return at('needs-input', 'hold', 'awaiting-input');
  if (status === 'succeeded') return at('succeeded', 'done', 'runner-succeeded');
  if (status === 'cancelled') return at('cancelled', 'hold', 'runner-cancelled');
  if (FAILED_STATES.includes(status)) {
    if (!acknowledged) {
      return at('unknown', 'hold', 'unacknowledged-terminal-failure');
    }
    const otherStatuses = cardRows
      .filter((row) => !ids.has(row.id))
      .map((row) => normalizeRunnerStatus(row.status));
    const otherRunnerActive = otherStatuses.some((s) => ACTIVE_STATES.includes(s));
    const otherRunnerUnknown = otherStatuses.some((s) => !KNOWN_STATES.includes(s));
    return classifyTerminalFailure(
      input,
      runnerId,
      attempts,
      complete,
      otherRunnerActive,
      otherRunnerUnknown,
    );
  }
  return at('unknown', 'hold', 'unrecognized-status');
}

// input: { cardId, submission: { acknowledged, runnerId, transport }, inventory, inventoryComplete,
//          recoveryAttempts, ownershipOk, policyOk }
// `inventory` null means the runner ledger was unreadable; `inventoryComplete` false means a
// partial or stale read. `submission.transport` is descriptive only: the decision rests on the
// acknowledgement and the rows, never on how the response was lost.
//
// `inventory` rows follow the canonical `runners` row contract: required `id`, `cardId` (not
// `card_id`), and `status` (all non-empty strings); optional lease-scope fields `slug` and
// `branch` (non-empty strings when present; enforced when any row on the card carries the field).
// Without an acknowledged runner id, rows that disagree on status (regardless of any ordering
// metadata), name multiple distinct active or failed runners, or mix/partially carry `slug` or
// `branch` hold with `ambiguous-rows`. Unacknowledged `failed`/`timed-out` rows hold with
// `unknown` / `unacknowledged-terminal-failure` and `retriesLeft: null` because the classifier
// cannot prove the row resulted from the lost submission. Only an acknowledged runner can return
// `retry-once` or `blocked`, and only after complete inventory, no sibling runner active or in an
// unrecognized status, valid recovery count, and passing ownership/policy checks.
//
// Returns { outcome, action, runnerId, attempts, retriesLeft, reason } with
//   outcome: unacknowledged | active | needs-input | succeeded | terminal-failed | cancelled | unknown
//   action:  hold | adopt | wait | retry-once | blocked | done
// `attempts` is the distinct runner count for the card from a complete read, else null.
// Fails closed: malformed input never throws, it holds.
export function classifyDispatchOutcome(input) {
  try {
    return classify(input);
  } catch {
    return result('unknown', 'hold', 'invalid-input');
  }
}
