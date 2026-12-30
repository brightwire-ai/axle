import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  codingBillingRoute,
  codingJobTopology,
  codingTransportReady,
  effectiveCodingHarness,
  inheritsCodingDefault,
  isGatewaySubscriptionRef,
  providersFromStatus,
  SpokeCodingTurn,
} from '../src/coding-route.js';

const sol = 'openai/gpt-5.6-sol';
const terra = 'openai/gpt-5.6-terra';
const grok = 'xai/grok-4.7';

test('a gateway subscription ref is not a LiteLLM name', () => {
  assert.equal(isGatewaySubscriptionRef(sol), true);
  assert.equal(isGatewaySubscriptionRef('litellm/gpt-5.6-sol'), false);
  assert.equal(isGatewaySubscriptionRef('coder'), false);
  assert.equal(inheritsCodingDefault('coder'), true);
  assert.equal(inheritsCodingDefault('litellm/gpt-5.6-sol'), false);
});

test('a healthy subscription bills the gateway, including after the default model changes', () => {
  const healthy = codingBillingRoute({
    harness: 'claude',
    transportReady: true,
    providers: [{ family: 'openai', state: 'ok', model: terra, supported: true }],
    order: ['xai', 'openai'],
  });
  assert.equal(healthy.route, 'subscription');
  assert.equal(healthy.auth, 'gateway-oauth');
  assert.equal(healthy.apiCharge, false);
  assert.equal(healthy.model, terra);
  assert.deepEqual(healthy.chain, [terra]);
  assert.equal(healthy.widened, false);
  assert.deepEqual(healthy.notices, []);

  const both = codingBillingRoute({
    harness: 'claude',
    transportReady: true,
    providers: [
      { family: 'xai', state: 'ok', model: grok, supported: true },
      { family: 'openai', state: 'expiring', model: sol, supported: true },
    ],
  });
  assert.deepEqual(both.chain, [grok, sol]);
  assert.equal(both.model, grok);
});

test('a matching API model name still bills the API', () => {
  const named = codingBillingRoute({
    configuredModel: 'litellm/gpt-5.6-sol',
    providers: [{ family: 'openai', state: 'ok', model: sol }],
  });
  assert.equal(named.route, 'litellm');
  assert.equal(named.auth, 'litellm-api');
  assert.equal(named.apiCharge, true);
  assert.equal(named.reason, 'api-model-name');
  assert.match(named.notices[0], /bills the API/);

  const reported = codingBillingRoute({
    harness: 'claude',
    providers: [{ family: 'openai', state: 'ok', model: 'litellm/gpt-5.6-sol', supported: true }],
  });
  assert.equal(reported.route, 'litellm');
  assert.equal(reported.reason, 'api-model-name');
  assert.equal(reported.widened, false);
});

test('exhausted, disconnected, and unsupported subscriptions keep the existing coder alias', () => {
  const exhausted = codingBillingRoute({
    harness: 'claude',
    providers: [
      { family: 'xai', state: 'ok', model: grok, exhausted: true, supported: true },
      { family: 'openai', state: 'cooldown', model: sol, supported: true },
    ],
  });
  assert.equal(exhausted.route, 'litellm');
  assert.equal(exhausted.model, 'coder');
  assert.equal(exhausted.reason, 'exhausted');
  assert.equal(exhausted.apiCharge, true);
  assert.equal(exhausted.widened, false);
  assert.match(exhausted.notices[0], /existing coder alias can incur API charges/);

  const skipped = codingBillingRoute({
    harness: 'claude',
    transportReady: true,
    providers: [
      { family: 'xai', state: 'cooldown', model: grok, exhausted: true, supported: true },
      { family: 'openai', state: 'ok', model: terra, supported: true },
    ],
  });
  assert.equal(skipped.route, 'subscription');
  assert.equal(skipped.model, terra, 'a healthy later subscription is not an API fallback');

  const disconnected = codingBillingRoute({
    harness: 'claude',
    providers: [{ family: 'openai', state: 'signin-required', model: sol, supported: true }],
  });
  assert.equal(disconnected.reason, 'disconnected');
  assert.equal(disconnected.model, 'coder');
  assert.match(disconnected.notices[0], /disconnected/);

  const missing = codingBillingRoute({ harness: 'claude', providers: [] });
  assert.equal(missing.reason, 'disconnected');

  const unsupported = codingBillingRoute({
    harness: 'claude',
    providers: [
      { family: 'openai', state: 'ok', model: 'anthropic/claude-sonnet', supported: false },
    ],
  });
  assert.equal(unsupported.reason, 'unsupported');
  assert.match(unsupported.notices[0], /cannot be used by the coding harness/);

  const harness = codingBillingRoute({
    harness: 'cursor',
    providers: [{ family: 'openai', state: 'ok', model: sol }],
  });
  assert.equal(harness.reason, 'unsupported');
  assert.equal(harness.model, 'coder');
});

test('an explicit gateway ref uses that model only when its family passes the provider gate', () => {
  const healthy = {
    family: 'openai',
    state: 'ok',
    model: terra,
    supported: true,
  };
  const named = codingBillingRoute({
    configuredModel: sol,
    harness: 'claude',
    transportReady: true,
    providers: [healthy],
  });
  assert.equal(named.route, 'subscription');
  assert.equal(named.model, sol);
  assert.equal(named.reason, 'explicit-model');
  assert.equal(named.apiCharge, false);

  const exhausted = codingBillingRoute({
    configuredModel: sol,
    harness: 'claude',
    transportReady: true,
    providers: [{ ...healthy, exhausted: true }],
  });
  assert.equal(exhausted.route, 'litellm');
  assert.equal(exhausted.model, 'coder');
  assert.equal(exhausted.reason, 'exhausted');

  const signedOut = codingBillingRoute({
    configuredModel: 'xai/grok-4.7',
    harness: 'claude',
    transportReady: true,
    providers: [healthy],
  });
  assert.equal(signedOut.model, 'coder');
  assert.equal(signedOut.reason, 'disconnected');

  const unserved = codingBillingRoute({
    configuredModel: sol,
    harness: 'claude',
    transportReady: true,
    providers: [{ ...healthy, supported: false }],
  });
  assert.equal(unserved.model, 'coder');
  assert.equal(unserved.reason, 'unsupported');

  const offline = codingBillingRoute({
    configuredModel: sol,
    harness: 'claude',
    transportReady: false,
    providers: [healthy],
  });
  assert.equal(offline.model, 'coder');
  assert.equal(offline.reason, 'disconnected');
});

test('an explicit LiteLLM runner model stays on the API even when a subscription is healthy', () => {
  const route = codingBillingRoute({
    configuredModel: 'litellm/gpt-5.6-sol',
    harness: 'claude',
    transportReady: true,
    providers: [{ family: 'openai', state: 'ok', model: terra }],
  });
  assert.equal(route.route, 'litellm');
  assert.equal(route.model, 'litellm/gpt-5.6-sol');
  assert.equal(route.reason, 'api-model-name');
  assert.equal(route.apiCharge, true);
});

test('an unset engine whose coder command is claude can use the subscription', () => {
  assert.equal(
    effectiveCodingHarness({ harness: '', coderCommand: 'claude -p --max-turns 10' }),
    'claude',
  );
  const route = codingBillingRoute({
    configuredModel: 'coder',
    harness: effectiveCodingHarness({ coderCommand: 'claude -p --max-turns 10' }),
    transportReady: true,
    providers: [{ family: 'openai', state: 'ok', model: terra, supported: true }],
  });
  assert.equal(route.route, 'subscription');
  assert.equal(route.model, terra);
});

test('a missing hub slug is not a hub and the transport stays closed', () => {
  assert.equal(codingJobTopology({ slug: 'spoke-a' }), '');
  assert.equal(codingJobTopology({ hubSlug: 'hub', slug: 'spoke-a' }), 'spoke');
  assert.equal(codingJobTopology({ hubSlug: 'hub', slug: 'hub' }), 'hub');
  assert.equal(
    codingTransportReady({
      slug: 'spoke-a',
      spokeCoding: { enabled: true },
      codingGateway: { enabled: true },
    }),
    false,
  );
  assert.equal(
    codingTransportReady({
      hubSlug: 'hub',
      slug: 'spoke-a',
      spokeCoding: { enabled: true },
      codingGateway: { enabled: false },
    }),
    true,
  );
  assert.equal(
    codingTransportReady({
      hubSlug: 'hub',
      slug: 'hub',
      spokeCoding: { enabled: true },
      codingGateway: { enabled: false },
    }),
    false,
  );
});

test('a missing coding transport stays on the coder alias', () => {
  const route = codingBillingRoute({
    harness: 'claude',
    providers: [{ family: 'openai', state: 'ok', model: terra, supported: true }],
  });
  assert.equal(route.route, 'litellm');
  assert.equal(route.model, 'coder');
  assert.equal(route.reason, 'disconnected');
  assert.match(route.notices[0], /not configured/);
});

test('a missing harness stays on the coder alias', () => {
  const route = codingBillingRoute({
    providers: [{ family: 'openai', state: 'ok', model: terra }],
  });
  assert.equal(route.route, 'litellm');
  assert.equal(route.model, 'coder');
  assert.equal(route.reason, 'unsupported');
});

test('review and max stay on LiteLLM and do not widen the model list', () => {
  const max = codingBillingRoute({
    modelTier: 'max',
    providers: [{ family: 'openai', state: 'ok', model: sol }],
  });
  assert.equal(max.route, 'litellm');
  assert.equal(max.model, 'max');
  assert.equal(max.reason, 'explicit-tier');
  assert.deepEqual(max.notices, []);
  assert.equal(max.widened, false);
  const review = codingBillingRoute({ modelTier: 'review' });
  assert.equal(review.model, 'reviewer');
});

const served = [{ family: 'openai' }, { family: 'xai' }];

test('providersFromStatus treats status as the provider condition when state is absent', () => {
  const providers = providersFromStatus({
    capabilities: served,
    agents: [
      {
        providers: [{ provider: 'openai', status: 'ok', defaultModel: terra }],
      },
    ],
  });
  assert.equal(providers[0].state, 'ok');
  assert.equal(providers[0].exhausted, false);
  const route = codingBillingRoute({ providers, harness: 'claude', transportReady: true });
  assert.equal(route.route, 'subscription');
  assert.equal(route.model, terra);
  const cooling = providersFromStatus({
    capabilities: served,
    agents: [{ providers: [{ provider: 'xai', status: 'cooldown', defaultModel: grok }] }],
  });
  assert.equal(cooling[0].state, 'cooldown');
  assert.equal(cooling[0].exhausted, true);
});

test('a provider the gateway did not report is unsupported, and an unknown list is too', () => {
  const missing = providersFromStatus({
    agents: [
      {
        providers: [{ provider: 'openai', status: 'ok', defaultModel: terra }],
      },
    ],
  });
  assert.equal(missing[0].supported, false);
  assert.equal(missing[0].capabilitiesReported, false);
  const other = providersFromStatus({
    capabilities: [{ family: 'xai' }],
    agents: [
      {
        providers: [{ provider: 'openai', status: 'ok', defaultModel: terra }],
      },
    ],
  });
  assert.equal(other[0].supported, false);
  assert.equal(other[0].capabilitiesReported, true);
  const route = codingBillingRoute({ providers: other, harness: 'claude', transportReady: true });
  assert.equal(route.route, 'litellm');
  assert.equal(route.model, 'coder');
  assert.equal(route.reason, 'unsupported');
  assert.match(route.notices[0], /cannot be used by the coding harness/);
});

test('a status with no capability list is capabilities-missing, not unsupported, and still bills coder', () => {
  const agents = [
    {
      providers: [
        { provider: 'xai', status: 'ok', defaultModel: grok },
        { provider: 'openai', status: 'ok', defaultModel: terra },
      ],
    },
  ];
  for (const status of [{ agents }, { agents, capabilities: null }]) {
    const providers = providersFromStatus(status);
    assert.equal(
      providers.every((p) => p.supported === false && p.capabilitiesReported === false),
      true,
    );
    const route = codingBillingRoute({ providers, harness: 'openclaw', transportReady: true });
    assert.equal(route.route, 'litellm');
    assert.equal(route.model, 'coder');
    assert.equal(route.apiCharge, true);
    assert.deepEqual(route.chain, []);
    assert.equal(route.reason, 'capabilities-missing');
    assert.equal(route.notices.length, 1);
    assert.match(route.notices[0], /sidecar did not report its capabilities/);
    assert.match(route.notices[0], /can incur API charges/);
    const explicit = codingBillingRoute({
      configuredModel: sol,
      providers,
      harness: 'openclaw',
      transportReady: true,
    });
    assert.equal(explicit.route, 'litellm');
    assert.equal(explicit.model, 'coder');
    assert.equal(explicit.reason, 'capabilities-missing');
  }

  // A reported empty list is a report: the family is not served.
  const empty = providersFromStatus({ agents, capabilities: [] });
  assert.equal(empty[0].capabilitiesReported, true);
  assert.equal(
    codingBillingRoute({ providers: empty, harness: 'openclaw', transportReady: true }).reason,
    'unsupported',
  );
  // A provider row built without the field keeps the old reason.
  assert.equal(
    codingBillingRoute({
      providers: [{ family: 'openai', state: 'ok', model: terra, supported: false }],
      harness: 'openclaw',
      transportReady: true,
    }).reason,
    'unsupported',
  );
});

test('mixed fallback reasons: api name, then exhausted, then capabilities-missing, then unsupported, then disconnected', () => {
  const row = {
    apiName: { state: 'ok', model: 'litellm/gpt-5.6-sol', supported: true },
    exhausted: { state: 'cooldown', model: grok, supported: true },
    missing: { state: 'ok', model: grok, supported: false, capabilitiesReported: false },
    unsupported: { state: 'ok', model: grok, supported: false, capabilitiesReported: true },
    disconnected: { state: 'signin-required', model: grok, supported: true },
  };
  const reasonOf = (xai, openai) =>
    codingBillingRoute({
      providers: [
        { ...xai, family: 'xai' },
        { ...openai, family: 'openai', model: openai.model.replace(/^xai\/.*/, sol) },
      ],
      harness: 'openclaw',
      transportReady: true,
    }).reason;
  assert.equal(reasonOf(row.missing, row.apiName), 'api-model-name');
  assert.equal(reasonOf(row.missing, row.exhausted), 'exhausted');
  assert.equal(reasonOf(row.exhausted, row.missing), 'exhausted');
  assert.equal(reasonOf(row.missing, row.unsupported), 'capabilities-missing');
  assert.equal(reasonOf(row.unsupported, row.missing), 'capabilities-missing');
  assert.equal(reasonOf(row.missing, row.disconnected), 'capabilities-missing');
  assert.equal(reasonOf(row.unsupported, row.disconnected), 'unsupported');
  // One healthy served family still wins over a gap on the other.
  const healthy = codingBillingRoute({
    providers: [
      { ...row.missing, family: 'xai' },
      { family: 'openai', state: 'ok', model: terra, supported: true },
    ],
    harness: 'openclaw',
    transportReady: true,
  });
  assert.equal(healthy.route, 'subscription');
  assert.equal(healthy.model, terra);
});

test('a coding role override leads a healthy family and clearing it restores the chain', () => {
  const providers = [
    { family: 'xai', state: 'ok', model: grok, supported: true },
    { family: 'openai', state: 'ok', model: sol, supported: true },
  ];
  const pinned = codingBillingRoute({
    providers,
    codingModel: terra,
    harness: 'claude',
    transportReady: true,
  });
  assert.equal(pinned.route, 'subscription');
  assert.equal(pinned.model, terra);
  assert.deepEqual(pinned.chain, [terra, grok]);
  assert.equal(pinned.apiCharge, false);
  const cleared = codingBillingRoute({
    providers,
    codingModel: null,
    harness: 'claude',
    transportReady: true,
  });
  assert.equal(cleared.model, grok);
  assert.deepEqual(cleared.chain, [grok, sol]);
  const down = codingBillingRoute({
    providers: [
      { family: 'xai', state: 'ok', model: grok, supported: true },
      { family: 'openai', state: 'signin-required', model: sol, supported: true },
    ],
    codingModel: terra,
    harness: 'claude',
    transportReady: true,
  });
  assert.equal(down.model, grok, 'an unusable override does not replace a healthy subscription');
  assert.equal(down.apiCharge, false);
});

test('providersFromStatus reads the reported subscription default', () => {
  const providers = providersFromStatus({
    capabilities: served,
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai-codex',
            state: 'ok',
            defaultModel: terra,
            usage: { exhausted: false },
          },
          { provider: 'xai', state: 'cooldown', defaultModel: grok, usage: { exhausted: true } },
        ],
      },
    ],
  });
  const route = codingBillingRoute({ providers, harness: 'claude', transportReady: true });
  assert.equal(route.model, terra);
  assert.equal(route.apiCharge, false);
});

const JOB = '11111111-1111-4111-8111-111111111111';
const BOOT = `axr_${JOB.slice(0, 8)}_${'a'.repeat(43)}`;

test('a spoke coding turn posts the runner bootstrap and refuses a non-subscription answer', async () => {
  const calls = [];
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc.cluster.local:9090',
    namespaceOf: async () => 'spoke-spoke-a',
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: terra,
            chain: [terra, grok],
            auth: 'gateway-oauth',
            apiCharge: false,
            billing: 'subscription',
            choices: [{ message: { role: 'assistant', content: 'ok' } }],
          }),
      };
    },
  });
  const out = await client.run(
    'spoke-a',
    { model: 'openclaw/coder', messages: [] },
    { token: BOOT, runnerId: JOB, model: terra, chain: [terra, grok] },
  );
  assert.equal(out.model, terra);
  assert.equal(out.auth, 'gateway-oauth');
  assert.equal(calls[0].url, 'http://gateway.spoke-spoke-a.svc.cluster.local:9090/coding-turn');
  assert.equal(calls[0].headers.authorization, `Bearer ${BOOT}`);
  assert.equal(calls[0].headers['x-axle-tenant'], 'spoke-a');
  assert.equal(calls[0].headers['x-axle-runner'], JOB);
  assert.equal(calls[0].headers['x-axle-model'], terra);
  assert.equal(calls[0].headers['x-axle-chain'], `${terra},${grok}`);
  assert.equal(JSON.stringify(calls[0].body).includes('litellm/'), false);

  const billed = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ model: 'litellm/gpt-5.6-sol', auth: 'litellm-api', apiCharge: true }),
    }),
  });
  await assert.rejects(
    () => billed.run('spoke-a', {}, { token: BOOT, runnerId: JOB }),
    /did not use the subscription/,
  );
});

test('a spoke coding turn refuses a chain or billing field that is not the claim', async () => {
  const claimed = { token: BOOT, runnerId: JOB, model: terra, chain: [terra, grok] };
  const answer = (patch) =>
    new SpokeCodingTurn({
      sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: terra,
            chain: [terra, grok],
            auth: 'gateway-oauth',
            billing: 'subscription',
            apiCharge: false,
            ...patch,
          }),
      }),
    });
  for (const patch of [
    { model: grok },
    { chain: [terra] },
    { chain: [grok, terra] },
    { chain: [terra, grok, 'openai/gpt-5.6-luna'] },
    { auth: 'litellm-api' },
    { billing: 'api' },
    { billing: undefined },
    { apiCharge: undefined },
    { apiCharge: true },
  ]) {
    await assert.rejects(
      () => answer(patch).run('spoke-a', {}, claimed),
      (err) => err.status === 502 && /did not use the subscription/.test(err.message),
      JSON.stringify(patch),
    );
  }
});

test('a spoke coding turn does not call the sidecar without the runner credential', async () => {
  let called = false;
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => {
      called = true;
      throw new Error('should not be called');
    },
  });
  await assert.rejects(
    () => client.run('spoke-a', {}),
    (err) => err.status === 401,
  );
  await assert.rejects(
    () => client.run('spoke-a', {}, { token: BOOT }),
    (err) => err.status === 401,
  );
  assert.equal(called, false);
});

test('an older sidecar without codingTurn support is not a ready transport', async () => {
  const calls = [];
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    namespaceOf: async () => 'spoke-spoke-a',
    fetchImpl: async (url) => {
      calls.push(String(url));
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ slug: 'spoke-a', profile: 'spoke' }),
      };
    },
  });
  assert.equal(await client.supports('spoke-a'), false);
  assert.equal(await client.supports('spoke-a'), false);
  assert.equal(calls.length, 1, 'the capability answer is cached per spoke');
  assert.equal(calls[0], 'http://gateway.spoke-spoke-a.svc:9090/status');

  const current = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ slug: 'spoke-a', codingTurn: true }),
    }),
  });
  assert.equal(await current.supports('spoke-a'), true);

  const unknown = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  assert.equal(await unknown.supports('spoke-a'), false);
});

test('a spoke coding turn that hits 404 or a dropped connection falls back to coder', async () => {
  const missing = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ error: 'not found' }),
    }),
  });
  await assert.rejects(
    () => missing.run('spoke-a', {}, { token: BOOT, runnerId: JOB, model: terra, chain: [terra] }),
    (err) =>
      err.status === 409 && err.details?.fallback === 'litellm' && err.details?.model === 'coder',
  );

  const dropped = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  await assert.rejects(
    () => dropped.run('spoke-a', {}, { token: BOOT, runnerId: JOB, model: terra, chain: [terra] }),
    (err) =>
      err.status === 409 && err.details?.fallback === 'litellm' && err.details?.model === 'coder',
  );
});

test('a spoke coding turn keeps a sidecar 401 or 403', async () => {
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: 'coding turn is not this job' }),
    }),
  });
  await assert.rejects(
    () => client.run('spoke-a', {}, { token: BOOT, runnerId: JOB }),
    (err) => err.status === 403 && err.message === 'coding turn is not this job',
  );
});

test('a spoke coding turn keeps a sidecar 400 admission refusal and its reason', async () => {
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: 'coding turn does not accept or return a credential',
          reason: 'request_key',
          path: 'messages[0].api_key',
        }),
    }),
  });
  await assert.rejects(
    () =>
      client.run(
        'spoke-a',
        { messages: [{ role: 'user', content: 'acme' }] },
        { token: BOOT, runnerId: JOB, model: terra, chain: [terra] },
      ),
    (err) =>
      err.status === 400 &&
      /reason: request_key/.test(err.message) &&
      /messages\[0\]\.api_key/.test(err.message) &&
      err.status !== 409 &&
      err.details?.fallback !== 'litellm',
  );
});

test('a spoke coding turn drops a sidecar 400 path that is not a safe JSON path', async () => {
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: 'coding turn does not accept or return a credential',
          reason: 'request_key',
          path: 'messages[0].api key"',
        }),
    }),
  });
  await assert.rejects(
    () => client.run('spoke-a', {}, { token: BOOT, runnerId: JOB, model: terra, chain: [terra] }),
    (err) =>
      err.status === 400 &&
      /reason: request_key/.test(err.message) &&
      !err.message.includes('messages[0].api key') &&
      !err.message.includes('"') &&
      err.details?.fallback !== 'litellm',
  );
});

test('a spoke coding turn credential refusal does not fall back to LiteLLM', async () => {
  const client = new SpokeCodingTurn({
    sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    fetchImpl: async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          error: 'coding turn does not accept or return a credential',
          reason: 'configured_token',
        }),
    }),
  });
  await assert.rejects(
    () => client.run('spoke-a', {}, { token: BOOT, runnerId: JOB, model: terra, chain: [terra] }),
    (err) =>
      err.status === 400 &&
      /reason: configured_token/.test(err.message) &&
      err.status !== 409 &&
      err.details?.fallback !== 'litellm' &&
      err.details?.model !== 'coder',
  );
});
