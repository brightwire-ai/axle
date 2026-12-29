import assert from 'node:assert/strict';
import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { OidcVerifier } from '../src/oidc.js';
import { ReleaseAutoUpdate } from '../src/release-auto-update.js';
import { Releases } from '../src/releases.js';
import { Repos } from '../src/repos.js';
import { FakeAudit, MemPool } from './fakes.js';

const ORG = 'example-org';
const FLEET = `${ORG}/example-fleet`;
const PLATFORM = `${ORG}/axle`;
const SHA = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const DIGEST_MAIN = `sha256:${'c'.repeat(64)}`;
const HUB_TOKEN = 'hub-token-test-fixture-value';
const ISSUER = 'https://auth.example.test/realms/hub';
const JWKS_URL = `${ISSUER}/protocol/openid-connect/certs`;

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin-1',
  email: 'admin@example.test',
  client: 'pulse',
  scopes: ['requests:approve', 'repos:read', 'releases:read'],
};

const OTHER_ADMIN = {
  ...HUB_ADMIN,
  subject: 'sub-admin-2',
  email: 'other@example.test',
};

const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  subject: 'sub-spoke-1',
  email: 'spoke@example.test',
  client: 'pulse',
  scopes: ['secrets:write-value'],
};

const HUB_AGENT = {
  kind: 'hub-agent',
  persona: 'ops',
  role: 'admin',
  scopes: ['releases:read', 'repos:read'],
};

const HUB_SERVICE = {
  kind: 'hub',
  scopes: ['*'],
};

function makeOidcSetup() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const verifier = new OidcVerifier({
    config: {
      issuers: [{ binding: 'hub', issuer: ISSUER, jwksUrl: JWKS_URL }],
      audiences: ['control-api'],
      groupRoles: { 'hub-admins': 'hub-admin' },
      mfaRequired: true,
      mfaAmr: ['otp', 'mfa', 'hwk'],
      mfaAcr: ['mfa'],
    },
    fetch: async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 }),
  });
  const mint = (claims) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString(
      'base64url',
    );
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = cryptoSign('sha256', Buffer.from(`${header}.${payload}`), privateKey).toString(
      'base64url',
    );
    return `${header}.${payload}.${sig}`;
  };
  return { verifier, mint };
}

function makeHarness({
  deploymentTier = 'production',
  manifests = [],
  pulls = [],
  workflowDispatches = [],
  workflowRuns = null,
  commitChecks = null,
  merged = [],
  defaultClass = 'a',
  oidcVerifier = null,
  now = Date.now,
  staleDispatchTimeoutMs = undefined,
  workflowAllowlist = [
    {
      repo: FLEET,
      workflow: 'adopt-release.yml',
      ref: 'main',
      allowedInputs: ['version', 'digest', 'downgrade'],
    },
  ],
  releaseAdoptImplicit = true,
  githubEnabled = true,
  reposAllowlist = ['example-fleet'],
  fleetRepo = FLEET,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const releases = new Releases({ pool, audit, hubSlug: 'hub' });
  for (const m of manifests) {
    pool.tables.release_manifests.push({
      id: m.id || 'm-1',
      version: m.version,
      manifest_digest: m.manifestDigest ?? DIGEST,
      commit_sha: m.commit || SHA,
      registry: 'ghcr.io/example-org/axle',
      repo: PLATFORM,
      ref: m.ref || `refs/tags/${m.version}`,
      workflow: 'release.yml',
      run_id: m.runId || '100',
      run_url: `https://github.com/${PLATFORM}/actions/runs/${m.runId || '100'}`,
      provenance: m.provenance || 'workflow-tag',
      source: 'github-actions',
      recorded_by: 'github-actions:example-org/axle',
      images_count: 2,
      charts_count: 1,
      packs_count: 1,
      charts_json: [],
      manifest_created_at: m.createdAt || '2026-12-18T10:00:00Z',
      created_at: m.createdAt || '2026-12-18T10:00:00Z',
    });
  }
  const github = {
    appLogin: 'axle-bot[bot]',
    installationRepositories: async () => [{ fullName: FLEET, name: 'example-fleet' }],
    dispatchWorkflow: async (repo, workflow, ref, inputs) => {
      const runNum = 9100 + workflowDispatches.length;
      workflowDispatches.push({ repo, workflow, ref, inputs, runId: String(runNum) });
      return { runId: String(runNum), url: `https://github.com/${FLEET}/actions/runs/${runNum}` };
    },
    listWorkflowRuns: async () =>
      typeof workflowRuns === 'function'
        ? workflowRuns()
        : Array.isArray(workflowRuns)
          ? workflowRuns
          : [],
    listPullRequests: async () => pulls.map((p) => ({ ...p })),
    pullRequest: async (_repo, number) => {
      const hit = pulls.find((p) => p.number === number);
      if (!hit) throw Object.assign(new Error('not found'), { status: 404 });
      return { ...hit };
    },
    pullRequestFiles: async () => [
      { filename: 'versions.yaml', status: 'modified', additions: 2, deletions: 2 },
    ],
    listPullRequestReviews: async () => [],
    commitChecks: async (repo, sha) =>
      typeof commitChecks === 'function'
        ? commitChecks(repo, sha)
        : {
            pending: 0,
            failed: 0,
            total: 1,
            names: ['ci'],
            outcomes: [{ name: 'ci', state: 'success' }],
          },
    mergeQueueStatus: async () => ({ enabled: false }),
    mergePullRequest: async (repo, number, opts) => {
      merged.push({ repo, number, opts });
      return { merged: true, sha: SHA, message: 'merged' };
    },
  };
  const repos = new Repos({
    github: githubEnabled ? github : null,
    audit,
    loadPolicy: async () => ({
      version: 1,
      defaults: { unlisted: defaultClass },
      hubAdmin: { mergeWithoutApproval: true },
      hubAgent: { mergeWhenGreen: ['green', 'a'] },
      repos: {},
      depth0: [],
    }),
    config: {
      org: ORG,
      allowlist: reposAllowlist,
      fleet: { repo: fleetRepo, base: 'main' },
      workflowAllowlist,
      releaseAdoptImplicit,
    },
  });
  const releaseAutoUpdate = new ReleaseAutoUpdate({
    pool,
    audit,
    releases,
    repos,
    deploymentTier,
    hubSlug: 'hub',
    now,
    ...(staleDispatchTimeoutMs !== undefined ? { staleDispatchTimeoutMs } : {}),
  });
  const confirmations = new ConfirmationStore();
  const router = buildRouter({
    repos,
    releases,
    confirmations,
    releaseAutoUpdate,
    hubSlug: 'hub',
  });
  const authenticator = oidcVerifier
    ? createAuthenticator({
        hubToken: HUB_TOKEN,
        lookupTenantToken: async () => null,
        oidc: oidcVerifier,
      })
    : null;

  const call = async (principalOrToken, method, path, body = undefined) => {
    const useAuth = typeof principalOrToken === 'string' || principalOrToken === null;
    const handler = createHandler({
      router,
      authenticator: useAuth
        ? authenticator ||
          createAuthenticator({ hubToken: HUB_TOKEN, lookupTenantToken: async () => null })
        : { authenticate: async () => principalOrToken },
      audit,
    });
    let status = 200;
    let raw = '';
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = {
      host: 'example.test',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    };
    if (typeof principalOrToken === 'string') {
      headers.authorization = `Bearer ${principalOrToken}`;
    } else if (principalOrToken !== null) {
      headers.authorization = 'Bearer test';
    }
    const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
      method,
      url: path,
      headers,
    });
    const res = {
      setHeader() {},
      writeHead(code) {
        status = code;
      },
      end(chunk) {
        raw = chunk ? String(chunk) : '';
      },
    };
    await handler(req, res);
    return { status, body: raw ? JSON.parse(raw) : null };
  };

  return { call, audit, pool, repos, releaseAutoUpdate, workflowDispatches, merged };
}

test('GET /api/hub/releases/auto-update defaults to off for unconfigured deployments and fails closed on unauthorized callers', async () => {
  assert.equal(HUMAN_ROUTES['GET /api/hub/releases/auto-update'], undefined);
  assert.equal(HUMAN_ROUTES['POST /api/hub/releases/auto-update'], undefined);

  const { call } = makeHarness({ deploymentTier: 'production' });

  // Unauthenticated -> 401
  const unauth = await call(null, 'GET', '/api/hub/releases/auto-update');
  assert.equal(unauth.status, 401);

  // Non-hub-admin callers -> 403
  assert.equal((await call(SPOKE_ADMIN, 'GET', '/api/hub/releases/auto-update')).status, 403);
  assert.equal((await call(HUB_AGENT, 'GET', '/api/hub/releases/auto-update')).status, 403);

  // Hub admin reads default-off setting
  const res = await call(HUB_ADMIN, 'GET', '/api/hub/releases/auto-update');
  assert.equal(res.status, 200);
  assert.equal(res.body.mode, 'off');
  assert.equal(res.body.autoMerge, false);
  assert.equal(res.body.deploymentTier, 'production');
  assert.deepEqual(res.body.allowedModes, ['off', 'tagged']);
  assert.equal(res.body.configured, false);

  // Hub service token can also read
  const hubRead = await call(HUB_SERVICE, 'GET', '/api/hub/releases/auto-update');
  assert.equal(hubRead.status, 200);
  assert.equal(hubRead.body.mode, 'off');
});

test('POST /api/hub/releases/auto-update enforces OIDC MFA, hub-admin human session, confirmation binding, audit trail, and persistence round-trip', async () => {
  const { verifier, mint } = makeOidcSetup();
  const { call, audit } = makeHarness({ deploymentTier: 'production', oidcVerifier: verifier });
  const nowSec = Math.floor(Date.now() / 1000);

  const noMfaJwt = mint({
    iss: ISSUER,
    sub: 'sub-admin-1',
    aud: 'control-api',
    typ: 'Bearer',
    email: 'admin@example.test',
    email_verified: true,
    groups: ['/hub-admins'],
    amr: ['pwd'],
    exp: nowSec + 300,
    iat: nowSec - 5,
  });
  const mfaJwt = mint({
    iss: ISSUER,
    sub: 'sub-admin-1',
    aud: 'control-api',
    typ: 'Bearer',
    email: 'admin@example.test',
    email_verified: true,
    groups: ['/hub-admins'],
    amr: ['pwd', 'otp'],
    exp: nowSec + 300,
    iat: nowSec - 5,
  });

  // Unauthenticated -> 401
  assert.equal(
    (await call(null, 'POST', '/api/hub/releases/auto-update', { mode: 'tagged' })).status,
    401,
  );

  // Valid hub-admin JWT WITHOUT MFA -> 403
  const noMfa = await call(noMfaJwt, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'tagged',
    autoMerge: false,
  });
  assert.equal(noMfa.status, 403);
  assert.match(noMfa.body.error, /multi-factor/i);

  // Hub service token, spoke-admin, and hub-agent cannot mutate -> 403
  assert.equal(
    (await call(HUB_TOKEN, 'POST', '/api/hub/releases/auto-update', { mode: 'tagged' })).status,
    403,
  );
  assert.equal(
    (
      await call(SPOKE_ADMIN, 'POST', '/api/confirmations', {
        action: 'release.auto-update.set',
        mode: 'tagged',
      })
    ).status,
    403,
  );
  assert.equal(
    (await call(HUB_AGENT, 'POST', '/api/hub/releases/auto-update', { mode: 'tagged' })).status,
    403,
  );

  // Missing confirmationId fails closed
  const noCnf = await call(mfaJwt, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: false,
  });
  assert.equal(noCnf.status, 403);

  // Invalid combinations fail closed (autoMerge=true while mode=off)
  const badCombo = await call(mfaJwt, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'off',
    autoMerge: true,
  });
  assert.equal(badCombo.status, 400);

  // Step 1: preview with MFA JWT
  const preview = await call(mfaJwt, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'tagged',
    autoMerge: true,
  });
  assert.equal(preview.status, 200);
  assert.match(preview.body.id, /^cnf_/);
  assert.equal(preview.body.preview.mode, 'tagged');
  assert.equal(preview.body.preview.autoMerge, true);

  // Unaccepted confirmation fails closed
  const unaccepted = await call(mfaJwt, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: true,
    confirmationId: preview.body.id,
  });
  assert.equal(unaccepted.status, 403);

  // Different admin cannot accept
  const wrongAdmin = await call(
    OTHER_ADMIN,
    'POST',
    `/api/confirmations/${preview.body.id}/accept`,
  );
  assert.equal(wrongAdmin.status, 403);

  // Step 2: accept
  const accepted = await call(mfaJwt, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  assert.equal(accepted.status, 200);

  // Parameter tampering after confirmation fails closed
  const tampered = await call(mfaJwt, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: false,
    confirmationId: preview.body.id,
  });
  assert.equal(tampered.status, 403);

  // Step 3: apply confirmed update
  const applied = await call(mfaJwt, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: true,
    confirmationId: preview.body.id,
  });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.mode, 'tagged');
  assert.equal(applied.body.autoMerge, true);
  assert.equal(applied.body.configured, true);
  assert.match(applied.body.updatedBy, /admin@example\.test/);

  // Replay fails closed
  const replay = await call(mfaJwt, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: true,
    confirmationId: preview.body.id,
  });
  assert.equal(replay.status, 403);

  // Persistence round-trip via GET
  const reread = await call(mfaJwt, 'GET', '/api/hub/releases/auto-update');
  assert.equal(reread.status, 200);
  assert.equal(reread.body.mode, 'tagged');
  assert.equal(reread.body.autoMerge, true);

  // Append-only audit event emitted
  const ev = audit.events.find((e) => e.event === 'release.auto-update.updated');
  assert.ok(ev, 'expected release.auto-update.updated audit event');
  assert.equal(ev.data.mode, 'tagged');
  assert.equal(ev.data.autoMerge, true);
  assert.equal(ev.data.previousMode, 'off');
  assert.equal(ev.data.previousAutoMerge, false);
});

test('production hubs refuse mode=main while testbed hubs allow mode=main', async () => {
  const prod = makeHarness({ deploymentTier: 'production' });
  const prodRefused = await prod.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'main',
    autoMerge: false,
  });
  assert.equal(prodRefused.status, 403);
  assert.match(prodRefused.body.error, /testbed/i);

  const testbed = makeHarness({ deploymentTier: 'testbed' });
  const initial = await testbed.call(HUB_ADMIN, 'GET', '/api/hub/releases/auto-update');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.deploymentTier, 'testbed');
  assert.deepEqual(initial.body.allowedModes, ['off', 'tagged', 'main']);

  const preview = await testbed.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'main',
    autoMerge: true,
  });
  assert.equal(preview.status, 200);
  await testbed.call(HUB_ADMIN, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  const ok = await testbed.call(HUB_ADMIN, 'POST', '/api/hub/releases/auto-update', {
    mode: 'main',
    autoMerge: true,
    confirmationId: preview.body.id,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.mode, 'main');
  assert.equal(ok.body.autoMerge, true);
});

test('ReleaseAutoUpdate.sweep stays idle when off, dispatches signed immutable manifests when opted in, and honors autoMerge', async () => {
  const dispatches = [];
  const merged = [];
  const h = makeHarness({
    deploymentTier: 'production',
    manifests: [
      {
        id: 'm-dev',
        version: '0.0.0-dev.20261218100000',
        manifestDigest: DIGEST_MAIN,
        provenance: 'workflow-main',
        createdAt: '2026-12-18T11:00:00Z',
      },
      {
        id: 'm-tag',
        version: 'v1.5.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
        createdAt: '2026-12-18T10:00:00Z',
      },
    ],
    workflowDispatches: dispatches,
    merged,
  });

  // Default off -> never dispatches
  const offOut = await h.releaseAutoUpdate.sweep();
  assert.equal(offOut.skipped, 'off');
  assert.equal(dispatches.length, 0);

  // Opt into tagged (autoMerge=false) -> picks v1.5.0 (ignores dev manifest) and dispatches with immutable digest
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const dispOut = await h.releaseAutoUpdate.sweep();
  assert.equal(dispOut.action, 'dispatched');
  assert.equal(dispOut.version, 'v1.5.0');
  assert.equal(dispatches.length, 1);
  assert.deepEqual(dispatches[0].inputs, { version: 'v1.5.0', digest: DIGEST });

  const state = await h.releaseAutoUpdate.get();
  assert.equal(state.lastAdoptedVersion, 'v1.5.0');
  assert.equal(state.lastCheckOutcome, 'dispatched');
  assert.ok(state.lastCheckedAt);

  // Second sweep immediately after dispatch reports in-progress (no duplicate dispatch)
  const again = await h.releaseAutoUpdate.sweep();
  assert.equal(again.action, 'in-progress');
  assert.equal(dispatches.length, 1);
});

test('ReleaseAutoUpdate.sweep auto-merges green-CI release/* PRs only when autoMerge=true and never bypasses policy failures', async () => {
  const merged = [];
  const pulls = [
    {
      number: 55,
      title: 'Adopt Axle release v1.5.0',
      state: 'open',
      merged: false,
      draft: false,
      headRef: 'release/v1.5.0',
      baseRef: 'main',
      headSha: SHA,
      author: 'github-actions[bot]',
      mergeable: true,
      mergeableState: 'clean',
      url: `https://github.com/${FLEET}/pull/55`,
    },
  ];

  const h = makeHarness({
    deploymentTier: 'production',
    manifests: [{ version: 'v1.5.0', manifestDigest: DIGEST, provenance: 'workflow-tag' }],
    pulls,
    merged,
  });

  // With autoMerge=false, stops at open PR and does NOT merge
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const prOpen = await h.releaseAutoUpdate.sweep();
  assert.equal(prOpen.action, 'pr-open');
  assert.equal(merged.length, 0);

  // With autoMerge=true, merges green release/* PR through repos.merge
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: true,
    actor: 'human:admin@example.test',
  });
  const didMerge = await h.releaseAutoUpdate.sweep();
  assert.equal(didMerge.action, 'merged');
  assert.equal(merged.length, 1);
  assert.equal(merged[0].number, 55);
  assert.ok(h.audit.events.some((e) => e.event === 'release.auto-update.merged'));
  const mergeRepoWrite = h.audit.events.find(
    (e) => e.event === 'repo.write' && e.data?.op === 'merge',
  );
  assert.ok(mergeRepoWrite, 'expected repo.write audit event for merge');
  assert.equal(mergeRepoWrite.data.for, 'release-auto-update');
  assert.match(String(mergeRepoWrite.data.audit || ''), /auto-update \(tagged\)/);

  // Core merge class PRs are ALWAYS refused by real merge policy (never bypassed), recorded as blocked, and audited
  const blockedHarness = makeHarness({
    deploymentTier: 'production',
    manifests: [{ version: 'v1.5.0', manifestDigest: DIGEST, provenance: 'workflow-tag' }],
    pulls,
    defaultClass: 'core',
  });
  await blockedHarness.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: true,
    actor: 'human:admin@example.test',
  });
  const blocked = await blockedHarness.releaseAutoUpdate.sweep();
  assert.equal(blocked.action, 'blocked');
  assert.match(blocked.error, /core|approval|merge/i);
  assert.equal(blockedHarness.merged.length, 0);
  const blockedState = await blockedHarness.releaseAutoUpdate.get();
  assert.equal(blockedState.lastCheckOutcome, 'blocked');
  assert.ok(
    blockedHarness.audit.events.some((e) => e.event === 'release.auto-update.merge-blocked'),
  );

  // Channel mismatch: a leftover open release/0.0.0-dev.* PR does NOT get auto-merged AND does NOT deadlock tagged mode
  const devDispatches = [];
  const devPrHarness = makeHarness({
    deploymentTier: 'production',
    manifests: [{ version: 'v1.5.0', manifestDigest: DIGEST, provenance: 'workflow-tag' }],
    pulls: [{ ...pulls[0], number: 56, headRef: 'release/0.0.0-dev.20261218100000' }],
    workflowDispatches: devDispatches,
  });
  await devPrHarness.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: true,
    actor: 'human:admin@example.test',
  });
  const devResult = await devPrHarness.releaseAutoUpdate.sweep();
  assert.equal(devResult.action, 'dispatched');
  assert.equal(devResult.version, 'v1.5.0');
  assert.equal(devPrHarness.merged.length, 0);
  assert.equal(devDispatches.length, 1);
  const dispatchRepoWrite = devPrHarness.audit.events.find(
    (e) => e.event === 'repo.write' && e.data?.op === 'workflow-dispatch',
  );
  assert.ok(dispatchRepoWrite, 'expected repo.write audit event for dispatch');
  assert.equal(dispatchRepoWrite.data.for, 'release-auto-update');
  assert.match(String(dispatchRepoWrite.data.audit || ''), /auto-update \(tagged\)/);
});

test('ReleaseAutoUpdate.sweep tagged mode is not starved by 30+ newer workflow-main manifests and falls back to direct checks when overview omits checks', async () => {
  const manyDevManifests = Array.from({ length: 30 }, (_, i) => ({
    id: `m-dev-${i}`,
    version: `0.0.0-dev.2026121810${String(i).padStart(4, '0')}`,
    manifestDigest: DIGEST_MAIN,
    provenance: 'workflow-main',
    runId: String(200 + i),
    createdAt: new Date(Date.parse('2026-12-18T11:00:00Z') + i * 60_000).toISOString(),
  }));
  const dispatches = [];
  const starved = makeHarness({
    deploymentTier: 'production',
    manifests: [
      ...manyDevManifests,
      {
        id: 'm-tag-old',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
        runId: '50',
        createdAt: '2026-12-18T09:00:00Z',
      },
    ],
    workflowDispatches: dispatches,
  });
  await starved.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const out = await starved.releaseAutoUpdate.sweep();
  assert.equal(out.action, 'dispatched');
  assert.equal(out.version, 'v1.6.0');
  assert.equal(dispatches.length, 1);

  // Direct checks fallback when pullsOverview omits checks (e.g. >150 open PRs)
  const merged = [];
  const pr = {
    number: 88,
    title: 'Adopt Axle release v1.6.0',
    state: 'open',
    merged: false,
    draft: false,
    headRef: 'release/v1.6.0',
    baseRef: 'main',
    headSha: SHA,
    author: 'github-actions[bot]',
    mergeable: true,
    mergeableState: 'clean',
    url: `https://github.com/${FLEET}/pull/88`,
  };
  const fallbackHarness = makeHarness({
    deploymentTier: 'production',
    manifests: [{ version: 'v1.6.0', manifestDigest: DIGEST, provenance: 'workflow-tag' }],
    pulls: [pr],
    merged,
  });
  fallbackHarness.releaseAutoUpdate.repos.pullsOverview = async () => ({
    pulls: [
      {
        repo: FLEET,
        number: 88,
        headRef: 'release/v1.6.0',
        headSha: null,
        draft: false,
        checks: null,
        url: pr.url,
      },
    ],
  });
  await fallbackHarness.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: true,
    actor: 'human:admin@example.test',
  });
  const mergedOut = await fallbackHarness.releaseAutoUpdate.sweep();
  assert.equal(mergedOut.action, 'merged');
  assert.equal(merged.length, 1);
  assert.equal(merged[0].number, 88);
});

test('ReleaseAutoUpdate.sweep tracks in-progress dispatches, retries failed or stale runs, and marks up-to-date only after run success', async () => {
  let clockMs = Date.parse('2026-12-19T00:00:00Z');
  let runs = [];
  const dispatches = [];
  const h = makeHarness({
    deploymentTier: 'production',
    manifests: [{ version: 'v1.7.0', manifestDigest: DIGEST, provenance: 'workflow-tag' }],
    workflowDispatches: dispatches,
    workflowRuns: () => runs,
    now: () => clockMs,
    staleDispatchTimeoutMs: 30 * 60_000,
  });

  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });

  // 1. Initial dispatch creates run 9100
  const first = await h.releaseAutoUpdate.sweep();
  assert.equal(first.action, 'dispatched');
  assert.equal(first.version, 'v1.7.0');
  assert.equal(dispatches.length, 1);

  // 2. While run 9100 is in_progress, subsequent sweep reports in-progress (NOT up-to-date) and does not duplicate-dispatch
  clockMs += 5 * 60_000;
  runs = [
    {
      id: 9100,
      status: 'in_progress',
      conclusion: null,
      createdAt: '2026-12-19T00:00:05Z',
      updatedAt: '2026-12-19T00:02:00Z',
      url: `https://github.com/${FLEET}/actions/runs/9100`,
    },
  ];
  const running = await h.releaseAutoUpdate.sweep();
  assert.equal(running.action, 'in-progress');
  assert.equal(dispatches.length, 1);
  assert.equal((await h.releaseAutoUpdate.get()).lastCheckOutcome, 'in-progress');

  // 3. When run 9100 fails without creating a PR, next sweep retries dispatch (run 9101)
  clockMs += 5 * 60_000;
  runs = [
    {
      id: 9100,
      status: 'completed',
      conclusion: 'failure',
      createdAt: '2026-12-19T00:00:05Z',
      updatedAt: '2026-12-19T00:08:00Z',
      url: `https://github.com/${FLEET}/actions/runs/9100`,
    },
  ];
  const retryFailed = await h.releaseAutoUpdate.sweep();
  assert.equal(retryFailed.action, 'dispatched');
  assert.equal(retryFailed.version, 'v1.7.0');
  assert.equal(dispatches.length, 2);
  assert.equal(
    (await h.releaseAutoUpdate.get()).lastAdoptRunUrl,
    `https://github.com/${FLEET}/actions/runs/9101`,
  );

  // 4. When run 9101 is stuck/absent past staleDispatchTimeoutMs without creating a PR, next sweep retries (run 9102)
  clockMs += 35 * 60_000;
  runs = [
    {
      id: 9101,
      status: 'in_progress',
      conclusion: null,
      createdAt: '2026-12-19T00:10:05Z',
      updatedAt: '2026-12-19T00:10:05Z',
      url: `https://github.com/${FLEET}/actions/runs/9101`,
    },
  ];
  const retryStale = await h.releaseAutoUpdate.sweep();
  assert.equal(retryStale.action, 'dispatched');
  assert.equal(retryStale.version, 'v1.7.0');
  assert.equal(dispatches.length, 3);

  // 5. Once run 9102 completes with conclusion=success and no open PR remains, sweep transitions to up-to-date
  clockMs += 5 * 60_000;
  runs = [
    {
      id: 9102,
      status: 'completed',
      conclusion: 'success',
      createdAt: '2026-12-19T00:45:05Z',
      updatedAt: '2026-12-19T00:48:00Z',
      url: `https://github.com/${FLEET}/actions/runs/9102`,
    },
  ];
  const done = await h.releaseAutoUpdate.sweep();
  assert.equal(done.action, 'up-to-date');
  assert.equal(done.version, 'v1.7.0');
  assert.equal(dispatches.length, 3);

  // 6. Subsequent sweep stays up-to-date without re-dispatching
  clockMs += 60 * 60_000;
  runs = [];
  const stillDone = await h.releaseAutoUpdate.sweep();
  assert.equal(stillDone.action, 'up-to-date');
  assert.equal(dispatches.length, 3);
});

test('ReleaseAutoUpdate.sweep emits release.auto-update.blocked audit event when matching PR has failed checks', async () => {
  const pulls = [
    {
      number: 77,
      title: 'Adopt Axle release v1.8.0',
      state: 'open',
      merged: false,
      draft: false,
      headRef: 'release/v1.8.0',
      baseRef: 'main',
      headSha: SHA,
      author: 'github-actions[bot]',
      mergeable: true,
      mergeableState: 'unstable',
      url: `https://github.com/${FLEET}/pull/77`,
    },
  ];
  const h = makeHarness({
    deploymentTier: 'production',
    manifests: [{ version: 'v1.8.0', manifestDigest: DIGEST, provenance: 'workflow-tag' }],
    pulls,
    commitChecks: () => ({
      pending: 0,
      failed: 1,
      total: 1,
      names: ['ci'],
      outcomes: [{ name: 'ci', state: 'failure' }],
    }),
  });
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: true,
    actor: 'human:admin@example.test',
  });

  const out = await h.releaseAutoUpdate.sweep();
  assert.equal(out.action, 'blocked');
  assert.equal(out.number, 77);
  const state = await h.releaseAutoUpdate.get();
  assert.equal(state.lastCheckOutcome, 'blocked');
  assert.match(state.lastError, /PR #77 checks failed/);

  const blockedEvent = h.audit.events.find((e) => e.event === 'release.auto-update.blocked');
  assert.ok(blockedEvent, 'expected release.auto-update.blocked audit event for failed PR checks');
  assert.equal(blockedEvent.subject, `${FLEET}#77`);
  assert.equal(blockedEvent.data.mode, 'tagged');
  assert.equal(blockedEvent.data.number, 77);
  assert.equal(blockedEvent.data.headRef, 'release/v1.8.0');
  assert.match(String(blockedEvent.data.reason || ''), /PR #77 checks failed/);
});

test('auto-update save and sweep work with workflowAllowlist [] when fleet and GitHub App are configured', async () => {
  const dispatches = [];
  const h = makeHarness({
    workflowAllowlist: [],
    workflowDispatches: dispatches,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.5.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });

  const initial = await h.call(HUB_ADMIN, 'GET', '/api/hub/releases/auto-update');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.mode, 'off');

  const idle = await h.releaseAutoUpdate.sweep();
  assert.equal(idle.skipped, 'off');
  assert.equal(dispatches.length, 0);

  const preview = await h.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'tagged',
    autoMerge: false,
  });
  assert.equal(preview.status, 200);
  await h.call(HUB_ADMIN, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  const saved = await h.call(HUB_ADMIN, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: false,
    confirmationId: preview.body.id,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.mode, 'tagged');

  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.action, 'dispatched');
  assert.equal(swept.version, 'v1.5.0');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].workflow, 'adopt-release.yml');
  assert.equal(dispatches[0].ref, 'main');
});

test('a previously saved idle auto-update policy stays idle until a hub admin re-confirms it', async () => {
  const dispatches = [];
  const h = makeHarness({
    workflowAllowlist: [],
    workflowDispatches: dispatches,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });
  h.pool.tables.release_auto_update_settings = [
    {
      hub_slug: 'hub',
      mode: 'tagged',
      auto_merge: false,
      updated_by: 'human:admin@example.test',
      updated_at: '2026-12-01T00:00:00Z',
      last_check_outcome: '',
      last_error: '',
    },
  ];

  const before = await h.call(HUB_ADMIN, 'GET', '/api/hub/releases/auto-update');
  assert.equal(before.status, 200);
  assert.equal(before.body.mode, 'tagged');
  assert.equal(before.body.needsReconfirm, true);

  const idle = await h.releaseAutoUpdate.sweep();
  assert.equal(idle.skipped, 'needs-reconfirm');
  assert.equal(dispatches.length, 0);

  const preview = await h.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.auto-update.set',
    mode: 'tagged',
    autoMerge: false,
  });
  assert.equal(preview.status, 200);
  await h.call(HUB_ADMIN, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  const saved = await h.call(HUB_ADMIN, 'POST', '/api/hub/releases/auto-update', {
    mode: 'tagged',
    autoMerge: false,
    confirmationId: preview.body.id,
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.needsReconfirm, false);
  assert.equal(saved.body.dispatchPermitVersion, '1');

  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.action, 'dispatched');
  assert.equal(dispatches.length, 1);
});

test('explicitly disabling the implicit adopt-release permit keeps sweeps idle even after a saved policy', async () => {
  const dispatches = [];
  const h = makeHarness({
    workflowAllowlist: [],
    releaseAdoptImplicit: false,
    workflowDispatches: dispatches,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const saved = await h.releaseAutoUpdate.get();
  assert.equal(saved.needsReconfirm, true);
  assert.equal(saved.dispatchPermittedAtSave, false);
  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.skipped, 'needs-reconfirm');
  assert.equal(dispatches.length, 0);
});

test('saving auto-update without GitHub App access does not record dispatch consent', async () => {
  const allowlist = [
    {
      repo: FLEET,
      workflow: 'adopt-release.yml',
      ref: 'main',
      allowedInputs: ['version', 'digest', 'downgrade'],
    },
  ];
  const unavailable = makeHarness({
    workflowAllowlist: allowlist,
    githubEnabled: false,
  });
  await unavailable.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const saved = await unavailable.releaseAutoUpdate.get();
  assert.equal(saved.dispatchPermittedAtSave, false);
  assert.equal(saved.needsReconfirm, true);

  const restored = makeHarness({
    workflowAllowlist: allowlist,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });
  restored.pool.tables.release_auto_update_settings =
    unavailable.pool.tables.release_auto_update_settings;
  const idle = await restored.releaseAutoUpdate.sweep();
  assert.equal(idle.skipped, 'needs-reconfirm');
});

test('saving auto-update without repos allowlist access does not record dispatch consent', async () => {
  const h = makeHarness({
    workflowAllowlist: [
      {
        repo: FLEET,
        workflow: 'adopt-release.yml',
        ref: 'main',
        allowedInputs: ['version', 'digest', 'downgrade'],
      },
    ],
    reposAllowlist: [],
  });
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const saved = await h.releaseAutoUpdate.get();
  assert.equal(saved.dispatchPermittedAtSave, false);
  assert.equal(saved.needsReconfirm, true);
  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.skipped, 'needs-reconfirm');
});

test('an explicit adopt-release entry for a repo outside REPOS_ALLOWLIST does not record consent', async () => {
  const dispatches = [];
  const h = makeHarness({
    reposAllowlist: ['other-repo'],
    workflowDispatches: dispatches,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });
  assert.equal(h.repos.enabled, true);
  assert.equal(h.repos.allowed(FLEET), false);
  assert.equal(h.repos.hubContext().adoptWorkflow.configured, false);
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const saved = await h.releaseAutoUpdate.get();
  assert.equal(saved.dispatchPermittedAtSave, false);
  assert.equal(saved.needsReconfirm, true);
  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.skipped, 'needs-reconfirm');
  assert.equal(dispatches.length, 0);
});

test('an explicit adopt-release allowlist records consent and sweeps without a fleet repo', async () => {
  const dispatches = [];
  const h = makeHarness({
    fleetRepo: '',
    workflowDispatches: dispatches,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });
  assert.equal(h.repos.hubContext().fleetRepo, null);
  assert.equal(h.repos.hubContext().adoptWorkflow.configured, true);
  assert.equal(h.repos.hubContext().adoptWorkflow.repo, FLEET);
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const saved = await h.releaseAutoUpdate.get();
  assert.equal(saved.dispatchPermittedAtSave, true);
  assert.equal(saved.needsReconfirm, false);
  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.action, 'dispatched');
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].repo, FLEET);
});

test('a malformed fleet repo that matches an allowlist glob does not record dispatch consent', async () => {
  const name = `example-${'a'.repeat(100)}`;
  const fleet = `${ORG}/${name}`;
  const dispatches = [];
  const h = makeHarness({
    workflowAllowlist: [],
    reposAllowlist: [`${ORG}/*`],
    fleetRepo: fleet,
    workflowDispatches: dispatches,
    manifests: [
      {
        id: 'm-tag',
        version: 'v1.6.0',
        manifestDigest: DIGEST,
        provenance: 'workflow-tag',
      },
    ],
  });
  assert.equal(h.repos.allowed(fleet), true);
  assert.equal(h.repos.hubContext().adoptWorkflow.configured, false);
  await h.releaseAutoUpdate.set({
    mode: 'tagged',
    autoMerge: false,
    actor: 'human:admin@example.test',
  });
  const saved = await h.releaseAutoUpdate.get();
  assert.equal(saved.dispatchPermittedAtSave, false);
  assert.equal(saved.needsReconfirm, true);
  const swept = await h.releaseAutoUpdate.sweep();
  assert.equal(swept.skipped, 'needs-reconfirm');
  assert.equal(dispatches.length, 0);
});
