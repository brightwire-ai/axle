// Hub Mattermost mention router: token check, dedupe, loop protection, rate limit,
// persona run-turn, and HMAC-signed harness delivery. The webhook token and the
// signing secret never appear in the audit or the outbound body.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import {
  channelSelector,
  createMentionHook,
  createWebhookDeliveryLane,
  MENTION_SCHEMA,
  matchMentionRule,
  mentionSignature,
  normalizeMentionEvent,
  parseMentionRouterConfig,
  parseMentionRules,
  verifyMentionSignature,
  WORK_SCHEMA,
  webhookTokenMatches,
} from '../src/mention-router.js';
import { FakeAudit } from './fakes.js';

const TOKEN = 'w'.repeat(32);
const TOKEN_B = 'x'.repeat(32);
const SIGNING = 's'.repeat(40);
const BOT = 'b'.repeat(24);
const POST = 'p'.repeat(26);
const ROOT = 'r'.repeat(26);
const CHAN = 'c'.repeat(26);
const USER = 'u'.repeat(26);
const BASE_ENV = {
  HUB_TOKEN: 'h'.repeat(40),
  DB_HOST: 'db.example.test',
  DB_PASSWORD: 'pw',
};

const RULES = [
  {
    name: 'drop-noise',
    channel: 'hub-ops',
    mention: 'noisy-bot',
    authors: ['casey', 'carlos'],
    route: { type: 'ignore' },
  },
  {
    name: 'hub-admin-assistant',
    channel: 'hub-ops',
    mention: 'hub-admin-assistant',
    authors: ['casey', 'carlos'],
    route: { type: 'webhook', url: 'https://hooks.example.test/grok' },
  },
  {
    name: 'carlos-admin',
    channel: 'hub-ops',
    mention: 'carlos-admin',
    authors: ['casey', 'carlos'],
    route: { type: 'persona', persona: 'main', slug: 'hub' },
  },
];

function config(over = {}) {
  return {
    enabled: true,
    tokens: [TOKEN],
    signingSecret: SIGNING,
    rules: RULES,
    ignoreUsernames: ['hub-admin-assistant', 'carlos-admin'],
    replayWindowSeconds: 600,
    perAuthorPerMinute: 6,
    perChannelPerMinute: 30,
    ...over,
  };
}

function mmBody(over = {}) {
  return {
    token: TOKEN,
    team_id: 'team0000000000000000000001',
    channel_id: CHAN,
    channel_name: 'hub-ops',
    user_id: USER,
    user_name: 'casey',
    post_id: POST,
    text: 'hey @hub-admin-assistant can you look',
    timestamp: 1_700_000_000_000,
    ...over,
  };
}

function setup({
  posts = {},
  users = {},
  wakes = [],
  harnessStatus = 200,
  cfg = config(),
  queue = null,
  fetchImpl: fetchOverride = null,
} = {}) {
  const audit = new FakeAudit();
  const harness = [];
  const wakesSeen = [];
  const fetchImpl = async (url, init = {}) => {
    const path = String(url);
    if (path.includes('hooks.example.test')) {
      harness.push({ url, headers: init.headers, body: init.body });
      return {
        ok: harnessStatus >= 200 && harnessStatus < 300,
        status: harnessStatus,
        text: async () => '',
      };
    }
    if (path.endsWith('/users/me')) return json(200, { id: BOT, username: 'axle-control' });
    const post = /\/posts\/([^/?]+)/.exec(path);
    if (post && init.method === 'GET') {
      const id = post[1];
      return json(200, posts[id] || { id, root_id: '', message: '', props: {} });
    }
    const user = /\/users\/([^/?]+)/.exec(path);
    if (user && init.method === 'GET') {
      const id = user[1];
      return json(200, users[id] || { id, username: 'casey', is_bot: false });
    }
    return json(500, { message: 'unexpected' });
  };
  const hook = createMentionHook({
    config: cfg,
    audit,
    queue,
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    fetchImpl: fetchOverride || fetchImpl,
    wakePersona: async (input) => {
      wakesSeen.push(input);
      if (wakes.fail) throw new Error('gateway down');
      return { conversationId: 'conv-1', directiveId: 'dir-1', model: 'agent' };
    },
    now: () => 1_700_000_000_000,
  });
  return { hook, audit, harness, wakesSeen };
}

function json(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test('config refuses a short token, a webhook rule without a signing secret, and a non-hub persona', () => {
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_ENABLED: 'true',
        MENTION_ROUTER_WEBHOOK_TOKEN: 'short',
      }),
    /at least 16/,
  );
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_ENABLED: 'true',
        MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
        MENTION_ROUTER_RULES: JSON.stringify([
          {
            name: 'g',
            mention: 'hub-admin-assistant',
            route: { type: 'webhook', url: 'https://hooks.example.test/g' },
          },
        ]),
      }),
    /SIGNING_SECRET/,
  );
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_ENABLED: 'true',
        MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
        MENTION_ROUTER_RULES: JSON.stringify([
          {
            name: 'p',
            mention: 'carlos-admin',
            route: { type: 'persona', persona: 'main', slug: 'spoke-a' },
          },
        ]),
      }),
    /hub/,
  );
  assert.equal(parseMentionRouterConfig({}).enabled, false);
  const on = loadConfig({
    ...BASE_ENV,
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: `${TOKEN}\n${TOKEN_B}`,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    MENTION_ROUTER_RULES: JSON.stringify(RULES),
    MENTION_ROUTER_IGNORE_USERNAMES: 'hub-admin-assistant,carlos-admin',
  });
  assert.equal(on.mentionRouter.enabled, true);
  assert.equal(on.mentionRouter.listener, true);
  assert.equal(
    loadConfig({
      ...BASE_ENV,
      MENTION_ROUTER_ENABLED: 'true',
      MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
      MENTION_ROUTER_LISTENER: 'false',
    }).mentionRouter.listener,
    false,
  );
  assert.equal(on.mentionRouter.tokens.length, 2);
  assert.equal(on.mentionRouter.rules[1].route.type, 'webhook');
  assert.throws(
    () =>
      loadConfig({
        ...BASE_ENV,
        MENTION_ROUTER_ENABLED: 'true',
        MENTION_ROUTER_WEBHOOK_TOKEN: 'short',
      }),
    ConfigError,
  );
});

test('token compare checks every configured token and does not treat a prefix as a match', () => {
  assert.equal(webhookTokenMatches(TOKEN, [TOKEN_B, TOKEN]), true);
  assert.equal(webhookTokenMatches(TOKEN.slice(0, 16), [TOKEN]), false);
  assert.equal(webhookTokenMatches('', [TOKEN]), false);
});

test('a bad token is 401 and writes no audit; a disabled router is 503', async () => {
  const { hook, audit } = setup();
  await assert.rejects(
    hook({ body: mmBody({ token: 'nope'.repeat(8) }) }),
    (err) => err.status === 401,
  );
  await assert.rejects(hook({ body: mmBody({ token: undefined }) }), (err) => err.status === 401);
  assert.equal(audit.events.length, 0);
  const off = createMentionHook({ config: config({ enabled: false, tokens: [] }), audit });
  await assert.rejects(off({ body: mmBody() }), (err) => err.status === 503);
});

test('a mid-sentence mention is signed and delivered; the token and the message stay out of the audit', async () => {
  const { hook, audit, harness } = setup();
  const out = await hook({ body: mmBody() });
  assert.equal(out.status, 202);
  assert.equal(out.body.outcome, 'routed');
  assert.equal(out.body.route, 'webhook');
  assert.equal(harness.length, 1);
  const raw = harness[0].body;
  const payload = JSON.parse(raw);
  assert.equal(payload.schema, MENTION_SCHEMA);
  assert.equal(payload.mention, 'hub-admin-assistant');
  assert.equal(payload.rootId, POST);
  assert.equal(payload.rootResolved, true);
  assert.equal(payload.text.includes('@hub-admin-assistant'), true);
  assert.equal(JSON.stringify(payload).includes(TOKEN), false);
  assert.equal(JSON.stringify(payload).includes(SIGNING), false);
  const ts = harness[0].headers['x-axle-timestamp'];
  const sig = harness[0].headers['x-axle-signature'];
  assert.equal(
    verifyMentionSignature({
      secret: SIGNING,
      timestamp: ts,
      rawBody: raw,
      signature: sig,
      now: () => 1_700_000_000_000,
    }),
    true,
  );
  assert.equal(sig, mentionSignature({ secret: SIGNING, timestamp: ts, rawBody: raw }));
  assert.equal(
    verifyMentionSignature({
      secret: 'other-secret-value-xx',
      timestamp: ts,
      rawBody: raw,
      signature: sig,
      now: () => 1_700_000_000_000,
    }),
    false,
  );
  assert.equal(
    verifyMentionSignature({
      secret: SIGNING,
      timestamp: ts,
      rawBody: raw,
      signature: sig,
      now: () => 1_700_000_000_000 + 301_000,
    }),
    false,
  );
  const dumped = JSON.stringify(audit.events);
  assert.equal(dumped.includes(TOKEN), false);
  assert.equal(dumped.includes(SIGNING), false);
  assert.equal(dumped.includes('can you look'), false);
  assert.equal(
    audit.events.some(
      (e) => e.event === 'mention.received' && e.data.outcome === 'routed' && e.data.textBytes > 0,
    ),
    true,
  );
  assert.equal(
    audit.events.some((e) => e.event === 'mention.routed' && e.data.deliveryId),
    true,
  );
});

test('the same post id is not delivered twice', async () => {
  const { hook, audit, harness } = setup();
  await hook({ body: mmBody() });
  const again = await hook({ body: mmBody() });
  assert.equal(again.body.outcome, 'duplicate');
  assert.equal(harness.length, 1);
  assert.equal(audit.events.filter((e) => e.event === 'mention.routed').length, 1);
  assert.equal(audit.events.filter((e) => e.data.outcome === 'duplicate').length, 1);
});

test('bot authors, the router bot, from_bot posts, and the ignore route do not dispatch', async () => {
  // With no assistant account configured, an ignore-list author is still a loop.
  const bot = setup({
    users: { [USER]: { id: USER, username: 'hub-admin-assistant', is_bot: false } },
    cfg: config({ assistantUsernames: [] }),
  });
  const looped = await bot.hook({
    body: mmBody({ user_name: 'hub-admin-assistant', text: '@carlos-admin ping' }),
  });
  assert.equal(looped.body.outcome, 'loop');
  assert.equal(bot.harness.length, 0);

  const self = setup();
  const own = await self.hook({
    body: mmBody({ user_id: BOT, user_name: 'axle-control', text: '@hub-admin-assistant' }),
  });
  assert.equal(own.body.outcome, 'loop');

  const flagged = setup({
    posts: { [POST]: { id: POST, root_id: '', props: { from_bot: 'true' } } },
  });
  const fromBot = await flagged.hook({ body: mmBody({ user_name: 'some-integration' }) });
  assert.equal(fromBot.body.outcome, 'loop');

  // Heartbeat posts set from_axle, which is not a from_bot flag. The control-api
  // account is still a loop, even when the rule allows every author and the
  // account is not marked a bot. That is what keeps the channel tag from
  // becoming a second assistant wake.
  const heartbeat = setup({
    cfg: config({
      rules: RULES.map((rule) =>
        rule.name === 'hub-admin-assistant' ? { ...rule, authors: [] } : rule,
      ),
    }),
    posts: { [POST]: { id: POST, root_id: '', props: { from_axle: true, agent_heartbeat: true } } },
    users: { [BOT]: { id: BOT, username: 'axle-control', is_bot: false } },
  });
  const alert = await heartbeat.hook({
    body: mmBody({
      user_id: BOT,
      user_name: 'axle-control',
      text: '**Agent heartbeat failed**\ntenant: hub\n@casey @hub-admin-assistant',
    }),
  });
  assert.equal(alert.body.outcome, 'loop');
  assert.equal(heartbeat.harness.length, 0);
  assert.equal(heartbeat.wakesSeen.length, 0);

  const drop = setup();
  const ignored = await drop.hook({
    body: mmBody({ post_id: 'i'.repeat(26), text: '@noisy-bot stop' }),
  });
  assert.equal(ignored.body.outcome, 'ignore');
  assert.equal(drop.harness.length, 0);
  assert.equal(drop.wakesSeen.length, 0);
});

test('author allowlist and channel misses do not route; a thread reply uses the root id', async () => {
  const sam = 'm'.repeat(26);
  const { hook, harness, wakesSeen } = setup({
    posts: { [POST]: { id: POST, root_id: ROOT, props: {} } },
    users: { [sam]: { id: sam, username: 'sam', is_bot: false } },
  });
  const stranger = await hook({
    body: mmBody({ user_id: sam, user_name: 'sam', post_id: 's'.repeat(26) }),
  });
  assert.equal(stranger.body.outcome, 'nomatch');
  const other = await hook({
    body: mmBody({ channel_name: 'town-square', post_id: 't'.repeat(26) }),
  });
  assert.equal(other.body.outcome, 'nomatch');
  const threaded = await hook({ body: mmBody({ text: 'follow up @carlos-admin', post_id: POST }) });
  assert.equal(threaded.body.outcome, 'routed');
  assert.equal(threaded.body.route, 'persona');
  assert.equal(harness.length, 0);
  assert.equal(wakesSeen.length, 1);
  assert.equal(wakesSeen[0].persona, 'main');
  assert.equal(wakesSeen[0].slug, 'hub');
  assert.equal(wakesSeen[0].threadId, ROOT);
  assert.equal(wakesSeen[0].channelId, CHAN);
  assert.equal(JSON.stringify(wakesSeen[0]).includes(TOKEN), false);
});

test('a persona route whose thread root cannot be read is audited and not woken', async () => {
  const audit = new FakeAudit();
  const wakesSeen = [];
  const fetchFail = createMentionHook({
    config: config(),
    audit,
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/users/me'))
        return json(200, { id: BOT, username: 'axle-control' });
      return json(500, { message: 'down' });
    },
    wakePersona: async (input) => {
      wakesSeen.push(input);
      return { conversationId: 'c' };
    },
    now: () => 1_700_000_000_000,
  });
  const out = await fetchFail({
    body: mmBody({ text: '@carlos-admin please', post_id: 'q'.repeat(26) }),
  });
  assert.equal(out.body.outcome, 'dispatch_failed');
  assert.equal(wakesSeen.length, 0);
  assert.equal(
    audit.events.some((e) => e.event === 'mention.dispatch_failed'),
    true,
  );
});

test('rate limit stops a burst without calling the harness', async () => {
  const { hook, harness } = setup({ cfg: config({ perAuthorPerMinute: 1 }) });
  const first = await hook({ body: mmBody({ post_id: 'a'.repeat(26) }) });
  const second = await hook({ body: mmBody({ post_id: 'd'.repeat(26) }) });
  assert.equal(first.body.outcome, 'routed');
  assert.equal(second.body.outcome, 'rate_limited');
  assert.equal(harness.length, 1);
});

test('a harness 502 is audited and does not echo the signing secret', async () => {
  const { hook, audit } = setup({ harnessStatus: 502 });
  const out = await hook({ body: mmBody() });
  assert.equal(out.body.outcome, 'dispatch_failed');
  const failed = audit.events.find((e) => e.event === 'mention.dispatch_failed');
  assert.match(failed.data.error, /502/);
  assert.equal(JSON.stringify(failed).includes(SIGNING), false);
  assert.equal(JSON.stringify(failed).includes(TOKEN), false);
});

test('an omitted channel or * matches every channel, and a bad channel is refused', () => {
  assert.equal(channelSelector(undefined), '');
  assert.equal(channelSelector(''), '');
  assert.equal(channelSelector('*'), '');
  assert.equal(channelSelector(' @Hub-Ops '), 'hub-ops');
  const rules = parseMentionRules(
    JSON.stringify([
      {
        name: 'all',
        mention: 'hub-admin-assistant',
        authors: ['casey', 'carlos'],
        route: { type: 'ignore' },
      },
      {
        name: 'star',
        channel: '*',
        mention: 'hub-admin-assistant',
        authors: ['casey'],
        route: { type: 'ignore' },
      },
    ]),
  );
  assert.equal(rules[0].channel, '');
  assert.equal(rules[1].channel, '');
  const base = { userName: 'casey', channelId: CHAN, text: '@hub-admin-assistant in here' };
  assert.equal(matchMentionRule(rules, { ...base, channelName: 'your-org-ops' }).name, 'all');
  assert.equal(matchMentionRule([rules[1]], { ...base, channelName: 'town-square' }).name, 'star');
  assert.equal(
    matchMentionRule(rules, { ...base, channelName: 'your-org-ops', text: 'no mention' }),
    null,
  );
  assert.equal(matchMentionRule(RULES, { ...base, channelName: 'your-org-ops' }), null);
  assert.throws(
    () =>
      parseMentionRules(
        JSON.stringify([
          {
            name: 'bad',
            channel: 'not a channel',
            mention: 'hub-admin-assistant',
            route: { type: 'ignore' },
          },
        ]),
      ),
    /bad username/,
  );
});

test('first matching rule wins, and a mention inside another username does not', () => {
  const event = {
    userName: 'casey',
    channelName: 'hub-ops',
    channelId: CHAN,
    text: 'see @casey-bot and @hub-admin-assistant',
  };
  assert.equal(matchMentionRule(RULES, event).name, 'hub-admin-assistant');
  assert.equal(matchMentionRule(RULES, { ...event, text: 'mail casey@example.test' }), null);
  const bad = normalizeMentionEvent({
    post_id: 'short',
    channel_id: CHAN,
    user_id: USER,
    user_name: 'casey',
  });
  assert.equal(bad.error, 'post_id is missing');
});

test('the harness guide is on the docs_read list', () => {
  const readme = readFileSync(
    new URL('../../../docs/skills/hub-admin/README.md', import.meta.url),
    'utf8',
  );
  const guide = readFileSync(
    new URL('../../../docs/guides/mattermost-mention-events.md', import.meta.url),
    'utf8',
  );
  assert.match(readme, /docs\/guides\/mattermost-mention-events\.md/);
  assert.match(guide, /axle\.mention\.v1/);
  assert.match(guide, /mattermost_reply/);
  assert.match(guide, /sequenceDiagram/);
  assert.match(guide, /Webhook harness/);
  assert.match(guide, /Pull harness/);
  assert.match(guide, /mention_queue_list/);
  assert.match(guide, /mention_queue_ack/);
  assert.equal(guide.includes(TOKEN), false);
});

const AUTH = `Bearer ${'a'.repeat(24)}`;

function fanoutConfig() {
  return config({
    rules: [
      {
        name: 'hub-admin-assistant',
        channel: 'hub-ops',
        mention: 'hub-admin-assistant',
        authors: ['casey', 'carlos'],
        routes: [
          { type: 'queue' },
          {
            type: 'webhook',
            url: 'https://hooks.example.test/grok',
            authHeader: { name: 'Authorization', value: AUTH },
          },
        ],
      },
    ],
  });
}

test('a rule fans out to the queue and a webhook, and the auth header is not audited', async () => {
  const queue = new MemoryMentionQueue();
  const { hook, audit, harness } = setup({ cfg: fanoutConfig(), queue });
  const out = await hook({ body: mmBody() });
  assert.equal(out.body.outcome, 'routed');
  assert.equal(out.body.route, 'queue,webhook');
  assert.equal(harness.length, 1);
  assert.equal(harness[0].headers.Authorization, AUTH);
  assert.equal(harness[0].headers['x-axle-signature'].startsWith('sha256='), true);
  const pending = await queue.listPending({});
  assert.equal(pending.length, 0);
  const stored = queue.rows.get(POST);
  assert.equal(stored.status, 'handled');
  assert.equal(stored.webhookState, 'delivered');
  assert.equal(stored.ackedBy, 'webhook');
  const dumped = JSON.stringify(audit.events);
  assert.equal(dumped.includes(AUTH), false);
  assert.equal(dumped.includes('can you look'), false);
  assert.equal(dumped.includes(TOKEN), false);
});

test('a webhook miss stays claimable, and a later ack wins over a retried delivery', async () => {
  const queue = new MemoryMentionQueue();
  const missed = setup({ cfg: fanoutConfig(), queue, harnessStatus: 502 });
  const out = await missed.hook({ body: mmBody() });
  assert.equal(out.body.outcome, 'routed');
  assert.equal(out.body.partial, true);
  const pending = await queue.listPending({});
  assert.equal(pending.length, 1);
  assert.equal(pending[0].postId, POST);
  assert.equal(pending[0].rootId, POST);
  assert.equal(pending[0].channelName, 'hub-ops');
  assert.equal(pending[0].author, 'casey');
  assert.equal(pending[0].text.includes('@hub-admin-assistant'), true);
  assert.equal(pending[0].webhookState, 'missed');
  const claimed = await queue.ack({
    postId: POST,
    action: 'ack',
    actor: 'human:casey via claude-code',
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.status, 'acked');
  const again = await queue.ack({
    postId: POST,
    action: 'ack',
    actor: 'hub-agent:hub-admin-assistant',
  });
  assert.equal(again.ok, false);
  assert.equal(again.conflict, true);
  await queue.markWebhook(POST, 'delivered');
  assert.equal(queue.rows.get(POST).status, 'acked');
  assert.equal(queue.rows.get(POST).ackedBy, 'human:casey via claude-code');
  assert.equal((await queue.listPending({})).length, 0);
});

test('an auth header value in the rule JSON is refused; valueEnv is sent and not stored in the rule text', () => {
  const rules = JSON.stringify([
    {
      name: 'g',
      mention: 'hub-admin-assistant',
      route: {
        type: 'webhook',
        url: 'https://hooks.example.test/g',
        authHeader: { name: 'Authorization', value: AUTH },
      },
    },
  ]);
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_ENABLED: 'true',
        MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
        MENTION_ROUTER_SIGNING_SECRET: SIGNING,
        MENTION_ROUTER_RULES: rules,
      }),
    /valueEnv/,
  );
  const parsed = parseMentionRouterConfig({
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    MENTION_ROUTER_RULES: JSON.stringify([
      {
        name: 'g',
        mention: 'hub-admin-assistant',
        routes: [
          { type: 'queue' },
          {
            type: 'webhook',
            urlEnv: 'MENTION_URL',
            authHeader: { name: 'Authorization', valueEnv: 'MENTION_AUTH' },
          },
        ],
      },
    ]),
    MENTION_URL: 'https://hooks.example.test/grok',
    MENTION_AUTH: AUTH,
  });
  assert.equal(parsed.rules[0].routes[1].url, 'https://hooks.example.test/grok');
  assert.equal(parsed.rules[0].routes[1].authHeader.value, AUTH);
  assert.equal(parsed.rules[0].route, undefined);
  assert.equal(JSON.stringify([{ urlEnv: 'MENTION_URL' }]).includes(AUTH), false);
  assert.deepEqual(
    parsed.queue.callers.map((caller) => (caller.kind === 'human' ? caller.role : caller.persona)),
    ['hub-admin', 'hub-admin-assistant'],
  );
  const withClient = parseMentionRouterConfig({
    MENTION_ROUTER_QUEUE_CALLERS: JSON.stringify([
      { kind: 'human', role: 'hub-admin', scopes: ['mentions:read'] },
      {
        kind: 'service-account',
        clientId: 'axle-responder-claude-code',
        scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
      },
    ]),
  });
  assert.deepEqual(withClient.queue.callers[1], {
    kind: 'service-account',
    clientId: 'axle-responder-claude-code',
    scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
  });
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_QUEUE_CALLERS: JSON.stringify([
          {
            kind: 'service-account',
            clientId: 'axle-responder-claude-code',
            role: 'hub-admin',
            scopes: ['mentions:wait'],
          },
        ]),
      }),
    /clientId, not role/,
  );
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_QUEUE_CALLERS: JSON.stringify([
          { kind: 'service-account', scopes: ['mentions:wait'] },
        ]),
      }),
    /clientId/,
  );
});

const WORK_URL = 'https://hooks.example.test/work';
const MENTION_URL = 'https://hooks.example.test/mentions';
const WORK_SECRET = 'k'.repeat(24);

function workRules({ workUrl = WORK_URL, workUrlEnv = '', workSecretEnv = '' } = {}) {
  const responder = {
    name: 'grok-bot',
    route: 'webhook',
    priority: 1,
    url: MENTION_URL,
  };
  if (workUrl) responder.workUrl = workUrl;
  if (workUrlEnv) responder.workUrlEnv = workUrlEnv;
  if (workSecretEnv) responder.workSecretEnv = workSecretEnv;
  return JSON.stringify([
    {
      name: 'hub-admin-assistant',
      channel: 'hub-ops',
      mention: 'hub-admin-assistant',
      authors: ['casey'],
      responders: [responder, { name: 'claude-code', route: 'queue', priority: 2, after: '120s' }],
    },
  ]);
}

function routerEnv(extra = {}) {
  return {
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    ...extra,
  };
}

test('work webhook config is optional and falls back to the primary url', () => {
  const withUrl = parseMentionRouterConfig(routerEnv({ MENTION_ROUTER_RULES: workRules() }));
  assert.equal(withUrl.rules[0].responders[0].route.url, MENTION_URL);
  assert.equal(withUrl.rules[0].responders[0].route.workUrl, WORK_URL);
  const fromEnv = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: workRules({
        workUrl: '',
        workUrlEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL',
        workSecretEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET',
      }),
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL: WORK_URL,
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET: WORK_SECRET,
    }),
  );
  assert.equal(fromEnv.rules[0].responders[0].route.workUrl, WORK_URL);
  assert.equal(fromEnv.rules[0].responders[0].route.workSecret, WORK_SECRET);
  const conventional = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: workRules({ workUrl: '' }),
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL: WORK_URL,
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET: WORK_SECRET,
    }),
  );
  assert.equal(conventional.rules[0].responders[0].route.workUrl, WORK_URL);
  assert.equal(conventional.rules[0].responders[0].route.workSecret, WORK_SECRET);
  const omitted = parseMentionRouterConfig(
    routerEnv({ MENTION_ROUTER_RULES: workRules({ workUrl: '' }) }),
  );
  assert.equal(omitted.rules[0].responders[0].route.workUrl, undefined);
  assert.throws(
    () =>
      parseMentionRouterConfig(
        routerEnv({
          MENTION_ROUTER_RULES: workRules({ workUrl: 'http://hooks.example.test/work' }),
        }),
      ),
    /work webhook url/,
  );
  assert.throws(
    () =>
      parseMentionRouterConfig(
        routerEnv({
          MENTION_ROUTER_RULES: JSON.stringify([
            {
              name: 'hub-admin-assistant',
              mention: 'hub-admin-assistant',
              responders: [
                {
                  name: 'grok-bot',
                  route: 'webhook',
                  priority: 1,
                  url: MENTION_URL,
                  workUrl: WORK_URL,
                  workSecret: WORK_SECRET,
                },
              ],
            },
          ]),
        }),
      ),
    /work secret must come from/,
  );
});

test('work events use workAuthHeader and a pasted Authorization prefix is stripped', async () => {
  const mentionToken = `Bearer ${'m'.repeat(24)}`;
  const workToken = `Bearer ${'w'.repeat(24)}`;
  const pasted = `Authorization: ${workToken}`;
  const rules = JSON.stringify([
    {
      name: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      authors: ['casey'],
      responders: [
        {
          name: 'grok-bot',
          route: 'webhook',
          priority: 1,
          url: MENTION_URL,
          authHeader: {
            name: 'Authorization',
            valueEnv: 'MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION',
          },
          workUrl: WORK_URL,
          workAuthHeader: {
            name: 'Authorization',
            valueEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION',
          },
        },
      ],
    },
  ]);
  const parsed = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: rules,
      MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION: `authorization: ${mentionToken}`,
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION: pasted,
    }),
  );
  const route = parsed.rules[0].responders[0].route;
  assert.equal(route.authHeader.value, mentionToken);
  assert.equal(route.workAuthHeader.name, 'Authorization');
  assert.equal(route.workAuthHeader.value, workToken);
  const conventional = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: workRules(),
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION: workToken,
    }),
  );
  assert.equal(conventional.rules[0].responders[0].route.workAuthHeader.value, workToken);
  assert.equal(conventional.rules[0].responders[0].route.workAuthHeader.name, 'Authorization');
  assert.throws(
    () =>
      parseMentionRouterConfig(
        routerEnv({
          MENTION_ROUTER_RULES: JSON.stringify([
            {
              name: 'hub-admin-assistant',
              mention: 'hub-admin-assistant',
              responders: [
                {
                  name: 'grok-bot',
                  route: 'webhook',
                  priority: 1,
                  url: MENTION_URL,
                  workUrl: WORK_URL,
                  workAuthHeader: { value: workToken },
                },
              ],
            },
          ]),
        }),
      ),
    /valueEnv/,
  );
  assert.throws(
    () =>
      parseMentionRouterConfig(
        routerEnv({
          MENTION_ROUTER_RULES: JSON.stringify([
            {
              name: 'hub-admin-assistant',
              mention: 'hub-admin-assistant',
              responders: [
                {
                  name: 'grok-bot',
                  route: 'webhook',
                  priority: 1,
                  url: MENTION_URL,
                  workAuthHeader: {
                    valueEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION',
                  },
                },
              ],
            },
          ]),
          MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION: workToken,
        }),
      ),
    /requires a work webhook url/,
  );

  const t = 1_700_000_200_000;
  const calls = [];
  const store = new MemoryMentionQueue({ now: () => t });
  await store.enqueue({
    id: 'work-auth',
    postId: 'routine:unblock-pass:slot',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'routine:unblock-pass:slot',
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    mode: 'responders',
    kind: 'routine',
    routine: 'unblock-pass',
    runId: 'run-1',
    slot: 'slot',
  });
  await store.enqueue({
    id: 'mention-auth',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: CHAN,
    channelName: 'hub-ops',
    userId: USER,
    userName: 'casey',
    text: '@hub-admin-assistant hello',
    mode: 'responders',
  });
  const hook = createMentionHook({
    config: parsed,
    audit: new FakeAudit(),
    queue: store,
    fetchImpl: async (url, init = {}) => {
      calls.push({
        url: String(url),
        authorization: init.headers.Authorization,
        schema: JSON.parse(init.body).schema,
      });
      return { ok: true, status: 202, text: async () => '' };
    },
    now: () => t,
  });
  await hook.sweep();
  const mention = calls.find((call) => call.schema === MENTION_SCHEMA);
  const work = calls.find((call) => call.schema === WORK_SCHEMA);
  assert.equal(mention.url, MENTION_URL);
  assert.equal(mention.authorization, mentionToken);
  assert.equal(work.url, WORK_URL);
  assert.equal(work.authorization, workToken);

  const shared = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: JSON.stringify([
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          authors: ['casey'],
          responders: [
            {
              name: 'grok-bot',
              route: 'webhook',
              priority: 1,
              url: MENTION_URL,
              workUrl: WORK_URL,
              authHeader: {
                name: 'Authorization',
                valueEnv: 'MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION',
              },
            },
          ],
        },
      ]),
      MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION: mentionToken,
    }),
  );
  assert.equal(shared.rules[0].responders[0].route.workAuthHeader, undefined);
  const sharedCalls = [];
  const sharedStore = new MemoryMentionQueue({ now: () => t });
  await sharedStore.enqueue({
    id: 'work-shared',
    postId: 'routine:unblock-pass:shared',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'routine:unblock-pass:shared',
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    mode: 'responders',
    kind: 'routine',
    routine: 'unblock-pass',
    runId: 'run-2',
    slot: 'shared',
  });
  const sharedHook = createMentionHook({
    config: shared,
    audit: new FakeAudit(),
    queue: sharedStore,
    fetchImpl: async (url, init = {}) => {
      sharedCalls.push({ url: String(url), authorization: init.headers.Authorization });
      return { ok: true, status: 202, text: async () => '' };
    },
    now: () => t,
  });
  await sharedHook.sweep();
  assert.equal(sharedCalls[0].url, WORK_URL);
  assert.equal(sharedCalls[0].authorization, mentionToken);
});

test('mentions stay on the primary webhook and work events use the work webhook, mentions first', async () => {
  const parsed = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: workRules({
        workUrl: '',
        workUrlEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL',
        workSecretEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET',
      }),
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL: WORK_URL,
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET: WORK_SECRET,
    }),
  );
  let t = 1_700_000_000_000;
  const store = new MemoryMentionQueue({ now: () => t });
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    return { ok: true, status: 202, text: async () => '' };
  };
  const hook = createMentionHook({
    config: parsed,
    audit: new FakeAudit(),
    queue: store,
    fetchImpl,
    now: () => t,
  });
  t = 1_700_000_000_000;
  await store.enqueue({
    id: 'work-1',
    postId: 'routine:unblock-pass:2026-11-06T14:00:00.000Z',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'routine:unblock-pass:2026-11-06T14:00:00.000Z',
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    mode: 'responders',
    kind: 'routine',
    routine: 'unblock-pass',
    runId: 'run-1',
    slot: '2026-11-06T14:00:00.000Z',
  });
  t = 1_700_000_100_000;
  await store.enqueue({
    id: 'mention-1',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: CHAN,
    channelName: 'hub-ops',
    userId: USER,
    userName: 'casey',
    text: '@hub-admin-assistant hello',
    createdAt: new Date(t).toISOString(),
    mode: 'responders',
  });
  await hook.sweep();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, MENTION_URL);
  assert.equal(calls[0].body.schema, MENTION_SCHEMA);
  assert.equal(calls[1].url, WORK_URL);
  assert.equal(calls[1].body.schema, WORK_SCHEMA);
  assert.equal(calls[1].body.kind, 'routine');
  const workRaw = JSON.stringify(calls[1].body);
  assert.equal(
    verifyMentionSignature({
      secret: WORK_SECRET,
      timestamp: calls[1].headers['x-axle-timestamp'],
      rawBody: workRaw,
      signature: calls[1].headers['x-axle-signature'],
      now: () => t,
    }),
    true,
  );
  assert.equal(
    verifyMentionSignature({
      secret: SIGNING,
      timestamp: calls[1].headers['x-axle-timestamp'],
      rawBody: workRaw,
      signature: calls[1].headers['x-axle-signature'],
      now: () => t,
    }),
    false,
  );

  const fallbackCalls = [];
  const fallback = parseMentionRouterConfig(
    routerEnv({ MENTION_ROUTER_RULES: workRules({ workUrl: '' }) }),
  );
  const fallbackStore = new MemoryMentionQueue({ now: () => t });
  await fallbackStore.enqueue({
    id: 'work-2',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    postId: 'event:' + 'a'.repeat(24),
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    rootId: 'event:' + 'a'.repeat(24),
    channelId: 'planka',
    userId: 'control-api',
    userName: 'card-watchdog',
    text: '',
    mode: 'responders',
    kind: 'event',
    caps: { event: 'card.stall', cardId: '1', rule: 'CODER_FAILED' },
  });
  const fallbackHook = createMentionHook({
    config: fallback,
    audit: new FakeAudit(),
    queue: fallbackStore,
    fetchImpl: async (url, init = {}) => {
      fallbackCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 202, text: async () => '' };
    },
    now: () => t,
  });
  await fallbackHook.sweep();
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].url, MENTION_URL);
  assert.equal(fallbackCalls[0].body.schema, WORK_SCHEMA);

  const live = [];
  const liveHook = createMentionHook({
    config: parsed,
    audit: new FakeAudit(),
    queue: new MemoryMentionQueue({ now: () => t }),
    fetchImpl: async (url, init = {}) => {
      live.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 202, text: async () => '' };
    },
    now: () => t,
  });
  await liveHook({
    body: {
      token: TOKEN,
      channel_id: CHAN,
      channel_name: 'hub-ops',
      user_id: USER,
      user_name: 'casey',
      post_id: 'q'.repeat(26),
      text: '@hub-admin-assistant now',
      timestamp: t,
    },
  });
  assert.equal(live.length, 1);
  assert.equal(live[0].url, MENTION_URL);
  assert.equal(live[0].body.schema, MENTION_SCHEMA);
});

test('queued mention deliveries run before work retries that have not started', async () => {
  const lane = createWebhookDeliveryLane();
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const inflight = lane(1, async () => {
    order.push('work-inflight');
    await gate;
    order.push('work-inflight-done');
  });
  const mention = lane(0, async () => {
    order.push('mention');
  });
  const queued = lane(1, async () => {
    order.push('work-queued');
  });
  release();
  await Promise.all([inflight, mention, queued]);
  assert.deepEqual(order, ['work-inflight', 'work-inflight-done', 'mention', 'work-queued']);
});

test('a rule work webhook receives card.stall and unblock-pass; mentions stay on the primary url', async () => {
  const rules = JSON.stringify([
    {
      name: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      authors: ['casey'],
      workUrlEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL',
      workSecretEnv: 'MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET',
      responders: [
        { name: 'grok-bot', route: 'webhook', priority: 1, url: MENTION_URL },
        { name: 'claude-code', route: 'queue', priority: 2, after: '120s' },
      ],
      routes: [{ type: 'queue' }, { type: 'webhook', url: MENTION_URL }],
    },
  ]);
  const parsed = parseMentionRouterConfig(
    routerEnv({
      MENTION_ROUTER_RULES: rules,
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL: WORK_URL,
      MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET: WORK_SECRET,
    }),
  );
  assert.equal(parsed.rules[0].responders[0].route.workUrl, WORK_URL);
  assert.equal(parsed.rules[0].responders[0].route.url, MENTION_URL);
  assert.equal(parsed.rules[0].routes[1].workUrl, WORK_URL);
  const t = 1_700_000_300_000;
  const calls = [];
  const store = new MemoryMentionQueue({ now: () => t });
  await store.enqueue({
    id: 'stall-1',
    postId: `event:${'b'.repeat(24)}`,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'nbjfnpqbrprsjgwuy61httsifh',
    channelId: 'planka',
    userId: 'control-api',
    userName: 'card-watchdog',
    text: '',
    mode: 'responders',
    kind: 'event',
    caps: {
      event: 'card.stall',
      cardId: '9000000000000001147',
      rule: 'CODER_FAILED',
      origin: { rootId: 'nbjfnpqbrprsjgwuy61httsifh' },
    },
  });
  await store.enqueue({
    id: 'routine-1',
    postId: 'routine:unblock-pass:slot',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'routine:unblock-pass:slot',
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    mode: 'responders',
    kind: 'routine',
    routine: 'unblock-pass',
    runId: 'run-1',
    slot: 'slot',
  });
  await store.enqueue({
    id: 'mention-1',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: CHAN,
    channelName: 'hub-ops',
    userId: USER,
    userName: 'casey',
    text: '@hub-admin-assistant hello',
    mode: 'responders',
  });
  const hook = createMentionHook({
    config: parsed,
    audit: new FakeAudit(),
    queue: store,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 202, text: async () => '' };
    },
    now: () => t,
  });
  await hook.sweep();
  const mention = calls.find((call) => call.body.schema === MENTION_SCHEMA);
  const work = calls.filter((call) => call.body.schema === WORK_SCHEMA);
  assert.equal(mention.url, MENTION_URL);
  assert.equal(work.length, 2);
  assert.ok(work.every((call) => call.url === WORK_URL));
  const stall = work.find((call) => call.body.event === 'card.stall');
  assert.equal(stall.body.kind, 'event');
  assert.equal(stall.body.cardId, '9000000000000001147');
  assert.equal(stall.body.origin.rootId, 'nbjfnpqbrprsjgwuy61httsifh');
  assert.equal(work.find((call) => call.body.kind === 'routine').body.routine, 'unblock-pass');

  const fallbackCalls = [];
  const fallback = parseMentionRouterConfig(
    routerEnv({ MENTION_ROUTER_RULES: workRules({ workUrl: '' }) }),
  );
  const fallbackStore = new MemoryMentionQueue({ now: () => t });
  await fallbackStore.enqueue({
    id: 'stall-fallback',
    postId: `event:${'c'.repeat(24)}`,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: `event:${'c'.repeat(24)}`,
    channelId: 'planka',
    userId: 'control-api',
    userName: 'card-watchdog',
    text: '',
    mode: 'responders',
    kind: 'event',
    caps: { event: 'card.stall', cardId: '1', rule: 'HUMAN_HANDOFF' },
  });
  const fallbackHook = createMentionHook({
    config: fallback,
    audit: new FakeAudit(),
    queue: fallbackStore,
    fetchImpl: async (url, init = {}) => {
      fallbackCalls.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, status: 202, text: async () => '' };
    },
    now: () => t,
  });
  await fallbackHook.sweep();
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0].url, MENTION_URL);
  assert.equal(fallbackCalls[0].body.schema, WORK_SCHEMA);
  assert.equal(fallbackCalls[0].body.event, 'card.stall');
});
