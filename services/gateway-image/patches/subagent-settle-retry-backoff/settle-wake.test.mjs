// OPENCLAW_DIST=<openclaw@2026.10.35 dist> node --test settle-wake.test.mjs
// Verifies that openclaw@2026.10.35 upstream covers all four MR05 behaviors
// formerly carried by the 2026.9.5 subagent-settle-retry-backoff patch:
//   1. No task_runs gate/stuck-running-task coupling in subagent settlement.
//   2. Non-delivered settlement marks delivery failed/suppressed and clears
//      requesterSettleWake atomically; transient commit errors back off with
//      bounded failure logging instead of looping unthrottled every 60 s.
//   3. Settlements with a gone/replaced requester or past the attempt cap
//      terminate cleanly instead of re-arming forever.
//   4. At most one insert-only requester notice per run/generation (and none
//      when the store was replaced or the child did not succeed).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const dist = process.env.OPENCLAW_DIST;
assert.ok(dist, 'OPENCLAW_DIST must point to an extracted openclaw@2026.10.35 dist');

function findOne(prefix, mustContain) {
  const hits = fs
    .readdirSync(dist)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.mjs'))
    .map((name) => [name, fs.readFileSync(path.join(dist, name), 'utf8')])
    .filter(([, src]) => !mustContain || src.includes(mustContain));
  assert.equal(hits.length, 1, `expected 1 ${prefix}*.mjs containing ${mustContain ?? '<any>'}`);
  return { name: hits[0][0], src: hits[0][1] };
}

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated function ${name}`);
}

const kernel = findOne(
  'subagent-completion-mutation.kernel-',
  'function prepareBlockedSubagentCompletion(',
);
const registry = findOne('subagent-registry-', 'subagent-registry-lifecycle-wake.ts');
const wake = findOne(
  'subagent-announce.requester-settle-wake-',
  'function maybeWakeRequesterAfterAllChildrenSettled(',
);
const readScope = findOne(
  'subagent-session-read-scope-',
  'function completeRequesterSettleWakeState(',
);

test('1. subagent settlement has no task_runs gate or stuck-running-task projection', () => {
  for (const sym of [
    'finalizeSubagentTaskRun',
    'finalizeTaskRunByRunId',
    'resolveSubagentTask',
    'task_runs',
  ]) {
    assert.equal(kernel.src.includes(sym), false, `${kernel.name} must not reference ${sym}`);
    assert.equal(registry.src.includes(sym), false, `${registry.name} must not reference ${sym}`);
  }
});

test('2. blocked settlement marks delivery failed/suppressed, clears requesterSettleWake, and produces at most one insert-only notice', () => {
  const prepareBlocked = extractFunction(kernel.src, 'prepareBlockedSubagentCompletion');
  const completeWake = extractFunction(readScope.src, 'completeRequesterSettleWakeState');
  const run = new Function(
    'retiredCancellationEndedAt',
    'ownsRetiredCancellation',
    'ensureCompletionState',
    'ensureDeliveryState',
    'loadPendingFinalDeliveryPayload',
    'isCompletedRequesterDeliveryBlocked',
    'markRequesterSettleWakePending',
    'prepareClaimedSessionDelivery',
    'resolveEventSessionKey',
    `${prepareBlocked}\n${completeWake}\nreturn { prepareBlockedSubagentCompletion, completeRequesterSettleWakeState };`,
  )(
    () => undefined,
    () => true,
    (s) => (s.completion ??= {}),
    (s) => (s.delivery ??= {}),
    () => undefined,
    () => false,
    () => {},
    (payload, retries, now) => ({ ...payload, retries, now }),
    (key) => key,
  );

  // Successful child whose requester could not be woken -> failed delivery,
  // suppressed completion, single deterministic idempotencyKey notice, wake cleared.
  const entry = {
    runId: 'run-1',
    requesterSessionKey: 'agent:main:chan',
    requesterAgentId: 'main',
    expectsCompletionMessage: true,
    execution: { status: 'terminal', outcome: { status: 'ok' } },
    delivery: { status: 'pending', generation: 2 },
    requesterSettleWake: { status: 'pending', rearmGeneration: 1, retireAfterSettle: true },
  };
  const blocked = run.prepareBlockedSubagentCompletion(
    {},
    { subagent: entry, reason: 'requester session unavailable' },
    1_700_000_000_000,
    structuredClone(entry),
  );
  assert.ok(blocked, 'terminal ok subagent with pending delivery must be blockable');
  assert.equal(blocked.subagent.delivery.status, 'failed');
  assert.equal(blocked.subagent.suppressCompletionDelivery, true);
  assert.equal(blocked.queued?.idempotencyKey, 'subagent-completion-blocked:run-1:generation:2');
  const retired = run.completeRequesterSettleWakeState(blocked.subagent);
  assert.equal(blocked.subagent.requesterSettleWake, undefined);
  assert.equal(retired, true);

  // Store-replaced settlement -> no notice, wake cleared immediately.
  const replaced = run.prepareBlockedSubagentCompletion(
    {},
    {
      subagent: entry,
      reason: 'store replaced',
      storeReplaced: true,
      suspendedReason: 'permanent_failure',
    },
    1_700_000_000_000,
    structuredClone(entry),
  );
  assert.ok(replaced);
  assert.equal(replaced.queued, undefined, 'storeReplaced must not queue a notice');
  assert.equal(replaced.subagent.requesterSettleWake, undefined);

  // Failed child -> no blocked-completion notice queued.
  const failedChild = {
    ...entry,
    runId: 'run-2',
    execution: { status: 'terminal', outcome: { status: 'error', error: 'boom' } },
  };
  const blockedErr = run.prepareBlockedSubagentCompletion(
    {},
    { subagent: failedChild, reason: 'requester session unavailable' },
    1_700_000_000_000,
    structuredClone(failedChild),
  );
  assert.ok(blockedErr);
  assert.equal(blockedErr.queued, undefined, 'non-ok child must not queue a blocked notice');

  // Notice writes are insert-only in commitCompletionMutations.
  const commit = extractFunction(kernel.src, 'commitCompletionMutations');
  assert.match(commit, /insertOnly:\s*true/);
});

test('3. gone/replaced requester and attempt-cap exhaustion settle terminally', () => {
  assert.match(wake.src, /REQUESTER_SETTLE_WAKE_MAX_ATTEMPTS\s*=\s*3/);
  assert.match(wake.src, /REQUESTER_SETTLE_WAKE_MAX_AMBIGUOUS_REPLAYS\s*=\s*3/);
  assert.match(wake.src, /REQUESTER_SETTLE_WAKE_RETRY_DELAYS_MS\s*=\s*\[3e4,\s*12e4\]/);
  assert.match(
    wake.src,
    /if \(!hasUsableSessionEntry\(requesterEntry\)\) \{\s*await failBatch\(selectedState,\s*"requester session unavailable"\);/,
  );
  assert.match(wake.src, /storeReplaced:\s*true,\s*disposition:\s*"intentional_non_delivery"/);
  assert.match(
    wake.src,
    /if \(attemptCount >= REQUESTER_SETTLE_WAKE_MAX_ATTEMPTS \|\| retryDelayMs === void 0\)/,
  );
});

test('4. commit-layer retry uses exponential backoff with bounded log budget and single-notice failure report', () => {
  assert.match(registry.src, /REQUESTER_SETTLE_WAKE_COMMIT_SUSTAINED_FAILURES\s*=\s*5/);
  assert.match(registry.src, /REQUESTER_SETTLE_WAKE_COMMIT_MAX_BACKOFF_MS\s*=\s*12e4/);
  assert.match(registry.src, /REQUESTER_SETTLE_WAKE_FAILURE_REPORT_BUDGET\s*=\s*5/);
  assert.match(registry.src, /function deferWakeCommit\(/);
  assert.match(registry.src, /function shouldReportRequesterSettleWakeFailure\(/);
  assert.match(registry.src, /async function prepareParentDeliveryFailureReport\(/);
  assert.match(
    registry.src,
    /outcome\?\.delivered === false && outcome\.disposition === "permanent_failure" && !outcome\.storeReplaced/,
  );
});
