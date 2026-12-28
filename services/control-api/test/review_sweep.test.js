// Review sweep (fleet self-improvement P1b): open non-draft PRs in the sweep repositories get a review row
// without a runner; a decided review whose PR head moved gets a fresh row. A pending row that has
// waited at least PENDING_REVIEW_TIMEOUT_MS is marked failed and re-reviewed. A pending row whose
// sha is not the live head is re-reviewed without waiting. A fresh pending row on the current head,
// drafts, and unchanged heads are left alone. A second sweep is idle. A row that failed on reviewer
// infrastructure is retried on the same head after a backoff, up to a cap.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditStream } from '../src/audit.js';
import {
  FAILED_REVIEW_RETRY_BACKOFF_MS,
  isRetryableReviewFailure,
  MAX_FAILED_REVIEW_RETRIES,
  PENDING_REVIEW_TIMEOUT_MS,
  Reviews,
} from '../src/reviews.js';
import { FakeAudit, FakeGitHub, MemPool } from './fakes.js';

function build({ sweepRepos = ['org/axle'] } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHub({});
  github.prAuthor = 'someone';
  github.open = {
    'org/axle': [
      { number: 1, draft: false, author: 'someone', state: 'open', url: 'https://x/1' },
      { number: 2, draft: true, author: 'someone', state: 'open', url: 'https://x/2' },
    ],
  };
  github.heads = { 1: 'a'.repeat(40), 2: 'b'.repeat(40) };
  github.listPullRequests = async (repo) => github.open[repo] || [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  github.pullRequest = async (repo, number) => ({
    number,
    title: `PR ${number}`,
    body: '',
    author: 'someone',
    state: 'open',
    merged: false,
    draft: false,
    headSha: github.heads[number],
    headRef: 'x',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://x/${number}`,
  });
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: { routinePaths: ['docs/**'], auto: false, hubSlug: 'hub', sweepRepos },
  });
  return { pool, audit, github, reviews };
}

test('sweep requests a review for an open non-draft PR without a row, skips drafts, and is idle on repeat', async () => {
  const { pool, audit, github, reviews } = build();
  let r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 1, rerequested: 0, errors: 0 });
  let rows = (
    await pool.query(
      'SELECT id, pr_number AS "prNumber", status, head_sha AS "headSha" FROM reviews',
    )
  ).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].prNumber, 1);
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].headSha, 'a'.repeat(40));
  assert.ok(audit.events.some((e) => e.event === 'review.requested'));
  r = await reviews.sweepOpenPulls();
  assert.deepEqual(
    r,
    { swept: 1, requested: 0, rerequested: 0, errors: 0 },
    'pending row: nothing new',
  );
  // Decide the review, then move the head: a fresh row is requested once, with the new sha.
  await pool.query(`UPDATE reviews SET status = $2 WHERE id = $1`, [
    rows[0].id,
    'changes-requested',
  ]);
  r = await reviews.sweepOpenPulls();
  assert.deepEqual(
    r,
    { swept: 1, requested: 0, rerequested: 0, errors: 0 },
    'decided, same head: nothing',
  );
  github.heads[1] = 'c'.repeat(40);
  r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
  rows = (await pool.query('SELECT id, status, head_sha AS "headSha" FROM reviews')).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.some((x) => x.headSha === 'c'.repeat(40) && x.status === 'pending'));
  assert.ok(
    audit.events.some((e) => e.event === 'review.rerequested' && e.data.to === 'c'.repeat(40)),
  );
  r = await reviews.sweepOpenPulls();
  assert.deepEqual(
    r,
    { swept: 1, requested: 0, rerequested: 0, errors: 0 },
    'new pending row: idle again',
  );
});

test('sweep is a no-op without a GitHub App or sweep repos, and survives a listing failure', async () => {
  const off = new Reviews({
    pool: new MemPool(),
    audit: new FakeAudit(),
    github: null,
    config: { hubSlug: 'hub', sweepRepos: ['org/axle'] },
  });
  assert.deepEqual(await off.sweepOpenPulls(), {
    swept: 0,
    requested: 0,
    rerequested: 0,
    errors: 0,
  });
  const { reviews, github } = build({ sweepRepos: [] });
  assert.deepEqual(await reviews.sweepOpenPulls(), {
    swept: 0,
    requested: 0,
    rerequested: 0,
    errors: 0,
  });
  const { reviews: r2, github: g2 } = build();
  g2.listPullRequests = async () => {
    throw new Error('rate limited');
  };
  assert.deepEqual(await r2.sweepOpenPulls(), {
    swept: 0,
    requested: 0,
    rerequested: 0,
    errors: 1,
  });
  assert.ok(github);
});

test('a runner-created review row without head_sha is backfilled from the runner PR sha and re-requested on a head move', async () => {
  const { pool, audit, github, reviews } = build();
  // Legacy shape: the runner result path once inserted rows without head_sha; the runner row keeps the pushed sha.
  await pool.query(
    `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, review, status, pr) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      'r-1',
      'hub',
      'hub-agent:engineering',
      'org/axle',
      'main',
      'card/x',
      't',
      'b',
      '{}',
      'why',
      true,
      'succeeded',
      JSON.stringify({ url: 'https://x/1', number: 1, branch: 'card/x', sha: 'a'.repeat(40) }),
    ],
  );
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    ['rev-1', 'r-1', 'hub', 'org/axle', 1, 'https://x/1', true, 'changes-requested'],
  );
  // Same head as the runner pushed: backfilled, nothing requested.
  let r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 0, errors: 0 });
  let rows = (await pool.query('SELECT id, head_sha AS "headSha" FROM reviews')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].headSha, 'a'.repeat(40), 'head_sha backfilled from the runner pr sha');
  // The head moves after the kickback: a fresh pending row.
  github.heads[1] = 'c'.repeat(40);
  r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
  rows = (
    await pool.query('SELECT status, runner_id AS "runnerId", head_sha AS "headSha" FROM reviews')
  ).rows;
  assert.ok(
    rows.some(
      (x) => x.headSha === 'c'.repeat(40) && x.status === 'pending' && x.runnerId === 'r-1',
    ),
  );
  assert.ok(
    audit.events.some((e) => e.event === 'review.rerequested' && e.data.from === 'a'.repeat(40)),
  );
});

test('a rowless-sha review without a runner is pinned to the current head and watched from then on', async () => {
  const { pool, github, reviews } = build();
  await pool.query(
    `INSERT INTO reviews (id, slug, repo, pr_number, pr_url, routine, status) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    ['rev-2', 'hub', 'org/axle', 1, 'https://x/1', true, 'approved'],
  );
  let r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 0, errors: 0 });
  const rows = (await pool.query('SELECT head_sha AS "headSha" FROM reviews')).rows;
  assert.equal(rows[0].headSha, 'a'.repeat(40));
  github.heads[1] = 'd'.repeat(40);
  r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
  const moved = (
    await pool.query('SELECT runner_id AS "runnerId", head_sha AS "headSha" FROM reviews')
  ).rows;
  const fresh = moved.find((x) => x.headSha === 'd'.repeat(40));
  assert.equal(fresh.runnerId ?? null, null);
});

const RUNNER_INSERT = `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, review, status, pr) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`;

function runnerRow({ id, slug, prNumber, status = 'failed' }) {
  return [
    id,
    slug,
    'hub-agent:engineering',
    'org/axle',
    'main',
    'x',
    't',
    'b',
    '{}',
    'why',
    true,
    status,
    JSON.stringify({
      url: `https://x/${prNumber}`,
      number: prNumber,
      branch: 'x',
      sha: 'a'.repeat(40),
    }),
  ];
}

test('a failed hub runner pull request with no review row is linked to that runner', async () => {
  const { pool, reviews } = build();
  await pool.query(RUNNER_INSERT, runnerRow({ id: 'r-failed', slug: 'hub', prNumber: 1 }));
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 1, rerequested: 0, errors: 0 });
  const rows = (
    await pool.query('SELECT pr_number AS "prNumber", runner_id AS "runnerId" FROM reviews')
  ).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].prNumber, 1);
  assert.equal(rows[0].runnerId, 'r-failed');
});

test('a hub runner for a different pull request number is not linked', async () => {
  const { pool, reviews } = build();
  await pool.query(RUNNER_INSERT, runnerRow({ id: 'r-other', slug: 'hub', prNumber: 9 }));
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 1, rerequested: 0, errors: 0 });
  const rows = (await pool.query('SELECT runner_id AS "runnerId" FROM reviews')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runnerId ?? null, null);
});

test('a runner of another slug is not linked to the pull request', async () => {
  const { pool, reviews } = build();
  await pool.query(RUNNER_INSERT, runnerRow({ id: 'r-acme', slug: 'acme', prNumber: 1 }));
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 1, rerequested: 0, errors: 0 });
  const rows = (await pool.query('SELECT runner_id AS "runnerId" FROM reviews')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runnerId ?? null, null);
});

test('a re-request with a null runner id adopts the hub runner that opened the pull request', async () => {
  const { pool, github, reviews } = build();
  await pool.query(RUNNER_INSERT, runnerRow({ id: 'r-failed', slug: 'hub', prNumber: 1 }));
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, head_sha) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    ['rev-d', null, 'hub', 'org/axle', 1, 'https://x/1', true, 'changes-requested', 'a'.repeat(40)],
  );
  github.heads[1] = 'c'.repeat(40);
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
  const rows = (
    await pool.query('SELECT runner_id AS "runnerId", head_sha AS "headSha" FROM reviews')
  ).rows;
  const fresh = rows.find((x) => x.headSha === 'c'.repeat(40));
  assert.equal(fresh.runnerId, 'r-failed');
});

const T0 = Date.parse('2026-06-01T00:00:00Z');

function clockedBuild() {
  const built = build();
  built.pool.now = T0;
  built.reviews.now = () => built.pool.now;
  return built;
}

function attachReviewer(reviews) {
  reviews.cfg.requireIndependentVerification = true;
  const reviewerGithub = {
    statuses: [],
    async createCommitStatus(repo, sha, input) {
      this.statuses.push({ repo, sha, ...input });
      return { state: input.state, context: input.context, sha };
    },
  };
  reviews.reviewerGithub = reviewerGithub;
  return reviewerGithub;
}

async function insertPending(pool, { id, headSha, runnerId = 'r-stuck' }) {
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, head_sha) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, runnerId, 'hub', 'org/axle', 1, 'https://x/1', false, 'pending', headSha],
  );
}

test('a pending review at least PENDING_REVIEW_TIMEOUT_MS old is marked failed and a fresh review is requested', async () => {
  const { pool, audit, reviews } = clockedBuild();
  const reviewerGithub = attachReviewer(reviews);
  const head = 'a'.repeat(40);
  await insertPending(pool, { id: 'rev-stale', headSha: head });
  pool.now = T0 + PENDING_REVIEW_TIMEOUT_MS;
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
  const rows = (
    await pool.query(
      'SELECT id, status, summary, head_sha AS "headSha", runner_id AS "runnerId", decided_at AS "decidedAt" FROM reviews',
    )
  ).rows;
  const stale = rows.find((x) => x.id === 'rev-stale');
  const fresh = rows.find((x) => x.id !== 'rev-stale');
  assert.equal(rows.length, 2);
  assert.equal(stale.status, 'failed');
  assert.equal(stale.summary, 'pending review timed out');
  assert.equal(new Date(stale.decidedAt).getTime(), pool.now);
  assert.equal(fresh.status, 'pending');
  assert.equal(fresh.headSha, head);
  assert.equal(fresh.runnerId, 'r-stuck');
  const failed = audit.events.find((e) => e.event === 'review.failed');
  assert.equal(failed.actor, 'hub-poller');
  assert.equal(failed.subject, 'rev-stale');
  assert.equal(failed.data.reason, 'pending review timed out');
  assert.equal(failed.data.timeoutMs, PENDING_REVIEW_TIMEOUT_MS);
  assert.equal(failed.data.pr.number, 1);
  assert.equal(failed.data.sha, head);
  assert.ok(audit.events.some((e) => e.event === 'review.rerequested' && e.data.to === head));
  assert.equal(reviewerGithub.statuses.length, 1);
  assert.equal(reviewerGithub.statuses[0].state, 'pending');
  assert.equal(reviewerGithub.statuses[0].context, 'axle/independent-review');
  assert.equal(reviewerGithub.statuses[0].sha, head);
  assert.equal(
    reviewerGithub.statuses[0].description,
    'Independent review has not approved this sha',
  );
  const again = await reviews.sweepOpenPulls();
  assert.deepEqual(
    again,
    { swept: 1, requested: 0, rerequested: 0, errors: 0 },
    'the fresh pending row on this head is not reviewed twice',
  );
  assert.equal(reviewerGithub.statuses.length, 1);
});

test('a fresh pending review whose sha differs from the live head is re-reviewed', async () => {
  const { pool, audit, github, reviews } = clockedBuild();
  const reviewerGithub = attachReviewer(reviews);
  const oldHead = 'a'.repeat(40);
  const newHead = 'c'.repeat(40);
  await insertPending(pool, { id: 'rev-moved', headSha: oldHead });
  pool.now = T0 + PENDING_REVIEW_TIMEOUT_MS - 1;
  github.heads[1] = newHead;
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
  const rows = (
    await pool.query(
      'SELECT id, status, summary, head_sha AS "headSha", runner_id AS "runnerId" FROM reviews',
    )
  ).rows;
  const previous = rows.find((x) => x.id === 'rev-moved');
  const fresh = rows.find((x) => x.id !== 'rev-moved');
  assert.equal(rows.length, 2);
  assert.equal(
    previous.status,
    'pending',
    'a fresh in-flight row is not failed when the head moves',
  );
  assert.equal(previous.summary ?? '', '');
  assert.equal(fresh.status, 'pending');
  assert.equal(fresh.headSha, newHead);
  assert.equal(fresh.runnerId, 'r-stuck');
  assert.equal(
    audit.events.filter((e) => e.event === 'review.failed').length,
    0,
    'head movement alone does not fail the previous row',
  );
  assert.ok(
    audit.events.some(
      (e) => e.event === 'review.rerequested' && e.data.from === oldHead && e.data.to === newHead,
    ),
  );
  assert.equal(reviewerGithub.statuses.length, 1);
  assert.equal(reviewerGithub.statuses[0].state, 'pending');
  assert.equal(reviewerGithub.statuses[0].context, 'axle/independent-review');
  assert.equal(reviewerGithub.statuses[0].sha, newHead);
  assert.equal(
    reviewerGithub.statuses[0].description,
    'Independent review has not approved this sha',
  );
  const again = await reviews.sweepOpenPulls();
  assert.deepEqual(
    again,
    { swept: 1, requested: 0, rerequested: 0, errors: 0 },
    'the fresh pending row on the new head is not reviewed twice',
  );
  assert.equal(reviewerGithub.statuses.length, 1);
});

test('a fresh pending review on the current head is skipped', async () => {
  const { pool, audit, reviews } = clockedBuild();
  const reviewerGithub = attachReviewer(reviews);
  const head = 'a'.repeat(40);
  await insertPending(pool, { id: 'rev-fresh', headSha: head });
  pool.now = T0 + PENDING_REVIEW_TIMEOUT_MS - 1;
  const r = await reviews.sweepOpenPulls();
  assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 0, errors: 0 });
  const rows = (await pool.query('SELECT id, status, head_sha AS "headSha" FROM reviews')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'rev-fresh');
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].headSha, head);
  assert.equal(
    audit.events.filter((e) => e.event === 'review.failed' || e.event === 'review.rerequested')
      .length,
    0,
  );
  assert.equal(reviewerGithub.statuses.length, 0);
});

const HEAD_A = 'a'.repeat(40);
const TIMEOUT_SUMMARY = 'pending review timed out';
const SWEEP_IDLE = { swept: 1, requested: 0, rerequested: 0, errors: 0 };
const SWEEP_RETRIED = { swept: 1, requested: 0, rerequested: 1, errors: 0 };

async function insertFailed(
  pool,
  { id, headSha = HEAD_A, summary = TIMEOUT_SUMMARY, status = 'failed', slug = 'hub' },
) {
  await pool.query(
    `INSERT INTO reviews (id, runner_id, slug, repo, pr_number, pr_url, routine, status, head_sha, summary, decided_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())`,
    [id, 'r-stuck', slug, 'org/axle', 1, 'https://x/1', false, status, headSha, summary],
  );
}

async function reviewRows(pool) {
  return (
    await pool.query(
      'SELECT id, status, summary, head_sha AS "headSha", runner_id AS "runnerId" FROM reviews',
    )
  ).rows;
}

const eventsOf = (audit, event) => audit.events.filter((e) => e.event === event);

// Turn the automatic reviewer on with a diff read that always fails with `message`.
function failAutoReview(reviews, github, message) {
  reviews.cfg.auto = true;
  reviews.cfg.llmKey = 'test-key';
  github.pullRequestDiff = async () => {
    throw new Error(message);
  };
}

test('a retryable failed review on an unchanged head is retried once the backoff has passed', async () => {
  const { pool, audit, reviews } = clockedBuild();
  await insertFailed(pool, { id: 'rev-failed' });
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS - 1;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE, 'before the backoff: idle');
  assert.equal((await reviewRows(pool)).length, 1);
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_RETRIED);
  const rows = await reviewRows(pool);
  assert.equal(rows.length, 2);
  const fresh = rows.find((x) => x.id !== 'rev-failed');
  assert.equal(fresh.status, 'pending');
  assert.equal(fresh.headSha, HEAD_A);
  assert.equal(fresh.runnerId, 'r-stuck', 'the retry keeps the runner id');
  assert.equal(rows.find((x) => x.id === 'rev-failed').status, 'failed');
  const rerequested = eventsOf(audit, 'review.rerequested');
  assert.equal(rerequested.length, 1);
  assert.equal(rerequested[0].subject, 'rev-failed');
  assert.equal(rerequested[0].actor, 'hub-poller');
  assert.equal(rerequested[0].data.sameHead, true);
  assert.equal(rerequested[0].data.reason, 'failed-review-retry');
  assert.equal(rerequested[0].data.from, HEAD_A);
  assert.equal(rerequested[0].data.to, HEAD_A);
  assert.equal(eventsOf(audit, 'review.retry-attempted').length, 0);
  assert.deepEqual(
    await reviews.sweepOpenPulls(),
    SWEEP_IDLE,
    'a pending retry is not requested twice',
  );
  assert.equal((await reviewRows(pool)).length, 2);
});

test('a second retry waits twice the backoff after the first retry failed', async () => {
  const { pool, reviews } = clockedBuild();
  await insertFailed(pool, { id: 'rev-1' });
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS;
  await insertFailed(pool, { id: 'rev-2' });
  pool.now += 2 * FAILED_REVIEW_RETRY_BACKOFF_MS - 1;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  pool.now += 1;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_RETRIED);
  assert.equal((await reviewRows(pool)).length, 3);
});

test('a timeout failure on a moved head is re-reviewed on the new head only', async () => {
  const { pool, audit, github, reviews } = clockedBuild();
  const newHead = 'c'.repeat(40);
  await insertFailed(pool, { id: 'rev-failed' });
  github.heads[1] = newHead;
  // No backoff applies to a head move.
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_RETRIED);
  const rows = await reviewRows(pool);
  assert.equal(rows.length, 2);
  assert.equal(rows.filter((x) => x.headSha === HEAD_A).length, 1, 'no new row on the old head');
  assert.equal(rows.find((x) => x.headSha === newHead).status, 'pending');
  const rerequested = eventsOf(audit, 'review.rerequested');
  assert.equal(rerequested.length, 1);
  assert.equal(rerequested[0].data.from, HEAD_A);
  assert.equal(rerequested[0].data.to, newHead);
  assert.equal(rerequested[0].data.sameHead, undefined);
  assert.equal(rerequested[0].data.reason, undefined);
});

test('a retried review that is approved is not retried again', async () => {
  const { pool, reviews } = clockedBuild();
  await insertFailed(pool, { id: 'rev-failed' });
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_RETRIED);
  const fresh = (await reviewRows(pool)).find((x) => x.id !== 'rev-failed');
  await pool.query(`UPDATE reviews SET status = $2, decided_at = now() WHERE id = $1`, [
    fresh.id,
    'approved',
  ]);
  pool.now += 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal((await reviewRows(pool)).length, 2);
});

test('after the retry cap no row is created and review.retry-exhausted is recorded once per head', async () => {
  const { pool, audit, reviews } = clockedBuild();
  const attempts = MAX_FAILED_REVIEW_RETRIES + 1;
  for (let i = 0; i < attempts; i++) await insertFailed(pool, { id: `rev-${i}` });
  pool.now = T0 + 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal((await reviewRows(pool)).length, attempts);
  let exhausted = eventsOf(audit, 'review.retry-exhausted');
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0].actor, 'hub-poller');
  assert.deepEqual(exhausted[0].data, {
    pr: { url: 'https://x/1', number: 1 },
    headSha: HEAD_A,
    attempts,
    limit: attempts,
  });
  pool.now += 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  exhausted = eventsOf(audit, 'review.retry-exhausted');
  assert.equal(exhausted.length, 1, 'repeated sweeps add no second exhausted event');
  assert.equal((await reviewRows(pool)).length, attempts);
  assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
});

async function exhaustedBuild() {
  const built = clockedBuild();
  for (let i = 0; i <= MAX_FAILED_REVIEW_RETRIES; i++) {
    await insertFailed(built.pool, { id: `rev-${i}` });
  }
  built.pool.now = T0 + 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  return built;
}

const exhaustedEvent = (number, headSha) => ({
  slug: 'hub',
  event: 'review.retry-exhausted',
  actor: 'hub-poller',
  subject: `rev-${number}`,
  data: { pr: { url: `https://x/${number}`, number }, headSha, attempts: 4, limit: 4 },
});

test('concurrent sweeps of the same exhausted head record review.retry-exhausted exactly once', async () => {
  const { pool, audit, reviews } = await exhaustedBuild();
  const results = await Promise.all([
    reviews.sweepOpenPulls(),
    reviews.sweepOpenPulls(),
    reviews.sweepOpenPulls(),
  ]);
  for (const result of results) assert.deepEqual(result, SWEEP_IDLE);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 1);
  assert.equal((await reviewRows(pool)).length, MAX_FAILED_REVIEW_RETRIES + 1);
});

test('an earlier review.retry-exhausted is found behind more than 1000 newer events of the same kind', async () => {
  const { audit, reviews } = await exhaustedBuild();
  // The real stream returns at most the newest 1000 rows from list(); the fake is clamped the same way.
  const list = audit.list.bind(audit);
  audit.list = (slug, opts = {}) =>
    list(slug, { ...opts, limit: Math.min(Number(opts.limit) || 100, 1000) });
  await audit.append(exhaustedEvent(1, HEAD_A));
  for (let n = 0; n < 1001; n++) await audit.append(exhaustedEvent(1000 + n, HEAD_A));
  for (let n = 0; n < 5; n++) await audit.append(exhaustedEvent(1, 'c'.repeat(40)));
  const before = audit.events.length;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(audit.events.length, before, 'the earlier event stops a second one');
});

test('the review.retry-exhausted lookup is a targeted, unwindowed query on the given executor', async () => {
  const calls = [];
  const executor = {
    async query(sql, args) {
      calls.push({ sql, args });
      return { rows: calls.length === 1 ? [{ found: 1 }] : [] };
    },
  };
  const stream = new AuditStream({ pool: null, objects: null, bucketTemplate: '' });
  const key = { prNumber: 7, url: 'https://x/7', headSha: HEAD_A.toUpperCase() };
  assert.equal(await stream.hasReviewRetryExhausted('hub', key, executor), true);
  assert.equal(await stream.hasReviewRetryExhausted('hub', { ...key, url: null }, executor), false);
  assert.deepEqual(calls[0].args, ['hub', '7', HEAD_A, 'https://x/7']);
  assert.deepEqual(calls[1].args, ['hub', '7', HEAD_A, null]);
  const sql = calls[0].sql.replace(/\s+/g, ' ');
  assert.match(sql, /FROM audit_events WHERE slug = \$1 AND event = 'review\.retry-exhausted'/);
  assert.match(sql, /data->'pr'->>'number' = \$2/);
  assert.match(sql, /lower\(data->>'headSha'\) = \$3/);
  assert.match(sql, /data->'pr'->>'url' IS NOT DISTINCT FROM \$4/);
  assert.doesNotMatch(sql, /ORDER BY|OFFSET/i);
  assert.deepEqual(sql.match(/LIMIT \S+/gi), ['LIMIT 1']);
});

test('nothing is recorded when the review.retry-exhausted lookup fails', async () => {
  const { audit, reviews } = await exhaustedBuild();
  audit.hasReviewRetryExhausted = async () => {
    throw new Error('audit read failed');
  };
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
});

test('an exhausted head on a pull request the poller authored records no review.retry-exhausted', async () => {
  const { pool, audit, github, reviews } = await exhaustedBuild();
  const pullRequest = github.pullRequest;
  github.pullRequest = async (...args) => ({
    ...(await pullRequest(...args)),
    author: 'hub-poller',
  });
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
  assert.equal((await reviewRows(pool)).length, MAX_FAILED_REVIEW_RETRIES + 1);
  assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
});

// Run `race` just before the pull request read that happens under the per-PR lock (the second read
// of a sweep that planned exhaustion from its unlocked snapshot).
function raceBeforeLockedRead(github, race) {
  const pullRequest = github.pullRequest;
  const state = { calls: 0 };
  github.pullRequest = async (repo, number) => {
    state.calls += 1;
    if (state.calls === 2) await race();
    return pullRequest(repo, number);
  };
  return state;
}

test('a pending row added after exhaustion was planned stops review.retry-exhausted', async () => {
  const { pool, audit, github, reviews } = await exhaustedBuild();
  const state = raceBeforeLockedRead(github, () =>
    insertPending(pool, { id: 'rev-racing', headSha: HEAD_A }),
  );
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(state.calls, 2, 'the live pull request is re-read under the lock');
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
  assert.equal((await reviewRows(pool)).length, MAX_FAILED_REVIEW_RETRIES + 2);
});

test('an approved row added after exhaustion was planned stops review.retry-exhausted', async () => {
  const { pool, audit, github, reviews } = await exhaustedBuild();
  raceBeforeLockedRead(github, async () => {
    pool.now += 1000;
    await insertFailed(pool, { id: 'rev-approved', status: 'approved', summary: 'looks good' });
  });
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
});

test('a head that moves after exhaustion was planned records no review.retry-exhausted', async () => {
  const { audit, github, reviews } = await exhaustedBuild();
  const state = raceBeforeLockedRead(github, () => {
    github.heads[1] = 'c'.repeat(40);
  });
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(state.calls, 2);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
});

test('a pull request that closed or cannot be re-read under the lock records no review.retry-exhausted', async () => {
  for (const reread of [
    async () => null,
    async (pr) => ({ ...pr, state: 'closed' }),
    async () => {
      throw new Error('github read failed');
    },
  ]) {
    const { audit, github, reviews } = await exhaustedBuild();
    const pullRequest = github.pullRequest;
    let calls = 0;
    github.pullRequest = async (repo, number) => {
      calls += 1;
      const pr = await pullRequest(repo, number);
      return calls === 2 ? reread(pr) : pr;
    };
    assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
    assert.equal(calls, 2);
    assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
  }
});

test('the fresh-review cap per head also stops a same-head retry', async () => {
  const { pool, audit, reviews } = clockedBuild();
  reviews.cfg.maxFreshReviewsPerHead = 2;
  await insertFailed(pool, { id: 'rev-0', summary: 'llm proxy -> 401' });
  await insertFailed(pool, { id: 'rev-1' });
  pool.now = T0 + 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal((await reviewRows(pool)).length, 2);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 1);
});

test('a head that moves between the sweep read and the locked insert gets no same-head retry row', async () => {
  const { pool, audit, github, reviews } = clockedBuild();
  const newHead = 'c'.repeat(40);
  await insertFailed(pool, { id: 'rev-failed' });
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS;
  const pullRequest = github.pullRequest;
  let calls = 0;
  github.pullRequest = async (repo, number) => {
    calls += 1;
    // The second read is the one under the per-PR lock.
    if (calls === 2) github.heads[1] = newHead;
    return pullRequest(repo, number);
  };
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal(calls, 2);
  const rows = await reviewRows(pool);
  assert.equal(rows.length, 1, 'no row is inserted for the head that moved');
  assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
  assert.equal(eventsOf(audit, 'review.retry-attempted').length, 0);
  // The next sweep sees the move and takes the existing head-moved path.
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_RETRIED);
  const after = await reviewRows(pool);
  assert.equal(after.length, 2);
  assert.equal(after.filter((x) => x.headSha === HEAD_A).length, 1);
  assert.equal(after.find((x) => x.headSha === newHead).status, 'pending');
});

test('a row another request added before the lock stops the same-head retry', async () => {
  const { pool, github, reviews } = clockedBuild();
  await insertFailed(pool, { id: 'rev-failed' });
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS;
  const pullRequest = github.pullRequest;
  let calls = 0;
  github.pullRequest = async (repo, number) => {
    calls += 1;
    if (calls === 2) await insertPending(pool, { id: 'rev-racing', headSha: HEAD_A });
    return pullRequest(repo, number);
  };
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.deepEqual(
    (await reviewRows(pool)).map((x) => x.id).sort(),
    ['rev-failed', 'rev-racing'],
    'the sweep adds no second row next to the racing one',
  );
});

test('a retry that fails inside the sweep records review.retry-attempted and no review.rerequested', async () => {
  const { pool, audit, github, reviews } = clockedBuild();
  failAutoReview(reviews, github, 'The operation was aborted due to timeout');
  await insertFailed(pool, { id: 'rev-failed' });
  pool.now = T0 + FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(
    await reviews.sweepOpenPulls(),
    SWEEP_IDLE,
    'a retry whose row already failed is not counted as re-requested',
  );
  const rows = await reviewRows(pool);
  assert.equal(rows.length, 2);
  const fresh = rows.find((x) => x.id !== 'rev-failed');
  assert.equal(fresh.status, 'failed');
  assert.equal(fresh.summary, 'The operation was aborted due to timeout');
  assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
  const attempted = eventsOf(audit, 'review.retry-attempted');
  assert.equal(attempted.length, 1);
  assert.equal(attempted[0].subject, 'rev-failed');
  assert.deepEqual(attempted[0].data, {
    pr: { url: 'https://x/1', number: 1 },
    headSha: HEAD_A,
    priorReviewId: 'rev-failed',
    newReviewId: fresh.id,
    outcome: 'failed',
    sameHead: true,
    attempt: 2,
  });
  assert.equal(eventsOf(audit, 'review.failed').length, 1);
  // The failures stay bounded: one more retry, then exhaustion, then nothing.
  pool.now += 2 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal((await reviewRows(pool)).length, 3);
  assert.equal(eventsOf(audit, 'review.retry-attempted')[1].data.attempt, 3);
  pool.now += 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal((await reviewRows(pool)).length, 3);
  assert.equal(eventsOf(audit, 'review.retry-attempted').length, 2);
  assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 1);
  assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
});

test('a head-move re-review that fails inside the sweep records review.retry-attempted, not review.rerequested', async () => {
  const { pool, audit, github, reviews } = clockedBuild();
  const newHead = 'c'.repeat(40);
  failAutoReview(reviews, github, 'llm proxy -> 401');
  await insertFailed(pool, { id: 'rev-old', status: 'changes-requested', summary: 'fix it' });
  github.heads[1] = newHead;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  const fresh = (await reviewRows(pool)).find((x) => x.headSha === newHead);
  assert.equal(fresh.status, 'failed');
  assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
  const attempted = eventsOf(audit, 'review.retry-attempted');
  assert.equal(attempted.length, 1);
  assert.equal(attempted[0].data.sameHead, false);
  assert.equal(attempted[0].data.headSha, newHead);
  assert.equal(attempted[0].data.priorReviewId, 'rev-old');
  assert.equal(attempted[0].data.newReviewId, fresh.id);
  assert.equal(attempted[0].data.attempt, 1);
  // The new failure is not a reviewer infrastructure failure, so it is not retried.
  pool.now = T0 + 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
  assert.equal((await reviewRows(pool)).length, 2);
});

test('a non-retryable failure, a decided row on the head, and a tenant row are not retried', async () => {
  const late = T0 + 100 * FAILED_REVIEW_RETRY_BACKOFF_MS;
  {
    const { pool, audit, reviews } = clockedBuild();
    await insertFailed(pool, { id: 'rev-denied', summary: 'llm proxy -> 401' });
    pool.now = late;
    assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
    assert.equal((await reviewRows(pool)).length, 1);
    assert.equal(audit.events.length, 0);
  }
  for (const status of ['changes-requested', 'approved', 'commented', 'pending']) {
    const { pool, audit, reviews } = clockedBuild();
    // The pending row stays inside the pending timeout; the newer failure is past its backoff.
    if (status === 'pending') pool.now = late - 2 * FAILED_REVIEW_RETRY_BACKOFF_MS;
    await insertFailed(pool, { id: 'rev-decided', status, summary: 'earlier row' });
    pool.now = late - FAILED_REVIEW_RETRY_BACKOFF_MS;
    await insertFailed(pool, { id: 'rev-failed' });
    pool.now = late;
    assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE, status);
    assert.equal((await reviewRows(pool)).length, 2, status);
    assert.equal(audit.events.length, 0, status);
  }
  {
    const { pool, audit, reviews } = clockedBuild();
    await insertFailed(pool, { id: 'rev-tenant', slug: 'tenant-a' });
    pool.now = late;
    assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE);
    assert.equal((await reviewRows(pool)).length, 1);
    assert.equal(audit.events.length, 0);
  }
});

test('tenant failures on the same head do not consume hub retry budget or backoff', async () => {
  // 1) Older retryable tenant failure must not double hub backoff or exhaust hub retries early.
  {
    const { pool, audit, reviews } = clockedBuild();
    pool.now = T0;
    await insertFailed(pool, { id: 'rev-tenant-1', slug: 'tenant-a' });
    pool.now = T0 + 1000;
    await insertFailed(pool, { id: 'rev-hub-1', slug: 'hub' });
    // Single backoff elapsed since rev-hub-1 (if tenant row counted, 2x backoff would block retry).
    pool.now = T0 + 1000 + FAILED_REVIEW_RETRY_BACKOFF_MS;
    const r = await reviews.sweepOpenPulls();
    assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
    assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
    assert.equal((await reviewRows(pool)).length, 3);
  }
  // 2) An older tenant failure plus two hub failures must still allow the third hub attempt.
  {
    const { pool, audit, reviews } = clockedBuild();
    pool.now = T0;
    await insertFailed(pool, { id: 'rev-tenant-old', slug: 'tenant-a' });
    pool.now = T0 + 1000;
    await insertFailed(pool, { id: 'rev-hub-1', slug: 'hub' });
    pool.now = T0 + 2000;
    await insertFailed(pool, { id: 'rev-hub-2', slug: 'hub' });
    pool.now = T0 + 2000 + 2 * FAILED_REVIEW_RETRY_BACKOFF_MS;
    const r = await reviews.sweepOpenPulls();
    assert.deepEqual(r, { swept: 1, requested: 0, rerequested: 1, errors: 0 });
    assert.equal(eventsOf(audit, 'review.retry-exhausted').length, 0);
    assert.equal((await reviewRows(pool)).length, 4);
  }
  // 3) A pending or decided tenant row on the same head still blocks hub retry.
  for (const status of ['pending', 'approved']) {
    const { pool, audit, reviews } = clockedBuild();
    pool.now = T0;
    await insertFailed(pool, { id: 'rev-tenant-block', slug: 'tenant-a', status, summary: 't' });
    pool.now = T0 + 1000;
    await insertFailed(pool, { id: 'rev-hub-1', slug: 'hub' });
    pool.now = T0 + 1000 + FAILED_REVIEW_RETRY_BACKOFF_MS;
    assert.deepEqual(await reviews.sweepOpenPulls(), SWEEP_IDLE, status);
    assert.equal((await reviewRows(pool)).length, 2, status);
    assert.equal(audit.events.length, 0, status);
  }
});

test('isRetryableReviewFailure accepts reviewer infrastructure failures only', () => {
  const retryable = [
    'pending review timed out',
    'TimeoutError: signal timed out',
    'AbortError: This operation was aborted',
    'The operation was aborted',
    'The operation was aborted due to timeout',
    'request timed out',
    'connection timed out',
    'connect ETIMEDOUT 10.0.0.1:4000',
    'fetch failed',
    'read ECONNRESET',
    'connect ECONNREFUSED 10.0.0.1:4000',
    'getaddrinfo EAI_AGAIN llm-proxy.example.com',
    'socket hang up',
    'llm proxy -> 408',
    'llm proxy -> 429',
    'llm proxy -> 500',
    'llm proxy -> 502',
    'llm proxy -> 503',
    'llm proxy -> 599',
  ];
  const notRetryable = [
    'llm proxy -> 400',
    'llm proxy -> 401',
    'llm proxy -> 403',
    'llm proxy -> 404',
    'llm proxy -> 422',
    'llm proxy -> 600',
    'llm proxy answer has no content',
    'GitHub App not configured',
    'Unexpected token < in JSON at position 0',
    'verdict is not valid JSON',
    'pending review timed out earlier',
    'llm proxy -> 400: request timed out',
    'review aborted by operator',
    '',
    null,
    undefined,
    408,
  ];
  for (const summary of retryable) {
    assert.equal(isRetryableReviewFailure(summary), true, String(summary));
  }
  for (const summary of notRetryable) {
    assert.equal(isRetryableReviewFailure(summary), false, String(summary));
  }
});

test('a late autoReview error does not overwrite a recorded verdict', async () => {
  const { pool, audit, github, reviews } = clockedBuild();
  await insertPending(pool, { id: 'rev-late', headSha: HEAD_A });
  reviews.cfg.auto = true;
  reviews.cfg.llmKey = 'test-key';
  // The verdict lands while the automatic review is still running, then that review errors.
  github.pullRequestDiff = async () => {
    await pool.query(`UPDATE reviews SET status = $2, summary = $3 WHERE id = $1`, [
      'rev-late',
      'approved',
      'looks good',
    ]);
    throw new Error('The operation was aborted due to timeout');
  };
  const out = await reviews.autoReview(await reviews.get('rev-late'));
  assert.equal(out.status, 'approved');
  assert.equal(out.summary, 'looks good');
  assert.equal(eventsOf(audit, 'review.failed').length, 0);

  // A row that is still pending is failed as before.
  await insertPending(pool, { id: 'rev-pending', headSha: HEAD_A });
  github.pullRequestDiff = async () => {
    throw new Error('The operation was aborted due to timeout');
  };
  const failed = await reviews.autoReview(await reviews.get('rev-pending'));
  assert.equal(failed.status, 'failed');
  assert.equal(failed.summary, 'The operation was aborted due to timeout');
  const events = eventsOf(audit, 'review.failed');
  assert.equal(events.length, 1);
  assert.equal(events[0].subject, 'rev-pending');
});

test('a manual fresh review on a head whose rows all failed records retryOf, and fresh=false returns the existing row', async () => {
  const { pool, audit, reviews } = clockedBuild();
  const principal = { kind: 'hub', persona: 'main' };
  await insertFailed(pool, { id: 'rev-failed' });
  const request = { repo: 'org/axle', prNumber: 1, actor: 'hub-agent:main', principal };
  const existing = await reviews.requestManual(request);
  assert.equal(existing.id, 'rev-failed');
  assert.equal((await reviewRows(pool)).length, 1);
  const fresh = await reviews.requestManual({ ...request, fresh: true });
  assert.notEqual(fresh.id, 'rev-failed');
  assert.equal(fresh.status, 'pending');
  const rerequested = eventsOf(audit, 'review.rerequested');
  assert.equal(rerequested.length, 1);
  assert.equal(rerequested[0].data.retryOf, 'failed');
  assert.equal(rerequested[0].data.sameHead, true);
  assert.equal(rerequested[0].data.priorReviewId, 'rev-failed');
});

test('manual fresh refusals on a head with a failed row are unchanged', async () => {
  const principal = { kind: 'hub', persona: 'main' };
  const request = {
    repo: 'org/axle',
    prNumber: 1,
    actor: 'hub-agent:main',
    principal,
    fresh: true,
  };
  for (const [status, code] of [
    ['changes-requested', 409],
    ['approved', 409],
  ]) {
    const { pool, reviews } = clockedBuild();
    await insertFailed(pool, { id: 'rev-decided', status, summary: 'earlier row' });
    await insertFailed(pool, { id: 'rev-failed' });
    await assert.rejects(reviews.requestManual(request), (err) => err.status === code, status);
    assert.equal((await reviewRows(pool)).length, 2, status);
  }
  {
    const { pool, reviews } = clockedBuild();
    await insertFailed(pool, { id: 'rev-failed' });
    await assert.rejects(
      reviews.requestManual({ ...request, actor: 'someone' }),
      (err) => err.status === 403,
      'self-review',
    );
    assert.equal((await reviewRows(pool)).length, 1);
  }
  {
    const { pool, audit, reviews } = clockedBuild();
    for (let i = 0; i < 5; i++) await insertFailed(pool, { id: `rev-${i}` });
    await assert.rejects(reviews.requestManual(request), (err) => err.status === 429);
    assert.equal((await reviewRows(pool)).length, 5);
    assert.equal(eventsOf(audit, 'review.rerequested').length, 0);
  }
});
