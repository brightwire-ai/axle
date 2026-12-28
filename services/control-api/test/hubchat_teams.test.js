// Hub chat on Teams (plan unit A11): the hub bot through a fake Bot Framework + Entra token + Graph endpoint (a real
// local HTTP server), the conversation thread (brief, relay, failure notice, withdraw), the HubNotifier ops / alerts
// targets, hub_chat_* on Teams and on Mattermost, the mention queue refusal, config, the secret allow-list and the
// hub Teams package. Mattermost behaviour is covered by the existing suites, unchanged.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { MattermostNotifier } from '../src/chat.js';
import { ConfigError, loadConfig, parseHubChatConfig } from '../src/config.js';
import { Conversations } from '../src/conversations.js';
import { Directives } from '../src/directives.js';
import { ACCESSIBLE_SECRET_RE } from '../src/gcp.js';
import { HubChatTools, HubTeams } from '../src/hub-chat.js';
import {
  assertHubChatArguments,
  hubChatCatalog,
  hubChatEdgeFlags,
  mattermostEquivalent,
} from '../src/hub-chat-contract.js';
import { createHubChat } from '../src/hubchat/index.js';
import {
  HubChatTargets,
  parseTeamsChannelLink,
  parseTeamsThread,
  TeamsBotClient,
  TeamsHubChat,
  TeamsNotifier,
  teamsText,
} from '../src/hubchat/teams.js';
import { MentionQueueApi } from '../src/mention-queue.js';
import { HUB_APP_ID_SECRET, HUB_FLEET_PATH, TeamsPackage } from '../src/teamspackage.js';
import { FakeAudit, FakePool, MemPool } from './fakes.js';

const APP_ID = '7d3c1a52-5d43-4a3e-9a63-2f0d1c9e4b11';
const APP_PASSWORD = 'hub-bot-client-secret-0123456789';
const TENANT_ID = '3b1f0c8e-2a6d-4c55-9f7e-0e2c4a6b8d10';
const TEAM_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const OTHER_TEAM = '11111111-2222-4333-8444-555555555555';
const OPS = '19:hubops0123456789@thread.tacv2';
const ALERTS = '19:hubalerts0123456789@thread.tacv2';
const DEV = '19:hubdev0123456789@thread.tacv2';
const BOT_USER = `28:${APP_ID}`;

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  subject: 'sub-casey',
  client: 'cursor',
  scopes: [],
};

/** Entra token endpoint, Bot Framework connector and Graph on one local server. */
async function fakeMicrosoft({ failReplies = false, failRoots = false } = {}) {
  const calls = [];
  let seq = 1_700_000_000_000;
  let tokens = 0;
  const messages = new Map();
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://local');
    const auth = req.headers.authorization || '';
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const call = { method: req.method, path: url.pathname, search: url.search, auth, body: raw };
    calls.push(call);
    if (req.method === 'POST' && url.pathname === `/${TENANT_ID}/oauth2/v2.0/token`) {
      const form = new URLSearchParams(raw);
      call.form = Object.fromEntries(form);
      if (
        form.get('client_id') !== APP_ID ||
        form.get('client_secret') !== APP_PASSWORD ||
        form.get('grant_type') !== 'client_credentials'
      )
        return send(401, { error: 'invalid_client' });
      tokens += 1;
      const kind =
        form.get('scope') === 'https://api.botframework.com/.default'
          ? 'bf'
          : form.get('scope') === 'https://graph.microsoft.com/.default'
            ? 'graph'
            : 'other';
      return send(200, { access_token: `${kind}-token-${tokens}-abcdefgh`, expires_in: 3600 });
    }
    if (url.pathname.startsWith('/svc/')) {
      if (!/^Bearer bf-token-/.test(auth)) return send(401, { error: 'bad token' });
      const body = raw ? JSON.parse(raw) : null;
      call.json = body;
      if (req.method === 'POST' && url.pathname === '/svc/v3/conversations') {
        if (failRoots) return send(403, { error: { code: 'BotNotInConversationRoster' } });
        const id = String(++seq);
        messages.set(id, {
          channel: body.channelData.channel.id,
          text: body.activity.text,
          replies: [],
        });
        return send(201, { id: `${body.channelData.channel.id};messageid=${id}`, activityId: id });
      }
      const m = /^\/svc\/v3\/conversations\/([^/]+)\/activities\/([^/]+)$/.exec(url.pathname);
      if (m && req.method === 'POST') {
        if (failReplies) return send(403, { error: { code: 'Forbidden' } });
        const conv = decodeURIComponent(m[1]);
        const root = decodeURIComponent(m[2]);
        const id = String(++seq);
        call.conversation = conv;
        messages.get(root)?.replies.push({ id, text: body.text });
        return send(200, { id });
      }
      if (m && req.method === 'DELETE') return send(200);
      return send(404, {});
    }
    if (url.pathname.startsWith('/graph/')) {
      if (!/^Bearer graph-token-/.test(auth)) return send(401, { error: 'bad token' });
      if (url.pathname === `/graph/teams/${TEAM_ID}/channels`) {
        return send(200, {
          value: [
            { id: OPS, displayName: 'hub-ops', membershipType: 'standard' },
            { id: ALERTS, displayName: 'hub-alerts', membershipType: 'standard' },
            { id: DEV, displayName: 'Engineering', membershipType: 'private' },
          ],
        });
      }
      const m = /^\/graph\/teams\/([^/]+)\/channels\/([^/]+)\/messages\/([^/]+)(\/replies)?$/.exec(
        url.pathname,
      );
      if (m && decodeURIComponent(m[1]) === TEAM_ID) {
        const msg = messages.get(decodeURIComponent(m[3]));
        if (!msg || msg.channel !== decodeURIComponent(m[2])) return send(404, {});
        const from = { application: { id: APP_ID, displayName: 'Axle hub' } };
        if (m[4])
          return send(200, {
            value: msg.replies.map((r, i) => ({
              id: r.id,
              replyToId: m[3],
              createdDateTime: `2026-10-23T10:00:0${i + 1}Z`,
              from,
              body: { contentType: 'html', content: r.text },
            })),
          });
        return send(200, {
          id: m[3],
          createdDateTime: '2026-10-23T10:00:00Z',
          from,
          body: { contentType: 'html', content: msg.text },
        });
      }
      return send(403, {});
    }
    return send(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = (over = {}) =>
    new TeamsBotClient({
      appId: APP_ID,
      appPassword: APP_PASSWORD,
      tenantId: TENANT_ID,
      authorityHost: base,
      graphUrl: `${base}/graph`,
      ...over,
    });
  return {
    base,
    serviceUrl: `${base}/svc`,
    calls,
    messages,
    client,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

function readyConversations({
  ms,
  pool = new MemPool(),
  client = ms.client(),
  notifier = null,
} = {}) {
  const audit = new FakeAudit();
  const directives = new Directives({
    pool: new FakePool(),
    kube: null,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const targets = new HubChatTargets({ pool });
  const hubChat = new TeamsHubChat({
    client,
    targets,
    serviceUrl: ms.serviceUrl,
    opsConversationId: OPS,
    teamId: TEAM_ID,
  });
  const conversations = new Conversations({
    pool,
    audit,
    directives,
    hubSlug: 'hub',
    hubChat,
    notifier,
    spokePersonas: async () => [],
  });
  directives.onComplete = (d) => conversations.onDirectiveComplete(d);
  return { pool, audit, directives, conversations };
}

async function seedHub(pool, persona = 'engineering') {
  await pool.query(`INSERT INTO tokens (persona, kind, slug, revoked_at) VALUES ($1,$2,$3,$4)`, [
    persona,
    'hub-agent',
    'hub',
    null,
  ]);
}

const botPosts = (calls) => calls.filter((c) => c.path.startsWith('/svc/') && c.method === 'POST');

test('teamsText: shortcodes become emoji, newlines become <br> outside fences, tables and quotes', () => {
  assert.equal(teamsText(':rocket: Site publish ok'), '🚀 Site publish ok');
  assert.equal(
    teamsText('**engineering** (hub):\n\nDone.\n• one\n• two'),
    '**engineering** (hub):<br><br>Done.<br>• one<br>• two',
  );
  assert.equal(teamsText('Run:\n```\na\n\nb\n```\nok'), 'Run:\n```\na\n\nb\n```\nok');
  assert.equal(teamsText('keep :not_an_emoji: and 10:30:00'), 'keep :not_an_emoji: and 10:30:00');
});

test('thread ids and channel links parse; anything else is refused', () => {
  assert.deepEqual(parseTeamsThread(`${OPS};messageid=1700000000123`), {
    channelId: OPS,
    messageId: '1700000000123',
  });
  assert.deepEqual(parseTeamsThread('1700000000123', OPS), {
    channelId: OPS,
    messageId: '1700000000123',
  });
  assert.equal(parseTeamsThread('1700000000123'), null);
  assert.equal(parseTeamsThread('19:chat_with_someone@unq.gbl.spaces;messageid=1'), null);
  const link = `https://teams.microsoft.com/l/channel/${encodeURIComponent(OPS)}/hub-ops?groupId=${TEAM_ID}&tenantId=${TENANT_ID}`;
  assert.deepEqual(parseTeamsChannelLink(link), {
    channelId: OPS,
    teamId: TEAM_ID,
    name: 'hub-ops',
  });
  assert.equal(
    parseTeamsChannelLink(`https://evil.example/l/channel/${encodeURIComponent(OPS)}/x`),
    null,
  );
});

test('config: provider defaults to mattermost; teams values are validated; a bad value refuses to start', () => {
  const dflt = parseHubChatConfig({});
  assert.equal(dflt.provider, 'mattermost');
  assert.deepEqual(dflt.tools, { enabled: false, allowWrites: false });
  assert.deepEqual(parseHubChatConfig({ HUB_MATTERMOST_ENABLED: 'true' }).tools, {
    enabled: true,
    allowWrites: false,
  });
  const t = parseHubChatConfig({
    HUB_CHAT_PROVIDER: 'teams',
    HUB_MSTEAMS_APP_ID: APP_ID,
    HUB_MSTEAMS_APP_PASSWORD: APP_PASSWORD,
    HUB_MSTEAMS_TENANT_ID: TENANT_ID,
    HUB_CHAT_TEAMS_SERVICE_URL: 'https://smba.trafficmanager.net/emea/',
    HUB_CHAT_TEAMS_OPS_CONVERSATION_ID: OPS,
    HUB_CHAT_TEAMS_ALERTS_CONVERSATION_ID: ALERTS,
    HUB_CHAT_TEAMS_TEAM_ID: TEAM_ID.toUpperCase(),
    HUB_CHAT_TOOLS_ENABLED: 'true',
  });
  assert.equal(t.provider, 'teams');
  assert.equal(t.teams.serviceUrl, 'https://smba.trafficmanager.net/emea');
  assert.equal(t.teams.teamId, TEAM_ID);
  assert.equal(t.tools.enabled, true);
  assert.throws(() => parseHubChatConfig({ HUB_CHAT_PROVIDER: 'slack' }), ConfigError);
  assert.throws(
    () => parseHubChatConfig({ HUB_CHAT_TEAMS_OPS_CONVERSATION_ID: 'hub-ops' }),
    /conversation id/,
  );
  assert.throws(
    () => parseHubChatConfig({ HUB_CHAT_TEAMS_SERVICE_URL: 'http://smba.example' }),
    /https/,
  );
  assert.throws(() => parseHubChatConfig({ HUB_CHAT_TEAMS_TEAM_ID: 'ops' }), /GUID/);
  const cfg = loadConfig({
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
    HUB_HOSTNAME: 'Hub.Example.COM.',
  });
  assert.equal(cfg.hubChat.provider, 'mattermost');
  assert.equal(cfg.hub.hostname, 'hub.example.com');
});

test('the hub bot triple is readable; nothing else in platform-- is', () => {
  for (const n of [
    'platform--hub-msteams--APP_ID',
    'platform--hub-msteams--APP_PASSWORD',
    'platform--hub-msteams--TENANT_ID',
    'tenant--acme--TENANT_MSTEAMS_APP_ID',
  ])
    assert.ok(ACCESSIBLE_SECRET_RE.test(n), n);
  for (const n of [
    'platform--hub-msteams--APP_ID_OLD',
    'platform--hub--HUB_TOKEN',
    'platform--hub-msteams-x--APP_ID',
    'platform--control-api--MATTERMOST_BOT_TOKEN',
    'tenant--acme--TENANT_MSTEAMS-APP_ID',
  ])
    assert.ok(!ACCESSIBLE_SECRET_RE.test(n), n);
});

test('hub_conversation on Teams: root post by the hub bot in ops, the reply in that thread with the relay prefix', async () => {
  const ms = await fakeMicrosoft();
  try {
    const { pool, audit, directives, conversations } = readyConversations({ ms });
    await seedHub(pool);
    const view = await conversations.assign(admin, {
      persona: 'engineering',
      message: 'Check the release lane.',
    });
    const root = botPosts(ms.calls)[0];
    assert.equal(root.path, '/svc/v3/conversations');
    assert.equal(root.json.channelData.channel.id, OPS);
    assert.equal(root.json.activity.text, '[assistant] Check the release lane.');
    assert.equal(root.json.isGroup, true);
    const token = ms.calls.find((c) => c.form);
    assert.equal(token.form.scope, 'https://api.botframework.com/.default');
    const row = (
      await pool.query(
        'SELECT thread_id, channel_id, person_user_id, directive_id FROM conversations',
      )
    ).rows[0];
    assert.match(row.thread_id, /^\d+$/);
    assert.equal(view.threadId, row.thread_id);
    assert.equal(row.channel_id, OPS);
    assert.equal(row.person_user_id, BOT_USER);
    const target = (
      await pool.query(
        'SELECT conversation_id, name, service_url, team_id FROM hub_chat_targets WHERE conversation_id = $1',
        [OPS],
      )
    ).rows[0];
    assert.deepEqual(
      { ...target },
      { conversation_id: OPS, name: 'ops', service_url: ms.serviceUrl, team_id: TEAM_ID },
    );

    await directives.complete(
      'hub',
      row.directive_id,
      { status: 'done', result: { reply: 'Lane is green.\nTwo releases pending.' } },
      { kind: 'tenant', slug: 'hub' },
    );
    const reply = botPosts(ms.calls)[1];
    assert.equal(
      reply.path,
      `/svc/v3/conversations/${encodeURIComponent(`${OPS};messageid=${row.thread_id}`)}/activities/${row.thread_id}`,
    );
    assert.equal(reply.json.replyToId, row.thread_id);
    assert.equal(
      reply.json.text,
      '**engineering** (hub):<br><br>Lane is green.<br>Two releases pending.',
    );
    const stored = (await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations'))
      .rows[0];
    assert.equal(stored.reply_error, null);
    assert.match(stored.reply_post_id, /^\d+$/);
    const replied = audit.events.find((e) => e.event === 'conversation.replied');
    assert.equal(replied.data.authorship, 'relay');
    assert.ok(!JSON.stringify(audit.events).includes(APP_PASSWORD));
    assert.ok(!JSON.stringify(audit.events).includes('bf-token-'));
  } finally {
    await ms.close();
  }
});

test('Teams hub: chat mode, a missing credential and a mention wake are refused before any post', async () => {
  const ms = await fakeMicrosoft();
  try {
    const { pool, conversations } = readyConversations({ ms });
    await seedHub(pool);
    await assert.rejects(
      conversations.assign(admin, { persona: 'engineering', message: 'hi', mode: 'chat' }),
      (e) => e.details.code === 'chat_mode_unavailable',
    );
    await assert.rejects(
      conversations.wakeMention({
        persona: 'engineering',
        message: 'hi',
        threadId: '1',
        channelId: OPS,
      }),
      (e) => e.details.code === 'unsupported_on_hub',
    );
    const bare = readyConversations({ ms, client: ms.client({ appPassword: '' }) });
    await seedHub(bare.pool);
    await assert.rejects(
      bare.conversations.assign(admin, { persona: 'engineering', message: 'hi' }),
      (e) => e.status === 403 && e.details.code === 'assistant_credential_missing',
    );
    assert.equal(ms.calls.length, 0);
    assert.equal((await bare.pool.query('SELECT id FROM conversations')).rows.length, 0);
  } finally {
    await ms.close();
  }
});

test('Teams hub: a refused brief opens nothing; a refused reply stores the error and the bot says so in the thread', async () => {
  const roots = await fakeMicrosoft({ failRoots: true });
  try {
    const { pool, conversations } = readyConversations({ ms: roots });
    await seedHub(pool);
    await assert.rejects(
      conversations.assign(admin, { persona: 'engineering', message: 'hi' }),
      (e) =>
        e.status === 502 &&
        e.details.code === 'chat_post_failed' &&
        !e.message.includes(APP_PASSWORD),
    );
    assert.equal((await pool.query('SELECT id FROM conversations')).rows.length, 0);
  } finally {
    await roots.close();
  }
  const ms = await fakeMicrosoft({ failReplies: true });
  try {
    const { pool, directives, conversations, audit } = readyConversations({ ms });
    await seedHub(pool);
    await conversations.assign(admin, { persona: 'engineering', message: 'hi' });
    const row = (await pool.query('SELECT directive_id, thread_id FROM conversations')).rows[0];
    await directives.complete(
      'hub',
      row.directive_id,
      { status: 'done', result: { reply: 'On it.' } },
      { kind: 'tenant', slug: 'hub' },
    );
    const stored = (await pool.query('SELECT reply, reply_post_id, reply_error FROM conversations'))
      .rows[0];
    assert.equal(stored.reply, 'On it.');
    assert.equal(stored.reply_post_id, null);
    assert.match(stored.reply_error, /-> 403/);
    // Relay attempt, then the failure notice attempt: both in the thread, both by the hub bot.
    const inThread = botPosts(ms.calls).filter((c) => c.path.includes('/activities/'));
    assert.equal(inThread.length, 2);
    assert.match(inThread[1].json.text, /could not be posted/);
    assert.ok(audit.events.some((e) => e.event === 'conversation.reply_failed'));
  } finally {
    await ms.close();
  }
});

test('an authorship mismatch withdraws the brief (Bot Framework delete), never leaves it up', async () => {
  const ms = await fakeMicrosoft();
  try {
    const client = ms.client();
    const hubChat = new TeamsHubChat({
      client,
      targets: new HubChatTargets(),
      serviceUrl: ms.serviceUrl,
      opsConversationId: OPS,
    });
    hubChat.briefCredential = async () => ({ token: '', userId: '28:someone-else' });
    const { pool, conversations } = readyConversations({ ms });
    conversations.hubChat = hubChat;
    await seedHub(pool);
    await assert.rejects(
      conversations.assign(admin, { persona: 'engineering', message: 'hi' }),
      (e) => e.details.code === 'chat_author_mismatch',
    );
    const del = ms.calls.find((c) => c.method === 'DELETE');
    assert.match(del.path, /^\/svc\/v3\/conversations\/.+\/activities\/\d+$/);
  } finally {
    await ms.close();
  }
});

test('HubNotifier: Teams posts to the ops and alerts channels as the hub bot; Mattermost stays MattermostNotifier', async () => {
  const ms = await fakeMicrosoft();
  try {
    const pool = new MemPool();
    const cfg = {
      hubChat: {
        provider: 'teams',
        teams: {
          appId: APP_ID,
          appPassword: APP_PASSWORD,
          tenantId: TENANT_ID,
          serviceUrl: ms.serviceUrl,
          opsConversationId: OPS,
          alertsConversationId: ALERTS,
          teamId: TEAM_ID,
          authorityHost: ms.base,
          graphUrl: `${ms.base}/graph`,
        },
      },
    };
    const hub = createHubChat({ cfg, pool });
    assert.equal(hub.alertsConfigured, true);
    const ops = hub.notifier('ops');
    const alerts = hub.notifier('alerts');
    assert.ok(ops instanceof TeamsNotifier && ops.enabled && alerts.enabled);
    const posted = await ops.post(':rocket: Site publish `abcd1234` (tenant **acme**) approved.', {
      request: 'r1',
    });
    assert.equal(posted.ok, true);
    await alerts.post(':rotating_light: gateway restarted', { gateway_alert: true });
    const roots = botPosts(ms.calls);
    assert.equal(roots[0].json.channelData.channel.id, OPS);
    assert.equal(
      roots[0].json.activity.text,
      '🚀 Site publish `abcd1234` (tenant **acme**) approved.',
    );
    assert.equal(roots[0].json.activity.channelData, undefined);
    assert.equal(roots[1].json.channelData.channel.id, ALERTS);
    assert.deepEqual(
      (await pool.query('SELECT name FROM hub_chat_targets')).rows.map((r) => r.name).sort(),
      ['alerts', 'ops'],
    );
    // One token for both targets.
    assert.equal(ms.calls.filter((c) => c.form).length, 1);
    // Missing alerts channel: the watcher stays off; a missing credential disables posting without throwing.
    const off = createHubChat({
      cfg: {
        hubChat: {
          provider: 'teams',
          teams: { ...cfg.hubChat.teams, alertsConversationId: '', appPassword: '' },
        },
      },
    });
    assert.equal(off.alertsConfigured, false);
    assert.deepEqual(await off.notifier('ops').post('x'), { ok: false, reason: 'disabled' });

    const mm = createHubChat({
      cfg: {
        chat: {
          url: 'https://chat.example.test',
          token: 't'.repeat(20),
          team: 'brightwire',
          channel: 'town-square',
          alertsChannel: 'alerts',
        },
      },
    });
    assert.equal(mm.provider, 'mattermost');
    assert.ok(mm.notifier('ops') instanceof MattermostNotifier);
    assert.equal(mm.notifier('alerts').channel, 'alerts');
    assert.equal(mm.alertsConfigured, true);
    const none = createHubChat({ cfg: { hubChat: { provider: 'none' } } });
    assert.equal(none.notifier('ops').enabled, false);
    await assert.rejects(
      none.transport.briefCredential('x'),
      (e) => e.details.code === 'chat_not_connected',
    );
  } finally {
    await ms.close();
  }
});

function teamsTools(ms, { enabled = true, allowWrites = true } = {}) {
  const audit = new FakeAudit();
  const client = ms.client();
  const teams = new HubTeams({
    client,
    targets: new HubChatTargets(),
    teams: {
      serviceUrl: ms.serviceUrl,
      teamId: TEAM_ID,
      opsConversationId: OPS,
      alertsConversationId: ALERTS,
    },
  });
  return {
    audit,
    tools: new HubChatTools({ provider: 'teams', teams, config: { enabled, allowWrites }, audit }),
  };
}

test('hub_chat_* on Teams: Graph reads of the hub team, Bot Framework posts, other teams refused, no text in audit', async () => {
  const ms = await fakeMicrosoft();
  try {
    const { tools, audit } = teamsTools(ms);
    const status = await tools.call(admin, { name: 'hub_chat_status' });
    assert.equal(status.provider, 'teams');
    assert.equal(status.configured, true);
    assert.equal(status.authorship, 'hub-bot');
    assert.ok(!JSON.stringify(status).includes(APP_PASSWORD));

    const listed = await tools.call(admin, { name: 'hub_chat_list_channels', arguments: {} });
    assert.deepEqual(
      listed.channels.map((c) => c.name),
      ['Engineering', 'hub-alerts', 'hub-ops'],
    );
    assert.equal(ms.calls.find((c) => c.form).form.scope, 'https://graph.microsoft.com/.default');

    const posted = await tools.call(admin, {
      name: 'hub_chat_post',
      arguments: { channel: 'hub-ops', message: 'Release 0.9 is out.' },
    });
    assert.equal(posted.channelId, OPS);
    assert.equal(posted.threadId, `${OPS};messageid=${posted.postId}`);
    assert.equal(posted.userId, BOT_USER);
    const replied = await tools.call(admin, {
      name: 'hub_chat_reply',
      arguments: { threadId: posted.threadId, message: 'Notes attached.' },
    });
    assert.equal(replied.rootId, posted.postId);
    const viaLink = `https://teams.microsoft.com/l/channel/${encodeURIComponent(DEV)}/Engineering?groupId=${TEAM_ID}&tenantId=${TENANT_ID}`;
    await tools.call(admin, {
      name: 'hub_chat_post',
      arguments: { channel: viaLink, message: 'Private channel post.' },
    });

    const thread = await tools.call(admin, {
      name: 'hub_chat_get_thread',
      arguments: { threadId: posted.postId, channel: OPS },
    });
    assert.equal(thread.threadId, posted.threadId);
    assert.deepEqual(
      thread.posts.map((p) => p.message),
      ['Release 0.9 is out.', 'Notes attached.'],
    );

    const foreign = `https://teams.microsoft.com/l/channel/${encodeURIComponent(OPS)}/x?groupId=${OTHER_TEAM}`;
    await assert.rejects(
      tools.call(admin, { name: 'hub_chat_post', arguments: { channel: foreign, message: 'x' } }),
      (e) => e.status === 403,
    );
    await assert.rejects(
      tools.call(admin, { name: 'hub_chat_post', arguments: { channel: 'general', message: 'x' } }),
      (e) => e.status === 403,
    );
    await assert.rejects(
      tools.call(admin, { name: 'hub_chat_get_thread', arguments: { threadId: '1700' } }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      tools.call({ ...admin, binding: 'tenant:acme' }, { name: 'hub_chat_status' }),
      (e) => e.status === 403,
    );
    await assert.rejects(
      tools.call(admin, {
        name: 'hub_chat_post',
        arguments: { channel: 'hub-ops', message: 'x', slug: 'acme' },
      }),
      (e) => e.status === 400,
    );

    const text = JSON.stringify(audit.events);
    assert.ok(!text.includes('Release 0.9') && !text.includes('Notes attached'));
    assert.ok(audit.events.every((e) => e.data.provider === 'teams'));
    assert.ok(audit.events.some((e) => e.event === 'hub.chat.denied'));

    const ro = teamsTools(ms, { allowWrites: false });
    await assert.rejects(
      ro.tools.call(admin, {
        name: 'hub_chat_post',
        arguments: { channel: 'hub-ops', message: 'x' },
      }),
      /writes are disabled/,
    );
    const off = teamsTools(ms, { enabled: false });
    await assert.rejects(off.tools.call(admin, { name: 'hub_chat_status' }), /disabled/);
  } finally {
    await ms.close();
  }
});

test('hub_chat_* on Mattermost are the mattermost_* calls; on a chat-off hub they are unavailable', async () => {
  const seen = [];
  const mattermost = {
    assertCaller() {},
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    async call(principal, body) {
      seen.push(body);
      if (body.name === 'mattermost_post')
        return { postId: 'p1', channelId: 'c1', channelName: 'town-square', userId: 'u1' };
      if (body.name === 'mattermost_reply') return { postId: 'p2', rootId: 'p1', channelId: 'c1' };
      return { ok: true };
    },
  };
  const tools = new HubChatTools({ provider: 'mattermost', mattermost });
  const posted = await tools.call(admin, {
    name: 'hub_chat_post',
    arguments: { channel: 'town-square', message: 'hi' },
  });
  assert.equal(posted.threadId, 'p1');
  assert.equal(posted.provider, 'mattermost');
  await tools.call(admin, {
    name: 'hub_chat_reply',
    arguments: { threadId: 'p1', message: 'more' },
  });
  await tools.call(admin, {
    name: 'hub_chat_get_thread',
    arguments: { threadId: 'p1', limit: 20 },
  });
  assert.deepEqual(seen, [
    { name: 'mattermost_post', arguments: { channel: 'town-square', message: 'hi' } },
    { name: 'mattermost_reply', arguments: { postId: 'p1', message: 'more' } },
    { name: 'mattermost_get_thread', arguments: { postId: 'p1', perPage: 20 } },
  ]);
  assert.deepEqual(mattermostEquivalent('hub_chat_status', {}), {
    name: 'mattermost_status',
    arguments: {},
  });
  assert.throws(
    () => assertHubChatArguments('hub_chat_reply', { threadId: 'x' }),
    /message is required/,
  );
  const none = new HubChatTools({ provider: 'none' });
  await assert.rejects(none.call(admin, { name: 'hub_chat_status' }), (e) => e.status === 503);
});

test('edge flags: neutral names follow the Mattermost flags on a Mattermost hub; mattermost_* stay there only', () => {
  assert.deepEqual(hubChatEdgeFlags({}), {
    provider: 'mattermost',
    enabled: false,
    allowWrites: false,
  });
  assert.deepEqual(hubChatEdgeFlags({ MCP_AXLE_MATTERMOST_ENABLED: 'true' }), {
    provider: 'mattermost',
    enabled: true,
    allowWrites: false,
  });
  assert.deepEqual(
    hubChatEdgeFlags({ MCP_AXLE_HUB_CHAT_PROVIDER: 'teams', MCP_AXLE_MATTERMOST_ENABLED: 'true' }),
    { provider: 'teams', enabled: false, allowWrites: false },
  );
  const teams = {
    MCP_AXLE_HUB_CHAT_PROVIDER: 'teams',
    MCP_AXLE_HUB_CHAT_ENABLED: 'true',
    MCP_AXLE_HUB_CHAT_ALLOW_WRITES: 'true',
  };
  assert.deepEqual(
    hubChatCatalog(teams).map((t) => t.name),
    [
      'hub_chat_status',
      'hub_chat_list_channels',
      'hub_chat_get_thread',
      'hub_chat_post',
      'hub_chat_reply',
      'hub_chat_create_channel',
      'hub_chat_add_channel_member',
    ],
  );
  assert.deepEqual(
    hubChatCatalog({ MCP_AXLE_HUB_CHAT_PROVIDER: 'none', MCP_AXLE_HUB_CHAT_ENABLED: 'true' }),
    [],
  );
});

test('mention_queue_* answer unsupported on a Teams hub', async () => {
  const api = new MentionQueueApi({
    store: {},
    config: { enabled: true, queue: {} },
    audit: new FakeAudit(),
    hubChatProvider: 'teams',
  });
  await assert.rejects(
    api.call(admin, { name: 'mention_queue_list', arguments: {} }),
    (e) => e.status === 409 && /unsupported on this hub/.test(e.message),
  );
  await assert.rejects(
    api.heartbeat(admin, { responder: 'x', status: 'up' }),
    (e) => e.status === 409,
  );
  await assert.rejects(api.wait(admin, new URLSearchParams()), (e) => e.status === 409);
});

test('TeamsPackage hub mode: hub/teams-app.yaml, the hub bot app id, the hub hostname in validDomains', async () => {
  const reads = [];
  const github = {
    headSha: async () => 'a'.repeat(40),
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    getFile: async (repo, path) =>
      (
        // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
        reads.push(path),
        {
          text: 'version: 1.0.0\nname:\n  short: Axle hub\ndescription:\n  short: The Axle hub team.\n  full: Hub personas on Teams.\n',
        }
      ),
  };
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  const gcp = { accessSecretValue: async (name) => (reads.push(name), APP_ID) };
  const tp = new TeamsPackage({
    github,
    gcp,
    audit: new FakeAudit(),
    fleet: { repo: 'org/fleet' },
    hub: { slug: 'hub', hostname: 'hub.example.com' },
  });
  const out = await tp.build('hub');
  assert.deepEqual(reads, [HUB_FLEET_PATH, HUB_APP_ID_SECRET, 'hub/values.yaml']);
  assert.equal(out.filename, 'hub-teams-1.0.0.zip');
  assert.equal(out.botId, APP_ID);
  const zip = Buffer.from(out.zipBase64, 'base64');
  // First local entry is manifest.json (deflated).
  const nlen = zip.readUInt16LE(26);
  const start = 30 + nlen + zip.readUInt16LE(28);
  const manifest = JSON.parse(
    inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(18))).toString('utf8'),
  );
  assert.equal(manifest.bots[0].botId, APP_ID);
  assert.deepEqual(manifest.validDomains, ['token.botframework.com', 'hub.example.com']);
  reads.length = 0;
  await tp.build('acme', { meta: true });
  assert.deepEqual(reads, [
    'spokes/acme/teams-app.yaml',
    'tenant--acme--TENANT_MSTEAMS_APP_ID',
    'spokes/acme/values.yaml',
  ]);
});
