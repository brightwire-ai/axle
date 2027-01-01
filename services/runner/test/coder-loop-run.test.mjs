// Wiring tests for the coder outer loop. The decision module stays pure; this
// file covers the opt-in runner path: flag off is unchanged, flag on loops,
// runner-owned checks decide green, and typed review retries once.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { COMPLETION_MARKER, LOOP_DEFAULTS } from '../src/coder-loop.mjs';
import {
  cardStateFromClaim,
  coderExitKind,
  coderLoopEnabled,
  composeReviewBrief,
  finishAfterCoderLoop,
  remainingPassTimeoutMs,
  reviewResultField,
  runCoderLoop,
  runTypedReviewLoop,
} from '../src/coder-loop-run.mjs';
import { composeBrief, restoreWorktree, snapshotWorktree } from '../src/llm.mjs';

const CLAIM = {
  id: '0123abcd-4567-89ef-0123-456789abcdef',
  repo: 'example-org/canary-content',
  base: 'main',
  branch: 'card/1-datasets',
  title: 'datasets: projects manifest',
  body: 'From card C50.',
  task: {
    kind: 'llm',
    brief: 'Write datasets/projects/manifest.json with the agreed columns.',
    verify: ['manifest validates', 'duckdb reads it'],
    checklist: ['write the manifest'],
  },
  paths: { policy: ['datasets/**'], owns: ['datasets/projects/**'] },
};

const validReview = {
  summary: 'Looks right.',
  score: 8,
  blockingFindings: [],
};

test('coder loop stays off unless RUNNER_CODER_LOOP is exactly true', () => {
  assert.equal(coderLoopEnabled({}), false);
  assert.equal(coderLoopEnabled({ RUNNER_CODER_LOOP: '' }), false);
  assert.equal(coderLoopEnabled({ RUNNER_CODER_LOOP: 'false' }), false);
  assert.equal(coderLoopEnabled({ RUNNER_CODER_LOOP: 'TRUE' }), false);
  assert.equal(coderLoopEnabled({ RUNNER_CODER_LOOP: '1' }), false);
  assert.equal(coderLoopEnabled({ RUNNER_CODER_LOOP: 'true' }), true);
  assert.equal(coderLoopEnabled({ RUNNER_CODER_LOOP: ' true ' }), true);
});

test('flag off leaves the default brief unchanged and omits the completion marker', () => {
  const baseline = composeBrief(CLAIM);
  assert.equal(composeBrief(CLAIM, { env: {} }), baseline);
  assert.doesNotMatch(baseline, new RegExp(COMPLETION_MARKER));
  assert.doesNotMatch(baseline, /fresh pass/i);
});

test('flag on brief asks for the completion marker and stays inside the same rules', () => {
  const text = composeBrief({ ...CLAIM, task: { ...CLAIM.task, coderLoop: true } });
  assert.match(text, new RegExp(COMPLETION_MARKER));
  assert.match(text, /never run git commit, git push/i);
  assert.match(text, /Do not push any branch/);
});

test('coderExitKind maps timeout, start error, and a normal exit', () => {
  assert.equal(coderExitKind({ timedOut: true, status: 124 }), 'timeout');
  assert.equal(coderExitKind({ error: 'coder failed to start', status: 127 }), 'error');
  assert.equal(coderExitKind({ status: 0 }), 'exited');
  assert.equal(coderExitKind({ status: 1, stdout: 'partial' }), 'exited');
  assert.equal(coderExitKind({ ceilingStopped: true, status: 1 }), 'error');
  assert.equal(coderExitKind({ paceStopped: true, status: 1 }), 'error');
});

test('remaining pass timeout stays inside the original job budget', () => {
  assert.equal(remainingPassTimeoutMs(10_000, 1_000), 9_000);
  assert.equal(remainingPassTimeoutMs(10_000, 9_500), 0);
  assert.equal(remainingPassTimeoutMs(10_000, 10_000), 0);
});

test('timeout without a marker starts a fresh pass and keeps in-scope work', async () => {
  const passes = [];
  const kept = [];
  const result = await runCoderLoop({
    maxPasses: 3,
    deadlineMs: 60_000,
    now: () => 0,
    cardState: cardStateFromClaim(CLAIM),
    runPass: async ({ pass, timeoutMs, context }) => {
      passes.push({ pass, timeoutMs, context });
      if (pass === 1) {
        return {
          status: 124,
          timedOut: true,
          stdout: 'still working',
          keep: ['datasets/projects/a.json'],
        };
      }
      return {
        status: 0,
        timedOut: false,
        stdout: `done\n${COMPLETION_MARKER}\n`,
        keep: ['datasets/projects/a.json'],
      };
    },
    afterPass: async ({ coder }) => {
      kept.push(...(coder.keep || []));
      return { kept: true };
    },
  });
  assert.equal(result.action, 'complete');
  assert.equal(result.reason, 'marker');
  assert.equal(passes.length, 2);
  assert.equal(passes[1].pass, 2);
  assert.equal(passes[1].context.brief, CLAIM.task.brief);
  assert.deepEqual(passes[1].context.owns, ['datasets/projects/**']);
  assert.equal(kept.includes('datasets/projects/a.json'), true);
  assert.equal(result.coder.timedOut, false);
});

test('empty output before the marker fails without another pass', async () => {
  let calls = 0;
  const result = await runCoderLoop({
    maxPasses: 3,
    deadlineMs: 60_000,
    now: () => 0,
    cardState: cardStateFromClaim(CLAIM),
    runPass: async () => {
      calls += 1;
      return { status: 0, timedOut: false, stdout: '' };
    },
    afterPass: async () => ({ kept: false }),
  });
  assert.equal(calls, 1);
  assert.equal(result.action, 'fail');
  assert.equal(result.reason, 'silence-before-marker');
});

test('empty diff after a finished loop is reported so the runner can fail closed', async () => {
  const result = await runCoderLoop({
    maxPasses: 1,
    deadlineMs: 60_000,
    now: () => 0,
    cardState: cardStateFromClaim(CLAIM),
    runPass: async () => ({
      status: 0,
      timedOut: false,
      stdout: `${COMPLETION_MARKER}\n`,
      keep: [],
    }),
    afterPass: async () => ({ kept: false, keepCount: 0 }),
  });
  assert.equal(result.action, 'complete');
  assert.equal(result.keepCount, 0);
});

test('failing runner-owned checks are not overridden by the completion marker', async () => {
  const checks = [];
  const result = await runCoderLoop({
    maxPasses: LOOP_DEFAULTS.maxPasses,
    deadlineMs: 60_000,
    now: () => 0,
    cardState: cardStateFromClaim(CLAIM),
    runPass: async () => ({
      status: 0,
      timedOut: false,
      stdout: `${COMPLETION_MARKER}\n`,
    }),
    afterPass: async () => ({ kept: true, keepCount: 1 }),
    runChecks: async () => {
      checks.push('verify');
      return { ok: false, why: 'npm test exited 1' };
    },
  });
  assert.deepEqual(checks, ['verify']);
  assert.equal(result.action, 'fail');
  assert.equal(result.reason, 'checks-failed');
  assert.equal(result.verifyFailed, true);
});

test('typed review retries once on a bad object, then records findings', async () => {
  const attempts = [];
  const retry = await runTypedReviewLoop({
    runReview: async ({ attempt }) => {
      attempts.push(attempt);
      if (attempt === 1) return 'not json';
      return JSON.stringify(validReview);
    },
  });
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(retry.action, 'accept');
  assert.equal(retry.review.score, 8);
  assert.deepEqual(retry.review.blockingFindings, []);

  const failed = await runTypedReviewLoop({
    runReview: async () => '{"summary":1}',
  });
  assert.equal(failed.action, 'fail');
  assert.equal(failed.reason, 'review-schema');
  assert.equal(failed.attempts, 2);
});

test('blocking review findings are recorded and block a ready pull request', async () => {
  const blocked = await runTypedReviewLoop({
    runReview: async () =>
      JSON.stringify({
        summary: 'Missing test.',
        score: 3,
        blockingFindings: ['no repro test'],
      }),
  });
  assert.equal(blocked.action, 'accept');
  assert.equal(blocked.blocking, true);
  const field = reviewResultField(blocked);
  assert.deepEqual(field.blockingFindings, ['no repro test']);
  assert.equal(field.score, 3);
  assert.match(
    composeReviewBrief({ claim: CLAIM, keep: ['datasets/projects/a.json'] }),
    /blockingFindings/,
  );
});

function gitRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-loop-review-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...a) => {
    const r = spawnSync('git', a, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', HOME: root },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'a@b.c');
  git('config', 'user.name', 'a');
  fs.mkdirSync(path.join(repo, 'datasets/projects'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'datasets/projects/manifest.json'), '{}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { root, repo };
}

test('typed review cleanup restores a reviewer edit on a file the coder already modified', () => {
  const { root, repo } = gitRepo();
  const target = path.join(repo, 'datasets/projects/manifest.json');
  try {
    fs.writeFileSync(target, '{"from":"coder"}\n');
    const snapshot = snapshotWorktree(repo);
    fs.writeFileSync(target, '{"from":"reviewer"}\n');
    fs.writeFileSync(path.join(repo, 'datasets/projects/reviewer-only.json'), '{}\n');
    restoreWorktree(repo, snapshot);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"from":"coder"}\n');
    assert.equal(fs.existsSync(path.join(repo, 'datasets/projects/reviewer-only.json')), false);
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', HOME: root };
    spawnSync('git', ['add', '-A'], { cwd: repo, env: gitEnv });
    const committed = spawnSync('git', ['commit', '-q', '-m', 'coder'], { cwd: repo, env: gitEnv });
    assert.equal(committed.status, 0);
    const afterCommit = snapshotWorktree(repo);
    fs.writeFileSync(target, '{"from":"reviewer-after-commit"}\n');
    restoreWorktree(repo, afterCommit);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"from":"coder"}\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failed coder loop with a checkpoint is a partial result, not a bare throw', () => {
  assert.deepEqual(
    finishAfterCoderLoop({
      loopResult: { action: 'fail', reason: 'pass-cap' },
      finish: { action: 'succeed' },
      keepCount: 0,
      checkpoint: true,
    }),
    { action: 'partial', reason: 'pass-cap' },
  );
  assert.deepEqual(
    finishAfterCoderLoop({
      loopResult: { action: 'fail', reason: 'timeout' },
      finish: { action: 'partial', reason: 'timeout' },
      keepCount: 1,
      checkpoint: false,
    }),
    { action: 'partial', reason: 'timeout' },
  );
  assert.deepEqual(
    finishAfterCoderLoop({
      loopResult: { action: 'fail', reason: 'silence-before-marker' },
      finish: { action: 'fail', reason: 'no-changes' },
      keepCount: 0,
      checkpoint: false,
    }),
    { action: 'fail', reason: 'silence-before-marker' },
  );
  assert.deepEqual(
    finishAfterCoderLoop({
      loopResult: { action: 'complete', reason: 'marker' },
      finish: { action: 'succeed' },
      keepCount: 1,
      checkpoint: true,
    }),
    { action: 'succeed' },
  );
});

test('runner.mjs imports the loop and keeps the single coder pass when the flag is off', () => {
  const src = fs.readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  assert.match(src, /from '\.\/coder-loop-run\.mjs'/);
  assert.match(src, /coderLoopEnabled\(/);
  const llmTaskAt = src.indexOf('async function runLlmTask');
  const mainAt = src.indexOf('async function main');
  const task = src.slice(llmTaskAt, mainAt);
  assert.match(task, /if \(loopOn\)/);
  const flagOffStart = task.indexOf('    } else {\n      coder = await runCoderWatched(');
  const flagOffEnd = task.indexOf('  if (ceilingStopped)');
  assert.ok(
    flagOffStart !== -1 && flagOffEnd > flagOffStart,
    'flag-off branch calls runCoderWatched',
  );
  const flagOff = task.slice(flagOffStart, flagOffEnd);
  assert.match(flagOff, /runCoderWatched\(/);
  assert.equal(flagOff.includes('runCoderLoop('), false);
  assert.equal(flagOff.includes('runTypedReviewLoop('), false);
  assert.match(src, /coderLoopEnabled\(/);
  const loopSrc = fs.readFileSync(new URL('../src/coder-loop-run.mjs', import.meta.url), 'utf8');
  assert.match(loopSrc, /RUNNER_CODER_LOOP/);
  assert.match(task, /runVerifyCommands\(/);
  const verifyAt = task.indexOf('runVerifyCommands(');
  const reviewAt = task.indexOf('runTypedReviewLoop(');
  assert.ok(verifyAt !== -1 && reviewAt > verifyAt, 'typed review runs after runner-owned checks');
  assert.match(task, /snapshotWorktree\(/);
  assert.match(task, /restoreWorktree\(/);
  const failAt = task.indexOf("loopResult?.action === 'fail'");
  const settleAt = task.indexOf('settleWorktree(');
  assert.ok(
    failAt === -1 || settleAt < failAt,
    'a loop failure settles the worktree before the finish decision',
  );
  assert.match(task, /finishAfterCoderLoop\(/);
});
