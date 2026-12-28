// P2 — contentHash unit tests.
// computeContentHash: stable for same normalized content; differs on real content change;
// ignores whitespace-only / CRLF diffs.
const test = require('node:test');
const assert = require('node:assert');
const { computeContentHash } = require('../src/contentHash');

test('stable for same content', () => {
  const h1 = computeContentHash('Hello world.\nThis is a test.');
  const h2 = computeContentHash('Hello world.\nThis is a test.');
  assert.strictEqual(h1, h2);
});

test('differs on real content change', () => {
  const h1 = computeContentHash('Hello world.\nThis is a test.');
  const h2 = computeContentHash('Hello world.\nThis is DIFFERENT.');
  assert.notStrictEqual(h1, h2);
});

test('ignores CRLF vs LF', () => {
  const h1 = computeContentHash('Hello\r\nWorld\r\nTest');
  const h2 = computeContentHash('Hello\nWorld\nTest');
  assert.strictEqual(h1, h2);
});

test('ignores whitespace-only diffs (extra spaces, tabs, newlines)', () => {
  const h1 = computeContentHash('  Hello   world\n\nTest  ');
  const h2 = computeContentHash('Hello world Test');
  assert.strictEqual(h1, h2);
});

test('ignores leading/trailing whitespace', () => {
  const h1 = computeContentHash('\n\n  content here  \n');
  const h2 = computeContentHash('content here');
  assert.strictEqual(h1, h2);
});

test('empty string yields stable hash', () => {
  const h1 = computeContentHash('');
  const h2 = computeContentHash('');
  assert.strictEqual(h1, h2);
  assert.ok(typeof h1 === 'string' && h1.length === 64, 'must be 64-char hex');
});

test('null/undefined treated as empty', () => {
  const hNull = computeContentHash(null);
  const hUndef = computeContentHash(undefined);
  const hEmpty = computeContentHash('');
  assert.strictEqual(hNull, hEmpty);
  assert.strictEqual(hUndef, hEmpty);
});

test('hash is 64-char hex', () => {
  const h = computeContentHash('something');
  assert.ok(/^[a-f0-9]{64}$/.test(h), `got: ${h}`);
});
