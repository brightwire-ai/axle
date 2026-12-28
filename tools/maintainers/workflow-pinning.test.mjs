import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const WORKFLOWS_DIR = new URL('../../.github/workflows/', import.meta.url);
const PINNED_USES_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;

test('every remote GitHub Action across .github/workflows/*.yml is pinned to a 40-char commit SHA (#1701)', () => {
  const files = readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith('.yml'));
  assert.ok(files.length > 0, 'expected workflow files');

  const unpinned = [];
  for (const file of files) {
    const lines = readFileSync(new URL(file, WORKFLOWS_DIR), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const match = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(lines[i]);
      if (!match) continue;
      const ref = match[1].replace(/^['"]|['"]$/g, '');
      if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
      if (!PINNED_USES_RE.test(ref)) {
        unpinned.push(`${file}:${i + 1}: ${ref}`);
      }
    }
  }

  assert.deepEqual(unpinned, []);
});
