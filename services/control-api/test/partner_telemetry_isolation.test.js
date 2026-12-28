// Opt-in Partner Telemetry Isolation tests:
// - separate default-off feature flag (`PARTNER_TELEMETRY_ENABLED`), token kind (`partner-telemetry`, `axp_...`),
//   closed scope allowlist (`telemetry:read` only), and strict route allowlist (`PARTNER_TELEMETRY_ALLOWED_ROUTES`)
// - distinct from `observerTokens` and its testbed/handoff/repo bundle
// - fail-closed on `telemetryOptIn: 'off'` or revocation, and NEVER grants `repos:*`,
//   `maintainer_handoff_*` wakes, `testbed:verify`, or `repos:workflow-dispatch` / `repos:write`.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, PARTNER_TELEMETRY_ALLOWED_ROUTES } from '../src/app.js';
import { createAuthenticator, looksLikePartnerTelemetryToken, sha256Hex } from '../src/auth.js';
import {
  OBSERVER_ALLOWED_SCOPES,
  OBSERVER_TESTBED_WRITE_SCOPES,
  PARTNER_TELEMETRY_ALLOWED_SCOPES,
  PARTNER_TELEMETRY_DEFAULT_SCOPES,
  PARTNER_TELEMETRY_ROLE,
  resolvePartnerTelemetryScopes,
} from '../src/scopes.js';
import { Tokens, validatePartnerTelemetryTokenInput } from '../src/tokens.js';
import { FakeAudit, MemPool } from './fakes.js';

const HUB_TOKEN = 'hub-secret-token-for-partner-telemetry-tests';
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
  partnerTelemetryEnabled = true,
  observerTokensEnabled = false,
  observerHandoffEnabled = false,
  observerDeploymentTier = 'production',
  observerTestbedVerifyEnabled = false,
  observerAllowWorkflowDispatch = false,
  observerAllowRepoWrites = false,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const tenantRows = {
    hub: {
      slug: 'hub',
      namespace: 'hub',
      telemetryOptIn: 'off',
      telemetryOptInUpdatedAt: null,
      telemetryOptInUpdatedBy: '',
      budgets: { monthlyUsd: 500 },
    },
    acme: {
      slug: 'acme',
      namespace: 'tenant-acme',
      telemetryOptIn: 'logs',
      telemetryOptInUpdatedAt: '2026-12-18T00:00:00.000Z',
      telemetryOptInUpdatedBy: 'human:spoke@example.com via pulse',
      budgets: { monthlyUsd: 250 },
    },
    'config-only': {
      slug: 'config-only',
      namespace: 'tenant-config-only',
      telemetryOptIn: 'config',
      telemetryOptInUpdatedAt: '2026-12-18T00:00:00.000Z',
      telemetryOptInUpdatedBy: 'human:admin@example.com via pulse',
      budgets: { monthlyUsd: 100 },
    },
    'handoff-spoke': {
      slug: 'handoff-spoke',
      namespace: 'tenant-handoff-spoke',
      telemetryOptIn: 'handoff',
      telemetryOptInUpdatedAt: '2026-12-18T00:00:00.000Z',
      telemetryOptInUpdatedBy: 'human:admin@example.com via pulse',
      budgets: { monthlyUsd: 150 },
    },
    'private-co': {
      slug: 'private-co',
      namespace: 'tenant-private-co',
      telemetryOptIn: 'off',
      telemetryOptInUpdatedAt: null,
      telemetryOptInUpdatedBy: '',
      budgets: { monthlyUsd: 999 },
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
    partnerTelemetryEnabled,
  });
  const telemetry = {
    latest: async (slug) => ({
      latest: {
        id: `tel-${slug}`,
        reportedAt: '2026-12-18T00:00:00.000Z',
        health: 'ok',
        drift: false,
        hashes: { agents: 'a'.repeat(64) },
        packVersion: '1.2.3',
        openclawVersion: '2.0.0',
        body: { sidecarVersion: '0.9.0' },
      },
      history: [],
      expected: { hashes: { agents: 'a'.repeat(64) }, setBy: 'hub' },
    }),
    getExpected: async (slug) => ({
      slug,
      hashes: { agents: 'a'.repeat(64) },
      setBy: 'hub',
    }),
    report: async () => ({ drift: false }),
  };
  const repos = {
    enabled: true,
    list: async () => ({ repos: ['example-fleet'] }),
    tree: async () => ({ entries: [] }),
    file: async () => ({ path: 'README.md', content: 'secret' }),
    pulls: async () => ({ pulls: [] }),
    writeContext: () => ({ audit: 'test', for: 'test' }),
    merge: async () => ({ merged: true }),
    dispatchWorkflow: async () => ({ dispatched: true }),
    workflowRuns: async () => ({ runs: [] }),
  };
  const maintainerHandoffs = {
    enabled: observerTokensEnabled && observerHandoffEnabled,
    create: async () => ({
      created: true,
      handoff: { id: '11111111-1111-4111-8111-111111111111' },
    }),
    list: async () => [],
    get: async () => ({ id: '11111111-1111-4111-8111-111111111111' }),
    followup: async () => ({ ok: true }),
  };
  const directives = {
    create: async (slug, opts) => ({ id: 'diag-1', slug, type: opts.type, status: 'pending' }),
    get: async () => ({ id: 'diag-1', type: 'run-diagnostic', status: 'succeeded' }),
  };
  const pulserender = { enabled: true, render: async () => ({ status: 200 }) };
  const siterender = { enabled: true, render: async () => ({ status: 200 }) };
  const diagnostics = {
    enabled: true,
    namespaces: async () => ['hub', 'tenant-acme', 'tenant-private-co'],
    pods: async (ns) => ({ namespace: ns, pods: [] }),
    logs: async (ns, pod) => ({ namespace: ns, pod, lines: [] }),
    namespaceForSlug: (slug) => (slug === 'hub' ? 'hub' : `tenant-${slug}`),
  };
  const fleetStatus = {
    status: async () => ({
      generatedAt: '2026-12-18T00:00:00.000Z',
      pins: { chart: '1.0.0' },
      tenants: Object.values(tenantRows).map((t) => ({ slug: t.slug })),
      hub: [{ component: 'hub' }],
      unavailable: {},
    }),
    rows: (out) => ({ columns: ['slug'], rows: out.tenants.map((t) => ({ slug: t.slug })) }),
  };
  const modelAuth = {
    fleet: async () => ({ tenants: [{ slug: 'acme', email: 'secret@example.com' }] }),
    overview: async () => ({
      tenants: Object.values(tenantRows)
        .filter((t) => t.slug !== 'hub')
        .map((t) => ({ slug: t.slug, capabilities: [] })),
    }),
  };
  const secrets = {
    enabled: true,
    list: async () => [{ name: 'platform--example--KEY', versions: 1 }],
    inventory: async () => ({ secrets: [{ name: 'platform--example--KEY' }] }),
  };
  const router = buildRouter({
    tenants,
    tokens,
    audit,
    telemetry,
    repos,
    maintainerHandoffs,
    directives,
    pulserender,
    siterender,
    diagnostics,
    fleetStatus,
    modelAuth,
    secrets,
    requests: { list: async () => [] },
    partnerTelemetryEnabled,
    observerTokensEnabled,
    observerHandoffEnabled,
    observerDeploymentTier,
    observerTestbedVerifyEnabled,
    observerAllowWorkflowDispatch,
    observerAllowRepoWrites,
  });
  const handler = createHandler({ router, authenticator });
  return { pool, audit, tokens, handler, tenants };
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

test('partner telemetry scope allowlist is closed to telemetry:read and excludes all observer/repo/testbed scopes', () => {
  assert.deepEqual([...PARTNER_TELEMETRY_DEFAULT_SCOPES], ['telemetry:read']);
  assert.deepEqual([...PARTNER_TELEMETRY_ALLOWED_SCOPES], ['telemetry:read']);
  assert.deepEqual(resolvePartnerTelemetryScopes(undefined), ['telemetry:read']);
  assert.deepEqual(resolvePartnerTelemetryScopes(['telemetry:read', 'telemetry:read']), [
    'telemetry:read',
  ]);
  for (const forbidden of [
    'repos:read',
    'repos:write',
    'repos:workflow-dispatch',
    'observer:handoff',
    'observer:logs',
    'testbed:verify',
    'fleet:read',
    'tenants:read',
    'diagnostics:read',
    'requests:read',
    'audit:read',
    'secrets:read-meta',
  ]) {
    assert.throws(() => resolvePartnerTelemetryScopes([forbidden]), TypeError, forbidden);
    assert.throws(
      () =>
        validatePartnerTelemetryTokenInput({ label: 'bad', scopes: ['telemetry:read', forbidden] }),
      (e) => e.status === 403,
      forbidden,
    );
    assert.equal(PARTNER_TELEMETRY_ALLOWED_SCOPES.includes(forbidden), false, forbidden);
  }
  assert.equal(OBSERVER_ALLOWED_SCOPES.includes('telemetry:read'), false);
  assert.equal(OBSERVER_TESTBED_WRITE_SCOPES.includes('telemetry:read'), false);
  assert.throws(
    () => validatePartnerTelemetryTokenInput({ label: '' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validatePartnerTelemetryTokenInput({ label: 'ok', expiresInDays: 91 }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validatePartnerTelemetryTokenInput({ label: 'ok', scopes: [] }),
    (e) => e.status === 400,
  );
  assert.equal(PARTNER_TELEMETRY_ALLOWED_ROUTES.has('GET /api/tenants/:slug/telemetry'), true);
  assert.equal(PARTNER_TELEMETRY_ALLOWED_ROUTES.has('GET /api/repos'), false);
  assert.equal(PARTNER_TELEMETRY_ALLOWED_ROUTES.has('POST /api/maintainer-handoffs'), false);
});

test('partner telemetry is default-off even when observerTokens and testbed flags are all enabled', async () => {
  const { tokens, handler } = makeEnv({
    partnerTelemetryEnabled: false,
    observerTokensEnabled: true,
    observerHandoffEnabled: true,
    observerDeploymentTier: 'testbed',
    observerTestbedVerifyEnabled: true,
    observerAllowWorkflowDispatch: true,
    observerAllowRepoWrites: true,
  });
  // Even if a pre-existing partner-telemetry row exists in Postgres, flag off fails closed.
  const preExisting = await tokens.mintPartnerTelemetry(
    { label: 'pre-existing' },
    { kind: 'hub', slug: null },
  );
  assert.ok(looksLikePartnerTelemetryToken(preExisting.token));

  await withServer(handler, async (call) => {
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens', { token: HUB_ADMIN_JWT })).status,
      404,
    );
    assert.equal(
      (
        await call('POST', '/api/partner-telemetry-tokens', {
          token: HUB_ADMIN_JWT,
          body: { label: 'partner' },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await call('POST', `/api/partner-telemetry-tokens/${preExisting.id}/revoke`, {
          token: HUB_ADMIN_JWT,
          body: {},
        })
      ).status,
      404,
    );
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens/self', { token: preExisting.token }))
        .status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/partner-telemetry/tenants', { token: preExisting.token })).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/tenants/acme/telemetry', { token: preExisting.token })).status,
      403,
    );
  });
});

test('enabling partner telemetry alone does not enable observerTokens, handoffs, or testbed bundle', async () => {
  const { tokens, handler } = makeEnv({
    partnerTelemetryEnabled: true,
    observerTokensEnabled: false,
    observerHandoffEnabled: false,
    observerDeploymentTier: 'testbed',
    observerTestbedVerifyEnabled: true,
    observerAllowWorkflowDispatch: true,
    observerAllowRepoWrites: true,
  });
  const obsPre = await tokens.mintObserver({ label: 'obs-pre' }, { kind: 'hub', slug: null });

  await withServer(handler, async (call) => {
    assert.equal((await call('GET', '/api/observer-tokens', { token: HUB_ADMIN_JWT })).status, 404);
    assert.equal(
      (await call('POST', '/api/observer-tokens', { token: HUB_ADMIN_JWT, body: { label: 'x' } }))
        .status,
      404,
    );
    assert.equal(
      (
        await call('POST', '/api/maintainer-handoffs', {
          token: obsPre.token,
          body: { kind: 'verify_build', summary: 'x', body: 'y' },
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/tenants/acme/pods', { token: obsPre.token })).status,
      403,
    );
  });
});

test('partner telemetry token reads ONLY opted-in telemetry, fails closed on off/revoked opt-in, and blocks all repos/handoffs/testbed/writes', async () => {
  const { pool, audit, handler } = makeEnv({
    partnerTelemetryEnabled: true,
    observerTokensEnabled: true,
    observerHandoffEnabled: true,
    observerDeploymentTier: 'testbed',
    observerTestbedVerifyEnabled: true,
    observerAllowWorkflowDispatch: true,
    observerAllowRepoWrites: true,
  });

  await withServer(handler, async (call) => {
    // Only hub-admin human (hub realm) or hub token may list/mint/revoke partner telemetry tokens.
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens', { token: SPOKE_ADMIN_JWT })).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens', { token: VIEWER_JWT })).status,
      403,
    );
    assert.equal(
      (
        await call('POST', '/api/partner-telemetry-tokens', {
          token: SPOKE_ADMIN_JWT,
          body: { label: 'nope' },
        })
      ).status,
      403,
    );

    const mint = await call('POST', '/api/partner-telemetry-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'Partner telemetry reader', expiresInDays: 7 },
    });
    assert.equal(mint.status, 201);
    const pTok = mint.json;
    assert.ok(looksLikePartnerTelemetryToken(pTok.token));
    assert.equal(pTok.kind, 'partner-telemetry');
    assert.equal(pTok.role, PARTNER_TELEMETRY_ROLE);
    assert.deepEqual(pTok.scopes, ['telemetry:read']);

    const mintAudit = audit.events.find((e) => e.event === 'partner-telemetry-token.minted');
    assert.ok(mintAudit);
    assert.equal(JSON.stringify(mintAudit).includes(pTok.token), false);
    assert.equal(JSON.stringify(mintAudit).includes(sha256Hex(pTok.token)), false);

    const listRes = await call('GET', '/api/partner-telemetry-tokens', { token: HUB_ADMIN_JWT });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.tokens.length, 1);
    assert.equal(listRes.json.tokens[0].token, undefined);
    assert.equal(listRes.json.tokens[0].token_hash, undefined);

    const selfRes = await call('GET', '/api/partner-telemetry-tokens/self', { token: pTok.token });
    assert.equal(selfRes.status, 200);
    assert.deepEqual(selfRes.json, {
      kind: 'partner-telemetry',
      role: PARTNER_TELEMETRY_ROLE,
      tokenId: pTok.id,
      label: 'Partner telemetry reader',
      scopes: ['telemetry:read'],
      binding: 'hub',
      subject: `partner-telemetry:${pTok.id}`,
    });

    // Opted-in tenants list omits `private-co` (off) and `hub` (off) and never leaks budgets/namespace.
    const opted = await call('GET', '/api/partner-telemetry/tenants', { token: pTok.token });
    assert.equal(opted.status, 200);
    assert.deepEqual(opted.json.tenants.map((t) => t.slug).sort(), [
      'acme',
      'config-only',
      'handoff-spoke',
    ]);
    for (const row of opted.json.tenants) {
      assert.equal(row.budgets, undefined);
      assert.equal(row.namespace, undefined);
    }

    // Opted-in tenant telemetry succeeds (200).
    const acmeTel = await call('GET', '/api/tenants/acme/telemetry', { token: pTok.token });
    assert.equal(acmeTel.status, 200);
    assert.equal(acmeTel.json.latest.health, 'ok');
    assert.equal(
      (await call('GET', '/api/tenants/config-only/telemetry', { token: pTok.token })).status,
      200,
    );
    assert.equal(
      (await call('GET', '/api/tenants/acme/expected-hashes', { token: pTok.token })).status,
      200,
    );

    // Non-opted-in tenants (including `hub` when `off`!) fail closed (404).
    assert.equal(
      (await call('GET', '/api/tenants/private-co/telemetry', { token: pTok.token })).status,
      404,
    );
    assert.equal(
      (await call('GET', '/api/tenants/private-co/expected-hashes', { token: pTok.token })).status,
      404,
    );
    assert.equal(
      (await call('GET', '/api/tenants/hub/telemetry', { token: pTok.token })).status,
      404,
    );

    // Negative isolation: partner telemetry token NEVER grants repos, handoffs, testbed:verify,
    // workflow dispatch, fleet/tenant config, logs, secrets, or telemetry writes.
    const forbiddenGets = [
      '/api/repos',
      '/api/repos/example-fleet/tree',
      '/api/repos/example-fleet/file?path=README.md',
      '/api/repos/example-fleet/pulls',
      '/api/repos/example-fleet/workflows/adopt-release.yml/runs',
      '/api/maintainer-handoffs',
      '/api/maintainer-handoffs/11111111-1111-4111-8111-111111111111',
      '/api/tenants/hub/pulse-render?path=/',
      '/api/tenants/hub/site-render?path=/',
      '/api/tenants/handoff-spoke/pulse-render?path=/',
      '/api/tenants/handoff-spoke/site-render?path=/',
      '/api/tenants/handoff-spoke/directives/diag-1',
      '/api/fleet/status',
      '/api/fleet/model-auth',
      '/api/fleet/model-auth/overview',
      '/api/fleet/spend',
      '/api/fleet/projects',
      '/api/tenants',
      '/api/tenants/acme',
      '/api/tenants/acme/pods',
      '/api/tenants/acme/pods/gw-0/logs',
      '/api/tenants/acme/model-auth',
      '/api/tenants/acme/telemetry-opt-in',
      '/api/diagnostics/namespaces',
      '/api/secrets',
      '/api/requests',
      '/api/observer-tokens',
      '/api/partner-telemetry-tokens',
    ];
    for (const path of forbiddenGets) {
      const res = await call('GET', path, { token: pTok.token });
      assert.equal(res.status, 403, `GET ${path} must be 403 for partner-telemetry`);
    }

    const forbiddenPosts = [
      ['/api/repos/example-fleet/issues/1/comments', { body: 'x' }],
      ['/api/repos/example-fleet/pulls/42/merge', {}],
      ['/api/repos/example-fleet/workflows/adopt-release.yml/dispatch', { inputs: {} }],
      ['/api/maintainer-handoffs', { kind: 'verify_build', summary: 'x', body: 'y' }],
      ['/api/maintainer-handoffs/11111111-1111-4111-8111-111111111111/followup', { body: 'x' }],
      ['/api/tenants/hub/directives', { type: 'run-diagnostic', reason: 'x' }],
      ['/api/tenants/handoff-spoke/directives', { type: 'run-diagnostic', reason: 'x' }],
      ['/api/tenants/acme/telemetry', { health: 'ok', hashes: {} }],
      ['/api/partner-telemetry-tokens', { label: 'esc' }],
      [`/api/partner-telemetry-tokens/${pTok.id}/revoke`, {}],
    ];
    for (const [path, body] of forbiddenPosts) {
      const res = await call('POST', path, { token: pTok.token, body });
      assert.equal(res.status, 403, `POST ${path} must be 403 for partner-telemetry`);
    }
    assert.equal(
      (
        await call('PATCH', '/api/tenants/acme/telemetry-opt-in', {
          token: pTok.token,
          body: { level: 'off' },
        })
      ).status,
      403,
    );

    // Observer token cannot use partner-telemetry routes or read telemetry!
    const obsMint = await call('POST', '/api/observer-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'testbed-obs' },
    });
    assert.equal(obsMint.status, 201);
    assert.equal(
      (await call('GET', '/api/tenants/acme/telemetry', { token: obsMint.json.token })).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/partner-telemetry/tenants', { token: obsMint.json.token })).status,
      403,
    );
    // Observer fleet/status omits off spokes (`private-co`), keeping opted-in spokes and `hub`.
    const obsFleet = await call('GET', '/api/fleet/status', { token: obsMint.json.token });
    assert.equal(obsFleet.status, 200);
    assert.deepEqual(obsFleet.json.tenants.map((t) => t.slug).sort(), [
      'acme',
      'config-only',
      'handoff-spoke',
      'hub',
    ]);

    // Defense-in-depth: even if a DB token row was tampered to carry extra scopes, they are ignored.
    const row = pool.tables.tokens.find((r) => r.id === pTok.id);
    assert.ok(row);
    row.scopes = [
      'telemetry:read',
      'repos:read',
      'repos:write',
      'observer:handoff',
      'testbed:verify',
      'repos:workflow-dispatch',
    ];
    assert.equal((await call('GET', '/api/repos', { token: pTok.token })).status, 403);
    assert.equal(
      (
        await call('POST', '/api/maintainer-handoffs', {
          token: pTok.token,
          body: { kind: 'verify_build', summary: 'x', body: 'y' },
        })
      ).status,
      403,
    );
    assert.equal(
      (await call('GET', '/api/tenants/hub/pulse-render?path=/', { token: pTok.token })).status,
      403,
    );

    // Spoke admin revokes telemetry opt-in -> immediately fails closed (404) & disappears from list.
    const revOpt = await call('PATCH', '/api/tenants/acme/telemetry-opt-in', {
      token: SPOKE_ADMIN_JWT,
      body: { level: 'off' },
    });
    assert.equal(revOpt.status, 200);
    assert.equal(
      (await call('GET', '/api/tenants/acme/telemetry', { token: pTok.token })).status,
      404,
    );
    assert.equal(
      (await call('GET', '/api/tenants/acme/expected-hashes', { token: pTok.token })).status,
      404,
    );
    const optedAfter = await call('GET', '/api/partner-telemetry/tenants', { token: pTok.token });
    assert.deepEqual(optedAfter.json.tenants.map((t) => t.slug).sort(), [
      'config-only',
      'handoff-spoke',
    ]);

    // Token revocation immediately invalidates token (401).
    const revTok = await call('POST', `/api/partner-telemetry-tokens/${pTok.id}/revoke`, {
      token: HUB_ADMIN_JWT,
      body: {},
    });
    assert.equal(revTok.status, 200);
    assert.equal(revTok.json.revoked, true);
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens/self', { token: pTok.token })).status,
      401,
    );
    assert.equal(
      (await call('GET', '/api/tenants/config-only/telemetry', { token: pTok.token })).status,
      401,
    );

    // Expiry invalidates a partner telemetry token once clock passes expiresAt.
    const expMint = await call('POST', '/api/partner-telemetry-tokens', {
      token: HUB_ADMIN_JWT,
      body: { label: 'Expiring telemetry reader', expiresInDays: 1 },
    });
    assert.equal(expMint.status, 201);
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens/self', { token: expMint.json.token }))
        .status,
      200,
    );
    pool.now = Date.now() + 2 * 24 * 60 * 60 * 1000;
    assert.equal(
      (await call('GET', '/api/partner-telemetry-tokens/self', { token: expMint.json.token }))
        .status,
      401,
    );
  });
});
