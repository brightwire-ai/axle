import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diffHashes, hashLayer, hashLayers } from '../src/hash.js';

function layout(files) {
  const root = mkdtempSync(join(tmpdir(), 'axle-hash-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

test('directory hash is deterministic and order-independent', async () => {
  const a = layout({ 'skills/x/SKILL.md': 'x', 'plugins/p/index.js': 'p' });
  const b = layout({ 'plugins/p/index.js': 'p', 'skills/x/SKILL.md': 'x' });
  assert.equal((await hashLayer(a)).hash, (await hashLayer(b)).hash);
  assert.equal((await hashLayer(a)).files, 2);
});

test('any content or path change flips the hash', async () => {
  const a = layout({ 'skills/x/SKILL.md': 'x' });
  const b = layout({ 'skills/x/SKILL.md': 'y' });
  const c = layout({ 'skills/y/SKILL.md': 'x' });
  const ha = (await hashLayer(a)).hash;
  assert.notEqual(ha, (await hashLayer(b)).hash);
  assert.notEqual(ha, (await hashLayer(c)).hash);
});

test('ConfigMap projection layout (..data symlinks) hashes like the plain files', async () => {
  const plain = layout({ 'openclaw.json': '{}', 'axle-tenant.json': '{"a":1}' });
  const projected = mkdtempSync(join(tmpdir(), 'axle-cm-'));
  mkdirSync(join(projected, '..2026_09_20_00_00_00.123'));
  writeFileSync(join(projected, '..2026_09_20_00_00_00.123', 'openclaw.json'), '{}');
  writeFileSync(join(projected, '..2026_09_20_00_00_00.123', 'axle-tenant.json'), '{"a":1}');
  symlinkSync('..2026_09_20_00_00_00.123', join(projected, '..data'));
  symlinkSync('..data/openclaw.json', join(projected, 'openclaw.json'));
  symlinkSync('..data/axle-tenant.json', join(projected, 'axle-tenant.json'));
  assert.equal((await hashLayer(plain)).hash, (await hashLayer(projected)).hash);
});

test('missing layer hashes to the empty listing; single files hash by name', async () => {
  const missing = await hashLayer('/nonexistent/axle/layer');
  assert.equal(missing.files, 0);
  const f = layout({ 'pack.yaml': 'name: spoke-base' });
  const single = await hashLayer(join(f, 'pack.yaml'));
  assert.equal(single.files, 1);
  assert.match(single.hash, /^[0-9a-f]{64}$/);
});

test('hashLayers + diffHashes report mismatched layers only', async () => {
  const base = layout({ 'openclaw.json': '{}' });
  const { hashes } = await hashLayers({ base, policy: '/nonexistent' });
  assert.deepEqual(Object.keys(hashes), ['base', 'policy']);
  assert.deepEqual(diffHashes({ base: hashes.base, policy: 'f'.repeat(64) }, hashes), ['policy']);
  assert.deepEqual(diffHashes(null, hashes), []);
});
