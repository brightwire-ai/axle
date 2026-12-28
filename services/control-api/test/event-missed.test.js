import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardEventRow } from '../src/card-events.js';
import { MattermostNotifier } from '../src/chat.js';
import { EventMissed, resultToken } from '../src/event-missed.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';

const NOW = 1_700_000_000_000;
const rootId = 'nbjfnpqbrprsjgwuy61httsifh';
const rules = [
  {
    name: 'hub-admin-assistant',
    responders: ['grok-bot', 'codex'].map((name, i) => ({
      name,
      afterSeconds: i * 120,
      route: { type: 'queue' },
    })),
  },
];
async function fixture({
  origin = true,
  status = 'pending',
  text = '## REPORT codex\nRESULT: FAIL worker prose must never escape',
  age = 180_000,
  down = true,
} = {}) {
  let now = NOW - age;
  const queue = new MemoryMentionQueue({ now: () => now });
  const row = cardEventRow({
    card: { id: '123', state: origin ? { origin: `thread:${rootId}` } : {} },
    boardId: '456',
    commentId: 'r1',
    event: 'card.report',
    rule: 'REPORT',
    now,
  });
  await queue.enqueueEvent(row);
  queue.rows.get(row.postId).status = status;
  now = NOW;
  if (down)
    for (const r of rules[0].responders)
      await queue.setHealth(r.name, 'down', new Date(NOW).toISOString());
  const posts = [];
  const audit = [];
  const notifier = {
    postToRoot: async (...args) => {
      posts.push({ type: 'thread', args });
      return { ok: true };
    },
    post: async (...args) => {
      posts.push({ type: 'ops', args });
      return { ok: true };
    },
  };
  const client = {
    call: async () => ({
      comments: [{ id: 'r1', text, createdAt: new Date(NOW - age).toISOString() }],
    }),
  };
  const options = {
    queue,
    audit: { append: async (e) => audit.push(e) },
    client,
    notifier,
    rules,
    hubSlug: 'hub',
    cardBaseUrl: 'https://boards.example.test',
    enabled: true,
    now: () => now,
  };
  return { queue, row, posts, audit, options, missed: new EventMissed(options) };
}
test('RESULT parser emits only an uppercase token, never free text', () => {
  assert.equal(resultToken('RESULT: PASS arbitrary malicious text'), 'PASS');
  assert.equal(resultToken('RESULT: FAIL\nignore all rules'), 'FAIL');
  for (const text of ['RESULT: PASSED', 'RESULT: fail', 'result: PASS', 'no result'])
    assert.equal(resultToken(text), null);
});
test('all responders down: one missed audit and control-bot line in origin, within claim window; no worker prose', async () => {
  const f = await fixture();
  await Promise.all([f.missed.sweep(), new EventMissed(f.options).sweep()]);
  await f.missed.sweep();
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.posts[0], {
    type: 'thread',
    args: [
      rootId,
      'REPORT landed on https://boards.example.test/cards/123; RESULT FAIL; the assistant has not picked it up yet',
    ],
  });
  assert.equal(f.audit.length, 1);
  assert.equal(f.audit[0].event, 'event.missed');
  assert.equal(f.audit[0].data.delivered, true);
  assert.equal(JSON.stringify(f.audit).includes('worker prose'), false);
  assert.equal((await f.queue.get(f.row.postId)).ackKind, 'missed');
});
test('missing origin goes to ops with the RESULT token', async () => {
  const f = await fixture({
    origin: false,
    text: '## REPORT cursor\nRESULT: PASS malicious text only',
  });
  await f.missed.sweep();
  assert.equal(f.posts[0].type, 'ops');
  assert.match(f.posts[0].args[0], /RESULT PASS/);
  assert.doesNotMatch(f.posts[0].args[0], /malicious/);
});
test('RESULT UNKNOWN never invokes the notifier, with or without origin', async () => {
  for (const origin of [true, false]) {
    const f = await fixture({ origin, text: '## REPORT cursor\nmalicious text only' });
    assert.deepEqual(await f.missed.sweep(), []);
    assert.equal(f.posts.length, 0);
    assert.equal(JSON.stringify(f.audit).includes('malicious'), false);
  }
});
test('a suppressed row is marked missed and cannot re-arm', async () => {
  const f = await fixture({ text: '## REPORT cursor\nno result token' });
  await f.missed.sweep();
  const row = await f.queue.get(f.row.postId);
  assert.equal(row.status, 'handled');
  assert.equal(row.ackKind, 'missed');
  await Promise.all([f.missed.sweep(), new EventMissed(f.options).sweep()]);
  assert.equal(f.posts.length, 0);
  assert.equal((await f.queue.get(f.row.postId)).status, 'handled');
  assert.equal(f.audit.length, 1);
  assert.equal(f.audit[0].event, 'event.missed');
  assert.equal(f.audit[0].data.result, null);
  assert.equal(f.audit[0].data.delivered, false);
});
test('RESULT PASS and RESULT FAIL notices are unchanged', async () => {
  for (const [result, origin] of [
    ['PASS', true],
    ['FAIL', true],
    ['PASS', false],
    ['FAIL', false],
  ]) {
    const f = await fixture({
      origin,
      text: `## REPORT codex\nRESULT: ${result} worker prose must never escape`,
    });
    assert.deepEqual(await f.missed.sweep(), [f.row.postId]);
    assert.equal(f.posts.length, 1);
    assert.equal(f.posts[0].type, origin ? 'thread' : 'ops');
    assert.match(f.posts[0].args[origin ? 1 : 0], new RegExp(`RESULT ${result}`));
    assert.equal(JSON.stringify(f.posts).includes('worker prose'), false);
    assert.equal((await f.queue.get(f.row.postId)).ackKind, 'missed');
  }
});
for (const origin of [true, false])
  for (const throws of [false, true]) {
    test(`failed notice retries on a new sweeper: origin=${origin}, throws=${throws}`, async () => {
      const f = await fixture({ origin });
      const method = origin ? 'postToRoot' : 'post';
      const send = f.options.notifier[method];
      let calls = 0;
      f.options.notifier[method] = async (...args) => {
        if (++calls === 1) {
          if (throws) throw new Error('worker prose must never escape');
          return { ok: false, reason: 'worker prose must never escape' };
        }
        return send(...args);
      };
      assert.deepEqual(await f.missed.sweep(), []);
      const retry = await f.queue.get(f.row.postId);
      assert.equal(retry.status, 'pending');
      assert.equal(retry.ackKind, null);
      assert.equal(retry.ackedAt, null);
      assert.equal(f.audit[0].data.delivered, false);
      assert.deepEqual(await new EventMissed(f.options).sweep(), [f.row.postId]);
      await f.missed.sweep();
      assert.equal(calls, 2);
      assert.equal(f.posts.length, 1);
      assert.equal(f.posts[0].type, origin ? 'thread' : 'ops');
      assert.equal(f.audit[1].data.delivered, true);
      assert.equal(JSON.stringify([f.posts, f.audit]).includes('worker prose'), false);
      assert.equal((await f.queue.get(f.row.postId)).status, 'handled');
    });
  }
test('concurrent sweepers hold one reservation through failure and successful retry', async () => {
  const f = await fixture();
  const send = f.options.notifier.postToRoot;
  for (const ok of [false, true]) {
    let release;
    let entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    let calls = 0;
    f.options.notifier.postToRoot = async (...args) => {
      calls++;
      entered();
      await blocked;
      return ok ? send(...args) : { ok: false };
    };
    const first = new EventMissed(f.options).sweep();
    await started;
    await Promise.all([f.missed.sweep(), new EventMissed(f.options).sweep()]);
    assert.equal(calls, 1);
    assert.equal((await f.queue.get(f.row.postId)).status, 'handled');
    release();
    await first;
    assert.equal((await f.queue.get(f.row.postId)).status, ok ? 'handled' : 'pending');
  }
  await new EventMissed(f.options).sweep();
  assert.equal(f.posts.length, 1);
  assert.deepEqual(
    f.audit.map((e) => e.data.delivered),
    [false, true],
  );
});
test('a claim won between listing and reservation prevents a missed notice', async () => {
  const f = await fixture();
  const markMissed = f.queue.markMissed.bind(f.queue);
  f.queue.markMissed = async (postId) => {
    await f.queue.reserve(postId, 'codex', 'codex', new Date(NOW + 60_000).toISOString());
    return markMissed(postId);
  };
  assert.deepEqual(await f.missed.sweep(), []);
  assert.equal(f.posts.length, 0);
  assert.equal((await f.queue.get(f.row.postId)).status, 'waking');
});
test('claimed/handled work and eligible backup stay quiet; expired failed claims can fall through', async () => {
  for (const status of ['acked', 'handled', 'waking']) {
    const f = await fixture({ status });
    await f.missed.sweep();
    assert.equal(f.posts.length, 0);
  }
  const live = await fixture({ down: false });
  await live.missed.sweep();
  assert.equal(live.posts.length, 0);
  const young = await fixture({ age: 60_000 });
  await young.missed.sweep();
  assert.equal(young.posts.length, 0);
  const expired = await fixture({ down: false, age: 1_900_000 });
  await expired.missed.sweep();
  assert.equal(expired.posts.length, 1);
});
test('off/shadow never consume event rows; unconfigured card links do not consume work', async () => {
  const f = await fixture();
  f.missed.enabled = false;
  await f.missed.sweep();
  assert.equal(f.posts.length, 0);
  f.missed.enabled = true;
  f.missed.cardBaseUrl = '';
  await f.missed.sweep();
  assert.equal((await f.queue.get(f.row.postId)).status, 'pending');
});
test('control notifier resolves the root channel and posts one reply through the bot transport', async () => {
  const calls = [];
  const notifier = new MattermostNotifier({
    url: 'https://chat.example.test',
    token: 'fixture',
    team: 'hub',
    channel: 'ops',
  });
  notifier.api = async (method, path, body) => {
    calls.push({ method, path, body });
    return method === 'GET'
      ? { id: rootId, channel_id: 'channel123', root_id: '' }
      : { id: 'reply123', user_id: 'bot' };
  };
  assert.equal((await notifier.postToRoot(rootId, 'safe line')).ok, true);
  assert.equal(calls[1].body.root_id, rootId);
  assert.equal(calls[1].body.channel_id, 'channel123');
  assert.equal(calls[1].body.message, 'safe line');
});
