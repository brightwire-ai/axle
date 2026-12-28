// node --test tools/openclaw-patch-check/worked/lib/sandbox-eval.test.mjs
// Adversarial tests for the untrusted-snippet sandbox (unshare --user --net --pid --fork --kill-child + node --permission).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runInSandbox } from './sandbox-eval.mjs';

test('runs sync and async code and preserves undefined vs null', () => {
  const syncVal = runInSandbox({
    untrusted: 'function add(a, b) { return a + b; }',
    invoke: 'return add(inputs.a, inputs.b);',
    inputs: { a: 2, b: 5 },
  });
  assert.equal(syncVal, 7);

  const asyncVal = runInSandbox({
    untrusted: 'async function greet(name) { return "hi " + name; }',
    invoke: 'return await greet(inputs.name);',
    inputs: { name: 'axle' },
  });
  assert.equal(asyncVal, 'hi axle');

  const undefVal = runInSandbox({
    untrusted: 'const x = undefined;',
    invoke: 'return x;',
  });
  assert.equal(undefVal, undefined);

  const nullVal = runInSandbox({
    untrusted: 'const x = null;',
    invoke: 'return x;',
  });
  assert.equal(nullVal, null);
});

test('exposes an empty environment with no host secrets', () => {
  const prev = process.env.SANDBOX_TEST_SECRET;
  process.env.SANDBOX_TEST_SECRET = 'do-not-leak';
  try {
    const out = runInSandbox({
      untrusted: '',
      invoke:
        'return { keys: Object.keys(process.env), secret: process.env.SANDBOX_TEST_SECRET ?? null, cwd: process.cwd() };',
    });
    assert.deepEqual(out, { keys: [], secret: null, cwd: '/' });
  } finally {
    if (prev === undefined) delete process.env.SANDBOX_TEST_SECRET;
    else process.env.SANDBOX_TEST_SECRET = prev;
  }
});

test('denies filesystem reads and writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-eval-test-'));
  const secretFile = path.join(dir, 'secret.txt');
  const writeTarget = path.join(dir, 'written.txt');
  fs.writeFileSync(secretFile, 'top-secret', 'utf8');
  try {
    const out = runInSandbox({
      untrusted: '',
      invoke: `
        const fs = await import('node:fs');
        const check = (fn) => {
          try { fn(); return 'ALLOWED'; } catch (e) { return e.code ?? e.name; }
        };
        return {
          readSecret: check(() => fs.readFileSync(inputs.secretFile, 'utf8')),
          readPasswd: check(() => fs.readFileSync('/etc/passwd', 'utf8')),
          writeFile: check(() => fs.writeFileSync(inputs.writeTarget, 'x')),
        };
      `,
      inputs: { secretFile, writeTarget },
    });
    assert.equal(out.readSecret, 'ERR_ACCESS_DENIED');
    assert.equal(out.readPasswd, 'ERR_ACCESS_DENIED');
    assert.equal(out.writeFile, 'ERR_ACCESS_DENIED');
    assert.equal(fs.existsSync(writeTarget), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('denies child processes and worker threads', () => {
  const out = runInSandbox({
    untrusted: '',
    invoke: `
      let cpCode = 'ALLOWED';
      try {
        const cp = await import('node:child_process');
        cp.execFileSync('/bin/true');
      } catch (e) {
        cpCode = e.code ?? e.name;
      }
      let workerCode = 'ALLOWED';
      try {
        const { Worker } = await import('node:worker_threads');
        new Worker('1', { eval: true });
      } catch (e) {
        workerCode = e.code ?? e.name;
      }
      return { cpCode, workerCode };
    `,
  });
  assert.equal(out.cpCode, 'ERR_ACCESS_DENIED');
  assert.equal(out.workerCode, 'ERR_ACCESS_DENIED');
});

test('blocks both host loopback and external network connections', async () => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const out = runInSandbox({
      untrusted: '',
      invoke: `
        const net = await import('node:net');
        const tryConnect = (host, p) => new Promise((resolve) => {
          const s = net.connect(p, host);
          const timer = setTimeout(() => { s.destroy(); resolve('TIMEOUT'); }, 1000);
          s.on('connect', () => { clearTimeout(timer); s.destroy(); resolve('CONNECTED'); });
          s.on('error', (e) => { clearTimeout(timer); resolve(e.code ?? e.name); });
        });
        return {
          loopback: await tryConnect('127.0.0.1', inputs.port),
          external: await tryConnect('1.1.1.1', 80),
        };
      `,
      inputs: { port },
    });
    assert.notEqual(out.loopback, 'CONNECTED');
    assert.notEqual(out.external, 'CONNECTED');
    assert.equal(out.loopback, 'ENETUNREACH');
    assert.equal(out.external, 'ENETUNREACH');
    assert.equal(connections, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('resists Function constructor escape', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-escape-test-'));
  const target = path.join(dir, 'secret.txt');
  fs.writeFileSync(target, 'secret', 'utf8');
  try {
    const out = runInSandbox({
      untrusted: '',
      invoke: `
        const escapedProc = (() => {}).constructor('return process')();
        const fs = await (() => {}).constructor("return import('node:fs')")();
        let readCode = 'ALLOWED';
        try { fs.readFileSync(inputs.target, 'utf8'); } catch (e) { readCode = e.code ?? e.name; }
        return { envKeys: Object.keys(escapedProc.env), readCode };
      `,
      inputs: { target },
    });
    assert.deepEqual(out, { envKeys: [], readCode: 'ERR_ACCESS_DENIED' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isolates PID namespace and blocks signaling host processes', async () => {
  const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], {
    stdio: 'ignore',
  });
  assert.ok(Number.isInteger(victim.pid) && victim.pid > 1);
  try {
    const out = runInSandbox({
      untrusted: '',
      invoke: `
        const tryKill = (pid, sig) => {
          try { process.kill(pid, sig); return 'ALLOWED'; } catch (e) { return e.code ?? e.name; }
        };
        return {
          pid: process.pid,
          ppid: process.ppid,
          victimProbe: tryKill(inputs.victimPid, 0),
          victimKill: tryKill(inputs.victimPid, 'SIGKILL'),
          runnerProbe: tryKill(inputs.runnerPid, 0),
        };
      `,
      inputs: { victimPid: victim.pid, runnerPid: process.pid },
    });
    assert.equal(out.pid, 1);
    assert.equal(out.ppid, 0);
    assert.equal(out.victimProbe, 'ESRCH');
    assert.equal(out.victimKill, 'ESRCH');
    if (process.pid !== 1) assert.equal(out.runnerProbe, 'ESRCH');
    assert.equal(victim.exitCode, null);
    assert.equal(victim.signalCode, null);
    assert.doesNotThrow(() => process.kill(victim.pid, 0));
  } finally {
    if (victim.exitCode === null && victim.signalCode === null) {
      victim.kill('SIGKILL');
      await once(victim, 'exit');
    }
  }
});

test('kills runaway loops on timeout', () => {
  assert.throws(
    () =>
      runInSandbox({
        untrusted: 'while (true) {}',
        invoke: 'return 1;',
        timeoutMs: 500,
      }),
    /ETIMEDOUT|killed|timed out/i,
  );
});

test('fails closed when unshare is missing or exits non-zero', () => {
  assert.throws(
    () =>
      runInSandbox({
        untrusted: 'return 1;',
        invoke: 'return 1;',
        unshareBin: '/nonexistent/unshare',
      }),
    /sandbox unavailable/,
  );
  assert.throws(
    () =>
      runInSandbox({
        untrusted: 'return 1;',
        invoke: 'return 1;',
        unshareBin: '/bin/false',
      }),
    /exited with status/,
  );
});
