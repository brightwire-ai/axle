// Display text for a runtime specialist's bound chat channel (runtime-specialists-plan D10, Casey 2026-11-01).
// The approver sees which channel would route straight to the seat and whose ask it was.

export interface SpecialistChannel {
  provider?: string;
  id?: string;
  kind?: string;
  label?: string;
}

export interface SpecialistChannelState {
  state?: string;
  reason?: string;
}

export function channelText(channel?: SpecialistChannel | null): string {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!channel || !channel.id) return 'none';
  const where =
    channel.provider === 'msteams'
      ? 'Teams'
      : channel.provider === 'mattermost'
        ? 'Mattermost'
        : channel.provider || 'chat';
  const name =
    channel.label || `${channel.kind === 'group' ? 'group chat' : 'channel'} ${channel.id}`;
  return `${where} ${name}`;
}

/** Live column: the bound channel and the sidecar's last report (bound, unverified, conflict). */
export function liveChannelText(
  channel?: SpecialistChannel | null,
  state?: SpecialistChannelState | null,
): string {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!channel || !channel.id) return '—';
  const s = state?.state ? ` (${state.state})` : ' (pending reconcile)';
  return `${channelText(channel)}${s}`;
}

/** Proposal column: only a channel that differs from the live one is waiting for approval. */
export function proposedChannelText(
  live?: SpecialistChannel | null,
  proposal?: { channel?: SpecialistChannel | null; channelRequestedBy?: string | null } | null,
): string | null {
  if (!proposal || proposal.channel === undefined) return null;
  const next = proposal.channel;
  const same =
    (live?.provider || '') === (next?.provider || '') &&
    (live?.id || '').toLowerCase() === (next?.id || '').toLowerCase();
  if (same) return null;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!next || !next.id) return 'remove channel';
  const ask = proposal.channelRequestedBy ? ` — asked: "${proposal.channelRequestedBy}"` : '';
  return `bind ${channelText(next)}${ask}`;
}
