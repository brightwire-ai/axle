// Runtime adapter around drain-task-classify.js.
//
// Reads nonterminal task rows from the gateway status RPC payload when present,
// or read-only from OpenClaw's persisted state SQLite database (task_runs and
// gateway_boot_lifecycle). Never mutates, deletes, or marks any persisted row
// terminal, and never reads task content columns.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyDrainTasks,
  STALE_TASKS_DIAGNOSTIC_CODE,
  TERMINAL_TASK_STATUSES,
  taskTimeMs,
} from './drain-task-classify.js';
import { log } from './log.js';

const TERMINAL_PLACEHOLDERS = TERMINAL_TASK_STATUSES.map(() => '?').join(', ');
const TASK_ROW_KEYS = ['records', 'rows', 'items', 'tasks', 'list'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function maxTaskTimeMs(...values) {
  let best = null;
  for (const value of values) {
    const ms = taskTimeMs(value);
    if (ms !== null && (best === null || ms > best)) best = ms;
  }
  return best;
}

/**
 * Live session keys and run ids from sessions.list, using the same controller
 * rule as gateway.js sessionHasLiveRun.
 */
function liveSessionSignals(sessions) {
  const activeKeys = new Set();
  const activeRunIds = new Set();
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!isPlainObject(s)) continue;
    const isLive =
      s.hasActiveRun === true ||
      (s.hasActiveRun !== false && Array.isArray(s.activeRunIds) && s.activeRunIds.length > 0);
    if (!isLive) continue;
    if (typeof s.key === 'string' && s.key.trim()) activeKeys.add(s.key.trim().toLowerCase());
    if (Array.isArray(s.activeRunIds)) {
      for (const id of s.activeRunIds) {
        if (typeof id === 'string' && id.trim()) activeRunIds.add(id.trim());
      }
    }
  }
  return { activeKeys, activeRunIds };
}

function hasLiveWorkerSignal(row, activeKeys, activeRunIds) {
  if (row.hasLiveWorker === true) return true;
  const childKey = row.childSessionKey ?? row.child_session_key;
  if (typeof childKey === 'string' && activeKeys.has(childKey.trim().toLowerCase())) return true;
  const runId = row.runId ?? row.run_id;
  if (typeof runId === 'string' && activeRunIds.has(runId.trim())) return true;
  return false;
}

/**
 * Extract normalized task rows from a gateway `status` RPC payload, or return
 * null when the payload carries no row list.
 */
export function extractRpcTaskRows(statusPayload, sessions = []) {
  const tasksField = statusPayload?.tasks;
  let rawRows = null;
  if (Array.isArray(tasksField)) {
    rawRows = tasksField;
  } else if (isPlainObject(tasksField)) {
    for (const key of TASK_ROW_KEYS) {
      if (Array.isArray(tasksField[key])) {
        rawRows = tasksField[key];
        break;
      }
    }
  }
  if (rawRows === null) return null;

  const { activeKeys, activeRunIds } = liveSessionSignals(sessions);
  return rawRows.map((row) => {
    if (!isPlainObject(row)) return row;
    const liveWorker = hasLiveWorkerSignal(row, activeKeys, activeRunIds);
    const hasExplicitLastActivity = Object.hasOwn(row, 'lastActivityAt');
    return {
      id: row.id ?? row.taskId ?? row.task_id,
      kind: row.kind ?? row.taskKind ?? row.task_kind ?? row.runtime,
      status: row.status,
      startedAt: row.startedAt ?? row.started_at ?? row.createdAt ?? row.created_at ?? null,
      lastActivityAt: hasExplicitLastActivity
        ? row.lastActivityAt
        : maxTaskTimeMs(
            row.lastEventAt,
            row.last_event_at,
            row.updatedAt,
            row.updated_at,
            row.startedAt,
            row.started_at,
            row.createdAt,
            row.created_at,
          ),
      hasLiveWorker: liveWorker ? true : row.hasLiveWorker,
    };
  });
}

/**
 * Read nonterminal metadata rows from OpenClaw's persisted state SQLite store.
 * Opens read-only with PRAGMA query_only = ON (never immutable=1, so WAL stays
 * visible). Reads metadata columns only; never reads task prompts or labels.
 * Returns null when absent or unreadable so callers fail closed.
 */
export async function readPersistedTaskSnapshot({
  stateDir = '',
  stateDbPath = '',
  sessions = [],
} = {}) {
  const dbPath =
    stateDbPath || (stateDir ? join(stateDir, 'runtime', 'state', 'openclaw.sqlite') : '');
  if (!dbPath || !existsSync(dbPath)) return null;

  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');

    const rows = db
      .prepare(
        `SELECT task_id, runtime, task_kind, status, child_session_key, run_id,
                created_at, started_at, last_event_at
         FROM task_runs
         WHERE status NOT IN (${TERMINAL_PLACEHOLDERS})`,
      )
      .all(...TERMINAL_TASK_STATUSES);

    let instanceStartedAt = null;
    try {
      const bootRow = db
        .prepare('SELECT MAX(started_at_ms) AS started_at_ms FROM gateway_boot_lifecycle')
        .get();
      instanceStartedAt = taskTimeMs(bootRow?.started_at_ms);
    } catch {
      /* gateway_boot_lifecycle optional */
    }

    const { activeKeys, activeRunIds } = liveSessionSignals(sessions);
    const tasks = rows.map((r) => ({
      id: r.task_id,
      kind: r.task_kind || r.runtime || undefined,
      status: r.status,
      startedAt: r.started_at ?? r.created_at ?? null,
      lastActivityAt: maxTaskTimeMs(r.last_event_at, r.started_at, r.created_at),
      hasLiveWorker: hasLiveWorkerSignal(r, activeKeys, activeRunIds),
    }));
    return { tasks, instanceStartedAt };
  } catch (err) {
    log.debug('persisted task registry unreadable', { error: err.message });
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* closed */
    }
  }
}

/**
 * Resolve the current gateway instance start timestamp as epoch ms, or null.
 * Prefers explicit RPC timestamps, then boot lifecycle, then the verified
 * gateway version stamp, then RPC uptimeMs.
 */
export function resolveInstanceStartedAt({
  statusPayload = null,
  helloPayload = null,
  bootStartedAt = null,
  versionStamp = null,
  nowMs = Date.now(),
} = {}) {
  const explicitCandidates = [
    statusPayload?.instanceStartedAt,
    statusPayload?.startedAt,
    statusPayload?.server?.startedAt,
    statusPayload?.runtime?.startedAt,
    statusPayload?.gateway?.startedAt,
    helloPayload?.server?.startedAt,
    helloPayload?.startedAt,
    bootStartedAt,
    versionStamp?.recordedAt,
  ];
  for (const candidate of explicitCandidates) {
    const ms = taskTimeMs(candidate);
    if (ms !== null) return ms;
  }

  const uptimeCandidates = [
    statusPayload?.uptimeMs,
    statusPayload?.server?.uptimeMs,
    statusPayload?.runtime?.uptimeMs,
    helloPayload?.snapshot?.uptimeMs,
  ];
  for (const uptime of uptimeCandidates) {
    if (
      typeof uptime === 'number' &&
      Number.isFinite(uptime) &&
      uptime > 0 &&
      Number.isFinite(nowMs) &&
      nowMs - uptime > 0
    ) {
      return Math.floor(nowMs - uptime);
    }
  }
  return null;
}

/**
 * Classify task rows and derive effective running/queued counts consistent with
 * drainCount without altering any task row.
 */
export function summarizeDrainTasks({
  tasks = [],
  instanceStartedAt = null,
  reportedRunning = 0,
  reportedQueued = 0,
} = {}) {
  const taskList = Array.isArray(tasks) ? tasks : [];
  const safeReportedRunning = safeCount(reportedRunning);
  const safeReportedQueued = safeCount(reportedQueued);
  const classified = classifyDrainTasks({
    tasks: taskList,
    instanceStartedAt,
    reportedRunning: safeReportedRunning,
    reportedQueued: safeReportedQueued,
  });

  let staleRunning = 0;
  let staleQueued = 0;
  let staleOther = 0;
  let blockingRunning = 0;
  let blockingQueued = 0;
  if (
    classified.stale.length > 0 ||
    classified.active.length > 0 ||
    classified.unknown.length > 0
  ) {
    for (const row of taskList) {
      const single = classifyDrainTasks({ tasks: [row], instanceStartedAt });
      const status = isPlainObject(row) ? row.status : null;
      if (single.stale.length > 0) {
        if (status === 'running') staleRunning++;
        else if (status === 'queued') staleQueued++;
        else staleOther++;
      } else if (single.active.length > 0 || single.unknown.length > 0) {
        if (status === 'running') blockingRunning++;
        else if (status === 'queued') blockingQueued++;
      }
    }
  }

  let remRunning = Math.max(0, safeReportedRunning - staleRunning);
  let remQueued = Math.max(0, safeReportedQueued - staleQueued);
  const deductRunning = Math.min(remRunning, staleOther);
  remRunning -= deductRunning;
  const deductQueued = Math.min(remQueued, staleOther - deductRunning);
  remQueued -= deductQueued;

  const runningTasks = Math.max(remRunning, blockingRunning);
  const queuedTasks = Math.max(remQueued, blockingQueued);

  return {
    runningTasks,
    queuedTasks,
    reportedRunning: safeReportedRunning,
    reportedQueued: safeReportedQueued,
    drainCount: classified.drainCount,
    staleTasks: classified.stale.length,
    staleTaskIds: classified.stale,
    staleOnly: classified.staleOnly,
    diagnostic: classified.diagnostic,
    classification: classified,
  };
}

/**
 * Emit a structured warning diagnostic naming excluded stale task count and ids.
 * Accepts either a summary/classification object carrying `.diagnostic` or a
 * diagnostic object directly. Returns true when a warning was emitted.
 */
export function emitStaleDrainDiagnostic(source, { logger = log, context = 'drain' } = {}) {
  const diagnostic =
    source && typeof source === 'object' && 'diagnostic' in source ? source.diagnostic : source;
  if (!diagnostic || !Array.isArray(diagnostic.staleIds) || diagnostic.staleIds.length === 0) {
    return false;
  }
  const drainCount =
    source && typeof source === 'object' && typeof source.drainCount === 'number'
      ? source.drainCount
      : undefined;
  const staleOnly =
    source && typeof source === 'object' && typeof source.staleOnly === 'boolean'
      ? source.staleOnly
      : undefined;
  logger.warn('excluding stale drain tasks from earlier gateway instance', {
    code: diagnostic.code || STALE_TASKS_DIAGNOSTIC_CODE,
    context,
    staleCount: diagnostic.staleIds.length,
    staleIds: [...diagnostic.staleIds],
    ...(drainCount !== undefined ? { drainCount } : {}),
    ...(staleOnly !== undefined ? { staleOnly } : {}),
    message: diagnostic.message,
  });
  return true;
}
