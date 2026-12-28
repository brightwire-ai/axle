import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { AgentProfileCatalog } from '../src/agent-profiles.js';
import { loadConfig } from '../src/config.js';
import { FastPath } from '../src/fastpath.js';
import { GitHubClient } from '../src/github.js';
import { independentMergeGap } from '../src/independent-review.js';
import { computeMergePermissionsMatrix } from '../src/merge-permissions.js';
import { classifyQueueError, enqueueOrMerge, queueDecision } from '../src/merge-queue.js';
import { Releases } from '../src/releases.js';
import {
  assertCanMerge,
  isBehindBase,
  mayUpdateBehind,
  mergeCallerKind,
} from '../src/repomerge.js';
import { Repos } from '../src/repos.js';
import { Reviews } from '../src/reviews.js';
import { Sweep } from '../src/sweep.js';
import { FakeAudit, MemPool } from './fakes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SHA_1 = 'a'.repeat(40);
const SHA_2 = 'b'.repeat(40);
const SHA_3 = 'c'.repeat(40);
const SHA_MG = 'd'.repeat(40);
const AUDIT = 'Hub agent (Carlos) for Casey';
const REVIEWER_BOT = 'axle-reviewer[bot]';
const FLEET_BOT = 'example-agent[bot]';

const MERGE_CLASSES_POLICY = {
  defaults: { unlisted: 'b' },
  repos: {
    'example-org/axle': {
      core: ['.github/**', 'services/control-api/src/auth.js'],
      b: ['services/control-api/src/**'],
      a: ['docs/**'],
      green: ['wiki/**'],
    },
  },
};

function readRepoFile(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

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

function makeChecks(outcomes) {
  return {
    pending: outcomes.some((o) => o.state === 'pending') ? 1 : 0,
    failed: outcomes.some((o) => o.state === 'failure' || o.state === 'cancelled') ? 1 : 0,
    total: outcomes.length,
    names: outcomes.map((o) => o.name),
    outcomes,
  };
}

function makePr(number, extra = {}) {
  return {
    number,
    title: `pr ${number}`,
    body: '',
    author: FLEET_BOT,
    state: 'open',
    draft: false,
    merged: false,
    mergeable: true,
    mergeableState: 'clean',
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
    mergedAt: null,
    url: `https://github.com/example-org/axle/pull/${number}`,
    headRef: `agent/antigravity/pr-${number}`,
    baseRef: 'main',
    headSha: SHA_1,
    labels: [],
    ...extra,
  };
}

function createReposHarness({
  requireIndependentVerification = true,
  reviewAllSources = true,
} = {}) {
  const audit = new FakeAudit();
  const state = {
    pulls: new Map(),
    files: new Map(),
    reviews: new Map(),
    checks: new Map(),
    recordedApprovals: new Map(),
    queueStatus: new Map(),
    enqueueBehavior: new Map(),
    merges: [],
    enqueues: [],
    updates: [],
    requiredChecks: ['ci required', 'DCO sign-off'],
    botLogin: FLEET_BOT,
  };
  const github = {
    async botLogin() {
      return state.botLogin;
    },
    async pullRequest(_repo, number) {
      return state.pulls.get(Number(number));
    },
    async pullRequestFiles(_repo, number) {
      return state.files.get(Number(number)) || ['docs/guide.md'];
    },
    async pullRequestCommits() {
      return [];
    },
    async listPullRequestReviews(_repo, number) {
      return state.reviews.get(Number(number)) || [];
    },
    async commitChecks(_repo, sha) {
      return (
        state.checks.get(String(sha).toLowerCase()) || {
          pending: 0,
          failed: 0,
          total: 0,
          names: [],
          outcomes: [],
        }
      );
    },
    async requiredStatusContexts() {
      return state.requiredChecks;
    },
    async pullRequestQueue(_repo, number) {
      return state.queueStatus.get(Number(number)) || { enabled: false };
    },
    async enqueuePullRequest(repo, number, opts) {
      const behavior = state.enqueueBehavior.get(Number(number));
      if (typeof behavior === 'function') return behavior(repo, number, opts);
      state.enqueues.push({ repo, number: Number(number), ...opts });
      return {
        position: state.enqueues.length,
        state: 'AWAITING_CHECKS',
        estimatedTimeToMerge: 120,
        sha: opts.expectedHeadOid || null,
      };
    },
    async mergeOrEnqueue(repo, number, opts) {
      return enqueueOrMerge(this, repo, number, opts);
    },
    async mergePullRequest(repo, number, opts) {
      state.merges.push({ repo, number: Number(number), ...opts });
      return { sha: opts.sha, merged: true, message: 'merged directly' };
    },
    async updatePullRequestBranch(repo, number, opts) {
      state.updates.push({ repo, number: Number(number), ...opts });
      const cur = state.pulls.get(Number(number));
      if (cur) {
        state.pulls.set(Number(number), {
          ...cur,
          headSha: SHA_2,
          mergeableState: 'clean',
        });
      }
      return { message: 'Updating pull request branch.', url: null };
    },
  };
  const repos = new Repos({
    github,
    audit,
    config: {
      enabled: true,
      org: 'example-org',
      allowlist: ['axle'],
      hubSlug: 'hub',
      requireIndependentVerification,
      reviewAllSources,
      mergeReviewerLogins: [REVIEWER_BOT],
      mergeHumanLogins: ['clean-casey'],
      fleet: {
        repo: 'example-org/fleet',
        base: 'main',
        mergeClassesPath: 'policies/merge-classes.yaml',
      },
    },
    loadPolicy: async () => MERGE_CLASSES_POLICY,
    recordedApprovals: async (_repo, number) => state.recordedApprovals.get(Number(number)) || [],
  });
  return { repos, github, state, audit };
}

test('merge_group single-PR and multi-PR batch enqueue pins expectedHeadOid and avoids REST merge', async () => {
  const { repos, state, audit } = createReposHarness();
  const greenChecks = makeChecks([
    { name: 'ci required', kind: 'check', state: 'success' },
    { name: 'DCO sign-off', kind: 'check', state: 'success' },
  ]);
  const approvalFor = (sha, id) => [
    {
      id,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: sha,
      submittedAt: '2026-12-18T01:00:00Z',
    },
  ];

  // PR #42 (single-PR queue entry, uppercase headSha from GitHub payload) and PR #43 (multi-PR batch second entry)
  state.pulls.set(42, makePr(42, { headSha: SHA_1.toUpperCase() }));
  state.files.set(42, ['docs/guide.md']);
  state.checks.set(SHA_1, greenChecks);
  state.reviews.set(42, approvalFor(SHA_1, 101));
  state.recordedApprovals.set(42, [{ verdict: 'approve', headSha: SHA_1, slug: 'hub' }]);
  state.queueStatus.set(42, { id: 'PR_42', enabled: true, inQueue: false, base: 'main' });

  state.pulls.set(43, makePr(43, { headSha: SHA_2 }));
  state.files.set(43, ['wiki/page.md']);
  state.checks.set(SHA_2, greenChecks);
  state.reviews.set(43, approvalFor(SHA_2, 102));
  state.recordedApprovals.set(43, [{ verdict: 'approve', headSha: SHA_2, slug: 'hub' }]);
  state.queueStatus.set(43, { id: 'PR_43', enabled: true, inQueue: false, base: 'main' });

  const res42 = await repos.merge({
    repo: 'axle',
    number: 42,
    sha: SHA_1,
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(res42.queued, true);
  assert.equal(res42.merged, false);
  assert.equal(res42.position, 1);

  const res43 = await repos.merge({
    repo: 'axle',
    number: 43,
    sha: SHA_2,
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(res43.queued, true);
  assert.equal(res43.merged, false);
  assert.equal(res43.position, 2);

  assert.equal(state.merges.length, 0, 'REST merge must never run when merge queue is active');
  assert.deepEqual(
    state.enqueues.map((e) => ({
      number: e.number,
      expectedHeadOid: String(e.expectedHeadOid).toLowerCase(),
      pullRequestId: e.pullRequestId,
    })),
    [
      { number: 42, expectedHeadOid: SHA_1, pullRequestId: 'PR_42' },
      { number: 43, expectedHeadOid: SHA_2, pullRequestId: 'PR_43' },
    ],
  );
  const ops = audit.events.filter((e) => e.event === 'repo.write').map((e) => e.data.op);
  assert.deepEqual(ops, ['enqueue', 'enqueue']);

  // Calling merge again while PR #43 is already queued in batch reports position without re-enqueueing
  state.queueStatus.set(43, {
    id: 'PR_43',
    enabled: true,
    inQueue: true,
    position: 2,
    state: 'AWAITING_CHECKS',
  });
  const already = await repos.merge({
    repo: 'axle',
    number: 43,
    sha: SHA_2,
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(already.queued, true);
  assert.equal(already.merged, false);
  assert.equal(already.position, 2);
  assert.equal(state.enqueues.length, 2);
  assert.equal(state.merges.length, 0);
});

test('merge_group stale constituent review invalidation refuses moved base/combined SHA', async () => {
  const { repos, state } = createReposHarness();
  const greenChecks = makeChecks([
    { name: 'ci required', kind: 'check', state: 'success' },
    { name: 'DCO sign-off', kind: 'check', state: 'success' },
  ]);

  // Constituent PR #43 had review & checks on SHA_1, then base moved / combined merge-group SHA became SHA_MG
  state.pulls.set(43, makePr(43, { headSha: SHA_MG }));
  state.files.set(43, ['docs/guide.md']);
  state.checks.set(SHA_1, greenChecks);
  state.checks.set(SHA_MG, greenChecks);
  state.reviews.set(43, [
    {
      id: 201,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: SHA_1,
      submittedAt: '2026-12-18T01:00:00Z',
    },
  ]);
  state.recordedApprovals.set(43, [{ verdict: 'approve', headSha: SHA_1, slug: 'hub' }]);
  state.queueStatus.set(43, { id: 'PR_43', enabled: true, inQueue: false, base: 'main' });

  // 1. Caller pinning old constituent sha is refused with 409 head moved
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 43,
      sha: SHA_1,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /head moved/.test(err.message),
  );

  // 2. Caller reading new combined/updated SHA_MG is refused because review was for SHA_1
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 43,
      sha: SHA_MG,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /reviewer approved a different sha/.test(err.message),
  );

  // 3. Even if GitHub retargets commitId to SHA_MG after a base merge, Control API's recorded approval stays on SHA_1
  state.reviews.set(43, [
    {
      id: 201,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: SHA_MG,
      submittedAt: '2026-12-18T01:00:00Z',
    },
  ]);
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 43,
      sha: SHA_MG,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /no recorded approval of the head sha/.test(err.message),
  );
  assert.equal(state.enqueues.length, 0);
  assert.equal(state.merges.length, 0);

  // 4. Checks from old constituent SHA_1 never satisfy combined SHA_MG when SHA_MG checks are missing
  const missingChecksGap = independentMergeGap({
    checks: { pending: 0, failed: 0, total: 0, outcomes: [] },
    reviews: state.reviews.get(43),
    sha: SHA_MG,
    mergeClass: 'a',
    reviewerLogins: [REVIEWER_BOT],
    humanLogins: ['clean-casey'],
    callerKind: 'hub-agent',
    requiredChecks: ['ci required', 'DCO sign-off'],
    recordedApprovals: [{ verdict: 'approve', headSha: SHA_MG, slug: 'hub' }],
  });
  assert.equal(missingChecksGap.ok, false);
  assert.equal(missingChecksGap.kind, 'missing');
});

test('merge_group refuses UNMERGEABLE and stack_invalidated / merge_conflict / checks_timed_out without REST merge fallback', async () => {
  // Unit classification checks for multi-PR removal & failure reasons
  assert.equal(classifyQueueError(new Error('github graphql: stack_invalidated')), 'removed');
  assert.equal(
    classifyQueueError(new Error('Pull request removed from merge queue (MERGE_CONFLICT)')),
    'removed',
  );
  assert.equal(classifyQueueError(new Error('merge group checks_timed_out')), 'merge-group-failed');

  const { repos, state } = createReposHarness();
  const greenChecks = makeChecks([
    { name: 'ci required', kind: 'check', state: 'success' },
    { name: 'DCO sign-off', kind: 'check', state: 'success' },
  ]);
  state.pulls.set(44, makePr(44, { headSha: SHA_3 }));
  state.files.set(44, ['docs/guide.md']);
  state.checks.set(SHA_3, greenChecks);
  state.reviews.set(44, [
    {
      id: 301,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: SHA_3,
      submittedAt: '2026-12-18T01:00:00Z',
    },
  ]);
  state.recordedApprovals.set(44, [{ verdict: 'approve', headSha: SHA_3, slug: 'hub' }]);

  // 1. In-queue UNMERGEABLE state refuses with 409 without calling enqueue or REST merge
  state.queueStatus.set(44, {
    id: 'PR_44',
    enabled: true,
    inQueue: true,
    position: 2,
    state: 'UNMERGEABLE',
  });
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 44,
      sha: SHA_3,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /merge group checks failed/.test(err.message),
  );
  assert.equal(state.enqueues.length, 0);
  assert.equal(state.merges.length, 0);

  // 2. enqueuePullRequest rejecting with stack_invalidated refuses with 409 + preserves reason, zero REST merge
  state.queueStatus.set(44, { id: 'PR_44', enabled: true, inQueue: false, base: 'main' });
  state.enqueueBehavior.set(44, async () => {
    const err = new Error(
      'github graphql: [{"message":"Pull request cannot be enqueued: stack_invalidated"}]',
    );
    err.status = 502;
    throw err;
  });
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 44,
      sha: SHA_3,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) =>
      err.status === 409 && /removed from the merge queue \(stack_invalidated\)/.test(err.message),
  );
  assert.equal(state.merges.length, 0);

  // 3. Reviews.autoMerge also skips cleanly with queue: 'removed' on stack_invalidated and never REST merges
  const pool = new MemPool();
  const audit = new FakeAudit();
  const review = {
    id: 'rev-stack-invalidated',
    slug: 'hub',
    repo: 'example-org/docs',
    prNumber: 3,
    prUrl: 'https://github.com/example-org/docs/pull/3',
    runnerId: null,
  };
  pool.tables.reviews.push({ id: review.id, merge: null });
  const reviewMerges = [];
  const reviews = new Reviews({
    pool,
    audit,
    github: {
      async pullRequestFiles() {
        return ['wiki/page.md'];
      },
      async pullRequest() {
        return {
          title: 'wiki',
          merged: false,
          state: 'open',
          draft: false,
          headSha: SHA_3,
          baseRef: 'main',
          mergeableState: 'clean',
          author: 'dev',
        };
      },
      async commitChecks() {
        return { pending: 0, failed: 0, total: 1, names: ['ci'], outcomes: [] };
      },
      async listPullRequestReviews() {
        return [];
      },
      async pullRequestQueue() {
        return { id: 'PR_3', enabled: true, inQueue: false, base: 'main' };
      },
      async enqueuePullRequest() {
        throw new Error('github graphql: stack_invalidated');
      },
      async mergeOrEnqueue(repo, number, opts) {
        return enqueueOrMerge(this, repo, number, opts);
      },
      async mergePullRequest(_repo, _number, opts) {
        reviewMerges.push(opts);
        return { sha: opts.sha, merged: true };
      },
    },
    config: { mergePollSeconds: 0, requireIndependentVerification: false },
    now: () => 1_700_000_000_000,
  });
  const skipped = await reviews.autoMerge(review, {
    paths: ['wiki/**'],
    method: 'squash',
    waitSeconds: 0,
  });
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.reason, /stack_invalidated/);
  assert.equal(reviewMerges.length, 0);
  const skipEvent = audit.events.find((e) => e.event === 'review.merge-skipped');
  assert.equal(skipEvent.data.queue, 'removed');

  // 4. Past stack_invalidated removal (no longer inQueue) allows clean re-enqueue, never REST merge
  assert.equal(
    queueDecision({ enabled: true, inQueue: false, removalReason: 'stack_invalidated' }).action,
    'enqueue',
  );

  // 5. GitHubClient GraphQL mergeOrEnqueue refuses stack_invalidated without calling PUT merge
  const graphqlCalls = [];
  const ghClient = clientFor(async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    graphqlCalls.push({ url: String(url), method: init?.method || 'GET', body });
    if (graphqlCalls.length === 1) {
      return jsonResponse({
        data: {
          repository: {
            pullRequest: {
              id: 'PR_44',
              baseRefName: 'main',
              isMergeQueueEnabled: true,
              isInMergeQueue: false,
              mergeQueueEntry: null,
              timelineItems: { nodes: [{ reason: 'STACK_INVALIDATED' }] },
            },
          },
        },
      });
    }
    return jsonResponse({
      errors: [{ message: 'Pull request cannot be enqueued: stack_invalidated' }],
    });
  });
  await assert.rejects(
    ghClient.mergeOrEnqueue('example-org/axle', 44, { sha: SHA_3, base: 'main' }),
    (err) =>
      err.status === 409 && err.queue === 'removed' && /stack_invalidated/i.test(err.message),
  );
  assert.equal(
    graphqlCalls.some((c) => c.method === 'PUT'),
    false,
  );
});

test('merge_group workflows and OIDC release intake refuse publishing/applying from queue refs', () => {
  const ciYml = readRepoFile('.github/workflows/ci.yml');
  const dcoYml = readRepoFile('.github/workflows/dco.yml');
  const buildImagesYml = readRepoFile('.github/workflows/build-images.yml');
  const publishChartsYml = readRepoFile('.github/workflows/publish-charts.yml');
  const terraformYml = readRepoFile('.github/workflows/terraform.yml');

  for (const [name, text] of [
    ['ci.yml', ciYml],
    ['build-images.yml', buildImagesYml],
    ['publish-charts.yml', publishChartsYml],
    ['terraform.yml', terraformYml],
  ]) {
    const doc = parseYaml(text);
    assert.ok(doc.on?.merge_group, `${name} must declare merge_group trigger`);
    assert.deepEqual(doc.on.merge_group.types, ['checks_requested'], `${name} merge_group types`);
    assert.deepEqual(doc.on.merge_group.branches, ['main'], `${name} merge_group branches`);
    assert.equal(
      doc.on.merge_group.paths,
      undefined,
      `${name} merge_group must have no path filter`,
    );
  }
  const dcoDoc = parseYaml(dcoYml);
  assert.ok(Object.hasOwn(dcoDoc.on, 'merge_group'), 'dco.yml must declare merge_group trigger');
  assert.match(dcoYml, /github\.event\.merge_group\.head_ref/);
  assert.match(ciYml, /github\.event\.merge_group\.base_sha/);
  assert.match(ciYml, /github\.event\.merge_group\.head_sha/);
  assert.match(ciYml, /github\.event_name == 'merge_group'/);
  assert.match(buildImagesYml, /github\.event_name != 'merge_group'/);
  assert.match(publishChartsYml, /github\.event_name != 'merge_group'/);
  // The public snapshot ships no credentialed Terraform apply job.
  assert.equal(terraformYml.includes('apply:'), false);
  assert.equal(terraformYml.includes('id-token: write'), false);

  // Releases.authorizeWorkflow rejects OIDC tokens minted on merge_group refs
  const releases = new Releases({
    pool: new MemPool(),
    audit: new FakeAudit(),
    config: {
      ingest: 'github',
      sources: { axle: 'example-org/axle' },
      githubWorkflows: ['example-org/axle/.github/workflows/build-images.yml'],
    },
  });
  assert.throws(
    () =>
      releases.authorizeWorkflow({
        repository: 'example-org/axle',
        ref: 'refs/heads/gh-readonly-queue/main/pr-42-1111111111111111111111111111111111111111',
        job_workflow_ref: 'example-org/axle/.github/workflows/build-images.yml@refs/heads/main',
        run_id: '12345',
        sha: SHA_MG,
      }),
    (err) => err.status === 403 && /neither refs\/heads\/main nor a v\* tag/.test(err.message),
  );
});

test('#2288 regression: behind-without-conflict flow updates via GitHub API without merging main and skips update when queue is on', async () => {
  assert.equal(isBehindBase({ mergeableState: 'behind' }), true);
  assert.equal(isBehindBase({ mergeableState: 'BEHIND' }), true);
  assert.equal(isBehindBase({ mergeableState: 'dirty' }), false);
  assert.equal(isBehindBase({ mergeableState: 'clean' }), false);
  assert.equal(mayUpdateBehind('green'), true);
  assert.equal(mayUpdateBehind('a'), true);
  assert.equal(mayUpdateBehind('b'), false);
  assert.equal(mayUpdateBehind('core'), false);

  const { repos, state, audit } = createReposHarness();
  const greenChecks = makeChecks([
    { name: 'ci required', kind: 'check', state: 'success' },
    { name: 'DCO sign-off', kind: 'check', state: 'success' },
  ]);

  // Direct updateBranch uses expectedHeadSha and audits pull-update-branch
  const directUpdate = await repos.updateBranch({
    repo: 'axle',
    number: 80,
    expectedHeadSha: SHA_1,
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
  });
  assert.equal(directUpdate.number, 80);
  assert.deepEqual(state.updates[0], {
    repo: 'example-org/axle',
    number: 80,
    expectedHeadSha: SHA_1,
  });

  // Behind-without-conflict (queue OFF) for green/yellow updates once and refuses 409; prior approval invalidated on new SHA
  state.pulls.set(81, makePr(81, { headSha: SHA_1, mergeable: true, mergeableState: 'behind' }));
  state.files.set(81, ['docs/guide.md']);
  state.checks.set(SHA_1, greenChecks);
  state.reviews.set(81, [
    {
      id: 401,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: SHA_1,
      submittedAt: '2026-12-18T01:00:00Z',
    },
  ]);
  state.recordedApprovals.set(81, [{ verdict: 'approve', headSha: SHA_1, slug: 'hub' }]);
  state.queueStatus.set(81, { enabled: false });

  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 81,
      sha: SHA_1,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /updated once from the base/.test(err.message),
  );
  assert.equal(state.updates.length, 2);
  assert.equal(state.merges.length, 0);
  assert.equal(state.pulls.get(81).headSha, SHA_2, 'updateBranch moved headSha to SHA_2');
  const behindAudit = audit.events.find(
    (e) => e.data.op === 'pull-update-branch' && e.data.number === 81,
  );
  assert.equal(behindAudit.data.reason, 'behind');

  // Re-running merge on new SHA_2 with stale SHA_1 review is refused until re-verified
  state.checks.set(SHA_2, greenChecks);
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 81,
      sha: SHA_2,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /reviewer approved a different sha/.test(err.message),
  );

  // Behind-without-conflict (queue OFF) for red class b/core refuses without updating branch
  state.pulls.set(82, makePr(82, { headSha: SHA_1, mergeable: true, mergeableState: 'behind' }));
  state.files.set(82, ['services/control-api/src/auth.js']);
  state.reviews.set(82, [
    {
      id: 402,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: SHA_1,
      submittedAt: '2026-12-18T01:00:00Z',
    },
    {
      id: 403,
      author: 'clean-casey',
      state: 'APPROVED',
      commitId: SHA_1,
      submittedAt: '2026-12-18T01:01:00Z',
    },
  ]);
  state.recordedApprovals.set(82, [{ verdict: 'approve', headSha: SHA_1, slug: 'hub' }]);
  state.queueStatus.set(82, { enabled: false });
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 82,
      sha: SHA_1,
      actor: 'human:casey@example.test',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'human',
    }),
    (err) => err.status === 409 && /class core is updated by a human/.test(err.message),
  );
  assert.equal(state.updates.length, 2, 'red class behind head is never auto-updated');

  // Behind-without-conflict (queue ON): enqueues directly without updatePullRequestBranch
  state.pulls.set(83, makePr(83, { headSha: SHA_1, mergeable: true, mergeableState: 'behind' }));
  state.files.set(83, ['docs/guide.md']);
  state.reviews.set(83, [
    {
      id: 404,
      author: REVIEWER_BOT,
      state: 'APPROVED',
      commitId: SHA_1,
      submittedAt: '2026-12-18T01:00:00Z',
    },
  ]);
  state.recordedApprovals.set(83, [{ verdict: 'approve', headSha: SHA_1, slug: 'hub' }]);
  state.queueStatus.set(83, { id: 'PR_83', enabled: true, inQueue: false, base: 'main' });
  const queuedBehind = await repos.merge({
    repo: 'axle',
    number: 83,
    sha: SHA_1,
    actor: 'hub-agent:carlos',
    audit: { audit: AUDIT, for: 'Casey' },
    callerKind: 'hub-agent',
  });
  assert.equal(queuedBehind.queued, true);
  assert.equal(state.updates.length, 2, 'queue mode must not update behind head before enqueueing');
  assert.equal(state.merges.length, 0);

  // Conflicted PR (mergeable: false, mergeableState: dirty) refuses immediately (rebase/fresh branch only)
  state.pulls.set(84, makePr(84, { headSha: SHA_1, mergeable: false, mergeableState: 'dirty' }));
  await assert.rejects(
    repos.merge({
      repo: 'axle',
      number: 84,
      sha: SHA_1,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (err) => err.status === 409 && /not mergeable \(dirty\)/.test(err.message),
  );

  // Docs alignment (#2288): AGENTS.md forbids merging main into PR branch; MAINTAINER.md relies on queue
  const agentsMd = readRepoFile('AGENTS.md');
  const maintainerMd = readRepoFile('MAINTAINER.md');
  assert.match(agentsMd, /Do not merge `main` into a pull request branch/);
  assert.match(agentsMd, /Rebase only when the branch has a conflict/);
  assert.match(maintainerMd, /the queue is the up-to-date test/);
});

test('#2329 regression: 6-minute cadence/spacing, Policy v3, and roles alignment hold', () => {
  // 1. Policy & roles alignment checks
  const policyYmlText = readRepoFile('.github/maintainer-policy.yml');
  const policyMdText = readRepoFile('docs/maintainers/policy.md');
  const rolesText = readRepoFile('docs/maintainers/roles.md');
  const policyYml = parseYaml(policyYmlText);

  assert.equal(policyYml.version, 3);
  assert.deepEqual(policyYml.mergeClasses.precedence, ['red', 'yellow', 'green']);
  assert.equal(policyYml.mergeClasses.unlisted, 'yellow');
  assert.deepEqual(policyYml.mergeClasses.beforeMainRuleset, {
    green: 'axle-maintainer-app',
    yellow: 'axle-maintainer-app',
    red: 'axle-maintainer-app',
  });
  for (const right of policyYml.decisionRights?.maintainer || []) {
    assert.ok(policyMdText.includes(`### \`${right.id}\``), `policy.md missing ${right.id}`);
  }
  for (const ownerRule of policyYml.decisionRights?.ownerOnly || []) {
    assert.ok(
      policyMdText.includes(`### \`${ownerRule.id}\``),
      `policy.md missing ${ownerRule.id}`,
    );
  }
  for (const rule of policyYml.rules || []) {
    assert.ok(policyMdText.includes(`### \`${rule.id}\``), `policy.md missing ${rule.id}`);
  }

  // roles.md documents 6-minute cross-bot spacing and policy precedence
  assert.match(rolesText, /at least \*\*6 minutes apart, across all bots\*\*/);
  assert.match(rolesText, /\.github\/maintainer-policy\.yml/);
  assert.match(rolesText, /policy\.md.*maintainer-policy\.yml.*win on any conflict/s);

  // AgentProfileCatalog serves roles.md (and deprecated fleetRolesMd alias) with exact SHA-256 digest
  const catalog = new AgentProfileCatalog({ enabled: true });
  const servedRoles = catalog.readRoles();
  const expectedSha = `sha256:${createHash('sha256').update(rolesText, 'utf8').digest('hex')}`;
  assert.equal(servedRoles.sha256, expectedSha);
  assert.equal(catalog.readFleetRoles().sha256, expectedSha);

  // 2. Sweep & FastPath deterministic cadence / cooldown clamps
  const baseEnv = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  const cfg = loadConfig({
    ...baseEnv,
    SWEEP_INTERVAL_SECONDS: '30',
    FASTPATH_INTERVAL_SECONDS: '10',
    FASTPATH_COOLDOWN_SECONDS: '15',
  });
  assert.equal(cfg.sweep.intervalSeconds, 300, 'sweep interval clamps >= 300s');
  assert.equal(cfg.fastpath.intervalSeconds, 60, 'fastpath interval clamps >= 60s');
  assert.equal(cfg.fastpath.cooldownSeconds, 60, 'fastpath cooldown clamps >= 60s');

  const defaultCfg = loadConfig(baseEnv);
  assert.equal(defaultCfg.sweep.intervalSeconds, 3600);
  assert.equal(defaultCfg.fastpath.intervalSeconds, 300);
  assert.equal(defaultCfg.fastpath.cooldownSeconds, 900);

  const sweep = new Sweep({ pool: new MemPool(), audit: new FakeAudit() });
  assert.equal(sweep.cfg.intervalSeconds, 3600);
  const fastPath = new FastPath({ pool: new MemPool(), audit: new FakeAudit(), config: {} });
  assert.equal(fastPath.cfg.cooldownSeconds, 900);

  // 3. Transitional override vs sunset tightening (#2325 / #2329) in repomerge & merge-permissions
  const assistant = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'assistant@example.test',
  };
  const callerKindAssistant = mergeCallerKind(assistant, ['human:assistant@example.test']);
  assert.equal(callerKindAssistant, 'assistant');

  const greenChecks = { total: 1, failed: 0, pending: 0 };
  // Even during transitional buildout override, dedicated assistant never merges core/b and never bypasses review
  assert.throws(
    () =>
      assertCanMerge({
        mergeClass: 'core',
        reviews: [{ author: 'clean-casey', state: 'APPROVED' }],
        checks: greenChecks,
        author: 'dev',
        reviewerLogins: [REVIEWER_BOT],
        humanLogins: ['clean-casey'],
        callerKind: callerKindAssistant,
        hubAdminMergeWithoutApproval: true,
        hubAgentMergeClasses: ['green', 'a', 'b'],
      }),
    (err) => err.status === 403 && /assistant accounts do not merge it/.test(err.message),
  );
  // hub-agent can never merge core even if policy attempts to list 'core'
  assert.throws(
    () =>
      assertCanMerge({
        mergeClass: 'core',
        reviews: [],
        checks: greenChecks,
        author: 'dev',
        reviewerLogins: [REVIEWER_BOT],
        humanLogins: ['clean-casey'],
        callerKind: 'hub-agent',
        hubAgentMergeClasses: ['green', 'a', 'b', 'core'],
      }),
    (err) => err.status === 403 && /hub agents do not merge it/.test(err.message),
  );

  // Sunset tightening: when override grants are turned off, hub_agent and hub_admin_human revert to strict approvals
  const sunsetMatrix = computeMergePermissionsMatrix({
    mergePolicy: {
      hubAdmin: { mergeWithoutApproval: false },
      hubAgent: { mergeWhenGreen: [] },
    },
    adminPolicy: {
      resolved: {
        assistant_merge: { class_a: 'never', class_b: 'never', core: 'never' },
      },
    },
  });
  const rows = Object.fromEntries(sunsetMatrix.rows.map((r) => [r.id, r]));
  assert.equal(rows.hub_agent.cells.class_a.mode, 'approval_required');
  assert.equal(rows.hub_agent.cells.class_b_own.mode, 'never');
  assert.equal(rows.hub_agent.cells.core.mode, 'never');
  assert.equal(rows.hub_admin_human.cells.class_a.mode, 'approval_required');
  assert.equal(rows.hub_admin_human.cells.core.mode, 'green_only');
  assert.equal(rows.assistant_unattended.cells.class_a.mode, 'never');
  assert.equal(rows.assistant_unattended.cells.core.mode, 'never');
});
