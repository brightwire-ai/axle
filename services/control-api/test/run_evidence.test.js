// SF Phase 1 (unit S103, PRD N2). Verify-evidence validator and event builders.
// Validator returns null for malformed, oversized, secret-bearing, or throwing
// inputs and never throws. Event payloads carry only allowlisted keys and never
// store token-shaped strings, model key aliases, brief text, or VERIFY line text.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildEvidenceEvent,
  buildEvidenceMissingEvent,
  EVIDENCE_MISSING_EVENT,
  EVIDENCE_RECORDED_EVENT,
  MAX_VERIFY_BYTES,
  MAX_VERIFY_LINES,
  validateVerifyEvidence,
} from '../src/run-evidence.js';

const HEAD_SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER_SHA = 'fedcba9876543210fedcba9876543210fedcba98';
const RUN_ID = '00000000-0000-4000-8000-0000000000c1';
const RUNNER_ID = 'runner-12345';

// Construct fake token-shaped fixtures dynamically so secret scanners do not
// flag static literals in tests.
const FAKE_GHP = `ghp_${'a'.repeat(36)}`;
const FAKE_GHS = `ghs_${'b'.repeat(36)}`;
const FAKE_GH_PAT = `github_pat_${'c'.repeat(36)}`;
const FAKE_SK_PROJ = `sk-proj-${'d'.repeat(24)}`;
const FAKE_SK_ANT = `sk-ant-api03-${'e'.repeat(24)}`;
const FAKE_SK = `sk-${'f'.repeat(16)}`;
const FAKE_AXR = `axr_runner_${'g'.repeat(24)}`;
const FAKE_JWT = `eyJhbGciOiJIUzI1NiJ9.${'eyJzdWIiOiIxIn0'}.${'sig'.repeat(6)}`;
const FAKE_PEM = `${'-----BEGIN'} PRIVATE KEY${'-----'}`;

function sampleVerify(overrides = {}) {
  return {
    outcomes: ['pass', 'fail', 'not-run'],
    total: 3,
    passed: 1,
    failed: 1,
    notRun: 1,
    truncated: false,
    headSha: HEAD_SHA,
    pointers: {
      ciRunId: '987654321',
      commitSha: HEAD_SHA,
      logObject: 'gs://example-hub-audit/runs/run-1/verify.json',
    },
    ...overrides,
  };
}

test('exports expected event constants and size bounds', () => {
  assert.equal(EVIDENCE_RECORDED_EVENT, 'runner.evidence-recorded');
  assert.equal(EVIDENCE_MISSING_EVENT, 'runner.evidence-missing');
  assert.equal(MAX_VERIFY_LINES, 50);
  assert.equal(MAX_VERIFY_BYTES, 4096);
});

test('validateVerifyEvidence accepts valid payloads and normalizes SHAs and numeric ciRunId', () => {
  const valid = validateVerifyEvidence(
    sampleVerify({
      headSha: HEAD_SHA.toUpperCase(),
      pointers: {
        ciRunId: 424242,
        commitSha: HEAD_SHA.toUpperCase(),
        logObject: 'gs://example-hub-audit/task-123/verify.log',
      },
    }),
  );
  assert.deepEqual(valid, {
    outcomes: ['pass', 'fail', 'not-run'],
    total: 3,
    passed: 1,
    failed: 1,
    notRun: 1,
    truncated: false,
    headSha: HEAD_SHA,
    pointers: {
      ciRunId: '424242',
      commitSha: HEAD_SHA,
      logObject: 'gs://example-hub-audit/task-123/verify.log',
    },
  });

  // Minimal valid payload without optional headSha or pointers.
  const minimal = validateVerifyEvidence({
    outcomes: [],
    total: 0,
    passed: 0,
    failed: 0,
    notRun: 0,
    truncated: false,
  });
  assert.deepEqual(minimal, {
    outcomes: [],
    total: 0,
    passed: 0,
    failed: 0,
    notRun: 0,
    truncated: false,
  });
  assert.equal('headSha' in minimal, false);
  assert.equal('pointers' in minimal, false);

  // Truncated payloads (50 lines kept from 60 total, both count conventions).
  const fiftyPass = Array(MAX_VERIFY_LINES).fill('pass');
  const truncKept = validateVerifyEvidence({
    outcomes: fiftyPass,
    total: 50,
    passed: 50,
    failed: 0,
    notRun: 0,
    truncated: true,
  });
  assert.equal(truncKept.outcomes.length, 50);
  assert.equal(truncKept.truncated, true);

  const truncPreCount = validateVerifyEvidence({
    outcomes: fiftyPass,
    total: 60,
    passed: 55,
    failed: 2,
    notRun: 3,
    truncated: true,
  });
  assert.equal(truncPreCount.total, 60);
  assert.equal(truncPreCount.truncated, true);
});

test('validateVerifyEvidence strips unexpected keys from verify and pointers', () => {
  const input = {
    ...sampleVerify(),
    lineText: 'cd services/control-api && npm test',
    commandOutput: 'TAP version 13\nok 1 - passes',
    brief: 'UNIQUE-BRIEF-SECRET-BODY',
    token: FAKE_GHP,
    modelKeyAlias: 'runner-key-alias-99',
    pointers: {
      ciRunId: '555',
      commitSha: HEAD_SHA,
      logObject: 'gs://example-hub-audit/runs/1.json',
      secretHeader: `Bearer ${FAKE_JWT}`,
      stdout: 'raw command output',
    },
  };
  const valid = validateVerifyEvidence(input);
  assert.ok(valid);
  assert.deepEqual(Object.keys(valid).sort(), [
    'failed',
    'headSha',
    'notRun',
    'outcomes',
    'passed',
    'pointers',
    'total',
    'truncated',
  ]);
  assert.deepEqual(Object.keys(valid.pointers).sort(), ['ciRunId', 'commitSha', 'logObject']);
  const dumped = JSON.stringify(valid);
  assert.equal(dumped.includes('npm test'), false);
  assert.equal(dumped.includes('TAP version'), false);
  assert.equal(dumped.includes('UNIQUE-BRIEF-SECRET-BODY'), false);
  assert.equal(dumped.includes('ghp_'), false);
  assert.equal(dumped.includes('runner-key-alias-99'), false);
  assert.equal(dumped.includes('Bearer'), false);
});

test('validateVerifyEvidence returns null for malformed, bad-outcome, or oversized input and never throws', () => {
  const malformed = [
    null,
    undefined,
    'pass',
    42,
    true,
    [],
    {},
    { outcomes: 'pass', total: 1, passed: 1, failed: 0, notRun: 0, truncated: false },
    { outcomes: ['pass', 'skip'], total: 2, passed: 1, failed: 0, notRun: 1, truncated: false },
    { outcomes: ['PASS'], total: 1, passed: 1, failed: 0, notRun: 0, truncated: false },
    { outcomes: [null], total: 1, passed: 0, failed: 0, notRun: 1, truncated: false },
    // Sparse array hole
    {
      outcomes: Object.assign(new Array(2), { 0: 'pass' }),
      total: 2,
      passed: 1,
      failed: 0,
      notRun: 1,
      truncated: false,
    },
    // Mismatched counts
    { outcomes: ['pass'], total: 2, passed: 1, failed: 0, notRun: 0, truncated: false },
    { outcomes: ['pass'], total: 1, passed: 0, failed: 1, notRun: 0, truncated: false },
    { outcomes: ['pass'], total: 1, passed: 1, failed: 0, notRun: 0, truncated: 'no' },
    { outcomes: ['pass'], total: -1, passed: 1, failed: 0, notRun: 0, truncated: false },
    { outcomes: ['pass'], total: 1.5, passed: 1, failed: 0, notRun: 0, truncated: false },
    // More than 50 lines
    {
      outcomes: Array(MAX_VERIFY_LINES + 1).fill('pass'),
      total: MAX_VERIFY_LINES + 1,
      passed: MAX_VERIFY_LINES + 1,
      failed: 0,
      notRun: 0,
      truncated: false,
    },
    // Invalid headSha
    sampleVerify({ headSha: 'not-a-sha' }),
    sampleVerify({ headSha: FAKE_GHP }),
    sampleVerify({ headSha: 12345 }),
    // Invalid pointers container
    sampleVerify({ pointers: 'gs://bucket/log.json' }),
    sampleVerify({ pointers: ['gs://bucket/log.json'] }),
    sampleVerify({ pointers: { commitSha: 'shortsha' } }),
    sampleVerify({ pointers: { ciRunId: -5 } }),
    sampleVerify({ pointers: { ciRunId: { nested: true } } }),
    // Oversized serialized payload (> 4096 UTF-8 bytes)
    sampleVerify({ padding: 'x'.repeat(MAX_VERIFY_BYTES + 1) }),
    // Multi-byte UTF-8 exceeding 4096 bytes even though string length < 4096
    sampleVerify({ padding: 'é'.repeat(2100) }),
    // Non-serializable BigInt
    sampleVerify({ extra: 10n }),
  ];

  for (const bad of malformed) {
    assert.equal(validateVerifyEvidence(bad), null);
  }

  // Circular reference must return null and never throw.
  const circular = sampleVerify();
  circular.self = circular;
  assert.equal(validateVerifyEvidence(circular), null);

  // Throwing getters on top-level and nested properties must return null and never throw.
  const throwingTop = {};
  Object.defineProperty(throwingTop, 'outcomes', {
    enumerable: true,
    get() {
      throw new Error('getter exploded');
    },
  });
  assert.equal(validateVerifyEvidence(throwingTop), null);

  const throwingNested = sampleVerify();
  throwingNested.pointers = {};
  Object.defineProperty(throwingNested.pointers, 'logObject', {
    enumerable: true,
    get() {
      throw new Error('nested getter exploded');
    },
  });
  assert.equal(validateVerifyEvidence(throwingNested), null);

  const throwingProxy = new Proxy(
    {},
    {
      get() {
        throw new Error('proxy exploded');
      },
      ownKeys() {
        throw new Error('ownKeys exploded');
      },
    },
  );
  assert.equal(validateVerifyEvidence(throwingProxy), null);
});

test('validateVerifyEvidence rejects secret-shaped or overlong pointer strings', () => {
  const secretPointers = [
    FAKE_GHP,
    FAKE_GHS,
    FAKE_GH_PAT,
    FAKE_SK_PROJ,
    FAKE_SK_ANT,
    FAKE_SK,
    FAKE_AXR,
    'Bearer ',
    `Bearer ${FAKE_JWT}`,
    FAKE_JWT,
    'gs://user:password@example-bucket/log.json',
    FAKE_PEM,
    'gs://example-bucket/log\nwith-newline',
    `gs://example-bucket/${'a'.repeat(600)}`,
  ];

  for (const bad of secretPointers) {
    assert.equal(
      validateVerifyEvidence(sampleVerify({ pointers: { logObject: bad } })),
      null,
      `logObject should reject: ${bad.slice(0, 32)}`,
    );
    assert.equal(
      validateVerifyEvidence(sampleVerify({ pointers: { ciRunId: bad } })),
      null,
      `ciRunId should reject: ${bad.slice(0, 32)}`,
    );
  }
});

test('buildEvidenceEvent returns ONLY listed keys and contains no secrets, aliases, brief, or VERIFY text (PRD N2)', () => {
  const payload = buildEvidenceEvent({
    runId: RUN_ID,
    runnerId: RUNNER_ID,
    verify: {
      ...sampleVerify({ pointers: { ciRunId: '1001', commitSha: HEAD_SHA } }),
      lineText: 'cd services/control-api && npm test',
      brief: 'SENSITIVE-BRIEF-BODY',
      modelKeyAlias: 'llm-alias-secret',
      token: FAKE_GHS,
    },
    headSha: OTHER_SHA,
    pointers: {
      logObject: 'gs://example-hub-audit/runs/c1/verify.json',
      extraLeak: FAKE_SK_PROJ,
    },
    // Unexpected top-level fields must be ignored.
    modelKeyAlias: 'top-level-model-key-alias',
    brief: 'TOP-LEVEL-BRIEF-TEXT',
    verifyLines: ['npm ci && npm test'],
    githubToken: FAKE_GHP,
  });

  assert.ok(payload);
  assert.deepEqual(Object.keys(payload), [
    'runId',
    'runnerId',
    'outcomes',
    'total',
    'passed',
    'failed',
    'notRun',
    'truncated',
    'headSha',
    'pointers',
  ]);
  assert.equal(payload.runId, RUN_ID);
  assert.equal(payload.runnerId, RUNNER_ID);
  assert.deepEqual(payload.outcomes, ['pass', 'fail', 'not-run']);
  assert.equal(payload.total, 3);
  assert.equal(payload.passed, 1);
  assert.equal(payload.failed, 1);
  assert.equal(payload.notRun, 1);
  assert.equal(payload.truncated, false);
  assert.equal(payload.headSha, OTHER_SHA);
  assert.deepEqual(payload.pointers, {
    ciRunId: '1001',
    commitSha: HEAD_SHA,
    logObject: 'gs://example-hub-audit/runs/c1/verify.json',
  });

  // PRD N2: no token-shaped string, model key alias, brief text, or VERIFY line text.
  const dumped = JSON.stringify(payload);
  assert.equal(/ghp_|ghs_|github_pat_|sk-|Bearer |eyJ[A-Za-z0-9_-]+\./.test(dumped), false);
  assert.equal(dumped.includes('llm-alias-secret'), false);
  assert.equal(dumped.includes('top-level-model-key-alias'), false);
  assert.equal(dumped.includes('SENSITIVE-BRIEF-BODY'), false);
  assert.equal(dumped.includes('TOP-LEVEL-BRIEF-TEXT'), false);
  assert.equal(dumped.includes('npm test'), false);
  assert.equal(dumped.includes('npm ci'), false);

  // Round-trip: validateVerifyEvidence accepts the built event payload.
  const roundTripped = validateVerifyEvidence(payload);
  assert.deepEqual(roundTripped, {
    outcomes: ['pass', 'fail', 'not-run'],
    total: 3,
    passed: 1,
    failed: 1,
    notRun: 1,
    truncated: false,
    headSha: OTHER_SHA,
    pointers: {
      ciRunId: '1001',
      commitSha: HEAD_SHA,
      logObject: 'gs://example-hub-audit/runs/c1/verify.json',
    },
  });
});

test('buildEvidenceEvent returns null when verify or overrides are invalid and handles absent optional fields', () => {
  assert.equal(buildEvidenceEvent({ runId: RUN_ID, runnerId: RUNNER_ID, verify: null }), null);
  assert.equal(
    buildEvidenceEvent({ runId: RUN_ID, runnerId: RUNNER_ID, verify: { outcomes: ['bad'] } }),
    null,
  );
  assert.equal(
    buildEvidenceEvent({
      runId: FAKE_GHP,
      runnerId: RUNNER_ID,
      verify: sampleVerify(),
    }),
    null,
  );
  assert.equal(
    buildEvidenceEvent({
      runId: RUN_ID,
      runnerId: RUNNER_ID,
      verify: sampleVerify(),
      headSha: 'not-a-sha',
    }),
    null,
  );
  assert.equal(
    buildEvidenceEvent({
      runId: RUN_ID,
      runnerId: RUNNER_ID,
      verify: sampleVerify(),
      pointers: { logObject: `Bearer ${FAKE_JWT}` },
    }),
    null,
  );

  const minimal = buildEvidenceEvent({
    runId: RUN_ID,
    runnerId: RUNNER_ID,
    verify: {
      outcomes: ['pass'],
      total: 1,
      passed: 1,
      failed: 0,
      notRun: 0,
      truncated: false,
    },
  });
  assert.deepEqual(minimal, {
    runId: RUN_ID,
    runnerId: RUNNER_ID,
    outcomes: ['pass'],
    total: 1,
    passed: 1,
    failed: 0,
    notRun: 0,
    truncated: false,
    headSha: null,
    pointers: null,
  });
  // Round-trip works when headSha and pointers are null.
  assert.deepEqual(validateVerifyEvidence(minimal), {
    outcomes: ['pass'],
    total: 1,
    passed: 1,
    failed: 0,
    notRun: 0,
    truncated: false,
  });
});

test('buildEvidenceMissingEvent builds allowlisted payload and strips/sanitizes secrets and extra keys', () => {
  const payload = buildEvidenceMissingEvent({
    runId: RUN_ID,
    runnerId: RUNNER_ID,
    headSha: HEAD_SHA.toUpperCase(),
    reason: 'verify-absent',
    expectedLines: 3,
    modelKeyAlias: 'alias-should-not-leak',
    brief: 'BRIEF-TEXT-SHOULD-NOT-LEAK',
    verifyLines: ['npm test'],
    token: FAKE_GHP,
  });
  assert.deepEqual(Object.keys(payload), [
    'runId',
    'runnerId',
    'headSha',
    'reason',
    'expectedLines',
  ]);
  assert.deepEqual(payload, {
    runId: RUN_ID,
    runnerId: RUNNER_ID,
    headSha: HEAD_SHA,
    reason: 'verify-absent',
    expectedLines: 3,
  });
  const dumped = JSON.stringify(payload);
  assert.equal(dumped.includes('alias-should-not-leak'), false);
  assert.equal(dumped.includes('BRIEF-TEXT-SHOULD-NOT-LEAK'), false);
  assert.equal(dumped.includes('npm test'), false);
  assert.equal(dumped.includes('ghp_'), false);

  // Secret-shaped or malformed inputs never leak and never throw.
  const sanitized = buildEvidenceMissingEvent({
    runId: FAKE_GHP,
    runnerId: FAKE_SK_PROJ,
    headSha: 'Bearer token',
    reason: `failed with ${FAKE_GHS}`,
    expectedLines: -2,
  });
  assert.deepEqual(sanitized, {
    runId: null,
    runnerId: null,
    headSha: null,
    reason: 'missing',
    expectedLines: null,
  });

  // Never throws on null or throwing getters.
  assert.deepEqual(buildEvidenceMissingEvent(null), {
    runId: null,
    runnerId: null,
    headSha: null,
    reason: 'missing',
    expectedLines: null,
  });
});
