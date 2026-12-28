import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  assertTurnAccess,
  clearActorAccessCache,
  listTeamsForActor,
  NOT_A_CHANNEL_MEMBER,
  NOT_A_MEMBER,
} from '../actor-access.js';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { fmtMessage } from '../server.js';
import type { TenantCreds } from '../tenants.js';

const ACTOR = '00000000-0000-0000-0000-0000000000a1';
const OTHER = '11d66a51-7fe6-4b80-912a-4d8e40c147e9';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CHANNEL = '19:private@thread.tacv2';

const creds: TenantCreds = {
  slug: 'tenant-d',
  tenantId: 'tid',
  clientId: 'cid',
  clientSecret: 'sec',
  actor: ACTOR,
  actorAcl: { enabled: true, adminObjectIds: [], adminTeamIds: [] },
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('actor access', () => {
  const calls: string[] = [];

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    clearActorAccessCache();
    setGraphFetchImpl(async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.includes('login.microsoftonline.com'))
        return json({ access_token: 'tok', expires_in: 3600 });
      if (u.includes('/joinedTeams'))
        return json({ value: [{ id: TEAM, displayName: 'Corporate' }] });
      if (u.includes('/channels/') && u.includes('membershipType')) {
        return json({ id: CHANNEL, displayName: 'General', membershipType: 'private' });
      }
      if (u.includes('/members'))
        return json({ value: [{ userId: OTHER, displayName: 'Edward' }] });
      return json({ value: [] });
    });
  });

  afterEach(() => setGraphFetchImpl(null));

  it('lists only teams the user has joined', async () => {
    const teams = await listTeamsForActor(creds);
    assert.deepEqual(
      teams.map((t) => t.id),
      [TEAM],
    );
    assert.equal(
      calls.some((u) => u.endsWith('/teams') || u.includes('/teams?')),
      false,
    );
  });

  it('allows a joined team and refuses another', async () => {
    await assertTurnAccess(creds, { team_id: TEAM });
    await assert.rejects(
      () => assertTurnAccess(creds, { team_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
      new RegExp(NOT_A_MEMBER),
    );
  });

  it('refuses a private channel the user is not on', async () => {
    await assert.rejects(
      () => assertTurnAccess(creds, { team_id: TEAM, channel_id: CHANNEL }),
      new RegExp(NOT_A_CHANNEL_MEMBER),
    );
  });

  it('lets an admin object id skip the membership lookup', async () => {
    calls.length = 0;
    const admin = {
      ...creds,
      actor: ACTOR,
      actorAcl: { enabled: true, adminObjectIds: [ACTOR], adminTeamIds: [] },
    };
    clearActorAccessCache();
    await assertTurnAccess(admin, { team_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
    assert.equal(
      calls.some((u) => u.includes('joinedTeams')),
      false,
    );
  });

  it('prints file attachments on a channel message', () => {
    const text = fmtMessage({
      id: 'm1',
      from: { user: { displayName: 'Casey' } },
      body: { content: 'the strategy folder' },
      attachments: [
        {
          name: 'Strategy',
          contentType: 'reference',
          contentUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared/Strategy',
        },
      ],
    });
    assert.match(text, /attachment name=Strategy/);
    assert.match(text, /url=https:\/\/contoso.sharepoint.com\/sites\/Corp\/Shared\/Strategy/);
  });
});
