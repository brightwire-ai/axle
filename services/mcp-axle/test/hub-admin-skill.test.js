// The published client permission list in the hub-admin repo-edits skill matches the catalog.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hubReposCatalog } from '../../control-api/src/hub-repos-contract.js';
import { hubRunnersCatalog } from '../../control-api/src/hub-runners-contract.js';
import { operatorContract } from '../../control-api/src/operator-contract.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const skill = readFileSync(join(root, 'docs/skills/hub-admin/repo-edits/SKILL.md'), 'utf8');
const index = readFileSync(join(root, 'docs/skills/hub-admin/README.md'), 'utf8');
const human = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'casey@example.test' };

function publishedIds(text) {
  const block = text.split('## Published client permission list')[1] || '';
  const fence = block.match(/```text\n([\s\S]*?)```/);
  assert.ok(fence, 'published list is a text fence');
  return fence[1]
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^mcp__axle__/, ''));
}

test('repo-edits skill lists the hub-admin catalog, including repos_pull_merge, and not the decision tools', () => {
  const ids = publishedIds(skill);
  const writes = hubReposCatalog(human).map((tool) => tool.name);
  assert.ok(writes.includes('repos_pull_merge'));
  for (const name of writes) assert.ok(ids.includes(name), name);
  const listedWrites = ids.filter(
    (name) =>
      name.startsWith('repos_') &&
      !name.startsWith('repos_pulls') &&
      ![
        'repos_list',
        'repos_tree',
        'repos_file',
        'repos_search',
        'repos_pull',
        'repos_pull_files',
        'repos_pull_diff',
        'repos_pull_comments',
        'repos_pull_reviews',
        'repos_issues',
        'repos_issue',
        'repos_issue_comments',
        'repos_commits',
        'repos_branches',
      ].includes(name),
  );
  assert.deepEqual(listedWrites, writes);
  const reads = operatorContract.operations
    .filter(
      (op) =>
        op.status === 'implemented' && (op.id.startsWith('repos.') || op.id.startsWith('docs.')),
    )
    .map((op) => op.id.replaceAll('.', '_'));
  for (const name of reads) assert.ok(ids.includes(name), name);
  const runners = hubRunnersCatalog({
    MCP_AXLE_RUNNERS_ENABLED: 'true',
    MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
  }).map((tool) => tool.name);
  assert.deepEqual(runners, ['runners_create', 'runners_get', 'runners_list']);
  for (const name of runners) assert.ok(ids.includes(name), name);
  assert.equal(ids.includes('requests_approve'), false);
  assert.equal(ids.includes('requests_preview'), false);
  assert.match(skill, /red or core/);
  assert.match(skill, /hub-admin human/);
  assert.match(skill, /mcp__axle__/);
  assert.match(index, /docs\/skills\/hub-admin\/repo-edits\/SKILL\.md/);
});
