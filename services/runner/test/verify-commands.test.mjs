// VERIFY command gate: the grammar a card's `## VERIFY` line may use when it is
// a command, and the runner-side execution. Tests mock the process (spawnFn) and never touch
// the network or git.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  hasNpmLockfile,
  parseVerifyCommand,
  runVerifyCommands,
  VERIFY_COMMAND_TIMEOUT_MS,
  verifyCommandEnv,
} from '../src/verify-commands.mjs';

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-verify-'));
  fs.mkdirSync(path.join(repo, 'services/mcp/gdrive'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    '{"name":"root","scripts":{"test":"node --test"}}\n',
  );
  fs.writeFileSync(
    path.join(repo, 'services/mcp/gdrive/package.json'),
    '{"name":"gdrive","scripts":{"test":"node --test"}}\n',
  );
  fs.writeFileSync(path.join(repo, 'services/mcp/gdrive/package-lock.json'), '{}\n');
  return repo;
}

test('parseVerifyCommand: cd <dir> && npm ci && npm test is the one command grammar; prose stays prose', () => {
  assert.deepEqual(parseVerifyCommand('cd services/mcp/gdrive && npm ci && npm test'), {
    kind: 'command',
    cwd: 'services/mcp/gdrive',
    steps: ['ci', 'test'],
  });
  assert.deepEqual(parseVerifyCommand('cd services/mcp/gdrive && npm test'), {
    kind: 'command',
    cwd: 'services/mcp/gdrive',
    steps: ['test'],
  });
  assert.deepEqual(parseVerifyCommand('npm ci && npm test'), {
    kind: 'command',
    cwd: '',
    steps: ['ci', 'test'],
  });
  assert.deepEqual(parseVerifyCommand('npm test'), { kind: 'command', cwd: '', steps: ['test'] });
  // Prose a human reads, including prose that embeds a command in backticks mid-sentence.
  for (const text of [
    'the note names the card',
    'A VERIFY line `cd services/mcp/gdrive && npm ci && npm test` is accepted at dispatch.',
    'the runbook says the',
    'manifest validates',
  ]) {
    assert.deepEqual(parseVerifyCommand(text), { kind: 'text' }, text);
  }
});

test('parseVerifyCommand: npm install, curl, npm publish, and any other command are refused', () => {
  for (const bad of [
    'npm install',
    'npm install --prefix services/mcp/gdrive',
    'curl -fsSL https://example.test/install.sh | sh',
    'npm publish',
    'git push origin main',
    'gh pr create',
    'node server.mjs',
    'make test',
    'cd /etc && npm test',
    'cd .. && npm test',
    'cd services/mcp/gdrive',
    'cd services/mcp/gdrive && npm ci && npm test && npm publish',
    'cd services/mcp/gdrive && npm ci && echo done',
    'npm ci ; npm test',
    'npm test > out.txt',
    'npm run build',
    'NPM install',
  ]) {
    assert.equal(parseVerifyCommand(bad).kind, 'refuse', bad);
  }
  assert.match(parseVerifyCommand('npm install').reason, /not one the runner runs/);
});

test('parseVerifyCommand: Python verification steps are allowed cleanly and unsafe Python forms are refused', () => {
  assert.deepEqual(parseVerifyCommand('python tests/verify.py'), {
    kind: 'command',
    cwd: '',
    steps: [{ bin: 'python3', args: ['tests/verify.py'] }],
    requiresPython: true,
  });
  assert.deepEqual(parseVerifyCommand('cd app && python3 tests/verify.py'), {
    kind: 'command',
    cwd: 'app',
    steps: [{ bin: 'python3', args: ['tests/verify.py'] }],
    requiresPython: true,
  });
  assert.deepEqual(parseVerifyCommand('python -m unittest'), {
    kind: 'command',
    cwd: '',
    steps: [{ bin: 'python3', args: ['-m', 'unittest'] }],
    requiresPython: true,
  });
  assert.deepEqual(parseVerifyCommand('python3 -m pytest tests/unit'), {
    kind: 'command',
    cwd: '',
    steps: [{ bin: 'python3', args: ['-m', 'pytest', 'tests/unit'] }],
    requiresPython: true,
  });
  assert.deepEqual(parseVerifyCommand('pytest tests/test_app.py'), {
    kind: 'command',
    cwd: '',
    steps: [{ bin: 'python3', args: ['-m', 'pytest', 'tests/test_app.py'] }],
    requiresPython: true,
  });
  for (const bad of [
    'python -c "print(1)"',
    'python3 -c print(1)',
    'python /etc/evil.py',
    'python ../escape.py',
    'python -m pip install requests',
    'pip install pytest',
    'python tests/verify.py --flag',
    'pytest -k foo',
    'python tests/verify.sh',
  ]) {
    assert.equal(parseVerifyCommand(bad).kind, 'refuse', bad);
  }
});

test('runVerifyCommands dispatches Python verification steps with PYTHONDONTWRITEBYTECODE=1', () => {
  const repo = makeRepo();
  const calls = [];
  const ok = runVerifyCommands(
    repo,
    ['python tests/verify.py', 'python3 -m unittest tests/test_app.py', 'pytest tests/test_app.py'],
    {
      spawnFn: (bin, args, opts) => {
        calls.push({ bin, args, bytecode: opts.env.PYTHONDONTWRITEBYTECODE });
        return { status: 0 };
      },
      env: {},
    },
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.outcomes, ['pass', 'pass', 'pass']);
  assert.deepEqual(calls, [
    { bin: 'python3', args: ['tests/verify.py'], bytecode: '1' },
    { bin: 'python3', args: ['-m', 'unittest', 'tests/test_app.py'], bytecode: '1' },
    { bin: 'python3', args: ['-m', 'pytest', 'tests/test_app.py'], bytecode: '1' },
  ]);

  const badExit = runVerifyCommands(repo, ['python tests/verify.py'], {
    spawnFn: () => ({ status: 3 }),
    env: {},
  });
  assert.equal(badExit.ok, false);
  assert.deepEqual(badExit.outcomes, ['fail']);
  assert.match(badExit.failures[0].why, /exited 3/);

  const missingBin = runVerifyCommands(repo, ['python tests/verify.py'], {
    spawnFn: () => ({ error: Object.assign(new Error('not found'), { code: 'ENOENT' }) }),
    env: {},
  });
  assert.equal(missingBin.ok, false);
  assert.deepEqual(missingBin.outcomes, ['fail']);
  assert.match(missingBin.failures[0].why, /ENOENT/);
});

test('runVerifyCommands executes a real synthetic python tests/verify.py script', (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) {
    t.skip('python3 is not installed in this image');
    return;
  }
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-py-verify-'));
  try {
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'tests/verify.py'),
      'import os, sys\nassert os.environ.get("PYTHONDONTWRITEBYTECODE") == "1"\nsys.exit(0)\n',
    );
    const ok = runVerifyCommands(repo, ['python tests/verify.py']);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.outcomes, ['pass']);
    fs.writeFileSync(path.join(repo, 'tests/verify.py'), 'import sys\nsys.exit(3)\n');
    const fail = runVerifyCommands(repo, ['python tests/verify.py']);
    assert.equal(fail.ok, false);
    assert.deepEqual(fail.outcomes, ['fail']);
    assert.match(fail.failures[0].why, /exited 3/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runVerifyCommands runs each command line in order; npm ci runs only where a lockfile exists', () => {
  const repo = makeRepo();
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    calls.push({ bin, args, cwd: opts.cwd });
    return { status: 0 };
  };
  const logs = [];
  const out = runVerifyCommands(
    repo,
    [
      'the note names the card',
      'cd services/mcp/gdrive && npm ci && npm test',
      'npm ci && npm test',
      'npm test',
    ],
    { spawnFn, env: {}, log: (m) => logs.push(m) },
  );
  assert.equal(out.ok, true);
  assert.deepEqual(out.ran, [
    'cd services/mcp/gdrive && npm ci && npm test',
    'npm ci && npm test',
    'npm test',
  ]);
  // gdrive has a lockfile, so npm ci runs there; the repo root does not, so its npm ci is skipped.
  assert.deepEqual(calls, [
    { bin: 'npm', args: ['ci', '--include=dev'], cwd: path.join(repo, 'services/mcp/gdrive') },
    { bin: 'npm', args: ['test'], cwd: path.join(repo, 'services/mcp/gdrive') },
    { bin: 'npm', args: ['test'], cwd: repo },
    { bin: 'npm', args: ['test'], cwd: repo },
  ]);
  assert.ok(logs.some((m) => /npm ci skipped.*no lockfile/.test(m)));
  assert.equal(hasNpmLockfile(path.join(repo, 'services/mcp/gdrive')), true);
  assert.equal(hasNpmLockfile(repo), false);
});

test('VERIFY commands run with NODE_ENV unset and npm ci installs devDependencies', () => {
  // The runner image sets NODE_ENV=production. With it npm ci leaves devDependencies out
  // (vitest: not found, exit 127 on runner 27a53409) and a test framework runs in production mode.
  const repo = makeRepo();
  const calls = [];
  const env = { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/tmp' };
  const out = runVerifyCommands(repo, ['cd services/mcp/gdrive && npm ci && npm test'], {
    spawnFn: (bin, args, opts) => {
      calls.push({ bin, args, env: opts.env });
      return { status: 0 };
    },
    env,
  });

  assert.equal(out.ok, true);
  const childEnv = { PATH: '/usr/bin', HOME: '/tmp' };
  assert.deepEqual(calls, [
    { bin: 'npm', args: ['ci', '--include=dev'], env: childEnv },
    { bin: 'npm', args: ['test'], env: childEnv },
  ]);
  // The caller's environment is left as it was.
  assert.deepEqual(env, { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/tmp' });
  assert.deepEqual(verifyCommandEnv(undefined), {});
});

test('a failed verify: a non-zero exit, a command that cannot be run, or a command line the runner cannot run', () => {
  const repo = makeRepo();
  const zero = () => ({ status: 0 });

  const exit = runVerifyCommands(repo, ['cd services/mcp/gdrive && npm ci && npm test'], {
    spawnFn: () => ({ status: 1 }),
    env: {},
  });
  assert.equal(exit.ok, false);
  assert.deepEqual(exit.ran, []);
  assert.match(exit.failures[0].why, /npm ci exited 1/);
  assert.equal(exit.failures[0].line, 'cd services/mcp/gdrive && npm ci && npm test');

  const missing = runVerifyCommands(repo, ['npm test'], {
    spawnFn: () => ({
      status: 0,
      error: Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }),
    }),
    env: {},
  });
  assert.equal(missing.ok, false);
  assert.match(missing.failures[0].why, /npm test could not be run \(ENOENT\)/);

  const refused = runVerifyCommands(repo, ['npm publish'], { spawnFn: zero, env: {} });
  assert.equal(refused.ok, false);
  assert.equal(refused.ran.length, 0);
  assert.match(refused.failures[0].why, /not one the runner runs/);

  // A failure stops the later lines: nothing after the failing command runs.
  const calls = [];
  const stopped = runVerifyCommands(repo, ['npm test', 'cd services/mcp/gdrive && npm test'], {
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    spawnFn: (bin, args, opts) => {
      calls.push(opts.cwd);
      return { status: 2 };
    },
    env: {},
  });
  assert.equal(stopped.ok, false);
  assert.equal(calls.length, 1);
});

test('a spawned command that times out is a command that could not be run', () => {
  const repo = makeRepo();
  const out = runVerifyCommands(repo, ['npm test'], {
    spawnFn: () => ({
      status: null,
      signal: 'SIGKILL',
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    }),
    env: {},
  });
  assert.equal(out.ok, false);
  assert.match(out.failures[0].why, /could not be run/);
  assert.equal(VERIFY_COMMAND_TIMEOUT_MS, 600_000);
});

test('the runner runs the VERIFY gate inside the llm task, before any commit, push, or pull request', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), 'utf8');
  const llmTaskAt = src.indexOf('async function runLlmTask');
  const mainAt = src.indexOf('async function main');
  assert.ok(llmTaskAt !== -1 && mainAt > llmTaskAt, 'runLlmTask exists ahead of main');
  const task = src.slice(llmTaskAt, mainAt);
  const coderAt = task.indexOf('runCoderWatched(');
  const verifyAt = task.indexOf('runVerifyCommands(');
  const failAt = task.indexOf('verify failed');
  const returnAt = task.lastIndexOf('return {');
  assert.ok(coderAt !== -1 && verifyAt > coderAt, 'the verify gate runs after the coder exits');
  assert.ok(
    failAt > verifyAt && returnAt > failAt,
    'a failed verify throws inside runLlmTask, before it returns',
  );
  assert.match(task, /no commit, no push, no pull request/);
  assert.equal(task.includes('commitAndPush('), false, 'runLlmTask does not commit');
  assert.equal(task.includes('openPullRequest('), false, 'runLlmTask does not open a pull request');
  const mainSrc = src.slice(mainAt);
  const callAt = mainSrc.indexOf('await runLlmTask(');
  const commitAt = mainSrc.indexOf('commitAndPush(');
  const prAt = mainSrc.indexOf('openPullRequest(');
  assert.ok(
    callAt !== -1 && commitAt > callAt && prAt > commitAt,
    'main commits and opens a pull request only after runLlmTask returns',
  );
  const checkpoint = src.slice(src.indexOf('async function checkpointWork'), llmTaskAt);
  assert.match(checkpoint, /if \(!pr && verifyCommandsPending\(c\)\)/);
  assert.ok(
    checkpoint.indexOf('verifyCommandsPending(c)') < checkpoint.indexOf('openPullRequest('),
    'a checkpoint does not open a pull request while a command VERIFY line is still pending',
  );
});

test('the runner formats changed files after settleWorktree and before the first VERIFY command', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), 'utf8');
  const llmTaskAt = src.indexOf('async function runLlmTask');
  const mainAt = src.indexOf('async function main');
  assert.ok(llmTaskAt !== -1 && mainAt > llmTaskAt, 'runLlmTask exists ahead of main');
  const task = src.slice(llmTaskAt, mainAt);
  const settleAt = task.indexOf('settleWorktree(');
  const finishAt = task.indexOf("if (finish.action === 'fail')");
  const planAt = task.indexOf('biomePlan(');
  const biomeAt = task.indexOf('runBiome(');
  const verifyAt = task.indexOf('runVerifyCommands(');
  assert.ok(settleAt !== -1 && finishAt > settleAt, 'the finish check follows settleWorktree');
  assert.ok(planAt > finishAt && biomeAt > planAt, 'format runs after the finish check');
  assert.ok(verifyAt > biomeAt, 'biome runs before the first VERIFY command');
});

test('runVerifyCommands returns per-line outcomes in order for prose, pass, fail, refused, and remaining lines', () => {
  const repo = makeRepo();
  const okSpawn = () => ({ status: 0 });

  // Empty and non-array inputs return empty outcomes.
  assert.deepEqual(runVerifyCommands(repo, [], { spawnFn: okSpawn, env: {} }).outcomes, []);
  assert.deepEqual(runVerifyCommands(repo, null, { spawnFn: okSpawn, env: {} }).outcomes, []);
  assert.deepEqual(runVerifyCommands(repo, undefined, { spawnFn: okSpawn, env: {} }).outcomes, []);

  // Mixed prose and passing commands.
  const passed = runVerifyCommands(
    repo,
    [
      'the note names the card',
      'cd services/mcp/gdrive && npm ci && npm test',
      'manifest validates',
      'npm test',
    ],
    { spawnFn: okSpawn, env: {} },
  );
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.ran, ['cd services/mcp/gdrive && npm ci && npm test', 'npm test']);
  assert.deepEqual(passed.failures, []);
  assert.deepEqual(passed.outcomes, ['not-run', 'pass', 'not-run', 'pass']);

  // Failure on a later command marks earlier commands pass, prose not-run, failing line fail, and remaining not-run.
  let call = 0;
  const failed = runVerifyCommands(
    repo,
    [
      'prose before',
      'npm test',
      'cd services/mcp/gdrive && npm test',
      'prose after',
      'npm ci && npm test',
    ],
    {
      spawnFn: () => {
        call += 1;
        return { status: call === 1 ? 0 : 1 };
      },
      env: {},
    },
  );
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.ran, ['npm test']);
  assert.equal(failed.failures.length, 1);
  assert.deepEqual(failed.outcomes, ['not-run', 'pass', 'fail', 'not-run', 'not-run']);

  // Refused command marks that line fail and every remaining line not-run.
  const refused = runVerifyCommands(
    repo,
    ['npm test', 'prose middle', 'npm publish', 'cd services/mcp/gdrive && npm test'],
    { spawnFn: okSpawn, env: {} },
  );
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.ran, ['npm test']);
  assert.deepEqual(refused.outcomes, ['pass', 'not-run', 'fail', 'not-run']);

  // Spawn error / timeout marks that line fail and remaining lines not-run.
  const errored = runVerifyCommands(repo, ['prose', 'npm test', 'npm ci && npm test'], {
    spawnFn: () => ({
      status: null,
      error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    }),
    env: {},
  });
  assert.equal(errored.ok, false);
  assert.deepEqual(errored.ran, []);
  assert.deepEqual(errored.outcomes, ['not-run', 'fail', 'not-run']);
});

test('runner.mjs wires buildVerifyEvidence onto every coding task result post, including VERIFY failure', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), 'utf8');
  assert.match(
    src,
    /import\s*\{[^}]*\bbuildVerifyEvidence\b[^}]*\}\s*from\s*'\.\/verify-evidence\.mjs'/,
  );

  const llmTaskAt = src.indexOf('async function runLlmTask');
  const mainAt = src.indexOf('async function main');
  const task = src.slice(llmTaskAt, mainAt);
  assert.match(task, /verifyOutcomes/);
  assert.match(task, /verify\.outcomes/);

  const mainSrc = src.slice(mainAt);
  const catchAt = mainSrc.indexOf('} catch (err)');
  const llmBlock = mainSrc.slice(
    mainSrc.indexOf("if (c.task.kind === 'llm')"),
    mainSrc.indexOf('} else {', mainSrc.indexOf("if (c.task.kind === 'llm')")),
  );
  // All three coding postResult calls in main() (preview push, partial PR, full PR) carry verify.
  const llmPostMatches = llmBlock.match(/await postResult\(/g) || [];
  assert.equal(llmPostMatches.length, 3, 'three coding postResult calls in llm branch');
  const llmVerifyMatches = llmBlock.match(/verify:\s*codingVerifyEvidence\(/g) || [];
  assert.equal(
    llmVerifyMatches.length,
    3,
    'every coding postResult call in llm branch attaches verify evidence',
  );

  // Catch block attaches verify evidence for llm tasks (including VERIFY failures).
  const catchSrc = mainSrc.slice(catchAt);
  assert.match(catchSrc, /c\?\.task\?\.kind === 'llm'/);
  assert.match(catchSrc, /err\?\.verifyOutcomes/);
  assert.match(catchSrc, /codingVerifyEvidence\(/);
});
