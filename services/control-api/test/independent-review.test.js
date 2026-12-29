// Q11 and F1. commitChecks' aggregate still treats skipped and neutral as passed.
// independentCheckGap does not: only success on the sha counts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';
import {
  approvalOfRecordPresent,
  INDEPENDENT_REVIEW_CONTEXT,
  independentCheckGap,
  independentMergeGap,
  reviewerApprovedSha,
  runnerCommitPresent,
} from '../src/independent-review.js';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const REVIEWER = 'axle-reviewer[bot]';

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function clientFor(checkRuns, statuses) {
  const now = 1_700_000_000_000;
  const fetchImpl = async (url) => {
    if (String(url).includes('/check-runs')) return jsonResponse({ check_runs: checkRuns });
    if (String(url).includes('/status')) return jsonResponse({ statuses });
    return jsonResponse({});
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  return client;
}

test('Q11: commitChecks aggregate lets skipped and neutral pass, and outcomes keep the conclusion', async () => {
  const checks = await clientFor(
    [
      { name: 'ci', status: 'completed', conclusion: 'skipped' },
      { name: 'neutral-job', status: 'completed', conclusion: 'neutral' },
      { name: 'cancelled-job', status: 'completed', conclusion: 'cancelled' },
      { name: 'unit', status: 'completed', conclusion: 'success' },
      { name: 'still-running', status: 'in_progress', conclusion: null },
    ],
    [
      { context: 'axle/independent-review', state: 'success' },
      { context: 'lint', state: 'failure' },
    ],
  ).commitChecks('example-org/axle', SHA);
  assert.equal(checks.pending, 1);
  assert.equal(
    checks.failed,
    2,
    'cancelled and a failing status count as failed; skipped and neutral do not',
  );
  assert.equal(checks.total, 7);
  assert.deepEqual(
    checks.outcomes.map((o) => o.state),
    ['skipped', 'neutral', 'cancelled', 'success', 'pending', 'success', 'failure'],
  );
  const skippedOnly = await clientFor(
    [{ name: 'ci', status: 'completed', conclusion: 'skipped' }],
    [],
  ).commitChecks('example-org/axle', SHA);
  assert.equal(skippedOnly.failed, 0);
  assert.equal(skippedOnly.pending, 0);
  assert.equal(skippedOnly.total, 1);
  assert.equal(skippedOnly.outcomes[0].state, 'skipped');
  const none = await clientFor([], []).commitChecks('example-org/axle', SHA);
  assert.equal(none.total, 0);
  assert.deepEqual(none.outcomes, []);
});

test('F1 check rule: skipped, neutral, cancelled, and missing do not pass; only success does', () => {
  const skipped = independentCheckGap({
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'skipped' }],
  });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.kind, 'not-success');
  assert.match(skipped.reason, /ci=skipped/);
  for (const state of ['neutral', 'cancelled']) {
    const gap = independentCheckGap({
      pending: 0,
      failed: state === 'cancelled' ? 1 : 0,
      total: 1,
      outcomes: [{ name: 'ci', kind: 'check', state }],
    });
    assert.equal(gap.ok, false, state);
    assert.match(gap.reason, new RegExp(`ci=${state}`), state);
  }
  const missing = independentCheckGap({ pending: 0, failed: 0, total: 0, outcomes: [] });
  assert.equal(missing.ok, false);
  assert.equal(missing.kind, 'missing');
  const red = independentCheckGap({
    pending: 0,
    failed: 1,
    total: 1,
    outcomes: [{ name: 'ci', kind: 'check', state: 'failure' }],
  });
  assert.equal(red.ok, false);
  assert.equal(red.kind, 'failed');
  const green = independentCheckGap({
    pending: 0,
    failed: 0,
    total: 2,
    outcomes: [
      { name: 'ci', kind: 'check', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
    ],
  });
  assert.equal(green.ok, true);
  const mixed = independentCheckGap({
    pending: 0,
    failed: 0,
    total: 2,
    outcomes: [
      { name: 'unit', kind: 'check', state: 'success' },
      { name: 'ci', kind: 'check', state: 'skipped' },
    ],
  });
  assert.equal(mixed.ok, false);
});

test('F1 review rule: an approval counts only on the head sha', () => {
  const approved = (commitId) => [
    {
      id: 1,
      author: REVIEWER,
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  assert.equal(reviewerApprovedSha(approved(SHA), SHA, [REVIEWER]).ok, true);
  const moved = reviewerApprovedSha(approved(SHA), OTHER, [REVIEWER]);
  assert.equal(moved.ok, false);
  assert.equal(moved.reason, 'reviewer approved a different sha');
  assert.equal(reviewerApprovedSha(approved(null), SHA, [REVIEWER]).ok, false);
  const superseded = reviewerApprovedSha(
    [
      ...approved(SHA),
      {
        id: 2,
        author: REVIEWER,
        state: 'CHANGES_REQUESTED',
        commitId: SHA,
        submittedAt: '2026-12-02T00:05:00Z',
      },
    ],
    SHA,
    [REVIEWER],
  );
  assert.equal(superseded.ok, false);
});

test('createPullRequestReview sends commit_id when the review names a sha', async () => {
  const seen = [];
  const now = 1_700_000_000_000;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('/reviews')) {
      seen.push(JSON.parse(init.body));
      return jsonResponse({
        id: 9,
        state: 'APPROVED',
        html_url: 'https://github.com/example-org/axle/pull/1',
      });
    }
    return jsonResponse({});
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  await client.createPullRequestReview('example-org/axle', 1, {
    event: 'APPROVE',
    body: 'ok',
    commitId: SHA,
  });
  assert.equal(seen[0].commit_id, SHA);
  assert.equal(seen[0].event, 'APPROVE');
  await client.createPullRequestReview('example-org/axle', 1, { event: 'COMMENT', body: 'note' });
  assert.equal(seen[1].commit_id, undefined);
  assert.equal(seen[1].event, 'COMMENT');
});

test('dismissPullRequestReview puts the dismissal message on the review', async () => {
  const seen = [];
  const now = 1_700_000_000_000;
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
    return jsonResponse({
      id: 42,
      state: 'DISMISSED',
      html_url: 'https://github.com/example-org/axle/pull/1#pullrequestreview-42',
    });
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  const dismissed = await client.dismissPullRequestReview('example-org/axle', 1, 42, {
    message:
      'Superseded by review on abcdef0: no blocking findings. Non-routine paths are not approved.',
  });
  assert.equal(seen[0].method, 'PUT');
  assert.match(seen[0].url, /\/repos\/example-org\/axle\/pulls\/1\/reviews\/42\/dismissals$/);
  assert.equal(seen[0].body.event, 'DISMISS');
  assert.match(seen[0].body.message, /no blocking findings/);
  assert.equal(dismissed.state, 'DISMISSED');
});

test('F1: a GitHub approval of the merge head is refused when the recorded row is an older head', () => {
  const checks = {
    pending: 0,
    failed: 0,
    total: 1,
    outcomes: [{ name: 'ci', kind: 'check', state: 'success' }],
  };
  const githubApproved = (commitId) => [
    {
      id: 1,
      author: REVIEWER,
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const gap = {
    checks,
    reviews: githubApproved(SHA),
    sha: SHA,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'control-api',
  };
  const moved = independentMergeGap({
    ...gap,
    recordedApprovals: [{ verdict: 'approve', headSha: OTHER, slug: 'hub' }],
  });
  assert.equal(moved.ok, false);
  assert.match(moved.reason, /recorded approval of the head sha/);
  const unpinned = independentMergeGap({
    ...gap,
    reviews: githubApproved(null),
    recordedApprovals: [{ verdict: 'approve', headSha: SHA, slug: 'hub' }],
  });
  assert.equal(unpinned.ok, false);
  assert.match(unpinned.reason, /has not approved the head sha/);
  const mismatched = independentMergeGap({
    ...gap,
    reviews: githubApproved(OTHER),
    recordedApprovals: [{ verdict: 'approve', headSha: SHA, slug: 'hub' }],
  });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.reason, /different sha/);
  const otherHub = independentMergeGap({
    ...gap,
    recordedApprovals: [{ verdict: 'approve', headSha: SHA, slug: 'spoke' }],
  });
  assert.equal(otherHub.ok, false);
  assert.match(otherHub.reason, /recorded approval of the head sha/);
  const held = independentMergeGap({
    ...gap,
    recordedApprovals: [{ verdict: 'approve', headSha: SHA, slug: 'hub' }],
  });
  assert.equal(held.ok, true);
  assert.equal(held.approval, 'reviewer');
});

test('F1 approval of record: class a is the reviewer on that sha; class core is a human on that sha', () => {
  const reviews = [
    {
      id: 1,
      author: REVIEWER,
      state: 'APPROVED',
      commitId: SHA,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const checks = {
    pending: 0,
    failed: 0,
    total: 1,
    outcomes: [{ name: 'ci', kind: 'check', state: 'success' }],
  };
  const recorded = [{ verdict: 'approve', headSha: SHA, slug: 'hub' }];
  const green = independentMergeGap({
    checks,
    reviews,
    sha: SHA,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'control-api',
    recordedApprovals: recorded,
  });
  assert.equal(green.ok, true);
  assert.equal(green.approval, 'reviewer');
  const core = independentMergeGap({
    checks,
    reviews,
    sha: SHA,
    mergeClass: 'core',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'control-api',
    recordedApprovals: recorded,
  });
  assert.equal(core.ok, false);
  assert.match(core.reason, /human approval/);
  const withHuman = independentMergeGap({
    checks,
    reviews: [
      ...reviews,
      {
        id: 2,
        author: 'casey',
        state: 'APPROVED',
        commitId: SHA,
        submittedAt: '2026-12-02T00:01:00Z',
      },
    ],
    sha: SHA,
    mergeClass: 'core',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'hub-agent',
    recordedApprovals: recorded,
  });
  assert.equal(withHuman.ok, true);
  assert.equal(withHuman.approval, 'human');
  const humanOnly = independentMergeGap({
    checks,
    reviews: [
      {
        id: 2,
        author: 'casey',
        state: 'APPROVED',
        commitId: SHA,
        submittedAt: '2026-12-02T00:01:00Z',
      },
    ],
    sha: SHA,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'human',
  });
  assert.equal(humanOnly.ok, false);
  assert.match(humanOnly.reason, /has not approved the head sha/);
});

const REQUIRED = [
  'secrets (gitleaks)',
  'layering law (core knows no tenants)',
  'docs present and linked',
  'charts (chart test suites)',
];

function outcome(name, state) {
  return { name, kind: 'check', state };
}

function checksFor(outcomes) {
  return {
    pending: outcomes.some((item) => item.state === 'pending') ? 1 : 0,
    failed: outcomes.some((item) => item.state === 'failure' || item.state === 'cancelled') ? 1 : 0,
    total: outcomes.length,
    outcomes,
  };
}

test('F1 required contexts: a check skipped by design passes, and a required check must be success', () => {
  const requiredGreen = REQUIRED.map((name) => outcome(name, 'success'));
  const shape1635 = checksFor([
    ...requiredGreen,
    outcome('release', 'skipped'),
    outcome('publish', 'skipped'),
    outcome('release', 'skipped'),
    outcome('publish', 'skipped'),
    outcome('distribute', 'skipped'),
  ]);
  assert.equal(independentCheckGap(shape1635, { required: REQUIRED }).ok, true);

  const requiredSkipped = checksFor([outcome(REQUIRED[0], 'skipped'), ...requiredGreen.slice(1)]);
  const skippedGap = independentCheckGap(requiredSkipped, { required: REQUIRED });
  assert.equal(skippedGap.ok, false);
  assert.equal(skippedGap.kind, 'not-success');
  assert.match(skippedGap.reason, /secrets \(gitleaks\)=skipped/);

  const requiredNeutral = checksFor([outcome(REQUIRED[0], 'neutral'), ...requiredGreen.slice(1)]);
  const neutralRequired = independentCheckGap(requiredNeutral, { required: REQUIRED });
  assert.equal(neutralRequired.ok, false);
  assert.equal(neutralRequired.kind, 'not-success');

  const requiredCancelled = checksFor([
    outcome(REQUIRED[0], 'cancelled'),
    ...requiredGreen.slice(1),
  ]);
  const cancelledRequired = independentCheckGap(requiredCancelled, { required: REQUIRED });
  assert.equal(cancelledRequired.ok, false);
  assert.equal(cancelledRequired.kind, 'not-success');

  const absent = checksFor(requiredGreen.slice(1));
  const absentGap = independentCheckGap(absent, { required: REQUIRED });
  assert.equal(absentGap.ok, false);
  assert.equal(absentGap.kind, 'missing');
  assert.equal(absentGap.reason, 'required check missing on the head sha (secrets (gitleaks))');

  const cancelled = checksFor([...requiredGreen, outcome('publish', 'cancelled')]);
  const cancelledGap = independentCheckGap(cancelled, { required: REQUIRED });
  assert.equal(cancelledGap.ok, false);
  assert.equal(cancelledGap.kind, 'failed');
  assert.match(cancelledGap.reason, /checks failed on the head sha \(publish=cancelled\)/);

  const failed = checksFor([...requiredGreen, outcome('publish', 'failure')]);
  const failedGap = independentCheckGap(failed, { required: REQUIRED });
  assert.equal(failedGap.ok, false);
  assert.equal(failedGap.kind, 'failed');
  assert.match(failedGap.reason, /checks failed on the head sha \(publish=failure\)/);

  const neutral = checksFor([...requiredGreen, outcome('publish', 'neutral')]);
  assert.equal(independentCheckGap(neutral, { required: REQUIRED }).ok, true);

  const pending = checksFor([...requiredGreen, outcome('publish', 'pending')]);
  const pendingGap = independentCheckGap(pending, { required: REQUIRED });
  assert.equal(pendingGap.ok, false);
  assert.equal(pendingGap.kind, 'pending');
  assert.match(pendingGap.reason, /publish=pending/);

  const twice = checksFor([
    outcome(REQUIRED[0], 'success'),
    outcome(REQUIRED[0], 'skipped'),
    ...requiredGreen.slice(1),
  ]);
  const twiceGap = independentCheckGap(twice, { required: REQUIRED });
  assert.equal(twiceGap.ok, false);
  assert.equal(twiceGap.kind, 'not-success');
  assert.match(twiceGap.reason, /secrets \(gitleaks\)=skipped/);

  assert.equal(independentCheckGap(shape1635).kind, 'not-success');
  assert.equal(independentCheckGap(shape1635, { required: [] }).kind, 'not-success');
  assert.equal(independentCheckGap(requiredSkipped).kind, 'not-success');
  assert.equal(independentCheckGap(absent).ok, true);
  assert.equal(independentCheckGap(cancelled).kind, 'not-success');
  assert.equal(independentCheckGap(failed).kind, 'failed');
  assert.equal(independentCheckGap(neutral).kind, 'not-success');
  assert.equal(independentCheckGap(pending).kind, 'pending');
  assert.equal(independentCheckGap(twice).kind, 'not-success');
});

test('independentMergeGap passes requiredChecks through to the check rule', () => {
  const checks = checksFor([
    ...REQUIRED.map((name) => outcome(name, 'success')),
    outcome('publish', 'skipped'),
    outcome('release', 'skipped'),
    outcome('distribute', 'skipped'),
  ]);
  const reviews = [
    {
      id: 1,
      author: REVIEWER,
      state: 'APPROVED',
      commitId: SHA,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const gap = independentMergeGap({
    checks,
    reviews,
    sha: SHA,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'control-api',
    requiredChecks: REQUIRED,
    recordedApprovals: [{ verdict: 'approve', headSha: SHA, slug: 'hub' }],
  });
  assert.equal(gap.ok, true);
  assert.equal(gap.approval, 'reviewer');
  const blocked = independentMergeGap({
    checks,
    reviews,
    sha: SHA,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'control-api',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.kind, 'not-success');
  const requiredSkipped = independentMergeGap({
    checks: checksFor([
      outcome(REQUIRED[0], 'skipped'),
      ...REQUIRED.slice(1).map((name) => outcome(name, 'success')),
    ]),
    reviews,
    sha: SHA,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER],
    humanLogins: ['casey'],
    callerKind: 'control-api',
    requiredChecks: REQUIRED,
  });
  assert.equal(requiredSkipped.ok, false);
  assert.equal(requiredSkipped.kind, 'not-success');
  assert.match(requiredSkipped.reason, /secrets \(gitleaks\)=skipped/);
});

function personCommit(overrides = {}) {
  return {
    sha: 'c'.repeat(40),
    parents: 1,
    authorLogin: 'casey',
    authorName: 'Casey',
    authorEmail: 'casey@example.com',
    committerLogin: 'casey',
    committerName: 'Casey',
    committerEmail: 'casey@example.com',
    verified: false,
    ...overrides,
  };
}

const RUNNER_AUTHOR = { name: 'axle-runner[bot]', email: 'axle-runner@noreply.invalid' };
const RUNNER_OPTS = { botLogin: 'fleet-app[bot]', runnerAuthor: RUNNER_AUTHOR };

test('runnerCommitPresent is true for a commit with the runner name', () => {
  assert.equal(
    runnerCommitPresent([personCommit({ authorName: RUNNER_AUTHOR.name })], RUNNER_OPTS),
    true,
  );
});

test('runnerCommitPresent is true for the runner email in another case', () => {
  assert.equal(
    runnerCommitPresent(
      [personCommit({ authorEmail: 'Axle-Runner@Noreply.INVALID' })],
      RUNNER_OPTS,
    ),
    true,
  );
});

test('runnerCommitPresent is true for the bot login as author', () => {
  assert.equal(
    runnerCommitPresent([personCommit({ authorLogin: RUNNER_OPTS.botLogin })], RUNNER_OPTS),
    true,
  );
});

test('runnerCommitPresent is true for the bot login as committer', () => {
  assert.equal(
    runnerCommitPresent([personCommit({ committerLogin: RUNNER_OPTS.botLogin })], RUNNER_OPTS),
    true,
  );
});

test('runnerCommitPresent is false for commits by a person only', () => {
  assert.equal(runnerCommitPresent([personCommit(), personCommit()], RUNNER_OPTS), false);
});

test('runnerCommitPresent ignores a verified web-flow merge from the base', () => {
  const merge = personCommit({
    parents: 2,
    authorLogin: RUNNER_OPTS.botLogin,
    committerLogin: 'web-flow',
    verified: true,
  });
  assert.equal(runnerCommitPresent([merge], RUNNER_OPTS), false);
});

test('runnerCommitPresent counts that merge when it is not verified', () => {
  const merge = personCommit({
    parents: 2,
    authorLogin: RUNNER_OPTS.botLogin,
    committerLogin: 'web-flow',
    verified: false,
  });
  assert.equal(runnerCommitPresent([merge], RUNNER_OPTS), true);
});

test('runnerCommitPresent counts a runner commit GitHub rebased', () => {
  const rebased = personCommit({
    parents: 1,
    authorName: RUNNER_AUTHOR.name,
    authorEmail: RUNNER_AUTHOR.email,
    committerLogin: 'web-flow',
    verified: true,
  });
  assert.equal(runnerCommitPresent([rebased], RUNNER_OPTS), true);
});

test('runnerCommitPresent is true for a list of 250 commits', () => {
  assert.equal(
    runnerCommitPresent(
      Array.from({ length: 250 }, () => personCommit()),
      RUNNER_OPTS,
    ),
    true,
  );
});

test('runnerCommitPresent is false for an empty list', () => {
  assert.equal(runnerCommitPresent([], RUNNER_OPTS), false);
});

test('F1 approval of record: assistant callerKind cannot use hubAdminMergeWithoutApproval or merge class b/core', () => {
  const reviewerApproved = [
    {
      id: 1,
      author: REVIEWER,
      state: 'APPROVED',
      commitId: SHA,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const humanApproved = [
    {
      id: 2,
      author: 'reserved-admin',
      state: 'APPROVED',
      commitId: SHA,
      submittedAt: '2026-12-02T00:01:00Z',
    },
  ];
  for (const mergeClass of ['b', 'core']) {
    const res = approvalOfRecordPresent({
      mergeClass,
      reviews: humanApproved,
      sha: SHA,
      reviewerLogins: [REVIEWER],
      humanLogins: ['reserved-admin'],
      callerKind: 'assistant',
      hubAdminMergeWithoutApproval: true,
    });
    assert.equal(res.ok, false);
    assert.match(res.reason, /assistant accounts do not merge it/);
  }
  const unreviewedA = approvalOfRecordPresent({
    mergeClass: 'a',
    reviews: [],
    sha: SHA,
    reviewerLogins: [REVIEWER],
    humanLogins: ['reserved-admin'],
    callerKind: 'assistant',
    hubAdminMergeWithoutApproval: true,
  });
  assert.equal(unreviewedA.ok, false);
  const reviewedA = approvalOfRecordPresent({
    mergeClass: 'a',
    reviews: reviewerApproved,
    sha: SHA,
    reviewerLogins: [REVIEWER],
    humanLogins: ['reserved-admin'],
    callerKind: 'assistant',
    hubAdminMergeWithoutApproval: true,
  });
  assert.equal(reviewedA.ok, true);
  assert.equal(reviewedA.approval, 'reviewer');
});
