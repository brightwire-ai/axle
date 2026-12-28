// A push the remote rejects because the branch moved is fetched, rebased, and
// pushed once more. A conflict aborts that rebase. A failed run still reports
// the pull request a checkpoint already opened.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkpointPushFailureNote,
  failedRunResult,
  pushBranchRecoveringRemoteMove,
} from '../src/lib.mjs';

const BRANCH = 'card/work';

function git(cwd, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.error) throw new Error(`git ${args[0]}: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    const err = (r.stderr || '').trim().split('\n').slice(-20).join('\n');
    throw new Error(`git ${args.join(' ')} failed (exit ${r.status}): ${err}`);
  }
  return r;
}

function recordingGit(cwd, calls) {
  return (args, opts = {}) => {
    calls.push([...args]);
    return git(cwd, args, opts);
  };
}

function assertNeverForce(calls) {
  for (const args of calls) {
    for (const arg of args) {
      assert.equal(String(arg).startsWith('--force'), false, `force push in git ${args.join(' ')}`);
    }
  }
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-push-moved-'));
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const runner = path.join(root, 'runner');
  const other = path.join(root, 'other');
  git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(root, ['init', '-q', '-b', 'main', seed]);
  git(seed, ['config', 'user.email', 'runner@example.com']);
  git(seed, ['config', 'user.name', 'runner']);
  fs.writeFileSync(path.join(seed, 'a.txt'), 'base\n');
  fs.writeFileSync(path.join(seed, 'b.txt'), 'base\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', 'base']);
  git(seed, ['remote', 'add', 'origin', origin]);
  git(seed, ['push', '-q', 'origin', 'main']);
  git(root, ['clone', '-q', '--branch', 'main', origin, runner]);
  git(runner, ['config', 'user.email', 'runner@example.com']);
  git(runner, ['config', 'user.name', 'runner']);
  git(runner, ['config', 'commit.gpgsign', 'false']);
  git(runner, ['config', 'core.hooksPath', '/dev/null']);
  git(runner, ['checkout', '-q', '-b', BRANCH]);
  fs.writeFileSync(path.join(runner, 'a.txt'), 'checkpoint\n');
  git(runner, ['add', '-A']);
  git(runner, ['commit', '-q', '-m', 'checkpoint']);
  git(runner, ['push', '-q', '-u', 'origin', BRANCH]);
  const checkpointSha = git(runner, ['rev-parse', 'HEAD']).stdout.trim();
  return { root, origin, runner, other, checkpointSha };
}

function commitAsOther(repo, file, content) {
  git(repo.root, ['clone', '-q', '--branch', BRANCH, repo.origin, repo.other]);
  git(repo.other, ['config', 'user.email', 'other@example.com']);
  git(repo.other, ['config', 'user.name', 'other-identity']);
  fs.writeFileSync(path.join(repo.other, file), content);
  git(repo.other, ['add', '-A']);
  git(repo.other, ['commit', '-q', '-m', 'other']);
  git(repo.other, ['push', '-q', 'origin', BRANCH]);
  return git(repo.other, ['rev-parse', 'HEAD']).stdout.trim();
}

function commitFinal(repo, file, content) {
  fs.writeFileSync(path.join(repo.runner, file), content);
  git(repo.runner, ['add', '-A']);
  git(repo.runner, ['commit', '-q', '-m', 'final']);
  return git(repo.runner, ['rev-parse', 'HEAD']).stdout.trim();
}

test('after a checkpoint, another identity commit on other files is kept and the final commit is pushed on top', () => {
  const repo = setup();
  try {
    const otherSha = commitAsOther(repo, 'b.txt', 'other\n');
    const localFinal = commitFinal(repo, 'a.txt', 'final\n');
    const calls = [];
    const recovered = pushBranchRecoveringRemoteMove(recordingGit(repo.runner, calls), {
      branch: BRANCH,
    });
    const tip = git(repo.runner, ['rev-parse', 'HEAD']).stdout.trim();
    assert.equal(recovered.rebased, true);
    assert.equal(recovered.sha, tip);
    assert.notEqual(tip, localFinal);
    assert.equal(git(repo.runner, ['rev-parse', 'HEAD^']).stdout.trim(), otherSha);
    assert.equal(git(repo.runner, ['rev-parse', `${otherSha}^`]).stdout.trim(), repo.checkpointSha);
    // The remote branch is the pull request head.
    assert.equal(git(repo.origin, ['rev-parse', BRANCH]).stdout.trim(), tip);
    assert.deepEqual(
      git(repo.origin, ['log', '--format=%s', BRANCH]).stdout.trim().split('\n').slice(0, 3),
      ['final', 'other', 'checkpoint'],
    );
    assert.equal(git(repo.runner, ['show', 'HEAD:a.txt']).stdout, 'final\n');
    assert.equal(git(repo.runner, ['show', 'HEAD:b.txt']).stdout, 'other\n');
    const pushes = calls.filter((args) => args[0] === 'push');
    assert.equal(pushes.length, 2);
    assert.deepEqual(pushes[1], ['push', '-u', 'origin', BRANCH]);
    assertNeverForce(calls);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('a fast-forward push is a single push with no rebase and no force', () => {
  const repo = setup();
  try {
    const localFinal = commitFinal(repo, 'a.txt', 'final\n');
    const calls = [];
    const recovered = pushBranchRecoveringRemoteMove(recordingGit(repo.runner, calls), {
      branch: BRANCH,
    });
    assert.deepEqual(recovered, { rebased: false });
    assert.equal(git(repo.runner, ['rev-parse', 'HEAD']).stdout.trim(), localFinal);
    assert.equal(git(repo.origin, ['rev-parse', BRANCH]).stdout.trim(), localFinal);
    assert.deepEqual(
      calls.filter((args) => args[0] === 'push'),
      [['push', '-u', 'origin', BRANCH]],
    );
    assert.equal(
      calls.some((args) => args[0] === 'fetch' || args[0] === 'rebase'),
      false,
    );
    assertNeverForce(calls);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('a conflicting commit from another identity fails the push and names that commit and author', () => {
  const repo = setup();
  try {
    const otherSha = commitAsOther(repo, 'a.txt', 'other\n');
    const localFinal = commitFinal(repo, 'a.txt', 'final\n');
    const calls = [];
    let err;
    try {
      pushBranchRecoveringRemoteMove(recordingGit(repo.runner, calls), { branch: BRANCH });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'the push should fail');
    assert.equal(err.code, 'remote-moved-rebase');
    assert.match(err.message, /rebase conflict/);
    assert.match(err.message, new RegExp(otherSha));
    assert.match(err.message, /other-identity/);
    const note = checkpointPushFailureNote(err);
    assert.match(note, /checkpoint push rejected and could not be rebased/);
    assert.match(note, new RegExp(otherSha));
    assert.match(note, /other-identity/);
    assert.equal(checkpointPushFailureNote(new Error('no changes produced')), null);
    assert.equal(git(repo.origin, ['rev-parse', BRANCH]).stdout.trim(), otherSha);
    const remote = git(repo.origin, ['rev-list', BRANCH]).stdout;
    assert.equal(remote.includes(localFinal), false);
    assert.equal(git(repo.runner, ['rev-parse', 'HEAD']).stdout.trim(), localFinal);
    assert.equal(fs.readFileSync(path.join(repo.runner, 'a.txt'), 'utf8'), 'final\n');
    const rebaseDir = git(repo.runner, ['rev-parse', '--git-path', 'rebase-merge']).stdout.trim();
    assert.equal(fs.existsSync(path.resolve(repo.runner, rebaseDir)), false);
    assert.equal(
      calls.filter((args) => args[0] === 'push').length,
      1,
      'a conflicted rebase is not pushed',
    );
    assertNeverForce(calls);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('a failed run whose checkpoint opened a pull request reports that pull request', () => {
  const pr = {
    url: 'https://github.com/example/repo/pull/15',
    number: 15,
    branch: BRANCH,
    sha: '1f127a34abcd1234',
  };
  const result = failedRunResult({
    error:
      'push rejected because the remote branch moved; rebase conflict; branch moved by abc (other-identity <other@example.com>)',
    pr,
    spendUsd: 1.25,
  });
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.pr, pr);
  assert.equal(result.spend_usd, 1.25);
  const without = failedRunResult({ error: 'no changes produced', pr: null });
  assert.equal(without.status, 'failed');
  assert.equal(Object.hasOwn(without, 'pr'), false);

  const src = fs.readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  const mainSrc = src.slice(src.indexOf('async function main'));
  const tryAt = mainSrc.indexOf('\n  try {');
  assert.match(mainSrc.slice(0, tryAt), /let branchState = null/);
  const catchSrc = mainSrc.slice(mainSrc.indexOf('} catch (err)'));
  assert.match(catchSrc, /failedRunResult\(\{/);
  assert.match(catchSrc, /pr: branchState\?\.pr/);
  const checkpoint = src.slice(
    src.indexOf('async function checkpointWork'),
    src.indexOf('async function settleWorktree'),
  );
  assert.match(checkpoint, /checkpointPushFailureNote\(e\)/);
  assert.match(checkpoint, /postProgress\(c, \{ note, pr: branchState\.pr/);
});
