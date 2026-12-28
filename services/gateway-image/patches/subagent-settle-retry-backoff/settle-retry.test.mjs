/**
 * Subagent settle-wake retry: exponential backoff, a hard attempt cap, and
 * exactly one requester notice on terminal failure — including when the
 * gateway restarts during an in-flight handoff.
 * Run: node --test services/gateway-image/patches/subagent-settle-retry-backoff/settle-retry.test.mjs
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  emptySettleRetryRecord,
  notifySettleWakeTerminal,
  recordSettleWakeFailure,
  recordSettleWakeSuccess,
  resolveSettleRetryPolicy,
  reviveSettleRetryRecord,
  SETTLE_RETRY_DEFAULTS,
  settleWakeDelayMs,
} from './axle-settle-retry.mjs';

const RUN_ID = 'run_9f3c2a7b';

/** Collects the structured entries the patch logs, so notices can be counted. */
function recordingLog() {
  const warn = [];
  return { warn: (msg, fields) => warn.push({ msg, fields }), entries: warn };
}

/**
 * Drive the wake ladder until it stops. `restartAfter` drops every piece of
 * in-process state at that attempt and rehydrates from the persisted record,
 * which is what a gateway restart mid-handoff does.
 */
function driveHandoff({ policy, restartAfter = null, log, maxTicks = 100 }) {
  let persisted = emptySettleRetryRecord({ runId: RUN_ID, requesterRef: 'agent:lead:main' });
  const delays = [];
  let notices = 0;
  let ticks = 0;
  let now = 0;

  for (;;) {
    if (++ticks > maxTicks) assert.fail('settle wake ladder did not terminate');
    // A restart keeps only what was written down: re-read it the way the
    // gateway would on the next boot, through the pre-patch-tolerant reviver.
    const record =
      restartAfter === persisted.attempts
        ? reviveSettleRetryRecord(JSON.parse(JSON.stringify(persisted)), { runId: RUN_ID })
        : persisted;
    const { record: next, decision } = recordSettleWakeFailure(record, {
      policy,
      now,
      random: () => 0,
    });
    persisted = next;
    if (notifySettleWakeTerminal(decision, persisted, { log, policy })) notices++;
    if (decision.kind !== 'retry')
      return { attempts: persisted.attempts, delays, notices, record: persisted };
    delays.push(decision.delayMs);
    now = decision.nextAttemptAt;
  }
}

test('defaults are cap 8, base 30s, max 10min', () => {
  assert.deepEqual(
    {
      maxAttempts: SETTLE_RETRY_DEFAULTS.maxAttempts,
      baseMs: SETTLE_RETRY_DEFAULTS.baseMs,
      maxMs: SETTLE_RETRY_DEFAULTS.maxMs,
    },
    { maxAttempts: 8, baseMs: 30_000, maxMs: 600_000 },
  );
  const policy = resolveSettleRetryPolicy({});
  assert.equal(policy.maxAttempts, 8);
  assert.equal(policy.baseMs, 30_000);
  assert.equal(policy.maxMs, 600_000);
});

test('the ladder doubles from the base and is capped at maxMs', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };
  const ladder = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) =>
    settleWakeDelayMs(policy, attempt, () => 0),
  );
  assert.deepEqual(ladder, [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000, 600_000]);
  // Not a flat retry: upstream's behaviour is what this patch replaces.
  assert.notEqual(ladder[0], ladder[3]);
  assert.ok(ladder.every((ms) => ms <= policy.maxMs));
});

test('jitter only subtracts, so maxMs stays a true ceiling', () => {
  const policy = { maxAttempts: 8, baseMs: 30_000, maxMs: 600_000, jitter: 0.2 };
  for (const r of [0, 0.5, 0.999999]) {
    const ms = settleWakeDelayMs(policy, 6, () => r);
    assert.ok(ms <= 600_000, `${ms} exceeds the ceiling at random=${r}`);
    assert.ok(ms >= 480_000, `${ms} dropped more than the 20% jitter at random=${r}`);
  }
});

test('cap and backoff are configurable; junk and out-of-range values fall back', () => {
  const tuned = resolveSettleRetryPolicy({
    AXLE_SETTLE_RETRY_MAX_ATTEMPTS: '3',
    AXLE_SETTLE_RETRY_BASE_MS: '5000',
    AXLE_SETTLE_RETRY_MAX_MS: '20000',
    AXLE_SETTLE_RETRY_JITTER: '0',
  });
  assert.deepEqual(tuned, { maxAttempts: 3, baseMs: 5_000, maxMs: 20_000, jitter: 0 });

  // An unparseable or absurd value must never remove the cap.
  const junk = resolveSettleRetryPolicy({ AXLE_SETTLE_RETRY_MAX_ATTEMPTS: 'not-a-number' });
  assert.equal(junk.maxAttempts, 8);
  assert.equal(resolveSettleRetryPolicy({ AXLE_SETTLE_RETRY_MAX_ATTEMPTS: '0' }).maxAttempts, 1);
  assert.equal(
    resolveSettleRetryPolicy({ AXLE_SETTLE_RETRY_MAX_ATTEMPTS: '99999' }).maxAttempts,
    64,
  );
});

test('an unacked handoff stops at N attempts with exactly one requester notice', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };
  const log = recordingLog();
  const run = driveHandoff({ policy, log });

  assert.equal(run.attempts, policy.maxAttempts, 'stopped at the cap');
  assert.equal(run.delays.length, policy.maxAttempts - 1, 'N attempts means N-1 re-arms');
  assert.equal(run.record.status, 'failed');
  assert.equal(run.notices, 1);
  assert.equal(log.entries.length, 1);
});

test('a restart during an in-flight handoff produces at most N retries and exactly one notice', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };

  // Restarting at every point in the ladder must not extend the budget or
  // duplicate the notice: the attempt count and the notice flag are persisted.
  for (let restartAfter = 0; restartAfter <= policy.maxAttempts; restartAfter++) {
    const log = recordingLog();
    const run = driveHandoff({ policy, restartAfter, log });
    assert.equal(run.attempts, policy.maxAttempts, `restart after ${restartAfter}: attempts`);
    assert.ok(run.attempts <= policy.maxAttempts, `restart after ${restartAfter}: cap held`);
    assert.equal(run.notices, 1, `restart after ${restartAfter}: exactly one notice`);
    assert.equal(log.entries.length, 1, `restart after ${restartAfter}: exactly one log line`);
  }
});

test('replaying a terminal handoff after a restart notifies nobody a second time', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };
  const log = recordingLog();
  const first = driveHandoff({ policy, log });
  assert.equal(first.notices, 1);

  // The gateway comes back up and replays the same settlement three times.
  let persisted = reviveSettleRetryRecord(JSON.parse(JSON.stringify(first.record)), {
    runId: RUN_ID,
  });
  for (let i = 0; i < 3; i++) {
    const { record, decision } = recordSettleWakeFailure(persisted, {
      policy,
      now: 0,
      random: () => 0,
    });
    persisted = record;
    assert.equal(decision.kind, 'terminal');
    assert.equal(decision.notify, false);
    assert.equal(notifySettleWakeTerminal(decision, persisted, { log, policy }), false);
  }
  assert.equal(
    persisted.attempts,
    policy.maxAttempts,
    'a replay does not inflate the attempt count',
  );
  assert.equal(log.entries.length, 1, 'still exactly one requester notice');
});

test('the terminal log line names run_id and the attempt count', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };
  const log = recordingLog();
  driveHandoff({ policy, log });

  assert.equal(log.entries.length, 1);
  const [{ msg, fields }] = log.entries;
  assert.equal(msg, 'subagent settle wake terminal');
  assert.equal(fields.event, 'subagent_settle_wake_terminal');
  assert.equal(fields.run_id, RUN_ID);
  assert.equal(fields.attempts, 8);
  assert.equal(fields.max_attempts, 8);
  assert.equal(fields.isError, true);
  assert.match(fields.consoleMessage, /run_id=run_9f3c2a7b/);
  assert.match(fields.consoleMessage, /attempts=8\/8/);
});

test('a handoff that lands stops the ladder and never notifies', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };
  const log = recordingLog();
  let record = emptySettleRetryRecord({ runId: RUN_ID, requesterRef: 'agent:lead:main' });

  for (let i = 0; i < 3; i++) {
    const step = recordSettleWakeFailure(record, { policy, now: 0, random: () => 0 });
    record = step.record;
    assert.equal(step.decision.kind, 'retry');
  }
  record = recordSettleWakeSuccess(record);
  assert.equal(record.status, 'settled');
  assert.equal(record.nextAttemptAt, null);

  // A late duplicate wake on a settled handoff is a no-op, not a notice.
  const late = recordSettleWakeFailure(record, { policy, now: 0, random: () => 0 });
  assert.equal(late.decision.kind, 'noop');
  assert.equal(notifySettleWakeTerminal(late.decision, record, { log, policy }), false);
  assert.equal(log.entries.length, 0);
});

test('a record written before this patch is revived without losing the cap', () => {
  const policy = { ...resolveSettleRetryPolicy({}), jitter: 0 };
  const revived = reviveSettleRetryRecord({ runId: RUN_ID }, { requesterRef: 'agent:lead:main' });
  assert.deepEqual(revived, {
    runId: RUN_ID,
    requesterRef: 'agent:lead:main',
    attempts: 0,
    status: 'pending',
    noticeSent: false,
    nextAttemptAt: null,
  });
  // A corrupt attempt count must not become a licence for unbounded retries.
  assert.equal(reviveSettleRetryRecord({ runId: RUN_ID, attempts: -5 }).attempts, 0);
  assert.equal(reviveSettleRetryRecord({ runId: RUN_ID, attempts: 'lots' }).attempts, 0);
  assert.equal(
    recordSettleWakeFailure(revived, { policy, now: 0, random: () => 0 }).decision.kind,
    'retry',
  );
});
