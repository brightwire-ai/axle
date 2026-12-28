// Spoke wiki (docs/runbooks/spoke-wiki.md): tenant-scoped runner briefs against the tenant's own
// content repository (write on wiki/** only), the persona header, tenant reviews that the hub
// reviewer never touches, the tenant reviewer's decision and the tenant auto-merge, and the HTTP
// fences (hub personas read no tenant review; tenants reach only their own).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { actorOf, createAuthenticator, sha256Hex } from '../src/auth.js';
import { Reviews } from '../src/reviews.js';
import { parseTenantRepos, Runners, validateTenantRunnerInput } from '../src/runners.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const REPO = 'your-org/content-repo';
const TENANT_REPOS = { canary: REPO };
const PAGE = {
  op: 'write',
  path: 'wiki/customers.md',
  content: '---\ntitle: Customers\n---\n# Customers\n',
};
const BRIEF = {
  title: 'wiki: 2026-09-21 — customers',
  body: 'Wiki upkeep. Sources: memory 2026-09-20.',
  reason: 'daily wiki upkeep 2026-09-21',
  ticket: 'wiki-2026-09-21',
  task: { kind: 'edit', ops: [PAGE] },
};
const TENANT_MERGE = { paths: ['wiki/**'], method: 'squash', waitSeconds: 1 };

class ContentGitHub extends FakeGitHubApp {
  constructor(o = {}) {
    super({
      files: ['wiki/customers.md'],
      diff: 'diff --git a/wiki/customers.md b/wiki/customers.md\n+# Customers\n',
      prAuthor: 'your-org-agent[bot]',
      ...o,
    });
    this.merges = [];
    this.merged = false;
    this.checks = o.checks || {
      pending: 0,
      failed: 0,
      total: 3,
      names: ['secrets (gitleaks)', 'schema validation', 'publish'],
    };
  }
  async pullRequest(repo, number) {
    return {
      number,
      title: 'wiki: 2026-09-21 — customers',
      body: 'Wiki upkeep',
      author: this.prAuthor,
      state: 'open',
      merged: this.merged,
      draft: false,
      headSha: 'c'.repeat(40),
      headRef: 'runner/abc',
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }
  async commitChecks() {
    return this.checks;
  }
  async mergePullRequest(repo, number, opts) {
    this.merges.push({ repo, number, ...opts });
    this.merged = true;
    return { sha: 'd'.repeat(40), merged: true, message: 'merged' };
  }
}

test('parseTenantRepos and validateTenantRunnerInput: own repo only, write on wiki/** only, review forced', () => {
  assert.deepEqual(parseTenantRepos('{"canary":"your-org/content-repo"}'), TENANT_REPOS);
  assert.throws(() => parseTenantRepos('{"Bad Slug":"x/y"}'), /bad slug/);
  assert.throws(() => parseTenantRepos('{"canary":"not a repo"}'), /bad repo/);
  const opts = {
    slug: 'canary',
    tenantRepos: TENANT_REPOS,
    tenantPaths: ['wiki/**'],
    tenantOps: ['write'],
  };
  const ok = validateTenantRunnerInput({ ...BRIEF, review: false }, opts);
  assert.equal(ok.repo, REPO, 'repo defaults to the tenant content repo');
  assert.equal(ok.review, true, 'review cannot be switched off');
  assert.equal(validateTenantRunnerInput({ ...BRIEF, repo: REPO }, opts).repo, REPO);
  assert.throws(
    () => validateTenantRunnerInput({ ...BRIEF, repo: 'your-org/fleet-repo' }, opts),
    (e) => e.status === 403 && /content repository/.test(e.message),
  );
  assert.throws(
    () =>
      validateTenantRunnerInput(
        {
          ...BRIEF,
          task: { kind: 'edit', ops: [{ op: 'write', path: 'dashboards/x.json', content: '{}' }] },
        },
        opts,
      ),
    (e) => e.status === 403 && /wiki\/\*\*/.test(e.message),
  );
  assert.throws(
    () =>
      validateTenantRunnerInput(
        {
          ...BRIEF,
          task: { kind: 'edit', ops: [{ op: 'append-line', path: 'wiki/x.md', line: 'y' }] },
        },
        opts,
      ),
    (e) => e.status === 403 && /write/.test(e.message),
  );
  assert.throws(
    () => validateTenantRunnerInput(BRIEF, { ...opts, slug: 'other' }),
    (e) => e.status === 403 && /RUNNER_TENANT_REPOS/.test(e.message),
  );
});

test('tenant token: x-axle-persona names the actor (sanitised), grants nothing', async () => {
  const auth = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (h) =>
      h === sha256Hex('axt_canary_x') ? { id: 't', slug: 'canary' } : null,
  });
  const p1 = await auth.authenticate({
    headers: { authorization: 'Bearer axt_canary_x', 'x-axle-persona': 'Main' },
  });
  assert.equal(p1.kind, 'tenant');
  assert.equal(p1.persona, 'main');
  assert.equal(actorOf(p1), 'tenant:canary/main');
  const p2 = await auth.authenticate({
    headers: { authorization: 'Bearer axt_canary_x', 'x-axle-persona': '../evil; drop' },
  });
  assert.equal(p2.persona, '');
  assert.equal(actorOf(p2), 'tenant:canary');
  assert.deepEqual(p1.scopes, []);
});

function buildStack({
  github = new ContentGitHub(),
  auto = true,
  tenantAutoMerge = TENANT_MERGE,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const llmCalls = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const fetchImpl = async (url, init) => {
    llmCalls.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'reviewer',
        choices: [
          {
            message: {
              content: JSON.stringify({ verdict: 'approve', summary: 'ok', findings: [] }),
            },
          },
        ],
      }),
    };
  };
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      routinePaths: ['docs/**'],
      auto,
      llmKey: auto ? 'k' : '',
      persona: 'governance',
      display: 'Gabriela — Governance',
      hubSlug: 'hub',
      tenantPaths: ['wiki/**'],
      tenantAutoMerge,
      tenantReviewerPersonas: ['reviewer', 'pedro-product'],
      mergePollSeconds: 0,
    },
    fetchImpl,
  });
  const template = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {},
    spec: { template: { spec: { containers: [{ name: 'runner', image: 'x' }] } } },
  };
  const cards = {
    async call(_slug, tool, args) {
      if (tool !== 'planka_get_card') throw new Error(tool);
      const repo = args.cardId === '9' ? 'your-org/fleet-repo' : REPO;
      return {
        item: {
          id: args.cardId,
          description: `## BRIEF\nWrite the customers page for today.\n\n## SCOPE\nrepo: ${repo}\nbase: main\nowns:\n- wiki/**\n\n## BUDGET\nbudget_usd: 2\nrunner: coding\n`,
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
      tenantRepos: TENANT_REPOS,
      tenantPaths: ['wiki/**'],
      tenantOps: ['write'],
      hubSlug: 'hub',
      llm: { enabled: true },
    },
    reviews,
    jobTemplate: template,
  });
  return { pool, audit, kube, github, reviews, runners, llmCalls };
}

const tenantPrincipal = { kind: 'tenant', slug: 'canary', persona: 'main' };
const reviewerPrincipal = { kind: 'tenant', slug: 'canary', persona: 'pedro-product' };
const gabriela = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'governance',
  scopes: ['reviews:post', 'runners:read'],
};

async function runToPr(stack, principal = tenantPrincipal) {
  const input = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantRepos: TENANT_REPOS,
    tenantPaths: ['wiki/**'],
    tenantOps: ['write'],
  });
  const runner = await stack.runners.create(input, principal, { slug: 'canary' });
  const boot = stack.kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
    (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
  ).value;
  const rp = { kind: 'runner', runnerId: runner.id, slug: 'canary' };
  await stack.runners.claim(runner.id, rp);
  await stack.runners.complete(
    runner.id,
    {
      status: 'succeeded',
      pr: { url: `https://github.com/${REPO}/pull/4`, number: 4, branch: '', sha: '' },
      error: '',
      log: '',
    },
    rp,
  );
  await new Promise((r) => setImmediate(r));
  assert.ok(boot);
  return stack.runners.get(runner.id);
}

test('tenant runner: recorded on the tenant with the persona actor; review routine by wiki paths; hub reviewer never auto-reviews it', async () => {
  const stack = buildStack();
  const runner = await runToPr(stack);
  assert.equal(runner.slug, 'canary');
  assert.equal(runner.requester, 'tenant:canary/main');
  assert.equal(runner.repo, REPO);
  const [review] = await stack.reviews.list({ slug: 'canary' });
  assert.ok(review, 'review recorded');
  assert.equal(review.routine, true);
  assert.equal(review.status, 'pending', 'no auto review for a tenant runner');
  assert.equal(stack.llmCalls.length, 0, 'the hub reviewer model was never called');
  const requested = stack.audit.events.find((e) => e.event === 'review.requested');
  assert.equal(requested.slug, 'canary');
  assert.equal(requested.data.reviewer, 'tenant');
  assert.equal(stack.github.reviews.length, 0, 'nothing posted on GitHub yet');
});

test('tenant reviewer approves -> review posted as the tenant persona, PR squash-merged after checks, review.merged on the tenant', async () => {
  const stack = buildStack();
  await runToPr(stack);
  const [review] = await stack.reviews.list({ slug: 'canary' });
  const decided = await stack.reviews.decide(
    review.id,
    {
      event: 'approve',
      body: 'Checked: wiki/** only, no transcripts, sources present.',
      model: 'n/a',
    },
    reviewerPrincipal,
  );
  assert.equal(decided.status, 'approved');
  assert.equal(decided.reviewer, 'tenant:canary/pedro-product');
  assert.match(stack.github.reviews[0].body, /tenant canary reviewer persona `pedro-product`/);
  assert.match(stack.github.reviews[0].body, /canary — pedro-product/);
  assert.match(stack.github.reviews[0].body, /Auto-merge path/);
  await stack.reviews.settle();
  const merged = await stack.reviews.get(review.id);
  assert.equal(merged.merge.status, 'merged');
  assert.equal(stack.github.merges.length, 1);
  assert.equal(stack.github.merges[0].method, 'squash');
  const ev = stack.audit.events.find((e) => e.event === 'review.merged');
  assert.equal(ev.slug, 'canary');
});

test('tenant review: hub persona may not decide; request_changes merges nothing; tenantAutoMerge off merges nothing', async () => {
  const stack = buildStack();
  await runToPr(stack);
  const [review] = await stack.reviews.list({ slug: 'canary' });
  await assert.rejects(
    () => stack.reviews.decide(review.id, { event: 'approve', body: 'x', model: 'n/a' }, gabriela),
    (e) => e.status === 403,
  );
  const rc = await stack.reviews.decide(
    review.id,
    { event: 'request_changes', body: 'a quoted conversation on customers.md', model: 'n/a' },
    reviewerPrincipal,
  );
  assert.equal(rc.status, 'changes-requested');
  await stack.reviews.settle();
  assert.equal(stack.github.merges.length, 0);

  const off = buildStack({ tenantAutoMerge: null });
  await runToPr(off);
  const [r2] = await off.reviews.list({ slug: 'canary' });
  const ap = await off.reviews.decide(
    r2.id,
    { event: 'approve', body: 'fine', model: 'n/a' },
    reviewerPrincipal,
  );
  assert.equal(ap.status, 'approved');
  await off.reviews.settle();
  assert.equal(off.github.merges.length, 0, 'no merge policy -> no merge');
  assert.doesNotMatch(off.github.reviews[0].body, /Auto-merge path/);
});

test('reviewer app without access to the content repo: verdict posted by the fleet app as a comment; merge still runs', async () => {
  const github = new ContentGitHub();
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });
  reviewerGithub.failReviewWith = Object.assign(new Error('github POST -> 404: Not Found'), {
    status: 404,
  });
  const pool = new MemPool();
  const audit = new FakeAudit();
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      routinePaths: [],
      auto: false,
      hubSlug: 'hub',
      tenantPaths: ['wiki/**'],
      tenantAutoMerge: TENANT_MERGE,
      tenantReviewerPersonas: ['reviewer', 'pedro-product'],
      mergePollSeconds: 0,
    },
  });
  const rv = await reviews.requestForRunner({
    id: 'run-1',
    slug: 'canary',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/9`, number: 9 },
  });
  const out = await reviews.decide(
    rv.id,
    { event: 'approve', body: 'ok', model: 'n/a' },
    reviewerPrincipal,
  );
  assert.equal(out.postedAs, 'comment');
  assert.equal(github.reviews.length, 1, 'fleet app posted');
  assert.equal(reviewerGithub.reviews.length, 0);
  await reviews.settle();
  assert.equal((await reviews.get(rv.id)).merge.status, 'merged');
});

test('HTTP: tenant token reaches only its own wiki routes; hub personas see no tenant review', async () => {
  const stack = buildStack({ auto: false });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const tokens = new Tokens({
    pool: stack.pool,
    audit: stack.audit,
    gcp: null,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });
  const HUB = 'H'.repeat(48);
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens,
    audit: stack.audit,
    breakglass: {},
    runners: stack.runners,
    reviews: stack.reviews,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: (h) => tokens.lookup(h),
    lookupRunnerToken: (h) => stack.runners.lookupBootstrap(h),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, init = {}, persona = '') =>
    fetch(base + path, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(persona ? { 'x-axle-persona': persona } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  try {
    const canary = (
      await (
        await call('/api/tenants/canary/tokens', HUB, {
          method: 'POST',
          body: { return: true, storeInSecretManager: false },
        })
      ).json()
    ).token;
    const other = (
      await (
        await call('/api/tenants/other/tokens', HUB, {
          method: 'POST',
          body: { return: true, storeInSecretManager: false },
        })
      ).json()
    ).token;
    const agent = (
      await (
        await call('/api/tokens', HUB, {
          method: 'POST',
          body: {
            kind: 'hub-agent',
            persona: 'governance',
            role: 'governance',
            return: true,
            storeInSecretManager: false,
          },
        })
      ).json()
    ).token;

    let res = await call(
      '/api/tenants/canary/runners',
      canary,
      { method: 'POST', body: { card: 'https://boards.example.test/cards/4' } },
      'main',
    );
    assert.equal(res.status, 201);
    const runner = await res.json();
    assert.equal(runner.slug, 'canary');
    assert.equal(runner.requester, 'tenant:canary/main');
    assert.equal(runner.task.brief, 'Write the customers page for today.');
    assert.equal(
      (
        await call(
          '/api/tenants/canary/runners',
          canary,
          { method: 'POST', body: { card: 'https://boards.example.test/cards/9' } },
          'main',
        )
      ).status,
      403,
      'another repo',
    );
    assert.equal(
      (await call('/api/tenants/canary/runners', canary, { method: 'POST', body: BRIEF }, 'main'))
        .status,
      400,
      'inline brief is refused',
    );
    assert.equal(
      (await call('/api/tenants/canary/runners', other, { method: 'POST', body: BRIEF })).status,
      403,
      'another tenant',
    );
    assert.equal(
      (
        await call('/api/tenants/other/runners', other, {
          method: 'POST',
          body: { card: 'https://boards.example.test/cards/4' },
        })
      ).status,
      403,
      'tenant without a content repo',
    );
    assert.equal(
      (await call('/api/tenants/canary/runners', agent, { method: 'POST', body: BRIEF })).status,
      403,
      'hub persona cannot file tenant briefs',
    );
    assert.equal(
      (await call('/api/runners', canary, { method: 'POST', body: BRIEF })).status,
      403,
      'hub-wide route stays closed to tenants',
    );
    res = await call('/api/tenants/canary/runners', canary);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).length, 1);
    assert.equal((await call(`/api/tenants/canary/runners/${runner.id}`, canary)).status, 200);
    assert.equal(
      (await call(`/api/tenants/other/runners/${runner.id}`, other)).status,
      404,
      'not visible under another slug',
    );

    // the runner completes with a PR; a tenant review appears
    const boot = stack.kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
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
            pr: { url: `https://github.com/${REPO}/pull/4`, number: 4 },
          },
        })
      ).status,
      200,
    );
    await new Promise((r) => setImmediate(r));
    res = await call('/api/tenants/canary/reviews?status=pending', canary);
    assert.equal(res.status, 200);
    const [review] = await res.json();
    assert.equal(review.routine, true);
    assert.equal((await call('/api/tenants/canary/reviews', other)).status, 403);
    assert.equal(
      (await call(`/api/tenants/canary/reviews/${review.id}/diff`, canary)).status,
      200,
      'tenant reads its own diff',
    );
    // hub persona fences
    assert.equal(
      (await call(`/api/reviews/${review.id}/diff`, agent)).status,
      403,
      'Gabriela must not read a tenant wiki diff',
    );
    assert.equal((await call(`/api/reviews/${review.id}`, agent)).status, 403);
    assert.equal(
      (
        await call(`/api/reviews/${review.id}/decision`, agent, {
          method: 'POST',
          body: { event: 'approve', body: 'x' },
        })
      ).status,
      403,
    );
    res = await call('/api/reviews', agent);
    assert.deepEqual(await res.json(), [], 'hub persona listing hides tenant reviews');
    assert.equal(
      (await (await call('/api/reviews', HUB)).json()).length,
      1,
      'the hub token still sees everything',
    );
    // tenant reviewer decides through its own route
    res = await call(
      `/api/tenants/canary/reviews/${review.id}/decision`,
      canary,
      {
        method: 'POST',
        body: { event: 'approve', body: 'wiki/** only; sources present; no transcript.' },
      },
      'pedro-product',
    );
    assert.equal(res.status, 200);
    const decided = await res.json();
    assert.equal(decided.status, 'approved');
    assert.equal(decided.reviewer, 'tenant:canary/pedro-product');
    await stack.reviews.settle();
    assert.equal(
      (await (await call(`/api/tenants/canary/reviews/${review.id}`, canary)).json()).merge.status,
      'merged',
    );
    assert.equal(stack.github.merges.length, 1);
  } finally {
    server.close();
  }
});
