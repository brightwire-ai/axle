// Bounded, secret-free VERIFY evidence payload builder (SF Phase 1, unit S101).
// Guarantees per-line outcomes, counts, optional allowlisted headSha/pointers,
// no VERIFY line text or command output, max 50 lines, and max 4096 UTF-8 bytes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildVerifyEvidence,
  MAX_VERIFY_BYTES,
  MAX_VERIFY_LINES,
} from '../src/verify-evidence.mjs';

const VALID_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

test('constants match SF Phase 1 bounds (50 lines, 4096 bytes)', () => {
  assert.equal(MAX_VERIFY_LINES, 50);
  assert.equal(MAX_VERIFY_BYTES, 4096);
});

test('buildVerifyEvidence computes counts and omits absent optional fields', () => {
  const payload = buildVerifyEvidence({
    outcomes: ['not-run', 'pass', 'pass', 'fail', 'not-run'],
  });
  assert.deepEqual(payload, {
    outcomes: ['not-run', 'pass', 'pass', 'fail', 'not-run'],
    total: 5,
    passed: 2,
    failed: 1,
    notRun: 2,
    truncated: false,
  });
  assert.equal(Object.hasOwn(payload, 'headSha'), false);
  assert.equal(Object.hasOwn(payload, 'pointers'), false);
});

test('buildVerifyEvidence handles empty, missing, or non-array outcomes safely', () => {
  const empty = {
    outcomes: [],
    total: 0,
    passed: 0,
    failed: 0,
    notRun: 0,
    truncated: false,
  };
  assert.deepEqual(buildVerifyEvidence(), empty);
  assert.deepEqual(buildVerifyEvidence(null), empty);
  assert.deepEqual(buildVerifyEvidence({}), empty);
  assert.deepEqual(buildVerifyEvidence({ outcomes: 'not-an-array' }), empty);
});

test('buildVerifyEvidence normalizes invalid outcome entries to not-run', () => {
  const payload = buildVerifyEvidence({
    outcomes: ['pass', 'skipped', 123, null, 'fail'],
  });
  assert.deepEqual(payload, {
    outcomes: ['pass', 'not-run', 'not-run', 'not-run', 'fail'],
    total: 5,
    passed: 1,
    failed: 1,
    notRun: 3,
    truncated: false,
  });
});

test('buildVerifyEvidence caps at 50 lines and marks truncated only when > 50', () => {
  const exact50 = Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? 'pass' : 'not-run'));
  const atCap = buildVerifyEvidence({ outcomes: exact50 });
  assert.equal(atCap.outcomes.length, 50);
  assert.equal(atCap.total, 50);
  assert.equal(atCap.passed, 25);
  assert.equal(atCap.failed, 0);
  assert.equal(atCap.notRun, 25);
  assert.equal(atCap.truncated, false);

  const over = Array.from({ length: 65 }, (_, i) =>
    i < 40 ? 'pass' : i === 40 ? 'fail' : 'not-run',
  );
  const capped = buildVerifyEvidence({ outcomes: over });
  assert.equal(capped.outcomes.length, 50);
  assert.equal(capped.total, 50);
  assert.equal(capped.passed, 40);
  assert.equal(capped.failed, 1);
  assert.equal(capped.notRun, 9);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_VERIFY_BYTES);
});

test('buildVerifyEvidence validates headSha as 40-char hex and normalizes to lowercase', () => {
  const upper = VALID_SHA.toUpperCase();
  const ok = buildVerifyEvidence({ outcomes: ['pass'], headSha: `  ${upper}  ` });
  assert.equal(ok.headSha, VALID_SHA);

  for (const bad of [
    '',
    'abc123',
    `${VALID_SHA}ff`,
    'z'.repeat(40),
    `${'ghp'}_${'1234567890abcdef'.repeat(2)}1234`,
    12345,
    null,
  ]) {
    const res = buildVerifyEvidence({ outcomes: ['pass'], headSha: bad });
    assert.equal(Object.hasOwn(res, 'headSha'), false, `rejected headSha: ${String(bad)}`);
  }
});

test('buildVerifyEvidence allowlists safe pointers and drops unknown or secret-bearing fields', () => {
  const fakeToken = ['ghp', 'exampleToken123456'].join('_');
  const payload = buildVerifyEvidence({
    outcomes: ['pass', 'not-run'],
    headSha: VALID_SHA,
    // Extra top-level fields must never appear in the payload.
    lines: ['npm test'],
    stdout: 'PASS 42 tests',
    stderr: 'warning text',
    brief: 'secret brief body',
    pointers: {
      ciRunId: '1234567890',
      commitSha: VALID_SHA.toUpperCase(),
      logObject: 'gs://evidence-bucket/runs/2026-12-09/run-1.log',
      // Unknown pointer keys must be stripped.
      stdout: 'test output',
      command: 'npm ci && npm test',
      token: fakeToken,
    },
  });

  assert.deepEqual(Object.keys(payload).sort(), [
    'failed',
    'headSha',
    'notRun',
    'outcomes',
    'passed',
    'pointers',
    'total',
    'truncated',
  ]);
  assert.deepEqual(payload.pointers, {
    ciRunId: '1234567890',
    commitSha: VALID_SHA,
    logObject: 'gs://evidence-bucket/runs/2026-12-09/run-1.log',
  });
  const serialized = JSON.stringify(payload);
  assert.equal(serialized.includes('npm test'), false);
  assert.equal(serialized.includes('PASS 42 tests'), false);
  assert.equal(serialized.includes('secret brief'), false);
  assert.equal(serialized.includes(fakeToken), false);
});

test('buildVerifyEvidence accepts numeric ciRunId and rejects secret-shaped or multiline pointers', () => {
  const numeric = buildVerifyEvidence({
    outcomes: ['pass'],
    pointers: { ciRunId: 987654321 },
  });
  assert.deepEqual(numeric.pointers, { ciRunId: '987654321' });

  const secretPointers = [
    { logObject: ['ghp', 'abcDEF123456'].join('_') },
    { logObject: ['ghs', 'abcDEF123456'].join('_') },
    { logObject: ['github', 'pat', '11ABC', 'defGHI'].join('_') },
    { logObject: ['axr', 'bootstrap', 'token123'].join('_') },
    { logObject: ['sk', 'proj', '1234567890abcdef'].join('-') },
    { logObject: `Bearer ${['eyJabcDEF12', 'payload1234', 'sig'].join('.')}` },
    { logObject: ['eyJabcDEF12345', 'eyJsub12345678', 'sig'].join('.') },
    { logObject: 'line1\nline2 stdout dump' },
    { logObject: 'a'.repeat(2000) },
    { ciRunId: ['ghp', 'tokeninrunid'].join('_') },
    { ciRunId: 'has spaces and\nnewlines' },
    { commitSha: 'not-a-sha' },
  ];
  for (const pointers of secretPointers) {
    const res = buildVerifyEvidence({ outcomes: ['pass'], pointers });
    assert.equal(
      Object.hasOwn(res, 'pointers'),
      false,
      `rejected unsafe pointers: ${JSON.stringify(pointers)}`,
    );
  }
});

test('buildVerifyEvidence guarantees serialized UTF-8 byte length <= 4096 and trims pointers/outcomes under tight cap', () => {
  // Default 4 KiB cap with maximum outcomes and pointers.
  const full = buildVerifyEvidence({
    outcomes: Array(100).fill('not-run'),
    headSha: VALID_SHA,
    pointers: {
      ciRunId: 'run-1234567890',
      commitSha: VALID_SHA,
      logObject: `logs/${'a'.repeat(400)}`,
    },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(full), 'utf8') <= MAX_VERIFY_BYTES);

  // Tight cap drops pointers first before trimming outcomes.
  const dropPointers = buildVerifyEvidence({
    outcomes: ['pass', 'fail', 'not-run'],
    headSha: VALID_SHA,
    pointers: {
      ciRunId: 'run-1234567890',
      commitSha: VALID_SHA,
      logObject: `logs/${'x'.repeat(250)}`,
    },
    maxBytes: 220,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(dropPointers), 'utf8') <= 220);
  assert.equal(Object.hasOwn(dropPointers, 'pointers'), false);
  assert.deepEqual(dropPointers.outcomes, ['pass', 'fail', 'not-run']);
  assert.equal(dropPointers.truncated, false);

  // Even tighter cap trims outcomes from the end, marks truncated, and keeps counts consistent.
  const trimOutcomes = buildVerifyEvidence({
    outcomes: Array(30).fill('not-run'),
    headSha: VALID_SHA,
    pointers: { ciRunId: 'run-1' },
    maxBytes: 200,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(trimOutcomes), 'utf8') <= 200);
  assert.equal(trimOutcomes.truncated, true);
  assert.equal(trimOutcomes.total, trimOutcomes.outcomes.length);
  assert.equal(trimOutcomes.passed + trimOutcomes.failed + trimOutcomes.notRun, trimOutcomes.total);
  assert.ok(trimOutcomes.outcomes.length < 30);

  // Caller cannot raise byte cap above MAX_VERIFY_BYTES.
  const cappedAbove = buildVerifyEvidence({
    outcomes: Array(60).fill('pass'),
    maxBytes: 100_000,
  });
  assert.equal(cappedAbove.outcomes.length, MAX_VERIFY_LINES);
  assert.ok(Buffer.byteLength(JSON.stringify(cappedAbove), 'utf8') <= MAX_VERIFY_BYTES);
});
