// Display text for a runtime specialist's own Planka identity (runtime-specialists D13, website plan U13).
// The approver sees exactly which boards the seat would edit, what changes against the live grant, and the user's
// words. Only identifiers and status are shown: never a secret slot, key or provisioner detail.

export interface SpecialistPlankaSeat {
  boards?: string[];
}

/** The registry's public seat state (identifiers and status only). */
export interface SpecialistPlankaSeatState {
  status?: string;
  boards?: string[];
  pendingCleanup?: string[];
  error?: string;
}

export interface SeatProposalFields {
  plankaSeat?: SpecialistPlankaSeat | null;
  plankaSeatRequestedBy?: string | null;
}

const ids = (seat?: SpecialistPlankaSeat | null): string[] =>
  [...new Set((seat?.boards || []).map(String))].sort();

/**
 * Proposal column for the seat identity, from row.proposal (also when the seat is already active).
 * `live` is the approved grant (row.spec.plankaSeat of an active row), or null. null when nothing changes.
 */
export function proposedSeatText(
  live?: SpecialistPlankaSeat | null,
  proposal?: SeatProposalFields | null,
): string | null {
  if (!proposal || proposal.plankaSeat === undefined) return null;
  const before = ids(live);
  const after = ids(proposal.plankaSeat);
  if (before.join(',') === after.join(',')) return null;
  if (!after.length) return `remove Planka seat identity (boards ${before.join(', ')})`;
  const added = after.filter((b) => !before.includes(b));
  const removed = before.filter((b) => !after.includes(b));
  const delta = before.length
    ? ` (${[added.length ? `adds ${added.join(', ')}` : '', removed.length ? `removes ${removed.join(', ')}` : ''].filter(Boolean).join('; ')})`
    : ' (new identity)';
  const ask = proposal.plankaSeatRequestedBy ? ` — asked: "${proposal.plankaSeatRequestedBy}"` : '';
  return `Planka seat identity: board editor on ${after.join(', ')}${delta}${ask}`;
}

/** Live column: the seat identity's status and boards, or a dash. */
export function seatStatusText(state?: SpecialistPlankaSeatState | null): string {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!state || !state.status) return '—';
  const boards = state.boards?.length
    ? ` (boards ${ids({ boards: state.boards }).join(', ')})`
    : '';
  const cleanup = state.pendingCleanup?.length
    ? `, leaving ${state.pendingCleanup.length} board(s)`
    : '';
  return `${state.status}${boards}${cleanup}`;
}
