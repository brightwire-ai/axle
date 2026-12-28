// Wiring tests for reconciling `axle/independent-review` statuses that were
// posted pending only because pullRequestCommits failed at creation (Refs #2767).
// All fixtures are synthetic: no network, no real repository or identity names.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditStream } from '../src/audit.js';
import { INDEPENDENT_REVIEW_CONTEXT } from '../src/independent-review.js';
import { RECONCILE_ACTIONS } from '../src/review-status-reconcile.js';
import { RECONCILE_CLAIM_TTL_MS, Reviews } from '../src/reviews.js';
import { FakeAudit, FakeGitHubApp, FakeObjects, MemPool } from './fakes.js';

const REPO = 'org/repo';
const PR_NUMBER = 7;
const PR_URL = `https://example.invalid/${REPO}/pull/${PR_NUMBER}`;
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const FLEET_SLUG = 'fleet-app';
const FLEET_BOT = `${FLEET_SLUG}[bot]`;
const REVIEWER_SLUG = 'reviewer-app';
const PRINCIPAL = { kind: 'hub', persona: 'poller' };

function fakeLlm(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'anthropic/claude-x',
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

function build({
  files = ['docs/guide.md'],
  answer = { verdict: 'approve', summary: 'Looks good.', findings: [] },
  auto = true,
  llmKey = 'synthetic-reviewer-key',
  prAuthor = 'contributor',
  prCommits = [],
  headSha = SHA_A,
  requireIndependentVerification = true,
  reviewAllSources = false,
  sweepRepos = [REPO],
  reviewerGithub = undefined,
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
  github.heads = { [PR_NUMBER]: headSha };
  github.pullRequest = async (repo, number) => ({
    number,
    title: `PR ${number}`,
    body: '',
    author: github.prAuthor,
    state: 'open',
    merged: false,
    draft: false,
    headSha: github.heads[number] ?? headSha,
    headRef: 'feature/change',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://example.invalid/${repo}/pull/${number}`,
  });
  github.listPullRequests = async (repo) =>
    repo === REPO
      ? [
          {
            number: PR_NUMBER,
            draft: false,
            author: github.prAuthor,
            state: 'open',
            url: PR_URL,
          },
        ]
      : [];

  const reviewer =
    reviewerGithub === undefined ? new FakeGitHubApp({ slug: REVIEWER_SLUG }) : reviewerGithub;
  const llm = fakeLlm(answer);

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: reviewer,
    config: {
      routinePaths: ['docs/**'],
      auto,
      llmKey,
      model: 'reviewer',
      persona: 'governance',
      display: 'Reviewer — Governance',
      llmProxyUrl: 'http://llm-proxy.invalid:4000',
      hubSlug: 'hub',
      sweepRepos,
      requireIndependentVerification,
      reviewAllSources,
    },
    fetchImpl: llm.fetchImpl,
  });

  return { pool, audit, github, reviewer, llm, reviews };
}

function failCommitsLookup(github, message = 'commits endpoint unavailable') {
  github.pullRequestCommits = async () => {
    throw new Error(message);
  };
}

function recoverCommitsLookup(github, commits = []) {
  github.pullRequestCommits = async () => commits;
}

function statusPostedEvents(audit, reviewId = null) {
  return audit.events.filter(
    (e) => e.event === 'review.status-posted' && (!reviewId || e.subject === reviewId),
  );
}

function sortStatusPostedBySeq(events) {
  return [...events].sort((a, b) => {
    const aCreation =
      a.data?.state === 'pending' && a.data?.lookupFailedAtCreation === true ? 0 : 1;
    const bCreation =
      b.data?.state === 'pending' && b.data?.lookupFailedAtCreation === true ? 0 : 1;
    if (aCreation !== bCreation) return aCreation - bCreation;
    const sa = Number(a.data?.reconcileSeq) || 0;
    const sb = Number(b.data?.reconcileSeq) || 0;
    if (sa !== sb) return sa - sb;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

test('creation with pullRequestCommits throwing posts pending and records lookupFailedAtCreation: true', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  assert.equal(reviewer.statuses.length, 1);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[0].sha, SHA_A);
  assert.equal(reviewer.statuses[0].context, INDEPENDENT_REVIEW_CONTEXT);

  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].data.state, 'pending');
  assert.equal(posted[0].data.sha, SHA_A);
  assert.equal(posted[0].data.lookupFailedAtCreation, true);
});

test('creation for real runner work and non-runner work records no lookupFailedAtCreation field', async () => {
  // 1. Runner row (runnerId set)
  const runnerCase = build({ auto: false, llmKey: '' });
  failCommitsLookup(runnerCase.github);
  const runnerReview = await runnerCase.reviews.requestForRunner({
    id: 'runner-0001',
    slug: 'hub',
    repo: REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  const runnerEvents = statusPostedEvents(runnerCase.audit, runnerReview.id);
  assert.equal(runnerEvents.length, 1);
  assert.equal(runnerEvents[0].data.state, 'pending');
  assert.equal(Object.hasOwn(runnerEvents[0].data, 'lookupFailedAtCreation'), false);

  // 2. Fleet bot authored PR without runnerId
  const botCase = build({ auto: false, llmKey: '', prAuthor: FLEET_BOT });
  failCommitsLookup(botCase.github);
  const botReview = await botCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  const botEvents = statusPostedEvents(botCase.audit, botReview.id);
  assert.equal(botEvents.length, 1);
  assert.equal(botEvents[0].data.state, 'pending');
  assert.equal(Object.hasOwn(botEvents[0].data, 'lookupFailedAtCreation'), false);

  // 3. Runner commit present in readable commit list without runnerId
  const commitCase = build({
    auto: false,
    llmKey: '',
    prCommits: [{ sha: SHA_A, authorLogin: FLEET_BOT, committerLogin: FLEET_BOT }],
  });
  const commitReview = await commitCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  const commitEvents = statusPostedEvents(commitCase.audit, commitReview.id);
  assert.equal(commitEvents.length, 1);
  assert.equal(commitEvents[0].data.state, 'pending');
  assert.equal(Object.hasOwn(commitEvents[0].data, 'lookupFailedAtCreation'), false);

  // 4. Non-runner PR posts success with no lookupFailedAtCreation field
  const nonRunnerCase = build({
    auto: false,
    llmKey: '',
    prCommits: [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }],
  });
  const nonRunnerReview = await nonRunnerCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  const nonRunnerEvents = statusPostedEvents(nonRunnerCase.audit, nonRunnerReview.id);
  assert.equal(nonRunnerEvents.length, 1);
  assert.equal(nonRunnerEvents[0].data.state, 'success');
  assert.equal(Object.hasOwn(nonRunnerEvents[0].data, 'lookupFailedAtCreation'), false);
});

test('isRunnerWork preserves existing boolean results for all inputs', async () => {
  const { github, reviews } = build({ auto: false, llmKey: '' });
  const baseReview = { id: 'rev-bool', repo: REPO, prNumber: PR_NUMBER };

  assert.equal(await reviews.isRunnerWork({ ...baseReview, runnerId: 'r-1' }, 'contributor'), true);
  assert.equal(await reviews.isRunnerWork(baseReview, FLEET_BOT), true);

  recoverCommitsLookup(github, [{ sha: SHA_A, authorLogin: FLEET_BOT, committerLogin: FLEET_BOT }]);
  assert.equal(await reviews.isRunnerWork(baseReview, 'contributor'), true);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);
  assert.equal(await reviews.isRunnerWork(baseReview, 'contributor'), false);

  failCommitsLookup(github);
  assert.equal(await reviews.isRunnerWork(baseReview, 'contributor'), true);

  const origBotLogin = github.botLogin;
  github.botLogin = async () => {
    throw new Error('app lookup failed');
  };
  assert.equal(await reviews.isRunnerWork(baseReview, 'other[bot]'), true);
  github.botLogin = origBotLogin;
});

test('reported case: lookup failed at creation, recovered non-runner, independent approve finalizes success at verdict time', async () => {
  const { audit, github, reviewer, reviews } = build({
    auto: true,
    answer: { verdict: 'approve', summary: 'Clean change.', findings: [] },
  });

  // Fail during creation, recover before the verdict path calls classifyRunnerWork.
  let commitCalls = 0;
  github.pullRequestCommits = async () => {
    commitCalls += 1;
    if (commitCalls === 1) throw new Error('temporary 503');
    return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
  };

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  assert.equal(review.status, 'approved');
  assert.equal(review.verdict, 'approve');
  assert.equal(review.postedAs, 'review');

  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[0].sha, SHA_A);
  assert.equal(reviewer.statuses[1].state, 'success');
  assert.equal(reviewer.statuses[1].sha, SHA_A);
  assert.equal(reviewer.statuses[1].description, 'Independent review approved this sha');

  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].data.lookupFailedAtCreation, true);
  assert.equal(posted[1].data.state, 'success');
  assert.equal(posted[1].data.reconciled, true);
  assert.equal(posted[1].data.reason, 'independent-approval');
});

test('recovered runner work with approval finalizes success; without a verdict stays pending', async () => {
  // With approval
  const approvedCase = build({
    auto: true,
    answer: { verdict: 'approve', summary: 'Looks solid.', findings: [] },
  });
  let calls = 0;
  approvedCase.github.pullRequestCommits = async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary 503');
    return [{ sha: SHA_A, authorLogin: FLEET_BOT, committerLogin: FLEET_BOT }];
  };
  const approved = await approvedCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  assert.equal(approved.postedAs, 'review');
  assert.equal(approvedCase.reviewer.statuses.length, 2);
  assert.equal(approvedCase.reviewer.statuses[1].state, 'success');
  assert.equal(statusPostedEvents(approvedCase.audit, approved.id)[1].data.reconciled, true);

  // Without a verdict
  const pendingCase = build({ auto: false, llmKey: '' });
  failCommitsLookup(pendingCase.github);
  const pending = await pendingCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  recoverCommitsLookup(pendingCase.github, [
    { sha: SHA_A, authorLogin: FLEET_BOT, committerLogin: FLEET_BOT },
  ]);
  const decision = await pendingCase.reviews.reconcileIndependentReviewStatus(pending, {
    liveHeadSha: SHA_A,
  });
  assert.deepEqual(decision, {
    action: RECONCILE_ACTIONS.KEEP_PENDING,
    state: null,
    reason: 'no-verdict',
  });
  assert.equal(pendingCase.reviewer.statuses.length, 1);
  assert.equal(pendingCase.reviewer.statuses[0].state, 'pending');
});

test('recovered non-runner without a verdict stays pending and manufactures no approval', async () => {
  const { github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);
  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);
  const decision = await reviews.reconcileIndependentReviewStatus(review, {
    liveHeadSha: SHA_A,
  });

  assert.deepEqual(decision, {
    action: RECONCILE_ACTIONS.KEEP_PENDING,
    state: null,
    reason: 'no-verdict',
  });
  assert.equal(reviewer.statuses.length, 1);
  assert.equal(reviewer.statuses[0].state, 'pending');
});

test('request_changes posted as review on the same sha finalizes failure', async () => {
  const { audit, github, reviewer, reviews } = build({
    auto: true,
    answer: {
      verdict: 'request_changes',
      summary: 'Missing validation.',
      findings: ['Check bounds'],
    },
  });
  let calls = 0;
  github.pullRequestCommits = async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary 503');
    return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
  };

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  assert.equal(review.status, 'changes-requested');
  assert.equal(review.verdict, 'request_changes');
  assert.equal(review.postedAs, 'review');

  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[1].state, 'failure');
  assert.equal(reviewer.statuses[1].sha, SHA_A);
  assert.equal(reviewer.statuses[1].description, 'Independent review requested changes');

  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted[1].data.reconciled, true);
  assert.equal(posted[1].data.reason, 'independent-changes-requested');
});

test('approve posted as comment stays pending', async () => {
  // Self-review scenario: fleet and reviewer share the PR author identity so postedAs is 'comment'.
  const { audit, github, reviewer, reviews } = build({
    auto: true,
    prAuthor: `${REVIEWER_SLUG}[bot]`,
    answer: { verdict: 'approve', summary: 'Self review.', findings: [] },
  });
  let calls = 0;
  github.pullRequestCommits = async () => {
    calls += 1;
    if (calls === 1) throw new Error('temporary 503');
    return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
  };

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  assert.equal(review.verdict, 'approve');
  assert.equal(review.postedAs, 'comment');
  assert.equal(reviewer.statuses.length, 1);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(statusPostedEvents(audit, review.id).length, 1);
});

test('head moved before verdict posts no reconciled status on either sha', async () => {
  const { audit, github, reviewer, reviews } = build({
    auto: false,
    llmKey: '',
    headSha: SHA_A,
  });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  // Head moves to SHA_B before verdict is posted for SHA_A.
  github.heads[PR_NUMBER] = SHA_B;
  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  await reviews.postAndRecord(review, {
    verdict: 'approve',
    summary: 'Approved old head.',
    findings: [],
    model: 'synthetic/reviewer-model',
    reviewer: { persona: 'governance', actor: 'hub-agent:governance', display: 'Reviewer' },
    actor: 'hub-agent:governance',
  });

  assert.equal(reviewer.statuses.length, 1);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[0].sha, SHA_A);
  assert.equal(statusPostedEvents(audit, review.id).length, 1);
});

test('lookup fails again at verdict time: stays pending; later sweep after recovery finalizes success', async () => {
  const { audit, github, reviewer, reviews } = build({
    auto: true,
    answer: { verdict: 'approve', summary: 'Clean change.', findings: [] },
  });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  assert.equal(review.status, 'approved');
  assert.equal(review.verdict, 'approve');
  assert.equal(review.postedAs, 'review');
  // Must stay pending because lookup failed again — must NOT fall through to existing block.
  assert.equal(reviewer.statuses.length, 1);
  assert.equal(reviewer.statuses[0].state, 'pending');

  // Recover and sweep on unchanged head.
  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);
  await reviews.sweepOpenPulls();

  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[1].state, 'success');
  assert.equal(reviewer.statuses[1].sha, SHA_A);
  assert.equal(statusPostedEvents(audit, review.id)[1].data.reconciled, true);
  assert.equal(statusPostedEvents(audit, review.id)[1].data.reason, 'independent-approval');
});

test('status publication fails once: review.status-failed recorded; next sweep posts once; repeat sweeps are idempotent', async () => {
  const retryCase = build({
    auto: true,
    answer: { verdict: 'approve', summary: 'Looks good.', findings: [] },
  });
  let retryCommitCalls = 0;
  retryCase.github.pullRequestCommits = async () => {
    retryCommitCalls += 1;
    if (retryCommitCalls === 1) throw new Error('temporary 503');
    return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
  };
  const baseStatus = retryCase.reviewer.createCommitStatus.bind(retryCase.reviewer);
  let statusCalls = 0;
  retryCase.reviewer.createCommitStatus = async (repo, sha, input) => {
    statusCalls += 1;
    if (statusCalls === 2) {
      const err = new Error('status api 502');
      err.status = 502;
      throw err;
    }
    return baseStatus(repo, sha, input);
  };

  const retryReview = await retryCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  assert.equal(retryReview.status, 'approved');
  assert.equal(retryCase.reviewer.statuses.length, 1);
  assert.equal(retryCase.reviewer.statuses[0].state, 'pending');
  const failed = retryCase.audit.events.filter(
    (e) => e.event === 'review.status-failed' && e.subject === retryReview.id,
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.state, 'success');
  assert.equal(failed[0].data.status, 502);

  // Next sweep retries and posts success once.
  await retryCase.reviews.sweepOpenPulls();
  assert.equal(retryCase.reviewer.statuses.length, 2);
  assert.equal(retryCase.reviewer.statuses[1].state, 'success');
  assert.equal(retryCase.reviewer.statuses[1].sha, SHA_A);

  // Two more sweeps after finalization post no duplicate.
  await retryCase.reviews.sweepOpenPulls();
  await retryCase.reviews.sweepOpenPulls();
  assert.equal(retryCase.reviewer.statuses.length, 2);
  assert.equal(statusPostedEvents(retryCase.audit, retryReview.id).length, 2);
});

test('flag off, tenant review, and reviewAllSources post no reconciled status', async () => {
  // Flag off
  const flagOff = build({
    auto: true,
    requireIndependentVerification: false,
    answer: { verdict: 'approve', summary: 'Clean.', findings: [] },
  });
  failCommitsLookup(flagOff.github);
  const flagOffReview = await flagOff.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  recoverCommitsLookup(flagOff.github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);
  assert.equal(await flagOff.reviews.reconcileIndependentReviewStatus(flagOffReview), null);
  assert.equal(flagOff.reviewer.statuses, undefined);

  // Tenant review
  const tenant = build({ auto: false, llmKey: '', requireIndependentVerification: true });
  failCommitsLookup(tenant.github);
  const tenantReview = await tenant.reviews.requestForRunner({
    id: 'runner-tenant-1',
    slug: 'tenant-1',
    repo: REPO,
    pr: { url: PR_URL, number: PR_NUMBER, sha: SHA_A },
  });
  assert.equal(await tenant.reviews.reconcileIndependentReviewStatus(tenantReview), null);
  assert.equal(tenant.reviewer.statuses, undefined);

  // reviewAllSources enabled: creation pending has no lookupFailedAtCreation
  const allSources = build({
    auto: false,
    llmKey: '',
    requireIndependentVerification: true,
    reviewAllSources: true,
  });
  failCommitsLookup(allSources.github);
  const allReview = await allSources.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  assert.equal(allSources.reviewer.statuses.length, 1);
  assert.equal(allSources.reviewer.statuses[0].state, 'pending');
  assert.equal(
    Object.hasOwn(
      statusPostedEvents(allSources.audit, allReview.id)[0].data,
      'lookupFailedAtCreation',
    ),
    false,
  );
  assert.equal(await allSources.reviews.reconcileIndependentReviewStatus(allReview), null);
});

test('audit.list failure fails closed in postAndRecord; pullRequestState failure keeps pending without throwing', async () => {
  // audit.list throws on both the initial check and lock-held recheck in postAndRecord:
  // the review records as approved, but no terminal status is published while creation-time
  // lookup metadata cannot be read (status stays pending until reconciliation).
  const auditErrCase = build({
    auto: false,
    llmKey: '',
    prAuthor: FLEET_BOT,
  });
  const review1 = await auditErrCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  auditErrCase.audit.list = async () => {
    throw new Error('audit store unavailable');
  };
  const decided = await auditErrCase.reviews.postAndRecord(review1, {
    verdict: 'approve',
    summary: 'Approved.',
    findings: [],
    model: 'synthetic/reviewer-model',
    reviewer: { persona: 'governance', actor: 'hub-agent:governance', display: 'Reviewer' },
    actor: 'hub-agent:governance',
  });
  assert.equal(decided.status, 'approved');
  assert.equal(auditErrCase.reviewer.statuses.length, 1);
  assert.equal(auditErrCase.reviewer.statuses[0].state, 'pending');

  // pullRequestState throws during reconciliation
  const stateErrCase = build({
    auto: false,
    llmKey: '',
  });
  failCommitsLookup(stateErrCase.github);
  const review2 = await stateErrCase.reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await stateErrCase.pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review2.id],
  );
  stateErrCase.github.pullRequestState = async () => {
    throw new Error('pr state unavailable');
  };
  recoverCommitsLookup(stateErrCase.github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);
  const decision = await stateErrCase.reviews.reconcileIndependentReviewStatus(
    await stateErrCase.reviews.get(review2.id),
    { liveHeadSha: SHA_A },
  );
  assert.deepEqual(decision, {
    action: RECONCILE_ACTIONS.KEEP_PENDING,
    state: null,
    reason: 'lookup-failed',
  });
  assert.equal(stateErrCase.reviewer.statuses.length, 1);
  assert.equal(stateErrCase.reviewer.statuses[0].state, 'pending');
});

function createBarrier(count) {
  let arrived = 0;
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= count) release();
    await promise;
  };
}

class AdvisoryLockMemPool extends MemPool {
  constructor() {
    super();
    this.advisoryLocks = new Map();
    this.lockKeys = [];
    this.transactions = [];
    this.activeConnections = 0;
    this.openTransactions = 0;
  }

  async acquireAdvisoryLock(key) {
    this.lockKeys.push(key);
    const prev = this.advisoryLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.advisoryLocks.set(key, tail);
    await prev.catch(() => {});
    return () => {
      release();
      if (this.advisoryLocks.get(key) === tail) {
        this.advisoryLocks.delete(key);
      }
    };
  }

  async connect() {
    const heldReleases = [];
    let released = false;
    let inTx = false;
    const pool = this;
    pool.activeConnections += 1;
    const releaseLocks = () => {
      while (heldReleases.length) {
        heldReleases.pop()();
      }
    };
    return {
      async query(sql, args = []) {
        const s = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '');
        if (/^BEGIN$/i.test(s)) {
          pool.transactions.push('BEGIN');
          if (!inTx) {
            inTx = true;
            pool.openTransactions += 1;
          }
          return { rows: [], rowCount: 0 };
        }
        if (/^SELECT pg_advisory_xact_lock\(hashtextextended\(\$1, 0\)\)$/i.test(s)) {
          const release = await pool.acquireAdvisoryLock(String(args[0]));
          heldReleases.push(release);
          return { rows: [{ pg_advisory_xact_lock: '' }], rowCount: 1 };
        }
        if (/^(COMMIT|ROLLBACK)$/i.test(s)) {
          pool.transactions.push(s.toUpperCase());
          if (inTx) {
            inTx = false;
            pool.openTransactions -= 1;
          }
          releaseLocks();
          return { rows: [], rowCount: 0 };
        }
        return pool.query(sql, args);
      },
      release() {
        if (released) return;
        released = true;
        if (inTx) {
          inTx = false;
          pool.openTransactions -= 1;
        }
        pool.activeConnections -= 1;
        releaseLocks();
      },
    };
  }
}

test('two concurrent reconcileIndependentReviewStatus calls post exactly one terminal status and audit event', async () => {
  for (const scenario of [
    { status: 'approved', verdict: 'approve', expectedState: 'success' },
    { status: 'changes-requested', verdict: 'request_changes', expectedState: 'failure' },
  ]) {
    const { pool, audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
    failCommitsLookup(github);

    const review = await reviews.requestManual({
      repo: REPO,
      prNumber: PR_NUMBER,
      actor: 'hub:poller',
      principal: PRINCIPAL,
    });
    await pool.query(
      `UPDATE reviews SET status = $2, verdict = $3, posted_as = 'review' WHERE id = $1`,
      [review.id, scenario.status, scenario.verdict],
    );
    const decided = await reviews.get(review.id);

    const waitBoth = createBarrier(2);
    github.pullRequestCommits = async () => {
      await waitBoth();
      return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
    };

    const decisions = await Promise.all([
      reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A }),
      reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A }),
    ]);

    assert.equal(reviewer.statuses.length, 2);
    assert.equal(reviewer.statuses[0].state, 'pending');
    assert.equal(reviewer.statuses[1].state, scenario.expectedState);
    assert.equal(reviewer.statuses[1].sha, SHA_A);

    const posted = statusPostedEvents(audit, review.id);
    assert.equal(posted.length, 2);
    assert.equal(posted[0].data.lookupFailedAtCreation, true);
    assert.equal(posted[1].data.state, scenario.expectedState);
    assert.equal(posted[1].data.reconciled, true);

    const finalized = decisions.filter((d) => d?.action === RECONCILE_ACTIONS.FINALIZE);
    const skipped = decisions.filter((d) => d?.action === RECONCILE_ACTIONS.NONE);
    assert.equal(finalized.length, 1);
    assert.equal(finalized[0].state, scenario.expectedState);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, 'not-pending');
  }
});

test('concurrent sweepOpenPulls overlapping postAndRecord reconciliation posts exactly one terminal status', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let sweepPromise = null;
  let triggeredSweep = false;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    if (!triggeredSweep && input.state === 'success') {
      triggeredSweep = true;
      sweepPromise = reviews.sweepOpenPulls();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return baseStatus(repo, sha, input);
  };

  await reviews.postAndRecord(review, {
    verdict: 'approve',
    summary: 'Approved.',
    findings: [],
    model: 'synthetic/reviewer-model',
    reviewer: { persona: 'governance', actor: 'hub-agent:governance', display: 'Reviewer' },
    actor: 'hub-agent:governance',
  });
  assert.ok(sweepPromise, 'sweepOpenPulls should have been triggered during reconciliation');
  await sweepPromise;

  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[1].state, 'success');
  assert.equal(reviewer.statuses[1].sha, SHA_A);

  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].data.state, 'success');
  assert.equal(posted[1].data.reconciled, true);
});

test('sweepOpenPulls finalizing between review update and postAndRecord status check does not duplicate status', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [{ sha: SHA_A, authorLogin: FLEET_BOT, committerLogin: FLEET_BOT }]);

  const baseAppend = audit.append.bind(audit);
  let triggeredSweep = false;
  audit.append = async (record, ...rest) => {
    const res = await baseAppend(record, ...rest);
    if (!triggeredSweep && record.event === 'review.posted' && record.subject === review.id) {
      triggeredSweep = true;
      await reviews.sweepOpenPulls();
    }
    return res;
  };

  await reviews.postAndRecord(review, {
    verdict: 'approve',
    summary: 'Approved.',
    findings: [],
    model: 'synthetic/reviewer-model',
    reviewer: { persona: 'governance', actor: 'hub-agent:governance', display: 'Reviewer' },
    actor: 'hub-agent:governance',
  });

  assert.equal(triggeredSweep, true);
  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[1].state, 'success');
  assert.equal(reviewer.statuses[1].sha, SHA_A);

  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].data.state, 'success');
  assert.equal(posted[1].data.reconciled, true);
});

test('failed publish during concurrent reconciliation releases claim so queued retry succeeds exactly once', async () => {
  const { pool, audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const decided = await reviews.get(review.id);

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let terminalAttempts = 0;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    terminalAttempts += 1;
    if (terminalAttempts === 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const err = new Error('status api 502');
      err.status = 502;
      throw err;
    }
    return baseStatus(repo, sha, input);
  };

  const waitBoth = createBarrier(2);
  github.pullRequestCommits = async () => {
    await waitBoth();
    return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
  };

  await Promise.all([
    reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A }),
    reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A }),
  ]);

  // A third call after success must post nothing.
  const third = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.equal(third, null);

  assert.equal(terminalAttempts, 2);
  const failed = audit.events.filter(
    (e) => e.event === 'review.status-failed' && e.subject === review.id,
  );
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.status, 502);

  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[1].state, 'success');
  assert.equal(reviewer.statuses[1].sha, SHA_A);

  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].data.state, 'success');
  assert.equal(posted[1].data.reconciled, true);
});

test('two Reviews replicas sharing Postgres serialize claims without holding connections across external calls', async () => {
  const pool = new AdvisoryLockMemPool();
  const objects = new FakeObjects();
  const putSnapshots = [];
  const basePut = objects.put.bind(objects);
  objects.put = async (url, body, opts) => {
    putSnapshots.push({
      activeConnections: pool.activeConnections,
      openTransactions: pool.openTransactions,
      record: JSON.parse(String(body)),
    });
    return basePut(url, body, opts);
  };
  const audit = new AuditStream({
    pool,
    objects,
    bucketTemplate: 'gs://synthetic-{slug}-audit',
  });
  const github = new FakeGitHubApp({
    files: ['docs/guide.md'],
    diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
    slug: FLEET_SLUG,
    prAuthor: 'contributor',
  });
  github.heads = { [PR_NUMBER]: SHA_A };
  github.pullRequest = async (repo, number) => ({
    number,
    title: `PR ${number}`,
    body: '',
    author: github.prAuthor,
    state: 'open',
    merged: false,
    draft: false,
    headSha: github.heads[number] ?? SHA_A,
    headRef: 'feature/change',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://example.invalid/${repo}/pull/${number}`,
  });
  const reviewer = new FakeGitHubApp({ slug: REVIEWER_SLUG });
  const statusSnapshots = [];
  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  reviewer.createCommitStatus = async (repo, sha, input) => {
    if (input.state === 'success') {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    statusSnapshots.push({
      state: input.state,
      activeConnections: pool.activeConnections,
      openTransactions: pool.openTransactions,
    });
    return baseStatus(repo, sha, input);
  };

  const config = {
    routinePaths: ['docs/**'],
    auto: false,
    llmKey: '',
    hubSlug: 'hub',
    sweepRepos: [REPO],
    requireIndependentVerification: true,
    reviewAllSources: false,
  };
  const reviewsA = new Reviews({ pool, audit, github, reviewerGithub: reviewer, config });
  const reviewsB = new Reviews({ pool, audit, github, reviewerGithub: reviewer, config });

  failCommitsLookup(github);
  const review = await reviewsA.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const decided = await reviewsA.get(review.id);

  const waitBoth = createBarrier(2);
  github.pullRequestCommits = async () => {
    await waitBoth();
    return [{ sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' }];
  };

  pool.lockKeys = [];
  pool.transactions = [];

  const decisions = await Promise.all([
    reviewsA.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A }),
    reviewsB.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A }),
  ]);

  const expectedLockKey = `reviews:reconcile:${review.id}:${SHA_A.toLowerCase()}`;
  assert.deepEqual(pool.lockKeys, [expectedLockKey, expectedLockKey]);
  assert.ok(pool.transactions.includes('BEGIN'));
  assert.ok(pool.transactions.includes('COMMIT'));
  assert.equal(pool.activeConnections, 0);
  assert.equal(pool.openTransactions, 0);

  for (const snap of statusSnapshots) {
    assert.equal(snap.activeConnections, 0);
    assert.equal(snap.openTransactions, 0);
  }
  assert.ok(putSnapshots.length > 0);
  for (const snap of putSnapshots) {
    assert.equal(snap.activeConnections, 0);
    assert.equal(snap.openTransactions, 0);
  }
  assert.equal(
    putSnapshots.filter((s) => s.record.event === 'review.status-reconcile-claimed').length,
    0,
  );
  assert.equal(
    putSnapshots.filter(
      (s) =>
        s.record.event === 'review.status-posted' &&
        s.record.subject === review.id &&
        s.record.data.state === 'success' &&
        s.record.data.reconciled === true,
    ).length,
    1,
  );

  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[0].state, 'pending');
  assert.equal(reviewer.statuses[1].state, 'success');

  const events = await audit.list('hub', { event: 'review.status-posted', q: review.id });
  assert.equal(events.length, 2);
  assert.equal(events.filter((e) => e.data.state === 'success' && e.data.reconciled).length, 1);

  const finalized = decisions.filter((d) => d?.action === RECONCILE_ACTIONS.FINALIZE);
  const skipped = decisions.filter((d) => d?.action === RECONCILE_ACTIONS.NONE);
  assert.equal(finalized.length, 1);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].reason, 'in-flight');
});

test('decide transitions approve -> request_changes on the same review row and sha', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const approved = await reviews.decide(
    review.id,
    { event: 'approve', body: 'Initial approval.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(approved.status, 'approved');

  const changed = await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Found a blocking defect.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(changed.status, 'changes-requested');

  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success', 'failure'],
  );
  const posted = statusPostedEvents(audit, review.id);
  assert.deepEqual(
    posted.map((e) => e.data.state),
    ['pending', 'success', 'failure'],
  );
});

test('decide transitions request_changes -> approve on the same review row and sha', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const requested = await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Needs a fix.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(requested.status, 'changes-requested');

  const approved = await reviews.decide(
    review.id,
    { event: 'approve', body: 'Defect addressed.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(approved.status, 'approved');

  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'failure', 'success'],
  );
  const posted = statusPostedEvents(audit, review.id);
  assert.deepEqual(
    posted.map((e) => e.data.state),
    ['pending', 'failure', 'success'],
  );
});

test('repeating the same verdict via decide does not duplicate commit status or audit event', async () => {
  for (const scenario of [
    { event: 'approve', expectedState: 'success' },
    { event: 'request_changes', expectedState: 'failure' },
  ]) {
    const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
    failCommitsLookup(github);

    const review = await reviews.requestManual({
      repo: REPO,
      prNumber: PR_NUMBER,
      actor: 'hub:poller',
      principal: PRINCIPAL,
    });

    recoverCommitsLookup(github, [
      { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
    ]);

    await reviews.decide(
      review.id,
      { event: scenario.event, body: 'First verdict.', model: 'anthropic/claude-x' },
      PRINCIPAL,
    );
    await reviews.decide(
      review.id,
      { event: scenario.event, body: 'Repeated verdict.', model: 'anthropic/claude-x' },
      PRINCIPAL,
    );

    assert.deepEqual(
      reviewer.statuses.map((s) => s.state),
      ['pending', scenario.expectedState],
    );
    const posted = statusPostedEvents(audit, review.id);
    assert.deepEqual(
      posted.map((e) => e.data.state),
      ['pending', scenario.expectedState],
    );
  }
});

test('concurrent sweepOpenPulls overlapping approve -> request_changes publishes failure once', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  await reviews.decide(
    review.id,
    { event: 'approve', body: 'Initial approval.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let sweepPromise = null;
  let triggeredSweep = false;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    if (!triggeredSweep && input.state === 'failure') {
      triggeredSweep = true;
      sweepPromise = reviews.sweepOpenPulls();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return baseStatus(repo, sha, input);
  };

  await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Change required.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.ok(sweepPromise, 'sweepOpenPulls should have overlapped the changed verdict');
  await sweepPromise;

  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success', 'failure'],
  );
  const posted = statusPostedEvents(audit, review.id);
  assert.deepEqual(
    posted.map((e) => e.data.state),
    ['pending', 'success', 'failure'],
  );
});

test('stale unsettled claim blocks retries until TTL expires then is superseded', async () => {
  let clock = Date.parse('2026-12-28T12:00:00.000Z');
  const { pool, audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  reviews.now = () => clock;

  failCommitsLookup(github);
  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const decided = await reviews.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  await audit.append({
    slug: 'hub',
    event: 'review.status-reconcile-claimed',
    actor: 'control-api',
    subject: review.id,
    at: new Date(clock),
    data: {
      claimId: 'crashed-claim-1',
      reconcileSeq: 1,
      sha: SHA_A,
      context: INDEPENDENT_REVIEW_CONTEXT,
      state: 'success',
      reason: 'independent-approval',
      expiresAt: new Date(clock + RECONCILE_CLAIM_TTL_MS).toISOString(),
      pr: { url: PR_URL, number: PR_NUMBER },
    },
  });

  // Before TTL expires, the active claim blocks retries.
  clock += RECONCILE_CLAIM_TTL_MS - 1;
  const blocked = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.deepEqual(blocked, {
    action: RECONCILE_ACTIONS.NONE,
    state: null,
    reason: 'in-flight',
  });
  assert.equal(reviewer.statuses.length, 1);

  // At TTL expiration, the stale claim is superseded and status publishes once.
  clock += 1;
  const finalized = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.deepEqual(finalized, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'success',
    reason: 'independent-approval',
  });
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success'],
  );
});

test('failed publish settles claim immediately without waiting for TTL', async () => {
  const clock = Date.parse('2026-12-28T12:00:00.000Z');
  const pool = new AdvisoryLockMemPool();
  const audit = new AuditStream({ pool, objects: null, bucketTemplate: '' });
  const github = new FakeGitHubApp({
    files: ['docs/guide.md'],
    diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
    slug: FLEET_SLUG,
    prAuthor: 'contributor',
  });
  github.heads = { [PR_NUMBER]: SHA_A };
  github.pullRequest = async (repo, number) => ({
    number,
    title: `PR ${number}`,
    body: '',
    author: github.prAuthor,
    state: 'open',
    merged: false,
    draft: false,
    headSha: github.heads[number] ?? SHA_A,
    headRef: 'feature/change',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://example.invalid/${repo}/pull/${number}`,
  });
  const reviewer = new FakeGitHubApp({ slug: REVIEWER_SLUG });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: reviewer,
    now: () => clock,
    config: {
      routinePaths: ['docs/**'],
      auto: false,
      llmKey: '',
      hubSlug: 'hub',
      sweepRepos: [REPO],
      requireIndependentVerification: true,
      reviewAllSources: false,
    },
  });

  failCommitsLookup(github);
  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const decided = await reviews.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  let txAtFailureInsert = null;
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, args = []) => {
    if (
      /INSERT INTO audit_events/i.test(sql) &&
      Array.isArray(args) &&
      args[3] === 'review.status-failed'
    ) {
      txAtFailureInsert = pool.openTransactions;
    }
    return origQuery(sql, args);
  };

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let terminalAttempts = 0;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    terminalAttempts += 1;
    if (terminalAttempts === 1) {
      const err = new Error('status api 502');
      err.status = 502;
      throw err;
    }
    return baseStatus(repo, sha, input);
  };

  const first = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.equal(first, null);
  assert.equal(txAtFailureInsert, 0);

  const claimed = await audit.list('hub', {
    event: 'review.status-reconcile-claimed',
    q: review.id,
  });
  const failed = await audit.list('hub', { event: 'review.status-failed', q: review.id });
  assert.equal(claimed.length, 1);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].data.claimId, claimed[0].data.claimId);

  // Immediate retry at the exact same timestamp succeeds without waiting for TTL.
  const second = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.deepEqual(second, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'success',
    reason: 'independent-approval',
  });
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success'],
  );
});

test('audit insert failure on terminal review.status-posted does not return false FINALIZE or lose recovery', async () => {
  const clock = Date.parse('2026-12-28T12:00:00.000Z');
  const pool = new AdvisoryLockMemPool();
  const audit = new AuditStream({ pool, objects: null, bucketTemplate: '' });
  const github = new FakeGitHubApp({
    files: ['docs/guide.md'],
    diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
    slug: FLEET_SLUG,
    prAuthor: 'contributor',
  });
  github.heads = { [PR_NUMBER]: SHA_A };
  github.pullRequest = async (repo, number) => ({
    number,
    title: `PR ${number}`,
    body: '',
    author: github.prAuthor,
    state: 'open',
    merged: false,
    draft: false,
    headSha: github.heads[number] ?? SHA_A,
    headRef: 'feature/change',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://example.invalid/${repo}/pull/${number}`,
  });
  const reviewer = new FakeGitHubApp({ slug: REVIEWER_SLUG });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: reviewer,
    now: () => clock,
    config: {
      routinePaths: ['docs/**'],
      auto: false,
      llmKey: '',
      hubSlug: 'hub',
      sweepRepos: [REPO],
      requireIndependentVerification: true,
      reviewAllSources: false,
    },
  });

  failCommitsLookup(github);
  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const decided = await reviews.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  let failNextPostedInsert = true;
  let txAtPostedInsert = null;
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, args = []) => {
    if (
      failNextPostedInsert &&
      /INSERT INTO audit_events/i.test(sql) &&
      Array.isArray(args) &&
      args[3] === 'review.status-posted'
    ) {
      failNextPostedInsert = false;
      txAtPostedInsert = pool.openTransactions;
      throw new Error('audit insert failed');
    }
    return origQuery(sql, args);
  };

  const first = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.equal(first, null);
  assert.equal(txAtPostedInsert, 0);

  const afterFail = await audit.list('hub', { event: 'review.status-posted', q: review.id });
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].data.state, 'pending');

  const released = await audit.list('hub', {
    event: 'review.status-reconcile-released',
    q: review.id,
  });
  assert.equal(released.length, 1);
  assert.equal(released[0].data.reason, 'audit-append-failed');

  // Once audit recovers, retry writes review.status-posted and returns FINALIZE.
  const second = await reviews.reconcileIndependentReviewStatus(decided, { liveHeadSha: SHA_A });
  assert.deepEqual(second, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'success',
    reason: 'independent-approval',
  });
  const afterRecovery = sortStatusPostedBySeq(
    await audit.list('hub', { event: 'review.status-posted', q: review.id }),
  );
  assert.equal(afterRecovery.length, 2);
  assert.equal(afterRecovery[0].data.state, 'pending');
  assert.equal(afterRecovery[0].data.lookupFailedAtCreation, true);
  assert.equal(afterRecovery[1].data.state, 'success');
  assert.equal(afterRecovery[1].data.reconciled, true);
  assert.equal(afterRecovery[1].data.reconcileSeq, 2);
});

test('transient audit.list failure in postAndRecord overlapping sweepOpenPulls does not duplicate status', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [{ sha: SHA_A, authorLogin: FLEET_BOT, committerLogin: FLEET_BOT }]);

  const baseList = audit.list.bind(audit);
  let failedOnce = false;
  audit.list = async (...args) => {
    if (!failedOnce) {
      failedOnce = true;
      await reviews.sweepOpenPulls();
      throw new Error('transient audit read error');
    }
    return baseList(...args);
  };

  await reviews.postAndRecord(review, {
    verdict: 'approve',
    summary: 'Approved.',
    findings: [],
    model: 'synthetic/reviewer-model',
    reviewer: { persona: 'governance', actor: 'hub-agent:governance', display: 'Reviewer' },
    actor: 'hub-agent:governance',
  });

  assert.equal(failedOnce, true);
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success'],
  );
  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 2);
});

test('approve -> request_changes degraded to comment via self-review 422 still publishes failure without duplicates', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const approved = await reviews.decide(
    review.id,
    { event: 'approve', body: 'Initial approval.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(approved.status, 'approved');
  assert.equal(approved.postedAs, 'review');

  const baseCreateReview = reviewer.createPullRequestReview.bind(reviewer);
  reviewer.createPullRequestReview = async (repo, number, input) => {
    if (input.event === 'REQUEST_CHANGES') {
      throw Object.assign(new Error('Can not request changes on your own pull request'), {
        status: 422,
      });
    }
    return baseCreateReview(repo, number, input);
  };

  const changed = await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Found a defect.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(changed.status, 'changes-requested');
  assert.equal(changed.postedAs, 'comment');

  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success', 'failure'],
  );
  assert.deepEqual(
    statusPostedEvents(audit, review.id).map((e) => e.data.state),
    ['pending', 'success', 'failure'],
  );

  // Repeat sweep and repeated degraded request_changes must not duplicate failure.
  await reviews.sweepOpenPulls();
  await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Still blocked.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success', 'failure'],
  );
  assert.deepEqual(
    statusPostedEvents(audit, review.id).map((e) => e.data.state),
    ['pending', 'success', 'failure'],
  );
});

test('approve -> request_changes degraded to comment via reviewer-App 404 fallback still publishes failure', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const approved = await reviews.decide(
    review.id,
    { event: 'approve', body: 'Initial approval.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(approved.postedAs, 'review');

  const baseCreateReview = reviewer.createPullRequestReview.bind(reviewer);
  reviewer.createPullRequestReview = async (repo, number, input) => {
    if (input.event === 'REQUEST_CHANGES') {
      throw Object.assign(new Error('Not Found'), { status: 404 });
    }
    return baseCreateReview(repo, number, input);
  };

  const changed = await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Fallback comment rejection.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(changed.status, 'changes-requested');
  assert.equal(changed.postedAs, 'comment');

  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success', 'failure'],
  );
  assert.deepEqual(
    statusPostedEvents(audit, review.id).map((e) => e.data.state),
    ['pending', 'success', 'failure'],
  );

  await reviews.sweepOpenPulls();
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success', 'failure'],
  );
});

test('never-approved row with request_changes degraded to comment via 422 stays pending', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const baseCreateReview = reviewer.createPullRequestReview.bind(reviewer);
  reviewer.createPullRequestReview = async (repo, number, input) => {
    if (input.event === 'REQUEST_CHANGES') {
      throw Object.assign(new Error('Can not request changes on your own pull request'), {
        status: 422,
      });
    }
    return baseCreateReview(repo, number, input);
  };

  const changed = await reviews.decide(
    review.id,
    { event: 'request_changes', body: 'Comment-only rejection.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(changed.status, 'changes-requested');
  assert.equal(changed.postedAs, 'comment');

  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending'],
  );
  await reviews.sweepOpenPulls();
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending'],
  );
  assert.equal(statusPostedEvents(audit, review.id).length, 1);
});

function buildTwoReplicas() {
  let clock = Date.parse('2026-12-28T12:00:00.000Z');
  const pool = new AdvisoryLockMemPool();
  const audit = new AuditStream({ pool, objects: null, bucketTemplate: '' });
  const github = new FakeGitHubApp({
    files: ['docs/guide.md'],
    diff: 'diff --git a/docs/guide.md b/docs/guide.md\n+update\n',
    slug: FLEET_SLUG,
    prAuthor: 'contributor',
  });
  github.heads = { [PR_NUMBER]: SHA_A };
  github.pullRequest = async (repo, number) => ({
    number,
    title: `PR ${number}`,
    body: '',
    author: github.prAuthor,
    state: 'open',
    merged: false,
    draft: false,
    headSha: github.heads[number] ?? SHA_A,
    headRef: 'feature/change',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://example.invalid/${repo}/pull/${number}`,
  });
  github.listPullRequests = async (repo) =>
    repo === REPO
      ? [
          {
            number: PR_NUMBER,
            draft: false,
            author: github.prAuthor,
            state: 'open',
            url: PR_URL,
          },
        ]
      : [];
  const reviewer = new FakeGitHubApp({ slug: REVIEWER_SLUG });
  const config = {
    routinePaths: ['docs/**'],
    auto: false,
    llmKey: '',
    hubSlug: 'hub',
    sweepRepos: [REPO],
    requireIndependentVerification: true,
    reviewAllSources: false,
  };
  const reviewsA = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: reviewer,
    now: () => clock,
    config,
  });
  const reviewsB = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub: reviewer,
    now: () => clock,
    config,
  });
  return {
    pool,
    audit,
    github,
    reviewer,
    reviewsA,
    reviewsB,
    advance: (ms) => {
      clock += ms;
    },
  };
}

test('slow publish landing stale state after TTL expiry is fenced and next sweep converges to latest verdict', async () => {
  const { pool, audit, github, reviewer, reviewsA, reviewsB, advance } = buildTwoReplicas();

  failCommitsLookup(github);
  const review = await reviewsA.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const approvedRow = await reviewsA.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  let releaseHung;
  let markHungStarted;
  const hungStarted = new Promise((resolve) => {
    markHungStarted = resolve;
  });
  const hungGate = new Promise((resolve) => {
    releaseHung = resolve;
  });

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let hangFirstSuccess = true;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    if (hangFirstSuccess && input.state === 'success') {
      hangFirstSuccess = false;
      markHungStarted();
      await hungGate;
    }
    return baseStatus(repo, sha, input);
  };

  const slowPublish = reviewsA.reconcileIndependentReviewStatus(approvedRow, {
    liveHeadSha: SHA_A,
  });
  await hungStarted;

  // Claim 1 expires, verdict changes to request_changes, replica B claims seq 2 and posts failure.
  advance(RECONCILE_CLAIM_TTL_MS);
  await pool.query(
    `UPDATE reviews SET status = 'changes-requested', verdict = 'request_changes', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const changedRow = await reviewsB.get(review.id);
  const secondDecision = await reviewsB.reconcileIndependentReviewStatus(changedRow, {
    liveHeadSha: SHA_A,
  });
  assert.deepEqual(secondDecision, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'failure',
    reason: 'independent-changes-requested',
  });

  // Stale hung publish from replica A now finishes, landing 'success' last on GitHub.
  releaseHung();
  const slowDecision = await slowPublish;
  assert.deepEqual(slowDecision, {
    action: RECONCILE_ACTIONS.NONE,
    state: null,
    reason: 'claim-superseded',
  });
  assert.equal(reviewer.statuses[reviewer.statuses.length - 1].state, 'success');

  // Replica A wrote no extra review.status-posted and recorded publishedAfterExpiry release.
  const postedAfterStale = sortStatusPostedBySeq(
    await audit.list('hub', {
      event: 'review.status-posted',
      q: review.id,
    }),
  );
  assert.equal(postedAfterStale.length, 2);
  assert.equal(postedAfterStale[0].data.state, 'pending');
  assert.equal(postedAfterStale[0].data.lookupFailedAtCreation, true);
  assert.equal(postedAfterStale[1].data.state, 'failure');
  assert.equal(postedAfterStale[1].data.reconcileSeq, 2);

  const released = await audit.list('hub', {
    event: 'review.status-reconcile-released',
    q: review.id,
  });
  assert.equal(released.length, 1);
  assert.equal(released[0].data.reason, 'claim-superseded');
  assert.equal(released[0].data.publishedAfterExpiry, true);
  assert.equal(released[0].data.observedMaxSeq, 2);
  assert.equal(released[0].data.state, 'success');

  // Next sweep sees latest terminal state disagrees with current desired state and converges to failure.
  await reviewsB.sweepOpenPulls();
  assert.equal(reviewer.statuses[reviewer.statuses.length - 1].state, 'failure');
  const postedAfterConverge = sortStatusPostedBySeq(
    await audit.list('hub', {
      event: 'review.status-posted',
      q: review.id,
    }),
  );
  assert.equal(postedAfterConverge.length, 3);
  assert.deepEqual(
    postedAfterConverge.map((e) => ({
      state: e.data.state,
      reconcileSeq: e.data.reconcileSeq ?? null,
    })),
    [
      { state: 'pending', reconcileSeq: null },
      { state: 'failure', reconcileSeq: 2 },
      { state: 'failure', reconcileSeq: 3 },
    ],
  );

  // Follow-up sweep is a no-op once converged.
  const statusCountBefore = reviewer.statuses.length;
  await reviewsB.sweepOpenPulls();
  assert.equal(reviewer.statuses.length, statusCountBefore);
});

test('slow publish completing after TTL expiry with same state writes no duplicate terminal audit event', async () => {
  const { pool, audit, github, reviewer, reviewsA, reviewsB, advance } = buildTwoReplicas();

  failCommitsLookup(github);
  const review = await reviewsA.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const approvedRow = await reviewsA.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  let releaseHung;
  let markHungStarted;
  const hungStarted = new Promise((resolve) => {
    markHungStarted = resolve;
  });
  const hungGate = new Promise((resolve) => {
    releaseHung = resolve;
  });

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let hangFirstSuccess = true;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    if (hangFirstSuccess && input.state === 'success') {
      hangFirstSuccess = false;
      markHungStarted();
      await hungGate;
    }
    return baseStatus(repo, sha, input);
  };

  const slowPublish = reviewsA.reconcileIndependentReviewStatus(approvedRow, {
    liveHeadSha: SHA_A,
  });
  await hungStarted;

  advance(RECONCILE_CLAIM_TTL_MS);
  const secondDecision = await reviewsB.reconcileIndependentReviewStatus(approvedRow, {
    liveHeadSha: SHA_A,
  });
  assert.deepEqual(secondDecision, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'success',
    reason: 'independent-approval',
  });

  releaseHung();
  const slowDecision = await slowPublish;
  assert.deepEqual(slowDecision, {
    action: RECONCILE_ACTIONS.NONE,
    state: null,
    reason: 'claim-superseded',
  });

  const posted = sortStatusPostedBySeq(
    await audit.list('hub', { event: 'review.status-posted', q: review.id }),
  );
  assert.equal(posted.length, 2);
  assert.equal(posted[0].data.state, 'pending');
  assert.equal(posted[0].data.lookupFailedAtCreation, true);
  assert.equal(posted[1].data.state, 'success');
  assert.equal(posted[1].data.reconcileSeq, 2);

  // Follow-up sweep posts nothing more because states match.
  const statusCountBefore = reviewer.statuses.length;
  await reviewsB.sweepOpenPulls();
  assert.equal(reviewer.statuses.length, statusCountBefore);
});

test('pre-publish fence abandons claim without calling createCommitStatus when TTL expires before publish', async () => {
  const { pool, audit, github, reviewer, reviewsA, advance } = buildTwoReplicas();

  failCommitsLookup(github);
  const review = await reviewsA.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const approvedRow = await reviewsA.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const baseAppend = audit.append.bind(audit);
  let expiredOnce = false;
  audit.append = async (record, ...rest) => {
    const res = await baseAppend(record, ...rest);
    if (!expiredOnce && record.event === 'review.status-reconcile-claimed') {
      expiredOnce = true;
      advance(RECONCILE_CLAIM_TTL_MS);
    }
    return res;
  };

  const decision = await reviewsA.reconcileIndependentReviewStatus(approvedRow, {
    liveHeadSha: SHA_A,
  });
  assert.deepEqual(decision, {
    action: RECONCILE_ACTIONS.NONE,
    state: null,
    reason: 'claim-expired',
  });
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending'],
  );

  const released = await audit.list('hub', {
    event: 'review.status-reconcile-released',
    q: review.id,
  });
  assert.equal(released.length, 1);
  assert.equal(released[0].data.reason, 'claim-expired');
  assert.equal(Object.hasOwn(released[0].data, 'publishedAfterExpiry'), false);
});

test('creation event remains visible after more than 200 review.status-* rows', async () => {
  const { audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });

  // Push the creation review.status-posted row beyond the initial 200-row eventPrefix window.
  for (let i = 0; i < 210; i += 1) {
    await audit.append({
      slug: 'hub',
      event: 'review.status-failed',
      actor: 'control-api',
      subject: review.id,
      data: {
        sha: SHA_A,
        context: INDEPENDENT_REVIEW_CONTEXT,
        state: 'success',
        error: `synthetic transient error ${i}`,
        pr: { url: PR_URL, number: PR_NUMBER },
      },
    });
  }

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  const approved = await reviews.decide(
    review.id,
    { event: 'approve', body: 'Approved after noise.', model: 'anthropic/claude-x' },
    PRINCIPAL,
  );
  assert.equal(approved.status, 'approved');
  assert.deepEqual(
    reviewer.statuses.map((s) => s.state),
    ['pending', 'success'],
  );
  const posted = statusPostedEvents(audit, review.id);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].data.reconciled, true);
  assert.equal(posted[1].data.state, 'success');
});

test('post-publish fence audit read failure treats late stale publish as unknown and converges without looping', async () => {
  const { pool, audit, github, reviewer, reviewsA, reviewsB, advance } = buildTwoReplicas();

  failCommitsLookup(github);
  const review = await reviewsA.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const approvedRow = await reviewsA.get(review.id);

  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  let releaseHung;
  let markHungStarted;
  const hungStarted = new Promise((resolve) => {
    markHungStarted = resolve;
  });
  const hungGate = new Promise((resolve) => {
    releaseHung = resolve;
  });

  const baseStatus = reviewer.createCommitStatus.bind(reviewer);
  let hangFirstSuccess = true;
  reviewer.createCommitStatus = async (repo, sha, input) => {
    if (hangFirstSuccess && input.state === 'success') {
      hangFirstSuccess = false;
      markHungStarted();
      await hungGate;
    }
    return baseStatus(repo, sha, input);
  };

  const slowPublish = reviewsA.reconcileIndependentReviewStatus(approvedRow, {
    liveHeadSha: SHA_A,
  });
  await hungStarted;

  advance(RECONCILE_CLAIM_TTL_MS);
  await pool.query(
    `UPDATE reviews SET status = 'changes-requested', verdict = 'request_changes', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const changedRow = await reviewsB.get(review.id);
  const secondDecision = await reviewsB.reconcileIndependentReviewStatus(changedRow, {
    liveHeadSha: SHA_A,
  });
  assert.deepEqual(secondDecision, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'failure',
    reason: 'independent-changes-requested',
  });

  const baseList = audit.list.bind(audit);
  let failOnce = true;
  audit.list = async (...args) => {
    if (failOnce) {
      failOnce = false;
      audit.list = baseList;
      throw new Error('transient fence audit read failure');
    }
    return baseList(...args);
  };

  releaseHung();
  const slowDecision = await slowPublish;
  assert.deepEqual(slowDecision, {
    action: RECONCILE_ACTIONS.NONE,
    state: null,
    reason: 'claim-expired',
  });
  assert.equal(reviewer.statuses[reviewer.statuses.length - 1].state, 'success');

  const released = await audit.list('hub', {
    event: 'review.status-reconcile-released',
    q: review.id,
  });
  assert.equal(released.length, 1);
  assert.equal(released[0].data.reason, 'claim-expired');
  assert.equal(released[0].data.publishedAfterExpiry, true);
  assert.equal(released[0].data.state, 'success');
  assert.equal(Object.hasOwn(released[0].data, 'observedMaxSeq'), false);

  const postedAfterStale = sortStatusPostedBySeq(
    await audit.list('hub', { event: 'review.status-posted', q: review.id }),
  );
  assert.equal(postedAfterStale.length, 2);
  assert.equal(postedAfterStale[0].data.state, 'pending');
  assert.equal(postedAfterStale[0].data.lookupFailedAtCreation, true);
  assert.equal(postedAfterStale[1].data.state, 'failure');
  assert.equal(postedAfterStale[1].data.reconcileSeq, 2);

  await reviewsB.sweepOpenPulls();
  assert.equal(reviewer.statuses[reviewer.statuses.length - 1].state, 'failure');
  const postedAfterConverge = sortStatusPostedBySeq(
    await audit.list('hub', { event: 'review.status-posted', q: review.id }),
  );
  assert.equal(postedAfterConverge.length, 3);
  assert.deepEqual(
    postedAfterConverge.map((e) => ({
      state: e.data.state,
      reconcileSeq: e.data.reconcileSeq ?? null,
    })),
    [
      { state: 'pending', reconcileSeq: null },
      { state: 'failure', reconcileSeq: 2 },
      { state: 'failure', reconcileSeq: 3 },
    ],
  );
  assert.deepEqual(postedAfterConverge[2].data.clearedLateClaimIds, [released[0].data.claimId]);

  const statusCountBefore = reviewer.statuses.length;
  await reviewsB.sweepOpenPulls();
  assert.equal(reviewer.statuses.length, statusCountBefore);
});

test('concurrent head_sha movement before claim acquisition aborts reconciliation without posting to stale sha', async () => {
  const { pool, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  // Simulate the review row advancing to SHA_B right before the claim transaction reads it.
  const baseQuery = pool.query.bind(pool);
  let moved = false;
  pool.query = async (sql, args = []) => {
    if (!moved && sql.includes('head_sha AS "headSha" FROM reviews WHERE id = $1')) {
      moved = true;
      await baseQuery(`UPDATE reviews SET head_sha = $2 WHERE id = $1`, [review.id, SHA_B]);
    }
    return baseQuery(sql, args);
  };

  const decision = await reviews.reconcileIndependentReviewStatus(await reviews.get(review.id), {
    verdictSha: SHA_A,
    liveHeadSha: SHA_A,
  });
  assert.deepEqual(decision, {
    action: RECONCILE_ACTIONS.NONE,
    state: null,
    reason: 'head-changed',
  });
  assert.equal(reviewer.statuses.length, 1);
  assert.equal(reviewer.statuses[0].state, 'pending');
});

test('sole publishedAfterExpiry release is treated as latest terminal state and superseded only by opposite verdict', async () => {
  const { pool, audit, github, reviewer, reviews } = build({ auto: false, llmKey: '' });
  failCommitsLookup(github);

  const review = await reviews.requestManual({
    repo: REPO,
    prNumber: PR_NUMBER,
    actor: 'hub:poller',
    principal: PRINCIPAL,
  });
  await pool.query(
    `UPDATE reviews SET status = 'approved', verdict = 'approve', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  recoverCommitsLookup(github, [
    { sha: SHA_A, authorLogin: 'contributor', committerLogin: 'contributor' },
  ]);

  // Simulate a sole late publish where only review.status-reconcile-released (publishedAfterExpiry) exists.
  await audit.append({
    slug: 'hub',
    event: 'review.status-reconcile-released',
    actor: 'control-api',
    subject: review.id,
    data: {
      claimId: 'late-claim-1',
      reconcileSeq: 1,
      sha: SHA_A,
      context: INDEPENDENT_REVIEW_CONTEXT,
      state: 'success',
      reason: 'claim-expired',
      publishedAfterExpiry: true,
      observedMaxSeq: 1,
    },
  });

  // Unchanged approve verdict must not re-publish.
  const sameDecision = await reviews.reconcileIndependentReviewStatus(
    await reviews.get(review.id),
    {
      verdictSha: SHA_A,
      liveHeadSha: SHA_A,
    },
  );
  assert.equal(sameDecision, null);
  assert.equal(reviewer.statuses.length, 1);

  // Opposite verdict (request_changes) must supersede the late success and publish failure once.
  await pool.query(
    `UPDATE reviews SET status = 'changes-requested', verdict = 'request_changes', posted_as = 'review' WHERE id = $1`,
    [review.id],
  );
  const changedDecision = await reviews.reconcileIndependentReviewStatus(
    await reviews.get(review.id),
    { verdictSha: SHA_A, liveHeadSha: SHA_A },
  );
  assert.deepEqual(changedDecision, {
    action: RECONCILE_ACTIONS.FINALIZE,
    state: 'failure',
    reason: 'independent-changes-requested',
  });
  assert.equal(reviewer.statuses.length, 2);
  assert.equal(reviewer.statuses[1].state, 'failure');
});
