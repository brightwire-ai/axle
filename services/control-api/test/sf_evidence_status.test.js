import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatEvidenceStatus,
  MAX_STATUS_DESCRIPTION,
  postEvidenceStatus,
  SF_EVIDENCE_STATUS_CONTEXT,
} from '../src/sf-evidence-status.js';
import { FakeGitHubApp } from './fakes.js';

const HEAD_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

test('SF_EVIDENCE_STATUS_CONTEXT is sf/evidence', () => {
  assert.equal(SF_EVIDENCE_STATUS_CONTEXT, 'sf/evidence');
});

test('formatEvidenceStatus always returns state success with bounded description', () => {
  const passing = formatEvidenceStatus({
    outcomes: ['pass', 'pass'],
    total: 2,
    passed: 2,
    failed: 0,
    notRun: 0,
    truncated: false,
  });
  assert.deepEqual(passing, {
    state: 'success',
    context: 'sf/evidence',
    description: 'evidence 2 of 2 lines',
  });
  assert.ok(passing.description.length <= MAX_STATUS_DESCRIPTION);

  const mixed = formatEvidenceStatus({
    outcomes: ['pass', 'not-run'],
    total: 2,
    passed: 1,
    failed: 0,
    notRun: 1,
    truncated: false,
  });
  assert.deepEqual(mixed, {
    state: 'success',
    context: 'sf/evidence',
    description: 'evidence 1 of 2 lines',
  });

  // CRITICAL (F18): even when VERIFY lines failed, state MUST stay 'success'.
  const failed = formatEvidenceStatus({
    outcomes: ['pass', 'fail', 'fail'],
    total: 3,
    passed: 1,
    failed: 2,
    notRun: 0,
    truncated: false,
  });
  assert.equal(failed.state, 'success');
  assert.equal(failed.context, 'sf/evidence');
  assert.equal(failed.description, 'evidence 1 of 3 lines (2 failed)');
  assert.ok(failed.description.length <= MAX_STATUS_DESCRIPTION);

  // Missing or malformed evidence yields report-only: no evidence, still state 'success'.
  for (const missing of [null, undefined, {}, 'bad', { outcomes: ['bogus'] }]) {
    const status = formatEvidenceStatus(missing);
    assert.deepEqual(status, {
      state: 'success',
      context: 'sf/evidence',
      description: 'report-only: no evidence',
    });
  }
});

test('postEvidenceStatus posts via createCommitStatus with state success and never throws', async () => {
  const reviewerGithub = new FakeGitHubApp({ slug: 'axle-reviewer' });

  const ok = await postEvidenceStatus({
    github: reviewerGithub,
    repo: 'example-org/axle',
    sha: HEAD_SHA,
    verify: {
      outcomes: ['pass', 'not-run'],
      total: 2,
      passed: 1,
      failed: 0,
      notRun: 1,
      truncated: false,
    },
    hasVerifyLines: true,
  });
  assert.deepEqual(ok, { state: 'success', context: 'sf/evidence', sha: HEAD_SHA });
  assert.equal(reviewerGithub.statuses.length, 1);
  assert.deepEqual(reviewerGithub.statuses[0], {
    repo: 'example-org/axle',
    sha: HEAD_SHA,
    state: 'success',
    context: 'sf/evidence',
    description: 'evidence 1 of 2 lines',
  });

  // Failed VERIFY evidence STILL posts state 'success'.
  await postEvidenceStatus({
    github: reviewerGithub,
    repo: 'example-org/axle',
    sha: HEAD_SHA,
    verify: {
      outcomes: ['fail'],
      total: 1,
      passed: 0,
      failed: 1,
      notRun: 0,
      truncated: false,
    },
    hasVerifyLines: true,
  });
  assert.equal(reviewerGithub.statuses[1].state, 'success');
  assert.equal(reviewerGithub.statuses[1].description, 'evidence 0 of 1 lines (1 failed)');

  // Missing evidence posts 'report-only: no evidence' with state 'success'.
  await postEvidenceStatus({
    github: reviewerGithub,
    repo: 'example-org/axle',
    sha: HEAD_SHA,
    verify: null,
    hasVerifyLines: true,
  });
  assert.equal(reviewerGithub.statuses[2].state, 'success');
  assert.equal(reviewerGithub.statuses[2].description, 'report-only: no evidence');

  // Missing client, repo, or sha is a safe no-op returning null.
  assert.equal(
    await postEvidenceStatus({ github: null, repo: 'example-org/axle', sha: HEAD_SHA }),
    null,
  );
  assert.equal(
    await postEvidenceStatus({ github: {}, repo: 'example-org/axle', sha: HEAD_SHA }),
    null,
  );
  assert.equal(await postEvidenceStatus({ github: reviewerGithub, repo: '', sha: HEAD_SHA }), null);
  assert.equal(
    await postEvidenceStatus({ github: reviewerGithub, repo: 'example-org/axle', sha: '' }),
    null,
  );

  // Status post error is swallowed (best-effort, never throws).
  const failingClient = {
    async createCommitStatus() {
      throw new Error('GitHub 403 status write refused');
    },
  };
  const failedPost = await postEvidenceStatus({
    github: failingClient,
    repo: 'example-org/axle',
    sha: HEAD_SHA,
    verify: null,
    hasVerifyLines: true,
  });
  assert.equal(failedPost, null);
});
