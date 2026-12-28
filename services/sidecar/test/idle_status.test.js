import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gateway, GatewayRpc } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import {
  ActivitySampler,
  earliestNextCron,
  idleStatusResponse,
  isLoopback,
  nextCronMs,
  readIdleView,
  usableUpdatedAt,
} from '../src/idle.js';
import { FakeGateway } from './fake_gateway.js';

const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
const downFetch = async () => {
  throw new Error('connect ECONNREFUSED');
};

function rpcFor(fake) {
  return new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: fake.socketClass(),
    timeoutMs: 2000,
  });
}

test('usable timestamps accept epoch ms, epoch seconds, and ISO', () => {
  assert.equal(usableUpdatedAt(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(usableUpdatedAt(1_700_000_000), 1_700_000_000_000);
  assert.equal(usableUpdatedAt('2026-11-30T15:00:00.000Z'), Date.parse('2026-11-30T15:00:00.000Z'));
  assert.equal(usableUpdatedAt('not-a-time'), null);
  assert.equal(usableUpdatedAt(0), null);
});

test('cron fallback uses the job timezone, not UTC', () => {
  const now = new Date('2026-11-30T14:30:00.000Z');
  const utc = nextCronMs('0 9 * * 1-5', 'UTC', now);
  const chicago = nextCronMs('0 9 * * 1-5', 'America/Chicago', now);
  assert.equal(new Date(utc).toISOString(), '2026-12-01T09:00:00.000Z');
  assert.equal(new Date(chicago).toISOString(), '2026-11-30T15:00:00.000Z');
  const jobs = [
    { id: 'utc', enabled: true, schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'UTC' } },
    {
      id: 'chi',
      enabled: true,
      schedule: { kind: 'cron', expr: '30 8 * * 1-5', tz: 'America/Chicago' },
    },
    { id: 'off', enabled: false, state: { nextRunAtMs: now.getTime() + 1000 } },
  ];
  // 08:30 Chicago is 14:30 UTC. The Chicago job is the earlier of the two enabled fires.
  assert.equal(earliestNextCron(jobs, now), '2026-11-30T14:30:00.000Z');
});

test('nextRunAtMs wins over a UTC scan of the expression', () => {
  const now = new Date('2026-11-30T14:00:00.000Z');
  const at = Date.parse('2026-11-30T16:05:00.000Z');
  const iso = earliestNextCron(
    [
      {
        enabled: true,
        state: { nextRunAtMs: at },
        schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' },
      },
    ],
    now,
  );
  assert.equal(iso, '2026-11-30T16:05:00.000Z');
});

test('idle: no live run, newest updatedAt, no cron', async () => {
  const fake = new FakeGateway({
    sessions: [
      { key: 'agent:main:main', hasActiveRun: false, updatedAt: '2026-11-30T12:00:00.000Z' },
      {
        key: 'agent:main:card:1',
        hasActiveRun: false,
        status: 'running',
        updatedAt: '2026-11-30T13:00:00.000Z',
      },
    ],
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: rpcFor(fake),
  });
  const view = await readIdleView({ gateway, now: () => Date.parse('2026-11-30T14:00:00.000Z') });
  assert.equal(view.idle, true);
  assert.equal(view.activeRuns, 0);
  assert.equal(view.runningTasks, 0);
  assert.equal(view.queuedTasks, 0);
  assert.equal(view.lastActivityAt, '2026-11-30T13:00:00.000Z');
  assert.equal(view.nextCronAt, null);
  assert.equal(view.source, 'sessions.list');
  assert.equal(view.health, 'ok');
});

test('busy: a live controller and a queued task are not idle', async () => {
  const fake = new FakeGateway({
    sessions: [{ key: 'agent:main:card:2', hasActiveRun: true, updatedAt: 1_764_500_000_000 }],
    taskCounts: { running: 0, queued: 2 },
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: rpcFor(fake),
  });
  const view = await readIdleView({ gateway, now: () => Date.parse('2026-11-30T14:00:00.000Z') });
  assert.equal(view.idle, false);
  assert.equal(view.activeRuns, 1);
  assert.equal(view.queuedTasks, 2);
  assert.equal(view.source, 'sessions.list');
});

test('cron due: earliest enabled next fire, disabled jobs ignored', async () => {
  const now = Date.parse('2026-11-30T14:00:00.000Z');
  const fake = new FakeGateway({
    sessions: [{ key: 'agent:main:main', hasActiveRun: false, updatedAt: now - 60_000 }],
    crons: [
      { id: 'later', enabled: true, state: { nextRunAtMs: now + 3_600_000 } },
      { id: 'soon', enabled: true, state: { nextRunAtMs: now + 120_000 } },
      { id: 'off', enabled: false, state: { nextRunAtMs: now + 1_000 } },
    ],
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: rpcFor(fake),
  });
  const view = await readIdleView({ gateway, now: () => now });
  assert.equal(view.idle, true);
  assert.equal(view.nextCronAt, new Date(now + 120_000).toISOString());
});

test('RPC down: health up, sessions.list fails, idle false, source health-only', async () => {
  const fake = new FakeGateway({ sessionsListError: 'session store unavailable' });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: rpcFor(fake),
  });
  const view = await readIdleView({ gateway });
  assert.equal(view.idle, false);
  assert.equal(view.source, 'health-only');
  assert.equal(view.health, 'ok');
  assert.match(view.rpcError, /session store unavailable/);
});

test('gateway down: idle true and health down, no session read required', async () => {
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: downFetch,
    rpc: null,
  });
  const view = await readIdleView({ gateway });
  assert.equal(view.idle, true);
  assert.equal(view.health, 'down');
  assert.equal(view.source, 'health');
  assert.equal(view.activeRuns, 0);
});

test('no updatedAt uses the rolling sample, including a tick that is not a read', async () => {
  const fake = new FakeGateway({
    sessions: [{ key: 'agent:main:main', hasActiveRun: true }],
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: rpcFor(fake),
  });
  let t = Date.parse('2026-11-30T14:00:00.000Z');
  const sampler = new ActivitySampler({ intervalMs: 30_000, now: () => t });
  sampler.start(async () => (await readIdleView({ gateway, sampler: null, now: () => t })).idle);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sampler.lastNonIdleAt, t, 'the timer records a busy gateway without a status read');
  t += 30_000;
  fake.sessions = [{ key: 'agent:main:main', hasActiveRun: false }];
  const view = await readIdleView({ gateway, sampler, now: () => t });
  assert.equal(view.source, 'sample');
  assert.equal(view.idle, true);
  assert.equal(view.lastActivityAt, new Date(Date.parse('2026-11-30T14:00:00.000Z')).toISOString());
  sampler.stop();
});

test('GET /idle-status is loopback only and does not restart the gateway', async () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('10.0.0.8'), false);
  const fake = new FakeGateway({
    sessions: [
      { key: 'agent:main:main', hasActiveRun: false, updatedAt: '2026-11-30T12:00:00.000Z' },
    ],
  });
  const gateway = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: rpcFor(fake),
  });
  let signaled = 0;
  gateway.signalRestart = () => {
    signaled += 1;
  };
  const denied = await idleStatusResponse({ remoteAddress: '10.1.2.3', gateway });
  assert.equal(denied.status, 403);
  const ok = await idleStatusResponse({ remoteAddress: '127.0.0.1', method: 'GET', gateway });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.idle, true);
  assert.equal(ok.body.source, 'sessions.list');
  const handlers = createHandlers({ config: {}, gateway, kube: {}, state: {}, idleSampler: null });
  const directive = await handlers['idle-status']({
    id: 'idle-1',
    type: 'idle-status',
    params: {},
  });
  assert.equal(directive.idle, true);
  assert.equal(signaled, 0);
});
