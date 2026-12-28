// Read-only observer MCP tokens (axo_...): minted by a hub-realm hub-admin human (or hub token),
// opt-in via OBSERVER_TOKENS_ENABLED=true, bounded TTL, instant revocation, strict GET-only
// route allowlist, opt-in pod logs (observer:logs) and secret metadata (secrets:read-meta).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, looksLikeObserverToken, sha256Hex } from '../src/auth.js';
import { assertCanMerge } from '../src/repomerge.js';
import {
  OBSERVER_ALLOWED_SCOPES,
  OBSERVER_DEFAULT_SCOPES,
  OBSERVER_ROLE,
  resolveObserverScopes,
} from '../src/scopes.js';
import { Tokens, validateObserverTokenInput } from '../src/tokens.js';
import { FakeAudit, MemPool } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-observer-tests';
const syntheticJwt = (sub, sig) =>
  [
    Buffer.from('{"alg":"RS256"}').toString('base64url'),
    Buffer.from(JSON.stringify({ sub })).toString('base64url'),
    sig,
  ].join('.');
const HUB_ADMIN_JWT = syntheticJwt('admin', 'sig-hub-admin');
const SPOKE_ADMIN_JWT = syntheticJwt('spoke', 'sig-spoke-admin');
const VIEWER_JWT = syntheticJwt('viewer', 'sig-viewer');

function makeEnv({
  observerTokensEnabled = true,
  observerDeploymentTier = 'production',
  observerTestbedVerifyEnabled = false,
  observerAllowWorkflowDispatch = false,
  observerAllowRepoWrites = false,
  repos = null,
  directives = {},
  pulserender = null,
  siterender = null,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const tenantRows = {
    hub: { slug: 'hub', namespace: 'hub', telemetryOptIn: 'handoff' },
    acme: {
      slug: 'acme',
      namespace: 'tenant-acme',
      telemetryOptIn: 'logs',
      telemetryOptInUpdatedAt: null,
      telemetryOptInUpdatedBy: '',
    },
    'config-only': {
      slug: 'config-only',
      namespace: 'tenant-config-only',
      telemetryOptIn: 'config',
      telemetryOptInUpdatedAt: null,
      telemetryOptInUpdatedBy: '',
    },
    'private-co': {
      slug: 'private-co',
      namespace: 'tenant-private-co',
      telemetryOptIn: 'off',
      telemetryOptInUpdatedAt: null,
      telemetryOptInUpdatedBy: '',
    },
  };
  const tenants = {
    list: async () => Object.values(tenantRows),
    get: async (slug) => tenantRows[slug] || null,
    mustExist: async (slug) => {
      if (!tenantRows[slug]) {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return tenantRows[slug];
    },
    setTelemetryOptIn: async (slug, level, actor) => {
      if (!tenantRows[slug]) {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      tenantRows[slug] = {
        ...tenantRows[slug],
        telemetryOptIn: level,
        telemetryOptInUpdatedAt: new Date().toISOString(),
        telemetryOptInUpdatedBy: actor,
      };
      return tenantRows[slug];
    },
  };
  const tokens = new Tokens({
    pool,
    audit,
    gcp: null,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });
  const oidc = {
    verify: async (tok) => {
      if (tok === HUB_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'admin@example.com',
          client: 'pulse',
          role: 'hub-admin',
          binding: 'hub',
          scopes: ['fleet:read', 'tenants:read', 'audit:read', 'diagnostics:read'],
        };
      }
      if (tok === SPOKE_ADMIN_JWT) {
        return {
          kind: 'human',
          email: 'spoke@example.com',
          client: 'pulse',
          role: 'spoke-admin',
          binding: 'tenant:acme',
          slug: 'acme',
          scopes: ['secrets:write-value'],
        };
      }
      if (tok === VIEWER_JWT) {
        return {
          kind: 'human',
          email: 'viewer@example.com',
          client: 'pulse',
          role: 'hub-admin',
          binding: 'tenant:acme',
          scopes: ['fleet:read'],
        };
      }
      throw Object.assign(new Error('invalid token'), { status: 401 });
    },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: (h) => tokens.lookup(h),
    oidc,
    observerTokensEnabled,
  });
  const diagnostics = {
    enabled: true,
    namespaces: async () => ['hub', 'tenant-acme', 'tenant-config-only', 'tenant-private-co'],
    pods: async (ns) => ({ namespace: ns, pods: [{ name: 'gw-0', phase: 'Running' }] }),
    logs: async (ns, pod) => ({ namespace: ns, pod, lines: ['ready'] }),
    events: async (ns) => ({ namespace: ns, events: [] }),
    argoApplications: async () => ({ applications: [] }),
    namespaceForSlug: (slug) => (slug === 'hub' ? 'hub' : `tenant-${slug}`),
  };
  const modelAuth = {
    fleet: async () => ({
      tenants: [
        { slug: 'acme', agents: [{ agentId: 'main', providers: [{ accountEmail: 'a@b.com' }] }] },
      ],
    }),
    overview: async () => ({
      tenants: [
        { slug: 'acme', capabilities: [{ family: 'openai', egress: { state: 'ok' } }], agents: [] },
        { slug: 'config-only', capabilities: [], agents: [] },
        { slug: 'private-co', capabilities: [], agents: [] },
      ],
    }),
  };
  const secrets = {
    enabled: true,
    list: async () => [{ name: 'platform--example--KEY', versions: 1 }],
    inventory: async () => ({ secrets: [{ name: 'platform--example--KEY' }] }),
  };
  const breakglass = {
    list: async () => [],
  };
  const router = buildRouter({
    tenants,
    tokens,
    audit,
    breakglass,
    diagnostics,
    modelAuth,
    secrets,
    repos,
    observerTokensEnabled,
    observerDeploymentTier,
    observerTestbedVerifyEnabled,
    observerAllowWorkflowDispatch,
    observerAllowRepoWrites,
    directives,
    pulserender,
    siterender,
    telemetry: {},
    requests: { list: async () => [] },
  });
  const handler = createHandler({ router, authenticator });
  return { pool, audit, tokens, handler };
}

async function withServer(handler, fn) {
  const srv = createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    return await fn(async (method, path, { token, body } = {}) => {
      const headers = { accept: 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, json };
    });
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

test('observer token input validation rejects bad labels, out-of-range TTLs, extra keys, and write scopes', () => {
  assert.throws(
    () => validateObserverTokenInput({ label: '' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'a'.repeat(81) }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', expiresInDays: 0 }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', expiresInDays: 91 }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', expiresInDays: 7.5 }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', kind: 'hub-agent' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', scopes: ['repos:write'] }),
    (e) => e.status === 403,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', scopes: ['repos:workflow-dispatch'] }),
    (e) => e.status === 403,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', scopes: ['requests:approve'] }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateObserverTokenInput({ label: 'ok', scopes: [] }),
    (e) => e.status === 400,
  );
  assert.deepEqual(resolveObserverScopes(undefined), [...OBSERVER_DEFAULT_SCOPES]);
  assert.deepEqual(resolveObserverScopes(['fleet:read', 'observer:logs', 'fleet:read']), [
    'fleet:read',
    'observer:logs',
  ]);
  assert.equal(OBSERVER_ALLOWED_SCOPES.includes('repos:write'), false);
});

test('feature flag off by default refuses management routes (404) and existing observer tokens (403)', async () => {
  const { tokens, handler } = makeEnv({ observerTokensEnabled: false });
  // Even if a token row already exists in Postgres, turning the flag off fails closed.
  const minted = await tokens.mintObserver({ label: 'pre-existing' }, { kind: 'hub', slug: null });
  assert.ok(looksLikeObserverToken(minted.token));

  await withServer(handler, async (call) => {
    const listRes = await call('GET', '/api/observer-tokens', { token: HUB_ADMIN_JWT });
    assert.equal(listRes.status, 404);
    const mintRes = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'audit' },
    });
    assert.equal(mintRes.status, 404);
    const selfRes = await call('GET', '/api/observer-tokens/self', { token: minted.token });
    assert.equal(selfRes.status, 403);
    const fleetRes = await call('GET', '/api/fleet/model-auth/overview', { token: minted.token });
    assert.equal(fleetRes.status, 403);
  });
});

test('observer token lifecycle: hub-admin mint, once-only plaintext, self introspection, strict read-only, opt-in logs & secrets meta, instant revoke, and expiry', async () => {
  const { pool, audit, handler } = makeEnv({ observerTokensEnabled: true });

  await withServer(handler, async (call) => {
    // Non-hub-admin callers cannot list or mint observer tokens.
    assert.equal(
      (await call('GET', '/api/observer-tokens', { token: SPOKE_ADMIN_JWT })).status,
      403,
    );
    assert.equal((await call('GET', '/api/observer-tokens', { token: VIEWER_JWT })).status, 403);
    assert.equal(
      (
        await call('POST', '/api/observer-tokens', {
          token: SPOKE_ADMIN_JWT,
          body: { label: 'nope' },
        })
      ).status,
      403,
    );

    // Hub-admin human mints a default read-only observer token (no logs, no secrets:read-meta).
    const mintRes = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'Audit verifier', expiresInDays: 7 },
    });
    assert.equal(mintRes.status, 201);
    const obs = mintRes.json;
    assert.ok(looksLikeObserverToken(obs.token));
    assert.equal(obs.kind, 'observer');
    assert.equal(obs.role, OBSERVER_ROLE);
    assert.equal(obs.label, 'Audit verifier');
    assert.deepEqual(obs.scopes, [...OBSERVER_DEFAULT_SCOPES]);

    // Audit records mint without leaking plaintext token or hash.
    const mintAudit = audit.events.find((e) => e.event === 'observer-token.minted');
    assert.ok(mintAudit);
    assert.equal(JSON.stringify(mintAudit).includes(obs.token), false);
    assert.equal(JSON.stringify(mintAudit).includes(sha256Hex(obs.token)), false);

    // Listing returns metadata only (never token or hash).
    const listRes = await call('GET', '/api/observer-tokens', { token: HUB_ADMIN_JWT });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.tokens.length, 1);
    assert.equal(listRes.json.tokens[0].id, obs.id);
    assert.equal(listRes.json.tokens[0].token, undefined);
    assert.equal(listRes.json.tokens[0].token_hash, undefined);

    // Self introspection returns observer principal metadata.
    const selfRes = await call('GET', '/api/observer-tokens/self', { token: obs.token });
    assert.equal(selfRes.status, 200);
    assert.deepEqual(selfRes.json, {
      kind: 'observer',
      role: OBSERVER_ROLE,
      tokenId: obs.id,
      label: 'Audit verifier',
      scopes: [...OBSERVER_DEFAULT_SCOPES],
      binding: 'hub',
      subject: `observer:${obs.id}`,
    });

    // Allowed reads succeed.
    assert.equal((await call('GET', '/api/tenants', { token: obs.token })).status, 200);
    assert.equal(
      (await call('GET', '/api/fleet/model-auth/overview', { token: obs.token })).status,
      200,
    );
    assert.equal(
      (await call('GET', '/api/diagnostics/namespaces', { token: obs.token })).status,
      200,
    );
    assert.equal((await call('GET', '/api/tenants/acme/pods', { token: obs.token })).status, 200);
    assert.equal(
      (await call('GET', '/api/tenants/acme/breakglass', { token: obs.token })).status,
      200,
    );

    // Default observer token is refused pod logs and secrets metadata.
    assert.equal(
      (
        await call('GET', '/api/diagnostics/namespaces/hub/pods/gw-0/logs', {
          token: obs.token,
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/tenants/acme/pods/gw-0/logs', { token: obs.token })).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/secrets?view=metadata', { token: obs.token })).status,
      403,
    );

    // Observer token is refused sensitive GETs and ALL writes.
    assert.equal((await call('GET', '/api/fleet/model-auth', { token: obs.token })).status, 403);
    assert.equal((await call('GET', '/api/observer-tokens', { token: obs.token })).status, 403);
    assert.equal(
      (await call('POST', '/api/observer-tokens', { token: obs.token, body: { label: 'esc' } }))
        .status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/observer-tokens/${obs.id}/revoke`, {
          token: obs.token,
          body: {},
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('POST', '/api/tenants', { token: obs.token, body: { slug: 'evil' } })).status,
      403,
    );

    // Mint a second token WITH opt-in observer:logs and secrets:read-meta.
    const logsMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Diagnostics with logs',
        expiresInDays: 1,
        scopes: ['diagnostics:read', 'observer:logs', 'secrets:read-meta'],
      },
    });
    assert.equal(logsMint.status, 201);
    const logsTok = logsMint.json.token;
    assert.equal(
      (
        await call('GET', '/api/diagnostics/namespaces/hub/pods/gw-0/logs', {
          token: logsTok,
        })
      ).status,
      200,
    );
    assert.equal(
      (await call('GET', '/api/tenants/acme/pods/gw-0/logs', { token: logsTok })).status,
      200,
    );
    assert.equal((await call('GET', '/api/secrets?view=metadata', { token: logsTok })).status, 200);
    // Scoped token without fleet:read is refused fleet overview.
    assert.equal(
      (await call('GET', '/api/fleet/model-auth/overview', { token: logsTok })).status,
      403,
    );

    // Instant revocation invalidates the token immediately.
    const revRes = await call('POST', `/api/observer-tokens/${obs.id}/revoke`, {
      token: HUB_ADMIN_JWT,
      body: {},
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.revoked, true);
    assert.equal(
      (await call('GET', '/api/observer-tokens/self', { token: obs.token })).status,
      401,
    );
    assert.equal((await call('GET', '/api/tenants', { token: obs.token })).status, 401);

    // Expiry invalidates the second token once clock passes expiresAt.
    pool.now = Date.now() + 2 * 24 * 60 * 60 * 1000;
    assert.equal((await call('GET', '/api/observer-tokens/self', { token: logsTok })).status, 401);
  });
});

test('spoke telemetryOptIn (U2): off omitted + 404, config blocks logs (403), logs allows logs, PATCH gated to spoke-admin own tenant or hub-admin', async () => {
  const { audit, handler } = makeEnv({ observerTokensEnabled: true });
  await withServer(handler, async (call) => {
    const mintRes = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: {
        label: 'Maintainer opt-in check',
        expiresInDays: 7,
        scopes: [...OBSERVER_DEFAULT_SCOPES, 'observer:logs'],
      },
    });
    assert.equal(mintRes.status, 201);
    const obsTok = mintRes.json.token;

    // GET /api/tenants omits private-co (off), includes acme (logs), config-only (config), and hub.
    const tenantsRes = await call('GET', '/api/tenants', { token: obsTok });
    assert.equal(tenantsRes.status, 200);
    const slugs = tenantsRes.json.map((t) => t.slug).sort();
    assert.deepEqual(slugs, ['acme', 'config-only', 'hub']);

    // GET /api/fleet/model-auth/overview omits private-co (off).
    const overviewRes = await call('GET', '/api/fleet/model-auth/overview', { token: obsTok });
    assert.equal(overviewRes.status, 200);
    assert.deepEqual(overviewRes.json.tenants.map((t) => t.slug).sort(), ['acme', 'config-only']);

    // GET /api/diagnostics/namespaces omits tenant-private-co (off).
    const nsRes = await call('GET', '/api/diagnostics/namespaces', { token: obsTok });
    assert.equal(nsRes.status, 200);
    assert.deepEqual(nsRes.json.namespaces.sort(), ['hub', 'tenant-acme', 'tenant-config-only']);

    // Direct reads of off spoke return 404 (not leaked).
    assert.equal((await call('GET', '/api/tenants/private-co', { token: obsTok })).status, 404);
    assert.equal(
      (await call('GET', '/api/tenants/private-co/pods', { token: obsTok })).status,
      404,
    );
    assert.equal(
      (await call('GET', '/api/tenants/private-co/pods/gw-0/logs', { token: obsTok })).status,
      404,
    );
    assert.equal(
      (await call('GET', '/api/diagnostics/namespaces/tenant-private-co/pods', { token: obsTok }))
        .status,
      404,
    );

    // config-only spoke allows pods/config (200) but refuses pod logs (403) even with observer:logs scope.
    assert.equal(
      (await call('GET', '/api/tenants/config-only/pods', { token: obsTok })).status,
      200,
    );
    assert.equal(
      (await call('GET', '/api/tenants/config-only/pods/gw-0/logs', { token: obsTok })).status,
      403,
    );
    assert.equal(
      (
        await call('GET', '/api/diagnostics/namespaces/tenant-config-only/pods/gw-0/logs', {
          token: obsTok,
        })
      ).status,
      403,
    );

    // acme (logs) allows pod logs (200).
    assert.equal(
      (await call('GET', '/api/tenants/acme/pods/gw-0/logs', { token: obsTok })).status,
      200,
    );

    // Spoke admin can read & update its own tenant (acme), refused on private-co (403).
    assert.equal(
      (await call('GET', '/api/tenants/acme/telemetry-opt-in', { token: SPOKE_ADMIN_JWT })).json
        .telemetryOptIn,
      'logs',
    );
    assert.equal(
      (
        await call('PATCH', '/api/tenants/private-co/telemetry-opt-in', {
          token: SPOKE_ADMIN_JWT,
          body: { level: 'config' },
        })
      ).status,
      403,
    );
    // Observer token cannot call PATCH (403).
    assert.equal(
      (
        await call('PATCH', '/api/tenants/private-co/telemetry-opt-in', {
          token: obsTok,
          body: { level: 'config' },
        })
      ).status,
      403,
    );
    // Spoke admin opts acme out -> immediately invisible to observer!
    const optOut = await call('PATCH', '/api/tenants/acme/telemetry-opt-in', {
      token: SPOKE_ADMIN_JWT,
      body: { level: 'off' },
    });
    assert.equal(optOut.status, 200);
    assert.equal(optOut.json.telemetryOptIn, 'off');
    assert.equal((await call('GET', '/api/tenants/acme/pods', { token: obsTok })).status, 404);

    // Hub admin opts private-co into config -> immediately visible for config, still 403 for logs!
    const optIn = await call('PATCH', '/api/tenants/private-co/telemetry-opt-in', {
      token: HUB_ADMIN_JWT,
      body: { level: 'config' },
    });
    assert.equal(optIn.status, 200);
    assert.equal(optIn.json.telemetryOptIn, 'config');
    assert.equal(
      (await call('GET', '/api/tenants/private-co/pods', { token: obsTok })).status,
      200,
    );
    assert.equal(
      (await call('GET', '/api/tenants/private-co/pods/gw-0/logs', { token: obsTok })).status,
      403,
    );
    assert.ok(audit.events.some((e) => e.event === 'tenant.telemetry_opt_in.updated'));
  });
});

test('scoped observer repos:workflow-dispatch and repos:write require testbed tier + explicit flags + token scope, and never merge core', async () => {
  // Production hub: even if flags are set, deploymentTier=production keeps both false and refuses 403.
  const prod = makeEnv({
    observerTokensEnabled: true,
    observerDeploymentTier: 'production',
    observerAllowWorkflowDispatch: true,
    observerAllowRepoWrites: true,
  });
  await withServer(prod.handler, async (call) => {
    const meta = await call('GET', '/api/observer-tokens', { token: HUB_ADMIN_JWT });
    assert.equal(meta.status, 200);
    assert.equal(meta.json.deploymentTier, 'production');
    assert.equal(meta.json.allowWorkflowDispatch, false);
    assert.equal(meta.json.allowRepoWrites, false);

    const wfMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'prod-wf', scopes: ['repos:read', 'repos:workflow-dispatch'] },
    });
    assert.equal(wfMint.status, 403);

    const rwMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'prod-rw', scopes: ['repos:read', 'repos:write'] },
    });
    assert.equal(rwMint.status, 403);
  });

  // Testbed hub with both flags true: admits minting and enforces per-token scope isolation.
  const calls = [];
  const fakeRepos = {
    enabled: true,
    writeContext(principal) {
      return {
        audit: `Observer token (${principal.label}, ${principal.tokenId})`,
        for: `observer:${principal.tokenId}`,
      };
    },
    async dispatchWorkflow(arg) {
      calls.push({ op: 'dispatch', ...arg });
      return { dispatched: true, repo: arg.repo, workflow: arg.workflow };
    },
    async workflowRuns(arg) {
      calls.push({ op: 'runs', ...arg });
      return { repo: arg.repo, workflow: arg.workflow, runs: [] };
    },
    async merge(arg) {
      calls.push({ op: 'merge', ...arg });
      return { merged: true, repo: arg.repo, number: arg.number, callerKind: arg.callerKind };
    },
  };
  const testbed = makeEnv({
    observerTokensEnabled: true,
    observerDeploymentTier: 'testbed',
    observerAllowWorkflowDispatch: true,
    observerAllowRepoWrites: true,
    repos: fakeRepos,
  });

  await withServer(testbed.handler, async (call) => {
    const meta = await call('GET', '/api/observer-tokens', { token: HUB_ADMIN_JWT });
    assert.equal(meta.status, 200);
    assert.equal(meta.json.deploymentTier, 'testbed');
    assert.equal(meta.json.allowWorkflowDispatch, true);
    assert.equal(meta.json.allowRepoWrites, true);

    const roMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'ro-only', scopes: ['repos:read'] },
    });
    assert.equal(roMint.status, 201);

    const wfMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'deployer', scopes: ['repos:read', 'repos:workflow-dispatch', 'repos:write'] },
    });
    assert.equal(wfMint.status, 201);

    // Read-only token stays blocked from workflow dispatch & PR merge (403).
    assert.equal(
      (
        await call('POST', '/api/repos/example-fleet/workflows/adopt-release.yml/dispatch', {
          token: roMint.json.token,
          body: { inputs: { version: 'main' } },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/repos/example-fleet/pulls/42/merge', {
          token: roMint.json.token,
          body: {},
        })
      ).status,
      403,
    );

    // Scoped testbed token succeeds on allowlisted workflow dispatch, runs, and merge.
    const dispRes = await call(
      'POST',
      '/api/repos/example-fleet/workflows/adopt-release.yml/dispatch',
      {
        token: wfMint.json.token,
        body: { inputs: { version: 'main' } },
      },
    );
    assert.equal(dispRes.status, 202);
    assert.equal(dispRes.json.dispatched, true);

    const runsRes = await call('GET', '/api/repos/example-fleet/workflows/adopt-release.yml/runs', {
      token: wfMint.json.token,
    });
    assert.equal(runsRes.status, 200);

    const mergeRes = await call('POST', '/api/repos/example-fleet/pulls/42/merge', {
      token: wfMint.json.token,
      body: {},
    });
    assert.equal(mergeRes.status, 200);
    assert.equal(mergeRes.json.callerKind, 'observer');

    // Unrelated writes (like PATCH telemetry-opt-in) remain strictly 403!
    assert.equal(
      (
        await call('PATCH', '/api/tenants/acme/telemetry-opt-in', {
          token: wfMint.json.token,
          body: { level: 'off' },
        })
      ).status,
      403,
    );
  });

  // Merge-class invariant: observer tokens can merge class b under fleet policy, NEVER core.
  const okChecks = { total: 2, pending: 0, failed: 0 };
  assert.deepEqual(
    assertCanMerge({
      mergeClass: 'b',
      reviews: [],
      checks: okChecks,
      author: 'bot',
      reviewerLogins: [],
      humanLogins: [],
      callerKind: 'observer',
      hubAgentMergeClasses: ['a', 'b'],
    }),
    { mergeClass: 'b', approval: 'observer-policy' },
  );
  assert.throws(
    () =>
      assertCanMerge({
        mergeClass: 'core',
        reviews: [{ author: 'owner', state: 'APPROVED' }],
        checks: okChecks,
        author: 'bot',
        reviewerLogins: [],
        humanLogins: ['owner'],
        callerKind: 'observer',
        hubAgentMergeClasses: ['a', 'b', 'core'],
      }),
    (e) => e.status === 403 && /observer tokens never merge core/.test(e.message),
  );
});

test('scoped observer testbed:verify routes require testbed tier + flag + scope and limit directives to run-diagnostic', async () => {
  const directivesById = new Map([
    [
      '11111111-2222-4333-8444-555555555555',
      {
        id: '11111111-2222-4333-8444-555555555555',
        slug: 'hub',
        type: 'run-diagnostic',
        status: 'succeeded',
      },
    ],
    [
      '99999999-2222-4333-8444-555555555555',
      {
        id: '99999999-2222-4333-8444-555555555555',
        slug: 'hub',
        type: 'rotate-tokens',
        status: 'succeeded',
      },
    ],
  ]);
  const directives = {
    create: async (slug, opts) => ({
      id: '11111111-2222-4333-8444-555555555555',
      slug,
      type: opts.type,
      status: 'pending',
    }),
    get: async (_slug, id) => directivesById.get(id) || null,
  };
  const pulserender = {
    enabled: true,
    render: async (slug, query, meta) => ({
      slug,
      path: query.path,
      status: 200,
      operator: meta.operator,
    }),
  };
  const siterender = {
    enabled: true,
    render: async (slug, query) => ({ slug, path: query.path, status: 200 }),
  };

  // Production tier refuses testbed:verify minting and routes.
  const prod = makeEnv({
    observerTokensEnabled: true,
    observerDeploymentTier: 'production',
    observerTestbedVerifyEnabled: true,
    directives,
    pulserender,
    siterender,
  });
  await withServer(prod.handler, async (call) => {
    const mint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'prod-verify', scopes: ['fleet:read', 'testbed:verify'] },
    });
    assert.equal(mint.status, 403);
  });

  // Testbed tier with testbedVerifyEnabled=true admits testbed:verify on bounded verification routes only.
  const testbed = makeEnv({
    observerTokensEnabled: true,
    observerDeploymentTier: 'testbed',
    observerTestbedVerifyEnabled: true,
    directives,
    pulserender,
    siterender,
  });
  await withServer(testbed.handler, async (call) => {
    const roMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'ro-no-verify', scopes: ['fleet:read'] },
    });
    assert.equal(roMint.status, 201);

    const verifyMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'testbed-verify', scopes: ['fleet:read', 'testbed:verify'] },
    });
    assert.equal(verifyMint.status, 201);

    // Without testbed:verify, pulse-render, site-render, and directives remain 403.
    assert.equal(
      (await call('GET', '/api/tenants/hub/pulse-render?path=/', { token: roMint.json.token }))
        .status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/tenants/hub/site-render?path=/', { token: roMint.json.token }))
        .status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/tenants/hub/directives', {
          token: roMint.json.token,
          body: { type: 'run-diagnostic', reason: 'should fail' },
        })
      ).status,
      403,
    );

    // With testbed:verify, pulse-render, site-render, and run-diagnostic succeed.
    const pulseRes = await call('GET', '/api/tenants/hub/pulse-render?path=/', {
      token: verifyMint.json.token,
    });
    assert.equal(pulseRes.status, 200);
    assert.match(pulseRes.json.operator, /^observer:/);

    const siteRes = await call('GET', '/api/tenants/hub/site-render?path=/', {
      token: verifyMint.json.token,
    });
    assert.equal(siteRes.status, 200);

    const diagPost = await call('POST', '/api/tenants/hub/directives', {
      token: verifyMint.json.token,
      body: { type: 'run-diagnostic', reason: 'Live testbed check' },
    });
    assert.equal(diagPost.status, 201);

    const diagGet = await call(
      'GET',
      '/api/tenants/hub/directives/11111111-2222-4333-8444-555555555555',
      { token: verifyMint.json.token },
    );
    assert.equal(diagGet.status, 200);
    assert.equal(diagGet.json.type, 'run-diagnostic');

    // Non-diagnostic directives (model-auth, rotate-tokens, restart) stay strictly refused.
    assert.equal(
      (
        await call('POST', '/api/tenants/hub/directives', {
          token: verifyMint.json.token,
          body: { type: 'rotate-tokens', reason: 'forbidden' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call('GET', '/api/tenants/hub/directives/99999999-2222-4333-8444-555555555555', {
          token: verifyMint.json.token,
        })
      ).status,
      404,
    );
  });
});
