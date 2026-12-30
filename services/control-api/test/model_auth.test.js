// Model sign-ins (MS01): the model-auth directive lane, sign-in progress, the status store and who may reach them.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { codingBillingRoute, providersFromStatus, SpokeCodingTurn } from '../src/coding-route.js';
import { GatewayCodingTurn } from '../src/coding-turn.js';
import { Directives, validateDirectiveInput } from '../src/directives.js';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import {
  assertDefaultModelTarget,
  assertEgressOnlyDiff,
  assertOneKeyDiff,
  deriveState,
  ensureSubscriptionEgress,
  MODEL_AUTH_TIMEOUT_SECONDS,
  ModelAuthStatus,
  parseVerificationHosts,
  pickerFor,
  runtimeRoleModels,
  STALE_AFTER_MS,
  sanitizeModelAuthResult,
  seatSummary,
  setSubscriptionModel,
  subscriptionEgressHosts,
  subscriptionSeatEffect,
  validateModelAuthParams,
  validateProgressInput,
  validateStatusInput,
} from '../src/modelauth.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, FakeKube, FakePool, FakeSiteGitHub } from './fakes.js';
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
const CODE = 'WXYZ-1234';
const EMAIL = 'owner@acme.example.test';
const URL_OK = 'https://auth.openai.com/codex/device';
const hub = { kind: 'hub' };
const sidecar = (slug = 'acme') => ({ kind: 'tenant', slug });
const login = (over = {}) => ({
  type: 'model-auth-login',
  reason: 'sign in codex',
  ticket: 'MS-1',
  params: { agentId: 'main', authChoice: 'openai/openai-device-code' },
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
  const status = new ModelAuthStatus({ pool, audit, directives, tenants });
  return { pool, audit, kube, directives, status, tenants };
}
const ann = (kube, key, ns = 'spoke-acme') => {
  const v = kube.configmaps[`${ns}/axle-directives`]?.metadata.annotations[key];
  return v ? JSON.parse(v) : null;
};
const noSecrets = (events) => {
  const text = JSON.stringify(events);
  assert.ok(!text.includes(CODE), 'no device code in audit');
  assert.ok(!text.includes(EMAIL), 'no email in audit');
  assert.ok(!text.includes('sk-secret'), 'no token in audit');
};

// ---- validation ----

test('model-auth params: agentId shape, authChoice and provider allowlists, refresh agentId optional', () => {
  assert.deepEqual(
    validateModelAuthParams('model-auth-login', {
      agentId: 'main',
      authChoice: 'xai/xai-oauth',
      extra: 1,
    }),
    { agentId: 'main', authChoice: 'xai/xai-oauth' },
  );
  assert.throws(
    () =>
      validateModelAuthParams('model-auth-login', { agentId: 'Main', authChoice: 'xai/xai-oauth' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () =>
      validateModelAuthParams('model-auth-login', {
        agentId: 'main',
        authChoice: 'openai/api-key',
      }),
    (e) => e.status === 400 && /authChoice/.test(e.message),
  );
  assert.throws(
    () => validateModelAuthParams('model-auth-login', { authChoice: 'xai/xai-oauth' }),
    (e) => e.status === 400 && /agentId/.test(e.message),
  );
  assert.deepEqual(
    validateModelAuthParams('model-auth-logout', { agentId: 'eng_1', provider: 'openai' }),
    { agentId: 'eng_1', provider: 'openai' },
  );
  assert.throws(
    () => validateModelAuthParams('model-auth-logout', { agentId: 'main', provider: 'anthropic' }),
    (e) => e.status === 400,
  );
  assert.deepEqual(
    validateModelAuthParams('model-auth-logout', {
      agentId: '*',
      provider: 'openai',
      extra: 1,
      profileIds: ['openai:casey@brightwire.example', 'openai-codex:admin@brightwire.example'],
    }),
    {
      agentId: '*',
      provider: 'openai',
      profileIds: ['openai:casey@brightwire.example', 'openai-codex:admin@brightwire.example'],
    },
  );
  assert.deepEqual(
    validateModelAuthParams('model-auth-logout', {
      agentId: 'main',
      provider: 'xai',
      profileIds: ['xai-oauth:ada@example.com'],
    }),
    { agentId: 'main', provider: 'xai', profileIds: ['xai-oauth:ada@example.com'] },
  );
  for (const profileIds of [
    [],
    ['xai:ada@example.com'],
    ['openai:ada@example.com', 'openai:ada@example.com'],
    ['openai:'],
    'nope',
    ['OpenAI:ada@example.com'],
  ]) {
    assert.throws(
      () =>
        validateModelAuthParams('model-auth-logout', {
          agentId: 'main',
          provider: 'openai',
          profileIds,
        }),
      (e) => e.status === 400 && /profileIds/.test(e.message),
      JSON.stringify(profileIds),
    );
  }
  assert.throws(
    () =>
      validateModelAuthParams('model-auth-login', { agentId: '*', authChoice: 'xai/xai-oauth' }),
    (e) => e.status === 400 && /agentId/.test(e.message),
  );
  assert.deepEqual(
    validateDirectiveInput({
      type: 'model-auth-logout',
      reason: 'remove one profile',
      params: {
        agentId: '*',
        provider: 'openai',
        profileIds: ['openai:casey@brightwire.example'],
        extra: 1,
      },
    }).params,
    { agentId: '*', provider: 'openai', profileIds: ['openai:casey@brightwire.example'] },
  );
  assert.ok(
    !/brightwire\.example/.test(
      (() => {
        try {
          validateModelAuthParams('model-auth-logout', {
            agentId: 'main',
            provider: 'openai',
            profileIds: ['xai:casey@brightwire.example'],
          });
          return '';
        } catch (e) {
          return e.message;
        }
      })(),
    ),
    'validation errors do not echo the profile id',
  );
  assert.deepEqual(validateModelAuthParams('model-auth-refresh', {}), {});
  assert.deepEqual(validateModelAuthParams('model-auth-refresh', { agentId: 'main' }), {
    agentId: 'main',
  });
  assert.throws(
    () => validateModelAuthParams('model-auth-refresh', { agentId: 'a'.repeat(65) }),
    (e) => e.status === 400,
  );
  assert.deepEqual(
    validateModelAuthParams('model-auth-clear-cooldown', {
      agentId: 'main',
      profileId: 'xai:admin@brightwire.example',
      extra: 1,
    }),
    { agentId: 'main', profileId: 'xai:admin@brightwire.example' },
  );
  assert.deepEqual(
    validateModelAuthParams('model-auth-clear-cooldown', {
      agentId: 'main',
      profileId: 'openai-codex:ada@example.com',
    }),
    { agentId: 'main', profileId: 'openai-codex:ada@example.com' },
  );
  assert.throws(
    () =>
      validateModelAuthParams('model-auth-clear-cooldown', { profileId: 'xai:ada@example.com' }),
    (e) => e.status === 400 && /agentId/.test(e.message),
  );
  for (const profileId of [
    '',
    'nope',
    'openai:',
    'anthropic:ada@example.com',
    'xai:ada@example.com ',
  ]) {
    assert.throws(
      () => validateModelAuthParams('model-auth-clear-cooldown', { agentId: 'main', profileId }),
      (e) => e.status === 400 && /profileId/.test(e.message) && !/brightwire|ada@/.test(e.message),
      JSON.stringify(profileId),
    );
  }
  // Through the generic validator: reason and ticket rules as today.
  assert.throws(
    () => validateDirectiveInput({ ...login(), reason: 'no' }),
    (e) => e.status === 400 && /reason/.test(e.message),
  );
  assert.deepEqual(validateDirectiveInput(login()).params, {
    agentId: 'main',
    authChoice: 'openai/openai-device-code',
  });
});

test('progress validation: stages, https verification link on allowed hosts, code shape, 4 KB cap', () => {
  assert.deepEqual(
    validateProgressInput({
      progress: {
        stage: 'device-code',
        verificationUrl: URL_OK,
        userCode: CODE,
        expiresAt: '2026-10-08T12:00:00Z',
        message: 'enter the code',
        junk: 1,
      },
    }),
    {
      stage: 'device-code',
      verificationUrl: URL_OK,
      userCode: CODE,
      expiresAt: '2026-10-08T12:00:00.000Z',
      message: 'enter the code',
    },
  );
  assert.deepEqual(validateProgressInput({ progress: { stage: 'waiting' } }), { stage: 'waiting' });
  assert.ok(
    validateProgressInput({
      progress: { stage: 'device-code', verificationUrl: 'https://accounts.x.ai/device' },
    }).verificationUrl,
  );
  for (const bad of [
    { progress: { stage: 'done' } },
    { progress: 'x' },
    {},
    { progress: { stage: 'device-code', verificationUrl: 'http://auth.openai.com/device' } },
    { progress: { stage: 'device-code', verificationUrl: 'https://evil.example/device' } },
    {
      progress: {
        stage: 'device-code',
        verificationUrl: 'https://auth.openai.com.evil.example/device',
      },
    },
    {
      progress: { stage: 'device-code', verificationUrl: 'https://user:pw@auth.openai.com/device' },
    },
    { progress: { stage: 'device-code', userCode: 'has space' } },
    { progress: { stage: 'device-code', expiresAt: 'soon' } },
  ])
    assert.throws(
      () => validateProgressInput(bad),
      (e) => e.status === 400,
      JSON.stringify(bad),
    );
  assert.throws(
    () =>
      validateProgressInput({
        progress: { stage: 'waiting', message: 'x'.repeat(400) },
        pad: 'y'.repeat(4096),
      }),
    (e) => e.status === 413,
  );
  assert.deepEqual(parseVerificationHosts(''), [
    'openai.com',
    'chatgpt.com',
    'x.ai',
    'cursor.com',
    'claude.ai',
    'claude.com',
    'anthropic.com',
    'accounts.google.com',
  ]);
  assert.deepEqual(parseVerificationHosts('auth.openai.com'), ['auth.openai.com']);
  assert.throws(() => parseVerificationHosts('not a host'));
});

test('status validation: 32 KB cap, unknown keys dropped, ms health timestamps become ISO', () => {
  const now = Date.parse('2026-10-08T12:00:00Z');
  const out = validateStatusInput(
    {
      reportedAt: '2026-10-08T11:59:00Z',
      token: 'sk-secret',
      agents: [
        {
          agentId: 'main',
          chain: ['openai-codex/gpt-5.5', 'litellm/default'],
          secret: 'sk-secret',
          providers: [
            {
              provider: 'openai',
              status: 'ok',
              accessToken: 'sk-secret',
              accountEmail: EMAIL,
              health: { cooldownUntil: now + 60_000, disabledReason: 'rate_limit', raw: 'x' },
              usage: {
                plan: 'pro',
                windows: [{ label: '5h', usedPercent: 40 }],
                billing: { card: '4242' },
              },
            },
          ],
        },
      ],
    },
    { nowMs: now },
  );
  assert.ok(!JSON.stringify(out).includes('sk-secret'));
  assert.ok(!JSON.stringify(out).includes('4242'));
  assert.equal(
    out.agents[0].providers[0].health.cooldownUntil,
    new Date(now + 60_000).toISOString(),
  );
  assert.equal(out.agents[0].providers[0].accountEmail, EMAIL);
  assert.deepEqual(out.agents[0].providers[0].usage, {
    plan: 'pro',
    windows: [{ label: '5h', usedPercent: 40 }],
  });
  assert.throws(
    () =>
      validateStatusInput(
        { reportedAt: '2026-10-08T11:59:00Z', agents: [], pad: 'x'.repeat(33 * 1024) },
        { nowMs: now },
      ),
    (e) => e.status === 413,
  );
  assert.throws(
    () => validateStatusInput({ agents: [] }, { nowMs: now }),
    (e) => e.status === 400 && /reportedAt/.test(e.message),
  );
  assert.throws(
    () => validateStatusInput({ reportedAt: '2026-10-08T13:00:00Z', agents: [] }, { nowMs: now }),
    (e) => e.status === 400 && /future/.test(e.message),
  );
  assert.throws(
    () =>
      validateStatusInput(
        {
          reportedAt: '2026-10-08T11:59:00Z',
          agents: [{ agentId: 'main', providers: [{ provider: 'openai', status: 'great' }] }],
        },
        { nowMs: now },
      ),
    (e) => e.status === 400,
  );
  assert.throws(
    () =>
      validateStatusInput(
        {
          reportedAt: '2026-10-08T11:59:00Z',
          agents: [
            { agentId: 'main', providers: [] },
            { agentId: 'main', providers: [] },
          ],
        },
        { nowMs: now },
      ),
    (e) => e.status === 400 && /repeated/.test(e.message),
  );
  assert.throws(
    () =>
      validateStatusInput(
        {
          reportedAt: '2026-10-08T11:59:00Z',
          agents: [
            {
              agentId: 'main',
              providers: [
                { provider: 'openai', status: 'ok', usage: { windows: [{ nested: { a: 1 } }] } },
              ],
            },
          ],
        },
        { nowMs: now },
      ),
    (e) => e.status === 400,
  );
});

test('status usage keeps subscription percent, per-agent tokens and fallback count; drops secrets', () => {
  const now = Date.parse('2026-10-08T12:00:00Z');
  const out = validateStatusInput(
    {
      reportedAt: '2026-10-08T11:59:00Z',
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai',
              status: 'ok',
              usage: {
                plan: 'plus',
                windows: [
                  { label: '5h', usedPercent: 82.5, resetAt: now + 3_600_000, windowMinutes: 300 },
                ],
                fallbacks: 2,
                exhausted: false,
                tokensByAgent: [
                  {
                    agentId: 'main',
                    prompt: 10,
                    completion: 4,
                    total: 14,
                    accessToken: 'sk-secret',
                  },
                ],
                billing: { card: '4242' },
              },
            },
          ],
        },
      ],
    },
    { nowMs: now },
  );
  assert.deepEqual(out.agents[0].providers[0].usage, {
    plan: 'plus',
    windows: [{ label: '5h', usedPercent: 82.5, resetAt: now + 3_600_000, windowMinutes: 300 }],
    fallbacks: 2,
    tokensByAgent: [{ agentId: 'main', prompt: 10, completion: 4, total: 14 }],
  });
  assert.ok(!JSON.stringify(out).includes('sk-secret'));
  assert.throws(
    () =>
      validateStatusInput(
        {
          reportedAt: '2026-10-08T11:59:00Z',
          agents: [
            {
              agentId: 'main',
              providers: [{ provider: 'xai', status: 'ok', usage: { fallbacks: 1.5 } }],
            },
          ],
        },
        { nowMs: now },
      ),
    (e) => e.status === 400,
  );
  assert.throws(
    () =>
      validateStatusInput(
        {
          reportedAt: '2026-10-08T11:59:00Z',
          agents: [
            {
              agentId: 'main',
              providers: [
                {
                  provider: 'xai',
                  status: 'ok',
                  usage: {
                    tokensByAgent: [{ agentId: 'Main', prompt: 1, completion: 1, total: 1 }],
                  },
                },
              ],
            },
          ],
        },
        { nowMs: now },
      ),
    (e) => e.status === 400,
  );
});

test('derived state mapping', () => {
  const now = Date.parse('2026-10-08T12:00:00Z');
  const later = new Date(now + 600_000).toISOString();
  const earlier = new Date(now - 600_000).toISOString();
  const cases = [
    [{ status: 'ok' }, 'ok'],
    [{ status: 'static' }, 'ok'],
    [{ status: 'expiring' }, 'expiring'],
    [{ status: 'expired' }, 'signin-required'],
    [{ status: 'missing' }, 'signin-required'],
    [{ status: 'ok', health: { disabledReason: 'auth_permanent' } }, 'signin-required'],
    [{ status: 'ok', health: { disabledUntil: later, disabledReason: 'auth' } }, 'signin-required'],
    [{ status: 'ok', health: { cooldownUntil: later, disabledReason: 'rate_limit' } }, 'cooldown'],
    [{ status: 'ok', health: { disabledUntil: later, disabledReason: 'billing' } }, 'cooldown'],
    [{ status: 'ok', reasonCode: 'rate_limit', health: { cooldownUntil: later } }, 'cooldown'],
    [{ status: 'ok', health: { cooldownUntil: later } }, 'cooldown'],
    [{ status: 'ok', health: { cooldownUntil: earlier, disabledReason: 'rate_limit' } }, 'ok'],
    [{ status: 'ok', health: { disabledUntil: later, disabledReason: 'format' } }, 'ok'],
    [
      { status: 'expiring', health: { cooldownUntil: later, disabledReason: 'billing' } },
      'cooldown',
    ],
    [
      { status: 'expired', health: { cooldownUntil: later, disabledReason: 'billing' } },
      'signin-required',
    ],
    [{ status: 'unknown' }, 'unknown'],
    [{}, 'unknown'],
  ];
  for (const [p, want] of cases) assert.equal(deriveState(p, now), want, JSON.stringify(p));
});

test('model-auth results keep only known fields; tokens never stored', () => {
  assert.deepEqual(
    sanitizeModelAuthResult({
      provider: 'openai',
      status: 'ok',
      expiresAt: '2026-11-01T00:00:00Z',
      accountEmail: EMAIL,
      accessToken: 'sk-secret',
      refresh: 'sk-secret',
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

test('lane: a serial and a model-auth directive are both dispatched; a second model-auth queues behind the first', async () => {
  const { directives, kube, audit } = rig();
  const serial = await directives.create(
    'acme',
    { type: 'restart', reason: 'roll it', ticket: '', params: {} },
    hub,
  );
  const first = await directives.create('acme', validateDirectiveInput(login()), hub);
  assert.equal(serial.status, 'dispatched');
  assert.equal(first.status, 'dispatched', 'model-auth is not blocked by the serial lane');
  assert.equal(first.lane, 'model-auth');
  assert.equal(ann(kube, 'axle.dev/directive').id, serial.id);
  const a = ann(kube, 'axle.dev/model-auth-directive');
  assert.equal(a.id, first.id);
  assert.deepEqual(
    Object.keys(a).sort(),
    ['id', 'issuedAt', 'params', 'reason', 'requester', 'ticket', 'type'],
    'same JSON shape as axle.dev/directive',
  );
  const second = await directives.create(
    'acme',
    validateDirectiveInput({ type: 'model-auth-refresh', reason: 'refresh now', params: {} }),
    hub,
  );
  assert.equal(second.status, 'queued');
  const serial2 = await directives.create(
    'acme',
    { type: 'reload-config', reason: 'reload', ticket: '', params: {} },
    hub,
  );
  assert.equal(serial2.status, 'queued', 'serial lane still serial');
  // Completing the serial one dispatches the next serial and leaves the model-auth lane alone.
  await directives.complete('acme', serial.id, { status: 'done', result: {} }, sidecar());
  assert.equal(ann(kube, 'axle.dev/directive').id, serial2.id);
  assert.equal(ann(kube, 'axle.dev/model-auth-directive').id, first.id);
  // Completing the model-auth one dispatches the queued model-auth.
  await directives.complete(
    'acme',
    first.id,
    { status: 'done', result: { provider: 'openai', status: 'ok' } },
    sidecar(),
  );
  assert.equal(ann(kube, 'axle.dev/model-auth-directive').id, second.id);
  assert.equal((await directives.get('acme', second.id)).status, 'dispatched');
  // Lanes are per tenant: another tenant's model-auth is dispatched at once.
  const other = await directives.create('other', validateDirectiveInput(login()), hub);
  assert.equal(other.status, 'dispatched');
  assert.equal(ann(kube, 'axle.dev/model-auth-directive', 'spoke-other').id, other.id);
  // hub slug: written to the hub namespace override.
  const h = await directives.create('hub', validateDirectiveInput(login()), hub);
  assert.equal(h.status, 'dispatched');
  assert.equal(ann(kube, 'axle.dev/model-auth-directive', 'hub').id, h.id);
  const events = audit.events.map((e) => e.event);
  assert.ok(events.includes('model-auth.login.requested'));
  assert.ok(events.includes('model-auth.login.done'));
  assert.ok(events.includes('model-auth.refresh.requested'));
});

test('progress only while dispatched; code-issued audited once without the code; stripped on terminal; 409 after', async () => {
  const { directives, audit } = rig();
  const blocker = await directives.create('acme', validateDirectiveInput(login()), hub);
  const queued = await directives.create(
    'acme',
    validateDirectiveInput(login({ params: { agentId: 'eng', authChoice: 'xai/xai-oauth' } })),
    hub,
  );
  const prog = {
    stage: 'device-code',
    verificationUrl: URL_OK,
    userCode: CODE,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  await assert.rejects(
    directives.progress('acme', queued.id, prog, sidecar()),
    (e) => e.status === 409,
    'queued: not yet',
  );
  await directives.progress('acme', blocker.id, { stage: 'starting' }, sidecar());
  let d = await directives.progress('acme', blocker.id, prog, sidecar());
  assert.equal(d.progress.userCode, CODE);
  assert.equal(d.progress.verificationUrl, URL_OK);
  assert.ok(d.progressAt);
  await directives.progress('acme', blocker.id, prog, sidecar());
  await directives.progress('acme', blocker.id, { ...prog, stage: 'waiting' }, sidecar());
  assert.equal(
    audit.events.filter((e) => e.event === 'model-auth.login.code-issued').length,
    1,
    'same code is not re-audited',
  );
  d = await directives.complete(
    'acme',
    blocker.id,
    {
      status: 'done',
      result: { provider: 'openai', status: 'ok', accountEmail: EMAIL, accessToken: 'sk-secret' },
    },
    sidecar(),
  );
  assert.equal(d.status, 'done');
  assert.equal(d.progress.userCode, undefined);
  assert.equal(d.progress.verificationUrl, undefined);
  assert.equal(d.progress.stage, 'waiting');
  assert.equal(d.result.accountEmail, EMAIL, 'hub readers see the email');
  assert.equal(d.result.accessToken, undefined, 'never a token');
  await assert.rejects(
    directives.progress('acme', blocker.id, prog, sidecar()),
    (e) => e.status === 409,
  );
  // Non-model-auth directives take no progress.
  const diag = await directives.create(
    'acme',
    { type: 'run-diagnostic', reason: 'probe', ticket: '', params: {} },
    hub,
  );
  await assert.rejects(
    directives.progress('acme', diag.id, prog, sidecar()),
    (e) => e.status === 400,
  );
  await assert.rejects(
    directives.progress('acme', 'nope', prog, sidecar()),
    (e) => e.status === 404,
  );
  // Each spoke signs in with its own account (MS04b): reads keep the email for every reader.
  assert.equal(
    (await directives.list('acme')).find((x) => x.id === blocker.id).result.accountEmail,
    EMAIL,
  );
  noSecrets(audit.events);
});

test('expired device code: stripped on read and persisted by the sweep', async () => {
  const { directives, pool } = rig();
  const d0 = await directives.create('acme', validateDirectiveInput(login()), hub);
  await directives.progress(
    'acme',
    d0.id,
    {
      stage: 'device-code',
      verificationUrl: URL_OK,
      userCode: CODE,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    },
    sidecar(),
  );
  const read = await directives.get('acme', d0.id);
  assert.equal(read.status, 'dispatched');
  assert.equal(read.progress.userCode, undefined);
  assert.equal(read.progress.verificationUrl, undefined);
  assert.equal(pool.directives[0].progress.userCode, CODE, 'still stored until the sweep');
  await directives.sweep();
  assert.equal(pool.directives[0].progress.userCode, undefined);
  assert.equal(pool.directives[0].progress.verificationUrl, undefined);
  assert.equal(pool.directives[0].status, 'dispatched', 'expiry is not a timeout');
});

test('sweep: model-auth lane times out at 1200 s, serial lane at its own timeout; codes stripped; next queued dispatched', async () => {
  const { directives, pool, audit, kube } = rig();
  const completed = [];
  directives.onComplete = async (directive) => completed.push(directive);
  assert.equal(directives.modelAuth.timeoutSeconds, MODEL_AUTH_TIMEOUT_SECONDS);
  assert.equal(MODEL_AUTH_TIMEOUT_SECONDS, 1200);
  const serial = await directives.create(
    'acme',
    { type: 'restart', reason: 'roll it', ticket: '', params: {} },
    hub,
  );
  const ma = await directives.create('acme', validateDirectiveInput(login()), hub);
  const next = await directives.create(
    'acme',
    validateDirectiveInput(login({ params: { agentId: 'eng', authChoice: 'xai/xai-oauth' } })),
    hub,
  );
  await directives.progress(
    'acme',
    ma.id,
    {
      stage: 'device-code',
      verificationUrl: URL_OK,
      userCode: CODE,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
    sidecar(),
  );
  const row = (id) => pool.directives.find((d) => d.id === id);
  // 1000 s: past nothing (serial 900 would be past, so give the serial row 800 s).
  row(serial.id).dispatchedAt = new Date(Date.now() - 800_000);
  row(ma.id).dispatchedAt = new Date(Date.now() - 1000_000);
  assert.equal(
    await directives.sweep(),
    0,
    'model-auth survives 1000 s (the serial timeout is 900 s)',
  );
  row(ma.id).dispatchedAt = new Date(Date.now() - 1201_000);
  assert.equal(await directives.sweep(), 1);
  assert.deepEqual(completed, [], 'model-auth timeouts do not run the completion hook');
  const timed = await directives.get('acme', ma.id);
  assert.equal(timed.status, 'timed-out');
  assert.equal(timed.progress.userCode, undefined);
  assert.equal(timed.progress.verificationUrl, undefined);
  assert.equal((await directives.get('acme', serial.id)).status, 'dispatched');
  assert.equal(
    (await directives.get('acme', next.id)).status,
    'dispatched',
    'queued model-auth dispatched by the sweep',
  );
  assert.equal(ann(kube, 'axle.dev/model-auth-directive').id, next.id);
  const failed = audit.events.find((e) => e.event === 'model-auth.login.failed');
  assert.equal(failed.data.status, 'timed-out');
  row(serial.id).dispatchedAt = new Date(Date.now() - 901_000);
  assert.equal(await directives.sweep(), 1, 'serial lane keeps its own timeout');
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0], await directives.get('acme', serial.id));
  assert.equal(completed[0].status, 'timed-out');
  assert.deepEqual(completed[0].result, { error: 'no result within timeout' });
  await assert.rejects(
    directives.complete('acme', serial.id, { status: 'done', result: {} }, sidecar()),
    (e) => e.status === 409,
    'a late serial-lane result is refused',
  );
  noSecrets(audit.events);
});

test('cancel: queued or dispatched model-auth only; clears the lane channel; audited as cancelled', async () => {
  const { directives, audit, kube } = rig();
  const d0 = await directives.create('acme', validateDirectiveInput(login()), hub);
  const q = await directives.create(
    'acme',
    validateDirectiveInput(login({ params: { agentId: 'eng', authChoice: 'xai/xai-oauth' } })),
    hub,
  );
  await directives.progress(
    'acme',
    d0.id,
    { stage: 'device-code', verificationUrl: URL_OK, userCode: CODE },
    sidecar(),
  );
  const c = await directives.cancel('acme', d0.id, hub);
  assert.equal(c.status, 'failed');
  assert.equal(c.result.cancelled, true);
  assert.equal(c.progress.userCode, undefined);
  assert.equal(ann(kube, 'axle.dev/model-auth-directive').id, q.id, 'the queued one goes next');
  await assert.rejects(directives.cancel('acme', d0.id, hub), (e) => e.status === 409);
  await assert.rejects(
    directives.complete('acme', d0.id, { status: 'done', result: {} }, sidecar()),
    (e) => e.status === 409,
    'a late sidecar result is refused',
  );
  const serial = await directives.create(
    'acme',
    { type: 'restart', reason: 'roll it', ticket: '', params: {} },
    hub,
  );
  await assert.rejects(
    directives.cancel('acme', serial.id, hub),
    (e) => e.status === 404,
    'serial directives are not cancellable here',
  );
  assert.ok(audit.events.some((e) => e.event === 'model-auth.login.cancelled'));
  // A sidecar-reported cancellation is audited as cancelled too.
  await directives.complete(
    'acme',
    q.id,
    { status: 'failed', result: { cancelled: true, error: 'socket closed' } },
    sidecar(),
  );
  assert.equal(audit.events.filter((e) => e.event === 'model-auth.login.cancelled').length, 2);
  noSecrets(audit.events);
});

// ---- status store ----

test('status store: put, read with derived states, stale after 15 min, state transitions audited without email', async () => {
  let now = Date.parse('2026-10-08T12:00:00Z');
  const { pool, audit, directives, tenants } = rig();
  const status = new ModelAuthStatus({ pool, audit, directives, tenants, now: () => now });
  const report = (st, extra = {}) =>
    validateStatusInput(
      {
        reportedAt: new Date(now).toISOString(),
        agents: [
          {
            agentId: 'main',
            chain: ['openai-codex/gpt-5.5'],
            providers: [
              { provider: 'openai', status: st, accountEmail: EMAIL, ...extra },
              { provider: 'xai', status: 'missing' },
            ],
          },
        ],
      },
      { nowMs: now },
    );
  await status.put('acme', report('ok'), sidecar());
  let view = await status.read('acme');
  assert.equal(view.slug, 'acme');
  assert.equal(view.stale, false);
  assert.equal(view.agents[0].providers[0].state, 'ok');
  assert.equal(view.agents[0].providers[0].accountEmail, EMAIL);
  assert.equal(view.agents[0].providers[1].state, 'signin-required');
  assert.equal(view.lastDirective, null);
  const changed = audit.events.filter((e) => e.event === 'model-auth.state.changed');
  assert.deepEqual(
    changed.map((e) => e.data),
    [
      { agentId: 'main', provider: 'openai', from: null, to: 'ok' },
      { agentId: 'main', provider: 'xai', from: null, to: 'signin-required' },
    ],
  );
  assert.equal(changed[0].actor, 'sidecar:acme');
  // Same states again: no new transitions.
  await status.put('acme', report('ok'), sidecar());
  assert.equal(audit.events.filter((e) => e.event === 'model-auth.state.changed').length, 2);
  await status.put(
    'acme',
    report('ok', { health: { cooldownUntil: now + 60_000, disabledReason: 'rate_limit' } }),
    sidecar(),
  );
  assert.equal(
    audit.events.filter((e) => e.event === 'model-auth.state.changed').at(-1).data.to,
    'cooldown',
  );
  // The tenant reads its own account email (MS04b): the same view for every reader.
  view = await status.read('acme');
  assert.equal(view.agents[0].providers[0].accountEmail, EMAIL);
  // Stale after 15 minutes.
  now += STALE_AFTER_MS + 1000;
  assert.equal((await status.read('acme')).stale, true);
  // No report yet.
  const none = await status.read('other');
  assert.deepEqual(
    { reportedAt: none.reportedAt, stale: none.stale, agents: none.agents },
    { reportedAt: null, stale: true, agents: [] },
  );
  // lastDirective: the latest model-auth one, sanitized per reader.
  const d0 = await directives.create('acme', validateDirectiveInput(login()), hub);
  await directives.progress(
    'acme',
    d0.id,
    {
      stage: 'device-code',
      verificationUrl: URL_OK,
      userCode: CODE,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    },
    sidecar(),
  );
  await directives.create(
    'acme',
    { type: 'restart', reason: 'roll it', ticket: '', params: {} },
    hub,
  );
  view = await status.read('acme');
  assert.equal(view.lastDirective.id, d0.id);
  assert.equal(view.lastDirective.provider, 'openai');
  assert.equal(view.lastDirective.agentId, 'main');
  assert.equal(view.lastDirective.progress.userCode, CODE, 'in flight: the hub sees the code');
  await directives.complete(
    'acme',
    d0.id,
    { status: 'done', result: { provider: 'openai', status: 'ok', accountEmail: EMAIL } },
    sidecar(),
  );
  view = await status.read('acme');
  assert.equal(view.lastDirective.progress.userCode, undefined);
  assert.equal(view.lastDirective.result.accountEmail, EMAIL);
  // Fleet: every tenant, same shape.
  const fleet = await status.fleet();
  assert.deepEqual(
    fleet.tenants.map((t) => t.slug),
    ['acme', 'hub', 'other'],
  );
  assert.deepEqual(Object.keys(fleet.tenants[0]).sort(), [
    'agents',
    'capabilities',
    'codingRoute',
    'lastDirective',
    'management',
    'reportedAt',
    'roleModels',
    'seats',
    'slug',
    'stale',
    'unavailableRoleModels',
  ]);
  noSecrets(audit.events);
});

// ---- principal matrix over HTTP ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-1');
const acmeKey = makeKey('RS256', 'acme-1');
const agent = mintHubAgentToken('reliability');
const reviewerAgent = mintHubAgentToken('reviewer');
const acmeTok = mintTenantToken('acme');
const otherTok = mintTenantToken('other');

async function withServer(fn, { modelAuth: modelAuthOverride = null } = {}) {
  const r = rig();
  const router = buildRouter({
    tenants: r.tenants,
    directives: r.directives,
    modelAuth: modelAuthOverride || r.status,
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
    [agent.hash]: {
      id: 'k1',
      slug: 'hub',
      kind: 'hub-agent',
      role: 'reliability',
      persona: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [reviewerAgent.hash]: {
      id: 'k4',
      slug: 'hub',
      kind: 'hub-agent',
      role: 'reviewer',
      persona: 'reviewer',
      scopes: scopesForRole('reviewer'),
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

test('HTTP: hub-admin human creates model-auth for any slug incl hub; hub agent, other-slug tenant and tenant-realm human 403', async () => {
  await withServer(async ({ call, audit }) => {
    const human = mint(hubKey, claims());
    const acmeHuman = mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' }));
    for (const slug of ['acme', 'hub', 'other']) {
      const res = await call(human, 'POST', `/api/tenants/${slug}/directives`, login());
      assert.equal(res.status, 201, slug);
      assert.equal(res.body.status, 'dispatched');
      assert.match(res.body.requester, /^human:casey@example.test/);
    }
    const res = await call(
      HUB,
      'POST',
      '/api/tenants/acme/directives',
      login({ type: 'model-auth-logout', params: { agentId: 'main', provider: 'openai' } }),
    );
    assert.equal(res.status, 201, 'hub token (break-glass)');
    for (const [tok, label] of [
      [agent.token, 'hub agent'],
      [otherTok.token, 'tenant other slug'],
      [acmeHuman, 'tenant-realm human'],
    ]) {
      for (const type of [
        'model-auth-login',
        'model-auth-logout',
        'model-auth-refresh',
        'model-auth-clear-cooldown',
      ]) {
        const params =
          type === 'model-auth-login'
            ? login().params
            : type === 'model-auth-logout'
              ? { agentId: 'main', provider: 'xai' }
              : type === 'model-auth-clear-cooldown'
                ? { agentId: 'main', profileId: 'xai:ada@example.com' }
                : {};
        assert.equal(
          (
            await call(tok, 'POST', '/api/tenants/acme/directives', {
              type,
              reason: 'try it',
              params,
            })
          ).status,
          403,
          `${label} ${type}`,
        );
      }
    }
    // A human still may not send serial types other than run-diagnostic.
    assert.equal(
      (
        await call(human, 'POST', '/api/tenants/acme/directives', {
          type: 'restart',
          reason: 'roll it',
        })
      ).status,
      403,
    );
    // Bad params -> 400.
    assert.equal(
      (
        await call(
          human,
          'POST',
          '/api/tenants/acme/directives',
          login({ params: { agentId: 'main', authChoice: 'openai/api-key' } }),
        )
      ).status,
      400,
    );
    noSecrets(audit.events);
  });
});

test('HTTP: progress and result (tenant own slug only), reads per principal, cancel, status store', async () => {
  await withServer(async ({ call, audit }) => {
    const human = mint(hubKey, claims());
    const d = (await call(human, 'POST', '/api/tenants/acme/directives', login())).body;
    const prog = {
      progress: {
        stage: 'device-code',
        verificationUrl: URL_OK,
        userCode: CODE,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    };
    assert.equal(
      (await call(otherTok.token, 'POST', `/api/tenants/acme/directives/${d.id}/progress`, prog))
        .status,
      403,
      'other slug',
    );
    assert.equal(
      (await call(agent.token, 'POST', `/api/tenants/acme/directives/${d.id}/progress`, prog))
        .status,
      403,
      'hub agent',
    );
    assert.equal(
      (await call(human, 'POST', `/api/tenants/acme/directives/${d.id}/progress`, prog)).status,
      403,
      'human',
    );
    assert.equal(
      (
        await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${d.id}/progress`, {
          progress: { stage: 'waiting', message: 'x'.repeat(500) },
          pad: 'y'.repeat(4000),
        })
      ).status,
      413,
      '4 KB cap',
    );
    let res = await call(
      acmeTok.token,
      'POST',
      `/api/tenants/acme/directives/${d.id}/progress`,
      prog,
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'dispatched');
    assert.equal(res.body.userCode, undefined, 'the progress answer does not echo the code');
    // Hub admin polls the directive and sees the code while it is in flight.
    res = await call(human, 'GET', `/api/tenants/acme/directives/${d.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.progress.userCode, CODE);
    assert.equal(res.body.progress.verificationUrl, URL_OK);
    // Hub admin lists: model-auth only.
    await call(HUB, 'POST', '/api/tenants/acme/directives', { type: 'restart', reason: 'roll it' });
    res = await call(human, 'GET', '/api/tenants/acme/directives');
    assert.equal(res.status, 200);
    assert.ok(res.body.length >= 1 && res.body.every((x) => x.type.startsWith('model-auth-')));
    // Result: tenant own slug only, then progress is 409.
    assert.equal(
      (
        await call(otherTok.token, 'POST', `/api/tenants/acme/directives/${d.id}/result`, {
          status: 'done',
          result: {},
        })
      ).status,
      403,
    );
    res = await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${d.id}/result`, {
      status: 'done',
      result: { provider: 'openai', status: 'ok', accountEmail: EMAIL, refreshToken: 'sk-secret' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.refreshToken, undefined);
    assert.equal(
      (await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${d.id}/progress`, prog))
        .status,
      409,
    );
    res = await call(human, 'GET', `/api/tenants/acme/directives/${d.id}`);
    assert.equal(res.body.progress.userCode, undefined);
    assert.equal(res.body.progress.verificationUrl, undefined);
    assert.equal(res.body.result.accountEmail, EMAIL);
    res = await call(acmeTok.token, 'GET', `/api/tenants/acme/directives/${d.id}`);
    assert.equal(res.status, 200);
    assert.equal(
      res.body.result.accountEmail,
      EMAIL,
      'the tenant reads its own account email (MS04b)',
    );
    assert.equal(
      (await call(otherTok.token, 'GET', `/api/tenants/acme/directives/${d.id}`)).status,
      403,
    );

    // Cancel: hub admin, hub token, or the tenant of that slug (MS04b); not another tenant or a hub agent.
    const c = (await call(human, 'POST', '/api/tenants/acme/directives', login())).body;
    assert.equal(
      (await call(otherTok.token, 'POST', `/api/tenants/acme/directives/${c.id}/cancel`)).status,
      403,
    );
    assert.equal(
      (await call(agent.token, 'POST', `/api/tenants/acme/directives/${c.id}/cancel`)).status,
      403,
    );
    res = await call(human, 'POST', `/api/tenants/acme/directives/${c.id}/cancel`);
    assert.equal(res.status, 200);
    assert.equal(res.body.result.cancelled, true);

    // Status store: tenant PUT own slug only.
    const body = {
      reportedAt: new Date().toISOString(),
      agents: [
        { agentId: 'main', providers: [{ provider: 'openai', status: 'ok', accountEmail: EMAIL }] },
      ],
    };
    assert.equal(
      (await call(otherTok.token, 'PUT', '/api/tenants/acme/model-auth/status', body)).status,
      403,
    );
    assert.equal(
      (await call(agent.token, 'PUT', '/api/tenants/acme/model-auth/status', body)).status,
      403,
    );
    assert.equal(
      (await call(human, 'PUT', '/api/tenants/acme/model-auth/status', body)).status,
      403,
    );
    assert.equal(
      (
        await call(acmeTok.token, 'PUT', '/api/tenants/acme/model-auth/status', {
          ...body,
          pad: 'x'.repeat(33 * 1024),
        })
      ).status,
      413,
    );
    res = await call(acmeTok.token, 'PUT', '/api/tenants/acme/model-auth/status', body);
    assert.equal(res.status, 200);
    // Reads: hub admin, hub token, hub agent with telemetry:read, tenant own slug -> full; other slug 403.
    for (const tok of [human, HUB, agent.token]) {
      res = await call(tok, 'GET', '/api/tenants/acme/model-auth');
      assert.equal(res.status, 200);
      assert.equal(res.body.agents[0].providers[0].accountEmail, EMAIL);
      assert.equal(res.body.agents[0].providers[0].state, 'ok');
      assert.equal(res.body.lastDirective.id, c.id);
    }
    res = await call(acmeTok.token, 'GET', '/api/tenants/acme/model-auth');
    assert.equal(res.status, 200);
    assert.equal(
      res.body.agents[0].providers[0].accountEmail,
      EMAIL,
      'own slug: own account email (MS04b)',
    );
    assert.equal((await call(otherTok.token, 'GET', '/api/tenants/acme/model-auth')).status, 403);
    assert.equal(
      (
        await call(
          mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' })),
          'GET',
          '/api/tenants/acme/model-auth',
        )
      ).status,
      403,
      'tenant-realm human',
    );
    // Fleet: hub principals only.
    for (const tok of [human, HUB, agent.token]) {
      res = await call(tok, 'GET', '/api/fleet/model-auth');
      assert.equal(res.status, 200);
      assert.deepEqual(
        res.body.tenants.map((t) => t.slug),
        ['acme', 'hub', 'other'],
      );
    }
    assert.equal((await call(acmeTok.token, 'GET', '/api/fleet/model-auth')).status, 403);
    noSecrets(audit.events);
  });
});

const PULSE_ADMIN = { email: 'admin@acme.example.test', name: 'Acme Admin' };

test('HTTP (MS04b): spoke Pulse signs in its own tenant through the tenant token, with actor attribution', async () => {
  await withServer(async ({ call, audit }) => {
    const types = [
      ['model-auth-login', login().params],
      ['model-auth-logout', { agentId: 'main', provider: 'xai' }],
      ['model-auth-refresh', {}],
      ['model-auth-clear-cooldown', { agentId: 'main', profileId: 'xai:ada@example.com' }],
    ];
    for (const [type, params] of types) {
      // Own slug: ok, requester names the Pulse admin.
      const res = await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
        type,
        reason: 'spoke admin sign-in',
        params,
        actor: PULSE_ADMIN,
      });
      assert.equal(res.status, 201, `own slug ${type}`);
      assert.equal(res.body.requester, 'tenant:acme (pulse: admin@acme.example.test)');
      // Other slug, hub agent: 403.
      assert.equal(
        (
          await call(acmeTok.token, 'POST', '/api/tenants/other/directives', {
            type,
            reason: 'spoke admin sign-in',
            params,
            actor: PULSE_ADMIN,
          })
        ).status,
        403,
        `other slug ${type}`,
      );
      assert.equal(
        (
          await call(agent.token, 'POST', '/api/tenants/acme/directives', {
            type,
            reason: 'spoke admin sign-in',
            params,
          })
        ).status,
        403,
        `hub agent ${type}`,
      );
    }
    // Audit: the created and requested events carry the attribution.
    const created = audit.events.filter(
      (e) => e.event === 'directive.created' && e.slug === 'acme',
    );
    assert.equal(created.length, 4);
    for (const e of created) {
      assert.equal(e.actor, 'tenant:acme (pulse: admin@acme.example.test)');
      assert.deepEqual(e.data.onBehalfOf, {
        via: 'pulse',
        email: PULSE_ADMIN.email,
        name: PULSE_ADMIN.name,
      });
    }
    const requested = audit.events.find((e) => e.event === 'model-auth.login.requested');
    assert.equal(requested.actor, 'tenant:acme (pulse: admin@acme.example.test)');
    assert.equal(requested.data.requester, 'tenant:acme (pulse: admin@acme.example.test)');
    // Without actor: plain tenant attribution.
    const bare = await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
      type: 'model-auth-refresh',
      reason: 'sidecar refresh',
      params: {},
    });
    assert.equal(bare.status, 201);
    assert.equal(bare.body.requester, 'tenant:acme');
    // Bad actor: 400.
    for (const actor of [
      'admin@acme',
      { email: 'not an email' },
      { email: `${'a'.repeat(200)}@x.test` },
      { email: PULSE_ADMIN.email, name: 'n'.repeat(201) },
      { email: PULSE_ADMIN.email, name: 7 },
    ]) {
      assert.equal(
        (
          await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
            type: 'model-auth-refresh',
            reason: 'bad actor',
            params: {},
            actor,
          })
        ).status,
        400,
        JSON.stringify(actor).slice(0, 60),
      );
    }
    // Other directive types stay forbidden for a tenant token; run-diagnostic still works on its own slug.
    for (const type of ['restart', 'reload-config', 'pause']) {
      assert.equal(
        (
          await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
            type,
            reason: 'not mine',
            actor: PULSE_ADMIN,
          })
        ).status,
        403,
        type,
      );
    }
    assert.equal(
      (
        await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
          type: 'run-diagnostic',
          reason: 'probe it',
        })
      ).status,
      201,
    );
    noSecrets(audit.events);
  });
});

test("HTTP (MS04b): tenant cancels its own model-auth directive, not another slug's, not other types", async () => {
  await withServer(async ({ call, audit }) => {
    const mine = (
      await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
        ...login(),
        actor: PULSE_ADMIN,
      })
    ).body;
    const theirs = (await call(otherTok.token, 'POST', '/api/tenants/other/directives', login()))
      .body;
    assert.equal(
      (
        await call(acmeTok.token, 'POST', `/api/tenants/other/directives/${theirs.id}/cancel`, {
          actor: PULSE_ADMIN,
        })
      ).status,
      403,
      'other slug',
    );
    // The id of another tenant's directive under my slug: unknown.
    assert.equal(
      (
        await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${theirs.id}/cancel`, {
          actor: PULSE_ADMIN,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${mine.id}/cancel`, {
          actor: { email: 'nope' },
        })
      ).status,
      400,
    );
    const res = await call(
      acmeTok.token,
      'POST',
      `/api/tenants/acme/directives/${mine.id}/cancel`,
      {
        actor: PULSE_ADMIN,
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'failed');
    assert.equal(res.body.result.cancelled, true);
    const ev = audit.events.find(
      (e) => e.event === 'model-auth.login.cancelled' && e.subject === mine.id,
    );
    assert.equal(ev.actor, 'tenant:acme (pulse: admin@acme.example.test)');
    assert.equal(ev.data.onBehalfOf.email, PULSE_ADMIN.email);
    assert.equal(
      (await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${mine.id}/cancel`, {}))
        .status,
      409,
      'already terminal',
    );
    // A run-diagnostic is not cancellable this way.
    const diag = (
      await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
        type: 'run-diagnostic',
        reason: 'probe it',
      })
    ).body;
    assert.equal(
      (await call(acmeTok.token, 'POST', `/api/tenants/acme/directives/${diag.id}/cancel`)).status,
      404,
    );
    // Without a body: plain tenant attribution.
    const again = (
      await call(otherTok.token, 'POST', `/api/tenants/other/directives/${theirs.id}/cancel`)
    ).body;
    assert.equal(again.result.cancelled, true);
    assert.equal(
      audit.events.find((e) => e.event === 'model-auth.login.cancelled' && e.subject === theirs.id)
        .actor,
      'tenant:other',
    );
  });
});

// ---- subscription default-model picker (C90.1) ----

const SUB = ['openai/gpt-5.6-sol', 'openai/gpt-6.1-sol', 'openai/gpt-5.5'];
const GW = ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-4.1'];
const pickerReport = (over = {}, { now = Date.now() } = {}) =>
  validateStatusInput(
    {
      reportedAt: new Date(now).toISOString(),
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai-codex',
              status: 'ok',
              accountEmail: EMAIL,
              models: { ids: SUB, readAt: now },
              gatewayModels: { ids: GW },
              defaultModel: 'openai/gpt-5.6-sol',
              ...over,
            },
            {
              provider: 'xai',
              status: 'ok',
              models: { error: 'not-readable' },
              gatewayModels: { ids: ['xai/grok-4.7'] },
              defaultModel: 'xai/grok-4.7',
            },
          ],
        },
      ],
    },
    { nowMs: now },
  );

test('picker status fields: model lists validated (refs, cap, unique, error form), default ref; junk rejected', () => {
  const r = pickerReport();
  const p = r.agents[0].providers[0];
  assert.deepEqual(p.models.ids, SUB);
  assert.ok(p.models.readAt.endsWith('Z'));
  assert.deepEqual(p.gatewayModels, { ids: GW });
  assert.equal(p.defaultModel, 'openai/gpt-5.6-sol');
  assert.deepEqual(r.agents[0].providers[1].models, { error: 'not-readable' });
  assert.deepEqual(
    validateStatusInput({
      reportedAt: new Date().toISOString(),
      agents: [
        {
          agentId: 'main',
          providers: [
            { provider: 'openai', status: 'ok', models: { ids: ['openai/a', 'openai/a'] } },
          ],
        },
      ],
    }).agents[0].providers[0].models,
    { ids: ['openai/a'] },
  );
  for (const models of [
    { ids: ['gpt-5'] },
    { ids: 'openai/a' },
    { ids: Array.from({ length: 65 }, (_, i) => `openai/m${i}`) },
    { error: 'bad reason!' },
    'nope',
    { ids: ['openai/a b'] },
  ]) {
    assert.throws(
      () => pickerReport({ models }),
      (e) => e.status === 400 && /models/.test(e.message),
      JSON.stringify(models),
    );
  }
  assert.throws(
    () => pickerReport({ defaultModel: 'gpt-5.6-sol' }),
    (e) => e.status === 400 && /defaultModel/.test(e.message),
  );
  // Stored and read back untouched.
});

test('picker options: list -> options with the current default marked; unknown gateway id shown but not submittable; failed read disables', () => {
  const r = pickerReport();
  const openai = pickerFor(r.agents, 'openai');
  assert.equal(openai.readable, true);
  assert.equal(openai.current, 'openai/gpt-5.6-sol');
  assert.deepEqual(
    openai.options,
    [
      { id: 'openai/gpt-5.6-sol', current: true, submittable: true },
      {
        id: 'openai/gpt-6.1-sol',
        current: false,
        submittable: false,
        reason: "not available on this workspace's gateway version yet",
      },
      { id: 'openai/gpt-5.5', current: false, submittable: true },
    ],
    'subscription ids are the options; the gateway catalog (gpt-4.1) adds none',
  );
  const xai = pickerFor(r.agents, 'xai');
  assert.equal(xai.readable, false);
  assert.match(xai.reason, /could not be read \(not-readable\)/);
  assert.deepEqual(xai.options, []);
  assert.equal(xai.current, 'xai/grok-4.7');
  // No gateway list: every option shown, none submittable.
  const blind = pickerFor(
    pickerReport({ gatewayModels: { error: 'not-readable' } }).agents,
    'openai',
  );
  assert.ok(
    blind.options.length === 3 &&
      blind.options.every((o) => !o.submittable && /could not be read/.test(o.reason)),
  );
  // A current default outside the subscription list is still shown as current.
  const odd = pickerFor(pickerReport({ defaultModel: 'openai/gpt-4.1' }).agents, 'openai');
  assert.deepEqual(odd.options.at(-1), { id: 'openai/gpt-4.1', current: true, submittable: true });
  // Nothing reported.
  assert.equal(pickerFor([], 'openai').readable, false);
  assert.equal(pickerFor(undefined, 'xai').readable, false);
});

test('setSubscriptionModel: replaces the existing key, adds a missing key to modelAuthChain, creates the block, keeps the rest', () => {
  const full =
    'budgets:\n  monthlyUsd: 10\nsidecar:\n  modelAuthChain:\n    enabled: true\n    openaiModel: openai/gpt-5.6-sol # pinned\n    xaiToolCap: 350\n  restart:\n    mode: signal\n';
  assert.equal(
    setSubscriptionModel(full, 'openai', 'openai/gpt-5.5'),
    full.replace('openai/gpt-5.6-sol # pinned', 'openai/gpt-5.5 # pinned'),
  );
  assert.equal(
    setSubscriptionModel(full, 'xai', 'xai/grok-4.8'),
    full.replace('  modelAuthChain:\n', '  modelAuthChain:\n    xaiModel: xai/grok-4.8\n'),
  );
  const noBlock = 'sidecar:\n  restart:\n    mode: signal\nbudgets:\n  monthlyUsd: 10\n';
  assert.equal(
    setSubscriptionModel(noBlock, 'openai', 'openai/gpt-5.5'),
    'sidecar:\n  restart:\n    mode: signal\n  modelAuthChain:\n    openaiModel: openai/gpt-5.5\nbudgets:\n  monthlyUsd: 10\n',
  );
  assert.equal(
    setSubscriptionModel('budgets:\n  monthlyUsd: 10\n', 'xai', 'xai/grok-4.8'),
    'budgets:\n  monthlyUsd: 10\nsidecar:\n  modelAuthChain:\n    xaiModel: xai/grok-4.8\n',
  );
  assert.throws(
    () => setSubscriptionModel(full, 'openai', 'xai/grok-4.8'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => setSubscriptionModel(full, 'anthropic', 'anthropic/x'),
    (e) => e.status === 400,
  );
});

test('proposeDefaultModel: draft fleet PR for the one spoke key; refuses unknown-to-gateway, off-list, current and unreadable; audit has no email', async () => {
  const { pool, audit, directives, tenants } = rig();
  const values =
    'sidecar:\n  modelAuthChain:\n    enabled: true\n    openaiModel: openai/gpt-5.6-sol\n';
  const github = new FakeSiteGitHub({ files: { 'main:spokes/acme/values.yaml': values } });
  const status = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
  });
  await status.put('acme', pickerReport(), sidecar());
  const out = await status.proposeDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    sidecar(),
  );
  assert.deepEqual(
    { ...out, pr: { ...out.pr, url: undefined } },
    {
      slug: 'acme',
      family: 'openai',
      model: 'openai/gpt-5.5',
      from: 'openai/gpt-5.6-sol',
      path: 'spokes/acme/values.yaml',
      key: 'sidecar.modelAuthChain.openaiModel',
      pr: {
        number: 41,
        url: undefined,
        branch: 'model-auth/acme/openai-model',
        sha: 'sha-1',
        reused: false,
        draft: true,
      },
    },
  );
  const opened = github.opened[0];
  assert.equal(opened.draft, true, 'a draft PR');
  assert.equal(opened.repo, 'org/fleet');
  assert.equal(opened.base, 'main');
  assert.deepEqual(Object.keys(opened.files).sort(), [
    'spokes/acme/egress-allowlist.yaml',
    'spokes/acme/values.yaml',
  ]);
  assert.equal(
    opened.files['spokes/acme/values.yaml'],
    values.replace('openai/gpt-5.6-sol', 'openai/gpt-5.5'),
  );
  assert.match(opened.files['spokes/acme/egress-allowlist.yaml'], /class: openai-subscription/);
  assert.match(opened.files['spokes/acme/egress-allowlist.yaml'], /- \.openai\.com/);
  assert.match(opened.files['spokes/acme/egress-allowlist.yaml'], /- \.chatgpt\.com/);
  assert.match(
    opened.title,
    /^model-auth\(spoke acme\): openai subscription default -> openai\/gpt-5\.5$/,
  );
  assert.match(opened.body, /Target: spoke gateway \(`acme`\)/);
  assert.match(opened.body, /does not change the hub gateway file `hub\/agents-values\.yaml`/);
  assert.match(opened.body, /No hub credential is copied/);
  assert.ok(!opened.body.includes(EMAIL));
  const ev = audit.events.find((e) => e.event === 'model-auth.default-model.proposed');
  assert.equal(ev.actor, 'tenant:acme (pulse)');
  assert.deepEqual(
    { model: ev.data.model, from: ev.data.from, number: ev.data.pr.number },
    { model: 'openai/gpt-5.5', from: 'openai/gpt-5.6-sol', number: 41 },
  );
  noSecrets(audit.events);
  // Unknown to the running gateway image (gpt-6.1-sol on 2026.9.5): 422 with the reason; no PR.
  await assert.rejects(
    status.proposeDefaultModel('acme', { family: 'openai', model: 'openai/gpt-6.1-sol' }, hub),
    (e) => e.status === 422 && /gateway version/.test(e.message),
  );
  await assert.rejects(
    status.proposeDefaultModel('acme', { provider: 'openai-codex', model: 'openai/gpt-4.1' }, hub),
    (e) => e.status === 422 && /not in the signed-in/.test(e.message),
  );
  await assert.rejects(
    status.proposeDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.6-sol' }, hub),
    (e) => e.status === 409 && /already/.test(e.message),
  );
  await assert.rejects(
    status.proposeDefaultModel('acme', { family: 'xai', model: 'xai/grok-4.8' }, hub),
    (e) => e.status === 409 && /could not be read/.test(e.message),
  );
  await assert.rejects(
    status.proposeDefaultModel('acme', { family: 'openai', model: 'gpt-5.5' }, hub),
    (e) => e.status === 400,
  );
  await assert.rejects(
    status.proposeDefaultModel('acme', { family: 'openai', model: 'xai/grok-4.8' }, hub),
    (e) => e.status === 400,
  );
  assert.equal(github.opened.length, 1, 'no second PR');
  // Same branch again (another id): the opener reuses it.
  assert.equal(
    (await status.proposeDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, hub))
      .pr.reused,
    true,
  );
  // No report for the slug / no github: 409 / 503.
  await assert.rejects(
    status.proposeDefaultModel('other', { family: 'openai', model: 'openai/gpt-5.5' }, hub),
    (e) => e.status === 409,
  );
  const bare = new ModelAuthStatus({ pool, audit, directives, tenants });
  await assert.rejects(
    bare.proposeDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, hub),
    (e) => e.status === 503,
  );
  // Pickers read.
  const pk = await status.pickers('acme');
  assert.deepEqual(
    pk.pickers.map((p) => [p.family, p.readable]),
    [
      ['openai', true],
      ['xai', false],
    ],
  );
});

test('HTTP (C90.1): tenant token proposes on its own slug only; pickers readable by the tenant; hub agent 403', async () => {
  await withServer(async ({ call, pool, audit, directives, tenants }) => {
    // Swap in a store with a fleet opener (the router holds r.status by reference; rebuild through its fields).
    const github = new FakeSiteGitHub({
      files: {
        'main:spokes/acme/values.yaml':
          'sidecar:\n  modelAuthChain:\n    openaiModel: openai/gpt-5.6-sol\n',
      },
    });
    const status = new ModelAuthStatus({
      pool,
      audit,
      directives,
      tenants,
      github,
      fleet: { repo: 'org/fleet', base: 'main' },
    });
    await status.put('acme', pickerReport(), sidecar());
    const pk = await call(acmeTok.token, 'GET', '/api/tenants/acme/model-auth/pickers');
    assert.equal(pk.status, 200);
    assert.equal(pk.body.pickers[0].options.length, 3);
    assert.equal(
      (await call(otherTok.token, 'GET', '/api/tenants/acme/model-auth/pickers')).status,
      403,
    );
    assert.equal(
      (
        await call(agent.token, 'POST', '/api/tenants/acme/model-auth/default-model', {
          family: 'openai',
          model: 'openai/gpt-5.5',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(otherTok.token, 'POST', '/api/tenants/acme/model-auth/default-model', {
          family: 'openai',
          model: 'openai/gpt-5.5',
        })
      ).status,
      403,
    );
    // The router's store has no github: the tenant's own proposal reaches the service and gets 503, not 403.
    const own = await call(acmeTok.token, 'POST', '/api/tenants/acme/model-auth/default-model', {
      family: 'openai',
      model: 'openai/gpt-5.5',
    });
    assert.equal(own.status, 503);
    const hubRes = await call(HUB, 'POST', '/api/tenants/acme/model-auth/default-model', {
      family: 'openai',
      model: 'openai/gpt-6.1-sol',
    });
    assert.equal(hubRes.status, 422, 'validation runs before the opener: unknown gateway id');
  });
});

// ---- hub subscription default Save (Casey 2026-11-19) ----

const HUMAN_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@brightwire.example.test',
  client: 'pulse',
};
const VALUES =
  'sidecar:\n  modelAuthChain:\n    enabled: true\n    openaiModel: openai/gpt-5.6-sol\n    xaiToolCap: 350\n';
const POLICY_GRANT = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  '  org/fleet:',
  '    b:',
  '      - spokes/**',
  'hubAgent:',
  '  mergeWhenGreen:',
  '      - b',
  '',
].join('\n');
const POLICY_NO_GRANT = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  '  org/fleet:',
  '    b:',
  '      - spokes/**',
  '',
].join('\n');

/**
 * FakeSiteGitHub plus the pull-request answers the Save's merge path reads (kept in this file: the card owns only
 * this test file, so fakes.js stays untouched). `checks` is a verdict per commit, a function, or absent (green);
 * `prFileDetails` overrides the auto-diffed files page for a PR number (the wider-diff tests); `prMutator` lets a
 * test move the head of the PR the opener registers.
 */
class SaveFakeGitHub extends FakeSiteGitHub {
  constructor({ checks = null, prFileDetails = {}, prMutator = null, ...rest } = {}) {
    super(rest);
    this.checks = checks;
    this.prFileDetails = prFileDetails;
    this.prMutator = prMutator;
    this.prs = new Map();
    this.prPushed = new Map();
    this.mergeCalls = [];
    this.refuseMerge = null;
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async pullRequest(repo, number) {
    return this.prs.get(Number(number)) || null;
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async pullRequestFilesPage(repo, number, { perPage = 30, page = 1 } = {}) {
    const override = this.prFileDetails[number];
    if (override) return { page, perPage, files: override };
    const pushed = this.prPushed.get(Number(number));
    const files = [];
    for (const [path, after] of Object.entries(pushed?.files || {})) {
      const before = this.files[`${pushed.base}:${path}`] ?? '';
      const patch = patchOf(before, after);
      if (patch)
        files.push({
          filename: path,
          status: 'modified',
          additions: 1,
          deletions: 1,
          sha: null,
          patch,
        });
    }
    return { page, perPage, files };
  }
  async commitChecks(repo, sha) {
    if (typeof this.checks === 'function') return this.checks(repo, sha);
    // A plain verdict object applies to every head; a sha-keyed map answers only that head.
    if (this.checks && Object.hasOwn(this.checks, sha)) return this.checks[sha];
    if (this.checks) return this.checks;
    return { pending: 0, failed: 0, total: 2, names: ['fleet-ci', 'values-lint'] };
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async listPullRequestReviews(repo, number) {
    return [];
  }
  async mergePullRequest(repo, number, { method = 'squash', sha } = {}) {
    if (this.refuseMerge) return { sha: null, merged: false, message: this.refuseMerge };
    const pr = this.prs.get(Number(number));
    if (pr) {
      pr.merged = true;
      pr.state = 'closed';
    }
    this.mergeCalls.push({ repo, number: Number(number), method, sha });
    return { sha: `merge-${number}`, merged: true, message: 'ok' };
  }
  async openPullRequest(input) {
    const out = await super.openPullRequest(input);
    for (const [path, content] of Object.entries(input.files || {}))
      this.files[`${out.sha}:${path}`] = content;
    this.prs.set(out.number, {
      number: out.number,
      url: out.url,
      branch: input.branch,
      headSha: out.sha,
      state: 'open',
      merged: false,
      draft: input.draft === true,
      mergeable: true,
      mergeableState: 'clean',
      author: input.author?.name || 'axle-control-api',
      title: input.title,
      baseRef: input.base,
    });
    this.prPushed.set(out.number, { base: input.base, files: { ...(input.files || {}) } });
    if (typeof this.prMutator === 'function') this.prMutator(out.number, this.prs.get(out.number));
    return out;
  }
}

/** Minimal unified-ish patch (only the +/- lines matter to assertOneKeyDiff): common prefix and suffix kept. */
function patchOf(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const out = [`@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`];
  for (let i = start; i < endA; i++) out.push(`-${a[i]}`);
  for (let i = start; i < endB; i++) out.push(`+${b[i]}`);
  return out.length > 1 ? out.join('\n') : null;
}

function saveRig({
  policy = POLICY_GRANT,
  checks = null,
  prFileDetails = {},
  waitSeconds = 0,
} = {}) {
  const { pool, audit, directives, tenants } = rig();
  const github = new SaveFakeGitHub({
    files: { 'main:spokes/acme/values.yaml': VALUES, 'main:policies/merge-classes.yaml': policy },
    checks,
    prFileDetails,
  });
  const status = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    mergeWaitSeconds: waitSeconds,
    mergePollSeconds: 1,
    sleep: async () => {},
  });
  return { pool, audit, github, status, tenants };
}

test('assertOneKeyDiff: the key line (with a kept comment) and the created block pass; any other key or file refuses', () => {
  const ok = [
    {
      filename: 'spokes/acme/values.yaml',
      patch:
        '@@ -3,3 +3,3 @@\n     enabled: true\n-    openaiModel: openai/gpt-5.6-sol\n+    openaiModel: openai/gpt-5.5 # pinned\n     xaiToolCap: 350',
    },
  ];
  assert.equal(
    assertOneKeyDiff(ok, {
      path: 'spokes/acme/values.yaml',
      family: 'openai',
      model: 'openai/gpt-5.5',
    }),
    true,
  );
  // The block setSubscriptionModel adds when the key is absent.
  const created = [
    {
      filename: 'spokes/acme/values.yaml',
      patch:
        '@@ -1,2 +1,4 @@\n sidecar:\n+  modelAuthChain:\n+    xaiModel: xai/grok-4.8\n   restart:',
    },
  ];
  assert.equal(
    assertOneKeyDiff(created, {
      path: 'spokes/acme/values.yaml',
      family: 'xai',
      model: 'xai/grok-4.8',
    }),
    true,
  );
  for (const [files, why] of [
    [
      [{ filename: 'spokes/acme/values.yaml', patch: '@@ -1 +1 @@\n-budgets:\n+budgets: {}' }],
      'another key',
    ],
    [
      [
        {
          filename: 'spokes/acme/values.yaml',
          patch: '@@ -1 +1 @@\n-    xaiToolCap: 350\n+    xaiToolCap: 900',
        },
      ],
      'a sibling key',
    ],
    [[{ filename: 'spokes/acme/values.yaml', patch: null }], 'no patch'],
    [[], 'no files'],
    [
      [
        { filename: 'policies/merge-classes.yaml', patch: '@@ -1 +1 @@\n+unlisted: a' },
        { filename: 'spokes/acme/values.yaml', patch: '+    openaiModel: openai/gpt-5.5' },
      ],
      'two files',
    ],
    [
      [{ filename: 'spokes/other/values.yaml', patch: '+    openaiModel: openai/gpt-5.5' }],
      'another spoke',
    ],
  ])
    assert.throws(
      () =>
        assertOneKeyDiff(files, {
          path: 'spokes/acme/values.yaml',
          family: 'openai',
          model: 'openai/gpt-5.5',
        }),
      (e) => e.status === 409,
      why,
    );
  // The patch must set the key to the saved model, not just touch the key line.
  assert.throws(
    () =>
      assertOneKeyDiff(ok, {
        path: 'spokes/acme/values.yaml',
        family: 'openai',
        model: 'openai/gpt-4.1',
      }),
    (e) => e.status === 409,
  );
});

test('saveDefaultModel: the same C90.1 checks, then one non-draft PR merged when green under the hub-agent grant; audit has model, file, PR, no email', async () => {
  clearMergeClassesCache();
  const { audit, github, status } = saveRig();
  await status.put('acme', pickerReport(), sidecar());
  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  const opened = github.opened[0];
  assert.equal(opened.draft, false, 'the Save never leaves a draft');
  assert.equal(opened.branch, 'model-auth/acme/openai-model-save');
  assert.equal(opened.base, 'main');
  assert.deepEqual(Object.keys(opened.files).sort(), [
    'spokes/acme/egress-allowlist.yaml',
    'spokes/acme/values.yaml',
  ]);
  assert.equal(
    opened.files['spokes/acme/values.yaml'],
    VALUES.replace('openai/gpt-5.6-sol', 'openai/gpt-5.5'),
  );
  assert.match(opened.files['spokes/acme/egress-allowlist.yaml'], /- \.openai\.com/);
  assert.match(
    opened.title,
    /^model-auth\(spoke acme\): openai subscription default -> openai\/gpt-5\.5$/,
  );
  assert.match(opened.body, /does not change the hub gateway file/);
  assert.ok(!opened.body.includes(EMAIL));
  assert.deepEqual(
    { ...out, pr: { ...out.pr, url: undefined } },
    {
      slug: 'acme',
      family: 'openai',
      model: 'openai/gpt-5.5',
      from: 'openai/gpt-5.6-sol',
      currentModel: 'openai/gpt-5.6-sol',
      requestedModel: 'openai/gpt-5.5',
      path: 'spokes/acme/values.yaml',
      key: 'sidecar.modelAuthChain.openaiModel',
      target: 'spoke',
      seats: [],
      unchanged: [],
      pr: {
        number: 41,
        url: undefined,
        branch: 'model-auth/acme/openai-model-save',
        sha: 'sha-1',
        reused: false,
        draft: false,
      },
      merged: true,
      mergeSha: 'merge-41',
      mergeClass: 'b',
      approval: 'hub-agent-policy',
      state: 'merged',
      applied: false,
      reconciled: false,
      outstanding: [],
      continueOutsideRequest: false,
    },
  );
  assert.deepEqual(
    github.mergeCalls,
    [{ repo: 'org/fleet', number: 41, method: 'squash', sha: 'sha-1' }],
    'merged at exactly the pushed head',
  );
  const ev = audit.events.find((e) => e.event === 'model-auth.default-model.saved');
  assert.equal(ev.actor, 'human:casey@brightwire.example.test via pulse');
  assert.equal(ev.data.model, 'openai/gpt-5.5');
  assert.equal(ev.data.path, 'spokes/acme/values.yaml');
  assert.equal(ev.data.pr.number, 41);
  assert.equal(ev.data.merged, true);
  noSecrets(audit.events);
  // The same C90.1 refusals as the proposal: current, off-list, unknown to the gateway, unreadable list, bad ref.
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.6-sol' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /already/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-4.1' }, HUMAN_ADMIN),
    (e) => e.status === 422 && /not in the signed-in/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-6.1-sol' }, HUMAN_ADMIN),
    (e) => e.status === 422 && /gateway version/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'xai', model: 'xai/grok-4.8' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /could not be read/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 400,
  );
  assert.equal(github.opened.length, 1, 'no second PR for a refused save');
  clearMergeClassesCache();
});

test('saveDefaultModel: the hub writes hub/agents-values.yaml and names the seats; spokes stay on spokes/<slug>/values.yaml', async () => {
  clearMergeClassesCache();
  const hubValues =
    'sidecar:\n  modelAuthChain:\n    enabled: true\n    openaiModel: openai/gpt-5.6-sol\n    xaiModel: xai/grok-4.7\n';
  const { pool, audit, directives, tenants } = rig();
  const github = new SaveFakeGitHub({
    files: {
      'main:hub/agents-values.yaml': hubValues,
      'main:spokes/acme/values.yaml': VALUES,
      'main:policies/merge-classes.yaml': POLICY_GRANT,
    },
  });
  const status = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    hubSlug: 'hub',
    mergeWaitSeconds: 0,
    mergePollSeconds: 1,
    sleep: async () => {},
  });
  const report = pickerReport();
  report.agents[0].chain = ['openai/gpt-5.6-sol', 'litellm/default'];
  report.agents.push(
    {
      agentId: 'sonya-support',
      chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol', 'litellm/default'],
      providers: [],
    },
    { agentId: 'engineering', chain: ['litellm/default'], providers: [] },
    { agentId: 'coder', chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol'], providers: [] },
  );
  await status.put('hub', report, sidecar('hub'));
  const out = await status.saveDefaultModel(
    'hub',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  const opened = github.opened[0];
  assert.deepEqual(Object.keys(opened.files), ['hub/agents-values.yaml']);
  assert.equal(opened.files['hub/agents-values.yaml'].includes('spokes/'), false);
  assert.equal(
    opened.files['hub/agents-values.yaml'],
    hubValues.replace('openaiModel: openai/gpt-5.6-sol', 'openaiModel: openai/gpt-5.5'),
  );
  assert.match(opened.files['hub/agents-values.yaml'], /xaiModel: xai\/grok-4\.7/);
  assert.match(
    opened.title,
    /^model-auth\(hub gateway\): openai subscription default -> openai\/gpt-5\.5$/,
  );
  assert.match(opened.body, /Target: hub gateway \(`hub`\)/);
  assert.match(opened.body, /does not change a spoke/);
  assert.match(opened.body, /\| File \| hub\/agents-values\.yaml \|/);
  assert.match(opened.body, /\| Seats \| main, sonya-support, engineering \|/);
  assert.match(opened.body, /coder \(pinned chain\)/);
  assert.match(opened.body, /LiteLLM fallback tail is not edited/);
  assert.match(opened.body, /Rollback: save the From model again/);
  assert.equal(opened.body.includes('spokes/'), false);
  assert.equal(out.target, 'hub');
  assert.equal(out.path, 'hub/agents-values.yaml');
  assert.deepEqual(out.seats, ['main', 'sonya-support', 'engineering']);
  assert.deepEqual(out.unchanged, ['coder (pinned chain)']);
  assert.equal(out.merged, true);
  assert.deepEqual(
    audit.events.find((e) => e.event === 'model-auth.default-model.saved').data.seats,
    ['main', 'sonya-support', 'engineering'],
  );
  // Unreadable catalogue, an unknown model, and a model the gateway does not list stay refused.
  await assert.rejects(
    status.saveDefaultModel('hub', { family: 'xai', model: 'xai/grok-4.8' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /could not be read \(not-readable\)/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel('hub', { family: 'openai', model: 'openai/gpt-4.1' }, HUMAN_ADMIN),
    (e) => e.status === 422 && /not in the signed-in/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel('hub', { family: 'openai', model: 'openai/gpt-6.1-sol' }, HUMAN_ADMIN),
    (e) => e.status === 422 && /gateway version/.test(e.message),
  );
  assert.equal(github.opened.length, 1, 'a refused hub save opens no second pull request');
  clearMergeClassesCache();
});

test('subscription egress hosts are the hub verification list, added only when a spoke allowlist lacks them', () => {
  assert.deepEqual(subscriptionEgressHosts('openai'), ['.openai.com', '.chatgpt.com']);
  assert.deepEqual(subscriptionEgressHosts('xai'), ['.x.ai']);
  const template = [
    'egress:',
    '  allowlist:',
    '    - class: source-control',
    '      hosts:',
    '        - .github.com',
    '    # >>> axle-generated: teams',
    '    # <<< axle-generated: teams',
    '',
  ].join('\n');
  const added = ensureSubscriptionEgress(template, 'openai');
  assert.deepEqual(added.added, ['.openai.com', '.chatgpt.com']);
  assert.match(added.text, /class: openai-subscription/);
  assert.ok(
    added.text.indexOf('class: openai-subscription') < added.text.indexOf('axle-generated: teams'),
  );
  assert.match(added.text, /class: source-control/);
  const again = ensureSubscriptionEgress(added.text, 'openai');
  assert.deepEqual(again.added, []);
  assert.equal(again.text, added.text.endsWith('\n') ? added.text : `${added.text}\n`);
  assert.equal(assertDefaultModelTarget('acme', undefined, 'hub'), 'spoke');
  assert.equal(assertDefaultModelTarget('hub', 'hub', 'hub'), 'hub');
  assert.throws(
    () => assertDefaultModelTarget('acme', 'hub', 'hub'),
    (e) => e.status === 409 && /does not write the hub gateway file/.test(e.message),
  );
  assert.throws(
    () => assertDefaultModelTarget('hub', 'spoke', 'hub'),
    (e) => e.status === 409 && /does not match the hub gateway/.test(e.message),
  );
});

test('default-model save: hub target, spoke target, and missing auth do not silently use the hub file', async () => {
  clearMergeClassesCache();
  const allow = [
    'egress:',
    '  allowlist:',
    '    - class: source-control',
    '      hosts:',
    '        - .github.com',
    '',
  ].join('\n');
  const { pool, audit, directives, tenants } = rig();
  const github = new SaveFakeGitHub({
    files: {
      'main:hub/agents-values.yaml':
        'sidecar:\n  modelAuthChain:\n    openaiModel: openai/gpt-5.6-sol\n',
      'main:spokes/acme/values.yaml': VALUES,
      'main:spokes/acme/egress-allowlist.yaml': allow,
      'main:policies/merge-classes.yaml': POLICY_GRANT,
    },
  });
  const status = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    hubSlug: 'hub',
    mergeWaitSeconds: 0,
    mergePollSeconds: 1,
    sleep: async () => {},
  });
  await status.put('hub', pickerReport(), sidecar('hub'));
  await status.put('acme', pickerReport(), sidecar());
  const hubOut = await status.saveDefaultModel(
    'hub',
    { family: 'openai', model: 'openai/gpt-5.5', target: 'hub' },
    HUMAN_ADMIN,
  );
  assert.equal(hubOut.target, 'hub');
  assert.equal(hubOut.path, 'hub/agents-values.yaml');
  assert.deepEqual(Object.keys(github.opened[0].files), ['hub/agents-values.yaml']);
  assert.match(github.opened[0].title, /hub gateway/);
  assert.equal(github.opened[0].body.includes('spokes/'), false);

  const spokeOut = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5', target: 'spoke' },
    HUMAN_ADMIN,
  );
  assert.equal(spokeOut.target, 'spoke');
  assert.equal(spokeOut.path, 'spokes/acme/values.yaml');
  assert.equal(spokeOut.merged, true);
  const spokeFiles = github.opened[1].files;
  assert.deepEqual(Object.keys(spokeFiles).sort(), [
    'spokes/acme/egress-allowlist.yaml',
    'spokes/acme/values.yaml',
  ]);
  assert.match(spokeFiles['spokes/acme/egress-allowlist.yaml'], /class: source-control/);
  assert.match(spokeFiles['spokes/acme/egress-allowlist.yaml'], /class: openai-subscription/);
  assert.match(spokeFiles['spokes/acme/egress-allowlist.yaml'], /- \.openai\.com/);
  assert.match(spokeFiles['spokes/acme/egress-allowlist.yaml'], /- \.chatgpt\.com/);
  assert.match(github.opened[1].title, /spoke acme/);
  assert.match(github.opened[1].body, /does not change the hub gateway file/);
  assert.equal(github.opened[1].files['hub/agents-values.yaml'], undefined);

  await assert.rejects(
    status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5', target: 'hub' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /does not write the hub gateway file/.test(e.message),
  );
  await status.put(
    'quiet',
    validateStatusInput({
      reportedAt: new Date().toISOString(),
      agents: [{ agentId: 'main', providers: [] }],
    }),
    sidecar('quiet'),
  );
  await assert.rejects(
    status.proposeDefaultModel(
      'quiet',
      { family: 'openai', model: 'openai/gpt-5.5', target: 'spoke' },
      hub,
    ),
    (e) =>
      e.status === 409 &&
      /spoke gateway quiet/.test(e.message) &&
      /LiteLLM default alias/.test(e.message) &&
      /No hub credential is copied/.test(e.message),
  );
  await assert.rejects(
    status.saveDefaultModel(
      'quiet',
      { family: 'openai', model: 'openai/gpt-5.5', target: 'spoke' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /LiteLLM default alias/.test(e.message),
  );
  assert.equal(
    github.opened.length,
    2,
    'a missing-auth or mismatched target opens no pull request',
  );
  assert.ok(
    !github.opened.some(
      (opened) => opened.files['hub/agents-values.yaml'] && opened.title.includes('spoke'),
    ),
  );
  clearMergeClassesCache();
});

test('saveDefaultModel: a wider fleet diff (another key or another file) is refused and never merged', async () => {
  clearMergeClassesCache();
  const wider = [
    {
      filename: 'spokes/acme/values.yaml',
      status: 'modified',
      patch:
        '@@ -2,3 +2,4 @@\n   modelAuthChain:\n-    openaiModel: openai/gpt-5.6-sol\n+    openaiModel: openai/gpt-5.5\n+    xaiToolCap: 900\n     enabled: true',
    },
  ];
  const { audit, github, status } = saveRig({ prFileDetails: { 41: wider } });
  await status.put('acme', pickerReport(), sidecar());
  await assert.rejects(
    status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /more than the one subscription model key/.test(e.message),
  );
  assert.equal(github.mergeCalls.length, 0, 'the wider diff is not merged by this path');
  assert.equal(github.prs.get(41).state, 'open', 'the pull request is left open, unmerged');
  assert.ok(!audit.events.some((e) => e.event === 'model-auth.default-model.saved'));
  clearMergeClassesCache();

  const twoFiles = [
    {
      filename: 'spokes/acme/values.yaml',
      status: 'modified',
      patch: '-    openaiModel: openai/gpt-5.6-sol\n+    openaiModel: openai/gpt-5.5',
    },
    {
      filename: 'policies/merge-classes.yaml',
      status: 'modified',
      patch: '-unlisted: b\n+unlisted: a',
    },
  ];
  const two = saveRig({ prFileDetails: { 41: twoFiles } });
  await two.status.put('acme', pickerReport(), sidecar());
  await assert.rejects(
    two.status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /must change only/.test(e.message),
  );
  assert.equal(two.github.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('saveDefaultModel: no grant, failed checks, or a moved head refuses; pending checks leave the PR open with the reason; green after a wait merges', async () => {
  clearMergeClassesCache();
  const noGrant = saveRig({ policy: POLICY_NO_GRANT });
  await noGrant.status.put('acme', pickerReport(), sidecar());
  await assert.rejects(
    noGrant.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 403 && /hub agents do not merge/.test(e.message),
  );
  assert.equal(noGrant.github.mergeCalls.length, 0);
  clearMergeClassesCache();

  const red = saveRig({ checks: { pending: 0, failed: 1, total: 2, names: ['fleet-ci'] } });
  await red.status.put('acme', pickerReport(), sidecar());
  await assert.rejects(
    red.status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /checks failed/.test(e.message),
  );
  assert.equal(red.github.mergeCalls.length, 0);
  clearMergeClassesCache();

  // Pending past a zero wait: nothing merged, the PR stays open (not a draft), the reason names the checks.
  const pending = saveRig({ checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] } });
  await pending.status.put('acme', pickerReport(), sidecar());
  const held = await pending.status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(held.merged, false);
  assert.equal(held.pr.draft, false);
  assert.match(held.reason, /checks are still pending/);
  assert.equal(pending.github.mergeCalls.length, 0);
  assert.equal(pending.github.prs.get(41).state, 'open');
  assert.equal(
    pending.audit.events.find((e) => e.event === 'model-auth.default-model.saved').data.merged,
    false,
  );
  clearMergeClassesCache();

  // Pending once, then green inside the wait: the loop merges at the same head.
  let polls = 0;
  const flipsGreen = saveRig({
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    checks: (repo, sha) =>
      polls++ === 0
        ? { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] }
        : { pending: 0, failed: 0, total: 2, names: ['fleet-ci'] },
    waitSeconds: 60,
  });
  await flipsGreen.status.put('acme', pickerReport(), sidecar());
  const green = await flipsGreen.status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(green.merged, true);
  assert.deepEqual(flipsGreen.github.mergeCalls, [
    { repo: 'org/fleet', number: 41, method: 'squash', sha: 'sha-1' },
  ]);
  clearMergeClassesCache();

  // A head that moved after the push is never merged.
  const moved = saveRig();
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  moved.github.prMutator = (n, pr) => {
    pr.headSha = 'sha-moved';
  };
  await moved.status.put('acme', pickerReport(), sidecar());
  await assert.rejects(
    moved.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    ),
    (e) => e.status === 409 && /head moved/.test(e.message),
  );
  assert.equal(moved.github.mergeCalls.length, 0);
  clearMergeClassesCache();
});

test('HTTP (Casey 2026-11-19): the Save is the hub-realm hub-admin human only; tenant, hub agent and hub token are 403, and the human save merges', async () => {
  clearMergeClassesCache();
  const { audit, github, status } = saveRig();
  await status.put('acme', pickerReport(), sidecar());
  await withServer(
    async ({ call }) => {
      const save = { family: 'openai', model: 'openai/gpt-5.5' };
      for (const [tok, label] of [
        [acmeTok.token, 'own-slug tenant'],
        [otherTok.token, 'other-slug tenant'],
        [agent.token, 'hub agent'],
        [HUB, 'hub token'],
        [
          mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' })),
          'tenant-realm human',
        ],
      ]) {
        assert.equal(
          (await call(tok, 'POST', '/api/tenants/acme/model-auth/default-model/save', save)).status,
          403,
          label,
        );
      }
      const human = mint(hubKey, claims());
      const res = await call(
        human,
        'POST',
        '/api/tenants/acme/model-auth/default-model/save',
        save,
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.merged, true);
      assert.equal(res.body.pr.draft, false);
      assert.equal(res.body.model, 'openai/gpt-5.5');
      assert.equal(res.body.mergeSha, 'merge-41');
      assert.deepEqual(github.mergeCalls, [
        { repo: 'org/fleet', number: 41, method: 'squash', sha: 'sha-1' },
      ]);
      // A refused check (already the default) answers 409 without another PR.
      assert.equal(
        (
          await call(human, 'POST', '/api/tenants/acme/model-auth/default-model/save', {
            family: 'openai',
            model: 'openai/gpt-5.6-sol',
          })
        ).status,
        409,
      );
      assert.equal(github.opened.length, 1);
      noSecrets(audit.events);
    },
    { modelAuth: status },
  );
  clearMergeClassesCache();
});

test('default-model picker and mutations refuse non-working auth states (expired, missing, unknown, auth_permanent, cooldown) even when cached model lists are present', async () => {
  const now = Date.parse('2026-12-09T20:19:00Z');
  for (const [label, over] of [
    ['expired', { status: 'expired' }],
    ['missing', { status: 'missing' }],
    ['unknown', { status: 'unknown' }],
    ['auth_permanent', { status: 'ok', health: { disabledReason: 'auth_permanent' } }],
    [
      'cooldown',
      {
        status: 'ok',
        health: {
          cooldownUntil: new Date(now + 300_000).toISOString(),
          disabledReason: 'rate_limit',
        },
      },
    ],
  ]) {
    const r = pickerReport(over, { now });
    const pk = pickerFor(r.agents, 'openai', now);
    assert.equal(pk.readable, false, `${label}: pickerFor must reject non-working auth`);
    assert.match(pk.reason, /no working openai subscription auth/i, `${label}: picker reason`);

    const { pool, audit, directives, tenants } = rig();
    const github = new SaveFakeGitHub({
      files: {
        'main:spokes/acme/values.yaml': VALUES,
        'main:policies/merge-classes.yaml': POLICY_GRANT,
      },
    });
    const status = new ModelAuthStatus({
      pool,
      audit,
      directives,
      tenants,
      github,
      fleet: { repo: 'org/fleet', base: 'main' },
      now: () => now,
    });
    await status.put('acme', r, sidecar('acme'));
    await assert.rejects(
      status.proposeDefaultModel(
        'acme',
        { family: 'openai', model: 'openai/gpt-5.5' },
        sidecar('acme'),
      ),
      (e) =>
        e.status === 409 &&
        /spoke gateway acme has no working openai subscription auth/i.test(e.message),
      `${label}: proposeDefaultModel must refuse 409`,
    );
    await assert.rejects(
      status.saveDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
      (e) =>
        e.status === 409 &&
        /spoke gateway acme has no working openai subscription auth/i.test(e.message),
      `${label}: saveDefaultModel must refuse 409`,
    );
    assert.equal((github.opened || []).length, 0, `${label}: no PR opened`);
  }
});

// ---- connect a spoke that never signed in ----

const ALLOWLIST =
  'egress:\n  allowlist:\n    - class: microsoft-teams\n      hosts:\n        - .botframework.com\n';
const DENIED = (host) => ({ host, ok: false, reason: 'denied' });
const OK_HOST = (host) => ({ host, ok: true });
const SEATS = [
  { agentId: 'main', policy: 'subscription', model: 'litellm/default' },
  { agentId: 'engineering', policy: 'coding', model: 'litellm/default' },
  { agentId: 'counsel', policy: 'pinned', model: 'litellm/claude-opus-5-high' },
];
/** What a spoke that supports OpenAI and never signed in reports: LiteLLM only, so no provider row at all. */
const neverConnected = ({
  hosts = ['auth.openai.com', 'chatgpt.com'].map(DENIED),
  now = Date.now(),
} = {}) =>
  validateStatusInput(
    {
      reportedAt: new Date(now).toISOString(),
      agents: [{ agentId: 'main', chain: ['litellm/default'], providers: [] }],
      capabilities: [
        {
          family: 'openai',
          egress: hosts ? { checkedAt: new Date(now).toISOString(), hosts } : undefined,
        },
      ],
      seats: SEATS,
    },
    { nowMs: now },
  );

function connectRig({ allowlist = ALLOWLIST, ...over } = {}) {
  const r = saveRig(over);
  if (allowlist !== null) r.github.files['main:spokes/acme/egress-allowlist.yaml'] = allowlist;
  return r;
}

test('status report: capabilities and seats are validated, bounded and stored; an older report stores "not reported"', async () => {
  const input = neverConnected();
  assert.deepEqual(input.capabilities, [
    {
      family: 'openai',
      egress: {
        checkedAt: input.reportedAt,
        hosts: [DENIED('auth.openai.com'), DENIED('chatgpt.com')],
      },
    },
  ]);
  assert.deepEqual(input.seats, SEATS);
  // Unknown keys are dropped; a family with no probe keeps only its name.
  const loose = validateStatusInput({
    reportedAt: new Date().toISOString(),
    agents: [],
    capabilities: [{ family: 'xai', token: 'sk-secret', egress: null }],
    seats: [{ agentId: 'main', policy: 'kept', secret: 'sk-secret' }],
  });
  assert.deepEqual(loose.capabilities, [{ family: 'xai' }]);
  assert.deepEqual(loose.seats, [{ agentId: 'main', policy: 'kept' }]);
  const base = { reportedAt: new Date().toISOString(), agents: [] };
  for (const [bad, why] of [
    [{ capabilities: 'openai' }, 'not a list'],
    [{ capabilities: [{ family: 'litellm' }] }, 'unknown family'],
    [{ capabilities: [{ family: 'openai' }, { family: 'openai' }] }, 'repeated family'],
    [
      { capabilities: [{ family: 'openai', egress: { hosts: [OK_HOST('a.example')] } }] },
      'no checkedAt',
    ],
    [
      {
        capabilities: [{ family: 'openai', egress: { checkedAt: base.reportedAt, hosts: [] } }],
      },
      'no hosts',
    ],
    [
      {
        capabilities: [
          {
            family: 'openai',
            egress: {
              checkedAt: base.reportedAt,
              hosts: [{ host: 'https://evil.example/x', ok: true }],
            },
          },
        ],
      },
      'a URL is not a host',
    ],
    [
      {
        capabilities: [
          {
            family: 'openai',
            egress: {
              checkedAt: base.reportedAt,
              hosts: [{ host: 'a.example', ok: false, reason: 'because' }],
            },
          },
        ],
      },
      'unknown reason',
    ],
    [{ seats: 'main' }, 'seats not a list'],
  ])
    assert.throws(
      () => validateStatusInput({ ...base, ...bad }),
      (e) => e.status === 400,
      why,
    );
  // Seats are display data: an odd seat is dropped and never costs the rest of the report (the sign-in state).
  assert.deepEqual(
    validateStatusInput({
      ...base,
      seats: [
        { agentId: 'Research.Lead', policy: 'kept' },
        { agentId: 'main', policy: 'vip' },
        null,
        { agentId: 'main', policy: 'subscription', model: 'x'.repeat(161) },
        { agentId: 'main', policy: 'kept' },
        { agentId: 'engineering', policy: 'coding', model: 'litellm/coding' },
      ],
    }).seats,
    [
      { agentId: 'main', policy: 'subscription' },
      { agentId: 'engineering', policy: 'coding', model: 'litellm/coding' },
    ],
  );
  assert.equal(
    validateStatusInput({
      ...base,
      seats: Array.from({ length: 80 }, (_, i) => ({ agentId: `a${i}`, policy: 'kept' })),
    }).seats.length,
    64,
  );
  // hub-assistant has no gateway: the fields are not stored for it.
  assert.equal(
    validateStatusInput(
      { ...base, capabilities: [{ family: 'openai' }], seats: [] },
      { target: 'hub-assistant' },
    ).capabilities,
    undefined,
  );

  const { status } = rig();
  await status.put('acme', input, sidecar());
  const view = await status.read('acme');
  assert.deepEqual(view.capabilities, input.capabilities);
  assert.deepEqual(view.seats, SEATS);
  assert.equal(view.management, 'spoke');
  // A later report from an older sidecar does not keep the stale probe.
  await status.put(
    'acme',
    validateStatusInput({ reportedAt: new Date().toISOString(), agents: [] }),
    sidecar(),
  );
  const older = await status.read('acme');
  assert.equal(older.capabilities, null);
  assert.equal(older.seats, null);
});

test('seats: the reconciler report wins; without it the chains are read; Engineering keeps its coding policy', () => {
  assert.deepEqual(seatSummary([], SEATS), {
    source: 'reported',
    inherits: ['main'],
    separate: [
      {
        agentId: 'engineering',
        policy: 'coding',
        note: 'coding seat; stays on the coding alias',
        model: 'litellm/default',
      },
      {
        agentId: 'counsel',
        policy: 'pinned',
        note: 'pinned chain',
        model: 'litellm/claude-opus-5-high',
      },
    ],
  });
  const agents = [
    { agentId: 'main', chain: ['openai/gpt-5.6-sol', 'litellm/default'], providers: [] },
    { agentId: 'engineering', chain: ['litellm/default'], providers: [] },
    { agentId: 'counsel', chain: ['anthropic/claude'], providers: [] },
  ];
  const derived = seatSummary(agents, null);
  assert.equal(derived.source, 'derived');
  assert.deepEqual(derived.inherits, ['main', 'engineering']);
  assert.deepEqual(
    derived.separate.map((x) => [x.agentId, x.policy]),
    [['counsel', 'pinned']],
  );
  assert.deepEqual(seatSummary([], null), { source: 'unknown', inherits: [], separate: [] });
  assert.deepEqual(subscriptionSeatEffect(agents, SEATS), {
    affected: ['main'],
    unchanged: ['engineering (coding seat; stays on the coding alias)', 'counsel (pinned chain)'],
  });
});

test('connect preflight: blocked -> scoped change -> rollout pending -> ok, from the probe and the fleet allowlist', async () => {
  clearMergeClassesCache();
  const { status, github } = connectRig();
  // Nothing reported yet: supported is unknown, the fleet allowlist already says the hosts are missing.
  const cold = await status.connectPreflight('acme', { family: 'openai' });
  assert.equal(cold.supported, null);
  assert.equal(cold.connection, 'not-connected');
  assert.equal(cold.egress.state, 'blocked');
  assert.equal(cold.egress.live, null);
  assert.equal(cold.ready, false);
  assert.equal(cold.stale, true);

  await status.put('acme', neverConnected(), sidecar());
  const blocked = await status.connectPreflight('acme', { family: 'openai' });
  assert.equal(blocked.target, 'spoke');
  assert.equal(blocked.supported, true);
  assert.equal(blocked.connection, 'not-connected');
  assert.equal(blocked.agentId, 'main');
  assert.equal(blocked.stale, false);
  assert.equal(blocked.egress.state, 'blocked');
  assert.deepEqual(blocked.egress.required, ['.openai.com', '.chatgpt.com']);
  assert.deepEqual(blocked.egress.refused, ['auth.openai.com', 'chatgpt.com']);
  assert.deepEqual(blocked.egress.fleet, {
    path: 'spokes/acme/egress-allowlist.yaml',
    missing: ['.openai.com', '.chatgpt.com'],
    exists: true,
  });
  assert.equal(blocked.egress.changeAvailable, true);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.seats.inherits, ['main']);
  assert.deepEqual(
    blocked.seats.separate.map((x) => x.agentId),
    ['engineering', 'counsel'],
  );
  // xAI is not served by this image.
  const xai = await status.connectPreflight('acme', { family: 'xai' });
  assert.equal(xai.supported, false);
  assert.equal(xai.ready, false);

  // The fleet change merged, the spoke has not rolled out: the proxy still refuses.
  github.files['main:spokes/acme/egress-allowlist.yaml'] = ensureSubscriptionEgress(
    ALLOWLIST,
    'openai',
  ).text;
  const pending = await status.connectPreflight('acme', { family: 'openai' });
  assert.equal(pending.egress.state, 'rollout-pending');
  assert.equal(pending.egress.changeAvailable, false);
  assert.equal(pending.ready, false);

  // After rollout the next report's probe passes: the admin may continue.
  await status.put(
    'acme',
    neverConnected({ hosts: ['auth.openai.com', 'chatgpt.com'].map(OK_HOST) }),
    sidecar(),
  );
  const ok = await status.connectPreflight('acme', { family: 'openai' });
  assert.equal(ok.egress.state, 'ok');
  assert.deepEqual(ok.egress.refused, []);
  assert.equal(ok.ready, true);

  // Admitted but not reached is not a policy block: the admin is told, and may try.
  await status.put(
    'acme',
    neverConnected({
      hosts: [OK_HOST('auth.openai.com'), { host: 'chatgpt.com', ok: false, reason: 'timeout' }],
    }),
    sidecar(),
  );
  const flaky = await status.connectPreflight('acme', { family: 'openai' });
  assert.equal(flaky.egress.state, 'unreachable');
  assert.deepEqual(flaky.egress.failing, ['chatgpt.com']);
  assert.equal(flaky.ready, true);

  // No probe (no proxy to ask) and a complete fleet allowlist: unknown, not blocked.
  await status.put('acme', neverConnected({ hosts: null }), sidecar());
  const unknown = await status.connectPreflight('acme', { family: 'openai' });
  assert.equal(unknown.egress.state, 'unknown');
  assert.equal(unknown.ready, true);

  // A signed-in spoke reads as connected.
  await status.put('acme', pickerReport(), sidecar());
  assert.equal(
    (await status.connectPreflight('acme', { family: 'openai' })).connection,
    'connected',
  );
  // The hub gateway has no spoke allowlist.
  const hubPre = await status.connectPreflight('hub', { family: 'openai' });
  assert.equal(hubPre.target, 'hub');
  assert.equal(hubPre.egress.fleet, null);
  await assert.rejects(
    status.connectPreflight('acme', { family: 'litellm' }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    status.connectPreflight('hub-assistant', { family: 'openai' }),
    (e) => e.status === 400,
  );
  clearMergeClassesCache();
});

test('scoped egress change: one pull request, only the subscription host class, merged when green; audit has no email', async () => {
  clearMergeClassesCache();
  const { status, github, audit } = connectRig();
  await status.put('acme', neverConnected(), sidecar());
  const out = await status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN);
  const opened = github.opened[0];
  assert.equal(opened.draft, false);
  assert.equal(opened.branch, 'model-auth/acme/openai-egress');
  assert.deepEqual(Object.keys(opened.files), ['spokes/acme/egress-allowlist.yaml']);
  const text = opened.files['spokes/acme/egress-allowlist.yaml'];
  assert.ok(text.startsWith(ALLOWLIST), 'existing host classes are kept byte for byte');
  assert.match(
    text,
    /- class: openai-subscription\n {6}hosts:\n {8}- \.openai\.com\n {8}- \.chatgpt\.com\n/,
  );
  assert.equal(opened.title, 'model-auth(spoke acme): allow openai subscription hosts');
  assert.match(opened.body, /changes only `spokes\/acme\/egress-allowlist\.yaml`/);
  assert.match(opened.body, /No credential is copied, and no model is changed/);
  assert.equal(out.merged, true);
  assert.equal(out.mergeSha, 'merge-41');
  assert.equal(out.mergeClass, 'b');
  assert.equal(out.approval, 'hub-agent-policy');
  assert.deepEqual(out.added, ['.openai.com', '.chatgpt.com']);
  assert.equal(out.created, false);
  assert.deepEqual(github.mergeCalls, [
    { repo: 'org/fleet', number: 41, method: 'squash', sha: 'sha-1' },
  ]);
  const ev = audit.events.find((e) => e.event === 'model-auth.egress.saved');
  assert.equal(ev.actor, 'human:casey@brightwire.example.test via pulse');
  assert.equal(ev.subject, 'openai');
  assert.deepEqual(ev.data.added, ['.openai.com', '.chatgpt.com']);
  assert.equal(ev.data.pr.number, 41);
  noSecrets(audit.events);

  // Already listed: refused, no second pull request.
  github.files['main:spokes/acme/egress-allowlist.yaml'] = text;
  await assert.rejects(
    status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /already lists/.test(e.message),
  );
  await assert.rejects(
    status.saveSubscriptionEgress('hub', { family: 'openai' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /hub gateway/.test(e.message),
  );
  await assert.rejects(
    status.saveSubscriptionEgress('acme', { family: 'litellm' }, HUMAN_ADMIN),
    (e) => e.status === 400,
  );
  assert.equal(github.opened.length, 1);
  clearMergeClassesCache();
});

test('scoped egress change: a wider diff, no grant or failed checks refuse; pending checks leave it open; an absent file is created and said so', async () => {
  clearMergeClassesCache();
  // GitHub shows another file in the pull request: never merged.
  const wide = connectRig({
    prFileDetails: {
      41: [
        {
          filename: 'spokes/acme/egress-allowlist.yaml',
          patch:
            '+    - class: openai-subscription\n+      hosts:\n+        - .openai.com\n+        - .chatgpt.com',
        },
        { filename: 'spokes/acme/values.yaml', patch: '+budgets: {}' },
      ],
    },
  });
  await assert.rejects(
    wide.status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /must change only/.test(e.message),
  );
  assert.equal(wide.github.mergeCalls.length, 0);
  // The same file, but a host that is not this family's.
  const extra = connectRig({
    prFileDetails: {
      41: [
        {
          filename: 'spokes/acme/egress-allowlist.yaml',
          patch:
            '+    - class: openai-subscription\n+      hosts:\n+        - .openai.com\n+        - .chatgpt.com\n+        - .evil.example',
        },
      ],
    },
  });
  clearMergeClassesCache();
  await assert.rejects(
    extra.status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN),
    (e) => e.status === 409 && /more than the subscription hosts/.test(e.message),
  );
  assert.equal(extra.github.mergeCalls.length, 0);
  assert.throws(
    () =>
      assertEgressOnlyDiff([], {
        path: 'spokes/acme/egress-allowlist.yaml',
        family: 'openai',
        hosts: ['.openai.com'],
      }),
    (e) => e.status === 409,
  );

  clearMergeClassesCache();
  const noGrant = connectRig({ policy: POLICY_NO_GRANT });
  await assert.rejects(
    noGrant.status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN),
    (e) => e.status === 403,
  );
  assert.equal(noGrant.github.mergeCalls.length, 0);

  clearMergeClassesCache();
  const red = connectRig({ checks: { pending: 0, failed: 1, total: 2, names: ['fleet-ci'] } });
  await assert.rejects(
    red.status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN),
    (e) => e.status === 409 || e.status === 403,
  );
  assert.equal(red.github.mergeCalls.length, 0);

  clearMergeClassesCache();
  const slow = connectRig({ checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] } });
  const pending = await slow.status.saveSubscriptionEgress(
    'acme',
    { family: 'openai' },
    HUMAN_ADMIN,
  );
  assert.equal(pending.merged, false);
  assert.match(pending.reason, /checks are still pending/);
  assert.equal(slow.github.mergeCalls.length, 0);
  // Approving again while the checks run reuses the open pull request: no second push, so the checks are not
  // restarted, and the same head merges once they are green.
  const openPr = slow.github.prs.get(pending.pr.number);
  slow.github.listPullRequests = async (_repo, { head } = {}) =>
    head === 'org:model-auth/acme/openai-egress'
      ? [
          {
            number: openPr.number,
            url: openPr.url,
            headRef: openPr.branch,
            headSha: openPr.headSha,
            headRepo: 'org/fleet',
          },
        ]
      : [];
  clearMergeClassesCache();
  const again = await slow.status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN);
  assert.equal(slow.github.opened.length, 1, 'no second push');
  assert.equal(again.pr.number, pending.pr.number);
  assert.equal(again.pr.sha, pending.pr.sha);
  assert.equal(again.merged, false);
  slow.github.checks = { pending: 0, failed: 0, total: 2, names: ['fleet-ci'] };
  clearMergeClassesCache();
  const landed = await slow.status.saveSubscriptionEgress(
    'acme',
    { family: 'openai' },
    HUMAN_ADMIN,
  );
  assert.equal(slow.github.opened.length, 1);
  assert.equal(landed.merged, true);
  assert.deepEqual(
    slow.github.mergeCalls.map((m) => [m.number, m.sha]),
    [[pending.pr.number, pending.pr.sha]],
  );
  // A head that is not the composed file is not reused: the change is pushed again.
  clearMergeClassesCache();
  const drift = connectRig({ checks: { pending: 1, failed: 0, total: 2, names: ['fleet-ci'] } });
  drift.github.listPullRequests = async () => [
    {
      number: 7,
      url: 'https://github.example/org/fleet/pull/7',
      headRef: 'model-auth/acme/openai-egress',
      headSha: 'other',
      headRepo: 'org/fleet',
    },
  ];
  drift.github.files['other:spokes/acme/egress-allowlist.yaml'] = 'allowlist: []\n';
  await drift.status.saveSubscriptionEgress('acme', { family: 'openai' }, HUMAN_ADMIN);
  assert.equal(drift.github.opened.length, 1);

  clearMergeClassesCache();
  const absent = connectRig({ allowlist: null });
  const created = await absent.status.saveSubscriptionEgress(
    'acme',
    { family: 'openai' },
    HUMAN_ADMIN,
  );
  assert.equal(created.created, true);
  assert.equal(created.merged, true);
  assert.match(absent.github.opened[0].body, /creates it/);
  clearMergeClassesCache();
});

test('viewer overview: states, served families and seats; no account, quota, model list or directive', async () => {
  const { status, directives } = rig();
  await status.put('acme', pickerReport(), sidecar());
  await status.put('other', neverConnected(), sidecar('other'));
  await directives.create('acme', login(), hub);
  const { tenants } = await status.overview();
  assert.deepEqual(
    tenants.map((t) => t.slug),
    ['acme', 'hub', 'other'],
  );
  const text = JSON.stringify(tenants);
  for (const leak of [
    EMAIL,
    'accountEmail',
    'lastDirective',
    'gatewayModels',
    '"models"',
    'usage',
    'quota',
  ])
    assert.ok(!text.includes(leak), `overview leaked ${leak}`);
  const acme = tenants.find((t) => t.slug === 'acme');
  assert.deepEqual(acme.agents[0].providers[0], {
    provider: 'openai-codex',
    status: 'ok',
    state: 'ok',
    defaultModel: 'openai/gpt-5.6-sol',
  });
  const other = tenants.find((t) => t.slug === 'other');
  assert.equal(other.capabilities[0].family, 'openai');
  assert.deepEqual(other.seats, SEATS);
  assert.equal(other.management, 'spoke');
});

test('pickers and the spoke Save name the seats that take the default and the ones that keep their own policy', async () => {
  clearMergeClassesCache();
  const { status, github } = saveRig();
  await status.put('acme', { ...pickerReport(), seats: SEATS }, sidecar());
  const pick = await status.pickers('acme');
  assert.deepEqual(pick.seats.inherits, ['main']);
  assert.deepEqual(
    pick.seats.separate.map((x) => `${x.agentId}:${x.policy}`),
    ['engineering:coding', 'counsel:pinned'],
  );
  const out = await status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.deepEqual(out.seats, ['main']);
  assert.deepEqual(out.unchanged, [
    'engineering (coding seat; stays on the coding alias)',
    'counsel (pinned chain)',
  ]);
  const body = github.opened[0].body;
  assert.match(body, /\| Seats \| main \|/);
  assert.match(
    body,
    /\| Unchanged \| engineering \(coding seat; stays on the coding alias\), counsel \(pinned chain\) \|/,
  );
  assert.match(body, /keeps its own model policy/);
  clearMergeClassesCache();
});

test('spokeWrites off: a tenant token keeps reads and refresh, and can no longer sign in, sign out, clear a cooldown or propose a default', async () => {
  clearMergeClassesCache();
  const { pool, audit, directives, tenants } = rig();
  const github = new SaveFakeGitHub({
    files: {
      'main:spokes/acme/values.yaml': VALUES,
      'main:policies/merge-classes.yaml': POLICY_GRANT,
    },
  });
  const status = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    mergeWaitSeconds: 0,
    sleep: async () => {},
    spokeWrites: false,
  });
  await status.put('acme', pickerReport(), sidecar());
  assert.equal((await status.read('acme')).management, 'hub');
  assert.equal((await status.read('hub')).management, 'spoke', 'the hub gateway is not a spoke');
  await assert.rejects(
    status.proposeDefaultModel('acme', { family: 'openai', model: 'openai/gpt-5.5' }, sidecar()),
    (e) => e.status === 403 && /Hub Pulse/.test(e.message),
  );
  assert.equal((github.opened || []).length, 0);
  await withServer(
    async ({ call }) => {
      for (const type of [
        'model-auth-login',
        'model-auth-logout',
        'model-auth-clear-cooldown',
        'model-auth-probe',
      ]) {
        const res = await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
          type,
          reason: 'spoke pulse',
          params:
            type === 'model-auth-login'
              ? { agentId: 'main', authChoice: 'openai/openai-device-code' }
              : type === 'model-auth-logout' || type === 'model-auth-probe'
                ? { agentId: 'main', provider: 'openai' }
                : { agentId: 'main', profileId: 'openai:owner' },
        });
        assert.equal(res.status, 403, type);
        assert.match(res.body.error, /Hub Pulse/);
      }
      // The spoke keeps the status refresh and its own reads.
      const refresh = await call(acmeTok.token, 'POST', '/api/tenants/acme/directives', {
        type: 'model-auth-refresh',
        reason: 'spoke pulse refresh',
        params: {},
      });
      assert.equal(refresh.status, 201);
      const read = await call(acmeTok.token, 'GET', '/api/tenants/acme/model-auth');
      assert.equal(read.status, 200);
      assert.equal(read.body.management, 'hub');
      assert.equal(
        (
          await call(acmeTok.token, 'POST', '/api/tenants/acme/model-auth/default-model', {
            family: 'openai',
            model: 'openai/gpt-5.5',
          })
        ).status,
        403,
      );
      // The hub admin still signs the spoke in.
      const human = mint(hubKey, claims());
      const cancel = await call(
        human,
        'POST',
        `/api/tenants/acme/directives/${refresh.body.id}/cancel`,
        {},
      );
      assert.equal(cancel.status, 200);
      const hubLogin = await call(human, 'POST', '/api/tenants/acme/directives', login());
      assert.equal(hubLogin.status, 201);
      // The spoke cannot cancel the sign-in the hub admin started; the hub admin can.
      const spokeCancel = await call(
        acmeTok.token,
        'POST',
        `/api/tenants/acme/directives/${hubLogin.body.id}/cancel`,
        {},
      );
      assert.equal(spokeCancel.status, 403);
      assert.match(spokeCancel.body.error, /Hub Pulse/);
      assert.equal(
        (await call(human, 'POST', `/api/tenants/acme/directives/${hubLogin.body.id}/cancel`, {}))
          .status,
        200,
      );
    },
    { modelAuth: status },
  );
  clearMergeClassesCache();
});

test('HTTP: preflight for hub readers, the egress change for the hub-admin human only, the overview for any fleet reader', async () => {
  clearMergeClassesCache();
  const { status, github } = connectRig();
  await status.put('acme', neverConnected(), sidecar());
  await withServer(
    async ({ call }) => {
      const human = mint(hubKey, claims());
      const tenantHuman = mint(
        acmeKey,
        claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' }),
      );
      const pre = await call(human, 'GET', '/api/tenants/acme/model-auth/connect?family=openai');
      assert.equal(pre.status, 200);
      assert.equal(pre.body.egress.state, 'blocked');
      assert.equal(pre.body.ready, false);
      assert.equal(
        (await call(HUB, 'GET', '/api/tenants/acme/model-auth/connect?family=openai')).status,
        200,
      );
      assert.equal(
        (await call(agent.token, 'GET', '/api/tenants/acme/model-auth/connect?family=openai'))
          .status,
        200,
      );
      assert.equal((await call(human, 'GET', '/api/tenants/acme/model-auth/connect')).status, 400);
      for (const [tok, label] of [
        [acmeTok.token, 'own-slug tenant'],
        [otherTok.token, 'other-slug tenant'],
        [tenantHuman, 'tenant-realm human'],
      ])
        assert.equal(
          (await call(tok, 'GET', '/api/tenants/acme/model-auth/connect?family=openai')).status,
          403,
          label,
        );

      for (const [tok, label] of [
        [acmeTok.token, 'own-slug tenant'],
        [agent.token, 'hub agent'],
        [HUB, 'hub token'],
        [tenantHuman, 'tenant-realm human'],
      ])
        assert.equal(
          (await call(tok, 'POST', '/api/tenants/acme/model-auth/egress', { family: 'openai' }))
            .status,
          403,
          label,
        );
      assert.equal((github.opened || []).length, 0);
      const change = await call(human, 'POST', '/api/tenants/acme/model-auth/egress', {
        family: 'openai',
      });
      assert.equal(change.status, 200);
      assert.equal(change.body.merged, true);
      assert.deepEqual(change.body.added, ['.openai.com', '.chatgpt.com']);

      const overview = await call(agent.token, 'GET', '/api/fleet/model-auth/overview');
      assert.equal(overview.status, 200);
      assert.ok(
        overview.body.tenants.some(
          (t) => t.slug === 'acme' && t.capabilities?.[0]?.family === 'openai',
        ),
      );
      assert.equal((await call(HUB, 'GET', '/api/fleet/model-auth/overview')).status, 200);
      assert.equal(
        (await call(acmeTok.token, 'GET', '/api/fleet/model-auth/overview')).status,
        403,
      );
    },
    { modelAuth: status },
  );
  clearMergeClassesCache();
});

test('codingRoute uses the runner harness and does not advertise a subscription for cursor or antigravity', () => {
  const row = {
    reportedAt: new Date().toISOString(),
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', status: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const viewFor = (codingHarness, over = {}) =>
    new ModelAuthStatus({
      pool: {},
      audit: {},
      hubSlug: 'hub',
      codingHarness,
      spokeCoding: { enabled: true },
      ...over,
    }).view('spoke-a', row, null, null);
  assert.equal(viewFor('cursor').codingRoute.route, 'litellm');
  assert.equal(viewFor('cursor').codingRoute.model, 'coder');
  assert.equal(viewFor('cursor').codingRoute.reason, 'unsupported');
  assert.equal(viewFor('antigravity').codingRoute.route, 'litellm');
  assert.equal(viewFor('antigravity').codingRoute.model, 'coder');
  assert.equal(viewFor('').codingRoute.route, 'litellm');
  assert.equal(viewFor('claude').codingRoute.route, 'subscription');
  assert.equal(viewFor('claude').codingRoute.model, 'openai/gpt-5.6-terra');
  assert.equal(viewFor('openclaw').codingRoute.route, 'subscription');
});

test('Pulse codingRoute uses the same model, harness, and transport decision as claim', () => {
  const row = {
    reportedAt: new Date().toISOString(),
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', status: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const view = (over) =>
    new ModelAuthStatus({ pool: {}, audit: {}, hubSlug: 'hub', ...over }).view(
      'spoke-a',
      row,
      null,
      null,
    ).codingRoute;
  const litellmModel = view({
    runnerModel: 'litellm/gpt-5.6-sol',
    codingHarness: 'claude',
    spokeCoding: { enabled: true },
  });
  assert.equal(litellmModel.route, 'litellm');
  assert.equal(litellmModel.model, 'litellm/gpt-5.6-sol');
  assert.equal(litellmModel.reason, 'api-model-name');

  const fromCommand = view({
    runnerModel: 'coder',
    codingHarness: '',
    coderCommand: 'claude -p --max-turns 10',
    spokeCoding: { enabled: true },
  });
  assert.equal(fromCommand.route, 'subscription');
  assert.equal(fromCommand.model, 'openai/gpt-5.6-terra');

  const noTransport = view({
    runnerModel: 'coder',
    codingHarness: 'claude',
    spokeCoding: { enabled: false },
    codingGateway: { enabled: false },
  });
  assert.equal(noTransport.route, 'litellm');
  assert.equal(noTransport.model, 'coder');
  assert.equal(noTransport.reason, 'disconnected');

  const hub = new ModelAuthStatus({
    pool: {},
    audit: {},
    hubSlug: 'canary',
    runnerModel: 'coder',
    codingHarness: 'claude',
    codingGateway: { enabled: false },
    spokeCoding: { enabled: true },
  }).view('canary', row, null, null).codingRoute;
  assert.equal(hub.route, 'litellm');
  assert.equal(hub.reason, 'disconnected');

  const noTopology = new ModelAuthStatus({
    pool: {},
    audit: {},
    runnerModel: 'coder',
    codingHarness: 'claude',
    spokeCoding: { enabled: true },
    codingGateway: { enabled: true },
  }).view('spoke-a', row, null, null).codingRoute;
  assert.equal(noTopology.route, 'litellm');
  assert.equal(noTopology.model, 'coder');
  assert.equal(noTopology.reason, 'disconnected');

  const tokenOnly = new GatewayCodingTurn({ url: '', token: 'hub-token' });
  assert.equal(tokenOnly.enabled, false);
  const emptySpoke = new SpokeCodingTurn({ sidecarUrlTemplate: '' });
  assert.equal(emptySpoke.enabled, false);
  const unreadiness = new ModelAuthStatus({
    pool: {},
    audit: {},
    hubSlug: 'canary',
    runnerModel: 'coder',
    codingHarness: 'claude',
    codingGateway: tokenOnly,
    spokeCoding: new SpokeCodingTurn({
      sidecarUrlTemplate: 'http://gateway.{namespace}.svc:9090',
    }),
  }).view('canary', row, null, null).codingRoute;
  assert.equal(unreadiness.route, 'litellm');
  assert.equal(unreadiness.model, 'coder');
  assert.equal(unreadiness.reason, 'disconnected');
  assert.equal(
    new ModelAuthStatus({
      pool: {},
      audit: {},
      hubSlug: 'hub',
      codingHarness: 'claude',
      spokeCoding: emptySpoke,
      codingGateway: new GatewayCodingTurn({
        url: 'http://gateway.hub.svc:3737',
        token: 'hub-token',
      }),
    }).view('spoke-a', row, null, null).codingRoute.route,
    'litellm',
  );
});

test('a role override is stored apart from the default, survives a failover save, and clearing it restores inherit', async () => {
  const { status } = rig();
  await status.put('acme', pickerReport(), sidecar());
  const saved = await status.saveRoleModel(
    'acme',
    { role: 'engineering', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(saved.model, 'openai/gpt-5.5');
  assert.equal(saved.inherited, false);
  await status.saveGatewayFailover('acme', { failoverOrder: ['openai', 'xai'] }, HUMAN_ADMIN);
  const kept = await status.getGatewayPrefs('acme');
  assert.equal(kept.roleModels.engineering, 'openai/gpt-5.5');
  assert.equal(kept.failoverOrder[0], 'openai');
  const edited = setSubscriptionModel(
    'sidecar:\n  modelAuthChain:\n    openaiModel: openai/gpt-5.6-sol\n',
    'openai',
    'openai/gpt-5.5',
  );
  assert.equal(edited.includes('roleModels'), false);
  assert.equal(edited.includes('role_models'), false);
  const read = await status.readRoleModels('acme');
  assert.deepEqual(
    read.options.map((opt) => opt.id),
    ['openai/gpt-5.6-sol', 'openai/gpt-5.5'],
  );
  assert.equal(
    read.options.some((opt) => opt.id.startsWith('litellm/')),
    false,
  );
  await assert.rejects(
    () =>
      status.saveRoleModel(
        'acme',
        { role: 'engineering', model: 'openai/gpt-6.1-sol' },
        HUMAN_ADMIN,
      ),
    (err) => err.status === 422,
  );
  await assert.rejects(
    () =>
      status.saveRoleModel('acme', { role: 'engineering', model: 'litellm/gpt-5.5' }, HUMAN_ADMIN),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () => status.saveRoleModel('acme', { role: 'leaf', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    (err) => err.status === 400,
  );
  const cleared = await status.saveRoleModel(
    'acme',
    { role: 'engineering', model: 'inherit' },
    HUMAN_ADMIN,
  );
  assert.equal(cleared.inherited, true);
  assert.equal((await status.getGatewayPrefs('acme')).roleModels.engineering, undefined);
  const view = await status.read('acme');
  assert.deepEqual(view.roleModels, {});
});

test('saving two role models at the same time keeps both', async () => {
  const { status } = rig();
  await status.put('acme', pickerReport(), sidecar());
  await Promise.all([
    status.saveRoleModel('acme', { role: 'engineering', model: 'openai/gpt-5.5' }, HUMAN_ADMIN),
    status.saveRoleModel('acme', { role: 'coding', model: 'openai/gpt-5.6-sol' }, HUMAN_ADMIN),
  ]);
  const kept = await status.getGatewayPrefs('acme');
  assert.equal(kept.roleModels.engineering, 'openai/gpt-5.5');
  assert.equal(kept.roleModels.coding, 'openai/gpt-5.6-sol');
});

test('runtime config drops a pin the healthy gateway no longer serves and keeps a pin whose family is signed out', async () => {
  const { status } = rig();
  const healthy = pickerReport();
  healthy.capabilities = [{ family: 'openai' }];
  await status.put('acme', healthy, sidecar());
  await status.saveRoleModel('acme', { role: 'engineering', model: 'openai/gpt-5.5' }, HUMAN_ADMIN);
  await status.saveRoleModel('acme', { role: 'coding', model: 'openai/gpt-5.5' }, HUMAN_ADMIN);
  const served = await status.getTenantConfig('acme');
  assert.equal(served.roleModels.engineering, 'openai/gpt-5.5');
  assert.equal(served.roleModels.coding, 'openai/gpt-5.5');

  const staleReport = pickerReport({ gatewayModels: { ids: ['openai/gpt-5.6-sol'] } });
  staleReport.capabilities = [{ family: 'openai' }];
  await status.put('acme', staleReport, sidecar());
  const stale = await status.getTenantConfig('acme');
  assert.equal(
    stale.roleModels.engineering,
    undefined,
    'an unservable pin is not sent to the sidecar',
  );
  assert.equal(stale.roleModels.coding, undefined);
  assert.equal((await status.getGatewayPrefs('acme')).roleModels.engineering, 'openai/gpt-5.5');
  const view = status.view(
    'acme',
    await status.row('acme'),
    null,
    await status.getGatewayPrefs('acme'),
  );
  assert.notEqual(view.codingRoute.model, 'openai/gpt-5.5');
  const claimRead = await status.read('acme');
  const claimRoute = codingBillingRoute({
    providers: providersFromStatus(claimRead),
    codingModel: runtimeRoleModels(claimRead.roleModels, claimRead.agents).coding || null,
    harness: 'claude',
    transportReady: true,
  });
  assert.notEqual(
    claimRoute.model,
    'openai/gpt-5.5',
    'claim must not lead with a coding pin the gateway no longer serves',
  );

  await status.put(
    'acme',
    pickerReport({ status: 'expired', models: { error: 'signed-out' } }),
    sidecar(),
  );
  const signedOut = await status.getTenantConfig('acme');
  assert.equal(
    signedOut.roleModels.engineering,
    'openai/gpt-5.5',
    'a signed-out family keeps the pin so the seat stays on LiteLLM',
  );
  const overview = await status.overview();
  const acme = overview.tenants.find((t) => t.slug === 'acme');
  assert.deepEqual(acme.unavailableRoleModels, ['engineering', 'coding']);
  assert.equal(JSON.stringify(acme).includes('gatewayModels'), false);
});

test('HTTP: role-model save is the hub-realm hub-admin human only; reads stay tenant-scoped', async () => {
  const { status } = rig();
  await status.put('acme', pickerReport(), sidecar());
  await withServer(
    async ({ call }) => {
      const human = mint(hubKey, claims());
      const tenantHuman = mint(
        acmeKey,
        claims({ iss: ACME_ISSUER, email: 'it@acme.example.test' }),
      );
      const spokeAdmin = mint(
        acmeKey,
        claims({
          iss: ACME_ISSUER,
          email: 'admin@acme.example.test',
          groups: ['/spoke-admins'],
        }),
      );
      const save = { role: 'engineering', model: 'openai/gpt-5.5' };
      for (const [tok, label] of [
        [tenantHuman, 'tenant-realm human'],
        [spokeAdmin, 'spoke-admin'],
        [acmeTok.token, 'own-slug tenant'],
        [otherTok.token, 'other-slug tenant'],
        [agent.token, 'hub agent'],
        [HUB, 'hub token'],
      ]) {
        assert.equal(
          (await call(tok, 'POST', '/api/tenants/acme/model-auth/role-models', save)).status,
          403,
          `${label} POST`,
        );
      }
      for (const [tok, label] of [
        [tenantHuman, 'tenant-realm human'],
        [spokeAdmin, 'spoke-admin'],
        [otherTok.token, 'other-slug tenant'],
      ]) {
        assert.equal(
          (await call(tok, 'GET', '/api/tenants/acme/model-auth/role-models')).status,
          403,
          `${label} GET`,
        );
      }
      assert.equal(
        (await call(acmeTok.token, 'GET', '/api/tenants/acme/model-auth/role-models')).status,
        200,
        'own-slug tenant GET',
      );
      assert.equal(
        (await call(agent.token, 'GET', '/api/tenants/acme/model-auth/role-models')).status,
        200,
        'hub agent with telemetry:read GET',
      );
      assert.equal(
        (await call(reviewerAgent.token, 'GET', '/api/tenants/acme/model-auth/role-models')).status,
        403,
        'hub agent without telemetry:read GET',
      );
      assert.equal(
        (await call(HUB, 'GET', '/api/tenants/acme/model-auth/role-models')).status,
        200,
        'hub token GET',
      );
      const read = await call(human, 'GET', '/api/tenants/acme/model-auth/role-models');
      assert.equal(read.status, 200);
      assert.deepEqual(read.body.roleModels, {});
      const saved = await call(human, 'POST', '/api/tenants/acme/model-auth/role-models', save);
      assert.equal(saved.status, 200);
      assert.equal(saved.body.model, 'openai/gpt-5.5');
      assert.equal(saved.body.roleModels.engineering, 'openai/gpt-5.5');
    },
    { modelAuth: status },
  );
});
