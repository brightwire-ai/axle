// SSF F1 Universal Independent Reviewer opt-in flag (`REVIEW_ALL_PR_SOURCES` /
// `reviewAllSources`). Off by default; when enabled alongside
// `requireIndependentVerification`, every non-tenant PR (human, IDE/Cursor,
// external fork, or runner) gets `axle/independent-review=pending` at creation,
// transitions on verdict, and must pass independent verification before merge.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import { Repos } from '../src/repos.js';
import { Reviews, validateDecisionInput } from '../src/reviews.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const REPO = 'example-org/example-repo';
const FLEET = {
  repo: 'example-org/example-fleet',
  base: 'main',
  mergeClassesPath: 'policies/merge-classes.yaml',
};
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REVIEWER_LOGIN = 'axle-reviewer[bot]';
const BOT_LOGIN = 'example-agent[bot]';
const ROUTINE = ['docs/**', 'versions.yaml'];
const AUDIT_LINE = { audit: 'Hub agent (Carlos) for Casey', for: 'Casey' };

const POLICY_YAML = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  `  ${REPO}:`,
  '    a:',
  '      - docs/**',
  '    b:',
  '      - src/**',
  '    core:',
  '      - services/control-api/src/auth.js',
].join('\n');

const POLICY_OBJ = {
  defaults: { unlisted: 'b' },
  repos: {
    [REPO]: {
      core: ['services/control-api/src/auth.js'],
      b: ['src/**'],
      a: ['docs/**'],
    },
  },
};

function fakeLlm(answer, { model = 'anthropic/claude-x' } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model,
        choices: [{ message: { content: JSON.stringify(answer) } }],
      }),
    };
  };
  return { calls, fetchImpl };
}

function checksOf(state) {
  return {
    pending: 0,
    failed: state === 'failure' ? 1 : 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state }],
  };
}

function approvedReview(commitId, author = REVIEWER_LOGIN) {
  return {
    id: 1,
    author,
    state: 'APPROVED',
    commitId,
    submittedAt: '2026-12-09T00:00:00Z',
  };
}

class UniversalReviewGitHub extends FakeGitHubApp {
  constructor({
    files = ['docs/guide.md'],
    prAuthor = 'alice',
    headSha = SHA_A,
    checkState = 'success',
    prReviews = [],
    withPolicy = true,
  } = {}) {
    super({
      files,
      diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
      slug: 'example-agent',
      prAuthor,
    });
    this.headSha = headSha;
    this.checkState = checkState;
    this.prReviews = prReviews;
    this.merges = [];
    this.contents = withPolicy ? { [FLEET.mergeClassesPath]: POLICY_YAML } : {};
  }

  async pullRequest(repo, number) {
    return {
      number,
      title: `PR ${number}`,
      body: 'Summary of change',
      author: this.prAuthor,
      state: 'open',
      merged: false,
      draft: false,
      headSha: this.headSha,
      headRef: 'feature/change',
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }

  async commitChecks() {
    return checksOf(this.checkState);
  }

  async listPullRequestReviews() {
    return this.prReviews;
  }

  async mergePullRequest(repo, number, opts) {
    this.merges.push({ repo, number, ...opts });
    return { sha: opts.sha, merged: true };
  }
}

function buildReviews({
  files = ['docs/guide.md'],
  prAuthor = 'alice',
  headSha = SHA_A,
  answer = { verdict: 'approve', summary: 'Looks good.', findings: [] },
  auto = true,
  llmKey = 'sk-reviewer-key',
  requireIndependentVerification = true,
  reviewAllSources = false,
  checkState = 'success',
  prReviews = [],
  autoMerge = {},
  withPolicy = true,
} = {}) {
  clearMergeClassesCache();
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new UniversalReviewGitHub({
    files,
    prAuthor,
    headSha,
    checkState,
    prReviews,
    withPolicy,
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });
  const llm = fakeLlm(answer);
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      routinePaths: ROUTINE,
      auto,
      llmKey,
      model: 'reviewer',
      persona: 'governance',
      display: 'Governance Reviewer',
      llmProxyUrl: 'http://llm-proxy:4000',
      requireIndependentVerification,
      reviewAllSources,
      autoMerge,
      fleet: withPolicy ? FLEET : null,
      mergeHumanLogins: ['casey'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
    },
    fetchImpl: llm.fetchImpl,
  });
  return { pool, audit, github, reviewerGithub, llm, reviews };
}

function buildRepos({
  requireIndependentVerification = true,
  reviewAllSources = false,
  prAuthor = 'alice',
  headSha = SHA_A,
  files = ['docs/guide.md'],
  checkState = 'success',
  prReviews = [],
  recordedApprovals = [],
} = {}) {
  const audit = new FakeAudit();
  const merges = [];
  const github = {
    async botLogin() {
      return BOT_LOGIN;
    },
    async pullRequestCommits() {
      return [];
    },
    async pullRequest(repo, number) {
      return {
        number: Number(number),
        title: `PR ${number}`,
        body: '',
        author: prAuthor,
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        url: `https://github.com/${repo}/pull/${number}`,
        headRef: 'feature/change',
        baseRef: 'main',
        headSha,
        labels: [],
      };
    },
    async pullRequestFiles() {
      return files;
    },
    async listPullRequestReviews() {
      return prReviews;
    },
    async commitChecks() {
      return checksOf(checkState);
    },
    async mergePullRequest(repo, number, opts) {
      merges.push({ repo, number, ...opts });
      return { sha: opts.sha, merged: true };
    },
  };
  const reviewerGithub = {
    async botLogin() {
      return REVIEWER_LOGIN;
    },
  };
  const repos = new Repos({
    github,
    reviewerGithub,
    audit,
    recordedApprovals: async () => recordedApprovals,
    config: {
      org: 'example-org',
      allowlist: ['example-repo'],
      mergeHumanLogins: ['casey'],
      mergeReviewerLogins: [REVIEWER_LOGIN],
      requireIndependentVerification,
      reviewAllSources,
    },
  });
  repos.loadPolicy = async () => POLICY_OBJ;
  return { repos, audit, github, merges };
}

test('loadConfig parses REVIEW_ALL_PR_SOURCES (default false)', () => {
  const base = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  const def = loadConfig(base);
  assert.equal(def.reviews.reviewAllSources, false, 'REVIEW_ALL_PR_SOURCES defaults to false');
  assert.equal(
    loadConfig({ ...base, REVIEW_ALL_PR_SOURCES: 'true' }).reviews.reviewAllSources,
    true,
  );
  assert.equal(
    loadConfig({ ...base, REVIEW_ALL_PR_SOURCES: 'false' }).reviews.reviewAllSources,
    false,
  );
});

test('default (reviewAllSources: false): non-runner PR gets success at creation and is not gated by runner-only independent verification', async () => {
  const built = buildReviews({
    files: ['docs/guide.md'],
    prAuthor: 'alice',
    requireIndependentVerification: true,
    reviewAllSources: false,
    checkState: 'skipped',
    autoMerge: { [REPO]: { paths: ['docs/**'], method: 'squash', waitSeconds: 0 } },
  });
  const review = await built.reviews.requestManual({
    repo: REPO,
    prNumber: 10,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  await built.reviews.settle();
  assert.equal(built.reviewerGithub.statuses.length, 1);
  assert.equal(built.reviewerGithub.statuses[0].context, 'axle/independent-review');
  assert.equal(built.reviewerGithub.statuses[0].state, 'success');
  assert.equal(built.reviewerGithub.statuses[0].description, 'Not a runner pull request');
  assert.equal(built.reviewerGithub.statuses[0].sha, SHA_A);
  assert.equal(built.github.merges.length, 1, 'non-runner PR merges without F1 gate by default');
  assert.equal((await built.reviews.get(review.id)).merge.status, 'merged');

  const repoSide = buildRepos({
    requireIndependentVerification: true,
    reviewAllSources: false,
    prAuthor: 'alice',
    checkState: 'skipped',
    prReviews: [approvedReview(SHA_A)],
    recordedApprovals: [],
  });
  const merged = await repoSide.repos.merge({
    repo: 'example-repo',
    number: 10,
    actor: 'hub-agent:carlos',
    audit: AUDIT_LINE,
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true, 'Repos.merge does not apply F1 to non-runner PR by default');
});

test('enabled (reviewAllSources: true, requireIndependentVerification: true): human, IDE/Cursor, and external PRs get pending at creation and transition on approve or request_changes', async () => {
  for (const author of ['alice-human', 'cursor-agent', 'external-contributor']) {
    const noKey = buildReviews({
      files: ['src/app.js'],
      prAuthor: author,
      auto: false,
      llmKey: '',
      requireIndependentVerification: true,
      reviewAllSources: true,
    });
    await noKey.reviews.requestManual({
      repo: REPO,
      prNumber: 11,
      actor: 'hub:poller',
      principal: { kind: 'hub', persona: 'poller' },
    });
    assert.equal(noKey.reviewerGithub.statuses.length, 1, `author=${author} gets creation status`);
    assert.equal(noKey.reviewerGithub.statuses[0].context, 'axle/independent-review');
    assert.equal(noKey.reviewerGithub.statuses[0].state, 'pending');
    assert.equal(
      noKey.reviewerGithub.statuses[0].description,
      'Independent review has not approved this sha',
    );
    assert.equal(noKey.reviewerGithub.statuses[0].sha, SHA_A);
  }

  // Non-routine human PR approved by independent reviewer -> pending then success
  const approved = buildReviews({
    files: ['src/app.js'],
    prAuthor: 'cursor-agent',
    answer: { verdict: 'approve', summary: 'Clean change.', findings: [] },
    requireIndependentVerification: true,
    reviewAllSources: true,
  });
  const approvedRow = await approved.reviews.requestManual({
    repo: REPO,
    prNumber: 12,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  await approved.reviews.settle();
  assert.equal(approvedRow.routine, false);
  assert.equal(approvedRow.verdict, 'approve');
  assert.equal(approvedRow.postedAs, 'review');
  assert.equal(approved.reviewerGithub.reviews[0].event, 'APPROVE');
  assert.equal(approved.reviewerGithub.statuses.length, 2);
  assert.equal(approved.reviewerGithub.statuses[0].state, 'pending');
  assert.equal(
    approved.reviewerGithub.statuses[0].description,
    'Independent review has not approved this sha',
  );
  assert.equal(approved.reviewerGithub.statuses[0].sha, SHA_A);
  assert.equal(approved.reviewerGithub.statuses[1].state, 'success');
  assert.equal(
    approved.reviewerGithub.statuses[1].description,
    'Independent review approved this sha',
  );
  assert.equal(approved.reviewerGithub.statuses[1].sha, SHA_A);

  // Non-runner PR with changes requested -> pending then failure
  const rejected = buildReviews({
    files: ['src/app.js'],
    prAuthor: 'external-fork-dev',
    answer: {
      verdict: 'request_changes',
      summary: 'Missing tests.',
      findings: ['Add a unit test'],
    },
    requireIndependentVerification: true,
    reviewAllSources: true,
  });
  const rejectedRow = await rejected.reviews.requestManual({
    repo: REPO,
    prNumber: 13,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  await rejected.reviews.settle();
  assert.equal(rejectedRow.verdict, 'request_changes');
  assert.equal(rejected.reviewerGithub.statuses.length, 2);
  assert.equal(rejected.reviewerGithub.statuses[0].state, 'pending');
  assert.equal(rejected.reviewerGithub.statuses[1].state, 'failure');
  assert.equal(
    rejected.reviewerGithub.statuses[1].description,
    'Independent review requested changes',
  );
  assert.equal(rejected.reviewerGithub.statuses[1].sha, SHA_A);
});

test('enabled (reviewAllSources: true, requireIndependentVerification: true): merge gates refuse unreviewed non-runner PR until reviewer approves head SHA', async () => {
  // 1. Reviews.autoMerge refuses when reviewer has not approved the head SHA on GitHub
  const blockedAuto = buildReviews({
    files: ['docs/guide.md'],
    prAuthor: 'alice',
    headSha: SHA_A,
    checkState: 'success',
    prReviews: [],
    requireIndependentVerification: true,
    reviewAllSources: true,
    autoMerge: { [REPO]: { paths: ['docs/**'], method: 'squash', waitSeconds: 0 } },
  });
  const blockedRow = await blockedAuto.reviews.requestManual({
    repo: REPO,
    prNumber: 20,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  await blockedAuto.reviews.settle();
  assert.equal(blockedAuto.github.merges.length, 0);
  const blockedAfter = await blockedAuto.reviews.get(blockedRow.id);
  assert.equal(blockedAfter.merge.status, 'skipped');
  assert.match(blockedAfter.merge.reason, /has not approved the head sha/);
  assert.equal(
    blockedAuto.audit.events.find((e) => e.event === 'review.merge-skipped').data.unverified,
    true,
  );

  // 2. Reviews.autoMerge succeeds once reviewer approves head SHA and checks are green
  const allowedAuto = buildReviews({
    files: ['docs/guide.md'],
    prAuthor: 'alice',
    headSha: SHA_A,
    checkState: 'success',
    prReviews: [approvedReview(SHA_A)],
    requireIndependentVerification: true,
    reviewAllSources: true,
    autoMerge: { [REPO]: { paths: ['docs/**'], method: 'squash', waitSeconds: 0 } },
  });
  const allowedRow = await allowedAuto.reviews.requestManual({
    repo: REPO,
    prNumber: 21,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  await allowedAuto.reviews.settle();
  assert.equal(allowedAuto.github.merges.length, 1);
  assert.equal(allowedAuto.github.merges[0].sha, SHA_A);
  assert.equal((await allowedAuto.reviews.get(allowedRow.id)).merge.status, 'merged');

  // 3. Repos.merge refuses unreviewed non-runner PR (human / Cursor / external) until reviewer approves head SHA
  const unreviewed = buildRepos({
    requireIndependentVerification: true,
    reviewAllSources: true,
    prAuthor: 'cursor-agent',
    headSha: SHA_A,
    checkState: 'success',
    prReviews: [],
    recordedApprovals: [],
  });
  await assert.rejects(
    unreviewed.repos.merge({
      repo: 'example-repo',
      number: 22,
      actor: 'hub-agent:carlos',
      audit: AUDIT_LINE,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /has not approved the head sha/.test(e.message),
  );
  assert.equal(unreviewed.merges.length, 0);
  assert.equal(unreviewed.audit.events.at(-1).data.unverified, true);

  // 4. Repos.merge refuses non-runner PR when approval is on stale SHA or unrecorded
  const stale = buildRepos({
    requireIndependentVerification: true,
    reviewAllSources: true,
    prAuthor: 'alice',
    headSha: SHA_B,
    checkState: 'success',
    prReviews: [approvedReview(SHA_A)],
    recordedApprovals: [{ verdict: 'approve', headSha: SHA_A, slug: 'hub' }],
  });
  await assert.rejects(
    stale.repos.merge({
      repo: 'example-repo',
      number: 23,
      actor: 'hub-agent:carlos',
      audit: AUDIT_LINE,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /different sha/.test(e.message),
  );
  assert.equal(stale.merges.length, 0);

  // 5. Repos.merge refuses non-runner PR when checks are skipped (not success)
  const skippedChecks = buildRepos({
    requireIndependentVerification: true,
    reviewAllSources: true,
    prAuthor: 'external-contributor',
    headSha: SHA_A,
    checkState: 'skipped',
    prReviews: [approvedReview(SHA_A)],
    recordedApprovals: [{ verdict: 'approve', headSha: SHA_A, slug: 'hub' }],
  });
  await assert.rejects(
    skippedChecks.repos.merge({
      repo: 'example-repo',
      number: 24,
      actor: 'hub-agent:carlos',
      audit: AUDIT_LINE,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /ci=skipped/.test(e.message),
  );
  assert.equal(skippedChecks.merges.length, 0);

  // 6. Repos.merge succeeds once reviewer approved head SHA (GitHub + recorded) and checks succeeded
  const ready = buildRepos({
    requireIndependentVerification: true,
    reviewAllSources: true,
    prAuthor: 'cursor-agent',
    headSha: SHA_A,
    checkState: 'success',
    prReviews: [approvedReview(SHA_A)],
    recordedApprovals: [{ verdict: 'approve', headSha: SHA_A, slug: 'hub' }],
  });
  const merged = await ready.repos.merge({
    repo: 'example-repo',
    number: 25,
    actor: 'hub-agent:carlos',
    audit: AUDIT_LINE,
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true);
  assert.equal(ready.merges.at(-1).sha, SHA_A);
});

test('tenant review remains unaffected even when reviewAllSources: true and requireIndependentVerification: true', async () => {
  const built = buildReviews({
    files: ['wiki/overview.md'],
    prAuthor: 'alice',
    headSha: SHA_A,
    checkState: 'skipped',
    prReviews: [],
    requireIndependentVerification: true,
    reviewAllSources: true,
    withPolicy: false,
  });
  built.reviews.cfg.tenantAutoMerge = {
    paths: ['wiki/**'],
    method: 'squash',
    waitSeconds: 0,
  };
  const tenantRunner = {
    id: 'tenant-runner-0001',
    slug: 'acme',
    repo: 'acme-org/acme-content',
    pr: { url: 'https://github.com/acme-org/acme-content/pull/3', number: 3, sha: SHA_A },
  };
  const pending = await built.reviews.requestForRunner(tenantRunner);
  assert.equal(
    built.reviewerGithub.statuses,
    undefined,
    'tenant review posts no status at creation',
  );

  const decided = await built.reviews.decide(
    pending.id,
    validateDecisionInput({ event: 'approve', body: 'Looks good.', model: 'claude-x' }),
    { kind: 'tenant', slug: 'acme', persona: 'reviewer', scopes: ['reviews:post'] },
  );
  await built.reviews.settle();
  assert.equal(decided.verdict, 'approve');
  assert.equal(
    built.reviewerGithub.statuses,
    undefined,
    'tenant review posts no status on decision',
  );
  assert.equal(built.audit.events.filter((e) => e.event.startsWith('review.status-')).length, 0);
  assert.equal(
    built.github.merges.length,
    1,
    'tenant auto-merge is not blocked by hub independent verification',
  );
  assert.equal((await built.reviews.get(pending.id)).merge.status, 'merged');
});

test('flag off (requireIndependentVerification: false, reviewAllSources: true) stays no-op', async () => {
  const built = buildReviews({
    files: ['docs/guide.md'],
    prAuthor: 'alice',
    headSha: SHA_A,
    checkState: 'skipped',
    prReviews: [],
    requireIndependentVerification: false,
    reviewAllSources: true,
    autoMerge: { [REPO]: { paths: ['docs/**'], method: 'squash', waitSeconds: 0 } },
    withPolicy: false,
  });
  const review = await built.reviews.requestManual({
    repo: REPO,
    prNumber: 30,
    actor: 'hub:poller',
    principal: { kind: 'hub', persona: 'poller' },
  });
  await built.reviews.settle();
  assert.equal(built.reviewerGithub.statuses, undefined, 'no commit status when F1 is off');
  assert.equal(built.audit.events.filter((e) => e.event.startsWith('review.status-')).length, 0);
  assert.equal(built.github.merges.length, 1, 'autoMerge stays unchanged when F1 is off');
  assert.equal((await built.reviews.get(review.id)).merge.status, 'merged');

  const repoSide = buildRepos({
    requireIndependentVerification: false,
    reviewAllSources: true,
    prAuthor: 'alice',
    headSha: SHA_A,
    checkState: 'skipped',
    prReviews: [approvedReview(SHA_A)],
    recordedApprovals: [],
  });
  const merged = await repoSide.repos.merge({
    repo: 'example-repo',
    number: 30,
    actor: 'hub-agent:carlos',
    audit: AUDIT_LINE,
    callerKind: 'hub-agent',
  });
  assert.equal(merged.merged, true, 'Repos.merge stays unchanged when F1 is off');
  assert.equal(
    repoSide.audit.events.some((e) => e.data?.unverified === true),
    false,
  );
});
