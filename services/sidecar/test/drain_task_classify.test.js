import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyDrainTaskRow,
  classifyDrainTasks,
  MAX_DIAGNOSTIC_STALE_IDS,
  NONTERMINAL_TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  taskTimeMs,
} from '../src/drain-task-classify.js';

const INSTANCE_START = '2026-06-01T00:00:00.000Z';
const INSTANCE_START_MS = Date.parse(INSTANCE_START);
const MONTHS_BEFORE = '2026-02-10T08:00:00.000Z';
const AFTER_START = '2026-06-01T00:05:00.000Z';

function row(id, overrides = {}) {
  return {
    id,
    kind: 'subagent',
    status: 'running',
    startedAt: MONTHS_BEFORE,
    lastActivityAt: MONTHS_BEFORE,
    hasLiveWorker: false,
    ...overrides,
  };
}

function classify(tasks, extra = {}) {
  return classifyDrainTasks({ tasks, instanceStartedAt: INSTANCE_START, ...extra });
}

test('status lists are frozen and match the spec', () => {
  assert.deepEqual([...NONTERMINAL_TASK_STATUSES], ['queued', 'running', 'dispatched']);
  assert.deepEqual(
    [...TERMINAL_TASK_STATUSES],
    ['succeeded', 'failed', 'timed-out', 'timed_out', 'cancelled', 'canceled', 'lost'],
  );
  assert.ok(Object.isFrozen(NONTERMINAL_TASK_STATUSES));
  assert.ok(Object.isFrozen(TERMINAL_TASK_STATUSES));
});

test('taskTimeMs accepts epoch ms, epoch seconds and parseable strings', () => {
  assert.equal(taskTimeMs(INSTANCE_START_MS), INSTANCE_START_MS);
  assert.equal(taskTimeMs(INSTANCE_START_MS / 1000), INSTANCE_START_MS);
  assert.equal(taskTimeMs(INSTANCE_START), INSTANCE_START_MS);
});

test('taskTimeMs returns null for anything unusable', () => {
  for (const value of [
    0,
    -5,
    NaN,
    Infinity,
    '',
    '   ',
    'not a date',
    null,
    undefined,
    true,
    {},
    [],
  ])
    assert.equal(taskTimeMs(value), null, `value ${String(value)}`);
});

test('stale-only: rows from months before the instance start do not block the drain', () => {
  const result = classify([row('task-a'), row('task-b')]);
  assert.deepEqual(result.stale, ['task-a', 'task-b']);
  assert.deepEqual(result.active, []);
  assert.deepEqual(result.unknown, []);
  assert.deepEqual(result.terminal, []);
  assert.equal(result.drainCount, 0);
  assert.equal(result.staleOnly, true);
  assert.equal(result.diagnostic.code, 'stale-tasks-in-drain-count');
  assert.deepEqual(result.diagnostic.staleIds, ['task-a', 'task-b']);
  assert.match(result.diagnostic.message, /earlier gateway instance/);
  assert.match(result.diagnostic.message, /excluded from the drain count/);
  assert.match(result.diagnostic.message, /kept in history/);
  assert.match(result.diagnostic.message, /task-a, task-b/);
});

test('diagnostic message carries ids only, no task content', () => {
  const result = classify([
    row('task-a', { kind: 'kind-marker', title: 'title-marker', prompt: 'prompt-marker' }),
  ]);
  assert.deepEqual(result.stale, ['task-a']);
  assert.doesNotMatch(result.diagnostic.message, /marker/);
  assert.deepEqual(Object.keys(result.diagnostic).sort(), [
    'code',
    'message',
    'staleCount',
    'staleIds',
  ]);
});

test('mixed: the stale row is excluded and the active row is counted', () => {
  const result = classify([row('task-a'), row('task-b', { lastActivityAt: AFTER_START })]);
  assert.deepEqual(result.stale, ['task-a']);
  assert.deepEqual(result.active, ['task-b']);
  assert.equal(result.drainCount, 1);
  assert.equal(result.staleOnly, false);
  assert.deepEqual(result.diagnostic.staleIds, ['task-a']);
});

test('no stale rows: diagnostic is null and staleOnly is false', () => {
  const result = classify([row('task-a', { lastActivityAt: AFTER_START })]);
  assert.equal(result.diagnostic, null);
  assert.equal(result.staleOnly, false);
  assert.equal(result.drainCount, 1);
});

test('empty task list: nothing counted, no diagnostic', () => {
  const result = classify([]);
  assert.deepEqual(result, {
    active: [],
    stale: [],
    unknown: [],
    terminal: [],
    drainCount: 0,
    staleOnly: false,
    diagnostic: null,
  });
});

test('old timestamps with a live worker: active', () => {
  const result = classify([row('task-a', { hasLiveWorker: true })]);
  assert.deepEqual(result.active, ['task-a']);
  assert.deepEqual(result.stale, []);
  assert.equal(result.drainCount, 1);
});

test('a live worker keeps the row active even when timestamps are unusable', () => {
  const result = classifyDrainTasks({
    tasks: [row('task-a', { hasLiveWorker: true, lastActivityAt: null, startedAt: null })],
    instanceStartedAt: null,
  });
  assert.deepEqual(result.active, ['task-a']);
  assert.equal(result.drainCount, 1);
});

test('only hasLiveWorker === true counts as a live worker', () => {
  const result = classify([
    row('task-a', { hasLiveWorker: 'true' }),
    row('task-b', { hasLiveWorker: 1 }),
  ]);
  assert.deepEqual(result.active, []);
  assert.deepEqual(result.stale, ['task-a', 'task-b']);
});

test('null or missing hasLiveWorker falls back to the timestamp rule', () => {
  const missing = row('task-b');
  delete missing.hasLiveWorker;
  const result = classify([
    row('task-a', { hasLiveWorker: null }),
    missing,
    row('task-c', { hasLiveWorker: null, lastActivityAt: AFTER_START }),
  ]);
  assert.deepEqual(result.stale, ['task-a', 'task-b']);
  assert.deepEqual(result.active, ['task-c']);
  assert.equal(result.drainCount, 1);
});

test('missing last activity: unknown and counted', () => {
  const missing = row('task-c');
  delete missing.lastActivityAt;
  const result = classify([
    row('task-a', { lastActivityAt: null }),
    row('task-b', { lastActivityAt: 'not a date' }),
    missing,
    row('task-d', { lastActivityAt: 0 }),
  ]);
  assert.deepEqual(result.unknown, ['task-a', 'task-b', 'task-c', 'task-d']);
  assert.deepEqual(result.stale, []);
  assert.equal(result.drainCount, 4);
  assert.equal(result.diagnostic, null);
});

test('missing last activity stays unknown even when startedAt is after the instance start', () => {
  const result = classify([row('task-a', { lastActivityAt: null, startedAt: AFTER_START })]);
  assert.deepEqual(result.unknown, ['task-a']);
  assert.equal(result.drainCount, 1);
});

test('unusable instanceStartedAt: every nonterminal row is unknown and counted', () => {
  for (const instanceStartedAt of [null, undefined, '', 'garbage', 0, -1, NaN, {}]) {
    const result = classifyDrainTasks({
      tasks: [
        row('task-a'),
        row('task-b', { status: 'queued' }),
        row('task-c', { status: 'dispatched', lastActivityAt: AFTER_START }),
        row('task-d', { status: 'succeeded' }),
      ],
      instanceStartedAt,
    });
    assert.deepEqual(result.unknown, ['task-a', 'task-b', 'task-c']);
    assert.deepEqual(result.terminal, ['task-d']);
    assert.deepEqual(result.stale, []);
    assert.equal(result.drainCount, 3);
    assert.equal(result.staleOnly, false);
    assert.equal(result.diagnostic, null);
  }
});

test('unrecognized or missing status: unknown and counted', () => {
  const missing = row('task-c');
  delete missing.status;
  const result = classify([
    row('task-a', { status: 'paused' }),
    row('task-b', { status: 'RUNNING' }),
    missing,
    row('task-d', { status: null }),
    row('task-e', { status: 7 }),
    row('task-f', { status: ' running' }),
  ]);
  assert.deepEqual(result.unknown, ['task-a', 'task-b', 'task-c', 'task-d', 'task-e', 'task-f']);
  assert.deepEqual(result.stale, []);
  assert.equal(result.drainCount, 6);
});

test('terminal rows are ignored, in every spelling', () => {
  const tasks = TERMINAL_TASK_STATUSES.map((status, i) =>
    row(`task-${i}`, { status, lastActivityAt: AFTER_START, hasLiveWorker: true }),
  );
  const result = classify(tasks);
  assert.deepEqual(
    result.terminal,
    tasks.map((t) => t.id),
  );
  assert.deepEqual(result.active, []);
  assert.deepEqual(result.unknown, []);
  assert.deepEqual(result.stale, []);
  assert.equal(result.drainCount, 0);
  assert.equal(result.staleOnly, false);
  assert.equal(result.diagnostic, null);
});

test('queued and dispatched stale rows classify like running', () => {
  const result = classify([
    row('task-a', { status: 'queued' }),
    row('task-b', { status: 'dispatched' }),
    row('task-c', { status: 'queued', lastActivityAt: AFTER_START }),
    row('task-d', { status: 'dispatched', lastActivityAt: AFTER_START }),
  ]);
  assert.deepEqual(result.stale, ['task-a', 'task-b']);
  assert.deepEqual(result.active, ['task-c', 'task-d']);
  assert.equal(result.drainCount, 2);
});

test('ISO strings, epoch seconds and epoch ms give the same result', () => {
  const oldMs = Date.parse(MONTHS_BEFORE);
  const newMs = Date.parse(AFTER_START);
  const shapes = {
    iso: (ms) => new Date(ms).toISOString(),
    seconds: (ms) => ms / 1000,
    ms: (ms) => ms,
  };
  const results = [];
  for (const rowShape of Object.values(shapes)) {
    for (const instanceShape of Object.values(shapes)) {
      results.push(
        classifyDrainTasks({
          tasks: [
            row('task-a', { startedAt: rowShape(oldMs), lastActivityAt: rowShape(oldMs) }),
            row('task-b', { startedAt: rowShape(oldMs), lastActivityAt: rowShape(newMs) }),
          ],
          instanceStartedAt: instanceShape(INSTANCE_START_MS),
        }),
      );
    }
  }
  assert.equal(results.length, 9);
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.deepEqual(results[0].stale, ['task-a']);
  assert.deepEqual(results[0].active, ['task-b']);
  assert.equal(results[0].drainCount, 1);
});

test('boundary: last activity equal to the instance start is active', () => {
  const result = classify([
    row('task-a', { lastActivityAt: INSTANCE_START_MS }),
    row('task-b', { lastActivityAt: INSTANCE_START_MS - 1 }),
  ]);
  assert.deepEqual(result.active, ['task-a']);
  assert.deepEqual(result.stale, ['task-b']);
  assert.equal(result.drainCount, 1);
});

test('started by this instance with old last activity: active', () => {
  const result = classify([
    row('task-a', { startedAt: AFTER_START }),
    row('task-b', { startedAt: INSTANCE_START_MS }),
    row('task-c', { startedAt: 'not a date' }),
  ]);
  assert.deepEqual(result.active, ['task-a', 'task-b']);
  assert.deepEqual(result.stale, ['task-c']);
  assert.equal(result.drainCount, 2);
});

test('aggregate larger than the listed nonterminal rows: remainder counted as active', () => {
  const result = classify([row('task-a', { lastActivityAt: AFTER_START })], {
    reportedRunning: 3,
    reportedQueued: 1,
  });
  assert.deepEqual(result.active, ['task-a']);
  assert.equal(result.drainCount, 4);
});

test('aggregate remainder: listed stale rows stay excluded, terminal rows do not offset it', () => {
  const result = classify(
    [
      row('task-a'),
      row('task-b', { lastActivityAt: AFTER_START }),
      row('task-c', { status: 'succeeded' }),
    ],
    { reportedRunning: 4, reportedQueued: 1 },
  );
  // 5 reported, 2 nonterminal listed (one stale, one active): 3 unseen + 1 active.
  assert.deepEqual(result.stale, ['task-a']);
  assert.equal(result.drainCount, 4);
  assert.equal(result.staleOnly, false);
  assert.deepEqual(result.diagnostic.staleIds, ['task-a']);
});

test('aggregate remainder blocks an otherwise stale-only result', () => {
  const result = classify([row('task-a')], { reportedRunning: 2, reportedQueued: 0 });
  assert.deepEqual(result.stale, ['task-a']);
  assert.equal(result.drainCount, 1);
  assert.equal(result.staleOnly, false);
});

test('aggregate equal to or smaller than the listed rows adds nothing', () => {
  const tasks = [row('task-a'), row('task-b', { lastActivityAt: AFTER_START })];
  for (const [reportedRunning, reportedQueued] of [
    [2, 0],
    [1, 1],
    [1, 0],
    [0, 0],
  ]) {
    const result = classify(tasks, { reportedRunning, reportedQueued });
    assert.equal(result.drainCount, 1, `${reportedRunning}+${reportedQueued}`);
  }
});

test('stale-only stays stale-only when the aggregate matches the listed rows', () => {
  const result = classify([row('task-a'), row('task-b')], {
    reportedRunning: 2,
    reportedQueued: 0,
  });
  assert.equal(result.drainCount, 0);
  assert.equal(result.staleOnly, true);
});

test('unknown aggregate adds nothing', () => {
  const tasks = [row('task-a', { lastActivityAt: AFTER_START })];
  for (const extra of [
    {},
    { reportedRunning: null, reportedQueued: null },
    { reportedRunning: undefined, reportedQueued: undefined },
    { reportedRunning: -1, reportedQueued: NaN },
    { reportedRunning: Infinity, reportedQueued: -Infinity },
    { reportedRunning: '5', reportedQueued: '5' },
    { reportedRunning: true, reportedQueued: {} },
    { reportedRunning: -1 },
    { reportedQueued: '5' },
  ]) {
    const result = classify(tasks, extra);
    assert.equal(result.drainCount, 1, JSON.stringify(extra));
    assert.deepEqual(result.active, ['task-a']);
  }
});

test('a single known aggregate counter is a lower bound: its unseen remainder is counted', () => {
  const tasks = [row('task-a', { lastActivityAt: AFTER_START })];
  for (const extra of [
    { reportedRunning: 5 },
    { reportedRunning: 5, reportedQueued: null },
    { reportedRunning: 5, reportedQueued: -1 },
    { reportedRunning: 5, reportedQueued: NaN },
    { reportedRunning: 5, reportedQueued: '3' },
    { reportedQueued: 5 },
    { reportedRunning: null, reportedQueued: 5 },
    { reportedRunning: -1, reportedQueued: 5 },
    { reportedRunning: NaN, reportedQueued: 5 },
    { reportedRunning: Infinity, reportedQueued: 5 },
    { reportedRunning: '5', reportedQueued: 5 },
  ]) {
    // 5 reported, 1 nonterminal listed: 4 unseen + 1 active.
    assert.equal(classify(tasks, extra).drainCount, 5, JSON.stringify(extra));
  }
});

test('reportedRunning alone blocks an otherwise stale-only result', () => {
  for (const extra of [{ reportedRunning: 5 }, { reportedRunning: 5, reportedQueued: null }]) {
    const result = classify([row('task-a')], extra);
    assert.deepEqual(result.stale, ['task-a']);
    assert.equal(result.drainCount, 4, JSON.stringify(extra));
    assert.equal(result.staleOnly, false);
    assert.deepEqual(result.diagnostic.staleIds, ['task-a']);
  }
});

test('reportedQueued alone blocks an otherwise stale-only result', () => {
  for (const extra of [{ reportedQueued: 3 }, { reportedRunning: null, reportedQueued: 3 }]) {
    const result = classify([row('task-a', { status: 'queued' })], extra);
    assert.deepEqual(result.stale, ['task-a']);
    assert.equal(result.drainCount, 2, JSON.stringify(extra));
    assert.equal(result.staleOnly, false);
    assert.deepEqual(result.diagnostic.staleIds, ['task-a']);
  }
});

test('a single known counter covered by the listed rows keeps a stale-only result', () => {
  for (const extra of [
    { reportedRunning: 2 },
    { reportedRunning: 0 },
    { reportedQueued: 1 },
    { reportedRunning: null, reportedQueued: 0 },
  ]) {
    const result = classify([row('task-a'), row('task-b')], extra);
    assert.equal(result.drainCount, 0, JSON.stringify(extra));
    assert.equal(result.staleOnly, true);
  }
});

test('a missing task list honors a single known counter', () => {
  assert.equal(
    classifyDrainTasks({ instanceStartedAt: INSTANCE_START, reportedRunning: 2 }).drainCount,
    2,
  );
  assert.equal(classifyDrainTasks({ reportedQueued: 4 }).drainCount, 4);
});

test('rows restored across a restart stay stale and uncounted', () => {
  const tasks = [row('task-a'), row('task-b', { status: 'queued' })];
  const first = classifyDrainTasks({ tasks, instanceStartedAt: INSTANCE_START });
  const afterRestart = classifyDrainTasks({ tasks, instanceStartedAt: '2026-07-15T12:00:00.000Z' });
  assert.deepEqual(first.stale, ['task-a', 'task-b']);
  assert.deepEqual(afterRestart, first);
  assert.equal(afterRestart.drainCount, 0);
  assert.equal(afterRestart.staleOnly, true);
});

test('a row active under one instance is stale after the next restart', () => {
  const tasks = [row('task-a', { startedAt: AFTER_START, lastActivityAt: AFTER_START })];
  assert.deepEqual(classifyDrainTasks({ tasks, instanceStartedAt: INSTANCE_START }).active, [
    'task-a',
  ]);
  const later = classifyDrainTasks({ tasks, instanceStartedAt: '2026-07-15T12:00:00.000Z' });
  assert.deepEqual(later.stale, ['task-a']);
  assert.equal(later.drainCount, 0);
});

test('calling twice gives the same result and inputs are not mutated', () => {
  const input = {
    tasks: [
      row('task-a'),
      row('task-b', { lastActivityAt: AFTER_START }),
      row('task-c', { status: 'failed' }),
      row('task-d', { status: 'paused' }),
      row('task-e', { hasLiveWorker: true }),
    ],
    instanceStartedAt: INSTANCE_START,
    reportedRunning: 6,
    reportedQueued: 1,
  };
  const snapshot = structuredClone(input);
  const first = classifyDrainTasks(input);
  const second = classifyDrainTasks(input);
  assert.deepEqual(second, first);
  assert.deepEqual(input, snapshot);
  assert.notEqual(second.stale, first.stale);
});

test('frozen input is accepted and the result does not alias the input', () => {
  const tasks = Object.freeze([Object.freeze(row('task-a')), Object.freeze(row('task-b'))]);
  const input = Object.freeze({ tasks, instanceStartedAt: INSTANCE_START });
  const result = classifyDrainTasks(input);
  assert.deepEqual(result.stale, ['task-a', 'task-b']);
  assert.notEqual(result.diagnostic.staleIds, result.stale);
  result.stale.push('task-z');
  assert.deepEqual(result.diagnostic.staleIds, ['task-a', 'task-b']);
  assert.equal(tasks.length, 2);
});

test('output order follows input order', () => {
  const result = classify([
    row('task-c', { lastActivityAt: AFTER_START }),
    row('task-a'),
    row('task-b', { lastActivityAt: AFTER_START }),
    row('task-0'),
  ]);
  assert.deepEqual(result.active, ['task-c', 'task-b']);
  assert.deepEqual(result.stale, ['task-a', 'task-0']);
});

test('malformed input does not throw and never under-counts', () => {
  for (const input of [
    undefined,
    null,
    'nope',
    42,
    [],
    {},
    { tasks: null },
    { tasks: 'x' },
    { tasks: {} },
  ]) {
    const result = classifyDrainTasks(input);
    assert.deepEqual(result, {
      active: [],
      stale: [],
      unknown: [],
      terminal: [],
      drainCount: 0,
      staleOnly: false,
      diagnostic: null,
    });
  }
});

test('a missing task list still honors a known aggregate counter', () => {
  const result = classifyDrainTasks({
    tasks: null,
    instanceStartedAt: INSTANCE_START,
    reportedRunning: 2,
    reportedQueued: 1,
  });
  assert.equal(result.drainCount, 3);
  assert.equal(result.staleOnly, false);
});

test('rows that are not objects are unknown and counted', () => {
  const result = classify([null, undefined, 'task-a', 5, ['task-b'], row('task-c')]);
  assert.deepEqual(result.unknown, ['#0', '#1', '#2', '#3', '#4']);
  assert.deepEqual(result.stale, ['task-c']);
  assert.equal(result.drainCount, 5);
  assert.equal(result.staleOnly, false);
});

test('a row with no usable id is never stale', () => {
  const noId = row('task-x');
  delete noId.id;
  const result = classify([noId, row(''), row(null), row({}), row('   '), row(NaN), row('task-a')]);
  assert.deepEqual(result.unknown, ['#0', '#1', '#2', '#3', '#4', '#5']);
  assert.deepEqual(result.stale, ['task-a']);
  assert.equal(result.drainCount, 6);
  assert.equal(result.staleOnly, false);
  for (const id of [...result.unknown, ...result.stale]) assert.equal(typeof id, 'string');
});

test('a row with no usable id and fresh timestamps is active', () => {
  const noId = row('task-x', { lastActivityAt: AFTER_START });
  delete noId.id;
  const result = classify([
    noId,
    row(null, { lastActivityAt: INSTANCE_START_MS }),
    row('', { startedAt: AFTER_START }),
    row({}, { status: 'queued', startedAt: INSTANCE_START_MS, hasLiveWorker: null }),
    row(null, { hasLiveWorker: true }),
    row(null),
  ]);
  assert.deepEqual(result.active, ['#0', '#1', '#2', '#3', '#4']);
  assert.deepEqual(result.unknown, ['#5']);
  assert.deepEqual(result.stale, []);
  assert.equal(result.drainCount, 6);
  assert.equal(result.diagnostic, null);
});

test('a row with no usable id stays unknown when timestamps are unusable', () => {
  const result = classify([
    row(null, { lastActivityAt: null }),
    row(null, { lastActivityAt: null, startedAt: AFTER_START }),
  ]);
  assert.deepEqual(result.unknown, ['#0', '#1']);
  assert.equal(result.drainCount, 2);
  const noInstance = classifyDrainTasks({
    tasks: [row(null, { lastActivityAt: AFTER_START })],
    instanceStartedAt: null,
  });
  assert.deepEqual(noInstance.unknown, ['#0']);
  assert.equal(noInstance.drainCount, 1);
});

test('a numeric id is reported as a string', () => {
  const result = classify([row(17)]);
  assert.deepEqual(result.stale, ['17']);
  assert.deepEqual(result.diagnostic.staleIds, ['17']);
});

test('a terminal row without an id is still terminal and uncounted', () => {
  const result = classify([row(null, { status: 'lost' })]);
  assert.deepEqual(result.terminal, ['#0']);
  assert.equal(result.drainCount, 0);
});

test('diagnostic staleIds are capped at MAX_DIAGNOSTIC_STALE_IDS with total staleCount', () => {
  const tasks = Array.from({ length: 35 }, (_, i) => row(`stale-${String(i).padStart(2, '0')}`));
  const result = classify(tasks);
  assert.equal(result.stale.length, 35);
  assert.equal(result.drainCount, 0);
  assert.equal(result.staleOnly, true);
  assert.equal(result.diagnostic.staleCount, 35);
  assert.equal(result.diagnostic.staleIds.length, MAX_DIAGNOSTIC_STALE_IDS);
  assert.deepEqual(
    result.diagnostic.staleIds,
    Array.from({ length: 20 }, (_, i) => `stale-${String(i).padStart(2, '0')}`),
  );
  assert.match(result.diagnostic.message, /35 persisted nonterminal task row/);
  assert.match(result.diagnostic.message, /\(\+15 more\)/);
  assert.doesNotMatch(result.diagnostic.message, /stale-20/);
});

test('externalExecutionOwner marks old rows unknown while keeping recent rows active', () => {
  const result = classify([
    row('ext-old', { externalExecutionOwner: true }),
    row('ext-fresh', { externalExecutionOwner: true, lastActivityAt: AFTER_START }),
    row('ext-false', { externalExecutionOwner: false }),
  ]);
  assert.deepEqual(result.unknown, ['ext-old']);
  assert.deepEqual(result.active, ['ext-fresh']);
  assert.deepEqual(result.stale, ['ext-false']);
  assert.equal(result.drainCount, 2);
});

test('classifyDrainTaskRow matches single-row classification', () => {
  assert.equal(classifyDrainTaskRow(row('s1'), INSTANCE_START), 'stale');
  assert.equal(
    classifyDrainTaskRow(row('a1', { lastActivityAt: AFTER_START }), INSTANCE_START),
    'active',
  );
  assert.equal(
    classifyDrainTaskRow(row('u1', { externalExecutionOwner: true }), INSTANCE_START),
    'unknown',
  );
  assert.equal(
    classifyDrainTaskRow(row('t1', { status: 'succeeded' }), INSTANCE_START),
    'terminal',
  );
  assert.equal(classifyDrainTaskRow(row('u2'), null), 'unknown');
});

test('accountsForAggregate: false stale rows never subtract from the reported aggregate', () => {
  const unconfirmedOnly = classify([row('sub-stale-1', { accountsForAggregate: false })], {
    reportedRunning: 1,
    reportedQueued: 0,
  });
  assert.deepEqual(unconfirmedOnly.stale, ['sub-stale-1']);
  assert.equal(unconfirmedOnly.drainCount, 1);
  assert.equal(unconfirmedOnly.staleOnly, false);
  assert.equal(unconfirmedOnly.diagnostic, null);

  const mixed = classify(
    [row('task-stale-1'), row('sub-stale-1', { accountsForAggregate: false })],
    { reportedRunning: 2, reportedQueued: 0 },
  );
  assert.deepEqual(mixed.stale, ['task-stale-1', 'sub-stale-1']);
  assert.equal(mixed.drainCount, 1);
  assert.equal(mixed.staleOnly, false);
  assert.deepEqual(mixed.diagnostic.staleIds, ['task-stale-1']);
  assert.equal(mixed.diagnostic.staleCount, 1);

  const unconfirmedBlocking = classify(
    [
      row('task-stale-1'),
      row('sub-active-1', { lastActivityAt: AFTER_START, accountsForAggregate: false }),
      row('sub-unknown-1', { status: null, accountsForAggregate: false }),
    ],
    { reportedRunning: 1, reportedQueued: 0 },
  );
  assert.deepEqual(unconfirmedBlocking.active, ['sub-active-1']);
  assert.deepEqual(unconfirmedBlocking.unknown, ['sub-unknown-1']);
  assert.deepEqual(unconfirmedBlocking.stale, ['task-stale-1']);
  assert.equal(unconfirmedBlocking.drainCount, 2);
  assert.equal(unconfirmedBlocking.staleOnly, false);
});
