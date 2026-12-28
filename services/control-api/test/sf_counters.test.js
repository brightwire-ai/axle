import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptySfCounters, SF_COUNTER_EVENTS } from '../src/sf-counters.js';

test('SF_COUNTER_EVENTS maps phase 1, 2, 4, 6, and 7 counters to audit event names and is frozen', () => {
  assert.equal(Object.isFrozen(SF_COUNTER_EVENTS), true);
  assert.deepEqual(SF_COUNTER_EVENTS, {
    evidenceRecorded: 'runner.evidence-recorded',
    evidenceMissing: 'runner.evidence-missing',
    evalRuns: 'sf.eval-recorded',
    evalRegressionFlagged: 'sf.eval-regression-flagged',
    evalBudgetStopped: 'sf.eval-budget-stopped',
    signalsAccepted: 'sf.signal-accepted',
    signalsDropped: 'sf.signal-dropped',
    claimReclaimed: 'runner.claim-reclaimed',
    remediationLessonsFiled: 'sf.remediation-lesson-filed',
  });
});

test('emptySfCounters initializes every counter in SF_COUNTER_EVENTS to 0 as a fresh object', () => {
  const first = emptySfCounters();
  const second = emptySfCounters();
  assert.deepEqual(first, {
    evidenceRecorded: 0,
    evidenceMissing: 0,
    evalRuns: 0,
    evalRegressionFlagged: 0,
    evalBudgetStopped: 0,
    signalsAccepted: 0,
    signalsDropped: 0,
    claimReclaimed: 0,
    remediationLessonsFiled: 0,
  });
  assert.deepEqual(Object.keys(first), Object.keys(SF_COUNTER_EVENTS));
  for (const key of Object.keys(SF_COUNTER_EVENTS)) {
    assert.equal(first[key], 0);
  }
  assert.notEqual(first, second);
  first.evidenceRecorded = 7;
  assert.equal(second.evidenceRecorded, 0);
});
