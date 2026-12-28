/**
 * Decision for an `axle/independent-review` status that was posted pending only
 * because the pull request commits lookup failed when the review row was created.
 *
 * The creation path treats an unreadable commit list as runner work and posts
 * pending. The verdict path writes the terminal status only when the pull request
 * still classifies as runner work, so a pending status posted for a pull request
 * that later reads as non-runner is never finalized. This module says whether the
 * status for that exact sha may be finalized, and to what.
 *
 * It is a pure function: no GitHub call, no audit write, no clock, and it does not
 * mutate its input. It returns the intended decision only, so repeating it is
 * idempotent; a failed status publication is the caller's concern.
 *
 * Fail-closed invariants:
 * - `success` is returned only for an independent `approve` posted as a review on
 *   the exact current head. Recovered metadata alone never produces `success`.
 * - Runner work keeps its independent-review requirement. Nothing here downgrades it.
 * - Booleans are compared strictly, so a truthy non-boolean never unlocks a
 *   finalization. An empty-string sha counts as missing.
 * - Malformed input never throws and never finalizes. An input that is not an
 *   object, or that has no `recorded` object, returns `none`: without a recorded
 *   pending status there is nothing this module may touch. A missing `recovered`
 *   or a malformed `verdict` on an otherwise eligible input returns `keep-pending`.
 */

export const RECONCILE_ACTIONS = Object.freeze({
  NONE: 'none',
  KEEP_PENDING: 'keep-pending',
  FINALIZE: 'finalize',
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const shaOf = (value) => (typeof value === 'string' && value !== '' ? value : null);

const none = (reason) => ({ action: RECONCILE_ACTIONS.NONE, state: null, reason });
const keepPending = (reason) => ({ action: RECONCILE_ACTIONS.KEEP_PENDING, state: null, reason });
const finalize = (state, reason) => ({ action: RECONCILE_ACTIONS.FINALIZE, state, reason });

/**
 * @param {object} input
 * @param {boolean} input.flagEnabled `requireIndependentVerification`.
 * @param {boolean} input.tenantReview
 * @param {{state: 'pending'|'success'|'failure'|null, sha: string|null, lookupFailedAtCreation: boolean}} input.recorded
 *   The status recorded when the review row was created.
 * @param {string|null} input.currentHeadSha
 * @param {{ok: boolean, runnerWork: boolean|null}} input.recovered
 *   The authoritative re-classification. `ok: false` means the lookup failed again.
 * @param {null|{verdict: 'approve'|'request_changes'|'comment', postedAs: 'review'|'comment', sha: string|null, independent: boolean}} input.verdict
 * @param {boolean} input.humanHold
 * @returns {{action: 'none'|'keep-pending'|'finalize', state: 'success'|'failure'|null, reason: string}}
 *   `state` is the status to post when `action` is `finalize`, otherwise null.
 */
export function decideReviewStatusReconciliation(input) {
  if (!isObject(input)) return none('malformed-input');

  // 1. These reviews post no status today.
  if (input.flagEnabled !== true) return none('flag-disabled');
  if (input.tenantReview !== false) {
    return none(input.tenantReview === true ? 'tenant-review' : 'malformed-input');
  }

  // 2. Nothing to reconcile, and a terminal status is never overwritten.
  const recorded = input.recorded;
  if (!isObject(recorded)) return none('malformed-input');
  if (recorded.state !== 'pending') return none('not-pending');

  // 3. A pending status posted for real runner work is finalized by the verdict path.
  if (recorded.lookupFailedAtCreation !== true) return none('lookup-did-not-fail');

  // 4. A new head gets its own status. A result is never carried across revisions.
  const headSha = shaOf(input.currentHeadSha);
  const recordedSha = shaOf(recorded.sha);
  if (!headSha || !recordedSha || headSha !== recordedSha) return none('head-changed');

  // 5. Only an explicit `false` clears the hold.
  if (input.humanHold !== false) return keepPending('human-hold');

  // 6. A repeated lookup failure stays conservative.
  const recovered = input.recovered;
  if (!isObject(recovered) || recovered.ok !== true) return keepPending('lookup-failed');
  if (typeof recovered.runnerWork !== 'boolean') return keepPending('classification-unknown');

  // 7. The verdict must exist, be for this head, and come from an independent reviewer.
  const verdict = input.verdict;
  if (!isObject(verdict)) return keepPending('no-verdict');
  if (shaOf(verdict.sha) !== headSha) return keepPending('verdict-sha-mismatch');
  if (verdict.independent !== true) return keepPending('verdict-not-independent');

  // 8.
  if (verdict.verdict === 'request_changes' && verdict.postedAs === 'review') {
    return finalize('failure', 'independent-changes-requested');
  }

  // 9. Both recovered classifications end here: a non-runner pull request reaches
  // the success it would have received at creation, and runner work reaches
  // success only through this independent approval.
  if (verdict.verdict === 'approve' && verdict.postedAs === 'review') {
    return finalize('success', 'independent-approval');
  }

  // 10. A comment verdict, or an approve posted as a comment, approves nothing.
  return keepPending('verdict-not-terminal');
}
