import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { extractGithubSpokeEvent, GithubSpokeRouter } from '../src/github-spoke-routing.js';
import { HttpError } from '../src/http.js';
import { classifyIssueWatch } from '../src/issue-watch.js';
import { PlatformHubClient } from '../src/platform-repos.js';
import { Repos } from '../src/repos.js';
import { TestbedVerificationRunner } from '../src/testbed-verification.js';
import { Tokens } from '../src/tokens.js';

const PLATFORM_REPO = 'example-org/example-platform';
const HUB_TOKEN = 'h'.repeat(40);
const FAKE_API_KEY = `sk-${'a'.repeat(40)}`;

function baseConfigEnv(extra = {}) {
  return {
    HUB_TOKEN,
    DB_HOST: 'db.example.com',
    DB_NAME: 'axle',
    DB_USER: 'axle',
    DB_PASSWORD: 'test-db-password-placeholder',
    ...extra,
  };
}

function makeFakeTokensPool(initialRows = []) {
  const rows = initialRows.map((r) => ({ ...r }));
  return {
    rows,
    async query(sql, params = []) {
      if (sql.includes("SELECT id, scopes FROM tokens WHERE kind = 'observer'")) {
        return {
          rows: rows
            .filter((r) => r.kind === 'observer' && r.revoked_at == null)
            .map((r) => ({ id: r.id, scopes: r.scopes })),
        };
      }
      if (sql.includes('UPDATE tokens SET revoked_at = now() WHERE id = $1')) {
        const target = rows.find(
          (r) => r.id === params[0] && r.kind === 'observer' && r.revoked_at == null,
        );
        if (!target) return { rowCount: 0, rows: [] };
        target.revoked_at = new Date('2026-12-23T00:00:00.000Z').toISOString();
        return { rowCount: 1, rows: [{ id: target.id }] };
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  };
}

function makeFakeAudit() {
  const events = [];
  return {
    events,
    async append(ev) {
      events.push(ev);
      return ev;
    },
    async list() {
      return events;
    },
  };
}

function makeFakeGithub({ issues = [], comments = [], labelsAdded = [], labelsRemoved = [] } = {}) {
  const removed404 = new Set();
  return {
    removed404,
    lastListIssuesOpts: null,
    appId: '12345',
    privateKeyPem: '',
    async listIssues(_repo, opts) {
      this.lastListIssuesOpts = opts;
      return issues;
    },
    async createIssueComment(repo, number, body) {
      const id = 100 + comments.length;
      comments.push({ repo, number, body, id });
      return { id, url: `https://github.com/${repo}/issues/${number}#issuecomment-${id}` };
    },
    async addIssueLabels(repo, number, labels) {
      labelsAdded.push({ repo, number, labels: [...labels] });
      return labels;
    },
    async removeIssueLabel(repo, number, name) {
      if (removed404.has(name)) {
        const err = new Error('Label does not exist');
        err.status = 404;
        throw err;
      }
      labelsRemoved.push({ repo, number, name });
    },
  };
}

async function withRouterServer(opts, fn) {
  const stub = new Proxy({}, { get: () => () => {} });
  const router = buildRouter({
    tenants: stub,
    directives: stub,
    telemetry: stub,
    requests: stub,
    tokens: opts.tokens || stub,
    audit: opts.audit || makeFakeAudit(),
    breakglass: stub,
    repos: opts.repos || stub,
    observerTokensEnabled: opts.observerTokensEnabled ?? false,
    observerDeploymentTier: opts.observerDeploymentTier ?? 'production',
    testbedVerification: opts.testbedVerification ?? null,
    ...opts.extra,
  });

  const principals = opts.principals || {};
  const authenticator = {
    async authenticate(req) {
      const auth = req.headers.authorization || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!token) throw new HttpError(401, 'missing bearer token');
      if (principals[token]) return principals[token];
      throw new HttpError(401, 'invalid token');
    },
  };

  const handler = createHandler({ router, authenticator });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(async (method, path, { token, body } = {}) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, body: json };
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('config.js parses testbedVerification and enforces Phase 2 observer write lock', () => {
  // Default off: existing testbed observer flags remain intact
  const offCfg = loadConfig(
    baseConfigEnv({
      HUB_DEPLOYMENT_TIER: 'testbed',
      OBSERVER_TOKENS_ENABLED: 'true',
      OBSERVER_TESTBED_AUTO_VERIFY: 'true',
      OBSERVER_TESTBED_LEASE_ENABLED: 'true',
      OBSERVER_ALLOW_WORKFLOW_DISPATCH: 'true',
      OBSERVER_ALLOW_REPO_WRITES: 'true',
    }),
  );
  assert.equal(offCfg.testbedVerification.enabled, false);
  assert.equal(offCfg.testbedVerification.intervalSeconds, 300);
  assert.equal(offCfg.testbedVerification.webhookWakeEnabled, false);
  assert.deepEqual(offCfg.testbedVerification.platformTestbedCallers, []);
  assert.equal(offCfg.observerTokens.testbedVerifyEnabled, true);
  assert.equal(offCfg.observerTokens.allowWorkflowDispatch, true);
  assert.equal(offCfg.observerTokens.allowRepoWrites, true);
  assert.equal(offCfg.observerTokens.testbedLeaseEnabled, true);

  // Enabled on testbed: Phase 2 lock forces observer testbed write/verify flags false
  const lockedCfg = loadConfig(
    baseConfigEnv({
      HUB_DEPLOYMENT_TIER: 'testbed',
      TESTBED_VERIFICATION_ENABLED: 'true',
      TESTBED_VERIFICATION_INTERVAL_SECONDS: '15',
      TESTBED_VERIFICATION_WEBHOOK_WAKE: 'true',
      PLATFORM_REPOS_TESTBED_CALLERS: 'acme, staging-hub',
      OBSERVER_TOKENS_ENABLED: 'true',
      OBSERVER_TESTBED_AUTO_VERIFY: 'true',
      OBSERVER_TESTBED_LEASE_ENABLED: 'true',
      OBSERVER_ALLOW_WORKFLOW_DISPATCH: 'true',
      OBSERVER_ALLOW_REPO_WRITES: 'true',
    }),
  );
  assert.equal(lockedCfg.testbedVerification.enabled, true);
  assert.equal(lockedCfg.testbedVerification.intervalSeconds, 60);
  assert.equal(lockedCfg.testbedVerification.webhookWakeEnabled, true);
  assert.deepEqual(lockedCfg.testbedVerification.platformTestbedCallers, ['acme', 'staging-hub']);
  assert.equal(lockedCfg.observerTokens.testbedVerifyEnabled, false);
  assert.equal(lockedCfg.observerTokens.allowWorkflowDispatch, false);
  assert.equal(lockedCfg.observerTokens.allowRepoWrites, false);
  assert.equal(lockedCfg.observerTokens.testbedLeaseEnabled, true);

  // Interval clamped to 86400 max; disabled on production even if env flag is true
  const prodCfg = loadConfig(
    baseConfigEnv({
      HUB_DEPLOYMENT_TIER: 'production',
      TESTBED_VERIFICATION_ENABLED: 'true',
      TESTBED_VERIFICATION_WEBHOOK_WAKE: 'true',
      TESTBED_VERIFICATION_INTERVAL_SECONDS: '999999',
    }),
  );
  assert.equal(prodCfg.testbedVerification.enabled, false);
  assert.equal(prodCfg.testbedVerification.webhookWakeEnabled, false);
  assert.equal(prodCfg.testbedVerification.intervalSeconds, 86400);

  // Invalid caller id throws ConfigError
  assert.throws(
    () => loadConfig(baseConfigEnv({ PLATFORM_REPOS_TESTBED_CALLERS: 'BAD CALLER!' })),
    ConfigError,
  );
});

test('tokens.revokeObserverTestbedWriteTokens revokes only active observer write/verify tokens', async () => {
  const pool = makeFakeTokensPool([
    { id: 'obs-read', kind: 'observer', scopes: ['fleet:read'], revoked_at: null },
    { id: 'obs-dispatch', kind: 'observer', scopes: ['repos:workflow-dispatch'], revoked_at: null },
    { id: 'obs-write', kind: 'observer', scopes: ['fleet:read', 'repos:write'], revoked_at: null },
    {
      id: 'obs-verify',
      kind: 'observer',
      scopes: JSON.stringify(['testbed:verify']),
      revoked_at: null,
    },
    {
      id: 'obs-already-revoked',
      kind: 'observer',
      scopes: ['repos:write'],
      revoked_at: '2026-12-01T00:00:00.000Z',
    },
    { id: 'agent-write', kind: 'hub-agent', scopes: ['repos:write'], revoked_at: null },
  ]);
  const audit = makeFakeAudit();
  const tokens = new Tokens({ pool, audit, gcp: null, secretTemplate: 's', hubSlug: 'hub' });

  await assert.rejects(
    () => tokens.revokeObserverTestbedWriteTokens({ kind: 'observer', tokenId: 'obs-read' }),
    (err) => err instanceof HttpError && err.status === 403,
  );

  const out = await tokens.revokeObserverTestbedWriteTokens({
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 'human:admin@example.com',
  });
  assert.equal(out.revokedCount, 3);
  assert.deepEqual(out.revokedIds.sort(), ['obs-dispatch', 'obs-verify', 'obs-write']);

  const byId = Object.fromEntries(pool.rows.map((r) => [r.id, r]));
  assert.equal(byId['obs-read'].revoked_at, null);
  assert.equal(byId['agent-write'].revoked_at, null);
  assert.ok(byId['obs-dispatch'].revoked_at);
  assert.ok(byId['obs-write'].revoked_at);
  assert.ok(byId['obs-verify'].revoked_at);

  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, 'observer_token.testbed_writes_revoked');
  assert.equal(audit.events[0].data.revokedCount, 3);
  assert.deepEqual(audit.events[0].data.revokedIds.sort(), [
    'obs-dispatch',
    'obs-verify',
    'obs-write',
  ]);
});

test('repos.issues allows verify:testbed on platform-restricted calls and refuses other labels', async () => {
  const gh = makeFakeGithub({
    issues: [
      { number: 1, title: 'ok', body: '', labels: ['verify:testbed'], pullRequest: false },
      { number: 2, title: 'other', body: '', labels: ['bug'], pullRequest: false },
      { number: 3, title: 'pr', body: '', labels: ['verify:testbed'], pullRequest: true },
    ],
  });
  const repos = new Repos({
    github: gh,
    audit: makeFakeAudit(),
    config: {
      org: 'acme-org',
      allowlist: [],
      issueAllowlist: [PLATFORM_REPO],
      issueFrom: 'hub',
    },
  });

  const ok = await repos.issues({
    repo: PLATFORM_REPO,
    state: 'open',
    label: 'verify:testbed',
    actor: 'testbed-verifier',
    forcePlatform: true,
  });
  assert.deepEqual(gh.lastListIssuesOpts.labels, ['verify:testbed']);
  assert.deepEqual(
    ok.issues.map((i) => i.number),
    [1],
  );

  await assert.rejects(
    () =>
      repos.issues({
        repo: PLATFORM_REPO,
        state: 'open',
        label: 'bug',
        actor: 'testbed-verifier',
        forcePlatform: true,
      }),
    (err) => err instanceof HttpError && err.status === 403,
  );
});

test('repos.issues delegates label=verify:testbed and PlatformHubClient.reportTestbedVerify posts', async () => {
  const calls = [];
  const client = new PlatformHubClient({
    baseUrl: 'https://hub.example.com',
    appId: '12345',
    privateKeyPem: 'fake-edge-key-fixture',
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ ok: true, page: 1, count: 0, issues: [] }), {
        status: 200,
      });
    },
  });
  client.authorization = () => 'Bearer fake-edge-jwt';

  const repos = new Repos({
    github: makeFakeGithub(),
    audit: makeFakeAudit(),
    platformHub: client,
    config: {
      org: 'acme-org',
      allowlist: [],
      issueAllowlist: [PLATFORM_REPO],
      issueFrom: 'acme',
      deploymentTier: 'testbed',
    },
  });

  await repos.issues({
    repo: PLATFORM_REPO,
    state: 'open',
    label: 'verify:testbed',
    actor: 'testbed-verifier',
    forcePlatform: true,
  });
  assert.match(calls[0].url, /\/platform-repos\/issues\?/);
  assert.match(calls[0].url, /label=verify%3Atestbed/);

  await client.reportTestbedVerify(42, { repo: PLATFORM_REPO, outcome: 'PASS', build: 'v1.0.0' });
  assert.equal(calls[1].method, 'POST');
  assert.equal(
    calls[1].url,
    'https://hub.example.com/platform-repos/testbed-verify/issues/42/report',
  );
  assert.deepEqual(calls[1].body, { repo: PLATFORM_REPO, outcome: 'PASS', build: 'v1.0.0' });
});

test('HTTP routes enforce auth, fail-closed 403s, redaction, and label diffs', async () => {
  const comments = [];
  const labelsAdded = [];
  const labelsRemoved = [];
  const gh = makeFakeGithub({
    issues: [{ number: 12, title: 'v', body: '', labels: ['verify:testbed'], pullRequest: false }],
    comments,
    labelsAdded,
    labelsRemoved,
  });
  gh.removed404.add('verify:failed');

  const audit = makeFakeAudit();
  const pool = makeFakeTokensPool([
    { id: 't-write', kind: 'observer', scopes: ['testbed:verify'], revoked_at: null },
    { id: 't-read', kind: 'observer', scopes: ['fleet:read'], revoked_at: null },
  ]);
  const tokens = new Tokens({ pool, audit, gcp: null, secretTemplate: 's', hubSlug: 'hub' });
  const repos = new Repos({
    github: gh,
    audit,
    config: {
      org: 'example-org',
      allowlist: [PLATFORM_REPO],
      issueAllowlist: [PLATFORM_REPO],
      issueFrom: 'hub',
      deploymentTier: 'testbed',
      platformTestbedCallers: ['acme'],
    },
  });
  const runner = new TestbedVerificationRunner({
    enabled: true,
    deploymentTier: 'testbed',
    hubSlug: 'hub',
    platformRepo: PLATFORM_REPO,
  });

  const principals = {
    hub: { kind: 'hub', scopes: [], binding: 'hub' },
    'hub-admin': {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      subject: 'human:admin@example.com',
      scopes: [],
    },
    'tenant-admin': {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:acme',
      subject: 'human:acme@example.com',
      scopes: [],
    },
    'operator-other': {
      kind: 'human',
      role: 'viewer',
      binding: 'hub',
      subject: 'human:viewer@example.com',
      scopes: [],
    },
    'agent-rw': {
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: ['repos:write'],
    },
    'agent-ro': {
      kind: 'hub-agent',
      persona: 'support',
      role: 'support',
      scopes: ['repos:read'],
    },
    observer: { kind: 'observer', tokenId: 't-read', scopes: ['fleet:read'], binding: 'hub' },
    'edge-acme': { kind: 'platform-edge', appId: '111', caller: 'acme', scopes: [] },
    'edge-unlisted': { kind: 'platform-edge', appId: '222', caller: 'other-edge', scopes: [] },
  };

  await withRouterServer(
    {
      tokens,
      repos,
      audit,
      observerDeploymentTier: 'testbed',
      testbedVerification: runner,
      principals,
    },
    async (req) => {
      // GET /api/hub/testbed-verification/status
      assert.equal(
        (await req('GET', '/api/hub/testbed-verification/status', { token: 'tenant-admin' }))
          .status,
        403,
      );
      assert.equal(
        (await req('GET', '/api/hub/testbed-verification/status', { token: 'operator-other' }))
          .status,
        403,
      );
      assert.equal(
        (await req('GET', '/api/hub/testbed-verification/status', { token: 'observer' })).status,
        403,
      );
      const statusRes = await req('GET', '/api/hub/testbed-verification/status', {
        token: 'hub-admin',
      });
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.enabled, true);
      assert.equal(statusRes.body.deploymentTier, 'testbed');

      // POST /api/observer-tokens/revoke-testbed-writes
      assert.equal(
        (await req('POST', '/api/observer-tokens/revoke-testbed-writes', { token: 'tenant-admin' }))
          .status,
        403,
      );
      assert.equal(
        (await req('POST', '/api/observer-tokens/revoke-testbed-writes', { token: 'agent-rw' }))
          .status,
        403,
      );
      const revokeRes = await req('POST', '/api/observer-tokens/revoke-testbed-writes', {
        token: 'hub-admin',
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(revokeRes.body.revokedCount, 1);
      assert.deepEqual(revokeRes.body.revokedIds, ['t-write']);

      // GET /api/platform-repos/issues with label filter
      const listOk = await req(
        'GET',
        `/api/platform-repos/issues?repo=${encodeURIComponent(PLATFORM_REPO)}&label=verify%3Atestbed`,
        { token: 'edge-acme' },
      );
      assert.equal(listOk.status, 200);
      assert.equal(listOk.body.issues.length, 1);
      const listDenied = await req(
        'GET',
        `/api/platform-repos/issues?repo=${encodeURIComponent(PLATFORM_REPO)}&label=bug`,
        { token: 'edge-acme' },
      );
      assert.equal(listDenied.status, 403);

      // POST /api/platform-repos/testbed-verify/issues/:number/report
      assert.equal(
        (
          await req('POST', '/api/platform-repos/testbed-verify/issues/12/report', {
            token: 'hub',
            body: { repo: PLATFORM_REPO, outcome: 'PASS', build: 'v1.2.3' },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await req('POST', '/api/platform-repos/testbed-verify/issues/12/report', {
            token: 'edge-unlisted',
            body: { repo: PLATFORM_REPO, outcome: 'PASS', build: 'v1.2.3', caller: 'other-edge' },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await req('POST', '/api/platform-repos/testbed-verify/issues/12/report', {
            token: 'edge-acme',
            body: { repo: PLATFORM_REPO, outcome: 'PASS', build: 'v1.2.3', caller: 'wrong-caller' },
          })
        ).status,
        403,
      );
      const edgeOk = await req('POST', '/api/platform-repos/testbed-verify/issues/12/report', {
        token: 'edge-acme',
        body: {
          repo: PLATFORM_REPO,
          outcome: 'PASS',
          build: 'v1.2.3',
          checked: [`key=${FAKE_API_KEY}`],
          caller: 'acme',
        },
      });
      assert.equal(edgeOk.status, 201);
      assert.equal(edgeOk.body.outcome, 'PASS');
      assert.ok(edgeOk.body.redactions >= 1);
      assert.doesNotMatch(comments[0].body, new RegExp(FAKE_API_KEY));
      assert.deepEqual(edgeOk.body.labelsRemoved, ['verify:testbed']);

      // POST /api/repos/:repo/issues/:number/testbed-verify-report
      const encodedRepo = encodeURIComponent(PLATFORM_REPO);
      assert.equal(
        (
          await req('POST', `/api/repos/${encodedRepo}/issues/12/testbed-verify-report`, {
            token: 'agent-ro',
            body: { outcome: 'FAIL', build: 'v1.2.3' },
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await req('POST', `/api/repos/${encodedRepo}/issues/12/testbed-verify-report`, {
            token: 'observer',
            body: { outcome: 'FAIL', build: 'v1.2.3' },
          })
        ).status,
        403,
      );
      const agentOk = await req(
        'POST',
        `/api/repos/${encodedRepo}/issues/12/testbed-verify-report`,
        {
          token: 'agent-rw',
          body: { outcome: 'FAIL', build: 'v1.2.3', failed: ['pod crash'] },
        },
      );
      assert.equal(agentOk.status, 201);
      assert.equal(agentOk.body.outcome, 'FAIL');
      assert.deepEqual(labelsAdded.at(-1).labels, ['verify:failed', 'awaiting:maintainer']);

      // Pre-formatted body from TestbedVerificationRunner is accepted when valid; private key fails 400
      const formattedBodyOk = await req(
        'POST',
        `/api/repos/${encodedRepo}/issues/12/testbed-verify-report`,
        {
          token: 'hub',
          body: {
            outcome: 'BLOCKED',
            body: '[hub-agent]\n\n## hub-verify: BLOCKED\nissue: https://github.com/example-org/example-platform/issues/12\nbuild: v1.2.3\nspec: Validation Spec\n\n### Checked\n- ok\n\n### Failed\n- none\n\n### Not checked\n- waiting',
          },
        },
      );
      assert.equal(formattedBodyOk.status, 201);
      assert.equal(formattedBodyOk.body.outcome, 'BLOCKED');
      assert.equal(formattedBodyOk.body.build, 'v1.2.3');

      const privateKeyDenied = await req(
        'POST',
        `/api/repos/${encodedRepo}/issues/12/testbed-verify-report`,
        {
          token: 'hub',
          body: {
            outcome: 'PASS',
            build: 'v1.2.3',
            checked: [`-----BEGIN RSA ${'PRIVATE KEY-----'}`],
          },
        },
      );
      assert.equal(privateKeyDenied.status, 400);
    },
  );

  // Production hub refuses POST /api/repos/:repo/issues/:number/testbed-verify-report with 403
  await withRouterServer(
    {
      tokens,
      repos,
      audit,
      observerDeploymentTier: 'production',
      testbedVerification: runner,
      principals,
    },
    async (req) => {
      const encodedRepo = encodeURIComponent(PLATFORM_REPO);
      assert.equal(
        (
          await req('POST', `/api/repos/${encodedRepo}/issues/12/testbed-verify-report`, {
            token: 'hub',
            body: { outcome: 'PASS', build: 'v1.2.3' },
          })
        ).status,
        403,
      );
    },
  );
});

test('issue-watch recognizes verify:testbed and verify:failed as collaboration label signals', () => {
  const baseWatch = {
    creatorKind: 'hub-agent',
    lastCheckedAt: '2026-12-23T00:00:00.000Z',
    state: 'open',
    seenCommentId: 0,
    seenLabels: ['bug'],
  };

  const queued = classifyIssueWatch({
    issue: { state: 'open', labels: ['bug', 'verify:testbed'] },
    comments: [],
    watch: baseWatch,
  });
  assert.equal(queued.action, 'wake');
  assert.equal(queued.reason, 'label-signal');
  assert.deepEqual(queued.addedLabels, ['verify:testbed']);

  const failed = classifyIssueWatch({
    issue: { state: 'open', labels: ['bug', 'verify:failed'] },
    comments: [],
    watch: baseWatch,
  });
  assert.equal(failed.action, 'wake');
  assert.equal(failed.reason, 'label-signal');
  assert.deepEqual(failed.addedLabels, ['verify:failed']);
});

test('github-spoke-routing routes verify:failed + awaiting:maintainer to main', async () => {
  const binding = {
    id: 'b-main',
    enabled: true,
    tenantSlug: 'example-maint',
    installationId: 7001,
    repositoryId: 8001,
    repository: PLATFORM_REPO,
    personas: {
      main: 'main',
      reviewer: 'reviewer',
      engineering: 'engineering',
      dependencySteward: 'dependency-steward',
    },
    maintainerOwners: ['example-maint'],
    selfActors: ['hub-verifier-bot[bot]'],
    holdLabels: ['human-hold'],
  };

  const payloadWithBoth = {
    action: 'labeled',
    installation: { id: 7001 },
    repository: { id: 8001, full_name: PLATFORM_REPO },
    sender: { login: 'hub-verifier-bot[bot]', type: 'Bot' },
    label: { name: 'verify:failed' },
    issue: { number: 77, updated_at: '2026-12-23T12:00:00.000Z' },
  };
  const extracted = extractGithubSpokeEvent('issues', payloadWithBoth);
  assert.equal(extracted.ok, true);
  assert.equal(extracted.labelName, 'verify:failed');

  let liveLabels = ['verify:failed', 'awaiting:maintainer'];
  const router = new GithubSpokeRouter({
    config: { enabled: true, dryRun: true, bindings: [binding] },
    github: {
      async getIssue() {
        return {
          number: 77,
          state: 'open',
          pullRequest: false,
          labels: liveLabels,
          assignees: [],
          updatedAt: '2026-12-23T12:00:00.000Z',
        };
      },
      async listIssueComments() {
        return [];
      },
      async listPullRequests() {
        return [];
      },
    },
    audit: makeFakeAudit(),
  });

  const routed = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'del-verify-failed-1',
    payload: payloadWithBoth,
  });
  assert.equal(routed.handled, true);
  assert.equal(routed.decision, 'dry_run');
  assert.equal(routed.targetPersona, 'main');

  // Without awaiting:maintainer, bot-applied verify:failed stays suppressed as actor_loop
  liveLabels = ['verify:failed'];
  const suppressed = await router.handleWebhook({
    event: 'issues',
    deliveryId: 'del-verify-failed-2',
    payload: payloadWithBoth,
  });
  assert.equal(suppressed.handled, true);
  assert.equal(suppressed.decision, 'suppressed');
  assert.equal(suppressed.suppressionReason, 'actor_loop');
});
