import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { envelopeFromRow } from '../src/assistant/envelope.js';
import { MemoryMentionQueue, MentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import {
  DEFAULT_MENTION_QUEUE_CALLERS,
  MENTION_SCHEMA,
  MENTION_V2_SCHEMA,
  mentionDeliveryPayload,
  WORK_SCHEMA,
} from '../src/mention-router.js';
import { Requests } from '../src/requests.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');

const POLLER = Object.freeze({
  kind: 'service-account',
  client: 'axle-responder-codex',
  subject: 'service-account:axle-responder-codex',
  scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
});

const CALLERS = Object.freeze([
  ...DEFAULT_MENTION_QUEUE_CALLERS,
  {
    kind: 'service-account',
    clientId: 'axle-responder-codex',
    responder: 'codex',
    scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
  },
]);

function makeApi(store, { fetchImpl = null } = {}) {
  return new MentionQueueApi({
    store,
    audit: { async append() {} },
    now: () => NOW,
    sleep: async () => {},
    mattermost: { url: 'https://chat.example.com/api/v4', token: 'mm-token-test' },
    fetchImpl:
      fetchImpl ||
      (async () => {
        throw new Error('Mattermost must not be called for control-api/requests wakes');
      }),
    config: {
      enabled: true,
      queue: {
        callers: CALLERS,
        maxWaitSeconds: 0,
        retentionHours: 168,
        claimTimeoutSeconds: 600,
      },
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          responders: [{ name: 'codex', route: { type: 'queue' }, priority: 1, afterSeconds: 0 }],
        },
      ],
    },
  });
}

test('issue #2364: enqueueHubAdminMention -> wait/claim -> resolve requestId without any Mattermost lookup', async () => {
  const store = new MemoryMentionQueue({ now: () => NOW });
  const requests = new Requests({
    pool: null,
    audit: { async append() {} },
    mentionQueue: store,
    humanEscalation: false,
    now: () => NOW,
  });
  const requestId = randomUUID();
  const res = await requests.enqueueHubAdminMention(
    { id: requestId, slug: 'acme', kind: 'support' },
    'hub-agent:main',
    'human sign-off required',
  );
  assert.equal(res, 'enqueued');

  const mattermostCalls = [];
  const api = makeApi(store, {
    fetchImpl: async (url) => {
      mattermostCalls.push(String(url));
      throw new Error(`unexpected Mattermost call: ${url}`);
    },
  });

  // 1. mention_queue_list exposes requestId structurally before claim.
  const listed = await api.call(POLLER, {
    name: 'mention_queue_list',
    arguments: { limit: 10, waitSeconds: 0, responder: 'codex' },
  });
  assert.equal(listed.mentions.length, 1);
  assert.equal(listed.mentions[0].channelId, 'control-api');
  assert.equal(listed.mentions[0].channelName, 'requests');
  assert.equal(listed.mentions[0].requestId, requestId);
  assert.notEqual(listed.mentions[0].postId, requestId);

  // 2. GET /api/hub/mentions/wait returns ids-only row with structural requestId and no text.
  const waited = await api.wait(
    POLLER,
    new URLSearchParams({ responder: 'codex', timeout: '0', kinds: 'mention,routine,event,turn' }),
  );
  assert.equal(waited.mentions.length, 1);
  const wake = waited.mentions[0];
  assert.equal(wake.kind, 'mention');
  assert.equal(wake.channelId, 'control-api');
  assert.equal(wake.channelName, 'requests');
  assert.equal(wake.requestId, requestId);
  assert.equal('text' in wake, false, 'wait payload must remain ids-only without message text');

  // 3. mention_queue_ack(action: ack) returns requestId and makes zero Mattermost calls.
  const acked = await api.call(POLLER, {
    name: 'mention_queue_ack',
    arguments: { postId: wake.postId, action: 'ack', responder: 'codex' },
  });
  assert.equal(acked.status, 'acked');
  assert.equal(acked.requestId, requestId);

  // 4. After claim, mention_queue_list no longer returns the row, but assistant_turn_get
  //    returns structural requestId and door: 'control-api' without any Mattermost lookup.
  const afterClaimList = await api.call(POLLER, {
    name: 'mention_queue_list',
    arguments: { limit: 10, waitSeconds: 0, responder: 'codex' },
  });
  assert.equal(afterClaimList.mentions.length, 0);

  const envelope = await api.call(POLLER, {
    name: 'assistant_turn_get',
    arguments: { postId: wake.postId, responder: 'codex' },
  });
  assert.equal(envelope.schema, 'axle.assistant.turn.v1');
  assert.equal(envelope.door, 'control-api');
  assert.equal(envelope.requestId, requestId);

  // 5. mention_verify fails closed (not a human chat approval) without hitting Mattermost.
  const verified = await api.call(POLLER, {
    name: 'mention_verify',
    arguments: { postId: wake.postId, responder: 'codex' },
  });
  assert.equal(verified.requestId, requestId);
  assert.equal(verified.authorIsHubAdmin, false);
  assert.equal(verified.deleted, false);
  assert.equal(verified.edited, false);
  assert.equal(verified.approve, null);

  // 6. assistant_reply refuses control-api/requests wakes cleanly (409) without hitting Mattermost.
  await assert.rejects(
    () =>
      api.call(POLLER, {
        name: 'assistant_reply',
        arguments: { postId: wake.postId, responder: 'codex', text: 'attempting chat reply' },
      }),
    (err) => err.status === 409 && /requests_comment/.test(err.message),
  );

  // 7. Renew and handled both succeed and preserve requestId.
  const renewed = await api.call(POLLER, {
    name: 'mention_queue_ack',
    arguments: { postId: wake.postId, action: 'renew', responder: 'codex' },
  });
  assert.equal(renewed.requestId, requestId);

  const handled = await api.call(POLLER, {
    name: 'mention_queue_ack',
    arguments: { postId: wake.postId, action: 'handled', responder: 'codex' },
  });
  assert.equal(handled.status, 'handled');
  assert.equal(handled.requestId, requestId);
  assert.deepEqual(mattermostCalls, []);
});

test('issue #2364: malformed or untrusted requestId fails closed and never leaks into row or payload', async () => {
  const store = new MemoryMentionQueue({ now: () => NOW });
  const badIds = [
    '@hub-admin-assistant Decision needed on acme support ticket',
    'req-1\nINJECT=1',
    '../etc/passwd',
    'a'.repeat(81),
    '',
    '  req-1  ',
  ];
  for (const [idx, bad] of badIds.entries()) {
    const postId = `bad-req-${idx}`;
    await store.enqueue({
      id: `row-${idx}`,
      postId,
      rule: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      rootId: postId,
      channelId: 'control-api',
      channelName: 'requests',
      userId: 'control-api',
      userName: 'hub-agent:main',
      text: 'body',
      requestId: bad,
      caps: { requestId: bad },
      createdAt: new Date(NOW).toISOString(),
      mode: 'fanout',
    });
    const stored = await store.get(postId);
    assert.equal('requestId' in stored, false, `bad requestId ${JSON.stringify(bad)} must drop`);
    assert.equal(stored.caps, null);
    const env = envelopeFromRow(stored);
    assert.equal('requestId' in env, false);
  }
});

test('issue #2364: webhook payloads carry validated requestId and omit it on ordinary Mattermost mentions', () => {
  const reqId = randomUUID();
  const baseEvent = {
    id: 'row-1',
    postId: randomUUID(),
    rootId: randomUUID(),
    channelId: 'control-api',
    channelName: 'requests',
    userId: 'control-api',
    userName: 'hub-agent:main',
    text: '@hub-admin-assistant Decision needed',
    createdAt: new Date(NOW).toISOString(),
    caps: { requestId: reqId },
  };
  const v1 = mentionDeliveryPayload(
    baseEvent,
    { name: 'hub-admin-assistant', mention: 'hub-admin-assistant' },
    'deliv-1',
  );
  assert.equal(v1.schema, MENTION_SCHEMA);
  assert.equal(v1.requestId, reqId);

  const v2 = mentionDeliveryPayload(
    baseEvent,
    { name: 'hub-admin-assistant', mention: 'hub-admin-assistant', payload: 'ids' },
    'deliv-2',
  );
  assert.equal(v2.schema, MENTION_V2_SCHEMA);
  assert.equal(v2.requestId, reqId);

  const workEvent = mentionDeliveryPayload(
    { ...baseEvent, kind: 'event', caps: { event: 'request.needs-human', requestId: reqId } },
    { name: 'hub-admin-assistant', mention: 'hub-admin-assistant' },
    'deliv-3',
  );
  assert.equal(workEvent.schema, WORK_SCHEMA);
  assert.equal(workEvent.requestId, reqId);

  const ordinary = mentionDeliveryPayload(
    {
      id: 'row-mm',
      postId: 'a'.repeat(26),
      rootId: 'a'.repeat(26),
      channelId: 'chan11111111',
      channelName: 'hub-ops',
      userId: 'user11111111',
      userName: 'admin',
      text: '@hub-admin-assistant hello',
      createdAt: new Date(NOW).toISOString(),
    },
    { name: 'hub-admin-assistant', mention: 'hub-admin-assistant' },
    'deliv-4',
  );
  assert.equal('requestId' in ordinary, false);
});

test('issue #2364: Postgres MentionQueue persists requestId in caps and returns it on ack and renew', async () => {
  const reqId = randomUUID();
  const postId = randomUUID();
  const queries = [];
  const queue = new MentionQueue({
    pool: {
      async query(sql, params = []) {
        queries.push({ sql: sql.trim(), params });
        if (/^SELECT count\(\*\)/.test(sql.trim())) return { rows: [{ n: 0 }] };
        if (/^INSERT INTO mention_queue/.test(sql.trim())) return { rows: [{ id: params[0] }] };
        if (/^SELECT id, post_id, status, responder, acked_by/.test(sql.trim())) {
          return { rows: [] };
        }
        if (/^UPDATE mention_queue/.test(sql.trim())) {
          return {
            rows: [
              {
                id: 'row-pg-1',
                post_id: postId,
                status: 'acked',
                responder: 'codex',
                caps: { requestId: reqId },
              },
            ],
          };
        }
        return { rows: [] };
      },
    },
  });

  const enq = await queue.enqueue({
    id: 'row-pg-1',
    postId,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: postId,
    channelId: 'control-api',
    channelName: 'requests',
    userId: 'control-api',
    userName: 'hub-agent:main',
    text: '@hub-admin-assistant Decision needed',
    requestId: reqId,
    createdAt: new Date(NOW).toISOString(),
    mode: 'fanout',
  });
  assert.equal(enq.inserted, true);
  const insertCall = queries.find((q) => /^INSERT INTO mention_queue/.test(q.sql));
  assert.equal(insertCall.params[24], JSON.stringify({ requestId: reqId }));

  const acked = await queue.ack({
    postId,
    action: 'ack',
    actor: 'service-account:axle-responder-codex',
    responder: 'codex',
  });
  assert.equal(acked.ok, true);
  assert.equal(acked.requestId, reqId);

  const renewed = await queue.renew({
    postId,
    responder: 'codex',
    now: NOW,
  });
  assert.equal(renewed.ok, true);
  assert.equal(renewed.requestId, reqId);
});
