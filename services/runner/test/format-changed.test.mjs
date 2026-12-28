// format-changed (S015): plan and run biome on the files a runner changed. The process is
// mocked (spawnFn); these tests never look for a biome binary.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { biomePlan, filesChangedSince, runBiome } from '../src/format-changed.mjs';

function makeRepo(version = '2.6.9', config = 'json') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-format-'));
  fs.mkdirSync(path.join(repo, 'ci'));
  if (version != null) {
    fs.writeFileSync(path.join(repo, 'ci', 'lint-versions.env'), `BIOME_VERSION=${version}\n`);
  }
  if (config === 'json') fs.writeFileSync(path.join(repo, 'biome.json'), '{}\n');
  if (config === 'jsonc') fs.writeFileSync(path.join(repo, 'biome.jsonc'), '{}\n');
  return repo;
}

function write(repo, name, text = 'const x = 1;\n') {
  const full = path.join(repo, name);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}

test('biome.json and BIOME_VERSION=2.6.9 formats the source files that remain', () => {
  const repo = makeRepo('2.6.9', 'json');
  write(repo, 'a.js');
  write(repo, 'b.md', '# b\n');
  write(repo, 'c.mjs');
  const plan = biomePlan(repo, ['a.js', 'b.md', 'c.mjs']);
  assert.deepEqual(plan, { version: '2.6.9', files: ['a.js', 'c.mjs'] });

  const calls = [];
  const env = { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/tmp' };
  const out = runBiome(repo, plan, {
    spawnFn: (bin, args, opts) => {
      calls.push({
        bin,
        args,
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeout,
        shell: opts.shell,
      });
      if (args[0] === '--version') return { status: 0, stdout: 'Version: 2.6.9\n' };
      return { status: 0, stdout: '' };
    },
    env,
  });

  assert.deepEqual(out, { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].bin, 'biome');
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal(calls[1].bin, 'biome');
  assert.deepEqual(calls[1].args, [
    'check',
    '--write',
    '--files-ignore-unknown=true',
    '--no-errors-on-unmatched',
    'a.js',
    'c.mjs',
  ]);
  assert.equal(calls[1].args.includes('--unsafe'), false);
  assert.equal(calls[1].cwd, repo);
  assert.equal(calls[0].cwd, repo);
  assert.equal(calls[1].timeout, 180_000);
  assert.equal(calls[1].shell, undefined);
  assert.equal(Object.hasOwn(calls[1].env, 'NODE_ENV'), false);
  assert.equal(calls[1].env.PATH, '/usr/bin');
  assert.deepEqual(env, { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/tmp' });
});

test('biome.jsonc is a biome configuration', () => {
  const repo = makeRepo('2.6.9', 'jsonc');
  write(repo, 'a.ts');
  assert.deepEqual(biomePlan(repo, ['a.ts']), { version: '2.6.9', files: ['a.ts'] });
});

test('no biome configuration: null and no spawn', () => {
  const repo = makeRepo('2.6.9', 'none');
  write(repo, 'a.js');
  const calls = [];
  const plan = biomePlan(repo, ['a.js']);
  if (plan !== null) {
    runBiome(repo, plan, {
      spawnFn: () => {
        calls.push('spawn');
        return { status: 0 };
      },
      env: {},
    });
  }
  assert.equal(plan, null);
  assert.deepEqual(calls, []);
});

test('BIOME_VERSION=latest, or a value with a shell character, is null', () => {
  const versions = ['latest', '2.6.9;id', '2.6.9 && true', '$(uname)', '`id`', '2.6.9|cat'];
  for (const version of versions) {
    const repo = makeRepo(version, 'json');
    write(repo, 'a.js');
    assert.equal(biomePlan(repo, ['a.js']), null, version);
  }
});

test('a path with .., a leading slash, or a missing file is never passed', () => {
  const repo = makeRepo('2.6.9', 'json');
  write(repo, 'ok.js');
  write(repo, 'sub/keep.ts');
  const dropped = ['../nope.js', '/etc/passwd.js', 'missing.js', 'sub/../../ok.js'];
  assert.equal(biomePlan(repo, dropped), null);
  const plan = biomePlan(repo, [...dropped, 'ok.js', 'sub/keep.ts', 'notes.md']);
  assert.deepEqual(plan.files, ['ok.js', 'sub/keep.ts']);

  const calls = [];
  const out = runBiome(repo, plan, {
    spawnFn: (_bin, args) => {
      calls.push(args);
      if (args[0] === '--version') return { status: 0, stdout: 'Version: 2.6.9\n' };
      return { status: 0, stdout: '' };
    },
    env: {},
  });
  assert.equal(out.ok, true);
  const args = calls[1];
  for (const file of dropped) assert.equal(args.includes(file), false, file);
  assert.equal(args.includes('--unsafe'), false);
  assert.deepEqual(args.slice(-2), ['ok.js', 'sub/keep.ts']);
});

test('a check that exits 1 fails with the last output line', () => {
  const repo = makeRepo('2.6.9', 'json');
  write(repo, 'a.js');
  const plan = biomePlan(repo, ['a.js']);
  const out = runBiome(repo, plan, {
    spawnFn: (_bin, args) => {
      if (args[0] === '--version') return { status: 0, stdout: 'Version: 2.6.9\n' };
      return { status: 1, stdout: 'warning: spaced\n\nformat failed here\n\n', stderr: '' };
    },
    env: {},
  });
  assert.deepEqual(out, { ok: false, why: 'format failed here' });
});

test('a binary that cannot start is skipped: the runner image has no biome', () => {
  const repo = makeRepo('2.6.9', 'json');
  write(repo, 'a.js');
  const plan = biomePlan(repo, ['a.js']);
  const calls = [];
  const out = runBiome(repo, plan, {
    spawnFn: (_bin, args) => {
      calls.push(args);
      return {
        status: null,
        error: Object.assign(new Error('spawn biome ENOENT'), { code: 'ENOENT' }),
      };
    },
    env: {},
  });
  assert.equal(out.ok, false);
  assert.equal(out.skipped, true);
  assert.equal(out.why, 'no biome in the runner image');
  assert.deepEqual(calls, [['--version']]);
});

test('biome --version answering another version is skipped, naming both', () => {
  const repo = makeRepo('2.6.9', 'json');
  write(repo, 'a.js');
  const plan = biomePlan(repo, ['a.js']);
  const calls = [];
  const out = runBiome(repo, plan, {
    spawnFn: (_bin, args) => {
      calls.push(args);
      return { status: 0, stdout: 'Version: 1.2.3\n' };
    },
    env: {},
  });
  assert.equal(out.ok, false);
  assert.equal(out.skipped, true);
  assert.match(out.why, /1\.2\.3/);
  assert.match(out.why, /2\.6\.9/);
  assert.deepEqual(calls, [['--version']]);
});

test('a timeout is skipped and does not report success', () => {
  const repo = makeRepo('2.6.9', 'json');
  write(repo, 'a.js');
  const plan = biomePlan(repo, ['a.js']);
  const out = runBiome(repo, plan, {
    timeoutMs: 180_000,
    spawnFn: (_bin, args) => {
      if (args[0] === '--version') return { status: 0, stdout: 'Version: 2.6.9\n' };
      return {
        status: null,
        signal: 'SIGKILL',
        error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      };
    },
    env: {},
  });
  assert.equal(out.ok, false);
  assert.equal(out.skipped, true);
  assert.match(out.why, /timed out/);
});

function gitIn(repo, args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, `${args.join(' ')}\n${result.stderr || ''}`);
  return result.stdout || '';
}

test('filesChangedSince lists files changed since a sha and never deleted files', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-format-git-'));
  gitIn(repo, ['init', '-q', '-b', 'main']);
  gitIn(repo, ['config', 'user.name', 'Runner Test']);
  gitIn(repo, ['config', 'user.email', 'runner-test@example.com']);
  fs.writeFileSync(path.join(repo, 'a.mjs'), 'const a = 1;\n');
  fs.writeFileSync(path.join(repo, 'c.mjs'), 'const c = 1;\n');
  gitIn(repo, ['add', 'a.mjs', 'c.mjs']);
  gitIn(repo, ['commit', '-m', 'A']);
  const shaA = gitIn(repo, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(repo, 'a.mjs'), 'const a = 2;\n');
  fs.writeFileSync(path.join(repo, 'b.mjs'), 'const b = 1;\n');
  fs.rmSync(path.join(repo, 'c.mjs'));
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-m', 'B']);
  assert.deepEqual(filesChangedSince(repo, shaA).sort(), ['a.mjs', 'b.mjs']);
  assert.deepEqual(filesChangedSince(repo, ''), []);
  assert.deepEqual(filesChangedSince(repo, undefined), []);
  assert.deepEqual(filesChangedSince(repo, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), []);
});

test('cloneAndBranch records startSha and runLlmTask formats checkpointed files', () => {
  const src = fs.readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  const cloneAt = src.indexOf('function cloneAndBranch(');
  const taskAt = src.indexOf('async function runLlmTask(');
  assert.ok(cloneAt !== -1 && taskAt > cloneAt);
  const cloneFn = src.slice(cloneAt, taskAt);
  assert.match(cloneFn, /return \{[\s\S]*startSha/);
  const task = src.slice(taskAt, src.indexOf('async function main('));
  const sinceAt = task.indexOf('filesChangedSince(');
  const planAt = task.indexOf('biomePlan(');
  const biomeAt = task.indexOf('runBiome(');
  const loggedAt = task.indexOf('formatted checkpointed');
  assert.ok(sinceAt !== -1 && planAt > sinceAt);
  assert.ok(biomeAt !== -1 && loggedAt > biomeAt);
});
