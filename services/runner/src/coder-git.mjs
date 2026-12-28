// Git proxy for the coder process. The coder's `git` is a client that has no
// token. The server (coder-git-server.mjs) runs as its own process: runCoder
// blocks this process in spawnSync, and an in-process server would never see
// the coder's fetch. The server allows a fetch of origin only when origin is
// still this claim's repository, and only then adds the GitHub extraheader.
// Push, commit, remote changes, and fetches of any other remote are refused
// here even if the coder reaches git without the Claude hook.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectedOrigins } from './coder-policy.mjs';

const clientPath = fileURLToPath(new URL('./coder-git-client.mjs', import.meta.url));
const serverPath = fileURLToPath(new URL('./coder-git-server.mjs', import.meta.url));

/**
 * Listen on a private unix socket and install a `git` wrapper directory.
 * `origins` defaults to the https URL of `repo`. Tests that fetch a local
 * remote pass the remote's URL; production does not.
 * The token is written to the proxy process's stdin, never to its argv.
 */
export function startCoderGitProxy({
  repoDir,
  repo,
  token,
  gitBin = '/usr/bin/git',
  origins = expectedOrigins(repo),
} = {}) {
  if (!repoDir || !repo || !token)
    throw new Error('startCoderGitProxy: repoDir, repo, and token are required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-coder-git-'));
  fs.chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'git.sock');
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, 'git'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(clientPath)} "$@"\n`,
    { mode: 0o755 },
  );
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
  });
  child.stdin.end(JSON.stringify({ repoDir, repo, token, gitBin, origins, socketPath }));
  return new Promise((resolve, reject) => {
    let settled = false;
    let out = '';
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      fs.rmSync(dir, { recursive: true, force: true });
      reject(err);
    };
    const timer = setTimeout(
      () => fail(new Error(`git proxy did not start${stderr ? `: ${stderr.trim()}` : ''}`)),
      5000,
    );
    child.once('error', fail);
    child.once('exit', (code, signal) => {
      if (!settled)
        fail(
          new Error(
            `git proxy exited ${signal || code} before it was ready${stderr ? `: ${stderr.trim()}` : ''}`,
          ),
        );
    });
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      if (settled || !out.includes('ready\n')) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        socketPath,
        binDir,
        close: () =>
          new Promise((done) => {
            const finish = () => {
              fs.rmSync(dir, { recursive: true, force: true });
              done();
            };
            if (child.exitCode != null || child.signalCode != null) return finish();
            child.once('exit', finish);
            try {
              child.kill();
            } catch {
              finish();
            }
            setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                /* already gone */
              }
            }, 2000).unref();
          }),
      });
    });
  });
}
