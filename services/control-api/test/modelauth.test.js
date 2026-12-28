// Model probe (openai-subscription-model-probe-plan OP03): the `model-auth-probe` directive — typing, params
// validation, scrubbed results, lane routing and the existing hub-admin dispatch scope (MS01).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { Directives, validateDirectiveInput } from '../src/directives.js';
import {
  auditResult,
  isModelAuthType,
  laneOf,
  MODEL_AUTH_LANE,
  MODEL_AUTH_TYPES,
  opOf,
  providerOf,
  sanitizeModelAuthResult,
  validateModelAuthParams,
} from '../src/modelauth.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, FakeKube, FakePool } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const K8S = {
  namespacePrefix: 'spoke-',
  directivesConfigMap: 'axle-directives',
  directiveAnnotation: 'axle.dev/directive',
  modelAuthDirectiveAnnotation: 'axle.dev/model-auth-directive',
};
const EMAIL = 'owner@acme.example.test';
const LINK = 'https://auth.openai.com/codex/device';
const hub = { kind: 'hub' };
const sidecar = (slug = 'acme') => ({ kind: 'tenant', slug });
const probe = (over = {}) => ({
  type: 'model-auth-probe',
  reason: 'prove the subscription serves',
  ticket: 'MS-9',
  params: { provider: 'openai' },
  ...over,
});

function rig({ kube = new FakeKube() } = {}) {
  const pool = new FakePool();
  const audit = new FakeAudit();
  const tenants = {
    get: async (slug) => ({ slug, namespace: slug === 'hub' ? 'hub' : '' }),
    list: async () => [{ slug: 'acme' }, { slug: 'hub' }, { slug: 'other' }],
    mustExist: async (slug) => ({ slug }),
  };
  const directives = new Directives({
    pool,
    kube,
    audit,
    k8sConfig: K8S,
    timeoutSeconds: 900,
    tenants,
  });
  return { pool, audit, kube, directives, tenants };
}
const ann = (kube, key, ns = 'spoke-acme') => {
  const v = kube.configmaps[`${ns}/axle-directives`]?.metadata.annotations[key];
  return v ? JSON.parse(v) : null;
};
const noSecrets = (events) => {
  const text = JSON.stringify(events);
  assert.ok(!text.includes(EMAIL), 'no account email in audit');
  assert.ok(!text.includes(LINK), 'no URL in audit');
  assert.ok(!text.includes('sk-secret'), 'no token in audit');
};

// ---- typing ----

test('model-auth-probe is a model-auth lane type with a probe audit verb and provider subject', () => {
  assert.ok(MODEL_AUTH_TYPES.includes('model-auth-probe'));
  assert.ok(isModelAuthType('model-auth-probe'));
  assert.equal(laneOf('model-auth-probe'), MODEL_AUTH_LANE);
  assert.equal(opOf('model-auth-probe'), 'probe');
  assert.equal(providerOf({ type: 'model-auth-probe', params: { provider: 'openai' } }), 'openai');
});

// ---- params ----

test('model-auth-probe params: provider allowlist, optional bounded agentId, unknown keys dropped', () => {
  assert.deepEqual(validateModelAuthParams('model-auth-probe', { provider: 'openai', extra: 1 }), {
    provider: 'openai',
  });
  assert.deepEqual(
    validateModelAuthParams('model-auth-probe', { provider: 'openai', agentId: 'main' }),
    { provider: 'openai', agentId: 'main' },
  );
  assert.deepEqual(validateDirectiveInput(probe()).params, { provider: 'openai' });
  assert.deepEqual(
    validateDirectiveInput(probe({ params: { provider: 'openai', agentId: 'eng_1', junk: 'x' } }))
      .params,
    { provider: 'openai', agentId: 'eng_1' },
  );
  for (const provider of ['xai', 'anthropic', '', 'openai-codex', 'OpenAI', undefined, 7]) {
    assert.throws(
      () => validateModelAuthParams('model-auth-probe', { provider }),
      (e) => e.status === 400 && /params\.provider/.test(e.message),
      JSON.stringify(provider),
    );
  }
  assert.throws(
    () => validateModelAuthParams('model-auth-probe', {}),
    (e) => e.status === 400 && /params\.provider/.test(e.message),
  );
  for (const agentId of ['Main', '*', 'a'.repeat(65), 'no spaces', 7]) {
    assert.throws(
      () => validateModelAuthParams('model-auth-probe', { provider: 'openai', agentId }),
      (e) => e.status === 400 && /agentId/.test(e.message),
      JSON.stringify(agentId),
    );
  }
  // An absent or empty agentId means the default seat, like refresh.
  assert.deepEqual(
    validateModelAuthParams('model-auth-probe', { provider: 'openai', agentId: '' }),
    { provider: 'openai' },
  );
});

// ---- result scrub ----

test('model-auth-probe results keep only outcome, timestamp, latency and reason: email, URL, secrets and free text removed', () => {
  const served = sanitizeModelAuthResult({
    provider: 'openai',
    outcome: 'served',
    at: '2026-11-15T10:00:00Z',
    latencyMs: 812,
    accountEmail: EMAIL,
    verificationUrl: LINK,
    reply: 'ready',
    accessToken: 'sk-secret',
    refreshToken: 'sk-secret',
    status: 'ok',
    expiresAt: '2026-11-16T00:00:00Z',
    error: `served from ${LINK} for ${EMAIL}`,
  });
  assert.deepEqual(served, {
    provider: 'openai',
    outcome: 'served',
    at: '2026-11-15T10:00:00.000Z',
    latencyMs: 812,
  });
  assert.deepEqual(
    sanitizeModelAuthResult({
      provider: 'openai',
      outcome: 'served-on-fallback',
      at: 1794736800000,
      latencyMs: 3,
      reason: 'chain-tail',
    }),
    {
      provider: 'openai',
      outcome: 'served-on-fallback',
      at: '2026-11-15T10:00:00.000Z',
      latencyMs: 3,
      reason: 'chain-tail',
    },
  );
  assert.deepEqual(
    sanitizeModelAuthResult({
      provider: 'openai',
      outcome: 'failed:billing',
      at: '2026-11-15T10:05:00Z',
      latencyMs: 2401,
      reason: 'quota-window',
      code: 'billing',
    }),
    {
      provider: 'openai',
      outcome: 'failed:billing',
      at: '2026-11-15T10:05:00.000Z',
      latencyMs: 2401,
      reason: 'quota-window',
      code: 'billing',
    },
  );
  assert.deepEqual(
    sanitizeModelAuthResult({
      provider: 'openai',
      outcome: 'failed',
      cancelled: true,
      code: 'cancelled',
    }),
    {
      provider: 'openai',
      outcome: 'failed',
      cancelled: true,
      code: 'cancelled',
    },
  );
  // Malformed fields are dropped, never stored and never thrown.
  assert.deepEqual(
    sanitizeModelAuthResult({
      provider: 'openai',
      outcome: 'Served',
      at: 'not a date',
      latencyMs: -1,
      reason: 'with spaces',
      error: 'boom',
      accountEmail: EMAIL,
    }),
    { provider: 'openai' },
  );
  assert.deepEqual(
    sanitizeModelAuthResult({ provider: 'openai', outcome: 'failed:not a reason', latencyMs: 1.5 }),
    { provider: 'openai' },
  );
  assert.deepEqual(
    sanitizeModelAuthResult({ outcome: 'served', latencyMs: Number.MAX_SAFE_INTEGER + 1 }),
    { outcome: 'served' },
  );
  assert.deepEqual(sanitizeModelAuthResult('nope'), {});
  // The audit projection carries the outcome and latency only: no email, no URL, no free text.
  assert.deepEqual(
    auditResult({
      provider: 'openai',
      outcome: 'served',
      at: '2026-11-15T10:00:00Z',
      latencyMs: 812,
      accountEmail: EMAIL,
      error: `from ${LINK}`,
    }),
    {
      provider: 'openai',
      outcome: 'served',
      at: '2026-11-15T10:00:00.000Z',
      latencyMs: 812,
    },
  );
});

test('a login result without an outcome still keeps its account email (unchanged MS04b behaviour)', () => {
  assert.deepEqual(
    sanitizeModelAuthResult({
      provider: 'openai',
      status: 'ok',
      expiresAt: '2026-11-01T00:00:00Z',
      accountEmail: EMAIL,
      accessToken: 'sk-secret',
    }),
    {
      provider: 'openai',
      status: 'ok',
      expiresAt: '2026-11-01T00:00:00.000Z',
      accountEmail: EMAIL,
    },
  );
});

// ---- lane ----

test('lane: model-auth-probe rides the model-auth lane, queues behind an in-flight one, and its result is stored scrubbed', async () => {
  const { directives, kube, audit } = rig();
  const first = await directives.create('acme', validateDirectiveInput(probe()), hub);
  assert.equal(first.status, 'dispatched');
  assert.equal(first.lane, 'model-auth');
  const a = ann(kube, 'axle.dev/model-auth-directive');
  assert.equal(a.id, first.id);
  assert.equal(a.type, 'model-auth-probe');
  assert.deepEqual(a.params, { provider: 'openai' });
  assert.deepEqual(
    Object.keys(a).sort(),
    ['id', 'issuedAt', 'params', 'reason', 'requester', 'ticket', 'type'],
    'same JSON shape as the other lane directives',
  );
  const second = await directives.create(
    'acme',
    validateDirectiveInput(probe({ params: { provider: 'openai', agentId: 'eng_1' } })),
    hub,
  );
  assert.equal(second.status, 'queued', 'one model-auth directive at a time, probe included');
  // The sidecar posts the probe outcome; the stored result keeps only the scrubbed fields.
  await directives.complete(
    'acme',
    first.id,
    {
      status: 'done',
      result: {
        provider: 'openai',
        outcome: 'served',
        at: '2026-11-15T10:00:00Z',
        latencyMs: 812,
        accountEmail: EMAIL,
        verificationUrl: LINK,
        reply: 'ready',
        accessToken: 'sk-secret',
      },
    },
    sidecar(),
  );
  const done = await directives.get('acme', first.id);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.result, {
    provider: 'openai',
    outcome: 'served',
    at: '2026-11-15T10:00:00.000Z',
    latencyMs: 812,
  });
  assert.equal(
    ann(kube, 'axle.dev/model-auth-directive').id,
    second.id,
    'the queued probe is dispatched next',
  );
  const events = audit.events.map((e) => e.event);
  assert.ok(events.includes('model-auth.probe.requested'));
  assert.ok(events.includes('model-auth.probe.done'));
  const requested = audit.events.find((e) => e.event === 'model-auth.probe.requested');
  assert.equal(requested.subject, first.id);
  assert.equal(requested.data.provider, 'openai');
  noSecrets(audit.events);
});

// ---- dispatch scope (HTTP) ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-1');
const acmeKey = makeKey('RS256', 'acme-1');
const agentTok = mintHubAgentToken('reliability');
const acmeTok = mintTenantToken('acme');
const otherTok = mintTenantToken('other');

async function withServer(fn) {
  const r = rig();
  const router = buildRouter({
    tenants: r.tenants,
    directives: r.directives,
    audit: r.audit,
    telemetry: {},
    requests: {},
    tokens: {},
    breakglass: {},
  });
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const tokens = {
    [agentTok.hash]: {
      id: 'k1',
      slug: 'hub',
      kind: 'hub-agent',
      role: 'reliability',
      persona: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [acmeTok.hash]: { id: 'k2', slug: 'acme', kind: 'tenant' },
    [otherTok.hash]: { id: 'k3', slug: 'other', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => tokens[h] || null,
    oidc: verifier,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn({ call, ...r });
  } finally {
    server.close();
  }
}

test('HTTP: hub-admin human and the hub token dispatch model-auth-probe; hub agent, other-slug tenant and tenant-realm human 403', async () => {
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  await withServer(async ({ call, audit, kube }) => {
    const human = mint(hubKey, claims());
    const acmeHuman = mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' }));
    const res = await call(human, 'POST', '/api/tenants/acme/directives', probe());
    assert.equal(res.status, 201, 'hub-realm hub-admin (MS01 scope)');
    assert.equal(res.body.status, 'dispatched');
    assert.equal(res.body.lane, 'model-auth');
    assert.match(res.body.requester, /^human:casey@example.test/);
    assert.equal(
      (await call(HUB, 'POST', '/api/tenants/other/directives', probe())).status,
      201,
      'hub token (break-glass), any slug',
    );
    assert.equal(
      (await call(human, 'POST', '/api/tenants/hub/directives', probe())).status,
      201,
      'the hub spoke too',
    );
    for (const [tok, label] of [
      [agentTok.token, 'hub agent'],
      [otherTok.token, 'tenant other slug'],
      [acmeHuman, 'tenant-realm human'],
    ]) {
      assert.equal(
        (await call(tok, 'POST', '/api/tenants/acme/directives', probe())).status,
        403,
        label,
      );
    }
    // The spoke's own Pulse rides the same tenant-token path as the other model-auth types (MS04b).
    const pulse = await call(
      acmeTok.token,
      'POST',
      '/api/tenants/acme/directives',
      probe({
        params: { provider: 'openai', agentId: 'main' },
        actor: { email: 'it@acme.example.test' },
      }),
    );
    assert.equal(pulse.status, 201, 'own slug');
    assert.match(pulse.body.requester, /pulse: it@acme\.example\.test/);
    // Unknown provider and a bad agentId are 400 at the boundary. The catalog is a hub route
    // (humans are not on it); the type is listed there.
    assert.equal(
      (
        await call(
          human,
          'POST',
          '/api/tenants/acme/directives',
          probe({ params: { provider: 'anthropic' } }),
        )
      ).status,
      400,
    );
    assert.equal(
      (
        await call(
          human,
          'POST',
          '/api/tenants/acme/directives',
          probe({ params: { provider: 'openai', agentId: 'Main' } }),
        )
      ).status,
      400,
    );
    const types = await call(HUB, 'GET', '/api/directive-types');
    assert.equal(types.status, 200);
    assert.ok(types.body.types.includes('model-auth-probe'));
    // A hub admin reads the probe directive back like the other model-auth ones.
    const read = await call(human, 'GET', `/api/tenants/acme/directives/${res.body.id}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.type, 'model-auth-probe');
    noSecrets(audit.events);
  });
});
