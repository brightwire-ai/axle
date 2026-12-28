// Per-runner outcome counts for the recent list. No logs, no keys, no card text.
import { classifyRunnerFailure, FAILURE_REASONS } from './reporting.js';
import { normalizeRunTokens } from './run-ledger.js';
import { emptySfCounters } from './sf-counters.js';

function hasPr(row) {
  const pr = row?.pr;
  if (!pr || typeof pr !== 'object') return false;
  return Boolean(pr.url || pr.number);
}

/**
 * Roll up runner rows (the shape `Runners.list` returns).
 * `successRate` is succeeded / terminal. `timeoutRate` counts status `timed-out` and a failed
 * row whose error class is timeout (a coder timeout that still pushed a checkpoint).
 * `checkpointed` is a failed or timed-out row that still has a pull request.
 * `forcedDraft` is an llm run whose draft bit was added by runners.forceDraft
 * (the policy had not already asked for a draft, and the run opens a pull request).
 * `policyRefused` stays 0 here. Runners.metrics fills it from `runner.policy-refused`
 * audit events, because that refusal is recorded before a runner row exists.
 * `coreMergeSkipped` stays 0 here. Runners.metrics fills it from
 * `review.merge-skipped` events whose data.core is true (F11).
 * `unverifiedMergeRefused` stays 0 here. Runners.metrics fills it from
 * `review.merge-skipped` events whose data.unverified is true (F1).
 * `childScopeRefused` stays 0 here. Runners.metrics fills it from
 * `runner.child-scope-refused` events (F2).
 * `briefRefused` stays 0 here. Runners.metrics fills it from
 * `runner.brief-refused` events (F3).
 * `ceilingStopped` is a run whose result records the spend ceiling (F4).
 * `egressDenied` sums result.egressDenied, the unlisted connections that
 * run refused (F4). `mirrorBypassDenied` sums result.mirrorBypassDenied, the
 * package hosts that were not a configured mirror (F5). All three are on the
 * run record, not card text.
 * `ciMergeRefused` and `reviewMergeRefused` stay 0 here. Runners.metrics fills
 * them from unverified `review.merge-skipped` events, split by data.kind (F7).
 * `auditRecorded` stays 0 here. Runners.metrics fills it from
 * `runner.audit-record` events (F6). Software Factory counters from
 * `SF_COUNTER_EVENTS` (`evidenceRecorded`, `evidenceMissing`, ...) stay 0 here
 * and are filled from audit events by Runners.metrics. Rates are null when
 * nothing has finished.
 */
export function summarizeRunners(rows, { limit = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const counts = {
    total: list.length,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    queued: 0,
    running: 0,
    other: 0,
    withPr: 0,
    checkpointed: 0,
    forcedDraft: 0,
    policyRefused: 0,
    coreMergeSkipped: 0,
    unverifiedMergeRefused: 0,
    childScopeRefused: 0,
    briefRefused: 0,
    ceilingStopped: 0,
    egressDenied: 0,
    mirrorBypassDenied: 0,
    ciMergeRefused: 0,
    reviewMergeRefused: 0,
    auditRecorded: 0,
    ...emptySfCounters(),
  };
  const byErrorClass = {};
  let timeouts = 0;
  let runsWithUsage = 0;
  let requestsSum = 0;
  let failedSum = 0;
  let inputSum = 0;
  let cacheReadSum = 0;
  let cacheWriteSum = 0;
  let outputSum = 0;
  for (const row of list) {
    const status = row?.status;
    if (status === 'succeeded') counts.succeeded += 1;
    else if (status === 'failed') counts.failed += 1;
    else if (status === 'timed-out') counts.timedOut += 1;
    else if (status === 'queued') counts.queued += 1;
    else if (status === 'running') counts.running += 1;
    else counts.other += 1;
    if (hasPr(row)) counts.withPr += 1;
    if ((status === 'failed' || status === 'timed-out') && hasPr(row)) counts.checkpointed += 1;
    if (row?.task?.forcedDraft === true) counts.forcedDraft += 1;
    if (row?.result?.ceilingStopped === true) counts.ceilingStopped += 1;
    const denied = Number(row?.result?.egressDenied);
    if (Number.isInteger(denied) && denied > 0) counts.egressDenied += denied;
    const bypassed = Number(row?.result?.mirrorBypassDenied);
    if (Number.isInteger(bypassed) && bypassed > 0) counts.mirrorBypassDenied += bypassed;
    const tok = normalizeRunTokens(row);
    if (tok.known) {
      runsWithUsage += 1;
      requestsSum += tok.requests ?? 0;
      const failedCount = Number(row?.result?.usage?.failed ?? row?.usage?.failed);
      if (Number.isSafeInteger(failedCount) && failedCount > 0) failedSum += failedCount;
      inputSum += tok.tokens.input ?? 0;
      cacheReadSum += tok.tokens.cacheRead ?? 0;
      cacheWriteSum += tok.tokens.cacheWrite ?? 0;
      outputSum += tok.tokens.output ?? 0;
    }
    if (status === 'failed' || status === 'timed-out') {
      const error = row?.error || row?.result?.error || '';
      const recorded = row?.errorClass;
      const errorClass =
        (recorded && Object.hasOwn(FAILURE_REASONS, recorded) ? recorded : null) ||
        classifyRunnerFailure(error, status).errorClass ||
        'unknown';
      byErrorClass[errorClass] = (byErrorClass[errorClass] || 0) + 1;
      if (status === 'timed-out' || errorClass === 'timeout') timeouts += 1;
    }
  }
  const terminal = counts.succeeded + counts.failed + counts.timedOut;
  const rate = (n) => (terminal ? Math.round((n / terminal) * 1000) / 1000 : null);
  return {
    ...counts,
    terminal,
    successRate: rate(counts.succeeded),
    timeoutRate: rate(timeouts),
    byErrorClass,
    usage:
      runsWithUsage > 0
        ? {
            runsWithUsage,
            requests: requestsSum,
            failed: failedSum,
            tokens: {
              input: inputSum,
              cacheRead: cacheReadSum,
              cacheWrite: cacheWriteSum,
              output: outputSum,
            },
          }
        : {
            runsWithUsage: 0,
            requests: null,
            failed: null,
            tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
          },
    ...(limit != null ? { limit } : {}),
  };
}

export {
  buildIdsForRows,
  latestCommitShaOf,
  summarizeBuilds,
  USAGE_SCOPE_RUNNER_ONLY,
} from './run-ledger.js';
