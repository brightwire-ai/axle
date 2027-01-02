// Git credentials stay off argv. A fake git records argv and env for a proxy
// fetch and for a runner push.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startCoderGitProxy } from '../src/coder-git.mjs';
import { authHeader } from '../src/lib.mjs';

const runnerPath = fileURLToPath(new URL('../src/runner.mjs', import.meta.url));
const BRANCH = 'card/credential-env';
const TOKEN = `ghs_testtoken${'T'.repeat(12)}`;
const HEADER = authHeader(TOKEN);
const B64 = HEADER.slice(HEADER.indexOf('basic ') + 'basic '.length);
const JOB_ID = 'abcdef123456';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeGit(file, recordPath, { originUrl, cloneMode = false } = {}) {
  const body = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const record = ${JSON.stringify(recordPath)};
const args = process.argv.slice(2);
const env = { GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT ?? '' };
const n = Number(process.env.GIT_CONFIG_COUNT || 0);
for (let i = 0; i < Math.max(n, 2); i += 1) {
  env['GIT_CONFIG_KEY_' + i] = process.env['GIT_CONFIG_KEY_' + i] ?? '';
  env['GIT_CONFIG_VALUE_' + i] = process.env['GIT_CONFIG_VALUE_' + i] ?? '';
}
fs.appendFileSync(record, JSON.stringify({ argv: args, env }) + '\\n');
const originUrl = ${JSON.stringify(originUrl || '')};
const cloneMode = ${cloneMode ? 'true' : 'false'};
let i = 0;
while (i < args.length && (args[i] === '-c' || args[i] === '-C')) i += 2;
const cmd = args[i];
const rest = args.slice(i + 1);
if (cmd === 'remote' && rest[0] === 'get-url') {
  process.stdout.write(originUrl + '\\n');
  process.exit(0);
}
if (!cloneMode) process.exit(0);
if (cmd === 'clone') {
  const dest = args[args.length - 1];
  fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'README'), 'base\\n');
  process.exit(0);
}
if (cmd === 'ls-remote') process.exit(0);
if (cmd === 'rev-parse' && rest[0] === 'HEAD') {
  process.stdout.write('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n');
  process.exit(0);
}
if (cmd === 'rev-parse' && rest[0] === '--is-shallow-repository') {
  process.stdout.write('false\\n');
  process.exit(0);
}
if (cmd === 'diff' && rest.includes('--cached') && rest.includes('--quiet')) {
  process.exit(1);
}
if (cmd === 'log') {
  process.stdout.write('commit\\n');
  process.exit(0);
}
process.exit(0);
`;
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function readRecords(recordPath) {
  if (!fs.existsSync(recordPath)) return [];
  return fs
    .readFileSync(recordPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function argvHasCredential(argv) {
  return argv.some(
    (part) =>
      String(part).includes('extraheader') ||
      String(part).includes(TOKEN) ||
      String(part).includes(B64) ||
      String(part).includes(HEADER),
  );
}

function envHasHeader(env) {
  const count = Number(env.GIT_CONFIG_COUNT || 0);
  for (let i = 0; i < Math.max(count, 2); i += 1) {
    if (
      env[`GIT_CONFIG_KEY_${i}`] === 'http.https://github.com/.extraheader' &&
      env[`GIT_CONFIG_VALUE_${i}`] === HEADER
    ) {
      return true;
    }
  }
  return false;
}

function envHasCredential(env) {
  if (envHasHeader(env)) return true;
  return Object.values(env).some(
    (value) =>
      String(value).includes('extraheader') ||
      String(value).includes(TOKEN) ||
      String(value).includes(B64) ||
      String(value).includes(HEADER),
  );
}

test('proxy fetch keeps the credential off argv and on the child env', async () => {
  const root = tmpDir('axle-git-cred-proxy-');
  const record = path.join(root, 'record');
  const fake = path.join(root, 'git-fake');
  const originUrl = 'https://github.com/example-org/example-repo.git';
  writeFakeGit(fake, record, { originUrl });
  const proxy = await startCoderGitProxy({
    repoDir: root,
    repo: 'example-org/example-repo',
    token: TOKEN,
    gitBin: fake,
  });
  try {
    const client = path.join(proxy.binDir, 'git');
    const fetched = spawnSync(client, ['fetch', 'origin', BRANCH], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: '/usr/bin:/bin', AXLE_CODER_GIT_SOCK: proxy.socketPath, HOME: root },
    });
    assert.equal(fetched.status, 0, fetched.stderr);
    const calls = readRecords(record);
    assert.ok(calls.length >= 2, 'proxy runs remote get-url and fetch');
    for (const call of calls) {
      assert.equal(argvHasCredential(call.argv), false, JSON.stringify(call.argv));
    }
    const remote = calls.find((c) => c.argv.includes('remote'));
    const fetch = calls.find((c) => c.argv.includes('fetch'));
    assert.ok(remote, 'unauthenticated origin check ran');
    assert.ok(fetch, 'authenticated fetch ran');
    assert.equal(envHasCredential(remote.env), false, JSON.stringify(remote.env));
    assert.equal(envHasHeader(fetch.env), true, JSON.stringify(fetch.env));
  } finally {
    await proxy.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runner push keeps the credential off argv and on the child env', async () => {
  const root = tmpDir('axle-git-cred-runner-');
  const binDir = path.join(root, 'bin');
  const work = path.join(root, 'work');
  const record = path.join(root, 'record');
  fs.mkdirSync(binDir);
  fs.mkdirSync(work);
  writeFakeGit(path.join(binDir, 'git'), record, { cloneMode: true });

  const claim = {
    id: JOB_ID,
    repo: 'example-org/example-repo',
    base: 'main',
    branch: 'site-preview/example',
    title: 'preview',
    body: 'preview',
    commitMessage: 'preview change',
    pullRequest: false,
    author: { name: 'Example Author', email: 'author@example.com' },
    github: { token: TOKEN, expiresAt: '2099-01-01T00:00:00Z' },
    task: { kind: 'edit', ops: [{ op: 'write', path: 'note.txt', content: 'changed\n' }] },
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST' && req.url.endsWith('/claim')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(claim));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const child = spawn(process.execPath, [runnerPath], {
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: root,
      RUNNER_JOB_ID: JOB_ID,
      AXLE_CONTROL_API_URL: `http://127.0.0.1:${port}`,
      RUNNER_BOOTSTRAP_TOKEN: 'bootstrap-test-token',
      RUNNER_WORK_DIR: work,
      RUNNER_HEARTBEAT_INTERVAL_MS: '0',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c.toString('utf8');
  });
  child.stderr.on('data', (c) => {
    stderr += c.toString('utf8');
  });
  const status = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(null);
    }, 20_000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  server.close();
  try {
    assert.equal(status, 0, `runner exit ${status}\n${stdout}\n${stderr}`);
    const calls = readRecords(record);
    assert.ok(
      calls.some((c) => c.argv.includes('push')),
      `runner push ran\n${stdout}\n${stderr}\n${JSON.stringify(calls)}`,
    );
    for (const call of calls) {
      assert.equal(argvHasCredential(call.argv), false, JSON.stringify(call.argv));
    }
    const authed = calls.filter(
      (c) => c.argv.includes('clone') || c.argv.includes('push') || c.argv.includes('ls-remote'),
    );
    assert.ok(authed.length >= 2, 'clone and push ran');
    for (const call of authed) {
      assert.equal(envHasHeader(call.env), true, JSON.stringify(call));
    }
    const unauth = calls.filter((c) => c.argv.includes('config') || c.argv.includes('checkout'));
    assert.ok(unauth.length > 0, 'unauthenticated git ran');
    for (const call of unauth) {
      assert.equal(envHasCredential(call.env), false, JSON.stringify(call));
    }
    assert.equal(stdout.includes(TOKEN), false);
    assert.equal(stderr.includes(TOKEN), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('existing GIT_CONFIG entries are kept when a credential is added', async () => {
  const root = tmpDir('axle-git-cred-index-');
  const record = path.join(root, 'record');
  const fake = path.join(root, 'git-fake');
  writeFakeGit(fake, record, { originUrl: 'https://github.com/example-org/example-repo.git' });
  const previous = {
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'safe.directory';
  process.env.GIT_CONFIG_VALUE_0 = '*';
  const proxy = await startCoderGitProxy({
    repoDir: root,
    repo: 'example-org/example-repo',
    token: TOKEN,
    gitBin: fake,
  });
  try {
    const client = path.join(proxy.binDir, 'git');
    const fetched = spawnSync(client, ['fetch', 'origin', BRANCH], {
      encoding: 'utf8',
      timeout: 15_000,
      env: { PATH: '/usr/bin:/bin', AXLE_CODER_GIT_SOCK: proxy.socketPath, HOME: root },
    });
    assert.equal(fetched.status, 0, fetched.stderr);
    const fetch = readRecords(record).find((c) => c.argv.includes('fetch'));
    assert.ok(fetch, 'authenticated fetch ran');
    assert.equal(fetch.env.GIT_CONFIG_COUNT, '2', JSON.stringify(fetch.env));
    assert.equal(fetch.env.GIT_CONFIG_KEY_0, 'safe.directory');
    assert.equal(fetch.env.GIT_CONFIG_VALUE_0, '*');
    assert.equal(fetch.env.GIT_CONFIG_KEY_1, 'http.https://github.com/.extraheader');
    assert.equal(fetch.env.GIT_CONFIG_VALUE_1, HEADER);
    assert.equal(argvHasCredential(fetch.argv), false, JSON.stringify(fetch.argv));
  } finally {
    await proxy.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git reads the extraheader from GIT_CONFIG environment variables', () => {
  const r = spawnSync('git', ['config', '--get-all', 'http.https://github.com/.extraheader'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: HEADER,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), HEADER);
});

test('checkpoint push still goes through commitAndPush while the coder can run', () => {
  const src = fs.readFileSync(new URL('../src/runner.mjs', import.meta.url), 'utf8');
  const checkpoint = src.slice(
    src.indexOf('async function checkpointWork'),
    src.indexOf('async function runLlmTask'),
  );
  assert.match(checkpoint, /commitAndPush\(c,/);
  const commit = src.slice(
    src.indexOf('async function commitAndPush'),
    src.indexOf('async function fetchBlobs'),
  );
  assert.match(commit, /pushBranchRecoveringRemoteMove/);
  assert.match(commit, /auth: token/);
});

test('coder deny wrappers still refuse commit, push, and gh', async () => {
  const { classifyCoderBash } = await import('../src/coder-policy.mjs');
  const policy = { repo: 'example-org/example-repo', branch: BRANCH, tests: [] };
  assert.equal(classifyCoderBash('git commit -m x', policy).decision, 'deny');
  assert.equal(classifyCoderBash(`git push origin ${BRANCH}`, policy).decision, 'deny');
  assert.equal(classifyCoderBash('gh pr create', policy).decision, 'deny');
});
