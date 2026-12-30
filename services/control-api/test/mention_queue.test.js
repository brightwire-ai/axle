// Mention queue: scopes are the hub-admin role plus the chart caller list.
// A webhook miss stays pending. Ack is the claim. Long-poll waits up to the cap.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireHumanRoute } from '../src/app.js';
import {
  MemoryMentionQueue,
  MentionQueue,
  MentionQueueApi,
  mattermostReactionPostId,
  mentionQueueDecision,
  orderWebhookDeliveries,
  responderRow,
} from '../src/mention-queue.js';
import { DEFAULT_MENTION_QUEUE_CALLERS } from '../src/mention-router.js';
import { scopesForHumanRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const POST = 'p'.repeat(26);

test('failed event missed reset preserves routine misses, claims, and replies', async () => {
  for (const overrides of [
    {},
    { kind: 'routine' },
    { status: 'acked' },
    { status: 'waking' },
    { ackKind: 'handled' },
    { replyPostId: 'pending' },
    { replyPostId: 'reply123' },
  ]) {
    const queue = new MemoryMentionQueue();
    const row = {
      postId: POST,
      kind: 'event',
      status: 'handled',
      ackKind: 'missed',
      ackedAt: '2026-01-01T00:00:00Z',
      replyPostId: null,
      ...overrides,
    };
    queue.rows.set(POST, row);
    const before = { ...row };
    const expected = Object.keys(overrides).length === 0;
    assert.deepEqual(await queue.retryEventMissed(POST), { changed: expected });
    assert.deepEqual(
      row,
      expected ? { ...before, status: 'pending', ackKind: null, ackedAt: null } : before,
    );
    assert.deepEqual(await queue.retryEventMissed(POST), { changed: false });
  }
  assert.deepEqual(await new MemoryMentionQueue().retryEventMissed(POST), { changed: false });
});

test('PostgreSQL failed event reset is one conditional update with the memory store guards', async () => {
  for (const rowCount of [0, 1]) {
    const queue = new MentionQueue({
      pool: {
        query: async (sql, params) => {
          assert.deepEqual(params, [POST]);
          assert.match(sql, /SET status = 'pending', ack_kind = NULL, acked_at = NULL/);
          assert.match(sql, /WHERE post_id = \$1 AND kind = 'event' AND status = 'handled'/);
          assert.match(sql, /AND ack_kind = 'missed' AND reply_post_id IS NULL/);
          return { rowCount };
        },
      },
    });
    assert.deepEqual(await queue.retryEventMissed(POST), { changed: rowCount === 1 });
  }
});
const callers = DEFAULT_MENTION_QUEUE_CALLERS.map((caller) => ({
  ...caller,
  scopes: [...caller.scopes],
}));

function human(scopes = scopesForHumanRole('hub-admin')) {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@brightwire.ai',
    client: 'claude-code',
    subject: 'sub',
    scopes,
  };
}

function assistant() {
  return { kind: 'hub-agent', role: 'reviewer', persona: 'hub-admin-assistant', scopes: [] };
}

function apiWith(store, config, clock) {
  const audit = new FakeAudit();
  const api = new MentionQueueApi({
    store,
    config,
    audit,
    now: clock.now,
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  return { api, audit };
}

test('chart callers and role scopes both have to allow the call', () => {
  assert.equal(mentionQueueDecision(human(), callers, 'mentions:read').ok, true);
  assert.equal(mentionQueueDecision(human(), callers, 'mentions:ack').ok, true);
  assert.equal(mentionQueueDecision(assistant(), callers, 'mentions:read').ok, true);
  assert.equal(mentionQueueDecision({ kind: 'hub' }, callers, 'mentions:read').ok, true);
  const noScope = human(
    scopesForHumanRole('hub-admin').filter((scope) => !scope.startsWith('mentions:')),
  );
  assert.equal(mentionQueueDecision(noScope, callers, 'mentions:read').ok, false);
  assert.match(
    mentionQueueDecision(noScope, callers, 'mentions:read').reason,
    /scope mentions:read/,
  );
  const readOnly = callers.map((caller) =>
    caller.kind === 'human' ? { ...caller, scopes: ['mentions:read'] } : caller,
  );
  assert.equal(mentionQueueDecision(human(), readOnly, 'mentions:ack').ok, false);
  assert.equal(
    mentionQueueDecision({ ...assistant(), persona: 'main' }, callers, 'mentions:read').ok,
    false,
  );
  assert.equal(
    mentionQueueDecision({ kind: 'tenant', slug: 'acme', scopes: [] }, callers, 'mentions:read').ok,
    false,
  );
  assert.equal(mentionQueueDecision(human(), [], 'mentions:read').ok, false);
  const admin = human();
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/mentions'));
  assert.doesNotThrow(() => requireHumanRoute(admin, 'POST', '/api/hub/mentions/release'));
  assert.throws(
    () =>
      requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/mentions/release'),
    (err) => err.status === 403 && /mention queue/.test(err.message),
  );
  assert.throws(
    () => requireHumanRoute({ ...admin, binding: 'tenant:acme' }, 'POST', '/api/hub/mentions'),
    (err) => err.status === 403 && /mention queue/.test(err.message),
  );
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', email: 'a@b.c', scopes: [] },
        'POST',
        '/api/hub/mentions',
      ),
    (err) => err.status === 403,
  );
});

test('a listed responder service account may wait, read, and ack; an unlisted one may not', async () => {
  const listed = [
    ...callers,
    {
      kind: 'service-account',
      clientId: 'axle-responder-claude-code',
      scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
    },
  ];
  const sa = {
    kind: 'service-account',
    client: 'axle-responder-claude-code',
    binding: 'hub',
    role: '',
    scopes: [],
    subject: 'sa-1',
  };
  for (const scope of ['mentions:wait', 'mentions:read', 'mentions:ack']) {
    assert.equal(mentionQueueDecision(sa, listed, scope).ok, true, scope);
  }
  assert.equal(mentionQueueDecision(sa, callers, 'mentions:wait').ok, false);
  assert.equal(mentionQueueDecision({ ...sa, client: 'other' }, listed, 'mentions:read').ok, false);
  const waitOnly = [
    { kind: 'service-account', clientId: 'axle-responder-claude-code', scopes: ['mentions:wait'] },
  ];
  assert.equal(mentionQueueDecision(sa, waitOnly, 'mentions:wait').ok, true);
  assert.equal(mentionQueueDecision(sa, waitOnly, 'mentions:ack').ok, false);
  assert.doesNotThrow(() => requireHumanRoute(sa, 'GET', '/api/hub/mentions/wait'));
  const store = new MemoryMentionQueue({ now: () => 1_700_000_000_000 });
  const clock = { t: 1_700_000_000_000, now: () => clock.t };
  const { api } = apiWith(
    store,
    { enabled: true, rules: [], queue: { callers: listed, maxWaitSeconds: 0 } },
    clock,
  );
  await store.enqueue({
    id: 'id-sa',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'secret text',
    createdAt: 1_700_000_000_000,
    mode: 'fanout',
  });
  const waited = await api.wait(
    sa,
    new URLSearchParams({ responder: 'claude-code', timeout: '0' }),
  );
  assert.equal(waited.mentions.length, 1);
  assert.equal(waited.mentions[0].postId, POST);
  assert.equal(Object.hasOwn(waited.mentions[0], 'text'), false);
  await assert.rejects(
    api.wait(
      { ...sa, client: 'other' },
      new URLSearchParams({ responder: 'claude-code', timeout: '0' }),
    ),
    (err) => err.status === 403,
  );
});

test('list returns thread context, long-poll waits, and ack is once', async () => {
  const store = new MemoryMentionQueue({ now: () => 1_700_000_000_000 });
  const clock = {
    t: 1_700_000_100_000,
    now() {
      return this.t;
    },
  };
  const config = { enabled: true, queue: { callers, maxWaitSeconds: 25, retentionHours: 168 } };
  const { api, audit } = apiWith(store, config, clock);
  await store.enqueue({
    id: 'id-1',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'r'.repeat(26),
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: '@hub-admin-assistant status?',
    textTruncated: false,
    createdAt: 1_700_000_000_000,
    rootResolved: true,
  });
  const listed = await api.call(human(), { name: 'mention_queue_list', arguments: { limit: 10 } });
  assert.equal(listed.mentions.length, 1);
  assert.equal(listed.mentions[0].author, 'casey');
  assert.equal(listed.mentions[0].rootId, 'r'.repeat(26));
  assert.equal(listed.mentions[0].channelName, 'hub-ops');
  assert.equal(listed.mentions[0].text, '@hub-admin-assistant status?');
  assert.equal(JSON.stringify(audit.events).includes('status?'), false);
  assert.equal(audit.events[0].event, 'mention.queue.listed');

  const emptyClock = {
    t: 0,
    now() {
      return emptyClock.t;
    },
  };
  const empty = apiWith(new MemoryMentionQueue({ now: () => 0 }), config, emptyClock);
  let polls = 0;
  empty.api.store.listForSweep = async () => {
    polls += 1;
    return polls < 3
      ? []
      : [
          {
            id: 'id-2',
            postId: 'q'.repeat(26),
            text: 'later',
            author: 'carlos',
            rule: 'hub-admin-assistant',
            status: 'pending',
          },
        ];
  };
  const waited = await empty.api.call(assistant(), {
    name: 'mention_queue_list',
    arguments: { waitSeconds: 30 },
  });
  assert.equal(waited.waitSeconds, 25);
  assert.equal(waited.mentions[0].postId, 'q'.repeat(26));
  assert.ok(polls >= 3);

  const acked = await api.call(assistant(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack' },
  });
  assert.equal(acked.status, 'acked');
  await assert.rejects(
    api.call(human(), { name: 'mention_queue_ack', arguments: { postId: POST, action: 'ack' } }),
    (err) => err.status === 409,
  );
  const handled = await api.call(assistant(), {
    name: 'mention_queue_ack',
    arguments: { id: 'id-1', action: 'handled' },
  });
  assert.equal(handled.status, 'handled');
  assert.equal((await store.listPending({})).length, 0);
  assert.equal(JSON.stringify(audit.events).includes('status?'), false);

  await assert.rejects(
    api.call(
      {
        kind: 'hub-agent',
        persona: 'main',
        role: 'admin',
        scopes: ['mentions:read', 'mentions:ack'],
      },
      { name: 'mention_queue_list', arguments: {} },
    ),
    (err) => err.status === 403,
  );
  await assert.rejects(
    api.call(human(), { name: 'mention_queue_ack', arguments: {} }),
    (err) => err.status === 400,
  );
});

test('an event row lists the card id, the reason, and the origin thread', async () => {
  const store = new MemoryMentionQueue({ now: () => 1_700_000_000_000 });
  const clock = {
    t: 1_700_000_100_000,
    now() {
      return this.t;
    },
  };
  const config = { enabled: true, queue: { callers, maxWaitSeconds: 0, retentionHours: 168 } };
  const { api } = apiWith(store, config, clock);
  await store.enqueue({
    id: 'id-ev',
    postId: 'cardc09ckreport',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'nbjfnpqbrprsjgwuy61httsifh',
    channelId: 'planka',
    channelName: 'ghost-website',
    userId: 'control-api',
    userName: 'fastpath',
    text: '',
    createdAt: 1_700_000_000_000,
    rootResolved: true,
    mode: 'responders',
    kind: 'event',
    caps: { cardId: 'C09', reason: 'REPORT' },
  });
  const listed = await api.call(human(), { name: 'mention_queue_list', arguments: { limit: 10 } });
  assert.equal(listed.mentions.length, 1);
  const row = listed.mentions[0];
  assert.equal(row.kind, 'event');
  assert.equal(row.cardId, 'C09');
  assert.equal(row.reason, 'REPORT');
  assert.equal(row.rootId, 'nbjfnpqbrprsjgwuy61httsifh');
  assert.equal(row.channelName, 'ghost-website');
  assert.equal(row.text, '');
});

function respondersConfig(names = ['grok-bot', 'claude-code']) {
  return {
    enabled: true,
    rules: [
      {
        name: 'hub-admin-assistant',
        mention: 'hub-admin-assistant',
        responders: names.map((name, i) => ({
          name,
          priority: i + 1,
          afterSeconds: i === 0 ? 0 : 120,
          route: { type: 'queue' },
        })),
      },
    ],
    queue: { callers, maxWaitSeconds: 0, retentionHours: 168, claimTimeoutSeconds: 600 },
  };
}

async function seedResponders(store) {
  await store.enqueue({
    id: 'id-1',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: '@hub-admin-assistant status?',
    createdAt: 1_700_000_000_000,
    mode: 'responders',
  });
}

test('mention_queue_admin is refused for anyone who is not the hub-admin human', async () => {
  const store = new MemoryMentionQueue({ now: () => 1_700_000_000_000 });
  const clock = {
    t: 1_700_000_000_000,
    now() {
      return this.t;
    },
  };
  const { api, audit } = apiWith(store, respondersConfig(), clock);
  await seedResponders(store);
  await store.ack({
    postId: POST,
    action: 'ack',
    actor: 'human:casey@brightwire.ai',
    responder: 'claude-code',
  });
  const args = { postId: POST, action: 'release' };
  await assert.rejects(
    api.call(assistant(), { name: 'mention_queue_admin', arguments: args }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    api.call(
      {
        kind: 'service-account',
        role: 'hub-admin',
        client: 'axle-responder-claude-code',
        binding: 'hub',
        scopes: scopesForHumanRole('hub-admin'),
      },
      { name: 'mention_queue_admin', arguments: args },
    ),
    (err) => err.status === 403,
  );
  assert.equal((await store.get(POST)).status, 'acked');
  assert.equal(JSON.stringify(audit.events).includes('status?'), false);
});

test('admin release returns a claim to pending and reassign lets the named responder ack', async () => {
  const store = new MemoryMentionQueue({ now: () => 1_700_000_000_000 });
  const clock = {
    t: 1_700_000_000_000,
    now() {
      return this.t;
    },
  };
  const { api, audit } = apiWith(store, respondersConfig(), clock);
  await seedResponders(store);
  await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
  });
  const released = await api.call(human(), {
    name: 'mention_queue_admin',
    arguments: { postId: POST, action: 'release' },
  });
  assert.equal(released.status, 'pending');
  assert.equal((await store.get(POST)).responder, null);
  assert.equal(
    audit.events.some(
      (event) => event.event === 'mention.released' && event.data?.reason === 'admin',
    ),
    true,
  );

  await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
  });
  const reassigned = await api.call(human(), {
    name: 'mention_queue_admin',
    arguments: { id: 'id-1', action: 'reassign', responder: 'claude-code' },
  });
  assert.equal(reassigned.responder, 'claude-code');
  await assert.rejects(
    api.call(human(), {
      name: 'mention_queue_ack',
      arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
    }),
    (err) => err.status === 409,
  );
  const acked = await api.call(assistant(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'claude-code' },
  });
  assert.equal(acked.status, 'acked');
  assert.equal(acked.responder, 'claude-code');
  assert.equal(
    audit.events.some(
      (event) => event.event === 'mention.reassigned' && event.data?.responder === 'claude-code',
    ),
    true,
  );
  assert.equal(JSON.stringify(audit.events).includes('status?'), false);
});

test('a claim whose responder left the rule returns to pending', async () => {
  const store = new MemoryMentionQueue({ now: () => 1_700_000_000_000 });
  const clock = {
    t: 1_700_000_000_000,
    now() {
      return this.t;
    },
  };
  const config = respondersConfig();
  const { api } = apiWith(store, config, clock);
  await seedResponders(store);
  await store.ack({
    postId: POST,
    action: 'ack',
    actor: 'human:casey@brightwire.ai',
    responder: 'claude-code',
  });
  config.rules[0].responders = config.rules[0].responders.filter(
    (responder) => responder.name !== 'claude-code',
  );
  await api.call(human(), { name: 'mention_queue_list', arguments: {} });
  const freed = await store.get(POST);
  assert.equal(freed.status, 'pending');
  assert.equal(freed.responder, null);
  const acked = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack', responder: 'grok-bot' },
  });
  assert.equal(acked.status, 'acked');
  assert.equal(acked.responder, 'grok-bot');
});

test('retention drops old rows and a full queue does not insert', async () => {
  let t = 0;
  const store = new MemoryMentionQueue({ maxPending: 1, retentionHours: 1, now: () => t });
  t = 0;
  await store.enqueue({
    id: 'old',
    postId: 'a'.repeat(26),
    rule: 'r',
    mention: 'm',
    rootId: 'a'.repeat(26),
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'old',
  });
  t = 2 * 3_600_000;
  const fresh = await store.enqueue({
    id: 'new',
    postId: 'b'.repeat(26),
    rule: 'r',
    mention: 'm',
    rootId: 'b'.repeat(26),
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'new',
  });
  assert.equal(fresh.inserted, true);
  assert.equal(store.rows.has('a'.repeat(26)), false);
  const full = await store.enqueue({
    id: 'third',
    postId: 'd'.repeat(26),
    rule: 'r',
    mention: 'm',
    rootId: 'd'.repeat(26),
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'nope',
  });
  assert.equal(full.status, 'full');
});

test('webhook sweep order puts mentions ahead of earlier work rows', async () => {
  let t = 1_000;
  const store = new MemoryMentionQueue({ now: () => t });
  await store.enqueue({
    id: 'work',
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
    runId: 'r',
    slot: 'slot',
  });
  t = 2_000;
  await store.enqueue({
    id: 'mention',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'hi',
    mode: 'responders',
  });
  const rows = await store.listForSweep({ limit: 10 });
  assert.deepEqual(
    rows.map((row) => row.id),
    ['mention', 'work'],
  );
  assert.deepEqual(
    orderWebhookDeliveries(rows.slice().reverse()).map((row) => row.id),
    ['mention', 'work'],
  );
});

test('ack reacts with eyes on a Mattermost mention and never fails the claim', async () => {
  const ASSISTANT = 'assistant-token-0123456789';
  const BOT = 'bot-token-0123456789xxxx';
  const calls = [];
  let reactionStatus = 201;
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body, authorization: init.headers?.authorization });
    if (String(url).endsWith('/users/me')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id: 'm'.repeat(26), username: 'hub-admin-assistant' }),
      };
    }
    return {
      ok: reactionStatus >= 200 && reactionStatus < 300,
      status: reactionStatus,
      text: async () => (reactionStatus === 400 ? 'already exists' : 'no'),
    };
  };
  const clock = {
    t: 1_700_000_000_000,
    now() {
      return this.t;
    },
  };
  const store = new MemoryMentionQueue({ now: () => clock.t });
  const config = { enabled: true, queue: { callers, maxWaitSeconds: 0, retentionHours: 168 } };
  const api = new MentionQueueApi({
    store,
    config,
    audit: new FakeAudit(),
    now: clock.now.bind(clock),
    sleep: async () => {},
    fetchImpl,
    mattermost: { url: 'https://chat.example.test', assistantToken: ASSISTANT, token: BOT },
  });
  await store.enqueue({
    id: 'id-eyes',
    postId: POST,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: POST,
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: '@hub-admin-assistant hi',
  });
  const acked = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: POST, action: 'ack' },
  });
  assert.equal(acked.status, 'acked');
  const reaction = calls.find((call) => call.url.endsWith('/reactions'));
  assert.equal(reaction.body.emoji_name, 'eyes');
  assert.equal(reaction.body.post_id, POST);
  assert.equal(reaction.body.user_id, 'm'.repeat(26));
  assert.equal(reaction.authorization, `Bearer ${ASSISTANT}`);
  await assert.rejects(
    api.call(human(), { name: 'mention_queue_ack', arguments: { postId: POST, action: 'ack' } }),
    (err) => err.status === 409,
  );
  assert.equal(calls.filter((call) => call.url.endsWith('/reactions')).length, 1);

  reactionStatus = 403;
  calls.length = 0;
  const post2 = 'e'.repeat(26);
  await store.enqueue({
    id: 'id-403',
    postId: post2,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: post2,
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'again',
  });
  const forbidden = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: post2, action: 'ack' },
  });
  assert.equal(forbidden.status, 'acked');

  reactionStatus = 400;
  const post3 = 'f'.repeat(26);
  await store.enqueue({
    id: 'id-400',
    postId: post3,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: post3,
    channelId: 'c'.repeat(26),
    channelName: 'hub-ops',
    userId: 'u'.repeat(26),
    userName: 'casey',
    text: 'exists',
  });
  const exists = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: post3, action: 'ack' },
  });
  assert.equal(exists.status, 'acked');

  calls.length = 0;
  const synthetic = 'not-a-mattermost-post';
  await store.enqueue({
    id: 'id-syn',
    postId: synthetic,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: synthetic,
    channelId: 'control-api',
    channelName: 'requests',
    userId: 'control-api',
    userName: 'control-api',
    text: 'ticket',
  });
  assert.equal(mattermostReactionPostId(await store.get(synthetic)), '');
  const ticket = await api.call(human(), {
    name: 'mention_queue_ack',
    arguments: { postId: synthetic, action: 'ack' },
  });
  assert.equal(ticket.status, 'acked');
  assert.equal(
    calls.some((call) => call.url.endsWith('/reactions')),
    false,
  );

  const eventId = `event:${'a'.repeat(24)}`;
  await store.enqueue({
    id: 'id-ev',
    postId: eventId,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: eventId,
    channelId: 'planka',
    userId: 'control-api',
    userName: 'card-watchdog',
    text: '',
    mode: 'responders',
    kind: 'event',
    caps: { event: 'card.stall', cardId: '1' },
  });
  assert.equal(mattermostReactionPostId(await store.get(eventId)), '');
});

test('mention sweep SQL lists mentions before work rows', async () => {
  let seen = '';
  const queue = new MentionQueue({
    pool: {
      query: async (sql) => {
        seen = sql;
        return { rows: [] };
      },
    },
  });
  await queue.listForSweep({ limit: 10 });
  assert.match(
    seen,
    /CASE WHEN kind IN \('routine', 'event', 'issue\.watch', 'plan\.finished', 'approval\.resumed'\) THEN 1 ELSE 0 END/,
  );
});

test('PostgreSQL renew enforces maxTurnSeconds for turn rows and reports expired_turn', async () => {
  const queries = [];
  const turnPostId = `turn:${'b'.repeat(24)}`;
  const now = Date.parse('2026-12-07T10:20:00.000Z');
  const queue = new MentionQueue({
    pool: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (/^UPDATE mention_queue/.test(sql.trim())) return { rows: [] };
        return {
          rows: [
            {
              id: 'turn-1',
              post_id: turnPostId,
              kind: 'turn',
              status: 'acked',
              responder: 'poller',
              acked_at: '2026-12-07T10:15:00.000Z',
              caps: { claimedAt: '2026-12-07T10:00:00.000Z' },
              reply_post_id: null,
            },
          ],
        };
      },
    },
  });
  const out = await queue.renew({
    postId: turnPostId,
    responder: 'poller',
    now,
    maxTurnMs: 900_000,
  });
  assert.deepEqual(out, { ok: false, status: 'expired_turn', responder: 'poller' });
  assert.match(queries[0].sql, /COALESCE\(\(caps->>'claimedAt'\)::timestamptz, acked_at\)/);
  assert.equal(queries[0].params[3], 900);
});

test('PostgreSQL finishAssistantReply and closeUnanswered drop conversation copy and set reply state', async () => {
  const queries = [];
  const turnPostId = `turn:${'c'.repeat(24)}`;
  const queue = new MentionQueue({
    pool: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (/ack_kind = 'unanswered'/.test(sql)) {
          return {
            rows: [{ id: 'turn-2', postId: turnPostId, door: 'openwebui', responder: null }],
          };
        }
        return { rows: [{ responder: 'poller' }] };
      },
    },
  });
  const finished = await queue.finishAssistantReply(turnPostId, {
    replyPostId: 'reply:turn-2',
    replyBody: 'stored answer',
    replyState: 'stored',
    closedReason: 'replied',
  });
  assert.deepEqual(finished, { ok: true, responder: 'poller' });
  assert.match(queries[0].sql, /jsonb_set\(envelope, '\{conversation\}', '\[\]'::jsonb, true\)/);
  assert.equal(queries[0].params[2], 'stored answer');
  assert.equal(queries[0].params[3], 'stored');

  const closed = await queue.closeUnanswered(turnPostId, {
    notice: 'This turn went unanswered (turn turn-2).',
    delivery: 'pull',
    replyPostId: 'unanswered:turn-2',
  });
  assert.equal(closed.changed, true);
  assert.equal(closed.id, 'turn-2');
  assert.match(queries[1].sql, /closed_reason = 'unanswered'/);
  assert.match(queries[1].sql, /jsonb_set\(envelope, '\{conversation\}', '\[\]'::jsonb, true\)/);
});

test('enqueueEvent defaults omitted userId and userName while preserving explicit values (including empty string)', async () => {
  const mem = new MemoryMentionQueue();
  await mem.enqueueEvent({
    id: 'evt-mem-1',
    postId: 'event:omitted-user',
    rule: 'ISSUE_FOLLOW',
    mention: 'hub-admin-assistant',
    rootId: 'owner/repo#1',
    channelId: 'control-api',
    channelName: 'issue-watch',
    kind: 'issue.watch',
    text: '',
    caps: { watchId: 'w-1' },
  });
  const stored = await mem.get('event:omitted-user');
  assert.equal(stored.userId, 'control-api');
  assert.equal(stored.userName, 'issue-watch');
  assert.equal(stored.kind, 'issue.watch');

  await mem.enqueueEvent({
    id: 'evt-mem-2',
    postId: 'event:explicit-empty-name',
    rule: 'ISSUE_FOLLOW',
    mention: 'hub-admin-assistant',
    rootId: 'owner/repo#2',
    channelId: 'control-api',
    channelName: 'issue-watch',
    userId: 'observer:1',
    userName: '',
    kind: 'event',
    text: '',
    caps: { cardId: 'card-2' },
  });
  const explicit = mem.rows.get('event:explicit-empty-name');
  assert.equal(explicit.userId, 'observer:1');
  assert.equal(explicit.userName, '');

  const inserts = [];
  const client = {
    async query(sql, params = []) {
      if (/SELECT count\(\*\)/i.test(sql)) return { rows: [{ n: 0 }] };
      if (/INSERT INTO mention_queue/i.test(sql)) {
        inserts.push(params);
        return { rows: [{ id: params[0] }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const pg = new MentionQueue({ pool: { connect: async () => client } });
  await pg.enqueueEvent({
    id: 'evt-pg-1',
    postId: 'event:pg-omitted-user',
    rule: 'ISSUE_FOLLOW',
    mention: 'hub-admin-assistant',
    rootId: 'owner/repo#3',
    channelId: 'control-api',
    channelName: 'issue-watch',
    kind: 'issue.watch',
    text: '',
    caps: { watchId: 'w-3' },
  });
  await pg.enqueueEvent({
    id: 'evt-pg-2',
    postId: 'event:pg-explicit-empty-name',
    rule: 'ISSUE_FOLLOW',
    mention: 'hub-admin-assistant',
    rootId: 'owner/repo#4',
    channelId: 'control-api',
    channelName: 'issue-watch',
    userId: 'observer:2',
    userName: '',
    kind: 'event',
    text: '',
    caps: { cardId: 'card-4' },
  });
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0][13], 'control-api');
  assert.equal(inserts[0][14], 'issue-watch');
  assert.equal(inserts[0][20], 'issue.watch');
  assert.equal(inserts[1][13], 'observer:2');
  assert.equal(inserts[1][14], '');
  assert.equal(inserts[1][20], 'event');
});

test('issue #2366: Postgres failHold and releaseExpired preserve claim history and reject invalid release categories', async () => {
  const queries = [];
  const queue = new MentionQueue({
    pool: {
      query: async (sql, params = []) => {
        queries.push({ sql, params });
        if (/SELECT [\s\S]* FROM mention_queue WHERE post_id = \$1/.test(sql)) {
          return {
            rows: [
              {
                id: 'row-pg-1',
                post_id: POST,
                status: 'acked',
                responder: 'poller',
                mode: 'responders',
                reply_post_id: null,
                claimed_ever: true,
                attempt_count: 1,
                last_claim_owner: 'poller',
              },
            ],
          };
        }
        if (/UPDATE mention_queue/.test(sql)) {
          return { rows: [{ id: 'row-pg-1', post_id: POST }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const failed = await queue.failHold(POST, 'poller', {
    reason: 'subprocess_timeout',
    category: 'subprocess_timeout',
  });
  assert.equal(failed.ok, true);
  const failUpdate = queries.find((q) => /UPDATE mention_queue/.test(q.sql));
  assert.ok(failUpdate);
  assert.match(failUpdate.sql, /claimed_ever = true/);
  assert.match(failUpdate.sql, /last_claim_owner =/);
  assert.match(failUpdate.sql, /last_failure_reason =/);
  assert.match(failUpdate.sql, /last_failure_category =/);
  assert.equal(failUpdate.params[2], 'subprocess_timeout');
  assert.equal(failUpdate.params[3], 'subprocess_timeout');

  queries.length = 0;
  await queue.releaseExpired({ now: Date.parse('2026-12-16T22:00:00Z'), claimTimeoutMs: 600_000 });
  assert.match(queries[0].sql, /claimed_ever = true/);
  assert.match(queries[0].sql, /last_failure_reason = 'claim_timeout'/);
  assert.match(queries[0].sql, /last_failure_category = 'claim_timeout'/);

  const mem = new MemoryMentionQueue();
  await mem.enqueue({
    id: 'row-bad-cat',
    postId: POST,
    rule: 'hub',
    mention: 'bot',
    rootId: POST,
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'admin',
    text: 'hello',
    mode: 'responders',
  });
  const api = new MentionQueueApi({
    store: mem,
    config: {
      enabled: true,
      rules: [],
      queue: {
        callers: [
          {
            kind: 'service-account',
            clientId: 'poller-client',
            responder: 'poller',
            scopes: ['mentions:ack'],
          },
        ],
      },
    },
    audit: { append: async () => {} },
  });
  await assert.rejects(
    api.release(
      { kind: 'service-account', client: 'poller-client', scopes: ['mentions:ack'] },
      { postId: POST, responder: 'poller', category: 'raw prompt secret leak' },
    ),
    (err) => err.status === 400,
  );
});

test('wait excludePostIds skips in-flight waking and pending rows, validates bounds, and stays backwards compatible', async () => {
  let now = Date.parse('2026-12-19T12:00:00.000Z');
  const mem = new MemoryMentionQueue({ now: () => now });
  const p1 = 'a'.repeat(26);
  const p2 = 'b'.repeat(26);
  const p3 = 'c'.repeat(26);
  for (const [idx, postId] of [p1, p2, p3].entries()) {
    await mem.enqueue({
      id: `row-exc-${idx + 1}`,
      postId,
      rule: 'hub',
      mention: 'bot',
      rootId: postId,
      channelId: 'c'.repeat(26),
      userId: 'u'.repeat(26),
      userName: 'admin',
      text: `hello ${idx + 1}`,
      mode: 'responders',
    });
  }
  const api = new MentionQueueApi({
    store: mem,
    config: {
      enabled: true,
      rules: [
        {
          name: 'hub',
          responders: [{ name: 'poller', afterSeconds: 0, route: { type: 'queue' } }],
        },
      ],
      queue: {
        callers: [
          {
            kind: 'service-account',
            clientId: 'poller-client',
            responder: 'poller',
            scopes: ['mentions:wait', 'mentions:ack'],
          },
        ],
      },
    },
    audit: { append: async () => {} },
    now: () => now,
    sleep: async () => {},
  });
  const caller = {
    kind: 'service-account',
    client: 'poller-client',
    scopes: ['mentions:wait', 'mentions:ack'],
  };

  // First wait claims p1 (status=waking).
  const first = await api.wait(caller, new URLSearchParams('responder=poller&timeout=0'));
  assert.equal(first.mentions.length, 1);
  assert.equal(first.mentions[0].postId, p1);
  assert.equal((await mem.get(p1)).status, 'waking');

  // Backwards compatibility: omitting excludePostIds still re-delivers waking p1.
  const redelivered = await api.wait(caller, new URLSearchParams('responder=poller&timeout=0'));
  assert.equal(redelivered.mentions[0].postId, p1);

  // Passing excludePostIds=p1 skips waking p1 and reserves pending p2!
  const second = await api.wait(
    caller,
    new URLSearchParams(`responder=poller&timeout=0&excludePostIds=${p1}`),
  );
  assert.equal(second.mentions.length, 1);
  assert.equal(second.mentions[0].postId, p2);
  assert.equal((await mem.get(p2)).status, 'waking');

  // Passing excludePostIds=p1,p2,p3 skips waking p1/p2 AND pending p3 -> returns empty.
  const empty = await api.wait(
    caller,
    new URLSearchParams(`responder=poller&timeout=0&excludePostIds=${p1},${p2},${p3}`),
  );
  assert.deepEqual(empty, { mentions: [] });
  assert.equal((await mem.get(p3)).status, 'pending');

  // Rejects >32 ids or unsafe characters with 400.
  const tooMany = Array.from({ length: 33 }, (_, i) => `post-${i}`).join(',');
  await assert.rejects(
    api.wait(caller, new URLSearchParams(`responder=poller&timeout=0&excludePostIds=${tooMany}`)),
    (err) => err.status === 400,
  );
  await assert.rejects(
    api.wait(
      caller,
      new URLSearchParams('responder=poller&timeout=0&excludePostIds=bad%20id,ok-id'),
    ),
    (err) => err.status === 400,
  );
  now += 1000;
});

test('renew extends wakingUntil for active waking holds and fails closed after wake expiry', async () => {
  let now = Date.parse('2026-12-19T12:00:00.000Z');
  const mem = new MemoryMentionQueue({ now: () => now });
  const p1 = 'd'.repeat(26);
  await mem.enqueue({
    id: 'row-wake-renew',
    postId: p1,
    rule: 'hub',
    mention: 'bot',
    rootId: p1,
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'admin',
    text: 'slow boot',
    mode: 'responders',
  });
  const api = new MentionQueueApi({
    store: mem,
    config: {
      enabled: true,
      rules: [
        {
          name: 'hub',
          responders: [{ name: 'poller', afterSeconds: 0, route: { type: 'queue' } }],
        },
      ],
      queue: {
        callers: [
          {
            kind: 'service-account',
            clientId: 'poller-client',
            responder: 'poller',
            scopes: ['mentions:wait', 'mentions:ack'],
          },
        ],
      },
    },
    audit: { append: async () => {} },
    now: () => now,
    sleep: async () => {},
  });
  const caller = {
    kind: 'service-account',
    client: 'poller-client',
    scopes: ['mentions:wait', 'mentions:ack'],
  };

  await api.wait(caller, new URLSearchParams('responder=poller&timeout=0'));
  const initialUntil = Date.parse((await mem.get(p1)).wakingUntil);
  assert.equal(initialUntil, now + 60_000);

  // Renew at +40s extends wakingUntil to +100s (so +70s does NOT trigger wake_expired!).
  now += 40_000;
  const renewed = await api.ack(caller, { postId: p1, responder: 'poller', action: 'renew' });
  assert.equal(renewed.status, 'waking');
  const extendedUntil = Date.parse((await mem.get(p1)).wakingUntil);
  assert.equal(extendedUntil, now + 60_000);

  // At +70s from initial reserve (30s after renew), wait still sees valid waking hold (no wake_expired).
  now += 30_000;
  const stillWaking = await api.wait(caller, new URLSearchParams('responder=poller&timeout=0'));
  assert.equal(stillWaking.mentions[0].postId, p1);
  assert.equal((await mem.get(p1)).status, 'waking');

  // Once past extended wakingUntil without another renew, renew fails closed (409).
  now += 35_000;
  await assert.rejects(
    api.ack(caller, { postId: p1, responder: 'poller', action: 'renew' }),
    (err) => err.status === 409,
  );

  // PostgreSQL renew extends waking_until on waking rows and rejects expired waking holds.
  const pgQueries = [];
  const pgQueue = new MentionQueue({
    pool: {
      query: async (sql, params) => {
        pgQueries.push({ sql, params });
        if (/^UPDATE mention_queue/.test(sql.trim())) {
          return {
            rows: [
              { id: 'pg-wake-1', post_id: p1, status: 'waking', responder: 'poller', caps: null },
            ],
          };
        }
        return { rows: [] };
      },
    },
  });
  const pgRenew = await pgQueue.renew({ postId: p1, responder: 'poller', now });
  assert.equal(pgRenew.ok, true);
  assert.match(pgQueries[0].sql, /waking_until = CASE/);
  assert.match(pgQueries[0].sql, /waking_until > \$5::timestamptz/);
});

test('release with defer: true returns a waking hold to pending without marking responder failed', async () => {
  const now = Date.parse('2026-12-19T12:00:00.000Z');
  const mem = new MemoryMentionQueue({ now: () => now });
  const p1 = 'e'.repeat(26);
  await mem.enqueue({
    id: 'row-defer-1',
    postId: p1,
    rule: 'hub',
    mention: 'bot',
    rootId: p1,
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'admin',
    text: 'busy thread followup',
    mode: 'responders',
  });
  const api = new MentionQueueApi({
    store: mem,
    config: {
      enabled: true,
      rules: [
        {
          name: 'hub',
          responders: [{ name: 'poller', afterSeconds: 0, route: { type: 'queue' } }],
        },
      ],
      queue: {
        callers: [
          {
            kind: 'service-account',
            clientId: 'poller-client',
            responder: 'poller',
            scopes: ['mentions:wait', 'mentions:ack'],
          },
        ],
      },
    },
    audit: { append: async () => {} },
    now: () => now,
    sleep: async () => {},
  });
  const caller = {
    kind: 'service-account',
    client: 'poller-client',
    scopes: ['mentions:wait', 'mentions:ack'],
  };

  await api.wait(caller, new URLSearchParams('responder=poller&timeout=0'));
  const deferred = await api.release(caller, { postId: p1, responder: 'poller', defer: true });
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.status, 'pending');
  const row = await mem.get(p1);
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts.poller, undefined);

  // Same responder can immediately re-claim the deferred row later!
  const reclaimed = await api.wait(caller, new URLSearchParams('responder=poller&timeout=0'));
  assert.equal(reclaimed.mentions.length, 1);
  assert.equal(reclaimed.mentions[0].postId, p1);
});

test('default webhook delivery includes approval.resumed without an opt-in kind', () => {
  const row = responderRow(
    {
      responders: [{ name: 'codex', route: { type: 'webhook' }, kinds: ['mention'] }],
    },
    { kind: 'approval.resumed', attempts: {} },
  );
  assert.equal(row.attempts.codex, undefined);
});
