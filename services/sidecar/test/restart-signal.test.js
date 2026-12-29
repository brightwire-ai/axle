// Restart signal selection. OpenClaw 2026.9.5 restarts on SIGUSR1. From 2026.9.6,
// including the pinned 2026.10.35 runtime, the restart signal is SIGUSR2 and
// SIGUSR1 starts the Node inspector instead.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Gateway } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import { restartSignalForOpenclawVersion } from '../src/openclaw-version.js';

function setup(version, { serverInfo } = {}) {
  const signals = [];
  const gateway = {
    waitForIdle: async () => ({ idle: true, source: 'sessions.list' }),
    findPid: async () => 4242,
    health: async () => ({ health: 'ok', live: { status: 200 }, ready: { status: 200 } }),
    signalRestart: async (pid, signal) => {
      signals.push({ pid, signal });
    },
    waitHealthy: async () => ({ healthy: true, sawDown: true }),
    rpc: {
      enabled: true,
      serverInfo:
        serverInfo ||
        (async () => ({
          version,
          source: 'gateway-rpc',
        })),
    },
  };
  const handlers = createHandlers({
    config: {
      restart: { mode: 'signal', idleWaitSeconds: 0, gracePeriodSeconds: 5 },
      pod: { name: 'gateway-1' },
      chartOpenclawVersion: '2026.10.35',
      gatewayVersionFile: '',
    },
    gateway,
    kube: {},
    state: { paused: false },
  });
  return {
    signals,
    run: () =>
      handlers.restart({
        type: 'restart',
        reason: 'roll',
        ticket: 'OPS-1',
        requester: 'hub',
        params: {},
      }),
  };
}

test('restartSignalForOpenclawVersion keeps SIGUSR1 only before 2026.9.6', () => {
  assert.equal(restartSignalForOpenclawVersion('2026.9.5'), 'SIGUSR1');
  assert.equal(restartSignalForOpenclawVersion('OpenClaw 2026.9.5 (abc)'), 'SIGUSR1');
  assert.equal(restartSignalForOpenclawVersion('2026.9.6'), 'SIGUSR2');
  assert.equal(restartSignalForOpenclawVersion('2026.10.35'), 'SIGUSR2');
  assert.equal(restartSignalForOpenclawVersion('unknown'), null);
  assert.equal(restartSignalForOpenclawVersion(''), null);
  assert.equal(restartSignalForOpenclawVersion('not-a-version'), null);
  assert.equal(restartSignalForOpenclawVersion('2026.9.4'), null);
  assert.equal(restartSignalForOpenclawVersion('2027.0.0'), null);
});

test('restart sends SIGUSR2 to an observed OpenClaw 2026.10.35 gateway', async () => {
  const { signals, run } = setup('2026.10.35');
  const result = await run();
  assert.deepEqual(signals, [{ pid: 4242, signal: 'SIGUSR2' }]);
  assert.equal(result.mechanism, 'SIGUSR2');
  assert.equal(result.pid, 4242);
  assert.equal(result.healthyAfter, true);
});

test('restart still sends SIGUSR1 when the observed gateway is OpenClaw 2026.9.5', async () => {
  const { signals, run } = setup('2026.9.5');
  const result = await run();
  assert.deepEqual(signals, [{ pid: 4242, signal: 'SIGUSR1' }]);
  assert.equal(result.mechanism, 'SIGUSR1');
});

async function assertUnknownVersionRefuses(serverInfo) {
  const { signals, run } = setup('unused', { serverInfo });
  const result = await run();
  assert.equal(result.__status, 'rejected');
  assert.match(result.error, /unknown/i);
  assert.deepEqual(signals, []);
}

test('restart refuses to signal when gateway version observation fails', async () => {
  await assertUnknownVersionRefuses(async () => {
    throw new Error('rpc unavailable');
  });
});

test('restart refuses to signal when the observed version is unknown', async () => {
  await assertUnknownVersionRefuses(async () => ({ version: 'unknown', source: 'gateway-rpc' }));
});

test('restart refuses to signal when the observed version is malformed', async () => {
  await assertUnknownVersionRefuses(async () => ({
    version: 'not-a-version',
    source: 'gateway-rpc',
  }));
});

test('restart refuses to signal an observed version outside the supported range', async () => {
  for (const version of ['2026.9.4', '2027.0.0']) {
    const { signals, run } = setup(version);
    const result = await run();
    assert.equal(result.__status, 'rejected', version);
    assert.match(result.error, /outside/i);
    assert.deepEqual(signals, []);
  }
});

test('Gateway.signalRestart requires an explicit restart signal', async () => {
  const gateway = new Gateway({ url: 'http://127.0.0.1:9', processMatch: 'openclaw' });
  const originalKill = process.kill;
  const sent = [];
  process.kill = (pid, signal) => {
    sent.push({ pid, signal });
    return true;
  };
  try {
    await assert.rejects(() => gateway.signalRestart(4242), /signal/i);
    assert.deepEqual(sent, []);
  } finally {
    process.kill = originalKill;
  }
});
