// Who an Admin Review (or legacy Human Review) card is waiting on. The list name is not the owner.
// Held for review: explicit human-only gate (owner_type human, human-only/protected/core-approval/
// hard-limit/site-publish), status admin-review / human-review / needs-admin / needs-human / human
// (or space variants Needs Admin / Needs Human), or a needs-admin / needs-human label.
// Everything else on that list (agent-owned STATE, or no STATE block) goes back to a working list.

import { isHumanOnlyGate, isNeedsAdminLabel, isReviewStateStatus } from './review-list-compat.js';

function stateOf(card) {
  if (!card || card.state == null || typeof card.state !== 'object' || Array.isArray(card.state))
    return null;
  return card.state;
}

/**
 * Target reviewer for a review-list card:
 * - `'human'` when an explicit human-only gate applies (`owner_type: 'human'`, `human-only`,
 *   `protected`, `core-approval`, `hard-limit`, `site-publish`).
 * - `'admin'` when held by `admin-review` / `human-review` / `needs-admin` / `needs-human` /
 *   `human` status or `needs-admin` / `needs-human` label without an explicit human-only gate.
 * - `'return'` when the card should leave the review list for a working list.
 */
export function reviewTarget(card) {
  const state = stateOf(card);
  if (isHumanOnlyGate(card, state)) return 'human';
  if (!state || !Object.keys(state).length) return 'return';
  const labeled = (Array.isArray(card.labels) ? card.labels : []).some((label) =>
    isNeedsAdminLabel(label),
  );
  if (isReviewStateStatus(state.status) || labeled) return 'admin';
  return 'return';
}

/** `'human'` when held on Admin Review / Human Review; `'return'` when it should leave for a working list. */
export function reviewDisposition(card) {
  return reviewTarget(card) === 'return' ? 'return' : 'human';
}

/** Working list an agent-owned or STATE-less review card should return to. */
export function workingListFor(card) {
  const state = stateOf(card);
  if (!state) return 'Backlog';
  const status = String(state.status ?? '')
    .trim()
    .toLowerCase();
  if (status === 'qa') return 'QA';
  if (status === 'in-progress' || status === 'in_progress') return 'In Progress';
  if (status === 'backlog') return 'Backlog';
  if (status === 'ready') return 'Ready';
  if (status === 'question') return 'Question';
  return 'Backlog';
}
