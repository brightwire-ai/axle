// Lane D5 (plan unit L012): a green draft whose pending tenant review is routine is marked ready; nothing else is.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MERGE_SKIP_DRAFT, Reviews, TENANT_READY_MAX_AGE_MS } from '../src/reviews.js';
import { FakeAudit, MemPool } from './fakes.js';

const HEAD = 'a'.repeat(40);
const REPO = 'acme/acme-content';

async function build({ repos = [`acme ${REPO}`], row = {}, pr = {}, checks = {}, now } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const calls = { pull: 0, ready: 0, merge: 0 };
  const github = {
    pullRequest: async (_repo, number) => {
      calls.pull++;
      return { number, state: 'open', merged: false, draft: true, headSha: HEAD, ...pr };
    },
    commitChecks: async () => ({ total: 2, pending: 0, failed: 0, ...checks }),
    markPullRequestReady: async () => {
      calls.ready++;
      return { ready: true };
    },
  };
  const tenantAutoMerge = { paths: ['wiki/**'], method: 'squash', waitSeconds: 0 };
  const config = { hubSlug: 'hub', tenantReadyRepos: new Set(repos), tenantAutoMerge };
  const reviews = new Reviews({ pool, audit, github, config, ...(now ? { now } : {}) });
  reviews.autoMerge = async () => {
    calls.merge++;
  };
  const r = { slug: 'acme', routine: true, status: 'pending', headSha: HEAD, merge: null, ...row };
  await pool.query(
    `INSERT INTO reviews (id, slug, repo, pr_number, routine, status, head_sha, merge) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    ['r1', r.slug, REPO, 7, r.routine, r.status, r.headSha, r.merge && JSON.stringify(r.merge)],
  );
  return { audit, calls, reviews };
}

test('a green draft with a pending routine review is marked ready once and audited', async () => {
  const { audit, calls, reviews } = await build();
  assert.deepEqual(await reviews.sweepTenantReady(), { checked: 1, marked: 1, errors: 0 });
  const ev = audit.events.find((e) => e.event === 'review.tenant-ready');
  assert.equal(ev?.subject, 'r1');
  assert.equal(ev?.data?.sha, HEAD);
  assert.equal((await reviews.sweepTenantReady()).checked, 0);
  assert.deepEqual([calls.pull, calls.merge], [1, 0], 'read once, never merged here');
});

test('a review with no recorded head is not read', async () => {
  const { calls, reviews } = await build({ row: { headSha: null } });
  await reviews.sweepTenantReady();
  assert.deepEqual([calls.pull, calls.ready], [0, 0]);
});

const UNCHANGED = [
  ['the entry does not set readyWhenGreen', { repos: [] }],
  ['another repository', { repos: ['acme acme/acme-site'] }],
  ['a hub review', { repos: [`hub ${REPO}`], row: { slug: 'hub' } }],
  ['a review that is not routine', { row: { routine: false } }],
  ['a decided review', { row: { status: 'approved' } }],
  ['a check is pending', { checks: { pending: 1 } }],
  ['a check failed', { checks: { failed: 1 } }],
  ['no check ran', { checks: { total: 0 } }],
  ['the head moved', { pr: { headSha: 'b'.repeat(40) } }],
  ['a pull request that is not a draft', { pr: { draft: false } }],
  ['a review older than seven days', { now: () => Date.now() + TENANT_READY_MAX_AGE_MS + 60_000 }],
];

for (const [name, opts] of UNCHANGED) {
  test(`left alone: ${name}`, async () => {
    const { audit, calls, reviews } = await build(opts);
    await reviews.sweepTenantReady();
    await reviews.settle();
    assert.deepEqual([calls.ready, calls.merge], [0, 0]);
    assert.equal(audit.events.length, 0);
  });
}

const APPROVED_ON_DRAFT = {
  status: 'approved',
  merge: { status: 'skipped', reason: MERGE_SKIP_DRAFT },
};

test('an approve that found a draft: marked ready once green, then its merge starts once', async () => {
  const { calls, reviews } = await build({ row: APPROVED_ON_DRAFT });
  assert.deepEqual(await reviews.sweepTenantReady(), { checked: 1, marked: 1, errors: 0 });
  await reviews.sweepTenantReady();
  await reviews.settle();
  assert.deepEqual([calls.ready, calls.merge], [1, 1]);
});

test('an approve that found a draft marked ready since: its merge starts, no second ready', async () => {
  const { calls, reviews } = await build({ row: APPROVED_ON_DRAFT, pr: { draft: false } });
  await reviews.sweepTenantReady();
  await reviews.settle();
  assert.deepEqual([calls.ready, calls.merge], [0, 1]);
});

test('an approve that found a draft waits while a check is pending', async () => {
  const { calls, reviews } = await build({ row: APPROVED_ON_DRAFT, checks: { pending: 1 } });
  await reviews.sweepTenantReady();
  await reviews.settle();
  assert.deepEqual([calls.ready, calls.merge], [0, 0]);
});

test('an approve whose merge was skipped for another reason is not read', async () => {
  const merge = { status: 'skipped', reason: 'changed files outside the auto-merge paths' };
  const { calls, reviews } = await build({ row: { status: 'approved', merge } });
  await reviews.sweepTenantReady();
  await reviews.settle();
  assert.deepEqual([calls.pull, calls.ready, calls.merge], [0, 0, 0]);
});
