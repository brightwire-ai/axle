import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient, parseQueuePullNumbers } from '../src/github.js';
import { INDEPENDENT_REVIEW_CONTEXT, independentCheckGap } from '../src/independent-review.js';
import { latestReviewerStatus, Reviews } from '../src/reviews.js';
import { FakeAudit, FakeGitHub, MemPool } from './fakes.js';

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function clientFor(fetchImpl) {
  const now = 1_700_000_000_000;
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

function makeHarness({
  requireIndependentVerification = true,
  withReviewer = true,
  reviewerLogin = 'axle-reviewer[bot]',
  sweepRepos = ['example-org/axle'],
  prs = {},
  statuses = {},
  queueRefs = [],
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHub({});
  github.listPullRequests = async () => [];
  github.pullRequest = async (repo, number) => {
    const entry = prs[number];
    if (entry instanceof Error) throw entry;
    if (!entry) {
      const err = new Error('not found');
      err.status = 404;
      throw err;
    }
    return {
      number,
      title: `PR ${number}`,
      body: '',
      author: entry.author || 'someone',
      state: entry.state || 'open',
      merged: Boolean(entry.merged),
      draft: Boolean(entry.draft),
      headSha: entry.headSha,
      headRef: entry.headRef || `feat/${number}`,
      baseRef: entry.baseRef || 'main',
      mergeableState: 'clean',
      url: `https://example.com/${repo}/pull/${number}`,
    };
  };
  github.listMergeQueueRefs = async () => queueRefs;
  github.commitStatuses = async (_repo, sha) => statuses[sha] || [];
  const fleetPosted = [];
  github.createCommitStatus = async (repo, sha, payload) => {
    fleetPosted.push({ repo, sha, ...payload });
    return { state: payload.state, context: payload.context, sha };
  };

  const reviewerPosted = [];
  const reviewerGithub = withReviewer
    ? {
        botLogin: async () => reviewerLogin,
        createCommitStatus: async (repo, sha, payload) => {
          reviewerPosted.push({ repo, sha, ...payload });
          const list = statuses[sha] || [];
          list.unshift({
            id: String(1000 + reviewerPosted.length),
            context: payload.context,
            state: payload.state,
            creatorLogin: reviewerLogin,
            description: payload.description || '',
            createdAt: new Date(1_700_000_000_000 + reviewerPosted.length * 1000).toISOString(),
          });
          statuses[sha] = list;
          return { state: payload.state, context: payload.context, sha };
        },
      }
    : null;

  const reviews = new Reviews({
    pool,
    audit,
    github,
    reviewerGithub,
    config: {
      routinePaths: ['docs/**'],
      auto: false,
      hubSlug: 'hub',
      sweepRepos,
      requireIndependentVerification,
    },
  });
  return { pool, audit, github, reviewerGithub, reviews, reviewerPosted, fleetPosted, statuses };
}

test('parseQueuePullNumbers accepts valid merge-queue refs and rejects malformed ones', () => {
  assert.deepEqual(
    parseQueuePullNumbers('refs/heads/gh-readonly-queue/main/pr-42-abcdef1234'),
    [42],
  );
  assert.deepEqual(
    parseQueuePullNumbers('gh-readonly-queue/release/1.2/pr-10-aaa-pr-20-bbb-pr-10-ccc'),
    [10, 20],
  );
  for (const bad of [
    '',
    null,
    'refs/heads/main',
    'refs/heads/feature/pr-10-aaa',
    'gh-readonly-queue/pr-10-aaa',
    'gh-readonly-queue/main/pr-0-aaa',
    'gh-readonly-queue/main/pr-10-aaa-extra',
    'gh-readonly-queue/main/not-a-pr',
  ]) {
    assert.deepEqual(parseQueuePullNumbers(bad), [], `expected [] for ${String(bad)}`);
  }
});

test('GitHubClient.listMergeQueueRefs and commitStatuses normalize GitHub responses', async () => {
  const seen = [];
  const client = clientFor(async (url) => {
    seen.push(String(url));
    if (String(url).includes('/git/matching-refs/heads/gh-readonly-queue/')) {
      return jsonResponse([
        {
          ref: 'refs/heads/gh-readonly-queue/main/pr-7-deadbeef',
          object: { sha: 'g'.repeat(40), type: 'commit' },
        },
      ]);
    }
    if (String(url).includes('/statuses?per_page=100&page=1')) {
      return jsonResponse([
        {
          id: 9,
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'success',
          creator: { login: 'axle-reviewer[bot]' },
          description: 'approved',
          created_at: '2026-12-20T00:01:00Z',
          updated_at: '2026-12-20T00:01:00Z',
        },
        {
          id: 8,
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'pending',
          creator: null,
          description: 'no creator',
          created_at: '2026-12-20T00:00:00Z',
        },
      ]);
    }
    return jsonResponse([], 404);
  });

  const refs = await client.listMergeQueueRefs('example-org/axle');
  assert.deepEqual(refs, [
    { ref: 'refs/heads/gh-readonly-queue/main/pr-7-deadbeef', sha: 'g'.repeat(40) },
  ]);
  assert.match(
    seen[0],
    /\/repos\/example-org\/axle\/git\/matching-refs\/heads\/gh-readonly-queue\/$/,
  );

  const list = await client.commitStatuses('example-org/axle', 'a'.repeat(40));
  assert.equal(list.length, 2);
  assert.equal(list[0].creatorLogin, 'axle-reviewer[bot]');
  assert.equal(list[1].creatorLogin, null);

  const missing = clientFor(async () => jsonResponse({ message: 'Not Found' }, 404));
  assert.deepEqual(await missing.listMergeQueueRefs('example-org/axle'), []);
});

test('latestReviewerStatus ignores statuses from other creators and picks newest matching status', () => {
  const result = latestReviewerStatus(
    [
      {
        id: '10',
        context: INDEPENDENT_REVIEW_CONTEXT,
        state: 'pending',
        creatorLogin: 'axle-reviewer[bot]',
        createdAt: '2026-12-20T00:01:00Z',
      },
      {
        id: '20',
        context: INDEPENDENT_REVIEW_CONTEXT,
        state: 'success',
        creatorLogin: 'attacker[bot]',
        createdAt: '2026-12-20T00:05:00Z',
      },
      {
        id: '15',
        context: INDEPENDENT_REVIEW_CONTEXT,
        state: 'success',
        creatorLogin: 'Axle-Reviewer[bot]',
        createdAt: '2026-12-20T00:02:00Z',
      },
    ],
    { reviewerLogin: 'axle-reviewer[bot]' },
  );
  assert.equal(result?.id, '15');
  assert.equal(result?.state, 'success');

  assert.equal(
    latestReviewerStatus(
      [
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'success',
          creatorLogin: 'someone-else[bot]',
        },
        { id: '2', context: INDEPENDENT_REVIEW_CONTEXT, state: 'success', creatorLogin: null },
      ],
      { reviewerLogin: 'axle-reviewer[bot]' },
    ),
    null,
  );
});

test('group whose PR carries reviewer-App success gets success on the group sha and deduplicates', async () => {
  const prSha = 'a'.repeat(40);
  const groupSha = 'g'.repeat(40);
  const ref = 'refs/heads/gh-readonly-queue/main/pr-12-bbbbbbbb';
  const h = makeHarness({
    prs: { 12: { headSha: prSha } },
    statuses: {
      [prSha]: [
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'success',
          creatorLogin: 'axle-reviewer[bot]',
          createdAt: '2026-12-20T00:00:00Z',
        },
      ],
    },
    queueRefs: [{ ref, sha: groupSha }],
  });

  const first = await h.reviews.syncMergeQueueRef('example-org/axle', { ref, sha: groupSha });
  assert.equal(first.state, 'success');
  assert.equal(first.posted, true);
  assert.equal(h.reviewerPosted.length, 1);
  assert.equal(h.fleetPosted.length, 0);
  assert.deepEqual(h.reviewerPosted[0], {
    repo: 'example-org/axle',
    sha: groupSha,
    state: 'success',
    context: INDEPENDENT_REVIEW_CONTEXT,
    description: 'PR #12 approved by independent review',
  });

  const second = await h.reviews.syncMergeQueueRef('example-org/axle', { ref, sha: groupSha });
  assert.equal(second.state, 'success');
  assert.equal(second.posted, false);
  assert.equal(h.reviewerPosted.length, 1);
});

test('PR with pending, failure, foreign creator, missing creator, or no status gets no success on group sha', async () => {
  const cases = [
    {
      name: 'pending',
      entries: [
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'pending',
          creatorLogin: 'axle-reviewer[bot]',
        },
      ],
      expectState: 'pending',
    },
    {
      name: 'failure',
      entries: [
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'failure',
          creatorLogin: 'axle-reviewer[bot]',
        },
      ],
      expectState: 'failure',
    },
    {
      name: 'foreign creator success only',
      entries: [
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'success',
          creatorLogin: 'other-app[bot]',
        },
      ],
      expectState: 'pending',
    },
    {
      name: 'missing creator success only',
      entries: [
        { id: '1', context: INDEPENDENT_REVIEW_CONTEXT, state: 'success', creatorLogin: null },
      ],
      expectState: 'pending',
    },
    {
      name: 'foreign success after reviewer failure',
      entries: [
        {
          id: '2',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'success',
          creatorLogin: 'other-app[bot]',
          createdAt: '2026-12-20T00:05:00Z',
        },
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'failure',
          creatorLogin: 'axle-reviewer[bot]',
          createdAt: '2026-12-20T00:01:00Z',
        },
      ],
      expectState: 'failure',
    },
    {
      name: 'no status at all',
      entries: [],
      expectState: 'pending',
    },
  ];

  for (const tc of cases) {
    const prSha = 'b'.repeat(40);
    const groupSha = 'c'.repeat(40);
    const ref = 'refs/heads/gh-readonly-queue/main/pr-55-dddddddd';
    const h = makeHarness({
      prs: { 55: { headSha: prSha } },
      statuses: {
        [prSha]: tc.entries,
        // Even if an attacker forged success on the group sha, the reviewer App still posts non-success.
        [groupSha]: [
          {
            id: '99',
            context: INDEPENDENT_REVIEW_CONTEXT,
            state: 'success',
            creatorLogin: 'other-app[bot]',
          },
        ],
      },
    });
    const res = await h.reviews.syncMergeQueueRef('example-org/axle', { ref, sha: groupSha });
    assert.equal(res.state, tc.expectState, `${tc.name}: unexpected state`);
    assert.equal(res.posted, true, `${tc.name}: expected status post`);
    assert.equal(h.reviewerPosted[0].state, tc.expectState, `${tc.name}: posted wrong state`);
  }
});

test('group of several PRs requires reviewer-App success on all of them', async () => {
  const ref = 'refs/heads/gh-readonly-queue/main/pr-1-aaaa-pr-2-bbbb-pr-3-cccc';
  const groupSha = 'e'.repeat(40);
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const sha3 = '3'.repeat(40);
  const ok = (id) => ({
    id,
    context: INDEPENDENT_REVIEW_CONTEXT,
    state: 'success',
    creatorLogin: 'axle-reviewer[bot]',
  });

  // 2 success + 1 pending => pending
  let h = makeHarness({
    prs: { 1: { headSha: sha1 }, 2: { headSha: sha2 }, 3: { headSha: sha3 } },
    statuses: {
      [sha1]: [ok('1')],
      [sha2]: [ok('2')],
      [sha3]: [
        {
          id: '3',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'pending',
          creatorLogin: 'axle-reviewer[bot]',
        },
      ],
    },
  });
  let res = await h.reviews.syncMergeQueueRef('example-org/axle', { ref, sha: groupSha });
  assert.equal(res.state, 'pending');

  // 1 success + 1 pending + 1 failure => failure
  h = makeHarness({
    prs: { 1: { headSha: sha1 }, 2: { headSha: sha2 }, 3: { headSha: sha3 } },
    statuses: {
      [sha1]: [ok('1')],
      [sha2]: [
        {
          id: '2',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'pending',
          creatorLogin: 'axle-reviewer[bot]',
        },
      ],
      [sha3]: [
        {
          id: '3',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'failure',
          creatorLogin: 'axle-reviewer[bot]',
        },
      ],
    },
  });
  res = await h.reviews.syncMergeQueueRef('example-org/axle', { ref, sha: groupSha });
  assert.equal(res.state, 'failure');

  // All 3 success => success
  h = makeHarness({
    prs: { 1: { headSha: sha1 }, 2: { headSha: sha2 }, 3: { headSha: sha3 } },
    statuses: { [sha1]: [ok('1')], [sha2]: [ok('2')], [sha3]: [ok('3')] },
  });
  res = await h.reviews.syncMergeQueueRef('example-org/axle', { ref, sha: groupSha });
  assert.equal(res.state, 'success');
  assert.equal(h.reviewerPosted[0].description, 'All 3 queued PRs approved by independent review');
});

test('sweepOpenPulls reports merge-queue statuses only when independent verification and reviewer App are enabled', async () => {
  const prSha = 'a'.repeat(40);
  const groupSha = 'g'.repeat(40);
  const ref = 'refs/heads/gh-readonly-queue/main/pr-9-bbbb';

  const on = makeHarness({
    requireIndependentVerification: true,
    withReviewer: true,
    prs: { 9: { headSha: prSha } },
    statuses: {
      [prSha]: [
        {
          id: '1',
          context: INDEPENDENT_REVIEW_CONTEXT,
          state: 'success',
          creatorLogin: 'axle-reviewer[bot]',
        },
      ],
    },
    queueRefs: [{ ref, sha: groupSha }],
  });
  const onResult = await on.reviews.sweepOpenPulls();
  assert.deepEqual(onResult, { swept: 0, requested: 0, rerequested: 0, errors: 0 });
  assert.equal(on.reviewerPosted.length, 1);
  assert.equal(on.reviewerPosted[0].state, 'success');

  const off = makeHarness({
    requireIndependentVerification: false,
    withReviewer: true,
    queueRefs: [{ ref, sha: groupSha }],
  });
  let listed = false;
  off.github.listMergeQueueRefs = async () => {
    listed = true;
    return [{ ref, sha: groupSha }];
  };
  await off.reviews.sweepOpenPulls();
  assert.equal(listed, false);
  assert.equal(off.reviewerPosted.length, 0);

  const noReviewer = makeHarness({
    requireIndependentVerification: true,
    withReviewer: false,
    queueRefs: [{ ref, sha: groupSha }],
  });
  await noReviewer.reviews.sweepOpenPulls();
  assert.equal(noReviewer.fleetPosted.length, 0);
});

test('docs-only PR passes independentCheckGap with ruleset required contexts even when non-required jobs are skipped', async () => {
  const client = clientFor(async (url) => {
    if (String(url).includes('/rules/branches/')) {
      return jsonResponse([
        {
          type: 'required_status_checks',
          parameters: {
            required_status_checks: [
              { context: 'ci required', integration_id: 15368 },
              { context: 'DCO sign-off', integration_id: 15368 },
            ],
          },
        },
      ]);
    }
    return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
  });
  const required = await client.requiredStatusContexts('example-org/axle', 'main');
  assert.deepEqual(required, ['ci required', 'DCO sign-off']);

  const docsChecks = {
    pending: 0,
    failed: 0,
    total: 5,
    outcomes: [
      { name: 'ci required', kind: 'check', state: 'success' },
      { name: 'DCO sign-off', kind: 'check', state: 'success' },
      { name: 'charts (chart test suites)', kind: 'check', state: 'skipped' },
      { name: 'publish', kind: 'check', state: 'skipped' },
      { name: 'release', kind: 'check', state: 'skipped' },
    ],
  };
  assert.deepEqual(independentCheckGap(docsChecks, { required }), { ok: true, kind: 'success' });

  const skippedRequired = {
    ...docsChecks,
    outcomes: docsChecks.outcomes.map((o) =>
      o.name === 'ci required' ? { ...o, state: 'skipped' } : o,
    ),
  };
  assert.equal(independentCheckGap(skippedRequired, { required }).ok, false);

  const failedOptional = {
    ...docsChecks,
    outcomes: docsChecks.outcomes.map((o) =>
      o.name === 'charts (chart test suites)' ? { ...o, state: 'failure' } : o,
    ),
  };
  assert.equal(independentCheckGap(failedOptional, { required }).ok, false);
});
