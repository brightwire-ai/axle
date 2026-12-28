// prepare-deps: directories taken from VERIFY lines, and npm ci before those commands run.
// Tests mock the process (spawnFn) and never touch the network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { installDeps, installDirs } from '../src/prepare-deps.mjs';

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-prepare-'));
  fs.mkdirSync(path.join(repo, 'services/control-api'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'services/runner'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'services/no-lock'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'services/control-api/package-lock.json'), '{}\n');
  fs.writeFileSync(path.join(repo, 'services/runner/package-lock.json'), '{}\n');
  return repo;
}

test('installDirs returns ci directories in order, without duplicates', () => {
  const dirs = installDirs([
    'cd services/control-api && npm ci && npm test',
    'a prose line a human reads',
    'cd services/runner && npm ci && npm test',
    'cd services/control-api && npm ci && npm test',
  ]);
  assert.deepEqual(dirs, ['services/control-api', 'services/runner']);
});

test('a VERIFY line without npm ci contributes nothing', () => {
  assert.deepEqual(installDirs(['cd x && npm test']), []);
  assert.deepEqual(installDirs(['the note names the card']), []);
});

test('npm ci with no cd is the checkout root, once', () => {
  assert.deepEqual(installDirs(['npm ci && npm test', 'npm ci']), ['']);
});

test('installDeps runs npm ci only where a lockfile exists, with NODE_ENV unset', () => {
  const repo = makeRepo();
  const calls = [];
  const env = { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/tmp' };
  const out = installDeps(repo, ['services/control-api', 'services/no-lock', 'services/runner'], {
    spawnFn: (bin, args, opts) => {
      calls.push({
        bin,
        args,
        cwd: opts.cwd,
        env: opts.env,
        shell: opts.shell,
        timeout: opts.timeout,
      });
      return { status: 0, stderr: '' };
    },
    env,
  });
  assert.deepEqual(out, {
    installed: ['services/control-api', 'services/runner'],
    failed: [],
  });
  assert.deepEqual(calls, [
    {
      bin: 'npm',
      args: ['ci'],
      cwd: path.join(repo, 'services/control-api'),
      env: { PATH: '/usr/bin', HOME: '/tmp' },
      shell: false,
      timeout: 300_000,
    },
    {
      bin: 'npm',
      args: ['ci'],
      cwd: path.join(repo, 'services/runner'),
      env: { PATH: '/usr/bin', HOME: '/tmp' },
      shell: false,
      timeout: 300_000,
    },
  ]);
  assert.equal(Object.hasOwn(calls[0].env, 'NODE_ENV'), false);
  assert.equal(calls[0].cwd.startsWith(repo), true);
  assert.deepEqual(env, { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/tmp' });
});

test('exit 1 is failed with the last stderr line, and the next dir still runs', () => {
  const repo = makeRepo();
  const calls = [];
  const out = installDeps(repo, ['services/control-api', 'services/runner'], {
    spawnFn: (_bin, _args, opts) => {
      calls.push(opts.cwd);
      if (opts.cwd.endsWith(`${path.sep}services${path.sep}control-api`)) {
        return { status: 1, stderr: 'warning: old lock\nnpm ERR! missing package\n' };
      }
      return { status: 0, stderr: '' };
    },
    env: {},
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(out.installed, ['services/runner']);
  assert.deepEqual(out.failed, [{ dir: 'services/control-api', why: 'npm ERR! missing package' }]);
});

test('a spawn error and a timeout land in failed, and nothing throws', () => {
  const repo = makeRepo();
  const spawnError = installDeps(repo, ['services/control-api'], {
    spawnFn: () => ({
      status: null,
      error: Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }),
      stderr: 'spawn failed\ncannot start npm\n',
    }),
    env: {},
  });
  assert.deepEqual(spawnError, {
    installed: [],
    failed: [{ dir: 'services/control-api', why: 'cannot start npm' }],
  });

  const timedOut = installDeps(repo, ['services/runner'], {
    spawnFn: () => ({
      status: null,
      signal: 'SIGKILL',
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      stderr: 'still installing\ntimed out waiting for npm ci\n',
    }),
    env: {},
  });
  assert.deepEqual(timedOut, {
    installed: [],
    failed: [{ dir: 'services/runner', why: 'timed out waiting for npm ci' }],
  });

  const thrown = installDeps(repo, ['services/control-api', 'services/runner'], {
    spawnFn: (_bin, _args, opts) => {
      if (opts.cwd.endsWith(`${path.sep}services${path.sep}control-api`)) {
        throw new Error('spawn exploded');
      }
      return { status: 0, stderr: '' };
    },
    env: {},
  });
  assert.deepEqual(thrown, {
    installed: ['services/runner'],
    failed: [{ dir: 'services/control-api', why: 'spawn exploded' }],
  });
});
