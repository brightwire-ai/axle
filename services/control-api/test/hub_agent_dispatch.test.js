// Issue #2100: Hub-agent vs tenant-token governed card dispatch.
//
// Hub agents holding runners:create dispatch both runner: subagent and runner: coding cards via
// POST /api/runners, with hub-agent:<persona> audit attribution and independent review preserved.
// POST /api/tenants/:slug/runners stays denied (403) for hub-agent tokens (with an actionable
// pointer to POST /api/runners), and remains scoped to same-tenant spoke tokens (or the hub token).
// Unauthorized principals and wrong-tenant requests stay denied.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { Directives } from '../src/directives.js';
import { Reviews } from '../src/reviews.js';
import { Runners } from '../src/runners.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakePool, MemPool } from './fakes.js';

const HUB = 'h'.repeat(48);
const FLEET_REPO = 'example-org/fleet';
const CONTENT_REPO = 'example-org/acme-content';

function subagentCard(agent = 'engineering') {
  return [
    '## BRIEF',
    'Enable provider egress configuration for the approved spoke task.',
    'Source: example-org/fleet:spokes/acme/values.yaml',
    '',
    '## SCOPE',
    `agent: ${agent}`,
    '',
    '## VERIFY',
    '- Confirm egress allowlist diff is scoped to provider hosts only.',
    '',
    '## BUDGET',
    'runner: subagent',
    'budget_usd: 4',
    'timeout_seconds: 600',
  ].join('\n');
}

function codingCard(repo = FLEET_REPO) {
  return [
    '## BRIEF',
    'Add provider egress hosts to spoke values for the approved subscription task.',
    `Source: ${repo}:spokes/acme/values.yaml`,
    '',
    '## SCOPE',
    `repo: ${repo}`,
    'owns:',
    '- spokes/acme/values.yaml',
    '',
    '## VERIFY',
    '- Render chart and verify only provider hosts changed.',
    '',
    '## BUDGET',
    'runner: coding',
    'budget_usd: 4',
    'timeout_seconds: 600',
  ].join('\n');
}

async function withServer({ runnersEnabled = true, cardsById = {} } = {}, fn) {
  const pool = new MemPool();
  const directivePool = new FakePool();
  const audit = new FakeAudit();
  const kube = runnersEnabled ? new FakeKube() : null;
  const github = new FakeGitHubApp({
    files: ['spokes/acme/values.yaml'],
    diff: 'diff --git a/spokes/acme/values.yaml b/spokes/acme/values.yaml\n+# egress\n',
    prAuthor: 'axle-agent[bot]',
  });
  const tenants = {
    async get(slug) {
      return ['hub', 'acme', 'beta'].includes(slug) ? { slug, status: 'active' } : null;
    },
    async mustExist(slug) {
      const t = await this.get(slug);
      if (!t) throw Object.assign(new Error('unknown tenant'), { status: 404 });
      return t;
    },
    async list() {
      return [{ slug: 'hub' }, { slug: 'acme' }, { slug: 'beta' }];
    },
  };
  const tokens = new Tokens({ pool, audit, gcp: null, secretTemplate: 't--{slug}', tenants });
  const directives = new Directives({
    pool: directivePool,
    kube: null,
    audit,
    tenants,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      routinePaths: ['spokes/*/values.yaml'],
      auto: false,
      hubSlug: 'hub',
    },
  });
  const cardCalls = [];
  const cards = {
    async call(slug, tool, args) {
      cardCalls.push({ slug, tool, args });
      if (tool === 'planka_create_comment') return { item: { id: `c-${cardCalls.length}` } };
      if (tool === 'planka_list_board_members') {
        return { members: [{ username: 'coding_agent' }] };
      }
      if (tool === 'planka_get_card') {
        const description = cardsById[String(args.cardId)];
        if (description == null) throw new Error('Card not found');
        return { item: { id: String(args.cardId), boardId: '50', description } };
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  const jobTemplate = runnersEnabled
    ? {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { name: 'runner', namespace: 'runners' },
        spec: { template: { spec: { containers: [{ name: 'runner', env: [] }] } } },
      }
    : null;
  const llmKeys = {
    enabled: true,
    async mint({ runnerId }) {
      return { key: `sk-test-${runnerId.slice(0, 8)}`, alias: `runner-${runnerId.slice(0, 8)}` };
    },
    async revoke() {},
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    reviews,
    directives,
    cards,
    llmKeys,
    jobTemplate,
    config: {
      namespace: 'runners',
      allowedRepos: [FLEET_REPO],
      repoPolicies: {
        [FLEET_REPO]: {
          paths: ['spokes/**'],
          ops: ['write', 'replace'],
          principals: ['hub-agent'],
          draft: true,
        },
      },
      tenantRepos: { acme: CONTENT_REPO },
      tenantPaths: ['wiki/**'],
      tenantOps: ['write'],
      llm: { enabled: true },
      hubSlug: 'hub',
    },
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: (h) => tokens.lookup(h),
    lookupRunnerToken: (h) => runners.lookupBootstrap(h),
  });
  const router = buildRouter({
    tenants,
    directives,
    telemetry: {},
    requests: {},
    tokens,
    audit,
    breakglass: {},
    runners,
    reviews,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, { method = 'GET', body, persona } = {}) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(persona ? { 'x-axle-persona': persona } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const mintHubAgent = async (persona, role) => {
    const res = await call('/api/tokens', HUB, {
      method: 'POST',
      body: { kind: 'hub-agent', persona, role, return: true, storeInSecretManager: false },
    });
    assert.equal(res.status, 201);
    return (await res.json()).token;
  };
  const mintTenant = async (slug) => {
    const res = await call(`/api/tenants/${slug}/tokens`, HUB, {
      method: 'POST',
      body: { return: true, storeInSecretManager: false },
    });
    assert.equal(res.status, 201);
    return (await res.json()).token;
  };

  try {
    return await fn({
      call,
      mintHubAgent,
      mintTenant,
      pool,
      directivePool,
      audit,
      kube,
      cardCalls,
    });
  } finally {
    server.close();
  }
}

test('hub main agent dispatches runner: subagent via POST /api/runners; tenant routes stay 403 with route guidance', async () => {
  await withServer(
    {
      runnersEnabled: true,
      cardsById: {
        101: subagentCard('engineering'),
        102: codingCard(FLEET_REPO),
      },
    },
    async ({ call, mintHubAgent, mintTenant, pool, directivePool, audit, kube, cardCalls }) => {
      const mainAgent = await mintHubAgent('main', 'admin');
      const reviewerAgent = await mintHubAgent('reviewer', 'reviewer');
      const acmeTenant = await mintTenant('acme');
      const betaTenant = await mintTenant('beta');

      // 1. Hub-agent hitting POST /api/tenants/hub/runners or a spoke route is denied (403)
      // and guided to POST /api/runners without creating directives or runner rows.
      for (const path of ['/api/tenants/hub/runners', '/api/tenants/acme/runners']) {
        const refused = await call(path, mainAgent, {
          method: 'POST',
          body: { cardId: '101' },
        });
        assert.equal(refused.status, 403, `${path} must refuse hub-agent`);
        const err = (await refused.json()).error;
        assert.match(err, /token is not scoped to this tenant/);
        assert.match(err, /POST \/api\/runners/);
      }
      assert.equal(directivePool.directives.length, 0);
      assert.equal(pool.tables.runners.length, 0);

      // 2. Unauthorized hub-agent (reviewer lacks runners:create) is denied on POST /api/runners.
      const noScope = await call('/api/runners', reviewerAgent, {
        method: 'POST',
        body: { cardId: '101' },
      });
      assert.equal(noScope.status, 403);
      assert.match((await noScope.json()).error, /runners:create/);
      assert.equal(directivePool.directives.length, 0);

      // 3. Eligible hub main agent dispatches runner: subagent via POST /api/runners.
      const subRes = await call('/api/runners', mainAgent, {
        method: 'POST',
        body: { cardId: '101' },
      });
      assert.equal(subRes.status, 201);
      const started = await subRes.json();
      assert.equal(started.kind, 'subagent');
      assert.equal(started.slug, 'hub');
      assert.equal(started.agent, 'engineering');
      assert.equal(started.cardId, '101');
      assert.equal(kube.jobs.length, 0, 'subagent dispatch creates no coding Job');
      const directive = directivePool.directives.find((d) => d.id === started.directiveId);
      assert.ok(directive, 'run-subagent directive created');
      assert.equal(directive.slug, 'hub');
      assert.equal(directive.type, 'run-subagent');
      assert.equal(directive.requester, 'hub-agent:main');
      const auditEvent = audit.events.find(
        (e) => e.event === 'directive.created' && e.subject === directive.id,
      );
      assert.equal(auditEvent.actor, 'hub-agent:main');
      assert.equal(auditEvent.slug, 'hub');
      const report = cardCalls.find((c) => c.tool === 'planka_create_comment');
      assert.match(report.args.text, /^## REPORT engineering/);

      // 4. Eligible hub main agent dispatches runner: coding via POST /api/runners with review preserved.
      const codeRes = await call('/api/runners', mainAgent, {
        method: 'POST',
        body: { cardId: '102' },
      });
      assert.equal(codeRes.status, 201);
      const runner = await codeRes.json();
      assert.equal(runner.slug, 'hub');
      assert.equal(runner.requester, 'hub-agent:main');
      assert.equal(runner.review, true);
      assert.equal(kube.jobs.length, 1);
      const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
        (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
      ).value;
      assert.equal(
        (await call(`/api/runners/${runner.id}/claim`, boot, { method: 'POST' })).status,
        200,
      );
      assert.equal(
        (
          await call(`/api/runners/${runner.id}/result`, boot, {
            method: 'POST',
            body: {
              status: 'succeeded',
              pr: { url: `https://github.com/${FLEET_REPO}/pull/42`, number: 42 },
            },
          })
        ).status,
        200,
      );
      await new Promise((r) => setImmediate(r));
      const revRes = await call('/api/reviews', HUB);
      const reviewsList = await revRes.json();
      assert.equal(reviewsList.length, 1);
      assert.equal(reviewsList[0].runnerId, runner.id);

      // 5. Tenant token dispatch stays distinct: own tenant route succeeds; wrong-tenant and /api/runners are 403.
      const tenantOk = await call('/api/tenants/acme/runners', acmeTenant, {
        method: 'POST',
        body: { cardId: '101' },
        persona: 'main',
      });
      assert.equal(tenantOk.status, 201);
      const tenantSub = await tenantOk.json();
      assert.equal(tenantSub.kind, 'subagent');
      assert.equal(tenantSub.slug, 'acme');
      const tenantDirective = directivePool.directives.find((d) => d.id === tenantSub.directiveId);
      assert.equal(tenantDirective.requester, 'tenant:acme/main');

      const wrongTenant = await call('/api/tenants/acme/runners', betaTenant, {
        method: 'POST',
        body: { cardId: '101' },
      });
      assert.equal(wrongTenant.status, 403);
      const wrongTenantErr = (await wrongTenant.json()).error;
      assert.equal(wrongTenantErr, 'token is not scoped to this tenant');

      const tenantOnHubRoute = await call('/api/runners', acmeTenant, {
        method: 'POST',
        body: { cardId: '101' },
      });
      assert.equal(tenantOnHubRoute.status, 403);
      assert.match((await tenantOnHubRoute.json()).error, /runners:create/);
    },
  );
});

test('runner: subagent dispatch succeeds on POST /api/runners and POST /api/tenants/:slug/runners even when coding runner Jobs are disabled, while coding cards still return 503', async () => {
  await withServer(
    {
      runnersEnabled: false,
      cardsById: {
        201: subagentCard('engineering'),
        202: codingCard(FLEET_REPO),
      },
    },
    async ({ call, mintHubAgent, mintTenant, pool }) => {
      const mainAgent = await mintHubAgent('main', 'admin');
      const acmeTenant = await mintTenant('acme');

      const hubSub = await call('/api/runners', mainAgent, {
        method: 'POST',
        body: { cardId: '201' },
      });
      assert.equal(hubSub.status, 201);
      const hubBody = await hubSub.json();
      assert.equal(hubBody.kind, 'subagent');
      assert.equal(hubBody.slug, 'hub');
      assert.equal(hubBody.agent, 'engineering');

      const tenantSub = await call('/api/tenants/acme/runners', acmeTenant, {
        method: 'POST',
        body: { cardId: '201' },
        persona: 'main',
      });
      assert.equal(tenantSub.status, 201);
      assert.equal((await tenantSub.json()).slug, 'acme');

      const codingRefused = await call('/api/runners', mainAgent, {
        method: 'POST',
        body: { cardId: '202' },
      });
      assert.equal(codingRefused.status, 503);
      assert.match((await codingRefused.json()).error, /runners are not configured/);
      assert.equal(pool.tables.runners.length, 0);
    },
  );
});
