import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentShape } from '../summary.js';

test('commentShape recognizes TRIAGE and a CODER_FAILED sweep that names a runner', () => {
  const triage = commentShape('## TRIAGE\nmoved back to QA');
  assert.equal(triage?.shape, 'TRIAGE');
  assert.equal(triage?.kind, null);
  const sweep = commentShape('## SWEEP CODER_FAILED\nrunner: `a08376f6`\n');
  assert.equal(sweep?.shape, 'SWEEP');
  assert.equal(sweep?.kind, 'CODER_FAILED');
  assert.equal(sweep?.runnerId, 'a08376f6');
});
