/**
 * Teams chats and DMs stay private: no tool may reach Graph chat resources
 * (/chats, /users/{id}/chats, .../installedApps/{id}/chat, /me, /me/...). Guarded
 * three ways:
 *  1. no tool name mentions chat;
 *  2. no source file under src/ (tests excluded) contains a chats or /me Graph path;
 *  3. every tool is called once, writes on, against a recording Graph stub, and no
 *     request leaves https://graph.microsoft.com/v1.0/ or touches chats or /me.
 *     The fixture table is typed over TOOL_NAMES and checked at run time, so a new
 *     tool cannot skip the sweep.
 * The same sweep and scan guard the anonymiser regression (fake email addresses
 * in place of Graph "<property>@odata.bind" keys): every body key with an '@' must
 * be an OData control key.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { DailyQuotaTracker, loadTeamsPolicy } from '../policy.js';
import { buildMcpServer, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const here = dirname(fileURLToPath(import.meta.url));
// dist/ms-teams/src/test -> four levels up is the package root (rootDir ..
// emits dist/ms-teams/src/... next to dist/sharepoint/src/...).
const SRC_DIR = join(here, '..', '..', '..', '..', 'src');

// "/chat" or "/chats" as a whole segment (not /chatMessage), "/me" as a whole segment
// (quoted, before "/" or "?", or at the end; not /members, /messages, /meetings), and a
// "me/" fragment such as a split string "me/" + "chats".
const CHAT_PATH_RE = /\/chats?\b|\/me\b|(^|[^A-Za-z0-9])me\//i;
const ODATA_KEY_RE = /^([A-Za-z]+)?@odata\.[A-Za-z]+$/;

const TEAM = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CHANNEL = '19:sweep@thread.tacv2';
const OWNER = '11111111-1111-1111-1111-111111111111';
const MEMBER = '22222222-2222-2222-2222-222222222222';

type ToolName = (typeof TOOL_NAMES)[number];

/** One valid call per tool. Typed over TOOL_NAMES: a new tool fails to compile until listed. */
const FIXTURES: Record<ToolName, Record<string, unknown>> = {
  teams_status: {},
  teams_whoami: {},
  teams_list_teams: {},
  teams_get_team: { team_id: TEAM },
  teams_list_channels: { team_id: TEAM },
  teams_get_channel: { team_id: TEAM, channel_id: CHANNEL },
  teams_list_members: { team_id: TEAM },
  teams_list_channel_members: { team_id: TEAM, channel_id: CHANNEL },
  teams_list_messages: { team_id: TEAM, channel_id: CHANNEL, since: '2026-01-01T00:00:00Z' },
  teams_list_replies: { team_id: TEAM, channel_id: CHANNEL, message_id: 'm1' },
  teams_get_message: { team_id: TEAM, channel_id: CHANNEL, message_id: 'm1' },
  teams_read_attachment: {
    team_id: TEAM,
    channel_id: CHANNEL,
    message_id: 'm1',
    name: 'notes.txt',
  },
  teams_list_tabs: { team_id: TEAM, channel_id: CHANNEL },
  teams_find_online_meeting: {
    user_id: 'owner@example.com',
    join_web_url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_X%40thread.v2/0',
  },
  teams_list_transcripts: { meeting_id: 'mtg1', user_id: 'owner@example.com' },
  teams_get_transcript: { meeting_id: 'mtg1', transcript_id: 'tr1', user_id: OWNER },
  teams_create_team: { display_name: 'Matter', owners: [OWNER] },
  teams_update_team: { team_id: TEAM, display_name: 'Renamed' },
  teams_create_channel: {
    team_id: TEAM,
    display_name: 'Private matter',
    membership_type: 'private',
    members: [OWNER],
  },
  teams_update_channel: { team_id: TEAM, channel_id: CHANNEL, display_name: 'Renamed' },
  teams_add_member: { team_id: TEAM, user: 'member@example.com' },
  teams_remove_member: { team_id: TEAM, membership_id: 'memb-2' },
  teams_add_channel_member: { team_id: TEAM, channel_id: CHANNEL, user: 'member@example.com' },
  teams_remove_channel_member: { team_id: TEAM, channel_id: CHANNEL, membership_id: MEMBER },
  teams_install_app: { team_id: TEAM },
  teams_create_tab: {
    team_id: TEAM,
    channel_id: CHANNEL,
    displayName: 'Files',
    siteUrl: 'https://contoso.sharepoint.com/sites/Ops',
  },
  teams_update_tab: { team_id: TEAM, channel_id: CHANNEL, tab_id: 'tab1', displayName: 'Docs' },
  teams_delete_tab: { team_id: TEAM, channel_id: CHANNEL, tab_id: 'tab1' },
};

function sourceFiles(): { name: string; text: string }[] {
  return readdirSync(SRC_DIR)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ name: f, text: readFileSync(join(SRC_DIR, f), 'utf8') }));
}

/** Every object key, at any depth, of a parsed JSON body. */
function jsonKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) jsonKeys(v, out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      jsonKeys(v, out);
    }
  }
  return out;
}

describe('no chat tools', () => {
  it('no tool name mentions chat', () => {
    for (const name of TOOL_NAMES) assert.doesNotMatch(name, /chat/i, name);
  });

  it('the path pattern catches chat and /me forms and spares channel, member and meeting paths', () => {
    for (const hit of [
      `"/chats"`,
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${ sequence is literal text
      '`/users/${id}/chats/${c}/messages`',
      `"/users/" + id + "/teamwork/installedApps/" + app + "/chat"`,
      `graphJson(creds, "/me")`,
      `"/me?$select=id"`,
      '`/me/joinedTeams`',
      `"me/" + "chats"`,
      '/v1.0/me',
    ]) {
      assert.match(hit, CHAT_PATH_RE, hit);
    }
    for (const miss of [
      '/teams/t/channels/c/messages',
      '/teams/t/members',
      '/teams/t/channels/c/members/m',
      '/users/u/onlineMeetings/m/transcripts',
      '#microsoft.graph.chatMessage',
      '/chatMessage',
      'for me',
    ]) {
      assert.doesNotMatch(miss, CHAT_PATH_RE, miss);
    }
  });

  it('no source file carries a chats or /me Graph path', () => {
    const files = sourceFiles();
    assert.ok(
      files.some((f) => f.name === 'graph.ts'),
      `graph.ts found under ${SRC_DIR}`,
    );
    for (const { name, text } of files) {
      text.split('\n').forEach((line, i) => {
        assert.doesNotMatch(line, CHAT_PATH_RE, `${name}:${i + 1}: ${line.trim()}`);
      });
    }
  });

  it("no source file uses anything but an OData control key as an '@' JSON key", () => {
    const keyRes = [/["']([^"'\s]*@[^"'\s]*)["']\s*:/g, /\[\s*["']([^"'\s]*@[^"'\s]*)["']\s*\]/g];
    let seen = 0;
    for (const { name, text } of sourceFiles()) {
      for (const re of keyRes) {
        for (const m of text.matchAll(re)) {
          seen += 1;
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          assert.match(m[1]!, ODATA_KEY_RE, `${name}: key ${m[1]}`);
        }
      }
    }
    assert.ok(seen >= 6, 'scan found the @odata keys it is meant to check');
  });
});

describe('no chat tools — every tool against a recording Graph stub', () => {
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
      if (url.includes('login.microsoftonline.com')) {
        return new Response(
          JSON.stringify({
            access_token: 'fake-access-token-not-a-real-jwt-padding-xxxx',
            expires_in: 3600,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if ((url.split('?')[0] ?? url).endsWith('/content')) {
        return new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello', {
          status: 200,
          headers: { 'content-type': 'text/vtt' },
        });
      }
      // teams_read_attachment: one message carrying a SharePoint file attachment,
      // then the site/drive/item resolution path for its contentUrl. The /content
      // branch above serves the download as plain text (notes.txt is a text file).
      if (url.includes('/messages/m1') && !url.includes('/replies')) {
        return new Response(
          JSON.stringify({
            id: 'm1',
            attachments: [
              {
                id: 'att-1',
                name: 'notes.txt',
                contentType: 'text/plain',
                contentUrl:
                  'https://contoso.sharepoint.com/sites/Corp/Shared%20Documents/General/notes.txt',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/filesFolder')) {
        return new Response(
          JSON.stringify({
            id: 'folder-channel',
            webUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared Documents/General',
            parentReference: { driveId: 'drive-sweep', id: 'root-sweep' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (/\/sites\/[^/]+:\//.test(url)) {
        return new Response(JSON.stringify({ id: 'site-sweep' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sites/') && url.includes('/drives')) {
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'drive-sweep',
                webUrl: 'https://contoso.sharepoint.com/sites/Corp/Shared Documents',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/drives/') && url.includes('/root:/')) {
        return new Response(
          JSON.stringify({
            id: 'item-sweep',
            name: 'notes.txt',
            size: 20,
            file: {},
            parentReference: { driveId: 'drive-sweep', id: 'folder-channel' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/items/item-sweep') && !url.includes('/content')) {
        return new Response(
          JSON.stringify({
            id: 'item-sweep',
            parentReference: { driveId: 'drive-sweep', id: 'folder-channel' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // One permissive shape that satisfies every helper on its first pass.
      return new Response(
        JSON.stringify({
          id: TEAM,
          displayName: 'Stub',
          membershipType: 'private',
          value: [
            { id: 'memb-1', userId: OWNER, roles: ['owner'], displayName: 'Owner' },
            { id: 'memb-2', userId: MEMBER, roles: [], displayName: 'Member' },
            {
              id: 'memb-3',
              userId: '33333333-3333-3333-3333-333333333333',
              roles: ['owner'],
              displayName: 'Owner 2',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
  });

  it("covers every tool, stays on Graph v1.0, never touches chats or /me, and sends only OData '@' keys", async () => {
    assert.deepEqual(Object.keys(FIXTURES).sort(), [...TOOL_NAMES].sort());
    const env = {
      MSFT__ALPHA__TENANT_ID: 'tid-sweep',
      MSFT__ALPHA__CLIENT_ID: 'cid-sweep',
      MSFT__ALPHA__CLIENT_SECRET: 'sec-sweep-never-sent-to-graph',
    };
    const policy = loadTeamsPolicy({
      TEAMS_WRITES_ENABLED: 'true',
      TEAMS_PINNED_APP_ID: 'catalog-app-id',
    });
    const mcp = buildMcpServer(
      'alpha',
      new TenantResolver(new EnvCredSource(env)),
      policy,
      new DailyQuotaTracker(),
      { actor: 'sweep-user', acl: { enabled: false, adminObjectIds: [], adminTeamIds: [] } },
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    ) as any;
    const tools = mcp._registeredTools;

    for (const name of TOOL_NAMES) {
      const res = await tools[name].handler(FIXTURES[name]);
      assert.notEqual(res.isError, true, `${name}: ${res.content?.[0]?.text}`);
    }

    const graph = calls.filter((c) => !c.url.includes('login.microsoftonline.com'));
    assert.ok(
      graph.length >= TOOL_NAMES.length - 2,
      `sweep reached Graph (${graph.length} requests)`,
    );
    for (const c of graph) {
      assert.ok(c.url.startsWith('https://graph.microsoft.com/v1.0/'), `${c.method} ${c.url}`);
      const path = decodeURIComponent(new URL(c.url).pathname);
      assert.doesNotMatch(path, CHAT_PATH_RE, `${c.method} ${c.url}`);
      assert.equal(c.url.includes('sec-sweep-never-sent-to-graph'), false);
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (c.body && c.body.trim().startsWith('{')) {
        for (const k of jsonKeys(JSON.parse(c.body))) {
          if (k.includes('@')) assert.match(k, ODATA_KEY_RE, `${c.method} ${c.url} body key ${k}`);
        }
      }
    }
  });
});
