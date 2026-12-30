// After a no-blocker review, the hub reviewer dismisses only its own earlier
// CHANGES_REQUESTED reviews on the current head. GitHub otherwise keeps that
// change request in force across pushes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIFF_CAP, Reviews, SELF_DISMISS_LEGACY_CATCHUP_REASON } from '../src/reviews.js';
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
  auto = true,
  selfDismissSuperseded,
  maxFreshReviewsPerHead,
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
  const llm = { calls: 0 };
  const baseFetch = fakeLlm(answer);
  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      routinePaths: ROUTINE,
      auto,
      llmKey: 'sk-reviewer-key',
      model: 'reviewer',
      persona: 'governance',
      display: 'Reviewer',
      llmProxyUrl: 'http://llm-proxy:4000',
      ...(selfDismissSuperseded === undefined ? {} : { selfDismissSuperseded }),
      ...(maxFreshReviewsPerHead === undefined ? {} : { maxFreshReviewsPerHead }),
    },
    fetchImpl: async (...args) => {
      llm.calls += 1;
      return baseFetch(...args);
    },
  });
  return { pool, audit, github, reviewerGithub, reviews, llm };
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

test('nothing is dismissed when findings are missing or malformed', async () => {
  for (const answer of [
    { verdict: 'comment', summary: 'Looks fine.', no_blockers: true },
    { verdict: 'comment', summary: 'Looks fine.', findings: [1], no_blockers: true },
    { verdict: 'comment', summary: 'Looks fine.', findings: ['keep me', 1], no_blockers: true },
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

test('a non-blocking-only review on the current head dismisses superseded change requests', async () => {
  for (const findings of [
    ['note'],
    ['nit: rename the helper'],
    ['[minor] wrap the log line'],
    ['informational: docs already cover this'],
    ['non-blocking: consider a shorter name'],
  ]) {
    const { reviewerGithub, reviews } = build({
      answer: {
        verdict: 'comment',
        summary: 'Blockers are fixed.',
        findings,
        no_blockers: true,
      },
    });
    await reviews.requestForRunner(RUNNER);
    assert.equal(reviewerGithub.reviews[0].event, 'COMMENT', JSON.stringify(findings));
    assert.equal(reviewerGithub.dismissals.length, 1, JSON.stringify(findings));
    assert.equal(reviewerGithub.dismissals[0].id, 42);
  }
});

test('a blocking or important finding does not dismiss earlier change requests', async () => {
  for (const findings of [
    ['[blocking] missing caller update'],
    ['(blocker) race condition'],
    ['**important** missing validation'],
    ['**critical:** nil dereference'],
    ['high: unchecked error'],
    ['major: breaks contract'],
    ['- [blocking] missing caller update'],
    ['1. **important** broken caller'],
    ['`[blocking]` missing test'],
    ['`blocking:` missing test'],
    ['*important:* missing test'],
    ['Severity: high — missing auth check'],
    ['**Severity:** critical — secret leak'],
    ['P0: auth bypass'],
    ['P1: data loss'],
    ['[P0] crash on startup'],
    ['important: leaked credential in the diff'],
    ['nit: rename the helper', '[blocking] broken caller'],
  ]) {
    const { reviewerGithub, reviews } = build({
      answer: {
        verdict: 'comment',
        summary: 'Needs another look.',
        findings,
        no_blockers: true,
      },
    });
    await reviews.requestForRunner(RUNNER);
    assert.equal(reviewerGithub.reviews[0].event, 'REQUEST_CHANGES', JSON.stringify(findings));
    assert.equal(reviewerGithub.dismissals.length, 0, JSON.stringify(findings));
  }
});

test('prose findings containing severity words do not upgrade verdict or block dismissal', async () => {
  for (const finding of [
    'Blocker from the last round is fixed.',
    'High-level structure looks good.',
    'Critical path now has a test.',
    'Major version bump of the client is fine.',
    'Important context: docs already updated.',
    '- High-level structure looks good.',
    '1. Important context: docs already updated.',
    '**Important context:** docs already updated.',
    'P0 bug was already resolved.',
    'Severity: high-level structure looks good.',
    '`high` constant is fine.',
  ]) {
    const { reviewerGithub, reviews } = build({
      answer: {
        verdict: 'comment',
        summary: 'No remaining blockers.',
        findings: [finding],
        no_blockers: true,
      },
    });
    await reviews.requestForRunner(RUNNER);
    assert.equal(reviewerGithub.reviews[0].event, 'COMMENT', finding);
    assert.equal(reviewerGithub.dismissals.length, 1, finding);
    assert.equal(reviewerGithub.dismissals[0].id, 42);
  }
});

test('a later explicit blocking label is not hidden by a leading non-blocking label', async () => {
  for (const finding of [
    '[nit] [blocking] exploitable auth bypass',
    'non-blocking: [critical] auth bypass',
    '[nit] later blocking: caller broken',
    'minor: (important) secret logged',
  ]) {
    const { reviewerGithub, reviews } = build({
      answer: {
        verdict: 'comment',
        summary: 'Needs another look.',
        findings: [finding],
        no_blockers: true,
      },
    });
    await reviews.requestForRunner(RUNNER);
    assert.equal(reviewerGithub.reviews[0].event, 'REQUEST_CHANGES', finding);
    assert.equal(reviewerGithub.dismissals.length, 0, finding);
  }
});

test('leading non-blocking labels stay non-blocking even if prose mentions blocking', async () => {
  for (const finding of [
    '[nit] blocker from earlier is resolved',
    'Severity: low — minor cleanup',
    'P2: optional refactor',
  ]) {
    const { reviewerGithub, reviews } = build({
      answer: {
        verdict: 'comment',
        summary: 'No remaining blockers.',
        findings: [finding],
        no_blockers: true,
      },
    });
    await reviews.requestForRunner(RUNNER);
    assert.equal(reviewerGithub.reviews[0].event, 'COMMENT', finding);
    assert.equal(reviewerGithub.dismissals.length, 1, finding);
    assert.equal(reviewerGithub.dismissals[0].id, 42);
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

test('a human CHANGES_REQUESTED is never dismissed', async () => {
  const { reviewerGithub, reviews } = build({
    answer: {
      verdict: 'comment',
      summary: 'Blockers are fixed.',
      findings: ['nit: rename the helper'],
      no_blockers: true,
    },
  });
  reviewerGithub.priorReviews = [
    priorChangeRequest({ id: 42, author: OWN }),
    priorChangeRequest({ id: 88, author: 'human-reviewer' }),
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

function seedDecidedHead({
  pool,
  audit,
  reviewerGithub,
  reviewId = 'rev-decided-head',
  slug = 'hub',
  findings = ['nit: rename the helper'],
  githubReviewId = 88,
  reviewer = 'hub-agent:governance',
  model = 'reviewer',
  verdict = 'comment',
  postedAs = 'review',
  state = 'COMMENTED',
  auditActor = reviewer,
  auditData = {},
  omitAudit = false,
  priorReviews,
} = {}) {
  const body = [
    `**Reviewer:** Reviewer (hub reviewer persona \`governance\`) · model \`${model}\` via LiteLLM · runner \`runner-u\` · review \`rev-deci\``,
    '',
    'Blockers are fixed.',
    '',
    ...findings.map((f) => `- ${f}`),
    '',
    'Routine paths: no — approval counts only for routine paths. This review never merges.',
  ].join('\n');
  pool.tables.reviews.push({
    id: reviewId,
    runner_id: RUNNER.id,
    slug,
    repo: RUNNER.repo,
    pr_number: 7,
    pr_url: RUNNER.pr.url,
    routine: false,
    status: verdict === 'approve' ? 'approved' : 'commented',
    reviewer,
    model,
    summary: 'Blockers are fixed.',
    github_review_id: githubReviewId,
    head_sha: HEAD,
    verdict,
    posted_as: postedAs,
    created_at: new Date('2026-06-01T00:00:00Z'),
    decided_at: new Date('2026-06-01T00:00:00Z'),
  });
  if (audit && !omitAudit) {
    audit.events.push({
      id: `audit-${reviewId}`,
      ts: '2026-06-01T00:00:00Z',
      slug,
      event: 'review.posted',
      actor: auditActor,
      subject: reviewId,
      data: {
        runnerId: RUNNER.id,
        pr: { url: RUNNER.pr.url, number: 7 },
        verdict,
        postedAs,
        prAuthor: 'pr-author',
        model,
        routine: false,
        githubReviewId,
        downgraded: false,
        sha: HEAD,
        ...auditData,
      },
    });
  }
  const postedReview = {
    id: githubReviewId,
    author: OWN,
    state,
    body,
    submittedAt: '2026-06-01T00:00:00Z',
    commitId: HEAD,
    url: `https://github.com/your-org/fleet-repo/pull/7#pullrequestreview-${githubReviewId}`,
  };
  reviewerGithub.priorReviews = [
    ...(priorReviews ?? [priorChangeRequest({ id: 42, author: OWN, commitId: OLD })]),
    postedReview,
  ];
  return postedReview;
}

function buildSweep(opts = {}) {
  const built = build(opts);
  built.reviews.cfg.sweepRepos = [RUNNER.repo];
  built.github.listPullRequests = async () => [
    { number: 7, draft: false, author: 'pr-author', state: 'open', url: RUNNER.pr.url },
  ];
  return built;
}

test('the sweep catches up an already-decided no-blocker head with leftover change requests', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  seedDecidedHead({ pool, audit, reviewerGithub, auditData: { dismissEligible: true } });
  const first = await reviews.sweepOpenPulls();
  assert.equal(first.errors, 0);
  assert.equal(first.rerequested, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 1);
  assert.equal(reviewerGithub.dismissals[0].id, 42);
  const dismissed = audit.events.filter((e) => e.event === 'review.dismissed');
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].data.dismissedReviewId, 42);
  assert.equal(dismissed[0].data.githubReviewId, 88);
  assert.equal(dismissed[0].data.sha, HEAD);
});

test('the catch-up sweep honors dismissEligible false without dismissing or re-reviewing', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  seedDecidedHead({
    pool,
    audit,
    reviewerGithub,
    findings: ['nit: rename the helper'],
    auditData: { dismissEligible: false },
  });
  const result = await reviews.sweepOpenPulls();
  assert.equal(result.errors, 0);
  assert.equal(result.rerequested, 0);
  assert.equal(reviewerGithub.dismissals.length, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
  assert.equal(audit.events.filter((e) => e.event === 'review.rerequested').length, 0);
});

test('the catch-up sweep refuses when the review.posted audit event is missing', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  seedDecidedHead({ pool, audit, reviewerGithub, omitAudit: true });
  await reviews.sweepOpenPulls();
  assert.equal(reviewerGithub.dismissals.length, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
});

test('legacy row without dismissEligible does not dismiss directly even when independence looks fine', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep({ auto: false });
  const postedReview = seedDecidedHead({
    pool,
    audit,
    reviewerGithub,
    auditData: {
      independence: {
        seat: 'governance',
        reviewerModel: 'anthropic/claude-x',
        reviewerFamily: 'anthropic',
        coderModels: ['openai/gpt-5'],
        coderFamilies: ['openai'],
        modelSource: 'litellm-response',
        bestEffort: false,
        sameModelFamily: false,
      },
    },
  });
  const row = await reviews.get('rev-decided-head');
  assert.equal(await reviews.decidedReviewClearsBlockers(row, postedReview), false);
  const result = await reviews.sweepOpenPulls();
  assert.equal(result.errors, 0);
  assert.equal(result.rerequested, 0);
  assert.equal(reviewerGithub.dismissals.length, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
});

test('legacy row with a failed-independence shape (no ok key) does not dismiss directly', async () => {
  const cases = [
    {
      name: 'real failed-check shape with no ok key and no downgradedReason',
      auditData: {
        independence: {
          seat: 'governance',
          reviewerModel: 'anthropic/claude-x',
          reviewerFamily: 'anthropic',
          coderModels: ['openai/gpt-5'],
          coderFamilies: ['openai'],
          modelSource: 'litellm-response',
          bestEffort: false,
          sameModelFamily: false,
        },
      },
    },
    {
      name: 'downgraded for same_model_family',
      auditData: { downgraded: true, downgradedReason: 'same_model_family' },
    },
    { name: 'sameModelFamily flag', auditData: { sameModelFamily: true } },
    {
      name: 'unknown reviewer family',
      auditData: {
        independence: {
          seat: 'governance',
          reviewerModel: 'unknown-model',
          reviewerFamily: null,
          coderModels: ['openai/gpt-5'],
          coderFamilies: ['openai'],
          bestEffort: false,
          sameModelFamily: false,
          modelSource: 'litellm-response',
        },
      },
    },
    {
      name: 'empty coder families',
      auditData: {
        independence: {
          seat: 'governance',
          reviewerModel: 'anthropic/claude-x',
          reviewerFamily: 'anthropic',
          coderModels: [],
          coderFamilies: [],
          bestEffort: false,
          sameModelFamily: false,
          modelSource: 'litellm-response',
        },
      },
    },
    {
      name: 'bestEffort independence',
      auditData: {
        independence: {
          seat: 'governance',
          reviewerModel: 'anthropic/claude-x',
          reviewerFamily: 'anthropic',
          coderModels: ['openai/gpt-5'],
          coderFamilies: ['openai'],
          bestEffort: true,
          sameModelFamily: false,
          modelSource: 'litellm-response',
        },
      },
    },
  ];
  for (const c of cases) {
    const { pool, audit, reviewerGithub, reviews } = buildSweep({ files: ['docs/runbook.md'] });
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
    const postedReview = seedDecidedHead({ pool, audit, reviewerGithub, auditData: c.auditData });
    const row = await reviews.get('rev-decided-head');
    assert.equal(await reviews.decidedReviewClearsBlockers(row, postedReview), false, c.name);
    await reviews.sweepOpenPulls();
    assert.equal(reviewerGithub.dismissals.length, 0, c.name);
  }
});

test('legacy manual decision by the reviewer seat itself does not dismiss directly', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep({
    answer: {
      verdict: 'comment',
      summary: 'Still reviewing.',
      findings: ['needs follow-up'],
      no_blockers: false,
    },
  });
  const postedReview = seedDecidedHead({
    pool,
    audit,
    reviewerGithub,
    reviewer: 'hub-agent:governance',
    auditActor: 'hub-agent:governance',
    model: 'anthropic/claude-x',
  });
  const row = await reviews.get('rev-decided-head');
  assert.equal(await reviews.decidedReviewClearsBlockers(row, postedReview), false);
  await reviews.sweepOpenPulls();
  assert.equal(llm.calls, 1, 'fresh automatic review runs instead of trusting the legacy row');
  assert.equal(reviewerGithub.dismissals.length, 0);

  const autoOff = buildSweep({ auto: false });
  const offPosted = seedDecidedHead({
    pool: autoOff.pool,
    audit: autoOff.audit,
    reviewerGithub: autoOff.reviewerGithub,
    reviewer: 'hub-agent:governance',
    auditActor: 'hub-agent:governance',
    model: 'anthropic/claude-x',
  });
  const offRow = await autoOff.reviews.get('rev-decided-head');
  assert.equal(await autoOff.reviews.decidedReviewClearsBlockers(offRow, offPosted), false);
  await autoOff.reviews.sweepOpenPulls();
  assert.equal(autoOff.reviewerGithub.dismissals.length, 0);
  assert.equal(autoOff.llm.calls, 0);
  assert.equal(autoOff.pool.tables.reviews.length, 1);
});

test('manual decide records manual true, does not dismiss on post, and is refused by catch-up', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  pool.tables.reviews.push({
    id: 'rev-manual',
    runner_id: RUNNER.id,
    slug: 'hub',
    repo: RUNNER.repo,
    pr_number: 7,
    pr_url: RUNNER.pr.url,
    routine: false,
    status: 'pending',
    reviewer: '',
    model: '',
    summary: '',
    github_review_id: null,
    head_sha: HEAD,
    verdict: '',
    posted_as: '',
    created_at: new Date('2026-06-01T00:00:00Z'),
    decided_at: null,
  });
  await reviews.decide(
    'rev-manual',
    { event: 'comment', body: 'Manual note.', model: 'anthropic/claude-x', headSha: HEAD },
    { kind: 'hub-agent', persona: 'governance', scopes: ['reviews:post'] },
  );
  const posted = audit.events.find(
    (e) => e.event === 'review.posted' && e.subject === 'rev-manual',
  );
  assert.ok(posted);
  assert.equal(posted.data.manual, true);
  assert.equal(posted.data.dismissEligible, false);
  assert.equal(reviewerGithub.dismissals.length, 0);
  await reviews.sweepOpenPulls();
  assert.equal(reviewerGithub.dismissals.length, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
});

test('legacy head with a leftover own change request requests exactly one fresh automatic review', async () => {
  let nowMs = Date.parse('2026-06-01T00:10:00Z');
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  reviews.now = () => nowMs;
  seedDecidedHead({
    pool,
    audit,
    reviewerGithub,
    findings: ['Consider extracting this helper.'],
    auditData: {
      downgraded: true,
      downgradedReason: 'non_routine_paths',
    },
  });

  const first = await reviews.sweepOpenPulls();
  assert.equal(first.errors, 0);
  assert.equal(first.rerequested, 1);
  assert.equal(llm.calls, 1);
  assert.equal(pool.tables.reviews.length, 2);
  const rerequested = audit.events.filter((e) => e.event === 'review.rerequested');
  assert.equal(rerequested.length, 1);
  assert.equal(rerequested[0].data.sameHead, true);
  assert.equal(rerequested[0].data.priorReviewId, 'rev-decided-head');
  assert.equal(rerequested[0].data.headSha, HEAD);
  assert.equal(rerequested[0].data.reason, SELF_DISMISS_LEGACY_CATCHUP_REASON);
  const freshPosted = audit.events.find(
    (e) => e.event === 'review.posted' && e.subject !== 'rev-decided-head',
  );
  assert.ok(freshPosted);
  assert.equal(freshPosted.data.manual, undefined);
  assert.equal(freshPosted.data.noBlockers, true);
  assert.equal(freshPosted.data.dismissEligible, true);
  assert.equal(reviewerGithub.reviews.length, 1);
  assert.deepEqual(
    reviewerGithub.dismissals.map((d) => d.id),
    [42],
  );
  const dismissed = audit.events.filter((e) => e.event === 'review.dismissed');
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].data.githubReviewId, reviewerGithub.reviews[0].id);

  // Repeat immediately and after the catch-up rate-limit window: no second fresh review.
  const second = await reviews.sweepOpenPulls();
  assert.equal(second.errors, 0);
  assert.equal(second.rerequested, 0);
  nowMs += 6 * 60 * 1000;
  const third = await reviews.sweepOpenPulls();
  assert.equal(third.errors, 0);
  assert.equal(third.rerequested, 0);
  assert.equal(llm.calls, 1);
  assert.equal(pool.tables.reviews.length, 2);
  assert.equal(audit.events.filter((e) => e.event === 'review.rerequested').length, 1);
  assert.equal(reviewerGithub.reviews.length, 1);
});

test('legacy head refusal from requestManual is skipped and not retried in the same process', async () => {
  const cases = [
    {
      name: 'already approved head',
      opts: {},
      seed: { verdict: 'approve', state: 'APPROVED' },
    },
    {
      name: 'fresh review cap reached',
      opts: { maxFreshReviewsPerHead: 1 },
      seed: {},
    },
  ];
  for (const c of cases) {
    let nowMs = Date.parse('2026-06-01T00:10:00Z');
    const { pool, audit, reviewerGithub, reviews, llm } = buildSweep(c.opts);
    reviews.now = () => nowMs;
    seedDecidedHead({ pool, audit, reviewerGithub, ...c.seed });
    let requestCalls = 0;
    const orig = reviews.requestManual.bind(reviews);
    reviews.requestManual = async (...args) => {
      requestCalls += 1;
      return orig(...args);
    };
    const first = await reviews.sweepOpenPulls();
    assert.equal(first.errors, 0, c.name);
    assert.equal(first.rerequested, 0, c.name);
    assert.equal(requestCalls, 1, c.name);
    assert.equal(llm.calls, 0, c.name);
    assert.equal(reviewerGithub.dismissals.length, 0, c.name);
    assert.equal(pool.tables.reviews.length, 1, c.name);

    nowMs += 6 * 60 * 1000;
    const second = await reviews.sweepOpenPulls();
    assert.equal(second.errors, 0, c.name);
    assert.equal(second.rerequested, 0, c.name);
    assert.equal(requestCalls, 1, `${c.name}: must not retry in same process`);
  }
});

test('legacy head with no leftover own change request requests nothing', async () => {
  const cases = [
    {
      name: 'only human and other-bot change requests',
      priorReviews: [
        priorChangeRequest({ id: 77, author: 'other-bot[bot]', commitId: OLD }),
        priorChangeRequest({ id: 89, author: 'human-reviewer', commitId: OLD }),
      ],
    },
    {
      name: 'own change request on the same commit',
      priorReviews: [priorChangeRequest({ id: 42, author: OWN, commitId: HEAD })],
    },
  ];
  for (const c of cases) {
    const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
    seedDecidedHead({ pool, audit, reviewerGithub, priorReviews: c.priorReviews });
    const result = await reviews.sweepOpenPulls();
    assert.equal(result.errors, 0, c.name);
    assert.equal(result.rerequested, 0, c.name);
    assert.equal(llm.calls, 0, c.name);
    assert.equal(pool.tables.reviews.length, 1, c.name);
    assert.equal(audit.events.filter((e) => e.event === 'review.rerequested').length, 0, c.name);
    assert.equal(reviewerGithub.reviews.length, 0, c.name);
    assert.equal(reviewerGithub.dismissals.length, 0, c.name);
  }
});

test('legacy tenant review neither dismisses nor requests a fresh review', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  seedDecidedHead({ pool, audit, reviewerGithub, slug: 'tenant-a' });
  const result = await reviews.sweepOpenPulls();
  assert.equal(result.errors, 0);
  assert.equal(result.rerequested, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('legacy head with selfDismissSuperseded off neither dismisses nor requests a fresh review', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep({
    selfDismissSuperseded: false,
  });
  seedDecidedHead({ pool, audit, reviewerGithub });
  const result = await reviews.sweepOpenPulls();
  assert.equal(result.errors, 0);
  assert.equal(result.rerequested, 0);
  assert.equal(llm.calls, 0);
  assert.equal(pool.tables.reviews.length, 1);
  assert.equal(reviewerGithub.dismissals.length, 0);
});

test('catch-up sweep never dismisses a human or other-bot CHANGES_REQUESTED', async () => {
  const { pool, audit, reviewerGithub, reviews } = buildSweep();
  seedDecidedHead({
    pool,
    audit,
    reviewerGithub,
    auditData: { dismissEligible: true },
    priorReviews: [
      priorChangeRequest({ id: 42, author: OWN, commitId: OLD }),
      priorChangeRequest({ id: 77, author: 'other-bot[bot]', commitId: OLD }),
      priorChangeRequest({ id: 89, author: 'human-reviewer', commitId: OLD }),
    ],
  });
  await reviews.sweepOpenPulls();
  assert.deepEqual(
    reviewerGithub.dismissals.map((d) => d.id),
    [42],
  );

  const onlyOthers = buildSweep();
  seedDecidedHead({
    pool: onlyOthers.pool,
    audit: onlyOthers.audit,
    reviewerGithub: onlyOthers.reviewerGithub,
    auditData: { dismissEligible: true },
    priorReviews: [
      priorChangeRequest({ id: 77, author: 'other-bot[bot]', commitId: OLD }),
      priorChangeRequest({ id: 89, author: 'human-reviewer', commitId: OLD }),
    ],
  });
  await onlyOthers.reviews.sweepOpenPulls();
  assert.equal(onlyOthers.reviewerGithub.dismissals.length, 0);
});

test('the catch-up sweep does not dismiss when the decided head records dismissEligible false', async () => {
  const { pool, audit, reviewerGithub, reviews, llm } = buildSweep();
  seedDecidedHead({
    pool,
    audit,
    reviewerGithub,
    findings: ['[blocking] missing caller update'],
    auditData: { dismissEligible: false },
  });
  await reviews.sweepOpenPulls();
  assert.equal(reviewerGithub.dismissals.length, 0);
  assert.equal(llm.calls, 0);
});

test('the catch-up sweep is idempotent and rate-limited', async () => {
  let nowMs = Date.parse('2026-06-01T00:10:00Z');
  const { pool, audit, reviewerGithub, reviews } = buildSweep();
  reviews.now = () => nowMs;
  seedDecidedHead({ pool, audit, reviewerGithub, auditData: { dismissEligible: true } });
  await reviews.sweepOpenPulls();
  assert.equal(reviewerGithub.dismissals.length, 1);
  await reviews.sweepOpenPulls();
  assert.equal(reviewerGithub.dismissals.length, 1, 'repeat sweep does not dismiss again');
  reviewerGithub.priorReviews[0].state = 'CHANGES_REQUESTED';
  await reviews.sweepOpenPulls();
  assert.equal(
    reviewerGithub.dismissals.length,
    1,
    'inside the rate-limit window a restored change request is left alone',
  );
  nowMs += 6 * 60 * 1000;
  await reviews.sweepOpenPulls();
  assert.equal(
    reviewerGithub.dismissals.length,
    2,
    'after the window the leftover request is dismissed',
  );
  nowMs += 6 * 60 * 1000;
  await reviews.sweepOpenPulls();
  assert.equal(
    reviewerGithub.dismissals.length,
    2,
    'after the rate-limit window a dismissed review stays dismissed',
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
