/**
 * Write-gate, owner-required, private channel, and install-app pin tests.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  channelMemberRoles,
  loadTeamsPolicy,
  normalizeMembershipType,
  resolveInstallAppId,
  SafetyError,
  validateCreateTeamArgs,
  writesGateMessage,
} from '../policy.js';

describe('writesGateMessage', () => {
  it('returns error when writes disabled', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'create_team')!, /writes disabled/);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      writesGateMessage(false, 'create_channel')!,
      /refusing create_channel without calling Graph/,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'install_app')!, /TEAMS_WRITES_ENABLED/);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      writesGateMessage(false, 'create_tab')!,
      /refusing create_tab without calling Graph/,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'delete_tab')!, /refusing delete_tab/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'update_tab')!, /refusing update_tab/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writesGateMessage(false, 'add_channel_member')!, /refusing add_channel_member/);
    assert.match(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      writesGateMessage(false, 'remove_channel_member')!,
      /refusing remove_channel_member/,
    );
  });

  it('allows when writes enabled', () => {
    assert.equal(writesGateMessage(true, 'create_team'), null);
    assert.equal(writesGateMessage(true, 'add_member'), null);
    assert.equal(writesGateMessage(true, 'create_tab'), null);
    assert.equal(writesGateMessage(true, 'delete_tab'), null);
    assert.equal(writesGateMessage(true, 'update_tab'), null);
  });

  it('TEAMS_WRITES_ENABLED unset is falsey', () => {
    const enabled = process.env.TEAMS_WRITES_ENABLED === 'true';
    assert.equal(
      writesGateMessage(process.env.TEAMS_WRITES_ENABLED === 'true', 'create_team') == null,
      enabled,
    );
  });
});

describe('loadTeamsPolicy defaults', () => {
  it('defaults writes off and sane quotas/caps', () => {
    const p = loadTeamsPolicy({});
    assert.equal(p.writesEnabled, false);
    assert.equal(p.maxTeamCreatesPerDay, 5);
    assert.equal(p.maxChannelCreatesPerDay, 20);
    assert.equal(p.requireOwnerOnCreate, true);
    assert.equal(p.maxMessagesPage, 50);
    assert.equal(p.maxMessagePages, 5);
    assert.equal(p.maxTranscriptBytes, 2_097_152);
    assert.deepEqual(p.teamVisibility, ['Private', 'Public']);
    assert.equal(p.channelOwnerAddsEnabled, false);
  });

  it('parses env overrides', () => {
    const p = loadTeamsPolicy({
      TEAMS_WRITES_ENABLED: 'true',
      TEAMS_MAX_TEAM_CREATES_PER_DAY: '3',
      TEAMS_MAX_CHANNEL_CREATES_PER_DAY: '10',
      TEAMS_TEAM_VISIBILITY: 'Private',
      TEAMS_PINNED_APP_ID: 'app-123',
      TEAMS_REQUIRE_OWNER_ON_CREATE: 'false',
      TEAMS_MAX_MESSAGES_PAGE: '25',
      TEAMS_MAX_MESSAGE_PAGES: '3',
      TEAMS_MAX_TRANSCRIPT_BYTES: '1024',
      TEAMS_CHANNEL_OWNER_ADDS_ENABLED: 'true',
    });
    assert.equal(p.writesEnabled, true);
    assert.equal(p.maxTeamCreatesPerDay, 3);
    assert.equal(p.maxChannelCreatesPerDay, 10);
    assert.deepEqual(p.teamVisibility, ['Private']);
    assert.equal(p.pinnedAppId, 'app-123');
    assert.equal(p.requireOwnerOnCreate, false);
    assert.equal(p.maxMessagesPage, 25);
    assert.equal(p.maxMessagePages, 3);
    assert.equal(p.maxTranscriptBytes, 1024);
    assert.equal(p.channelOwnerAddsEnabled, true);
  });
});

describe('validateCreateTeamArgs — owner required', () => {
  const basePolicy = {
    requireOwnerOnCreate: true,
    teamVisibility: ['Private', 'Public'],
  };

  it('requires owners when flag true', () => {
    assert.throws(
      () => validateCreateTeamArgs({ displayName: 'Probe', owners: [] }, basePolicy),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /owners\[\] is required/);
        return true;
      },
    );
    assert.throws(
      () => validateCreateTeamArgs({ displayName: 'Probe' }, basePolicy),
      /owners\[\] is required/,
    );
  });

  it('accepts owners when provided', () => {
    const v = validateCreateTeamArgs(
      {
        displayName: 'Probe Team',
        owners: ['owner@example.com'],
        visibility: 'Private',
      },
      basePolicy,
    );
    assert.equal(v.displayName, 'Probe Team');
    assert.deepEqual(v.owners, ['owner@example.com']);
    assert.equal(v.visibility, 'Private');
  });

  it('allows empty owners when requireOwnerOnCreate false', () => {
    const v = validateCreateTeamArgs(
      { displayName: 'X' },
      { requireOwnerOnCreate: false, teamVisibility: ['Private', 'Public'] },
    );
    assert.deepEqual(v.owners, []);
  });

  it('rejects empty displayName', () => {
    assert.throws(
      () => validateCreateTeamArgs({ displayName: '  ', owners: ['a'] }, basePolicy),
      /displayName is required/,
    );
  });

  it('rejects visibility outside allowlist', () => {
    assert.throws(
      () =>
        validateCreateTeamArgs(
          { displayName: 'X', owners: ['a'], visibility: 'Hidden' },
          basePolicy,
        ),
      /not allowed/,
    );
  });
});

describe('private channel membershipType', () => {
  it('normalizes standard|private', () => {
    assert.equal(normalizeMembershipType('standard'), 'standard');
    assert.equal(normalizeMembershipType('private'), 'private');
    assert.equal(normalizeMembershipType(undefined), 'standard');
    assert.equal(normalizeMembershipType('PRIVATE'), 'private');
  });

  it('rejects invalid membershipType', () => {
    assert.throws(() => normalizeMembershipType('shared'), /Invalid channel membershipType/);
  });
});

describe('channelMemberRoles', () => {
  it("maps member to [] and owner to ['owner'] (the only values Graph accepts)", () => {
    assert.deepEqual(channelMemberRoles(undefined), []);
    assert.deepEqual(channelMemberRoles('member'), []);
    assert.deepEqual(channelMemberRoles('OWNER', true), ['owner']);
  });

  it('refuses owner unless owner adds are enabled', () => {
    assert.throws(
      () => channelMemberRoles('owner'),
      (e: unknown) =>
        e instanceof SafetyError && /TEAMS_CHANNEL_OWNER_ADDS_ENABLED/.test((e as Error).message),
    );
    assert.throws(() => channelMemberRoles('Owner', false), /owner adds are disabled/);
  });

  it('rejects anything else', () => {
    assert.throws(() => channelMemberRoles('guest'), /Invalid channel member role/);
    assert.throws(() => channelMemberRoles('guest', true), /Invalid channel member role/);
  });
});

describe('resolveInstallAppId — server pin only', () => {
  it('uses pinned id', () => {
    assert.equal(resolveInstallAppId('pinned-app-id'), 'pinned-app-id');
  });

  it('refuses when pinned unset', () => {
    assert.throws(() => resolveInstallAppId(''), /TEAMS_PINNED_APP_ID is not configured/);
  });

  it('refuses caller-supplied different app id', () => {
    assert.throws(
      () => resolveInstallAppId('pinned', 'other-app'),
      /Caller-supplied app id is not allowed/,
    );
  });

  it('allows caller matching pin (no-op)', () => {
    assert.equal(resolveInstallAppId('pinned', 'pinned'), 'pinned');
  });
});
