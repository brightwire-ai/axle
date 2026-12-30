import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { STALE_TASKS_DIAGNOSTIC_CODE } from '../src/drain-task-classify.js';
import { emitStaleDrainDiagnostic } from '../src/drain-tasks.js';
import { Gateway, GatewayRpc } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import { idleStatusResponse, readIdleView } from '../src/idle.js';
import { log } from '../src/log.js';
import { FakeGateway } from './fake_gateway.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, 'fixtures', 'session-store-2026.10.35.json'), 'utf8'),
);

const INSTANCE_START = '2026-06-01T00:00:00.000Z';
const INSTANCE_START_MS = Date.parse(INSTANCE_START);
const MONTHS_BEFORE_MS = Date.parse('2026-02-10T08:00:00.000Z');
const AFTER_START_MS = Date.parse('2026-06-01T00:05:00.000Z');
const NOW_MS = Date.parse('2026-06-01T00:10:00.000Z');

const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

function makeStateFixture(t, { tasks = [], boots = [] } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'drain-shutdown-'));
  const dbDir = join(stateDir, 'runtime', 'state');
  mkdirSync(dbDir, { recursive: true });
  const dbPath = join(dbDir, 'openclaw.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const gatewaySchema = fixture.stores.gateway.schema;
    db.exec('BEGIN;');
    for (const entry of gatewaySchema.master) {
      if (
        entry.sql === null ||
        entry.name.startsWith('sqlite_') ||
        gatewaySchema.shadowTables.includes(entry.name)
      ) {
        continue;
      }
      db.exec(entry.sql);
    }
    db.exec(`PRAGMA user_version = ${Number(fixture.stores.gateway.userVersion)};`);
    const insertTask = db.prepare(`
      INSERT INTO task_runs (
        task_id, runtime, task_kind, source_id, requester_session_key,
        owner_key, scope_kind, child_session_key, parent_flow_id, parent_task_id,
        agent_id, requester_agent_id, run_id, execution_owner_host,
        execution_owner_pid, execution_owner_start_identity, label, task,
        status, delivery_status, notify_policy, created_at, started_at,
        ended_at, last_event_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of tasks) {
      insertTask.run(
        row.task_id,
        row.runtime ?? 'subagent',
        row.task_kind ?? 'subagent',
        row.source_id ?? null,
        row.requester_session_key ?? 'agent:main:main',
        row.owner_key ?? 'agent:main:main',
        row.scope_kind ?? 'session',
        row.child_session_key ?? `agent:main:subagent:${row.task_id}`,
        row.parent_flow_id ?? null,
        row.parent_task_id ?? null,
        row.agent_id ?? 'main',
        row.requester_agent_id ?? 'main',
        row.run_id ?? `run-${row.task_id}`,
        row.execution_owner_host ?? null,
        row.execution_owner_pid ?? null,
        row.execution_owner_start_identity ?? null,
        row.label ?? `label-${row.task_id}`,
        row.task ?? `task-${row.task_id}`,
        row.status ?? 'running',
        row.delivery_status ?? 'pending',
        row.notify_policy ?? 'announce',
        row.created_at ?? MONTHS_BEFORE_MS,
        row.started_at ?? MONTHS_BEFORE_MS,
        row.ended_at ?? null,
        row.last_event_at ?? MONTHS_BEFORE_MS,
      );
    }
    const insertBoot = db.prepare(`
      INSERT INTO gateway_boot_lifecycle (
        boot_id, pid, started_at_ms, completed_at_ms, outcome, startup_reason, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const boot of boots) {
      insertBoot.run(
        boot.boot_id,
        boot.pid ?? 42,
        boot.started_at_ms,
        boot.completed_at_ms ?? boot.started_at_ms + 1000,
        boot.outcome ?? 'ready',
        boot.startup_reason ?? 'normal',
        boot.reason ?? null,
      );
    }
    db.exec('COMMIT;');
  } finally {
    db.close();
  }
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });
  return { stateDir, dbPath };
}

function readTaskStatus(dbPath, taskId) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT task_id, status, ended_at FROM task_runs WHERE task_id = ?')
      .get(taskId);
  } finally {
    db.close();
  }
}

function updateTaskRow(dbPath, taskId, status, endedAt = NOW_MS) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare('UPDATE task_runs SET status = ?, ended_at = ? WHERE task_id = ?').run(
      status,
      endedAt,
      taskId,
    );
  } finally {
    db.close();
  }
}

function makeLogger() {
  const entries = [];
  return {
    entries,
    debug(msg, fields) {
      entries.push({ level: 'debug', msg, fields });
    },
    info(msg, fields) {
      entries.push({ level: 'info', msg, fields });
    },
    warn(msg, fields) {
      entries.push({ level: 'warn', msg, fields });
    },
    error(msg, fields) {
      entries.push({ level: 'error', msg, fields });
    },
  };
}

function makeClock(start = NOW_MS) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  };
}

function makeGateway({
  fake,
  stateDir = '',
  gatewayVersionFile = '',
  procRoot = '/proc',
  now = () => NOW_MS,
}) {
  const rpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: fake.socketClass(),
    timeoutMs: 2000,
    stateDir,
    gatewayVersionFile,
    procRoot,
    now,
  });
  return new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    procRoot,
    rpc,
  });
}

test('stale-only: shutdown, waitForIdle, restart, and idle-status exclude stale rows and preserve history', async (t) => {
  const secretMarker = 'SECRET_PROMPT_MARKER_DO_NOT_LEAK';
  const labelMarker = 'LABEL_CONTENT_MARKER_DO_NOT_LEAK';
  const { stateDir, dbPath } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'stale-subagent-1',
        runtime: 'subagent',
        task_kind: 'subagent',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
        task: secretMarker,
        label: labelMarker,
      },
    ],
  });
  const fake = new FakeGateway({
    sessions: [],
    taskCounts: { running: 1, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();
  const clock = makeClock();

  const gate = await gateway.waitForIdle({
    idleWaitSeconds: 600,
    pollMs: 5000,
    logger,
    ...clock,
  });
  assert.equal(gate.idle, true);
  assert.equal(gate.polls, 1);
  assert.equal(gate.waitedMs, 0);
  assert.equal(gate.activity.drainCount, 0);
  assert.equal(gate.activity.runningTasks, 0);
  assert.equal(gate.activity.staleTasks, 1);
  assert.deepEqual(gate.activity.staleTaskIds, ['stale-subagent-1']);
  assert.equal(gate.diagnostic.code, STALE_TASKS_DIAGNOSTIC_CODE);

  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0].level, 'warn');
  assert.equal(logger.entries[0].fields.code, STALE_TASKS_DIAGNOSTIC_CODE);
  assert.equal(logger.entries[0].fields.staleCount, 1);
  assert.deepEqual(logger.entries[0].fields.staleIds, ['stale-subagent-1']);
  assert.match(logger.entries[0].fields.message, /1 persisted nonterminal task row/);
  assert.doesNotMatch(JSON.stringify(logger.entries), /SECRET_PROMPT_MARKER|LABEL_CONTENT_MARKER/);

  let signaled = null;
  gateway.findPid = async () => 999;
  gateway.signalRestart = async (pid, sig) => {
    signaled = { pid, sig };
  };
  gateway.waitHealthy = async () => ({ healthy: true, sawDown: true });
  const handlers = createHandlers({
    config: { restart: { mode: 'signal', idleWaitSeconds: 600, gracePeriodSeconds: 60 } },
    gateway,
    kube: {},
    state: { paused: false, lastRestart: null },
    idleSampler: null,
  });
  const restartResult = await handlers.restart({
    params: { requireIdle: true, idleWaitSeconds: 600 },
    reason: 'pack rollout',
    ticket: 't-1',
    requester: 'ops',
  });
  assert.equal(restartResult.__status, undefined);
  assert.deepEqual(signaled, { pid: 999, sig: 'SIGUSR1' });

  const viewLogger = makeLogger();
  const view = await readIdleView({ gateway, now: () => NOW_MS, logger: viewLogger });
  assert.equal(view.idle, true);
  assert.equal(view.drainCount, 0);
  assert.equal(view.runningTasks, 0);
  assert.equal(view.staleTasks, 1);
  assert.deepEqual(view.staleTaskIds, ['stale-subagent-1']);
  assert.equal(view.drainDiagnostic.code, STALE_TASKS_DIAGNOSTIC_CODE);
  assert.doesNotMatch(JSON.stringify(view), /SECRET_PROMPT_MARKER|LABEL_CONTENT_MARKER/);
  assert.equal(viewLogger.entries.length, 1);

  const httpRes = await idleStatusResponse({
    remoteAddress: '127.0.0.1',
    method: 'GET',
    gateway,
    now: () => NOW_MS,
    logger: makeLogger(),
  });
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body.idle, true);
  assert.equal(httpRes.body.drainCount, 0);
  assert.equal(httpRes.body.staleTasks, 1);
  assert.deepEqual(httpRes.body.staleTaskIds, ['stale-subagent-1']);
  assert.equal(httpRes.body.drainDiagnostic.code, STALE_TASKS_DIAGNOSTIC_CODE);
  assert.doesNotMatch(JSON.stringify(httpRes.body), /SECRET_PROMPT_MARKER|LABEL_CONTENT_MARKER/);

  // Audit history is preserved untouched.
  const persisted = readTaskStatus(dbPath, 'stale-subagent-1');
  assert.deepEqual(
    { task_id: persisted.task_id, status: persisted.status, ended_at: persisted.ended_at },
    { task_id: 'stale-subagent-1', status: 'running', ended_at: null },
  );
});

test('active-only: recent subagent row blocks shutdown until it finishes', async (t) => {
  const { stateDir, dbPath } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'active-1',
        status: 'running',
        created_at: AFTER_START_MS,
        started_at: AFTER_START_MS,
        last_event_at: AFTER_START_MS,
      },
    ],
  });
  const fake = new FakeGateway({
    sessions: [],
    taskCounts: { running: 1, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();

  const view = await readIdleView({ gateway, now: () => NOW_MS, logger });
  assert.equal(view.idle, false);
  assert.equal(view.drainCount, 1);
  assert.equal(view.runningTasks, 1);
  assert.equal(view.staleTasks, 0);
  assert.equal(view.drainDiagnostic, undefined);
  assert.equal(logger.entries.length, 0);

  const clock = makeClock();
  const timedOut = await gateway.waitForIdle({
    idleWaitSeconds: 5,
    pollMs: 5000,
    logger,
    ...clock,
  });
  assert.equal(timedOut.idle, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.activity.drainCount, 1);
  assert.equal(timedOut.diagnostic, undefined);

  const handlers = createHandlers({
    config: { restart: { mode: 'signal', idleWaitSeconds: 5, gracePeriodSeconds: 60 } },
    gateway,
    kube: {},
    state: { paused: false, lastRestart: null },
    idleSampler: null,
  });
  const rejected = await handlers.restart({
    params: { requireIdle: true, idleWaitSeconds: 0 },
    reason: 'rollout',
    ticket: 't-2',
    requester: 'ops',
  });
  assert.equal(rejected.__status, 'rejected');

  // Completing the task unblocks waitForIdle on the next poll.
  let sleepCalls = 0;
  const finishClock = {
    now: () => NOW_MS + sleepCalls * 5000,
    sleep: async () => {
      sleepCalls++;
      updateTaskRow(dbPath, 'active-1', 'succeeded');
      fake.taskCounts = { running: 0, queued: 0 };
    },
  };
  const finished = await gateway.waitForIdle({
    idleWaitSeconds: 60,
    pollMs: 5000,
    logger,
    ...finishClock,
  });
  assert.equal(finished.idle, true);
  assert.equal(finished.polls, 2);
  assert.equal(logger.entries.length, 0);
});

test('active-only: old timestamps with live matching session remain active', async (t) => {
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'old-but-live-key',
        child_session_key: 'agent:main:subagent:live-child',
        run_id: 'run-a',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
      {
        task_id: 'old-but-live-run',
        child_session_key: 'agent:main:subagent:other-child',
        run_id: 'run-live-id',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const fake = new FakeGateway({
    sessions: [
      { key: 'agent:main:subagent:live-child', hasActiveRun: true },
      { key: 'agent:main:main', activeRunIds: ['run-live-id'] },
    ],
    taskCounts: { running: 2, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();
  const view = await readIdleView({ gateway, now: () => NOW_MS, logger });
  assert.equal(view.idle, false);
  assert.equal(view.drainCount, 2);
  assert.equal(view.staleTasks, 0);
  assert.equal(logger.entries.length, 0);
});

test('active-only: live channel turn with zero tasks keeps gateway busy', async (t) => {
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [],
  });
  const fake = new FakeGateway({
    sessions: [{ key: 'agent:main:channel:room-1', hasActiveRun: true }],
    taskCounts: { running: 0, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir });
  const view = await readIdleView({ gateway, now: () => NOW_MS, logger: makeLogger() });
  assert.equal(view.idle, false);
  assert.equal(view.activeRuns, 1);
  assert.equal(view.drainCount, 0);
  assert.equal(view.staleTasks, 0);
});

test('mixed active and stale: counts only active, emits deduplicated diagnostic, finishes when active ends', async (t) => {
  const { stateDir, dbPath } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'stale-1',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
      {
        task_id: 'active-1',
        status: 'running',
        created_at: AFTER_START_MS,
        started_at: AFTER_START_MS,
        last_event_at: AFTER_START_MS,
      },
    ],
  });
  const fake = new FakeGateway({
    sessions: [],
    taskCounts: { running: 2, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();

  let polls = 0;
  const clock = {
    now: () => NOW_MS + polls * 5000,
    sleep: async () => {
      polls++;
      if (polls === 2) {
        updateTaskRow(dbPath, 'active-1', 'succeeded');
        fake.taskCounts = { running: 1, queued: 0 };
      }
    },
  };

  const gate = await gateway.waitForIdle({
    idleWaitSeconds: 60,
    pollMs: 5000,
    logger,
    ...clock,
  });
  assert.equal(gate.idle, true);
  assert.equal(gate.polls, 3);
  assert.equal(gate.activity.drainCount, 0);
  assert.equal(gate.activity.runningTasks, 0);
  assert.equal(gate.activity.staleTasks, 1);
  assert.deepEqual(gate.activity.staleTaskIds, ['stale-1']);
  assert.equal(gate.diagnostic.code, STALE_TASKS_DIAGNOSTIC_CODE);

  // Deduplicated across consecutive polls with the same staleIds.
  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0].level, 'warn');
  assert.equal(logger.entries[0].fields.staleCount, 1);
  assert.deepEqual(logger.entries[0].fields.staleIds, ['stale-1']);

  // Stale row remains persisted in history.
  const staleRow = readTaskStatus(dbPath, 'stale-1');
  assert.equal(staleRow.status, 'running');
});

test('RPC task rows and instanceStartedAt fallbacks (startedAt, uptimeMs, version stamp)', async (t) => {
  // 1. status.tasks.records + status.startedAt
  const fakeStartedAt = new FakeGateway({
    instanceStartedAt: INSTANCE_START,
    taskCounts: { running: 1, queued: 0 },
    tasks: [
      {
        id: 'rpc-stale-1',
        status: 'running',
        startedAt: MONTHS_BEFORE_MS,
        lastEventAt: MONTHS_BEFORE_MS,
      },
    ],
  });
  const gwStartedAt = makeGateway({ fake: fakeStartedAt });
  const logger1 = makeLogger();
  const view1 = await readIdleView({ gateway: gwStartedAt, now: () => NOW_MS, logger: logger1 });
  assert.equal(view1.idle, true);
  assert.equal(view1.drainCount, 0);
  assert.equal(view1.staleTasks, 1);
  assert.deepEqual(view1.staleTaskIds, ['rpc-stale-1']);
  assert.equal(logger1.entries.length, 1);

  // 2. status.uptimeMs fallback
  const fakeUptime = new FakeGateway({
    uptimeMs: NOW_MS - INSTANCE_START_MS,
    taskCounts: { running: 1, queued: 0 },
    tasks: [
      {
        id: 'rpc-stale-uptime',
        status: 'running',
        startedAt: MONTHS_BEFORE_MS,
        lastEventAt: MONTHS_BEFORE_MS,
      },
    ],
  });
  const gwUptime = makeGateway({ fake: fakeUptime, now: () => NOW_MS });
  const view2 = await readIdleView({ gateway: gwUptime, now: () => NOW_MS, logger: makeLogger() });
  assert.equal(view2.idle, true);
  assert.equal(view2.staleTasks, 1);
  assert.deepEqual(view2.staleTaskIds, ['rpc-stale-uptime']);

  // 3. Verified gateway-version.json recordedAt fallback when gateway_boot_lifecycle is empty
  const { stateDir } = makeStateFixture(t, {
    boots: [],
    tasks: [
      {
        task_id: 'stamp-stale-1',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const verFile = join(stateDir, 'gateway-version.json');
  writeFileSync(
    verFile,
    JSON.stringify({
      version: '2026.10.35',
      recordedAt: INSTANCE_START,
    }),
  );
  const fakeStamp = new FakeGateway({
    sessions: [],
    taskCounts: { running: 1, queued: 0 },
  });
  const gwStamp = makeGateway({ fake: fakeStamp, stateDir, gatewayVersionFile: verFile });
  const view3 = await readIdleView({ gateway: gwStamp, now: () => NOW_MS, logger: makeLogger() });
  assert.equal(view3.idle, true);
  assert.equal(view3.staleTasks, 1);
  assert.deepEqual(view3.staleTaskIds, ['stamp-stale-1']);
});

test('fail-closed: missing instanceStartedAt, missing SQLite DB, and partial row lists keep blocking', async (t) => {
  // 1. Missing instanceStartedAt
  const { stateDir } = makeStateFixture(t, {
    boots: [],
    tasks: [
      {
        task_id: 'unknown-start-1',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const fake1 = new FakeGateway({ taskCounts: { running: 1, queued: 0 } });
  const gw1 = makeGateway({ fake: fake1, stateDir });
  const logger1 = makeLogger();
  const view1 = await readIdleView({ gateway: gw1, now: () => NOW_MS, logger: logger1 });
  assert.equal(view1.idle, false);
  assert.equal(view1.drainCount, 1);
  assert.equal(view1.staleTasks, 0);
  assert.equal(logger1.entries.length, 0);

  // 2. Missing SQLite DB
  const missingDir = mkdtempSync(join(tmpdir(), 'drain-missing-'));
  t.after(() => rmSync(missingDir, { recursive: true, force: true }));
  const fake2 = new FakeGateway({ taskCounts: { running: 2, queued: 0 } });
  const gw2 = makeGateway({ fake: fake2, stateDir: missingDir });
  const logger2 = makeLogger();
  const view2 = await readIdleView({ gateway: gw2, now: () => NOW_MS, logger: logger2 });
  assert.equal(view2.idle, false);
  assert.equal(view2.drainCount, 2);
  assert.equal(view2.staleTasks, 0);
  assert.equal(logger2.entries.length, 0);

  // 3. Partial row list (3 reported, 1 stale listed -> 2 unseen remain blocking, diagnostic emitted)
  const partial = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'partial-stale-1',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const fake3 = new FakeGateway({ taskCounts: { running: 3, queued: 0 } });
  const gw3 = makeGateway({ fake: fake3, stateDir: partial.stateDir });
  const logger3 = makeLogger();
  const view3 = await readIdleView({ gateway: gw3, now: () => NOW_MS, logger: logger3 });
  assert.equal(view3.idle, false);
  assert.equal(view3.drainCount, 2);
  assert.equal(view3.staleTasks, 1);
  assert.deepEqual(view3.staleTaskIds, ['partial-stale-1']);
  assert.equal(logger3.entries.length, 1);
  assert.equal(logger3.entries[0].fields.staleCount, 1);
});

test('emitStaleDrainDiagnostic writes structured JSON warning via real log', () => {
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const emitted = emitStaleDrainDiagnostic(
      {
        drainCount: 0,
        staleOnly: true,
        diagnostic: {
          code: STALE_TASKS_DIAGNOSTIC_CODE,
          staleIds: ['stale-a', 'stale-b'],
          message:
            '2 persisted nonterminal task row(s) from an earlier gateway instance are excluded from the drain count and kept in history: stale-a, stale-b',
        },
      },
      { logger: log, context: 'wait-for-idle' },
    );
    assert.equal(emitted, true);
    assert.equal(emitStaleDrainDiagnostic(null, { logger: log }), false);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(chunks.length, 1);
  const parsed = JSON.parse(chunks[0]);
  assert.equal(parsed.level, 'warn');
  assert.equal(parsed.code, STALE_TASKS_DIAGNOSTIC_CODE);
  assert.equal(parsed.context, 'wait-for-idle');
  assert.equal(parsed.staleCount, 2);
  assert.deepEqual(parsed.staleIds, ['stale-a', 'stale-b']);
  assert.equal(parsed.drainCount, 0);
  assert.equal(parsed.staleOnly, true);
  assert.match(parsed.message, /2 persisted nonterminal task row/);
});
