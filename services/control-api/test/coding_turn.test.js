// Coding turn (card C01): the runner bootstrap asks the hub gateway to run the
// subscription chain. Alias coding is not requested. A credential never comes back.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import {
  CONTROL_API_CODING_TURN_TIMEOUT_MS,
  codingTurnPayload,
  litellmFallbackModel,
  CODING_TURN_MAX_BODY_BYTES as RUNNER_CODING_TURN_MAX_BODY_BYTES,
  DEFAULT_CODING_TURN_TIMEOUT_MS as RUNNER_CODING_TURN_TIMEOUT_MS,
} from '../../runner/src/coding-turn.mjs';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { SpokeCodingTurn } from '../src/coding-route.js';
import {
  CLIENT_TOOL_NAME_PREFIX,
  CODING_GATEWAY_AGENT,
  CODING_SUBSCRIPTION_CHAIN,
  CODING_TURN_FLOOR_MS,
  CODING_TURN_MAX_BODY_BYTES,
  CODING_TURN_MAX_MESSAGES,
  CODING_TURN_MODELS,
  CODING_TURN_ROUTE,
  codingTurnFloorMs,
  codingTurnUsage,
  containsCredential,
  DEFAULT_CODING_TURN_TIMEOUT_MS,
  deadlineFetch,
  GATEWAY_IDLE_RETRIES_CONSIDERED,
  GATEWAY_IDLE_TIMEOUT_MS,
  GATEWAY_RETRY_WINDOW_MS,
  GATEWAY_SAME_MODEL_RETRY_BUDGET,
  GatewayCodingTurn,
  gatewayCodingBody,
  publicCodingTurn,
  requestBodyLimit,
  resolveCodingGatewayAgent,
  restoreCoderToolCalls,
  restoreCoderToolNames,
  validateCodingTurnRequest,
} from '../src/coding-turn.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { readJson, sendJson } from '../src/http.js';
import { ModelAuthStatus } from '../src/modelauth.js';
import { LitellmKeys } from '../src/runnerllm.js';
import {
  acceptsClientLitellmFallback,
  LITELLM_FALLBACK_HEADER,
  parseTenantPolicies,
  Runners,
  renderJob,
  validateRunnerResultInput,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: {
      spec: { containers: [{ name: 'runner', image: 'x', volumeMounts: [] }], volumes: [] },
    },
  },
};
const CONTENT = 'example-org/canary-content';
const POLICIES = parseTenantPolicies({
  canary: [{ repo: CONTENT, paths: ['datasets/**'], ops: ['write'] }],
});
const BRIEF = {
  title: 'datasets: projects manifest',
  body: 'From card C01.',
  reason: 'card C01',
  card: 'https://boards.example.test/cards/1912132540232107281',
  budget_usd: 6,
  task: { kind: 'llm', brief: 'Write datasets/projects/manifest.json with the agreed columns.' },
};
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const GATEWAY_TOKEN = 'gw_' + 't'.repeat(32);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const OAUTH = 'ya29.' + 'A'.repeat(24);

function litellm() {
  return new LitellmKeys({
    url: 'http://llm-proxy:4000',
    adminKey: 'sk-admin',
    fetchImpl: async (url, init = {}) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : {};
      if (path === '/key/generate')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
            key: `sk-${body.key_alias}-` + 'k'.repeat(20),
            expires: new Date(Date.now() + 60_000).toISOString(),
          }),
        };
      return { ok: true, status: 200, json: async () => ({ keys: [] }) };
    },
  });
}

function gatewayStub(payload, { status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    return { ok: status === 200, status, text: async () => JSON.stringify(payload) };
  };
  return { calls, fetchImpl };
}

function subscriptionStatus() {
  return {
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        providers: [
          {
            provider: 'openai',
            state: 'ok',
            defaultModel: 'openai/gpt-5.6-terra',
            usage: { exhausted: false },
          },
        ],
      },
    ],
  };
}

function bootstrapToken(runners, id) {
  const job = runners.kube.jobs.find((item) =>
    item.manifest?.metadata?.name?.includes(id.slice(0, 8)),
  );
  const env = job?.manifest?.spec?.template?.spec?.containers?.[0]?.env || [];
  return env.find((item) => item.name === 'RUNNER_BOOTSTRAP_TOKEN')?.value || '';
}

async function runningRunner(gateway, extra = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const runners = new Runners({
    pool,
    audit,
    kube: new FakeKube(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: litellm(),
    codingGateway: gateway,
    modelAuth: extra.modelAuth,
    spokeCoding: extra.spokeCoding,
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'canary',
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coding',
        harness: 'claude',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
      },
      ...extra.config,
    },
  });
  const input = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  });
  const rec = await runners.create(
    input,
    { kind: 'tenant', slug: 'canary', persona: 'main' },
    { slug: 'canary' },
  );
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'canary' };
  await runners.claim(rec.id, principal);
  // A claim with no model-auth reader stores no billing. Stamp the historical
  // subscription chain so a turn still has the claim this rollout persists.
  const row = pool.tables.runners.find((item) => item.id === rec.id);
  if (!row.task?.billing?.chain?.length) {
    row.task = {
      ...row.task,
      billing: {
        route: 'subscription',
        model: 'xai/grok-4.7',
        chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol'],
        auth: 'gateway-oauth',
      },
    };
  }
  return { runners, audit, rec, principal, pool };
}

function stampRunId(pool, id, runId) {
  const row = pool.tables.runners.find((r) => r.id === id);
  row.task = { ...row.task, runId };
  return runId;
}

const MESSAGES = { messages: [{ role: 'user', content: 'Add the manifest columns.' }] };

test('gateway body targets openclaw/coder and not alias coding, Gemini, or Fireworks', () => {
  const body = gatewayCodingBody({ messages: MESSAGES.messages });
  assert.equal(CODING_GATEWAY_AGENT, 'coder');
  assert.equal(body.model, 'openclaw/coder');
  assert.deepEqual([...CODING_SUBSCRIPTION_CHAIN], ['xai/grok-4.7', 'openai/gpt-5.6-sol']);
  assert.deepEqual(body.modelFallbacksOverride, ['openai/gpt-5.6-sol']);
  assert.equal(body.agentId, 'coder');
  assert.equal(resolveCodingGatewayAgent({}), 'coder');
  assert.equal(resolveCodingGatewayAgent({ CODING_GATEWAY_AGENT: '  ops  ' }), 'ops');
  assert.throws(
    () => resolveCodingGatewayAgent({ CODING_GATEWAY_AGENT: 'Main' }),
    (err) => err.status === 500,
  );
  assert.equal(body.deliver, false);
  assert.equal(/^(?:coding|xai\/|openai\/)/.test(body.model), false);
  assert.equal(JSON.stringify(body).includes('coding'), false);
  assert.equal(JSON.stringify(body).includes('gemini'), false);
  assert.equal(JSON.stringify(body).includes('fireworks'), false);
  assert.equal(JSON.stringify(body).includes('litellm'), false);
});

test('a result that would include an OAuth token is refused and the token is not copied', () => {
  assert.equal(
    containsCredential({ choices: [{ message: { content: 'ok' } }], access_token: OAUTH }),
    true,
  );
  assert.throws(
    () =>
      publicCodingTurn(
        { choices: [{ message: { role: 'assistant', content: 'done' } }], access_token: OAUTH },
        GATEWAY_TOKEN,
      ),
    (err) => err.status === 502,
  );
  const safe = publicCodingTurn(
    {
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'done',
            tool_calls: [{ id: 't1', function: { name: 'write', arguments: '{}' } }],
          },
        },
      ],
    },
    GATEWAY_TOKEN,
  );
  assert.equal(safe.model, 'xai/grok-4.7');
  assert.deepEqual(safe.chain, [...CODING_SUBSCRIPTION_CHAIN]);
  assert.equal(JSON.stringify(safe).includes(GATEWAY_TOKEN), false);
  assert.equal(JSON.stringify(safe).includes('access_token'), false);
  assert.throws(
    () => publicCodingTurn({ reply: `token ${GATEWAY_TOKEN}` }, GATEWAY_TOKEN),
    (err) => err.status === 502 && !err.message.includes(GATEWAY_TOKEN),
  );
});

test('the route refuses a caller that is not this runner bootstrap, and refuses a credential result', async () => {
  const stub = gatewayStub({
    choices: [
      { message: { role: 'assistant', content: 'wrote the columns' }, finish_reason: 'stop' },
    ],
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc.cluster.local:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const { runners, audit, rec, principal } = await runningRunner(gateway);

  await assert.rejects(
    runners.codingTurn(rec.id, MESSAGES, { kind: 'hub', slug: null }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    runners.codingTurn(rec.id, MESSAGES, {
      kind: 'runner',
      runnerId: 'someone-else',
      slug: 'canary',
    }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    runners.codingTurn(rec.id, MESSAGES, { kind: 'tenant', slug: 'canary' }),
    (err) => err.status === 403,
  );
  assert.equal(stub.calls.length, 0, 'a refused caller does not reach the gateway');

  await assert.rejects(
    runners.codingTurn(rec.id, { messages: MESSAGES.messages, model: 'coding' }, principal),
    (err) => err.status === 400,
  );
  await assert.rejects(
    runners.codingTurn(rec.id, { messages: MESSAGES.messages, model: 'gemini-3-flash' }, principal),
    (err) => err.status === 400,
  );
  await assert.rejects(
    runners.codingTurn(rec.id, { messages: MESSAGES.messages, access_token: OAUTH }, principal),
    (err) => err.status === 400,
  );
  assert.equal(stub.calls.length, 0);

  const ok = await runners.codingTurn(
    rec.id,
    { ...MESSAGES, model: 'claude-sonnet-4-5', tools: [{ name: 'write' }] },
    principal,
  );
  assert.equal(ok.choices[0].message.content, 'wrote the columns');
  assert.equal(JSON.stringify(ok).includes(GATEWAY_TOKEN), false);
  assert.equal(JSON.stringify(ok).includes(OAUTH), false);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].url, 'http://gateway.hub.svc.cluster.local:3737/v1/chat/completions');
  assert.equal(stub.calls[0].init.headers.authorization, `Bearer ${GATEWAY_TOKEN}`);
  assert.equal(stub.calls[0].init.headers['x-openclaw-model'], CODING_SUBSCRIPTION_CHAIN[0]);
  assert.equal(stub.calls[0].body.model, 'openclaw/coder');
  assert.equal(/^(?:coding|xai\/|openai\/)/.test(stub.calls[0].body.model), false);
  assert.deepEqual(stub.calls[0].body.modelFallbacksOverride, ['openai/gpt-5.6-sol']);
  assert.equal(stub.calls[0].body.agentId, 'coder');
  assert.equal(JSON.stringify(stub.calls[0].body).includes('coding'), false);
  assert.equal(JSON.stringify(stub.calls[0].body).includes('gemini-3-flash'), false);
  const audited = audit.events.find((event) => event.event === 'runner.coding-turn');
  assert.deepEqual(audited.data.chain, [...CODING_SUBSCRIPTION_CHAIN]);
  assert.equal(JSON.stringify(audited).includes(GATEWAY_TOKEN), false);

  const leaked = gatewayStub({
    choices: [{ message: { role: 'assistant', content: 'no' } }],
    access_token: OAUTH,
  });
  const {
    runners: runners2,
    rec: rec2,
    principal: principal2,
  } = await runningRunner(
    new GatewayCodingTurn({
      url: 'http://gateway.hub.svc:3737',
      token: GATEWAY_TOKEN,
      fetchImpl: leaked.fetchImpl,
    }),
  );
  await assert.rejects(
    runners2.codingTurn(rec2.id, MESSAGES, principal2),
    (err) => err.status === 502 && !String(err.message).includes(OAUTH),
  );

  const off = new Runners({
    pool: new MemPool(),
    audit: new FakeAudit(),
    kube: new FakeKube(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: litellm(),
    config: {
      namespace: 'runners',
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: { enabled: true, model: 'coding' },
    },
  });
  const input = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  });
  const queued = await off.create(input, { kind: 'tenant', slug: 'canary' }, { slug: 'canary' });
  await off.claim(queued.id, { kind: 'runner', runnerId: queued.id, slug: 'canary' });
  await assert.rejects(
    off.codingTurn(queued.id, MESSAGES, { kind: 'runner', runnerId: queued.id, slug: 'canary' }),
    (err) => err.status === 503 && /hub gateway coding turn is not configured/.test(err.message),
  );
  await assert.rejects(
    off.codingTurn(
      queued.id,
      MESSAGES,
      { kind: 'runner', runnerId: queued.id, slug: 'canary' },
      { litellmFallback: true },
    ),
    (err) => err.status === 409 && /LiteLLM alias coder/.test(err.message),
  );
});

test('the coding-turn deadline clears one idle retry and the gpt-5.6-sol fallback', () => {
  // OpenClaw's 90s window is shorter than a 120s idle, so retry 2/8 cannot start.
  assert.ok(GATEWAY_RETRY_WINDOW_MS < GATEWAY_IDLE_TIMEOUT_MS);
  assert.equal(GATEWAY_IDLE_RETRIES_CONSIDERED, 1);
  assert.equal(CODING_TURN_MODELS, 2);
  assert.equal(codingTurnFloorMs(), 540_000);
  assert.equal(CODING_TURN_FLOOR_MS, 540_000);
  assert.equal(DEFAULT_CODING_TURN_TIMEOUT_MS, 600_000);
  assert.ok(DEFAULT_CODING_TURN_TIMEOUT_MS > CODING_TURN_FLOOR_MS);
  // idle * retries considered + the fallback model's idle.
  const minimum =
    GATEWAY_IDLE_TIMEOUT_MS * GATEWAY_IDLE_RETRIES_CONSIDERED + GATEWAY_IDLE_TIMEOUT_MS;
  assert.ok(DEFAULT_CODING_TURN_TIMEOUT_MS > minimum);
  // The counted budget (8 idles on each model) is deliberately not the deadline.
  const counted = GATEWAY_IDLE_TIMEOUT_MS * GATEWAY_SAME_MODEL_RETRY_BUDGET * CODING_TURN_MODELS;
  assert.ok(counted > DEFAULT_CODING_TURN_TIMEOUT_MS);
});

test('the coding-turn message count accepts 201 and refuses empty or 2001', () => {
  assert.equal(CODING_TURN_MAX_MESSAGES, 2000);
  const message = { role: 'user', content: 'continue' };
  const accepted = validateCodingTurnRequest({ messages: Array(201).fill(message) });
  assert.equal(accepted.messages.length, 201);

  for (const messages of [[], Array(2001).fill(message)]) {
    assert.throws(
      () => validateCodingTurnRequest({ messages }),
      (err) =>
        err.status === 400 && err.message === 'coding turn messages must be a list of 1 to 2000',
    );
  }
});

test('only an explicit fallback header opts into the client LiteLLM 409', () => {
  assert.equal(LITELLM_FALLBACK_HEADER, 'x-axle-litellm-fallback');
  assert.equal(acceptsClientLitellmFallback('1'), true);
  assert.equal(acceptsClientLitellmFallback(undefined), false);
  assert.equal(acceptsClientLitellmFallback(''), false);
  assert.equal(acceptsClientLitellmFallback('true'), false);
  assert.equal(acceptsClientLitellmFallback(['1']), false);
});

test('the coding-turn body cap matches the runner and is above the 256 KiB JSON cap', () => {
  assert.equal(CODING_TURN_MAX_BODY_BYTES, RUNNER_CODING_TURN_MAX_BODY_BYTES);
  assert.equal(CODING_TURN_MAX_BODY_BYTES, 8 * 1024 * 1024);
  assert.ok(CODING_TURN_MAX_BODY_BYTES > 256 * 1024);
  assert.ok(CODING_TURN_MAX_BODY_BYTES >= 8 * 300_000);
  assert.equal(requestBodyLimit(CODING_TURN_ROUTE), CODING_TURN_MAX_BODY_BYTES);
  assert.equal(requestBodyLimit('/api/runners/:id/result'), undefined);
});

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

test('a coding-turn body over 256 KiB is accepted, and the global cap still answers 413', async () => {
  const coding = createServer(async (req, res) => {
    try {
      const body = await readJson(req, requestBodyLimit(CODING_TURN_ROUTE));
      const content = body.messages?.[0]?.content;
      sendJson(res, 200, { chars: typeof content === 'string' ? content.length : 0 });
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message });
      if (err.status === 413) res.once('finish', () => req.destroy());
    }
  });
  const globalCap = createServer(async (req, res) => {
    try {
      await readJson(req);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message });
      if (err.status === 413) res.once('finish', () => req.destroy());
    }
  });
  const codingPort = await listen(coding);
  const globalPort = await listen(globalCap);
  const wide = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(300 * 1024) }] });
  assert.ok(Buffer.byteLength(wide) > 256 * 1024);
  try {
    const accepted = await fetch(`http://127.0.0.1:${codingPort}/api/runners/x/coding-turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: wide,
    });
    const acceptedBody = await accepted.json();
    assert.equal(accepted.status, 200, acceptedBody.error);
    assert.equal(acceptedBody.chars, 300 * 1024);

    const refused = await fetch(`http://127.0.0.1:${globalPort}/api/secrets/name/value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: wide,
    });
    const refusedBody = await refused.json();
    assert.equal(refused.status, 413);
    assert.equal(refusedBody.error, 'body too large');

    const over = JSON.stringify({
      messages: [{ role: 'user', content: 'y'.repeat(CODING_TURN_MAX_BODY_BYTES) }],
    });
    const tooBig = await fetch(`http://127.0.0.1:${codingPort}/api/runners/x/coding-turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: over,
    });
    const tooBigBody = await tooBig.json();
    assert.equal(tooBig.status, 413);
    assert.equal(tooBigBody.error, 'body too large');
  } finally {
    await Promise.all([
      new Promise((done) => coding.close(done)),
      new Promise((done) => globalCap.close(done)),
    ]);
  }
});

test('deadlineFetch retries one dropped gateway socket and still aborts at the deadline', async () => {
  let hits = 0;
  const dropped = createServer((req, res) => {
    hits += 1;
    req.resume();
    req.on('end', () => {
      if (hits === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ reply: 'ok' }));
    });
  });
  const port = await listen(dropped);
  try {
    const res = await deadlineFetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(await res.text()).reply, 'ok');
    assert.equal(hits, 2);
  } finally {
    await new Promise((done) => dropped.close(done));
  }

  const hung = createServer(() => {});
  const hungPort = await listen(hung);
  try {
    await assert.rejects(
      deadlineFetch(`http://127.0.0.1:${hungPort}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(150),
      }),
      (err) => /aborted/i.test(err.message),
    );
  } finally {
    await new Promise((done) => hung.close(done));
  }
});

test('the runner client waits 660s, above this 600s deadline, above the 540s gateway floor', () => {
  // Cross-package check. The runner image test mount is only services/runner,
  // so the runner suite cannot import this module. This suite mounts the repo.
  assert.equal(codingTurnFloorMs(), 540_000);
  assert.equal(DEFAULT_CODING_TURN_TIMEOUT_MS, 600_000);
  assert.equal(CONTROL_API_CODING_TURN_TIMEOUT_MS, DEFAULT_CODING_TURN_TIMEOUT_MS);
  assert.equal(RUNNER_CODING_TURN_TIMEOUT_MS, 660_000);
  assert.ok(RUNNER_CODING_TURN_TIMEOUT_MS > DEFAULT_CODING_TURN_TIMEOUT_MS);
  assert.ok(DEFAULT_CODING_TURN_TIMEOUT_MS > codingTurnFloorMs());
});

test('CODING_TURN_TIMEOUT_MS overrides the deadline and cannot sink back under the floor', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db.example.test', DB_PASSWORD: 'pw' };
  assert.equal(loadConfig(base).runners.codingGateway.timeoutMs, DEFAULT_CODING_TURN_TIMEOUT_MS);
  assert.equal(
    loadConfig({ ...base, CODING_TURN_TIMEOUT_MS: '700000' }).runners.codingGateway.timeoutMs,
    700_000,
  );
  assert.throws(() => loadConfig({ ...base, CODING_TURN_TIMEOUT_MS: '180000' }), ConfigError);
});

test('claim transport uses the same hub slug loadConfig gives Pulse', async () => {
  const cfg = loadConfig({
    HUB_TOKEN: 'h'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
    HUB_TENANT_SLUG: 'spoke-a',
    HUB_GATEWAY_TOKEN: 't'.repeat(20),
    RUNNER_CODER_ENGINE: 'claude',
  });
  const codingGateway = new GatewayCodingTurn({
    url: cfg.runners.codingGateway.url,
    token: cfg.runners.codingGateway.token,
    timeoutMs: cfg.runners.codingGateway.timeoutMs,
  });
  const spokeCoding = new SpokeCodingTurn({ sidecarUrlTemplate: '' });
  // server.js spreads cfg.runners into Runners. That object already carries
  // hubSlug from loadConfig; the test does not set hubSlug itself.
  const serverSrc = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSrc, /config:\s*\{\s*\.\.\.cfg\.runners,/);
  assert.match(serverSrc, /hubSlug: cfg\.hub\.tenantSlug/);
  const runners = new Runners({
    pool: new MemPool(),
    audit: new FakeAudit(),
    kube: new FakeKube(),
    github: new FakeGitHubApp(),
    codingGateway,
    spokeCoding,
    config: cfg.runners,
  });
  const pulse = new ModelAuthStatus({
    pool: {},
    audit: {},
    hubSlug: cfg.hub.tenantSlug,
    codingHarness: cfg.runners.llm.harness,
    runnerModel: cfg.runners.llm.model,
    codingGateway,
    spokeCoding,
  });
  assert.equal(cfg.runners.hubSlug, 'spoke-a');
  assert.equal(runners.cfg.hubSlug, cfg.hub.tenantSlug);
  assert.equal(await runners.subscriptionTransportReady({ slug: 'spoke-a' }), true);
  assert.equal(pulse.codingTransportReady('spoke-a'), true);
  assert.equal(await runners.subscriptionTransportReady({ slug: 'other' }), false);
  assert.equal(
    await runners.subscriptionTransportReady({ slug: 'other' }),
    pulse.codingTransportReady('other'),
  );
});

test('a gateway 502 that rejects the model is forwarded', async () => {
  const invalid = 'Invalid `model`. Use `openclaw` or `openclaw/<agentId>`.';
  const stub = gatewayStub({ error: { message: invalid } }, { status: 502 });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  await assert.rejects(gateway.run(MESSAGES), (err) => {
    return (
      err.status === 502 &&
      err.message.includes(invalid) &&
      err.message !== 'hub gateway coding turn failed' &&
      !err.message.includes(GATEWAY_TOKEN)
    );
  });
  assert.equal(stub.calls[0].body.model, 'openclaw/coder');
  assert.equal(stub.calls[0].init.headers['x-openclaw-model'], 'xai/grok-4.7');
});

test('a gateway idle timeout is kept in the 502, and the client abort text is kept too', async () => {
  const idle = gatewayStub(
    { error: { message: 'LLM idle timeout (120s): no response from model' } },
    { status: 502 },
  );
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: idle.fetchImpl,
  });
  const { runners, rec, principal } = await runningRunner(gateway);
  await assert.rejects(runners.codingTurn(rec.id, MESSAGES, principal), (err) => {
    return (
      err.status === 502 &&
      err.message.includes('LLM idle timeout (120s)') &&
      err.message !== 'hub gateway coding turn failed' &&
      err.message !== 'coding turn failed' &&
      !err.message.includes(GATEWAY_TOKEN)
    );
  });

  const other = gatewayStub(
    { error: { message: 'model went quiet before the first token' } },
    { status: 502 },
  );
  const plain = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: other.fetchImpl,
  });
  await assert.rejects(
    plain.run(MESSAGES),
    (err) =>
      err.status === 502 &&
      err.message.includes('model went quiet before the first token') &&
      err.message !== 'hub gateway coding turn failed',
  );

  const aborted = async () => {
    throw Object.assign(new Error(`The operation was aborted due to timeout ${GATEWAY_TOKEN}`), {
      name: 'TimeoutError',
    });
  };
  const slow = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: aborted,
  });
  await assert.rejects(slow.run(MESSAGES), (err) => {
    return (
      err.status === 502 &&
      err.message.includes('The operation was aborted due to timeout') &&
      !err.message.includes(GATEWAY_TOKEN)
    );
  });

  const seen = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return original.call(AbortSignal, 5_000);
  };
  try {
    const stub = gatewayStub({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    const timed = new GatewayCodingTurn({
      url: 'http://gateway.hub.svc:3737',
      token: GATEWAY_TOKEN,
      fetchImpl: stub.fetchImpl,
    });
    await timed.run(MESSAGES);
    assert.deepEqual(seen, [DEFAULT_CODING_TURN_TIMEOUT_MS]);
  } finally {
    AbortSignal.timeout = original;
  }
});

test('renderJob does not mount a token, an API key, or an auth-profiles volume', () => {
  const job = renderJob(TEMPLATE, {
    id: '0123abcd-4567-89ef-0123-456789abcdef',
    namespace: 'runners',
    requester: 'tenant:canary/main',
    repo: CONTENT,
    controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    bootstrapToken: 'axr_0123abcd_' + 'b'.repeat(20),
    timeoutSeconds: 900,
  });
  const text = JSON.stringify(job);
  assert.equal(text.includes('auth-profiles'), false);
  assert.equal(text.includes('HUB_GATEWAY_TOKEN'), false);
  assert.equal(text.includes(GATEWAY_TOKEN), false);
  assert.equal(text.includes(OAUTH), false);
  const volumes = job.spec.template.spec.volumes || [];
  assert.equal(
    volumes.some((volume) => /auth|token|secret/i.test(JSON.stringify(volume))),
    false,
  );
});

// OpenClaw 2026.9.5 src/gateway/openai-http.ts extractClientToolsFromChatRequest
// and resolveChatToolChoice, plus applyToolChoice in openai-tool-choice.ts.
// The HTTP handler reports `Invalid tools/tool_choice: ${message}`.
function optionalToolString(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function extractClientTools(tools) {
  if (tools == null) return [];
  if (!Array.isArray(tools)) throw new Error('tools must be an array');
  const clientTools = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool))
      throw new Error('each tool must be an object');
    if (tool.type !== 'function') throw new Error('only function tools are supported');
    const functionValue = tool.function;
    if (!functionValue || typeof functionValue !== 'object' || Array.isArray(functionValue))
      throw new Error('tool.function is required');
    const name = typeof functionValue.name === 'string' ? functionValue.name.trim() : '';
    if (!name) throw new Error('tool.function.name is required');
    clientTools.push({
      type: 'function',
      function: {
        name,
        ...(typeof functionValue.description === 'string'
          ? { description: functionValue.description }
          : {}),
        ...(functionValue.parameters &&
        typeof functionValue.parameters === 'object' &&
        !Array.isArray(functionValue.parameters)
          ? { parameters: functionValue.parameters }
          : {}),
        ...(typeof functionValue.strict === 'boolean' ? { strict: functionValue.strict } : {}),
      },
    });
  }
  return clientTools;
}

function resolveChatToolChoice(toolChoice) {
  if (toolChoice == null || toolChoice === 'auto') return undefined;
  if (toolChoice === 'none') return 'none';
  if (toolChoice === 'required') return { type: 'required' };
  if (typeof toolChoice !== 'object' || Array.isArray(toolChoice))
    throw new Error('tool_choice must be a string or object');
  const choiceType = toolChoice.type;
  if (choiceType === 'function') {
    const targetName = optionalToolString(toolChoice.function?.name);
    if (!targetName) throw new Error('tool_choice.function.name is required');
    return { type: 'function', name: targetName };
  }
  if (typeof choiceType !== 'string') throw new Error('unsupported tool_choice type');
  throw new Error(`tool_choice ${choiceType} is not supported`);
}

function applyToolChoice(tools, choice) {
  if (!choice) return { tools };
  if (choice === 'none') return { tools: [] };
  const selected =
    choice.type === 'function' ? tools.filter((tool) => tool.function.name === choice.name) : tools;
  if (selected.length === 0) {
    throw new Error(
      choice.type === 'function'
        ? `tool_choice requested unknown tool: ${choice.name}`
        : 'tool_choice=required but no tools were provided',
    );
  }
  return { tools: selected };
}

function openclawChatToolsError(body) {
  try {
    applyToolChoice(extractClientTools(body?.tools), resolveChatToolChoice(body?.tool_choice));
    return null;
  } catch (err) {
    return `Invalid tools/tool_choice: ${String(err.message || '').trim()}`;
  }
}

// OpenClaw 2026.9.5 src/agents/tool-policy-shared.ts. Conflict checks compare
// the folded name, and these aliases are exact.
const TOOL_POLICY_ALIASES = new Map([
  ['bash', 'exec'],
  ['apply-patch', 'apply_patch'],
  ['cron', 'automations'],
]);

function normalizeToolPolicyName(name) {
  const folded = String(name || '')
    .trim()
    .toLowerCase();
  return TOOL_POLICY_ALIASES.get(folded) ?? folded;
}

// src/agents/embedded-agent-runner/run/attempt-client-tools.ts
// AGENT_RESERVED_TOOL_NAMES. These stay registered even when the run also
// has custom tool definitions. `bash` folds to `exec`.
const AGENT_RESERVED_TOOL_NAMES = ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write'];

// src/agents/tool-catalog.ts ids whose profiles include "coding", plus the
// automations tool. prepareEmbeddedAttemptClientTools unions this runtime
// set with the reserved names before findClientToolNameConflicts.
const CORE_CODING_TOOL_NAMES = [
  'ls',
  'read',
  'write',
  'edit',
  'apply_patch',
  'exec',
  'process',
  'code_execution',
  'secrets',
  'web_search',
  'web_fetch',
  'x_search',
  'memory_search',
  'memory_get',
  'sessions',
  'sessions_list',
  'sessions_history',
  'sessions_search',
  'conversations_list',
  'conversations_send',
  'conversations_turn',
  'sessions_send',
  'sessions_spawn',
  'github_identity_status',
  'github_publish',
  'agents_wait',
  'sessions_yield',
  'subagents',
  'session_status',
  'suggest_task',
  'dismiss_task',
  'screen',
  'dashboard',
  'terminal',
  'portal',
  'automations',
  'plugins',
  'get_goal',
  'create_goal',
  'update_goal',
  'progress_card',
  'ask_user',
  'skill_workshop',
  'view_image',
  'image_generate',
  'music_generate',
  'video_generate',
];

const OPENCLAW_EXISTING_TOOL_NAMES = [...AGENT_RESERVED_TOOL_NAMES, ...CORE_CODING_TOOL_NAMES];

// src/agents/agent-tool-definition-adapter.ts findClientToolNameConflicts.
function findClientToolNameConflicts(tools, existingToolNames) {
  const existingNormalized = new Set();
  for (const name of existingToolNames || []) {
    const trimmed = String(name || '').trim();
    if (trimmed) existingNormalized.add(normalizeToolPolicyName(trimmed));
  }
  const conflicts = new Set();
  const seen = new Map();
  for (const tool of tools) {
    const rawName = String(tool?.function?.name || '').trim();
    if (!rawName) continue;
    const normalized = normalizeToolPolicyName(rawName);
    if (existingNormalized.has(normalized)) conflicts.add(rawName);
    const prior = seen.get(normalized);
    if (prior) {
      conflicts.add(prior);
      conflicts.add(rawName);
      continue;
    }
    seen.set(normalized, rawName);
  }
  return [...conflicts];
}

// src/agents/tool-call-shared.ts. A name outside this set is not a callable
// tool-call name, so the client would never see the call.
const TOOL_CALL_NAME_MAX_CHARS = 64;
const TOOL_CALL_NAME_RE = /^[A-Za-z0-9_:.-]+$/;

function toolCallNameError(tools) {
  for (const tool of tools) {
    const name = tool?.function?.name;
    if (
      typeof name !== 'string' ||
      name.length > TOOL_CALL_NAME_MAX_CHARS ||
      !TOOL_CALL_NAME_RE.test(name)
    ) {
      return `tool name is not callable: ${name}`;
    }
  }
  return null;
}

// src/gateway/openai-http.ts extractTextContent, extractAssistantToolCalls,
// and buildAgentPrompt, plus buildAgentMessageFromConversationEntries.
// A follow-up whose prompt is empty is rejected with "Missing user message".
function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.map((part) => {
    if (!part || typeof part !== 'object') return undefined;
    if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string')
      return part.text;
    return typeof part.input_text === 'string' ? part.input_text : undefined;
  });
  const text = parts.filter(Boolean).join('\n');
  return text.trim() || parts.every((part) => part !== undefined) ? text : undefined;
}

function extractAssistantToolCalls(value) {
  if (!Array.isArray(value)) return [];
  const calls = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const fn = raw.function;
    if (!fn || typeof fn !== 'object' || Array.isArray(fn)) continue;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!id || !name) continue;
    let args = '';
    if (typeof fn.arguments === 'string') args = fn.arguments;
    else if (fn.arguments != null) {
      try {
        args = JSON.stringify(fn.arguments);
      } catch {
        args = '';
      }
    }
    calls.push({ id, name, arguments: args });
  }
  return calls;
}

function openclawPrompt(messagesUnknown) {
  const messages = Array.isArray(messagesUnknown) ? messagesUnknown : [];
  const entries = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = typeof msg.role === 'string' ? msg.role.trim() : '';
    const extracted =
      role === 'function' && msg.content === null ? '' : extractTextContent(msg.content);
    const content = extracted?.trim();
    if (!role) continue;
    if (role === 'system' || role === 'developer') continue;
    const normalizedRole = role === 'function' ? 'tool' : role;
    if (!['user', 'assistant', 'tool'].includes(normalizedRole)) continue;
    const summary = (
      normalizedRole === 'assistant' ? extractAssistantToolCalls(msg.tool_calls) : []
    )
      .map((call) => `tool_call id=${call.id} name=${call.name} arguments=${call.arguments}`)
      .join('\n');
    const messageContent = [content, summary].filter(Boolean).join('\n');
    const name = typeof msg.name === 'string' ? msg.name.trim() : '';
    const toolCallId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
    const isToolResult =
      normalizedRole === 'tool' &&
      Boolean(role === 'function' ? name : toolCallId) &&
      extracted !== undefined &&
      (role !== 'function' || typeof msg.content === 'string' || msg.content === null);
    if (!messageContent && !isToolResult) continue;
    const sender =
      normalizedRole === 'assistant'
        ? 'Assistant'
        : normalizedRole === 'user'
          ? 'User'
          : toolCallId
            ? `Tool:${toolCallId}`
            : name
              ? `Tool:${name}`
              : 'Tool';
    entries.push({ role: normalizedRole, sender, body: messageContent });
  }
  if (!entries.length) return '';
  let currentIndex = entries.length - 1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].role === 'user' || entries[i].role === 'tool') {
      currentIndex = i;
      break;
    }
  }
  const history = [];
  for (let i = 0; i < currentIndex; i += 1)
    history.push(`${entries[i].sender}: ${entries[i].body}`);
  const current = entries[currentIndex];
  const currentMessage = `${current.sender}: ${current.body}`;
  if (!history.length && current.role !== 'tool') return current.body;
  if (!history.join('\n').trim()) return currentMessage;
  return `[Chat messages since your last reply - for context]\n${history.join('\n')}\n\n[Current message - respond to this]\n${currentMessage}`;
}

// src/gateway/openai-http.ts image checks that reject the request, limited to
// the latest user message. Remote URLs fail because images.allowUrl is false.
function imageRequestError(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let active = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const role = list[i]?.role === 'function' ? 'tool' : list[i]?.role;
    if (role === 'user') {
      active = list[i];
      break;
    }
    if (role === 'tool') break;
  }
  if (!active || !Array.isArray(active.content)) return null;
  let count = 0;
  for (const part of active.content) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!part || part.type !== 'image_url') continue;
    const raw = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
    const url = typeof raw === 'string' ? raw.trim() : '';
    if (!/^data:image\/(?:jpeg|png|gif|webp|heic|heif);base64,/i.test(url))
      return 'Invalid image_url content in `messages`.';
    count += 1;
    if (count > 8) return `Too many image_url parts (${count}; limit 8)`;
  }
  return null;
}

// src/gateway/openai-tool-choice.ts validateOpenAiSamplingParams, plus the
// max_tokens and stop checks in openai-http.ts. Absent fields are allowed.
function samplingRequestError(body) {
  if (body?.temperature != null) {
    const temperature = body.temperature;
    if (
      typeof temperature !== 'number' ||
      !Number.isFinite(temperature) ||
      temperature < 0 ||
      temperature > 2
    )
      return '`temperature` must be between 0 and 2.';
  }
  if (body?.top_p != null) {
    const topP = body.top_p;
    if (typeof topP !== 'number' || !Number.isFinite(topP) || topP < 0 || topP > 1)
      return '`top_p` must be between 0 and 1.';
  }
  for (const field of ['max_tokens', 'max_completion_tokens']) {
    if (body?.[field] == null) continue;
    const value = body[field];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
      return `${field} must be a positive safe integer`;
  }
  if (body?.stop != null) {
    const list = typeof body.stop === 'string' ? [body.stop] : body.stop;
    if (
      !Array.isArray(list) ||
      list.length > 4 ||
      list.some((item) => typeof item !== 'string' || item.length === 0)
    ) {
      return 'Invalid stop';
    }
  }
  return null;
}

function selectedClientTools(body) {
  const tools = extractClientTools(body?.tools);
  return applyToolChoice(tools, resolveChatToolChoice(body?.tool_choice)).tools;
}

/**
 * What OpenClaw 2026.9.5 would reject on POST /v1/chat/completions before a
 * provider fetch: tool shape, tool_choice, a client-tool name conflict with
 * the main agent's built-ins, a tool name the runtime cannot call, sampling
 * and token fields, a remote image, or a prompt with no user message.
 */
function openclawCodingRejection(body) {
  const toolsError = openclawChatToolsError(body);
  if (toolsError) return toolsError;
  const selected = selectedClientTools(body);
  const conflicts = findClientToolNameConflicts(selected, OPENCLAW_EXISTING_TOOL_NAMES);
  if (conflicts.length) return `client tool name conflict: ${conflicts.join(', ')}`;
  const nameError = toolCallNameError(selected);
  if (nameError) return nameError;
  const sampling = samplingRequestError(body);
  if (sampling) return sampling;
  const image = imageRequestError(body?.messages);
  if (image) return image;
  if (!openclawPrompt(body?.messages)) return 'Missing user message in `messages`.';
  return null;
}

function gatewayName(name) {
  return `${CLIENT_TOOL_NAME_PREFIX}${name}`;
}

const BASH_SCHEMA = {
  type: 'object',
  properties: { command: { type: 'string', description: 'The command to run' } },
  required: ['command'],
};

// Claude Code 2.1.278 posts Anthropic client tools (no type, input_schema) and
// can add the dated server tool web_search_20250305. tool_choice is
// {type:"auto"} when a pin is demoted, or {type:"tool", name} when pinned.
// The proxy also forwards Responses-API flat functions, custom/freeform tools,
// and OpenAI built-ins. OpenClaw rejects every one of those except a nested
// {type:"function", function:{name,...}}.
const CODER_TOOLS = [
  {
    name: 'Bash',
    description: 'Executes a bash command and returns its output.',
    input_schema: BASH_SCHEMA,
    strict: true,
    eager_input_streaming: true,
  },
  {
    name: 'Read',
    description: 'Reads a file from the local filesystem.',
    input_schema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
    },
    cache_control: { type: 'ephemeral' },
    defer_loading: true,
    strict: null,
  },
  {
    type: 'function',
    name: 'Edit',
    description: 'Replaces a string in a file.',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
    strict: false,
  },
  {
    type: 'function',
    function: {
      name: 'Grep',
      description: 'Searches file contents.',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' } },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'custom',
    name: 'apply_patch',
    description: 'Apply a patch to the checkout.',
    format: { type: 'grammar', syntax: 'lark', definition: 'start: "@@"' },
  },
  { type: 'web_search_20250305', name: 'web_search', max_uses: 8 },
  { type: 'web_search' },
  { type: 'local_shell' },
];

const FREEFORM_PARAMETERS = {
  type: 'object',
  properties: { input: { type: 'string', description: 'The full tool input.' } },
  required: ['input'],
  additionalProperties: false,
};

function captureStdout(fn) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    return { result: fn(), lines };
  } finally {
    process.stdout.write = write;
  }
}

test('a coder tool list becomes function tools OpenClaw 2026.9.5 accepts', () => {
  const raw = { tools: CODER_TOOLS, tool_choice: { type: 'auto' }, parallel_tool_calls: true };
  assert.match(openclawChatToolsError(raw), /only function tools are supported/);
  assert.match(
    openclawChatToolsError({
      tools: [{ type: 'function', name: 'Edit', parameters: { type: 'object' } }],
    }),
    /tool\.function is required/,
  );
  assert.match(
    openclawChatToolsError({
      tools: [{ type: 'function', function: { name: 'Bash' } }],
      tool_choice: { type: 'auto' },
    }),
    /tool_choice auto is not supported/,
  );

  const { result: body, lines } = captureStdout(() =>
    gatewayCodingBody({
      messages: MESSAGES.messages,
      tools: CODER_TOOLS,
      toolChoice: { type: 'auto' },
    }),
  );
  assert.equal(body.model, 'openclaw/coder');
  assert.equal(body.stream, false);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.temperature, undefined);
  assert.equal(body.stop, undefined);
  assert.equal(Object.hasOwn(body, 'parallel_tool_calls'), false);
  assert.deepEqual(
    body.tools.map((tool) => tool.function.name),
    ['Bash', 'Read', 'Edit', 'Grep', 'apply_patch'].map(gatewayName),
  );
  assert.deepEqual(body.tools[0], {
    type: 'function',
    function: {
      name: gatewayName('Bash'),
      description: 'Executes a bash command and returns its output.',
      parameters: BASH_SCHEMA,
      strict: true,
    },
  });
  assert.equal(body.tools[1].function.strict, undefined);
  assert.equal(JSON.stringify(body.tools[1]).includes('cache_control'), false);
  assert.equal(JSON.stringify(body.tools[1]).includes('defer_loading'), false);
  assert.deepEqual(body.tools[2].function.parameters.required, [
    'file_path',
    'old_string',
    'new_string',
  ]);
  assert.equal(body.tools[2].function.strict, false);
  assert.equal(body.tools[3].function.name, gatewayName('Grep'));
  assert.deepEqual(body.tools[4].function.parameters, FREEFORM_PARAMETERS);
  assert.equal(JSON.stringify(body.tools[4]).includes('grammar'), false);
  assert.equal(JSON.stringify(body).includes('web_search'), false);
  assert.equal(JSON.stringify(body).includes('local_shell'), false);
  assert.equal(openclawChatToolsError(body), null);
  assert.equal(openclawCodingRejection(body), null);
  assert.match(
    openclawCodingRejection({
      messages: MESSAGES.messages,
      tools: ['Bash', 'Edit', 'Read', 'Write'].map((name) => ({
        type: 'function',
        function: { name },
      })),
    }),
    /client tool name conflict: Bash, Edit, Read, Write/,
  );
  const logged = lines.join('\n');
  assert.match(logged, /web_search_20250305/);
  assert.match(logged, /local_shell/);
  assert.match(logged, /coding turn dropped unsupported gateway tool/);
});

test('tool_choice is rewritten to a value OpenClaw accepts', () => {
  const tools = [{ name: 'Bash', description: 'run', input_schema: BASH_SCHEMA }];
  const pinned = gatewayCodingBody({
    messages: MESSAGES.messages,
    tools,
    toolChoice: { type: 'tool', name: 'Bash' },
  });
  assert.deepEqual(pinned.tool_choice, {
    type: 'function',
    function: { name: gatewayName('Bash') },
  });
  assert.equal(openclawChatToolsError(pinned), null);
  assert.equal(openclawCodingRejection(pinned), null);

  const required = gatewayCodingBody({
    messages: MESSAGES.messages,
    tools,
    toolChoice: { type: 'any' },
  });
  assert.equal(required.tool_choice, 'required');
  assert.equal(openclawChatToolsError(required), null);
  assert.equal(openclawCodingRejection(required), null);

  const none = gatewayCodingBody({
    messages: MESSAGES.messages,
    tools,
    toolChoice: { type: 'none' },
  });
  assert.equal(none.tool_choice, 'none');
  assert.equal(openclawChatToolsError(none), null);
  assert.equal(openclawCodingRejection(none), null);

  const customPin = gatewayCodingBody({
    messages: MESSAGES.messages,
    tools: [{ type: 'custom', custom: { name: 'apply_patch', description: 'Apply a patch.' } }],
    toolChoice: { type: 'custom', custom: { name: 'apply_patch' } },
  });
  assert.deepEqual(customPin.tool_choice, {
    type: 'function',
    function: { name: gatewayName('apply_patch') },
  });
  assert.deepEqual(customPin.tools[0].function.parameters, FREEFORM_PARAMETERS);
  assert.equal(openclawChatToolsError(customPin), null);

  const allowed = gatewayCodingBody({
    messages: MESSAGES.messages,
    tools,
    toolChoice: {
      type: 'allowed_tools',
      allowed_tools: { mode: 'auto', tools: [{ type: 'function', function: { name: 'Bash' } }] },
    },
  });
  assert.deepEqual(allowed.tool_choice, {
    type: 'function',
    function: { name: gatewayName('Bash') },
  });
  assert.equal(openclawChatToolsError(allowed), null);

  const { result: droppedPin } = captureStdout(() =>
    gatewayCodingBody({
      messages: MESSAGES.messages,
      tools: [{ type: 'local_shell' }],
      toolChoice: { type: 'tool', name: 'local_shell' },
    }),
  );
  assert.equal(droppedPin.tools, undefined);
  assert.equal(droppedPin.tool_choice, undefined);
  assert.equal(openclawChatToolsError(droppedPin), null);

  const { result: requiredBuiltin } = captureStdout(() =>
    gatewayCodingBody({
      messages: MESSAGES.messages,
      tools: [{ type: 'web_search' }],
      toolChoice: 'required',
    }),
  );
  assert.equal(requiredBuiltin.tool_choice, undefined);
  assert.equal(
    openclawChatToolsError({ tools: [], tool_choice: 'required' }),
    'Invalid tools/tool_choice: tool_choice=required but no tools were provided',
  );
});

test('a freeform tool call round-trips to the custom shape the coder sent', async () => {
  const patch = '*** Begin Patch\n*** End Patch';
  const history = {
    role: 'assistant',
    content: '',
    tool_calls: [
      { id: 'call_patch', type: 'custom', custom: { name: 'apply_patch', input: patch } },
    ],
  };
  const tools = [
    {
      type: 'custom',
      name: 'apply_patch',
      description: 'Apply a patch to the checkout.',
      format: { type: 'grammar', syntax: 'lark', definition: 'start: "@@"' },
    },
    {
      name: 'Bash',
      description: 'Executes a bash command and returns its output.',
      input_schema: BASH_SCHEMA,
      strict: true,
    },
  ];
  const stub = gatewayStub({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_patch',
              type: 'function',
              function: {
                name: gatewayName('apply_patch'),
                arguments: JSON.stringify({ input: patch }),
              },
            },
            {
              id: 'call_bash',
              type: 'function',
              function: { name: gatewayName('Bash'), arguments: JSON.stringify({ command: 'ls' }) },
            },
          ],
        },
      },
    ],
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const out = await gateway.run({
    messages: [
      history,
      { role: 'tool', tool_call_id: 'call_patch', content: 'applied' },
      { role: 'user', content: 'continue' },
    ],
    tools,
    toolChoice: { type: 'auto' },
  });
  assert.equal(history.tool_calls[0].type, 'custom');
  assert.equal(stub.calls[0].body.model, 'openclaw/coder');
  assert.equal(stub.calls[0].init.headers['x-openclaw-model'], 'xai/grok-4.7');
  assert.equal(stub.calls[0].body.tool_choice, undefined);
  assert.equal(openclawChatToolsError(stub.calls[0].body), null);
  assert.equal(stub.calls[0].body.messages[0].tool_calls[0].type, 'function');
  assert.equal(
    stub.calls[0].body.messages[0].tool_calls[0].function.name,
    gatewayName('apply_patch'),
  );
  assert.equal(
    JSON.parse(stub.calls[0].body.messages[0].tool_calls[0].function.arguments).input,
    patch,
  );
  assert.equal(openclawCodingRejection(stub.calls[0].body), null);
  assert.deepEqual(out.choices[0].message.tool_calls, [
    { id: 'call_patch', type: 'custom', custom: { name: 'apply_patch', input: patch } },
    {
      id: 'call_bash',
      type: 'function',
      function: { name: 'Bash', arguments: JSON.stringify({ command: 'ls' }) },
    },
  ]);
  assert.equal(out.choices[0].finish_reason, 'tool_calls');

  const raw = restoreCoderToolCalls(
    [{ id: 'call_raw', type: 'function', function: { name: 'apply_patch', arguments: patch } }],
    new Set(['apply_patch']),
  );
  assert.deepEqual(raw, [
    { id: 'call_raw', type: 'custom', custom: { name: 'apply_patch', input: patch } },
  ]);
  assert.deepEqual(
    restoreCoderToolNames(
      [
        {
          id: 'call_bash',
          type: 'function',
          function: { name: gatewayName('Bash'), arguments: '{}' },
        },
      ],
      new Map([[gatewayName('Bash'), 'Bash']]),
    ),
    [{ id: 'call_bash', type: 'function', function: { name: 'Bash', arguments: '{}' } }],
  );
});

test('a multi-turn coder loop passes OpenClaw checks and the coder sees the original tool names', async () => {
  const tools = [
    { name: 'Bash', description: 'Run a command.', input_schema: BASH_SCHEMA, strict: true },
    {
      name: 'Read',
      description: 'Read a file.',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    },
    {
      name: 'Edit',
      description: 'Edit a file.',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    },
    {
      name: 'Write',
      description: 'Write a file.',
      input_schema: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    },
    {
      name: 'Grep',
      description: 'Search.',
      input_schema: {
        type: 'object',
        properties: { pattern: { type: 'string' } },
        required: ['pattern'],
      },
    },
    { type: 'custom', name: 'apply_patch', description: 'Apply a patch.' },
  ];
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    if (calls.length === 1) {
      const bash = body.tools.find((tool) => tool.function.name === gatewayName('Bash'));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_bash',
                      type: 'function',
                      function: { name: bash.function.name, arguments: '{"command":"ls"}' },
                    },
                  ],
                },
              },
            ],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            { finish_reason: 'stop', message: { role: 'assistant', content: 'Listed the files.' } },
          ],
        }),
    };
  };
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl,
  });
  const first = await gateway.run({
    messages: [{ role: 'user', content: 'List the files.' }],
    tools,
    toolChoice: { type: 'auto' },
  });
  assert.equal(first.choices[0].finish_reason, 'tool_calls');
  assert.equal(first.choices[0].message.tool_calls[0].function.name, 'Bash');
  assert.equal(JSON.stringify(first).includes(CLIENT_TOOL_NAME_PREFIX), false);
  assert.equal(calls[0].body.model, 'openclaw/coder');
  assert.equal(calls[0].body.stream, false);
  assert.equal(openclawCodingRejection(calls[0].body), null);
  assert.deepEqual(
    calls[0].body.tools.map((tool) => tool.function.name),
    ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'apply_patch'].map(gatewayName),
  );

  const follow = await gateway.run({
    messages: [
      { role: 'user', content: 'List the files.' },
      first.choices[0].message,
      { role: 'tool', tool_call_id: 'call_bash', content: 'a.txt\n' },
    ],
    tools,
  });
  assert.equal(follow.choices[0].message.content, 'Listed the files.');
  assert.equal(follow.choices[0].message.tool_calls, undefined);
  assert.equal(openclawCodingRejection(calls[1].body), null);
  assert.equal(calls[1].body.messages[1].tool_calls[0].function.name, gatewayName('Bash'));
  assert.equal(calls[1].body.messages[2].role, 'tool');
  assert.equal(calls[1].body.messages[2].tool_call_id, 'call_bash');
  assert.equal(calls[1].body.messages[2].content, 'a.txt\n');
  const prompt = openclawPrompt(calls[1].body.messages);
  assert.match(prompt, /name=client__Bash/);
  assert.match(prompt, /Tool:call_bash: a\.txt/);
  assert.equal(prompt.includes('"Bash"'), false);

  const anthropic = codingTurnPayload({
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    temperature: 1,
    stop: ['END'],
    system: [{ type: 'text', text: 'Stay in the checkout.' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'List the files.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Listing.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }],
      },
    ],
    tools,
    tool_choice: { type: 'auto' },
  });
  assert.equal(anthropic.model, undefined);
  assert.equal(anthropic.max_tokens, undefined);
  assert.equal(anthropic.messages[2].tool_calls[0].function.name, 'Bash');
  assert.equal(anthropic.messages[3].role, 'tool');
  assert.equal(anthropic.messages[3].tool_call_id, 'toolu_1');
  assert.equal(anthropic.messages[3].content, 'a.txt');
  const second = gatewayCodingBody({
    messages: anthropic.messages,
    tools: anthropic.tools,
    toolChoice: anthropic.tool_choice,
  });
  assert.equal(second.model, 'openclaw/coder');
  assert.equal(second.max_tokens, undefined);
  assert.equal(second.temperature, undefined);
  assert.equal(second.stop, undefined);
  assert.equal(second.stream, false);
  assert.equal(second.messages[0].role, 'system');
  assert.equal(second.messages[0].content, 'Stay in the checkout.');
  assert.equal(second.messages[2].tool_calls[0].function.name, gatewayName('Bash'));
  assert.equal(openclawCodingRejection(second), null);
  assert.match(openclawPrompt(second.messages), /name=client__Bash/);
  assert.match(openclawPrompt(second.messages), /a\.txt/);
});

test('client tool names that would miss the charset or collide with each other still pass', () => {
  const long = `mcp__${'n'.repeat(80)}`;
  const odd = 'read file';
  const body = gatewayCodingBody({
    messages: MESSAGES.messages,
    tools: [
      { name: 'Bash', input_schema: { type: 'object' } },
      { name: 'bash', input_schema: { type: 'object' } },
      { name: long, input_schema: { type: 'object' } },
      { name: odd, input_schema: { type: 'object' } },
    ],
  });
  assert.equal(body.tools[0].function.name, gatewayName('Bash'));
  assert.notEqual(
    normalizeToolPolicyName(body.tools[0].function.name),
    normalizeToolPolicyName(body.tools[1].function.name),
  );
  for (const tool of body.tools) {
    assert.ok(tool.function.name.length <= 64);
    assert.match(tool.function.name, /^[A-Za-z0-9_:.-]+$/);
  }
  assert.equal(openclawCodingRejection(body), null);
  const restored = restoreCoderToolNames(
    body.tools.map((tool, i) => ({
      id: `c${i}`,
      type: 'function',
      function: { name: tool.function.name, arguments: '{}' },
    })),
    new Map(body.tools.map((tool, i) => [tool.function.name, ['Bash', 'bash', long, odd][i]])),
  );
  assert.deepEqual(
    restored.map((call) => call.function.name),
    ['Bash', 'bash', long, odd],
  );
});

test('a remote image is not forwarded, and an empty tool result still counts', () => {
  const body = gatewayCodingBody({
    messages: [
      { role: 'developer', content: 'Stay in the checkout.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look.' },
          { type: 'image_url', image_url: { url: 'https://cdn.example/secret.png' } },
        ],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_read',
            type: 'function',
            function: { name: 'Read', arguments: '{"file_path":"a.txt"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_read', content: [{ type: 'text', text: '' }] },
    ],
    tools: [
      {
        name: 'Read',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ],
  });
  assert.equal(JSON.stringify(body.messages).includes('https://'), false);
  assert.equal(body.messages[3].role, 'tool');
  assert.equal(body.messages[3].content, '');
  assert.equal(body.messages[3].tool_call_id, 'call_read');
  assert.equal(openclawCodingRejection(body), null);
  assert.match(openclawPrompt(body.messages), /name=client__Read/);
  const accepted = validateCodingTurnRequest({
    messages: [
      { role: 'developer', content: 'ok' },
      { role: 'function', name: 'Read', content: null },
    ],
  });
  assert.equal(accepted.messages[0].role, 'developer');
  assert.equal(accepted.messages[1].role, 'function');
  assert.throws(
    () => validateCodingTurnRequest({ messages: [{ role: 'critic', content: 'no' }] }),
    (err) => err.status === 400,
  );
});

const NULL_USAGE = { prompt_tokens: null, completion_tokens: null, total_tokens: null };
const RUN_ID = '11111111-1111-4111-8111-111111111111';

test('a gateway answer with usage gives the three integers on the completion', async () => {
  const usage = { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 };
  const stub = gatewayStub({
    choices: [
      {
        message: { role: 'assistant', content: 'wrote the columns' },
        finish_reason: 'stop',
      },
    ],
    usage: { ...usage, cost: 0.2 },
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const completion = await gateway.run(MESSAGES);
  assert.deepEqual(completion.usage, usage);
  assert.equal(JSON.stringify(completion).includes('cost'), false);
  assert.equal(completion.choices[0].message.content, 'wrote the columns');
});

test('no usage, a negative count, or a fraction gives nulls', () => {
  assert.deepEqual(codingTurnUsage({}), NULL_USAGE);
  assert.deepEqual(codingTurnUsage({ choices: [{ message: { content: 'done' } }] }), NULL_USAGE);
  assert.deepEqual(
    codingTurnUsage({ usage: { prompt_tokens: -1, completion_tokens: 1.5, total_tokens: 2.5 } }),
    NULL_USAGE,
  );
  assert.deepEqual(
    codingTurnUsage({ usage: { prompt_tokens: 5, completion_tokens: -1, total_tokens: 1.2 } }),
    { prompt_tokens: 5, completion_tokens: null, total_tokens: null },
  );
});

test('runners.codingTurn appends runner.coding-turn with the run id and the usage', async () => {
  const usage = { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 };
  const stub = gatewayStub({
    choices: [
      {
        message: { role: 'assistant', content: 'wrote the columns' },
        finish_reason: 'stop',
      },
    ],
    usage,
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const { runners, audit, rec, principal, pool } = await runningRunner(gateway);
  stampRunId(pool, rec.id, RUN_ID);
  const ok = await runners.codingTurn(rec.id, MESSAGES, principal);
  assert.deepEqual(ok.usage, usage);
  const audited = audit.events.find((event) => event.event === 'runner.coding-turn');
  assert.equal(audited.data.runId, RUN_ID);
  assert.deepEqual(audited.data.usage, usage);
  assert.equal(audited.data.agent, 'main');
  assert.deepEqual(audited.data.chain, [...CODING_SUBSCRIPTION_CHAIN]);
  assert.equal(typeof audited.data.ms, 'number');
  assert.ok(audited.data.ms >= 0);
  const dumped = JSON.stringify(audited);
  assert.equal(dumped.includes('wrote the columns'), false);
  assert.equal(dumped.includes(MESSAGES.messages[0].content), false);
  assert.equal(dumped.includes(GATEWAY_TOKEN), false);
  assert.equal(dumped.includes('authorization'), false);
});

test('a gateway 502 appends runner.coding-turn-failed with status 502 and the run id, and rethrows', async () => {
  const stub = gatewayStub({ error: { message: 'gateway down' } }, { status: 502 });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const { runners, audit, rec, principal, pool } = await runningRunner(gateway);
  stampRunId(pool, rec.id, RUN_ID);
  await assert.rejects(runners.codingTurn(rec.id, MESSAGES, principal), (err) => {
    return err.status === 502 && err.message.includes('gateway down');
  });
  const failed = audit.events.find((event) => event.event === 'runner.coding-turn-failed');
  assert.equal(failed.data.runId, RUN_ID);
  assert.equal(failed.data.status, 502);
  assert.equal(failed.data.agent, 'main');
  assert.equal(typeof failed.data.ms, 'number');
  assert.equal(
    audit.events.some((event) => event.event === 'runner.coding-turn'),
    false,
  );
  const dumped = JSON.stringify(failed);
  assert.equal(dumped.includes('gateway down'), false);
  assert.equal(dumped.includes(MESSAGES.messages[0].content), false);
  assert.equal(dumped.includes(GATEWAY_TOKEN), false);
  assert.equal(dumped.includes('authorization'), false);
});

test('a failed write of the runner.coding-turn event is not recorded as a failed turn', async () => {
  const usage = { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 };
  const stub = gatewayStub({
    choices: [
      {
        message: { role: 'assistant', content: 'wrote the columns' },
        finish_reason: 'stop',
      },
    ],
    usage,
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const { runners, audit, rec, principal, pool } = await runningRunner(gateway);
  stampRunId(pool, rec.id, RUN_ID);
  const append = audit.append.bind(audit);
  audit.append = async (event, ...rest) => {
    if (event.event === 'runner.coding-turn') throw new Error('audit write failed');
    return append(event, ...rest);
  };
  await assert.rejects(runners.codingTurn(rec.id, MESSAGES, principal), (err) => {
    return err.message === 'audit write failed';
  });
  assert.equal(
    audit.events.some((event) => event.event === 'runner.coding-turn-failed'),
    false,
  );
});

test('a spoke coding turn sends the runner bootstrap for that job and does not call the hub gateway', async () => {
  const gatewayCalls = [];
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: async () => {
      gatewayCalls.push('hub');
      throw new Error('hub gateway must not be called');
    },
  });
  const spokeCalls = [];
  const spokeCoding = {
    enabled: true,
    async run(slug, body, cred) {
      spokeCalls.push({ slug, cred, body });
      return {
        model: 'openai/gpt-5.6-terra',
        chain: ['openai/gpt-5.6-terra'],
        auth: 'gateway-oauth',
        apiCharge: false,
        choices: [{ message: { role: 'assistant', content: 'edited' } }],
      };
    },
  };
  const { runners, audit, rec, principal } = await runningRunner(gateway, {
    spokeCoding,
    modelAuth: { read: async () => subscriptionStatus() },
    // canary is not the hub, so the turn goes to the spoke sidecar.
    config: { hubSlug: 'hub' },
  });
  const boot = bootstrapToken(runners, rec.id);
  assert.match(boot, new RegExp(`^axr_${rec.id.slice(0, 8)}_`));
  const ok = await runners.codingTurn(rec.id, MESSAGES, principal, { token: boot });
  assert.equal(ok.auth, 'gateway-oauth');
  assert.equal(ok.apiCharge, false);
  assert.equal(gatewayCalls.length, 0);
  assert.equal(spokeCalls.length, 1);
  assert.equal(spokeCalls[0].slug, 'canary');
  assert.equal(spokeCalls[0].cred.token, boot);
  assert.equal(spokeCalls[0].cred.runnerId, rec.id);
  assert.equal(JSON.stringify(audit.events).includes(boot), false);
  assert.equal(JSON.stringify(spokeCalls[0].body).includes(boot), false);
  assert.equal(spokeCalls[0].cred.model, 'openai/gpt-5.6-terra');
  assert.deepEqual(spokeCalls[0].cred.chain, ['openai/gpt-5.6-terra']);
});

test('a spoke coding turn against a sidecar with no coding-turn route returns the coder fallback', async () => {
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: async () => {
      throw new Error('hub gateway must not be called');
    },
  });
  const spokeCoding = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'not found' }),
    }),
  });
  const { runners, rec, principal } = await runningRunner(gateway, {
    spokeCoding,
    modelAuth: { read: async () => subscriptionStatus() },
    config: { hubSlug: 'hub' },
  });
  const boot = bootstrapToken(runners, rec.id);
  await assert.rejects(
    runners.codingTurn(rec.id, MESSAGES, principal, { token: boot, litellmFallback: true }),
    (err) =>
      err.status === 409 && err.details?.fallback === 'litellm' && err.details?.model === 'coder',
  );
});

test('a claimed spoke job keeps its chain after the gateway sign-in changes', async () => {
  let mode = 'terra';
  const read = async () => {
    if (mode === 'grok') {
      return {
        agents: [
          {
            providers: [
              {
                provider: 'xai',
                state: 'ok',
                defaultModel: 'xai/grok-4.7',
                usage: { exhausted: false },
              },
            ],
          },
        ],
      };
    }
    return subscriptionStatus();
  };
  const spokeCalls = [];
  const spokeCoding = {
    enabled: true,
    async run(_slug, _body, cred) {
      spokeCalls.push(cred);
      return {
        model: cred.model,
        chain: cred.chain,
        auth: 'gateway-oauth',
        apiCharge: false,
        choices: [{ message: { role: 'assistant', content: 'edited' } }],
      };
    },
  };
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: async () => {
      throw new Error('hub gateway must not be called');
    },
  });
  const { runners, rec, principal } = await runningRunner(gateway, {
    spokeCoding,
    modelAuth: { read },
    config: { hubSlug: 'hub' },
  });
  mode = 'grok';
  const ok = await runners.codingTurn(rec.id, MESSAGES, principal, {
    token: bootstrapToken(runners, rec.id),
  });
  assert.equal(ok.model, 'openai/gpt-5.6-terra');
  assert.deepEqual(ok.chain, ['openai/gpt-5.6-terra']);
  assert.equal(spokeCalls.length, 1);
  assert.equal(spokeCalls[0].model, 'openai/gpt-5.6-terra');
  assert.deepEqual(spokeCalls[0].chain, ['openai/gpt-5.6-terra']);
});

test('a claimed subscription still completes after the sign-in is exhausted or unreadable', async () => {
  let mode = 'healthy';
  const read = async () => {
    if (mode === 'throw') throw new Error('model auth unread');
    if (mode === 'exhausted') {
      return {
        agents: [
          {
            providers: [
              {
                provider: 'openai',
                state: 'ok',
                defaultModel: 'openai/gpt-5.6-terra',
                usage: { exhausted: true },
              },
            ],
          },
        ],
      };
    }
    return subscriptionStatus();
  };
  const stub = gatewayStub({
    choices: [{ message: { role: 'assistant', content: 'edited' }, finish_reason: 'stop' }],
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const { runners, rec, principal } = await runningRunner(gateway, {
    modelAuth: { read },
    config: { hubSlug: 'canary' },
  });
  mode = 'exhausted';
  const exhausted = await runners.codingTurn(rec.id, MESSAGES, principal);
  assert.equal(exhausted.auth, 'gateway-oauth');
  assert.equal(exhausted.apiCharge, false);
  mode = 'throw';
  const unread = await runners.codingTurn(rec.id, MESSAGES, principal);
  assert.equal(unread.auth, 'gateway-oauth');
  assert.equal(stub.calls.length, 2);
});

test('a job claimed before billing was stored stays on LiteLLM and does not call the sidecar', async () => {
  let reads = 0;
  const spokeCalls = [];
  const gatewayCalls = [];
  const spokeCoding = {
    enabled: true,
    async run() {
      spokeCalls.push('spoke');
      throw new Error('sidecar must not be called');
    },
  };
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: async () => {
      gatewayCalls.push('hub');
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: 'edited on the gateway' },
                finish_reason: 'stop',
              },
            ],
          }),
      };
    },
  });
  const { runners, rec, principal, pool } = await runningRunner(gateway, {
    spokeCoding,
    modelAuth: {
      read: async () => {
        reads += 1;
        return subscriptionStatus();
      },
    },
    config: { hubSlug: 'hub' },
  });
  const readsAfterClaim = reads;
  const row = pool.tables.runners.find((item) => item.id === rec.id);
  row.task = { ...row.task };
  delete row.task.billing;
  const legacy = await runners.codingTurn(rec.id, MESSAGES, principal);
  assert.equal(legacy.choices[0].message.content, 'edited on the gateway');
  assert.equal(gatewayCalls.length, 1);
  assert.equal(spokeCalls.length, 0);
  assert.equal(reads, readsAfterClaim);
  for (const model of ['litellm/gpt-5.6-sol', 'coder', 'reviewer', 'max']) {
    row.task = {
      ...row.task,
      billing: { route: 'litellm', model, chain: [], auth: 'litellm-api' },
    };
    await assert.rejects(runners.codingTurn(rec.id, MESSAGES, principal), (err) => {
      return (
        err.status === 409 && err.details?.fallback === 'litellm' && err.details?.model === model
      );
    });
    await assert.rejects(
      runners.codingTurn(rec.id, MESSAGES, principal, { litellmFallback: true }),
      (err) => err.status === 409 && err.details?.model === model,
    );
  }
  assert.equal(gatewayCalls.length, 1);
  assert.equal(spokeCalls.length, 0);
});

test('an HTTP 409 from coding-turn is the LiteLLM fallback the runner parses', async () => {
  const model = 'litellm/gpt-5.6-sol';
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: async () => {
      throw new Error('gateway must not run a LiteLLM claim');
    },
  });
  const { runners, rec, pool } = await runningRunner(gateway, {
    modelAuth: { read: async () => subscriptionStatus() },
    config: { hubSlug: 'hub' },
  });
  const row = pool.tables.runners.find((item) => item.id === rec.id);
  row.task = {
    ...row.task,
    billing: { route: 'litellm', model, chain: [], auth: 'litellm-api' },
  };
  const token = bootstrapToken(runners, rec.id);
  const router = buildRouter({
    tenants: { mustExist: async () => ({}) },
    runners,
    audit: { append: async () => {} },
  });
  const authenticator = createAuthenticator({
    hubToken: 'h'.repeat(40),
    lookupTenantToken: async () => null,
    lookupRunnerToken: (hash) => runners.lookupBootstrap(hash),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  const port = await listen(server);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/runners/${rec.id}/coding-turn`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(MESSAGES),
    });
    const body = await res.json();
    assert.equal(res.status, 409);
    assert.equal(body.fallback, 'litellm');
    assert.equal(body.model, model);
    assert.equal(body.details, undefined);
    assert.equal(litellmFallbackModel(body), model);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('a hub coding turn keeps the gateway bearer and does not call the sidecar', async () => {
  const stub = gatewayStub({
    choices: [{ message: { role: 'assistant', content: 'edited' }, finish_reason: 'stop' }],
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });
  const spokeCalls = [];
  const spokeCoding = {
    enabled: true,
    async run() {
      spokeCalls.push('spoke');
      throw new Error('sidecar must not be called for a hub job');
    },
  };
  const { runners, rec, principal } = await runningRunner(gateway, {
    spokeCoding,
    modelAuth: { read: async () => subscriptionStatus() },
    config: { hubSlug: 'canary' },
  });
  const boot = bootstrapToken(runners, rec.id);
  await runners.codingTurn(rec.id, MESSAGES, principal, { token: boot });
  assert.equal(spokeCalls.length, 0);
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0].init.headers.authorization, `Bearer ${GATEWAY_TOKEN}`);
  assert.equal(JSON.stringify(stub.calls).includes(boot), false);
});

test('codingTurnUsage supports Anthropic input_tokens/output_tokens fallback and cache counts', () => {
  assert.deepEqual(
    codingTurnUsage({
      usage: {
        input_tokens: 210,
        output_tokens: 45,
        cache_read_input_tokens: 1200,
        cache_creation_input_tokens: 300,
      },
    }),
    {
      prompt_tokens: 210,
      completion_tokens: 45,
      total_tokens: 255,
      cache_read_input_tokens: 1200,
      cache_creation_input_tokens: 300,
    },
  );
});

test('runners accumulate coding-turn usage on complete, sweep, and cancel even when auditRecord is false', async () => {
  const stub = gatewayStub({
    choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      cache_read_input_tokens: 500,
    },
  });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: GATEWAY_TOKEN,
    fetchImpl: stub.fetchImpl,
  });

  // 1. Completed run without task.runId (auditRecord default false)
  const completedRig = await runningRunner(gateway);
  await completedRig.runners.codingTurn(completedRig.rec.id, MESSAGES, completedRig.principal);
  const done = await completedRig.runners.complete(
    completedRig.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: 'https://github.com/your-org/fleet-repo/pull/42',
        number: 42,
        branch: completedRig.rec.branch,
        sha: 'abcdef1',
      },
    }),
    completedRig.principal,
  );
  assert.deepEqual(done.result.usage, {
    requests: 1,
    failed: 0,
    promptTokens: 120,
    completionTokens: 30,
    totalTokens: 150,
    cacheReadTokens: 500,
    cost: 'unknown',
  });

  // 2. Cancelled run preserves coding-turn usage on result.usage
  const cancelledRig = await runningRunner(gateway);
  await cancelledRig.runners.codingTurn(cancelledRig.rec.id, MESSAGES, cancelledRig.principal);
  const cancelled = await cancelledRig.runners.cancel(
    cancelledRig.rec.id,
    { kind: 'hub' },
    { reason: 'stop' },
  );
  assert.deepEqual(cancelled.result.usage, {
    requests: 1,
    failed: 0,
    promptTokens: 120,
    completionTokens: 30,
    totalTokens: 150,
    cacheReadTokens: 500,
    cost: 'unknown',
  });

  // 3. Timed-out (swept) run without task.runId preserves coding-turn usage
  const sweptRig = await runningRunner(gateway);
  await sweptRig.runners.codingTurn(sweptRig.rec.id, MESSAGES, sweptRig.principal);
  sweptRig.pool.now = Date.now() + 1801 * 1000;
  assert.equal(await sweptRig.runners.sweep(), 1);
  const timed = await sweptRig.runners.get(sweptRig.rec.id);
  assert.deepEqual(timed.result.usage, {
    requests: 1,
    failed: 0,
    promptTokens: 120,
    completionTokens: 30,
    totalTokens: 150,
    cacheReadTokens: 500,
    cost: 'unknown',
  });
});
