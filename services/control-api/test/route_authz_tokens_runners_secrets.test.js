// Route-level authorization: tenant tokens, module render tokens, runner
// bootstrap routes, dispatch grants, and tenant/hub secrets. Allowed, denied
// (wrong role or caller type), and cross-tenant cases.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintTenantToken,
  parseBearer,
} from '../src/auth.js';
import { Runners, validateRunnerInput } from '../src/runners.js';
import { scopesForRole } from '../src/scopes.js';
import { parseProvisionPolicy, Secrets } from '../src/secrets.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGcp, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const HUB = 'H'.repeat(48);
const ACME = 'acme';
const BETA = 'beta';

const RUNNER_TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: { labels: { 'app.kubernetes.io/name': 'axle-runner' } },
  spec: {
    backoffLimit: 0,
    ttlSecondsAfterFinished: 3600,
    template: {
      metadata: { labels: { 'app.kubernetes.io/name': 'axle-runner' } },
      spec: {
        serviceAccountName: 'runner',
        automountServiceAccountToken: false,
        restartPolicy: 'Never',
        securityContext: { runAsNonRoot: true, runAsUser: 1000 },
        containers: [
          {
            name: 'runner',
            image: 'example.registry/axle-runner:1.2.3',
            env: [{ name: 'GIT_TERMINAL_PROMPT', value: '0' }],
            securityContext: { allowPrivilegeEscalation: false },
          },
        ],
      },
    },
  },
};

const RUNNER_CFG = {
  namespace: 'runners',
  allowedRepos: ['example-org/fleet-repo'],
  timeoutSeconds: 1800,
  bootstrapTtlSeconds: 900,
  controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
  hubSlug: 'hub',
};

const RUNNER_INPUT = {
  repo: 'example-org/fleet-repo',
  title: 'docs: note the runner flow',
  body: 'why',
  reason: 'document runner authorization',
  ticket: 'AX-42',
  task: {
    kind: 'edit',
    ops: [{ op: 'append-line', path: 'docs/runbook.md', line: '- runners exist' }],
  },
};

function tenantsFixture() {
  return {
    mustExist: async (slug) => {
      if (![ACME, BETA, 'hub'].includes(slug)) {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return { slug };
    },
    get: async (slug) => ([ACME, BETA, 'hub'].includes(slug) ? { slug } : null),
    list: async () => [{ slug: ACME }, { slug: BETA }],
  };
}

async function withServer({ router, lookupTenantToken, lookupRunnerToken, humans = {} }, fn) {
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: lookupTenantToken || (async () => null),
    lookupRunnerToken: lookupRunnerToken || (async () => null),
  });
  const wrapped = {
    authenticate: async (req) => {
      const token = parseBearer(req.headers.authorization);
      if (token && humans[token]) return humans[token];
      return authenticator.authenticate(req);
    },
  };
  const server = createServer(
    createHandler({ router, authenticator: wrapped, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, path, token, body = undefined, headers = {}) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  try {
    await fn({ call, base });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

function agentLookup(persona, role) {
  return {
    id: `agent-${persona}`,
    slug: 'hub',
    kind: 'hub-agent',
    persona,
    role,
    scopes: scopesForRole(role),
  };
}

test('tenant token list, revoke, and module render-token mint are hub-only', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const pool = new MemPool();
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const tenants = tenantsFixture();
  const tokens = new Tokens({
    pool,
    audit,
    gcp,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentLookup('reviewer', 'reviewer');
    return null;
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens,
    audit,
    breakglass: {},
  });

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const minted = await call('POST', `/api/tenants/${ACME}/tokens`, HUB, {
      return: true,
      storeInSecretManager: false,
      label: 'sidecar',
    });
    assert.equal(minted.status, 201);
    const row = await minted.json();

    const listed = await call('GET', `/api/tenants/${ACME}/tokens`, HUB);
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.ok(Array.isArray(listedBody));
    assert.ok(listedBody.some((item) => item.id === row.id));

    const moduleMint = await call('POST', `/api/tenants/${ACME}/module-render-tokens`, HUB, {
      label: 'render',
    });
    assert.equal(moduleMint.status, 201);

    for (const token of [acme.token, beta.token, reviewer.token]) {
      assert.equal((await call('GET', `/api/tenants/${ACME}/tokens`, token)).status, 403, token);
      assert.equal(
        (await call('DELETE', `/api/tenants/${ACME}/tokens/${row.id}`, token)).status,
        403,
        token,
      );
      assert.equal(
        (await call('POST', `/api/tenants/${ACME}/module-render-tokens`, token, { label: 'x' }))
          .status,
        403,
        token,
      );
      assert.equal((await call('GET', `/api/tenants/${BETA}/tokens`, token)).status, 403, token);
    }

    const revoked = await call('DELETE', `/api/tenants/${ACME}/tokens/${row.id}`, HUB);
    assert.equal(revoked.status, 204);
  });
});

test('runner github-token and progress accept only that runner bootstrap token', async () => {
  const acme = mintTenantToken(ACME);
  const reviewer = mintHubAgentToken('reviewer');
  const deployment = mintHubAgentToken('deployment');
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const github = new FakeGitHubApp();
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    config: RUNNER_CFG,
    jobTemplate: RUNNER_TEMPLATE,
  });
  const tenants = tenantsFixture();
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === reviewer.hash) return agentLookup('reviewer', 'reviewer');
    if (hash === deployment.hash) return agentLookup('deployment', 'deployment');
    return null;
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    runners,
    scoutPlan: { accept: async () => ({ accepted: true }) },
    generations: {
      continue: async () => ({ continued: true }),
      redirect: async () => ({ redirected: true }),
    },
  });

  const input = validateRunnerInput(RUNNER_INPUT, { allowedRepos: RUNNER_CFG.allowedRepos });
  const first = await runners.create(input, {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'deployment',
    scopes: scopesForRole('deployment'),
  });
  const second = await runners.create(input, {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'deployment',
    scopes: scopesForRole('deployment'),
  });
  const bootOf = (id) => {
    const job = kube.jobs.find((entry) => {
      const env = entry.manifest.spec.template.spec.containers[0].env;
      return env.find((e) => e.name === 'RUNNER_JOB_ID')?.value === id;
    });
    return job.manifest.spec.template.spec.containers[0].env.find(
      (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
    ).value;
  };
  const bootA = bootOf(first.id);
  const bootB = bootOf(second.id);

  await withServer(
    {
      router,
      lookupTenantToken,
      lookupRunnerToken: (hash) => runners.lookupBootstrap(hash),
    },
    async ({ call }) => {
      assert.equal((await call('POST', `/api/runners/${first.id}/claim`, bootA)).status, 200);
      assert.equal((await call('POST', `/api/runners/${second.id}/claim`, bootB)).status, 200);

      const ghOk = await call('POST', `/api/runners/${first.id}/github-token`, bootA);
      assert.equal(ghOk.status, 200);
      const progressOk = await call('POST', `/api/runners/${first.id}/progress`, bootA, {
        heartbeat: true,
      });
      assert.equal(progressOk.status, 200);

      for (const token of [bootB, acme.token, reviewer.token, HUB]) {
        assert.equal(
          (await call('POST', `/api/runners/${first.id}/github-token`, token)).status,
          403,
          `github-token ${token.slice(0, 8)}`,
        );
        assert.equal(
          (await call('POST', `/api/runners/${first.id}/progress`, token, { heartbeat: true }))
            .status,
          403,
          `progress ${token.slice(0, 8)}`,
        );
      }

      const readyDenied = await call('POST', `/api/runners/${first.id}/ready`, bootA);
      assert.equal(readyDenied.status, 403);
      assert.equal((await call('POST', `/api/runners/${first.id}/ready`, acme.token)).status, 403);
      assert.equal(
        (await call('POST', `/api/runners/${first.id}/ready`, reviewer.token)).status,
        403,
      );
      const readyHub = await call('POST', `/api/runners/${first.id}/ready`, HUB);
      assert.notEqual(readyHub.status, 401);
      assert.notEqual(readyHub.status, 403);

      for (const path of [
        `/api/runners/${first.id}/plan/accept`,
        `/api/runners/${first.id}/continue`,
        `/api/runners/${first.id}/redirect`,
      ]) {
        assert.equal((await call('POST', path, deployment.token, {})).status, 200, path);
        assert.equal((await call('POST', path, HUB, {})).status, 200, path);
        assert.equal((await call('POST', path, bootA, {})).status, 403, path);
        assert.equal((await call('POST', path, bootB, {})).status, 403, path);
        assert.equal((await call('POST', path, acme.token, {})).status, 403, path);
        assert.equal((await call('POST', path, reviewer.token, {})).status, 403, path);
      }
    },
  );
});

test('dispatch-grants require the tenant token, an admitted persona, and the matching slug', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const issued = [];
  const tenants = tenantsFixture();
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentLookup('reviewer', 'reviewer');
    return null;
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    runners: {
      grants: {
        issue: async (row) => {
          issued.push(row);
          return row;
        },
      },
    },
  });

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const allowed = await call(
      'POST',
      `/api/tenants/${ACME}/dispatch-grants`,
      acme.token,
      { cardId: '42' },
      { 'x-axle-agent': 'main' },
    );
    assert.equal(allowed.status, 201);
    assert.equal(issued.length, 1);

    const missingPersona = await call('POST', `/api/tenants/${ACME}/dispatch-grants`, acme.token, {
      cardId: '42',
    });
    assert.equal(missingPersona.status, 403);

    const wrongPersonaHeader = await call(
      'POST',
      `/api/tenants/${ACME}/dispatch-grants`,
      acme.token,
      { cardId: '42' },
      { 'x-axle-persona': 'main' },
    );
    assert.equal(wrongPersonaHeader.status, 403);

    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/dispatch-grants`,
          beta.token,
          { cardId: '42' },
          { 'x-axle-agent': 'main' },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          'POST',
          `/api/tenants/${ACME}/dispatch-grants`,
          reviewer.token,
          { cardId: '42' },
          { 'x-axle-agent': 'main' },
        )
      ).status,
      403,
    );
    const hubGrant = await call(
      'POST',
      `/api/tenants/${ACME}/dispatch-grants`,
      HUB,
      { cardId: '42' },
      { 'x-axle-agent': 'main' },
    );
    assert.equal(hubGrant.status, 201);
  });
});

test('tenant and hub secrets routes enforce caller type, role, and tenant slug', async () => {
  const acme = mintTenantToken(ACME);
  const beta = mintTenantToken(BETA);
  const reviewer = mintHubAgentToken('reviewer');
  const deployment = mintHubAgentToken('deployment');
  const admin = mintHubAgentToken('admin');
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const tenants = tenantsFixture();
  const secrets = new Secrets({
    gcp,
    audit,
    tenants,
    github: { getFile: async () => ({ text: 'mcp:\n  servers: {}\n' }) },
    fleet: { repo: 'example-org/fleet', base: 'main' },
    policy: parseProvisionPolicy(JSON.stringify({ platformNames: ['platform--hub-agents--*'] })),
    hubSlug: 'hub',
  });
  const lookupTenantToken = async (hash) => {
    if (hash === acme.hash) return { id: 't-acme', slug: ACME, kind: 'tenant' };
    if (hash === beta.hash) return { id: 't-beta', slug: BETA, kind: 'tenant' };
    if (hash === reviewer.hash) return agentLookup('reviewer', 'reviewer');
    if (hash === deployment.hash) return agentLookup('deployment', 'deployment');
    if (hash === admin.hash) return agentLookup('admin', 'admin');
    return null;
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    secrets,
  });
  const tenantBody = {
    name: `tenant--${ACME}--API_KEY`,
    kind: 'placeholder',
    ticket: 'AX-1',
    reason: 'fixture',
  };
  const hubBody = {
    name: 'platform--hub-agents--CONTROL_API_TOKEN_FIXTURE',
    kind: 'placeholder',
    ticket: 'AX-1',
    reason: 'fixture',
  };

  await withServer({ router, lookupTenantToken }, async ({ call }) => {
    const tenantOk = await call('POST', `/api/tenants/${ACME}/secrets`, acme.token, tenantBody);
    assert.equal(tenantOk.status, 201);
    assert.equal((await call('GET', `/api/tenants/${ACME}/secrets`, acme.token)).status, 200);
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/secrets`, deployment.token, tenantBody)).status,
      200,
    );

    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/secrets`, beta.token, tenantBody)).status,
      403,
    );
    assert.equal((await call('GET', `/api/tenants/${ACME}/secrets`, beta.token)).status, 403);
    assert.equal(
      (await call('POST', `/api/tenants/${ACME}/secrets`, reviewer.token, tenantBody)).status,
      403,
    );
    assert.equal(
      (
        await call('POST', `/api/tenants/${BETA}/secrets`, acme.token, {
          ...tenantBody,
          name: `tenant--${BETA}--API_KEY`,
        })
      ).status,
      403,
    );

    const hubOk = await call('POST', '/api/secrets', HUB, hubBody);
    assert.equal(hubOk.status, 201);
    assert.equal((await call('POST', '/api/secrets', admin.token, hubBody)).status, 200);
    assert.equal((await call('GET', '/api/secrets', HUB)).status, 200);
    assert.equal((await call('POST', '/api/secrets', acme.token, hubBody)).status, 403);
    assert.equal((await call('POST', '/api/secrets', reviewer.token, hubBody)).status, 403);
    assert.equal((await call('POST', '/api/secrets', deployment.token, hubBody)).status, 403);
    assert.equal((await call('GET', '/api/secrets', acme.token)).status, 403);
  });
});
