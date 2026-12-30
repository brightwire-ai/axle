import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_DIAGNOSTIC_STALE_IDS,
  STALE_TASKS_DIAGNOSTIC_CODE,
} from '../src/drain-task-classify.js';
import {
  emitStaleDrainDiagnostic,
  readPersistedTaskSnapshot,
  resolveInstanceStartedAt,
  STALE_TASKS_UNCLASSIFIED_CODE,
  summarizeDrainTasks,
} from '../src/drain-tasks.js';
import { Gateway, GatewayRpc } from '../src/gateway.js';
import { createHandlers } from '../src/handlers.js';
import { createIdleSamplerProbe, idleStatusResponse, readIdleView } from '../src/idle.js';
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

function makeStateFixture(t, { tasks = [], subagentRuns = [], boots = [] } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'drain-idle-gate-'));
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
    const insertSubagent = db.prepare(`
      INSERT INTO subagent_runs (
        run_id, child_session_key, controller_session_key, controller_store_path,
        requester_session_key, requester_store_path, created_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const sub of subagentRuns) {
      insertSubagent.run(
        sub.run_id,
        sub.child_session_key ?? `agent:main:subagent:${sub.run_id}`,
        sub.controller_session_key ?? null,
        sub.controller_store_path ?? null,
        sub.requester_session_key ?? 'agent:main:main',
        sub.requester_store_path ?? null,
        sub.created_at ?? MONTHS_BEFORE_MS,
        typeof sub.payload_json === 'string' ? sub.payload_json : JSON.stringify(sub.payload ?? {}),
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

test('stale-only: waitForIdle, restart directive, and idle-status exclude stale rows and preserve history', async (t) => {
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

  // Subsequent idle-status reads on the same gateway deduplicate the warning.
  const httpRes = await idleStatusResponse({
    remoteAddress: '127.0.0.1',
    method: 'GET',
    gateway,
    now: () => NOW_MS,
    logger: viewLogger,
  });
  assert.equal(httpRes.status, 200);
  assert.equal(httpRes.body.idle, true);
  assert.equal(httpRes.body.drainCount, 0);
  assert.equal(httpRes.body.staleTasks, 1);
  assert.deepEqual(httpRes.body.staleTaskIds, ['stale-subagent-1']);
  assert.equal(httpRes.body.drainDiagnostic.code, STALE_TASKS_DIAGNOSTIC_CODE);
  assert.doesNotMatch(JSON.stringify(httpRes.body), /SECRET_PROMPT_MARKER|LABEL_CONTENT_MARKER/);
  assert.equal(viewLogger.entries.length, 1);

  // Audit history is preserved untouched.
  const persisted = readTaskStatus(dbPath, 'stale-subagent-1');
  assert.deepEqual(
    { task_id: persisted.task_id, status: persisted.status, ended_at: persisted.ended_at },
    { task_id: 'stale-subagent-1', status: 'running', ended_at: null },
  );
});

test('queued-stale row is excluded from queuedTasks and drainCount', async (t) => {
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'stale-queued-1',
        status: 'queued',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const fake = new FakeGateway({ taskCounts: { running: 0, queued: 1 } });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();
  const view = await readIdleView({ gateway, now: () => NOW_MS, logger });
  assert.equal(view.idle, true);
  assert.equal(view.runningTasks, 0);
  assert.equal(view.queuedTasks, 0);
  assert.equal(view.drainCount, 0);
  assert.equal(view.staleTasks, 1);
  assert.deepEqual(view.staleTaskIds, ['stale-queued-1']);
  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0].fields.code, STALE_TASKS_DIAGNOSTIC_CODE);
});

test('idle gateway (running: 0, queued: 0) skips persisted reads, stays idle, and emits no warnings', async (t) => {
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'task-active-1',
        status: 'running',
        created_at: AFTER_START_MS,
        started_at: AFTER_START_MS,
        last_event_at: AFTER_START_MS,
      },
      {
        task_id: 'task-unknown-ext',
        status: 'running',
        execution_owner_host: 'worker-node-2',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
      {
        task_id: 'task-stale-1',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
    subagentRuns: [
      {
        run_id: 'sub-active-idle',
        created_at: AFTER_START_MS,
        payload: { execution: { status: 'running', startedAt: AFTER_START_MS } },
      },
      {
        run_id: 'sub-unknown-bad-json',
        created_at: MONTHS_BEFORE_MS,
        payload_json: '{bad',
      },
      {
        run_id: 'sub-unknown-array',
        created_at: MONTHS_BEFORE_MS,
        payload_json: '[]',
      },
      {
        run_id: 'sub-unknown-empty',
        created_at: MONTHS_BEFORE_MS,
        payload_json: '{}',
      },
      {
        run_id: 'sub-stale-idle',
        created_at: MONTHS_BEFORE_MS,
        payload: { status: 'running', startedAt: MONTHS_BEFORE_MS, lastEventAt: MONTHS_BEFORE_MS },
      },
      {
        run_id: 'sub-terminal-looking',
        created_at: MONTHS_BEFORE_MS,
        payload: { endedAt: MONTHS_BEFORE_MS + 1000, outcome: 'ok' },
      },
    ],
  });

  const fake = new FakeGateway({
    sessions: [],
    taskCounts: { running: 0, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();

  const view = await readIdleView({ gateway, now: () => NOW_MS, logger });
  assert.equal(view.idle, true);
  assert.equal(view.runningTasks, 0);
  assert.equal(view.queuedTasks, 0);
  assert.equal(view.drainCount, 0);
  assert.equal(view.staleTasks, 0);
  assert.equal(view.drainDiagnostic, undefined);
  assert.equal(view.unclassifiedDiagnostic, undefined);
  assert.equal(logger.entries.length, 0);

  const gate = await gateway.waitForIdle({
    idleWaitSeconds: 60,
    pollMs: 5000,
    logger,
    ...makeClock(),
  });
  assert.equal(gate.idle, true);
  assert.equal(gate.polls, 1);
  assert.equal(gate.activity.drainCount, 0);
  assert.equal(gate.activity.runningTasks, 0);
  assert.equal(gate.activity.queuedTasks, 0);
  assert.equal(gate.activity.staleTasks, 0);
  assert.equal(gate.diagnostic, undefined);
  assert.equal(gate.unclassifiedDiagnostic, undefined);
  assert.equal(logger.entries.length, 0);

  // Confirm persisted registry reader is never invoked when reported total is 0.
  let registryReads = 0;
  const spyRpc = new GatewayRpc({
    url: 'http://127.0.0.1:3737',
    token: 'gw-token',
    WebSocketImpl: fake.socketClass(),
    timeoutMs: 2000,
    readTaskRegistry: async () => {
      registryReads++;
      return { tasks: [], instanceStartedAt: INSTANCE_START_MS, reason: null };
    },
    now: () => NOW_MS,
  });
  const spyGw = new Gateway({
    url: 'http://127.0.0.1:3737',
    processMatch: 'x',
    fetchImpl: okFetch,
    rpc: spyRpc,
  });
  const spyView = await readIdleView({ gateway: spyGw, now: () => NOW_MS, logger });
  assert.equal(spyView.idle, true);
  assert.equal(registryReads, 0);
  assert.equal(logger.entries.length, 0);

  // Missing SQLite file also emits no warning when the gateway reports 0 tasks.
  const missingDir = mkdtempSync(join(tmpdir(), 'drain-idle-missing-'));
  t.after(() => rmSync(missingDir, { recursive: true, force: true }));
  const missingGw = makeGateway({ fake, stateDir: missingDir });
  const missingView = await readIdleView({ gateway: missingGw, now: () => NOW_MS, logger });
  assert.equal(missingView.idle, true);
  assert.equal(missingView.drainCount, 0);
  assert.equal(logger.entries.length, 0);

  // Defense-in-depth: passing persisted snapshot rows to summarizeDrainTasks
  // with reported 0/0 still stays idle with no warnings.
  const snap = await readPersistedTaskSnapshot({ stateDir });
  assert.ok(Array.isArray(snap.tasks) && snap.tasks.length > 0);
  const direct = summarizeDrainTasks({
    tasks: snap.tasks,
    instanceStartedAt: snap.instanceStartedAt,
    reportedRunning: 0,
    reportedQueued: 0,
    nowMs: NOW_MS,
  });
  assert.equal(direct.drainCount, 0);
  assert.equal(direct.runningTasks, 0);
  assert.equal(direct.queuedTasks, 0);
  assert.equal(direct.staleTasks, 0);
  assert.equal(direct.diagnostic, null);
  assert.equal(direct.unclassifiedDiagnostic, null);
});

test('subagent_runs stale rows never clear unrelated live reported tasks; active, unknown, non-object, and statusless payloads fail closed', async (t) => {
  const secretMarker = 'SUBAGENT_SECRET_PROMPT_MARKER';

  // 1. Stale subagent_runs row alone must NOT clear an unrelated live reported task.
  const staleSubOnlyFixture = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [],
    subagentRuns: [
      {
        run_id: 'sub-stale-unconfirmed',
        created_at: MONTHS_BEFORE_MS,
        payload: {
          status: 'running',
          startedAt: MONTHS_BEFORE_MS,
          lastEventAt: MONTHS_BEFORE_MS,
          task: secretMarker,
          label: 'SUBAGENT_LABEL_MARKER',
        },
      },
    ],
  });
  const staleSubLogger = makeLogger();
  const staleSubGw = makeGateway({
    fake: new FakeGateway({ taskCounts: { running: 1, queued: 0 } }),
    stateDir: staleSubOnlyFixture.stateDir,
  });
  const staleSubView = await readIdleView({
    gateway: staleSubGw,
    now: () => NOW_MS,
    logger: staleSubLogger,
  });
  assert.equal(staleSubView.idle, false);
  assert.equal(staleSubView.drainCount, 1);
  assert.equal(staleSubView.runningTasks, 1);
  assert.equal(staleSubView.queuedTasks, 0);
  assert.equal(staleSubView.staleTasks, 0);
  assert.equal(staleSubView.drainDiagnostic, undefined);
  assert.equal(staleSubLogger.entries.length, 0);

  // 2. With 1 stale task_runs row + 1 duplicate subagent_runs row + 1 extra stale
  //    subagent_runs row + 1 terminal subagent_runs row:
  //    - reportedRunning: 2 leaves 1 live unseen task blocking (sub-stale-1 cannot clear it).
  //    - reportedRunning: 1 is fully accounted for by task-dup-1 -> idle: true.
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'task-dup-1',
        run_id: 'sub-dup',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
    subagentRuns: [
      {
        run_id: 'sub-dup',
        created_at: MONTHS_BEFORE_MS,
        payload: { status: 'running', prompt: secretMarker },
      },
      {
        run_id: 'sub-stale-1',
        created_at: MONTHS_BEFORE_MS,
        payload: {
          status: 'running',
          startedAt: MONTHS_BEFORE_MS,
          lastEventAt: MONTHS_BEFORE_MS,
          task: secretMarker,
          label: 'SUBAGENT_LABEL_MARKER',
        },
      },
      {
        run_id: 'sub-terminal-1',
        created_at: MONTHS_BEFORE_MS,
        payload: {
          execution: { status: 'terminal', endedAt: MONTHS_BEFORE_MS + 1000 },
          task: secretMarker,
        },
      },
    ],
  });
  const fakeTwo = new FakeGateway({ taskCounts: { running: 2, queued: 0 } });
  const gwTwo = makeGateway({ fake: fakeTwo, stateDir });
  const loggerTwo = makeLogger();
  const viewTwo = await readIdleView({ gateway: gwTwo, now: () => NOW_MS, logger: loggerTwo });
  assert.equal(viewTwo.idle, false);
  assert.equal(viewTwo.drainCount, 1);
  assert.equal(viewTwo.runningTasks, 1);
  assert.equal(viewTwo.staleTasks, 1);
  assert.deepEqual(viewTwo.staleTaskIds, ['task-dup-1']);
  assert.doesNotMatch(
    JSON.stringify(viewTwo),
    /SUBAGENT_SECRET_PROMPT_MARKER|SUBAGENT_LABEL_MARKER/,
  );
  assert.doesNotMatch(
    JSON.stringify(loggerTwo.entries),
    /SUBAGENT_SECRET_PROMPT_MARKER|SUBAGENT_LABEL_MARKER/,
  );

  fakeTwo.taskCounts = { running: 1, queued: 0 };
  const viewOne = await readIdleView({ gateway: gwTwo, now: () => NOW_MS, logger: makeLogger() });
  assert.equal(viewOne.idle, true);
  assert.equal(viewOne.drainCount, 0);
  assert.equal(viewOne.runningTasks, 0);
  assert.equal(viewOne.staleTasks, 1);
  assert.deepEqual(viewOne.staleTaskIds, ['task-dup-1']);

  // 3. Recent nonterminal subagent_runs row keeps the idle gate busy.
  const activeFixture = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    subagentRuns: [
      {
        run_id: 'sub-active-1',
        created_at: AFTER_START_MS,
        payload: { execution: { status: 'running', startedAt: AFTER_START_MS } },
      },
    ],
  });
  const activeGw = makeGateway({
    fake: new FakeGateway({ taskCounts: { running: 1, queued: 0 } }),
    stateDir: activeFixture.stateDir,
  });
  const activeView = await readIdleView({
    gateway: activeGw,
    now: () => NOW_MS,
    logger: makeLogger(),
  });
  assert.equal(activeView.idle, false);
  assert.equal(activeView.drainCount, 1);
  assert.equal(activeView.staleTasks, 0);

  // 4. Malformed, non-object, and statusless payload_json all fail closed as unknown
  //    even when task_runs has a stale row accounting for reportedRunning.
  const badPayloads = [
    ['corrupt-json', '{not-valid-json'],
    ['json-array', '[]'],
    ['json-number', '123'],
    ['json-string', '"running"'],
    ['json-bool', 'true'],
    ['json-null', 'null'],
    ['empty-object', '{}'],
    [
      'statusless-object',
      JSON.stringify({ startedAt: MONTHS_BEFORE_MS, lastEventAt: MONTHS_BEFORE_MS }),
    ],
    ['empty-status', JSON.stringify({ status: '' })],
    ['non-string-status', JSON.stringify({ status: 42 })],
    ['object-status', JSON.stringify({ status: {} })],
  ];
  for (const [label, payloadJson] of badPayloads) {
    const badFixture = makeStateFixture(t, {
      boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
      tasks: [
        {
          task_id: `stale-for-${label}`,
          status: 'running',
          created_at: MONTHS_BEFORE_MS,
          started_at: MONTHS_BEFORE_MS,
          last_event_at: MONTHS_BEFORE_MS,
        },
      ],
      subagentRuns: [
        {
          run_id: `sub-${label}`,
          created_at: MONTHS_BEFORE_MS,
          payload_json: payloadJson,
        },
      ],
    });
    const badLogger = makeLogger();
    const badGw = makeGateway({
      fake: new FakeGateway({ taskCounts: { running: 1, queued: 0 } }),
      stateDir: badFixture.stateDir,
    });
    const badView = await readIdleView({
      gateway: badGw,
      now: () => NOW_MS,
      logger: badLogger,
    });
    assert.equal(badView.idle, false, `${label} must fail closed`);
    assert.equal(badView.drainCount, 1, `${label} drainCount`);
    assert.equal(badView.runningTasks, 1, `${label} runningTasks`);
    assert.equal(
      badView.unclassifiedDiagnostic?.code,
      STALE_TASKS_UNCLASSIFIED_CODE,
      `${label} unclassifiedDiagnostic`,
    );
    assert.ok(
      badLogger.entries.some((e) => e.fields?.code === STALE_TASKS_UNCLASSIFIED_CODE),
      `${label} logs stale-tasks-unclassified`,
    );
  }
});

test('active-only: recent subagent row blocks waitForIdle and restart directive until it finishes', async (t) => {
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

test('RPC task rows, empty RPC list fallback, and instanceStartedAt fallbacks', async (t) => {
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

  // 4. Empty status.tasks.list: [] with nonzero counts falls back to SQLite.
  const emptyListFixture = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'fallback-empty-list-1',
        status: 'running',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const fakeEmptyList = new FakeGateway({
    taskCounts: { running: 1, queued: 0 },
    tasks: [],
    tasksKey: 'list',
  });
  const gwEmptyList = makeGateway({ fake: fakeEmptyList, stateDir: emptyListFixture.stateDir });
  const view4 = await readIdleView({
    gateway: gwEmptyList,
    now: () => NOW_MS,
    logger: makeLogger(),
  });
  assert.equal(view4.idle, true);
  assert.equal(view4.drainCount, 0);
  assert.equal(view4.staleTasks, 1);
  assert.deepEqual(view4.staleTaskIds, ['fallback-empty-list-1']);
});

test('conflicting instance-start candidates choose the earliest (safest) timestamp', async (t) => {
  const earlierMs = Date.parse('2026-06-01T00:00:00.000Z');
  const betweenMs = Date.parse('2026-06-01T00:03:00.000Z');
  const laterMs = Date.parse('2026-06-01T00:06:00.000Z');

  assert.equal(
    resolveInstanceStartedAt({
      bootStartedAt: laterMs,
      statusPayload: { uptimeMs: NOW_MS - earlierMs },
      nowMs: NOW_MS,
    }),
    earlierMs,
  );
  assert.equal(
    resolveInstanceStartedAt({
      statusPayload: { startedAt: laterMs },
      versionStamp: { recordedAt: new Date(earlierMs).toISOString() },
      nowMs: NOW_MS,
    }),
    earlierMs,
  );

  // End-to-end: boot row is later than now - uptimeMs, task activity lies between.
  // Choosing the minimum keeps the task active instead of misclassifying it stale.
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-late', started_at_ms: laterMs }],
    tasks: [
      {
        task_id: 'between-candidates-1',
        status: 'running',
        created_at: betweenMs,
        started_at: betweenMs,
        last_event_at: betweenMs,
      },
    ],
  });
  const fake = new FakeGateway({
    uptimeMs: NOW_MS - earlierMs,
    taskCounts: { running: 1, queued: 0 },
  });
  const gateway = makeGateway({ fake, stateDir, now: () => NOW_MS });
  const logger = makeLogger();
  const view = await readIdleView({ gateway, now: () => NOW_MS, logger });
  assert.equal(view.idle, false);
  assert.equal(view.drainCount, 1);
  assert.equal(view.staleTasks, 0);
  assert.equal(logger.entries.length, 0);
});

test('fail-closed and stale-tasks-unclassified warning for unresolved start, missing/corrupt/tableless DB, and external owner', async (t) => {
  // 1. Missing instanceStartedAt with old row -> blocks and warns stale-tasks-unclassified.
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
  assert.equal(view1.unclassifiedDiagnostic.code, STALE_TASKS_UNCLASSIFIED_CODE);
  assert.equal(view1.unclassifiedDiagnostic.count, 1);
  assert.equal(view1.unclassifiedDiagnostic.reason, 'instance-start-unresolved');
  assert.equal(logger1.entries.length, 1);
  assert.equal(logger1.entries[0].level, 'warn');
  assert.equal(logger1.entries[0].fields.code, STALE_TASKS_UNCLASSIFIED_CODE);
  assert.equal(logger1.entries[0].fields.count, 1);
  assert.equal(logger1.entries[0].fields.reason, 'instance-start-unresolved');

  // 1b. Missing instanceStartedAt with recent row (< 1h old) -> blocks with NO unclassified warning.
  const recentUnknownFixture = makeStateFixture(t, {
    boots: [],
    tasks: [
      {
        task_id: 'recent-unknown-1',
        status: 'running',
        created_at: AFTER_START_MS,
        started_at: AFTER_START_MS,
        last_event_at: AFTER_START_MS,
      },
    ],
  });
  const recentUnknownLogger = makeLogger();
  const recentUnknownGw = makeGateway({
    fake: new FakeGateway({ taskCounts: { running: 1, queued: 0 } }),
    stateDir: recentUnknownFixture.stateDir,
  });
  const recentUnknownView = await readIdleView({
    gateway: recentUnknownGw,
    now: () => NOW_MS,
    logger: recentUnknownLogger,
  });
  assert.equal(recentUnknownView.idle, false);
  assert.equal(recentUnknownView.drainCount, 1);
  assert.equal(recentUnknownView.unclassifiedDiagnostic, undefined);
  assert.equal(recentUnknownLogger.entries.length, 0);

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
  assert.equal(logger2.entries.length, 1);
  assert.equal(logger2.entries[0].fields.code, STALE_TASKS_UNCLASSIFIED_CODE);
  assert.equal(logger2.entries[0].fields.count, 2);
  assert.equal(logger2.entries[0].fields.reason, 'task-registry-missing');

  // 3. Corrupt SQLite DB
  const corruptDir = mkdtempSync(join(tmpdir(), 'drain-corrupt-'));
  t.after(() => rmSync(corruptDir, { recursive: true, force: true }));
  const corruptDbDir = join(corruptDir, 'runtime', 'state');
  mkdirSync(corruptDbDir, { recursive: true });
  writeFileSync(join(corruptDbDir, 'openclaw.sqlite'), 'not a sqlite database');
  const loggerCorrupt = makeLogger();
  const gwCorrupt = makeGateway({
    fake: new FakeGateway({ taskCounts: { running: 1, queued: 0 } }),
    stateDir: corruptDir,
  });
  const viewCorrupt = await readIdleView({
    gateway: gwCorrupt,
    now: () => NOW_MS,
    logger: loggerCorrupt,
  });
  assert.equal(viewCorrupt.idle, false);
  assert.equal(viewCorrupt.drainCount, 1);
  assert.equal(loggerCorrupt.entries.length, 1);
  assert.equal(loggerCorrupt.entries[0].fields.code, STALE_TASKS_UNCLASSIFIED_CODE);
  assert.equal(loggerCorrupt.entries[0].fields.reason, 'task-registry-unreadable');

  // 4. DB without task_runs or subagent_runs
  const emptyTablesDir = mkdtempSync(join(tmpdir(), 'drain-notables-'));
  t.after(() => rmSync(emptyTablesDir, { recursive: true, force: true }));
  const emptyTablesDbDir = join(emptyTablesDir, 'runtime', 'state');
  mkdirSync(emptyTablesDbDir, { recursive: true });
  const emptyDb = new DatabaseSync(join(emptyTablesDbDir, 'openclaw.sqlite'));
  emptyDb.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY);');
  emptyDb.close();
  const loggerNoTables = makeLogger();
  const gwNoTables = makeGateway({
    fake: new FakeGateway({ taskCounts: { running: 1, queued: 0 } }),
    stateDir: emptyTablesDir,
  });
  const viewNoTables = await readIdleView({
    gateway: gwNoTables,
    now: () => NOW_MS,
    logger: loggerNoTables,
  });
  assert.equal(viewNoTables.idle, false);
  assert.equal(viewNoTables.drainCount, 1);
  assert.equal(loggerNoTables.entries.length, 1);
  assert.equal(loggerNoTables.entries[0].fields.code, STALE_TASKS_UNCLASSIFIED_CODE);
  assert.equal(loggerNoTables.entries[0].fields.reason, 'task-registry-missing-tables');

  // 5. External execution owner stays unknown (blocking) and warns.
  const ownerFixture = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: [
      {
        task_id: 'ext-owner-host',
        status: 'running',
        execution_owner_host: 'worker-node-2',
        execution_owner_pid: 4242,
        execution_owner_start_identity: 99999,
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
      {
        task_id: 'gw-owner-only',
        status: 'running',
        execution_owner_host: 'gateway',
        created_at: MONTHS_BEFORE_MS,
        started_at: MONTHS_BEFORE_MS,
        last_event_at: MONTHS_BEFORE_MS,
      },
    ],
  });
  const loggerOwner = makeLogger();
  const gwOwner = makeGateway({
    fake: new FakeGateway({ taskCounts: { running: 2, queued: 0 } }),
    stateDir: ownerFixture.stateDir,
  });
  const viewOwner = await readIdleView({
    gateway: gwOwner,
    now: () => NOW_MS,
    logger: loggerOwner,
  });
  assert.equal(viewOwner.idle, false);
  assert.equal(viewOwner.drainCount, 1);
  assert.equal(viewOwner.staleTasks, 1);
  assert.deepEqual(viewOwner.staleTaskIds, ['gw-owner-only']);
  assert.equal(viewOwner.unclassifiedDiagnostic.code, STALE_TASKS_UNCLASSIFIED_CODE);
  assert.equal(viewOwner.unclassifiedDiagnostic.reason, 'external-execution-owner');
  assert.deepEqual(viewOwner.unclassifiedDiagnostic.taskIds, ['ext-owner-host']);
  assert.equal(loggerOwner.entries.length, 2);

  // 6. Partial row list (3 reported, 1 stale listed -> 2 unseen remain blocking, diagnostic emitted)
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

test('other blocking statuses (e.g. live dispatched) fold into runningTasks so counters never disagree with idle: false', () => {
  const summary = summarizeDrainTasks({
    tasks: [
      {
        id: 'disp-1',
        status: 'dispatched',
        startedAt: AFTER_START_MS,
        lastActivityAt: AFTER_START_MS,
      },
    ],
    instanceStartedAt: INSTANCE_START_MS,
    reportedRunning: 0,
    reportedQueued: 0,
  });
  assert.equal(summary.drainCount, 1);
  assert.equal(summary.runningTasks, 1);
  assert.equal(summary.queuedTasks, 0);
});

test('stale row in mismatched status bucket carries excess deduction across buckets', () => {
  const staleRunningForQueued = summarizeDrainTasks({
    tasks: [
      {
        id: 'stale-run-1',
        status: 'running',
        startedAt: MONTHS_BEFORE_MS,
        lastActivityAt: MONTHS_BEFORE_MS,
      },
    ],
    instanceStartedAt: INSTANCE_START_MS,
    reportedRunning: 0,
    reportedQueued: 1,
  });
  assert.equal(staleRunningForQueued.drainCount, 0);
  assert.equal(staleRunningForQueued.runningTasks, 0);
  assert.equal(staleRunningForQueued.queuedTasks, 0);
  assert.equal(staleRunningForQueued.staleTasks, 1);

  const staleQueuedForRunning = summarizeDrainTasks({
    tasks: [
      {
        id: 'stale-q-1',
        status: 'queued',
        startedAt: MONTHS_BEFORE_MS,
        lastActivityAt: MONTHS_BEFORE_MS,
      },
    ],
    instanceStartedAt: INSTANCE_START_MS,
    reportedRunning: 1,
    reportedQueued: 0,
  });
  assert.equal(staleQueuedForRunning.drainCount, 0);
  assert.equal(staleQueuedForRunning.runningTasks, 0);
  assert.equal(staleQueuedForRunning.queuedTasks, 0);
  assert.equal(staleQueuedForRunning.staleTasks, 1);

  const partialCarry = summarizeDrainTasks({
    tasks: [
      {
        id: 'stale-run-2',
        status: 'running',
        startedAt: MONTHS_BEFORE_MS,
        lastActivityAt: MONTHS_BEFORE_MS,
      },
    ],
    instanceStartedAt: INSTANCE_START_MS,
    reportedRunning: 0,
    reportedQueued: 2,
  });
  assert.equal(partialCarry.drainCount, 1);
  assert.equal(partialCarry.runningTasks, 0);
  assert.equal(partialCarry.queuedTasks, 1);
  assert.equal(partialCarry.staleTasks, 1);
});

test('caps stale ids at 20 plus total count and deduplicates sampler probe warnings', async (t) => {
  const manyTasks = Array.from({ length: 50 }, (_, i) => ({
    task_id: `bulk-stale-${String(i).padStart(2, '0')}`,
    status: 'running',
    created_at: MONTHS_BEFORE_MS,
    started_at: MONTHS_BEFORE_MS,
    last_event_at: MONTHS_BEFORE_MS,
  }));
  const { stateDir } = makeStateFixture(t, {
    boots: [{ boot_id: 'boot-1', started_at_ms: INSTANCE_START_MS }],
    tasks: manyTasks,
  });
  const fake = new FakeGateway({ taskCounts: { running: 50, queued: 0 } });
  const gateway = makeGateway({ fake, stateDir });
  const logger = makeLogger();
  const probe = createIdleSamplerProbe({ gateway, logger, now: () => NOW_MS });

  assert.equal(await probe(), true);
  assert.equal(await probe(), true);
  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0].fields.staleCount, 50);
  assert.equal(logger.entries[0].fields.staleIds.length, MAX_DIAGNOSTIC_STALE_IDS);
  assert.match(logger.entries[0].fields.message, /\(\+30 more\)/);

  const view = await readIdleView({ gateway, now: () => NOW_MS, logger: makeLogger() });
  assert.equal(view.staleTasks, 50);
  assert.equal(view.staleTaskIds.length, MAX_DIAGNOSTIC_STALE_IDS);
  assert.equal(view.drainDiagnostic.staleCount, 50);
  assert.equal(view.drainDiagnostic.staleIds.length, MAX_DIAGNOSTIC_STALE_IDS);

  // Changing the stale set re-emits once; clearing resets the deduper.
  fake.tasks = [];
  fake.taskCounts = { running: 0, queued: 0 };
  assert.equal(await probe(), true);
  fake.tasks = null;
  fake.taskCounts = { running: 50, queued: 0 };
  assert.equal(await probe(), true);
  assert.equal(logger.entries.length, 2);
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
          staleCount: 2,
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
