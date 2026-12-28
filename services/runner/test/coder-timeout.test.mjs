import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coderTimeoutMs } from '../src/coder-timeout.mjs';

const CONTROL_API = 'cd services/control-api && npm ci && npm test';

test('3600 s with a VERIFY command gives 3150 s', () => {
  assert.equal(coderTimeoutMs(3600, [CONTROL_API]), 3_150_000);
  assert.equal(coderTimeoutMs(3600, ['the note names the card', CONTROL_API]), 3_150_000);
});

test('3600 s with prose VERIFY lines only gives 3510 s', () => {
  assert.equal(coderTimeoutMs(3600, ['the note names the card', 'manifest validates']), 3_510_000);
  assert.equal(coderTimeoutMs(3600, ['npm install']), 3_510_000);
});

test('600 s with a command line gives 300 s because the reserve is capped at half', () => {
  assert.equal(coderTimeoutMs(600, ['npm ci && npm test']), 300_000);
});

test('60 s gives 60 s, the floor', () => {
  assert.equal(coderTimeoutMs(60), 60_000);
  assert.equal(coderTimeoutMs(60, ['npm test']), 60_000);
  assert.equal(coderTimeoutMs(100, ['npm test']), 60_000);
});

test('a missing or negative timeout uses 1800 s', () => {
  const prose = ['the note names the card'];
  assert.equal(coderTimeoutMs(1800, prose), 1_710_000);
  for (const timeout of [undefined, null, 0, -1, Number.NaN]) {
    assert.equal(coderTimeoutMs(timeout, prose), 1_710_000, String(timeout));
  }
  assert.equal(coderTimeoutMs(undefined, ['npm test']), 1_350_000);
  assert.equal(coderTimeoutMs(-5, ['npm test']), 1_350_000);
});

test('no VERIFY lines at all gives the 90 s reserve', () => {
  assert.equal(coderTimeoutMs(3600), 3_510_000);
  assert.equal(coderTimeoutMs(3600, undefined), 3_510_000);
  assert.equal(coderTimeoutMs(3600, null), 3_510_000);
  assert.equal(coderTimeoutMs(3600, []), 3_510_000);
});
