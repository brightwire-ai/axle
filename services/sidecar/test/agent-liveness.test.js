import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ADMISSION_CODE,
  agentLivenessResult,
  classifyProbeError,
  probeAgent,
} from '../src/agent-liveness.js';

function rpc(handler) {
  const calls = [];
  return {
    calls,
    enabled: true,
    async session(fn) {
      return fn(async (method, params) => {
        calls.push({ method, params });
        return handler(method, params);
      });
    },
  };
}

test('a state-database read with an empty catalog is healthy and does not start a turn', async () => {
  const gateway = rpc(() => ({ sessions: [] }));
  const result = await probeAgent(gateway, 'main');
  assert.deepEqual(result, { ok: true, agent: 'main', code: 'ok', sessions: 0 });
  assert.deepEqual(gateway.calls, [
    { method: 'sessions.list', params: { agentId: 'main', limit: 1 } },
  ]);
  assert.equal(
    gateway.calls.some((call) => call.method === 'agent'),
    false,
  );
});

test('STATE_DATABASE_READ_ADMISSION_INVALIDATED and UNAVAILABLE fail the probe', async () => {
  const sealed = new Error(
    'OpenClaw state database read admission is closed: code=STATE_DATABASE_READ_ADMISSION_INVALIDATED',
  );
  sealed.code = 'UNAVAILABLE';
  const gateway = rpc(() => {
    throw sealed;
  });
  const result = await probeAgent(gateway, 'main');
  assert.equal(result.ok, false);
  assert.equal(result.code, ADMISSION_CODE);
  const http = await agentLivenessResult(gateway, 'main');
  assert.equal(http.status, 503);
  assert.equal(http.body.sessions, undefined);

  const down = new Error('agent unavailable');
  down.code = 'UNAVAILABLE';
  assert.equal(classifyProbeError(down).code, 'UNAVAILABLE');
});

test('a missing gateway token and a bad agent id fail closed', async () => {
  assert.equal((await probeAgent({ enabled: false }, 'main')).code, 'rpc-disabled');
  const http = await agentLivenessResult(
    {
      enabled: true,
      async session() {
        return { sessions: [] };
      },
    },
    'Main',
  );
  assert.equal(http.status, 400);
  assert.equal(http.body.code, 'bad-agent');
});
