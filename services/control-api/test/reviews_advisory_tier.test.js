// Advisory hub reviewer behavior on brightwire-ai/axle:
// - REQUEST_CHANGES on tier:green or tier:yellow is posted as COMMENT from the
//   same reviewer identity with all findings visible and a short advisory note.
// - tier:red, unlabeled PRs, conflicting labels (any tier:red wins), and label
//   lookup failures fail closed to REQUEST_CHANGES.
// - Approvals, comments, tenant reviews, and other repositories are unchanged.
// - No other path (independent-review status, reconciliation, self-dismiss,
//   kickback wake, lesson capture, delegated follow-up, or auto-merge) turns
//   advisory findings into a blocking state or into an approval.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INDEPENDENT_REVIEW_CONTEXT } from '../src/independent-review.js';
import {
  classifyAdvisoryTierLabels,
  composeReviewBody,
  DEFAULT_ADVISORY_TIER_REPO,
  Reviews,
} from '../src/reviews.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const AXLE_REPO = 'brightwire-ai/axle';
const OTHER_REPO = 'example-org/other-repo';
const TENANT_REPO = 'example-org/tenant-content';
const SHA_A = 'a'.repeat(40);
const SHA_OLD = 'c'.repeat(40);
const REVIEWER_SLUG = 'example-reviewer';
const FLEET_SLUG = 'example-agent';
const REVIEWER_LOGIN = `${REVIEWER_SLUG}[bot]`;
const PR_NUMBER = 42;
const PR_URL = `https://github.com/${AXLE_REPO}/pull/${PR_NUMBER}`;
const ROUTINE = ['docs/**'];
const PRINCIPAL = { kind: 'hub', persona: 'poller' };

function fakeLlm(answer, { model = 'example-provider/model-a' } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model,
        choices: [
          {
            message: {
              content: typeof answer === 'string' ? answer : JSON.stringify(answer),
            },
          },
        ],
      }),
    };
  };
  return { calls, fetchImpl };
}

function makePullReader(github, { labels = [], labelsKnown = true, headSha = SHA_A } = {}) {
  github.currentLabels = labels;
  github.currentLabelsKnown = labelsKnown;
  github.failPullRequestWith = null;
  github.pullRequestCalls = 0;
  github.pullRequest = async (repo, number) => {
    github.pullRequestCalls += 1;
    if (github.failPullRequestWith) throw github.failPullRequestWith;
    const base = {
      number,
      title: `PR ${number}`,
      body: 'Summary',
      author: github.prAuthor,
      state: 'open',
      merged: false,
      draft: false,
      headSha,
      headRef: 'feature/change',
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
    if (github.omitLabelsField) return base;
    return {
      ...base,
      labelsKnown: github.currentLabelsKnown,
      labels: github.currentLabels,
    };
  };
}

function build({
  repo = AXLE_REPO,
  files = ['docs/guide.md'],
  answer = {
    verdict: 'request_changes',
    summary: 'Found an issue to address.',
    findings: ['[blocking] missing input check', 'nit: shorten helper name'],
    no_blockers: false,
  },
  labels = [],
  labelsKnown = true,
  prAuthor = 'contributor',
  prCommits = [],
  auto = true,
  llmKey = 'synthetic-reviewer-key',
  requireIndependentVerification = false,
  reviewAllSources = false,
  autoMerge = {},
  priorReviews = [],
  lessons = null,
  directives = null,
  delegatedFollowup = null,
  chat = null,
  configOverrides = {},
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHubApp({
    files,
    diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
    slug: FLEET_SLUG,
    prAuthor,
  });
  github.prCommits = prCommits;
  makePullReader(github, { labels, labelsKnown });

  const reviewerGithub = new FakeGitHubApp({
    slug: REVIEWER_SLUG,
    prAuthor,
  });
  reviewerGithub.priorReviews = priorReviews;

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
      llmProxyUrl: 'http://llm-proxy.invalid:4000',
      hubSlug: 'hub',
      requireIndependentVerification,
      reviewAllSources,
      autoMerge,
      sweepRepos: [repo],
      ...configOverrides,
    },
    fetchImpl: llm.fetchImpl,
    lessons,
    directives,
    delegatedFollowup,
    chat,
  });

  return { pool, audit, github, reviewerGithub, llm, reviews };
}

test('DEFAULT_ADVISORY_TIER_REPO targets brightwire-ai/axle and classifyAdvisoryTierLabels fails closed', () => {
  assert.equal(DEFAULT_ADVISORY_TIER_REPO, AXLE_REPO);

  assert.deepEqual(classifyAdvisoryTierLabels(['tier:green']), {
    advisory: true,
    tier: 'tier:green',
    reason: 'advisory_tier',
  });
  assert.deepEqual(classifyAdvisoryTierLabels(['tier:yellow']), {
    advisory: true,
    tier: 'tier:yellow',
    reason: 'advisory_tier',
  });
  assert.deepEqual(classifyAdvisoryTierLabels(['src:hub', 'Tier:Green', 'docs']), {
    advisory: true,
    tier: 'tier:green',
    reason: 'advisory_tier',
  });
  assert.deepEqual(classifyAdvisoryTierLabels([{ name: 'tier:yellow' }]), {
    advisory: true,
    tier: 'tier:yellow',
    reason: 'advisory_tier',
  });
  assert.deepEqual(classifyAdvisoryTierLabels(['tier:green', 'tier:green']), {
    advisory: true,
    tier: 'tier:green',
    reason: 'advisory_tier',
  });

  assert.deepEqual(classifyAdvisoryTierLabels(['tier:red']), {
    advisory: false,
    tier: 'tier:red',
    reason: 'tier_red',
  });
  assert.deepEqual(classifyAdvisoryTierLabels([]), {
    advisory: false,
    tier: null,
    reason: 'unlabeled',
  });
  assert.deepEqual(classifyAdvisoryTierLabels(['bug', 'docs']), {
    advisory: false,
    tier: null,
    reason: 'unlabeled',
  });

  for (const conflicting of [
    ['tier:green', 'tier:red'],
    ['tier:yellow', 'tier:red'],
    ['tier:green', 'tier:yellow', 'tier:red'],
  ]) {
    assert.deepEqual(
      classifyAdvisoryTierLabels(conflicting),
      { advisory: false, tier: 'tier:red', reason: 'conflicting_tier_labels' },
      JSON.stringify(conflicting),
    );
  }
  assert.deepEqual(classifyAdvisoryTierLabels(['tier:green', 'tier:yellow']), {
    advisory: false,
    tier: null,
    reason: 'conflicting_tier_labels',
  });

  assert.deepEqual(classifyAdvisoryTierLabels(['tier:custom']), {
    advisory: false,
    tier: 'tier:custom',
    reason: 'unknown_tier',
  });
  assert.deepEqual(classifyAdvisoryTierLabels(null), {
    advisory: false,
    tier: null,
    reason: 'labels_unavailable',
  });
  assert.deepEqual(classifyAdvisoryTierLabels(undefined), {
    advisory: false,
    tier: null,
    reason: 'labels_unavailable',
  });
});

test('composeReviewBody includes advisory note only when advisoryTier is set', () => {
  const plain = composeReviewBody({
    display: 'Governance Reviewer',
    persona: 'governance',
    model: 'example-model',
    runnerId: 'runner-1234',
    reviewId: 'review-1234',
    summary: 'Summary text.',
    findings: ['[blocking] defect'],
    routine: true,
  });
  assert.ok(!plain.includes('Advisory review'));

  const advisory = composeReviewBody({
    display: 'Governance Reviewer',
    persona: 'governance',
    model: 'example-model',
    runnerId: 'runner-1234',
    reviewId: 'review-1234',
    summary: 'Summary text.',
    findings: ['[blocking] defect'],
    routine: true,
    advisoryTier: 'tier:green',
  });
  assert.match(advisory, /Advisory review \(tier:green\)/);
  assert.match(advisory, /Summary text\./);
  assert.match(advisory, /- \[blocking\] defect/);
});

test('brightwire-ai/axle tier:green: auto request_changes posts COMMENT from same reviewer identity with findings and advisory note', async () => {
  const { audit, github, reviewerGithub, reviews } = build({
    labels: ['src:hub', 'tier:green'],
  });
  const review = await reviews.requestForRunner({
    id: 'runner-0001',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });

  assert.equal(review.verdict, 'comment');
  assert.equal(review.status, 'commented');
  assert.equal(review.postedAs, 'review');

  assert.equal(github.reviews.length, 0, 'fleet App must not post when reviewer App is configured');
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.reviews[0].event, 'COMMENT');
  assert.match(reviewerGithub.reviews[0].body, /Advisory review \(tier:green\)/);
  assert.match(reviewerGithub.reviews[0].body, /Found an issue to address\./);
  assert.match(reviewerGithub.reviews[0].body, /- \[blocking\] missing input check/);
  assert.match(reviewerGithub.reviews[0].body, /- nit: shorten helper name/);

  const posted = audit.events.find((e) => e.event === 'review.posted');
  assert.ok(posted);
  assert.equal(posted.data.verdict, 'comment');
  assert.equal(posted.data.postedAs, 'review');
  assert.equal(posted.data.downgraded, true);
  assert.equal(posted.data.downgradedReason, 'advisory_tier');
  assert.equal(posted.data.advisory, true);
  assert.equal(posted.data.advisoryTier, 'tier:green');
  assert.equal(posted.data.originalVerdict, 'request_changes');
  assert.equal(posted.data.noBlockers, false);
  assert.equal(posted.data.dismissEligible, false);
});

test('brightwire-ai/axle tier:yellow: direct request_changes and blocking-upgraded comment post advisory COMMENT', async () => {
  const manual = build({
    labels: ['tier:yellow'],
    auto: false,
    llmKey: '',
  });
  const requested = await manual.reviews.requestManual({
    repo: AXLE_REPO,
    prNumber: PR_NUMBER,
    actor: 'hub-agent:ops',
    principal: PRINCIPAL,
  });
  const decided = await manual.reviews.decide(
    requested.id,
    { event: 'request_changes', body: 'Manual finding stays visible.' },
    { kind: 'hub-agent', persona: 'governance' },
  );
  assert.equal(decided.verdict, 'comment');
  assert.equal(decided.status, 'commented');
  assert.equal(manual.reviewerGithub.reviews.length, 1);
  assert.equal(manual.reviewerGithub.reviews[0].event, 'COMMENT');
  assert.match(manual.reviewerGithub.reviews[0].body, /Advisory review \(tier:yellow\)/);
  assert.match(manual.reviewerGithub.reviews[0].body, /Manual finding stays visible\./);

  const upgraded = build({
    labels: ['tier:yellow'],
    answer: {
      verdict: 'comment',
      summary: 'One defect noted.',
      findings: ['[blocking] null dereference on empty payload'],
      no_blockers: false,
    },
  });
  const autoReview = await upgraded.reviews.requestForRunner({
    id: 'runner-0002',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(autoReview.verdict, 'comment');
  assert.equal(autoReview.status, 'commented');
  assert.equal(upgraded.reviewerGithub.reviews[0].event, 'COMMENT');
  assert.match(upgraded.reviewerGithub.reviews[0].body, /Advisory review \(tier:yellow\)/);
  assert.match(
    upgraded.reviewerGithub.reviews[0].body,
    /- \[blocking\] null dereference on empty payload/,
  );
});

test('brightwire-ai/axle tier:red: keeps REQUEST_CHANGES and posts independent-review failure', async () => {
  const { audit, reviewerGithub, reviews } = build({
    labels: ['tier:red'],
    requireIndependentVerification: true,
    reviewAllSources: true,
  });
  const review = await reviews.requestForRunner({
    id: 'runner-0003',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });

  assert.equal(review.verdict, 'request_changes');
  assert.equal(review.status, 'changes-requested');
  assert.equal(reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');
  assert.ok(!reviewerGithub.reviews[0].body.includes('Advisory review'));

  const posted = audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.verdict, 'request_changes');
  assert.equal(posted.data.advisory, undefined);

  const states = reviewerGithub.statuses.map((s) => s.state);
  assert.deepEqual(states, ['pending', 'failure']);
  assert.equal(reviewerGithub.statuses[1].context, INDEPENDENT_REVIEW_CONTEXT);
});

test('brightwire-ai/axle unlabeled PR fails closed to REQUEST_CHANGES', async () => {
  for (const labels of [[], ['docs', 'src:hub']]) {
    const { reviewerGithub, reviews } = build({ labels });
    const review = await reviews.requestForRunner({
      id: 'runner-0004',
      slug: 'hub',
      repo: AXLE_REPO,
      pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
    });
    assert.equal(review.verdict, 'request_changes', JSON.stringify(labels));
    assert.equal(review.status, 'changes-requested', JSON.stringify(labels));
    assert.equal(reviewerGithub.reviews[0].event, 'REQUEST_CHANGES', JSON.stringify(labels));
    assert.ok(!reviewerGithub.reviews[0].body.includes('Advisory review'));
  }
});

test('brightwire-ai/axle conflicting labels fail closed to REQUEST_CHANGES', async () => {
  for (const labels of [
    ['tier:green', 'tier:red'],
    ['tier:yellow', 'tier:red'],
    ['tier:green', 'tier:yellow'],
  ]) {
    const { reviewerGithub, reviews } = build({ labels });
    const review = await reviews.requestForRunner({
      id: 'runner-0005',
      slug: 'hub',
      repo: AXLE_REPO,
      pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
    });
    assert.equal(review.verdict, 'request_changes', JSON.stringify(labels));
    assert.equal(review.status, 'changes-requested', JSON.stringify(labels));
    assert.equal(reviewerGithub.reviews[0].event, 'REQUEST_CHANGES', JSON.stringify(labels));
  }
});

test('brightwire-ai/axle label lookup failure or unknown labels fail closed to REQUEST_CHANGES', async () => {
  const throwing = build({ labels: ['tier:green'], auto: false, llmKey: '' });
  const r1 = await throwing.reviews.requestManual({
    repo: AXLE_REPO,
    prNumber: PR_NUMBER,
    actor: 'hub-agent:ops',
    principal: PRINCIPAL,
  });
  throwing.github.failPullRequestWith = new Error('github 502');
  const d1 = await throwing.reviews.decide(
    r1.id,
    { event: 'request_changes', body: 'Defect found.' },
    { kind: 'hub-agent', persona: 'governance' },
  );
  assert.equal(d1.verdict, 'request_changes');
  assert.equal(throwing.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');

  const unknown = build({ labels: ['tier:green'], labelsKnown: false });
  const r2 = await unknown.reviews.requestForRunner({
    id: 'runner-0006',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(r2.verdict, 'request_changes');
  assert.equal(unknown.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');

  const omitted = build({ labels: ['tier:green'] });
  omitted.github.omitLabelsField = true;
  const r3 = await omitted.reviews.requestForRunner({
    id: 'runner-0007',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(r3.verdict, 'request_changes');
  assert.equal(omitted.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');
});

test('labels are read fresh from GitHub at posting time', async () => {
  // Initially tier:green during diff read, relabeled tier:red before posting.
  const toRed = build({ labels: ['tier:green'] });
  const origDiff1 = toRed.github.pullRequestDiff.bind(toRed.github);
  toRed.github.pullRequestDiff = async (...args) => {
    const out = await origDiff1(...args);
    toRed.github.currentLabels = ['tier:red'];
    return out;
  };
  const r1 = await toRed.reviews.requestForRunner({
    id: 'runner-0008',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(r1.verdict, 'request_changes');
  assert.equal(toRed.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');

  // Initially unlabeled during diff read, labeled tier:green before posting.
  const toGreen = build({ labels: [] });
  const origDiff2 = toGreen.github.pullRequestDiff.bind(toGreen.github);
  toGreen.github.pullRequestDiff = async (...args) => {
    const out = await origDiff2(...args);
    toGreen.github.currentLabels = ['tier:green'];
    return out;
  };
  const r2 = await toGreen.reviews.requestForRunner({
    id: 'runner-0009',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(r2.verdict, 'comment');
  assert.equal(toGreen.reviewerGithub.reviews[0].event, 'COMMENT');
  assert.match(toGreen.reviewerGithub.reviews[0].body, /Advisory review \(tier:green\)/);
});

test('advisory findings do not block via independent-review, reconciliation, kickback, self-dismiss, followup, or auto-merge', async () => {
  const filedLessons = [];
  const createdDirectives = [];
  const followupEvents = [];
  const chatPosts = [];

  const { github, reviewerGithub, reviews } = build({
    labels: ['tier:green'],
    requireIndependentVerification: true,
    reviewAllSources: false,
    autoMerge: { [AXLE_REPO]: { paths: ['docs/**'], method: 'squash', waitSeconds: 0 } },
    priorReviews: [
      {
        id: 101,
        author: REVIEWER_LOGIN,
        state: 'CHANGES_REQUESTED',
        body: 'earlier blocker',
        submittedAt: '2026-01-01T00:00:00Z',
        commitId: SHA_OLD,
        url: `${PR_URL}#pullrequestreview-101`,
      },
    ],
    lessons: {
      file: async (...args) => {
        filedLessons.push(args);
      },
    },
    directives: {
      list: async () => [],
      create: async (...args) => {
        createdDirectives.push(args);
      },
    },
    delegatedFollowup: {
      handleReviewWebhook: async (ev) => {
        followupEvents.push(ev);
      },
    },
    chat: {
      enabled: true,
      post: async (msg) => {
        chatPosts.push(msg);
      },
    },
  });

  // Fail commits lookup at creation so initial status is pending with lookupFailedAtCreation: true.
  github.pullRequestCommits = async () => {
    throw new Error('commits lookup failed');
  };
  const requested = await reviews.requestManual({
    repo: AXLE_REPO,
    prNumber: PR_NUMBER,
    actor: 'hub-agent:ops',
    principal: PRINCIPAL,
  });
  await reviews.settle();
  await new Promise((r) => setImmediate(r));

  // Only the creation-time pending status exists; neither failure nor success was posted.
  assert.deepEqual(
    reviewerGithub.statuses.map((s) => s.state),
    ['pending'],
  );
  assert.equal(requested.verdict, 'comment');
  assert.equal(requested.status, 'commented');
  assert.equal(reviewerGithub.reviews[0].event, 'COMMENT');

  // Recover commits lookup and run reconciliation: still neither failure nor success.
  github.pullRequestCommits = async () => [];
  const rec = await reviews.reconcileIndependentReviewStatus(requested, { liveHeadSha: SHA_A });
  assert.equal(rec?.action, 'keep-pending');
  assert.deepEqual(
    reviewerGithub.statuses.map((s) => s.state),
    ['pending'],
  );

  // Earlier blocking review was NOT dismissed by advisory findings.
  assert.equal(reviewerGithub.dismissals.length, 0);
  // Kickback lesson and author wake did NOT fire.
  assert.equal(filedLessons.length, 0);
  assert.equal(createdDirectives.length, 0);
  // Delegated follow-up saw COMMENT, not REQUEST_CHANGES.
  assert.equal(followupEvents.length, 1);
  assert.equal(followupEvents[0].state, 'COMMENT');
  // Chat message notes advisory tier.
  assert.equal(chatPosts.length, 1);
  assert.match(chatPosts[0], /advisory for tier:green/);
  // No auto-merge occurred.
  assert.equal(requested.merge ?? null, null);
  assert.equal(github.merges?.length || 0, 0);
});

test('approvals, plain comments, other repositories, and tenant reviews are unchanged', async () => {
  // 1. Approval on brightwire-ai/axle with tier:green stays APPROVE and posts success.
  const approved = build({
    labels: ['tier:green'],
    requireIndependentVerification: true,
    reviewAllSources: true,
    answer: {
      verdict: 'approve',
      summary: 'All good.',
      findings: [],
      no_blockers: true,
    },
  });
  // Use a recognized model family for independent verification.
  approved.reviews.fetch = fakeLlm(
    {
      verdict: 'approve',
      summary: 'All good.',
      findings: [],
      no_blockers: true,
    },
    { model: 'anthropic/claude-x' },
  ).fetchImpl;
  const rApprove = await approved.reviews.requestForRunner({
    id: 'runner-0010',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(rApprove.verdict, 'approve');
  assert.equal(approved.reviewerGithub.reviews[0].event, 'APPROVE');
  assert.deepEqual(
    approved.reviewerGithub.statuses.map((s) => s.state),
    ['pending', 'success'],
  );

  // 2. Plain comment on brightwire-ai/axle with tier:green has no advisory note.
  const commented = build({
    labels: ['tier:green'],
    answer: {
      verdict: 'comment',
      summary: 'Just a question.',
      findings: ['nit: clarify sentence'],
      no_blockers: true,
    },
  });
  const rComment = await commented.reviews.requestForRunner({
    id: 'runner-0011',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(rComment.verdict, 'comment');
  assert.equal(commented.reviewerGithub.reviews[0].event, 'COMMENT');
  assert.ok(!commented.reviewerGithub.reviews[0].body.includes('Advisory review'));

  // 3. Other repository with tier:green stays REQUEST_CHANGES.
  const other = build({
    repo: OTHER_REPO,
    labels: ['tier:green'],
  });
  const rOther = await other.reviews.requestForRunner({
    id: 'runner-0012',
    slug: 'hub',
    repo: OTHER_REPO,
    pr: {
      url: `https://github.com/${OTHER_REPO}/pull/${PR_NUMBER}`,
      number: PR_NUMBER,
      sha: SHA_A,
    },
  });
  assert.equal(rOther.verdict, 'request_changes');
  assert.equal(other.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');

  // 4. Tenant review on brightwire-ai/axle with tier:green stays REQUEST_CHANGES.
  const tenant = build({
    repo: TENANT_REPO,
    labels: ['tier:green'],
    auto: false,
    llmKey: '',
  });
  const { rows: inserted } = await tenant.pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, head_sha)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8) RETURNING id`,
    ['rev-tenant-001', 'runner-0013', 'tenant-a', AXLE_REPO, PR_NUMBER, PR_URL, true, SHA_A],
  );
  const dTenant = await tenant.reviews.decide(
    inserted[0].id,
    { event: 'request_changes', body: 'Tenant reviewer requests changes.' },
    { kind: 'tenant', slug: 'tenant-a', persona: 'reviewer' },
  );
  assert.equal(dTenant.verdict, 'request_changes');
  assert.equal(tenant.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');
});

test('advisoryTierRepo config is ignored: other repo stays blocking and brightwire-ai/axle stays advisory', async () => {
  const other = build({
    repo: OTHER_REPO,
    labels: ['tier:green'],
    configOverrides: { advisoryTierRepo: OTHER_REPO },
  });
  assert.equal(other.reviews.isAdvisoryTierRepo(OTHER_REPO), false);
  assert.equal(other.reviews.isAdvisoryTierRepo(AXLE_REPO), true);

  const rOther = await other.reviews.requestForRunner({
    id: 'runner-0014',
    slug: 'hub',
    repo: OTHER_REPO,
    pr: {
      url: `https://github.com/${OTHER_REPO}/pull/${PR_NUMBER}`,
      number: PR_NUMBER,
      sha: SHA_A,
    },
  });
  assert.equal(rOther.verdict, 'request_changes');
  assert.equal(rOther.status, 'changes-requested');
  assert.equal(other.reviewerGithub.reviews[0].event, 'REQUEST_CHANGES');
  assert.ok(!other.reviewerGithub.reviews[0].body.includes('Advisory review'));

  const axle = build({
    repo: AXLE_REPO,
    labels: ['tier:green'],
    configOverrides: { advisoryTierRepo: OTHER_REPO },
  });
  const rAxle = await axle.reviews.requestForRunner({
    id: 'runner-0015',
    slug: 'hub',
    repo: AXLE_REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(rAxle.verdict, 'comment');
  assert.equal(rAxle.status, 'commented');
  assert.equal(axle.reviewerGithub.reviews[0].event, 'COMMENT');
  assert.match(axle.reviewerGithub.reviews[0].body, /Advisory review \(tier:green\)/);

  const emptyOverride = build({
    repo: AXLE_REPO,
    labels: ['tier:green'],
    configOverrides: { advisoryTierRepo: '' },
  });
  assert.equal(emptyOverride.reviews.isAdvisoryTierRepo(AXLE_REPO), true);
});
