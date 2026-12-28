#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
// `git` on the coder's PATH. Forwards argv to the runner's git proxy and never
// sees the GitHub token. Without AXLE_CODER_GIT_SOCK, runs /usr/bin/git as-is.
import net from 'node:net';

const sock = process.env.AXLE_CODER_GIT_SOCK;
const args = process.argv.slice(2);
if (!sock) {
  const r = spawnSync('/usr/bin/git', args, { stdio: 'inherit' });
  process.exit(r.status == null ? 1 : r.status);
}

const client = net.createConnection(sock);
let buf = '';
client.on('error', (err) => {
  process.stderr.write(`git proxy: ${err.message}\n`);
  process.exit(1);
});
client.on('data', (chunk) => {
  buf += chunk.toString('utf8');
});
client.on('connect', () => {
  client.end(`${JSON.stringify({ argv: args })}\n`);
});
client.on('end', () => {
  const line = buf.split('\n').find((l) => l.trim().startsWith('{')) || '';
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stderr.write('git proxy: empty response\n');
    process.exit(1);
  }
  if (msg.stdout) process.stdout.write(msg.stdout);
  if (msg.stderr) process.stderr.write(msg.stderr);
  process.exit(Number.isInteger(msg.status) ? msg.status : 1);
});
