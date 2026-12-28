import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintRunnerBootstrapToken,
  mintTenantToken,
} from '../src/auth.js';
import { HttpError } from '../src/http.js';
import { summarizeRunners } from '../src/runner-metrics.js';
import { SF_COUNTER_EVENTS } from '../src/sf-counters.js';
import {
  EVAL_BUDGET_STOPPED_EVENT,
  EVAL_RECORDED_EVENT,
  EVAL_REGRESSION_FLAGGED_EVENT,
  MAX_EVAL_INPUT_BYTES,
  recordEvalRun,
  validateEvalRun,
} from '../src/sf-eval.js';
import { FakeAudit } from './fakes.js';

const HUB_TOKEN = 'H'.repeat(48);
const TENANT_TOK = mintTenantToken('canary');
const CREATOR_TOK = mintHubAgentToken('modelops');
const READER_TOK = mintHubAgentToken('observer');
const RUNNER_TOK = mintRunnerBootstrapToken('run-12345678');

function validCamelPayload(overrides = {}) {
  return {
    schema: 'runner-eval-compare.v1',
    evalRunId: 'eval-2026-12-10-a1b2c3',
    arms: {
      arm_a: { passRate: 0.9, tokens: 12000, requests: 6, cost: 1.42 },
      arm_b: { passRate: 0.9, tokens: 11800, requests: 6, cost: 'unknown' },
    },
    repeats: 3,
    taskCount: 3,
    noiseFloor: 0.05,
    regressionFlagged: false,
    cap: {
      maxBudgetUsd: 25,
      maxTokens: 200000,
      maxRequests: 100,
      monthlyCap: 150,
    },
    stopReason: 'completed',
    commitSha: 'a'.repeat(40),
    prNumber: 42,
    ...overrides,
  };
}

function validBlindPacket(overrides = {}) {
  return {
    schema: 'runner-eval-compare.v1',
    comparison_id: 'f00dbabe1234',
    task_ids: ['replay-overlay-identity', 'cc1-control-api', 'st02-scorer'],
    repeats: 3,
    noise_floor: 0.05,
    caps: {
      max_budget_usd: 25,
      max_tokens: 250000,
      max_requests: 60,
    },
    stop_reason: 'completed',
    cap_triggered: null,
    planned_pairs: 9,
    completed_pairs: 9,
    arms: {
      arm_a: {
        runs: 9,
        passed: 8,
        failed: 1,
        pass_rate: 0.888889,
        tokens: { input: 5000, output: 1200, total: 6200 },
        requests: 9,
        cost_usd: null,
        per_task: { 'replay-overlay-identity': { runs: 3, passed: 3, failed: 0, pass_rate: 1 } },
      },
      arm_b: {
        runs: 9,
        passed: 7,
        failed: 2,
        pass_rate: 0.777778,
        tokens: { input: 5100, output: 1300, total: 6400 },
        requests: 9,
        cost_usd: 2.345,
      },
    },
    regression_flagged: true,
    trials: [{ task_id: 'replay-overlay-identity', repeat: 1, arm: 'arm_a', pass: true }],
    ...overrides,
  };
}

async function withServer({ softwareFactory = null, runnersConfig = null } = {}, fn) {
  const audit = new FakeAudit();
  const runners = runnersConfig
    ? {
        cfg: runnersConfig,
        metrics: async () => summarizeRunners([]),
      }
    : null;
  const router = buildRouter({
    tenants: {},
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    runners,
    softwareFactory,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (h) => {
      if (h === TENANT_TOK.hash) return { id: 't1', slug: 'canary' };
      if (h === CREATOR_TOK.hash) {
        return {
          id: 'ha1',
          kind: 'hub-agent',
          persona: 'modelops',
          scopes: ['runners:create', 'runners:read'],
        };
      }
      if (h === READER_TOK.hash) {
        return { id: 'ha2', kind: 'hub-agent', persona: 'observer', scopes: ['runners:read'] };
      }
      return null;
    },
    lookupRunnerToken: async (h) =>
      h === RUNNER_TOK.hash ? { runnerId: 'run-12345678', slug: 'hub' } : null,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, audit });
  } finally {
    server.close();
  }
}

test('SF_COUNTER_EVENTS includes phase 2 eval counters and summarizeRunners initializes them to 0', () => {
  assert.equal(SF_COUNTER_EVENTS.evalRuns, EVAL_RECORDED_EVENT);
  assert.equal(SF_COUNTER_EVENTS.evalRegressionFlagged, EVAL_REGRESSION_FLAGGED_EVENT);
  assert.equal(SF_COUNTER_EVENTS.evalBudgetStopped, EVAL_BUDGET_STOPPED_EVENT);
  assert.equal(SF_COUNTER_EVENTS.evidenceRecorded, 'runner.evidence-recorded');
  assert.equal(SF_COUNTER_EVENTS.evidenceMissing, 'runner.evidence-missing');

  const summary = summarizeRunners([]);
  assert.equal(summary.evalRuns, 0);
  assert.equal(summary.evalRegressionFlagged, 0);
  assert.equal(summary.evalBudgetStopped, 0);
});

test('validateEvalRun accepts both camelCase API payloads and runner-eval compare blind packets', () => {
  const camel = validateEvalRun(validCamelPayload({ commitSha: 'A'.repeat(40) }));
  assert.deepEqual(camel, {
    schema: 'runner-eval-compare.v1',
    evalRunId: 'eval-2026-12-10-a1b2c3',
    arms: {
      arm_a: { passRate: 0.9, tokens: 12000, requests: 6, cost: 1.42 },
      arm_b: { passRate: 0.9, tokens: 11800, requests: 6, cost: 'unknown' },
    },
    repeats: 3,
    taskCount: 3,
    noiseFloor: 0.05,
    regressionFlagged: false,
    cap: {
      maxBudgetUsd: 25,
      maxTokens: 200000,
      maxRequests: 100,
      monthlyCap: 150,
    },
    stopReason: 'completed',
    commitSha: 'a'.repeat(40),
    prNumber: 42,
  });

  const blind = validateEvalRun(validBlindPacket());
  assert.ok(blind);
  assert.equal(blind.evalRunId, 'f00dbabe1234');
  assert.equal(blind.taskCount, 3);
  assert.equal(blind.repeats, 3);
  assert.equal(blind.noiseFloor, 0.05);
  assert.equal(blind.regressionFlagged, true);
  assert.equal(blind.stopReason, 'completed');
  assert.deepEqual(blind.cap, {
    maxBudgetUsd: 25,
    maxTokens: 250000,
    maxRequests: 60,
    monthlyCap: null,
  });
  assert.deepEqual(blind.arms.arm_a, {
    passRate: 0.888889,
    tokens: { input: 5000, output: 1200, total: 6200 },
    requests: 9,
    cost: null,
    runs: 9,
    passed: 8,
    failed: 1,
  });
  assert.equal(blind.arms.arm_b.cost, 2.345);
  assert.equal('trials' in blind, false);
  assert.equal('task_ids' in blind, false);
  assert.equal('per_task' in blind.arms.arm_a, false);
});

test('validateEvalRun strips unlisted secret/brief/prompt fields and rejects secret-shaped or malformed inputs without throwing', () => {
  const dirty = validCamelPayload({
    token: 'ghp_' + '1234567890abcdefghij',
    apiKey: 'sk-live-supersecret999',
    modelKey: 'litellm-virtual-key-xyz',
    brief: 'Confidential card brief body with instructions',
    prompt: 'System prompt text that must never be stored',
    messages: [{ role: 'user', content: 'sensitive user content' }],
    unblindKey: { arm_a: 'baseline', arm_b: 'candidate' },
    arms: {
      arm_a: {
        passRate: 1,
        tokens: { input: 100, output: 50, total: 150, apiKey: 'sk-nested-123' },
        requests: 2,
        cost: null,
        label: 'candidate-secret',
        brief: 'nested brief text',
      },
    },
    cap: { maxBudgetUsd: 25, secretCapNote: 'ghs_secret999' },
  });
  const sanitized = validateEvalRun(dirty);
  assert.ok(sanitized);
  const serialized = JSON.stringify(sanitized);
  for (const forbidden of [
    'ghp_1234567890',
    'sk-live-supersecret999',
    'sk-nested-123',
    'litellm-virtual-key-xyz',
    'Confidential card brief',
    'System prompt text',
    'sensitive user content',
    'unblindKey',
    'candidate-secret',
    'nested brief text',
    'ghs_secret999',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `must not retain ${forbidden}`);
  }

  // Secret-shaped values in allowlisted string fields are rejected outright
  const secretIds = [
    'ghp_abcdefghijklmnop',
    'github_pat_1234567890',
    'sk-proj-secret12345',
    'axr_12345678_secret',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    'AKIAIOSFODNN7EXAMPLE',
  ];
  for (const badId of secretIds) {
    assert.equal(validateEvalRun(validCamelPayload({ evalRunId: badId })), null, badId);
  }
  assert.equal(validateEvalRun(validCamelPayload({ schema: 'sk-badschema' })), null);
  assert.equal(
    validateEvalRun(
      validCamelPayload({
        arms: { 'sk-secretarm': { passRate: 1, tokens: 1, requests: 1, cost: null } },
      }),
    ),
    null,
  );
  assert.equal(
    validateEvalRun(
      validBlindPacket({
        task_ids: ['valid-task', 'ghp_leakedtoken12345'],
      }),
    ),
    null,
  );

  // Malformed / boundary / adversarial inputs never throw and return null
  const circular = {};
  circular.self = circular;
  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('boom');
      },
      ownKeys() {
        throw new Error('boom');
      },
    },
  );
  const throwingGetter = validCamelPayload();
  Object.defineProperty(throwingGetter, 'evalRunId', {
    enumerable: true,
    get() {
      throw new Error('getter boom');
    },
  });

  for (const bad of [
    null,
    undefined,
    'string',
    42,
    [],
    {},
    circular,
    throwingProxy,
    throwingGetter,
    { ...validCamelPayload(), big: 1n },
    validCamelPayload({ evalRunId: 'has spaces' }),
    validCamelPayload({ evalRunId: 'bad\nid' }),
    validCamelPayload({ arms: {} }),
    validCamelPayload({ arms: { arm_a: { passRate: 1.5, tokens: 1, requests: 1, cost: null } } }),
    validCamelPayload({ arms: { arm_a: { passRate: -0.1, tokens: 1, requests: 1, cost: null } } }),
    validCamelPayload({ arms: { arm_a: { passRate: 0.5, tokens: -1, requests: 1, cost: null } } }),
    validCamelPayload({ arms: { arm_a: { passRate: 0.5, tokens: 1.5, requests: 1, cost: null } } }),
    validCamelPayload({ arms: { arm_a: { passRate: 0.5, tokens: 1, requests: 1, cost: 'free' } } }),
    validCamelPayload({ arms: { arm_a: { passRate: 0.5, tokens: 1, requests: 1, cost: -1 } } }),
    validCamelPayload({ repeats: 0 }),
    validCamelPayload({ taskCount: 0 }),
    validCamelPayload({ noiseFloor: 1.2 }),
    validCamelPayload({ regressionFlagged: 'yes' }),
    validCamelPayload({ stopReason: 'cancelled' }),
    validCamelPayload({ capTriggered: 'unknown_cap' }),
    validCamelPayload({ commitSha: 'not-a-sha' }),
    validCamelPayload({ prNumber: 0 }),
    validCamelPayload({ extra: 'x'.repeat(MAX_EVAL_INPUT_BYTES + 100) }),
  ]) {
    assert.equal(validateEvalRun(bad), null);
  }
});

test('recordEvalRun with flag off changes nothing and writes zero audit events', async () => {
  const audit = new FakeAudit();
  for (const sf of [
    undefined,
    null,
    {},
    { enabled: false, evalGate: false },
    { enabled: false, evalGate: true },
    { enabled: true, evalGate: false },
  ]) {
    const out = await recordEvalRun({
      audit,
      softwareFactory: sf,
      body: validCamelPayload({ regressionFlagged: true, stopReason: 'budget_cap' }),
      actor: 'hub',
    });
    assert.deepEqual(out, { enabled: false, recorded: false });
  }
  assert.equal(audit.events.length, 0);
});

test('recordEvalRun with flag on writes append-only eval, regression, and budget-stop events', async () => {
  const sfOn = { enabled: true, evalGate: true };

  // 1. Clean completed run -> only sf.eval-recorded
  const audit1 = new FakeAudit();
  const r1 = await recordEvalRun({
    audit: audit1,
    softwareFactory: sfOn,
    body: validCamelPayload(),
    actor: 'hub',
  });
  assert.equal(r1.enabled, true);
  assert.equal(r1.recorded, true);
  assert.deepEqual(r1.events, [EVAL_RECORDED_EVENT]);
  assert.equal(audit1.events.length, 1);
  assert.equal(audit1.events[0].event, EVAL_RECORDED_EVENT);
  assert.equal(audit1.events[0].slug, 'hub');
  assert.equal(audit1.events[0].actor, 'hub');
  assert.equal(audit1.events[0].subject, 'eval-2026-12-10-a1b2c3');

  // 2. Regression flagged -> sf.eval-recorded + sf.eval-regression-flagged
  const audit2 = new FakeAudit();
  const r2 = await recordEvalRun({
    audit: audit2,
    softwareFactory: sfOn,
    body: validCamelPayload({ evalRunId: 'eval-reg-1', regressionFlagged: true }),
    actor: 'hub-agent:modelops',
  });
  assert.deepEqual(r2.events, [EVAL_RECORDED_EVENT, EVAL_REGRESSION_FLAGGED_EVENT]);
  assert.deepEqual(
    audit2.events.map((e) => e.event),
    [EVAL_RECORDED_EVENT, EVAL_REGRESSION_FLAGGED_EVENT],
  );
  assert.equal(audit2.events[1].data.regressionFlagged, true);

  // 3. Budget cap stopped -> sf.eval-recorded + sf.eval-budget-stopped
  const audit3 = new FakeAudit();
  const r3 = await recordEvalRun({
    audit: audit3,
    softwareFactory: sfOn,
    body: validCamelPayload({
      evalRunId: 'eval-cap-1',
      stopReason: 'budget_cap',
      capTriggered: 'budget_usd',
    }),
    actor: 'hub',
  });
  assert.deepEqual(r3.events, [EVAL_RECORDED_EVENT, EVAL_BUDGET_STOPPED_EVENT]);
  assert.deepEqual(
    audit3.events.map((e) => e.event),
    [EVAL_RECORDED_EVENT, EVAL_BUDGET_STOPPED_EVENT],
  );
  assert.equal(audit3.events[1].data.stopReason, 'budget_cap');
  assert.equal(audit3.events[1].data.capTriggered, 'budget_usd');

  // 4. Both regression AND budget cap -> all 3 events
  const audit4 = new FakeAudit();
  const r4 = await recordEvalRun({
    audit: audit4,
    softwareFactory: sfOn,
    body: validCamelPayload({
      evalRunId: 'eval-both-1',
      regressionFlagged: true,
      stopReason: 'budget_cap',
      capTriggered: 'tokens',
    }),
    actor: 'hub',
  });
  assert.deepEqual(r4.events, [
    EVAL_RECORDED_EVENT,
    EVAL_REGRESSION_FLAGGED_EVENT,
    EVAL_BUDGET_STOPPED_EVENT,
  ]);
  assert.equal(audit4.events.length, 3);
});

test('recordEvalRun enforces strict N2: zero tokens, keys, or brief/prompt text ever land in audit_events', async () => {
  const audit = new FakeAudit();
  const secrets = [
    'ghp_99887766554433221100',
    'sk-ant-api03-secretvalue',
    'axh_modelops_secretvalue1234',
    'openai-secret-model-key',
    'DO NOT LEAK THIS BRIEF BODY',
    'DO NOT LEAK THIS SYSTEM PROMPT',
  ];

  await recordEvalRun({
    audit,
    softwareFactory: { enabled: true, evalGate: true },
    body: validCamelPayload({
      evalRunId: 'eval-n2-check',
      regressionFlagged: true,
      stopReason: 'budget_cap',
      token: secrets[0],
      apiKey: secrets[1],
      hubToken: secrets[2],
      modelKey: secrets[3],
      brief: secrets[4],
      prompt: secrets[5],
      arms: {
        arm_a: {
          passRate: 0.8,
          tokens: 1000,
          requests: 2,
          cost: 'unknown',
          brief: secrets[4],
          apiKey: secrets[1],
        },
        arm_b: {
          passRate: 0.5,
          tokens: 1100,
          requests: 2,
          cost: null,
          prompt: secrets[5],
        },
      },
    }),
    actor: `Bearer ${secrets[0]}`,
  });

  assert.equal(audit.events.length, 3);
  assert.equal(audit.events[0].actor, 'control-api');
  const dump = JSON.stringify(audit.events);
  for (const s of secrets) {
    assert.equal(dump.includes(s), false, `audit event leaked ${s}`);
  }
});

test('recordEvalRun rejects invalid payload with 400 and writes nothing', async () => {
  const audit = new FakeAudit();
  await assert.rejects(
    () =>
      recordEvalRun({
        audit,
        softwareFactory: { enabled: true, evalGate: true },
        body: validCamelPayload({ evalRunId: 'sk-leaked-key-123' }),
        actor: 'hub',
      }),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.equal(audit.events.length, 0);
});

test('POST /api/runners/evals enforces auth, flag gating, validation, and append-only audit recording', async () => {
  // Flag OFF (reads from runners.cfg.softwareFactory)
  await withServer(
    {
      runnersConfig: {
        hubSlug: 'hub',
        softwareFactory: { enabled: false, evalGate: false },
      },
    },
    async ({ base, audit }) => {
      // Unauthenticated -> 401
      const noAuth = await fetch(`${base}/api/runners/evals`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validCamelPayload()),
      });
      assert.equal(noAuth.status, 401);

      // Tenant, runner, and read-only hub-agent -> 403
      for (const tok of [TENANT_TOK.token, RUNNER_TOK.token, READER_TOK.token]) {
        const res = await fetch(`${base}/api/runners/evals`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
          body: JSON.stringify(validCamelPayload()),
        });
        assert.equal(res.status, 403);
      }

      // Hub token with flag OFF -> 200 clean no-op, zero audit events
      const offRes = await fetch(`${base}/api/runners/evals`, {
        method: 'POST',
        headers: { authorization: `Bearer ${HUB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(validCamelPayload({ regressionFlagged: true })),
      });
      assert.equal(offRes.status, 200);
      assert.deepEqual(await offRes.json(), { ok: true, enabled: false, recorded: false });
      assert.equal(audit.events.length, 0);
    },
  );

  // Flag ON (via runners.cfg.softwareFactory)
  await withServer(
    {
      runnersConfig: {
        hubSlug: 'hub',
        softwareFactory: { enabled: true, evalGate: true },
      },
    },
    async ({ base, audit }) => {
      // Hub-agent with runners:create posting raw runner-eval compare blind packet
      const okRes = await fetch(`${base}/api/runners/evals`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${CREATOR_TOK.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(
          validBlindPacket({
            stop_reason: 'budget_cap',
            cap_triggered: 'budget_usd',
            token: 'ghp_' + 'mustneverappear123456',
            brief: 'never store this brief',
          }),
        ),
      });
      assert.equal(okRes.status, 201);
      const body = await okRes.json();
      assert.equal(body.ok, true);
      assert.equal(body.enabled, true);
      assert.equal(body.recorded, true);
      assert.equal(body.evalRunId, 'f00dbabe1234');
      assert.deepEqual(body.events, [
        EVAL_RECORDED_EVENT,
        EVAL_REGRESSION_FLAGGED_EVENT,
        EVAL_BUDGET_STOPPED_EVENT,
      ]);
      assert.equal(audit.events.length, 3);
      assert.equal(audit.events[0].actor, 'hub-agent:modelops');
      const dump = JSON.stringify(audit.events);
      assert.equal(dump.includes('ghp_' + 'mustneverappear123456'), false);
      assert.equal(dump.includes('never store this brief'), false);

      // Invalid payload -> 400 and does not add audit events
      const badRes = await fetch(`${base}/api/runners/evals`, {
        method: 'POST',
        headers: { authorization: `Bearer ${HUB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ evalRunId: 'bad', stopReason: 'nope' }),
      });
      assert.equal(badRes.status, 400);
      assert.equal(audit.events.length, 3);
    },
  );
});
