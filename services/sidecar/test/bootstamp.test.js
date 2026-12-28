import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BOOT_STAMP_FILE, writeBootPhase } from '../src/bootstamp.js';

test('boot stamp goes pending then ready, and ignores an empty dir', async () => {
  assert.equal(await writeBootPhase('', 'pending'), null);
  const dir = await mkdtemp(join(tmpdir(), 'axle-boot-'));
  const path = await writeBootPhase(dir, 'pending');
  assert.equal(path, join(dir, BOOT_STAMP_FILE));
  assert.equal(await readFile(path, 'utf8'), 'pending\n');
  await writeBootPhase(dir, 'ready');
  assert.equal(await readFile(path, 'utf8'), 'ready\n');
  await assert.rejects(() => writeBootPhase(dir, 'done'), /pending or ready/);
});
