import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardEventRow, cardOrigin, eventFields } from '../src/card-events.js';
import { MemoryMentionQueue, MentionQueue } from '../src/mention-queue.js';

const card = {
  id: '123',
  state: { owner_type: 'assistant', origin: 'thread:nbjfnpqbrprsjgwuy61httsifh' },
};
const row = (commentId) =>
  cardEventRow({
    card,
    boardId: '456',
    commentId,
    event: 'card.report',
    rule: 'REPORT',
    now: 1_700_000_000_000,
  });
test('STATE origin only; event ids are deterministic and contain no comment text', () => {
  assert.deepEqual(cardOrigin(card), { rootId: 'nbjfnpqbrprsjgwuy61httsifh' });
  assert.equal(cardOrigin({ description: 'Origin: #ops thread nbjfnpqbrprsjgwuy61httsifh' }), null);
  assert.equal(cardOrigin({ state: { origin: 'thread:short' } }), null);
  assert.equal(row('a').postId, row('a').postId);
  assert.match(row('a').postId, /^event:[a-f0-9]{24}$/);
  assert.notEqual(row('a').postId, row('b').postId);
  assert.equal(row('a').text, '');
  assert.equal(eventFields(row('a')).rule, 'REPORT');
});
test('one open row includes claimed rows; duplicate replay never increments; handled allows a new event', async () => {
  const queue = new MemoryMentionQueue();
  const a = row('a');
  await queue.enqueueEvent(a);
  queue.rows.get(a.postId).status = 'acked';
  await queue.enqueueEvent(row('b'));
  await queue.enqueueEvent(row('b'));
  assert.equal(queue.rows.size, 1);
  assert.equal((await queue.get(a.postId)).caps.merged, 2);
  queue.rows.get(a.postId).status = 'handled';
  await queue.enqueueEvent(row('b')); // replay of a coalesced event after restart
  assert.equal(queue.rows.size, 1);
  await queue.enqueueEvent(row('c'));
  assert.equal(queue.rows.size, 2);
});
test('Postgres coalescing holds a per-card transaction lock and rolls back on errors', async () => {
  const calls = [];
  const client = {
    async query(sql, args) {
      calls.push({ sql, args });
      if (sql.includes('eventIds')) return { rows: [] };
      if (sql.includes('FOR UPDATE'))
        return { rows: [{ post_id: row('a').postId, status: 'acked', caps: row('a').caps }] };
      return { rows: [] };
    },
    release() {
      calls.push({ sql: 'release' });
    },
  };
  const queue = new MentionQueue({ pool: { connect: async () => client } });
  const merged = await queue.enqueueEvent(row('b'));
  assert.equal(merged.merged, 2);
  assert.equal(calls[0].sql, 'BEGIN');
  assert.match(calls[1].sql, /pg_advisory_xact_lock/);
  assert.deepEqual(calls[1].args, ['card-event:123']);
  const openRead = calls.find((call) => call.sql.includes('FOR UPDATE'));
  assert.match(openRead.sql, /root_id = \$2/);
  assert.deepEqual(openRead.args, ['123', cardOrigin(card).rootId]);
  assert.equal(calls.at(-2).sql, 'COMMIT');
  assert.equal(calls.at(-1).sql, 'release');
  client.query = async (sql) => {
    calls.push({ sql });
    if (sql.includes('eventIds')) throw Error('database failure');
    return { rows: [] };
  };
  await assert.rejects(queue.enqueueEvent(row('c')), /database failure/);
  assert.equal(calls.at(-2).sql, 'ROLLBACK');
  assert.equal(calls.at(-1).sql, 'release');
});

test('event claim resolves by origin root and permits only one responder reply', async () => {
  const queue = new MemoryMentionQueue();
  const a = row('reply');
  await queue.enqueueEvent(a);
  await queue.ack({ postId: a.postId, action: 'ack', actor: 'human:test', responder: 'codex' });
  const held = await queue.beginReply(cardOrigin(card).rootId, 'codex');
  assert.equal(held.ok, true);
  assert.equal(held.postId, a.postId);
  assert.equal((await queue.beginReply(cardOrigin(card).rootId, 'cursor')).ok, false);
  await queue.finishReply(a.postId, 'reply123456');
  assert.equal((await queue.beginReply(cardOrigin(card).rootId, 'codex')).ok, false);
});
