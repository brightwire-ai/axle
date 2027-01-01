// Hub Mattermost proxy: hub-admin only, channel membership, assistant authorship, flags, audit.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { requireHumanRoute } from '../src/app.js';
import {
  HubMattermost,
  loadAssistantIdentity,
  mattermostAuditFields,
  memberHubChannel,
  mentionsIn,
  messageMentionsUsername,
  parseMattermostSince,
  quietThreads,
} from '../src/hub-mattermost.js';
import {
  HUB_MATTERMOST_CHANNEL_ACCESS,
  HUB_MATTERMOST_TOOLS,
  hubMattermostCapability,
} from '../src/hub-mattermost-contract.js';
import { MemoryMentionQueue, MentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { DEFAULT_MENTION_QUEUE_CALLERS } from '../src/mention-router.js';
import { FakeAudit } from './fakes.js';

const ASSISTANT_TOKEN = 'pat-assistant-secret-token';

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'example-user@example.test',
  subject: 'sub-example-user',
  client: 'mcp-axle',
};

const CHANNELS = {
  'hub-ops': {
    id: 'ch-ops',
    name: 'hub-ops',
    display_name: 'Hub Ops',
    type: 'O',
    team_id: 'team-1',
  },
  'hub-gates': {
    id: 'ch-gates',
    name: 'hub-gates',
    display_name: 'Hub Gates',
    type: 'O',
    team_id: 'team-1',
  },
  'hub-private': {
    id: 'ch-private',
    name: 'hub-private',
    display_name: 'Private',
    type: 'P',
    team_id: 'team-1',
  },
  'hub-later': {
    id: 'ch-later',
    name: 'hub-later',
    display_name: 'Later',
    type: 'O',
    team_id: 'team-1',
  },
  'hub-secret': {
    id: 'ch-secret',
    name: 'hub-secret',
    display_name: 'Secret',
    type: 'O',
    team_id: 'team-1',
  },
  'hub-dm': {
    id: 'ch-dm',
    name: 'example-user__other',
    display_name: 'DM',
    type: 'D',
    team_id: '',
  },
  'hub-group': {
    id: 'ch-group',
    name: 'group-chat',
    display_name: 'Group',
    type: 'G',
    team_id: '',
  },
  'other-team': {
    id: 'ch-other',
    name: 'other-team',
    display_name: 'Other',
    type: 'O',
    team_id: 'team-2',
  },
  'hub-archived': {
    id: 'ch-archived',
    name: 'hub-archived',
    display_name: 'Archived',
    type: 'O',
    team_id: 'team-1',
    delete_at: 9,
  },
};

const NOISE = ['hub-dm', 'hub-group', 'other-team', 'hub-archived'];

const USERS = {
  'mm-example-user': { id: 'mm-example-user', username: 'example-user' },
  'mm-assistant': { id: 'mm-assistant', username: 'hub-assistant' },
  'mm-other': { id: 'mm-other', username: 'other' },
  'mm-gate': { id: 'mm-gate', username: 'gatekeeper' },
  'mm-limited': { id: 'mm-limited', username: 'limited' },
};

const CHANNEL_POSTS = {
  'ch-ops': [
    {
      id: 'm-old',
      channel_id: 'ch-ops',
      user_id: 'mm-other',
      root_id: '',
      message: 'ping @example-user please',
      create_at: 1_700_000_000_000,
    },
    {
      id: 'm-self',
      channel_id: 'ch-ops',
      user_id: 'mm-example-user',
      root_id: '',
      message: '@example-user note to self',
      create_at: 1_700_000_100_000,
    },
    {
      id: 'm-new',
      channel_id: 'ch-ops',
      user_id: 'mm-other',
      root_id: 'm-old',
      message: 'follow up @example-user',
      create_at: 1_700_000_200_000,
    },
    {
      id: 'm-partial',
      channel_id: 'ch-ops',
      user_id: 'mm-other',
      root_id: '',
      message: 'see @example-user-bot and example-user@example.test',
      create_at: 1_700_000_300_000,
    },
    {
      id: 'm-word',
      channel_id: 'ch-ops',
      user_id: 'mm-gate',
      root_id: '',
      message: '(@Example-User)',
      create_at: 1_700_000_400_000,
    },
    {
      id: 'm-deleted',
      channel_id: 'ch-ops',
      user_id: 'mm-other',
      root_id: '',
      message: '@example-user deleted',
      create_at: 1_700_000_450_000,
      delete_at: 5,
    },
    {
      id: 'm-assist',
      channel_id: 'ch-ops',
      user_id: 'mm-other',
      root_id: '',
      message: '@hub-assistant can you look',
      create_at: 1_700_000_500_000,
    },
    {
      id: 'm-assist-self',
      channel_id: 'ch-ops',
      user_id: 'mm-assistant',
      root_id: '',
      message: '@hub-assistant note',
      create_at: 1_700_000_550_000,
    },
  ],
  'ch-gates': [
    {
      id: 'm-gates',
      channel_id: 'ch-gates',
      user_id: 'mm-other',
      root_id: '',
      message: '@example-user gate',
      create_at: 1_700_000_150_000,
    },
    {
      id: 'm-gates-reply',
      channel_id: 'ch-gates',
      user_id: 'mm-assistant',
      root_id: 'm-gates',
      message: 'handled, see the card',
      create_at: 1_700_000_160_000,
    },
  ],
  'ch-private': [
    {
      id: 'm-private',
      channel_id: 'ch-private',
      user_id: 'mm-other',
      root_id: '',
      message: '@example-user in private',
      create_at: 1_700_000_250_000,
    },
  ],
  'ch-secret': [
    {
      id: 'm-secret',
      channel_id: 'ch-secret',
      user_id: 'mm-other',
      root_id: '',
      message: '@example-user secret-phrase leak',
      create_at: 1_700_000_600_000,
    },
  ],
};

function actorFor(auth) {
  const header = String(auth);
  if (header.includes('pat-assistant')) return USERS['mm-assistant'];
  if (header.includes('pat-limited')) return USERS['mm-limited'];
  return USERS['mm-example-user'];
}

const POSTS = {
  'post-ops': {
    id: 'post-ops',
    channel_id: 'ch-ops',
    user_id: 'mm-example-user',
    root_id: '',
    message: 'root ops',
    create_at: 1,
  },
  'post-secret': {
    id: 'post-secret',
    channel_id: 'ch-secret',
    user_id: 'mm-other',
    root_id: '',
    message: 'secret-phrase in foreign channel',
    create_at: 2,
  },
  'post-private': {
    id: 'post-private',
    channel_id: 'ch-private',
    user_id: 'mm-other',
    root_id: '',
    message: 'private root',
    create_at: 4,
  },
  'post-dm': {
    id: 'post-dm',
    channel_id: 'ch-dm',
    user_id: 'mm-other',
    root_id: '',
    message: 'dm-phrase should not be returned',
    create_at: 5,
  },
};

function setup({
  enabled = true,
  allowWrites = true,
  humanWrites = true,
  channels,
  members,
  url = 'https://chat.example.test',
  team = 'hub',
  credential = { token: 'pat-example-user-secret-token', userId: 'mm-example-user' },
  credentials,
  assistantToken = '',
} = {}) {
  const calls = [];
  const audit = [];
  const membership = members || {
    'pat-example-user-secret-token': ['hub-ops', 'hub-gates', 'hub-private'],
    'pat-assistant-secret-token': ['hub-ops', 'hub-gates', 'hub-private'],
  };
  const fetchImpl = async (href, init) => {
    const urlObj = new URL(href);
    const path = urlObj.pathname.replace(/^\/api\/v4/, '');
    const method = init?.method || 'GET';
    const auth = init?.headers?.authorization || '';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, auth, body });
    const ok = (payload) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
    });
    const fail = (status = 404) => ({
      ok: false,
      status,
      text: async () => JSON.stringify({ message: 'not found' }),
    });

    if (method === 'GET' && path === '/users/me') return ok(actorFor(auth));
    if (method === 'GET' && path.startsWith('/users/username/')) {
      const user = Object.values(USERS).find(
        (row) => row.username === decodeURIComponent(path.slice('/users/username/'.length)),
      );
      return user ? ok(user) : fail();
    }
    if (method === 'GET' && path === `/teams/name/${encodeURIComponent(team)}`)
      return ok({ id: 'team-1', name: team });
    if (method === 'GET' && /^\/users\/me\/teams\/[^/]+\/channels$/.test(path)) {
      const teamId = decodeURIComponent(path.split('/')[4]);
      if (teamId !== 'team-1') return ok([]);
      const token = auth.replace(/^Bearer\s+/i, '');
      const names = membership[token];
      if (!names) return ok([]);
      return ok([...names, ...NOISE].map((name) => CHANNELS[name]).filter(Boolean));
    }
    if (method === 'POST' && path === '/users/ids') {
      const ids = Array.isArray(body) ? body : [];
      return ok(ids.map((id) => USERS[id]).filter(Boolean));
    }
    if (method === 'GET' && /^\/channels\/[^/]+\/posts$/.test(path)) {
      const channelId = decodeURIComponent(path.split('/')[2]);
      const page = Number(urlObj.searchParams.get('page') || 0);
      const perPage = Number(urlObj.searchParams.get('per_page') || 60);
      const since = Number(urlObj.searchParams.get('since') || 0);
      let all = (CHANNEL_POSTS[channelId] || []).slice();
      if (since) all = all.filter((post) => Number(post.create_at) > since);
      all.sort((a, b) => b.create_at - a.create_at);
      const slice = all.slice(page * perPage, page * perPage + perPage);
      const posts = {};
      for (const post of slice) posts[post.id] = post;
      return ok({ order: slice.map((post) => post.id), posts });
    }
    if (method === 'GET' && path.startsWith('/teams/name/') && path.includes('/channels/name/')) {
      const name = decodeURIComponent(path.split('/channels/name/')[1]);
      const channel = CHANNELS[name];
      return channel ? ok(channel) : fail();
    }
    if (method === 'GET' && path.startsWith('/posts/') && path.endsWith('/thread')) {
      const postId = decodeURIComponent(path.slice('/posts/'.length, -'/thread'.length));
      const root = POSTS[postId];
      if (!root) return fail();
      return ok({ order: [root.id], posts: { [root.id]: root } });
    }
    if (method === 'GET' && path.startsWith('/posts/')) {
      const postId = decodeURIComponent(path.slice('/posts/'.length));
      const post = POSTS[postId];
      return post ? ok(post) : fail();
    }
    if (method === 'POST' && path === '/posts') {
      const id = body.root_id ? `reply-${body.root_id}` : `new-${body.channel_id}`;
      return ok({
        id,
        channel_id: body.channel_id,
        user_id: actorFor(auth).id,
        root_id: body.root_id || '',
        message: body.message,
        props: body.props || {},
        create_at: 3,
      });
    }
    return fail(500);
  };

  const credStore = credentials || {
    async credential(subject) {
      if (!credential) return null;
      if (subject !== admin.subject) return null;
      return credential;
    },
  };

  const hub = new HubMattermost({
    slug: 'hub',
    config: {
      enabled,
      allowWrites,
      humanWrites,
      channels: channels || ['hub-ops'],
      url,
      team,
      assistantToken,
    },
    audit: {
      append: async (row) => {
        audit.push(row);
        return row;
      },
    },
    credentials: credStore,
    fetchImpl,
  });
  return { hub, calls, audit, membership };
}

test('the contract lists the supported tools', () => {
  assert.deepEqual(
    HUB_MATTERMOST_TOOLS.map((tool) => tool.name),
    [
      'mattermost_status',
      'mattermost_list_channels',
      'mattermost_list_mentions',
      'mattermost_get_thread',
      'mattermost_list_threads',
      'mattermost_create_channel',
      'mattermost_add_channel_member',
      'mattermost_post',
      'mattermost_reply',
    ],
  );
  assert.equal(
    HUB_MATTERMOST_TOOLS.find((tool) => tool.name === 'mattermost_list_threads').tier,
    'read',
  );
});

test('quietThreads lists roots quiet past the threshold, quietest first, with card and PR references', () => {
  const H = 60 * 60 * 1000;
  const now = Date.parse('2026-10-28T12:00:00Z');
  const posts = [
    {
      id: 'r-old',
      user_id: 'u-a',
      root_id: '',
      message: 'Plan for https://boards.example.test/cards/1000000000000000001',
      create_at: now - 100 * H,
    },
    {
      id: 'x1',
      user_id: 'u-me',
      root_id: 'r-old',
      message: 'nudge, PR https://github.com/example-org/axle/pull/42',
      create_at: now - 80 * H,
    },
    {
      id: 'r-busy',
      user_id: 'u-a',
      root_id: '',
      message: 'busy thread',
      create_at: now - 90 * H,
      last_reply_at: now - 2 * H,
      reply_count: 5,
    },
    {
      id: 'r-mid',
      user_id: 'u-b',
      root_id: '',
      message: `token ghp_${'A'.repeat(36)} leaked`,
      create_at: now - 60 * H,
    },
    {
      id: 'r-system',
      user_id: 'u-b',
      root_id: '',
      type: 'system_join_channel',
      message: 'joined',
      create_at: now - 70 * H,
    },
    {
      id: 'r-gone',
      user_id: 'u-b',
      root_id: '',
      message: 'deleted',
      create_at: now - 70 * H,
      delete_at: 1,
    },
    {
      id: 'r-ancient',
      user_id: 'u-b',
      root_id: '',
      message: 'before the window',
      create_at: now - 400 * H,
    },
  ];
  const rows = quietThreads(posts, {
    sinceMs: now - 336 * H,
    nowMs: now,
    quietHours: 48,
    meId: 'u-me',
  });
  assert.deepEqual(
    rows.map((row) => row.rootId),
    ['r-old', 'r-mid'],
  );
  assert.equal(rows[0].quietHours, 80);
  assert.equal(rows[0].replyCount, 1);
  assert.equal(rows[0].lastUserId, 'u-me');
  assert.equal(rows[0].lastByMe, true);
  assert.deepEqual(rows[0].cardIds, ['1000000000000000001']);
  assert.deepEqual(rows[0].pullUrls, ['https://github.com/example-org/axle/pull/42']);
  assert.equal(rows[1].lastByMe, false);
  assert.equal(rows[1].excerpt.includes('ghp_'), false, 'the excerpt is redacted');
  assert.deepEqual(
    quietThreads(posts, { sinceMs: now - 336 * H, nowMs: now, quietHours: 90, meId: 'u-me' }),
    [],
  );
});

test('mattermost_list_threads reads one member channel and refuses a channel this account has not joined', async () => {
  const { hub, audit } = setup();
  hub.now = () => 1_700_000_600_000 + 72 * 60 * 60 * 1000;
  const out = await hub.call(admin, {
    name: 'mattermost_list_threads',
    arguments: { channel: 'hub-ops', quietHours: 48 },
  });
  assert.equal(out.channel.name, 'hub-ops');
  assert.equal(out.username, 'example-user');
  const ids = out.threads.map((row) => row.rootId);
  assert.equal(ids.includes('m-deleted'), false);
  assert.equal(ids.includes('m-new'), false, 'a reply is not a thread');
  const old = out.threads.find((row) => row.rootId === 'm-old');
  assert.equal(old.replyCount, 1);
  assert.equal(old.lastAuthor, 'other');
  assert.equal(old.author, 'other');
  assert.match(old.permalink, /\/hub\/pl\/m-old$/);
  assert.equal(out.threads.find((row) => row.rootId === 'm-self').lastByMe, true);
  const row = audit.find(
    (item) => item.event === 'hub.mattermost.call' && item.subject === 'mattermost_list_threads',
  );
  assert.equal(row.data.channelName, 'hub-ops');
  assert.equal(JSON.stringify(row).includes('ping'), false, 'audit carries no message text');
  await assert.rejects(
    () =>
      hub.call(admin, { name: 'mattermost_list_threads', arguments: { channel: 'hub-secret' } }),
    /not a hub team channel/,
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_list_threads',
        arguments: { channel: 'hub-ops', quietHours: 0 },
      }),
    /below 1/,
  );
});

test('the route admits a hub admin and refuses other human roles', () => {
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/mattermost'));
  assert.throws(
    () =>
      requireHumanRoute(
        {
          kind: 'human',
          role: 'operator',
          binding: 'hub',
          email: 'a@b.c',
          subject: 's',
          client: 'mcp-axle',
        },
        'POST',
        '/api/hub/mattermost',
      ),
    (err) => err.status === 403,
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/mattermost'),
    (err) =>
      err.status === 403 &&
      /spoke principals cannot use hub Mattermost on this edge/.test(err.message),
  );
});

test('non-admin, wrong client, and a named slug never reach Mattermost', async () => {
  const { hub, calls, audit } = setup();
  await assert.rejects(
    () =>
      hub.call(
        { kind: 'hub-agent', persona: 'main', role: 'admin' },
        { name: 'mattermost_list_channels' },
      ),
    /hub-admin/,
  );
  await assert.rejects(
    () => hub.call({ kind: 'hub', slug: null }, { name: 'mattermost_list_channels' }),
    /hub-admin/,
  );
  await assert.rejects(
    () => hub.call({ ...admin, binding: 'tenant:acme' }, { name: 'mattermost_list_channels' }),
    /spoke principals cannot use hub Mattermost on this edge/,
  );
  await assert.rejects(
    () => hub.call({ ...admin, client: 'browser' }, { name: 'mattermost_list_channels' }),
    /Axle MCP client/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_list_channels', slug: 'example-tenant' }),
    /unexpected field slug/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_list_channels', arguments: { token: 'x' } }),
    /unexpected argument token/,
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_list_channels', arguments: { persona: 'main' } }),
    /unexpected argument persona/,
  );
  assert.equal(calls.length, 0);
  assert.ok(audit.every((row) => row.slug === 'hub' && row.event === 'hub.mattermost.denied'));
});

test('disabled and write-off flags make no Mattermost call', async () => {
  const off = setup({ enabled: false, allowWrites: true });
  await assert.rejects(
    () => off.hub.call(admin, { name: 'mattermost_list_channels', arguments: {} }),
    /disabled/,
  );
  assert.equal(off.calls.length, 0);
  const reads = setup({ enabled: true, allowWrites: false });
  const listed = await reads.hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.deepEqual(
    listed.channels.map((channel) => channel.name),
    ['hub-gates', 'hub-ops', 'hub-private'],
  );
  await assert.rejects(
    () =>
      reads.hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-ops', message: 'nope' },
      }),
    /writes are disabled/,
  );
  assert.equal(
    reads.calls.some((call) => call.method === 'POST'),
    false,
  );
});

test('list_channels returns member public and private channels and drops everything else', async () => {
  const { hub, calls } = setup();
  const listed = await hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.deepEqual(
    listed.channels.map((channel) => channel.name),
    ['hub-gates', 'hub-ops', 'hub-private'],
  );
  assert.equal(listed.channels.find((channel) => channel.name === 'hub-private').type, 'P');
  const body = JSON.stringify(listed);
  assert.equal(body.includes('hub-secret'), false);
  assert.equal(body.includes('Secret'), false);
  assert.equal(body.includes('example-user__other'), false);
  assert.equal(body.includes('group-chat'), false);
  assert.equal(body.includes('other-team'), false);
  assert.equal(body.includes('hub-archived'), false);
  assert.ok(calls.every((call) => call.auth === 'Bearer pat-example-user-secret-token'));
  assert.equal(
    calls.some((call) => call.path.includes('hub-secret') || call.path.includes('ch-secret')),
    false,
  );
  assert.ok(calls.some((call) => call.path === '/users/me/teams/team-1/channels'));
});

test('a post uses the Hub Admin Assistant account, omits the footer, and audits without the message text', async () => {
  const { hub, calls, audit } = setup({ assistantToken: ASSISTANT_TOKEN });
  const message = 'CANARY axle-mcp-mattermost secret-phrase in the body';
  const result = await hub.call(admin, {
    name: 'mattermost_post',
    arguments: { channel: 'hub-ops', message },
  });
  assert.equal(result.channelName, 'hub-ops');
  assert.equal(result.userId, 'mm-assistant');
  assert.ok(result.postId);
  const write = calls.find((call) => call.method === 'POST' && call.path === '/posts');
  assert.ok(write);
  assert.equal(write.auth, `Bearer ${ASSISTANT_TOKEN}`);
  assert.equal(write.body.channel_id, 'ch-ops');
  assert.equal(write.body.message, message);
  assert.equal(write.body.message.includes('From the Hub Admin Assistant'), false);
  assert.equal(
    calls.some((call) => call.auth === 'Bearer pat-example-user-secret-token'),
    false,
  );
  assert.equal(write.body.root_id, undefined);
  const row = audit.find(
    (item) => item.event === 'hub.mattermost.call' && item.data.tool === 'mattermost_post',
  );
  assert.equal(JSON.stringify(row).includes('secret-phrase'), false);
  assert.equal(JSON.stringify(row).includes(message), false);
  assert.deepEqual(row.data.fields, ['channel', 'message']);
  assert.equal(row.data.channelName, 'hub-ops');
  assert.equal(row.data.email, 'example-user@example.test');
  assert.equal(row.data.oidcSubject, 'sub-example-user');
  assert.equal(row.actor, 'human:example-user@example.test via mcp-axle');

  const privatePost = await hub.call(admin, {
    name: 'mattermost_post',
    arguments: { channel: 'hub-private', message: 'private canary' },
  });
  assert.equal(privatePost.channelName, 'hub-private');
  assert.equal(privatePost.channelId, 'ch-private');

  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-secret', message: 'leak' },
      }),
    (err) => err.status === 403 && /hub team channel this account belongs to/.test(err.message),
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'example-user__other', message: 'dm leak' },
      }),
    (err) => err.status === 403 && /hub team channel this account belongs to/.test(err.message),
  );
  const writes = calls.filter((call) => call.method === 'POST' && call.path === '/posts');
  assert.equal(writes.length, 2);
  assert.equal(
    writes.some((call) => String(call.body?.message || '').includes('leak')),
    false,
  );
  assert.equal(
    calls.some((call) => call.path.includes('ch-secret') || call.path.includes('ch-dm')),
    false,
  );
});

test('writes fail closed without the assistant token and do not post as the hub admin', async () => {
  const { hub, calls, audit } = setup();
  const listed = await hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.ok(listed.channels.some((channel) => channel.name === 'hub-ops'));
  const before = calls.length;
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-ops', message: 'hello from example-user' },
      }),
    (err) =>
      err.status === 403 &&
      err.details?.code === 'assistant_credential_missing' &&
      /HUB_MATTERMOST_ASSISTANT_TOKEN/.test(err.message) &&
      /nothing was modified/.test(err.message),
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_reply',
        arguments: { postId: 'post-ops', message: 'reply as example-user' },
      }),
    (err) =>
      err.status === 403 &&
      /HUB_MATTERMOST_ASSISTANT_TOKEN/.test(err.message) &&
      /nothing was modified/.test(err.message),
  );
  const after = calls.slice(before);
  assert.equal(after.length, 0);
  assert.equal(
    calls.some((call) => call.method === 'POST' && call.path === '/posts'),
    false,
  );
  const denied = audit.find(
    (row) => row.event === 'hub.mattermost.denied' && row.data.tool === 'mattermost_post',
  );
  assert.equal(denied.data.email, 'example-user@example.test');
  assert.equal(denied.data.oidcSubject, 'sub-example-user');
  assert.equal(JSON.stringify(denied).includes('hello from example-user'), false);

  const writesOff = setup({ humanWrites: false, assistantToken: ASSISTANT_TOKEN });
  await assert.rejects(
    () =>
      writesOff.hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-ops', message: 'hello' },
      }),
    (err) =>
      err.status === 403 &&
      /HUMAN_WRITES/.test(err.message) &&
      /nothing was modified/.test(err.message),
  );
  assert.equal(writesOff.calls.length, 0);

  const unboundRead = setup({ credential: null });
  await assert.rejects(
    () => unboundRead.hub.call(admin, { name: 'mattermost_list_channels', arguments: {} }),
    (err) =>
      err.status === 403 &&
      /no Mattermost credential/.test(err.message) &&
      /nothing was modified/.test(err.message),
  );
  assert.equal(unboundRead.calls.length, 0);
});

test('get_thread and reply refuse a post the account is not a member of', async () => {
  const { hub, calls, audit } = setup({ assistantToken: ASSISTANT_TOKEN });
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_get_thread', arguments: { postId: 'post-secret' } }),
    (err) =>
      err.status === 403 &&
      /hub team channel/.test(err.message) &&
      !/secret-phrase/.test(err.message),
  );
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_get_thread', arguments: { postId: 'post-dm' } }),
    (err) =>
      err.status === 403 && /hub team channel/.test(err.message) && !/dm-phrase/.test(err.message),
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_reply',
        arguments: { postId: 'post-secret', message: 'nope' },
      }),
    (err) => err.status === 403 && /hub team channel/.test(err.message),
  );
  assert.equal(
    calls.some((call) => call.method === 'POST'),
    false,
  );
  assert.equal(
    calls.some((call) => call.path.includes('/thread')),
    false,
  );
  assert.equal(
    calls.some((call) => call.path.includes('ch-secret') || call.path.includes('ch-dm/posts')),
    false,
  );
  assert.equal(JSON.stringify(audit).includes('secret-phrase'), false);
  assert.equal(JSON.stringify(audit).includes('dm-phrase'), false);

  const thread = await hub.call(admin, {
    name: 'mattermost_get_thread',
    arguments: { postId: 'post-ops' },
  });
  assert.equal(thread.channel.name, 'hub-ops');
  assert.equal(thread.rootId, 'post-ops');
  assert.equal(thread.posts.length, 1);
  const privateThread = await hub.call(admin, {
    name: 'mattermost_get_thread',
    arguments: { postId: 'post-private' },
  });
  assert.equal(privateThread.channel.name, 'hub-private');
  assert.equal(privateThread.posts[0].message, 'private root');

  const reply = await hub.call(admin, {
    name: 'mattermost_reply',
    arguments: { postId: 'post-ops', message: '## REPORT ok' },
  });
  assert.equal(reply.rootId, 'post-ops');
  assert.equal(reply.channelName, 'hub-ops');
  assert.equal(reply.userId, 'mm-assistant');
  const write = calls.find((call) => call.method === 'POST' && call.body?.root_id === 'post-ops');
  assert.equal(write.auth, `Bearer ${ASSISTANT_TOKEN}`);
  assert.equal(write.body.message, '## REPORT ok');
  assert.equal(write.body.message.includes('From the Hub Admin Assistant'), false);
});

test('write tool descriptions name the Hub Admin Assistant and do not mention a footer', () => {
  for (const name of ['mattermost_post', 'mattermost_reply']) {
    const tool = HUB_MATTERMOST_TOOLS.find((item) => item.name === name);
    assert.match(tool.description, /Hub Admin Assistant account/);
    assert.equal(tool.description.includes('From the Hub Admin Assistant'), false);
    assert.equal(/footer/i.test(tool.description), false);
  }
  const cap = hubMattermostCapability({
    MCP_AXLE_MATTERMOST_ENABLED: 'true',
    MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true',
  });
  assert.equal(cap.policyVersion, '2026-11-03');
  assert.match(cap.credential, /fail closed/);
});

test('loadAssistantIdentity fails closed without calling lookup', async () => {
  let lookups = 0;
  await assert.rejects(
    () =>
      loadAssistantIdentity({
        token: '  ',
        email: 'example-user@example.test',
        lookupUser: async () => {
          lookups += 1;
          return { id: 'mm-example-user', username: 'example-user' };
        },
      }),
    (err) =>
      err.status === 403 &&
      err.details?.code === 'assistant_credential_missing' &&
      /nothing was modified/.test(err.message),
  );
  assert.equal(lookups, 0);
});

test('status omits url and tokens, and reports authorship path', async () => {
  const { hub } = setup();
  const status = await hub.call(admin, { name: 'mattermost_status', arguments: {} });
  assert.equal(status.configured, true);
  assert.equal(status.credentialPresent, true);
  assert.equal(status.tenant, 'hub');
  assert.equal(status.authorship, 'per-person');
  assert.equal(status.policyVersion, '2026-11-03');
  assert.equal(status.usesBotToken, false);
  assert.equal(status.channelAccess, HUB_MATTERMOST_CHANNEL_ACCESS);
  assert.equal(Object.hasOwn(status, 'channels'), false);
  assert.equal(JSON.stringify(status).includes('chat.example'), false);
  assert.equal(JSON.stringify(status).includes('pat-example-user'), false);
  assert.equal(JSON.stringify(status).includes('BOT_TOKEN'), false);
});

test('status works without a PAT and without calling Mattermost', async () => {
  const { hub, calls } = setup({ credential: null });
  const status = await hub.call(admin, { name: 'mattermost_status', arguments: {} });
  assert.equal(status.configured, true);
  assert.equal(status.credentialPresent, false);
  assert.equal(calls.length, 0);
});

test('audit field helper keeps ids out of the field list', () => {
  assert.deepEqual(mattermostAuditFields({ postId: '1', message: 'x', channel: 'hub-ops' }), [
    'channel',
    'message',
  ]);
});

test('mention matching is a whole handle and since accepts ISO or epoch ms', () => {
  assert.equal(messageMentionsUsername('ping @example-user please', 'example-user'), true);
  assert.equal(messageMentionsUsername('@example-user', 'example-user'), true);
  assert.equal(messageMentionsUsername('(@Example-User)', 'example-user'), true);
  assert.equal(
    messageMentionsUsername('see @example-user-bot and example-user@example.test', 'example-user'),
    false,
  );
  assert.equal(messageMentionsUsername('email example-user@example.test', 'example-user'), false);
  assert.equal(messageMentionsUsername('no mention here', 'example-user'), false);
  assert.equal(messageMentionsUsername('@hub-assistant can you look', 'hub-assistant'), true);
  assert.equal(messageMentionsUsername('@hub-assistant-bot', 'hub-assistant'), false);
  assert.equal(
    parseMattermostSince('2026-10-03T00:00:00.000Z'),
    Date.parse('2026-10-03T00:00:00.000Z'),
  );
  assert.equal(parseMattermostSince(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(parseMattermostSince('1700000000000'), 1_700_000_000_000);
  assert.throws(() => parseMattermostSince('yesterday'), /ISO timestamp or epoch milliseconds/);
  assert.throws(() => parseMattermostSince(-1), /ISO timestamp or epoch milliseconds/);
});

test('list_mentions matches the authenticated user, drops self and other channels, and honors since', async () => {
  const { hub, calls, audit } = setup({ allowWrites: false });
  const listed = await hub.call(admin, { name: 'mattermost_list_mentions', arguments: {} });
  assert.equal(listed.username, 'example-user');
  assert.deepEqual(
    listed.mentions.map((row) => row.postId),
    ['m-old', 'm-gates', 'm-new', 'm-private', 'm-word'],
  );
  const old = listed.mentions[0];
  assert.equal(old.rootId, 'm-old');
  assert.equal(old.channelName, 'hub-ops');
  assert.equal(old.author, 'other');
  assert.equal(old.createAt, new Date(1_700_000_000_000).toISOString());
  assert.equal(old.message, 'ping @example-user please');
  assert.equal(old.permalink, 'https://chat.example.test/hub/pl/m-old');
  const follow = listed.mentions.find((row) => row.postId === 'm-new');
  assert.equal(follow.rootId, 'm-old');
  assert.equal(follow.channelName, 'hub-ops');
  assert.equal(listed.mentions.find((row) => row.postId === 'm-gates').channelName, 'hub-gates');
  assert.equal(listed.mentions.find((row) => row.postId === 'm-word').author, 'gatekeeper');
  assert.equal(JSON.stringify(listed).includes('secret-phrase'), false);
  assert.equal(JSON.stringify(listed).includes('m-self'), false);
  assert.equal(JSON.stringify(listed).includes('m-partial'), false);
  assert.equal(JSON.stringify(listed).includes('m-deleted'), false);
  assert.equal(JSON.stringify(listed).includes('m-assist'), false);
  assert.equal(
    calls.some((call) => call.path.includes('ch-secret') || call.path.includes('hub-secret')),
    false,
  );
  assert.ok(calls.some((call) => call.path === '/users/me'));
  assert.ok(calls.every((call) => call.auth === 'Bearer pat-example-user-secret-token'));
  const row = audit.find(
    (item) => item.event === 'hub.mattermost.call' && item.data.tool === 'mattermost_list_mentions',
  );
  assert.equal(JSON.stringify(row).includes('ping @example-user'), false);
  assert.equal(JSON.stringify(row).includes('secret-phrase'), false);
  assert.equal(JSON.stringify(row).includes('pat-example-user'), false);

  const sinceIso = new Date(1_700_000_000_000).toISOString();
  const after = await hub.call(admin, {
    name: 'mattermost_list_mentions',
    arguments: { since: sinceIso },
  });
  assert.deepEqual(
    after.mentions.map((row) => row.postId),
    ['m-gates', 'm-new', 'm-private', 'm-word'],
  );
  const afterEpoch = await hub.call(admin, {
    name: 'mattermost_list_mentions',
    arguments: { since: 1_700_000_000_000, limit: 1 },
  });
  assert.deepEqual(
    afterEpoch.mentions.map((row) => row.postId),
    ['m-gates'],
  );

  const opsOnly = await hub.call(admin, {
    name: 'mattermost_list_mentions',
    arguments: { channel: 'hub-ops', limit: 1 },
  });
  assert.deepEqual(
    opsOnly.mentions.map((row) => row.postId),
    ['m-word'],
  );
  assert.equal(opsOnly.mentions[0].channelName, 'hub-ops');

  const beforeSecret = calls.length;
  await assert.rejects(
    () =>
      hub.call(admin, { name: 'mattermost_list_mentions', arguments: { channel: 'hub-secret' } }),
    (err) => err.status === 403 && /hub team channel this account belongs to/.test(err.message),
  );
  const secretCalls = calls.slice(beforeSecret);
  assert.equal(
    secretCalls.some((call) => call.path.includes('ch-secret') || call.path.includes('hub-secret')),
    false,
  );
  const beforeSince = calls.length;
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_list_mentions', arguments: { since: 'yesterday' } }),
    /ISO timestamp or epoch milliseconds/,
  );
  assert.equal(calls.length, beforeSince);
});

test('list_mentions for another user excludes that user and this account, and unanswered drops threads either answered', async () => {
  const { hub, calls, audit } = setup({ allowWrites: false, assistantToken: ASSISTANT_TOKEN });
  const listed = await hub.call(admin, {
    name: 'mattermost_list_mentions',
    arguments: { user: 'example-user' },
  });
  assert.equal(listed.username, 'example-user');
  assert.equal(listed.actingAs, 'hub-assistant');
  assert.deepEqual(
    listed.mentions.map((row) => [row.postId, row.answered]),
    [
      ['m-old', false],
      ['m-gates', true],
      ['m-new', false],
      ['m-private', false],
      ['m-word', false],
    ],
  );
  assert.equal(JSON.stringify(listed).includes('m-self'), false);
  assert.ok(calls.some((call) => call.path === '/users/username/example-user'));
  const open = await hub.call(admin, {
    name: 'mattermost_list_mentions',
    arguments: { user: 'example-user', unanswered: true },
  });
  assert.deepEqual(
    open.mentions.map((row) => row.postId),
    ['m-old', 'm-new', 'm-private', 'm-word'],
  );
  assert.equal(audit.at(-1).data.user, 'example-user');
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_list_mentions', arguments: { user: 'nobody' } }),
    (err) => err.status === 404,
  );
  await assert.rejects(
    () =>
      hub.call(admin, { name: 'mattermost_list_mentions', arguments: { user: '@example-user' } }),
    /user is not accepted/,
  );
});

test('mentionsIn marks a mention answered only by a later post in its thread from an answerer', () => {
  const posts = [
    { id: 'r', user_id: 'u-x', root_id: '', message: '@example-user ok?', create_at: 10 },
    { id: 'early', user_id: 'u-example-user', root_id: 'r', message: 'before', create_at: 5 },
    { id: 'q', user_id: 'u-x', root_id: 'r', message: '@example-user again', create_at: 20 },
    { id: 'a', user_id: 'u-example-user', root_id: 'r', message: 'yes', create_at: 15 },
  ];
  const rows = mentionsIn(posts, {
    username: 'example-user',
    answerers: new Set(['u-example-user']),
  });
  assert.deepEqual(
    rows.map((row) => [row.post.id, row.answered]),
    [
      ['r', true],
      ['q', false],
    ],
  );
});

test('assistant token is the Mattermost identity for every mattermost tool', async () => {
  let personalLoads = 0;
  const { hub, calls } = setup({
    assistantToken: 'pat-assistant-secret-token',
    credentials: {
      async credential() {
        personalLoads += 1;
        throw new Error('personal pat');
      },
    },
  });
  const status = await hub.call(admin, { name: 'mattermost_status', arguments: {} });
  assert.equal(status.authorship, 'assistant');
  assert.equal(status.credentialPresent, true);
  assert.equal(status.usesBotToken, false);
  assert.equal(JSON.stringify(status).includes('pat-assistant'), false);
  assert.equal(calls.length, 0);
  assert.equal(personalLoads, 0);

  const listed = await hub.call(admin, {
    name: 'mattermost_list_mentions',
    arguments: { channel: 'hub-ops' },
  });
  assert.equal(listed.username, 'hub-assistant');
  assert.deepEqual(
    listed.mentions.map((row) => row.postId),
    ['m-assist'],
  );
  assert.equal(listed.mentions[0].author, 'other');
  assert.ok(calls.every((call) => call.auth === 'Bearer pat-assistant-secret-token'));
  assert.equal(personalLoads, 0);

  const posted = await hub.call(admin, {
    name: 'mattermost_post',
    arguments: { channel: 'hub-ops', message: 'hello from assistant' },
  });
  assert.equal(posted.userId, 'mm-assistant');
  const write = calls.find((call) => call.method === 'POST' && call.path === '/posts');
  assert.equal(write.auth, 'Bearer pat-assistant-secret-token');
  assert.equal(write.body.message, 'hello from assistant');
  assert.equal(write.body.message.includes('From the Hub Admin Assistant'), false);

  const writesOff = setup({ assistantToken: 'pat-assistant-secret-token', humanWrites: false });
  await assert.rejects(
    () =>
      writesOff.hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-ops', message: 'hello' },
      }),
    /HUMAN_WRITES/,
  );
  assert.equal(writesOff.calls.length, 0);
});

test('memberHubChannel keeps public and private hub channels and drops the rest', () => {
  assert.equal(memberHubChannel(CHANNELS['hub-ops'], 'team-1').name, 'hub-ops');
  assert.equal(memberHubChannel(CHANNELS['hub-private'], 'team-1').type, 'P');
  assert.equal(memberHubChannel(CHANNELS['hub-dm'], 'team-1'), null);
  assert.equal(memberHubChannel(CHANNELS['hub-group'], 'team-1'), null);
  assert.equal(memberHubChannel(CHANNELS['other-team'], 'team-1'), null);
  assert.equal(memberHubChannel(CHANNELS['hub-archived'], 'team-1'), null);
  assert.equal(memberHubChannel(CHANNELS['hub-ops'], 'team-2'), null);
  assert.equal(memberHubChannel(null, 'team-1'), null);
});

test('operator capability describes membership access instead of a channel name list', () => {
  const cap = hubMattermostCapability({ MCP_AXLE_MATTERMOST_ENABLED: 'true' });
  assert.equal(cap.channelAccess, HUB_MATTERMOST_CHANNEL_ACCESS);
  assert.equal(Object.hasOwn(cap, 'channels'), false);
  assert.equal(cap.policyVersion, '2026-11-03');
  const listed = HUB_MATTERMOST_TOOLS.find((tool) => tool.name === 'mattermost_list_channels');
  assert.equal(listed.description.includes('allowlist'), false);
});

test('a configured channel name list does not hide other member channels', async () => {
  const { hub } = setup({ channels: ['hub-ops'] });
  const listed = await hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.deepEqual(
    listed.channels.map((channel) => channel.name),
    ['hub-gates', 'hub-ops', 'hub-private'],
  );
});

test('membership is stored per Mattermost user', async () => {
  const limited = { ...admin, email: 'limited@example.test', subject: 'sub-limited' };
  const { hub, calls } = setup({
    members: {
      'pat-example-user-secret-token': ['hub-ops', 'hub-gates', 'hub-private'],
      'pat-limited-secret-token': ['hub-ops'],
    },
    credentials: {
      async credential(subject) {
        if (subject === admin.subject)
          return { token: 'pat-example-user-secret-token', userId: 'mm-example-user' };
        if (subject === limited.subject)
          return { token: 'pat-limited-secret-token', userId: 'mm-limited' };
        return null;
      },
    },
  });
  const broad = await hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.ok(broad.channels.some((channel) => channel.name === 'hub-private'));
  const narrow = await hub.call(limited, { name: 'mattermost_list_channels', arguments: {} });
  assert.deepEqual(
    narrow.channels.map((channel) => channel.name),
    ['hub-ops'],
  );
  await assert.rejects(
    () =>
      hub.call(limited, { name: 'mattermost_get_thread', arguments: { postId: 'post-private' } }),
    (err) => err.status === 403 && !/private root/.test(err.message),
  );
  assert.equal(
    calls.some(
      (call) => call.auth === 'Bearer pat-limited-secret-token' && call.path.includes('/thread'),
    ),
    false,
  );
});

test('a channel the account joins later is usable without a name-list change', async () => {
  const { hub, membership } = setup({ assistantToken: ASSISTANT_TOKEN });
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-later', message: 'too soon' },
      }),
    /hub team channel/,
  );
  membership[ASSISTANT_TOKEN].push('hub-later');
  const listed = await hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.ok(listed.channels.some((channel) => channel.name === 'hub-later'));
  const posted = await hub.call(admin, {
    name: 'mattermost_post',
    arguments: { channel: 'hub-later', message: 'now' },
  });
  assert.equal(posted.channelId, 'ch-later');
  assert.equal(posted.channelName, 'hub-later');
});

test('a mismatched Mattermost user id reads no channel history', async () => {
  const { hub, calls } = setup({
    credential: { token: 'pat-example-user-secret-token', userId: 'mm-other' },
  });
  await assert.rejects(
    () => hub.call(admin, { name: 'mattermost_list_channels', arguments: {} }),
    (err) => err.status === 502 && /did not match the hub credential/.test(err.message),
  );
  assert.equal(
    calls.some((call) => call.path.includes('/channels') || call.path.includes('/posts')),
    false,
  );
});

test('an account in no hub channels gets an empty list and cannot post', async () => {
  const { hub, calls, audit } = setup({
    assistantToken: ASSISTANT_TOKEN,
    members: { [ASSISTANT_TOKEN]: [] },
  });
  const listed = await hub.call(admin, { name: 'mattermost_list_channels', arguments: {} });
  assert.deepEqual(listed.channels, []);
  const row = audit.find(
    (item) => item.event === 'hub.mattermost.call' && item.data.tool === 'mattermost_list_channels',
  );
  assert.deepEqual(row.data.channels, []);
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-ops', message: 'nope' },
      }),
    (err) => err.status === 403 && /hub team channel/.test(err.message),
  );
  assert.equal(
    calls.some((call) => call.method === 'POST' && call.path === '/posts'),
    false,
  );
  assert.equal(JSON.stringify(audit).includes('nope'), false);
});

test('an open mention blocks a channel root and the holder still replies on the root id', async () => {
  const { hub, calls, audit } = setup({ assistantToken: ASSISTANT_TOKEN });
  const now = Date.now();
  const store = new MemoryMentionQueue({ now: () => now });
  const queue = new MentionQueueApi({
    store,
    config: {
      enabled: true,
      rules: [],
      queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS, claimTimeoutSeconds: 600 },
    },
    audit: new FakeAudit(),
    now: () => now,
  });
  hub.mentionGuard = queue;
  const mentionId = 'mention-fresh-post-id-0001';
  const rootId = 'root-fresh-post-id-000001';
  await store.enqueue({
    id: 'id-fresh',
    postId: mentionId,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId,
    channelId: 'ch-ops',
    channelName: 'hub-ops',
    userId: 'mm-other',
    userName: 'example-user',
    text: '@hub-assistant please',
    createdAt: now,
    mode: 'responders',
  });
  const row = store.rows.get(mentionId);
  row.status = 'waking';
  row.responder = 'claude-code';
  row.ackedBy = 'service-account:axle-responder-claude-code';
  row.ackedAt = new Date(now).toISOString();
  row.wakingUntil = new Date(now - 1000).toISOString();
  POSTS[rootId] = {
    id: rootId,
    channel_id: 'ch-ops',
    user_id: 'mm-example-user',
    root_id: '',
    message: 'older root',
    create_at: 1,
  };
  POSTS[mentionId] = {
    id: mentionId,
    channel_id: 'ch-ops',
    user_id: 'mm-other',
    root_id: rootId,
    message: '@hub-assistant please',
    create_at: 2,
  };
  try {
    await assert.rejects(
      () =>
        hub.call(admin, {
          name: 'mattermost_post',
          arguments: { channel: 'hub-ops', message: 'fallback answer' },
        }),
      (err) => err.status === 409 && /unhandled mention is open/.test(err.message),
    );
    assert.equal(
      calls.some((call) => call.method === 'POST' && call.path === '/posts'),
      false,
    );
    const refused = audit.find(
      (item) => item.event === 'hub.mattermost.error' && item.data.tool === 'mattermost_post',
    );
    assert.match(refused.data.reason, /unhandled mention/);
    assert.equal(refused.data.channel, 'hub-ops');
    assert.equal(JSON.stringify(refused).includes('fallback answer'), false);

    await assert.rejects(
      () =>
        hub.call(admin, {
          name: 'mattermost_post',
          arguments: { channel: 'hub-gates', message: 'see @hub-assistant' },
        }),
      (err) => err.status === 409 && /references an unhandled mention/.test(err.message),
    );
    const posted = await hub.call(admin, {
      name: 'mattermost_post',
      arguments: { channel: 'hub-gates', message: 'unrelated rollup' },
    });
    assert.equal(posted.channelName, 'hub-gates');

    row.ackedBy = 'human:example-user@example.test via mcp-axle';
    await assert.rejects(
      () =>
        hub.call(admin, {
          name: 'mattermost_post',
          arguments: { channel: 'hub-gates', message: 'still unrelated' },
        }),
      (err) => err.status === 409 && /holds an unhandled mention claim/.test(err.message),
    );
    row.ackedBy = 'service-account:axle-responder-claude-code';

    const reply = await hub.call(admin, {
      name: 'mattermost_reply',
      arguments: { postId: rootId, responder: 'claude-code', message: 'in thread' },
    });
    assert.equal(reply.rootId, rootId);
    assert.equal(store.rows.get(mentionId).status, 'handled');
    assert.equal(store.rows.get(mentionId).replyPostId, `reply-${rootId}`);
  } finally {
    delete POSTS[rootId];
    delete POSTS[mentionId];
  }
});

test('a failed reply audits the post id and releases the claim', async () => {
  const { hub, audit } = setup({ assistantToken: ASSISTANT_TOKEN });
  const now = Date.now();
  const store = new MemoryMentionQueue({ now: () => now });
  const queueAudit = new FakeAudit();
  const queue = new MentionQueueApi({
    store,
    config: {
      enabled: true,
      rules: [],
      queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS, claimTimeoutSeconds: 600 },
    },
    audit: queueAudit,
    now: () => now,
  });
  hub.mentionGuard = queue;
  const mentionId = 'mention-missing-mm-post-01';
  await store.enqueue({
    id: 'id-missing',
    postId: mentionId,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: mentionId,
    channelId: 'ch-ops',
    channelName: 'hub-ops',
    userId: 'mm-other',
    userName: 'example-user',
    text: 'hello',
    createdAt: now,
    mode: 'responders',
  });
  const row = store.rows.get(mentionId);
  row.status = 'acked';
  row.responder = 'claude-code';
  row.ackedBy = 'service-account:axle-responder-claude-code';
  row.ackedAt = new Date(now).toISOString();
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_reply',
        arguments: { postId: mentionId, responder: 'claude-code', message: 'lost reply' },
      }),
    (err) => err.status === 403 && /hub team channel/.test(err.message),
  );
  const denied = audit.find(
    (item) => item.event === 'hub.mattermost.denied' && item.data.tool === 'mattermost_reply',
  );
  assert.equal(denied.data.postId, mentionId);
  assert.equal(denied.data.responder, 'claude-code');
  assert.match(denied.data.reason, /not found|not in a hub team channel/);
  assert.equal(JSON.stringify(denied).includes('lost reply'), false);
  assert.equal(store.rows.get(mentionId).status, 'pending');
  assert.equal(store.rows.get(mentionId).attempts['claude-code'], 'failed');
  assert.equal(
    queueAudit.events.some(
      (event) => event.event === 'mention.released' && event.data.reason === 'reply failed',
    ),
    true,
  );
});

const OPS_CARD_ID = '1000000000000000001';
const OPS_EVENT_ID = 'event:0123456789abcdef01234567';
// card.needs_admin plus each card.* event cardEventRow is called with.
const ORIGINLESS_CARD_EVENTS = [
  'card.needs_admin',
  'card.report',
  'card.comment',
  'card.mention',
  'card.stall',
  'card.no-report',
  'card.review-wait',
  'card.issue',
  'card.followup',
];
// The id the Needs Admin coordinator gives its row: card-dec:<card id>:<24 hex fingerprint>.
const OPS_DECISION_ID = `card-dec:${OPS_CARD_ID}:0123456789abcdef01234567`;
const OPS_MESSAGE = `Needs admin: https://boards.example.test/cards/${OPS_CARD_ID} ops-secret-body`;

/** A hub with an in-memory queue, a policy naming hub-ops, and one claimed originless card event. */
async function opsEventSetup({
  event = 'card.needs_admin',
  origin = null,
  claim = 'claude-code',
  policy = { enabled: true, doc: { valid: true, stale: false } },
  failPosts = 0,
  coordinator = false,
  callers = DEFAULT_MENTION_QUEUE_CALLERS,
  store: providedStore = null,
} = {}) {
  const eventId = coordinator ? OPS_DECISION_ID : OPS_EVENT_ID;
  const base = setup({ assistantToken: ASSISTANT_TOKEN });
  const { hub } = base;
  const now = Date.now();
  const store = providedStore || new MemoryMentionQueue({ now: () => now });
  const queueAudit = new FakeAudit();
  const queue = new MentionQueueApi({
    store,
    config: {
      enabled: true,
      rules: [],
      queue: { callers, claimTimeoutSeconds: 600 },
    },
    audit: queueAudit,
    hubAdminPolicy: policy
      ? {
          enabled: policy.enabled,
          load: async () => {
            if (policy.throws) throw new Error('policy read failed');
            return { policy: { channels: { ops: 'hub-ops' } }, ...policy.doc };
          },
        }
      : null,
    now: () => now,
  });
  hub.mentionGuard = queue;
  await store.enqueueEvent({
    id: 'id-ops-event',
    postId: eventId,
    provider: 'mattermost',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: origin?.rootId || eventId,
    rootResolved: Boolean(origin),
    channelId: 'planka',
    channelName: coordinator ? 'Needs Admin' : '',
    userId: 'control-api',
    userName: coordinator ? 'needs-admin-coordinator' : 'card-watchdog',
    text: '',
    createdAt: now,
    // The Needs Admin coordinator enqueues its row in fanout mode.
    mode: coordinator ? 'fanout' : 'responders',
    kind: 'event',
    caps: {
      cardId: OPS_CARD_ID,
      event,
      origin,
      merged: 1,
      eventIds: [eventId],
      ...(coordinator
        ? {
            boardId: 'board-1',
            listName: 'Needs Admin',
            rule: 'NEEDS_ADMIN_AUTO',
            reason: 'NEEDS_ADMIN',
            decisionKey: eventId,
            needsAdminAuto: true,
            sourceKind: 'planka_card',
            evidenceRequired: true,
          }
        : {}),
    },
  });
  if (claim) {
    if (store.rows) {
      const claimed = store.rows.get(eventId);
      claimed.status = 'acked';
      claimed.responder = claim;
      claimed.ackedBy = 'service-account:axle-responder-claude-code';
      claimed.ackedAt = new Date(now).toISOString();
    } else {
      const claimed = await store.ack({
        postId: eventId,
        action: 'ack',
        actor: 'service-account:axle-responder-claude-code',
        responder: claim,
      });
      if (!claimed.ok) throw new Error(`claim failed: ${claimed.status}`);
    }
  }
  const row = store.rows ? store.rows.get(eventId) : await store.get(eventId);
  // Root posts get distinct ids, are readable afterwards, and can be made to fail.
  const inner = hub.fetchImpl;
  const created = [];
  let failures = failPosts;
  hub.fetchImpl = async (href, init) => {
    const path = new URL(href).pathname.replace(/^\/api\/v4/, '');
    const method = init?.method || 'GET';
    if (method === 'POST' && path === '/posts') {
      const body = JSON.parse(init.body);
      if (!body.root_id) {
        if (failures > 0) {
          failures -= 1;
          base.calls.push({ method, path, body, failed: true });
          return { ok: false, status: 500, text: async () => JSON.stringify({ message: 'boom' }) };
        }
        // Yield so a concurrent call reaches the reservation while this post is in flight.
        await new Promise((resolve) => setImmediate(resolve));
        const res = await inner(href, init);
        const post = JSON.parse(await res.text());
        post.id = `ops-post-${created.length + 1}`;
        post.props = body.props || {};
        created.push(post.id);
        POSTS[post.id] = post;
        CHANNEL_POSTS[body.channel_id] ??= [];
        CHANNEL_POSTS[body.channel_id].push(post);
        return { ok: true, status: 200, text: async () => JSON.stringify(post) };
      }
    }
    return inner(href, init);
  };
  const cleanup = () => {
    for (const id of created) {
      const ch = POSTS[id]?.channel_id;
      if (ch && Array.isArray(CHANNEL_POSTS[ch])) {
        CHANNEL_POSTS[ch] = CHANNEL_POSTS[ch].filter((p) => p.id !== id);
      }
      delete POSTS[id];
    }
  };
  const rootPosts = () =>
    base.calls.filter(
      (call) =>
        call.method === 'POST' && call.path === '/posts' && !call.failed && !call.body?.root_id,
    );
  const post = (overrides = {}, principal = admin) => {
    const args = {
      channel: 'hub-ops',
      message: OPS_MESSAGE,
      cardId: OPS_CARD_ID,
      eventId,
      responder: 'claude-code',
      ...overrides,
    };
    for (const key of Object.keys(args)) if (args[key] === undefined) delete args[key];
    return hub.call(principal, { name: 'mattermost_post', arguments: args });
  };
  return { ...base, store, queue, queueAudit, row, eventId, post, rootPosts, cleanup };
}

test('an event-bound ops post delivers once for a claimed originless card.needs_admin event', async () => {
  const ctx = await opsEventSetup();
  try {
    const first = await ctx.post();
    assert.equal(first.postId, 'ops-post-1');
    assert.equal(first.channelName, 'hub-ops');
    assert.equal(first.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.rootPosts()[0].body.channel_id, 'ch-ops');
    assert.equal(ctx.rootPosts()[0].body.root_id, undefined);
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');

    const again = await ctx.post();
    assert.equal(again.postId, 'ops-post-1');
    assert.equal(again.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.replyPostId, 'ops-post-1');

    // The audit carries ids and the outcome, never the message.
    const ok = ctx.audit.filter(
      (item) => item.event === 'hub.mattermost.call' && item.data.tool === 'mattermost_post',
    );
    assert.equal(ok.length, 2);
    for (const item of ok) {
      assert.equal(item.data.outcome, 'ok');
      assert.equal(item.data.cardId, OPS_CARD_ID);
      assert.equal(item.data.eventId, OPS_EVENT_ID);
      assert.equal(item.data.channelName, 'hub-ops');
      assert.equal(item.data.postId, 'ops-post-1');
    }
    assert.equal(ok[0].data.reused, false);
    assert.equal(ok[1].data.reused, true);
    assert.equal(JSON.stringify(ctx.audit).includes('ops-secret-body'), false);
    assert.equal(JSON.stringify(ctx.queueAudit.events).includes('ops-secret-body'), false);
    assert.equal(
      ctx.queueAudit.events.some(
        (item) => item.event === 'mention.replied' && item.data.replyPostId === 'ops-post-1',
      ),
      true,
    );
  } finally {
    ctx.cleanup();
  }
});

test('concurrent event-bound ops posts let exactly one post through', async () => {
  const ctx = await opsEventSetup();
  try {
    const results = await Promise.allSettled([ctx.post(), ctx.post()]);
    const done = results.filter((item) => item.status === 'fulfilled');
    const refused = results.filter((item) => item.status === 'rejected');
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(done.length >= 1, true);
    for (const item of done) assert.equal(item.value.postId, 'ops-post-1');
    for (const item of refused) {
      assert.equal(item.reason.status, 409);
      assert.match(item.reason.message, /delivery in progress/);
    }
    assert.equal(refused.length, 1);
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');
    const retry = await ctx.post();
    assert.equal(retry.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('a failed event-bound ops post releases the reservation and the retry posts once', async () => {
  const ctx = await opsEventSetup({ failPosts: 1 });
  try {
    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 502,
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.replyPostId ?? null, null);
    assert.equal(ctx.row.status, 'acked');
    assert.equal(ctx.row.responder, 'claude-code');
    const failed = ctx.audit.find(
      (item) => item.event === 'hub.mattermost.error' && item.data.tool === 'mattermost_post',
    );
    assert.equal(failed.data.cardId, OPS_CARD_ID);
    assert.equal(failed.data.eventId, OPS_EVENT_ID);
    assert.equal(failed.data.channel, 'hub-ops');
    assert.equal(JSON.stringify(failed).includes('ops-secret-body'), false);

    const retry = await ctx.post();
    assert.equal(retry.postId, 'ops-post-1');
    assert.equal(retry.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.status, 'handled');
  } finally {
    ctx.cleanup();
  }
});

test('an event-bound ops post delivers once for a fanout row shaped like the Needs Admin coordinator row', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  try {
    assert.equal(ctx.row.mode, 'fanout');
    assert.equal(ctx.eventId, OPS_DECISION_ID);
    const first = await ctx.post();
    assert.equal(first.postId, 'ops-post-1');
    assert.equal(first.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.rootPosts()[0].body.channel_id, 'ch-ops');
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');

    const again = await ctx.post();
    assert.equal(again.postId, 'ops-post-1');
    assert.equal(again.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(
      ctx.queueAudit.events.some(
        (item) => item.event === 'mention.replied' && item.data.replyPostId === 'ops-post-1',
      ),
      true,
    );
  } finally {
    ctx.cleanup();
  }
});

test('concurrent event-bound ops posts on a fanout row let exactly one post through', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  try {
    const results = await Promise.allSettled([ctx.post(), ctx.post()]);
    const done = results.filter((item) => item.status === 'fulfilled');
    const refused = results.filter((item) => item.status === 'rejected');
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(done.length, 1);
    assert.equal(done[0].value.postId, 'ops-post-1');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].reason.status, 409);
    assert.match(refused[0].reason.message, /delivery in progress/);
    // The refused call did not clear the reservation the other call held.
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');
    const retry = await ctx.post();
    assert.equal(retry.postId, 'ops-post-1');
    assert.equal(retry.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('a failed event-bound ops post on a fanout row releases the reservation and the retry posts once', async () => {
  const ctx = await opsEventSetup({ coordinator: true, failPosts: 1 });
  try {
    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 502,
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.replyPostId ?? null, null);
    assert.equal(ctx.row.status, 'acked');
    const retry = await ctx.post();
    assert.equal(retry.postId, 'ops-post-1');
    assert.equal(retry.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('a fanout event row still enforces responder ownership and the claim', async () => {
  for (const setupArgs of [{ claim: 'codex' }, { claim: '' }]) {
    const ctx = await opsEventSetup({ coordinator: true, ...setupArgs });
    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 409 && /not claimed by this responder/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.replyPostId ?? null, null);
  }
});

test('a refused reservation does not clear the reservation another call holds', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  ctx.row.replyPostId = 'pending';
  await assert.rejects(
    () => ctx.post(),
    (err) => err.status === 409 && /delivery in progress/.test(err.message),
  );
  assert.equal(ctx.row.replyPostId, 'pending');
  assert.equal(ctx.rootPosts().length, 0);

  // A reservation that was skipped is not this call's to cancel.
  const skipped = await opsEventSetup({ coordinator: true });
  const cancelled = [];
  skipped.queue.beginReply = async (principal, args) => {
    skipped.row.replyPostId = 'pending';
    args.replyHeld = false;
  };
  const cancelReply = skipped.queue.cancelReply.bind(skipped.queue);
  skipped.queue.cancelReply = async (args) => {
    cancelled.push(args);
    return cancelReply(args);
  };
  await assert.rejects(
    () => skipped.post(),
    (err) => err.status === 409 && /not claimed by this responder/.test(err.message),
  );
  assert.equal(cancelled.length, 0);
  assert.equal(skipped.row.replyPostId, 'pending');
  assert.equal(skipped.rootPosts().length, 0);
});

test('a caller that lost the claim is not handed the post another responder delivered', async () => {
  for (const coordinator of [false, true]) {
    const ctx = await opsEventSetup({ coordinator });
    POSTS['ops-post-by-codex-0000001'] = {
      id: 'ops-post-by-codex-0000001',
      channel_id: 'ch-ops',
      user_id: 'mm-assistant',
      root_id: '',
      message: 'delivered by the other responder',
      create_at: 9,
    };
    try {
      // The claim moves and the other responder delivers after this call was admitted.
      const beginReply = ctx.queue.beginReply.bind(ctx.queue);
      ctx.queue.beginReply = async (principal, args) => {
        ctx.row.responder = 'codex';
        ctx.row.replyPostId = 'ops-post-by-codex-0000001';
        ctx.row.status = 'handled';
        return beginReply(principal, args);
      };
      await assert.rejects(
        () => ctx.post(),
        (err) => err.status === 409 && /not claimed by this responder/.test(err.message),
      );
      assert.equal(ctx.rootPosts().length, 0);
      assert.equal(ctx.row.replyPostId, 'ops-post-by-codex-0000001');
      assert.equal(
        ctx.audit.some((item) => item.event === 'hub.mattermost.call' && item.data.reused),
        false,
      );
    } finally {
      delete POSTS['ops-post-by-codex-0000001'];
    }
  }
});

test('an event-bound ops post delivers for a row in status waking', async () => {
  for (const coordinator of [false, true]) {
    const ctx = await opsEventSetup({ coordinator });
    try {
      ctx.row.status = 'waking';
      const first = await ctx.post();
      assert.equal(first.postId, 'ops-post-1');
      assert.equal(first.reused, false);
      assert.equal(ctx.rootPosts().length, 1);
      assert.equal(ctx.row.status, 'handled');
      assert.equal(ctx.row.replyPostId, 'ops-post-1');
    } finally {
      ctx.cleanup();
    }
  }
});

test('a caller with a bound responder may omit responder and may not name another', async () => {
  const callers = [
    {
      kind: 'human',
      role: 'hub-admin',
      scopes: ['mentions:read', 'mentions:ack'],
      responder: 'claude-code',
    },
  ];
  const other = await opsEventSetup({ callers });
  await assert.rejects(
    () => other.post({ responder: 'codex' }),
    (err) => err.status === 403 && /responder is not this caller/.test(err.message),
  );
  assert.equal(other.rootPosts().length, 0);
  assert.equal(other.row.status, 'acked');
  assert.equal(other.row.replyPostId ?? null, null);

  const ctx = await opsEventSetup({ callers });
  try {
    const first = await ctx.post({ responder: undefined });
    assert.equal(first.postId, 'ops-post-1');
    assert.equal(first.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.status, 'handled');
    const again = await ctx.post({ responder: undefined });
    assert.equal(again.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('a restricted assistant session is refused an event-bound ops post', async () => {
  const restricted = {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'axle-responder-claude-code',
    session: { rowId: 'id-ops-event' },
  };
  for (const coordinator of [false, true]) {
    const ctx = await opsEventSetup({ coordinator });
    await assert.rejects(
      () => ctx.post({}, restricted),
      (err) => err.status === 403 && /restricted tier may only reply/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.status, 'acked');
    assert.equal(ctx.row.replyPostId ?? null, null);
    const denied = ctx.audit.find(
      (item) => item.event === 'hub.mattermost.denied' && item.data.tool === 'mattermost_post',
    );
    assert.ok(denied);
    assert.equal(JSON.stringify(ctx.audit).includes('ops-secret-body'), false);
  }
});

test('an unbound root post is still refused while the caller holds a mention claim', async () => {
  const ctx = await opsEventSetup();
  try {
    const mentionId = 'mention-held-post-id-00001';
    await ctx.store.enqueue({
      id: 'id-held-mention',
      postId: mentionId,
      rule: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      rootId: mentionId,
      channelId: 'ch-gates',
      channelName: 'hub-gates',
      userId: 'mm-other',
      userName: 'example-user',
      text: '@hub-assistant please',
      createdAt: Date.now(),
      mode: 'responders',
    });
    const held = ctx.store.rows.get(mentionId);
    held.status = 'acked';
    held.responder = 'claude-code';
    held.ackedBy = 'human:example-user@example.test via mcp-axle';
    held.ackedAt = new Date().toISOString();
    await assert.rejects(
      () => ctx.post({ cardId: undefined, eventId: undefined, responder: undefined }),
      (err) => err.status === 409 && /holds an unhandled mention claim/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.status, 'acked');
    // The bound event still delivers while that mention claim is open.
    const bound = await ctx.post();
    assert.equal(bound.postId, 'ops-post-1');
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(held.status, 'acked');
  } finally {
    ctx.cleanup();
  }
});

test('an event-bound ops post delivers once for each claimed originless card event', async () => {
  for (const event of ORIGINLESS_CARD_EVENTS) {
    const ctx = await opsEventSetup({ event });
    try {
      const first = await ctx.post();
      assert.equal(first.postId, 'ops-post-1', event);
      assert.equal(first.reused, false, event);
      assert.equal(ctx.rootPosts().length, 1, event);
      assert.equal(ctx.row.status, 'handled', event);
      assert.equal(ctx.row.replyPostId, 'ops-post-1', event);

      const again = await ctx.post();
      assert.equal(again.postId, 'ops-post-1', event);
      assert.equal(again.reused, true, event);
      assert.equal(ctx.rootPosts().length, 1, event);
    } finally {
      ctx.cleanup();
    }
  }
});

test('a failed event-bound ops post on each originless card event recovers and posts once', async () => {
  for (const event of ORIGINLESS_CARD_EVENTS) {
    const ctx = await opsEventSetup({ event, failPosts: 1 });
    try {
      await assert.rejects(
        () => ctx.post(),
        (err) => err.status === 502,
      );
      assert.equal(ctx.rootPosts().length, 0, event);
      assert.equal(ctx.row.replyPostId ?? null, null, event);
      assert.equal(ctx.row.status, 'acked', event);
      assert.equal(ctx.row.responder, 'claude-code', event);

      const retry = await ctx.post();
      assert.equal(retry.postId, 'ops-post-1', event);
      assert.equal(retry.reused, false, event);
      assert.equal(ctx.rootPosts().length, 1, event);
      assert.equal(ctx.row.status, 'handled', event);
    } finally {
      ctx.cleanup();
    }
  }
});

test('an originless card.report event delivers once and a retry reuses the post', async () => {
  const ctx = await opsEventSetup({ event: 'card.report' });
  try {
    const first = await ctx.post();
    assert.equal(first.postId, 'ops-post-1');
    assert.equal(first.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.status, 'handled');

    const again = await ctx.post();
    assert.equal(again.postId, 'ops-post-1');
    assert.equal(again.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('a card.report event with an origin thread is refused and posts nothing', async () => {
  const ctx = await opsEventSetup({
    event: 'card.report',
    origin: { provider: 'mattermost', rootId: 'root-origin-post-id-000001' },
  });
  try {
    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 409 && /reply in that thread/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.status, 'acked');
    assert.equal(ctx.row.replyPostId ?? null, null);
  } finally {
    ctx.cleanup();
  }
});

test('a plain mattermost_post without cardId and eventId is still refused for an ordinary mention', async () => {
  const ctx = await opsEventSetup({ event: 'card.report' });
  try {
    const mentionId = 'mention-held-post-id-00002';
    await ctx.store.enqueue({
      id: 'id-held-mention-plain',
      postId: mentionId,
      rule: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      rootId: mentionId,
      channelId: 'ch-gates',
      channelName: 'hub-gates',
      userId: 'mm-other',
      userName: 'other',
      text: '@hub-assistant please',
      createdAt: Date.now(),
      mode: 'responders',
    });
    const held = ctx.store.rows.get(mentionId);
    held.status = 'acked';
    held.responder = 'claude-code';
    held.ackedBy = 'human:example-user@example.test via mcp-axle';
    held.ackedAt = new Date().toISOString();
    await assert.rejects(
      () => ctx.post({ cardId: undefined, eventId: undefined, responder: undefined }),
      (err) => err.status === 409 && /holds an unhandled mention claim/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.status, 'acked');
    assert.equal(held.status, 'acked');
  } finally {
    ctx.cleanup();
  }
});

test('a failed event-bound ops post on a card.report row releases the reservation and the retry posts once', async () => {
  const ctx = await opsEventSetup({ event: 'card.report', failPosts: 1 });
  try {
    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 502,
    );
    assert.equal(ctx.rootPosts().length, 0);
    assert.equal(ctx.row.replyPostId ?? null, null);
    assert.equal(ctx.row.status, 'acked');
    assert.equal(ctx.row.responder, 'claude-code');

    const retry = await ctx.post();
    assert.equal(retry.postId, 'ops-post-1');
    assert.equal(retry.reused, false);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.status, 'handled');
  } finally {
    ctx.cleanup();
  }
});

test('event-bound ops post refusals post nothing and leave the claim open', async () => {
  const cases = [
    {
      name: 'non-ops channel',
      args: { channel: 'hub-gates' },
      status: 403,
      match: /not the policy ops channel/,
    },
    {
      name: 'event with an origin thread',
      setup: { origin: { provider: 'mattermost', rootId: 'root-origin-post-id-000001' } },
      status: 409,
      match: /origin thread/,
    },
    {
      name: 'non-card event',
      setup: { event: 'check-run.failure' },
      status: 409,
      match: /originless card event/,
    },
    {
      name: 'another responder holds the claim',
      setup: { claim: 'codex' },
      status: 409,
      match: /not claimed by this responder/,
    },
    {
      name: 'supplied responder is not the holder',
      args: { responder: 'codex' },
      status: 409,
      match: /not claimed by this responder/,
    },
    {
      name: 'unclaimed event',
      setup: { claim: '' },
      status: 409,
      match: /not claimed by this responder/,
    },
    { name: 'no responder', args: { responder: undefined }, status: 400, match: /responder/ },
    {
      name: 'another card id',
      args: { cardId: '1000000000000000002', message: 'card 1000000000000000002' },
      status: 409,
      match: /do not name/,
    },
    {
      name: 'unknown event id',
      args: { eventId: 'event:ffffffffffffffffffffffff' },
      status: 409,
      match: /do not name/,
    },
    {
      name: 'message without the card reference',
      args: { message: 'needs admin, see the board' },
      status: 400,
      match: /card id in the message/,
    },
    {
      name: 'card id inside a longer id',
      args: { message: `card ${OPS_CARD_ID}9` },
      status: 400,
      match: /card id in the message/,
    },
    {
      name: 'policy disabled',
      setup: { policy: { enabled: false, doc: { valid: true, stale: false } } },
      status: 409,
      match: /policy is unavailable/,
    },
    {
      name: 'policy not configured',
      setup: { policy: null },
      status: 409,
      match: /policy is unavailable/,
    },
    {
      name: 'policy unreadable',
      setup: { policy: { enabled: true, throws: true } },
      status: 409,
      match: /policy is unavailable/,
    },
    {
      name: 'policy invalid',
      setup: { policy: { enabled: true, doc: { valid: false, stale: false } } },
      status: 409,
      match: /policy is unavailable/,
    },
    {
      name: 'policy stale',
      setup: { policy: { enabled: true, doc: { valid: true, stale: true } } },
      status: 409,
      match: /policy is unavailable/,
    },
    {
      name: 'policy without an ops channel',
      setup: { policy: { enabled: true, doc: { valid: true, stale: false, policy: {} } } },
      status: 409,
      match: /policy is unavailable/,
    },
    {
      name: 'only cardId',
      args: { eventId: undefined },
      status: 400,
      match: /cardId and eventId are both required/,
    },
    {
      name: 'only eventId',
      args: { cardId: undefined },
      status: 400,
      match: /cardId and eventId are both required/,
    },
  ];
  for (const item of cases) {
    const ctx = await opsEventSetup(item.setup);
    try {
      const before = { status: ctx.row.status, responder: ctx.row.responder };
      await assert.rejects(
        () => ctx.post(item.args),
        (err) => {
          assert.equal(err.status, item.status, item.name);
          assert.match(err.message, item.match, item.name);
          return true;
        },
      );
      assert.equal(ctx.rootPosts().length, 0, item.name);
      assert.equal(ctx.row.status, before.status, item.name);
      assert.equal(ctx.row.responder, before.responder, item.name);
      assert.equal(ctx.row.replyPostId ?? null, null, item.name);
      const refused = ctx.audit.find(
        (entry) =>
          entry.data.tool === 'mattermost_post' &&
          (entry.event === 'hub.mattermost.error' || entry.event === 'hub.mattermost.denied'),
      );
      assert.ok(refused, item.name);
      assert.equal(JSON.stringify(ctx.audit).includes('ops-secret-body'), false, item.name);
    } finally {
      ctx.cleanup();
    }
  }
});

test('an event handled without an ops post is not reused and nothing is posted', async () => {
  // Handled by ack, no reply stored.
  const acked = await opsEventSetup();
  acked.row.status = 'handled';
  await assert.rejects(
    () => acked.post(),
    (err) => err.status === 409 && /not claimed by this responder/.test(err.message),
  );
  assert.equal(acked.rootPosts().length, 0);

  // Handled by a thread reply: the stored id is not a root in the ops channel.
  const replied = await opsEventSetup();
  POSTS['thread-reply-post-id-00001'] = {
    id: 'thread-reply-post-id-00001',
    channel_id: 'ch-ops',
    user_id: 'mm-assistant',
    root_id: 'post-ops',
    message: 'in thread',
    create_at: 9,
  };
  try {
    replied.row.status = 'handled';
    replied.row.replyPostId = 'thread-reply-post-id-00001';
    await assert.rejects(
      () => replied.post(),
      (err) => err.status === 409 && /already handled without an ops post/.test(err.message),
    );
    replied.row.replyPostId = 'post-that-no-longer-exists';
    await assert.rejects(
      () => replied.post(),
      (err) => err.status === 409 && /already handled without an ops post/.test(err.message),
    );
    assert.equal(replied.rootPosts().length, 0);
  } finally {
    delete POSTS['thread-reply-post-id-00001'];
  }
});

test('an event-bound ops post fails closed without a mention queue', async () => {
  const { hub, calls } = setup({ assistantToken: ASSISTANT_TOKEN });
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: {
          channel: 'hub-ops',
          message: OPS_MESSAGE,
          cardId: OPS_CARD_ID,
          eventId: OPS_EVENT_ID,
        },
      }),
    (err) => err.status === 503 && /mention queue is not configured/.test(err.message),
  );
  await assert.rejects(
    () =>
      hub.call(admin, {
        name: 'mattermost_post',
        arguments: { channel: 'hub-ops', message: 'plain', responder: 'claude-code' },
      }),
    (err) => err.status === 400 && /responder is only accepted/.test(err.message),
  );
  assert.equal(
    calls.some((call) => call.method === 'POST' && call.path === '/posts'),
    false,
  );
});

test('a responders-mode card event posts once after an id-save failure, claim loss, and reclaim', async () => {
  for (const loseClaim of ['release', 'expire', 'reassign']) {
    const ctx = await opsEventSetup({ event: 'card.report' });
    try {
      assert.equal(ctx.row.mode, 'responders', loseClaim);
      const origFinish = ctx.queue.finishReply.bind(ctx.queue);
      let finishCalls = 0;
      ctx.queue.finishReply = async (principal, args, postId) => {
        finishCalls += 1;
        if (finishCalls === 1) throw new Error('queue write failed');
        return origFinish(principal, args, postId);
      };

      await assert.rejects(() => ctx.post(), /queue write failed/);
      assert.equal(ctx.rootPosts().length, 1, loseClaim);
      assert.equal(ctx.row.replyPostId, 'pending', loseClaim);
      assert.equal(ctx.row.status, 'acked', loseClaim);

      if (loseClaim === 'release') {
        const released = await ctx.store.adminRelease({ postId: ctx.eventId });
        assert.equal(released.released, true, loseClaim);
        assert.equal(ctx.row.status, 'pending', loseClaim);
      } else if (loseClaim === 'expire') {
        ctx.row.ackedAt = new Date(Date.now() - 601_000).toISOString();
        const expired = await ctx.store.releaseExpired({
          now: Date.now(),
          claimTimeoutMs: 600_000,
        });
        assert.equal(expired, 1, loseClaim);
        assert.equal(ctx.row.status, 'pending', loseClaim);
      } else {
        const reassigned = await ctx.store.adminReassign({
          postId: ctx.eventId,
          responder: 'codex',
          actor: 'human:admin@example.test',
        });
        assert.equal(reassigned.ok, true, loseClaim);
        assert.equal(ctx.row.status, 'waking', loseClaim);
        assert.equal(ctx.row.responder, 'codex', loseClaim);
      }
      assert.equal(ctx.row.replyPostId, 'pending', loseClaim);

      if (loseClaim !== 'reassign') {
        ctx.row.status = 'acked';
        ctx.row.responder = 'claude-code';
        ctx.row.ackedBy = 'service-account:axle-responder-claude-code';
        ctx.row.ackedAt = new Date().toISOString();
      }

      const recovered = await ctx.post(loseClaim === 'reassign' ? { responder: 'codex' } : {});
      assert.equal(recovered.postId, 'ops-post-1', loseClaim);
      assert.equal(recovered.reused, true, loseClaim);
      assert.equal(ctx.rootPosts().length, 1, loseClaim);
      assert.equal(ctx.row.status, 'handled', loseClaim);
      assert.equal(ctx.row.replyPostId, 'ops-post-1', loseClaim);
    } finally {
      ctx.cleanup();
    }
  }
});

test('an origin-thread event still drops a pending reservation when the claim is released', async () => {
  const ctx = await opsEventSetup({
    event: 'card.report',
    origin: { provider: 'mattermost', rootId: 'root-origin-post-id-000001' },
  });
  try {
    ctx.row.replyPostId = 'pending';
    const released = await ctx.store.adminRelease({ postId: ctx.eventId });
    assert.equal(released.released, true);
    assert.equal(ctx.row.status, 'pending');
    assert.equal(ctx.row.replyPostId ?? null, null);
  } finally {
    ctx.cleanup();
  }
});

async function openPersistentOpsQueue() {
  const db = new PGlite();
  const pool = {
    query: (sql, params) => db.query(sql, params),
    connect: async () => ({
      query: (sql, params) => db.query(sql, params),
      release() {},
    }),
  };
  const ddl = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
  const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS mention_queue (');
  const end = ddl.indexOf('-- Card-to-thread bindings', start);
  await db.exec(ddl.slice(start, end));
  return { db, store: new MentionQueue({ pool }) };
}

test('a persistent queue posts once after an id-save failure, claim loss, and reclaim', async () => {
  for (const loseClaim of ['release', 'expire', 'reassign']) {
    const persistent = await openPersistentOpsQueue();
    const ctx = await opsEventSetup({ event: 'card.report', store: persistent.store });
    try {
      const origFinish = ctx.queue.finishReply.bind(ctx.queue);
      let finishCalls = 0;
      ctx.queue.finishReply = async (principal, args, postId) => {
        finishCalls += 1;
        if (finishCalls === 1) throw new Error('queue write failed');
        return origFinish(principal, args, postId);
      };

      await assert.rejects(() => ctx.post(), /queue write failed/);
      let row = await persistent.store.get(ctx.eventId);
      assert.equal(ctx.rootPosts().length, 1, loseClaim);
      assert.equal(row.replyPostId, 'pending', loseClaim);
      assert.equal(row.status, 'acked', loseClaim);
      assert.equal(row.mode, 'responders', loseClaim);

      if (loseClaim === 'release') {
        const released = await persistent.store.adminRelease({ postId: ctx.eventId });
        assert.equal(released.released, true, loseClaim);
      } else if (loseClaim === 'expire') {
        await persistent.store.pool.query(
          `UPDATE mention_queue SET acked_at = $2::timestamptz WHERE post_id = $1`,
          [ctx.eventId, new Date(Date.now() - 601_000).toISOString()],
        );
        const expired = await persistent.store.releaseExpired({
          now: Date.now(),
          claimTimeoutMs: 600_000,
        });
        assert.equal(expired, 1, loseClaim);
      } else {
        const reassigned = await persistent.store.adminReassign({
          postId: ctx.eventId,
          responder: 'codex',
          actor: 'human:admin@example.test',
        });
        assert.equal(reassigned.ok, true, loseClaim);
      }

      row = await persistent.store.get(ctx.eventId);
      assert.equal(row.replyPostId, 'pending', loseClaim);
      if (loseClaim === 'reassign') {
        assert.equal(row.status, 'waking', loseClaim);
        assert.equal(row.responder, 'codex', loseClaim);
      } else {
        assert.equal(row.status, 'pending', loseClaim);
        const claimed = await persistent.store.ack({
          postId: ctx.eventId,
          action: 'ack',
          actor: 'service-account:axle-responder-claude-code',
          responder: 'claude-code',
        });
        assert.equal(claimed.ok, true, loseClaim);
      }

      const recovered = await ctx.post(loseClaim === 'reassign' ? { responder: 'codex' } : {});
      row = await persistent.store.get(ctx.eventId);
      assert.equal(recovered.postId, 'ops-post-1', loseClaim);
      assert.equal(recovered.reused, true, loseClaim);
      assert.equal(ctx.rootPosts().length, 1, loseClaim);
      assert.equal(row.status, 'handled', loseClaim);
      assert.equal(row.replyPostId, 'ops-post-1', loseClaim);
    } finally {
      ctx.cleanup();
      await persistent.db.close();
    }
  }
});

test('a persistent queue still clears a pending reservation on an origin-thread event', async () => {
  const persistent = await openPersistentOpsQueue();
  const ctx = await opsEventSetup({
    event: 'card.report',
    origin: { provider: 'mattermost', rootId: 'root-origin-post-id-000001' },
    store: persistent.store,
  });
  try {
    await persistent.store.beginReply(ctx.eventId, 'claude-code', {
      eventId: ctx.eventId,
      cardId: OPS_CARD_ID,
      strict: true,
    });
    let row = await persistent.store.get(ctx.eventId);
    assert.equal(row.replyPostId, 'pending');
    const released = await persistent.store.adminRelease({ postId: ctx.eventId });
    assert.equal(released.released, true);
    row = await persistent.store.get(ctx.eventId);
    assert.equal(row.status, 'pending');
    assert.equal(row.replyPostId ?? null, null);
  } finally {
    ctx.cleanup();
    await persistent.db.close();
  }
});

test('a finishReply failure after Mattermost accepts the post reconciles on retry without duplicating', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  try {
    let finishCalls = 0;
    let cancelCalls = 0;
    const origFinish = ctx.queue.finishReply.bind(ctx.queue);
    ctx.queue.finishReply = async (principal, args, postId) => {
      finishCalls += 1;
      if (finishCalls === 1) throw new Error('queue write failed');
      return origFinish(principal, args, postId);
    };
    const origCancel = ctx.queue.cancelReply.bind(ctx.queue);
    ctx.queue.cancelReply = async (args) => {
      cancelCalls += 1;
      return origCancel(args);
    };

    await assert.rejects(() => ctx.post(), /queue write failed/);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(cancelCalls, 0);
    assert.equal(ctx.row.replyPostId, 'pending');
    assert.equal(ctx.row.status, 'acked');

    const retry = await ctx.post();
    assert.equal(retry.postId, 'ops-post-1');
    assert.equal(retry.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(finishCalls, 2);
    assert.equal(cancelCalls, 0);
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');
  } finally {
    ctx.cleanup();
  }
});

test('repeated finishReply failures still post once and reconcile when persistence recovers', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  try {
    let finishCalls = 0;
    const origFinish = ctx.queue.finishReply.bind(ctx.queue);
    ctx.queue.finishReply = async (principal, args, postId) => {
      finishCalls += 1;
      if (finishCalls <= 2) throw new Error('queue store unavailable');
      return origFinish(principal, args, postId);
    };

    await assert.rejects(() => ctx.post(), /queue store unavailable/);
    await assert.rejects(() => ctx.post(), /queue store unavailable/);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.replyPostId, 'pending');
    assert.equal(ctx.row.status, 'acked');

    const recovered = await ctx.post();
    assert.equal(recovered.postId, 'ops-post-1');
    assert.equal(recovered.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(finishCalls, 3);
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');
  } finally {
    ctx.cleanup();
  }
});

test('a fresh HubMattermost instance reconciles an unfinalized event-bound post via Mattermost props', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  try {
    let finishCalls = 0;
    const origFinish = ctx.queue.finishReply.bind(ctx.queue);
    ctx.queue.finishReply = async (principal, args, postId) => {
      finishCalls += 1;
      if (finishCalls === 1) throw new Error('queue write failed');
      return origFinish(principal, args, postId);
    };

    await assert.rejects(() => ctx.post(), /queue write failed/);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(ctx.row.replyPostId, 'pending');
    assert.equal(ctx.row.status, 'acked');

    // Simulate a restart or second API replica with no in-memory state.
    const replica = new HubMattermost({
      slug: 'hub',
      config: ctx.hub.config,
      audit: {
        append: async (row) => {
          ctx.audit.push(row);
          return row;
        },
      },
      credentials: ctx.hub.credentials,
      fetchImpl: ctx.hub.fetchImpl,
      mentionGuard: ctx.queue,
    });
    const recovered = await replica.call(admin, {
      name: 'mattermost_post',
      arguments: {
        channel: 'hub-ops',
        message: OPS_MESSAGE,
        cardId: OPS_CARD_ID,
        eventId: ctx.eventId,
        responder: 'claude-code',
      },
    });
    assert.equal(recovered.postId, 'ops-post-1');
    assert.equal(recovered.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(finishCalls, 2);
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');
  } finally {
    ctx.cleanup();
  }
});

test('authorship mismatch on an accepted event-bound post keeps the reservation pending and prevents duplicate posts', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  try {
    let cancelCalls = 0;
    const origCancel = ctx.queue.cancelReply.bind(ctx.queue);
    ctx.queue.cancelReply = async (args) => {
      cancelCalls += 1;
      return origCancel(args);
    };
    const inner = ctx.hub.fetchImpl;
    ctx.hub.fetchImpl = async (href, init) => {
      const res = await inner(href, init);
      const path = new URL(href).pathname.replace(/^\/api\/v4/, '');
      if (init?.method === 'POST' && path === '/posts') {
        const post = JSON.parse(await res.text());
        post.user_id = 'mm-other';
        POSTS[post.id] = post;
        const list = CHANNEL_POSTS[post.channel_id] || [];
        const idx = list.findIndex((p) => p.id === post.id);
        if (idx !== -1) list[idx] = post;
        return { ok: true, status: 200, text: async () => JSON.stringify(post) };
      }
      return res;
    };

    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 502 && /authorship did not match/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(cancelCalls, 0);
    assert.equal(ctx.row.replyPostId, 'pending');
    assert.equal(ctx.row.status, 'acked');

    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 409 && /delivery in progress/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(cancelCalls, 0);
  } finally {
    ctx.cleanup();
  }
});

test('durable props recovery paginates past 100 newer posts in the ops channel', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  const noiseIds = [];
  try {
    let finishCalls = 0;
    const origFinish = ctx.queue.finishReply.bind(ctx.queue);
    ctx.queue.finishReply = async (principal, args, postId) => {
      finishCalls += 1;
      if (finishCalls === 1) throw new Error('queue write failed');
      return origFinish(principal, args, postId);
    };

    await assert.rejects(() => ctx.post(), /queue write failed/);
    assert.equal(ctx.rootPosts().length, 1);

    CHANNEL_POSTS['ch-ops'] ??= [];
    for (let i = 0; i < 105; i += 1) {
      const id = `ops-noise-post-${i}`;
      noiseIds.push(id);
      CHANNEL_POSTS['ch-ops'].push({
        id,
        channel_id: 'ch-ops',
        user_id: 'mm-assistant',
        root_id: '',
        message: `noise ${i}`,
        props: {},
        create_at: 1000 + i,
      });
    }

    const recovered = await ctx.post();
    assert.equal(recovered.postId, 'ops-post-1');
    assert.equal(recovered.reused, true);
    assert.equal(ctx.rootPosts().length, 1);
    assert.equal(finishCalls, 2);
    assert.equal(ctx.row.status, 'handled');
    assert.equal(ctx.row.replyPostId, 'ops-post-1');
  } finally {
    if (Array.isArray(CHANNEL_POSTS['ch-ops'])) {
      const noise = new Set(noiseIds);
      CHANNEL_POSTS['ch-ops'] = CHANNEL_POSTS['ch-ops'].filter((p) => !noise.has(p.id));
    }
    ctx.cleanup();
  }
});

test('missing user_id on an accepted event-bound post fails closed without cancelling or duplicating', async () => {
  for (const missingUserId of ['', undefined]) {
    const ctx = await opsEventSetup({ coordinator: true });
    try {
      let cancelCalls = 0;
      const origCancel = ctx.queue.cancelReply.bind(ctx.queue);
      ctx.queue.cancelReply = async (args) => {
        cancelCalls += 1;
        return origCancel(args);
      };
      const inner = ctx.hub.fetchImpl;
      ctx.hub.fetchImpl = async (href, init) => {
        const res = await inner(href, init);
        const path = new URL(href).pathname.replace(/^\/api\/v4/, '');
        if (init?.method === 'POST' && path === '/posts') {
          const post = JSON.parse(await res.text());
          if (missingUserId === undefined) delete post.user_id;
          else post.user_id = missingUserId;
          POSTS[post.id] = post;
          const list = CHANNEL_POSTS[post.channel_id] || [];
          const idx = list.findIndex((p) => p.id === post.id);
          if (idx !== -1) list[idx] = post;
          return { ok: true, status: 200, text: async () => JSON.stringify(post) };
        }
        return res;
      };

      await assert.rejects(
        () => ctx.post(),
        (err) => err.status === 502 && /authorship did not match/.test(err.message),
      );
      assert.equal(ctx.rootPosts().length, 1);
      assert.equal(cancelCalls, 0);
      assert.equal(ctx.row.replyPostId, 'pending');
      assert.equal(ctx.row.status, 'acked');

      await assert.rejects(
        () => ctx.post(),
        (err) => err.status === 409 && /delivery in progress/.test(err.message),
      );
      assert.equal(ctx.rootPosts().length, 1);
      assert.equal(cancelCalls, 0);
    } finally {
      ctx.cleanup();
    }
  }
});

test('a handled event pointing at an unrelated ops root without matching props is not reused', async () => {
  const ctx = await opsEventSetup({ coordinator: true });
  POSTS['unrelated-ops-root-00001'] = {
    id: 'unrelated-ops-root-00001',
    channel_id: 'ch-ops',
    user_id: 'mm-assistant',
    root_id: '',
    message: 'closing notice',
    props: {},
    create_at: 9,
  };
  try {
    ctx.row.status = 'handled';
    ctx.row.replyPostId = 'unrelated-ops-root-00001';
    await assert.rejects(
      () => ctx.post(),
      (err) => err.status === 409 && /already handled without an ops post/.test(err.message),
    );
    assert.equal(ctx.rootPosts().length, 0);
  } finally {
    delete POSTS['unrelated-ops-root-00001'];
    ctx.cleanup();
  }
});
