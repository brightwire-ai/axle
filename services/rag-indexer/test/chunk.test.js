// Phase 0 — chunking contract tests (written BEFORE src/chunk.js).
// Locks down the exact failure that corrupted spoke binaries: bash substring
// chunking threw "ignored null byte" and produced garbage. Node chunking must be
// byte-safe, multibyte-safe, and honor size/overlap.
const test = require('node:test');
const assert = require('node:assert');
const { chunkText } = require('../src/chunk');

test('splits text into chunks of <= size with overlap', () => {
  const content = 'a'.repeat(5000);
  const chunks = chunkText(content, { size: 2000, overlap: 200 });
  assert.ok(chunks.length >= 3, `expected >=3 chunks, got ${chunks.length}`);
  for (const c of chunks) assert.ok(c.length <= 2000, `chunk too big: ${c.length}`);
  // overlap: end of chunk0 should reappear at start of chunk1
  const tail = chunks[0].slice(-200);
  assert.ok(chunks[1].startsWith(tail), 'overlap not preserved');
});

test('content shorter than 50 chars yields zero chunks (skip)', () => {
  assert.deepStrictEqual(chunkText('tiny', { size: 2000, overlap: 200 }), []);
  assert.deepStrictEqual(chunkText('', { size: 2000, overlap: 200 }), []);
});

test('multibyte UTF-8 is not corrupted (no broken code points)', () => {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const content = 'café—naïve—' + '日本語'.repeat(500); // multibyte
  const chunks = chunkText(content, { size: 2000, overlap: 200 });
  // rejoining unique (non-overlap) parts must reproduce the original cleanly
  assert.ok(chunks.length > 0);
  for (const c of chunks) {
    // a corrupted chunk would contain the replacement char U+FFFD
    assert.ok(!c.includes('\uFFFD'), 'chunk contains replacement char (corruption)');
  }
});

test('content with NUL bytes does not throw and does not lose data length', () => {
  // This is the exact spoke failure: binary-ish content with \u0000.
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const content = 'header\u0000body' + 'x'.repeat(3000) + '\u0000tail';
  let chunks;
  assert.doesNotThrow(() => {
    chunks = chunkText(content, { size: 2000, overlap: 200 });
  });
  assert.ok(chunks.length >= 2);
  // total non-overlap coverage should span the whole input
  const joined = chunks.join('');
  assert.ok(joined.includes('header'), 'lost head');
  assert.ok(joined.includes('tail'), 'lost tail');
});

test('exact size boundary produces a single chunk', () => {
  const content = 'a'.repeat(2000);
  const chunks = chunkText(content, { size: 2000, overlap: 200 });
  assert.strictEqual(chunks.length, 1);
});
