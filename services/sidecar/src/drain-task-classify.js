// Pure classifier for task rows seen while the gateway drains.
//
// Nonterminal task rows persist across a gateway restart. A row left behind by
// an earlier gateway instance has no worker and never finishes, so counting it
// keeps a drain from ever reaching zero. This module splits nonterminal rows
// into active, stale, and unknown, and computes the count that should block a
// shutdown. It fails closed: a row is stale only with a usable id, a usable
// last activity strictly before the current instance start, and no live
// worker. Anything missing or unrecognized counts as blocking.
//
// No imports, no I/O. Inputs are not mutated and no row is edited, deleted, or
// marked terminal, so task history stays intact.

export const NONTERMINAL_TASK_STATUSES = Object.freeze(['queued', 'running', 'dispatched']);

export const TERMINAL_TASK_STATUSES = Object.freeze([
  'succeeded',
  'failed',
  'timed-out',
  'timed_out',
  'cancelled',
  'canceled',
  'lost',
]);

export const STALE_TASKS_DIAGNOSTIC_CODE = 'stale-tasks-in-drain-count';

export const MAX_DIAGNOSTIC_STALE_IDS = 20;

/**
 * Epoch ms, or null. Second-resolution numbers (under 1e12) are scaled up,
 * matching usableUpdatedAt in idle.js.
 */
export function taskTimeMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const n = Date.parse(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function isRow(row) {
  return row !== null && typeof row === 'object' && !Array.isArray(row);
}

/** The row id as a string, or null when the row has no usable id. */
function usableId(row) {
  if (!isRow(row)) return null;
  if (typeof row.id === 'string' && row.id.trim()) return row.id;
  if (typeof row.id === 'number' && Number.isFinite(row.id)) return String(row.id);
  return null;
}

function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** One of 'terminal', 'active', 'stale', 'unknown'. Rule order follows the spec. */
function classifyRow(row, hasId, instanceStartMs) {
  if (!isRow(row)) return 'unknown';
  const status = row.status;
  if (typeof status === 'string' && TERMINAL_TASK_STATUSES.includes(status)) return 'terminal';
  if (typeof status !== 'string' || !NONTERMINAL_TASK_STATUSES.includes(status)) return 'unknown';
  if (row.hasLiveWorker === true) return 'active';
  if (instanceStartMs === null) return 'unknown';
  const lastActivityMs = taskTimeMs(row.lastActivityAt);
  if (lastActivityMs === null) return 'unknown';
  if (lastActivityMs >= instanceStartMs) return 'active';
  const startedMs = taskTimeMs(row.startedAt);
  if (startedMs !== null && startedMs >= instanceStartMs) return 'active';
  // A stale row is reported by id. A row that cannot be named is never stale.
  if (row.externalExecutionOwner === true) return 'unknown';
  if (lastActivityMs < instanceStartMs && hasId) return 'stale';
  return 'unknown';
}

/** Classify a single task row into 'terminal', 'active', 'stale', or 'unknown'. */
export function classifyDrainTaskRow(row, instanceStartedAt) {
  return classifyRow(row, usableId(row) !== null, taskTimeMs(instanceStartedAt));
}

/**
 * Split task rows into active, stale, unknown, and terminal, and compute the
 * drain count that should block a shutdown.
 *
 * input: { tasks, instanceStartedAt, reportedRunning?, reportedQueued? }
 * Each task: { id, kind?, status, startedAt?, lastActivityAt?, hasLiveWorker? }
 *
 * Output arrays hold row ids in input order. A row with no usable id is listed
 * as '#<index>'. drainCount is active + unknown, plus any remainder the
 * aggregate counters show beyond the listed nonterminal rows. One valid
 * counter is enough: the other counts as 0.
 */
export function classifyDrainTasks(input) {
  const source = isRow(input) ? input : {};
  const tasks = Array.isArray(source.tasks) ? source.tasks : [];
  const instanceStartMs = taskTimeMs(source.instanceStartedAt);

  const buckets = { active: [], stale: [], unknown: [], terminal: [] };
  const accountedStale = [];
  for (let i = 0; i < tasks.length; i++) {
    const row = tasks[i];
    const id = usableId(row);
    const label = id ?? `#${i}`;
    const verdict = classifyRow(row, id !== null, instanceStartMs);
    buckets[verdict].push(label);
    if (verdict === 'stale' && (!isRow(row) || row.accountsForAggregate !== false)) {
      accountedStale.push(label);
    }
  }
  const { active, stale, unknown, terminal } = buckets;

  // A partial row list never lowers the count below what the aggregate shows,
  // except for rows classified stale that actually account for the aggregate:
  // the unseen remainder counts as active. Rows with accountsForAggregate ===
  // false still block when active or unknown, but their stale rows never
  // reduce the reported aggregate.
  // The aggregate is known when at least one counter is a valid count. A
  // missing, null, or invalid counter contributes 0, so the known counter is a
  // lower bound. Only when neither is valid is the aggregate unknown, and then
  // nothing is added.
  const running = isCount(source.reportedRunning) ? source.reportedRunning : 0;
  const queued = isCount(source.reportedQueued) ? source.reportedQueued : 0;
  const listedCounted = active.length + accountedStale.length + unknown.length;
  const unseen = Math.max(0, running + queued - listedCounted);

  const drainCount = active.length + unknown.length + unseen;
  const cappedIds = accountedStale.slice(0, MAX_DIAGNOSTIC_STALE_IDS);
  const overflow = accountedStale.length - cappedIds.length;
  const idSummary =
    overflow > 0 ? `${cappedIds.join(', ')} (+${overflow} more)` : cappedIds.join(', ');
  const diagnostic =
    accountedStale.length > 0
      ? {
          code: STALE_TASKS_DIAGNOSTIC_CODE,
          staleCount: accountedStale.length,
          staleIds: cappedIds,
          message:
            `${accountedStale.length} persisted nonterminal task row(s) from an earlier gateway instance ` +
            `are excluded from the drain count and kept in history: ${idSummary}`,
        }
      : null;

  return {
    active,
    stale,
    unknown,
    terminal,
    drainCount,
    staleOnly: accountedStale.length > 0 && drainCount === 0,
    diagnostic,
  };
}
