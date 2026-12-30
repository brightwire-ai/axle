// Runtime adapter around drain-task-classify.js for the sidecar idle gate
// (Gateway.waitForIdle) and idle-status views (directive and GET /idle-status).
// Does not modify OpenClaw's own internal SIGTERM drain.
//
// Reads nonterminal task rows from the gateway status RPC payload when present,
// or read-only from OpenClaw's persisted state SQLite database (task_runs,
// subagent_runs, and gateway_boot_lifecycle). Never mutates, deletes, or marks
// any persisted row terminal, and never reads task prompts or labels.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyDrainTaskRow,
  classifyDrainTasks,
  MAX_DIAGNOSTIC_STALE_IDS,
  STALE_TASKS_DIAGNOSTIC_CODE,
  TERMINAL_TASK_STATUSES,
  taskTimeMs,
} from './drain-task-classify.js';
import { log } from './log.js';

export const STALE_TASKS_UNCLASSIFIED_CODE = 'stale-tasks-unclassified';
export const SUSPECTED_STALE_AGE_MS = 60 * 60 * 1000;

const TERMINAL_PLACEHOLDERS = TERMINAL_TASK_STATUSES.map(() => '?').join(', ');
const SUBAGENT_TERMINAL_STATUSES = new Set([
  ...TERMINAL_TASK_STATUSES,
  'terminal',
  'done',
  'ok',
  'error',
]);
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

function isNonNullValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function isGatewayOwnerLabel(value) {
  return typeof value === 'string' && value.trim().toLowerCase() === 'gateway';
}

/**
 * True when a row carries an execution owner signal other than the gateway
 * itself. Pre-start timestamps do not prove an externally owned task is dead.
 */
function hasExternalExecutionOwner(row) {
  if (!isPlainObject(row)) return false;
  if (row.externalExecutionOwner === true) return true;
  const pid = row.executionOwnerPid ?? row.execution_owner_pid;
  const startId = row.executionOwnerStartIdentity ?? row.execution_owner_start_identity;
  if (isNonNullValue(pid) || isNonNullValue(startId)) return true;
  const host = row.executionOwnerHost ?? row.execution_owner_host;
  if (isNonNullValue(host) && !isGatewayOwnerLabel(host)) return true;
  const owner = row.executionOwner ?? row.execution_owner;
  if (isNonNullValue(owner) && !isGatewayOwnerLabel(owner)) return true;
  return false;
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
      externalExecutionOwner: hasExternalExecutionOwner(row),
    };
  });
}

function tableColumns(db, tableName) {
  const cols = new Set();
  for (const col of db.prepare(`PRAGMA table_info(${tableName})`).all()) {
    if (typeof col?.name === 'string') cols.add(col.name);
  }
  return cols;
}

/**
 * Read nonterminal metadata rows from OpenClaw's persisted state SQLite store.
 * Opens read-only with PRAGMA query_only = ON (never immutable=1, so WAL stays
 * visible). Reads metadata columns only from task_runs and subagent_runs; never
 * reads task prompts, labels, or raw payload_json. Returns `{ tasks: null,
 * instanceStartedAt, reason }` when absent or unreadable so callers fail closed
 * and can emit an unclassified diagnostic with the reason.
 */
export async function readPersistedTaskSnapshot({
  stateDir = '',
  stateDbPath = '',
  sessions = [],
} = {}) {
  const dbPath =
    stateDbPath || (stateDir ? join(stateDir, 'runtime', 'state', 'openclaw.sqlite') : '');
  if (!dbPath) return { tasks: null, instanceStartedAt: null, reason: null };
  if (!existsSync(dbPath)) {
    return { tasks: null, instanceStartedAt: null, reason: 'task-registry-missing' };
  }

  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');

    const tables = new Set(
      db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'table' AND name IN ('task_runs', 'subagent_runs', 'gateway_boot_lifecycle')`,
        )
        .all()
        .map((r) => r.name),
    );

    let instanceStartedAt = null;
    if (tables.has('gateway_boot_lifecycle')) {
      try {
        const bootRow = db
          .prepare('SELECT MAX(started_at_ms) AS started_at_ms FROM gateway_boot_lifecycle')
          .get();
        instanceStartedAt = taskTimeMs(bootRow?.started_at_ms);
      } catch {
        /* gateway_boot_lifecycle optional */
      }
    }

    const hasTaskRuns = tables.has('task_runs');
    const hasSubagentRuns = tables.has('subagent_runs');
    if (!hasTaskRuns && !hasSubagentRuns) {
      return { tasks: null, instanceStartedAt, reason: 'task-registry-missing-tables' };
    }

    const { activeKeys, activeRunIds } = liveSessionSignals(sessions);
    const tasks = [];
    const seenTaskIds = new Set();
    const seenRunIds = new Set();

    if (hasTaskRuns) {
      const cols = tableColumns(db, 'task_runs');
      const ownerHostExpr = cols.has('execution_owner_host')
        ? 'execution_owner_host'
        : 'NULL AS execution_owner_host';
      const ownerPidExpr = cols.has('execution_owner_pid')
        ? 'execution_owner_pid'
        : 'NULL AS execution_owner_pid';
      const ownerStartExpr = cols.has('execution_owner_start_identity')
        ? 'execution_owner_start_identity'
        : 'NULL AS execution_owner_start_identity';

      const rows = db
        .prepare(
          `SELECT task_id, runtime, task_kind, status, child_session_key, run_id,
                  ${ownerHostExpr}, ${ownerPidExpr}, ${ownerStartExpr},
                  created_at, started_at, last_event_at
           FROM task_runs
           WHERE status NOT IN (${TERMINAL_PLACEHOLDERS})`,
        )
        .all(...TERMINAL_TASK_STATUSES);

      for (const r of rows) {
        if (typeof r.task_id === 'string' && r.task_id.trim()) seenTaskIds.add(r.task_id.trim());
        if (typeof r.run_id === 'string' && r.run_id.trim()) seenRunIds.add(r.run_id.trim());
        tasks.push({
          id: r.task_id,
          kind: r.task_kind || r.runtime || undefined,
          status: r.status,
          startedAt: r.started_at ?? r.created_at ?? null,
          lastActivityAt: maxTaskTimeMs(r.last_event_at, r.started_at, r.created_at),
          hasLiveWorker: hasLiveWorkerSignal(r, activeKeys, activeRunIds),
          externalExecutionOwner: hasExternalExecutionOwner(r),
          persisted: true,
          accountsForAggregate: true,
        });
      }
    }

    if (hasSubagentRuns) {
      // Extract only lifecycle metadata from JSON-object payload_json via SQLite
      // JSON1; never return raw payload_json or prompt/label/outcome content.
      // Because subagent_runs is not confirmed to contribute to
      // status.tasks.byStatus, rows from this table carry
      // accountsForAggregate: false so stale rows cannot cancel live reported
      // tasks, while active/unknown/malformed/statusless rows fail closed.
      const subRows = db
        .prepare(
          `SELECT run_id, child_session_key, created_at,
                  is_obj AS payload_is_object,
                  CASE WHEN is_obj = 1 AND json_type(payload_json, '$.status') = 'text' THEN json_extract(payload_json, '$.status') END AS raw_status,
                  CASE WHEN is_obj = 1 AND json_type(payload_json, '$.execution.status') = 'text' THEN json_extract(payload_json, '$.execution.status') END AS exec_status,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.endedAt') END AS ended_at,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.execution.endedAt') END AS exec_ended_at,
                  CASE
                    WHEN is_obj = 1
                      AND json_type(payload_json, '$.outcome') IS NOT NULL
                      AND json_type(payload_json, '$.outcome') != 'null'
                      AND NOT (
                        json_type(payload_json, '$.outcome') = 'text'
                        AND trim(json_extract(payload_json, '$.outcome')) = ''
                      )
                    THEN 1
                    ELSE 0
                  END AS has_outcome,
                  CASE
                    WHEN is_obj = 1
                      AND json_type(payload_json, '$.execution.outcome') IS NOT NULL
                      AND json_type(payload_json, '$.execution.outcome') != 'null'
                      AND NOT (
                        json_type(payload_json, '$.execution.outcome') = 'text'
                        AND trim(json_extract(payload_json, '$.execution.outcome')) = ''
                      )
                    THEN 1
                    ELSE 0
                  END AS has_exec_outcome,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.startedAt') END AS started_at,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.execution.startedAt') END AS exec_started_at,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.lastActivityAt') END AS last_activity_at,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.lastEventAt') END AS last_event_at,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.updatedAt') END AS updated_at,
                  CASE WHEN is_obj = 1 THEN json_extract(payload_json, '$.execution.updatedAt') END AS exec_updated_at
           FROM (
             SELECT run_id, child_session_key, created_at, payload_json,
                    CASE
                      WHEN json_valid(payload_json) = 1 THEN
                        CASE WHEN json_type(payload_json) = 'object' THEN 1 ELSE 0 END
                      ELSE 0
                    END AS is_obj
             FROM subagent_runs
           )`,
        )
        .all();

      for (const r of subRows) {
        const runId = typeof r.run_id === 'string' ? r.run_id.trim() : '';
        if (runId && (seenRunIds.has(runId) || seenTaskIds.has(runId))) continue;
        if (r.payload_is_object !== 1) {
          // Malformed or non-object payload_json fails closed as unknown (blocking).
          if (runId) seenRunIds.add(runId);
          tasks.push({
            id: r.run_id,
            kind: 'subagent',
            status: null,
            startedAt: r.created_at ?? null,
            lastActivityAt: taskTimeMs(r.created_at),
            hasLiveWorker: hasLiveWorkerSignal(
              { child_session_key: r.child_session_key, run_id: r.run_id },
              activeKeys,
              activeRunIds,
            ),
            externalExecutionOwner: false,
            persisted: true,
            accountsForAggregate: false,
          });
          continue;
        }
        const rawStatus =
          typeof r.exec_status === 'string' && r.exec_status.trim()
            ? r.exec_status.trim()
            : typeof r.raw_status === 'string' && r.raw_status.trim()
              ? r.raw_status.trim()
              : null;
        const isTerminal =
          taskTimeMs(r.ended_at) !== null ||
          taskTimeMs(r.exec_ended_at) !== null ||
          r.has_outcome === 1 ||
          r.has_exec_outcome === 1 ||
          (rawStatus !== null && SUBAGENT_TERMINAL_STATUSES.has(rawStatus));
        if (isTerminal) continue;
        if (runId) seenRunIds.add(runId);
        tasks.push({
          id: r.run_id,
          kind: 'subagent',
          // Never synthesize 'running' when status is absent: fail closed as unknown.
          status: rawStatus,
          startedAt: r.exec_started_at ?? r.started_at ?? r.created_at ?? null,
          lastActivityAt: maxTaskTimeMs(
            r.last_activity_at,
            r.last_event_at,
            r.exec_updated_at,
            r.updated_at,
            r.exec_started_at,
            r.started_at,
            r.created_at,
          ),
          hasLiveWorker: hasLiveWorkerSignal(
            { child_session_key: r.child_session_key, run_id: r.run_id },
            activeKeys,
            activeRunIds,
          ),
          externalExecutionOwner: false,
          persisted: true,
          accountsForAggregate: false,
        });
      }
    }

    return { tasks, instanceStartedAt, reason: null };
  } catch (err) {
    log.debug('persisted task registry unreadable', { error: err.message });
    return { tasks: null, instanceStartedAt: null, reason: 'task-registry-unreadable' };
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
 * Returns the minimum (earliest / safest) of all resolvable candidates so a
 * stale or too-late timestamp can never misclassify live work as stale.
 */
export function resolveInstanceStartedAt({
  statusPayload = null,
  helloPayload = null,
  bootStartedAt = null,
  versionStamp = null,
  nowMs = Date.now(),
} = {}) {
  const candidates = [];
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
    if (ms !== null) candidates.push(ms);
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
      candidates.push(Math.floor(nowMs - uptime));
    }
  }

  return candidates.length > 0 ? Math.min(...candidates) : null;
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
  registryUnavailableReason = null,
  tasksFromPersisted = false,
  nowMs = Date.now(),
  suspectedStaleAgeMs = SUSPECTED_STALE_AGE_MS,
} = {}) {
  const rawTaskList = Array.isArray(tasks) ? tasks : [];
  const safeReportedRunning = safeCount(reportedRunning);
  const safeReportedQueued = safeCount(reportedQueued);
  const reportedTotal = safeReportedRunning + safeReportedQueued;
  // Never let persisted rows override a gateway reporting 0 running and 0 queued tasks.
  const taskList =
    reportedTotal === 0
      ? tasksFromPersisted
        ? []
        : rawTaskList.filter((row) => !(isPlainObject(row) && row.persisted === true))
      : rawTaskList;
  const instanceStartMs = taskTimeMs(instanceStartedAt);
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
  const accountedStaleIds = [];
  const unclassifiedOldIds = [];
  let hasExternalOwnerReason = false;
  let hasMissingIdReason = false;

  for (let i = 0; i < taskList.length; i++) {
    const row = taskList[i];
    const verdict = classifyDrainTaskRow(row, instanceStartedAt);
    const status = isPlainObject(row) ? row.status : null;
    if (verdict === 'stale') {
      if (!isPlainObject(row) || row.accountsForAggregate !== false) {
        const rowId =
          isPlainObject(row) && typeof row.id === 'string' && row.id.trim()
            ? row.id
            : isPlainObject(row) && typeof row.id === 'number' && Number.isFinite(row.id)
              ? String(row.id)
              : `#${i}`;
        accountedStaleIds.push(rowId);
        if (status === 'running') staleRunning++;
        else if (status === 'queued') staleQueued++;
        else staleOther++;
      }
    } else if (verdict === 'active' || verdict === 'unknown') {
      if (status === 'running') blockingRunning++;
      else if (status === 'queued') blockingQueued++;
      if (verdict === 'unknown') {
        const lastMs = isPlainObject(row) ? maxTaskTimeMs(row.lastActivityAt, row.startedAt) : null;
        const isOld =
          lastMs !== null &&
          (instanceStartMs !== null
            ? lastMs < instanceStartMs
            : Number.isFinite(nowMs) && nowMs - lastMs >= suspectedStaleAgeMs);
        if (isOld) {
          const rowId =
            isPlainObject(row) && typeof row.id === 'string' && row.id.trim()
              ? row.id
              : isPlainObject(row) && typeof row.id === 'number' && Number.isFinite(row.id)
                ? String(row.id)
                : null;
          unclassifiedOldIds.push(rowId ?? `#${i}`);
          if (isPlainObject(row) && row.externalExecutionOwner === true) {
            hasExternalOwnerReason = true;
          } else if (rowId === null) {
            hasMissingIdReason = true;
          }
        }
      }
    }
  }

  const usedRunningStale = Math.min(safeReportedRunning, staleRunning);
  const usedQueuedStale = Math.min(safeReportedQueued, staleQueued);
  let remRunning = safeReportedRunning - usedRunningStale;
  let remQueued = safeReportedQueued - usedQueuedStale;
  const excessStale =
    staleRunning - usedRunningStale + (staleQueued - usedQueuedStale) + staleOther;
  const deductRunning = Math.min(remRunning, excessStale);
  remRunning -= deductRunning;
  const deductQueued = Math.min(remQueued, excessStale - deductRunning);
  remQueued -= deductQueued;

  let runningTasks = Math.max(remRunning, blockingRunning);
  const queuedTasks = Math.max(remQueued, blockingQueued);
  // Fold blocking rows with other statuses (e.g. live dispatched or unknown)
  // into runningTasks so idle-status never reports idle: false with zero counts.
  const shortfall = Math.max(0, classified.drainCount - (runningTasks + queuedTasks));
  runningTasks += shortfall;

  let unclassifiedDiagnostic = null;
  if (classified.drainCount > 0 && registryUnavailableReason && taskList.length === 0) {
    unclassifiedDiagnostic = {
      code: STALE_TASKS_UNCLASSIFIED_CODE,
      count: classified.drainCount,
      blockingCount: classified.drainCount,
      reason: registryUnavailableReason,
      message:
        `${classified.drainCount} blocking task(s) could not be classified as stale ` +
        `(${registryUnavailableReason}) and continue to block the sidecar idle gate`,
    };
  } else if (classified.drainCount > 0 && unclassifiedOldIds.length > 0) {
    const reason =
      instanceStartMs === null
        ? 'instance-start-unresolved'
        : hasExternalOwnerReason
          ? 'external-execution-owner'
          : hasMissingIdReason
            ? 'missing-task-id'
            : 'unclassified-old-rows';
    const cappedIds = unclassifiedOldIds.slice(0, MAX_DIAGNOSTIC_STALE_IDS);
    const overflow = unclassifiedOldIds.length - cappedIds.length;
    const idSummary =
      overflow > 0 ? `${cappedIds.join(', ')} (+${overflow} more)` : cappedIds.join(', ');
    unclassifiedDiagnostic = {
      code: STALE_TASKS_UNCLASSIFIED_CODE,
      count: unclassifiedOldIds.length,
      blockingCount: classified.drainCount,
      reason,
      taskIds: cappedIds,
      message:
        `${unclassifiedOldIds.length} old blocking task row(s) could not be classified as stale ` +
        `(${reason}) and continue to block the sidecar idle gate: ${idSummary}`,
    };
  }

  return {
    runningTasks,
    queuedTasks,
    reportedRunning: safeReportedRunning,
    reportedQueued: safeReportedQueued,
    drainCount: classified.drainCount,
    staleTasks: accountedStaleIds.length,
    staleTaskIds: accountedStaleIds.slice(0, MAX_DIAGNOSTIC_STALE_IDS),
    staleOnly: classified.staleOnly,
    diagnostic: classified.diagnostic,
    unclassifiedDiagnostic,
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
  const staleCount =
    typeof diagnostic.staleCount === 'number' ? diagnostic.staleCount : diagnostic.staleIds.length;
  const cappedIds = diagnostic.staleIds.slice(0, MAX_DIAGNOSTIC_STALE_IDS);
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
    staleCount,
    staleIds: cappedIds,
    ...(drainCount !== undefined ? { drainCount } : {}),
    ...(staleOnly !== undefined ? { staleOnly } : {}),
    message: diagnostic.message,
  });
  return true;
}

/**
 * Emit a structured warning when old or unreadable blocking rows keep blocking
 * the sidecar idle gate because stale classification was not possible.
 */
export function emitUnclassifiedDrainDiagnostic(source, { logger = log, context = 'drain' } = {}) {
  const diagnostic =
    source && typeof source === 'object' && 'unclassifiedDiagnostic' in source
      ? source.unclassifiedDiagnostic
      : source;
  if (!diagnostic || typeof diagnostic.count !== 'number' || diagnostic.count <= 0) {
    return false;
  }
  const cappedIds = Array.isArray(diagnostic.taskIds)
    ? diagnostic.taskIds.slice(0, MAX_DIAGNOSTIC_STALE_IDS)
    : null;
  logger.warn('blocking drain tasks could not be classified as stale', {
    code: diagnostic.code || STALE_TASKS_UNCLASSIFIED_CODE,
    context,
    count: diagnostic.count,
    ...(typeof diagnostic.blockingCount === 'number'
      ? { blockingCount: diagnostic.blockingCount }
      : {}),
    reason: diagnostic.reason || 'unknown',
    ...(cappedIds && cappedIds.length > 0 ? { taskIds: cappedIds } : {}),
    message: diagnostic.message,
  });
  return true;
}

/** Stable deduplication key for either stale or unclassified drain diagnostics. */
export function diagnosticDedupKey(diagnostic) {
  if (!diagnostic || typeof diagnostic !== 'object') return '';
  if (Array.isArray(diagnostic.staleIds) && diagnostic.staleIds.length > 0) {
    const count =
      typeof diagnostic.staleCount === 'number'
        ? diagnostic.staleCount
        : diagnostic.staleIds.length;
    return `${diagnostic.code || STALE_TASKS_DIAGNOSTIC_CODE}:${count}:${diagnostic.staleIds.slice(0, MAX_DIAGNOSTIC_STALE_IDS).join(',')}`;
  }
  if (typeof diagnostic.count === 'number' && diagnostic.count > 0) {
    const ids = Array.isArray(diagnostic.taskIds)
      ? diagnostic.taskIds.slice(0, MAX_DIAGNOSTIC_STALE_IDS).join(',')
      : '';
    return `${diagnostic.code || STALE_TASKS_UNCLASSIFIED_CODE}:${diagnostic.reason || 'unknown'}:${diagnostic.count}:${ids}`;
  }
  return '';
}

/**
 * Shared deduplicator for stale and unclassified idle-gate diagnostic warnings.
 * Tracks each channel independently and clears a channel when it disappears so
 * a subsequent re-occurrence emits again.
 */
export function createDrainDiagnosticDeduper() {
  let lastStaleKey = '';
  let lastUnclassifiedKey = '';

  return {
    emit(source, { logger = log, context = 'drain' } = {}) {
      let emitted = false;
      const staleDiag = source?.diagnostic ?? source?.drainDiagnostic ?? null;
      const staleKey = diagnosticDedupKey(staleDiag);
      if (!staleKey) {
        lastStaleKey = '';
      } else if (staleKey !== lastStaleKey) {
        lastStaleKey = staleKey;
        const drainCount = typeof source?.drainCount === 'number' ? source.drainCount : undefined;
        const staleOnly =
          typeof source?.staleOnly === 'boolean'
            ? source.staleOnly
            : typeof source?.staleTasksOnly === 'boolean'
              ? source.staleTasksOnly
              : undefined;
        if (
          emitStaleDrainDiagnostic(
            {
              diagnostic: staleDiag,
              ...(drainCount !== undefined ? { drainCount } : {}),
              ...(staleOnly !== undefined ? { staleOnly } : {}),
            },
            { logger, context },
          )
        ) {
          emitted = true;
        }
      }

      const unclassifiedDiag = source?.unclassifiedDiagnostic ?? null;
      const unclassifiedKey = diagnosticDedupKey(unclassifiedDiag);
      if (!unclassifiedKey) {
        lastUnclassifiedKey = '';
      } else if (unclassifiedKey !== lastUnclassifiedKey) {
        lastUnclassifiedKey = unclassifiedKey;
        if (
          emitUnclassifiedDrainDiagnostic(
            { unclassifiedDiagnostic: unclassifiedDiag },
            { logger, context },
          )
        ) {
          emitted = true;
        }
      }

      return emitted;
    },
    reset() {
      lastStaleKey = '';
      lastUnclassifiedKey = '';
    },
  };
}
