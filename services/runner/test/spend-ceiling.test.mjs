import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { isModelCall, spendDecision, startSpendGate } from '../src/spend-ceiling.mjs';

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('spend past budget_usd warns and the model call still runs; the ceiling stops the next one', async () => {
  assert.equal(isModelCall('/v1/chat/completions'), true);
  assert.equal(isModelCall('/v1/models'), false);
  assert.deepEqual(
    spendDecision({ spendUsd: 100, budgetUsd: 10, ceilingUsd: 20, enabled: false }),
    { action: 'continue' },
    'flag off does not warn or stop',
  );
  assert.equal(
    spendDecision({ spendUsd: 10, budgetUsd: 10, ceilingUsd: 20, enabled: true }).action,
    'continue',
    'spend at budget_usd has not passed it',
  );

  const calls = [];
  const warnings = [];
  const checkpoints = [];
  let spend = 12;
  const upstream = http.createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"id":"ok"}');
  });
  const port = await listen(upstream);
  const gate = await startSpendGate({
    upstream: `http://127.0.0.1:${port}`,
    budgetUsd: 10,
    ceilingUsd: 20,
    readSpend: async () => spend,
    checkpoint: async (info) => {
      checkpoints.push(info);
      return { sha: 'abc1234', pr: null };
    },
    warn: (info) => warnings.push(info),
  });
  try {
    const warned = await fetch(`${gate.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(warned.status, 200);
    assert.equal(calls.length, 1, 'spend past budget_usd still reaches the model');
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].spendUsd, 12);
    assert.equal(warnings[0].budgetUsd, 10);
    assert.equal(checkpoints.length, 0);

    spend = 20;
    const stopped = await fetch(`${gate.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(stopped.status, 402);
    assert.equal(calls.length, 1, 'the ceiling makes no further model call');
    assert.equal(checkpoints.length, 1, 'reaching the ceiling leaves a checkpoint');
    assert.equal(checkpoints[0].spendUsd, 20);
    assert.equal(gate.checkpointed().sha, 'abc1234');

    const again = await fetch(`${gate.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(again.status, 402);
    assert.equal(calls.length, 1, 'a later model call is still refused');
    assert.equal(checkpoints.length, 1, 'the checkpoint runs once');
    assert.equal(gate.stats.forwarded, 1);
    assert.equal(gate.stats.warned, 1);
    assert.equal(gate.stats.denied, 2);
  } finally {
    await gate.close();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('flag off spend above the ceiling is continue', () => {
  assert.equal(
    spendDecision({ spendUsd: 50, budgetUsd: 10, ceilingUsd: 20, enabled: false }).action,
    'continue',
  );
  assert.equal(
    spendDecision({ spendUsd: 15, budgetUsd: 10, ceilingUsd: 20, enabled: true }).action,
    'warn',
  );
  assert.equal(
    spendDecision({ spendUsd: 20, budgetUsd: 10, ceilingUsd: 20, enabled: true }).action,
    'stop',
  );
  assert.equal(
    spendDecision({ spendUsd: 0, budgetUsd: 10, ceilingUsd: 20, enabled: true }).action,
    'continue',
    'zero spend (including coding-alias subscription runs) must not warn or stop',
  );
  assert.equal(
    spendDecision({ spendUsd: null, budgetUsd: 10, ceilingUsd: 20, enabled: true }).action,
    'continue',
  );
});
