/**
 * Subagent settle-wake retry policy: exponential backoff, a hard attempt cap,
 * and exactly one requester notice when the cap is exceeded.
 *
 * Installed into the openclaw dist by patch.py and imported by the patched
 * subagent-registry chunk. It bounds settle-wake errors that upstream's own
 * 3-attempt ladder does not see (a wake whose rejection cannot be written is
 * re-armed by the 60 s sweeper forever). See README.md. This module is the
 * decision half of that loop. It is
 * pure: no timers, no transport, no persistence, no database. The caller owns
 * the clock, the wake scheduling, the log sink, and writing the returned record
 * back to wherever the settlement already lives.
 *
 * The record is the dedup key. Attempt count and the "already told the
 * requester" flag travel on the persisted settlement, not in process memory, so
 * a restart mid-handoff resumes the same budget instead of starting a fresh one
 * and cannot produce a second notice.
 *
 * ORDERING CONTRACT: the caller must persist the returned record *before* it
 * calls `notifySettleWakeTerminal`. The flag is what suppresses the second
 * notice, so a crash between the two must lose the notice (at-most-once), never
 * replay the ladder and emit it twice. Logging first and persisting second turns
 * a crash in that window into a duplicate requester notice.
 */

/** cap 8 attempts, 30 s base, 10 min ceiling (see README.md). */
const DEFAULTS = Object.freeze({ maxAttempts: 8, baseMs: 30_000, maxMs: 600_000, jitter: 0.2 });

const LIMITS = Object.freeze({
  maxAttempts: { min: 1, max: 64 },
  baseMs: { min: 1_000, max: 3_600_000 },
  maxMs: { min: 1_000, max: 86_400_000 },
  jitter: { min: 0, max: 1 },
});

function clampNumber(raw, fallback, { min, max }, { integer = true } = {}) {
  const parsed = integer
    ? Number.parseInt(String(raw ?? ''), 10)
    : Number.parseFloat(String(raw ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * Resolve the cap and backoff constants from the gateway environment. Every key
 * is optional; an unset, unparseable or out-of-range value falls back to the
 * default rather than disabling the cap.
 */
export function resolveSettleRetryPolicy(env = process.env) {
  return {
    maxAttempts: clampNumber(
      env.AXLE_SETTLE_RETRY_MAX_ATTEMPTS,
      DEFAULTS.maxAttempts,
      LIMITS.maxAttempts,
    ),
    baseMs: clampNumber(env.AXLE_SETTLE_RETRY_BASE_MS, DEFAULTS.baseMs, LIMITS.baseMs),
    maxMs: clampNumber(env.AXLE_SETTLE_RETRY_MAX_MS, DEFAULTS.maxMs, LIMITS.maxMs),
    jitter: clampNumber(env.AXLE_SETTLE_RETRY_JITTER, DEFAULTS.jitter, LIMITS.jitter, {
      integer: false,
    }),
  };
}

/**
 * Delay before the attempt after `attempt` (1-based: `attempt` is the wake that
 * just failed). Doubles from `baseMs`, never exceeds `maxMs`. Jitter only ever
 * subtracts, so `maxMs` stays a true ceiling and `jitter: 0` is deterministic.
 */
export function settleWakeDelayMs(policy, attempt, random = Math.random) {
  const steps = Math.max(0, attempt - 1);
  // 2 ** steps overflows to Infinity well before it matters; Math.min handles it.
  const raw = policy.baseMs * 2 ** Math.min(steps, 52);
  const capped = Math.min(policy.maxMs, raw);
  return Math.max(0, Math.round(capped * (1 - policy.jitter * random())));
}

/**
 * A fresh settlement record. The caller persists this next to the settlement it
 * already tracks; nothing here reads or writes storage.
 */
export function emptySettleRetryRecord({ runId, requesterRef = null }) {
  return {
    runId,
    requesterRef,
    attempts: 0,
    status: 'pending',
    noticeSent: false,
    nextAttemptAt: null,
  };
}

/** Rehydrate a persisted record, tolerating a shape written before this patch. */
export function reviveSettleRetryRecord(raw, { runId, requesterRef = null } = {}) {
  if (!raw || typeof raw !== 'object') return emptySettleRetryRecord({ runId, requesterRef });
  const attempts = Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0;
  return {
    runId: raw.runId ?? runId,
    requesterRef: raw.requesterRef ?? requesterRef,
    attempts,
    status: raw.status === 'failed' || raw.status === 'settled' ? raw.status : 'pending',
    noticeSent: raw.noticeSent === true,
    nextAttemptAt: typeof raw.nextAttemptAt === 'number' ? raw.nextAttemptAt : null,
  };
}

/**
 * Record one failed settle wake and decide what happens next.
 *
 * Returns the record to persist plus a decision:
 *   { kind: "retry",    attempt, delayMs, nextAttemptAt }
 *   { kind: "terminal", attempt, reason, notify }   notify is true exactly once
 *   { kind: "noop",     attempt }                   already settled
 *
 * A record already in `failed` never retries and never notifies again, which is
 * what makes the notice exactly-once across a restart that replays the handoff.
 */
export function recordSettleWakeFailure(
  record,
  { policy, now = Date.now(), random = Math.random, reason = 'settle_wake_unacked' } = {},
) {
  if (record.status === 'settled')
    return { record, decision: { kind: 'noop', attempt: record.attempts } };
  if (record.status === 'failed') {
    return {
      record,
      decision: { kind: 'terminal', attempt: record.attempts, reason, notify: false },
    };
  }
  const attempt = record.attempts + 1;
  if (attempt >= policy.maxAttempts) {
    const next = {
      ...record,
      attempts: attempt,
      status: 'failed',
      noticeSent: true,
      nextAttemptAt: null,
    };
    return {
      record: next,
      decision: { kind: 'terminal', attempt, reason, notify: record.noticeSent !== true },
    };
  }
  const delayMs = settleWakeDelayMs(policy, attempt, random);
  const next = { ...record, attempts: attempt, status: 'pending', nextAttemptAt: now + delayMs };
  return {
    record: next,
    decision: { kind: 'retry', attempt, delayMs, nextAttemptAt: next.nextAttemptAt },
  };
}

/** The handoff landed: stop the ladder without notifying anyone. */
export function recordSettleWakeSuccess(record) {
  return { ...record, status: 'settled', nextAttemptAt: null };
}

/**
 * The single requester notice for a terminal settle failure. One log line per
 * terminal fail, naming the run id and the attempt count. Returns true when a
 * line was emitted, so a caller can assert the exactly-once property.
 */
export function notifySettleWakeTerminal(decision, record, { log, policy }) {
  if (decision.kind !== 'terminal' || decision.notify !== true) return false;
  const runId = record.runId ?? '-';
  const requester = record.requesterRef ?? '-';
  const attempts = decision.attempt;
  log.warn('subagent settle wake terminal', {
    event: 'subagent_settle_wake_terminal',
    tags: ['lifecycle', 'subagent', 'settle_wake'],
    isError: true,
    run_id: runId,
    attempts,
    max_attempts: policy.maxAttempts,
    requester,
    reason: decision.reason,
    consoleMessage: `subagent settle wake terminal: run_id=${runId} attempts=${attempts}/${policy.maxAttempts} requester=${requester} reason=${decision.reason}`,
  });
  return true;
}

export const SETTLE_RETRY_DEFAULTS = DEFAULTS;
