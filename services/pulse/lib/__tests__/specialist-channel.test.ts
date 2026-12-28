import { describe, expect, it } from 'vitest';
import { channelText, liveChannelText, proposedChannelText } from '../specialist-channel';

const TEAMS = {
  provider: 'msteams',
  id: '19:abc@thread.tacv2',
  kind: 'channel',
  label: '#marketing',
};

describe('specialist channel text', () => {
  it('names the provider and the label, or the id when there is no label', () => {
    expect(channelText(TEAMS)).toBe('Teams #marketing');
    const mm = 'mmchan'.padEnd(26, '0');
    expect(channelText({ provider: 'mattermost', id: mm, kind: 'group' })).toBe(
      `Mattermost group chat ${mm}`,
    );
    expect(channelText(null)).toBe('none');
  });

  it('shows the sidecar state for a live binding', () => {
    expect(liveChannelText(TEAMS, { state: 'unverified' })).toBe('Teams #marketing (unverified)');
    expect(liveChannelText(TEAMS, null)).toBe('Teams #marketing (pending reconcile)');
    expect(liveChannelText(null, null)).toBe('—');
  });

  it("shows a proposed binding with the user's ask, and nothing when the channel is unchanged", () => {
    expect(
      proposedChannelText(null, { channel: TEAMS, channelRequestedBy: 'Ana: marketing channel' }),
    ).toBe('bind Teams #marketing — asked: "Ana: marketing channel"');
    expect(
      proposedChannelText(TEAMS, { channel: { ...TEAMS, id: '19:ABC@thread.tacv2' } }),
    ).toBeNull();
    expect(proposedChannelText(TEAMS, { channel: null })).toBe('remove channel');
    expect(proposedChannelText(TEAMS, { extraTools: [] } as never)).toBeNull();
  });
});
