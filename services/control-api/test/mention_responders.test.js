// Responder escalation: a lower-priority queue row stays hidden until the
// higher responder misses, is skipped, or lets `after` elapse without a claim.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { nextResponderAction } from '../src/mention-responders.js';
import { createMentionHook, parseMentionRouterConfig } from '../src/mention-router.js';
import { scopesForHumanRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const TOKEN = 'w'.repeat(32);
const SIGNING = 's'.repeat(40);
const POST = 'p'.repeat(26);
const CHAN = 'c'.repeat(26);
const USER = 'u'.repeat(26);
const RECEIVED = '2023-11-14T22:13:20.000Z';

const RESPONDERS = [
  {
    name: 'grok-bot',
    priority: 1,
    afterSeconds: 0,
    route: { type: 'webhook', url: 'https://hooks.example.test/grok' },
  },
  {
    name: 'claude-code',
    priority: 2,
    afterSeconds: 120,
    route: { type: 'queue' },
  },
];

function row(over = {}) {
  return {
    status: 'pending',
    mode: 'responders',
    receivedAt: RECEIVED,
    attempts: {},
    responder: null,
    ...over,
  };
}

test('the backup stays hidden until the claim window, and a miss skips it', () => {
  const rule = { responders: RESPONDERS };
  const t0 = Date.parse(RECEIVED);
  assert.equal(nextResponderAction(rule, row(), {}, t0).action, 'webhook');
  const delivered = row({ attempts: { 'grok-bot': 'delivered' } });
  assert.equal(nextResponderAction(rule, delivered, {}, t0).action, 'wait');
  assert.equal(nextResponderAction(rule, delivered, {}, t0 + 120_000).action, 'queue');
  assert.equal(
    nextResponderAction(rule, delivered, {}, t0 + 120_000).responder.name,
    'claude-code',
  );
  const missed = row({ attempts: { 'grok-bot': 'missed' } });
  assert.equal(nextResponderAction(rule, missed, {}, t0).responder.name, 'claude-code');
  const down = { 'grok-bot': { status: 'down', reportedAt: new Date(t0).toISOString() } };
  assert.equal(nextResponderAction(rule, row(), down, t0).responder.name, 'claude-code');
  assert.equal(
    nextResponderAction(rule, row({ status: 'acked', responder: 'grok-bot' }), {}, t0 + 120_000)
      .action,
    'none',
  );
  const waking = row({
    status: 'waking',
    responder: 'claude-code',
    wakingUntil: new Date(t0).toISOString(),
  });
  assert.equal(nextResponderAction(rule, waking, {}, t0 + 120_000).action, 'none');
  const failed = row({ attempts: { 'grok-bot': 'delivered', 'claude-code': 'failed' } });
  const takeover = nextResponderAction(rule, failed, {}, t0);
  assert.equal(takeover.action, 'queue');
  assert.equal(takeover.responder.name, 'grok-bot');
});

function human() {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@brightwire.ai',
    client: 'claude-code',
    subject: 'sub',
    scopes: scopesForHumanRole('hub-admin'),
  };
}

function rulesJson() {
  return JSON.stringify([
    {
      name: 'hub-admin-assistant',
      channel: 'hub-ops',
      mention: 'hub-admin-assistant',
      authors: ['casey'],
      routes: [{ type: 'queue' }, { type: 'webhook', url: 'https://hooks.example.test/grok' }],
      responders: [
        { name: 'grok-bot', route: 'webhook', priority: 1, url: 'https://hooks.example.test/grok' },
        { name: 'claude-code', route: 'queue', priority: 2, after: '120s' },
      ],
    },
  ]);
}

test('parse keeps legacy routes and prefers responders', () => {
  const cfg = parseMentionRouterConfig({
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    MENTION_ROUTER_RULES: rulesJson(),
  });
  const rule = cfg.rules[0];
  assert.equal(rule.responders[1].afterSeconds, 120);
  assert.equal(rule.routes.length, 2);
  assert.throws(
    () =>
      parseMentionRouterConfig({
        MENTION_ROUTER_ENABLED: 'true',
        MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
        MENTION_ROUTER_SIGNING_SECRET: SIGNING,
        MENTION_ROUTER_RULES: JSON.stringify([
          {
            name: 'hub-admin-assistant',
            mention: 'hub-admin-assistant',
            responders: [{ name: 'claude-code', route: 'queue', priority: 1, after: '120s' }],
          },
        ]),
      }),
    /after must be 0/,
  );
});

function harness(status = 200) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('hooks.example.test')) {
      calls.push(JSON.parse(init.body));
      return { ok: status >= 200 && status < 300, status, text: async () => '' };
    }
    if (String(url).endsWith('/users/me'))
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'b'.repeat(26), username: 'axle-control' }),
        text: async () => '',
      };
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: POST, root_id: '', props: {} }),
      text: async () => '',
    };
  };
  return { calls, fetchImpl };
}

async function deliver(status, nowMs) {
  const parsed = parseMentionRouterConfig({
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    MENTION_ROUTER_RULES: rulesJson(),
  });
  const store = new MemoryMentionQueue({ now: () => nowMs });
  const audit = new FakeAudit();
  const { calls, fetchImpl } = harness(status);
  const hook = createMentionHook({
    config: parsed,
    audit,
    queue: store,
    fetchImpl,
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    now: () => nowMs,
  });
  const out = await hook({
    body: {
      token: TOKEN,
      channel_id: CHAN,
      channel_name: 'hub-ops',
      user_id: USER,
      user_name: 'casey',
      post_id: POST,
      text: '@hub-admin-assistant status?',
      timestamp: nowMs,
    },
  });
  const clock = {
    t: nowMs,
    now() {
      return this.t;
    },
  };
  const api = new MentionQueueApi({
    store,
    config: parsed,
    audit,
    now: clock.now.bind(clock),
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  return { out, calls, api, clock, store, audit };
}

test('a delivered webhook hides the queue until the window, and the wait body has no text', async () => {
  const t0 = Date.parse(RECEIVED);
  const { calls, api, clock, audit } = await deliver(200, t0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text.includes('status?'), true);
  const hidden = await api.call(human(), {
    name: 'mention_queue_list',
    arguments: { responder: 'claude-code' },
  });
  assert.equal(hidden.mentions.length, 0);
  const early = await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  assert.equal(early.mentions.length, 0);
  clock.t = t0 + 120_000;
  const shown = await api.call(human(), {
    name: 'mention_queue_list',
    arguments: { responder: 'claude-code' },
  });
  assert.equal(shown.mentions.length, 1);
  assert.equal(shown.mentions[0].text.includes('status?'), true);
  const waited = await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  assert.equal(early.mentions.length, 0);
  assert.equal(waited.mentions.length, 1);
  assert.equal(Object.hasOwn(waited.mentions[0], 'text'), false);
  assert.equal(waited.mentions[0].postId, POST);
  const acked = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'claude-code' },
  });
  assert.equal(acked.status, 'acked');
  assert.equal(
    audit.events.some((event) => event.event === 'mention.claimed'),
    true,
  );
  const reply = await api.beginReply(human(), { postId: POST, responder: 'claude-code' });
  assert.equal(reply, undefined);
  await api.finishReply(human(), { postId: POST, responder: 'claude-code' }, 'z'.repeat(26));
  await assert.rejects(
    () => api.beginReply(human(), { postId: POST, responder: 'claude-code' }),
    (err) => err.status === 409,
  );
});

test('a webhook miss escalates immediately and a quota heartbeat skips the primary', async () => {
  const t0 = Date.parse(RECEIVED);
  const missed = await deliver(502, t0);
  assert.equal(missed.calls.length, 1);
  const shown = await missed.api.call(human(), {
    name: 'mention_queue_list',
    arguments: { responder: 'claude-code' },
  });
  assert.equal(shown.mentions.length, 1);
  assert.equal(
    missed.audit.events.some((event) => event.event === 'mention.escalated'),
    true,
  );

  const skipped = await deliver(200, t0);
  await skipped.api.heartbeat(human(), { responder: 'grok-bot', status: 'quota' });
  const second = `${POST.slice(0, 25)}q`;
  const hook = createMentionHook({
    config: parseMentionRouterConfig({
      MENTION_ROUTER_ENABLED: 'true',
      MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
      MENTION_ROUTER_SIGNING_SECRET: SIGNING,
      MENTION_ROUTER_RULES: rulesJson(),
    }),
    audit: skipped.audit,
    queue: skipped.store,
    fetchImpl: async (url) => {
      if (String(url).includes('hooks.example.test'))
        throw new Error('webhook should have been skipped');
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'b'.repeat(26), username: 'axle-control' }),
        text: async () => '',
      };
    },
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    now: () => t0,
  });
  await hook({
    body: {
      token: TOKEN,
      channel_id: CHAN,
      channel_name: 'hub-ops',
      user_id: USER,
      user_name: 'casey',
      post_id: second,
      text: '@hub-admin-assistant again',
      timestamp: t0,
    },
  });
  const listed = await skipped.api.call(human(), {
    name: 'mention_queue_list',
    arguments: { responder: 'claude-code' },
  });
  assert.equal(
    listed.mentions.some((mention) => mention.postId === second),
    true,
  );
});

function reservedClaims(audit) {
  return audit.events.filter(
    (event) => event.event === 'mention.claimed' && event.data?.reserved === true,
  );
}

test('a wake is reused inside the window and released after it so the primary can ack', async () => {
  const t0 = Date.parse(RECEIVED);
  const { api, clock, audit, store } = await deliver(200, t0);
  clock.t = t0 + 120_000;
  const first = await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  assert.equal(first.mentions.length, 1);
  assert.equal(reservedClaims(audit).length, 1);
  clock.t += 30_000;
  const again = await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  assert.equal(again.mentions[0].postId, POST);
  assert.equal(reservedClaims(audit).length, 1);
  clock.t += 31_000;
  const dropped = await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  assert.equal(dropped.mentions.length, 0);
  assert.equal(reservedClaims(audit).length, 1);
  assert.equal(audit.events.filter((event) => event.event === 'mention.released').length, 1);
  const row = await store.get(POST);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts['claude-code'], 'failed');
  const grok = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
  });
  assert.equal(grok.status, 'acked');
  assert.equal(grok.responder, 'grok-bot');
});

test('the holder replies with the root id or the mention id, and a second ack is the same claim', async () => {
  const t0 = Date.parse(RECEIVED);
  const root = 'r'.repeat(26);
  const { api, clock, audit, store } = await deliver(200, t0);
  store.rows.get(POST).rootId = root;
  clock.t = t0 + 120_000;
  await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  const claims = () => audit.events.filter((event) => event.event === 'mention.claimed');
  await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'claude-code' },
  });
  const afterAck = claims().length;
  await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'claude-code' },
  });
  assert.equal(claims().length, afterAck);
  assert.equal(reservedClaims(audit).length, 1);

  clock.t += 120_000;
  const byRoot = { postId: root, responder: 'claude-code' };
  await api.beginReply(human(), byRoot);
  assert.equal(byRoot.queuePostId, POST);
  assert.equal(byRoot.replyHeld, true);
  assert.equal(store.rows.get(POST).replyPostId, 'pending');
  await api.beginReply(human(), { postId: POST, responder: 'claude-code' });
  await assert.rejects(
    () => api.beginReply(human(), { postId: POST }),
    (err) => err.status === 400 && /responder is required/.test(err.message),
  );
  await api.finishReply(human(), byRoot, 'z'.repeat(26));
  await assert.rejects(
    () => api.beginReply(human(), { postId: root, responder: 'claude-code' }),
    (err) => err.status === 409 && /already replied/.test(err.message),
  );
});

test('a waking hold past the wake window still lets the holder reply', async () => {
  const t0 = Date.parse(RECEIVED);
  const { api, clock } = await deliver(200, t0);
  clock.t = t0 + 120_000;
  await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  clock.t += 61_000;
  const args = { postId: POST, responder: 'claude-code' };
  await api.beginReply(human(), args);
  assert.equal(args.replyHeld, true);
});

test('a refused ack is audited with the error and the post id', async () => {
  const t0 = Date.parse(RECEIVED);
  const { api, clock, audit } = await deliver(200, t0);
  clock.t = t0 + 120_000;
  await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  await assert.rejects(
    () =>
      api.call(human(), {
        name: 'mention_queue_ack',
        arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
      }),
    (err) => err.status === 409 && /not this responder's turn/.test(err.message),
  );
  const failure = audit.events.find((event) => event.event === 'mention.queue.error');
  assert.equal(failure.data.postId, POST);
  assert.match(failure.data.error, /not this responder's turn/);
  assert.equal(JSON.stringify(failure).includes('status?'), false);
});

function keepaliveRules() {
  return JSON.stringify([
    {
      name: 'hub-admin-assistant',
      channel: 'hub-ops',
      mention: 'hub-admin-assistant',
      authors: ['casey'],
      routes: [{ type: 'queue' }],
      responders: [
        { name: 'grok-bot', route: 'queue', priority: 1 },
        {
          name: 'cursor',
          route: 'webhook',
          priority: 2,
          after: '120s',
          url: 'https://hooks.example.test/cursor',
        },
      ],
    },
  ]);
}

async function claimedHook() {
  const T0 = Date.parse(RECEIVED);
  const parsed = parseMentionRouterConfig({
    MENTION_ROUTER_ENABLED: 'true',
    MENTION_ROUTER_WEBHOOK_TOKEN: TOKEN,
    MENTION_ROUTER_SIGNING_SECRET: SIGNING,
    MENTION_ROUTER_QUEUE_CLAIM_TIMEOUT_SECONDS: '600',
    MENTION_ROUTER_RULES: keepaliveRules(),
  });
  const clock = {
    t: T0,
    now() {
      return this.t;
    },
  };
  const store = new MemoryMentionQueue({ now: () => clock.t });
  const audit = new FakeAudit();
  const { calls, fetchImpl } = harness(200);
  const hook = createMentionHook({
    config: parsed,
    audit,
    queue: store,
    fetchImpl,
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    now: () => clock.t,
  });
  await hook({
    body: {
      token: TOKEN,
      channel_id: CHAN,
      channel_name: 'hub-ops',
      user_id: USER,
      user_name: 'casey',
      post_id: POST,
      text: '@hub-admin-assistant status?',
      timestamp: T0,
    },
  });
  const api = new MentionQueueApi({
    store,
    config: parsed,
    audit,
    now: () => clock.t,
    sleep: async () => {},
  });
  await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
  });
  return { T0, clock, store, hook, api, calls };
}

test('a renewed claim is not re-dispatched after the original TTL', async () => {
  const { T0, clock, store, hook, api, calls } = await claimedHook();
  assert.equal(calls.length, 0);
  await assert.rejects(
    api.call(human(), {
      name: 'mention_queue_ack',
      arguments: { postId: POST, action: 'renew', responder: 'cursor' },
    }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    api.call(human(), {
      name: 'mention_queue_ack',
      arguments: { postId: POST, action: 'ack', responder: 'cursor' },
    }),
    (err) => err.status === 409,
  );
  clock.t = T0 + 500_000;
  const renewed = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { id: 'ignored', postId: POST, action: 'renew', responder: 'grok-bot' },
  });
  assert.equal(renewed.action, 'renew');
  assert.equal(renewed.responder, 'grok-bot');
  clock.t = T0 + 600_000 + 1_000;
  await hook.sweep();
  assert.equal(calls.length, 0);
  const row = await store.get(POST);
  assert.equal(row.status, 'acked');
  assert.equal(row.responder, 'grok-bot');
});

test('an unrenewed claim expires and the webhook responder is dispatched', async () => {
  const { T0, clock, store, hook, calls } = await claimedHook();
  clock.t = T0 + 600_000 + 1_000;
  await hook.sweep();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mention, 'hub-admin-assistant');
  const row = await store.get(POST);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts['grok-bot'], 'expired');
});

test('release drops the holder and a second release is idempotent', async () => {
  const t0 = Date.parse(RECEIVED);
  const { api, clock, audit } = await deliver(200, t0);
  clock.t = t0 + 120_000;
  await api.wait(human(), new URLSearchParams('responder=claude-code&timeout=0'));
  const released = await api.release(human(), { postId: POST, responder: 'claude-code' });
  assert.equal(released.released, true);
  const again = await api.release(human(), { postId: POST, responder: 'claude-code' });
  assert.equal(again.released, false);
  assert.equal(audit.events.filter((event) => event.event === 'mention.released').length, 1);
  await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
  });
  await assert.rejects(
    () => api.release(human(), { postId: POST, responder: 'claude-code' }),
    (err) => err.status === 409 && /not claimed by this responder/.test(err.message),
  );
  await assert.rejects(
    () => api.release(human(), { postId: 'missing-post-id', responder: 'claude-code' }),
    (err) => err.status === 404,
  );
});

test('a failed fanout mention does not head-of-line block later eligible rows in wait()', async () => {
  const t0 = Date.parse(RECEIVED);
  const store = new MemoryMentionQueue({ now: () => t0 });
  await store.enqueue({
    postId: 'fanout-failed-1',
    rootId: 'fanout-failed-1',
    channelId: 'control-api',
    channelName: 'requests',
    userId: 'control-api',
    userName: 'hub-agent:main',
    author: 'hub-agent:main',
    text: 'older fanout mention',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    mode: 'fanout',
    kind: 'mention',
    createdAt: new Date(t0).toISOString(),
    receivedAt: new Date(t0).toISOString(),
  });
  await store.reserve(
    'fanout-failed-1',
    'codex',
    'service-account:codex',
    new Date(t0 + 60_000).toISOString(),
  );
  await store.failHold('fanout-failed-1', 'codex');

  await store.enqueue({
    postId: 'turn:0123456789abcdef01234567',
    rootId: 'turn-root-2',
    channelId: 'openwebui',
    channelName: '',
    userId: 'u-1',
    userName: 'admin@example.test',
    author: 'admin@example.test',
    text: '',
    rule: 'openwebui',
    mention: 'hub-admin-assistant',
    mode: 'responders',
    kind: 'turn',
    door: 'openwebui',
    createdAt: new Date(t0 + 10_000).toISOString(),
    receivedAt: new Date(t0 + 10_000).toISOString(),
  });

  const cfg = {
    enabled: true,
    rules: [
      {
        name: 'openwebui',
        door: 'openwebui',
        responders: [
          {
            name: 'codex',
            priority: 1,
            afterSeconds: 0,
            route: { type: 'queue' },
            kinds: ['turn'],
          },
        ],
      },
    ],
    queue: {
      callers: [
        {
          kind: 'human',
          role: 'hub-admin',
          scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
        },
      ],
      maxWaitSeconds: 25,
    },
  };
  const api = new MentionQueueApi({ config: cfg, store, now: () => t0 + 20_000 });
  await store.setHealth('codex', 'up', new Date(t0 + 19_000).toISOString());
  const res = await api.wait(
    human(),
    new URLSearchParams('responder=codex&timeout=0&kinds=mention,routine,event,turn'),
  );
  assert.equal(res.mentions.length, 1);
  assert.equal(res.mentions[0].postId, 'turn:0123456789abcdef01234567');
});
