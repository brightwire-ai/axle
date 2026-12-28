// Structural guard for the pack repository (P2b, D3): a pack.yaml release (version/files/skills)
// may auto-merge; any other key, any plugin/tool/overlay file, and any pack.yaml whose diff GitHub
// does not show, is structure a human merges.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_PACK_REPO,
  isPackRepo,
  PACK_REPO,
  packStructuralChange,
  RELEASE_KEYS,
} from '../src/packguard.js';

const RELEASE_PATCH = [
  '@@ -1,4 +1,4 @@',
  ' name: hub',
  '-version: 1.4.0',
  '+version: 1.5.0',
  ' files:',
  '   - path: AGENTS.md',
  '@@ -20,6 +20,8 @@ files:',
  '     sha256: aaa',
  '+  - path: docs/new.md',
  '+    sha256: bbb',
  ' skills:',
  '+  - critical-review',
].join('\n');

test('a pack.yaml release (version, files, skills) is not structural', () => {
  assert.equal(
    packStructuralChange([{ filename: 'hub/pack.yaml', status: 'modified', patch: RELEASE_PATCH }]),
    null,
  );
  assert.deepEqual(RELEASE_KEYS, ['version', 'files', 'skills']);
  assert.equal(DEFAULT_PACK_REPO, 'your-org/agent-packs');
  assert.equal(isPackRepo(PACK_REPO), true);
  assert.equal(isPackRepo('your-org/agent-packs'), true);
  assert.equal(isPackRepo('brightwire-ai/axle'), false);
  assert.equal(isPackRepo(null), false);
  assert.equal(isPackRepo('custom-org/agent-packs', 'custom-org/agent-packs'), true);
  assert.equal(isPackRepo('your-org/agent-packs', '   '), true);
  const prev = process.env.PACK_REPO;
  process.env.PACK_REPO = 'env-org/agent-packs';
  try {
    assert.equal(isPackRepo('env-org/agent-packs'), true);
    assert.equal(isPackRepo('your-org/agent-packs'), false);
  } finally {
    if (prev === undefined) delete process.env.PACK_REPO;
    else process.env.PACK_REPO = prev;
  }
});

test('a key outside version/files/skills is structural, named in the reason', () => {
  const patch = ['@@ -10,3 +10,4 @@', ' crons:', '   - id: nightly', '+  - id: hourly'].join('\n');
  const out = packStructuralChange([
    { filename: 'tenants/acme/pack.yaml', status: 'modified', patch },
  ]);
  assert.deepEqual(out, { reasons: ['pack.yaml tenants/acme/pack.yaml: key crons changed'] });
});

test('a persona tool list under personas: is structural', () => {
  const patch = [
    '@@ -30,7 +30,7 @@',
    ' personas:',
    '   engineering:',
    '     tools:',
    '-      - Read',
    '+      - Read',
    '+      - Bash',
  ].join('\n');
  const out = packStructuralChange([
    { filename: 'spoke-base/pack.yaml', status: 'modified', patch },
  ]);
  assert.deepEqual(out, { reasons: ['pack.yaml spoke-base/pack.yaml: key personas changed'] });
});

test('plugin, tool and overlay files are structural whatever their diff says', () => {
  const out = packStructuralChange([
    {
      filename: 'spoke-base/plugins/control-api/dist/index.js',
      status: 'modified',
      patch: '@@ -1 +1 @@\n-a\n+b\n',
    },
    { filename: 'hub/tools/mcp.json5', status: 'added', patch: '@@ -0,0 +1 @@\n+{}\n' },
    { filename: 'departments/eng/plugins/x/p.js', status: 'added', patch: null },
    {
      filename: 'spoke-base/defaults/agents.local.json5',
      status: 'modified',
      patch: '@@ -1 +1 @@\n+{}\n',
    },
  ]);
  assert.deepEqual(out.reasons, [
    'plugin/tool/overlay change: spoke-base/plugins/control-api/dist/index.js',
    'plugin/tool/overlay change: hub/tools/mcp.json5',
    'plugin/tool/overlay change: departments/eng/plugins/x/p.js',
    'plugin/tool/overlay change: spoke-base/defaults/agents.local.json5',
  ]);
});

test('a pack.yaml GitHub will not show the diff for is structural', () => {
  assert.deepEqual(
    packStructuralChange([{ filename: 'hub/pack.yaml', status: 'modified', patch: null }]),
    {
      reasons: ['pack.yaml hub/pack.yaml: diff unavailable'],
    },
  );
});

test('files outside the pack structure (docs) are not structural', () => {
  assert.equal(
    packStructuralChange([
      {
        filename: 'docs/plugins-guide.md',
        status: 'modified',
        patch: '@@ -1 +1 @@\n-a\n+crons: b\n',
      },
    ]),
    null,
  );
  assert.equal(packStructuralChange([]), null);
  assert.equal(packStructuralChange(null), null);
});

test('a hunk starting inside an indented block takes its key from the hunk header context', () => {
  const inside = [
    '@@ -20,5 +20,6 @@ files:',
    '   - path: a.md',
    '+  - path: b.md',
    '     sha256: ccc',
  ].join('\n');
  assert.equal(
    packStructuralChange([{ filename: 'hub/pack.yaml', status: 'modified', patch: inside }]),
    null,
  );
  // No resolvable context at all: unknown section, so structural.
  const blind = ['@@ -20,5 +20,6 @@', '   - path: a.md', '+  - path: b.md'].join('\n');
  assert.deepEqual(
    packStructuralChange([{ filename: 'hub/pack.yaml', status: 'modified', patch: blind }]),
    {
      reasons: [
        'pack.yaml hub/pack.yaml: change outside version/files/skills (unresolved hunk context)',
      ],
    },
  );
});

test('reasons are de-duplicated across hunks and files', () => {
  const patch = [
    '@@ -1,2 +1,3 @@',
    ' crons:',
    '+  - id: a',
    '@@ -40,2 +41,3 @@ crons:',
    '+  - id: b',
  ].join('\n');
  assert.deepEqual(
    packStructuralChange([{ filename: 'hub/pack.yaml', status: 'modified', patch }]),
    {
      reasons: ['pack.yaml hub/pack.yaml: key crons changed'],
    },
  );
});
