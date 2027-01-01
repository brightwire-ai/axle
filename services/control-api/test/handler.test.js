// End-to-end over node:http with stubbed services: every /api route requires a
// token (401), tenant tokens cannot call hub routes (403), hub can issue a
// directive (201).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { Directives } from '../src/directives.js';
import { FakeAudit, FakeKube, FakePool } from './fakes.js';

const HUB = 'H'.repeat(48);
const tenantTok = mintTenantToken('canary');

async function withServer(fn) {
  const audit = new FakeAudit();
  const directives = new Directives({
    pool: new FakePool(),
    kube: new FakeKube(),
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [{ slug: 'canary' }],
    get: async (slug) => ({ slug }),
  };
  const router = buildRouter({
    tenants,
    directives,
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {
      grant: async (slug, input) => ({ id: 'bg-1', slug, ...input, status: 'active' }),
      list: async () => [],
      get: async () => null,
    },
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => (h === tenantTok.hash ? { id: 't', slug: 'canary' } : null),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, audit);
  } finally {
    server.close();
  }
}

test('unauthenticated calls to any /api route return 401', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/tenants', '/api/tenants/canary/directives', '/api/does-not-exist']) {
      const res = await fetch(base + path);
      assert.equal(res.status, 401, path);
      assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    assert.equal((await fetch(base + '/healthz')).status, 200);
  });
});

test('tenant token cannot call hub routes; hub can issue a directive that lands in audit', async () => {
  await withServer(async (base, audit) => {
    const asTenant = {
      headers: { authorization: `Bearer ${tenantTok.token}`, 'content-type': 'application/json' },
    };
    const asHub = {
      headers: { authorization: `Bearer ${HUB}`, 'content-type': 'application/json' },
    };
    const body = JSON.stringify({
      type: 'run-diagnostic',
      reason: 'acceptance test',
      ticket: 'AX-1',
    });
    const restart = JSON.stringify({ type: 'restart', reason: 'acceptance test', ticket: 'AX-1' });

    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    let res = await fetch(base + '/api/tenants/canary/directives', {
      method: 'POST',
      body,
      ...asTenant,
    });
    assert.equal(res.status, 201, 'tenant may run-diagnostic on its own slug');
    const own = await res.json();
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + `/api/tenants/canary/directives/${own.id}/result`, {
      method: 'POST',
      body: JSON.stringify({ status: 'done', result: { own: true } }),
      ...asTenant,
    });
    assert.equal(res.status, 200);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/canary/directives', {
      method: 'POST',
      body: restart,
      ...asTenant,
    });
    assert.equal(res.status, 403, 'tenant cannot issue other directives');
    const notice = JSON.stringify({
      type: 'hub-notice',
      reason: 'acceptance test',
      params: { channel: 'msteams', target: 'conversation:19:abc@thread.tacv2', message: 'hi' },
    });
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/canary/directives', {
      method: 'POST',
      body: notice,
      ...asTenant,
    });
    assert.equal(res.status, 403, 'a tenant cannot post a hub notice as its own bot');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/other/directives', {
      method: 'POST',
      body,
      ...asTenant,
    });
    assert.equal(res.status, 403);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants', { method: 'POST', body: '{}', ...asTenant });
    assert.equal(res.status, 403);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/canary/breakglass', {
      method: 'POST',
      body: '{}',
      ...asTenant,
    });
    assert.equal(res.status, 403, 'tenant cannot grant break-glass');
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/canary/breakglass', {
      method: 'POST',
      body: JSON.stringify({
        identity: 'a@example.com',
        ticket: 'T-1',
        reason: 'drill',
        durationMinutes: 5,
      }),
      ...asHub,
    });
    assert.equal(res.status, 201, 'hub grants break-glass');

    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/canary/directives', { method: 'POST', body, ...asHub });
    assert.equal(res.status, 201);
    const d = await res.json();
    assert.equal(d.status, 'dispatched');

    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + `/api/tenants/canary/directives/${d.id}/result`, {
      method: 'POST',
      body: JSON.stringify({ status: 'done', result: { ok: 1 } }),
      ...asTenant,
    });
    assert.equal(res.status, 200);

    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/tenants/canary/audit', { ...asTenant });
    assert.equal(res.status, 200);
    const events = await res.json();
    const done = events.find((e) => e.event === 'directive.done' && e.data.requester === 'hub');
    assert.equal(done.data.requester, 'hub');
    assert.equal(done.data.reason, 'acceptance test');
    assert.deepEqual(done.data.result, { ok: 1 });
    assert.ok(audit.events.length >= 3);
  });
});

import { Reviews } from '../src/reviews.js';
import { Runners } from '../src/runners.js';
// ---- Phase 6: hub-agent tokens by scope, runner routes over HTTP ----
import { Tokens } from '../src/tokens.js';
import { FakeGitHubApp, MemPool } from './fakes.js';

const JOB_TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: {
      spec: {
        restartPolicy: 'Never',
        containers: [{ name: 'runner', image: 'ghcr.io/brightwire-ai/axle-runner:1' }],
      },
    },
  },
};

async function withPhase6Server(fn) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const github = new FakeGitHubApp({ files: ['docs/a.md'] });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [{ slug: 'hub', namespace: 'hub' }, { slug: 'canary' }],
    get: async (slug) => ({ slug, namespace: slug === 'hub' ? 'hub' : '' }),
  };
  const directives = new Directives({
    pool: new FakePool(),
    kube,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
    tenants,
  });
  const tokens = new Tokens({
    pool,
    audit,
    gcp: null,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });
  const reviews = new Reviews({ pool, audit, github, config: { auto: false } });
  const cards = {
    async call(_slug, tool, args) {
      if (tool !== 'planka_get_card') throw new Error(tool);
      const repo = args.cardId === '8' ? 'evil/other' : 'your-org/fleet-repo';
      return {
        item: {
          id: args.cardId,
          description: `## BRIEF\nDocument the runner note for phase 6.\n\n## SCOPE\nrepo: ${repo}\nbase: main\n\n## BUDGET\nbudget_usd: 2\nrunner: coding\n`,
        },
      };
    },
  };
  const llmKeys = {
    enabled: true,
    mint: async () => ({
      key: 'sk-testkey',
      alias: 'alias-1',
      budgetUsd: 2,
      expiresAt: '2099-01-01T00:00:00Z',
    }),
    spend: async () => 0,
    revoke: async () => ({ revoked: true }),
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    cards,
    llmKeys,
    config: {
      namespace: 'runners',
      allowedRepos: ['your-org/fleet-repo'],
      hubSlug: 'hub',
      llm: { enabled: true },
    },
    reviews,
    jobTemplate: JOB_TEMPLATE,
  });
  const requests = {
    list: async () => [],
    get: async () => null,
    approve: async () => ({ ok: true }),
  };
  const router = buildRouter({
    tenants,
    directives,
    telemetry: { report: async () => ({}) },
    requests,
    tokens,
    audit,
    breakglass: {},
    runners,
    reviews,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: (h) => tokens.lookup(h),
    lookupRunnerToken: (h) => runners.lookupBootstrap(h),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, init = {}) =>
    fetch(base + path, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  try {
    await fn({ base, call, audit, kube, github, tokens, pool });
  } finally {
    server.close();
  }
}

test('hub mints a hub-agent token over HTTP; the persona reaches scoped routes (200) and is refused elsewhere (403); revoke -> 401', async () => {
  await withPhase6Server(async ({ call, audit, kube }) => {
    const tenant = (
      await (
        await call('/api/tenants/canary/tokens', HUB, {
          method: 'POST',
          body: { return: true, storeInSecretManager: false },
        })
      ).json()
    ).token;
    let res = await call('/api/tokens', tenant, {
      method: 'POST',
      body: {
        kind: 'hub-agent',
        persona: 'x',
        role: 'admin',
        return: true,
        storeInSecretManager: false,
      },
    });
    assert.equal(res.status, 403, 'tenant cannot mint');
    res = await call('/api/tokens', HUB, { method: 'POST', body: { kind: 'tenant' } });
    assert.equal(res.status, 400);
    res = await call('/api/tokens', HUB, {
      method: 'POST',
      body: {
        kind: 'hub-agent',
        persona: 'reliability',
        role: 'reliability',
        return: true,
        storeInSecretManager: false,
      },
    });
    assert.equal(res.status, 201);
    const minted = await res.json();
    assert.match(minted.token, /^axh_reliability_/);
    assert.equal(minted.role, 'reliability');
    assert.ok(Array.isArray(minted.scopes) && minted.scopes.includes('directives:restart'));
    assert.equal(minted.secret, null);
    const agent = minted.token;

    // scoped reads
    res = await call('/api/tenants', agent);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).length, 2, 'tenants:read -> full list');
    res = await call('/api/tenants', tenant);
    assert.deepEqual(
      await res.json(),
      [{ slug: 'canary', namespace: '' }],
      'tenant token still sees only itself',
    );
    assert.equal((await call('/api/tenants/canary', agent)).status, 200);
    assert.equal((await call('/api/tenants/canary/audit', agent)).status, 200, 'audit:read');
    assert.equal(
      (await call('/api/tenants/canary/directives', agent)).status,
      200,
      'telemetry:read',
    );
    assert.equal((await call('/api/requests', agent)).status, 200, 'requests:read');
    assert.equal((await call('/api/scopes', agent)).status, 200);

    // directives by type scope
    res = await call('/api/tenants/canary/directives', agent, {
      method: 'POST',
      body: { type: 'restart', reason: 'roll canary', ticket: 'AX-2' },
    });
    assert.equal(res.status, 201);
    const d = await res.json();
    assert.equal(d.requester, 'hub-agent:reliability');
    assert.equal(
      audit.events.find((e) => e.event === 'directive.created' && e.subject === d.id).actor,
      'hub-agent:reliability',
    );
    res = await call('/api/tenants/canary/directives', agent, {
      method: 'POST',
      body: { type: 'pause', reason: 'nope nope', ticket: '' },
    });
    assert.equal(res.status, 403, 'pause stays hub-only');
    res = await call('/api/tenants/canary/directives', agent, {
      method: 'POST',
      body: { type: 'rotate-tokens', reason: 'nope nope' },
    });
    assert.equal(res.status, 403);
    res = await call('/api/tenants/canary/directives', agent, {
      method: 'POST',
      body: {
        type: 'hub-notice',
        reason: 'nope nope',
        params: { channel: 'msteams', target: 'conversation:19:abc@thread.tacv2', message: 'hi' },
      },
    });
    assert.equal(res.status, 403, 'hub-notice stays hub-only (HA08)');

    // forbidden for this role
    assert.equal(
      (await call('/api/requests/some-id/approve', agent, { method: 'POST', body: {} })).status,
      403,
      'no requests:approve',
    );
    assert.equal(
      (await call('/api/tenants', agent, { method: 'POST', body: { slug: 'x' } })).status,
      403,
      'tenant upsert is hub-only',
    );
    assert.equal(
      (
        await call('/api/tenants/canary/telemetry', agent, {
          method: 'POST',
          body: { health: 'ok' },
        })
      ).status,
      403,
      'telemetry POST stays tenant/hub',
    );
    assert.equal(
      (await call('/api/tenants/canary/tokens', agent, { method: 'POST', body: {} })).status,
      403,
    );
    assert.equal(
      (
        await call('/api/tenants/canary/expected-hashes', agent, {
          method: 'PUT',
          body: { hashes: {} },
        })
      ).status,
      403,
    );
    assert.equal((await call('/api/reviews/x/diff', agent)).status, 403, 'no reviews:post');
    assert.equal((await call('/api/reviews', agent)).status, 200, 'runners:read may list reviews');
    assert.equal((await call('/api/reviews', tenant)).status, 403);

    // hub-agent appends its own audit event with the persona actor
    res = await call('/api/tenants/canary/audit', agent, {
      method: 'POST',
      body: { event: 'reliability.triage.noted', data: { note: 'x' } },
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).actor, 'hub-agent:reliability');

    // runners: create (runners:create), tenant cannot
    assert.equal((await call('/api/runners', tenant, { method: 'POST', body: {} })).status, 403);
    res = await call('/api/runners', agent, {
      method: 'POST',
      body: { card: 'https://boards.example.test/cards/8' },
    });
    assert.equal(res.status, 403);
    res = await call('/api/runners', agent, {
      method: 'POST',
      body: {
        repo: 'your-org/fleet-repo',
        title: 'docs: runner note',
        reason: 'phase 6 acceptance',
        task: { kind: 'edit', ops: [{ op: 'append-line', path: 'docs/a.md', line: 'x' }] },
      },
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /dispatch carries only a card|dispatch requires a card/);
    res = await call('/api/runners', agent, {
      method: 'POST',
      body: { card: 'https://boards.example.test/cards/7' },
    });
    assert.equal(res.status, 201);
    const runner = await res.json();
    assert.equal(runner.status, 'queued');
    assert.equal(runner.requester, 'hub-agent:reliability');
    assert.equal(runner.slug, 'hub');
    assert.equal(
      Object.keys(runner).some((k) => /bootstrap/i.test(k)),
      false,
    );
    assert.equal(kube.jobs[0].manifest.metadata.namespace, 'runners');
    const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
      (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
    ).value;

    // runner principal: claim, self-read, result; not other routes
    assert.equal(
      (await call(`/api/runners/${runner.id}/claim`, agent, { method: 'POST' })).status,
      403,
    );
    assert.equal(
      (await call('/api/tenants', boot)).status,
      403,
      'runner token reaches nothing else',
    );
    assert.equal((await call('/api/runners', boot)).status, 403);
    res = await call(`/api/runners/${runner.id}/claim`, boot, { method: 'POST' });
    assert.equal(res.status, 200);
    const claimed = await res.json();
    assert.match(claimed.github.token, /^ghs_/);
    assert.equal(claimed.repo, 'your-org/fleet-repo');
    assert.equal(claimed.author.name, 'axle-runner[bot]');
    assert.equal(claimed.author.email, 'axle-runner@noreply.invalid');
    assert.equal(
      (await call(`/api/runners/${runner.id}`, boot)).status,
      200,
      'runner may read itself',
    );
    assert.equal((await call(`/api/runners/${runner.id}`, agent)).status, 200, 'runners:read');
    assert.equal((await call(`/api/runners/${runner.id}`, tenant)).status, 403);
    res = await call(`/api/runners/${runner.id}/result`, boot, {
      method: 'POST',
      body: {
        status: 'succeeded',
        pr: { url: 'https://github.com/your-org/fleet-repo/pull/3', number: 3 },
      },
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'succeeded');
    await new Promise((r) => setImmediate(r));
    assert.equal(
      (await call(`/api/runners/${runner.id}`, boot)).status,
      401,
      'bootstrap token dies with the runner',
    );
    res = await call('/api/reviews', HUB);
    const reviews = await res.json();
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].runnerId, runner.id);
    assert.equal(reviews[0].routine, true);
    assert.equal(reviews[0].status, 'pending', 'auto review off in this test');
    res = await call(`/api/reviews/${reviews[0].id}/decision`, agent, {
      method: 'POST',
      body: { event: 'approve', body: 'ok' },
    });
    assert.equal(res.status, 403, 'reliability holds no reviews:post');

    // list and revoke hub-agent tokens
    res = await call('/api/tokens?kind=hub-agent', HUB);
    const list = await res.json();
    assert.equal(list.length, 1);
    assert.equal(list[0].persona, 'reliability');
    assert.ok(!('token_hash' in list[0]) && !('tokenHash' in list[0]));
    assert.equal((await call('/api/tokens', agent)).status, 403);
    assert.equal((await call(`/api/tokens/${minted.id}`, HUB, { method: 'DELETE' })).status, 204);
    assert.equal((await call('/api/tenants', agent)).status, 401, 'revoked token is invalid');
    assert.ok(!JSON.stringify(audit.events).includes(agent), 'audit never carries the token');
    assert.ok(!JSON.stringify(audit.events).includes(boot));
  });
});

test('POST /api/runners/:id/cancel is hub-only over HTTP: tenant, bootstrap and hub-agent are refused; the hub deletes the Job and leaves the branch', async () => {
  await withPhase6Server(async ({ call, kube }) => {
    const created = await call('/api/runners', HUB, {
      method: 'POST',
      body: { card: 'https://boards.example.test/cards/7' },
    });
    assert.equal(created.status, 201);
    const run = await created.json();
    const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
      (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
    ).value;
    const tenantRes = await call('/api/tenants/canary/tokens', HUB, {
      method: 'POST',
      body: { return: true, storeInSecretManager: false },
    });
    const tenant = (await tenantRes.json()).token;
    const agentRes = await call('/api/tokens', HUB, {
      method: 'POST',
      body: {
        kind: 'hub-agent',
        persona: 'reliability',
        role: 'reliability',
        return: true,
        storeInSecretManager: false,
      },
    });
    const agentTok = (await agentRes.json()).token;
    for (const token of [tenant, boot, agentTok]) {
      const refused = await call(`/api/runners/${run.id}/cancel`, token, { method: 'POST' });
      assert.equal(refused.status, 403);
      assert.match((await refused.json()).error, /hub token required/);
    }
    assert.equal(kube.deletedJobs.length, 0);
    const ok = await call(`/api/runners/${run.id}/cancel`, HUB, { method: 'POST' });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.status, 'cancelled');
    assert.equal(body.result.error, 'cancelled by hub');
    assert.equal(body.branch, run.branch);
    assert.ok(body.pr == null);
    assert.deepEqual(kube.deletedJobs, [`runners/${run.jobName}`]);
    const again = await call(`/api/runners/${run.id}/cancel`, HUB, { method: 'POST' });
    assert.equal(again.status, 200);
    const againBody = await again.json();
    assert.equal(againBody.id, run.id);
    assert.equal(againBody.status, 'cancelled');
    assert.equal(againBody.result.error, 'cancelled by hub');
    assert.deepEqual(
      kube.deletedJobs,
      [`runners/${run.jobName}`],
      'a second cancel does not delete the Job again',
    );
    assert.equal((await call(`/api/runners/${run.id}/claim`, boot)).status, 401);
    assert.equal(
      (
        await call('/api/runners/00000000-0000-4000-8000-000000000000/cancel', HUB, {
          method: 'POST',
        })
      ).status,
      404,
    );
    const finished = await call('/api/runners', HUB, {
      method: 'POST',
      body: { card: 'https://boards.example.test/cards/7' },
    });
    const done = await finished.json();
    const doneBoot = kube.jobs
      .at(-1)
      .manifest.spec.template.spec.containers[0].env.find(
        (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
      ).value;
    const result = await call(`/api/runners/${done.id}/result`, doneBoot, {
      method: 'POST',
      body: {
        status: 'succeeded',
        pr: { url: 'https://github.com/your-org/fleet-repo/pull/11', number: 11 },
      },
    });
    assert.equal(result.status, 200);
    const terminal = await call(`/api/runners/${done.id}/cancel`, HUB, { method: 'POST' });
    assert.equal(terminal.status, 409);
    assert.match((await terminal.json()).error, /already succeeded/);
  });
});

test('tokens:mint over HTTP: the hub grants it; the holder mints, lists and revokes hub-agent tokens only', async () => {
  await withPhase6Server(async ({ call }) => {
    const mint = (token, body) =>
      call('/api/tokens', token, {
        method: 'POST',
        body: { kind: 'hub-agent', return: true, storeInSecretManager: false, ...body },
      });
    const admin = (await (await mint(HUB, { persona: 'mateo', role: 'admin' })).json()).token;
    assert.equal((await call('/api/tokens', admin)).status, 403, 'admin alone cannot list tokens');
    const carlos = (
      await (await mint(HUB, { persona: 'carlos', role: 'admin', grantMint: true })).json()
    ).token;

    assert.equal((await call('/api/tokens', carlos)).status, 200);
    assert.equal(
      (await call('/api/tokens?kind=tenant', carlos)).status,
      403,
      'tenant token listing stays hub-only',
    );
    let res = await mint(carlos, { persona: 'diego', role: 'deployment' });
    assert.equal(res.status, 403, 'plaintext return is hub-only');
    // storeInSecretManager with no Secret Manager in this server: the guard passes and the mint hits 503.
    res = await call('/api/tokens', carlos, {
      method: 'POST',
      body: { kind: 'hub-agent', persona: 'diego', role: 'deployment' },
    });
    assert.equal(res.status, 503);
    res = await call('/api/tokens', carlos, {
      method: 'POST',
      body: { kind: 'hub-agent', persona: 'x', role: 'admin', grantMint: true },
    });
    assert.equal(res.status, 403);
  });
});

test('runner routes answer 503 when runners are not configured; reviewer persona posts a manual decision', async () => {
  await withPhase6Server(async ({ call, github }) => {
    const res = await call('/api/tokens', HUB, {
      method: 'POST',
      body: {
        kind: 'hub-agent',
        persona: 'gabriela',
        role: 'reviewer',
        return: true,
        storeInSecretManager: false,
      },
    });
    const reviewer = (await res.json()).token;
    assert.equal(
      (await call('/api/runners', reviewer, { method: 'POST', body: {} })).status,
      403,
      'reviewer cannot create runners',
    );
    const run = await (
      await call('/api/runners', HUB, {
        method: 'POST',
        body: { card: 'https://boards.example.test/cards/7' },
      })
    ).json();
    assert.equal(run.requester, 'hub');
    assert.equal(run.slug, 'hub');
    // the reviewer persona reads runners and reviews but cannot create; decision validation and 404s
    assert.equal((await call('/api/runners', reviewer)).status, 200);
    assert.equal((await call('/api/reviews/nope', reviewer)).status, 404);
    assert.equal(
      (
        await call('/api/reviews/nope/decision', reviewer, {
          method: 'POST',
          body: { event: 'approve', body: 'x' },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await call('/api/reviews/nope/decision', reviewer, {
          method: 'POST',
          body: { event: 'merge', body: 'x' },
        })
      ).status,
      400,
    );
    assert.equal(github.reviews.length, 0);
  });
  // runners disabled entirely
  const audit = new FakeAudit();
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    runners: new Runners({ pool: new MemPool(), kube: null, audit, config: {} }),
    reviews: null,
  });
  const authenticator = createAuthenticator({ hubToken: HUB, lookupTenantToken: async () => null });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const asHub = {
      headers: { authorization: `Bearer ${HUB}`, 'content-type': 'application/json' },
    };
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    let res = await fetch(base + '/api/runners', { method: 'POST', body: '{}', ...asHub });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /not configured/);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await fetch(base + '/api/reviews', asHub);
    assert.equal(res.status, 503);
  } finally {
    server.close();
  }
});

test('identity-providers POST: microsoft carries its Entra tenant, a blank tenantId is ignored, disable needs none', async () => {
  const created = [];
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const requests = {
    create: async (slug, input) => {
      created.push(input);
      return { id: `r-${created.length}`, slug, status: 'pending', ...input };
    },
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests,
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => (h === tenantTok.hash ? { id: 't', slug: 'canary' } : null),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = (body, token = HUB) =>
    fetch(`http://127.0.0.1:${server.address().port}/api/tenants/canary/identity-providers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const tid = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  try {
    let res = await post({ provider: 'microsoft', tenantId: tid });
    assert.equal(res.status, 201);
    assert.deepEqual((await res.json()).payload, {
      provider: 'microsoft',
      hostedDomain: '',
      tenantId: tid,
    });
    res = await post({ provider: 'microsoft', tenantId: tid }, tenantTok.token);
    assert.equal(res.status, 201, 'a tenant files for its own slug');
    for (const body of [
      { provider: 'microsoft' },
      { provider: 'microsoft', tenantId: '' },
      { provider: 'microsoft', tenantId: null },
      { provider: 'microsoft', tenantId: [tid] },
      { provider: ['microsoft'], tenantId: tid },
      { provider: 'microsoft', tenantId: tid, hostedDomain: 'example.test' },
    ]) {
      res = await post(body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    for (const tenantId of [null, '']) {
      res = await post({ provider: 'google', tenantId });
      assert.equal(res.status, 201, `google with tenantId ${JSON.stringify(tenantId)}`);
      assert.deepEqual((await res.json()).payload, { provider: 'google', hostedDomain: '' });
    }
    res = await post({ provider: 'microsoft', enabled: false });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).kind, 'idp-disable');
    assert.equal(created.length, 5, 'refused requests never reach requests.create');
  } finally {
    server.close();
  }
});

test('malformed request target returns 400 and the handler stays up', async () => {
  await withServer(async (base) => {
    const port = Number(new URL(base).port);
    const raw = await new Promise((resolve, reject) => {
      const client = connect(port, '127.0.0.1');
      const chunks = [];
      const timer = setTimeout(() => {
        client.destroy();
        reject(new Error('malformed request timed out'));
      }, 2_000);
      client.on('connect', () => {
        client.write('GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
      });
      client.on('data', (c) => chunks.push(c));
      client.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      client.on('close', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    assert.match(raw, /^HTTP\/1\.1 400 /);
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  });
});
