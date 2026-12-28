// SF-P3 Independent Review Resolved-Model-Family & Dispatcher-vs-Author Merge Lock.
// Repro + regression tests for:
// - Gap 1: Resolved actual model family after spoke/role inheritance or failover,
//   fail-closed blocking of `unknown` or matching model families (403/409), and
//   invalidation of prior review evidence on PR `head_sha` changes.
// - Gap 2 (#2411): Dispatcher (e.g. `engineering`) blocked from self-approving or
//   merging a PR authored by a separate runner / `coding-agent`.
// - Adversarial review fixes (Findings 1-5):
//   1. Runner self-reported result.model/models cannot shadow control-plane evidence.
//   2. Legacy/modelless hub approval rows (`model: ''`) stay backward-compatible while
//      explicit unknown model strings fail closed (409).
//   3. Human PRs under REVIEW_ALL_PR_SOURCES=true do not invent coder families or set
//      coderIsLlm=true.
//   4. Strict slug-scoped dispatcher identity matching (no `slug === 'hub'` cross-tenant
//      wildcard or bare-persona over-match) and consistent human/hub-token exemption
//      across Reviews.decide, Repos.submitReview, Repos.spokeSubmitReview, Repos.merge,
//      and assertCanMerge.
//   5. Bounded LIMIT queries on runners, no N+1 in recordedApprovals, and safe JSON.parse
//      so one malformed `runners.pr` row never bricks merges/reviews in the repo.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { GatewayCodingTurn, publicCodingTurn } from '../src/coding-turn.js';
import { independentMergeGap } from '../src/independent-review.js';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import {
  assertCanMerge,
  isDispatcherLockExempt,
  matchesDispatcherIdentity,
  parseActorIdentity,
} from '../src/repomerge.js';
import { Repos } from '../src/repos.js';
import { Reviews } from '../src/reviews.js';
import { Runners, validateRunnerResultInput } from '../src/runners.js';
import {
  evaluateIndependentReviewModel,
  resolveCoderModels,
} from '../src/tenant-review-independence.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const REPO = 'example-org/example-repo';
const CONTENT_REPO = 'example-org/acme-content';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REVIEWER_LOGIN = 'axle-reviewer[bot]';
const RUNNER_BOT = 'coding-agent[bot]';
const AUDIT_LINE = { audit: 'Hub agent (Engineering) for Casey', for: 'Casey' };

const POLICY_OBJ = {
  defaults: { unlisted: 'b' },
  hubAgent: { mergeWhenGreen: ['green', 'a', 'b'] },
  repos: {
    [REPO]: {
      a: ['docs/**'],
      b: ['src/**'],
      core: ['services/control-api/src/auth.js'],
    },
  },
};

function successChecks() {
  return {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['ci', 'axle/independent-review'],
    outcomes: [
      { name: 'ci', kind: 'check', state: 'success' },
      { name: 'axle/independent-review', kind: 'status', state: 'success' },
    ],
  };
}

class VerificationGitHub extends FakeGitHubApp {
  constructor({
    files = ['docs/guide.md'],
    prAuthor = RUNNER_BOT,
    headSha = SHA_A,
    headRef = 'card/42-fix',
    prReviews = [],
  } = {}) {
    super({
      files,
      diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
      slug: 'coding-agent',
      prAuthor,
    });
    this.headSha = headSha;
    this.headRef = headRef;
    this.prReviews = prReviews;
    this.merges = [];
    this.checksBySha = new Map([[headSha, successChecks()]]);
  }

  async pullRequest(repo, number) {
    return {
      number: Number(number),
      title: `PR ${number}`,
      body: 'Summary',
      author: this.prAuthor,
      state: 'open',
      merged: false,
      draft: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: this.headSha,
      headRef: this.headRef,
      baseRef: 'main',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }

  async pullRequestState(repo, number) {
    return {
      state: 'open',
      merged: false,
      mergedAt: null,
      mergeCommit: null,
      author: this.prAuthor,
      repo,
      number: Number(number),
    };
  }

  async commitChecks(_repo, sha) {
    return (
      this.checksBySha.get(sha) || {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['ci'],
        outcomes: [{ name: 'ci', kind: 'check', state: 'success' }],
      }
    );
  }

  async listPullRequestReviews() {
    return this.prReviews;
  }

  async requiredStatusContexts() {
    return ['ci'];
  }

  async mergePullRequest(repo, number, opts) {
    this.merges.push({ repo, number, ...opts });
    return { sha: opts.sha, merged: true };
  }
}

async function seedRunner(
  pool,
  {
    id = 'runner-1',
    slug = 'hub',
    requester = 'hub-agent:engineering',
    repo = REPO,
    branch = 'card/42-fix',
    prNumber = 42,
    prRaw = undefined,
    task = { kind: 'llm', brief: 'Implement fix', modelTier: 'coding' },
    result = null,
    status = 'succeeded',
    review = true,
  } = {},
) {
  const prValue =
    prRaw !== undefined
      ? prRaw
      : JSON.stringify({ url: `https://github.com/${repo}/pull/${prNumber}`, number: prNumber });
  await pool.query(
    `INSERT INTO runners (id, slug, requester, repo, base, branch, title, task, reason, review, status, pr, result)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      slug,
      requester,
      repo,
      'main',
      branch,
      'Implement fix',
      JSON.stringify(task),
      'test dispatch',
      review,
      status,
      prValue,
      result ? JSON.stringify(result) : null,
    ],
  );
}

test('Gap 1a: spoke/role inheritance overrides static uninherited card defaults for both coder and reviewer', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['dashboards/overview.json'],
    headSha: SHA_A,
  });
  github.getFile = async () => ({
    text: JSON.stringify({
      schema: 'pulse.dashboard.v2',
      id: 'overview',
      section: 'ops',
      title: 'Overview',
      visibility: 'shared',
      blocks: [{ id: 'intro', type: 'text', markdown: 'Overview.' }],
    }),
  });

  const modelAuth = {
    async read(slug) {
      if (slug !== 'acme') return null;
      return {
        slug: 'acme',
        failoverOrder: ['openai', 'xai'],
        seats: [
          { agentId: 'reviewer', policy: 'subscription', model: 'openai/gpt-5.6-sol' },
          { agentId: 'engineering', policy: 'coding', model: 'openai/gpt-5.6-sol' },
        ],
        agents: [
          {
            agentId: 'reviewer',
            chain: ['openai/gpt-5.6-sol', 'litellm/default'],
            providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-sol' }],
          },
          {
            agentId: 'coding',
            chain: ['openai/gpt-5.6-sol', 'litellm/default'],
            providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-sol' }],
          },
        ],
      };
    },
  };

  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantPaths: ['dashboards/**'],
      tenantAutoMerge: { paths: ['dashboards/**'], method: 'squash', waitSeconds: 0 },
      mergePollSeconds: 0,
      modelAuth,
    },
  });

  await seedRunner(pool, {
    id: 'run-inherit-1',
    slug: 'acme',
    requester: 'tenant:acme/builder',
    repo: CONTENT_REPO,
    prNumber: 42,
    task: { kind: 'llm', brief: 'Build dashboard', modelTier: 'coding' },
  });

  const review = await reviews.requestForRunner({
    id: 'run-inherit-1',
    slug: 'acme',
    repo: CONTENT_REPO,
    pr: { url: `https://github.com/${CONTENT_REPO}/pull/42`, number: 42, sha: SHA_A },
  });

  const decided = await reviews.decide(
    review.id,
    { event: 'approve', body: 'Looks good', model: 'google/gemini-2.5-pro' },
    { kind: 'tenant', slug: 'acme', persona: 'reviewer' },
  );
  await reviews.settle();

  assert.equal(
    decided.status,
    'commented',
    'inherited same model family (openai) must downgrade/block despite uninherited defaults',
  );
  assert.equal(decided.verdict, 'comment');
  assert.equal(decided.model, 'openai/gpt-5.6-sol');
  assert.equal(github.merges.length, 0);
});

test('Gap 1b: runtime failover model in codingTurn & runner result overrides static card default model', async () => {
  const failoverCompletion = publicCodingTurn({
    model: 'openai/gpt-5.6-sol',
    choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  });
  assert.equal(failoverCompletion.model, 'openai/gpt-5.6-sol');

  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({ files: ['docs/guide.md'], headSha: SHA_A });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: 'g'.repeat(32),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'openai/gpt-5.6-sol',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
    }),
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github,
    reviews,
    codingGateway: gateway,
    config: {
      hubSlug: 'hub',
      allowedRepos: [REPO],
      bootstrapTtlSeconds: 600,
    },
  });

  await seedRunner(pool, {
    id: 'run-failover-1',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    prNumber: 42,
    status: 'running',
    task: { kind: 'llm', brief: 'Update docs', model: 'xai/grok-4.7', runId: 'runid-failover-1' },
  });

  await runners.codingTurn(
    'run-failover-1',
    { messages: [{ role: 'user', content: 'update docs' }] },
    { kind: 'runner', runnerId: 'run-failover-1', slug: 'hub' },
  );

  const turnEvent = audit.events.find((e) => e.event === 'runner.coding-turn');
  assert.equal(turnEvent.data.model, 'openai/gpt-5.6-sol');

  await runners.complete(
    'run-failover-1',
    validateRunnerResultInput({
      status: 'succeeded',
      model: 'openai/gpt-5.6-sol',
      pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
    }),
    { kind: 'runner', runnerId: 'run-failover-1', slug: 'hub' },
  );
  await reviews.settle();

  const [review] = await reviews.list({ slug: 'hub' });
  assert.ok(review, 'review row created');

  await assert.rejects(
    () =>
      reviews.decide(
        review.id,
        { event: 'approve', body: 'looks good', model: 'openai/gpt-5.4' },
        { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 403 && /model family/i.test(err.message),
  );

  const approved = await reviews.decide(
    review.id,
    { event: 'approve', body: 'independently verified', model: 'google/gemini-2.5-pro' },
    { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
  );
  assert.equal(approved.status, 'approved');
});

test('Finding 1: runner self-reported result.model cannot shadow control-plane coding-turn, llm-key-minted, or dispatch model', async () => {
  // 1a. Control-plane coding-turn ran on anthropic, runner tries to spoof deepseek in result.model.
  const spoofCodingTurn = resolveCoderModels({
    runner: {
      slug: 'hub',
      task: { kind: 'llm', brief: 'Fix bug', model: 'anthropic/claude-sonnet-4' },
      result: { model: 'deepseek/deepseek-r1', models: ['deepseek/deepseek-r1'] },
    },
    auditEvents: [
      {
        event: 'runner.coding-turn',
        data: { model: 'anthropic/claude-sonnet-4', chain: ['anthropic/claude-sonnet-4'] },
      },
    ],
  });
  assert.ok(
    spoofCodingTurn.families.includes('anthropic'),
    'control-plane coding-turn family must not be shadowed by self-reported result.model',
  );
  assert.ok(
    spoofCodingTurn.families.includes('deepseek'),
    'self-reported result.model may only be unioned additively',
  );

  // 1b. Control-plane llm-key-minted recorded anthropic, runner spoofs deepseek in result.model (no coding-turn).
  const spoofMinted = resolveCoderModels({
    runner: {
      slug: 'hub',
      task: { kind: 'llm', brief: 'Fix bug' },
      result: { model: 'deepseek/deepseek-r1' },
    },
    auditEvents: [
      {
        event: 'runner.llm-key-minted',
        data: { model: 'anthropic/claude-sonnet-4' },
      },
    ],
  });
  assert.ok(
    spoofMinted.families.includes('anthropic'),
    'control-plane llm-key-minted family must not be shadowed by self-reported result.model',
  );

  // 1c. Server-recorded dispatch model (task.model) recorded anthropic, runner spoofs deepseek in result.model.
  const spoofDispatch = resolveCoderModels({
    runner: {
      slug: 'hub',
      task: { kind: 'llm', brief: 'Fix bug', model: 'anthropic/claude-sonnet-4' },
      result: { model: 'deepseek/deepseek-r1' },
    },
    auditEvents: [],
  });
  assert.ok(
    spoofDispatch.families.includes('anthropic'),
    'server-recorded task.model family must not be shadowed by self-reported result.model',
  );

  // 1d. Unknown control-plane model cannot be cleared by self-reported result.model under SF-P3.
  const spoofUnknown = resolveCoderModels({
    runner: {
      slug: 'hub',
      task: { kind: 'llm', brief: 'Fix bug', model: 'opaque-custom-alias' },
      result: { model: 'deepseek/deepseek-r1' },
    },
    auditEvents: [],
  });
  assert.equal(
    spoofUnknown.coderControlPlaneUnknown,
    true,
    'self-reported result.model must not clear unknown control-plane coder family',
  );

  // 1e. End-to-end: Runners.complete with spoofed model still blocks same-family reviewer on Reviews.decide!
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({ files: ['docs/guide.md'], headSha: SHA_A });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });
  const gateway = new GatewayCodingTurn({
    url: 'http://gateway.hub.svc:3737',
    token: 'g'.repeat(32),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'anthropic/claude-sonnet-4',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
    }),
  });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github,
    reviews,
    codingGateway: gateway,
    config: { hubSlug: 'hub', allowedRepos: [REPO], bootstrapTtlSeconds: 600 },
  });
  await seedRunner(pool, {
    id: 'run-spoof-1',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    prNumber: 42,
    status: 'running',
    task: { kind: 'llm', brief: 'Update docs', model: 'anthropic/claude-sonnet-4' },
  });
  await runners.codingTurn(
    'run-spoof-1',
    { messages: [{ role: 'user', content: 'update docs' }] },
    { kind: 'runner', runnerId: 'run-spoof-1', slug: 'hub' },
  );
  // Runner lies in complete() claiming deepseek instead of anthropic.
  await runners.complete(
    'run-spoof-1',
    validateRunnerResultInput({
      status: 'succeeded',
      model: 'deepseek/deepseek-r1',
      models: ['deepseek/deepseek-r1'],
      pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
    }),
    { kind: 'runner', runnerId: 'run-spoof-1', slug: 'hub' },
  );
  await reviews.settle();
  const [rev] = await reviews.list({ slug: 'hub' });
  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        { event: 'approve', body: 'trying bypass', model: 'anthropic/claude-opus-4-6' },
        { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 403 && /model family/i.test(err.message),
    'anthropic reviewer must still be blocked despite spoofed result.model',
  );
});

test('Gap 1b (autoReview): LiteLLM failover to coder model family or unknown model blocks APPROVE under SF-P3', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({ files: ['src/app.js'], headSha: SHA_A });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      requireIndependentVerification: true,
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'xai/grok-4.7',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });

  await seedRunner(pool, {
    id: 'run-auto-failover',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    prNumber: 42,
    task: { kind: 'llm', brief: 'Edit src/app.js', model: 'xai/grok-4.7' },
  });

  const review = await reviews.requestForRunner({
    id: 'run-auto-failover',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
  });

  assert.equal(review.status, 'commented', 'matching failover model must not post APPROVE');
  assert.equal(review.verdict, 'comment');
  assert.equal(
    reviewerGithub.statuses.some((s) => s.state === 'success'),
    false,
    'must not mark axle/independent-review as success on same model family',
  );
});

test('Gap 1c & Finding 2: unknown/matching models fail closed (403/409), while legacy empty-string model rows preserve hub approvals', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    headSha: SHA_A,
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  await seedRunner(pool, {
    id: 'run-unknown-1',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    prNumber: 42,
    task: { kind: 'llm', brief: 'Update docs', model: 'anthropic/claude-sonnet-4' },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-unknown-1',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
  });

  for (const badModel of ['unknown', 'n/a', 'reviewer']) {
    await assert.rejects(
      () =>
        reviews.decide(
          rev.id,
          { event: 'approve', body: 'lgtm', model: badModel },
          { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
        ),
      (err) => err.status === 403 && /unknown/i.test(err.message),
      `expected 403 for unknown reviewer model ${badModel}`,
    );
  }

  // LLM runner with unresolvable/unknown coder model -> 403 even with valid reviewer model
  await seedRunner(pool, {
    id: 'run-unknown-coder',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    prNumber: 43,
    task: { kind: 'llm', brief: 'Update docs', model: 'opaque-custom-alias' },
  });
  const revUnknownCoder = await reviews.requestForRunner({
    id: 'run-unknown-coder',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/43`, number: 43, sha: SHA_A },
  });
  await assert.rejects(
    () =>
      reviews.decide(
        revUnknownCoder.id,
        { event: 'approve', body: 'lgtm', model: 'google/gemini-2.5-pro' },
        { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 403 && /unknown/i.test(err.message),
  );

  // Finding 2: Legacy/modelless hub approval row (`model: ''` from NOT NULL DEFAULT '' or whitespace)
  // MUST pass independentMergeGap / Repos.merge, while explicit unknown strings ('unknown', 'n/a') still fail closed!
  const legacyEmptyGap = independentMergeGap({
    checks: successChecks(),
    reviews: github.prReviews,
    sha: SHA_A,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER_LOGIN],
    humanLogins: ['casey'],
    callerKind: 'hub-agent',
    recordedApprovals: [
      { verdict: 'approve', status: 'approved', model: '', headSha: SHA_A, slug: 'hub' },
    ],
  });
  assert.equal(
    legacyEmptyGap.ok,
    true,
    'empty string legacy model row must stay backward-compatible',
  );

  const legacyWhitespaceGap = independentMergeGap({
    checks: successChecks(),
    reviews: github.prReviews,
    sha: SHA_A,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER_LOGIN],
    humanLogins: ['casey'],
    callerKind: 'hub-agent',
    recordedApprovals: [
      { verdict: 'approve', status: 'approved', model: '   ', headSha: SHA_A, slug: 'hub' },
    ],
  });
  assert.equal(
    legacyWhitespaceGap.ok,
    true,
    'whitespace-only legacy model row must stay backward-compatible',
  );

  const explicitUnknownGap = independentMergeGap({
    checks: successChecks(),
    reviews: github.prReviews,
    sha: SHA_A,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER_LOGIN],
    humanLogins: ['casey'],
    callerKind: 'hub-agent',
    recordedApprovals: [
      { verdict: 'approve', status: 'approved', model: 'unknown', headSha: SHA_A, slug: 'hub' },
    ],
  });
  assert.equal(explicitUnknownGap.ok, false, 'explicit unknown model string must fail closed');
  assert.match(explicitUnknownGap.reason, /unknown/i);

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });

  // Explicit 'unknown' stored in reviews.model -> 409
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', model = $2 WHERE id = $1`,
    [rev.id, 'unknown'],
  );
  await assert.rejects(
    () =>
      repos.merge({
        repo: 'example-repo',
        number: 42,
        actor: 'hub-agent:governance',
        audit: AUDIT_LINE,
        callerKind: 'hub-agent',
      }),
    (err) => err.status === 409 && /unknown/i.test(err.message),
  );

  // Stored approval matching coder family ('anthropic/claude-opus-4-6' vs 'anthropic/claude-sonnet-4') -> 409
  await pool.query(`UPDATE reviews SET model = $2 WHERE id = $1`, [
    rev.id,
    'anthropic/claude-opus-4-6',
  ]);
  await assert.rejects(
    () =>
      repos.merge({
        repo: 'example-repo',
        number: 42,
        actor: 'hub-agent:governance',
        audit: AUDIT_LINE,
        callerKind: 'hub-agent',
      }),
    (err) => err.status === 409 && /model family/i.test(err.message),
  );

  // Legacy empty string `''` stored in Postgres `reviews.model NOT NULL DEFAULT ''` -> merge succeeds!
  await pool.query(`UPDATE reviews SET model = $2 WHERE id = $1`, [rev.id, '']);
  const legacyMerged = await repos.merge({
    repo: 'example-repo',
    number: 42,
    actor: 'hub-agent:governance',
    audit: AUDIT_LINE,
    callerKind: 'hub-agent',
  });
  assert.equal(
    legacyMerged.merged,
    true,
    'legacy hub approval row with model="" must merge cleanly',
  );
});

test('Finding 3: human PRs under REVIEW_ALL_PR_SOURCES=true do not invent coder families or set coderIsLlm=true', async () => {
  // Unit check: resolveCoderModels with no runner/task must NOT read config.codingModel or modelAuthState.
  const humanCoder = resolveCoderModels({
    runner: null,
    auditEvents: [],
    config: { codingModel: 'anthropic/claude-sonnet-4', codingModels: ['openai/gpt-5.4'] },
    modelAuthState: {
      slug: 'hub',
      seats: [{ agentId: 'coding', model: 'anthropic/claude-sonnet-4' }],
      agents: [{ agentId: 'coding', chain: ['anthropic/claude-sonnet-4'] }],
    },
  });
  assert.deepEqual(humanCoder.models, []);
  assert.deepEqual(humanCoder.families, []);
  assert.equal(humanCoder.coderIsLlm, false);
  assert.equal(humanCoder.isNonLlm, true);

  // End-to-end: human PR reviewed by an anthropic reviewer when config.codingModel is also anthropic
  // MUST succeed on decide, autoReview, and Repos.merge under REVIEW_ALL_PR_SOURCES=true!
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: 'alice-human',
    headSha: SHA_A,
    headRef: 'feature/human-change',
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      codingModel: 'anthropic/claude-sonnet-4',
      requireIndependentVerification: true,
      reviewAllSources: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  const rev = await reviews.requestManual({
    repo: REPO,
    prNumber: 77,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });

  const decided = await reviews.decide(
    rev.id,
    { event: 'approve', body: 'human PR looks great', model: 'anthropic/claude-opus-4-6' },
    { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
  );
  assert.equal(
    decided.status,
    'approved',
    'human PR must not falsely collide with default config.codingModel',
  );

  const recorded = await reviews.recordedApprovals(REPO, 77);
  assert.equal(recorded[0].coderIsLlm, false);
  assert.deepEqual(recorded[0].coderFamilies, []);

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
      reviewAllSources: true,
    },
  });
  const merged = await repos.merge({
    repo: 'example-repo',
    number: 77,
    actor: 'hub-agent:governance',
    audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true);

  // Also verify autoReview on a non-routine human PR with anthropic reviewer + anthropic codingModel succeeds.
  const autoPool = new MemPool();
  const autoGithub = new VerificationGitHub({
    files: ['src/app.js'],
    prAuthor: 'alice-human',
    headSha: SHA_A,
    headRef: 'feature/human-auto',
  });
  const autoReviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });
  const autoReviews = new Reviews({
    pool: autoPool,
    audit: new FakeAudit(),
    github: autoGithub,
    reviewerGithub: autoReviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      codingModel: 'anthropic/claude-sonnet-4',
      requireIndependentVerification: true,
      reviewAllSources: true,
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'anthropic/claude-opus-4-6',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });
  const autoRev = await autoReviews.requestManual({
    repo: REPO,
    prNumber: 78,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  assert.equal(autoRev.status, 'approved');
  assert.equal(autoRev.verdict, 'approve');
  assert.ok(autoReviewerGithub.statuses.some((s) => s.state === 'success'));
});

test('Gap 1d: PR head_sha change invalidates prior review evidence across requestManual, decide, autoReview, and merge', async () => {
  clearMergeClassesCache();
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    headSha: SHA_A,
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  await seedRunner(pool, {
    id: 'run-sha-1',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    prNumber: 42,
    task: { kind: 'llm', brief: 'Update docs', model: 'anthropic/claude-sonnet-4' },
  });

  const revA = await reviews.requestForRunner({
    id: 'run-sha-1',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
  });
  await reviews.decide(
    revA.id,
    { event: 'approve', body: 'ok on SHA_A', model: 'google/gemini-2.5-pro' },
    { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
  );

  github.headSha = SHA_B;
  github.checksBySha.set(SHA_B, successChecks());

  await assert.rejects(
    () =>
      reviews.decide(
        revA.id,
        { event: 'approve', body: 'trying stale approve', model: 'google/gemini-2.5-pro' },
        { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 409 && /head/i.test(err.message),
  );
  assert.ok(
    reviewerGithub.statuses.some((s) => s.sha === SHA_B && s.state === 'pending'),
    'head change resets axle/independent-review status on SHA_B to pending',
  );

  const revB = await reviews.requestManual({
    repo: REPO,
    prNumber: 42,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  assert.notEqual(revB.id, revA.id);
  assert.equal(revB.headSha, SHA_B);

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });
  await assert.rejects(
    () =>
      repos.merge({
        repo: 'example-repo',
        number: 42,
        actor: 'hub-agent:governance',
        audit: AUDIT_LINE,
        callerKind: 'hub-agent',
      }),
    (err) => err.status === 409,
  );
});

test('Finding 4: strict slug-scoped dispatcher identity (no cross-tenant hub wildcard) and consistent human/hub-token exemption across submitReview, decide, and merge', async () => {
  // 4a. Identity parsing & cross-tenant isolation
  assert.deepEqual(parseActorIdentity('hub'), {
    raw: 'hub',
    kind: 'hub',
    slug: 'hub',
    persona: null,
  });
  assert.equal(
    matchesDispatcherIdentity('hub-agent:engineering', ['mcp-github:hub/engineering']),
    true,
    'same hub slug + persona must match',
  );
  assert.equal(
    matchesDispatcherIdentity('tenant:acme/engineering', ['mcp-github:acme/engineering']),
    true,
    'same tenant slug + persona must match',
  );
  assert.equal(
    matchesDispatcherIdentity('hub-agent:engineering', ['tenant:acme/engineering']),
    false,
    'hub persona must NOT match tenant persona with same bare name',
  );
  assert.equal(
    matchesDispatcherIdentity('tenant:acme/engineering', ['hub-agent:engineering']),
    false,
    'tenant persona must NOT match hub persona with same bare name',
  );
  assert.equal(
    matchesDispatcherIdentity('tenant:acme/engineering', ['tenant:beta/engineering']),
    false,
    'cross-tenant personas must NOT collide',
  );
  assert.equal(
    matchesDispatcherIdentity('engineering', ['tenant:acme/engineering']),
    false,
    'bare persona string must NOT over-match tenant persona',
  );
  assert.equal(
    matchesDispatcherIdentity('hub', ['tenant:acme/hub']),
    false,
    'hub token must NOT match tenant persona named hub',
  );

  // 4b. Consistent exemption helper: human and hub token are exempt; hub-agent/tenant/assistant are enforced
  assert.equal(isDispatcherLockExempt('human'), true);
  assert.equal(isDispatcherLockExempt('hub'), true);
  assert.equal(isDispatcherLockExempt('hub-agent'), false);
  assert.equal(isDispatcherLockExempt('tenant'), false);
  assert.equal(isDispatcherLockExempt('assistant'), false);
  assert.equal(isDispatcherLockExempt(''), false);

  // 4c. Consistent enforcement across Reviews.decide, Repos.submitReview, Repos.merge, and assertCanMerge
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/feature.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github,
    reviews,
    config: { hubSlug: 'hub', allowedRepos: [REPO] },
  });

  // Runner dispatched by hub token (`requester: 'hub'`) AND by human operator (`human:casey@example.com via ui`)
  await seedRunner(pool, {
    id: 'run-hub-token-dispatch',
    slug: 'hub',
    requester: 'hub',
    repo: REPO,
    branch: 'card/42-fix',
    prNumber: 42,
    task: { kind: 'llm', brief: 'Hub token dispatch', model: 'anthropic/claude-sonnet-4' },
  });
  await seedRunner(pool, {
    id: 'run-human-dispatch',
    slug: 'hub',
    requester: 'human:casey@example.com via ui',
    repo: REPO,
    branch: 'card/42-fix',
    prNumber: 42,
    task: { kind: 'llm', brief: 'Human dispatch', model: 'anthropic/claude-sonnet-4' },
  });
  const rev = await reviews.requestForRunner({
    id: 'run-hub-token-dispatch',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
  });
  await reviews.decide(
    rev.id,
    { event: 'approve', body: 'independent ok', model: 'google/gemini-2.5-pro' },
    { kind: 'hub', persona: 'hub' },
  );

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    runnerDispatchers: (repo, number, headRef) => runners.dispatchersForPull(repo, number, headRef),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      mergeHumanLogins: ['casey'],
      requireIndependentVerification: true,
    },
  });

  // Human passing callerKind: 'human' is allowed to submitReview(APPROVE) even when human dispatched the runner
  const humanReview = await repos.submitReview({
    repo: 'example-repo',
    number: 42,
    event: 'APPROVE',
    body: 'looks good',
    actor: 'human:casey@example.com via ui',
    callerKind: 'human',
    audit: { audit: 'human', for: 'casey@example.com' },
  });
  assert.equal(humanReview.event, 'APPROVE');

  // Hub token (`callerKind: 'hub'`) is allowed to merge a PR it dispatched (consistent with Reviews.decide)
  const hubMerged = await repos.merge({
    repo: 'example-repo',
    number: 42,
    actor: 'hub',
    audit: { audit: 'hub', for: null },
    callerKind: 'hub',
  });
  assert.equal(hubMerged.merged, true);
});

test('Gap 2 (#2411): engineering dispatching a card for a separate runner is blocked (403) from self-approving or merging the resulting PR', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/feature.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github,
    reviews,
    config: {
      hubSlug: 'hub',
      allowedRepos: [REPO],
    },
  });

  await seedRunner(pool, {
    id: 'run-eng-dispatch',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/42-fix',
    prNumber: 42,
    task: { kind: 'llm', brief: 'Implement feature', model: 'anthropic/claude-sonnet-4' },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-eng-dispatch',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
  });

  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        { event: 'approve', body: 'self approve', model: 'google/gemini-2.5-pro' },
        { kind: 'hub-agent', persona: 'engineering', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
  );

  const approved = await reviews.decide(
    rev.id,
    { event: 'approve', body: 'independent ok', model: 'google/gemini-2.5-pro' },
    { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
  );
  assert.equal(approved.status, 'approved');

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    runnerDispatchers: (repo, number, headRef) => runners.dispatchersForPull(repo, number, headRef),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });

  await assert.rejects(
    () =>
      repos.submitReview({
        repo: 'example-repo',
        number: 42,
        event: 'APPROVE',
        body: 'lgtm',
        actor: 'hub-agent:engineering',
        callerKind: 'hub-agent',
        audit: AUDIT_LINE,
      }),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
  );

  for (const caller of ['hub-agent:engineering', 'mcp-github:hub/engineering']) {
    await assert.rejects(
      () =>
        repos.merge({
          repo: 'example-repo',
          number: 42,
          actor: caller,
          audit: AUDIT_LINE,
          callerKind: 'hub-agent',
        }),
      (err) => err.status === 403 && /dispatch/i.test(err.message),
      `expected 403 when ${caller} attempts to merge dispatched PR`,
    );
  }
  assert.equal(github.merges.length, 0, 'dispatcher merge attempts must not merge');

  assert.throws(
    () =>
      assertCanMerge({
        mergeClass: 'a',
        reviews: github.prReviews,
        checks: successChecks(),
        author: RUNNER_BOT,
        reviewerLogins: [REVIEWER_LOGIN],
        humanLogins: ['casey'],
        callerKind: 'hub-agent',
        actor: 'hub-agent:engineering',
        dispatchers: ['hub-agent:engineering'],
        hubAgentMergeClasses: ['a', 'b', 'green'],
      }),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
  );

  const merged = await repos.merge({
    repo: 'example-repo',
    number: 42,
    actor: 'hub-agent:governance',
    audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true);
  assert.equal(github.merges.length, 1);
});

test('Finding 5: bounded LIMIT queries on runners, no N+1 in recordedApprovals, and malformed runners.pr JSON never bricks merges', async () => {
  // 5a. schema.sql adds additive indexes on runners(repo, ...)
  const ddl = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(ddl, /CREATE INDEX IF NOT EXISTS runners_repo_created_idx/);

  // 5b. One malformed JSON `pr` row in `runners` must NOT cause dispatchersForPull or loadRunnerForReview to throw
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    headSha: SHA_A,
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-corrupt-pr',
    slug: 'hub',
    requester: 'hub-agent:other',
    repo: REPO,
    branch: 'card/99-corrupt',
    prRaw: '{not-valid-json',
    task: { kind: 'llm', brief: 'Corrupt row', model: 'xai/grok-4.7' },
  });
  await seedRunner(pool, {
    id: 'run-good-pr',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/42-fix',
    prNumber: 42,
    task: { kind: 'llm', brief: 'Good row', model: 'anthropic/claude-sonnet-4' },
  });

  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github,
    config: { hubSlug: 'hub', allowedRepos: [REPO] },
  });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  // dispatchersForPull must survive the corrupt row AND issue bounded LIMIT queries
  pool.log.length = 0;
  const dispatchers = await runners.dispatchersForPull(REPO, 42, 'card/42-fix');
  assert.deepEqual(dispatchers, ['hub-agent:engineering']);
  const runnerSelects = pool.log.filter((q) => /FROM runners/i.test(q));
  assert.ok(runnerSelects.length >= 1);
  for (const q of runnerSelects) {
    assert.match(q, /\bLIMIT\b/i, `runner query must carry explicit LIMIT: ${q}`);
  }

  // 5c. recordedApprovals with 5 historical hub approval rows (runner_id=NULL) must NOT N+1 query runners or model_auth_status
  for (let i = 0; i < 5; i++) {
    await pool.query(
      `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, verdict, model, head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        `rev-n1-${i}`,
        null,
        'hub',
        REPO,
        42,
        `https://github.com/${REPO}/pull/42`,
        true,
        'approved',
        'approve',
        'google/gemini-2.5-pro',
        i === 4 ? SHA_A : `c${String(i).repeat(39)}`,
      ],
    );
  }
  let modelAuthReads = 0;
  reviews.cfg.resolveModelAuth = async () => {
    modelAuthReads++;
    return null;
  };
  pool.log.length = 0;
  const recorded = await reviews.recordedApprovals(REPO, 42);
  assert.equal(recorded.length, 5);
  assert.deepEqual(recorded[0].coderFamilies, ['anthropic']);
  assert.equal(modelAuthReads, 1, 'modelAuth lookup must be cached per slug (no N+1)');
  const fallbackRunnerSelects = pool.log.filter((q) => /FROM runners/i.test(q));
  assert.ok(
    fallbackRunnerSelects.length <= 2,
    `recordedApprovals must not N+1 query runners (got ${fallbackRunnerSelects.length} queries)`,
  );
  for (const q of fallbackRunnerSelects) {
    assert.match(q, /\bLIMIT\b/i, `reviews runner lookup must carry explicit LIMIT: ${q}`);
  }

  // 5d. Merge succeeds despite the corrupt runners.pr row in the same repo!
  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    runnerDispatchers: (repo, number, headRef) => runners.dispatchersForPull(repo, number, headRef),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });
  const merged = await repos.merge({
    repo: 'example-repo',
    number: 42,
    actor: 'hub-agent:governance',
    audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true);
});

test('Gap 2 HTTP E2E (#2411): POST /api/repos/:repo/pulls/:number/merge and /reviews enforce dispatcher lock with callerKind', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github,
    reviews,
    config: { hubSlug: 'hub', allowedRepos: [REPO] },
  });
  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number) => reviews.recordedApprovals(repo, number),
    runnerDispatchers: (repo, number, headRef) => runners.dispatchersForPull(repo, number, headRef),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });

  await seedRunner(pool, {
    id: 'run-http-eng',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/42-fix',
    prNumber: 42,
    task: { kind: 'llm', brief: 'Update guide', model: 'anthropic/claude-sonnet-4' },
  });
  const rev = await reviews.requestForRunner({
    id: 'run-http-eng',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/42`, number: 42, sha: SHA_A },
  });
  await reviews.decide(
    rev.id,
    { event: 'approve', body: 'ok', model: 'google/gemini-2.5-pro' },
    { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
  );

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
  const MCP_GH = 'M'.repeat(48);
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens,
    audit,
    breakglass: {},
    reviews,
    runners,
    repos,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    mcpGithubToken: MCP_GH,
    lookupTenantToken: (h) => tokens.lookup(h),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. mcp-github acting as persona `engineering` cannot APPROVE via /reviews -> 403
    const engRevRes = await fetch(`${base}/api/repos/example-repo/pulls/42/reviews`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_GH}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'hub',
        'x-axle-persona': 'engineering',
        'x-axle-hub-agent-audit': 'Hub agent (Engineering) for Casey',
      },
      body: JSON.stringify({ event: 'APPROVE', body: 'lgtm' }),
    });
    assert.equal(engRevRes.status, 403);

    // 2. mcp-github acting as persona `engineering` (the dispatcher!) cannot merge -> 403
    const engRes = await fetch(`${base}/api/repos/example-repo/pulls/42/merge`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_GH}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'hub',
        'x-axle-persona': 'engineering',
        'x-axle-hub-agent-audit': 'Hub agent (Engineering) for Casey',
      },
      body: JSON.stringify({ sha: SHA_A }),
    });
    assert.equal(engRes.status, 403);
    assert.equal(github.merges.length, 0);

    // 3. mcp-github acting as persona `governance` (NOT the dispatcher) -> 200 merged
    const govRes = await fetch(`${base}/api/repos/example-repo/pulls/42/merge`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${MCP_GH}`,
        'content-type': 'application/json',
        'x-axle-tenant': 'hub',
        'x-axle-persona': 'governance',
        'x-axle-hub-agent-audit': 'Hub agent (Governance) for Casey',
      },
      body: JSON.stringify({ sha: SHA_A }),
    });
    assert.equal(govRes.status, 200);
    assert.equal(github.merges.length, 1);
  } finally {
    server.close();
  }
});

test('Review follow-up 1: multi-runner PR enforces dispatcher lock and unions coder model families across ALL runners on Reviews.decide, autoReview, and recordedApprovals', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/88-multi',
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  // Runner 1: dispatched by hub-agent:admin using anthropic
  await seedRunner(pool, {
    id: 'run-multi-1',
    slug: 'hub',
    requester: 'hub-agent:admin',
    repo: REPO,
    branch: 'card/88-multi',
    prNumber: 88,
    task: { kind: 'llm', brief: 'Initial implementation', model: 'anthropic/claude-sonnet-4' },
  });
  // Runner 2 (e.g. checkfix follow-up): dispatched by hub-agent:engineering using openai
  await seedRunner(pool, {
    id: 'run-multi-2',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/88-multi',
    prNumber: 88,
    task: { kind: 'llm', brief: 'Fix lint', model: 'openai/gpt-5.6-sol' },
  });

  // Review row is tied to runner 2 only (`runnerId: 'run-multi-2'`), but runner 1 also worked on PR #88.
  const rev = await reviews.requestForRunner({
    id: 'run-multi-2',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/88`, number: 88, sha: SHA_A },
  });

  // 1a. Earlier runner's dispatcher (`hub-agent:admin`) MUST still be blocked (403) from approving!
  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        {
          event: 'approve',
          body: 'self approve from runner-1 dispatcher',
          model: 'google/gemini-2.5-pro',
        },
        { kind: 'hub-agent', persona: 'admin', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
    'earlier runner dispatcher must be blocked from self-approving multi-runner PR',
  );

  // 1b. Earlier runner's coder family (`anthropic`) MUST still block an anthropic reviewer (403)!
  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        { event: 'approve', body: 'same family as runner-1', model: 'anthropic/claude-opus-4-6' },
        { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
      ),
    (err) => err.status === 403 && /model family/i.test(err.message),
    'earlier runner coder family (anthropic) must block anthropic reviewer',
  );

  // 1c. Independent non-dispatcher reviewer (`governance` using `google/gemini-2.5-pro`) succeeds!
  const approved = await reviews.decide(
    rev.id,
    { event: 'approve', body: 'independently verified', model: 'google/gemini-2.5-pro' },
    { kind: 'hub-agent', persona: 'governance', slug: 'hub', scopes: ['reviews:post'] },
  );
  assert.equal(approved.status, 'approved');

  // 1d. recordedApprovals unions BOTH runners' coder families (`anthropic` and `openai`)!
  const recorded = await reviews.recordedApprovals(REPO, 88, { headRef: 'card/88-multi' });
  assert.equal(recorded.length, 1);
  assert.ok(recorded[0].coderFamilies.includes('anthropic'), 'must include runner-1 family');
  assert.ok(recorded[0].coderFamilies.includes('openai'), 'must include runner-2 family');

  // 1e. autoReview on a multi-runner PR also sees runner-1's coder family (`anthropic`) and blocks APPROVE!
  const autoReviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      requireIndependentVerification: true,
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        model: 'anthropic/claude-opus-4-6',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });
  const autoRev = await autoReviews.requestForRunner({
    id: 'run-multi-2',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/88`, number: 88, sha: SHA_A },
  });
  assert.equal(
    autoRev.status,
    'commented',
    'autoReview must block approve when matching earlier runner family on multi-runner PR',
  );
});

test('Review follow-up 2: recordedApprovals forwards headRef so branch-matched runners with pr=null and runnerId=null are not missed on merge', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/91-branch-only',
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-18T00:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  // Runner has branch set, but pr is null (e.g. PR swept before complete() wrote pr.number)
  await seedRunner(pool, {
    id: 'run-branch-only',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/91-branch-only',
    prRaw: null,
    task: { kind: 'llm', brief: 'Branch-only runner', model: 'anthropic/claude-sonnet-4' },
  });

  // Review row has runner_id=NULL and approved with same family ('anthropic/claude-opus-4-6')
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, verdict, model, head_sha)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      'rev-branch-only',
      null,
      'hub',
      REPO,
      91,
      `https://github.com/${REPO}/pull/91`,
      true,
      'approved',
      'approve',
      'anthropic/claude-opus-4-6',
      SHA_A,
    ],
  );

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  const recorded = await reviews.recordedApprovals(REPO, 91, { headRef: 'card/91-branch-only' });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].coderIsLlm, true);
  assert.deepEqual(recorded[0].coderFamilies, ['anthropic']);

  // Repos.merge forwards pr.headRef to recordedApprovals -> refuses 409 for same model family!
  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number, opts) => reviews.recordedApprovals(repo, number, opts),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });
  await assert.rejects(
    () =>
      repos.merge({
        repo: 'example-repo',
        number: 91,
        actor: 'hub-agent:governance',
        audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
        callerKind: 'hub-agent',
      }),
    (err) => err.status === 409 && /model family/i.test(err.message),
    'Repos.merge must forward pr.headRef so branch-matched runner blocks same-family approval',
  );
});

test('Review follow-up 3: callerKind="assistant" stays locked on Reviews.decide even when principal.kind is "human"', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/92-assistant',
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-assistant-1',
    slug: 'hub',
    requester: 'human:assistant-bot@example.com via cli',
    repo: REPO,
    branch: 'card/92-assistant',
    prNumber: 92,
    task: { kind: 'llm', brief: 'Assistant dispatch', model: 'anthropic/claude-sonnet-4' },
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-assistant-1',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/92`, number: 92, sha: SHA_A },
  });

  // Unattended assistant account (`principal.kind: 'human'`, `callerKind: 'assistant'`) MUST be blocked (403)!
  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        { event: 'approve', body: 'assistant self approve', model: 'google/gemini-2.5-pro' },
        {
          kind: 'human',
          role: 'hub-admin',
          binding: 'hub',
          email: 'assistant-bot@example.com',
          client: 'cli',
        },
        { callerKind: 'assistant' },
      ),
    (err) => err.status === 403 && /dispatch/i.test(err.message),
    'assistant callerKind must remain locked from self-approving on Reviews.decide',
  );

  // Genuine hub-admin human (`callerKind: 'human'`) remains exempt and can approve.
  const humanApproved = await reviews.decide(
    rev.id,
    { event: 'approve', body: 'human approval', model: 'google/gemini-2.5-pro' },
    {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'assistant-bot@example.com',
      client: 'cli',
    },
    { callerKind: 'human' },
  );
  assert.equal(humanApproved.status, 'approved');
});

function headersOf(map = {}) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return { get: (name) => lower.get(String(name).toLowerCase()) ?? null };
}

function hubXaiModelAuth() {
  return {
    async read(slug) {
      if (slug !== 'hub') return null;
      return {
        slug: 'hub',
        agents: [
          {
            agentId: 'main',
            chain: ['xai/grok-4.7'],
            providers: [{ provider: 'xai', state: 'ok', defaultModel: 'xai/grok-4.7' }],
          },
        ],
      };
    },
  };
}

test('#2769 repro 1: genuine cross-family LiteLLM auto-review passes with proxy provenance headers even when hub gateway main shares coder family', async () => {
  clearMergeClassesCache();
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-1',
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-22T18:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-1',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-1',
    prNumber: 101,
    task: { kind: 'llm', brief: 'Small runner docs PR', model: 'xai/grok-4.7' },
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      persona: 'litellm-reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
      modelAuth: hubXaiModelAuth(),
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: headersOf({
        'x-axle-served-model': 'openai/gpt-5.6-luna',
        'x-axle-served-provider': 'openai',
        'x-axle-model-id': 'dep-openai-1',
        'x-axle-model-group': 'reviewer',
        'x-litellm-call-id': 'call-1',
      }),
      json: async () => ({
        model: 'reviewer',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });

  const rev = await reviews.requestForRunner({
    id: 'run-2769-1',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/101`, number: 101, sha: SHA_A },
  });

  assert.equal(rev.status, 'approved');
  assert.equal(rev.verdict, 'approve');
  assert.equal(rev.model, 'openai/gpt-5.6-luna');
  assert.ok(reviewerGithub.statuses.some((s) => s.sha === SHA_A && s.state === 'success'));

  const posted = audit.events.find((e) => e.event === 'review.posted' && e.subject === rev.id);
  assert.ok(posted, 'review.posted audit recorded');
  assert.equal(posted.data.independence.modelSource, 'litellm-proxy-header');
  assert.equal(posted.data.independence.reviewerModel, 'openai/gpt-5.6-luna');
  assert.equal(posted.data.independence.reviewerFamily, 'openai');
  assert.deepEqual(posted.data.independence.coderModels, ['xai/grok-4.7']);
  assert.equal(posted.data.independence.provenance.servedModel, 'openai/gpt-5.6-luna');
  assert.equal(posted.data.independence.provenance.failover, false);
  assert.equal(posted.data.independence.provenance.callId, 'call-1');

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number, opts) => reviews.recordedApprovals(repo, number, opts),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });
  const merged = await repos.merge({
    repo: 'example-repo',
    number: 101,
    actor: 'hub-agent:governance',
    audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true);
});

test('#2769 repro 2: native x-litellm-model-id resolves exact deployment ID from /model/info', async () => {
  clearMergeClassesCache();
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-2',
    prReviews: [
      {
        id: 1,
        author: REVIEWER_LOGIN,
        state: 'APPROVED',
        commitId: SHA_A,
        submittedAt: '2026-12-22T18:00:00Z',
      },
    ],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-2',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-2',
    prNumber: 102,
    task: { kind: 'llm', brief: 'Docs PR', model: 'xai/grok-4.7' },
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      llmProxyAdminKey: 'test-admin-key',
      model: 'reviewer',
      persona: 'litellm-reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
      modelAuth: hubXaiModelAuth(),
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/model/info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                model_name: 'reviewer',
                litellm_params: { model: 'openai/gpt-5.6-luna' },
                model_info: { id: 'dep-openai-1', litellm_provider: 'openai' },
              },
              {
                model_name: 'reviewer',
                litellm_params: { model: 'xai/grok-4.7' },
                model_info: { id: 'dep-xai-2', litellm_provider: 'xai' },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: headersOf({ 'x-litellm-model-id': 'dep-openai-1' }),
        json: async () => ({
          model: 'reviewer',
          choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
        }),
      };
    },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-2769-2',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/102`, number: 102, sha: SHA_A },
  });

  assert.equal(rev.status, 'approved');
  assert.equal(rev.verdict, 'approve');
  assert.equal(rev.model, 'openai/gpt-5.6-luna');
  const posted = audit.events.find((e) => e.event === 'review.posted' && e.subject === rev.id);
  assert.equal(posted.data.independence.modelSource, 'litellm-model-id');
  assert.ok(reviewerGithub.statuses.some((s) => s.sha === SHA_A && s.state === 'success'));

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number, opts) => reviews.recordedApprovals(repo, number, opts),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });
  const merged = await repos.merge({
    repo: 'example-repo',
    number: 102,
    actor: 'hub-agent:governance',
    audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true);
});

test('#2769 repro 3: catalog alias alone cannot prove upstream identity; auto-review fails closed without gateway-config leak', async () => {
  clearMergeClassesCache();
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-3',
    prReviews: [],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-3',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-3',
    prNumber: 103,
    task: { kind: 'llm', brief: 'Docs PR', model: 'xai/grok-4.7' },
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      llmProxyAdminKey: 'test-admin-key',
      model: 'reviewer',
      persona: 'litellm-reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
      modelAuth: hubXaiModelAuth(),
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/model/info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                model_name: 'reviewer',
                litellm_params: { model: 'openai/gpt-5.6-luna' },
                model_info: { id: 'dep-openai-1', litellm_provider: 'openai' },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: headersOf({}),
        json: async () => ({
          model: 'reviewer',
          choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
        }),
      };
    },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-2769-3',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/103`, number: 103, sha: SHA_A },
  });

  assert.equal(rev.status, 'commented');
  assert.equal(rev.verdict, 'comment');
  const posted = audit.events.find((e) => e.event === 'review.posted' && e.subject === rev.id);
  assert.equal(posted.data.downgradedReason, 'unknown_model_family');
  assert.equal(posted.data.independence.modelSource, 'litellm-unresolved');
  assert.equal(
    reviewerGithub.statuses.some((s) => s.sha === SHA_A && s.state === 'success'),
    false,
  );
  assert.ok(reviewerGithub.statuses.some((s) => s.sha === SHA_A && s.state === 'pending'));

  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: (repo, number, opts) => reviews.recordedApprovals(repo, number, opts),
    loadPolicy: async () => POLICY_OBJ,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification: true,
    },
  });
  await assert.rejects(
    () =>
      repos.merge({
        repo: 'example-repo',
        number: 103,
        actor: 'hub-agent:governance',
        audit: { audit: 'Hub agent (Governance) for Casey', for: 'Casey' },
        callerKind: 'hub-agent',
      }),
    (err) => err.status === 409,
  );
});

test('#2769 repro 4: failover provenance blocks same-family fallback and allows cross-family fallback', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-4',
    prReviews: [],
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-4',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-4',
    prNumber: 104,
    task: { kind: 'llm', brief: 'Docs PR', model: 'xai/grok-4.7' },
  });

  // 4a: Failover into coder's family via x-litellm-model-id referencing reviewer-fallback
  const sameFamily = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      llmProxyAdminKey: 'test-admin-key',
      model: 'reviewer',
      persona: 'litellm-reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/model/info')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                model_name: 'reviewer-fallback',
                litellm_params: { model: 'xai/grok-4.7' },
                model_info: { id: 'dep-xai-2', litellm_provider: 'xai' },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: headersOf({ 'x-litellm-model-id': 'dep-xai-2' }),
        json: async () => ({
          model: 'reviewer',
          choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
        }),
      };
    },
  });

  const revFailSame = await sameFamily.requestForRunner({
    id: 'run-2769-4',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/104`, number: 104, sha: SHA_A },
  });
  assert.equal(revFailSame.status, 'commented');
  const postedSame = audit.events.find(
    (e) => e.event === 'review.posted' && e.subject === revFailSame.id,
  );
  assert.equal(postedSame.data.downgradedReason, 'same_model_family');
  assert.equal(postedSame.data.sameModelFamily, true);
  assert.equal(postedSame.data.independence.provenance.failover, true);
  assert.equal(
    reviewerGithub.statuses.some((s) => s.sha === SHA_A && s.state === 'success'),
    false,
  );

  // 4b: Failover into an independent family (anthropic) approves and records failover=true
  const crossReviewerGh = new FakeGitHubApp({ slug: 'axle-reviewer' });
  const crossFamily = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: crossReviewerGh,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      persona: 'litellm-reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: headersOf({
        'x-axle-served-model': 'anthropic/claude-opus-4-6',
        'x-axle-served-provider': 'anthropic',
        'x-axle-failover': 'true',
      }),
      json: async () => ({
        model: 'reviewer',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });
  const revFailCross = await crossFamily.requestForRunner({
    id: 'run-2769-4',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/104`, number: 104, sha: SHA_A },
  });
  assert.equal(revFailCross.status, 'approved');
  assert.equal(revFailCross.model, 'anthropic/claude-opus-4-6');
  const postedCross = audit.events.find(
    (e) => e.event === 'review.posted' && e.subject === revFailCross.id,
  );
  assert.equal(postedCross.data.independence.provenance.failover, true);
  assert.ok(crossReviewerGh.statuses.some((s) => s.sha === SHA_A && s.state === 'success'));
});

test('#2769 repro 5: self-reported alias on Reviews.decide is refused even when hub gateway main is cross-family', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-5',
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-5',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-5',
    prNumber: 105,
    task: { kind: 'llm', brief: 'Docs PR', model: 'xai/grok-4.7' },
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
      modelAuth: {
        async read(slug) {
          if (slug !== 'hub') return null;
          return {
            slug: 'hub',
            agents: [{ agentId: 'main', chain: ['openai/gpt-5.6-luna'] }],
          };
        },
      },
    },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-2769-5',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/105`, number: 105, sha: SHA_A },
  });

  for (const principal of [
    { kind: 'hub', persona: 'hub' },
    { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'ops@example.com' },
  ]) {
    await assert.rejects(
      () =>
        reviews.decide(
          rev.id,
          { event: 'approve', body: 'self reported alias', model: 'reviewer' },
          principal,
          { callerKind: principal.kind },
        ),
      (err) => err.status === 403 && /unknown model family/i.test(err.message),
      `principal kind ${principal.kind} must not launder alias 'reviewer' through hub main seat`,
    );
  }
});

test('#2769 repro 6: governed same-head fresh review via requestManual and POST /api/reviews', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-6',
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-6',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-6',
    prNumber: 106,
    task: { kind: 'llm', brief: 'Docs PR', model: 'xai/grok-4.7' },
  });

  let callCount = 0;
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      persona: 'litellm-reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      maxFreshReviewsPerHead: 3,
      modelAuth: hubXaiModelAuth(),
    },
    fetchImpl: async () => {
      callCount += 1;
      if (callCount === 1) {
        // First call lacks provenance -> downgraded to comment
        return {
          ok: true,
          status: 200,
          headers: headersOf({}),
          json: async () => ({
            model: 'reviewer',
            choices: [
              { message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } },
            ],
          }),
        };
      }
      // Second call includes trusted cross-family provenance -> approved
      return {
        ok: true,
        status: 200,
        headers: headersOf({
          'x-axle-served-model': 'openai/gpt-5.6-luna',
          'x-axle-served-provider': 'openai',
        }),
        json: async () => ({
          model: 'reviewer',
          choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
        }),
      };
    },
  });

  const first = await reviews.requestForRunner({
    id: 'run-2769-6',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/106`, number: 106, sha: SHA_A },
  });
  assert.equal(first.status, 'commented');

  // Default requestManual (fresh: false) still returns existing row on same head.
  const same = await reviews.requestManual({
    repo: REPO,
    prNumber: 106,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
  });
  assert.equal(same.id, first.id);

  // Stale headSha with fresh: true is refused (409).
  await assert.rejects(
    () =>
      reviews.requestManual({
        repo: REPO,
        prNumber: 106,
        actor: 'hub:ops',
        principal: { kind: 'hub', persona: 'ops' },
        fresh: true,
        headSha: SHA_B,
        reason: 're-verify',
      }),
    (err) => err.status === 409 && err.details?.stale === true,
  );

  // Fresh review on same head via POST /api/reviews forwards fresh/headSha/reason and succeeds.
  const tenants = { lookup: async () => null, mustExist: async () => ({ slug: 'hub' }) };
  const HUB = 'H'.repeat(48);
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    reviews,
    repos: {},
    runners: { cfg: { hubSlug: 'hub' } },
    audit,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async () => null,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const badRes = await fetch(`${base}/api/reviews`, {
      method: 'POST',
      headers: { authorization: `Bearer ${HUB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: REPO, prNumber: 106, fresh: 'yes' }),
    });
    assert.equal(badRes.status, 400);

    const freshRes = await fetch(`${base}/api/reviews`, {
      method: 'POST',
      headers: { authorization: `Bearer ${HUB}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: REPO,
        prNumber: 106,
        fresh: true,
        headSha: SHA_A,
        reason: 're-verify with trusted provenance',
      }),
    });
    assert.equal(freshRes.status, 201);
    const second = await freshRes.json();
    assert.notEqual(second.id, first.id);
    assert.equal(second.runnerId, 'run-2769-6');
    assert.equal(second.status, 'approved');
    assert.equal(second.model, 'openai/gpt-5.6-luna');
    assert.ok(reviewerGithub.statuses.some((s) => s.sha === SHA_A && s.state === 'success'));
    assert.ok(
      audit.events.some(
        (e) =>
          e.event === 'review.rerequested' &&
          e.data.sameHead === true &&
          e.data.priorReviewId === first.id &&
          e.data.reason === 're-verify with trusted provenance',
      ),
    );

    // Already approved (postedAs: 'review') refuses another fresh review with 409.
    const dupRes = await fetch(`${base}/api/reviews`, {
      method: 'POST',
      headers: { authorization: `Bearer ${HUB}`, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: REPO, prNumber: 106, fresh: true, headSha: SHA_A }),
    });
    assert.equal(dupRes.status, 409);
  } finally {
    await new Promise((r) => server.close(r));
  }

  // Cap check (429) on repeated commented reviews on same head.
  const capPool = new MemPool();
  const capAudit = new FakeAudit();
  const capReviews = new Reviews({
    pool: capPool,
    audit: capAudit,
    github,
    reviewerGithub: new FakeGitHubApp({ slug: 'axle-reviewer' }),
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      maxFreshReviewsPerHead: 2,
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: headersOf({}),
      json: async () => ({
        model: 'reviewer',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });
  await capReviews.requestManual({
    repo: REPO,
    prNumber: 106,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
  });
  await capReviews.requestManual({
    repo: REPO,
    prNumber: 106,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
    fresh: true,
    headSha: SHA_A,
  });
  await assert.rejects(
    () =>
      capReviews.requestManual({
        repo: REPO,
        prNumber: 106,
        actor: 'hub:ops',
        principal: { kind: 'hub', persona: 'ops' },
        fresh: true,
        headSha: SHA_A,
      }),
    (err) => err.status === 429,
  );

  // Pending (not timed out) and changes-requested refuse fresh review with 409.
  const statePool = new MemPool();
  const stateReviews = new Reviews({
    pool: statePool,
    audit: new FakeAudit(),
    github,
    config: { hubSlug: 'hub', auto: false, requireIndependentVerification: true },
  });
  const pendingRow = await stateReviews.requestManual({
    repo: REPO,
    prNumber: 106,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
  });
  assert.equal(pendingRow.status, 'pending');
  await assert.rejects(
    () =>
      stateReviews.requestManual({
        repo: REPO,
        prNumber: 106,
        actor: 'hub:ops',
        principal: { kind: 'hub', persona: 'ops' },
        fresh: true,
        headSha: SHA_A,
      }),
    (err) => err.status === 409 && /pending/i.test(err.message),
  );
  await statePool.query(`UPDATE reviews SET status = 'changes-requested' WHERE id = $1`, [
    pendingRow.id,
  ]);
  await assert.rejects(
    () =>
      stateReviews.requestManual({
        repo: REPO,
        prNumber: 106,
        actor: 'hub:ops',
        principal: { kind: 'hub', persona: 'ops' },
        fresh: true,
        headSha: SHA_A,
      }),
    (err) => err.status === 409 && /changes were requested/i.test(err.message),
  );
});

test('#2769 review fix 1: requestManual inspects ALL current-head rows even when latest row is another head or >20 rows exist', async () => {
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-history',
  });

  // 1a: Non-latest current-head state guards (changes-requested, approved review, active pending)
  for (const [label, status, postedAs, match] of [
    ['changes-requested', 'changes-requested', 'review', /changes were requested/i],
    ['approved', 'approved', 'review', /already has an approved review/i],
    ['pending', 'pending', null, /already pending/i],
  ]) {
    const pool = new MemPool();
    const reviews = new Reviews({
      pool,
      audit: new FakeAudit(),
      github,
      config: { hubSlug: 'hub', auto: false, maxFreshReviewsPerHead: 5 },
    });
    await pool.query(
      `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        `old-a-${label}`,
        null,
        'hub',
        REPO,
        201,
        `https://github.com/${REPO}/pull/201`,
        true,
        status,
        postedAs,
        SHA_A,
      ],
    );
    await pool.query(
      `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        `newer-b-${label}`,
        null,
        'hub',
        REPO,
        201,
        `https://github.com/${REPO}/pull/201`,
        true,
        'commented',
        'comment',
        SHA_B,
      ],
    );
    await assert.rejects(
      () =>
        reviews.requestManual({
          repo: REPO,
          prNumber: 201,
          actor: 'hub:ops',
          principal: { kind: 'hub', persona: 'ops' },
          fresh: true,
          headSha: SHA_A,
        }),
      (err) => err.status === 409 && match.test(err.message),
      `non-latest current-head ${label} row must still block fresh:true`,
    );
  }

  // 1b: >20 rows on another head must NOT truncate current-head rows from cap check
  const capPool = new MemPool();
  const capReviews = new Reviews({
    pool: capPool,
    audit: new FakeAudit(),
    github,
    config: { hubSlug: 'hub', auto: false, maxFreshReviewsPerHead: 2 },
  });
  for (let i = 0; i < 2; i++) {
    await capPool.query(
      `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        `cap-a-${i}`,
        null,
        'hub',
        REPO,
        202,
        `https://github.com/${REPO}/pull/202`,
        true,
        'commented',
        'comment',
        SHA_A,
      ],
    );
  }
  for (let i = 0; i < 22; i++) {
    await capPool.query(
      `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        `cap-b-${i}`,
        null,
        'hub',
        REPO,
        202,
        `https://github.com/${REPO}/pull/202`,
        true,
        'commented',
        'comment',
        SHA_B,
      ],
    );
  }
  await assert.rejects(
    () =>
      capReviews.requestManual({
        repo: REPO,
        prNumber: 202,
        actor: 'hub:ops',
        principal: { kind: 'hub', persona: 'ops' },
        fresh: true,
        headSha: SHA_A,
      }),
    (err) => err.status === 429,
    'cap check must inspect all current-head rows beyond LIMIT 20',
  );
});

test('#2769 review fix 2: concurrent fresh requests serialize atomically and use pg_advisory_xact_lock when pool.connect exists', async () => {
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-race',
  });

  // 2a: Concurrent fresh requests with delayed LLM -> exactly 1 succeeds, 1 rejects 409
  const pool = new MemPool();
  const audit = new FakeAudit();
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      'race-seed',
      null,
      'hub',
      REPO,
      203,
      `https://github.com/${REPO}/pull/203`,
      true,
      'commented',
      'comment',
      SHA_A,
    ],
  );
  let releaseLlm;
  const llmGate = new Promise((r) => {
    releaseLlm = r;
  });
  let llmStarted;
  const llmStartedP = new Promise((r) => {
    llmStarted = r;
  });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: new FakeGitHubApp({ slug: 'axle-reviewer' }),
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      maxFreshReviewsPerHead: 5,
    },
    fetchImpl: async () => {
      llmStarted();
      await llmGate;
      return {
        ok: true,
        status: 200,
        headers: headersOf({
          'x-axle-served-model': 'openai/gpt-5.6-luna',
          'x-axle-served-provider': 'openai',
        }),
        json: async () => ({
          model: 'reviewer',
          choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
        }),
      };
    },
  });

  const p1 = reviews.requestManual({
    repo: REPO,
    prNumber: 203,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
    fresh: true,
    headSha: SHA_A,
  });
  await llmStartedP;
  const p2 = reviews.requestManual({
    repo: REPO,
    prNumber: 203,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
    fresh: true,
    headSha: SHA_A,
  });
  releaseLlm();
  const [r1, r2] = await Promise.allSettled([p1, p2]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one concurrent fresh request should succeed');
  assert.equal(rejected.length, 1, 'second concurrent fresh request must be rejected');
  assert.equal(rejected[0].reason.status, 409);
  assert.match(rejected[0].reason.message, /already pending/i);
  assert.equal(
    (await pool.query(`SELECT id FROM reviews WHERE pr_number = $1`, [203])).rows.length,
    2,
  );

  // 2b: Three concurrent fresh requests with maxFreshReviewsPerHead=2 (1 seeded commented row)
  const capPool = new MemPool();
  await capPool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      'cap-race-seed',
      null,
      'hub',
      REPO,
      204,
      `https://github.com/${REPO}/pull/204`,
      true,
      'commented',
      'comment',
      SHA_A,
    ],
  );
  const capReviews = new Reviews({
    pool: capPool,
    audit: new FakeAudit(),
    github,
    reviewerGithub: new FakeGitHubApp({ slug: 'axle-reviewer' }),
    config: {
      hubSlug: 'hub',
      auto: true,
      llmKey: 'test-rev-key',
      model: 'reviewer',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      maxFreshReviewsPerHead: 2,
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: headersOf({}),
      json: async () => ({
        model: 'reviewer',
        choices: [{ message: { content: '{"verdict":"approve","summary":"ok","findings":[]}' } }],
      }),
    }),
  });
  const settled = await Promise.allSettled([
    capReviews.requestManual({
      repo: REPO,
      prNumber: 204,
      actor: 'hub:ops',
      principal: { kind: 'hub', persona: 'ops' },
      fresh: true,
      headSha: SHA_A,
    }),
    capReviews.requestManual({
      repo: REPO,
      prNumber: 204,
      actor: 'hub:ops',
      principal: { kind: 'hub', persona: 'ops' },
      fresh: true,
      headSha: SHA_A,
    }),
    capReviews.requestManual({
      repo: REPO,
      prNumber: 204,
      actor: 'hub:ops',
      principal: { kind: 'hub', persona: 'ops' },
      fresh: true,
      headSha: SHA_A,
    }),
  ]);
  const capRows = (await capPool.query(`SELECT id FROM reviews WHERE pr_number = $1`, [204])).rows;
  assert.equal(
    capRows.length,
    2,
    'concurrent fresh requests must not exceed maxFreshReviewsPerHead',
  );
  assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(
    settled
      .filter((r) => r.status === 'rejected')
      .every((r) => r.reason.status === 409 || r.reason.status === 429),
  );

  // 2c: pool.connect() uses BEGIN, pg_advisory_xact_lock, COMMIT on insert, ROLLBACK on refusal
  const txLog = [];
  const basePool = new MemPool();
  const txPool = {
    query: (sql, args) => basePool.query(sql, args),
    connect: async () => ({
      query: async (sql, args) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        txLog.push(s);
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(s)) return { rows: [], rowCount: 0 };
        if (/pg_advisory_xact_lock/i.test(s)) return { rows: [], rowCount: 0 };
        return basePool.query(sql, args);
      },
      release: () => txLog.push('RELEASE'),
    }),
  };
  const txReviews = new Reviews({
    pool: txPool,
    audit: new FakeAudit(),
    github,
    config: { hubSlug: 'hub', auto: false, maxFreshReviewsPerHead: 5 },
  });
  await txReviews.requestManual({
    repo: REPO,
    prNumber: 205,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
    fresh: true,
    headSha: SHA_A,
  });
  assert.ok(txLog.includes('BEGIN'), 'transaction started');
  assert.ok(
    txLog.some((s) => /pg_advisory_xact_lock/i.test(s)),
    'advisory xact lock acquired',
  );
  assert.ok(txLog.includes('COMMIT'), 'transaction committed on insert');
  assert.ok(txLog.includes('RELEASE'), 'client released');

  txLog.length = 0;
  await assert.rejects(
    () =>
      txReviews.requestManual({
        repo: REPO,
        prNumber: 205,
        actor: 'hub:ops',
        principal: { kind: 'hub', persona: 'ops' },
        fresh: true,
        headSha: SHA_A,
      }),
    (err) => err.status === 409,
  );
  assert.ok(txLog.includes('BEGIN'), 'transaction started on refusal path');
  assert.ok(txLog.includes('ROLLBACK'), 'transaction rolled back on refusal');
  assert.ok(txLog.includes('RELEASE'), 'client released on refusal');
});

test('#2769 review fix 3: fresh review preserves existing runnerId regardless of slug', async () => {
  const pool = new MemPool();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-slug',
  });
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, posted_as, head_sha)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      'other-slug-rev',
      'run-other-slug-1',
      'acme',
      REPO,
      206,
      `https://github.com/${REPO}/pull/206`,
      true,
      'commented',
      'comment',
      SHA_A,
    ],
  );
  const reviews = new Reviews({
    pool,
    audit: new FakeAudit(),
    github,
    config: { hubSlug: 'hub', auto: false, maxFreshReviewsPerHead: 5 },
  });
  const fresh = await reviews.requestManual({
    repo: REPO,
    prNumber: 206,
    actor: 'hub:ops',
    principal: { kind: 'hub', persona: 'ops' },
    fresh: true,
    headSha: SHA_A,
  });
  assert.equal(fresh.runnerId, 'run-other-slug-1');
});

test('#2769 review fix 4: non-exempt non-gateway callers cannot self-attest a concrete cross-family model via Reviews.decide', async () => {
  // Direct unit check: allowGatewayConfig: false defaults to requiring a trusted server-side source
  const direct = await evaluateIndependentReviewModel({
    review: { slug: 'hub' },
    runner: { task: { kind: 'llm', model: 'xai/grok-4.7' } },
    callerModel: 'openai/gpt-5',
    allowGatewayConfig: false,
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, 'untrusted_model_source');
  assert.equal(direct.independence.modelSource, 'caller-reported');
  assert.equal(direct.independence.bestEffort, true);

  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new VerificationGitHub({
    files: ['docs/guide.md'],
    prAuthor: RUNNER_BOT,
    headSha: SHA_A,
    headRef: 'card/2769-untrusted',
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  await seedRunner(pool, {
    id: 'run-2769-untrusted',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    branch: 'card/2769-untrusted',
    prNumber: 207,
    task: { kind: 'llm', brief: 'Docs PR', model: 'xai/grok-4.7' },
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      hubSlug: 'hub',
      routinePaths: ['docs/**'],
      requireIndependentVerification: true,
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
  });

  const rev = await reviews.requestForRunner({
    id: 'run-2769-untrusted',
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/207`, number: 207, sha: SHA_A },
  });

  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        { event: 'approve', body: 'self-attested concrete', model: 'openai/gpt-5' },
        { kind: 'service', persona: 'automation' },
        { callerKind: 'service' },
      ),
    (err) => err.status === 403 && /trusted/i.test(err.message),
    'service principal must not approve with caller-reported concrete model without server-side provenance',
  );
  assert.ok(
    audit.events.some(
      (e) =>
        e.event === 'review.decision-refused' &&
        e.subject === rev.id &&
        e.data.reason === 'untrusted_model_source',
    ),
  );

  await assert.rejects(
    () =>
      reviews.decide(
        rev.id,
        { event: 'approve', body: 'assistant concrete', model: 'openai/gpt-5' },
        {
          kind: 'human',
          role: 'hub-admin',
          binding: 'hub',
          email: 'other-assistant@example.com',
        },
        { callerKind: 'assistant' },
      ),
    (err) => err.status === 403 && /trusted/i.test(err.message),
    'assistant callerKind must not approve with caller-reported concrete model without server-side provenance',
  );
});
