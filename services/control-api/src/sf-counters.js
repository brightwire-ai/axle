// Software Factory report counter -> audit event type table (plan unit S104,
// PRD section 8). Future phases add their counter/event pairs here so
// summarizeRunners and Runners.metrics pick them up without editing config.js
// or runner-metrics.js.

export const SF_COUNTER_EVENTS = Object.freeze({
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

/** Return a fresh map of every Software Factory report counter initialized to 0. */
export function emptySfCounters() {
  const counts = {};
  for (const key of Object.keys(SF_COUNTER_EVENTS)) {
    counts[key] = 0;
  }
  return counts;
}
