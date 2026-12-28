import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { auditListFilter, buildRouter, createHandler } from '../src/app.js';
import { AdapterRegistry } from '../src/assistant/adapters.js';
import {
  envelopeFromRow,
  humanActor,
  humanPrincipalMatchesPolicy,
  normalizePolicyPrincipalEmail,
  parseHumanActorEmail,
} from '../src/assistant/envelope.js';
import { AssistantTurns, TurnStore } from '../src/assistant/turns.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { assistantWorkQueueConfig, parseAssistantQueueConfig } from '../src/config.js';
import { MemoryMentionQueue, MentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { createMentionHook, mentionDeliveryPayload } from '../src/mention-router.js';
import { OidcVerifier } from '../src/oidc.js';
import { FakeAudit } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const person = {
  kind: 'human',
  binding: 'hub',
  role: 'hub-admin',
  email: 'admin@example.test',
  subject: 'subject',
  client: 'fixture-client',
  authorizedParty: 'fixture-client',
  audiences: ['fixture-audience'],
};
const input = {
  conversationId: 'chat',
  messageId: 'message',
  replyId: 'reply',
  text: 'private message',
};
function fixture(extra = {}) {
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      fixture: {
        enabled: true,
        clientId: 'fixture-client',
        audience: 'fixture-audience',
        responders: [{ name: 'poller', priority: 1, route: 'queue' }],
      },
    }),
  });
  Object.assign(config, extra);
  const queue = new MemoryMentionQueue();
  const audit = new FakeAudit();
  const adapters = new AdapterRegistry();
  adapters.register('fixture', {
    capabilities: { reply: true, attachments: false, progress: false },
  });
  const store = new TurnStore({ queue });
  const api = new AssistantTurns({ config, store, adapters, audit });
  return { api, config, store, queue, audit, adapters };
}
const create = (api, principal, body, door = 'fixture') => api.create(principal, body, door);
async function online(f) {
  await f.queue.setHealth('poller', 'up', new Date().toISOString());
}

test('flag off and disabled doors are 404 without rows', async () => {
  for (const extra of [{ enabled: false }, { rules: [] }]) {
    const f = fixture(extra);
    await assert.rejects(create(f.api, person, input), (e) => e.status === 404);
    assert.equal(f.queue.rows.size, 0);
  }
});

test('create returns a single-use-disclosed handle and retries return the original turn without quota', async () => {
  const f = fixture();
  await online(f);
  const first = await create(f.api, person, input);
  assert.ok(first.handle.length >= 43);
  assert.equal(first.state, 'queued');
  const repeat = await create(f.api, person, input);
  assert.equal(repeat.turnId, first.turnId);
  assert.equal(Object.hasOwn(repeat, 'handle'), false);
  assert.equal(f.queue.rows.size, 1);
});

test('non-human, non-admin, tenant, wrong audience/client, and assistant principals write no row', async () => {
  for (const principal of [
    null,
    { kind: 'hub' },
    { kind: 'hub-agent' },
    { kind: 'service-account' },
    { kind: 'tenant' },
    { ...person, role: 'operator' },
    { ...person, binding: 'tenant:fixture' },
    { ...person, audiences: ['control-api'] },
    { ...person, authorizedParty: 'other-client' },
    { ...person, authorizedParty: '' },
  ]) {
    const f = fixture();
    await online(f);
    await assert.rejects(create(f.api, principal, input), (e) => e.status === 403);
    assert.equal(f.queue.rows.size, 0);
  }
  const f = fixture({ assistantAccounts: ['human:admin@example.test'] });
  await online(f);
  await assert.rejects(create(f.api, person, input), /assistant account/);
  assert.equal(f.queue.rows.size, 0);
});

test('seventh turn per minute is rate limited across doors; repeats do not consume the cap', async () => {
  const f = fixture();
  await online(f);
  const first = await create(f.api, person, input);
  for (let i = 1; i < 6; i++) await create(f.api, person, { ...input, replyId: `reply-${i}` });
  for (let i = 0; i < 7; i++)
    assert.equal((await create(f.api, person, input)).turnId, first.turnId);
  f.config.rules.push({ ...f.config.rules[0], name: 'second', door: 'second' });
  f.adapters.register('second', { capabilities: { reply: true } });
  await assert.rejects(
    create(f.api, person, { ...input, replyId: 'seventh' }, 'second'),
    (e) => e.status === 429 && e.details.reason === 'rate',
  );
  assert.equal(f.queue.rows.size, 6);
  assert.equal(
    await f.store.dailyCount('human:admin@example.test', new Date().toISOString().slice(0, 10)),
    6,
  );
});

test('daily cap survives a new turn store and API instance', async () => {
  const f = fixture({ limits: { turnsPerDay: 1 } });
  await online(f);
  const first = await create(f.api, person, input);
  const api = new AssistantTurns({
    config: f.config,
    store: new TurnStore({ queue: f.queue }),
    adapters: f.adapters,
    audit: f.audit,
  });
  assert.equal((await create(api, person, input)).turnId, first.turnId);
  await assert.rejects(
    create(api, person, { ...input, replyId: 'next' }),
    (e) => e.status === 429 && e.details.reason === 'daily_cap',
  );
  assert.equal(f.queue.rows.size, 1);
});

test('offline refuses without rows; fresh poll health, held claims and webhooks distinguish online and busy', async () => {
  for (const report of [
    null,
    { status: 'up', reportedAt: new Date(Date.now() - 100000).toISOString() },
    { status: 'down', reportedAt: new Date().toISOString() },
    { status: 'quota', reportedAt: new Date().toISOString() },
  ]) {
    const f = fixture();
    if (report) f.queue.health.set('poller', report);
    await assert.rejects(create(f.api, person, input), (e) => e.details.reason === 'offline');
    assert.equal(f.queue.rows.size, 0);
  }
  const f = fixture();
  // A claim remains evidence of availability even without a fresh heartbeat.
  f.queue.rows.set('held', {
    status: 'acked',
    responder: 'poller',
    ackedAt: new Date().toISOString(),
    receivedAt: new Date().toISOString(),
  });
  assert.equal((await create(f.api, person, input)).state, 'busy');
  const g = fixture();
  g.config.rules[0].responders[0].route.type = 'webhook';
  await assert.rejects(create(g.api, person, input), (e) => e.details.reason === 'offline');
  g.config.rules[0].responders[0].kinds = ['turn'];
  assert.equal((await create(g.api, person, input)).state, 'queued');
  await g.queue.setHealth('poller', 'quota', new Date().toISOString());
  await assert.rejects(
    create(g.api, person, { ...input, replyId: 'next' }),
    (e) => e.details.reason === 'offline',
  );
});

test('a new reply id in the same conversation creates a new turn and independent handle', async () => {
  const f = fixture();
  await online(f);
  const a = await create(f.api, person, input);
  const b = await create(f.api, person, { ...input, replyId: 'regenerated' });
  assert.notEqual(a.turnId, b.turnId);
  assert.notEqual(a.handle, b.handle);
  assert.equal(f.queue.rows.size, 2);
  assert.deepEqual(await f.api.read(a.turnId, a.handle), {
    turnId: a.turnId,
    state: 'pending',
    responder: null,
    reply: null,
  });
  await assert.rejects(f.api.read(a.turnId, b.handle), (e) => e.status === 403);
  const row = [...f.queue.rows.values()][0];
  assert.match(row.handleHash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.handleHash, a.handle);
  row.status = 'acked';
  row.responder = 'poller';
  row.replyBody = 'not yet exposed';
  assert.deepEqual(await f.api.read(a.turnId, a.handle), {
    turnId: a.turnId,
    state: 'acked',
    responder: 'poller',
    reply: null,
  });
  f.queue.rows.delete(row.postId);
  await assert.rejects(f.api.read(a.turnId, a.handle), (e) => e.status === 403);
});

test('received audit contains textBytes and excludes text, conversation, and handle', async () => {
  const f = fixture();
  await online(f);
  const out = await create(f.api, person, {
    ...input,
    text: 'private 🐈',
    conversation: [{ role: 'user', text: 'earlier secret' }],
  });
  const serialized = JSON.stringify(f.audit);
  assert.equal(serialized.includes('private'), false);
  assert.equal(serialized.includes('earlier secret'), false);
  assert.equal(serialized.includes(out.handle), false);
  assert.match(serialized, /"textBytes":12/);
  assert.equal(serialized.includes('"text":'), false);
});

test('fixture adapter snapshots capabilities, fills existing columns, and uses unchanged claim functions', async () => {
  const f = fixture();
  await online(f);
  const turn = await create(f.api, person, input);
  const row = [...f.queue.rows.values()][0];
  assert.equal(row.id, turn.turnId);
  assert.match(row.postId, /^turn:[0-9a-f]{24}$/);
  assert.equal(row.mode, 'responders');
  assert.equal(row.text, '');
  assert.equal(row.userId, person.subject);
  assert.equal(row.userName, person.email);
  assert.equal(row.channelId, 'fixture');
  assert.match(row.rootId, /^[0-9a-f]{64}$/);
  assert.equal(row.envelope.actor.principal, 'human:admin@example.test');
  assert.equal(row.envelope.untrusted, true);
  assert.deepEqual(row.envelope.capabilities, f.adapters.get('fixture').capabilities);
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubChatProvider: 'none',
    audit: f.audit,
  });
  const caller = { kind: 'hub-agent', persona: 'hub-admin-assistant', scopes: [] };
  const wait = await queueApi.wait(
    caller,
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  assert.equal(wait.mentions[0].turnId, turn.turnId);
  assert.equal(Object.hasOwn(wait.mentions[0], 'text'), false);
  await queueApi.ack(caller, { postId: row.postId, responder: 'poller', action: 'ack' });
  assert.equal((await f.api.read(turn.turnId, turn.handle)).responder, 'poller');
});

test('input authority, malformed context, and disabled attachments are refused; context is bounded', async () => {
  const f = fixture();
  await online(f);
  for (const fields of [
    { role: 'hub-admin' },
    { principal: person },
    { capabilities: {} },
    { turnId: 'chosen' },
    { textTruncated: true },
    { conversation: [{ role: 'system', text: 'authority' }] },
    { attachments: [{ id: 'file' }] },
    { replyId: '' },
  ])
    await assert.rejects(create(f.api, person, { ...input, ...fields }), (e) => e.status === 400);
  assert.equal(f.queue.rows.size, 0);
  await create(f.api, person, {
    ...input,
    text: 'x'.repeat(9000),
    conversation: Array.from({ length: 24 }, (_, i) => ({
      role: 'user',
      text: `${i}`.padEnd(8001, 'x'),
    })),
  });
  const envelope = [...f.queue.rows.values()][0].envelope;
  assert.equal(envelope.text.length, 8000);
  assert.equal(envelope.textTruncated, true);
  assert.equal(envelope.conversation.length, 4);
  assert.ok(envelope.conversation[0].text.startsWith('20'));
});

test('concurrent duplicate creates disclose one handle and count one turn; another user cannot recover a turn', async () => {
  const f = fixture();
  await online(f);
  const results = await Promise.all(Array.from({ length: 10 }, () => create(f.api, person, input)));
  assert.equal(new Set(results.map((result) => result.turnId)).size, 1);
  assert.equal(results.filter((result) => result.handle).length, 1);
  assert.equal(
    await f.store.dailyCount('human:admin@example.test', new Date().toISOString().slice(0, 10)),
    1,
  );
  await assert.rejects(
    create(f.api, { ...person, email: 'other@example.test' }, input),
    (e) => e.status === 403,
  );
});

test('malformed door identity fails configuration; empty identity refuses at request time', async () => {
  for (const field of ['clientId', 'audience']) {
    assert.throws(
      () =>
        parseAssistantQueueConfig({
          ASSISTANT_QUEUE_DOORS: JSON.stringify({
            fixture: { enabled: true, [field]: 'bad value' },
          }),
        }),
      /malformed/,
    );
    const f = fixture();
    f.config.rules[0][field] = '';
    await assert.rejects(create(f.api, person, input), (e) => e.status === 403);
    assert.equal(f.queue.rows.size, 0);
  }
  for (const [key, value] of [
    ['TURNS_PER_MINUTE', '2.5'],
    ['TURNS_PER_MINUTE', '2junk'],
    ['TURNS_PER_MINUTE', '7'],
    ['TURNS_PER_DAY', '101'],
    ['MAX_TURN_SECONDS', '0'],
    ['CONVERSATION_CHARACTERS', '32001'],
  ])
    assert.throws(
      () => parseAssistantQueueConfig({ [`ASSISTANT_QUEUE_${key}`]: value }),
      /ASSISTANT_QUEUE/,
    );
  assert.throws(
    () => parseAssistantQueueConfig({ ASSISTANT_QUEUE_ASSISTANT_ACCOUNTS: '["bot"]' }),
    /human principals/,
  );
});

const signingKey = makeKey();
const tenantSigningKey = makeKey();
function handlerFor(f) {
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [signingKey], [ACME_JWKS]: [tenantSigningKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: 'hub-secret',
    oidc,
    lookupTenantToken: async (hash) =>
      hash === sha256Hex('agent-secret') ? { kind: 'hub-agent', persona: 'fixture' } : null,
  });
  return createHandler({
    router: buildRouter({ assistantTurns: f.api }),
    authenticator,
    readiness: async () => true,
  });
}
async function request(
  handler,
  {
    method = 'POST',
    path = '/api/hub/assistant/turns',
    token,
    body = input,
    handle,
    door = 'fixture',
    stream,
  } = {},
) {
  const req =
    stream || Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.url = path;
  req.headers = {
    ...(door == null ? {} : { 'x-assistant-door': door }),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(handle ? { 'x-assistant-turn-handle': handle } : {}),
  };
  let data;
  const res = {
    status: 200,
    headers: {},
    setHeader(key, value) {
      this.headers[key] = value;
    },
    writeHead(status, headers) {
      this.status = status;
      Object.assign(this.headers, headers);
    },
    end(value) {
      data = value;
    },
    once() {},
  };
  await handler(req, res);
  return { status: res.status, headers: res.headers, body: JSON.parse(data) };
}
const turnToken = (over = {}, key = signingKey) =>
  mint(
    key,
    claims({ aud: 'fixture-audience', azp: 'fixture-client', email: person.email, ...over }),
  );

test('HTTP identity refusals use verified claims and leave the queue empty', async () => {
  for (const token of [
    undefined,
    'hub-secret',
    'agent-secret',
    turnToken({ groups: [] }),
    turnToken({ iss: ACME_ISSUER }, tenantSigningKey),
    turnToken({ preferred_username: 'service-account-fixture-client' }),
    turnToken({ aud: 'control-api' }),
    turnToken({ azp: 'other-client' }),
    turnToken({ azp: undefined, client_id: 'fixture-client' }),
    turnToken({ amr: ['pwd'], acr: '0' }),
  ]) {
    const f = fixture();
    await online(f);
    const out = await request(handlerFor(f), { token });
    assert.ok([401, 403].includes(out.status), JSON.stringify(out));
    assert.equal(f.queue.rows.size, 0);
  }
  const f = fixture({ assistantAccounts: ['human:admin@example.test'] });
  await online(f);
  assert.equal((await request(handlerFor(f), { token: turnToken() })).status, 403);
  assert.equal(f.queue.rows.size, 0);
});

test('HTTP flags are 404, create returns a handle, read needs only that handle, and logs contain no secrets', async () => {
  const captured = [];
  const write = process.stdout.write;
  process.stdout.write = (line) => {
    captured.push(String(line));
    return true;
  };
  let turn;
  const token = turnToken();
  try {
    for (const extra of [{ enabled: false }, { rules: [] }]) {
      const f = fixture(extra);
      assert.equal(
        (await request(handlerFor(f), { token: turnToken({ aud: 'mcp-axle' }) })).status,
        404,
      );
      assert.equal(f.queue.rows.size, 0);
    }
    const f = fixture();
    await online(f);
    const handler = handlerFor(f);
    const created = await request(handler, { token });
    assert.equal(created.status, 200);
    assert.equal(created.headers['cache-control'], 'no-store');
    turn = created.body;
    const out = await request(handler, {
      method: 'GET',
      path: `/api/hub/assistant/turns/${turn.turnId}`,
      handle: turn.handle,
    });
    assert.equal(out.status, 200);
    assert.deepEqual(
      Object.keys(out.body).sort(),
      ['turnId', 'state', 'responder', 'reply'].sort(),
    );
    assert.equal(
      (
        await request(handler, {
          method: 'GET',
          path: `/api/hub/assistant/turns/${turn.turnId}`,
          token,
        })
      ).status,
      403,
    );
    assert.equal((await request(handler, { handle: turn.handle })).status, 401);
  } finally {
    process.stdout.write = write;
  }
  const logs = captured.join('');
  for (const secret of [turn.handle, token, input.text]) assert.equal(logs.includes(secret), false);
});

// A SQL fixture exercises the real Postgres store and existing enqueue together.
function postgresFixture() {
  let rows = new Map();
  let rates = new Map();
  let snapshot;
  const queries = [];
  const pool = {
    connect: async () => ({ query: pool.query, release() {} }),
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql === 'BEGIN') snapshot = { rows: structuredClone(rows), rates: new Map(rates) };
      else if (sql === 'ROLLBACK') {
        rows = snapshot.rows;
        rates = snapshot.rates;
      } else if (/SELECT count FROM assistant_rate/.test(sql))
        return {
          rows: rates.has(params.join('|')) ? [{ count: rates.get(params.join('|')) }] : [],
        };
      else if (/INSERT INTO assistant_rate/.test(sql)) {
        const key = params.join('|');
        rates.set(key, (rates.get(key) || 0) + 1);
      } else if (/FROM mention_responder_health/.test(sql))
        return { rows: [{ name: 'poller', status: 'up', reported_at: new Date() }] };
      else if (/FROM mention_queue WHERE status IN/.test(sql)) return { rows: [] };
      else if (/SELECT count\(\*\)/.test(sql)) return { rows: [{ n: rows.size }] };
      else if (/INSERT INTO mention_queue/.test(sql)) {
        const columns = sql
          .match(/mention_queue \(([\s\S]+?)\) VALUES/)[1]
          .split(',')
          .map((s) => s.trim());
        const values = sql.match(/VALUES \((.+?)\)/)[1].split(',');
        const row = Object.fromEntries(
          columns.map((key, i) => [
            key,
            values[i].startsWith('$')
              ? params[Number(values[i].slice(1)) - 1]
              : values[i].replaceAll("'", ''),
          ]),
        );
        if (rows.has(row.post_id)) return { rows: [] };
        rows.set(row.post_id, row);
        return { rows: [{ id: row.id }] };
      } else if (/UPDATE mention_queue SET turn_handle_hash/.test(sql))
        rows.get(params[0]).turn_handle_hash = params[1];
      else if (/SET reply_body = NULL,\s*reply_state = 'collected'/.test(sql)) {
        const row = [...rows.values()].find(
          (r) =>
            r.kind === 'turn' &&
            r.id === params[0] &&
            r.turn_handle_hash === params[1] &&
            r.reply_state === 'stored' &&
            r.reply_body != null,
        );
        if (!row) return { rows: [] };
        const replyBody = row.reply_body;
        row.reply_body = null;
        row.reply_state = 'collected';
        row.turn_handle_hash = null;
        return {
          rows: [
            {
              id: row.id,
              status: row.status,
              responder: row.responder || null,
              door: row.door || null,
              closedReason: row.closed_reason || null,
              replyBody,
            },
          ],
        };
      } else if (/SET reply_body = NULL,\s*reply_state = 'undelivered'/.test(sql)) {
        const [door, userId, userName, excludePostId] = params;
        const matched = [...rows.values()].filter(
          (r) =>
            r.kind === 'turn' &&
            r.door === door &&
            r.user_id === userId &&
            String(r.user_name || '').toLowerCase() === String(userName || '').toLowerCase() &&
            r.reply_state === 'stored' &&
            r.reply_body != null &&
            r.post_id !== excludePostId,
        );
        const out = matched.map((r) => {
          const replyBody = r.reply_body;
          r.reply_body = null;
          r.reply_state = 'undelivered';
          r.turn_handle_hash = null;
          return {
            id: r.id,
            replyBody,
            envelope: r.envelope,
            createdAt: r.created_at,
            receivedAt: r.received_at || r.created_at,
            responder: r.responder || null,
            closedReason: r.closed_reason || null,
          };
        });
        return { rows: out };
      } else if (/FROM mention_queue WHERE kind = 'turn'/.test(sql)) {
        const row = /AND id =/.test(sql)
          ? [...rows.values()].find((row) => row.id === params[0])
          : rows.get(params[0]);
        return {
          rows: row
            ? [
                {
                  id: row.id,
                  postId: row.post_id,
                  userId: row.user_id,
                  userName: row.user_name,
                  status: row.status,
                  responder: row.responder,
                  handleHash: row.turn_handle_hash,
                  door: row.door || null,
                  replyBody: row.reply_body ?? null,
                  replyState: row.reply_state ?? null,
                  closedReason: row.closed_reason ?? null,
                  caps: row.caps ?? null,
                },
              ]
            : [],
        };
      } else if (
        !['COMMIT', 'BEGIN', 'ROLLBACK'].includes(sql) &&
        !/pg_advisory_xact_lock|DELETE FROM mention_queue/.test(sql)
      )
        assert.fail(`unexpected SQL: ${sql}`);
      return { rows: [], rowCount: 0 };
    },
  };
  return { pool, queries, rows: () => rows, rates: () => rates };
}

test('Postgres daily counter and handle hash persist across a new queue/store; all writes share the enqueue transaction', async () => {
  const f = fixture({ limits: { turnsPerDay: 1 } });
  const db = postgresFixture();
  const store = () => new TurnStore({ queue: new MentionQueue({ pool: db.pool }) });
  const api = () =>
    new AssistantTurns({ config: f.config, store: store(), adapters: f.adapters, audit: f.audit });
  const a = await create(api(), person, input);
  const second = api();
  assert.equal((await create(second, person, input)).turnId, a.turnId);
  await assert.rejects(
    create(second, person, { ...input, replyId: 'next' }),
    (e) => e.details.reason === 'daily_cap',
  );
  assert.deepEqual(await second.read(a.turnId, a.handle), {
    turnId: a.turnId,
    state: 'pending',
    responder: null,
    reply: null,
  });
  assert.equal(db.rows().size, 1);
  assert.equal([...db.rates().values()][0], 1);
  const row = [...db.rows().values()][0];
  assert.match(row.turn_handle_hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(row).includes(a.handle), false);
  assert.ok(
    db.queries.some((query) =>
      /INSERT INTO assistant_rate \(scope, key, window_start, count\)/.test(query.sql),
    ),
  );
  assert.ok(
    db.queries.findIndex((query) => query.sql === 'BEGIN') <
      db.queries.findIndex((query) => /INSERT INTO mention_queue/.test(query.sql)),
  );
  assert.ok(
    db.queries.findIndex((query) => /INSERT INTO assistant_rate/.test(query.sql)) <
      db.queries.findIndex((query) => query.sql === 'COMMIT'),
  );
  assert.equal(JSON.stringify(db.queries).includes(a.handle), false);
});

test('failed audit rolls back the Postgres turn, handle, and daily count', async () => {
  const f = fixture();
  const db = postgresFixture();
  const store = new TurnStore({ queue: new MentionQueue({ pool: db.pool }) });
  const api = new AssistantTurns({
    config: f.config,
    store,
    adapters: f.adapters,
    audit: {
      append: async () => {
        throw new Error('audit unavailable');
      },
    },
  });
  await assert.rejects(create(api, person, input), /audit unavailable/);
  assert.equal(db.rows().size, 0);
  assert.equal(db.rates().size, 0);
  assert.equal(store.shared.limits.windows.size, 0);
});

test('create authenticates before any body consumption or flag and door response', async () => {
  for (const extra of [{ enabled: false }, {}, { rules: [] }]) {
    for (const door of ['fixture', 'unknown', '', 'bad door', null]) {
      for (const token of [undefined, 'not-a-credential', turnToken()]) {
        const f = fixture(extra);
        const stream = new Readable({
          read() {
            assert.fail('unauthenticated body was consumed');
          },
        });
        // The known enabled door can authenticate its own token; all other cases must be 401.
        if (extra.enabled !== false && !extra.rules && door === 'fixture' && token) {
          if (token !== 'not-a-credential') continue;
        }
        assert.equal((await request(handlerFor(f), { token, door, stream })).status, 401);
      }
    }
  }
  for (const extra of [{ enabled: false }, { rules: [] }]) {
    const f = fixture(extra);
    assert.equal(
      (await request(handlerFor(f), { token: turnToken({ aud: 'mcp-axle' }) })).status,
      404,
    );
  }
  const f = fixture();
  await online(f);
  assert.equal(
    (await request(handlerFor(f), { token: turnToken(), body: { ...input, door: 'fixture' } }))
      .status,
    400,
  );
});

test('same native ids from two people create two turns', async () => {
  const f = fixture();
  await online(f);
  const a = await create(f.api, person, input);
  const b = await create(
    f.api,
    { ...person, subject: 'another-subject', email: 'another@example.test' },
    input,
  );
  assert.notEqual(a.turnId, b.turnId);
  assert.equal(f.queue.rows.size, 2);
});

const refusals = (f) => f.audit.events.filter((row) => row.event === 'assistant.turn.refused');

test('all specified service refusals audit once without text, and received includes attachments', async () => {
  for (const [reason, extra, principal] of [
    ['auth', {}, { ...person, authorizedParty: 'wrong-client' }],
    ['auth', {}, { ...person, audiences: ['control-api'] }],
    ['auth', {}, { ...person, role: 'operator' }],
    ['auth', {}, { ...person, binding: 'tenant:fixture' }],
    ['auth', { assistantAccounts: ['human:admin@example.test'] }, person],
    ['disabled', { enabled: false }, person],
    ['disabled', { rules: [] }, person],
    ['offline', {}, person],
    ['rate', { limits: { turnsPerMinute: 1 } }, person],
    ['daily_cap', { limits: { turnsPerDay: 1 } }, person],
  ]) {
    const f = fixture(extra);
    if (['rate', 'daily_cap'].includes(reason)) {
      await online(f);
      await create(f.api, person, { ...input, replyId: 'first' });
    }
    await assert.rejects(create(f.api, principal, input));
    assert.equal(refusals(f).length, 1, reason);
    assert.equal(refusals(f)[0].actor, 'human:admin@example.test');
    assert.deepEqual(refusals(f)[0].data, { door: 'fixture', reason });
    assert.equal(JSON.stringify(refusals(f)).includes(input.text), false);
  }
  const f = fixture();
  await online(f);
  await create(f.api, person, input);
  assert.equal(
    f.audit.events.find((row) => row.event === 'assistant.turn.received').data.attachments,
    0,
  );
  for (const event of ['assistant.turn.received', 'assistant.turn.refused'])
    assert.equal(auditListFilter(new URLSearchParams({ event })).event, event);
});

test('boundary audits signed 403 refusals, body overflow, and disabled humans but never anonymous 401', async () => {
  for (const over of [{ groups: [] }, { amr: ['pwd'], acr: '0' }]) {
    const f = fixture();
    assert.equal((await request(handlerFor(f), { token: turnToken(over) })).status, 403);
    assert.equal(refusals(f).length, 1);
    assert.equal(refusals(f)[0].data.reason, 'auth');
    assert.equal(refusals(f)[0].data.door, 'fixture');
    assert.equal(refusals(f)[0].actor.startsWith('human:'), false);
  }
  for (const over of [{ azp: 'wrong-client' }, { aud: 'mcp-axle', iss: ACME_ISSUER }]) {
    const f = fixture();
    const token = turnToken(over, over.iss ? tenantSigningKey : signingKey);
    assert.equal((await request(handlerFor(f), { token })).status, 403);
    assert.equal(refusals(f).length, 1);
    assert.equal(refusals(f)[0].actor, 'human:admin@example.test');
  }
  const f = fixture();
  assert.equal((await request(handlerFor(f), {})).status, 401);
  assert.equal(refusals(f).length, 0);
  await online(f);
  const handler = handlerFor(f);
  // Valid context larger than the old 256 KiB limit reaches validation and enqueue.
  assert.equal(
    (
      await request(handler, {
        token: turnToken(),
        body: {
          ...input,
          conversation: Array.from({ length: 40 }, () => ({
            role: 'user',
            text: 'x'.repeat(8000),
          })),
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(handler, {
        token: turnToken(),
        body: { ...input, text: 'secret'.repeat(100000) },
      })
    ).status,
    413,
  );
  assert.equal(refusals(f).length, 1);
  assert.deepEqual(refusals(f)[0].data, { door: 'fixture', reason: 'too_large' });
  assert.equal(JSON.stringify(refusals(f)).includes('secret'), false);
  const disabled = fixture({ enabled: false });
  assert.equal(
    (await request(handlerFor(disabled), { token: turnToken({ aud: 'mcp-axle' }) })).status,
    404,
  );
  assert.equal(refusals(disabled).length, 1);
  assert.equal(refusals(disabled)[0].data.reason, 'disabled');
});

test('a failed refusal audit preserves the refusal status', async () => {
  for (const [extra, expected] of [
    [{}, 503],
    [{ enabled: false }, 404],
    [{ assistantAccounts: ['human:admin@example.test'] }, 403],
  ]) {
    const f = fixture(extra);
    f.audit.append = async () => {
      throw new Error('audit down');
    };
    await assert.rejects(create(f.api, person, input), (error) => error.status === expected);
  }
  const f = fixture();
  f.audit.append = async () => {
    throw new Error('audit down');
  };
  assert.equal((await request(handlerFor(f), { token: turnToken({ groups: [] }) })).status, 403);
  assert.equal(
    (
      await request(handlerFor(f), {
        token: turnToken(),
        body: { ...input, text: 'x'.repeat(524289) },
      })
    ).status,
    413,
  );
});

test('empty text is refused without trimming stored text', async () => {
  const f = fixture();
  await online(f);
  for (const text of ['', ' \n\t ', `${' '.repeat(8000)}truncated`])
    await assert.rejects(
      create(f.api, person, { ...input, text }),
      (error) => error.status === 400,
    );
  await create(f.api, person, { ...input, text: '  keep spaces  ' });
  assert.equal([...f.queue.rows.values()][0].envelope.text, '  keep spaces  ');
});

test('Postgres daily read and upsert bind the UTC midnight instant', async () => {
  const db = postgresFixture();
  const store = new TurnStore({ queue: new MentionQueue({ pool: db.pool }) });
  await store.dailyCount('human:admin@example.test', '2026-12-04');
  await store.incrementDaily('human:admin@example.test', '2026-12-04');
  const statements = db.queries.filter((query) => /assistant_rate/.test(query.sql));
  assert.equal(statements.length, 2);
  for (const query of statements) assert.equal(query.params[2], '2026-12-04T00:00:00.000Z');
});

test('memory and Postgres availability honor routine caps and live reservations', async () => {
  const now = Date.now();
  for (const [held, fields] of [
    [
      true,
      {
        status: 'acked',
        kind: 'routine',
        ackedAt: new Date(now - 20 * 60000).toISOString(),
        caps: { minutes: 30 },
      },
    ],
    [true, { status: 'waking', wakingUntil: new Date(now + 60000).toISOString() }],
    [false, { status: 'waking', wakingUntil: new Date(now - 60000).toISOString() }],
  ]) {
    for (const postgres of [false, true]) {
      const f = fixture();
      const row = { responder: 'poller', receivedAt: new Date(now).toISOString(), ...fields };
      if (postgres) {
        const db = postgresFixture();
        const query = db.pool.query;
        db.pool.query = async (sql, params) =>
          /FROM mention_queue WHERE status IN/.test(sql) ? { rows: [row] } : query(sql, params);
        f.api.store = new TurnStore({ queue: new MentionQueue({ pool: db.pool }) });
      } else f.queue.rows.set('held', row);
      if (held) assert.equal((await create(f.api, person, input)).state, 'busy');
      else {
        if (postgres) {
          const queue = f.api.store.queue;
          const query = queue.pool.query;
          queue.pool.query = async (sql, params) =>
            /FROM mention_responder_health/.test(sql) ? { rows: [] } : query(sql, params);
        }
        await assert.rejects(
          create(f.api, person, input),
          (error) => error.details.reason === 'offline',
        );
      }
    }
  }
});

test('assistant account and minute and daily rate comparisons ignore email casing', async () => {
  const upper = { ...person, email: 'Admin@Example.Test' };
  const f = fixture({ assistantAccounts: ['human:ADMIN@EXAMPLE.TEST'] });
  await online(f);
  await assert.rejects(create(f.api, upper, input), (error) => error.status === 403);
  for (const [limits, reason] of [
    [{ turnsPerMinute: 1 }, 'rate'],
    [{ turnsPerDay: 1 }, 'daily_cap'],
  ]) {
    const g = fixture({ limits });
    await online(g);
    await create(g.api, person, input);
    await assert.rejects(
      create(g.api, upper, { ...input, replyId: 'second' }),
      (error) => error.details.reason === reason,
    );
    assert.equal(refusals(g)[0].actor, 'human:admin@example.test');
  }
});

test('create body limit accepts exactly 512 KiB and refuses the next byte', async () => {
  const f = fixture();
  await online(f);
  const handler = handlerFor(f);
  const body = { ...input, text: '' };
  body.text = 'x'.repeat(512 * 1024 - Buffer.byteLength(JSON.stringify(body)));
  assert.equal(Buffer.byteLength(JSON.stringify(body)), 512 * 1024);
  assert.equal((await request(handler, { token: turnToken(), body })).status, 200);
  body.text += 'x';
  assert.equal((await request(handler, { token: turnToken(), body })).status, 413);
  assert.equal(refusals(f).length, 1);
  assert.equal(refusals(f)[0].data.reason, 'too_large');
});

test('read by handle remains outside bearer authentication; with the flag off the path answers 401 like any other', async () => {
  const f = fixture();
  await online(f);
  const turn = await create(f.api, person, input);
  const handler = handlerFor(f);
  const read = {
    method: 'GET',
    path: `/api/hub/assistant/turns/${turn.turnId}`,
    handle: turn.handle,
  };
  assert.equal((await request(handler, read)).status, 200);
  f.config.enabled = false;
  // Flag off: the handle opens nothing and the path is not told apart from an unknown one.
  assert.equal((await request(handler, read)).status, 401);
  assert.equal(
    (await request(handler, { method: 'GET', path: '/api/hub/no-such-route' })).status,
    401,
  );
});

const responderCaller = { kind: 'hub-agent', persona: 'hub-admin-assistant', scopes: [] };

function queueApiFor(
  f,
  { now = Date.now, hubChatProvider = 'none', mattermost = {}, fetchImpl } = {},
) {
  return new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubChatProvider,
    mattermost,
    adapters: f.adapters,
    fetchImpl,
    audit: f.audit,
    now,
  });
}

test('assistant_turn_get is holder-only and returns text, conversation, and attachments; Mattermost rows project cleanly', async () => {
  const f = fixture();
  await online(f);
  const created = await create(f.api, person, {
    ...input,
    text: 'secret user prompt',
    conversation: [
      { role: 'user', text: 'earlier question' },
      { role: 'assistant', text: 'earlier answer' },
    ],
  });
  const row = [...f.queue.rows.values()][0];
  const queueApi = queueApiFor(f);

  // Unclaimed (pending) -> refused
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_turn_get',
      arguments: { postId: row.postId, responder: 'poller' },
    }),
    (err) => err.status === 409,
  );

  // Waking (reserved by wait, not yet acked) -> refused
  await queueApi.wait(
    responderCaller,
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_turn_get',
      arguments: { postId: row.postId, responder: 'poller' },
    }),
    (err) => err.status === 409,
  );

  // Ack by poller -> non-holder refused, holder receives full envelope
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_turn_get',
      arguments: { postId: row.postId, responder: 'other-responder' },
    }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_turn_get',
      arguments: { postId: row.postId },
    }),
    (err) => err.status === 409,
  );

  const env = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: row.postId, responder: 'poller' },
  });
  assert.equal(env.schema, 'axle.assistant.turn.v1');
  assert.equal(env.turnId, created.turnId);
  assert.equal(env.postId, row.postId);
  assert.equal(env.kind, 'turn');
  assert.equal(env.door, 'fixture');
  assert.equal(env.text, 'secret user prompt');
  assert.deepEqual(env.conversation, [
    { role: 'user', text: 'earlier question' },
    { role: 'assistant', text: 'earlier answer' },
  ]);
  assert.deepEqual(env.attachments, []);
  assert.equal(env.untrusted, true);

  // Claimed Mattermost row projects to the same envelope shape without changing row or webhook body.
  const mmPostId = 'm'.repeat(26);
  await f.queue.enqueue({
    id: 'mm-row-id',
    postId: mmPostId,
    kind: 'mention',
    rule: 'assistant',
    mention: 'hub-admin-assistant',
    rootId: 'r'.repeat(26),
    channelId: 'c'.repeat(26),
    channelName: 'town-square',
    userId: 'u'.repeat(26),
    userName: 'admin',
    text: '@hub-admin-assistant check status',
    textTruncated: false,
    createdAt: '2026-12-07T12:00:00.000Z',
    mode: 'responders',
  });
  const mmRowBefore = structuredClone(f.queue.rows.get(mmPostId));
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: mmPostId, responder: 'poller', action: 'ack' },
  });
  const mmEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: mmPostId, responder: 'poller' },
  });
  assert.equal(mmEnv.schema, 'axle.assistant.turn.v1');
  assert.equal(mmEnv.turnId, 'mm-row-id');
  assert.equal(mmEnv.postId, mmPostId);
  assert.equal(mmEnv.kind, 'mention');
  assert.equal(mmEnv.door, 'mattermost');
  assert.equal(mmEnv.conversationId, 'r'.repeat(26));
  assert.equal(mmEnv.messageId, mmPostId);
  assert.deepEqual(mmEnv.actor, { principal: '', doorUserId: 'u'.repeat(26), display: 'admin' });
  assert.equal(mmEnv.text, '@hub-admin-assistant check status');
  assert.deepEqual(mmEnv.conversation, []);
  assert.deepEqual(mmEnv.attachments, []);
  assert.equal(mmEnv.untrusted, true);
  // Mattermost webhook body stays axle.mention.v1 unchanged.
  const webhookBody = mentionDeliveryPayload(
    f.queue.rows.get(mmPostId),
    { name: 'assistant', mention: 'hub-admin-assistant' },
    'delivery-1',
  );
  assert.equal(webhookBody.schema, 'axle.mention.v1');
  assert.equal(webhookBody.text, mmRowBefore.text);

  // Audit contains zero message or conversation text.
  const auditJson = JSON.stringify(f.audit.events);
  assert.equal(auditJson.includes('secret user prompt'), false);
  assert.equal(auditJson.includes('earlier question'), false);
  assert.equal(auditJson.includes('earlier answer'), false);
  assert.equal(auditJson.includes('check status'), false);
});

test('pull door stores reply, drops conversation at close, collects once via handle, drops reply body, and refuses second terminal reply', async () => {
  const f = fixture();
  await online(f);
  const created = await create(f.api, person, {
    ...input,
    text: 'private ask',
    conversation: [{ role: 'user', text: 'conversation history secret' }],
  });
  const row = [...f.queue.rows.values()][0];
  const queueApi = queueApiFor(f);
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });

  // Progress on a door with progress=false is dropped without taking the terminal slot.
  const prog = await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: {
      postId: row.postId,
      responder: 'poller',
      class: 'progress',
      text: 'still working secret',
    },
  });
  assert.equal(prog.class, 'progress');
  assert.equal(prog.delivered, false);
  assert.equal(prog.dropped, true);
  assert.equal(row.replyPostId, null);
  assert.equal(row.status, 'acked');

  // Terminal reply succeeds once, stores reply on row, drops conversation copy.
  const replied = await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: row.postId, responder: 'poller', text: 'final private reply' },
  });
  assert.equal(replied.status, 'handled');
  assert.equal(replied.class, 'terminal');
  assert.equal(replied.delivery, 'pull');
  assert.equal(row.replyState, 'stored');
  assert.equal(row.replyBody, 'final private reply');
  assert.deepEqual(row.envelope.conversation, []);
  assert.equal(JSON.stringify(row.envelope).includes('conversation history secret'), false);

  // Second terminal reply is 409; read via assistant_turn_get after close is also refused.
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_reply',
      arguments: { postId: row.postId, responder: 'poller', text: 'second reply' },
    }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_turn_get',
      arguments: { postId: row.postId, responder: 'poller' },
    }),
    (err) => err.status === 409,
  );

  // Handle GET via HTTP collects the reply once and drops replyBody and handleHash.
  const handler = handlerFor(f);
  const collected = await request(handler, {
    method: 'GET',
    path: `/api/hub/assistant/turns/${created.turnId}`,
    handle: created.handle,
  });
  assert.equal(collected.status, 200);
  assert.equal(collected.body.turnId, created.turnId);
  assert.equal(collected.body.state, 'handled');
  assert.equal(collected.body.responder, 'poller');
  assert.equal(collected.body.reply, 'final private reply');
  assert.equal(row.replyState, 'collected');
  assert.equal(row.replyBody, null);
  assert.equal(row.handleHash, null);

  // Second handle GET is refused (handle invalidated after collection).
  const again = await request(handler, {
    method: 'GET',
    path: `/api/hub/assistant/turns/${created.turnId}`,
    handle: created.handle,
  });
  assert.equal(again.status, 403);

  // Audit contains zero prompt, conversation, progress, reply text, or handle.
  const auditJson = JSON.stringify(f.audit.events);
  for (const secret of [
    'private ask',
    'conversation history secret',
    'still working secret',
    'final private reply',
    'second reply',
    created.handle,
  ]) {
    assert.equal(auditJson.includes(secret), false, `audit leaked ${secret}`);
  }
});

test('progress status updates on a progress-capable door do not consume the terminal slot', async () => {
  const f = fixture();
  f.adapters.adapters.delete('fixture');
  f.adapters.register('fixture', {
    capabilities: { reply: 'pull', attachments: false, progress: true },
  });
  await online(f);
  const created = await create(f.api, person, input);
  const row = [...f.queue.rows.values()][0];
  const queueApi = queueApiFor(f);
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });

  const prog = await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: {
      postId: row.postId,
      responder: 'poller',
      class: 'progress',
      text: 'Checking cluster status...',
    },
  });
  assert.equal(prog.delivered, true);
  assert.equal(row.replyPostId, null);
  assert.equal(row.status, 'acked');

  const midRead = await f.api.read(created.turnId, created.handle);
  assert.equal(midRead.reply, null);
  assert.equal(midRead.progress, 'Checking cluster status...');

  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: row.postId, responder: 'poller', text: 'Cluster is healthy.' },
  });
  const finalRead = await f.api.read(created.turnId, created.handle);
  assert.equal(finalRead.reply, 'Cluster is healthy.');
  assert.equal(finalRead.progress, undefined);

  // Push adapter with progress=true receives both progress and terminal via adapter.deliver.
  const deliveries = [];
  f.config.rules.push({ ...f.config.rules[0], name: 'pushdoor', door: 'pushdoor' });
  f.adapters.register('pushdoor', {
    capabilities: { reply: 'push', attachments: false, progress: true },
    deliver: async (payload) => {
      deliveries.push({ class: payload.class, text: payload.text, responder: payload.responder });
      return { replyPostId: 'pushed-id-1' };
    },
  });
  const pushedTurn = await create(f.api, person, { ...input, replyId: 'push-1' }, 'pushdoor');
  const pushedRow = [...f.queue.rows.values()].find((r) => r.id === pushedTurn.turnId);
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: pushedRow.postId, responder: 'poller', action: 'ack' },
  });
  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: pushedRow.postId, responder: 'poller', class: 'progress', text: 'Step 1' },
  });
  const pushRes = await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: pushedRow.postId, responder: 'poller', text: 'Done!' },
  });
  assert.equal(pushRes.delivery, 'push');
  assert.equal(pushRes.replyPostId, 'pushed-id-1');
  assert.equal(pushedRow.replyBody, null);
  assert.deepEqual(deliveries, [
    { class: 'progress', text: 'Step 1', responder: 'poller' },
    { class: 'terminal', text: 'Done!', responder: 'poller' },
  ]);
});

test('mattermost_reply and assistant_reply share beginReply and cannot both succeed on one row', async () => {
  // Case 1: mattermost_reply (beginReply + finishReply) first, then assistant_reply -> 409
  const f1 = fixture();
  const mm1 = 'a'.repeat(26);
  await f1.queue.enqueue({
    id: 'mm-1',
    postId: mm1,
    kind: 'mention',
    rule: 'assistant',
    mention: 'hub-admin-assistant',
    rootId: mm1,
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'admin',
    text: '@hub-admin-assistant hi',
    mode: 'responders',
  });
  const api1 = queueApiFor(f1, {
    hubChatProvider: 'mattermost',
    mattermost: { url: 'https://mm.example.test', assistantToken: 'mm-secret-token' },
    fetchImpl: async () => ({
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ id: 'reply-from-assistant' }),
    }),
  });
  await api1.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: mm1, responder: 'poller', action: 'ack' },
  });
  await api1.beginReply(responderCaller, { postId: mm1, responder: 'poller' });
  await api1.finishReply(responderCaller, { postId: mm1, responder: 'poller' }, 'mm-reply-1');
  await assert.rejects(
    api1.call(responderCaller, {
      name: 'assistant_reply',
      arguments: { postId: mm1, responder: 'poller', text: 'duplicate via assistant_reply' },
    }),
    (err) => err.status === 409,
  );

  // Case 2: assistant_reply first, then mattermost_reply (beginReply) -> 409
  const f2 = fixture();
  const mm2 = 'b'.repeat(26);
  await f2.queue.enqueue({
    id: 'mm-2',
    postId: mm2,
    kind: 'mention',
    rule: 'assistant',
    mention: 'hub-admin-assistant',
    rootId: mm2,
    channelId: 'c'.repeat(26),
    userId: 'u'.repeat(26),
    userName: 'admin',
    text: '@hub-admin-assistant hi',
    mode: 'responders',
  });
  const api2 = queueApiFor(f2, {
    hubChatProvider: 'mattermost',
    mattermost: { url: 'https://mm.example.test', assistantToken: 'mm-secret-token' },
    fetchImpl: async () => ({
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ id: 'reply-from-assistant-2' }),
    }),
  });
  await api2.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: mm2, responder: 'poller', action: 'ack' },
  });
  const res2 = await api2.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: mm2, responder: 'poller', text: 'first via assistant_reply' },
  });
  assert.equal(res2.replyPostId, 'reply-from-assistant-2');
  await assert.rejects(
    api2.beginReply(responderCaller, { postId: mm2, responder: 'poller' }),
    (err) => err.status === 409,
  );
});

test('uncollected replies return as undelivered on the same person next create on that door, never to another user, and expire at retention', async () => {
  let clock = Date.parse('2026-12-07T10:00:00.000Z');
  const now = () => clock;
  const f = fixture();
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

  // Person A creates turn 1 in chat-1 and gets a reply that nobody collects.
  const first = await create(f.api, person, {
    ...input,
    conversationId: 'chat-1',
    replyId: 'r-1',
  });
  const firstRow = [...f.queue.rows.values()][0];
  const queueApi = queueApiFor(f, { now });
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: firstRow.postId, responder: 'poller', action: 'ack' },
  });
  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: firstRow.postId, responder: 'poller', text: 'Uncollected answer 1' },
  });

  // Another person on the same door NEVER receives Person A's undelivered reply.
  const otherPerson = { ...person, subject: 'other-sub', email: 'other@example.test' };
  const otherCreate = await create(f.api, otherPerson, {
    ...input,
    conversationId: 'chat-other',
    replyId: 'r-other',
  });
  assert.deepEqual(otherCreate.undelivered, []);
  assert.equal(firstRow.replyState, 'stored');
  assert.equal(firstRow.replyBody, 'Uncollected answer 1');

  // Person A on a different door does NOT receive it either.
  f.config.rules.push({ ...f.config.rules[0], name: 'otherdoor', door: 'otherdoor' });
  f.adapters.register('otherdoor', { capabilities: { reply: 'pull', progress: false } });
  const otherDoorCreate = await create(
    f.api,
    person,
    { ...input, conversationId: 'chat-9', replyId: 'r-door' },
    'otherdoor',
  );
  assert.deepEqual(otherDoorCreate.undelivered, []);

  // Person A creates turn 2 on the SAME door in a DIFFERENT conversation -> gets undelivered reply with askedAt.
  clock += 30_000;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());
  const second = await create(f.api, person, {
    ...input,
    conversationId: 'chat-2',
    replyId: 'r-2',
  });
  assert.equal(second.undelivered.length, 1);
  assert.equal(second.undelivered[0].turnId, first.turnId);
  assert.equal(second.undelivered[0].conversationId, 'chat-1');
  assert.equal(second.undelivered[0].askedAt, '2026-12-07T10:00:00.000Z');
  assert.equal(second.undelivered[0].responder, 'poller');
  assert.equal(second.undelivered[0].reply, 'Uncollected answer 1');
  assert.equal(firstRow.replyState, 'undelivered');
  assert.equal(firstRow.replyBody, null);
  assert.equal(firstRow.handleHash, null);
  // Old handle no longer works.
  await assert.rejects(f.api.read(first.turnId, first.handle), (err) => err.status === 403);

  // Person A's next create does NOT receive turn 1 again.
  const third = await create(f.api, person, {
    ...input,
    conversationId: 'chat-3',
    replyId: 'r-3',
  });
  assert.deepEqual(third.undelivered, []);

  // Retention deletes uncollected reply with the row.
  const secondRow = [...f.queue.rows.values()].find((r) => r.id === second.turnId);
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: secondRow.postId, responder: 'poller', action: 'ack' },
  });
  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: secondRow.postId, responder: 'poller', text: 'Will expire at retention' },
  });
  clock += 169 * 3_600_000; // past 168h default retention
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());
  const afterRetention = await create(f.api, person, {
    ...input,
    conversationId: 'chat-4',
    replyId: 'r-4',
  });
  assert.deepEqual(afterRetention.undelivered, []);
  assert.equal(f.queue.rows.has(secondRow.postId), false);
});

test('Postgres collectReply and collectUndelivered clear reply_body and handle atomically', async () => {
  const f = fixture();
  const db = postgresFixture();
  const queue = new MentionQueue({ pool: db.pool });
  const store = new TurnStore({ queue });
  const api = new AssistantTurns({ config: f.config, store, adapters: f.adapters, audit: f.audit });

  const first = await create(api, person, {
    ...input,
    conversationId: 'pg-chat-1',
    replyId: 'pg-1',
  });
  const row1 = [...db.rows().values()][0];
  row1.status = 'handled';
  row1.responder = 'poller';
  row1.reply_body = 'pg stored reply';
  row1.reply_state = 'stored';
  row1.closed_reason = 'replied';

  const collected = await api.read(first.turnId, first.handle);
  assert.equal(collected.reply, 'pg stored reply');
  assert.equal(row1.reply_body, null);
  assert.equal(row1.reply_state, 'collected');
  assert.equal(row1.turn_handle_hash, null);
  await assert.rejects(api.read(first.turnId, first.handle), (err) => err.status === 403);

  // Uncollected reply returned on next create for same person
  const second = await create(api, person, {
    ...input,
    conversationId: 'pg-chat-2',
    replyId: 'pg-2',
  });
  const row2 = [...db.rows().values()].find((r) => r.id === second.turnId);
  row2.status = 'handled';
  row2.responder = 'poller';
  row2.reply_body = 'pg undelivered reply';
  row2.reply_state = 'stored';

  const third = await create(api, person, {
    ...input,
    conversationId: 'pg-chat-3',
    replyId: 'pg-3',
  });
  assert.equal(third.undelivered.length, 1);
  assert.equal(third.undelivered[0].turnId, second.turnId);
  assert.equal(third.undelivered[0].reply, 'pg undelivered reply');
  assert.equal(row2.reply_body, null);
  assert.equal(row2.reply_state, 'undelivered');
});

test('renew is refused past maxTurnSeconds even after earlier renewals', async () => {
  let clock = Date.parse('2026-12-07T10:00:00.000Z');
  const now = () => clock;
  const f = fixture({ limits: { maxTurnSeconds: 900, maxQueueSeconds: 900 } });
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

  await create(f.api, person, input);
  const row = [...f.queue.rows.values()][0];
  const queueApi = queueApiFor(f, { now });

  // Unclaimed renew -> 409
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: row.postId, responder: 'poller', action: 'renew' },
    }),
    (err) => err.status === 409,
  );

  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });

  // Another responder renew -> 409
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: row.postId, responder: 'other', action: 'renew' },
    }),
    (err) => err.status === 409,
  );

  // Renew at +500s and +800s (past 600s claimTimeoutSeconds!) both succeed.
  clock += 500_000;
  assert.equal(
    (
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: row.postId, responder: 'poller', action: 'renew' },
      })
    ).action,
    'renew',
  );
  clock += 300_000; // total 800s from initial claim
  assert.equal(
    (
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: row.postId, responder: 'poller', action: 'renew' },
      })
    ).action,
    'renew',
  );

  // At +900s from initial claim (only 100s since last renew!) -> refused past maxTurnSeconds!
  clock += 100_000;
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: row.postId, responder: 'poller', action: 'renew' },
    }),
    (err) => err.status === 409 && /maxTurnSeconds/.test(err.message),
  );
});

test('sweep closes turns with a system notice and unanswered audit on responder failure, maxQueueSeconds, and maxTurnSeconds; Mattermost rows stay unchanged', async () => {
  const cases = ['responder_failed', 'max_queue_timeout', 'max_turn_timeout'];
  for (const mode of cases) {
    let clock = Date.parse('2026-12-07T10:00:00.000Z');
    const now = () => clock;
    const f = fixture({ limits: { maxQueueSeconds: 900, maxTurnSeconds: 900 } });
    f.queue.now = now;
    f.api.now = now;
    await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

    const created = await create(f.api, person, {
      ...input,
      text: `turn secret ${mode}`,
      conversation: [{ role: 'user', text: `history secret ${mode}` }],
    });
    const turnRow = [...f.queue.rows.values()][0];

    // Also enqueue a Mattermost mention row on a 1-responder rule in the exact same state.
    const mmPostId = 'z'.repeat(26);
    const mmRule = {
      name: 'mm-rule',
      mention: 'hub-admin-assistant',
      responders: [{ name: 'poller', priority: 1, afterSeconds: 0, route: { type: 'queue' } }],
    };
    const queueConfig = {
      ...f.config,
      assistantQueueEnabled: true,
      rules: [...f.config.rules, mmRule],
    };
    await f.queue.enqueue({
      id: 'mm-row',
      postId: mmPostId,
      kind: 'mention',
      rule: 'mm-rule',
      mention: 'hub-admin-assistant',
      rootId: mmPostId,
      channelId: 'c'.repeat(26),
      userId: 'u'.repeat(26),
      userName: 'admin',
      text: '@hub-admin-assistant mm secret',
      mode: 'responders',
    });
    const mmRow = f.queue.rows.get(mmPostId);
    const queueApi = new MentionQueueApi({
      store: f.queue,
      config: queueConfig,
      adapters: f.adapters,
      audit: f.audit,
      hubChatProvider: 'mattermost',
      now,
    });
    const hook = createMentionHook({
      config: { enabled: false, rules: [mmRule], signingSecret: '' },
      queueConfig,
      queue: f.queue,
      audit: f.audit,
      now,
    });

    if (mode === 'responder_failed') {
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: turnRow.postId, responder: 'poller', action: 'ack' },
      });
      await queueApi.release(responderCaller, { postId: turnRow.postId, responder: 'poller' });
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: mmPostId, responder: 'poller', action: 'ack' },
      });
      await queueApi.release(responderCaller, { postId: mmPostId, responder: 'poller' });
    } else if (mode === 'max_queue_timeout') {
      clock += 901_000;
    } else if (mode === 'max_turn_timeout') {
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: turnRow.postId, responder: 'poller', action: 'ack' },
      });
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: mmPostId, responder: 'poller', action: 'ack' },
      });
      clock += 500_000;
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: turnRow.postId, responder: 'poller', action: 'renew' },
      });
      await queueApi.call(responderCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: mmPostId, responder: 'poller', action: 'renew' },
      });
      clock += 401_000; // total 901s since initial claim, 401s since last renew (<600s)
    }

    await hook.sweep();

    // Turn is closed with system notice, conversation dropped, reply stored for collection, audited unanswered.
    assert.equal(turnRow.status, 'handled', mode);
    assert.equal(turnRow.closedReason, 'unanswered', mode);
    assert.equal(turnRow.replyState, 'stored', mode);
    assert.ok(turnRow.replyBody.includes(created.turnId), mode);
    assert.match(turnRow.replyBody, /unanswered/i, mode);
    assert.deepEqual(turnRow.envelope.conversation, [], mode);

    // Late responder reply is refused (409).
    await assert.rejects(
      queueApi.call(responderCaller, {
        name: 'assistant_reply',
        arguments: { postId: turnRow.postId, responder: 'poller', text: 'too late' },
      }),
      (err) => err.status === 409,
    );

    // Handle read collects the system notice once.
    const collected = await f.api.read(created.turnId, created.handle);
    assert.equal(collected.state, 'handled');
    assert.equal(collected.closedReason, 'unanswered');
    assert.ok(collected.reply.includes(created.turnId));

    // Audited as unanswered with zero text or notice text.
    const unansweredAudit = f.audit.events.filter((e) => e.event === 'assistant.turn.unanswered');
    assert.equal(unansweredAudit.length, 1, mode);
    assert.equal(unansweredAudit[0].data.outcome, 'unanswered', mode);
    assert.equal(unansweredAudit[0].data.turnId, created.turnId, mode);
    const auditJson = JSON.stringify(f.audit.events);
    assert.equal(auditJson.includes(`turn secret ${mode}`), false);
    assert.equal(auditJson.includes(`history secret ${mode}`), false);
    assert.equal(auditJson.includes('This turn went unanswered'), false);

    // Mattermost mention row is left unchanged as today!
    assert.notEqual(mmRow.status, 'handled', mode);
    assert.equal(mmRow.closedReason, undefined, mode);
    assert.equal(mmRow.replyPostId, null, mode);
  }
});

test('webhook responder on a door receives ids-only axle.work.v1 and closes unanswered when sole webhook misses; tools also accept turnId', async () => {
  const secret = 'w'.repeat(40);
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    MENTION_ROUTER_SIGNING_SECRET: secret,
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      fixture: {
        enabled: true,
        clientId: 'fixture-client',
        audience: 'fixture-audience',
        responders: [
          {
            name: 'wh-only',
            priority: 1,
            route: 'webhook',
            url: 'https://hooks.example.test/turn',
            kinds: ['turn'],
          },
        ],
      },
    }),
  });
  const queue = new MemoryMentionQueue();
  const audit = new FakeAudit();
  const adapters = new AdapterRegistry();
  adapters.register('fixture', {
    capabilities: { reply: 'pull', attachments: false, progress: false },
  });
  const api = new AssistantTurns({ config, store: new TurnStore({ queue }), adapters, audit });
  const created = await create(api, person, { ...input, text: 'secret webhook turn text' });
  const row = [...queue.rows.values()][0];

  const deliveries = [];
  const hook = createMentionHook({
    config: { enabled: false, rules: [], signingSecret: secret },
    queueConfig: { ...config, assistantQueueEnabled: true },
    queue,
    audit,
    fetchImpl: async (_url, init) => {
      deliveries.push(JSON.parse(init.body));
      return { ok: false, status: 503 };
    },
  });
  await hook.sweep();

  assert.equal(deliveries.length, 1);
  assert.deepEqual(
    Object.keys(deliveries[0]).sort(),
    ['schema', 'deliveryId', 'kind', 'rule', 'postId', 'turnId', 'door'].sort(),
  );
  assert.equal(deliveries[0].schema, 'axle.work.v1');
  assert.equal(deliveries[0].kind, 'turn');
  assert.equal(deliveries[0].turnId, created.turnId);
  assert.equal(Object.hasOwn(deliveries[0], 'text'), false);

  // Because wh-only was the only responder and missed, sweep closes the turn with a notice + unanswered audit.
  assert.equal(row.status, 'handled');
  assert.equal(row.closedReason, 'unanswered');
  assert.equal(row.replyState, 'stored');
  const collected = await api.read(created.turnId, created.handle);
  assert.ok(collected.reply.includes(created.turnId));
  assert.equal(audit.events.filter((e) => e.event === 'assistant.turn.unanswered').length, 1);
  assert.equal(JSON.stringify(audit.events).includes('secret webhook turn text'), false);

  // Verify assistant_turn_get and assistant_reply also work when addressed by turn id (not postId).
  const f = fixture();
  await online(f);
  const t2 = await create(f.api, person, input);
  const qApi = queueApiFor(f);
  await qApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { id: t2.turnId, responder: 'poller', action: 'ack' },
  });
  const got = await qApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { id: t2.turnId, responder: 'poller' },
  });
  assert.equal(got.turnId, t2.turnId);
  const rep = await qApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { id: t2.turnId, responder: 'poller', text: 'replied by id' },
  });
  assert.equal(rep.status, 'handled');
  assert.equal((await f.api.read(t2.turnId, t2.handle)).reply, 'replied by id');
});

test('issue #2130: humanPrincipalMatchesPolicy parses human: namespace and normalizes email casing while failing closed', () => {
  assert.equal(humanActor({ email: ' Admin@Example.COM ' }), 'human:admin@example.com');
  assert.equal(parseHumanActorEmail('human:admin@example.com'), 'admin@example.com');
  assert.equal(parseHumanActorEmail('human:Admin@Example.com'), 'admin@example.com');
  assert.equal(normalizePolicyPrincipalEmail('Admin@Example.com'), 'admin@example.com');
  assert.equal(normalizePolicyPrincipalEmail('  Admin@Example.com  '), 'admin@example.com');
  assert.equal(normalizePolicyPrincipalEmail('human:Admin@Example.com'), 'admin@example.com');

  // Equivalent principals match regardless of casing and human: prefix.
  assert.equal(humanPrincipalMatchesPolicy('human:admin@example.com', 'Admin@Example.com'), true);
  assert.equal(humanPrincipalMatchesPolicy('human:Admin@Example.com', 'admin@example.com'), true);
  assert.equal(
    humanPrincipalMatchesPolicy('human:admin@example.com', 'human:Admin@Example.com'),
    true,
  );

  // Genuinely different verified account fails.
  assert.equal(humanPrincipalMatchesPolicy('human:other@example.com', 'Admin@Example.com'), false);

  // Non-human, unprefixed, double-namespaced, suffixed, empty, or malformed values fail closed.
  for (const badActor of [
    '',
    null,
    undefined,
    'admin@example.com',
    'hub-agent:admin@example.com',
    'assistant:admin@example.com',
    'service-account:admin@example.com',
    'HUMAN:admin@example.com',
    'human:human:admin@example.com',
    'human:admin@example.com via hub-chat',
    'human: admin@example.com',
    'human:not-an-email',
  ]) {
    assert.equal(
      parseHumanActorEmail(badActor),
      null,
      `expected null email for actor ${JSON.stringify(badActor)}`,
    );
    assert.equal(
      humanPrincipalMatchesPolicy(badActor, 'Admin@Example.com'),
      false,
      `expected false for actor ${JSON.stringify(badActor)}`,
    );
  }
  for (const badPolicy of [
    '',
    null,
    undefined,
    'not-an-email',
    'hub-agent:admin@example.com',
    'human:human:admin@example.com',
    'Admin@Example.com via hub-chat',
  ]) {
    assert.equal(
      normalizePolicyPrincipalEmail(badPolicy),
      null,
      `expected null policy email for ${JSON.stringify(badPolicy)}`,
    );
    assert.equal(
      humanPrincipalMatchesPolicy('human:admin@example.com', badPolicy),
      false,
      `expected false for policy ${JSON.stringify(badPolicy)}`,
    );
  }

  // Legacy / tampered turn rows re-derive actor.email strictly from actor.principal.
  const legacyEnv = envelopeFromRow(
    {
      id: 'turn-legacy',
      postId: 'turn:000000000000000000000001',
      kind: 'turn',
      door: 'openwebui',
      envelope: {
        turnId: 'turn-legacy',
        postId: 'turn:000000000000000000000001',
        door: 'openwebui',
        conversationId: 'c1',
        messageId: 'm1',
        actor: {
          principal: 'human:admin@example.com',
          email: 'spoofed@example.com',
          doorUserId: 'u1',
          display: 'Admin',
        },
        text: 'hello',
      },
    },
    { hubAdminPolicyPrincipal: 'Admin@Example.com' },
  );
  assert.equal(legacyEnv.actor.email, 'admin@example.com');
  assert.equal(legacyEnv.actor.matchesHubAdminPrincipal, true);

  const nonHumanEnv = envelopeFromRow(
    {
      id: 'turn-bad',
      postId: 'turn:000000000000000000000002',
      kind: 'turn',
      door: 'openwebui',
      envelope: {
        actor: {
          principal: 'admin@example.com',
          email: 'admin@example.com',
          doorUserId: 'u1',
          display: 'Spoof',
        },
        text: 'hello',
      },
    },
    { hubAdminPolicyPrincipal: 'Admin@Example.com' },
  );
  assert.equal(nonHumanEnv.actor.email, '');
  assert.equal(nonHumanEnv.actor.matchesHubAdminPrincipal, false);
});

test('issue #2130: Open WebUI assistant_turn_get and mention_verify match mixed-case hub_admin_principal and fail closed on mismatch, revocation, or invalid policy', async () => {
  const f = fixture();
  await online(f);

  const matchingPerson = {
    ...person,
    email: 'admin@example.com',
    subject: 'kc-sub-admin',
  };
  const otherPerson = {
    ...person,
    email: 'other@example.com',
    subject: 'kc-sub-other',
  };

  const tMatch = await create(f.api, matchingPerson, {
    ...input,
    replyId: 'r-match',
    text: 'approve plan 5',
  });
  const tOther = await create(f.api, otherPerson, {
    ...input,
    replyId: 'r-other',
    text: 'approve plan 5',
  });

  let policyState = {
    valid: true,
    policy: { identity: { hub_admin_principal: 'Admin@Example.com' } },
  };
  const hubAdminPolicy = {
    enabled: true,
    async load() {
      if (policyState instanceof Error) throw policyState;
      return policyState;
    },
  };
  const activeAdmins = new Set(['kc-sub-admin', 'kc-sub-other']);
  const chatIdentities = {
    directory: {
      async isHubAdminSubject(subject) {
        return activeAdmins.has(subject)
          ? { ok: true, keycloakSubject: subject }
          : { ok: false, reason: 'not_hub_admin' };
      },
    },
  };

  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubChatProvider: 'none',
    hubAdminPolicy,
    chatIdentities,
    audit: f.audit,
  });

  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { id: tMatch.turnId, responder: 'poller', action: 'ack' },
  });
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { id: tOther.turnId, responder: 'poller', action: 'ack' },
  });

  // 1. Equivalent verified human actor matches mixed-case policy.identity.hub_admin_principal.
  const matchEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.equal(matchEnv.actor.principal, 'human:admin@example.com');
  assert.equal(matchEnv.actor.email, 'admin@example.com');
  assert.equal(matchEnv.actor.matchesHubAdminPrincipal, true);

  const matchVerify = await queueApi.call(responderCaller, {
    name: 'mention_verify',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.deepEqual(matchVerify, {
    rowId: tMatch.turnId,
    postId: matchEnv.postId,
    authorIsHubAdmin: true,
    actorPrincipal: 'human:admin@example.com',
    actorEmail: 'admin@example.com',
    matchesHubAdminPrincipal: true,
    edited: false,
    deleted: false,
    approve: { n: 5 },
  });

  // 2. Genuinely different verified account fails the policy principal match.
  const otherEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { id: tOther.turnId, responder: 'poller' },
  });
  assert.equal(otherEnv.actor.principal, 'human:other@example.com');
  assert.equal(otherEnv.actor.email, 'other@example.com');
  assert.equal(otherEnv.actor.matchesHubAdminPrincipal, false);

  const otherVerify = await queueApi.call(responderCaller, {
    name: 'mention_verify',
    arguments: { id: tOther.turnId, responder: 'poller' },
  });
  assert.equal(otherVerify.authorIsHubAdmin, true);
  assert.equal(otherVerify.actorPrincipal, 'human:other@example.com');
  assert.equal(otherVerify.actorEmail, 'other@example.com');
  assert.equal(otherVerify.matchesHubAdminPrincipal, false);

  // 3. Live revocation from hub-admins immediately flips authorIsHubAdmin, matchesHubAdminPrincipal, and approve.
  activeAdmins.delete('kc-sub-admin');
  const revokedVerify = await queueApi.call(responderCaller, {
    name: 'mention_verify',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.equal(revokedVerify.authorIsHubAdmin, false);
  assert.equal(revokedVerify.matchesHubAdminPrincipal, false);
  assert.equal(revokedVerify.approve, null);
  activeAdmins.add('kc-sub-admin');

  // 4. Stale/invalid or unreadable policy fails closed (matchesHubAdminPrincipal: false) without breaking turn read.
  policyState = {
    valid: false,
    stale: true,
    policy: { identity: { hub_admin_principal: 'Admin@Example.com' } },
  };
  const staleEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.equal(staleEnv.actor.matchesHubAdminPrincipal, false);

  policyState = new Error('github unavailable');
  const errVerify = await queueApi.call(responderCaller, {
    name: 'mention_verify',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.equal(errVerify.authorIsHubAdmin, true);
  assert.equal(errVerify.matchesHubAdminPrincipal, false);

  // 5. Combined mentionRouter + assistantQueue config preserves assistantAccounts.
  const combined = assistantWorkQueueConfig(
    { enabled: true, rules: [{ name: 'mm', mention: 'bot' }], queue: { callers: [] } },
    {
      enabled: true,
      rules: [{ name: 'door', door: 'openwebui', mention: 'assistant:openwebui' }],
      assistantAccounts: ['human:assistant@example.com'],
    },
  );
  assert.deepEqual(combined.assistantAccounts, ['human:assistant@example.com']);

  // 6. Defense in depth: if an actor is listed in assistantAccounts, both assistant_turn_get and mention_verify fail closed.
  policyState = {
    valid: true,
    policy: { identity: { hub_admin_principal: 'Admin@Example.com' } },
  };
  const restrictedQueueApi = new MentionQueueApi({
    store: f.queue,
    config: {
      ...f.config,
      assistantQueueEnabled: true,
      assistantAccounts: ['human:admin@example.com'],
    },
    hubChatProvider: 'none',
    hubAdminPolicy,
    chatIdentities,
    audit: f.audit,
  });
  const asstEnv = await restrictedQueueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.equal(asstEnv.actor.matchesHubAdminPrincipal, false);
  const asstVerify = await restrictedQueueApi.call(responderCaller, {
    name: 'mention_verify',
    arguments: { id: tMatch.turnId, responder: 'poller' },
  });
  assert.equal(asstVerify.authorIsHubAdmin, false);
  assert.equal(asstVerify.matchesHubAdminPrincipal, false);
  assert.equal(asstVerify.approve, null);
});

test('issue #2367: opt-in maxQueueSeconds up to 1800 preserves 900s defaults, enforces maxTurnSeconds ceiling, and flows through combined queue config and sweep', async () => {
  // 1. Default limits stay unchanged at 900s queue wait / 900s active turn.
  const defaults = parseAssistantQueueConfig({ ASSISTANT_QUEUE_ENABLED: 'true' });
  assert.equal(defaults.limits.maxQueueSeconds, 900);
  assert.equal(defaults.limits.maxTurnSeconds, 900);

  // 2. Opt-in 1800s pending queue wait is accepted while maxTurnSeconds stays 900.
  const extended = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_MAX_QUEUE_SECONDS: '1800',
    ASSISTANT_QUEUE_MAX_TURN_SECONDS: '900',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      openwebui: { enabled: true, clientId: 'hub-chat', audience: 'assistant-openwebui' },
    }),
  });
  assert.equal(extended.limits.maxQueueSeconds, 1800);
  assert.equal(extended.limits.maxTurnSeconds, 900);

  // 3. Out-of-range queue and turn limits fail closed.
  for (const [key, value] of [
    ['MAX_QUEUE_SECONDS', '0'],
    ['MAX_QUEUE_SECONDS', '-1'],
    ['MAX_QUEUE_SECONDS', '1801'],
    ['MAX_QUEUE_SECONDS', '1800.5'],
    ['MAX_TURN_SECONDS', '3601'],
    ['MAX_TURN_SECONDS', '0'],
  ]) {
    assert.throws(
      () => parseAssistantQueueConfig({ [`ASSISTANT_QUEUE_${key}`]: value }),
      /ASSISTANT_QUEUE_/,
      `${key}=${value} must fail closed`,
    );
  }

  // 4. Combined mentionRouter + assistantQueue config preserves extended assistantQueue.limits.
  const combined = assistantWorkQueueConfig(
    { enabled: true, rules: [{ name: 'mm', mention: 'bot' }], queue: { callers: [] } },
    extended,
  );
  assert.equal(combined.limits.maxQueueSeconds, 1800);
  assert.equal(combined.limits.maxTurnSeconds, 900);

  // 5. Sweep honors 1800s pending queue wait while still enforcing 900s active turn limit.
  let clock = Date.parse('2026-12-16T10:00:00.000Z');
  const now = () => clock;
  const f = fixture({ limits: { maxQueueSeconds: 1800, maxTurnSeconds: 900 } });
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

  const turnA = await create(f.api, person, {
    ...input,
    conversationId: 'conv-a',
    replyId: 'r-a1',
  });
  assert.deepEqual(turnA.limits, { maxQueueSeconds: 1800, maxTurnSeconds: 900 });

  const turnB = await create(f.api, person, {
    ...input,
    conversationId: 'conv-b',
    replyId: 'r-b1',
  });

  const queueConfig = { ...f.config, assistantQueueEnabled: true };
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: queueConfig,
    adapters: f.adapters,
    audit: f.audit,
    hubChatProvider: 'none',
    now,
  });
  const hook = createMentionHook({
    config: { enabled: false, rules: [], signingSecret: '' },
    queueConfig,
    queue: f.queue,
    audit: f.audit,
    now,
  });

  // At +901s pending (past the old 900s cap), both turns remain pending!
  clock += 901_000;
  await hook.sweep();
  const rowA = [...f.queue.rows.values()].find((r) => r.id === turnA.turnId);
  const rowB = [...f.queue.rows.values()].find((r) => r.id === turnB.turnId);
  assert.equal(rowA.status, 'pending');
  assert.equal(rowB.status, 'pending');

  // At +1200s pending, turnA is claimed; turnB remains pending until +1800s.
  clock += 299_000; // total +1200s
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: rowA.postId, responder: 'poller', action: 'ack' },
  });
  clock += 599_000; // total +1799s queued for turnB, +599s active for turnA
  await hook.sweep();
  assert.equal(rowB.status, 'pending', 'turnB still inside 1800s queue window');
  assert.equal(rowA.status, 'acked', 'turnA still inside 900s active turn window');

  // Renew turnA at +599s active succeeds.
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: rowA.postId, responder: 'poller', action: 'renew' },
  });

  // At +1800s queued, turnB expires with max_queue_timeout; turnA (+600s active) stays open.
  clock += 1_000; // total +1800s queued for turnB, +600s active for turnA
  await hook.sweep();
  assert.equal(rowB.status, 'handled');
  assert.equal(rowB.closedReason, 'unanswered');
  assert.match(rowB.replyBody, /before a responder could take it/);
  assert.equal(rowA.status, 'acked');

  // At +900s active for turnA (+2100s total), renew is refused and sweep closes turnA as max_turn_timeout.
  clock += 300_000; // +900s since claim
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: rowA.postId, responder: 'poller', action: 'renew' },
    }),
    (err) => err.status === 409 && /maxTurnSeconds/.test(err.message),
  );
  await hook.sweep();
  assert.equal(rowA.status, 'handled');
  assert.equal(rowA.closedReason, 'unanswered');
  assert.match(rowA.replyBody, /maximum turn time limit/);
});

test('issue #2367: turns stay strictly ordered per conversation across responders without blocking other conversations or duplicating replies', async () => {
  let clock = Date.parse('2026-12-16T11:00:00.000Z');
  const now = () => clock;
  const f = fixture({
    limits: { maxQueueSeconds: 1800, maxTurnSeconds: 900 },
  });
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

  const turn1 = await create(f.api, person, {
    ...input,
    conversationId: 'conv-ordered',
    replyId: 'r-1',
    text: 'first in conv-ordered',
  });
  clock += 1_000;
  const turn2 = await create(f.api, person, {
    ...input,
    conversationId: 'conv-ordered',
    replyId: 'r-2',
    text: 'second in conv-ordered',
  });
  clock += 1_000;
  const turnOther = await create(f.api, person, {
    ...input,
    conversationId: 'conv-independent',
    replyId: 'r-3',
    text: 'first in conv-independent',
  });

  // Duplicate create for (conv-ordered, r-1) does not enqueue a duplicate row or reissue handle.
  const dup = await create(f.api, person, {
    ...input,
    conversationId: 'conv-ordered',
    replyId: 'r-1',
    text: 'first in conv-ordered',
  });
  assert.equal(dup.turnId, turn1.turnId);
  assert.equal(Object.hasOwn(dup, 'handle'), false);
  assert.equal(f.queue.rows.size, 3);

  const queueApi = queueApiFor(f, { now });
  const waitTurn = () =>
    queueApi.wait(
      responderCaller,
      new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
    );

  // First wait reserves turn1 (oldest in conv-ordered); ack moves it to active execution.
  const claim1 = await waitTurn();
  assert.equal(claim1.mentions.length, 1);
  assert.equal(claim1.mentions[0].turnId, turn1.turnId);
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { id: turn1.turnId, responder: 'poller', action: 'ack' },
  });

  // While turn1 is active, a second wait must skip turn2 (same conversation) and take turnOther (different conversation).
  const claim2 = await waitTurn();
  assert.equal(claim2.mentions.length, 1);
  assert.equal(claim2.mentions[0].turnId, turnOther.turnId, 'turn2 must not overtake active turn1');
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { id: turnOther.turnId, responder: 'poller', action: 'ack' },
  });

  // With both turn1 and turnOther active, turn2 stays held behind turn1.
  const blocked = await waitTurn();
  assert.equal(blocked.mentions.length, 0, 'turn2 must wait until turn1 finishes');

  // Direct mention_queue_ack (by id or postId) on turn2 must ALSO fail with 409 while turn1 is open!
  const row2 = [...f.queue.rows.values()].find((r) => r.id === turn2.turnId);
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { id: turn2.turnId, responder: 'poller', action: 'ack' },
    }),
    (err) => err.status === 409 && /earlier turn/.test(err.message),
  );
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: row2.postId, responder: 'poller', action: 'ack' },
    }),
    (err) => err.status === 409 && /earlier turn/.test(err.message),
  );

  // Finish turn1; duplicate terminal reply is refused.
  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { id: turn1.turnId, responder: 'poller', text: 'reply 1' },
  });
  await assert.rejects(
    queueApi.call(responderCaller, {
      name: 'assistant_reply',
      arguments: { id: turn1.turnId, responder: 'poller', text: 'duplicate reply 1' },
    }),
    (err) => err.status === 409,
  );

  // Now turn2 becomes immediately claimable and ackable in order!
  const claim3 = await waitTurn();
  assert.equal(claim3.mentions.length, 1);
  assert.equal(claim3.mentions[0].turnId, turn2.turnId);
  const ack2 = await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { id: turn2.turnId, responder: 'poller', action: 'ack' },
  });
  assert.equal(ack2.status, 'acked');
});

test('issue #2366: previously claimed turn whose harness times out or exits nonzero preserves claim history and distinguishes terminal reason from never-claimed max_queue_timeout', async () => {
  for (const scenario of [
    {
      name: 'claimed_subprocess_timeout_past_max_queue',
      category: 'subprocess_timeout',
      expectedReason: 'claimed_attempt_timeout',
      expectedMessagePattern: /claimed it and timed out before replying/i,
    },
    {
      name: 'claimed_nonzero_exit_past_max_queue',
      category: 'nonzero_exit',
      expectedReason: 'claimed_responder_failed',
      expectedMessagePattern: /claimed it and exited before replying/i,
    },
    {
      name: 'claimed_quota_exhausted_past_max_queue',
      category: 'quota_exhausted',
      expectedReason: 'claimed_responder_failed',
      expectedMessagePattern: /quota limit before replying/i,
    },
  ]) {
    let clock = Date.parse('2026-12-16T21:23:46.000Z');
    const now = () => clock;
    const f = fixture({ limits: { maxQueueSeconds: 900, maxTurnSeconds: 900 } });
    f.queue.now = now;
    f.api.now = now;
    await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

    const created = await create(f.api, person, {
      ...input,
      conversationId: `conv-${scenario.name}`,
      replyId: `rep-${scenario.name}`,
      text: `secret prompt ${scenario.name}`,
    });
    const row = [...f.queue.rows.values()].find((r) => r.id === created.turnId);
    const queueConfig = { ...f.config, assistantQueueEnabled: true };
    const queueApi = new MentionQueueApi({
      store: f.queue,
      config: queueConfig,
      adapters: f.adapters,
      audit: f.audit,
      hubChatProvider: 'none',
      now,
    });
    const hook = createMentionHook({
      config: { enabled: false, rules: [], signingSecret: '' },
      queueConfig,
      queue: f.queue,
      audit: f.audit,
      now,
    });

    // Reproduce 2026-12-16 timeline: queued 8m, acked, renewed for 14m, then harness fails and releases.
    clock += 8 * 60 * 1000;
    const claimedAtIso = new Date(clock).toISOString();
    await queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
    });
    clock += 7 * 60 * 1000;
    await queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: row.postId, responder: 'poller', action: 'renew' },
    });
    clock += 7 * 60 * 1000; // total 22m since receipt (> maxQueueSeconds 15m), 14m since claim
    await queueApi.release(responderCaller, {
      postId: row.postId,
      responder: 'poller',
      category: scenario.category,
    });

    // Prior claim history MUST be preserved after release back to pending.
    const pendingRow = await f.queue.get(row.postId);
    assert.equal(pendingRow.status, 'pending', scenario.name);
    assert.equal(pendingRow.claimedEver, true, scenario.name);
    assert.equal(pendingRow.attemptCount, 1, scenario.name);
    assert.equal(pendingRow.lastClaimOwner, 'poller', scenario.name);
    assert.equal(pendingRow.lastClaimedAt, claimedAtIso, scenario.name);
    assert.equal(pendingRow.lastFailureCategory, scenario.category, scenario.name);
    assert.equal(pendingRow.lastFailureReason, scenario.category, scenario.name);

    // Sweep closes the turn with truthful reason — NOT max_queue_timeout ("nobody took it").
    await hook.sweep();
    assert.equal(row.status, 'handled', scenario.name);
    assert.equal(row.closedReason, 'unanswered', scenario.name);
    assert.doesNotMatch(row.replyBody, /before a responder could take it/i, scenario.name);
    assert.match(row.replyBody, scenario.expectedMessagePattern, scenario.name);

    const unansweredEvents = f.audit.events.filter((e) => e.event === 'assistant.turn.unanswered');
    assert.equal(unansweredEvents.length, 1, scenario.name);
    assert.equal(unansweredEvents[0].data.reason, scenario.expectedReason, scenario.name);
    assert.notEqual(unansweredEvents[0].data.reason, 'max_queue_timeout', scenario.name);
    assert.equal(unansweredEvents[0].data.claimedEver, true, scenario.name);
    assert.equal(unansweredEvents[0].data.attemptCount, 1, scenario.name);
    assert.equal(unansweredEvents[0].data.lastClaimOwner, 'poller', scenario.name);
    assert.equal(unansweredEvents[0].data.lastFailureCategory, scenario.category, scenario.name);
    assert.equal(JSON.stringify(f.audit.events).includes(`secret prompt ${scenario.name}`), false);
  }
});

test('issue #2366: genuinely never-claimed pending turn still closes as max_queue_timeout with safe retry guidance', async () => {
  let clock = Date.parse('2026-12-16T21:00:00.000Z');
  const now = () => clock;
  const f = fixture({ limits: { maxQueueSeconds: 900, maxTurnSeconds: 900 } });
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

  const created = await create(f.api, person, {
    ...input,
    conversationId: 'conv-never-claimed',
    replyId: 'rep-never-claimed',
  });
  const row = [...f.queue.rows.values()].find((r) => r.id === created.turnId);
  const queueConfig = { ...f.config, assistantQueueEnabled: true };
  const hook = createMentionHook({
    config: { enabled: false, rules: [], signingSecret: '' },
    queueConfig,
    queue: f.queue,
    audit: f.audit,
    now,
  });

  clock += 901_000;
  await hook.sweep();

  assert.equal(row.status, 'handled');
  assert.equal(row.closedReason, 'unanswered');
  assert.equal(row.claimedEver, false);
  assert.equal(row.attemptCount, 0);
  assert.equal(row.lastClaimOwner, null);
  assert.match(row.replyBody, /before a responder could take it/i);
  assert.match(row.replyBody, /safely retry/i);

  const unanswered = f.audit.events.filter((e) => e.event === 'assistant.turn.unanswered');
  assert.equal(unanswered.length, 1);
  assert.equal(unanswered[0].data.reason, 'max_queue_timeout');
  assert.equal(unanswered[0].data.claimedEver, false);
  assert.equal(unanswered[0].data.attemptCount, 0);
  assert.equal(unanswered[0].data.lastClaimOwner, null);
});

test('issue #2366: already-replied turn is never overwritten by late release, claim expiration, or sweep', async () => {
  let clock = Date.parse('2026-12-16T21:00:00.000Z');
  const now = () => clock;
  const f = fixture({ limits: { maxQueueSeconds: 900, maxTurnSeconds: 900 } });
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('poller', 'up', new Date(clock).toISOString());

  const created = await create(f.api, person, {
    ...input,
    conversationId: 'conv-already-replied',
    replyId: 'rep-already-replied',
  });
  const row = [...f.queue.rows.values()].find((r) => r.id === created.turnId);
  const queueConfig = { ...f.config, assistantQueueEnabled: true };
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: queueConfig,
    adapters: f.adapters,
    audit: f.audit,
    hubChatProvider: 'none',
    now,
  });
  const hook = createMentionHook({
    config: { enabled: false, rules: [], signingSecret: '' },
    queueConfig,
    queue: f.queue,
    audit: f.audit,
    now,
  });

  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });
  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId: row.postId, responder: 'poller', text: 'Final verified answer.' },
  });

  // Late release after harness timeout/exit MUST fail with 409 and NOT touch the replied row.
  await assert.rejects(
    queueApi.release(responderCaller, {
      postId: row.postId,
      responder: 'poller',
      category: 'subprocess_timeout',
    }),
    (err) => err.status === 409 && /already replied/i.test(err.message),
  );

  // Advance well past maxQueueSeconds and maxTurnSeconds and sweep.
  clock += 3600_000;
  await hook.sweep();

  assert.equal(row.status, 'handled');
  assert.equal(row.closedReason, 'replied');
  assert.equal(row.replyBody, 'Final verified answer.');
  assert.equal(row.lastFailureCategory, null);
  assert.equal(f.audit.events.filter((e) => e.event === 'assistant.turn.unanswered').length, 0);
  const collected = await f.api.read(created.turnId, created.handle);
  assert.equal(collected.reply, 'Final verified answer.');
  assert.equal(collected.closedReason, 'replied');
});

test('issue #2366: bounded multi-responder failover preserves attempt history and claim timeout closes as claimed_attempt_timeout', async () => {
  let clock = Date.parse('2026-12-16T21:00:00.000Z');
  const now = () => clock;
  const f = fixture({
    limits: { maxQueueSeconds: 900, maxTurnSeconds: 900 },
  });
  f.config.rules[0].responders = [
    { name: 'primary', priority: 1, afterSeconds: 0, route: { type: 'queue' }, kinds: ['turn'] },
    { name: 'backup', priority: 2, afterSeconds: 60, route: { type: 'queue' }, kinds: ['turn'] },
  ];
  f.queue.now = now;
  f.api.now = now;
  await f.queue.setHealth('primary', 'up', new Date(clock).toISOString());
  await f.queue.setHealth('backup', 'up', new Date(clock).toISOString());

  const queueConfig = {
    ...f.config,
    assistantQueueEnabled: true,
    queue: {
      ...f.config.queue,
      callers: [
        {
          kind: 'service-account',
          clientId: 'primary-client',
          responder: 'primary',
          scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
        },
        {
          kind: 'service-account',
          clientId: 'backup-client',
          responder: 'backup',
          scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
        },
      ],
    },
  };
  const primaryCaller = {
    kind: 'service-account',
    client: 'primary-client',
    scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
  };
  const backupCaller = {
    kind: 'service-account',
    client: 'backup-client',
    scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
  };
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: queueConfig,
    adapters: f.adapters,
    audit: f.audit,
    hubChatProvider: 'none',
    now,
  });
  const hook = createMentionHook({
    config: { enabled: false, rules: [], signingSecret: '' },
    queueConfig,
    queue: f.queue,
    audit: f.audit,
    now,
  });

  // Case A: primary fails -> backup claims and replies cleanly (bounded retry, attemptCount=2).
  const turnA = await create(f.api, person, {
    ...input,
    conversationId: 'conv-failover-ok',
    replyId: 'rep-failover-ok',
  });
  const rowA = [...f.queue.rows.values()].find((r) => r.id === turnA.turnId);
  await queueApi.call(primaryCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: rowA.postId, responder: 'primary', action: 'ack' },
  });
  await queueApi.release(primaryCaller, {
    postId: rowA.postId,
    responder: 'primary',
    category: 'nonzero_exit',
  });
  // Primary cannot reclaim the row it already failed (bounded & idempotent).
  await assert.rejects(
    queueApi.call(primaryCaller, {
      name: 'mention_queue_ack',
      arguments: { postId: rowA.postId, responder: 'primary', action: 'ack' },
    }),
    (err) => err.status === 409,
  );
  // Backup claims and replies.
  await queueApi.call(backupCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: rowA.postId, responder: 'backup', action: 'ack' },
  });
  await queueApi.call(backupCaller, {
    name: 'assistant_reply',
    arguments: { postId: rowA.postId, responder: 'backup', text: 'Backup answered cleanly.' },
  });
  const finalA = await f.queue.get(rowA.postId);
  assert.equal(finalA.status, 'handled');
  assert.equal(finalA.attemptCount, 2);
  assert.equal(finalA.lastClaimOwner, 'backup');
  assert.equal(finalA.claimedEver, true);

  // Case B: primary claims, then claim expires (600s without renew) -> backup is down -> sweep closes as claimed_attempt_timeout!
  const turnB = await create(f.api, person, {
    ...input,
    conversationId: 'conv-claim-expired',
    replyId: 'rep-claim-expired',
  });
  const rowB = [...f.queue.rows.values()].find((r) => r.id === turnB.turnId);
  await queueApi.call(primaryCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: rowB.postId, responder: 'primary', action: 'ack' },
  });
  await f.queue.setHealth('backup', 'down', new Date(clock).toISOString());
  clock += 601_000;
  await f.queue.setHealth('backup', 'down', new Date(clock).toISOString());
  await hook.sweep();
  assert.equal(rowB.status, 'handled');
  assert.equal(rowB.claimedEver, true);
  assert.equal(rowB.lastClaimOwner, 'primary');
  assert.equal(rowB.lastFailureCategory, 'claim_timeout');
  assert.match(rowB.replyBody, /claimed it and timed out before replying/i);
  const expiredAudit = f.audit.events.find(
    (e) => e.event === 'assistant.turn.unanswered' && e.data.turnId === turnB.turnId,
  );
  assert.ok(expiredAudit);
  assert.equal(expiredAudit.data.reason, 'claimed_attempt_timeout');
  assert.equal(expiredAudit.data.lastClaimOwner, 'primary');
});

test('issue #2359: holder-only assistant_progress + HTTP route enforce liveness, rate limits, redaction, and single terminal reply', async () => {
  let clock = Date.parse('2026-12-19T00:00:00Z');
  const now = () => clock;
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      openwebui: {
        enabled: true,
        clientId: 'fixture-client',
        audience: 'fixture-audience',
        responders: [
          { name: 'poller-a', priority: 1, route: 'queue' },
          { name: 'poller-b', priority: 2, route: 'queue', after: '60s' },
        ],
      },
    }),
    ASSISTANT_QUEUE_CALLERS: JSON.stringify([
      {
        kind: 'service-account',
        clientId: 'sa-a',
        responder: 'poller-a',
        scopes: ['mentions:read', 'mentions:ack'],
      },
      {
        kind: 'service-account',
        clientId: 'sa-b',
        responder: 'poller-b',
        scopes: ['mentions:read', 'mentions:ack'],
      },
    ]),
  });
  config.queue.claimTimeoutSeconds = 60;
  config.queue.progressMinIntervalMs = 2000;
  config.queue.progressMaxUpdates = 4;
  config.limits.maxTurnSeconds = 300;

  const queue = new MemoryMentionQueue({ now });
  const audit = new FakeAudit();
  const store = new TurnStore({ queue });
  // Uses default configuredAdapters(config) — openwebui pull door must enable progress by default!
  const api = new AssistantTurns({ config, store, audit, now });
  const queueApi = new MentionQueueApi({
    store: queue,
    config: { ...config, assistantQueueEnabled: true },
    hubChatProvider: 'none',
    audit,
    now,
  });

  const callerA = { kind: 'service-account', client: 'sa-a', binding: 'hub', scopes: [] };
  const callerB = { kind: 'service-account', client: 'sa-b', binding: 'hub', scopes: [] };
  const disallowed = { kind: 'service-account', client: 'sa-unknown', binding: 'hub', scopes: [] };

  await queue.setHealth('poller-a', 'up', new Date(clock).toISOString());
  const created = await api.create(
    person,
    { ...input, text: 'Run long health check' },
    'openwebui',
  );
  const row = [...queue.rows.values()].find((r) => r.id === created.turnId);
  assert.equal(row.envelope.capabilities.progress, true);

  // Unclaimed turn rejects assistant_progress with 409.
  await assert.rejects(
    queueApi.call(callerA, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: 'too early' },
    }),
    (err) => err.status === 409,
  );

  // Disallowed caller rejected with 403.
  await assert.rejects(
    queueApi.call(disallowed, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: 'unauth' },
    }),
    (err) => err.status === 403,
  );

  // Claim the turn as poller-a.
  await queueApi.call(callerA, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller-a', action: 'ack' },
  });
  const initialAckedAt = row.ackedAt;

  // Before any progress, GET turn returns identical shape with no progress keys.
  const preRead = await api.read(created.turnId, created.handle);
  assert.deepEqual(Object.keys(preRead).sort(), ['reply', 'responder', 'state', 'turnId']);

  // Non-holder (poller-b) is rejected with 409 (and bound responder mismatch is 403).
  await assert.rejects(
    queueApi.call(callerB, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-b', text: 'hijack attempt' },
    }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    queueApi.call(callerB, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: 'spoof attempt' },
    }),
    (err) => err.status === 403,
  );

  // Oversized (> 500 chars) or blank text is rejected with 400.
  await assert.rejects(
    queueApi.call(callerA, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: 'x'.repeat(501) },
    }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    queueApi.call(callerA, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: '   \n\t  ' },
    }),
    (err) => err.status === 400,
  );

  // Advance 45s (near 60s claim timeout) and post progress #1 via MCP tool (with control chars/newlines).
  clock += 45_000;
  const p1 = await queueApi.call(callerA, {
    name: 'assistant_progress',
    arguments: {
      postId: row.postId,
      responder: 'poller-a',
      text: 'Step 1:\n\tChecking\x07 cluster pods  SECRET-PROGRESS-1',
    },
  });
  assert.equal(p1.delivered, true);
  assert.equal(p1.class, 'progress');
  assert.equal(p1.seq, 1);
  assert.equal(row.status, 'acked');
  assert.equal(row.replyPostId, null);
  assert.notEqual(row.ackedAt, initialAckedAt);
  assert.equal(row.ackedAt, new Date(clock).toISOString());

  // Advance another 40s (total 85s > 60s claimTimeoutSeconds!): claim MUST still be held because progress refreshed liveness!
  clock += 40_000;
  const released = await queue.releaseExpired({ now: clock, claimTimeoutMs: 60_000 });
  assert.equal(released, 0);
  assert.equal(row.status, 'acked');
  assert.equal(row.responder, 'poller-a');

  // Post progress #2 via direct HTTP route POST /api/hub/assistant/turns/:id/progress.
  const router = buildRouter({ assistantTurns: api, mentionQueue: queueApi });
  const handler = createHandler({
    router,
    authenticator: {
      authenticate: async (req) => {
        if (req.headers.authorization === 'Bearer tok-a') return callerA;
        if (req.headers.authorization === 'Bearer tok-b') return callerB;
        throw new Error('unauthorized');
      },
    },
    readiness: async () => true,
  });

  const httpP2 = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${created.turnId}/progress`,
    token: 'tok-a',
    door: null,
    body: { responder: 'poller-a', text: 'Step 2: Checking ArgoCD apps SECRET-PROGRESS-2' },
  });
  assert.equal(httpP2.status, 200);
  assert.equal(httpP2.body.seq, 2);
  assert.equal(httpP2.body.delivered, true);

  // Rapid update within minIntervalMs (2000ms) is rate-limited with 429.
  clock += 500;
  const rapid = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${created.turnId}/progress`,
    token: 'tok-a',
    door: null,
    body: { responder: 'poller-a', text: 'Too fast' },
  });
  assert.equal(rapid.status, 429);

  // Non-holder via HTTP route returns 409.
  clock += 3000;
  const httpNonHolder = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${created.turnId}/progress`,
    token: 'tok-b',
    door: null,
    body: { responder: 'poller-b', text: 'Not my turn' },
  });
  assert.equal(httpNonHolder.status, 409);

  // GET /api/hub/assistant/turns/:id returns latest progress + ordered progressUpdates.
  const midRead = await api.read(created.turnId, created.handle);
  assert.equal(midRead.reply, null);
  assert.equal(midRead.state, 'acked');
  assert.equal(midRead.progress, 'Step 2: Checking ArgoCD apps SECRET-PROGRESS-2');
  assert.equal(midRead.progressSeq, 2);
  assert.equal(midRead.progressUpdates.length, 2);
  assert.equal(midRead.progressUpdates[0].seq, 1);
  assert.equal(midRead.progressUpdates[0].text, 'Step 1: Checking cluster pods SECRET-PROGRESS-1');
  assert.equal(midRead.progressUpdates[1].seq, 2);
  assert.equal(midRead.progressUpdates[1].text, 'Step 2: Checking ArgoCD apps SECRET-PROGRESS-2');

  // Fill remaining per-turn cap (3, 4), then #5 is rejected with 429.
  clock += 3000;
  await queueApi.call(callerA, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller-a', text: 'Step 3' },
  });
  clock += 3000;
  await queueApi.call(callerA, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller-a', text: 'Step 4' },
  });
  clock += 3000;
  await assert.rejects(
    queueApi.call(callerA, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: 'Step 5 over cap' },
    }),
    (err) => err.status === 429,
  );

  // Terminal assistant_reply still succeeds once and closes the turn cleanly.
  const terminal = await queueApi.call(callerA, {
    name: 'assistant_reply',
    arguments: { postId: row.postId, responder: 'poller-a', text: 'All systems healthy.' },
  });
  assert.equal(terminal.status, 'handled');
  assert.equal(terminal.class, 'terminal');

  // Progress after terminal reply is rejected with 409.
  clock += 3000;
  await assert.rejects(
    queueApi.call(callerA, {
      name: 'assistant_progress',
      arguments: { postId: row.postId, responder: 'poller-a', text: 'After close' },
    }),
    (err) => err.status === 409,
  );
  const httpAfterClose = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${created.turnId}/progress`,
    token: 'tok-a',
    door: null,
    body: { responder: 'poller-a', text: 'After close HTTP' },
  });
  assert.equal(httpAfterClose.status, 409);

  // Final GET delivers terminal reply once and omits progress fields.
  const finalRead = await api.read(created.turnId, created.handle);
  assert.equal(finalRead.state, 'handled');
  assert.equal(finalRead.reply, 'All systems healthy.');
  assert.equal(finalRead.closedReason, 'replied');
  assert.equal(finalRead.progress, undefined);
  assert.equal(finalRead.progressUpdates, undefined);

  // Audit logs record safe metadata (turnId, responder, seq) and NEVER raw progress text.
  const progressAudits = audit.events.filter((e) => e.event === 'assistant.turn.progress');
  assert.equal(progressAudits.length, 4);
  assert.equal(progressAudits[0].data.seq, 1);
  assert.equal(progressAudits[0].data.turnId, created.turnId);
  assert.equal(progressAudits[0].data.responder, 'poller-a');
  const auditJson = JSON.stringify(audit.events);
  for (const leaked of [
    'SECRET-PROGRESS-1',
    'SECRET-PROGRESS-2',
    'Step 3',
    'Step 4',
    'Step 5 over cap',
    'All systems healthy.',
    'Run long health check',
  ]) {
    assert.equal(auditJson.includes(leaked), false, `audit leaked ${leaked}`);
  }
});

test('issue #2359: MentionQueue Postgres recordProgress locks row, refreshes acked_at, bounds ring buffer, and enforces maxTurnSeconds & restricted row binding', async () => {
  const queries = [];
  let pgRow = {
    id: '11111111-1111-4111-8111-111111111111',
    post_id: `turn:${'c'.repeat(24)}`,
    kind: 'turn',
    status: 'acked',
    responder: 'poller-a',
    acked_by: 'service-account:sa-a',
    acked_at: '2026-12-19T00:00:00.000Z',
    reply_post_id: null,
    caps: { claimedAt: '2026-12-19T00:00:00.000Z' },
  };
  const fakePool = {
    connect: async () => ({
      query: async (sql, params = []) => {
        queries.push({ sql, params });
        if (sql.includes('FOR UPDATE')) return { rows: pgRow ? [pgRow] : [] };
        if (sql.startsWith('UPDATE mention_queue')) {
          pgRow = { ...pgRow, caps: JSON.parse(params[1]), acked_at: params[2] };
          return { rowCount: 1, rows: [] };
        }
        return { rows: [] };
      },
      release: () => {},
    }),
  };
  const pgQueue = new MentionQueue({ pool: fakePool });
  const t0 = Date.parse('2026-12-19T00:00:10.000Z');
  const r1 = await pgQueue.recordProgress(pgRow.post_id, 'Phase 1', {
    responder: 'poller-a',
    now: t0,
    maxTurnMs: 120_000,
    minIntervalMs: 2000,
    maxUpdates: 5,
    ringSize: 2,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.seq, 1);
  assert.equal(pgRow.acked_at, new Date(t0).toISOString());
  assert.equal(pgRow.caps.progress, 'Phase 1');
  assert.equal(pgRow.caps.progressSeq, 1);
  assert.equal(pgRow.caps.progressUpdates.length, 1);
  assert.ok(queries.some((q) => q.sql.includes('FOR UPDATE')));

  // Rate-limited within minIntervalMs.
  const rFast = await pgQueue.recordProgress(pgRow.post_id, 'Too fast', {
    responder: 'poller-a',
    now: t0 + 500,
    maxTurnMs: 120_000,
    minIntervalMs: 2000,
    maxUpdates: 5,
    ringSize: 2,
  });
  assert.equal(rFast.ok, false);
  assert.equal(rFast.status, 'rate_limited');
  assert.equal(rFast.reason, 'min_interval');

  // Ring buffer caps stored history at ringSize=2 while seq stays monotonic (2, 3).
  const r2 = await pgQueue.recordProgress(pgRow.post_id, 'Phase 2', {
    responder: 'poller-a',
    now: t0 + 3000,
    maxTurnMs: 120_000,
    minIntervalMs: 2000,
    maxUpdates: 5,
    ringSize: 2,
  });
  const r3 = await pgQueue.recordProgress(pgRow.post_id, 'Phase 3', {
    responder: 'poller-a',
    now: t0 + 6000,
    maxTurnMs: 120_000,
    minIntervalMs: 2000,
    maxUpdates: 5,
    ringSize: 2,
  });
  assert.equal(r2.seq, 2);
  assert.equal(r3.seq, 3);
  assert.deepEqual(
    pgRow.caps.progressUpdates.map((u) => u.seq),
    [2, 3],
  );

  // Exceeding maxTurnMs returns expired_turn even after prior liveness refreshes.
  const rExpired = await pgQueue.recordProgress(pgRow.post_id, 'Too late', {
    responder: 'poller-a',
    now: Date.parse('2026-12-19T00:02:01.000Z'),
    maxTurnMs: 120_000,
    minIntervalMs: 2000,
    maxUpdates: 5,
    ringSize: 2,
  });
  assert.equal(rExpired.ok, false);
  assert.equal(rExpired.status, 'expired_turn');

  // Restricted assistant session JWT: allowed on bound row, 403 on other row, and spoke human 403.
  let clock = Date.parse('2026-12-19T01:00:00Z');
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      openwebui: {
        enabled: true,
        clientId: 'fixture-client',
        audience: 'fixture-audience',
        responders: [{ name: 'poller-a', priority: 1, route: 'queue' }],
      },
    }),
    ASSISTANT_QUEUE_CALLERS: JSON.stringify([
      {
        kind: 'service-account',
        clientId: 'poller-client',
        responder: 'poller-a',
        scopes: ['mentions:read', 'mentions:ack'],
      },
    ]),
  });
  const queue = new MemoryMentionQueue({ now: () => clock });
  const audit = new FakeAudit();
  const api = new AssistantTurns({
    config,
    store: new TurnStore({ queue }),
    audit,
    now: () => clock,
  });
  const queueApi = new MentionQueueApi({
    store: queue,
    config: { ...config, assistantQueueEnabled: true },
    hubChatProvider: 'none',
    audit,
    now: () => clock,
  });
  await queue.setHealth('poller-a', 'up', new Date(clock).toISOString());
  const turn = await api.create(person, { ...input, replyId: 'rep-restricted' }, 'openwebui');
  const row = [...queue.rows.values()].find((r) => r.id === turn.turnId);
  const restrictedBound = {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'poller-client',
    scopes: ['mentions:read', 'mentions:ack'],
    session: { rowId: row.id },
  };
  const restrictedOther = { ...restrictedBound, session: { rowId: 'other-row-id' } };
  const spokeHuman = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'tenant:spoke',
    scopes: ['mentions:read', 'mentions:ack'],
  };
  await queueApi.call(restrictedBound, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller-a', action: 'ack' },
  });
  const router = buildRouter({ assistantTurns: api, mentionQueue: queueApi });
  const handler = createHandler({
    router,
    authenticator: {
      authenticate: async (req) => {
        if (req.headers.authorization === 'Bearer bound') return restrictedBound;
        if (req.headers.authorization === 'Bearer other') return restrictedOther;
        if (req.headers.authorization === 'Bearer spoke') return spokeHuman;
        throw new Error('unauth');
      },
    },
    readiness: async () => true,
  });

  const okBound = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${turn.turnId}/progress`,
    token: 'bound',
    door: null,
    body: { responder: 'poller-a', text: 'Working from restricted session' },
  });
  assert.equal(okBound.status, 200);
  assert.equal(okBound.body.seq, 1);

  clock += 3000;
  const deniedOther = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${turn.turnId}/progress`,
    token: 'other',
    door: null,
    body: { responder: 'poller-a', text: 'Wrong row' },
  });
  assert.equal(deniedOther.status, 403);

  const deniedSpoke = await request(handler, {
    method: 'POST',
    path: `/api/hub/assistant/turns/${turn.turnId}/progress`,
    token: 'spoke',
    door: null,
    body: { responder: 'poller-a', text: 'Spoke human' },
  });
  assert.equal(deniedSpoke.status, 403);
});

test('issue #2246: ASSISTANT_QUEUE_MAX_TURN_SECONDS supports up to 3600 and waitMention exposes maxTurnSeconds on turn rows', async () => {
  const raised = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_MAX_TURN_SECONDS: '1800',
  });
  assert.equal(raised.limits.maxTurnSeconds, 1800);

  const ceiling = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_MAX_TURN_SECONDS: '3600',
  });
  assert.equal(ceiling.limits.maxTurnSeconds, 3600);

  assert.throws(
    () => parseAssistantQueueConfig({ ASSISTANT_QUEUE_MAX_TURN_SECONDS: '3601' }),
    /ASSISTANT_QUEUE_MAX_TURN_SECONDS must be an integer from 1 to 3600/,
  );

  const f = fixture({ limits: { maxTurnSeconds: 1800 } });
  await online(f);
  const created = await create(f.api, person, input);
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubChatProvider: 'none',
    audit: f.audit,
  });
  const waited = await queueApi.wait(
    { kind: 'hub', role: 'hub-agent', responder: 'poller', scopes: ['mentions:wait'] },
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  assert.equal(waited.mentions.length, 1);
  assert.equal(waited.mentions[0].turnId, created.turnId);
  assert.equal(waited.mentions[0].maxTurnSeconds, 1800);
});

test('issue #2159: a claimed Mattermost mention projects the SSO-linked actor, hub-admin verdict, and live post text', async () => {
  const mm = (char) => char.repeat(26);
  const adminUser = mm('u');
  const otherUser = mm('v');
  const unlinkedUser = mm('w');
  const unverifiedUser = mm('x');
  const adminPost = mm('p');
  const otherPost = mm('q');
  const unlinkedPost = mm('s');
  const unverifiedPost = mm('t');
  const rootId = mm('r');
  const earlierId = mm('e');
  const deletedId = mm('d');
  const laterId = mm('l');
  const mentionText = '@hub-admin-assistant check the gate';

  const users = {
    'kc-admin': {
      id: 'kc-admin',
      enabled: true,
      emailVerified: true,
      email: 'Admin@Example.com',
    },
    'kc-other': {
      id: 'kc-other',
      enabled: true,
      emailVerified: true,
      email: 'other@example.com',
    },
    'kc-lookalike': {
      id: 'kc-lookalike',
      enabled: true,
      emailVerified: true,
      email: 'Admin@Example.com',
    },
    'kc-unverified': {
      id: 'kc-unverified',
      enabled: true,
      emailVerified: false,
      email: 'Admin@Example.com',
    },
    'kc-bound': {
      id: 'kc-bound',
      enabled: true,
      emailVerified: true,
      email: 'Admin@Example.com',
    },
  };
  const hubAdmins = new Set(['kc-admin', 'kc-unverified', 'kc-bound']);
  const mattermostUsers = {
    [adminUser]: {
      id: adminUser,
      auth_service: 'openid',
      auth_data: 'kc-admin',
      email: 'spoofed-from-chat@example.com',
    },
    [otherUser]: {
      id: otherUser,
      auth_service: 'openid',
      auth_data: 'kc-other',
      email: 'spoofed-from-chat@example.com',
    },
    [unlinkedUser]: {
      id: unlinkedUser,
      auth_service: '',
      auth_data: '',
      username: 'admin',
      email: 'Admin@Example.com',
    },
    [unverifiedUser]: {
      id: unverifiedUser,
      auth_service: 'openid',
      auth_data: 'kc-unverified',
    },
    [mm('y')]: {
      id: mm('y'),
      auth_service: 'openid',
      auth_data: 'kc-lookalike',
    },
    [mm('f')]: {
      id: mm('f'),
      auth_service: '',
      auth_data: '',
      email: 'spoofed-from-chat@example.com',
    },
  };
  const posts = {
    [adminPost]: {
      id: adminPost,
      message: mentionText,
      root_id: rootId,
      user_id: adminUser,
    },
    [otherPost]: { id: otherPost, message: 'not the policy admin', user_id: otherUser },
    [unlinkedPost]: { id: unlinkedPost, message: 'unlinked post', user_id: unlinkedUser },
    [unverifiedPost]: { id: unverifiedPost, message: 'unverified post', user_id: unverifiedUser },
    [mm('z')]: { id: mm('z'), message: 'lookalike post', user_id: mm('y') },
    [mm('g')]: { id: mm('g'), message: 'bound admin post', user_id: mm('f') },
  };
  const thread = {
    order: [rootId, deletedId, earlierId, adminPost, laterId],
    posts: {
      [rootId]: {
        id: rootId,
        message: 'earlier question',
        create_at: 10,
        user_id: adminUser,
      },
      [deletedId]: {
        id: deletedId,
        message: 'deleted aside',
        create_at: 20,
        delete_at: 99,
        user_id: adminUser,
      },
      [earlierId]: {
        id: earlierId,
        message: 'earlier answer',
        create_at: 30,
        user_id: mm('b'),
        props: { from_bot: true },
      },
      [adminPost]: {
        id: adminPost,
        message: mentionText,
        create_at: 40,
        user_id: adminUser,
      },
      [laterId]: {
        id: laterId,
        message: 'later reply',
        create_at: 50,
        user_id: adminUser,
      },
    },
  };

  const store = new MemoryChatIdentitiesStore();
  await store.upsert({
    provider: 'mattermost',
    providerUserId: adminUser,
    tenantId: '',
    keycloakRealm: 'hub',
    keycloakSubject: 'kc-admin',
    verifiedBy: 'mattermost_openid_sso',
    verifiedAt: '2026-12-14T00:00:00.000Z',
  });
  await store.upsert({
    provider: 'mattermost',
    providerUserId: unverifiedUser,
    tenantId: '',
    keycloakRealm: 'hub',
    keycloakSubject: 'kc-unverified',
    verifiedBy: 'mattermost_openid_sso',
    verifiedAt: '2026-12-14T00:00:00.000Z',
  });
  const chatIdentities = new ChatIdentities({
    store,
    directory: {
      async getUser(subject) {
        const user = users[subject];
        return user ? { ok: true, user } : { ok: false, reason: 'not_found' };
      },
      async isHubAdminSubject(subject) {
        return hubAdmins.has(subject)
          ? { ok: true, subject }
          : { ok: false, reason: 'not_hub_admin' };
      },
    },
    mattermostUser: async (userId) => mattermostUsers[userId] || null,
    mattermostBindings: [{ subject: 'kc-bound', mattermostUserId: mm('f') }],
  });
  const hubAdminPolicy = {
    enabled: true,
    async load() {
      return {
        valid: true,
        policy: { identity: { hub_admin_principal: 'Admin@Example.com' } },
      };
    },
  };

  const f = fixture();
  await online(f);
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(String(url));
    const path = String(url).replace(/^https:\/\/chat\.example\.test\/api\/v4/, '');
    let body = null;
    const post = path.match(/^\/posts\/([a-z0-9]{26})$/);
    if (post) body = posts[post[1]] || null;
    else if (path === `/posts/${rootId}/thread`) body = thread;
    if (!body) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubChatProvider: 'mattermost',
    hubAdminPolicy,
    chatIdentities,
    mattermost: { url: 'https://chat.example.test', token: 'bot-token' },
    fetchImpl,
    audit: f.audit,
  });

  async function claimIdsOnly({ postId, userId, userName = '' }) {
    await f.queue.enqueue({
      id: `row-${postId}`,
      postId,
      provider: 'mattermost',
      kind: 'mention',
      rule: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      rootId: postId === adminPost ? rootId : postId,
      channelId: 'control-api',
      channelName: '',
      userId,
      userName,
      text: '',
      textTruncated: false,
      createdAt: '2026-12-14T12:00:00.000Z',
      mode: 'responders',
    });
    await queueApi.call(responderCaller, {
      name: 'mention_queue_ack',
      arguments: { postId, responder: 'poller', action: 'ack' },
    });
  }

  await claimIdsOnly({ postId: adminPost, userId: adminUser });
  const adminEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: adminPost, responder: 'poller' },
  });
  assert.equal(adminEnv.kind, 'mention');
  assert.equal(adminEnv.door, 'mattermost');
  assert.equal(adminEnv.actor.principal, 'human:admin@example.com');
  assert.equal(adminEnv.actor.email, 'admin@example.com');
  assert.equal(adminEnv.actor.matchesHubAdminPrincipal, true);
  assert.equal(adminEnv.actor.doorUserId, adminUser);
  assert.equal(adminEnv.text, mentionText);
  assert.deepEqual(adminEnv.conversation, [
    { role: 'user', text: 'earlier question' },
    { role: 'assistant', text: 'earlier answer' },
  ]);
  assert.equal(f.queue.rows.get(adminPost).text, '');
  assert.equal(JSON.stringify(f.audit.events).includes(mentionText), false);
  assert.equal(JSON.stringify(f.audit.events).includes('earlier question'), false);

  await claimIdsOnly({ postId: otherPost, userId: otherUser });
  const otherEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: otherPost, responder: 'poller' },
  });
  assert.equal(otherEnv.actor.principal, 'human:other@example.com');
  assert.equal(otherEnv.actor.email, 'other@example.com');
  assert.equal(otherEnv.actor.matchesHubAdminPrincipal, false);
  assert.equal(otherEnv.text, 'not the policy admin');

  await claimIdsOnly({ postId: mm('z'), userId: mm('y') });
  const lookalikeEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: mm('z'), responder: 'poller' },
  });
  assert.equal(lookalikeEnv.actor.principal, 'human:admin@example.com');
  assert.equal(lookalikeEnv.actor.matchesHubAdminPrincipal, false);

  await claimIdsOnly({ postId: mm('g'), userId: mm('f') });
  const boundEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: mm('g'), responder: 'poller' },
  });
  assert.equal(boundEnv.actor.principal, 'human:admin@example.com');
  assert.equal(boundEnv.actor.email, 'admin@example.com');
  assert.equal(boundEnv.actor.matchesHubAdminPrincipal, true);
  assert.equal(boundEnv.text, 'bound admin post');

  await claimIdsOnly({ postId: unlinkedPost, userId: unlinkedUser, userName: 'admin' });
  const unlinkedEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: unlinkedPost, responder: 'poller' },
  });
  assert.equal(unlinkedEnv.actor.principal, '');
  assert.equal(unlinkedEnv.actor.email, '');
  assert.equal(unlinkedEnv.actor.matchesHubAdminPrincipal, false);
  assert.equal(unlinkedEnv.actor.display, 'admin');

  await claimIdsOnly({ postId: unverifiedPost, userId: unverifiedUser });
  const unverifiedEnv = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: unverifiedPost, responder: 'poller' },
  });
  assert.equal(unverifiedEnv.actor.principal, '');
  assert.equal(unverifiedEnv.actor.email, '');
  assert.equal(unverifiedEnv.actor.matchesHubAdminPrincipal, false);

  const restricted = new MentionQueueApi({
    store: f.queue,
    config: {
      ...f.config,
      assistantQueueEnabled: true,
      assistantAccounts: ['human:admin@example.com'],
    },
    hubChatProvider: 'mattermost',
    hubAdminPolicy,
    chatIdentities,
    mattermost: { url: 'https://chat.example.test', token: 'bot-token' },
    fetchImpl,
    audit: f.audit,
  });
  const assistantEnv = await restricted.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: adminPost, responder: 'poller' },
  });
  assert.equal(assistantEnv.actor.principal, 'human:admin@example.com');
  assert.equal(assistantEnv.actor.matchesHubAdminPrincipal, false);
  assert.ok(fetched.some((url) => url.endsWith(`/posts/${adminPost}`)));
  assert.ok(fetched.some((url) => url.endsWith(`/posts/${rootId}/thread`)));
});

test('issue #2159: a removed fleet binding fails the Mattermost mention actor closed', async () => {
  const userId = 'h'.repeat(26);
  const postId = 'i'.repeat(26);
  const store = new MemoryChatIdentitiesStore();
  await store.upsert({
    provider: 'mattermost',
    providerUserId: userId,
    tenantId: '',
    keycloakRealm: 'hub',
    keycloakSubject: 'kc-admin',
    verifiedBy: 'mattermost_fleet_binding',
    verifiedAt: '2026-12-14T00:00:00.000Z',
  });
  let directoryReads = 0;
  const chatIdentities = new ChatIdentities({
    store,
    directory: {
      async getUser() {
        directoryReads += 1;
        return {
          ok: true,
          user: {
            id: 'kc-admin',
            enabled: true,
            emailVerified: true,
            email: 'Admin@Example.com',
          },
        };
      },
      async isHubAdminSubject() {
        directoryReads += 1;
        return { ok: true, subject: 'kc-admin' };
      },
    },
    mattermostBindings: [],
  });
  const f = fixture();
  await online(f);
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubAdminPolicy: {
      enabled: true,
      async load() {
        return {
          valid: true,
          policy: { identity: { hub_admin_principal: 'Admin@Example.com' } },
        };
      },
    },
    chatIdentities,
    audit: f.audit,
  });
  await f.queue.enqueue({
    id: 'row-revoked',
    postId,
    provider: 'mattermost',
    kind: 'mention',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: postId,
    channelId: 'control-api',
    userId,
    userName: '',
    text: 'stored mention',
    createdAt: '2026-12-14T12:00:00.000Z',
    mode: 'responders',
  });
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId, responder: 'poller', action: 'ack' },
  });
  const env = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId, responder: 'poller' },
  });
  assert.equal(env.actor.principal, '');
  assert.equal(env.actor.email, '');
  assert.equal(env.actor.matchesHubAdminPrincipal, false);
  assert.equal(env.text, 'stored mention');
  assert.equal(directoryReads, 0);
});

test('issue #2083: buildEnvelope records text and conversation clipping metadata and exposes verified turnSession on waitMention', async () => {
  const f = fixture();
  await online(f);
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: { ...f.config, assistantQueueEnabled: true },
    hubChatProvider: 'none',
    audit: f.audit,
  });

  const longConversation = [];
  for (let i = 0; i < 24; i += 1) {
    longConversation.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: i === 23 ? 'c'.repeat(8500) : `earlier-${i}`,
    });
  }
  const created = await create(f.api, person, {
    conversationId: 'saved-chat-2083',
    messageId: 'msg-2083-1',
    replyId: 'rep-2083-1',
    text: 'p'.repeat(8200),
    conversation: longConversation,
  });

  assert.equal(created.truncation?.textTruncated, true);
  assert.equal(created.truncation?.conversationTruncated, true);
  assert.equal(created.truncation?.droppedMessages, 4);
  assert.equal(created.truncation?.clippedHistoryMessages, 1);

  const waited = await queueApi.wait(
    { kind: 'hub', role: 'hub-agent', responder: 'poller', scopes: ['mentions:wait'] },
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  assert.equal(waited.mentions.length, 1);
  const row = waited.mentions[0];
  assert.ok(row.turnSession, 'waitMention must expose verified turnSession for kind=turn');
  assert.match(row.turnSession.operatorKey, /^[0-9a-f]{32}$/);
  assert.match(row.turnSession.chatKey, /^[0-9a-f]{32}$/);
  assert.match(row.turnSession.sessionKey, /^[0-9a-f]{32}$/);
  assert.match(row.turnSession.inputHash, /^[0-9a-f]{24}$/);
  assert.equal(row.turnSession.historyCount, 20);
  assert.equal(row.turnSession.historyHashes.length, 20);
  assert.equal(row.turnSession.textTruncated, true);
  assert.equal(row.turnSession.conversationTruncated, true);
  // Zero raw text, email, or raw chatId in turnSession.
  const serialized = JSON.stringify(row.turnSession);
  assert.ok(!serialized.includes('saved-chat-2083'));
  assert.ok(!serialized.includes(person.email));
  assert.ok(!serialized.includes('pppppp'));
  assert.ok(!serialized.includes('earlier-'));

  // Claim and read via assistant_turn_get: envelope surfaces both truncation booleans and counts.
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });
  const env = await queueApi.call(responderCaller, {
    name: 'assistant_turn_get',
    arguments: { postId: row.postId, responder: 'poller' },
  });
  assert.equal(env.textTruncated, true);
  assert.equal(env.conversationTruncated, true);
  assert.equal(env.conversationDroppedMessages, 4);
  assert.equal(env.conversationClippedMessages, 1);

  // Another operator using the SAME conversationId gets a completely different operatorKey and sessionKey.
  const otherPerson = {
    ...person,
    subject: 'sub-other-admin',
    email: 'other-admin@example.com',
  };
  await create(f.api, otherPerson, {
    conversationId: 'saved-chat-2083',
    messageId: 'msg-2083-other',
    replyId: 'rep-2083-other',
    text: 'hello from bob',
    conversation: [],
  });
  const waitedOther = await queueApi.wait(
    { kind: 'hub', role: 'hub-agent', responder: 'poller', scopes: ['mentions:wait'] },
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  assert.equal(waitedOther.mentions.length, 1);
  assert.equal(waitedOther.mentions[0].turnSession.chatKey, row.turnSession.chatKey);
  assert.notEqual(waitedOther.mentions[0].turnSession.operatorKey, row.turnSession.operatorKey);
  assert.notEqual(waitedOther.mentions[0].turnSession.sessionKey, row.turnSession.sessionKey);
});

test('issue #2083: Session notice progress updates survive terminal reply collection without leaking other progressUpdates', async () => {
  const f = fixture();
  const adapters = new AdapterRegistry();
  adapters.register('fixture', {
    capabilities: { reply: 'pull', attachments: false, progress: true },
  });
  f.api = new AssistantTurns({
    config: f.config,
    store: f.store,
    adapters,
    audit: f.audit,
  });
  await online(f);
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: {
      ...f.config,
      assistantQueueEnabled: true,
      queue: {
        ...f.config.queue,
        callers: [
          ...(f.config.queue?.callers || []),
          {
            kind: 'service-account',
            clientId: 'poller-client',
            responder: 'poller',
            scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
          },
        ],
      },
    },
    hubChatProvider: 'none',
    audit: f.audit,
  });

  const created = await create(f.api, person, {
    conversationId: 'chat-session-notice',
    messageId: 'msg-sn-1',
    replyId: 'rep-sn-1',
    text: 'check status',
    conversation: [],
  });
  const waited = await queueApi.wait(
    { kind: 'hub', role: 'hub-agent', responder: 'poller', scopes: ['mentions:wait'] },
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  const postId = waited.mentions[0].postId;

  // Trusted poller records a Session notice while waking, before terminal reply completes.
  const pollerCaller = {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'poller-client',
    responder: 'poller',
    scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
  };
  await queueApi.call(pollerCaller, {
    name: 'assistant_progress',
    arguments: {
      postId,
      responder: 'poller',
      text: 'Session notice: prior Codex session could not be resumed; started a fresh session using bounded chat history.',
    },
  });
  await queueApi.call(responderCaller, {
    name: 'mention_queue_ack',
    arguments: { postId, responder: 'poller', action: 'ack' },
  });
  await queueApi.call(responderCaller, {
    name: 'assistant_reply',
    arguments: { postId, responder: 'poller', text: 'Cluster is healthy.' },
  });

  // Even if the client did not poll mid-turn, terminal read returns sessionNotices.
  const finalRead = await f.api.read(created.turnId, created.handle);
  assert.equal(finalRead.reply, 'Cluster is healthy.');
  assert.equal(finalRead.progressUpdates, undefined);
  assert.deepEqual(finalRead.sessionNotices, [
    'Session notice: prior Codex session could not be resumed; started a fresh session using bounded chat history.',
  ]);

  // Verify Postgres collectReply SQL path also surfaces sessionNotices and strips caps cleanly.
  const pgNotice =
    'Session notice: chat branch/fork detected; started a fresh isolated Codex session without modifying the earlier thread.';
  const pgQueries = [];
  const fakePgPool = {
    async query(sql, params) {
      pgQueries.push({ sql, params });
      return {
        rows: [
          {
            id: '00000000-0000-4000-8000-000000000099',
            status: 'handled',
            responder: 'codex',
            door: 'openwebui',
            closedReason: 'replied',
            replyBody: 'Fork reply.',
            caps: { sessionNotices: [pgNotice], turnSession: { sessionKey: 'a'.repeat(32) } },
          },
        ],
      };
    },
  };
  const pgStore = new TurnStore({ queue: { pool: fakePgPool }, pool: fakePgPool });
  const pgCollected = await pgStore.collectReply(
    '00000000-0000-4000-8000-000000000099',
    'b'.repeat(64),
  );
  assert.deepEqual(pgCollected.sessionNotices, [pgNotice]);
  assert.equal(pgCollected.caps, undefined);
  assert.match(pgQueries[0].sql, /- 'turnSession' - 'sessionNotices'/);
});

test('issue #2083: MemoryMentionQueue and Postgres MentionQueue preserve turnSession across non-terminal releases and strip only on terminal completion', async () => {
  let nowMs = Date.now();
  const clock = () => nowMs;
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      fixture: {
        enabled: true,
        clientId: 'fixture-client',
        audience: 'fixture-audience',
        responders: [
          { name: 'poller-a', priority: 1, afterSeconds: 0, route: 'queue' },
          { name: 'poller-b', priority: 2, afterSeconds: 60, route: 'queue' },
          { name: 'poller-c', priority: 3, afterSeconds: 120, route: 'queue' },
        ],
      },
    }),
    ASSISTANT_QUEUE_CALLERS: JSON.stringify([
      {
        kind: 'service-account',
        clientId: 'poller-a',
        responder: 'poller-a',
        scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
      },
      {
        kind: 'service-account',
        clientId: 'poller-b',
        responder: 'poller-b',
        scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
      },
      {
        kind: 'service-account',
        clientId: 'poller-c',
        responder: 'poller-c',
        scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
      },
    ]),
  });
  config.rules[0].responders = [
    { name: 'poller-a', priority: 1, afterSeconds: 0, route: { type: 'queue' }, kinds: ['turn'] },
    {
      name: 'poller-b',
      priority: 2,
      afterSeconds: 600,
      route: { type: 'queue' },
      kinds: ['turn'],
    },
    {
      name: 'poller-c',
      priority: 3,
      afterSeconds: 1200,
      route: { type: 'queue' },
      kinds: ['turn'],
    },
  ];
  const queue = new MemoryMentionQueue({ now: clock });
  const audit = new FakeAudit();
  const adapters = new AdapterRegistry();
  adapters.register('fixture', {
    capabilities: { reply: 'pull', attachments: false, progress: true },
  });
  const store = new TurnStore({ queue, now: clock });
  const api = new AssistantTurns({ config, store, adapters, audit, now: clock });
  const f = { api, config, store, queue, audit, adapters };
  await f.queue.setHealth('poller-a', 'up', new Date(nowMs).toISOString());
  await f.queue.setHealth('poller-b', 'up', new Date(nowMs).toISOString());
  await f.queue.setHealth('poller-c', 'up', new Date(nowMs).toISOString());
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: {
      ...f.config,
      assistantQueueEnabled: true,
      queue: {
        ...f.config.queue,
        claimTimeoutSeconds: 60,
      },
    },
    hubChatProvider: 'none',
    audit: f.audit,
    now: clock,
  });

  await create(f.api, person, {
    conversationId: 'chat-preserve-session',
    messageId: 'msg-ps-1',
    replyId: 'rep-ps-1',
    text: 'hello persistent session',
    conversation: [],
  });

  const waiterA = {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'poller-a',
    responder: 'poller-a',
    scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
  };
  const waiterB = { ...waiterA, client: 'poller-b', responder: 'poller-b' };
  const waiterC = { ...waiterA, client: 'poller-c', responder: 'poller-c' };

  const w1 = await queueApi.wait(
    waiterA,
    new URLSearchParams({ responder: 'poller-a', kinds: 'turn', timeout: '0' }),
  );
  assert.equal(w1.mentions.length, 1);
  const expectedSession = w1.mentions[0].turnSession;
  const postId = w1.mentions[0].postId;
  assert.ok(expectedSession?.sessionKey);

  // 1) deferHold preserves turnSession.
  await queueApi.release(waiterA, { postId, responder: 'poller-a', defer: true });
  const w2 = await queueApi.wait(
    waiterA,
    new URLSearchParams({ responder: 'poller-a', kinds: 'turn', timeout: '0' }),
  );
  assert.deepEqual(w2.mentions[0]?.turnSession, expectedSession);

  // 2) failHold preserves turnSession for failover responder.
  await queueApi.release(waiterA, {
    postId,
    responder: 'poller-a',
    category: 'nonzero_exit',
  });
  const w3 = await queueApi.wait(
    waiterB,
    new URLSearchParams({ responder: 'poller-b', kinds: 'turn', timeout: '0' }),
  );
  assert.deepEqual(w3.mentions[0]?.turnSession, expectedSession);

  // 3) releaseExpired preserves turnSession after claim timeout.
  await queueApi.call(waiterB, {
    name: 'mention_queue_ack',
    arguments: { postId, responder: 'poller-b', action: 'ack' },
  });
  nowMs += 120_000;
  await f.queue.setHealth('poller-a', 'up', new Date(nowMs).toISOString());
  await f.queue.setHealth('poller-b', 'up', new Date(nowMs).toISOString());
  await f.queue.setHealth('poller-c', 'up', new Date(nowMs).toISOString());
  await f.queue.releaseExpired({ now: nowMs, claimTimeoutMs: 60_000 });
  const w4 = await queueApi.wait(
    waiterC,
    new URLSearchParams({ responder: 'poller-c', kinds: 'turn', timeout: '0' }),
  );
  assert.deepEqual(w4.mentions[0]?.turnSession, expectedSession);

  // 4) adminRelease preserves turnSession.
  await f.queue.adminRelease({ postId });
  const w5 = await queueApi.wait(
    waiterC,
    new URLSearchParams({ responder: 'poller-c', kinds: 'turn', timeout: '0' }),
  );
  assert.deepEqual(w5.mentions[0]?.turnSession, expectedSession);

  // 5) Terminal finishAssistantReply strips turnSession.
  await queueApi.call(waiterC, {
    name: 'mention_queue_ack',
    arguments: { postId, responder: 'poller-c', action: 'ack' },
  });
  await queueApi.call(waiterC, {
    name: 'assistant_reply',
    arguments: { postId, responder: 'poller-c', text: 'Done!' },
  });
  assert.equal(f.queue.rows.get(postId)?.caps?.turnSession, undefined);

  // 6) Terminal closeUnanswered also strips turnSession in memory.
  await create(f.api, person, {
    conversationId: 'chat-preserve-session-2',
    messageId: 'msg-ps-2',
    replyId: 'rep-ps-2',
    text: 'will time out',
    conversation: [],
  });
  const wTimeout = await queueApi.wait(
    waiterA,
    new URLSearchParams({ responder: 'poller-a', kinds: 'turn', timeout: '0' }),
  );
  const timeoutPostId = wTimeout.mentions[0].postId;
  assert.ok(f.queue.rows.get(timeoutPostId)?.caps?.turnSession);
  await f.queue.closeUnanswered(timeoutPostId, {
    notice: 'Unanswered',
    delivery: 'pull',
    replyPostId: 'unanswered:1',
  });
  assert.equal(f.queue.rows.get(timeoutPostId)?.caps?.turnSession, undefined);

  // 7) Postgres MentionQueue SQL parity: non-terminal paths preserve turnSession;
  //    terminal finishAssistantReply and closeUnanswered strip turnSession.
  const sqlLog = [];
  const fakePool = {
    async query(sql) {
      sqlLog.push(sql);
      if (/SELECT[\s\S]*FROM mention_queue/i.test(sql)) {
        return {
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000123',
              post_id: 'turn:pg-parity',
              kind: 'turn',
              status: 'waking',
              responder: 'poller-a',
              caps: { turnSession: expectedSession },
              reply_post_id: null,
            },
          ],
        };
      }
      return {
        rows: [
          {
            id: '00000000-0000-4000-8000-000000000123',
            post_id: 'turn:pg-parity',
            status: 'pending',
          },
        ],
      };
    },
  };
  const pgQueue = new MentionQueue({ pool: fakePool, now: clock });

  sqlLog.length = 0;
  await pgQueue.deferHold('turn:pg-parity', 'poller-a');
  await pgQueue.failHold('turn:pg-parity', 'poller-a', { category: 'nonzero_exit' });
  await pgQueue.releaseExpired({ now: nowMs, claimTimeoutMs: 60_000 });
  await pgQueue.adminRelease({ postId: 'turn:pg-parity' });
  const nonTerminalUpdates = sqlLog.filter((s) => /UPDATE mention_queue/i.test(s));
  assert.ok(nonTerminalUpdates.length >= 4);
  for (const sql of nonTerminalUpdates) {
    assert.ok(
      !sql.includes("- 'turnSession'"),
      `non-terminal PG update must preserve turnSession: ${sql}`,
    );
  }

  sqlLog.length = 0;
  await pgQueue.finishAssistantReply('turn:pg-parity', {
    replyPostId: 'reply:1',
    replyBody: 'ok',
    delivery: 'pull',
    responder: 'poller-a',
  });
  await pgQueue.closeUnanswered('turn:pg-parity', {
    notice: 'Unanswered',
    delivery: 'pull',
    replyPostId: 'unanswered:1',
  });
  const terminalUpdates = sqlLog.filter((s) => /UPDATE mention_queue/i.test(s));
  assert.equal(terminalUpdates.length, 2);
  for (const sql of terminalUpdates) {
    assert.ok(sql.includes("- 'turnSession'"), `terminal PG update must strip turnSession: ${sql}`);
  }
});

test('issue #2083: restricted child cannot spoof Session notice and trusted poller notices bypass progress rate/count limits', async () => {
  let nowMs = Date.parse('2026-12-20T12:30:00Z');
  const clock = () => nowMs;
  const config = parseAssistantQueueConfig({
    ASSISTANT_QUEUE_ENABLED: 'true',
    ASSISTANT_QUEUE_DOORS: JSON.stringify({
      fixture: {
        enabled: true,
        clientId: 'fixture-client',
        audience: 'fixture-audience',
        responders: [{ name: 'poller', priority: 1, route: 'queue' }],
      },
    }),
    ASSISTANT_QUEUE_CALLERS: JSON.stringify([
      {
        kind: 'service-account',
        clientId: 'poller-client',
        responder: 'poller',
        scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
      },
    ]),
  });
  const queue = new MemoryMentionQueue({ now: clock });
  const audit = new FakeAudit();
  const adapters = new AdapterRegistry();
  adapters.register('fixture', {
    capabilities: { reply: 'pull', attachments: false, progress: true },
  });
  const store = new TurnStore({ queue, now: clock });
  const api = new AssistantTurns({ config, store, adapters, audit, now: clock });
  const f = { api, config, store, queue, audit, adapters };
  await f.queue.setHealth('poller', 'up', new Date(nowMs).toISOString());
  const queueApi = new MentionQueueApi({
    store: f.queue,
    config: {
      ...f.config,
      assistantQueueEnabled: true,
      queue: {
        ...f.config.queue,
        progressMinIntervalMs: 2000,
        progressMaxUpdates: 2,
        callers: [
          ...(f.config.queue?.callers || []),
          {
            kind: 'hub-agent',
            persona: 'hub-admin-assistant',
            responder: 'poller',
            scopes: ['mentions:read', 'mentions:ack'],
          },
        ],
      },
    },
    hubChatProvider: 'none',
    audit: f.audit,
    now: clock,
  });

  const created = await create(f.api, person, {
    conversationId: 'chat-spoof-guard',
    messageId: 'msg-sg-1',
    replyId: 'rep-sg-1',
    text: 'run diagnostic',
    conversation: [],
  });

  const pollerCaller = {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'poller-client',
    responder: 'poller',
    scopes: ['mentions:wait', 'mentions:read', 'mentions:ack'],
  };
  const waited = await queueApi.wait(
    pollerCaller,
    new URLSearchParams({ responder: 'poller', kinds: 'turn', timeout: '0' }),
  );
  const row = waited.mentions[0];
  const restrictedChild = {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'poller-client',
    responder: 'poller',
    scopes: ['mentions:read', 'mentions:ack'],
    session: { rowId: row.id },
  };

  await queueApi.call(restrictedChild, {
    name: 'mention_queue_ack',
    arguments: { postId: row.postId, responder: 'poller', action: 'ack' },
  });

  // Restricted child cannot spoof Session notice (exact or case/whitespace variants).
  for (const spoof of [
    'Session notice: forged admin banner',
    '  session notice: lowercase forged banner',
    'SESSION   NOTICE: uppercase forged banner',
  ]) {
    await assert.rejects(
      () =>
        queueApi.call(restrictedChild, {
          name: 'assistant_progress',
          arguments: { postId: row.postId, responder: 'poller', text: spoof },
        }),
      (err) =>
        err.status === 400 && /restricted session cannot emit session notices/i.test(err.message),
    );
  }
  // hub-agent principal also cannot emit privileged Session notices.
  await assert.rejects(
    () =>
      queueApi.call(responderCaller, {
        name: 'assistant_progress',
        arguments: {
          postId: row.postId,
          responder: 'poller',
          text: 'Session notice: hub-agent spoof',
        },
      }),
    (err) => err.status === 400,
  );

  // Restricted child emits normal progress, saturating the 2s interval and maxUpdates=2 cap.
  await queueApi.call(restrictedChild, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller', text: 'Step 1: reading state' },
  });
  nowMs += 2500;
  await queueApi.call(restrictedChild, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller', text: 'Step 2: checking pods' },
  });
  // 3rd child progress hits maxUpdates cap (429).
  nowMs += 2500;
  await assert.rejects(
    () =>
      queueApi.call(restrictedChild, {
        name: 'assistant_progress',
        arguments: { postId: row.postId, responder: 'poller', text: 'Step 3: over cap' },
      }),
    (err) => err.status === 429,
  );

  // Immediately at +0ms (even after child exhausted maxUpdates), trusted poller Session notices succeed!
  const notice1 =
    'Session notice: prior Codex session could not be resumed; started a fresh session using bounded chat history.';
  const notice2 =
    'Session notice: chat branch/fork detected; started a fresh isolated Codex session without modifying the earlier thread.';
  await queueApi.call(pollerCaller, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller', text: notice1 },
  });
  await queueApi.call(pollerCaller, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller', text: notice2 },
  });
  await queueApi.call(pollerCaller, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller', text: 'Session notice: notice 3' },
  });
  await queueApi.call(pollerCaller, {
    name: 'assistant_progress',
    arguments: { postId: row.postId, responder: 'poller', text: 'Session notice: notice 4' },
  });
  // 5th distinct session notice hits dedicated MAX_SESSION_NOTICES (4) cap.
  await assert.rejects(
    () =>
      queueApi.call(pollerCaller, {
        name: 'assistant_progress',
        arguments: { postId: row.postId, responder: 'poller', text: 'Session notice: notice 5' },
      }),
    (err) => err.status === 429 && /session notice cap/i.test(err.message),
  );

  // Mid-turn read exposes structured sessionNotices separately from child progressUpdates.
  const midRead = await f.api.read(created.turnId, created.handle);
  assert.equal(midRead.reply, null);
  assert.deepEqual(
    midRead.progressUpdates.map((u) => u.text),
    ['Step 1: reading state', 'Step 2: checking pods'],
  );
  assert.deepEqual(midRead.sessionNotices, [
    notice1,
    notice2,
    'Session notice: notice 3',
    'Session notice: notice 4',
  ]);

  // Terminal reply succeeds, and subsequent /mentions/renew confirms 409 'mention already replied'.
  await queueApi.call(restrictedChild, {
    name: 'assistant_reply',
    arguments: { postId: row.postId, responder: 'poller', text: 'All checks passed.' },
  });
  await assert.rejects(
    () =>
      queueApi.call(pollerCaller, {
        name: 'mention_queue_ack',
        arguments: { postId: row.postId, responder: 'poller', action: 'renew' },
      }),
    (err) => err.status === 409 && /already replied/i.test(err.message),
  );

  // Postgres recordProgress with isSessionNotice=true bypasses progressSeq/minIntervalMs and bounds sessionNotices.
  const pgUpdates = [];
  const pgClient = {
    async query(sql, params) {
      if (/SELECT[\s\S]*FOR UPDATE/i.test(sql)) {
        return {
          rows: [
            {
              id: '00000000-0000-4000-8000-000000000777',
              post_id: 'turn:pg-notice',
              kind: 'turn',
              status: 'acked',
              responder: 'poller',
              acked_by: 'poller',
              acked_at: new Date(nowMs).toISOString(),
              reply_post_id: null,
              caps: {
                progressSeq: 30,
                lastProgressAt: new Date(nowMs).toISOString(),
                progressUpdates: [{ seq: 30, text: 'busy' }],
              },
            },
          ],
        };
      }
      if (/UPDATE mention_queue/i.test(sql)) {
        pgUpdates.push(JSON.parse(params[1]));
      }
      return { rows: [] };
    },
    release() {},
  };
  const pgQueue = new MentionQueue({ pool: { connect: async () => pgClient }, now: clock });
  const pgRes = await pgQueue.recordProgress('turn:pg-notice', notice1, {
    responder: 'poller',
    now: nowMs,
    minIntervalMs: 2000,
    maxUpdates: 30,
    isSessionNotice: true,
  });
  assert.equal(pgRes.ok, true);
  assert.equal(pgRes.sessionNotice, true);
  assert.equal(pgUpdates.length, 1);
  assert.deepEqual(pgUpdates[0].sessionNotices, [notice1]);
  assert.equal(pgUpdates[0].progressSeq, 30);
  assert.deepEqual(pgUpdates[0].progressUpdates, [{ seq: 30, text: 'busy' }]);
});
