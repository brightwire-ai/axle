// Spoke seat policy through the production JSON5 parser and the platform glob
// engine. This file lives outside services/sidecar/test because the sidecar
// image test mounts only that service. OpenClaw's tool-policy module is not
// vendored here. The overlay is the file OpenClaw loads, and `*` is the same
// dialect services/control-api uses for path globs. Tool names use `__`, so
// `*` does not have to cross `/`. sessions_spawn keeps the overlap: a tool is
// allowed only when both the requester and the child allow it. A deny on
// either side removes it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { matchesAny } from '../services/control-api/src/globs.js';
import { parseJson5 } from '../services/sidecar/src/json5.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const agentsPath = join(root, 'packs/spoke-base/defaults/agents.local.json5');
const SEATS = ['main', 'engineering', 'reviewer'];
const BACKPLANE = ['engineering', 'reviewer'];
const DELETE = ['github/github_delete_comment', 'github/github_delete_future_tool'];
const LIFECYCLE = [
  'github/github_close_issue',
  'github/github_close_pull',
  'github/github_pull_merge',
];
const READ = ['github/github_list_repos', 'github/github_get_pull_diff'];

function toOpenClawToolName(token) {
  const name = String(token || '');
  return name.includes('/') ? name.replaceAll('/', '__') : name;
}

function seatToolAllowed(tools, name) {
  const called = toOpenClawToolName(name);
  const allow = tools.allow.map(toOpenClawToolName);
  const deny = (Array.isArray(tools.deny) ? tools.deny : []).map(toOpenClawToolName);
  return matchesAny(called, allow) && !matchesAny(called, deny);
}

function seats() {
  const doc = parseJson5(readFileSync(agentsPath, 'utf8'));
  assert.equal(typeof doc.entries, 'object');
  const out = {};
  for (const id of SEATS) {
    assert.equal(typeof doc.entries[id]?.tools, 'object', id);
    out[id] = doc.entries[id].tools;
  }
  return out;
}

test('engineering and reviewer deny delete and allow close and merge, including a spawn from main', () => {
  const policy = seats();
  for (const seat of SEATS) {
    for (const tool of [...READ, ...LIFECYCLE]) {
      assert.equal(seatToolAllowed(policy[seat], tool), true, `${seat} ${tool}`);
      if (seat !== 'main') {
        const spawned = seatToolAllowed(policy.main, tool) && seatToolAllowed(policy[seat], tool);
        assert.equal(spawned, true, `spawn ${seat} ${tool}`);
      }
    }
  }
  for (const seat of BACKPLANE) {
    for (const tool of DELETE) {
      assert.equal(seatToolAllowed(policy[seat], tool), false, `${seat} ${tool}`);
      assert.equal(seatToolAllowed(policy.main, tool), true, `main ${tool}`);
      const spawned = seatToolAllowed(policy.main, tool) && seatToolAllowed(policy[seat], tool);
      assert.equal(spawned, false, `spawn ${seat} ${tool}`);
    }
  }
});

test('a deny pattern wins over github__* and a malformed overlay does not parse', () => {
  const allow = { allow: ['github__*'], deny: [] };
  const denied = { allow: ['github__*'], deny: ['*__github_delete_*'] };
  assert.equal(seatToolAllowed(allow, 'github__github_delete_comment'), true);
  assert.equal(seatToolAllowed(denied, 'github/github_delete_future_tool'), false);
  const spawned =
    seatToolAllowed(allow, 'github__github_close_issue') &&
    seatToolAllowed(denied, 'github__github_close_issue');
  assert.equal(spawned, true);
  assert.throws(() => parseJson5('{ entries: { main: {'));
});
