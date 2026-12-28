// PL F8 (Spoke Build Lane units L202 & L203): tenant review independence.
// - L202: refuse an `approve` from the persona that dispatched the runner (HTTP 403).
// - L203: only the tenant reviewer seat (default `reviewer`, configurable) may submit `approve`
//   (non-reviewer seats get HTTP 403); an `approve` whose model family matches the coder's model
//   family is downgraded to a `comment` with an explanation and audit metadata and never auto-merges.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { GitHubClient } from '../src/github.js';
import {
  DEFAULT_TENANT_REVIEWER_PERSONAS,
  extractDispatcherPersona,
  inferModelFamily,
  Reviews,
} from '../src/reviews.js';
import { parseTenantPolicies, tenantWikiReviewers } from '../src/runners.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const REPO = 'example-org/acme-content';
const HEAD = 'a'.repeat(40);
const TENANT_MERGE = { paths: ['wiki/**', 'dashboards/**'], method: 'squash', waitSeconds: 1 };

class ContentGitHub extends FakeGitHubApp {
  constructor(o = {}) {
    super({
      files: o.files || ['dashboards/overview.json'],
      diff: 'diff --git a/dashboards/overview.json b/dashboards/overview.json\n+{}\n',
      prAuthor: 'example-agent[bot]',
      ...o,
    });
    this.merges = [];
    this.merged = false;
    this.checks = o.checks || {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['schema validation', 'secrets (gitleaks)'],
      outcomes: [
        { name: 'schema validation', kind: 'check', state: 'success', id: '1' },
        { name: 'secrets (gitleaks)', kind: 'check', state: 'success', id: '2' },
      ],
    };
  }
  async pullRequest(repo, number) {
    return {
      number,
      title: 'dashboards: overview',
      body: 'Card: https://boards.example.test/cards/42',
      author: this.prAuthor,
      state: 'open',
      merged: this.merged,
      draft: false,
      headSha: HEAD,
      headRef: 'card/42-overview',
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }
  async commitChecks() {
    return this.checks;
  }
  async getFile(_repo, path) {
    if (this.fileContents && path in this.fileContents) return this.fileContents[path];
    if (path.startsWith('dashboards/') && path.endsWith('.json')) {
      return {
        text: JSON.stringify({
          schema: 'pulse.dashboard.v2',
          id: 'overview',
          section: 'ops',
          title: 'Overview',
          visibility: 'shared',
          blocks: [{ id: 'intro', type: 'text', markdown: 'Overview summary.' }],
        }),
      };
    }
    return null;
  }
  async mergePullRequest(repo, number, opts) {
    this.merges.push({ repo, number, ...opts });
    this.merged = true;
    return { sha: 'b'.repeat(40), merged: true, message: 'merged' };
  }
}

async function seedTenantRunnerAndReview({
  slug = 'acme',
  repo = REPO,
  runnerId = 'run-1',
  requester = 'tenant:acme/builder',
  task = { kind: 'llm', brief: 'Build dashboard' },
  result = null,
  files = ['dashboards/overview.json'],
  reviewConfig = {},
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new ContentGitHub({ files });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantPaths: ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
      tenantAutoMerge: TENANT_MERGE,
      mergePollSeconds: 0,
      ...reviewConfig,
    },
  });
  await pool.query(
    `INSERT INTO runners (id, slug, requester, repo, base, branch, title, task, reason, status, result) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      runnerId,
      slug,
      requester,
      repo,
      'main',
      'card/42-overview',
      'dashboards: overview',
      JSON.stringify(task),
      'build lane test',
      'succeeded',
      result ? JSON.stringify(result) : null,
    ],
  );
  const review = await reviews.requestForRunner({
    id: runnerId,
    slug,
    repo,
    pr: { url: `https://github.com/${repo}/pull/42`, number: 42, sha: HEAD },
  });
  return { pool, audit, github, reviews, review };
}

test('inferModelFamily: recognizes provider prefixes, proxy wrappers, and bare model names', () => {
  assert.equal(inferModelFamily('anthropic/claude-sonnet-4-20250514'), 'anthropic');
  assert.equal(inferModelFamily('claude-opus-4-6'), 'anthropic');
  assert.equal(inferModelFamily('litellm/claude-fable-5'), 'anthropic');
  assert.equal(inferModelFamily('bedrock/anthropic.claude-3-7-sonnet'), 'anthropic');
  assert.equal(inferModelFamily('openrouter/anthropic/claude-sonnet-4'), 'anthropic');

  assert.equal(inferModelFamily('openai/gpt-5.6-sol'), 'openai');
  assert.equal(inferModelFamily('openai-codex/gpt-5.3-codex'), 'openai');
  assert.equal(inferModelFamily('litellm/gpt-6-astra-xhigh'), 'openai');
  assert.equal(inferModelFamily('gpt-4o'), 'openai');
  assert.equal(inferModelFamily('o1'), 'openai');
  assert.equal(inferModelFamily('o3-mini'), 'openai');
  assert.equal(inferModelFamily('o4-mini'), 'openai');
  assert.equal(inferModelFamily('codex-mini'), 'openai');

  assert.equal(inferModelFamily('google/gemini-2.5-pro'), 'google');
  assert.equal(inferModelFamily('vertex_ai/gemini-2.5-flash'), 'google');
  assert.equal(inferModelFamily('gemini-3-flash'), 'google');

  assert.equal(inferModelFamily('xai/grok-4.7'), 'xai');
  assert.equal(inferModelFamily('x-ai/grok-3'), 'xai');
  assert.equal(inferModelFamily('grok-4'), 'xai');

  assert.equal(inferModelFamily('deepseek/deepseek-r1'), 'deepseek');
  assert.equal(inferModelFamily('meta-llama/llama-3.3-70b'), 'meta');
  assert.equal(inferModelFamily('mistral/codestral-latest'), 'mistral');
  assert.equal(inferModelFamily('qwen/qwen3-coder'), 'qwen');

  // Unknown / opaque aliases return null (no false positives)
  for (const blank of [
    '',
    null,
    undefined,
    'n/a',
    'unknown',
    'default',
    'coder',
    'reviewer',
    'auto',
    'openai/auto',
    'openai/reviewer',
    'anthropic/default',
    'litellm/auto',
    'foo-o1-bar',
  ]) {
    assert.equal(inferModelFamily(blank), null, `expected null for ${String(blank)}`);
  }
});

test('extractDispatcherPersona: extracts lowercased tenant persona and ignores other shapes', () => {
  assert.equal(extractDispatcherPersona('tenant:acme/builder', 'acme'), 'builder');
  assert.equal(extractDispatcherPersona('tenant:acme/Main', 'acme'), 'main');
  assert.equal(extractDispatcherPersona('tenant:other/builder', 'acme'), null);
  assert.equal(extractDispatcherPersona('tenant:acme', 'acme'), null);
  assert.equal(extractDispatcherPersona('hub-agent:engineering', 'acme'), null);
  assert.equal(extractDispatcherPersona('', 'acme'), null);
  assert.deepEqual([...DEFAULT_TENANT_REVIEWER_PERSONAS], ['reviewer']);
});

test('L202: dispatcher approving its own runner PR is refused with 403; comment and request_changes remain allowed', async () => {
  // Even if the reviewer seat itself dispatched the work, it cannot approve its own dispatch.
  const selfDispatched = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/reviewer',
  });
  await assert.rejects(
    () =>
      selfDispatched.reviews.decide(
        selfDispatched.review.id,
        { event: 'approve', body: 'looks good', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
      ),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
  );
  assert.equal(selfDispatched.github.reviews.length, 0, 'nothing posted on GitHub');
  assert.equal(selfDispatched.github.merges.length, 0, 'nothing merged');
  const refused = selfDispatched.audit.events.find((e) => e.event === 'review.decision-refused');
  assert.ok(refused, 'refusal is audited');
  assert.equal(refused.data.reason, 'dispatcher-self-approve');
  assert.equal(refused.data.persona, 'reviewer');
  assert.equal(refused.data.dispatcherPersona, 'reviewer');

  // Non-approve decisions from the dispatching persona are still allowed.
  const comment = await selfDispatched.reviews.decide(
    selfDispatched.review.id,
    {
      event: 'comment',
      body: 'adding context on the dashboard dataset',
      model: 'google/gemini-2.5-pro',
    },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(comment.status, 'commented');

  const reqChanges = await selfDispatched.reviews.decide(
    selfDispatched.review.id,
    {
      event: 'request_changes',
      body: 'found an issue after dispatch',
      model: 'google/gemini-2.5-pro',
    },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(reqChanges.status, 'changes-requested');

  // Builder dispatching and trying to approve also hits 403.
  const builderDispatched = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
  });
  await assert.rejects(
    () =>
      builderDispatched.reviews.decide(
        builderDispatched.review.id,
        { event: 'approve', body: 'ship it', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'builder' },
      ),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
  );
});

test('L203a: non-reviewer seat attempting approve is refused with 403; missing persona is refused; configurable seat works', async () => {
  const s = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
  });

  // Another non-reviewer seat (`main`) did not dispatch, but is not the reviewer seat -> 403.
  await assert.rejects(
    () =>
      s.reviews.decide(
        s.review.id,
        { event: 'approve', body: 'looks fine to main', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'main' },
      ),
    (err) => err.status === 403 && /reviewer/i.test(err.message),
  );
  const refused = s.audit.events.find((e) => e.event === 'review.decision-refused');
  assert.equal(refused?.data?.reason, 'non-reviewer-seat');
  assert.equal(refused?.data?.persona, 'main');

  // Tenant token with no persona header (`persona: ''`) fails closed with 403.
  await assert.rejects(
    () =>
      s.reviews.decide(
        s.review.id,
        { event: 'approve', body: 'no persona', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: '' },
      ),
    (err) => err.status === 403 && /reviewer/i.test(err.message),
  );

  // Non-reviewer seat can still post `comment` and `request_changes`.
  const commented = await s.reviews.decide(
    s.review.id,
    { event: 'comment', body: 'checked acceptance lines', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'main' },
  );
  assert.equal(commented.status, 'commented');
  assert.equal(s.github.merges.length, 0);

  // Custom configured reviewer seat works when explicitly configured.
  const custom = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
    reviewConfig: {
      tenantReviewerPersonas: ['critic'],
      codingModel: 'anthropic/claude-sonnet-4',
    },
  });
  const approved = await custom.reviews.decide(
    custom.review.id,
    { event: 'approve', body: 'verified independently', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'critic' },
  );
  assert.equal(approved.status, 'approved');
});

test('L203b: reviewer seat on same model family as coder -> downgraded to comment, never auto-merges, audit records metadata', async () => {
  const s = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Build dashboard', model: 'anthropic/claude-sonnet-4-20250514' },
  });
  const out = await s.reviews.decide(
    s.review.id,
    { event: 'approve', body: 'Looks clean and passes checks.', model: 'claude-opus-4-6' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  await s.reviews.settle();

  assert.equal(out.status, 'commented', 'same-family approve must downgrade to comment');
  assert.equal(out.verdict, 'comment');
  assert.equal(s.github.merges.length, 0, 'downgraded review must never auto-merge');
  assert.equal(s.github.reviews.length, 1);
  assert.equal(s.github.reviews[0].event, 'COMMENT');
  assert.match(s.github.reviews[0].body, /downgraded to comment/i);
  assert.match(s.github.reviews[0].body, /anthropic/i);
  assert.match(s.github.reviews[0].body, /best-effort/i);

  const posted = s.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.verdict, 'comment');
  assert.equal(posted.data.downgraded, true);
  assert.equal(posted.data.downgradedReason, 'same_model_family');
  assert.equal(posted.data.sameModelFamily, true);
  assert.equal(posted.data.independence.reviewerFamily, 'anthropic');
  assert.deepEqual(posted.data.independence.coderFamilies, ['anthropic']);
  assert.equal(posted.data.independence.modelSource, 'caller-reported');
  assert.equal(posted.data.independence.bestEffort, true);
});

test('L203b: reviewer seat on subscription-chain coder model family (`coding` alias -> xai/openai) is downgraded', async () => {
  const s = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
    reviewConfig: { codingModel: 'coding' },
  });
  const out = await s.reviews.decide(
    s.review.id,
    { event: 'approve', body: 'All good', model: 'openai/gpt-5.4' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  await s.reviews.settle();

  assert.equal(out.status, 'commented');
  assert.equal(out.verdict, 'comment');
  assert.equal(s.github.merges.length, 0);
  assert.equal(s.github.reviews.length, 1);
  assert.equal(s.github.reviews[0].event, 'COMMENT');
  assert.notEqual(s.github.reviews[0].event, 'APPROVE');
  const posted = s.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.downgradedReason, 'same_model_family');
  assert.equal(posted.data.sameModelFamily, true);
  assert.equal(posted.data.independence.reviewerFamily, 'openai');
  assert.ok(posted.data.independence.coderFamilies.includes('openai'));
  assert.ok(posted.data.independence.coderFamilies.includes('xai'));
});

test('L203b: gateway-configured reviewer model overrides caller-reported model and clears bestEffort flag', async () => {
  const s = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Build dashboard', model: 'openai/gpt-5.4' },
    reviewConfig: {
      tenantReviewerModels: { acme: 'openai/gpt-5.6-sol' },
    },
  });
  // Caller claims gemini, but gateway config says openai -> still downgraded, not best-effort.
  const out = await s.reviews.decide(
    s.review.id,
    { event: 'approve', body: 'claiming google', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  await s.reviews.settle();

  assert.equal(out.status, 'commented');
  assert.equal(out.model, 'openai/gpt-5.6-sol');
  assert.equal(s.github.merges.length, 0);
  const posted = s.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.sameModelFamily, true);
  assert.equal(posted.data.independence.modelSource, 'gateway-config');
  assert.equal(posted.data.independence.bestEffort, false);
});

test('L203b: reviewer seat on different model family approves and auto-merges routine PR', async () => {
  const s = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Build dashboard', model: 'anthropic/claude-sonnet-4' },
  });
  const out = await s.reviews.decide(
    s.review.id,
    { event: 'approve', body: 'Independent verification passed.', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  await s.reviews.settle();

  const merged = await s.reviews.get(s.review.id);
  assert.equal(out.status, 'approved');
  assert.equal(out.verdict, 'approve');
  assert.equal(merged.merge.status, 'merged');
  assert.equal(s.github.merges.length, 1);

  const posted = s.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.downgraded, false);
  assert.equal(posted.data.sameModelFamily, undefined);
  assert.equal(posted.data.independence.reviewerFamily, 'google');
  assert.deepEqual(posted.data.independence.coderFamilies, ['anthropic']);
  assert.equal(posted.data.independence.sameModelFamily, false);
});

test('HTTP route POST /api/tenants/:slug/reviews/:id/decision enforces L202 & L203 end-to-end', async () => {
  const s = await seedTenantRunnerAndReview({
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Build dashboard', model: 'anthropic/claude-sonnet-4' },
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const tokens = new Tokens({
    pool: s.pool,
    audit: s.audit,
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
    audit: s.audit,
    breakglass: {},
    reviews: s.reviews,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: (h) => tokens.lookup(h),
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
    const acmeToken = (
      await (
        await call('/api/tenants/acme/tokens', HUB, {
          method: 'POST',
          body: { return: true, storeInSecretManager: false },
        })
      ).json()
    ).token;

    const url = `/api/tenants/acme/reviews/${s.review.id}/decision`;

    // 1. Dispatcher approve -> 403
    let res = await call(
      url,
      acmeToken,
      { method: 'POST', body: { event: 'approve', body: 'self approve', model: 'openai/gpt-5.4' } },
      'builder',
    );
    assert.equal(res.status, 403);

    // 2. Non-reviewer seat approve -> 403
    res = await call(
      url,
      acmeToken,
      { method: 'POST', body: { event: 'approve', body: 'main approve', model: 'openai/gpt-5.4' } },
      'main',
    );
    assert.equal(res.status, 403);

    // 3. Reviewer seat same model family -> 200 downgraded to comment, no merge
    res = await call(
      url,
      acmeToken,
      {
        method: 'POST',
        body: { event: 'approve', body: 'same family', model: 'anthropic/claude-opus-4-6' },
      },
      'reviewer',
    );
    assert.equal(res.status, 200);
    const downgraded = await res.json();
    assert.equal(downgraded.status, 'commented');
    assert.equal(downgraded.verdict, 'comment');
    await s.reviews.settle();
    assert.equal(s.github.merges.length, 0);

    // 4. Reviewer seat different model family -> 200 approved & auto-merged
    res = await call(
      url,
      acmeToken,
      {
        method: 'POST',
        body: { event: 'approve', body: 'independent ok', model: 'openai/gpt-5.4' },
      },
      'reviewer',
    );
    assert.equal(res.status, 200);
    const approved = await res.json();
    assert.equal(approved.status, 'approved');
    assert.equal(approved.verdict, 'approve');
    await s.reviews.settle();
    assert.equal(s.github.merges.length, 1);
  } finally {
    server.close();
  }
});

test('L203b edge cases: runner.coding-turn audit fallback, modelTier max, non-LLM edit task, and combined downgrade with non-routine paths', async () => {
  // 1. Audit-event fallback (`runner.coding-turn` chain) when task has no model and config has no codingModel.
  const fromAudit = await seedTenantRunnerAndReview({
    runnerId: 'run-audit-1',
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Build dashboard' },
  });
  await fromAudit.audit.append({
    slug: 'acme',
    event: 'runner.coding-turn',
    actor: 'runner:run-audit-1',
    subject: 'run-audit-1',
    data: { chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol'] },
  });
  const auditDowngraded = await fromAudit.reviews.decide(
    fromAudit.review.id,
    { event: 'approve', body: 'lgtm', model: 'xai/grok-4' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(auditDowngraded.status, 'commented');
  assert.equal(fromAudit.github.merges.length, 0);

  // 2. modelTier: max covers openai and anthropic; google/gemini still approves.
  const maxTier = await seedTenantRunnerAndReview({
    runnerId: 'run-max-1',
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Complex dashboard', modelTier: 'max' },
  });
  const maxSame = await maxTier.reviews.decide(
    maxTier.review.id,
    { event: 'approve', body: 'lgtm', model: 'anthropic/claude-opus-4-6' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(maxSame.status, 'commented');
  const maxDiff = await maxTier.reviews.decide(
    maxTier.review.id,
    { event: 'approve', body: 'verified on gemini', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(maxDiff.status, 'approved');

  // 3. Non-LLM edit task does not falsely trigger same-model-family even when codingModel is configured.
  const editRun = await seedTenantRunnerAndReview({
    runnerId: 'run-edit-1',
    requester: 'tenant:acme/builder',
    task: { kind: 'edit', ops: [{ op: 'write', path: 'dashboards/overview.json', content: '{}' }] },
    reviewConfig: { codingModel: 'anthropic/claude-sonnet-4' },
  });
  const editApproved = await editRun.reviews.decide(
    editRun.review.id,
    { event: 'approve', body: 'edit ok', model: 'anthropic/claude-opus-4-6' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(editApproved.status, 'approved');

  // 4. Combined same-model-family + non-routine path records both findings and never merges.
  const combined = await seedTenantRunnerAndReview({
    runnerId: 'run-comb-1',
    requester: 'tenant:acme/builder',
    task: { kind: 'llm', brief: 'Change workflow', model: 'openai/gpt-5.4' },
    files: ['.github/workflows/publish.yml'],
  });
  const combOut = await combined.reviews.decide(
    combined.review.id,
    { event: 'approve', body: 'trying approve', model: 'o3-mini' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  await combined.reviews.settle();
  assert.equal(combOut.status, 'commented');
  assert.equal(combined.github.merges.length, 0);
  assert.match(combined.github.reviews[0].body, /matches the coder model family/i);
  assert.match(combined.github.reviews[0].body, /outside the tenant routine paths/i);
  const posted = combined.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.sameModelFamily, true);
  assert.equal(posted.data.downgradedReason, 'same_model_family');
});

test('issue #2419: parseTenantPolicies and tenantWikiReviewers parse valid wikiReviewer and reject invalid shapes', () => {
  const policies = parseTenantPolicies({
    acme: [
      {
        repo: 'example-org/acme-content',
        paths: ['wiki/**', 'dashboards/**'],
        ops: ['write'],
        wikiReviewer: 'product-lead',
      },
      {
        repo: 'example-org/acme-site',
        paths: ['content/**'],
        ops: ['write'],
      },
    ],
    beta: 'example-org/beta-content',
  });
  const map = tenantWikiReviewers(policies);
  assert.equal(map.get('acme example-org/acme-content'), 'product-lead');
  assert.equal(map.has('acme example-org/acme-site'), false);
  assert.equal(map.has('beta example-org/beta-content'), false);

  // Invalid persona id fails closed at parse time.
  assert.throws(
    () =>
      parseTenantPolicies({
        acme: [
          { repo: 'example-org/acme-content', paths: ['wiki/**'], wikiReviewer: 'Bad Persona!' },
        ],
      }),
    /wikiReviewer/,
  );
  assert.throws(
    () =>
      parseTenantPolicies({
        acme: [{ repo: 'example-org/acme-content', paths: ['wiki/**'], wikiReviewer: '' }],
      }),
    /wikiReviewer/,
  );
  assert.throws(
    () =>
      parseTenantPolicies({
        acme: [{ repo: 'example-org/acme-content', paths: ['wiki/**'], wikiReviewer: 123 }],
      }),
    /wikiReviewer/,
  );
  // Setting wikiReviewer on a repo whose paths do not allow wiki/** fails closed.
  assert.throws(
    () =>
      parseTenantPolicies({
        acme: [
          {
            repo: 'example-org/acme-site',
            paths: ['content/**'],
            wikiReviewer: 'product-lead',
          },
        ],
      }),
    /wikiReviewer/,
  );
});

test('issue #2419: configured wikiReviewer approves wiki-only PRs on wiki repo while enforcing independence and strict scoping', async () => {
  const policies = parseTenantPolicies({
    acme: [
      {
        repo: 'example-org/acme-content',
        paths: ['wiki/**', 'dashboards/**'],
        ops: ['write'],
        wikiReviewer: 'product-lead',
      },
      {
        repo: 'example-org/acme-site',
        paths: ['content/**'],
        ops: ['write'],
      },
    ],
    beta: 'example-org/beta-content',
  });
  const wikiReviewers = tenantWikiReviewers(policies);

  // (a) Configured wikiReviewer approves wiki-only PR on the tenant's wiki repo and auto-merges.
  const wikiOk = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    task: { kind: 'llm', brief: 'Daily wiki upkeep', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/customers.md', 'wiki/what-changed.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  const approved = await wikiOk.reviews.decide(
    wikiOk.review.id,
    { event: 'approve', body: 'wiki/** only; sources verified', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
  );
  await wikiOk.reviews.settle();
  assert.equal(approved.status, 'approved');
  assert.equal(approved.verdict, 'approve');
  assert.equal(wikiOk.github.merges.length, 1);
  const posted = wikiOk.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.independence.seat, 'product-lead');
  assert.equal(posted.data.independence.wikiScoped, true);

  // (a2) Configured wikiReviewer STILL cannot self-approve if it dispatched the runner (L202).
  const selfDispatched = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/product-lead',
    task: { kind: 'llm', brief: 'Self wiki update', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/customers.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  await assert.rejects(
    () =>
      selfDispatched.reviews.decide(
        selfDispatched.review.id,
        { event: 'approve', body: 'self ok', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
  );
  assert.equal(selfDispatched.github.merges.length, 0);

  // (a3) Configured wikiReviewer STILL faces L203b same-model-family downgrade (never auto-merges).
  const sameFamily = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    task: { kind: 'llm', brief: 'Wiki update', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/customers.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  const downgraded = await sameFamily.reviews.decide(
    sameFamily.review.id,
    { event: 'approve', body: 'same family', model: 'anthropic/claude-opus-4-6' },
    { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
  );
  await sameFamily.reviews.settle();
  assert.equal(downgraded.status, 'commented');
  assert.equal(downgraded.verdict, 'comment');
  assert.equal(sameFamily.github.merges.length, 0);

  // (b) Unconfigured / non-wiki-reviewer persona STILL fails closed with 403 on the wiki repo.
  const wrongPersona = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    files: ['wiki/customers.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  await assert.rejects(
    () =>
      wrongPersona.reviews.decide(
        wrongPersona.review.id,
        { event: 'approve', body: 'unauthorized persona', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'marketing' },
      ),
    (err) => err.status === 403 && /reviewer/i.test(err.message),
  );
  assert.equal(wrongPersona.github.merges.length, 0);

  // (c1) Configured wikiReviewer STILL fails closed with 403 on non-wiki repos of the same tenant.
  const otherRepo = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-site',
    requester: 'tenant:acme/builder',
    files: ['wiki/customers.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  await assert.rejects(
    () =>
      otherRepo.reviews.decide(
        otherRepo.review.id,
        { event: 'approve', body: 'wrong repo', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /reviewer/i.test(err.message),
  );
  assert.equal(otherRepo.github.merges.length, 0);

  // (c2) Configured wikiReviewer STILL fails closed with 403 on another tenant's wiki repo.
  const otherTenant = await seedTenantRunnerAndReview({
    slug: 'beta',
    repo: 'example-org/beta-content',
    requester: 'tenant:beta/main',
    files: ['wiki/customers.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  await assert.rejects(
    () =>
      otherTenant.reviews.decide(
        otherTenant.review.id,
        { event: 'approve', body: 'wrong tenant', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'beta', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /reviewer/i.test(err.message),
  );

  // (c3) Configured wikiReviewer STILL fails closed with 403 on non-wiki or mixed paths in the SAME wiki repo.
  const mixedPaths = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    files: ['wiki/customers.md', 'dashboards/overview.json'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  await assert.rejects(
    () =>
      mixedPaths.reviews.decide(
        mixedPaths.review.id,
        { event: 'approve', body: 'mixed paths', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /wiki/i.test(err.message),
  );
  assert.equal(mixedPaths.github.merges.length, 0);

  // (c4) Path traversal segments fail closed with 403.
  const traversal = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    files: ['wiki/../site/index.html'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  await assert.rejects(
    () =>
      traversal.reviews.decide(
        traversal.review.id,
        { event: 'approve', body: 'traversal', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /wiki/i.test(err.message),
  );

  // (c5) If GitHub PR file lookup fails, configured wikiReviewer fails closed with 403.
  const unverified = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    files: ['wiki/customers.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  unverified.github.pullRequestFiles = async () => {
    throw new Error('github 502');
  };
  await assert.rejects(
    () =>
      unverified.reviews.decide(
        unverified.review.id,
        { event: 'approve', body: 'files lookup failed', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /wiki/i.test(err.message),
  );

  // (d) Default behavior when wikiReviewer is unset: only default `reviewer` seat approves;
  // standard `reviewer` still approves both wiki and non-wiki PRs.
  const defaultWiki = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    task: { kind: 'llm', brief: 'Wiki update', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/customers.md'],
  });
  await assert.rejects(
    () =>
      defaultWiki.reviews.decide(
        defaultWiki.review.id,
        { event: 'approve', body: 'unconfigured', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /reviewer/i.test(err.message),
  );
  const defaultApproved = await defaultWiki.reviews.decide(
    defaultWiki.review.id,
    { event: 'approve', body: 'default reviewer ok', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  assert.equal(defaultApproved.status, 'approved');
});

test('issue #2419: HTTP POST /api/tenants/:slug/reviews/:id/decision enforces wikiReviewer repo and path scoping end-to-end', async () => {
  const policies = parseTenantPolicies({
    acme: [
      {
        repo: 'example-org/acme-content',
        paths: ['wiki/**', 'dashboards/**'],
        ops: ['write'],
        wikiReviewer: 'product-lead',
      },
      {
        repo: 'example-org/acme-site',
        paths: ['content/**'],
        ops: ['write'],
      },
    ],
  });
  const wikiReviewers = tenantWikiReviewers(policies);

  const pool = new MemPool();
  const audit = new FakeAudit();
  const filesByPr = new Map([
    ['example-org/acme-content#10', ['wiki/customers.md']],
    ['example-org/acme-content#11', ['dashboards/overview.json']],
    ['example-org/acme-site#12', ['wiki/customers.md']],
  ]);
  const github = new ContentGitHub();
  github.pullRequestFiles = async (repo, number) => filesByPr.get(`${repo}#${number}`) || [];

  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantPaths: ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
      tenantAutoMerge: TENANT_MERGE,
      tenantWikiReviewers: wikiReviewers,
      mergePollSeconds: 0,
    },
  });

  async function seedPr(runnerId, repo, number, requester = 'tenant:acme/main') {
    await pool.query(
      `INSERT INTO runners (id, slug, requester, repo, base, branch, title, task, reason, status, result) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        runnerId,
        'acme',
        requester,
        repo,
        'main',
        `card/${number}`,
        `pr ${number}`,
        JSON.stringify({ kind: 'llm', brief: 'update', model: 'anthropic/claude-sonnet-4' }),
        'wiki reviewer http test',
        'succeeded',
        null,
      ],
    );
    return reviews.requestForRunner({
      id: runnerId,
      slug: 'acme',
      repo,
      pr: { url: `https://github.com/${repo}/pull/${number}`, number, sha: HEAD },
    });
  }

  const wikiPr = await seedPr('run-http-10', 'example-org/acme-content', 10);
  const nonWikiPathPr = await seedPr('run-http-11', 'example-org/acme-content', 11);
  const nonWikiRepoPr = await seedPr('run-http-12', 'example-org/acme-site', 12);

  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const tokens = new Tokens({
    pool,
    audit,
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
    audit,
    breakglass: {},
    reviews,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: (h) => tokens.lookup(h),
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
    const acmeToken = (
      await (
        await call('/api/tenants/acme/tokens', HUB, {
          method: 'POST',
          body: { return: true, storeInSecretManager: false },
        })
      ).json()
    ).token;

    // 1. Unconfigured persona fails closed with 403 on wiki PR.
    let res = await call(
      `/api/tenants/acme/reviews/${wikiPr.id}/decision`,
      acmeToken,
      { method: 'POST', body: { event: 'approve', body: 'no', model: 'google/gemini-2.5-pro' } },
      'marketing',
    );
    assert.equal(res.status, 403);

    // 2. Configured wikiReviewer fails closed with 403 on non-wiki paths in the wiki repo.
    res = await call(
      `/api/tenants/acme/reviews/${nonWikiPathPr.id}/decision`,
      acmeToken,
      { method: 'POST', body: { event: 'approve', body: 'no', model: 'google/gemini-2.5-pro' } },
      'product-lead',
    );
    assert.equal(res.status, 403);

    // 3. Configured wikiReviewer fails closed with 403 on a non-wiki repo.
    res = await call(
      `/api/tenants/acme/reviews/${nonWikiRepoPr.id}/decision`,
      acmeToken,
      { method: 'POST', body: { event: 'approve', body: 'no', model: 'google/gemini-2.5-pro' } },
      'product-lead',
    );
    assert.equal(res.status, 403);

    // 4. Configured wikiReviewer approves wiki-only PR on wiki repo and auto-merges.
    res = await call(
      `/api/tenants/acme/reviews/${wikiPr.id}/decision`,
      acmeToken,
      { method: 'POST', body: { event: 'approve', body: 'ok', model: 'google/gemini-2.5-pro' } },
      'product-lead',
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'approved');
    assert.equal(body.reviewer, 'tenant:acme/product-lead');
    await reviews.settle();
    assert.equal(github.merges.length, 1);
  } finally {
    server.close();
  }
});

test('issue #2419 review fixes: renamed non-wiki -> wiki/** fails closed, 3000-file truncation/malformed pages fail closed, and string tenantReviewerModels shorthand does not bypass L203b for wikiReviewer', async () => {
  const policies = parseTenantPolicies({
    acme: [
      {
        repo: 'example-org/acme-content',
        paths: ['wiki/**', 'dashboards/**'],
        ops: ['write'],
        wikiReviewer: 'product-lead',
      },
    ],
  });
  const wikiReviewers = tenantWikiReviewers(policies);

  // 1a. GitHubClient.pullRequestFilesStrict includes previous_filename so `git mv site/index.html wiki/moved.md` fails closed with 403.
  const renameClient = Object.create(GitHubClient.prototype);
  renameClient.api = async (_method, path) => {
    if (path.includes('page=1')) {
      return [
        {
          status: 'renamed',
          filename: 'wiki/moved.md',
          previous_filename: 'site/index.html',
        },
      ];
    }
    return [];
  };
  const renamePaths = await renameClient.pullRequestFilesStrict('example-org/acme-content', 50);
  assert.deepEqual(renamePaths, ['wiki/moved.md', 'site/index.html']);

  const renamedPr = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    task: { kind: 'llm', brief: 'Move page', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/moved.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  renamedPr.github.pullRequestFilesStrict = (repo, number) =>
    renameClient.pullRequestFilesStrict(repo, number);
  await assert.rejects(
    () =>
      renamedPr.reviews.decide(
        renamedPr.review.id,
        { event: 'approve', body: 'looks wiki', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /site\/index\.html/.test(err.message),
  );
  assert.equal(renamedPr.github.merges.length, 0);
  const renameRefusal = renamedPr.audit.events.find((e) => e.event === 'review.decision-refused');
  assert.equal(renameRefusal?.data?.reason, 'wiki-reviewer-non-wiki-paths');

  // 1b. GitHubClient.pullRequestFilesStrict fails closed (null -> 403 wiki-reviewer-files-unverified) at 3,000-file truncation cap.
  const truncatedClient = Object.create(GitHubClient.prototype);
  truncatedClient.api = async () =>
    Array.from({ length: 100 }, (_, i) => ({ filename: `wiki/page-${i}.md` }));
  assert.equal(
    await truncatedClient.pullRequestFilesStrict('example-org/acme-content', 51),
    null,
    'page 30 with 100 entries must fail closed as truncated',
  );

  const truncatedPr = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    files: ['wiki/page-0.md'],
    reviewConfig: { tenantWikiReviewers: wikiReviewers },
  });
  truncatedPr.github.pullRequestFilesStrict = (repo, number) =>
    truncatedClient.pullRequestFilesStrict(repo, number);
  await assert.rejects(
    () =>
      truncatedPr.reviews.decide(
        truncatedPr.review.id,
        { event: 'approve', body: 'huge pr', model: 'google/gemini-2.5-pro' },
        { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
      ),
    (err) => err.status === 403 && /could not be verified/i.test(err.message),
  );
  const truncRefusal = truncatedPr.audit.events.find((e) => e.event === 'review.decision-refused');
  assert.equal(truncRefusal?.data?.reason, 'wiki-reviewer-files-unverified');

  // 1c. Non-array page or malformed entry without string filename also fails closed.
  const nonArrayClient = Object.create(GitHubClient.prototype);
  nonArrayClient.api = async (_m, path) =>
    path.includes('page=1')
      ? Array.from({ length: 100 }, (_, i) => ({ filename: `wiki/p-${i}.md` }))
      : { message: 'unexpected object' };
  assert.equal(await nonArrayClient.pullRequestFilesStrict('example-org/acme-content', 52), null);

  const malformedItemClient = Object.create(GitHubClient.prototype);
  malformedItemClient.api = async () => [{ filename: 'wiki/ok.md' }, { status: 'modified' }];
  assert.equal(
    await malformedItemClient.pullRequestFilesStrict('example-org/acme-content', 53),
    null,
  );

  // 2. String shorthand in tenantReviewerModels (`{ acme: 'google/gemini-2.5-pro' }`) belongs to the
  // dedicated reviewer seat only and must NOT override callerModel for a wikiScoped persona.
  const shorthandPr = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    task: { kind: 'llm', brief: 'Wiki update', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/customers.md'],
    reviewConfig: {
      tenantWikiReviewers: wikiReviewers,
      tenantReviewerModels: { acme: 'google/gemini-2.5-pro' },
    },
  });
  const downgraded = await shorthandPr.reviews.decide(
    shorthandPr.review.id,
    { event: 'approve', body: 'wiki ok', model: 'anthropic/claude-opus-4-6' },
    { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
  );
  await shorthandPr.reviews.settle();
  assert.equal(downgraded.status, 'commented', 'same-family wikiReviewer must downgrade');
  assert.equal(downgraded.verdict, 'comment');
  assert.equal(shorthandPr.github.merges.length, 0);
  const postedDowngraded = shorthandPr.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(postedDowngraded.data.sameModelFamily, true);
  assert.equal(postedDowngraded.data.independence.modelSource, 'caller-reported');
  assert.equal(postedDowngraded.data.independence.bestEffort, true);
  assert.equal(postedDowngraded.data.independence.wikiScoped, true);

  // Explicit per-persona map entry in tenantReviewerModels IS honored for wikiReviewer.
  const explicitMapPr = await seedTenantRunnerAndReview({
    slug: 'acme',
    repo: 'example-org/acme-content',
    requester: 'tenant:acme/main',
    task: { kind: 'llm', brief: 'Wiki update', model: 'anthropic/claude-sonnet-4' },
    files: ['wiki/customers.md'],
    reviewConfig: {
      tenantWikiReviewers: wikiReviewers,
      tenantReviewerModels: {
        acme: { reviewer: 'google/gemini-2.5-pro', 'product-lead': 'google/gemini-2.5-pro' },
      },
    },
  });
  const approvedExplicit = await explicitMapPr.reviews.decide(
    explicitMapPr.review.id,
    { event: 'approve', body: 'wiki ok', model: 'anthropic/claude-opus-4-6' },
    { kind: 'tenant', slug: 'acme', persona: 'product-lead' },
  );
  await explicitMapPr.reviews.settle();
  assert.equal(approvedExplicit.status, 'approved');
  assert.equal(explicitMapPr.github.merges.length, 1);
  const postedExplicit = explicitMapPr.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(postedExplicit.data.independence.modelSource, 'gateway-config');
  assert.equal(postedExplicit.data.independence.bestEffort, false);
});
