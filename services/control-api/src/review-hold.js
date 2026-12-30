// Who an Admin Review / Human Review card is waiting on. The list name is not the owner.
// Human-owned: owner_type human, status human-review / needs-human / human, the needs-human
// (or needs-admin) label, or a human-only / protected / hard-limit cue.
// Everything else on that list (agent-owned STATE, or no STATE block) goes back to a working list.

const HUMAN_STATUSES = new Set([
  'human-review',
  'needs-human',
  'needs-admin',
  'admin-review',
  'human',
]);
const HUMAN_LABELS = new Set([
  'needs-human',
  'needs-admin',
  'human-only',
  'protected',
  'hard-limit',
]);

function stateOf(card) {
  if (!card || card.state == null || typeof card.state !== 'object' || Array.isArray(card.state))
    return null;
  return card.state;
}

/** `human` when only a person can move the card; `return` when it should leave Human Review. */
export function reviewDisposition(card) {
  const labeled = (Array.isArray(card?.labels) ? card.labels : []).some((label) =>
    HUMAN_LABELS.has(String(label).trim().toLowerCase()),
  );
  if (labeled) return 'human';
  const state = stateOf(card);
  if (!state || !Object.keys(state).length) return 'return';
  const status = String(state.status ?? '')
    .trim()
    .toLowerCase();
  const ownerType = String(state.owner_type ?? '')
    .trim()
    .toLowerCase();
  if (ownerType === 'human' || HUMAN_STATUSES.has(status)) return 'human';
  return 'return';
}

/** Working list an agent-owned or STATE-less Human Review card should return to. */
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
