// Unified model-auth pull target (`hub-assistant`, Unit 1): outbound HTTPS pull transport,
// Cursor browser-link & Claude Code code-paste flows, ephemeral single-read code exchange,
// principal isolation, and persisted assistant_model_prefs (default models & failover order).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { AssistantTurns, TurnStore } from '../src/assistant/turns.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { Directives } from '../src/directives.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import {
  ASSISTANT_PROVIDERS,
  AUTH_CHOICES,
  AUTH_CODE_TTL_SECONDS,
  DEFAULT_VERIFICATION_HOSTS,
  HUB_ASSISTANT_SLUG,
  LOGOUT_PROVIDERS,
  ModelAuthStatus,
  normalizeAssistantProvider,
  PROGRESS_STAGES,
  sanitizeDirective,
  sanitizeModelAuthResult,
  validateAuthCodeInput,
  validateFailoverOrder,
  validateProgressInput,
  validateStatusInput,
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
const EMAIL = 'operator@example.test';
const CODE_SECRET = 'ONE-TIME-CODE-7890-ABCD';
const TEST_TOKEN = 'test-token-not-real';

function makeRig({ nowFn = () => Date.now(), authCodeTtlSeconds = AUTH_CODE_TTL_SECONDS } = {}) {
  const pool = new FakePool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  let kubePatchCalls = 0;
  const origPatch = kube.patchConfigMap.bind(kube);
  kube.patchConfigMap = async (...args) => {
    kubePatchCalls += 1;
    return origPatch(...args);
  };
  const tenants = {
    get: async (slug) =>
      slug === 'acme' || slug === 'hub' ? { slug, namespace: slug === 'hub' ? 'hub' : '' } : null,
    list: async () => [{ slug: 'acme' }, { slug: 'hub' }],
    mustExist: async (slug) => {
      if (slug !== 'acme' && slug !== 'hub') {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return { slug };
    },
  };
  const directives = new Directives({
    pool,
    kube,
    audit,
    k8sConfig: K8S,
    timeoutSeconds: 900,
    tenants,
    modelAuth: { authCodeTtlSeconds },
    now: nowFn,
  });
  const modelAuth = new ModelAuthStatus({
    pool,
    audit,
    directives,
    tenants,
    now: nowFn,
  });
  return {
    pool,
    audit,
    kube,
    getKubePatchCalls: () => kubePatchCalls,
    tenants,
    directives,
    modelAuth,
  };
}

async function startHttpRig(opts = {}) {
  const rig = makeRig(opts);
  const hubKey = makeKey('RS256', 'hub-k1');
  const acmeKey = makeKey('RS256', 'acme-k1');
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const hubAgentTok = mintHubAgentToken('support');
  const acmeTok = mintTenantToken('acme');
  const queue = new MemoryMentionQueue({ now: opts.nowFn });
  const assistantConfig = {
    enabled: true,
    assistantAccounts: [],
    queue: {
      claimTimeoutSeconds: 600,
      callers: opts.assistantCallers ?? [
        {
          kind: 'service-account',
          clientId: 'axle-responder-primary',
          scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
        },
      ],
    },
    rules: [
      {
        name: 'haa-open-webui',
        door: 'open-webui',
        mention: '@hub-assistant',
        clientId: 'hub-chat',
        audience: 'control-api',
        responders: [{ name: 'primary-vm', route: { type: 'queue' }, kinds: ['turn'] }],
      },
    ],
  };
  const assistantTurns = new AssistantTurns({
    config: assistantConfig,
    store: new TurnStore({ queue }),
    audit: rig.audit,
    modelAuth: rig.modelAuth,
    now: opts.nowFn || Date.now,
  });
  const router = buildRouter({
    tenants: rig.tenants,
    directives: rig.directives,
    telemetry: {
      report: async () => ({}),
      latest: async () => ({}),
      getExpected: async () => null,
    },
    requests: {},
    tokens: { mint: async () => ({}), list: async () => [], revoke: async () => {} },
    audit: rig.audit,
    modelAuth: rig.modelAuth,
    assistantTurns,
    assistantQueue: assistantConfig,
    ...(opts.mentionQueueCallers
      ? { mentionQueue: { config: { queue: { callers: opts.mentionQueueCallers } } } }
      : {}),
  });
  const authenticator = createAuthenticator({
    hubToken: 'hub-secret-token',
    oidc,
    lookupTenantToken: async (hash) => {
      if (hash === acmeTok.hash) return { id: 'tok-acme', slug: 'acme', kind: 'tenant' };
      if (hash === hubAgentTok.hash)
        return {
          id: 'tok-agent',
          slug: 'hub',
          kind: 'hub-agent',
          persona: 'support',
          scopes: scopesForRole('support'),
        };
      return null;
    },
  });
  const server = createServer(
    createHandler({
      router,
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: res.status, body: parsed };
  };
  const tokens = {
    hub: 'hub-secret-token',
    acme: acmeTok.token,
    hubAgent: hubAgentTok.token,
    hubAdmin: mint(hubKey, claims({ email: 'admin@example.test', groups: ['/hub-admins'] })),
    spokeAdmin: mint(
      acmeKey,
      claims({
        iss: ACME_ISSUER,
        email: 'spoke-admin@example.test',
        groups: ['/spoke-admins'],
      }),
    ),
    responderAllowed: mint(hubKey, {
      ...claims({
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        acr: undefined,
        azp: 'mcp-axle',
        preferred_username: 'service-account-axle-responder-primary',
        groups: ['/hub-admins'],
      }),
    }),
    responderDenied: mint(hubKey, {
      ...claims({
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        acr: undefined,
        azp: 'mcp-axle',
        preferred_username: 'service-account-other-caller',
        groups: ['/hub-admins'],
      }),
    }),
  };
  return { ...rig, server, call, tokens };
}

test('contract constants and validators cover Cursor, Claude Code, stages, and verification hosts', () => {
  assert.equal(AUTH_CHOICES['cursor/cursor-browser-link'], 'cursor');
  assert.equal(AUTH_CHOICES['claude/claude-code-oauth'], 'claude');
  assert.ok(LOGOUT_PROVIDERS.includes('cursor'));
  assert.ok(LOGOUT_PROVIDERS.includes('claude'));
  for (const host of ['cursor.com', 'claude.ai', 'claude.com', 'anthropic.com']) {
    assert.ok(DEFAULT_VERIFICATION_HOSTS.includes(host), `expected ${host}`);
  }
  for (const stage of ['browser-link', 'awaiting-code']) {
    assert.ok(PROGRESS_STAGES.includes(stage), `expected ${stage}`);
  }

  // browser-link and awaiting-code allow verificationUrl without userCode, including long PKCE URLs
  const longCursorUrl = `https://cursor.com/loginDeepControl?challenge=${'a'.repeat(600)}`;
  assert.deepEqual(
    validateProgressInput({
      progress: { stage: 'browser-link', verificationUrl: longCursorUrl, message: 'open link' },
    }),
    { stage: 'browser-link', verificationUrl: longCursorUrl, message: 'open link' },
  );
  assert.deepEqual(
    validateProgressInput({
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://claude.ai/oauth/authorize?code_challenge=abc',
      },
    }),
    {
      stage: 'awaiting-code',
      verificationUrl: 'https://claude.ai/oauth/authorize?code_challenge=abc',
    },
  );
  assert.ok(
    validateProgressInput({
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://console.anthropic.com/oauth/authorize',
      },
    }).verificationUrl,
  );

  for (const badUrl of [
    'http://claude.ai/oauth/authorize',
    'https://evil.example/oauth/authorize',
    'https://claude.ai.evil.example/oauth/authorize',
    'https://user:pass@cursor.com/login',
  ]) {
    assert.throws(
      () =>
        validateProgressInput({
          progress: { stage: 'awaiting-code', verificationUrl: badUrl },
        }),
      (err) => err.status === 400,
    );
  }

  assert.deepEqual(validateAuthCodeInput({ code: `  ${CODE_SECRET}  ` }), { code: CODE_SECRET });
  for (const badCode of [
    {},
    { code: 123 },
    { code: 'abc' },
    { code: 'has space' },
    { code: 'x'.repeat(257) },
  ]) {
    assert.throws(
      () => validateAuthCodeInput(badCode),
      (err) => err.status === 400,
    );
  }

  assert.deepEqual(validateFailoverOrder(['claude', 'cursor', 'codex']), [
    'claude',
    'cursor',
    'codex',
  ]);
  assert.deepEqual(validateFailoverOrder(['claude']), ['claude']);
  for (const badOrder of [[], 'claude', ['cursor', 'cursor'], ['unknown'], ['openai']]) {
    assert.throws(
      () => validateFailoverOrder(badOrder),
      (err) => err.status === 400,
    );
  }

  const sanitized = sanitizeDirective(
    { id: 'd1', slug: HUB_ASSISTANT_SLUG, type: 'model-auth-login', status: 'dispatched' },
    { terminal: new Set(['done']) },
  );
  assert.equal(sanitized.transport, 'pull');

  const safeResult = sanitizeModelAuthResult({
    provider: 'claude',
    status: 'ok',
    accountEmail: EMAIL,
    message: 'signed in',
    accessToken: TEST_TOKEN,
    refreshToken: TEST_TOKEN,
  });
  assert.equal(safeResult.accountEmail, EMAIL);
  assert.equal(safeResult.message, 'signed in');
  assert.equal(safeResult.accessToken, undefined);
  assert.equal(safeResult.refreshToken, undefined);
});

test('hub-assistant pull transport creates queued directives with zero K8s ConfigMap calls', async () => {
  const rig = await startHttpRig();
  try {
    // Non-model-auth directives are refused for hub-assistant
    const nonAuth = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'run-diagnostic',
        reason: 'check pods',
      },
    );
    assert.equal(nonAuth.status, 400);

    // Cursor browser-link login for hub-assistant
    const created = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'model-auth-login',
        reason: 'sign in cursor',
        ticket: 'HAA-1',
        params: { agentId: 'main', authChoice: 'cursor/cursor-browser-link' },
      },
    );
    assert.equal(created.status, 201);
    assert.equal(created.body.status, 'queued');
    assert.equal(created.body.transport, 'pull');
    assert.equal(rig.getKubePatchCalls(), 0);

    // Empty pull on second target vs active pull on hub-assistant
    const pulled = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    assert.equal(pulled.status, 200);
    assert.equal(pulled.body.directive.id, created.body.id);
    assert.equal(pulled.body.directive.status, 'dispatched');
    assert.equal(pulled.body.directive.transport, 'pull');
    assert.equal(rig.getKubePatchCalls(), 0);

    // Re-pulling while dispatched returns the same in-flight directive
    const repulled = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    assert.equal(repulled.status, 200);
    assert.equal(repulled.body.directive.id, created.body.id);

    // Progress browser-link without userCode
    const prog = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${created.body.id}/progress`,
      {
        progress: {
          stage: 'browser-link',
          verificationUrl: 'https://cursor.com/loginDeepControl?code=abc',
          message: 'Open Cursor link',
        },
      },
    );
    assert.equal(prog.status, 200);

    // Complete directive with token-safe result (extra tokens dropped; zero K8s calls; no email in audit)
    const done = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${created.body.id}/complete`,
      {
        status: 'done',
        result: {
          provider: 'cursor',
          status: 'ok',
          accountEmail: EMAIL,
          message: 'Cursor connected',
          oauthToken: TEST_TOKEN,
        },
      },
    );
    assert.equal(done.status, 200);
    assert.equal(done.body.status, 'done');
    assert.equal(done.body.result.accountEmail, EMAIL);
    assert.equal(done.body.result.message, 'Cursor connected');
    assert.equal(done.body.result.oauthToken, undefined);
    assert.equal(done.body.progress.verificationUrl, undefined);
    assert.equal(rig.getKubePatchCalls(), 0);

    // Pulling again when nothing is queued returns 204
    const empty = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    assert.equal(empty.status, 204);

    // Audit never contains email, code, or synthetic token
    const auditBlob = JSON.stringify(rig.audit.events);
    assert.ok(!auditBlob.includes(EMAIL));
    assert.ok(!auditBlob.includes(TEST_TOKEN));

    // Existing K8s spoke behavior stays unchanged
    const spoke = await rig.call(rig.tokens.hubAdmin, 'POST', '/api/tenants/acme/directives', {
      type: 'model-auth-login',
      reason: 'sign in openai',
      params: { agentId: 'main', authChoice: 'openai/openai-device-code' },
    });
    assert.equal(spoke.status, 201);
    assert.equal(spoke.body.status, 'dispatched');
    assert.equal(spoke.body.transport, undefined);
    assert.equal(rig.getKubePatchCalls(), 1);

    // model-auth-logout supports cursor and claude on hub-assistant with zero K8s calls
    for (const provider of ['cursor', 'claude']) {
      const logout = await rig.call(
        rig.tokens.hubAdmin,
        'POST',
        '/api/tenants/hub-assistant/directives',
        {
          type: 'model-auth-logout',
          reason: `sign out ${provider}`,
          params: { agentId: 'main', provider },
        },
      );
      assert.equal(logout.status, 201);
      assert.equal(logout.body.status, 'queued');
      assert.equal(logout.body.transport, 'pull');
      const pulledLogout = await rig.call(
        rig.tokens.responderAllowed,
        'GET',
        '/api/tenants/hub-assistant/directives/pull',
      );
      assert.equal(pulledLogout.status, 200);
      assert.equal(pulledLogout.body.directive.id, logout.body.id);
      const completedLogout = await rig.call(
        rig.tokens.responderAllowed,
        'POST',
        `/api/tenants/hub-assistant/directives/${logout.body.id}/complete`,
        { status: 'done', result: { provider, status: 'missing' } },
      );
      assert.equal(completedLogout.status, 200);
      assert.equal(completedLogout.body.status, 'done');
    }
    assert.equal(rig.getKubePatchCalls(), 1);
  } finally {
    rig.server.close();
  }
});

test('Claude Code ephemeral single-read code exchange wipes on consume, expiry, cancel, and complete', async () => {
  let nowMs = Date.parse('2026-12-08T16:00:00.000Z');
  const rig = await startHttpRig({ nowFn: () => nowMs, authCodeTtlSeconds: 180 });
  try {
    const created = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'model-auth-login',
        reason: 'sign in claude',
        params: { agentId: 'main', authChoice: 'claude/claude-code-oauth' },
      },
    );
    const id = created.body.id;

    // Cannot submit code before responder pulls (status is queued)
    const beforePull = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/code`,
      { code: CODE_SECRET },
    );
    assert.equal(beforePull.status, 409);

    // Pull -> dispatched
    await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );

    // Before submission, consume-code returns 204
    const earlyConsume = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/consume-code`,
    );
    assert.equal(earlyConsume.status, 204);

    // Human hub-admin submits code
    const submitted = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/code`,
      { code: CODE_SECRET },
    );
    assert.equal(submitted.status, 200);
    assert.equal(submitted.body.accepted, true);
    assert.ok(!JSON.stringify(submitted.body).includes(CODE_SECRET));

    // GET directive / list NEVER expose the code
    const getOne = await rig.call(
      rig.tokens.hubAdmin,
      'GET',
      `/api/tenants/hub-assistant/directives/${id}`,
    );
    const getList = await rig.call(
      rig.tokens.hubAdmin,
      'GET',
      '/api/tenants/hub-assistant/directives',
    );
    assert.ok(!JSON.stringify(getOne.body).includes(CODE_SECRET));
    assert.ok(!JSON.stringify(getList.body).includes(CODE_SECRET));

    // Responder consumes code ONCE -> 200 { code }, second consume -> 204
    const firstConsume = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/consume-code`,
    );
    assert.equal(firstConsume.status, 200);
    assert.deepEqual(firstConsume.body, { code: CODE_SECRET });

    const secondConsume = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/consume-code`,
    );
    assert.equal(secondConsume.status, 204);

    // TTL expiry wipes unconsumed code (> 180 s)
    await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/code`,
      {
        code: `${CODE_SECRET}-2`,
      },
    );
    nowMs += 181 * 1000;
    const expiredConsume = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/consume-code`,
    );
    assert.equal(expiredConsume.status, 204);

    // Cancel wipes unconsumed code
    await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/code`,
      {
        code: `${CODE_SECRET}-3`,
      },
    );
    assert.equal(rig.directives.authCodes.has(id), true);
    const cancelled = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/cancel`,
    );
    assert.equal(cancelled.status, 200);
    assert.equal(rig.directives.authCodes.has(id), false);

    // Complete wipes unconsumed code
    const second = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'model-auth-login',
        reason: 'sign in claude again',
        params: { agentId: 'main', authChoice: 'claude/claude-code-oauth' },
      },
    );
    await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${second.body.id}/code`,
      { code: `${CODE_SECRET}-4` },
    );
    assert.equal(rig.directives.authCodes.has(second.body.id), true);
    const doneSecond = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${second.body.id}/complete`,
      { status: 'done', result: { provider: 'claude', status: 'ok' } },
    );
    assert.equal(doneSecond.status, 200);
    assert.equal(rig.directives.authCodes.has(second.body.id), false);

    // Audit never contains the code
    const auditBlob = JSON.stringify(rig.audit.events);
    assert.ok(!auditBlob.includes(CODE_SECRET));
  } finally {
    rig.server.close();
  }
});

test('principal isolation: responder routes allow only allowlisted service-account on hub-assistant', async () => {
  const rig = await startHttpRig();
  try {
    const created = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'model-auth-login',
        reason: 'sign in claude',
        params: { agentId: 'main', authChoice: 'claude/claude-code-oauth' },
      },
    );
    const id = created.body.id;

    // Non-allowlisted service-account, spokeAdmin, hubAdmin, acme tenant, hubAgent, and hub token are refused on pull routes
    for (const [label, tok] of [
      ['denied service-account', rig.tokens.responderDenied],
      ['spokeAdmin', rig.tokens.spokeAdmin],
      ['hubAdmin', rig.tokens.hubAdmin],
      ['acme', rig.tokens.acme],
      ['hubAgent', rig.tokens.hubAgent],
      ['hub', rig.tokens.hub],
    ]) {
      const pullRes = await rig.call(tok, 'GET', '/api/tenants/hub-assistant/directives/pull');
      assert.equal(pullRes.status, 403, `${label} must get 403 on pull`);
      const cfgRes = await rig.call(tok, 'GET', '/api/tenants/hub-assistant/model-auth/config');
      assert.equal(cfgRes.status, 403, `${label} must get 403 on config`);
      const statusRes = await rig.call(tok, 'PUT', '/api/tenants/hub-assistant/model-auth/status', {
        reportedAt: new Date().toISOString(),
        agents: [],
      });
      assert.equal(statusRes.status, 403, `${label} must get 403 on status PUT`);
      const completeRes = await rig.call(
        tok,
        'POST',
        `/api/tenants/hub-assistant/directives/${id}/complete`,
        { status: 'done', result: { status: 'ok' } },
      );
      assert.equal(completeRes.status, 403, `${label} must get 403 on complete`);
      const consumeRes = await rig.call(
        tok,
        'POST',
        `/api/tenants/hub-assistant/directives/${id}/consume-code`,
      );
      assert.equal(consumeRes.status, 403, `${label} must get 403 on consume-code`);
    }

    // Allowlisted service-account CANNOT access spoke slugs or hub slug
    for (const slug of ['acme', 'hub']) {
      assert.equal(
        (await rig.call(rig.tokens.responderAllowed, 'GET', `/api/tenants/${slug}/directives/pull`))
          .status,
        403,
      );
      assert.equal(
        (
          await rig.call(
            rig.tokens.responderAllowed,
            'POST',
            `/api/tenants/${slug}/directives/d-1/progress`,
            { progress: { stage: 'waiting' } },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await rig.call(
            rig.tokens.responderAllowed,
            'POST',
            `/api/tenants/${slug}/directives/d-1/consume-code`,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await rig.call(
            rig.tokens.responderAllowed,
            'POST',
            `/api/tenants/${slug}/directives/d-1/complete`,
            { status: 'done', result: {} },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await rig.call(
            rig.tokens.responderAllowed,
            'PUT',
            `/api/tenants/${slug}/model-auth/status`,
            { reportedAt: new Date().toISOString(), agents: [] },
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await rig.call(
            rig.tokens.responderAllowed,
            'GET',
            `/api/tenants/${slug}/model-auth/config`,
          )
        ).status,
        403,
      );
    }

    // Non-hub-admin humans, spokes, and responder service accounts cannot submit codes, save default models, or change failover
    for (const tok of [rig.tokens.spokeAdmin, rig.tokens.acme, rig.tokens.responderAllowed]) {
      assert.equal(
        (
          await rig.call(tok, 'POST', `/api/tenants/hub-assistant/directives/${id}/code`, {
            code: CODE_SECRET,
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await rig.call(tok, 'POST', '/api/tenants/hub-assistant/model-auth/default-model/save', {
            provider: 'claude',
            modelId: 'claude-sonnet-4-5',
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await rig.call(tok, 'PUT', '/api/tenants/hub-assistant/model-auth/failover', {
            failoverOrder: ['claude', 'cursor'],
          })
        ).status,
        403,
      );
    }
  } finally {
    rig.server.close();
  }
});

test('status validation, fleet inclusion, persisted default-model/save, and failover order', async () => {
  const rig = await startHttpRig();
  try {
    // validateStatusInput accepts assistant model IDs, priority, failoverOrder, and drops unknown fields
    const validated = validateStatusInput(
      {
        reportedAt: new Date().toISOString(),
        failoverOrder: ['claude', 'cursor', 'codex'],
        extra: 'dropped',
        agents: [
          {
            agentId: 'main',
            providers: [
              {
                provider: 'claude',
                status: 'ok',
                accountEmail: EMAIL,
                models: ['claude-sonnet-4-5', 'claude-opus-4-5'],
                defaultModel: 'claude-sonnet-4-5',
                priority: 1,
                accessToken: TEST_TOKEN,
              },
              {
                provider: 'cursor',
                status: 'cooldown',
                cooldownUntil: '2026-12-08T18:00:00Z',
                models: { ids: ['composer-2', 'sonnet-4.5'] },
                defaultModel: 'composer-2',
                priority: 2,
              },
              {
                provider: 'codex',
                status: 'signin-required',
                priority: 3,
              },
            ],
          },
        ],
      },
      { target: HUB_ASSISTANT_SLUG },
    );
    assert.deepEqual(validated.failoverOrder, ['claude', 'cursor', 'codex']);
    assert.equal(validated.agents[0].providers[0].accessToken, undefined);

    // Responder PUTs hub-assistant status
    const putRes = await rig.call(
      rig.tokens.responderAllowed,
      'PUT',
      '/api/tenants/hub-assistant/model-auth/status',
      {
        reportedAt: new Date().toISOString(),
        failoverOrder: ['cursor', 'claude', 'codex'],
        agents: [
          {
            agentId: 'main',
            providers: [
              {
                provider: 'cursor',
                status: 'ok',
                accountEmail: EMAIL,
                models: { ids: ['composer-2', 'gpt-5.4'] },
                defaultModel: 'composer-2',
                priority: 1,
              },
              {
                provider: 'claude',
                status: 'ok',
                models: ['claude-sonnet-4-5', 'claude-opus-4-5'],
                defaultModel: 'claude-sonnet-4-5',
                priority: 2,
              },
              {
                provider: 'codex',
                status: 'signin-required',
                priority: 3,
              },
            ],
          },
        ],
      },
    );
    assert.equal(putRes.status, 200);

    // GET /api/fleet/model-auth includes hub-assistant alongside hub and spoke tenants
    const fleetRes = await rig.call(rig.tokens.hubAdmin, 'GET', '/api/fleet/model-auth');
    assert.equal(fleetRes.status, 200);
    const slugs = fleetRes.body.tenants.map((t) => t.slug);
    assert.ok(slugs.includes('acme'));
    assert.ok(slugs.includes('hub'));
    assert.ok(slugs.includes('hub-assistant'));

    // Human hub-admin saves default model for claude (no fleet PR / GitHub needed)
    const badModel = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/model-auth/default-model/save',
      { provider: 'claude', modelId: 'claude-sonnet; rm -rf /' },
    );
    assert.equal(badModel.status, 400);

    const saveModel = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/model-auth/default-model/save',
      { provider: 'claude', modelId: 'claude-opus-4-5' },
    );
    assert.equal(saveModel.status, 200);
    assert.equal(saveModel.body.merged, true);
    assert.deepEqual(saveModel.body.defaultModels, { claude: 'claude-opus-4-5' });

    // Human hub-admin saves failover order
    const saveFailover = await rig.call(
      rig.tokens.hubAdmin,
      'PUT',
      '/api/tenants/hub-assistant/model-auth/failover',
      { failoverOrder: ['claude', 'codex', 'cursor'] },
    );
    assert.equal(saveFailover.status, 200);
    assert.deepEqual(saveFailover.body.failoverOrder, ['claude', 'codex', 'cursor']);

    // Config endpoint for responder reflects persisted preferences
    const cfgRes = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/model-auth/config',
    );
    assert.equal(cfgRes.status, 200);
    assert.deepEqual(cfgRes.body, {
      failoverOrder: ['claude', 'codex', 'cursor'],
      defaultModels: { claude: 'claude-opus-4-5' },
    });

    // Read, pickers, and /api/hub/assistant/status all include persisted failoverOrder and defaultModels
    const readRes = await rig.call(
      rig.tokens.hubAdmin,
      'GET',
      '/api/tenants/hub-assistant/model-auth',
    );
    assert.equal(readRes.status, 200);
    assert.equal(readRes.body.transport, 'pull');
    assert.deepEqual(readRes.body.failoverOrder, ['claude', 'codex', 'cursor']);
    assert.deepEqual(readRes.body.defaultModels, { claude: 'claude-opus-4-5' });

    const pickersRes = await rig.call(
      rig.tokens.hubAdmin,
      'GET',
      '/api/tenants/hub-assistant/model-auth/pickers',
    );
    assert.equal(pickersRes.status, 200);
    assert.deepEqual(pickersRes.body.failoverOrder, ['claude', 'codex', 'cursor']);
    assert.deepEqual(pickersRes.body.defaultModels, { claude: 'claude-opus-4-5' });
    const claudePicker = pickersRes.body.pickers.find((p) => p.provider === 'claude');
    assert.equal(claudePicker.current, 'claude-opus-4-5');
    assert.equal(claudePicker.readable, true);

    const statusRes = await rig.call(rig.tokens.hubAdmin, 'GET', '/api/hub/assistant/status');
    assert.equal(statusRes.status, 200);
    assert.deepEqual(statusRes.body.failoverOrder, ['claude', 'codex', 'cursor']);
    assert.deepEqual(statusRes.body.defaultModels, { claude: 'claude-opus-4-5' });

    // Gateway targets (hub & spokes) support persisted failover order (xai <-> openai) + sidecar config read
    const badGatewayFailover = await rig.call(
      rig.tokens.hubAdmin,
      'PUT',
      '/api/tenants/hub/model-auth/failover',
      { failoverOrder: ['cursor', 'claude'] },
    );
    assert.equal(badGatewayFailover.status, 400);

    const forbiddenGatewayFailover = await rig.call(
      rig.tokens.acme,
      'PUT',
      '/api/tenants/acme/model-auth/failover',
      { failoverOrder: ['openai', 'xai'] },
    );
    assert.equal(forbiddenGatewayFailover.status, 403);

    const saveHubFailover = await rig.call(
      rig.tokens.hubAdmin,
      'PUT',
      '/api/tenants/hub/model-auth/failover',
      { failoverOrder: ['openai', 'xai'] },
    );
    assert.equal(saveHubFailover.status, 200);
    assert.deepEqual(saveHubFailover.body.failoverOrder, ['openai', 'xai']);

    const saveSpokeFailover = await rig.call(
      rig.tokens.hubAdmin,
      'PUT',
      '/api/tenants/acme/model-auth/failover',
      { failoverOrder: ['openai'] },
    );
    assert.equal(saveSpokeFailover.status, 200);
    assert.deepEqual(saveSpokeFailover.body.failoverOrder, ['openai', 'xai']);

    // Spoke sidecar reads its own config; other-slug tenant is refused
    const acmeCfg = await rig.call(rig.tokens.acme, 'GET', '/api/tenants/acme/model-auth/config');
    assert.equal(acmeCfg.status, 200);
    assert.deepEqual(acmeCfg.body, { failoverOrder: ['openai', 'xai'], roleModels: {} });

    const crossSlugCfg = await rig.call(
      rig.tokens.acme,
      'GET',
      '/api/tenants/hub/model-auth/config',
    );
    assert.equal(crossSlugCfg.status, 403);

    const hubRead = await rig.call(rig.tokens.hubAdmin, 'GET', '/api/tenants/hub/model-auth');
    assert.equal(hubRead.status, 200);
    assert.deepEqual(hubRead.body.failoverOrder, ['openai', 'xai']);

    const fleetAfter = await rig.call(rig.tokens.hubAdmin, 'GET', '/api/fleet/model-auth');
    assert.equal(fleetAfter.status, 200);
    const hubRow = fleetAfter.body.tenants.find((t) => t.slug === 'hub');
    const acmeRow = fleetAfter.body.tenants.find((t) => t.slug === 'acme');
    assert.deepEqual(hubRow.failoverOrder, ['openai', 'xai']);
    assert.deepEqual(acmeRow.failoverOrder, ['openai', 'xai']);
  } finally {
    rig.server.close();
  }
});

test('audit bucketFor routes virtual hub-assistant target to the hub audit bucket', async () => {
  const { bucketFor } = await import('../src/audit.js');
  assert.equal(
    bucketFor('az://acct/{slug}-audit', 'hub-assistant', 'az://acct/audit'),
    'az://acct/audit',
  );
  assert.equal(bucketFor('gs://proj-{slug}-audit', 'hub-assistant', ''), 'gs://proj-hub-audit');
  assert.equal(
    bucketFor('az://acct/{slug}-audit', 'acme', 'az://acct/audit'),
    'az://acct/acme-audit',
  );
});

test('Google Antigravity CLI (antigravity/antigravity-oauth) works on hub-assistant pull lane', async () => {
  assert.equal(AUTH_CHOICES['antigravity/antigravity-oauth'], 'antigravity');
  assert.ok(LOGOUT_PROVIDERS.includes('antigravity'));
  assert.ok(ASSISTANT_PROVIDERS.includes('antigravity'));
  assert.ok(DEFAULT_VERIFICATION_HOSTS.includes('accounts.google.com'));
  assert.equal(normalizeAssistantProvider('antigravity'), 'antigravity');
  assert.equal(normalizeAssistantProvider('agy'), 'antigravity');
  assert.equal(normalizeAssistantProvider('google-antigravity'), 'antigravity');
  assert.deepEqual(validateFailoverOrder(['antigravity', 'cursor', 'claude', 'codex']), [
    'antigravity',
    'cursor',
    'claude',
    'codex',
  ]);

  const goodProg = validateProgressInput({
    progress: {
      stage: 'awaiting-code',
      verificationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=test',
    },
  });
  assert.equal(goodProg.verificationUrl, 'https://accounts.google.com/o/oauth2/v2/auth?state=test');
  assert.throws(() =>
    validateProgressInput({
      progress: {
        stage: 'awaiting-code',
        verificationUrl: 'https://accounts.google.com.evil.example/auth',
      },
    }),
  );

  const rig = await startHttpRig();
  try {
    const startRes = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'model-auth-login',
        params: { agentId: 'hub-assistant', authChoice: 'antigravity/antigravity-oauth' },
        reason: 'connect antigravity',
      },
    );
    assert.equal(startRes.status, 201);
    const id = startRes.body.id;

    const pullRes = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    assert.equal(pullRes.status, 200);
    assert.equal(pullRes.body.directive.id, id);

    const progRes = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/progress`,
      {
        progress: {
          stage: 'awaiting-code',
          verificationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc',
        },
      },
    );
    assert.equal(progRes.status, 200);

    const submitRes = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/code`,
      { code: CODE_SECRET },
    );
    assert.equal(submitRes.status, 200);

    const consumeRes = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/consume-code`,
      {},
    );
    assert.equal(consumeRes.status, 200);
    assert.equal(consumeRes.body.code, CODE_SECRET);

    const doneRes = await rig.call(
      rig.tokens.responderAllowed,
      'POST',
      `/api/tenants/hub-assistant/directives/${id}/complete`,
      { status: 'done', result: { provider: 'antigravity', status: 'ok' } },
    );
    assert.equal(doneRes.status, 200);

    const saveModel = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/model-auth/default-model/save',
      { provider: 'antigravity', modelId: 'gemini-4-neon' },
    );
    assert.equal(saveModel.status, 200);
    assert.equal(saveModel.body.provider, 'antigravity');
    assert.equal(saveModel.body.model, 'gemini-4-neon');

    const saveOrder = await rig.call(
      rig.tokens.hubAdmin,
      'PUT',
      '/api/tenants/hub-assistant/model-auth/failover',
      { failoverOrder: ['antigravity', 'cursor', 'claude', 'codex'] },
    );
    assert.equal(saveOrder.status, 200);
    assert.deepEqual(saveOrder.body.failoverOrder, ['antigravity', 'cursor', 'claude', 'codex']);

    const logoutRes = await rig.call(
      rig.tokens.hubAdmin,
      'POST',
      '/api/tenants/hub-assistant/directives',
      {
        type: 'model-auth-logout',
        params: { agentId: 'hub-assistant', provider: 'antigravity' },
        reason: 'disconnect antigravity',
      },
    );
    assert.equal(logoutRes.status, 201);
  } finally {
    rig.server.close();
  }
});

test('mentionQueue.config.queue.callers allowlists hub-assistant model-auth responder routes', async () => {
  const rig = await startHttpRig({
    assistantCallers: [],
    mentionQueueCallers: [
      {
        kind: 'service-account',
        clientId: 'axle-responder-primary',
        scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
      },
    ],
  });
  try {
    const cfgRes = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/model-auth/config',
    );
    assert.equal(cfgRes.status, 200);

    const pullRes = await rig.call(
      rig.tokens.responderAllowed,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    assert.equal(pullRes.status, 204);

    const statusRes = await rig.call(
      rig.tokens.responderAllowed,
      'PUT',
      '/api/tenants/hub-assistant/model-auth/status',
      {
        reportedAt: new Date().toISOString(),
        agents: [],
      },
    );
    assert.equal(statusRes.status, 200);

    const deniedCfg = await rig.call(
      rig.tokens.responderDenied,
      'GET',
      '/api/tenants/hub-assistant/model-auth/config',
    );
    assert.equal(deniedCfg.status, 403);

    const deniedPull = await rig.call(
      rig.tokens.responderDenied,
      'GET',
      '/api/tenants/hub-assistant/directives/pull',
    );
    assert.equal(deniedPull.status, 403);
  } finally {
    rig.server.close();
  }
});
