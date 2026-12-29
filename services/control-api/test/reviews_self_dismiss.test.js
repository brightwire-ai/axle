// After a no-blocker review, the hub reviewer dismisses only its own earlier
// CHANGES_REQUESTED reviews on the current head. GitHub otherwise keeps that
// change request in force across pushes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIFF_CAP, Reviews } from '../src/reviews.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const ROUTINE = ['docs/**', 'spokes/*/values.yaml', 'spokes/*/modules.yaml', 'versions.yaml'];
const HEAD = 'a'.repeat(40);
const MOVED = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const RUNNER = {
  id: 'runner-uuid-0001',
  slug: 'hub',
  repo: 'your-org/fleet-repo',
  pr: { url: 'https://github.com/your-org/fleet-repo/pull/7', number: 7 },
};
const OWN = 'axle-reviewer[bot]';
const CLEAR = {
  verdict: 'comment',
  summary: 'Blockers are fixed.',
  findings: [],
  no_blockers: true,
};

function fakeLlm(answer) {
  return async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      model: 'anthropic/claude-x',
      choices: [{ message: { content: JSON.stringify(answer) } }],
    }),
  });
}

function priorChangeRequest({
  id = 42,
  author = OWN,
  commitId = OLD,
  submittedAt = '2026-01-01T00:00:00Z',
} = {}) {
  return {
    id,
    author,
    state: 'CHANGES_REQUESTED',
    body: 'please fix',
    submittedAt,
    commitId,
    url: `https://github.com/your-org/fleet-repo/pull/7#pullrequestreview-${id}`,
  };
}

function build({
  files = ['docs/a.md', 'hub/values.yaml'],
  answer = CLEAR,
  selfDismissSuperseded,
  prAuthor = 'pr-author',
  diff,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHubApp({
    files,
    diff: diff || 'diff --git a/docs/a.md b/docs/a.md\n+hello\n',
    prAuthor,
  });
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer', prAuthor });
  reviewerGithub.priorReviews = [priorChangeRequest()];
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      routinePaths: ROUTINE,
      auto: true,
      llmKey: 'sk-reviewer-key',
      model: 'reviewer',
      persona: 'governance',
      display: 'Reviewer',
      llmProxyUrl: 'http://llm-proxy:4000',
      ...(selfDismissSuperseded === undefined ? {} : { selfDismissSuperseded }),
    },
    fetchImpl: fakeLlm(answer),
  });
  return { pool, audit, github, reviewerGithub, reviews };
}

test('no blockers on the current head: dismiss this reviewer own CHANGES_REQUESTED', async () => {
  const { audit, github, reviewerGithub, reviews } = build();
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.status, 'commented');
  assert.equal(review.postedAs, 'review');
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.reviews[0].event, 'COMMENT');
  assert.equal(github.reviews.length, 0, 'the reviewer App posts the review');
  assert.equal(reviewerGithub.dismissals.length, 1);
  assert.equal(reviewerGithub.dismissals[0].id, 42);
  assert.equal(
    reviewerGithub.dismissals[0].message,
    `Superseded by https://github.com/your-org/fleet-repo/pull/7#pullrequestreview-${reviewerGithub.reviews[0].id} on ${HEAD.slice(0, 7)}: no blocking findings. Non-routine paths are not approved.`,
  );
  const dismissed = audit.events.filter((e) => e.event === 'review.dismissed');
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].data.dismissedReviewId, 42);
  assert.equal(dismissed[0].data.sha, HEAD);
  assert.equal(dismissed[0].actor, 'hub-agent:governance');
});

test('approve on the current head also dismisses this reviewer own CHANGES_REQUESTED', async () => {
  const { reviewerGithub, reviews } = build({
    files: ['docs/runbook.md'],
    answer: { verdict: 'approve', summary: 'Docs only.', findings: [], no_blockers: true },
  });
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.verdict, 'approve');
  assert.equal(reviewerGithub.reviews[0].event, 'APPROVE');
  assert.equal(reviewerGithub.dismissals.length, 1);
  assert.equal(reviewerGithub.dismissals[0].id, 42);
});

test('nothing is dismissed when the pull request head moved', async () => {
  const { github, reviewerGithub, reviews } = build();
  const orig = github.pullRequest.bind(github);
  github.pullRequest = async (...args) => {
    const pr = await orig(...args);
    if (reviewerGithub.reviews.length) return { ...pr, headSha: MOVED };
    return pr;
  };
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('nothing is dismissed when the structured no_blockers signal is false', async () => {
  const { reviewerGithub, reviews } = build({
    answer: {
      verdict: 'comment',
      summary: 'Still unsure.',
      findings: ['needs another look'],
      no_blockers: false,
    },
  });
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews[0].event, 'COMMENT');
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('nothing is dismissed when no_blockers is omitted', async () => {
  const { reviewerGithub, reviews } = build({
    answer: { verdict: 'comment', summary: 'Looks fine in prose.', findings: [] },
  });
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('nothing is dismissed when findings are missing, malformed, or non-empty', async () => {
  for (const answer of [
    { verdict: 'comment', summary: 'Looks fine.', no_blockers: true },
    { verdict: 'comment', summary: 'Looks fine.', findings: [1], no_blockers: true },
    { verdict: 'comment', summary: 'Looks fine.', findings: ['keep me', 1], no_blockers: true },
    { verdict: 'comment', summary: 'Looks fine.', findings: ['note'], no_blockers: true },
    { verdict: 'approve', summary: 'Looks fine.', findings: [], no_blockers: false },
  ]) {
    const { reviewerGithub, reviews } = build({
      files: ['docs/runbook.md'],
      answer,
    });
    await reviews.requestForRunner(RUNNER);
    assert.equal(reviewerGithub.dismissals.length, 0, JSON.stringify(answer));
  }
});

test('mixed findings stay on the posted review and do not dismiss', async () => {
  const { reviewerGithub, reviews } = build({
    answer: {
      verdict: 'comment',
      summary: 'Looks fine.',
      findings: ['keep me', 1],
      no_blockers: true,
    },
  });
  await reviews.requestForRunner(RUNNER);
  assert.match(reviewerGithub.reviews[0].body, /\n- keep me\n/);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('another reviewer CHANGES_REQUESTED is never dismissed', async () => {
  const { reviewerGithub, reviews } = build();
  reviewerGithub.priorReviews = [
    priorChangeRequest({ id: 42, author: OWN }),
    priorChangeRequest({ id: 77, author: 'other-reviewer' }),
  ];
  await reviews.requestForRunner(RUNNER);
  assert.deepEqual(
    reviewerGithub.dismissals.map((d) => d.id),
    [42],
  );
});

test('a failed dismissal is audited and does not fail the review', async () => {
  const { audit, reviewerGithub, reviews } = build();
  reviewerGithub.failDismissWith = new Error('github dismiss refused');
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.status, 'commented');
  assert.equal(review.verdict, 'comment');
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
  assert.equal(audit.events.filter((e) => e.event === 'review.dismissed').length, 0);
  assert.equal(audit.events.filter((e) => e.event === 'review.dismiss-failed').length, 1);
  assert.equal(audit.events.filter((e) => e.event === 'review.failed').length, 0);
});

test('flag off: superseded CHANGES_REQUESTED stays in force', async () => {
  const { reviewerGithub, reviews } = build({ selfDismissSuperseded: false });
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('non-routine approve is still posted as COMMENT and never as APPROVE', async () => {
  const { reviewerGithub, reviews } = build({
    answer: { verdict: 'approve', summary: 'Looks fine.', findings: [], no_blockers: true },
  });
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.routine, false);
  assert.equal(review.verdict, 'comment');
  assert.equal(reviewerGithub.reviews[0].event, 'COMMENT');
  assert.equal(reviewerGithub.dismissals.length, 1);
});

test('independent verification failure does not dismiss earlier change requests', async () => {
  const { pool, reviewerGithub, reviews } = build({
    files: ['docs/runbook.md'],
    answer: { verdict: 'comment', summary: 'Looks fine.', findings: [], no_blockers: true },
  });
  pool.tables.runners.push({
    id: RUNNER.id,
    slug: 'hub',
    requester: 'hub',
    task: { kind: 'llm' },
    result: null,
    llm_key_alias: null,
    branch: 'card/x',
    pr: RUNNER.pr,
    repo: RUNNER.repo,
  });
  reviews.cfg.requireIndependentVerification = true;
  const review = await reviews.requestForRunner(RUNNER);
  assert.equal(review.verdict, 'comment');
  assert.equal(reviewerGithub.reviews[0].event, 'COMMENT');
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('a change request on the same commit is not dismissed', async () => {
  const { reviewerGithub, reviews } = build();
  reviewerGithub.priorReviews = [priorChangeRequest({ commitId: HEAD })];
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('a newer change request from the same App is not dismissed', async () => {
  const { reviewerGithub, reviews } = build();
  reviewerGithub.priorReviews = [
    priorChangeRequest({ id: 42 }),
    priorChangeRequest({
      id: 9001,
      submittedAt: '2026-12-01T00:00:00Z',
      commitId: OLD,
    }),
  ];
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('the head is re-checked before each dismissal', async () => {
  const { github, reviewerGithub, reviews } = build();
  reviewerGithub.priorReviews = [priorChangeRequest({ id: 42 }), priorChangeRequest({ id: 43 })];
  const origDismiss = reviewerGithub.dismissPullRequestReview.bind(reviewerGithub);
  reviewerGithub.dismissPullRequestReview = async (...args) => {
    const result = await origDismiss(...args);
    github.pulls = {
      'your-org/fleet-repo#7': { headSha: MOVED },
    };
    return result;
  };
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.dismissals.length, 1);
});

test('a truncated diff does not dismiss earlier change requests', async () => {
  const { reviewerGithub, reviews } = build({
    diff: `${'x'.repeat(DIFF_CAP)}\n... [diff truncated at ${DIFF_CAP} bytes]\n`,
  });
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('a missing file list does not dismiss earlier change requests', async () => {
  const { github, reviewerGithub, reviews } = build();
  github.pullRequestFiles = async () => {
    throw new Error('files unavailable');
  };
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('missing pull request metadata does not dismiss earlier change requests', async () => {
  const { github, reviewerGithub, reviews } = build();
  const orig = github.pullRequest.bind(github);
  let calls = 0;
  github.pullRequest = async (...args) => {
    calls += 1;
    if (calls > 1) throw new Error('metadata unavailable');
    return orig(...args);
  };
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('an unknown posting identity does not dismiss earlier change requests', async () => {
  const { reviewerGithub, reviews } = build();
  reviewerGithub.botLogin = async () => {
    throw new Error('identity unavailable');
  };
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('an incomplete review list does not dismiss earlier change requests', async () => {
  const { reviewerGithub, reviews } = build();
  reviewerGithub.listReviewsIncomplete = true;
  await reviews.requestForRunner(RUNNER);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('a partial dismissal failure still dismisses the other eligible review', async () => {
  const { audit, reviewerGithub, reviews } = build();
  reviewerGithub.priorReviews = [priorChangeRequest({ id: 42 }), priorChangeRequest({ id: 43 })];
  reviewerGithub.failDismissIds = [42];
  await reviews.requestForRunner(RUNNER);
  assert.deepEqual(
    reviewerGithub.dismissals.map((d) => d.id),
    [43],
  );
  assert.equal(audit.events.filter((e) => e.event === 'review.dismiss-failed').length, 1);
  assert.equal(audit.events.filter((e) => e.event === 'review.dismissed').length, 1);
});

test('reviews from a complete multi-item listing are all considered', async () => {
  const { reviewerGithub, reviews } = build();
  reviewerGithub.priorReviews = [
    priorChangeRequest({ id: 41 }),
    priorChangeRequest({ id: 42 }),
    priorChangeRequest({ id: 77, author: 'other-reviewer' }),
  ];
  await reviews.requestForRunner(RUNNER);
  assert.deepEqual(
    reviewerGithub.dismissals.map((d) => d.id).sort((a, b) => a - b),
    [41, 42],
  );
});

test('when the review row has no head sha, the head is read before the diff', async () => {
  const { github, reviewerGithub, reviews } = build();
  const order = [];
  const origPr = github.pullRequest.bind(github);
  const origDiff = github.pullRequestDiff.bind(github);
  github.pullRequest = async (...args) => {
    order.push('pull');
    return origPr(...args);
  };
  github.pullRequestDiff = async (...args) => {
    order.push('diff');
    return origDiff(...args);
  };
  await reviews.requestForRunner(RUNNER);
  assert.ok(order.indexOf('pull') >= 0 && order.indexOf('pull') < order.indexOf('diff'));
  assert.equal(reviewerGithub.dismissals.length, 1);
});
