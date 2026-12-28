// Session-aware idle gate over a fake gateway RPC; deadline bound; health-only fallback.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gateway, GatewayRpc, sessionHasLiveRun } from '../src/gateway.js';

const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

function fakeRpc(sequence) {
  let i = 0;
  return {
    enabled: true,
    calls: 0,
    async activity() {
      this.calls++;
      const v = sequence[Math.min(i++, sequence.length - 1)];
      if (v instanceof Error) throw v;
      return v;
    },
  };
}
const busy = {
  activeRuns: 1,
  activeKeys: ['agent:main:main'],
  runningTasks: 0,
  queuedTasks: 0,
  sessions: 1,
};
const idle = { activeRuns: 0, activeKeys: [], runningTasks: 0, queuedTasks: 0, sessions: 1 };

function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

test('waits while a session has an active run, proceeds when idle, reports the source', async () => {
  const rpc = fakeRpc([busy, busy, idle]);
  const gw = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc,
  });
  const c = clock();
  const r = await gw.waitForIdle({ idleWaitSeconds: 600, pollMs: 5000, ...c });
  assert.deepEqual(
    { idle: r.idle, source: r.source, polls: r.polls, waitedMs: r.waitedMs },
    { idle: true, source: 'sessions.list', polls: 3, waitedMs: 10000 },
  );
  assert.equal(rpc.calls, 3);
});

test('deadline bounds the wait: still busy after idleWaitSeconds -> idle:false, timedOut, last activity attached', async () => {
  const gw = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: fakeRpc([busy]),
  });
  const c = clock();
  const r = await gw.waitForIdle({ idleWaitSeconds: 12, pollMs: 5000, ...c });
  assert.equal(r.idle, false);
  assert.equal(r.timedOut, true);
  assert.equal(r.waitedMs, 12000);
  assert.deepEqual(r.activity.activeKeys, ['agent:main:main']);
});

test('running or queued tasks count as busy; rpc failure degrades to health-only and says so; no rpc -> health-only', async () => {
  const gw = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: fakeRpc([{ ...idle, runningTasks: 1 }, idle]),
  });
  const c = clock();
  assert.equal((await gw.waitForIdle({ idleWaitSeconds: 60, pollMs: 5000, ...c })).polls, 2);
  const failing = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: fakeRpc([new Error('ws closed')]),
  });
  const f = await failing.waitForIdle({ idleWaitSeconds: 10, pollMs: 5000, ...clock() });
  assert.deepEqual(
    { idle: f.idle, source: f.source, rpcError: f.rpcError },
    { idle: true, source: 'health-only', rpcError: 'ws closed' },
  );
  const none = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: null,
  });
  assert.equal((await none.waitForIdle({ idleWaitSeconds: 10, ...clock() })).source, 'health-only');
});

test('a stored running status or a cron row is not a live turn; hasActiveRun and activeRunIds are', () => {
  assert.equal(
    sessionHasLiveRun({
      key: 'agent:main:card:1',
      hasActiveRun: false,
      status: 'running',
      updatedAt: Date.now(),
    }),
    false,
  );
  assert.equal(
    sessionHasLiveRun({ key: 'agent:main:cron:hourly', status: 'running', updatedAt: Date.now() }),
    false,
  );
  assert.equal(sessionHasLiveRun({ key: 'agent:main:card:2', hasActiveRun: true }), true);
  assert.equal(sessionHasLiveRun({ key: 'agent:main:card:3', activeRunIds: ['run-1'] }), true);
  assert.equal(
    sessionHasLiveRun({
      key: 'agent:main:card:4',
      hasActiveRun: false,
      activeRunIds: ['run-stale'],
    }),
    false,
  );
  assert.equal(sessionHasLiveRun({ key: 'agent:engineering:card:5', status: 'done' }), false);
});

test('activity counts live controllers only; task rows stay on the task counters', async () => {
  const rpc = new GatewayRpc({ url: 'http://127.0.0.1:1', token: 't', WebSocketImpl: class {} });
  rpc.session = async (fn) =>
    fn(async (method) => {
      if (method === 'sessions.list') {
        return {
          sessions: [
            { key: 'agent:main:card:1', hasActiveRun: false, status: 'running' },
            { key: 'agent:main:cron:sweep', status: 'running', updatedAt: Date.now() },
            { key: 'agent:main:card:2', hasActiveRun: true, status: 'running' },
            { key: 'agent:engineering:card:3', status: 'done' },
          ],
        };
      }
      if (method === 'status') return { tasks: { byStatus: { running: 2, queued: 1 } } };
      throw new Error(method);
    });
  const a = await rpc.activity();
  assert.equal(a.activeRuns, 1);
  assert.deepEqual(a.activeKeys, ['agent:main:card:2']);
  assert.equal(a.runningTasks, 2);
  assert.equal(a.queuedTasks, 1);
  assert.equal(a.sessions, 4);
});

test('agents(): prefers agents.list (hot-reloaded roster) and falls back to health.agents', async () => {
  const calls = [];
  const rpc = new GatewayRpc({ url: 'http://127.0.0.1:1', token: 't', WebSocketImpl: class {} });
  rpc.session = async (fn) =>
    fn(async (method) => {
      calls.push(method);
      if (method === 'agents.list')
        return {
          agents: [
            { id: 'main', name: 'A' },
            { id: 'ops', name: 'B' },
          ],
        };
      return { agents: [{ agentId: 'main', name: 'A' }] };
    });
  assert.deepEqual(
    (await rpc.agents()).map((a) => a.id),
    ['main', 'ops'],
  );
  rpc.session = async (fn) =>
    fn(async (method) => {
      if (method === 'agents.list') throw new Error('unknown method');
      return { agents: [{ agentId: 'main', name: 'A' }] };
    });
  const fb = await rpc.agents();
  assert.deepEqual(fb, [{ id: 'main', name: 'A', source: 'health' }]);
});

test('GatewayRpc against the gateway double: the idle gate stays read-only; a turn asks for write+admin and resolves on the final frame, not the accepted one', async () => {
  const { FakeGateway } = await import('./fake_gateway.js');
  const { TURN_SCOPES, TOOL_EVENTS_CAP } = await import('../src/gateway.js');
  const gw = new FakeGateway({ runMs: 20 });
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: gw.socketClass(),
    timeoutMs: 2000,
  });
  const a = await rpc.activity();
  assert.equal(a.activeRuns, 0);
  assert.deepEqual(gw.connects[0].scopes, ['operator.read']);
  assert.equal('caps' in gw.connects[0], false, 'read-only RPC asks for no connect caps');
  const seen = [];
  const out = await rpc.runTurn({
    params: {
      message: 'hi',
      agentId: 'main',
      sessionKey: 'agent:main:card:X',
      idempotencyKey: 'k1',
      deliver: false,
    },
    waitMs: 5000,
    onAccepted: (p) => seen.push(p.status),
  });
  assert.deepEqual(gw.connects[1].scopes, [...TURN_SCOPES]);
  assert.equal(
    'caps' in gw.connects[1],
    false,
    'runTurn without onEvent asks for no tool-events cap',
  );
  assert.deepEqual(seen, ['accepted']);
  assert.equal(out.accepted.runId, 'run-1');
  assert.equal(out.payload.status, 'ok');
  assert.equal(out.payload.result.payloads[0].text.includes('REPORT'), true);

  const observed = [];
  await rpc.runTurn({
    params: {
      message: 'observe',
      agentId: 'main',
      sessionKey: 'agent:main:card:Y',
      idempotencyKey: 'k2',
      deliver: false,
    },
    waitMs: 5000,
    onEvent: (f) => observed.push(f.event),
  });
  assert.deepEqual(gw.connects[2].scopes, [...TURN_SCOPES], 'observer turn keeps the same scopes');
  assert.deepEqual(
    gw.connects[2].caps,
    [TOOL_EVENTS_CAP],
    'observer runTurn requests tool-events only',
  );
});
