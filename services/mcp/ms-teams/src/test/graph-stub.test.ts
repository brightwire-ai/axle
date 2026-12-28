/**
 * Graph helpers with injected fetch stub — no real network.
 * Covers list_teams path, create_channel private members requirement,
 * message page clamp in URL, transcript byte cap on content,
 * Graph @odata.bind body keys (user/owners/members/teamsApp) and the
 * Group-API fallback for team members.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  addChannelMember,
  addMember,
  buildSharePointFilesTabConfiguration,
  clearTokenCache,
  createChannel,
  createSharePointFilesTab,
  createTeam,
  decodePageToken,
  deleteTab,
  deriveMailNickname,
  encodePageToken,
  findOnlineMeeting,
  getTranscript,
  installApp,
  isGuid,
  isNavigationBindError,
  listChannelMembers,
  listMessages,
  listTabs,
  listTeams,
  listTranscripts,
  normalizeSharePointSiteUrl,
  removeChannelMember,
  removeMember,
  resolveUserId,
  SafetyError,
  SHAREPOINT_FILES_TAB_APP_ID,
  setGraphFetchImpl,
  updateTab,
} from '../graph.js';
import type { TenantCreds } from '../tenants.js';

const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tid-ci',
  clientId: 'cid-ci',
  clientSecret: 'sec-ci-should-not-appear-in-errors',
};

const OWNER_GUID = '11111111-1111-1111-1111-111111111111';
const MEMBER_GUID = '22222222-2222-2222-2222-222222222222';
const GROUP_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function textResponse(status: number, body: string, contentType = 'text/vtt'): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  });
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}

describe('pure helpers — bind error + mailNickname', () => {
  it('isNavigationBindError detects Graph bind failures case-insensitively', () => {
    assert.equal(isNavigationBindError('navigation bind for the user was missing'), true);
    assert.equal(isNavigationBindError('NAVIGATION BIND missing'), true);
    assert.equal(isNavigationBindError('something else'), false);
    assert.equal(isNavigationBindError(null), false);
  });

  it('isGuid validates AAD object ids', () => {
    assert.equal(isGuid(OWNER_GUID), true);
    assert.equal(isGuid('owner@example.com'), false);
  });

  it('deriveMailNickname slugifies + suffixes, alphanumeric, max 64', () => {
    const nick = deriveMailNickname('Hello World!! Team', 1_700_000_000_000);
    assert.match(nick, /^helloworldteam[a-z0-9]+$/i);
    assert.ok(nick.length <= 64);
    const empty = deriveMailNickname('!!!', 123);
    assert.match(empty, /^team[a-z0-9]+$/i);
    const long = deriveMailNickname('a'.repeat(100), 999);
    assert.ok(long.length <= 64);
  });
});

describe('graph stub — read/write helpers', () => {
  const calls: { url: string; method: string; body?: string }[] = [];

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });

      // Token endpoint
      if (url.includes('login.microsoftonline.com') && url.includes('/token')) {
        assert.ok(body?.includes('client_secret'));
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }

      if (url.includes('/transcripts/') && (url.split('?')[0] ?? url).endsWith('/content')) {
        return textResponse(200, 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello');
      }

      if (url.includes('/v1.0/users/') && method === 'GET') {
        // /users/{upn}?$select=id
        if (url.includes('owner@example.com') || url.includes('owner%40example.com')) {
          return jsonResponse(200, { id: OWNER_GUID });
        }
        if (url.includes('member@example.com') || url.includes('member%40example.com')) {
          return jsonResponse(200, { id: MEMBER_GUID });
        }
        return jsonResponse(404, { error: { message: 'user not found' } });
      }

      if (
        url.includes('/v1.0/teams') &&
        method === 'GET' &&
        !url.includes('/channels') &&
        !url.includes('/members')
      ) {
        // GET /teams or GET /teams/{id}
        if (url.match(/\/teams\/[^/?]+$/) || url.includes(`/teams/${GROUP_ID}`)) {
          return jsonResponse(200, {
            id: GROUP_ID,
            displayName: 'Alpha',
            visibility: 'Private',
          });
        }
        return jsonResponse(200, {
          value: [{ id: 't1', displayName: 'Alpha', visibility: 'Private' }],
        });
      }

      if (url.includes('/channels') && method === 'POST') {
        const parsed = body ? JSON.parse(body) : {};
        return jsonResponse(201, {
          id: 'ch1',
          displayName: parsed.displayName,
          membershipType: parsed.membershipType,
        });
      }

      if (url.includes('/messages') && method === 'GET') {
        return jsonResponse(200, {
          value: [
            {
              id: 'm1',
              body: { contentType: 'text', content: 'hi' },
              createdDateTime: '2026-07-01T00:00:00Z',
            },
          ],
        });
      }

      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('listTeams returns stubbed teams', async () => {
    const teams = await listTeams(creds);
    assert.equal(teams.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(teams[0]!.displayName, 'Alpha');
    for (const c of calls) {
      assert.equal(c.url.includes('sec-ci-should-not-appear'), false);
    }
  });

  it('createChannel private requires members before network body without members fails pure', async () => {
    await assert.rejects(
      () =>
        createChannel(creds, {
          teamId: 't1',
          displayName: 'Secret',
          membershipType: 'private',
          members: [],
        }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /private channel requires members/);
        return true;
      },
    );
    assert.equal(calls.filter((c) => c.method === 'POST' && c.url.includes('/channels')).length, 0);
  });

  it('createChannel private with members posts membershipType private', async () => {
    const ch = await createChannel(creds, {
      teamId: 't1',
      displayName: 'Secret',
      membershipType: 'private',
      members: ['owner@example.com'],
    });
    assert.equal(ch.membershipType, 'private');
    const userGet = calls.find((c) => c.method === 'GET' && c.url.includes('/users/'));
    assert.ok(userGet, 'should resolve UPN to user id');
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/channels'));
    assert.ok(post);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(post!.body!);
    assert.equal(parsed.membershipType, 'private');
    assert.ok(Array.isArray(parsed.members) && parsed.members.length === 1);
    assert.equal(
      parsed.members[0]['user@odata.bind'],
      `https://graph.microsoft.com/v1.0/users('${OWNER_GUID}')`,
    );
    assert.equal(parsed.members[0]['@odata.type'], '#microsoft.graph.aadUserConversationMember');
    assert.deepEqual(parsed.members[0].roles, ['owner']);
  });

  it('listMessages clamps $top to maxPage', async () => {
    await listMessages(creds, {
      teamId: 't1',
      channelId: 'c1',
      top: 999,
      maxPage: 50,
    });
    const msgCall = calls.find((c) => c.url.includes('/messages'));
    assert.ok(msgCall);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(msgCall!.url, /(?:\$|%24)top=50/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.doesNotMatch(msgCall!.url, /(?:\$|%24)top=999/);
  });

  it('getTranscript enforces byte cap', async () => {
    await assert.rejects(
      () =>
        getTranscript(creds, {
          meetingId: 'mtg1',
          transcriptId: 'tr1',
          userId: OWNER_GUID,
          maxBytes: 5, // tiny
        }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /TEAMS_MAX_TRANSCRIPT_BYTES/);
        return true;
      },
    );
  });

  it('getTranscript returns text under cap', async () => {
    const content = await getTranscript(creds, {
      meetingId: 'mtg1',
      transcriptId: 'tr1',
      userId: OWNER_GUID,
      maxBytes: 1_000_000,
    });
    assert.ok(content.text?.includes('WEBVTT'));
    assert.ok(content.size > 0);
    const get = calls.find((c) => (c.url.split('?')[0] ?? c.url).endsWith('/content'));
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      get!.url,
      `https://graph.microsoft.com/v1.0/users/${OWNER_GUID}/onlineMeetings/mtg1/transcripts/tr1/content?$format=text/vtt`,
    );
  });

  it('resolveUserId returns GUID as-is without network user lookup', async () => {
    const id = await resolveUserId(creds, OWNER_GUID);
    assert.equal(id, OWNER_GUID);
    assert.equal(calls.filter((c) => c.url.includes('/users/')).length, 0);
  });

  it('resolveUserId looks up UPN', async () => {
    const id = await resolveUserId(creds, 'owner@example.com');
    assert.equal(id, OWNER_GUID);
  });
});

describe('graph stub — channel message paging', () => {
  const calls: { url: string; method: string }[] = [];
  const TEAM = 't1';
  const CHANNEL = '19:abc@thread.tacv2';
  const MSG_PATH = `/v1.0/teams/${TEAM}/channels/${encodeURIComponent(CHANNEL)}/messages`;
  // Graph-style nextLink: raw channel id in the path, percent-encoded skiptoken.
  const nextLinkFor = (tok: string) =>
    `https://graph.microsoft.com/v1.0/teams/${TEAM}/channels/${CHANNEL}/messages?$skiptoken=${tok}`;
  let pages: { value: unknown[]; next?: string }[] = [];

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    pages = [
      {
        value: [
          { id: 'm3', createdDateTime: '2026-09-20T10:00:00Z' },
          { id: 'm2', createdDateTime: '2026-09-10T10:00:00Z' },
        ],
        next: nextLinkFor('PAGE2%2bRID%3d%3d'),
      },
      {
        value: [
          { id: 'm1', createdDateTime: '2026-09-25T09:00:00Z' },
          { id: 'm0', createdDateTime: '2026-08-01T00:00:00Z' },
        ],
        next: nextLinkFor('PAGE3'),
      },
      { value: [{ id: 'old', createdDateTime: '2026-01-01T00:00:00Z' }] },
    ];
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }
      if (method === 'GET' && url.includes('/messages')) {
        const idx = url.includes('PAGE3') ? 2 : url.includes('PAGE2') ? 1 : 0;
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const page = pages[idx]!;
        return jsonResponse(200, {
          value: page.value,
          ...(page.next ? { '@odata.nextLink': page.next } : {}),
        });
      }
      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  const graphGets = () =>
    calls.filter((c) => c.method === 'GET' && !c.url.includes('login.microsoftonline.com'));

  it('never sends $filter; without since reads one page and returns a page token', async () => {
    const res = await listMessages(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      maxPage: 50,
      maxPages: 5,
    });
    assert.deepEqual(
      res.messages.map((m) => m.id),
      ['m3', 'm2'],
    );
    assert.equal(res.pagesRead, 1);
    assert.equal(res.scanned, 2);
    assert.equal(graphGets().length, 1);
    for (const c of graphGets()) assert.doesNotMatch(c.url, /filter/i);
    assert.ok(res.pageToken);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(decodePageToken(res.pageToken!), '$skiptoken=PAGE2%2bRID%3d%3d');
  });

  it('since is applied client-side across pages up to the page cap', async () => {
    const res = await listMessages(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      maxPage: 50,
      maxPages: 2,
      since: '2026-09-15T00:00:00Z',
    });
    // m1 sits on page 2 although it is newer than m2 (Graph sorts by thread activity).
    assert.deepEqual(
      res.messages.map((m) => m.id),
      ['m3', 'm1'],
    );
    assert.equal(res.pagesRead, 2);
    assert.equal(res.scanned, 4);
    const gets = graphGets();
    assert.equal(gets.length, 2);
    for (const c of gets) assert.doesNotMatch(c.url, /filter/i);
    // Page 2 is fetched on the server-built path with the skiptoken bytes unchanged.
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      gets[1]!.url,
      `https://graph.microsoft.com${MSG_PATH}?$top=50&$skiptoken=PAGE2%2bRID%3d%3d`,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(decodePageToken(res.pageToken!), '$skiptoken=PAGE3');
  });

  it('page_token resumes on the same channel; last page returns no token', async () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const token = encodePageToken(nextLinkFor('PAGE3'))!;
    const res = await listMessages(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      maxPage: 50,
      maxPages: 5,
      pageToken: token,
      pages: 5,
    });
    assert.deepEqual(
      res.messages.map((m) => m.id),
      ['old'],
    );
    assert.equal(res.pageToken, undefined);
    assert.equal(res.nextLink, undefined);
    assert.equal(graphGets().length, 1);
  });

  it('a token cannot redirect the request: host, path and extra params are dropped', async () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const evil = encodePageToken(
      'https://evil.example/steal/messages?$skiptoken=PAGE3&$filter=x&%24expand=replies&redirect=https://evil.example',
    )!;
    assert.equal(decodePageToken(evil), '$skiptoken=PAGE3');
    await listMessages(creds, { teamId: TEAM, channelId: CHANNEL, maxPage: 50, pageToken: evil });
    const gets = graphGets();
    assert.equal(gets.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(gets[0]!.url, `https://graph.microsoft.com${MSG_PATH}?$top=50&$skiptoken=PAGE3`);
  });

  it('malformed page_token and unparsable since are refused before any Graph call', async () => {
    for (const pageToken of [
      'not base64!!',
      Buffer.from('foo=bar').toString('base64url'),
      'x'.repeat(40_000),
    ]) {
      await assert.rejects(
        () => listMessages(creds, { teamId: TEAM, channelId: CHANNEL, maxPage: 50, pageToken }),
        (e: unknown) =>
          e instanceof SafetyError && /page_token is invalid/.test((e as Error).message),
      );
    }
    await assert.rejects(
      () =>
        listMessages(creds, {
          teamId: TEAM,
          channelId: CHANNEL,
          maxPage: 50,
          since: 'last tuesday',
        }),
      (e: unknown) =>
        e instanceof SafetyError && /since must be an ISO 8601 datetime/.test((e as Error).message),
    );
    assert.equal(calls.length, 0);
  });

  it('a long Graph skiptoken is followed inside the call and round-trips as a page token', async () => {
    const longTok = `PAGE2${'A'.repeat(7000)}`;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    pages[0]!.next = nextLinkFor(longTok);
    const res = await listMessages(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      maxPage: 50,
      maxPages: 2,
      since: '2026-09-15T00:00:00Z',
    });
    assert.deepEqual(
      res.messages.map((m) => m.id),
      ['m3', 'm1'],
    );
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      graphGets()[1]!.url,
      `https://graph.microsoft.com${MSG_PATH}?$top=50&$skiptoken=${longTok}`,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const token = encodePageToken(nextLinkFor(longTok))!;
    assert.ok(token.length > 8192);
    assert.equal(decodePageToken(token), `$skiptoken=${longTok}`);
  });

  it('a skiptoken too long for a page token returns no token, and the next link is still reported', async () => {
    const hugeTok = `PAGE2${'A'.repeat(30_000)}`;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    pages[0]!.next = nextLinkFor(hugeTok);
    const res = await listMessages(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      maxPage: 50,
      maxPages: 5,
    });
    assert.equal(res.pagesRead, 1);
    assert.equal(res.pageToken, undefined);
    assert.equal(res.nextLink, nextLinkFor(hugeTok));
    assert.equal(encodePageToken(nextLinkFor(hugeTok)), undefined);
  });

  it('encodePageToken ignores links without a paging key', () => {
    assert.equal(encodePageToken(undefined), undefined);
    assert.equal(encodePageToken('not a url'), undefined);
    assert.equal(encodePageToken(`https://graph.microsoft.com${MSG_PATH}?$top=5`), undefined);
  });
});

describe('graph stub — Group-API workarounds', () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  let teamsMemberPostFails = true;
  let teamsMemberPostForbidden = false;
  let privateChannelBindFails = false;
  let installBindFails = false;
  let ownerPollReady = true;

  beforeEach(() => {
    calls.length = 0;
    teamsMemberPostFails = true;
    teamsMemberPostForbidden = false;
    privateChannelBindFails = false;
    installBindFails = false;
    ownerPollReady = true;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.includes('login.microsoftonline.com') && url.includes('/token')) {
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }

      if (url.includes('/v1.0/users/') && method === 'GET') {
        if (url.includes(OWNER_GUID)) return jsonResponse(200, { id: OWNER_GUID });
        if (url.includes('owner@example.com') || url.includes('owner%40example.com')) {
          return jsonResponse(200, { id: OWNER_GUID });
        }
        if (url.includes('member@example.com') || url.includes('member%40example.com')) {
          return jsonResponse(200, { id: MEMBER_GUID });
        }
        return jsonResponse(200, { id: MEMBER_GUID });
      }

      // Teams members POST — simulate navigation bind failure
      if (
        url.includes('/teams/') &&
        url.includes('/members') &&
        method === 'POST' &&
        !url.includes('/$ref')
      ) {
        if (teamsMemberPostForbidden) {
          return jsonResponse(403, {
            error: { code: 'Forbidden', message: 'Missing role permissions on the request' },
          });
        }
        if (teamsMemberPostFails) {
          return jsonResponse(400, {
            error: { message: 'navigation bind for the user was missing', code: 'BadRequest' },
          });
        }
        return jsonResponse(201, {
          id: 'membership-1',
          userId: MEMBER_GUID,
          roles: ['member'],
        });
      }

      // Group members/owners $ref
      if (url.includes('/groups/') && url.includes('/$ref') && method === 'POST') {
        return emptyResponse(204);
      }
      if (url.includes('/groups/') && url.includes('/$ref') && method === 'DELETE') {
        return emptyResponse(204);
      }

      if (url.includes('/v1.0/groups') && method === 'POST' && !url.includes('/$ref')) {
        const parsed = body ? JSON.parse(body) : {};
        assert.equal(parsed.mailEnabled, true);
        assert.deepEqual(parsed.groupTypes, ['Unified']);
        // Teamify is a separate PUT /groups/{id}/team — do not set resourceProvisioningOptions at create
        assert.equal(parsed.resourceProvisioningOptions, undefined);
        assert.ok(parsed.mailNickname);
        assert.match(String(parsed.mailNickname), /^[a-z0-9]+$/i);
        return jsonResponse(201, { id: GROUP_ID, displayName: parsed.displayName });
      }

      // Group readability poll after create: GET /groups/{id}?$select=id
      if (
        method === 'GET' &&
        (url.includes(`/groups/${GROUP_ID}?`) || url.match(new RegExp(`/groups/${GROUP_ID}$`))) &&
        !url.includes('/owners') &&
        !url.includes('/members') &&
        !url.includes('/team')
      ) {
        return jsonResponse(200, { id: GROUP_ID });
      }

      if (url.includes(`/groups/${GROUP_ID}/owners`) && method === 'GET') {
        return jsonResponse(200, {
          value: ownerPollReady ? [{ id: OWNER_GUID }] : [],
        });
      }

      if (url.includes(`/groups/${GROUP_ID}/team`) && method === 'PUT') {
        return emptyResponse(201);
      }

      if (
        (url.includes(`/teams/${GROUP_ID}`) || url.endsWith(`/teams/${GROUP_ID}`)) &&
        method === 'GET'
      ) {
        return jsonResponse(200, {
          id: GROUP_ID,
          displayName: 'New Team',
          visibility: 'Private',
        });
      }

      if (url.includes('/teams/') && url.includes('/members') && method === 'GET') {
        return jsonResponse(200, {
          value: [
            {
              id: 'memb-owner-1',
              userId: OWNER_GUID,
              roles: ['owner'],
              displayName: 'Owner',
            },
            {
              id: 'memb-member-1',
              userId: MEMBER_GUID,
              roles: ['member'],
              displayName: 'Member',
            },
          ],
        });
      }

      if (url.includes('/teams/') && url.includes('/members/') && method === 'DELETE') {
        // Teams membership delete fails → force Group fallback in tests when id is GUID path
        return jsonResponse(400, { error: { message: 'not supported' } });
      }

      if (url.includes('/channels') && method === 'POST') {
        if (privateChannelBindFails) {
          return jsonResponse(400, {
            error: { message: 'The navigation bind for the user was missing.' },
          });
        }
        const parsed = body ? JSON.parse(body) : {};
        return jsonResponse(201, {
          id: 'ch1',
          displayName: parsed.displayName,
          membershipType: parsed.membershipType,
        });
      }

      if (url.includes('/installedApps') && method === 'POST') {
        if (installBindFails) {
          return jsonResponse(400, {
            error: { message: 'navigation bind for the teamsApp was missing' },
          });
        }
        return jsonResponse(201, { id: 'inst1' });
      }

      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('addMember falls back to Group members/$ref on navigation bind error', async () => {
    const member = await addMember(creds, {
      teamId: GROUP_ID,
      user: 'member@example.com',
      roles: ['member'],
    });
    assert.equal(member.userId, MEMBER_GUID);
    assert.deepEqual(member.roles, ['member']);
    assert.equal(member.email, 'member@example.com');

    const teamsPost = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/teams/') && c.url.includes('/members'),
    );
    assert.ok(teamsPost);
    // The bind carries the resolved AAD object id, never the caller's string.
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      JSON.parse(teamsPost!.body!)['user@odata.bind'],
      `https://graph.microsoft.com/v1.0/users('${MEMBER_GUID}')`,
    );

    const groupRef = calls.find(
      (c) => c.method === 'POST' && c.url.includes(`/groups/${GROUP_ID}/members/$ref`),
    );
    assert.ok(groupRef, 'expected Group members/$ref fallback');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(groupRef!.body!);
    // Prefer /users/{id} bind (directoryObjects is secondary fallback in graph.ts)
    assert.equal(parsed['@odata.id'], `https://graph.microsoft.com/v1.0/users/${MEMBER_GUID}`);
  });

  it('addMember owner falls back to Group owners/$ref', async () => {
    const member = await addMember(creds, {
      teamId: GROUP_ID,
      user: OWNER_GUID,
      roles: ['owner'],
    });
    assert.equal(member.userId, OWNER_GUID);
    const groupRef = calls.find(
      (c) => c.method === 'POST' && c.url.includes(`/groups/${GROUP_ID}/owners/$ref`),
    );
    assert.ok(groupRef);
  });

  it('addMember succeeds on Teams path when bind works', async () => {
    teamsMemberPostFails = false;
    const member = await addMember(creds, {
      teamId: GROUP_ID,
      user: MEMBER_GUID,
      roles: ['member'],
    });
    assert.equal(member.id, 'membership-1');
    assert.equal(
      calls.filter((c) => c.url.includes('/groups/') && c.url.includes('/$ref')).length,
      0,
    );
    const post = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith(`/teams/${GROUP_ID}/members`),
    );
    assert.ok(post);
    // A plain member is no role in Graph; the tool's "member" default is not sent.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(post!.body!), {
      '@odata.type': '#microsoft.graph.aadUserConversationMember',
      roles: [],
      'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${MEMBER_GUID}')`,
    });
    assert.deepEqual(member.roles, ['member']);
  });

  it("addMember sends Graph roles ['owner'] or [] whatever the caller's spelling", async () => {
    teamsMemberPostFails = false;
    const cases: [string[], string[]][] = [
      [['Owner'], ['owner']],
      [['admin'], []],
      [['member', 'OWNER'], ['owner']],
      [['guest'], []],
    ];
    for (const [roles, expected] of cases) {
      calls.length = 0;
      await addMember(creds, { teamId: GROUP_ID, user: MEMBER_GUID, roles });
      const post = calls.find(
        (c) => c.method === 'POST' && c.url.endsWith(`/teams/${GROUP_ID}/members`),
      );
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.deepEqual(JSON.parse(post!.body!).roles, expected, JSON.stringify(roles));
    }
  });

  it('addMember surfaces a 403 without a Group $ref fallback, for owners and members', async () => {
    teamsMemberPostFails = false;
    teamsMemberPostForbidden = true;
    for (const roles of [['owner'], ['member']]) {
      await assert.rejects(
        () => addMember(creds, { teamId: GROUP_ID, user: OWNER_GUID, roles }),
        (e: unknown) => !(e instanceof SafetyError) && /HTTP 403/.test((e as Error).message),
      );
    }
    assert.equal(
      calls.some((c) => c.url.includes('/$ref')),
      false,
    );
  });

  it('addMember surfaces other Graph errors without a fallback', async () => {
    teamsMemberPostFails = false;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, { access_token: 't'.padEnd(40, 'x'), expires_in: 3600 });
      }
      return jsonResponse(404, { error: { message: 'team not found' } });
    });
    await assert.rejects(
      () => addMember(creds, { teamId: GROUP_ID, user: MEMBER_GUID }),
      /HTTP 404/,
    );
    assert.equal(
      calls.some((c) => c.url.includes('/$ref')),
      false,
    );
  });

  it('addMember resolves a UPN to its object id and binds only the id', async () => {
    teamsMemberPostFails = false;
    await addMember(creds, { teamId: GROUP_ID, user: 'member@example.com' });
    const lookup = calls.find((c) => c.method === 'GET' && c.url.includes('/users/'));
    assert.ok(lookup, 'UPN resolved before the bind');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(lookup!.url, /\/users\/member%40example\.com\?/);
    const post = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith(`/teams/${GROUP_ID}/members`),
    );
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      JSON.parse(post!.body!)['user@odata.bind'],
      `https://graph.microsoft.com/v1.0/users('${MEMBER_GUID}')`,
    );

    // Whatever the caller sends, only an id reaches users('...'); the lookup path is encoded.
    calls.length = 0;
    await addMember(creds, { teamId: GROUP_ID, user: "x')/../directory?y=@example.com" });
    const odd = calls.find((c) => c.method === 'GET' && c.url.includes('/users/'));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(odd!.url, /\/users\/x'\)%2F\.\.%2Fdirectory%3Fy%3D%40example\.com\?/);
    const oddPost = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith(`/teams/${GROUP_ID}/members`),
    );
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      JSON.parse(oddPost!.body!)['user@odata.bind'],
      `https://graph.microsoft.com/v1.0/users('${MEMBER_GUID}')`,
    );
  });

  it('removeMember uses Group $ref when membershipId is user GUID', async () => {
    await removeMember(creds, { teamId: GROUP_ID, membershipId: MEMBER_GUID });
    const del = calls.find(
      (c) =>
        c.method === 'DELETE' && c.url.includes(`/groups/${GROUP_ID}/members/${MEMBER_GUID}/$ref`),
    );
    assert.ok(del, 'expected Group members/$ref delete');
  });

  it('removeMember refuses last owner', async () => {
    // Override list to single owner
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });
      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, { access_token: 't'.padEnd(40, 'x'), expires_in: 3600 });
      }
      if (url.includes('/members') && method === 'GET') {
        return jsonResponse(200, {
          value: [{ id: 'only-owner', userId: OWNER_GUID, roles: ['owner'] }],
        });
      }
      return jsonResponse(404, { error: { message: 'nope' } });
    });

    await assert.rejects(
      () => removeMember(creds, { teamId: GROUP_ID, membershipId: 'only-owner' }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /last owner/i);
        return true;
      },
    );
  });

  it('createTeam uses group + teamify path', async () => {
    const team = await createTeam(
      creds,
      {
        displayName: 'New Team',
        description: 'desc',
        visibility: 'Private',
        owners: ['owner@example.com'],
      },
      { requireOwnerOnCreate: true, teamVisibility: ['Private', 'Public'] },
      { ownerPollMs: 50, teamPollMs: 50, sleepMs: 1 },
    );

    assert.ok(team);
    if ('id' in team) {
      assert.equal(team.id, GROUP_ID);
    }

    const groupPost = calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1.0/groups'));
    assert.ok(groupPost);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const gbody = JSON.parse(groupPost!.body!);
    assert.deepEqual(gbody['owners@odata.bind'], [
      `https://graph.microsoft.com/v1.0/users/${OWNER_GUID}`,
    ]);
    assert.deepEqual(gbody['members@odata.bind'], [
      `https://graph.microsoft.com/v1.0/users/${OWNER_GUID}`,
    ]);
    assert.equal(gbody.securityEnabled, false);

    assert.ok(
      calls.some((c) => c.method === 'POST' && c.url.includes('/owners/$ref')),
      'owners/$ref ensure',
    );
    assert.ok(
      calls.some((c) => c.method === 'PUT' && c.url.includes(`/groups/${GROUP_ID}/team`)),
      'teamify PUT',
    );
    assert.ok(
      calls.some((c) => c.method === 'GET' && c.url.includes(`/teams/${GROUP_ID}`)),
      'poll team',
    );
  });

  it('createTeam binds at most 10 owners (20 relationships) and adds the rest through $ref', async () => {
    const owners = Array.from(
      { length: 11 },
      (_, i) => `00000000-0000-0000-0000-${String(i + 1).padStart(12, '0')}`,
    );
    await createTeam(
      creds,
      { displayName: 'Big Team', owners },
      { requireOwnerOnCreate: true, teamVisibility: ['Private', 'Public'] },
      { ownerPollMs: 50, teamPollMs: 50, sleepMs: 1 },
    );
    const gbody = JSON.parse(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1.0/groups'))!.body!,
    );
    const bound = owners.slice(0, 10).map((id) => `https://graph.microsoft.com/v1.0/users/${id}`);
    assert.deepEqual(gbody['owners@odata.bind'], bound);
    assert.deepEqual(gbody['members@odata.bind'], bound);
    assert.ok(gbody['owners@odata.bind'].length + gbody['members@odata.bind'].length <= 20);

    const refIds = (kind: string) =>
      calls
        .filter((c) => c.method === 'POST' && c.url.includes(`/groups/${GROUP_ID}/${kind}/$ref`))
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        .map((c) => JSON.parse(c.body!)['@odata.id']);
    const last = `https://graph.microsoft.com/v1.0/users/${owners[10]}`;
    assert.deepEqual(refIds('members'), [last], 'the 11th owner joins as a member');
    assert.deepEqual(
      new Set(refIds('owners')),
      new Set(owners.map((id) => `https://graph.microsoft.com/v1.0/users/${id}`)),
      'every owner is asserted through owners/$ref',
    );
  });

  it('createTeam binds a person given twice (UPN, object id, other case) once', async () => {
    await createTeam(
      creds,
      {
        displayName: 'Dup Team',
        owners: ['owner@example.com', OWNER_GUID, OWNER_GUID.toUpperCase()],
      },
      { requireOwnerOnCreate: true, teamVisibility: ['Private', 'Public'] },
      { ownerPollMs: 50, teamPollMs: 50, sleepMs: 1 },
    );
    const gbody = JSON.parse(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calls.find((c) => c.method === 'POST' && c.url.endsWith('/v1.0/groups'))!.body!,
    );
    assert.equal(gbody['owners@odata.bind'].length, 1);
    assert.equal(gbody['members@odata.bind'].length, 1);
    assert.equal(calls.filter((c) => c.url.includes('/members/$ref')).length, 0);
  });

  it('createChannel private surfaces the Graph error and never retries as standard', async () => {
    privateChannelBindFails = true;
    await assert.rejects(
      () =>
        createChannel(creds, {
          teamId: GROUP_ID,
          displayName: 'Secret',
          membershipType: 'private',
          members: [OWNER_GUID],
        }),
      (e: unknown) => {
        assert.ok(!(e instanceof SafetyError), 'Graph failure, not a local refusal');
        assert.match((e as Error).message, /HTTP 400/);
        assert.doesNotMatch((e as Error).message, /Graph app-only @odata\.bind bug/i);
        return true;
      },
    );
    const posts = calls.filter((c) => c.method === 'POST' && c.url.includes('/channels'));
    assert.equal(posts.length, 1, 'no second (standard) create attempt');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(JSON.parse(posts[0]!.body!).membershipType, 'private');
  });

  it('installApp posts teamsApp@odata.bind with the pinned catalog id', async () => {
    const PINNED = '00000000-0000-0000-0000-000000000003';
    const res = await installApp(creds, { teamId: GROUP_ID, pinnedAppId: PINNED });
    assert.equal((res as { id?: string }).id, 'inst1');
    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/installedApps'));
    assert.ok(post);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(post!.body!), {
      'teamsApp@odata.bind': `https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/${PINNED}`,
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.doesNotMatch(post!.url, /\/channels\//);
  });

  it('installApp with a channel id refuses: Graph has no private-channel install', async () => {
    const PINNED = '00000000-0000-0000-0000-000000000003';
    const channelId = '19:private@thread.tacv2';
    await assert.rejects(
      () => installApp(creds, { teamId: GROUP_ID, channelId, pinnedAppId: PINNED }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match(
          (e as Error).message,
          /cannot install a Teams app into a private or shared channel/,
        );
        assert.match((e as Error).message, /Manage channel/);
        return true;
      },
    );
    assert.equal(
      calls.filter((c) => c.method === 'POST' && c.url.includes('/installedApps')).length,
      0,
    );
  });

  it('installApp failure names the pinned id and the catalog-id hint (no Graph-bug claim)', async () => {
    installBindFails = true;
    await assert.rejects(
      () =>
        installApp(creds, {
          teamId: GROUP_ID,
          pinnedAppId: '00000000-0000-0000-0000-000000000003',
        }),
      (e: unknown) => {
        assert.ok(!(e instanceof SafetyError));
        assert.match((e as Error).message, /installedApps → HTTP 400/);
        assert.match(
          (e as Error).message,
          /TEAMS_PINNED_APP_ID=00000000-0000-0000-0000-000000000003/,
        );
        assert.match((e as Error).message, /catalog id/);
        assert.doesNotMatch((e as Error).message, /No Group-API workaround/);
        return true;
      },
    );
  });
});

describe('graph stub — online meetings and transcripts (organizer path)', () => {
  const calls: { url: string; method: string }[] = [];
  const JOIN =
    'https://teams.microsoft.com/l/meetup-join/19%3ameeting_ABC%40thread.v2/0?context=%7b%22Tid%22%3a%22t%22%2c%22Oid%22%3a%22o%22%7d';

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }
      if (url.includes('/onlineMeetings?')) {
        return jsonResponse(200, {
          value: [
            {
              id: 'MSpvcmdhbml6ZXI',
              subject: 'Matter kickoff',
              participants: { organizer: { upn: 'owner@example.com' } },
            },
          ],
        });
      }
      if (url.includes('/onlineMeetings/') && url.endsWith('/transcripts')) {
        return jsonResponse(200, {
          value: [{ id: 'tr1', createdDateTime: '2026-09-25T15:00:00Z' }],
        });
      }
      if (url.includes('/v1.0/users/') && url.includes('?$select=id')) {
        if (url.includes('owner%40example.com')) return jsonResponse(200, { id: OWNER_GUID });
        return jsonResponse(404, { error: { message: 'user not found' } });
      }
      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  const graph = () => calls.filter((c) => !c.url.includes('login.microsoftonline.com'));

  it('transcript helpers require the organizer before any Graph call', async () => {
    await assert.rejects(
      () => listTranscripts(creds, { meetingId: 'mtg1', userId: '' }),
      (e: unknown) => e instanceof SafetyError && /user_id is required/.test((e as Error).message),
    );
    await assert.rejects(
      () =>
        getTranscript(creds, {
          meetingId: 'mtg1',
          transcriptId: 'tr1',
          userId: '  ',
          maxBytes: 10,
        }),
      /user_id is required/,
    );
    assert.equal(calls.length, 0);
  });

  it('listTranscripts resolves a UPN and reads /users/{organizerId}/onlineMeetings/{id}/transcripts', async () => {
    const items = await listTranscripts(creds, {
      meetingId: 'MSpvcmdhbml6ZXI',
      userId: 'owner@example.com',
    });
    assert.deepEqual(
      items.map((t) => t.id),
      ['tr1'],
    );
    const urls = graph().map((c) => c.url);
    assert.deepEqual(urls, [
      'https://graph.microsoft.com/v1.0/users/owner%40example.com?$select=id',
      `https://graph.microsoft.com/v1.0/users/${OWNER_GUID}/onlineMeetings/MSpvcmdhbml6ZXI/transcripts`,
    ]);
    assert.equal(
      calls.some((c) => c.url.includes('/communications/')),
      false,
    );
  });

  it('findOnlineMeeting filters on JoinWebUrl with the URL encoded exactly once', async () => {
    const meetings = await findOnlineMeeting(creds, { userId: OWNER_GUID, joinWebUrl: JOIN });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(meetings[0]!.id, 'MSpvcmdhbml6ZXI');
    const gets = graph();
    assert.equal(gets.length, 1, 'GUID organizer needs no lookup');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const u = new URL(gets[0]!.url);
    assert.equal(u.pathname, `/v1.0/users/${OWNER_GUID}/onlineMeetings`);
    assert.equal(u.searchParams.get('$filter'), `JoinWebUrl eq '${JOIN}'`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.doesNotMatch(gets[0]!.url, / /, 'spaces are percent-encoded, not raw');
  });

  it('findOnlineMeeting doubles single quotes in the OData literal', async () => {
    await findOnlineMeeting(creds, {
      userId: OWNER_GUID,
      joinWebUrl: "https://teams.microsoft.com/meet/1?p=a'b",
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const u = new URL(graph()[0]!.url);
    assert.equal(
      u.searchParams.get('$filter'),
      "JoinWebUrl eq 'https://teams.microsoft.com/meet/1?p=a''b'",
    );
  });

  it('findOnlineMeeting refuses non-Teams, non-https or missing input before any Graph call', async () => {
    for (const joinWebUrl of [
      '',
      'not a url',
      'http://teams.microsoft.com/l/meetup-join/x',
      'https://evil.example/l/meetup-join/x',
      'https://nam02.safelinks.protection.outlook.com/?url=https%3A%2F%2Fteams.microsoft.com',
      `https://teams.microsoft.com/${'x'.repeat(2100)}`,
    ]) {
      await assert.rejects(
        () => findOnlineMeeting(creds, { userId: OWNER_GUID, joinWebUrl }),
        SafetyError,
      );
    }
    await assert.rejects(
      () => findOnlineMeeting(creds, { userId: '', joinWebUrl: JOIN }),
      /user_id is required/,
    );
    assert.equal(calls.length, 0);
  });
});

describe('graph stub — private/shared channel members', () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  const TEAM = 'team-cm-1';
  const CHANNEL = '19:priv@thread.tacv2';
  const MEMBERS_PATH = `/v1.0/teams/${TEAM}/channels/${encodeURIComponent(CHANNEL)}/members`;
  let channelType: string | null = 'private';
  let listFails = false;
  let nextLinkHost = 'https://graph.microsoft.com';
  let owners = 2;

  beforeEach(() => {
    calls.length = 0;
    channelType = 'private';
    listFails = false;
    nextLinkHost = 'https://graph.microsoft.com';
    owners = 2;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });
      if (url.includes('login.microsoftonline.com')) {
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }
      if (method === 'GET' && url.includes('/v1.0/users/')) {
        if (url.includes('member%40example.com')) return jsonResponse(200, { id: MEMBER_GUID });
        return jsonResponse(404, { error: { message: 'user not found' } });
      }
      if (method === 'GET' && url.includes('/members')) {
        if (listFails) return jsonResponse(403, { error: { message: 'Forbidden' } });
        if (url.includes('$skiptoken=P2')) {
          return jsonResponse(200, {
            value: [{ id: 'cm-member', userId: MEMBER_GUID, roles: [], displayName: 'Member' }],
          });
        }
        const value = [
          { id: 'cm-owner', userId: OWNER_GUID, roles: ['owner'], displayName: 'Owner' },
        ];
        if (owners > 1)
          value.push({
            id: 'cm-owner-2',
            userId: '33333333-3333-3333-3333-333333333333',
            roles: ['owner'],
            displayName: 'Owner 2',
          });
        return jsonResponse(200, {
          value,
          '@odata.nextLink': `${nextLinkHost}/v1.0/teams/${TEAM}/channels/${CHANNEL}/members?$skiptoken=P2`,
        });
      }
      if (method === 'GET' && url.includes('/channels/') && url.includes('$select=')) {
        if (channelType == null) return jsonResponse(403, { error: { message: 'Forbidden' } });
        return jsonResponse(200, { id: CHANNEL, membershipType: channelType });
      }
      if (method === 'POST' && url.endsWith(MEMBERS_PATH)) {
        const parsed = JSON.parse(body ?? '{}');
        return jsonResponse(201, {
          id: 'cm-new',
          userId: MEMBER_GUID,
          roles: parsed.roles,
          displayName: 'Member',
        });
      }
      if (method === 'DELETE' && url.includes(`${MEMBERS_PATH}/`)) {
        return emptyResponse(204);
      }
      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  const graph = () => calls.filter((c) => !c.url.includes('login.microsoftonline.com'));

  it('listChannelMembers pages through Graph nextLinks with $top=999', async () => {
    const members = await listChannelMembers(creds, { teamId: TEAM, channelId: CHANNEL });
    assert.deepEqual(
      members.map((m) => m.id),
      ['cm-owner', 'cm-owner-2', 'cm-member'],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(graph()[0]!.url, `https://graph.microsoft.com${MEMBERS_PATH}?$top=999`);
    assert.equal(graph().length, 2);
  });

  it('listChannelMembers does not follow a nextLink off the Graph host', async () => {
    nextLinkHost = 'https://evil.example';
    const members = await listChannelMembers(creds, { teamId: TEAM, channelId: CHANNEL });
    assert.equal(members.length, 2);
    assert.equal(graph().length, 1);
    assert.equal(
      calls.some((c) => c.url.includes('evil.example')),
      false,
    );
  });

  it('addChannelMember posts an aadUserConversationMember with user@odata.bind', async () => {
    const m = await addChannelMember(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      user: 'member@example.com',
    });
    assert.equal(m.id, 'cm-new');
    const post = graph().find((c) => c.method === 'POST');
    assert.ok(post);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(post!.url, `https://graph.microsoft.com${MEMBERS_PATH}`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(post!.body!), {
      '@odata.type': '#microsoft.graph.aadUserConversationMember',
      roles: [],
      'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${MEMBER_GUID}')`,
    });

    await addChannelMember(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      user: OWNER_GUID,
      role: 'owner',
      allowOwner: true,
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const ownerPost = graph().filter((c) => c.method === 'POST')[1]!;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(ownerPost.body!);
    assert.deepEqual(parsed.roles, ['owner']);
    assert.equal(
      parsed['user@odata.bind'],
      `https://graph.microsoft.com/v1.0/users('${OWNER_GUID}')`,
    );
    assert.equal('tenantId' in parsed, false, 'never a cross-tenant member');
  });

  it('addChannelMember refuses a standard channel before resolving or posting', async () => {
    channelType = 'standard';
    await assert.rejects(
      () =>
        addChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, user: 'member@example.com' }),
      (e: unknown) =>
        e instanceof SafetyError &&
        /standard channel/.test((e as Error).message) &&
        /teams_add_member/.test((e as Error).message),
    );
    assert.equal(
      graph().some((c) => c.method === 'POST'),
      false,
    );
    assert.equal(
      calls.some((c) => c.url.includes('/users/')),
      false,
    );
  });

  it('addChannelMember refuses a shared channel and an unreadable channel type (fails closed)', async () => {
    channelType = 'shared';
    await assert.rejects(
      () => addChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, user: MEMBER_GUID }),
      (e: unknown) =>
        e instanceof SafetyError &&
        /a shared channel/.test((e as Error).message) &&
        /private channels only/.test((e as Error).message),
    );
    channelType = null;
    await assert.rejects(
      () => addChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, user: MEMBER_GUID }),
      (e: unknown) =>
        e instanceof SafetyError && /could not read the channel's type/.test((e as Error).message),
    );
    assert.equal(
      graph().some((c) => c.method === 'POST'),
      false,
    );
  });

  it('addChannelMember refuses owner (unless allowed) and other roles without calling Graph', async () => {
    await assert.rejects(
      () =>
        addChannelMember(creds, {
          teamId: TEAM,
          channelId: CHANNEL,
          user: MEMBER_GUID,
          role: 'owner',
        }),
      /TEAMS_CHANNEL_OWNER_ADDS_ENABLED/,
    );
    await assert.rejects(
      () =>
        addChannelMember(creds, {
          teamId: TEAM,
          channelId: CHANNEL,
          user: MEMBER_GUID,
          role: 'guest',
          allowOwner: true,
        }),
      /Invalid channel member role/,
    );
    assert.equal(calls.length, 0);
  });

  it('removeChannelMember maps a user object id to its membership id and deletes it', async () => {
    const removed = await removeChannelMember(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      membershipId: MEMBER_GUID,
    });
    assert.deepEqual(removed, { id: 'cm-member', userId: MEMBER_GUID });
    const del = calls.find((c) => c.method === 'DELETE');
    assert.ok(del);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(del!.url, `https://graph.microsoft.com${MEMBERS_PATH}/cm-member`);
  });

  it('removeChannelMember refuses the last owner, non-members, and an unreadable member list', async () => {
    owners = 1;
    await assert.rejects(
      () =>
        removeChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, membershipId: 'cm-owner' }),
      /last owner of the channel/,
    );
    await assert.rejects(
      () =>
        removeChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, membershipId: 'cm-nobody' }),
      /is not a member of channel/,
    );
    listFails = true;
    await assert.rejects(
      () =>
        removeChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, membershipId: 'cm-member' }),
      (e: unknown) =>
        e instanceof SafetyError &&
        /could not read the channel's members/.test((e as Error).message),
    );
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );
  });

  it('removeChannelMember refuses a standard channel and an unreadable channel type before any DELETE', async () => {
    channelType = 'standard';
    await assert.rejects(
      () =>
        removeChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, membershipId: 'cm-member' }),
      (e: unknown) =>
        e instanceof SafetyError &&
        /standard channel/.test((e as Error).message) &&
        /teams_remove_member/.test((e as Error).message),
    );
    channelType = null;
    await assert.rejects(
      () =>
        removeChannelMember(creds, { teamId: TEAM, channelId: CHANNEL, membershipId: 'cm-member' }),
      (e: unknown) =>
        e instanceof SafetyError &&
        /Refusing to remove: could not read the channel's type/.test((e as Error).message),
    );
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );
    assert.equal(
      calls.some((c) => c.method === 'GET' && c.url.includes('/members')),
      false,
      'member list not read',
    );
  });

  it('removeChannelMember works on a shared channel', async () => {
    channelType = 'shared';
    const removed = await removeChannelMember(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      membershipId: 'cm-member',
    });
    assert.equal(removed.id, 'cm-member');
    assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1);
  });
});

describe('pure helpers — SharePoint Files tab configuration', () => {
  it('normalizeSharePointSiteUrl requires https absolute URL', () => {
    assert.equal(
      normalizeSharePointSiteUrl('https://contoso.sharepoint.com/sites/Foo/'),
      'https://contoso.sharepoint.com/sites/Foo',
    );
    assert.throws(() => normalizeSharePointSiteUrl(''), /siteUrl is required/);
    assert.throws(() => normalizeSharePointSiteUrl('not-a-url'), /absolute https/);
    assert.throws(
      () => normalizeSharePointSiteUrl('http://contoso.sharepoint.com/sites/Foo'),
      /must use https/,
    );
  });

  it('buildSharePointFilesTabConfiguration defaults to Shared Documents', () => {
    const cfg = buildSharePointFilesTabConfiguration({
      siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
    });
    assert.equal(cfg.entityId, 'Shared Documents');
    assert.equal(cfg.contentUrl, 'https://contoso.sharepoint.com/sites/Ops/Shared Documents');
    assert.equal(cfg.websiteUrl, 'https://contoso.sharepoint.com/sites/Ops');
    assert.equal(cfg.removeUrl, null);
  });

  it('buildSharePointFilesTabConfiguration accepts nested folderPath', () => {
    const cfg = buildSharePointFilesTabConfiguration({
      siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
      folderPath: 'Shared Documents/Project/A',
    });
    assert.equal(cfg.entityId, 'Shared Documents/Project/A');
    assert.equal(
      cfg.contentUrl,
      'https://contoso.sharepoint.com/sites/Ops/Shared Documents/Project/A',
    );

    const cfg2 = buildSharePointFilesTabConfiguration({
      siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
      folderPath: 'Project/A',
    });
    assert.equal(cfg2.entityId, 'Shared Documents/Project/A');
  });

  it('buildSharePointFilesTabConfiguration rejects path traversal', () => {
    assert.throws(
      () =>
        buildSharePointFilesTabConfiguration({
          siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
          folderPath: '../Secret',
        }),
      /invalid characters/,
    );
  });
});

describe('graph stub — channel tabs (SharePoint Files)', () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  const TEAM = 'team-tab-1';
  const CHANNEL = 'channel-tab-1';
  const TAB_ID = 'tab-sp-1';

  beforeEach(() => {
    calls.length = 0;
    clearTokenCache();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    setGraphFetchImpl(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : String(input?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body != null ? String(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.includes('login.microsoftonline.com') && url.includes('/token')) {
        return jsonResponse(200, {
          access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
          expires_in: 3600,
        });
      }

      if (url.includes('/tabs') && method === 'GET') {
        assert.match(url, /\$expand=teamsApp|%24expand=teamsApp/);
        return jsonResponse(200, {
          value: [
            {
              id: TAB_ID,
              displayName: 'Files',
              configuration: {
                entityId: 'Shared Documents',
                contentUrl: 'https://contoso.sharepoint.com/sites/Ops/Shared Documents',
              },
              teamsApp: {
                id: SHAREPOINT_FILES_TAB_APP_ID,
                displayName: 'SharePoint Files',
              },
            },
          ],
        });
      }

      if (url.includes('/tabs') && method === 'POST') {
        const parsed = body ? JSON.parse(body) : {};
        return jsonResponse(201, {
          id: 'tab-new-1',
          displayName: parsed.displayName,
          configuration: parsed.configuration,
          teamsApp: { id: SHAREPOINT_FILES_TAB_APP_ID },
        });
      }

      if (url.includes(`/tabs/${TAB_ID}`) && method === 'PATCH') {
        return emptyResponse(204);
      }

      if (url.includes(`/tabs/${TAB_ID}`) && method === 'DELETE') {
        return emptyResponse(204);
      }

      return jsonResponse(404, { error: { message: `no stub for ${method} ${url}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it('listTabs expands teamsApp and returns tabs', async () => {
    const tabs = await listTabs(creds, { teamId: TEAM, channelId: CHANNEL });
    assert.equal(tabs.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(tabs[0]!.id, TAB_ID);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(tabs[0]!.teamsApp?.id, SHAREPOINT_FILES_TAB_APP_ID);
    const get = calls.find((c) => c.method === 'GET' && c.url.includes('/tabs'));
    assert.ok(get);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(get!.url, new RegExp(`/teams/${TEAM}/channels/${CHANNEL}/tabs`));
  });

  it('createSharePointFilesTab posts built-in SP files app bind + configuration', async () => {
    const tab = await createSharePointFilesTab(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      displayName: 'Project Files',
      siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
      folderPath: 'Project',
    });
    assert.equal(tab.id, 'tab-new-1');
    assert.equal(tab.displayName, 'Project Files');

    const post = calls.find((c) => c.method === 'POST' && c.url.includes('/tabs'));
    assert.ok(post);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(post!.body!);
    assert.equal(parsed.displayName, 'Project Files');
    assert.equal(
      parsed['teamsApp@odata.bind'],
      `https://graph.microsoft.com/v1.0/appCatalogs/teamsApps/${SHAREPOINT_FILES_TAB_APP_ID}`,
    );
    assert.equal(parsed.configuration.entityId, 'Shared Documents/Project');
    assert.equal(
      parsed.configuration.contentUrl,
      'https://contoso.sharepoint.com/sites/Ops/Shared Documents/Project',
    );
    // Never leak tenant secret in request inspection path
    assert.equal(JSON.stringify(parsed).includes(creds.clientSecret), false);
  });

  it('createSharePointFilesTab requires displayName before network', async () => {
    await assert.rejects(
      () =>
        createSharePointFilesTab(creds, {
          teamId: TEAM,
          channelId: CHANNEL,
          displayName: '  ',
          siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
        }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /displayName is required/);
        return true;
      },
    );
    assert.equal(calls.filter((c) => c.method === 'POST' && c.url.includes('/tabs')).length, 0);
  });

  it('updateTab patches displayName', async () => {
    await updateTab(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      tabId: TAB_ID,
      displayName: 'Renamed Files',
    });
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes(`/tabs/${TAB_ID}`));
    assert.ok(patch);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(JSON.parse(patch!.body!), { displayName: 'Renamed Files' });
  });

  it('updateTab can retarget configuration with siteUrl', async () => {
    await updateTab(creds, {
      teamId: TEAM,
      channelId: CHANNEL,
      tabId: TAB_ID,
      siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
      folderPath: 'Other',
    });
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes(`/tabs/${TAB_ID}`));
    assert.ok(patch);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const parsed = JSON.parse(patch!.body!);
    assert.equal(parsed.configuration.entityId, 'Shared Documents/Other');
  });

  it('updateTab refuses empty patch', async () => {
    await assert.rejects(
      () => updateTab(creds, { teamId: TEAM, channelId: CHANNEL, tabId: TAB_ID }),
      /update_tab requires at least one/,
    );
  });

  it('deleteTab issues DELETE', async () => {
    await deleteTab(creds, { teamId: TEAM, channelId: CHANNEL, tabId: TAB_ID });
    const del = calls.find((c) => c.method === 'DELETE' && c.url.includes(`/tabs/${TAB_ID}`));
    assert.ok(del);
  });
});
