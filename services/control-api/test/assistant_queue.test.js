import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assistantWorkQueueConfig, parseAssistantQueueConfig } from '../src/config.js';
import { MemoryMentionQueue, MentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import {
  createMentionHook,
  parseMentionRouterConfig,
  verifyMentionSignature,
} from '../src/mention-router.js';
import { FakeAudit } from './fakes.js';

const caller = { kind: 'hub-agent', persona: 'hub-admin-assistant', scopes: [] };
const postId = `turn:${'a'.repeat(24)}`;
const env = { ASSISTANT_QUEUE_ENABLED: 'true' };
function fixture(provider = 'teams') {
  const config = { ...parseAssistantQueueConfig(env), assistantQueueEnabled: true };
  const store = new MemoryMentionQueue();
  const api = new MentionQueueApi({
    store,
    config,
    hubChatProvider: provider,
    audit: new FakeAudit(),
  });
  return { config, store, api };
}
async function seed(store) {
  await store.enqueue({
    id: 'turn-id',
    postId,
    kind: 'turn',
    door: 'fixture',
    envelope: { text: 'private turn text' },
    rule: 'fixture',
    mention: 'hub-admin-assistant',
    rootId: 'conversation-hash',
    channelId: 'fixture',
    userId: 'subject',
    userName: 'admin',
    text: '',
    mode: 'fanout',
  });
}
const query = (kinds) =>
  new URLSearchParams({ responder: 'fixture', timeout: '0', ...(kinds ? { kinds } : {}) });

test('assistant queue defaults off and reports door config errors by name', () => {
  assert.equal(parseAssistantQueueConfig({}).enabled, false);
  assert.throws(
    () =>
      parseAssistantQueueConfig({
        ...env,
        ASSISTANT_QUEUE_DOORS: JSON.stringify({
          fixture: {
            enabled: true,
            responders: [{ name: 'bad', priority: 1, route: { type: 'invalid' } }],
          },
        }),
      }),
    /ASSISTANT_QUEUE_DOORS/,
  );
});

test('enabled queue supports Teams and none, and default waits never take turns', async () => {
  for (const provider of ['teams', 'none']) {
    const { api, store } = fixture(provider);
    assert.deepEqual(await api.wait(caller, query()), { mentions: [] });
    assert.equal(
      (await api.heartbeat(caller, { responder: 'fixture', status: 'up' })).status,
      'up',
    );
    await seed(store);
    assert.equal((await store.get(postId)).kind, 'turn');
    assert.deepEqual(await api.wait(caller, query()), { mentions: [] });
    const waited = (await api.wait(caller, query('turn'))).mentions[0];
    assert.equal(waited.turnId, 'turn-id');
    assert.equal(waited.door, 'fixture');
    assert.equal(JSON.stringify(waited).includes('private turn text'), false);
    assert.equal(Object.hasOwn(waited, 'text'), false);
    assert.equal((await store.get(postId)).status, 'waking');
    assert.equal(
      (await api.ack(caller, { postId, responder: 'fixture', action: 'ack' })).status,
      'acked',
    );
    await api.release(caller, { postId, responder: 'fixture' });
    assert.equal((await store.get(postId)).status, 'pending');
  }
});

test('turn lists omit all content, claims do not react or guard Mattermost roots', async () => {
  const { api, store } = fixture();
  api.fetchImpl = async () => {
    assert.fail('a turn must not call Mattermost');
  };
  api.mattermost = { url: 'https://chat.example.test', token: 'fixture' };
  api.reactToClaim = async () => assert.fail('a turn must not use the reaction helper');
  await seed(store);
  const row = (await api.list(caller, {})).mentions[0];
  assert.equal(row.turnId, 'turn-id');
  assert.equal(row.door, 'fixture');
  for (const key of ['text', 'body', 'envelope']) assert.equal(Object.hasOwn(row, key), false);
  assert.equal(store.rows.get(postId).envelope.text, 'private turn text');
  await api.ack(caller, { postId, responder: 'fixture', action: 'ack' });
  await api.ack(caller, { postId, responder: 'fixture', action: 'renew' });
  await api.guardRootPost(caller, { channel: 'fixture', message: 'root', username: 'fixture' });
});

test('turn post ids must have the synthetic form', async () => {
  const { store } = fixture();
  await assert.rejects(store.enqueue({ kind: 'turn', postId: 'invalid' }), /24 hex/);
});

test('turn webhook miss advances the door ladder and webhook entries must opt in', async () => {
  for (const optedIn of [false, true]) {
    const doorEnv = {
      ...env,
      MENTION_ROUTER_SIGNING_SECRET: 's'.repeat(40),
      ASSISTANT_QUEUE_DOORS: JSON.stringify({
        fixture: {
          enabled: true,
          responders: [
            {
              name: 'webhook',
              priority: 1,
              route: 'webhook',
              url: 'https://hooks.example.test/turn',
              ...(optedIn ? { kinds: ['turn'] } : {}),
            },
            { name: 'fixture', priority: 2, after: '120s', route: 'queue' },
          ],
        },
      }),
    };
    const config = assistantWorkQueueConfig(
      parseMentionRouterConfig({}),
      parseAssistantQueueConfig(doorEnv),
    );
    const store = new MemoryMentionQueue();
    await seed(store);
    store.rows.get(postId).mode = 'responders';
    const api = new MentionQueueApi({
      store,
      config,
      hubChatProvider: 'teams',
      audit: new FakeAudit(),
    });
    const calls = [];
    const secret = 's'.repeat(40);
    const hook = createMentionHook({
      config: { enabled: false, rules: [], signingSecret: secret },
      queueConfig: config,
      queue: store,
      audit: new FakeAudit(),
      fetchImpl: async (_url, init) => {
        calls.push(init);
        return { ok: false, status: 503 };
      },
    });
    if (optedIn) assert.deepEqual(await api.wait(caller, query('turn')), { mentions: [] });
    await hook.sweep();
    assert.equal(calls.length, optedIn ? 1 : 0);
    if (optedIn) {
      const sent = JSON.parse(calls[0].body);
      assert.deepEqual(
        Object.keys(sent).sort(),
        ['schema', 'deliveryId', 'kind', 'rule', 'postId', 'turnId', 'door'].sort(),
      );
      assert.equal(sent.schema, 'axle.work.v1');
      assert.equal(sent.turnId, 'turn-id');
      assert.equal(sent.door, 'fixture');
      assert.equal(
        verifyMentionSignature({
          secret,
          timestamp: calls[0].headers['x-axle-timestamp'],
          rawBody: calls[0].body,
          signature: calls[0].headers['x-axle-signature'],
        }),
        true,
      );
      assert.equal((await store.get(postId)).attempts.webhook, 'missed');
    }
    assert.equal((await api.wait(caller, query('turn'))).mentions[0].turnId, 'turn-id');
    await api.ack(caller, { postId, responder: 'fixture', action: 'ack' });
    await api.beginReply(caller, { postId, responder: 'fixture' });
    await api.finishReply(caller, { postId, responder: 'fixture' }, 'reply-id');
    await assert.rejects(
      api.beginReply(caller, { postId, responder: 'fixture' }),
      (err) => err.status === 409,
    );
  }
});

test('enabling doors preserves the router queue settings and callers', () => {
  const router = parseMentionRouterConfig({
    MENTION_ROUTER_QUEUE_MAX_PENDING: '7',
    MENTION_ROUTER_QUEUE_MAX_WAIT_SECONDS: '0',
    MENTION_ROUTER_QUEUE_CALLERS: '[]',
  });
  router.enabled = true;
  const assistant = parseAssistantQueueConfig(env);
  const merged = assistantWorkQueueConfig(router, assistant);
  assert.equal(merged.queue, router.queue);
  assert.equal(merged.queue.maxPending, 7);
  assert.deepEqual(merged.queue.callers, []);
  assert.equal(
    assistantWorkQueueConfig({ ...router, enabled: false }, assistant).queue,
    assistant.queue,
  );
  assert.equal(assistantWorkQueueConfig(router, { ...assistant, enabled: false }), router);
});

test('disabled assistant queue preserves the provider 409 and queue authorization', async () => {
  const config = assistantWorkQueueConfig(
    parseMentionRouterConfig({}),
    parseAssistantQueueConfig({}),
  );
  const api = new MentionQueueApi({
    store: new MemoryMentionQueue(),
    config,
    hubChatProvider: 'teams',
    audit: new FakeAudit(),
  });
  await assert.rejects(
    api.wait(caller, query()),
    (err) => err.status === 409 && err.details.code === 'unsupported_on_hub',
  );
  const enabled = fixture().api;
  await assert.rejects(
    enabled.wait({ ...caller, persona: 'unlisted' }, query()),
    (err) => err.status === 403,
  );
  await assert.rejects(enabled.wait(caller, query('unknown')), (err) => err.status === 400);
});

test('admin may release and reassign turns on Teams', async () => {
  const { api, store, config } = fixture();
  config.rules = [
    {
      name: 'fixture',
      door: 'fixture',
      responders: [{ name: 'fixture', priority: 1, afterSeconds: 0, route: { type: 'queue' } }],
    },
  ];
  await seed(store);
  store.rows.get(postId).mode = 'responders';
  const admin = {
    kind: 'human',
    binding: 'hub',
    role: 'hub-admin',
    email: 'admin@example.test',
    scopes: [],
  };
  await api.wait(caller, query('turn'));
  assert.equal((await api.admin(admin, { postId, action: 'release' })).status, 'pending');
  assert.equal(
    (await api.admin(admin, { postId, action: 'reassign', responder: 'fixture' })).responder,
    'fixture',
  );
});

test('Postgres stores a turn envelope separately and maps turn metadata without content', async () => {
  let saved;
  const store = new MentionQueue({
    pool: {
      query: async (sql, params = []) => {
        if (/DELETE FROM/.test(sql)) return { rows: [], rowCount: 0 };
        if (/count\(\*\)/.test(sql)) return { rows: [{ n: 0 }] };
        if (/INSERT INTO/.test(sql)) {
          const columns = sql
            .match(/mention_queue \(([\s\S]+?)\) VALUES/)[1]
            .split(',')
            .map((s) => s.trim());
          const values = sql.match(/VALUES \((.+?)\)/)[1].split(',');
          saved = Object.fromEntries(
            columns.map((name, i) => [
              name,
              values[i].startsWith('$')
                ? params[Number(values[i].slice(1)) - 1]
                : values[i].replaceAll("'", ''),
            ]),
          );
          return { rows: [{ id: saved.id }] };
        }
        return { rows: [saved] };
      },
    },
  });
  await seed(store);
  assert.equal(saved.kind, 'turn');
  assert.equal(saved.post_id, postId);
  assert.equal(saved.door, 'fixture');
  assert.equal(saved.body, '');
  assert.deepEqual(JSON.parse(saved.envelope), { text: 'private turn text' });
  for (const name of ['reply_body', 'reply_state', 'closed_reason'])
    assert.equal(saved[name], null);
  const row = await store.get(postId);
  assert.equal(row.turnId, 'turn-id');
  assert.equal(row.door, 'fixture');
  for (const name of ['text', 'body', 'envelope']) assert.equal(Object.hasOwn(row, name), false);
});

test('door config validates responders, limits, secrets, and colliding rule names', () => {
  for (const responders of [
    false,
    {},
    [],
    [{ name: 'bad', priority: 1, after: 'bad', route: 'queue' }],
  ]) {
    assert.throws(
      () =>
        parseAssistantQueueConfig({
          ...env,
          ASSISTANT_QUEUE_DOORS: JSON.stringify({ fixture: { enabled: true, responders } }),
        }),
      /ASSISTANT_QUEUE_DOORS/,
    );
  }
  assert.throws(
    () => parseAssistantQueueConfig({ ...env, ASSISTANT_QUEUE_MAX_PENDING: '0' }),
    /ASSISTANT_QUEUE_MAX_PENDING/,
  );
  assert.throws(
    () => parseAssistantQueueConfig({ ...env, ASSISTANT_QUEUE_CALLERS: '{}' }),
    /ASSISTANT_QUEUE_CALLERS/,
  );
  assert.throws(
    () =>
      parseAssistantQueueConfig({
        ...env,
        ASSISTANT_QUEUE_DOORS: JSON.stringify({
          fixture: {
            enabled: true,
            responders: [
              {
                name: 'webhook',
                priority: 1,
                route: 'webhook',
                url: 'https://hooks.example.test/turn',
              },
            ],
          },
        }),
      }),
    /MENTION_ROUTER_SIGNING_SECRET/,
  );
  const assistant = parseAssistantQueueConfig({
    ...env,
    ASSISTANT_QUEUE_DOORS: '{"fixture":{"enabled":true}}',
  });
  assert.throws(
    () => assistantWorkQueueConfig({ enabled: true, rules: [{ name: 'fixture' }] }, assistant),
    /duplicates/,
  );
});

test('a turn backlog does not hide mentions from an old poller', async () => {
  const { api, store } = fixture();
  for (let i = 0; i < 101; i += 1) {
    await store.enqueue({
      id: `turn-${i}`,
      postId: `turn:${i.toString(16).padStart(24, '0')}`,
      kind: 'turn',
      rule: 'fixture',
    });
  }
  const mentionId = 'm'.repeat(26);
  await store.enqueue({ id: 'mention', postId: mentionId, kind: 'mention', rule: 'fixture' });
  assert.equal((await api.wait(caller, query())).mentions[0].postId, mentionId);
});
