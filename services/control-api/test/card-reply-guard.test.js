import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardEventRow, eventFields } from '../src/card-events.js';
import { mattermostEquivalent } from '../src/hub-chat-contract.js';
import { MemoryMentionQueue, MentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { parseMentionRouterConfig } from '../src/mention-router.js';

const now = Date.parse('2026-11-04T01:00:00Z');
const root = 'r'.repeat(26);
const event = (commentId, cardId = '123') =>
  cardEventRow({
    card: { id: cardId, state: { origin: `thread:${root}` } },
    boardId: '456',
    commentId,
    event: 'card.report',
    rule: 'REPORT',
    now,
  });
const mention = (postId, hours) => ({
  id: postId,
  postId,
  rootId: postId,
  channelName: 'support',
  mode: 'responders',
  kind: 'mention',
  createdAt: new Date(now - hours * 3_600_000).toISOString(),
  rule: 'hub-admin-assistant',
});
const apiFor = (store, queue = {}) =>
  new MentionQueueApi({ store, config: { queue }, now: () => now });

for (const backend of ['memory', 'postgres']) {
  test(`${backend}: answered root permits each new claimed card event, with event-scoped retries`, async () => {
    const memory = new MemoryMentionQueue({ now: () => now });
    await memory.enqueue(mention(root, 1));
    Object.assign(memory.rows.get(root), {
      status: 'handled',
      replyPostId: 'original-reply',
      responder: 'codex',
    });
    const pool = {
      async query(sql, args) {
        if (sql.startsWith('SELECT')) return { rows: memory.rowsForAnchor(args[0]) };
        if (sql.includes("SET reply_post_id = 'pending'")) {
          const row = memory.rows.get(args[0]);
          // Model the atomic PostgreSQL predicate, including an intervening concurrent reservation.
          assert.match(sql, /kind <> 'event' AND reply_post_id = 'pending'/);
          if (
            row.replyPostId ||
            !['acked', 'waking', 'handled'].includes(row.status) ||
            row.responder !== args[1]
          )
            return { rows: [] };
          row.replyPostId = 'pending';
          return { rows: [{ post_id: row.postId }] };
        }
        throw Error('unexpected SQL');
      },
    };
    const store = backend === 'memory' ? memory : new MentionQueue({ pool });
    for (const id of ['first', 'second']) {
      const row = event(id);
      await memory.enqueueEvent(row);
      Object.assign(memory.rows.get(row.postId), { status: 'acked', responder: 'codex' });
      const key = { cardId: '123', eventId: row.postId };
      assert.equal((await store.beginReply(root, 'cursor', key)).ok, false);
      assert.equal((await store.beginReply('other-root', 'codex', key)).ok, false);
      assert.equal((await store.beginReply(root, 'codex', { ...key, cardId: 'wrong' })).ok, false);
      const concurrent = await Promise.all([
        store.beginReply(root, 'codex'),
        store.beginReply(root, 'codex', key),
      ]);
      assert.equal(
        concurrent.filter((result) => result.ok).length,
        1,
        'concurrent sends have exactly one winner',
      );
      const held = concurrent.find((result) => result.ok);
      assert.equal(held.ok, true);
      assert.equal(held.postId, row.postId);
      assert.equal(
        (await store.beginReply(root, 'codex', key)).ok,
        false,
        'in-flight event is exclusive',
      );
      await memory.cancelReply(row.postId);
      assert.equal((await store.beginReply(root, 'codex', key)).ok, true, 'failed send may retry');
      await memory.finishReply(row.postId, `reply-${id}`);
      assert.equal(
        (await store.beginReply(root, 'codex', key)).ok,
        false,
        'successful event cannot replay',
      );
      await memory.enqueueEvent(row);
      assert.equal(
        (await store.beginReply(root, 'codex', key)).ok,
        false,
        'duplicate intake cannot reopen event',
      );
    }
    assert.equal(memory.rows.get(root).replyPostId, 'original-reply');
    assert.equal(eventFields(event('first')).eventId, event('first').postId);
  });
}

test('an explicit event never bypasses the guard when missing or in a different origin', async () => {
  const memory = new MemoryMentionQueue({ now: () => now });
  await assert.rejects(
    apiFor(memory).beginReply({}, { postId: root, eventId: event('missing').postId }),
    (e) => e.status === 409,
  );
});

test('root guard ignores old claims, channel matches and references, and keeps fresh mentions guarded', async () => {
  const store = new MemoryMentionQueue({ now: () => now, maxPending: 1000 });
  const api = apiFor(store);
  for (const status of ['pending', 'waking', 'acked']) {
    store.rows.clear();
    await store.enqueue(mention(root, 25));
    Object.assign(store.rows.get(root), {
      status,
      ackedBy: 'human:test',
      responder: 'codex',
      ackedAt: new Date(now).toISOString(),
    });
    await api.guardRootPost(
      { kind: 'human', email: 'test' },
      { channel: 'support', message: `@assistant ${root}`, username: 'assistant' },
    );
    await assert.rejects(
      apiFor(store, { rootGuardMaxAgeHours: 48 }).guardRootPost({}, { channel: 'support' }),
      (e) => e.status === 409,
    );
  }
  store.rows.clear();
  // Stale rows must not fill the scan before a fresh mention is considered.
  for (let i = 0; i < 501; i++) await store.enqueue(mention(`old-${i}`, 25));
  await store.enqueue(mention('fresh', 24));
  await assert.rejects(api.guardRootPost({}, { channel: 'support' }), (e) => e.status === 409);
  await api.guardRootPost({}, { channel: 'signatures', message: 'unrelated' });
});

test('PostgreSQL filters old rows before its limit', async () => {
  const queue = new MentionQueue({
    pool: {
      async query(sql, args) {
        assert.match(sql, /COALESCE\(created_at, received_at\) >= \$3[\s\S]*LIMIT \$1/);
        assert.equal(args[2], new Date(now).toISOString());
        return { rows: [] };
      },
    },
  });
  assert.deepEqual(await queue.listForSweep({ since: now }), []);
});

test('root guard age defaults to 24 hours and validates the configured range', () => {
  assert.equal(parseMentionRouterConfig({}).queue.rootGuardMaxAgeHours, 24);
  assert.equal(
    parseMentionRouterConfig({ MENTION_ROUTER_QUEUE_ROOT_GUARD_MAX_AGE_HOURS: '48' }).queue
      .rootGuardMaxAgeHours,
    48,
  );
  for (const value of ['0', '-1', '2161', 'bad'])
    assert.throws(() =>
      parseMentionRouterConfig({ MENTION_ROUTER_QUEUE_ROOT_GUARD_MAX_AGE_HOURS: value }),
    );
});

test('hub chat forwards the responder and card event binding to Mattermost', () => {
  const args = {
    threadId: root,
    message: 'result',
    responder: 'codex',
    cardId: '123',
    eventId: event('a').postId,
  };
  const mapped = mattermostEquivalent('hub_chat_reply', args);
  assert.deepEqual(mapped.arguments, {
    postId: root,
    message: 'result',
    responder: 'codex',
    cardId: '123',
    eventId: event('a').postId,
  });
});

test('event coalescing is scoped to the card and origin thread', async () => {
  const queue = new MemoryMentionQueue({ now: () => now });
  const first = event('origin-one');
  const second = event('origin-two');
  second.rootId = 's'.repeat(26);
  second.caps.origin = { rootId: second.rootId };
  await queue.enqueueEvent(first);
  await queue.enqueueEvent(second);
  assert.equal(queue.rows.size, 2);
  for (const row of [first, second]) {
    await queue.ack({ postId: row.postId, action: 'ack', actor: 'human:test', responder: 'codex' });
    assert.equal(
      (await queue.beginReply(row.rootId, 'codex', { cardId: '123', eventId: row.postId })).postId,
      row.postId,
    );
    const wrongRoot = row.rootId === root ? second.rootId : root;
    assert.equal(
      (await queue.beginReply(wrongRoot, 'codex', { cardId: '123', eventId: row.postId })).ok,
      false,
    );
  }
});
