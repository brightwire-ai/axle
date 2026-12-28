// Git proxy process. The runner starts this as its own child so the proxy keeps
// serving while runCoder is blocked in spawnSync. The coder never talks to this
// process except through the unix socket, and the GitHub token arrives on stdin
// (not argv, not the environment).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { classifyGitArgs } from './coder-policy.mjs';
import { authHeader, redact } from './lib.mjs';

function gitEnv() {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL || '/dev/null',
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.AXLE_CODER_GIT_SOCK;
  return env;
}

function runGit(gitBin, repoDir, args, { token } = {}) {
  const full = token
    ? ['-c', `http.https://github.com/.extraheader=${authHeader(token)}`, ...args]
    : args;
  const r = spawnSync(gitBin, full, {
    cwd: repoDir,
    env: gitEnv(),
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    timeout: 10 * 60_000,
  });
  return {
    status: r.status == null ? 1 : r.status,
    stdout: r.stdout || '',
    stderr: redact(`${r.stderr || ''}${r.error ? r.error.message : ''}`),
  };
}

let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
  process.stderr.write('git proxy: missing config\n');
  process.exit(1);
}

const { repoDir, repo, token, gitBin, socketPath } = cfg;
const origins = Array.isArray(cfg.origins) ? cfg.origins : [];
if (!repoDir || !repo || !token || !gitBin || !socketPath) {
  process.stderr.write('git proxy: incomplete config\n');
  process.exit(1);
}

const allowed = new Set(origins);
const server = net.createServer((socket) => {
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    if (!buf.includes('\n')) return;
    const line = buf.slice(0, buf.indexOf('\n'));
    buf = buf.slice(buf.indexOf('\n') + 1);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      msg = null;
    }
    const argv = Array.isArray(msg?.argv) ? msg.argv.map(String) : null;
    const reply = (body) => {
      try {
        socket.end(`${JSON.stringify(body)}\n`);
      } catch {
        /* client gone */
      }
    };
    if (!argv) return reply({ status: 1, stdout: '', stderr: 'git proxy: bad request\n' });
    const decision = classifyGitArgs(argv);
    if (decision.decision === 'deny')
      return reply({ status: 1, stdout: '', stderr: `${decision.reason}\n` });
    if (decision.auth) {
      const live = runGit(gitBin, repoDir, ['remote', 'get-url', 'origin']);
      const url = (live.stdout || '').trim();
      if (live.status !== 0 || !allowed.has(url)) {
        return reply({
          status: 1,
          stdout: '',
          stderr: `git fetch refused: origin is ${url || 'unreadable'}, not ${repo}\n`,
        });
      }
      return reply(runGit(gitBin, repoDir, argv, { token }));
    }
    return reply(runGit(gitBin, repoDir, argv));
  });
});

server.on('error', (err) => {
  process.stderr.write(`git proxy: ${redact(err.message)}\n`);
  process.exit(1);
});
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o600);
  process.stdout.write('ready\n');
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
