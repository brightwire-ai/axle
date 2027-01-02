import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  forwardReply,
  makeHandoff,
  privateRequesterExhaustedReason,
  processHandoff,
  requesterRoute,
  requesterSessionEntry,
  resolveRequesterEntry,
  targetBudgetMs,
  visible,
} from './async-session-reply.mjs';

test("current turn route wins over another user's later persisted route", () => {
  const route = requesterRoute(
    {
      turnSourceChannel: 'msteams',
      turnSourceTo: 'original-user',
      turnSourceAccountId: 'account',
      turnSourceThreadId: 'thread',
    },
    'msteams',
    { channel: 'msteams', to: 'later-user' },
  );
  assert.deepEqual(route, {
    channel: 'msteams',
    to: 'original-user',
    accountId: 'account',
    threadId: 'thread',
  });
  assert.equal(
    requesterRoute({ turnSourceChannel: 'msteams' }, 'msteams', {
      channel: 'msteams',
      to: 'later-user',
    }),
    undefined,
  );
  assert.deepEqual(
    requesterRoute({ turnSourceLocal: true }, 'msteams', { channel: 'msteams', to: 'later-user' }),
    { channel: 'webchat' },
  );
});

function fixture(channel = 'msteams') {
  let now = 100;
  const queue = new Map();
  const calls = {
    dispatch: [],
    send: [],
    append: [],
    log: [],
    settleAbandoned: [],
    warn: [],
    deadLetter: [],
    terminal: [],
  };
  let outcome = { status: 'ok', replyText: 'MARKETING_RESULT' };
  const row = makeHandoff(
    {
      runId: 'run-test',
      requesterSessionKey: 'agent:main:test',
      requesterAgentId: 'main',
      requesterSessionId: 'main-incarnation',
      targetSessionId: 'marketing-incarnation',
      route: {
        channel,
        to: 'private-test-target',
        accountId: 'original',
        threadId: 'original-thread',
      },
      sendParams: {
        sessionKey: 'agent:marketing:main',
        agentId: 'marketing',
        message: 'safe private test',
        deliver: false,
      },
    },
    now,
  );
  row.id = row.idempotencyKey;
  queue.set(row.id, structuredClone(row));
  const d = {
    now: () => now,
    assertCurrent() {},
    sessionMatches: async () => true,
    markStarted: async (entry) => {
      queue.get(entry.id).deliveryStartedAt = now;
    },
    dispatch: async (command) => {
      calls.dispatch.push(command);
      return { runId: command.idempotencyKey };
    },
    wait: async () => outcome,
    enqueue: async (entry) => {
      const id = entry.idempotencyKey;
      if (!queue.has(id)) queue.set(id, structuredClone({ ...entry, id }));
    },
    defer: async () => {
      const e = new Error('deferred');
      e.name = 'SessionDeliveryDeferredError';
      throw e;
    },
    send: async (entry, text) =>
      calls.send.push({ route: entry.route, text, id: entry.idempotencyKey }),
    append: async (_, text) => calls.append.push(text),
    log: (...args) => calls.log.push(args),
    settleAbandoned: async (entry) => {
      calls.terminal.push('settle');
      calls.settleAbandoned.push(entry.id);
    },
    warn: (entry, reason) => {
      calls.terminal.push('warn');
      calls.warn.push({ id: entry.id, reason });
    },
    deadLetter: async (entry, reason) => {
      calls.terminal.push('dead-letter');
      calls.deadLetter.push({ id: entry.id, reason, lastError: entry.lastError });
      const error = new Error(reason);
      error.name = 'SessionDeliveryDeadLetteredError';
      throw error;
    },
  };
  return {
    queue,
    calls,
    d,
    row,
    setOutcome: (v) => {
      outcome = v;
    },
    advance: (v) => {
      now += v;
    },
    // JSON roundtrip represents losing all in-memory owners and reloading the
    // exact native queue payload; replay must neither repeat work nor fan out.
    reload: (id = row.id) => JSON.parse(JSON.stringify(queue.get(id))),
    relay: () => [...queue.values()].find((e) => e.axleAsyncReply.stage === 'relay'),
  };
}

test('admission refuses a missing external destination before work starts', () => {
  assert.throws(
    () => makeHandoff({ requesterSessionId: 'existing', route: { channel: 'msteams' } }),
    /no original requester/,
  );
  assert.throws(
    () => makeHandoff({}),
    /existing requester session \(no session entry for the requester canonical key\)/,
  );
});

test('requesterSessionEntry reads OpenClaw 2026.10.35 store shape and fails closed when missing', () => {
  const key = 'agent:main:original-thread';
  const entry = {
    sessionId: 'req-123',
    delivery: { kind: 'external', context: { channel: 'msteams', to: 'private' } },
  };
  assert.equal(requesterSessionEntry({ canonicalKey: key, store: { [key]: entry } }), entry);
  assert.equal(requesterSessionEntry({ canonicalKey: key, entry }), entry);
  assert.equal(
    requesterSessionEntry({ canonicalKey: key, store: {}, entry }),
    undefined,
    'present store missing canonicalKey must not fall back to a stale .entry',
  );
  assert.equal(
    requesterSessionEntry({
      canonicalKey: key,
      store: { [key.toUpperCase()]: entry, 'agent:main:other': entry },
    }),
    undefined,
    'non-canonical keys must not be substituted',
  );
  assert.equal(requesterSessionEntry({ canonicalKey: 'constructor', store: {} }), undefined);
  assert.equal(requesterSessionEntry({ canonicalKey: '__proto__', store: {} }), undefined);
  assert.equal(requesterSessionEntry(null), undefined);
  assert.equal(requesterSessionEntry({}), undefined);
});

// Confirmed on the pinned runtime: a persisted channel session is stored under
// the agent-prefixed canonical key, and the worker reader returns that same
// key with a sessionId. Admission still fail-closes when the snapshot store
// omits the canonical key; the re-read is what recovers that live session.
function channelSessionFixture() {
  const canonicalKey = 'agent:main:msteams:channel:19:example@thread.tacv2';
  const entry = {
    sessionId: 'channel-session',
    chatType: 'channel',
    delivery: {
      kind: 'external',
      context: { channel: 'msteams', to: '19:example@thread.tacv2', threadId: 'thread-1' },
    },
  };
  return {
    canonicalKey,
    persisted: { canonicalKey, store: { [canonicalKey]: entry }, entry },
    admissionSnapshot: { canonicalKey, store: {} },
    entry,
  };
}

test('channel session fixture keeps the canonical store key and sessionId', () => {
  const fixture = channelSessionFixture();
  assert.equal(requesterSessionEntry(fixture.persisted), fixture.entry);
  assert.equal(requesterSessionEntry(fixture.admissionSnapshot), undefined);
  assert.equal(
    requesterSessionEntry({
      canonicalKey: fixture.canonicalKey,
      store: { 'msteams:channel:19:example@thread.tacv2': fixture.entry },
    }),
    undefined,
    'a non-canonical channel key must not be substituted',
  );
});

test('resolveRequesterEntry re-reads only the canonical key and requires a sessionId', () => {
  const fixture = channelSessionFixture();
  assert.equal(
    resolveRequesterEntry(
      fixture.entry,
      { canonicalKey: fixture.canonicalKey, entry: fixture.entry },
      fixture.canonicalKey,
    ),
    fixture.entry,
  );
  assert.equal(
    resolveRequesterEntry(
      undefined,
      { canonicalKey: fixture.canonicalKey, entry: fixture.entry },
      fixture.canonicalKey,
    ),
    fixture.entry,
  );
  assert.equal(
    resolveRequesterEntry(
      undefined,
      { canonicalKey: 'agent:main:other', entry: { sessionId: 'other-session' } },
      fixture.canonicalKey,
    ),
    undefined,
    'a reader result for another key is ignored',
  );
  assert.equal(
    resolveRequesterEntry(
      undefined,
      { canonicalKey: fixture.canonicalKey, entry: { chatType: 'channel' } },
      fixture.canonicalKey,
    ),
    undefined,
  );
  assert.equal(
    resolveRequesterEntry({ sessionId: '' }, { entry: fixture.entry }, fixture.canonicalKey),
    fixture.entry,
  );
});

test('requester turn can end: target result causes a new main turn and original threaded delivery', async () => {
  const f = fixture();
  await processHandoff(f.reload(), f.d);
  assert.equal(f.relay().message, 'MARKETING_RESULT');
  f.setOutcome({ status: 'ok', replyText: 'Here is the marketing result' });
  await processHandoff(f.reload(f.relay().id), f.d);
  assert.equal(f.calls.dispatch[1].sessionKey, 'agent:main:test');
  assert.equal(f.calls.dispatch[1].deliver, false);
  assert.equal(f.calls.dispatch[1].disableMessageTool, true);
  assert.deepEqual(f.calls.send[0].route, f.row.route);
  assert.equal(f.calls.send[0].text, 'Here is the marketing result');
});

test('collect traffic and lane contention cannot merge or overwrite handoffs', async () => {
  const f = fixture();
  f.setOutcome({ status: 'pending' });
  await assert.rejects(processHandoff(f.reload(), f.d), /deferred/);
  f.setOutcome({ status: 'timeout' });
  await assert.rejects(processHandoff(f.reload(), f.d), /deferred/);
  assert.equal(f.calls.dispatch.length, 1);
  assert.equal(f.calls.log.length, 0);
  f.setOutcome({ status: 'ok', replyText: 'result' });
  await processHandoff(f.reload(), f.d);
  assert.equal(f.relay().message, 'result');
  assert.equal(f.calls.dispatch.length, 1);
});

for (const text of [
  '',
  'ANNOUNCE_SKIP',
  'REPLY_SKIP',
  'NO_REPLY',
  'HEARTBEAT_OK',
  'no_reply',
  '**NO_REPLY**',
  'NO_REPLY NO_REPLY',
]) {
  test(`specialist ${JSON.stringify(text)} produces a visible failure notice`, async () => {
    const f = fixture();
    f.setOutcome({ status: 'ok', replyText: text });
    await processHandoff(f.reload(), f.d);
    assert.match(f.relay().message, /no deliverable result/);
    assert.ok(visible(f.relay().message));
  });
}

for (const outcome of [
  { status: 'error', error: 'secret provider details' },
  { status: 'timeout', endedAt: 200 },
]) {
  test(`specialist terminal ${outcome.status} is reported without provider secrets`, async () => {
    const f = fixture();
    f.setOutcome(outcome);
    await processHandoff(f.reload(), f.d);
    assert.match(f.relay().message, /failed or timed out/);
    assert.doesNotMatch(f.relay().message, /secret/);
  });
}

test('restart after target dispatch observes durable run identity without replaying side effects', async () => {
  const f = fixture();
  f.setOutcome({ status: 'pending' });
  await assert.rejects(processHandoff(f.reload(), f.d), /deferred/);
  f.setOutcome({ status: 'ok', replyText: 'after restart' });
  await processHandoff(f.reload(), f.d);
  assert.equal(f.calls.dispatch.length, 1);
  assert.equal(f.relay().message, 'after restart');
});

test('crash after pre-dispatch claim becomes a bounded failure, never a repeated task', async () => {
  const f = fixture();
  await f.d.markStarted(f.row);
  f.setOutcome({ status: 'pending' });
  f.advance(targetBudgetMs);
  await processHandoff(f.reload(), f.d);
  assert.equal(f.calls.dispatch.length, 0);
  assert.match(f.relay().message, /deadline expired/);
});

test('restart between successor insert and predecessor completion inserts one relay', async () => {
  const f = fixture();
  await processHandoff(f.reload(), f.d);
  await processHandoff(f.reload(), f.d);
  assert.equal(f.queue.size, 2);
  assert.equal(f.calls.dispatch.length, 1);
});

test('main silence or error falls back to the saved result in the private session', async () => {
  for (const outcome of [{ status: 'ok', replyText: 'NO_REPLY' }, { status: 'error' }]) {
    const f = fixture('webchat');
    await processHandoff(f.reload(), f.d);
    f.setOutcome(outcome);
    await processHandoff(f.reload(f.relay().id), f.d);
    assert.deepEqual(f.calls.append, ['MARKETING_RESULT']);
    assert.equal(f.calls.send.length, 0);
  }
});

test('permanent channel failure retains durable custody and does not repeat main', async () => {
  const f = fixture();
  await processHandoff(f.reload(), f.d);
  f.d.send = async () => {
    throw new Error('channel unavailable');
  };
  for (let i = 0; i < 7; i++)
    await assert.rejects(processHandoff(f.reload(f.relay().id), f.d), /deferred/);
  assert.equal(f.calls.dispatch.length, 2);
  assert.equal(f.calls.log.length, 7);
});

test('gone webchat requester stays queued before the deadline and dead-letters once it passes', async () => {
  const f = fixture('webchat');
  f.d.sessionMatches = async () => false;
  f.advance(targetBudgetMs - 1);
  await assert.rejects(processHandoff(f.reload(), f.d), (error) => {
    assert.equal(error.name, 'SessionDeliveryDeferredError');
    return true;
  });
  assert.equal(f.calls.deadLetter.length, 0);
  assert.equal(f.calls.settleAbandoned.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.log.length, 1);
  f.advance(1);
  await assert.rejects(processHandoff(f.reload(), f.d), (error) => {
    assert.equal(error.name, 'SessionDeliveryDeadLetteredError');
    assert.equal(error.message, privateRequesterExhaustedReason);
    return true;
  });
  assert.deepEqual(f.calls.terminal, ['settle', 'warn', 'dead-letter']);
  assert.equal(f.calls.settleAbandoned.length, 1);
  assert.deepEqual(f.calls.warn, [{ id: f.row.id, reason: privateRequesterExhaustedReason }]);
  assert.deepEqual(f.calls.deadLetter, [
    {
      id: f.row.id,
      reason: privateRequesterExhaustedReason,
      lastError: privateRequesterExhaustedReason,
    },
  ]);
  assert.equal(f.calls.log.length, 1);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.calls.send.length, 0);
});

test('gone webchat requester can still deliver if the session returns before the deadline', async () => {
  const f = fixture('webchat');
  let present = false;
  f.d.sessionMatches = async () => present;
  await assert.rejects(processHandoff(f.reload(), f.d), (error) => {
    assert.equal(error.name, 'SessionDeliveryDeferredError');
    return true;
  });
  present = true;
  await processHandoff(f.reload(), f.d);
  assert.equal(f.relay().message, 'MARKETING_RESULT');
  assert.equal(f.calls.deadLetter.length, 0);
  assert.equal(f.calls.warn.length, 0);
});

test('webchat relay whose requester is gone past its deadline dead-letters', async () => {
  const f = fixture('webchat');
  await processHandoff(f.reload(), f.d);
  f.d.sessionMatches = async () => false;
  f.advance(targetBudgetMs);
  const relay = f.relay();
  await assert.rejects(processHandoff(f.reload(relay.id), f.d), (error) => {
    assert.equal(error.name, 'SessionDeliveryDeadLetteredError');
    assert.equal(error.message, privateRequesterExhaustedReason);
    return true;
  });
  assert.equal(f.calls.append.length, 0);
  assert.equal(f.calls.send.length, 0);
  assert.deepEqual(f.calls.terminal, ['settle', 'warn', 'dead-letter']);
  assert.equal(f.calls.deadLetter[0].id, relay.id);
});

test('a dead-letter hook that returns still rejects the handoff', async () => {
  const f = fixture('webchat');
  f.d.sessionMatches = async () => false;
  f.advance(targetBudgetMs);
  f.d.deadLetter = async (entry, reason) => {
    f.calls.deadLetter.push({ id: entry.id, reason, lastError: entry.lastError });
  };
  await assert.rejects(processHandoff(f.reload(), f.d), (error) => {
    assert.equal(error.name, 'SessionDeliveryDeadLetteredError');
    assert.equal(error.message, privateRequesterExhaustedReason);
    return true;
  });
  assert.equal(f.calls.warn.length, 1);
  assert.equal(f.calls.log.length, 0);
});

test('gone webchat requester with no usable deadline dead-letters instead of retrying', async () => {
  for (const deadline of [undefined, Number.NaN, 'later', 0]) {
    const f = fixture('webchat');
    f.d.sessionMatches = async () => false;
    const entry = f.reload();
    entry.axleAsyncReply.deadline = deadline;
    await assert.rejects(processHandoff(entry, f.d), (error) => {
      assert.equal(error.name, 'SessionDeliveryDeadLetteredError');
      return true;
    });
    assert.deepEqual(f.calls.terminal, ['settle', 'warn', 'dead-letter']);
    assert.equal(f.calls.deadLetter.length, 1);
    assert.equal(f.calls.log.length, 0);
    assert.equal(f.calls.warn.length, 1);
  }
});

test('a session read failure past the deadline stays queued', async () => {
  const f = fixture('webchat');
  f.advance(targetBudgetMs);
  f.d.sessionMatches = async () => {
    throw new Error('session store unavailable');
  };
  await assert.rejects(processHandoff(f.reload(), f.d), /deferred/);
  assert.equal(f.calls.deadLetter.length, 0);
  assert.equal(f.calls.warn.length, 0);
  assert.equal(f.calls.dispatch.length, 0);
});

test('dead-letter settlement failure retains the webchat handoff', async () => {
  const f = fixture('webchat');
  f.d.sessionMatches = async () => false;
  f.advance(targetBudgetMs);
  f.d.settleAbandoned = async () => {
    throw new Error('state worker down');
  };
  await assert.rejects(processHandoff(f.reload(), f.d), /deferred/);
  assert.equal(f.calls.deadLetter.length, 0);
  assert.equal(f.calls.warn.length, 0);
  assert.equal(f.calls.log.length, 1);
});

test('channel route still delivers the frozen failure after the deadline', async () => {
  const f = fixture();
  f.d.sessionMatches = async () => false;
  f.advance(targetBudgetMs);
  await processHandoff(f.reload(), f.d);
  assert.equal(f.calls.deadLetter.length, 0);
  assert.equal(f.calls.warn.length, 0);
  assert.match(f.calls.send[0].text, /requester session changed/);
  assert.deepEqual(f.calls.send[0].route, f.row.route);
});

test('channel send failure past the deadline retains custody', async () => {
  const f = fixture();
  await processHandoff(f.reload(), f.d);
  f.advance(targetBudgetMs);
  f.d.send = async () => {
    throw new Error('channel unavailable');
  };
  await assert.rejects(processHandoff(f.reload(f.relay().id), f.d), /deferred/);
  assert.equal(f.calls.deadLetter.length, 0);
  assert.equal(f.calls.warn.length, 0);
  assert.equal(f.calls.log.length, 1);
});

test('requester session replacement sends a failure only to the frozen original route', async () => {
  const f = fixture();
  f.d.sessionMatches = async () => false;
  await processHandoff(f.reload(), f.d);
  assert.equal(f.calls.dispatch.length, 0);
  assert.match(f.calls.send[0].text, /requester session changed/);
  assert.deepEqual(f.calls.send[0].route, f.row.route);
});

test('state owner retirement retains the queue entry', async () => {
  const f = fixture();
  f.d.assertCurrent = () => {
    throw new Error('owner retired');
  };
  await assert.rejects(processHandoff(f.reload(), f.d), /deferred/);
  assert.equal(f.calls.dispatch.length, 0);
  assert.equal(f.queue.size, 1);
});

test('restart after successful outbound send settles the durable receipt without another send', async () => {
  const f = fixture();
  await forwardReply(f.row, 'result', {
    owner: async () => ({ namespace: 'prepared', status: 'completed' }),
    send: async () => assert.fail('completed sends must never replay'),
  });
});

test('lost send ack and duplicate suppression both reconcile a completed receipt', async () => {
  for (const lostAck of [true, false]) {
    const f = fixture();
    let sent = false;
    await forwardReply(f.row, 'result', {
      owner: async () => (sent ? { namespace: 'prepared', status: 'completed' } : undefined),
      send: async () => {
        sent = true;
        if (lostAck) throw new Error('transport lost');
        return { suppressed: true };
      },
    });
    assert.ok(sent);
  }
});

test('pending/suppressed send retains custody without claiming a visible result', async () => {
  const f = fixture();
  await assert.rejects(
    forwardReply(f.row, 'result', {
      owner: async () => ({ namespace: 'prepared', status: 'pending' }),
      send: async () => ({ suppressed: true }),
    }),
    /unconfirmed/,
  );
});

test('terminal outbound failure sends a distinct visible failure notice, never repeats the result', async () => {
  const f = fixture();
  const sent = [];
  const owners = new Map([
    [`${f.row.idempotencyKey}:send`, { namespace: 'prepared', status: 'failed' }],
  ]);
  const d = {
    owner: async (id) => owners.get(id),
    send: async (payload) => {
      sent.push(payload);
      owners.set(payload.idempotencyKey, { namespace: 'prepared', status: 'completed' });
      return { suppressed: false };
    },
  };
  await forwardReply(f.row, 'result', d);
  await forwardReply(f.row, 'result', d);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /could not confirm channel delivery/);
  assert.match(sent[0].idempotencyKey, /failure-notice$/);
  assert.equal(sent[0].completionRetention, 'permanent');
  assert.equal(sent[0].threadId, 'original-thread');
});
