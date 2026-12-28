// HTTP answer for a default-model Save, decided from the merge result and one
// observation of the head commit's checks. Pure: no imports, no I/O, no clock,
// and the input is never mutated.
//
// This module does not decide whether a merge is allowed. The diff check, the
// merge gate and the independent-review requirement stay in their own code
// paths. It only reports what was observed, and whether merge processing should
// continue after the HTTP request has been answered.

/** Upper bound for work inside the HTTP request, far below any upstream gateway timeout. */
export const SAVE_RESPONSE_BUDGET_MS = 15000;

// Same name as INDEPENDENT_REVIEW_CONTEXT in independent-review.js. Repeated
// here because this module has no imports.
const INDEPENDENT_REVIEW_CONTEXT = 'axle/independent-review';

// Outcome states as GitHubClient.commitChecks emits them. A commit status that
// is neither success nor pending keeps its own state (failure, error). A
// completed check run keeps its conclusion.
const FAILING_STATES = new Set([
  'failure',
  'error',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]);
// Same rule as independentCheckGap: when a required list is given, a context
// outside it may also conclude skipped or neutral. A required context, and
// every context when nothing is required, must be exactly success.
const TOLERATED_WHEN_NOT_REQUIRED = new Set(['skipped', 'neutral']);

/** A plain object only. An array, Date, Map, Set, RegExp or class instance is not one. */
function isObject(value) {
  if (value == null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

/**
 * An absent count reads as 0 here; readChecks records separately whether it
 * was given. Anything else that is not a non-negative safe integer is
 * unreadable (null).
 */
function countOf(value) {
  if (value === undefined) return 0;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function unique(names) {
  return [...new Set(names)];
}

/**
 * Normalize one check observation. Returns null when it cannot be read or when
 * its counts contradict each other or the outcome list; the caller reports
 * that as checks-unavailable and never as green.
 */
function readChecks(checks) {
  if (!isObject(checks) || checks.unavailable === true) return null;
  if (checks.unavailable !== undefined && checks.unavailable !== false) return null;
  const failed = countOf(checks.failed);
  const pending = countOf(checks.pending);
  if (failed == null || pending == null) return null;

  let required = [];
  if (checks.required !== undefined) {
    if (!Array.isArray(checks.required)) return null;
    // for...of reads a hole in a sparse array as undefined; `some` would skip it.
    for (const name of checks.required) {
      if (typeof name !== 'string' || !name) return null;
    }
    required = unique(checks.required);
  }

  const hasOutcomes = checks.outcomes !== undefined;
  let outcomes = [];
  if (hasOutcomes) {
    if (!Array.isArray(checks.outcomes)) return null;
    for (const outcome of checks.outcomes) {
      if (!isObject(outcome)) return null;
      if (typeof outcome.name !== 'string' || !outcome.name) return null;
      if (typeof outcome.state !== 'string') return null;
    }
    outcomes = checks.outcomes.map((outcome) => ({ name: outcome.name, state: outcome.state }));
  }

  const hasTotal = checks.total !== undefined;
  const total = hasTotal ? countOf(checks.total) : outcomes.length;
  if (total == null) return null;
  // The total counts exactly the listed outcomes.
  if (hasTotal && hasOutcomes && total !== outcomes.length) return null;
  // More failed and pending checks than checks. A bare `{ failed: 1 }`, with
  // neither a total nor outcomes to compare against, stays readable.
  if ((hasTotal || hasOutcomes) && failed + pending > total) return null;
  // Without outcomes, a failed or pending count that was not given is
  // unobserved, not proven zero.
  const countsOnlyPartial =
    !hasOutcomes && (checks.failed === undefined || checks.pending === undefined);
  return { failed, pending, total, required, outcomes, countsOnlyPartial };
}

/**
 * State of one required context: `missing` when no outcome carries its name,
 * otherwise the worst state reported under that name: a failure first, then
 * `pending`, then `unknown` for a state this module does not know. Only an
 * exact `success` on every report is green.
 */
function requiredState(name, outcomes) {
  const states = outcomes.filter((outcome) => outcome.name === name).map((o) => o.state);
  if (!states.length) return 'missing';
  if (states.some((state) => FAILING_STATES.has(state))) return 'failure';
  if (states.includes('pending')) return 'pending';
  if (states.some((state) => state !== 'success')) return 'unknown';
  return 'success';
}

function classify(landed, checks, elapsedMs) {
  const reason = landed && typeof landed.reason === 'string' ? landed.reason : null;
  const answer = (httpStatus, state, extra = {}) => ({
    httpStatus,
    state,
    applied: false,
    waitInRequest: false,
    continueOutsideRequest: false,
    outstanding: [],
    reason,
    ...extra,
  });
  // Rules 5-7: the checks have not concluded. Merge processing continues
  // outside the request. waitInRequest only says that budget is left; the
  // caller decides whether to spend it, and never waits past the budget.
  const withinBudget =
    typeof elapsedMs === 'number' &&
    Number.isFinite(elapsedMs) &&
    elapsedMs >= 0 &&
    elapsedMs < SAVE_RESPONSE_BUDGET_MS;
  const waiting = (state, outstanding) =>
    answer(202, state, {
      waitInRequest: withinBudget,
      continueOutsideRequest: true,
      outstanding: unique(outstanding),
    });

  // 1. Merged is the only applied state.
  if (landed && landed.merged === true) return answer(200, 'merged', { applied: true });
  // 2. The merge queue owns the pull request.
  if (landed && landed.queued === true) return answer(202, 'queued');

  // 3. Unreadable checks are never green.
  const seen = readChecks(checks);
  if (!seen) return answer(202, 'checks-unavailable', { continueOutsideRequest: true });

  const states = new Map(seen.required.map((name) => [name, requiredState(name, seen.outcomes)]));
  const requiredIn = (...wanted) =>
    seen.required.filter((name) => wanted.includes(states.get(name)));
  const namesWhere = (test) => seen.outcomes.filter(test).map((o) => o.name);

  // 4. A failed check ends processing. The pull request stays open. Every
  // outcome is read, required or not, and the counts are not trusted alone.
  const failedNames = namesWhere((o) => FAILING_STATES.has(o.state));
  if (seen.failed > 0 || failedNames.length) {
    return answer(202, 'failed-checks', {
      outstanding: unique([...requiredIn('failure'), ...failedNames]),
    });
  }

  const open = requiredIn('pending', 'missing');
  // 5. The independent review is expected and has not concluded.
  if (open.includes(INDEPENDENT_REVIEW_CONTEXT)) {
    return waiting('pending-review', [INDEPENDENT_REVIEW_CONTEXT, ...open]);
  }
  // 6. Another check is pending.
  const pendingNames = namesWhere((o) => o.state === 'pending');
  if (seen.pending > 0 || pendingNames.length) {
    return waiting('pending-checks', [...open, ...pendingNames]);
  }
  // 7. Nothing has reported, or a required context has not reported.
  if (seen.total === 0 || open.length) return waiting('checks-not-started', open);

  // Every outcome has concluded without a known failure. One that is still not
  // green is in a state this module cannot read, which is never green.
  const isRequired = new Set(seen.required);
  const unreadNames = namesWhere((o) => {
    if (o.state === 'success') return false;
    if (isRequired.has(o.name) || !isRequired.size) return true;
    return !TOLERATED_WHEN_NOT_REQUIRED.has(o.state);
  });
  if (unreadNames.length) {
    return answer(202, 'checks-unavailable', {
      continueOutsideRequest: true,
      outstanding: unique(unreadNames),
    });
  }

  // Counts alone, with the failed or pending count left out, do not show that
  // the checks are green.
  if (seen.countsOnlyPartial) {
    return answer(202, 'checks-unavailable', { continueOutsideRequest: true });
  }

  // 8 and 9. Checks are green and the pull request is not merged, for example
  // the merge gate refused or the head is behind base.
  return answer(202, 'not-merged');
}

function decide(input) {
  const source = isObject(input) ? input : {};
  const landed = isObject(source.landed) ? source.landed : null;
  const pr = isObject(source.pr) ? source.pr : {};
  const decision = classify(landed, source.checks, source.elapsedMs);
  return {
    httpStatus: decision.httpStatus,
    state: decision.state,
    applied: decision.applied,
    waitInRequest: decision.waitInRequest,
    continueOutsideRequest: decision.continueOutsideRequest,
    outstanding: decision.outstanding,
    // The same pull request is echoed back, so a repeated Save never proposes a new one.
    pr: {
      number: Number.isSafeInteger(pr.number) && pr.number > 0 ? pr.number : null,
      url: stringOrNull(pr.url),
      branch: stringOrNull(pr.branch),
      reused: pr.reused === true,
    },
    // currentModel is echoed unchanged. It is never replaced by requestedModel here.
    currentModel: stringOrNull(source.currentModel),
    requestedModel: stringOrNull(source.requestedModel),
    reason: decision.reason,
  };
}

/**
 * Decide the HTTP answer for a default-model Save.
 *
 * Input: `{ landed, checks, pr, currentModel, requestedModel, elapsedMs }`.
 * `landed` is the merge result or null. `checks` is one observation of the
 * head commit's checks or null. `elapsedMs` is the time already spent in the
 * request.
 *
 * Returns `{ httpStatus, state, applied, waitInRequest, continueOutsideRequest,
 * outstanding, pr, currentModel, requestedModel, reason }`. `httpStatus` is 200
 * only when `landed.merged === true`, otherwise 202. Malformed input does not
 * throw; it is answered as a state that is not applied.
 */
export function decideDefaultModelSaveResponse(input) {
  try {
    return decide(input);
  } catch {
    // Input that throws while it is read (a throwing getter or proxy) is unreadable.
    return decide(undefined);
  }
}
