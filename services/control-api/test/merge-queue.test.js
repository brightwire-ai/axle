import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubClient } from '../src/github.js';
import {
  classifyQueueError,
  queueDecision,
  queueOffMessage,
  queueRefusalMessage,
} from '../src/merge-queue.js';
import { Reviews } from '../src/reviews.js';
import { FakeAudit, MemPool } from './fakes.js';

const SHA = 'a'.repeat(40);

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

function queuePull({ enabled, inQueue = false, state = null, position = null, reason = null }) {
  return {
    data: {
      repository: {
        pullRequest: {
          id: 'PR_node',
          baseRefName: 'main',
          isMergeQueueEnabled: enabled,
          isInMergeQueue: inQueue,
          mergeQueueEntry: inQueue ? { position, state } : null,
          timelineItems: { nodes: reason ? [{ reason }] : [] },
        },
      },
    },
  };
}

function githubFetch(script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    const method = init?.method || 'GET';
    calls.push({ url: String(url), method, body });
    const step = script.shift();
    if (!step) throw new Error(`unexpected ${method} ${url}`);
    return jsonResponse(step(body));
  };
  return { fetchImpl, calls };
}

test('queue decision: off merges, unmergeable refuses, a queued entry reports its position', () => {
  assert.equal(queueDecision({ enabled: false }).action, 'merge');
  assert.equal(queueDecision({ enabled: true, lookupFailed: true }).action, 'merge');
  assert.equal(queueDecision(null).action, 'merge');
  assert.deepEqual(
    queueDecision({ enabled: true, inQueue: true, state: 'UNMERGEABLE', position: 1 }),
    { action: 'refuse', kind: 'merge-group-failed' },
  );
  assert.deepEqual(
    queueDecision({ enabled: true, inQueue: true, state: 'AWAITING_CHECKS', position: 3 }),
    { action: 'already', position: 3, state: 'AWAITING_CHECKS' },
  );
  assert.equal(
    queueDecision({ enabled: true, inQueue: false, removalReason: 'failed_checks' }).action,
    'enqueue',
  );
  assert.equal(
    classifyQueueError(new Error('Merge queue is not enabled for this branch')),
    'unavailable',
  );
  assert.equal(classifyQueueError(new Error('merge group checks failed')), 'merge-group-failed');
  assert.equal(
    classifyQueueError(new Error('pull request was removed from the merge queue')),
    'removed',
  );
  assert.match(queueRefusalMessage('merge-group-failed'), /merge group checks failed/);
  assert.match(
    queueRefusalMessage('removed', { removalReason: 'manual' }),
    /removed from the merge queue \(manual\)/,
  );
  assert.match(queueOffMessage('main'), /not enabled on main/);
});

test('mergeOrEnqueue falls back to the REST merge when the queue is off', async () => {
  const { fetchImpl, calls } = githubFetch([
    () => queuePull({ enabled: false }),
    () => ({ sha: 'c'.repeat(40), merged: true, message: 'Pull Request successfully merged' }),
  ]);
  const out = await clientFor(fetchImpl).mergeOrEnqueue('example-org/axle', 12, {
    method: 'squash',
    sha: SHA,
    base: 'main',
  });
  assert.equal(out.merged, true);
  assert.equal(out.queued, false);
  assert.equal(out.via, 'merge');
  assert.match(out.message, /merge queue is not enabled on main; merged directly/);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
  assert.equal(
    calls.some((c) => String(c.body?.query || '').includes('enqueuePullRequest')),
    false,
  );
});

test('mergeOrEnqueue calls enqueuePullRequest and reports the position', async () => {
  const { fetchImpl, calls } = githubFetch([
    () => queuePull({ enabled: true }),
    () => ({
      data: {
        enqueuePullRequest: {
          mergeQueueEntry: { position: 4, state: 'AWAITING_CHECKS', estimatedTimeToMerge: 90 },
        },
      },
    }),
  ]);
  const out = await clientFor(fetchImpl).mergeOrEnqueue('example-org/axle', 12, {
    method: 'squash',
    sha: SHA,
    base: 'main',
  });
  assert.equal(out.queued, true);
  assert.equal(out.merged, false);
  assert.equal(out.position, 4);
  assert.equal(out.state, 'AWAITING_CHECKS');
  assert.match(out.message, /position 4/);
  const mutation = calls.find((c) => String(c.body?.query || '').includes('enqueuePullRequest'));
  assert.equal(mutation.body.variables.id, 'PR_node');
  assert.equal(mutation.body.variables.oid, SHA);
  assert.equal(
    calls.some((c) => c.method === 'PUT'),
    false,
  );
});

test('an UNMERGEABLE entry is a failed merge group and is not merged or enqueued again', async () => {
  const { fetchImpl, calls } = githubFetch([
    () => queuePull({ enabled: true, inQueue: true, state: 'UNMERGEABLE', position: 2 }),
  ]);
  await assert.rejects(
    clientFor(fetchImpl).mergeOrEnqueue('example-org/axle', 12, { sha: SHA, base: 'main' }),
    (err) => err.queue === 'merge-group-failed' && /merge group checks failed/.test(err.message),
  );
  assert.equal(calls.length, 1);
});

test('enqueuePullRequest reports a pull request removed from the queue and does not merge', async () => {
  const { fetchImpl, calls } = githubFetch([
    () => queuePull({ enabled: true }),
    () => ({ errors: [{ message: 'pull request was removed from the merge queue' }] }),
  ]);
  await assert.rejects(
    clientFor(fetchImpl).mergeOrEnqueue('example-org/axle', 12, { sha: SHA, base: 'main' }),
    (err) => err.queue === 'removed' && /removed from the merge queue/.test(err.message),
  );
  assert.equal(
    calls.some((c) => c.method === 'PUT'),
    false,
  );
});

test('an enqueue error that the queue is off falls back to the direct merge', async () => {
  const { fetchImpl, calls } = githubFetch([
    () => queuePull({ enabled: true }),
    () => ({ errors: [{ message: 'Merge queue is not enabled for this branch' }] }),
    () => ({ sha: 'd'.repeat(40), merged: true, message: 'merged' }),
  ]);
  const out = await clientFor(fetchImpl).mergeOrEnqueue('example-org/axle', 12, {
    sha: SHA,
    base: 'main',
  });
  assert.equal(out.merged, true);
  assert.equal(out.queued, false);
  assert.match(out.message, /not enabled on main; merged directly/);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
});

function reviewGithub(queue) {
  const merges = [];
  const enqueues = [];
  return {
    merges,
    enqueues,
    async pullRequestFiles() {
      return ['wiki/page.md'];
    },
    async pullRequest() {
      return {
        title: 'wiki page',
        merged: false,
        state: 'open',
        draft: false,
        headSha: SHA,
        baseRef: 'main',
        mergeableState: 'clean',
        author: 'dev',
      };
    },
    async commitChecks() {
      return { pending: 0, failed: 0, total: 1, names: ['validate'], outcomes: [] };
    },
    async listPullRequestReviews() {
      return [];
    },
    async pullRequestQueue() {
      return queue.read();
    },
    async mergeOrEnqueue(_repo, _number, opts) {
      if (queue.fail) {
        const err = new Error(queue.fail.message);
        err.queue = queue.fail.queue;
        throw err;
      }
      enqueues.push(opts);
      return {
        queued: true,
        merged: false,
        position: 2,
        state: 'AWAITING_CHECKS',
        sha: opts.sha,
        via: 'merge-queue',
        message: 'enqueued in the merge queue at position 2',
      };
    },
    async mergePullRequest(_repo, _number, opts) {
      merges.push(opts);
      return { sha: opts.sha, merged: true, message: 'merged' };
    },
  };
}

async function autoMerge(github) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: { mergePollSeconds: 0, requireIndependentVerification: false },
    now: () => 1_700_000_000_000,
  });
  const review = {
    id: 'rev-queue',
    slug: 'hub',
    repo: 'example-org/docs',
    prNumber: 3,
    prUrl: 'https://github.com/example-org/docs/pull/3',
    runnerId: null,
  };
  pool.tables.reviews.push({ id: review.id, merge: null });
  const result = await reviews.autoMerge(review, {
    paths: ['wiki/**'],
    method: 'squash',
    waitSeconds: 0,
  });
  return { result, audit };
}

test('auto-merge enqueues when the base has a merge queue and does not squash-merge', async () => {
  const github = reviewGithub({
    read: async () => ({ enabled: true, inQueue: false, base: 'main' }),
  });
  const { result, audit } = await autoMerge(github);
  assert.equal(result.status, 'queued');
  assert.equal(result.position, 2);
  assert.equal(github.merges.length, 0);
  assert.equal(github.enqueues.length, 1);
  assert.equal(
    audit.events.some((e) => e.event === 'review.queued'),
    true,
  );
  assert.equal(
    audit.events.some((e) => e.event === 'review.merged'),
    false,
  );
});

test('auto-merge records a failed merge group and a removal, and does not merge', async () => {
  for (const fail of [
    {
      queue: 'merge-group-failed',
      message: 'merge group checks failed; the pull request was not merged',
    },
    {
      queue: 'removed',
      message: 'pull request was removed from the merge queue; it was not merged',
    },
  ]) {
    const github = reviewGithub({
      read: async () => ({ enabled: true, inQueue: false, base: 'main' }),
      fail,
    });
    const { result, audit } = await autoMerge(github);
    assert.equal(result.status, 'skipped', fail.queue);
    assert.match(
      result.reason,
      new RegExp(
        fail.queue === 'removed' ? 'removed from the merge queue' : 'merge group checks failed',
      ),
    );
    assert.equal(github.merges.length, 0);
    const skipped = audit.events.find((e) => e.event === 'review.merge-skipped');
    assert.equal(skipped.data.queue, fail.queue);
  }
});
