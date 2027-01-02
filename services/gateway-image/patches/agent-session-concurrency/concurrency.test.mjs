import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  AgentSessionAdmissionController,
  AgentSessionAdmissionError,
  getGlobalAgentSessionAdmissionController,
  isSessionConcurrencyDisabled,
  resetGlobalAgentSessionAdmissionController,
  resolveSessionConcurrencyFromConfig,
  withAgentSessionAdmission,
} from './axle-agent-session-concurrency.mjs';
import * as patchQueue from './axle-session-admission-queue.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sidecarQueuePath = path.resolve(here, '../../../sidecar/src/session-admission-queue.js');
const resolveVectorsPath = path.join(here, 'session-concurrency-resolve-vectors.json');
const OPENCLAW_VERSION = '2026.10.35';
const PINNED_DIST_CACHES = [
  '/tmp/openclaw-2026.10.35/dist',
  '/tmp/openclaw-pristine/dist',
  '/tmp/openclaw-2026.10.35-package/package/dist',
];

function distLooksPinned(dist) {
  if (!dist || !fs.existsSync(dist)) return false;
  return fs
    .readdirSync(dist)
    .some((name) => name.startsWith('zod-schema-') && name.endsWith('.mjs'));
}

function failDist(message) {
  const ci = process.env.CI ? ' CI requires the pinned OpenClaw dist.' : '';
  throw new Error(`${message}${ci}`);
}

function ensureOpenclawDist() {
  const preset = process.env.OPENCLAW_DIST;
  if (preset) {
    if (!distLooksPinned(preset)) {
      failDist(`OPENCLAW_DIST=${preset} is not an extracted openclaw@${OPENCLAW_VERSION} dist`);
    }
    return preset;
  }
  for (const cached of PINNED_DIST_CACHES) {
    if (distLooksPinned(cached)) return cached;
  }
  const packDir = '/tmp/openclaw-2026.10.35-package';
  fs.rmSync(packDir, { recursive: true, force: true });
  fs.mkdirSync(packDir, { recursive: true });
  const packed = spawnSync('npm', ['pack', `openclaw@${OPENCLAW_VERSION}`], {
    cwd: packDir,
    encoding: 'utf8',
  });
  if (packed.status !== 0) {
    failDist(
      `failed to fetch openclaw@${OPENCLAW_VERSION}: ${packed.stderr || packed.stdout || packed.error}`,
    );
  }
  const tarball = fs.readdirSync(packDir).find((name) => name.endsWith('.tgz'));
  if (!tarball) failDist(`npm pack openclaw@${OPENCLAW_VERSION} produced no tarball`);
  const extracted = spawnSync('tar', ['xzf', tarball], { cwd: packDir, encoding: 'utf8' });
  if (extracted.status !== 0) {
    failDist(
      `failed to extract openclaw@${OPENCLAW_VERSION}: ${extracted.stderr || extracted.stdout}`,
    );
  }
  const dist = path.join(packDir, 'package', 'dist');
  if (!distLooksPinned(dist)) {
    failDist(`extracted openclaw@${OPENCLAW_VERSION} dist is missing zod-schema modules`);
  }
  return dist;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConfig(sc, entries) {
  const agents = {};
  if (sc !== undefined) agents.defaults = { sessionConcurrency: sc };
  if (entries !== undefined) agents.entries = entries;
  return { agents };
}

function makeManualClock(start = 1_000) {
  let nowMs = start;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => nowMs,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: nowMs + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      nowMs += ms;
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.at <= nowMs) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    pendingCount: () => timers.size,
  };
}

test('pure queue module stays in parity with sidecar model', {
  skip: !fs.existsSync(sidecarQueuePath),
}, async () => {
  const sidecarQueue = await import(pathToFileURL(sidecarQueuePath).href);
  assert.deepEqual(Object.keys(patchQueue).sort(), Object.keys(sidecarQueue).sort());
  assert.equal(patchQueue.DEFAULT_MAX_WAIT_MS, sidecarQueue.DEFAULT_MAX_WAIT_MS);
  assert.equal(patchQueue.DEFAULT_MAX_QUEUE_PER_AGENT, sidecarQueue.DEFAULT_MAX_QUEUE_PER_AGENT);

  const rawConfigs = [
    undefined,
    null,
    {},
    { default: 1, overrides: { main: 2, reviewer: 0, BadKey: 3, neg: -1 } },
    { default: 'bad', overrides: [1] },
  ];
  for (const raw of rawConfigs) {
    assert.deepEqual(
      patchQueue.normalizeSessionConcurrency(raw),
      sidecarQueue.normalizeSessionConcurrency(raw),
    );
  }

  const cfg = patchQueue.normalizeSessionConcurrency({ default: 1, overrides: { main: 2 } });
  let s1 = patchQueue.createAdmissionState();
  let s2 = sidecarQueue.createAdmissionState();
  const ops = [
    ['req', { ticketId: 't1', agentId: 'main', nowMs: 10, maxWaitMs: 50, maxQueuePerAgent: 1 }],
    ['req', { ticketId: 't2', agentId: 'main', nowMs: 11, maxWaitMs: 50, maxQueuePerAgent: 1 }],
    ['req', { ticketId: 't3', agentId: 'main', nowMs: 12, maxWaitMs: 50, maxQueuePerAgent: 1 }],
    ['req', { ticketId: 't4', agentId: 'main', nowMs: 13, maxWaitMs: 50, maxQueuePerAgent: 1 }],
    ['req', { ticketId: 'c1', agentId: 'coder', nowMs: 14, maxWaitMs: 50, maxQueuePerAgent: 1 }],
    ['rel', { ticketId: 't1', nowMs: 20, cause: 'complete' }],
    ['exp', 100],
  ];
  for (const [op, arg] of ops) {
    if (op === 'req') {
      const r1 = patchQueue.requestAdmission(s1, cfg, arg);
      const r2 = sidecarQueue.requestAdmission(s2, cfg, arg);
      assert.deepEqual(r1, r2);
      s1 = r1.state;
      s2 = r2.state;
    } else if (op === 'rel') {
      const r1 = patchQueue.releaseTicket(s1, cfg, arg);
      const r2 = sidecarQueue.releaseTicket(s2, cfg, arg);
      assert.deepEqual(r1, r2);
      s1 = r1.state;
      s2 = r2.state;
    } else {
      const r1 = patchQueue.expireWaits(s1, cfg, arg);
      const r2 = sidecarQueue.expireWaits(s2, cfg, arg);
      assert.deepEqual(r1, r2);
      s1 = r1.state;
      s2 = r2.state;
    }
  }
  assert.deepEqual(patchQueue.admissionSnapshot(s1), sidecarQueue.admissionSnapshot(s2));
});

test('config resolution supports shorthand, object, entries fallback, and kill switch', () => {
  assert.equal(isSessionConcurrencyDisabled({}), false);
  assert.equal(isSessionConcurrencyDisabled({ AXLE_SESSION_CONCURRENCY_DISABLED: '0' }), false);
  assert.equal(isSessionConcurrencyDisabled({ AXLE_SESSION_CONCURRENCY_DISABLED: '1' }), true);
  assert.equal(isSessionConcurrencyDisabled({ AXLE_SESSION_CONCURRENCY_DISABLED: 'TRUE' }), true);

  assert.deepEqual(resolveSessionConcurrencyFromConfig({}, {}), {
    default: 0,
    overrides: {},
    maxWaitMs: 60_000,
    maxQueuePerAgent: 100,
    invalid: [],
    disabled: false,
  });

  assert.deepEqual(resolveSessionConcurrencyFromConfig(makeConfig(2), {}), {
    default: 2,
    overrides: {},
    maxWaitMs: 60_000,
    maxQueuePerAgent: 100,
    invalid: [],
    disabled: false,
  });

  const resolved = resolveSessionConcurrencyFromConfig(
    makeConfig(
      {
        default: 1,
        overrides: { main: 2 },
        maxWaitMs: 15_000,
        maxQueuePerAgent: 12,
      },
      {
        main: { sessionConcurrency: 9 }, // base override must win
        coder: { sessionConcurrency: 3 }, // entry fallback applies
        'Bad Id': { sessionConcurrency: 4 },
      },
    ),
    {},
  );
  assert.equal(resolved.default, 1);
  assert.deepEqual(resolved.overrides, { main: 2, coder: 3 });
  assert.equal(resolved.maxWaitMs, 15_000);
  assert.equal(resolved.maxQueuePerAgent, 12);
  assert.deepEqual(resolved.invalid, ['entries.Bad Id.sessionConcurrency']);

  const invalidEntry = resolveSessionConcurrencyFromConfig(
    makeConfig({ default: 2 }, { coder: { sessionConcurrency: -1 } }),
    {},
  );
  assert.equal(invalidEntry.default, 2);
  assert.deepEqual(invalidEntry.overrides, {});
  assert.deepEqual(invalidEntry.invalid, ['entries.coder.sessionConcurrency']);
  assert.equal(patchQueue.capForAgent(invalidEntry, 'coder'), 2);

  const disabled = resolveSessionConcurrencyFromConfig(makeConfig(1), {
    AXLE_SESSION_CONCURRENCY_DISABLED: '1',
  });
  assert.equal(disabled.default, 0);
  assert.equal(disabled.disabled, true);
});

test('unlimited default (0) runs concurrent sessions with zero queueing', async () => {
  const ctrl = new AgentSessionAdmissionController();
  const gates = [deferred(), deferred(), deferred()];
  const started = [];
  const tasks = gates.map((gate, i) =>
    ctrl.run({ config: makeConfig(0), agentId: 'main', runId: `u-${i}` }, async () => {
      started.push(i);
      await gate.promise;
      return i;
    }),
  );
  await Promise.resolve();
  assert.deepEqual(started, [0, 1, 2]);
  assert.equal(ctrl.snapshot().queuedTotal, 0);
  for (const gate of gates) gate.resolve();
  assert.deepEqual(await Promise.all(tasks), [0, 1, 2]);
});

test('per-agent cap enforces FIFO order and releases on completion and error', async () => {
  const clock = makeManualClock();
  const logs = [];
  const ctrl = new AgentSessionAdmissionController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    log: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(m),
    },
  });
  const cfg = makeConfig({ default: 2, maxWaitMs: 5_000, maxQueuePerAgent: 10 });
  const g1 = deferred();
  const g2 = deferred();
  const g3 = deferred();
  const g4 = deferred();
  const order = [];
  const queued = [];

  const run = (id, gate, shouldFail = false) =>
    ctrl.run(
      {
        config: cfg,
        agentId: 'main',
        runId: id,
        onQueued: (info) => queued.push({ id, ...info }),
      },
      async () => {
        order.push(`start:${id}`);
        await gate.promise;
        if (shouldFail) throw new Error(`boom:${id}`);
        order.push(`end:${id}`);
        return id;
      },
    );

  const p1 = run('t1', g1);
  const p2 = run('t2', g2, true);
  const p3 = run('t3', g3);
  const p4 = run('t4', g4);
  const p5 = ctrl.run({ config: cfg, agentId: 'main', runId: 't5' }, () => {
    order.push('start:t5');
    throw new TypeError('sync-boom');
  });

  await Promise.resolve();
  assert.deepEqual(order, ['start:t1', 'start:t2']);
  assert.deepEqual(
    queued.map((q) => [q.id, q.position]),
    [
      ['t3', 1],
      ['t4', 2],
    ],
  );
  assert.equal(ctrl.snapshot().activeTotal, 2);
  assert.equal(ctrl.snapshot().queuedTotal, 3);
  assert.ok(logs.some((m) => m.includes('agent-session-concurrency: queued')));

  g1.resolve();
  assert.equal(await p1, 't1');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['start:t1', 'start:t2', 'end:t1', 'start:t3']);

  // Async error releases t2 and promotes t4.
  g2.resolve();
  await assert.rejects(p2, /boom:t2/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['start:t1', 'start:t2', 'end:t1', 'start:t3', 'start:t4']);

  // Sync error in t5 releases slot cleanly after t3 completes.
  g3.resolve();
  assert.equal(await p3, 't3');
  await assert.rejects(p5, /sync-boom/);

  g4.resolve();
  assert.equal(await p4, 't4');

  const snap = ctrl.snapshot();
  assert.equal(snap.activeTotal, 0);
  assert.equal(snap.queuedTotal, 0);
  assert.equal(snap.peaks.perAgent.main.active, 2);
  assert.equal(snap.peaks.perAgent.main.queued, 3);
  assert.equal(clock.pendingCount(), 0);
});

test('cancellation before queueing, while queued, while active, and on promotion race', async () => {
  const clock = makeManualClock();
  const ctrl = new AgentSessionAdmissionController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const cfg = makeConfig({ default: 1, maxWaitMs: 5_000, maxQueuePerAgent: 5 });

  // Pre-aborted never enters the queue.
  const preAbort = new AbortController();
  preAbort.abort(new Error('already cancelled'));
  await assert.rejects(
    ctrl.run({ config: cfg, agentId: 'main', runId: 'pre', signal: preAbort.signal }, () => 'nope'),
    /already cancelled/,
  );
  assert.equal(ctrl.snapshot().activeTotal, 0);

  // Occupy the slot.
  const activeGate = deferred();
  const activeAbort = new AbortController();
  const pActive = ctrl.run(
    { config: cfg, agentId: 'main', runId: 'active', signal: activeAbort.signal },
    async () => {
      await activeGate.promise;
      return 'done';
    },
  );

  // Queue a turn and cancel while queued.
  const queuedAbort = new AbortController();
  const pQueued = ctrl.run(
    { config: cfg, agentId: 'main', runId: 'queued', signal: queuedAbort.signal },
    async () => 'should-not-run',
  );
  queuedAbort.abort(new Error('user cancelled'));
  await assert.rejects(pQueued, /user cancelled/);
  assert.equal(ctrl.snapshot().queuedTotal, 0);

  // Queue two more; verify promotion promotes next waiter cleanly even if active throws on abort.
  const pNext = ctrl.run({ config: cfg, agentId: 'main', runId: 'next' }, async () => 'next-ok');
  activeAbort.abort(new Error('active cancelled'));
  activeGate.reject(new Error('active cancelled'));
  await assert.rejects(pActive, /active cancelled/);
  assert.equal(await pNext, 'next-ok');
  assert.equal(ctrl.snapshot().activeTotal, 0);
  assert.equal(ctrl.snapshot().queuedTotal, 0);
  assert.equal(clock.pendingCount(), 0);
});

test('timeout expires queued wait and queue-full rejects immediately without leaking slots', async () => {
  const clock = makeManualClock();
  const ctrl = new AgentSessionAdmissionController({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const cfg = makeConfig({ default: 1, maxWaitMs: 1_000, maxQueuePerAgent: 1 });
  const gate = deferred();

  const pActive = ctrl.run({ config: cfg, agentId: 'main', runId: 'a1' }, async () => {
    await gate.promise;
    return 'ok';
  });
  const pQueued = ctrl.run({ config: cfg, agentId: 'main', runId: 'q1' }, async () => 'late');

  await assert.rejects(
    ctrl.run({ config: cfg, agentId: 'main', runId: 'q2' }, async () => 'rejected'),
    (err) => {
      assert.ok(err instanceof AgentSessionAdmissionError);
      assert.equal(err.code, 'AGENT_SESSION_ADMISSION_QUEUE_FULL');
      assert.equal(err.queueLimit, 1);
      return true;
    },
  );

  clock.advance(1_000);
  await assert.rejects(pQueued, (err) => {
    assert.ok(err instanceof AgentSessionAdmissionError);
    assert.equal(err.code, 'AGENT_SESSION_ADMISSION_TIMEOUT');
    assert.equal(err.waitMs, 1_000);
    return true;
  });

  gate.resolve();
  assert.equal(await pActive, 'ok');
  assert.equal(ctrl.snapshot().activeTotal, 0);
  assert.equal(ctrl.snapshot().queuedTotal, 0);
  assert.equal(clock.pendingCount(), 0);
});

test('reconfiguration to 0 drains queued waiters immediately', async () => {
  const ctrl = new AgentSessionAdmissionController();
  const gate = deferred();
  const p1 = ctrl.run({ config: makeConfig({ default: 1 }), agentId: 'main', runId: 'r1' }, () =>
    gate.promise.then(() => 'r1'),
  );
  const p2 = ctrl.run(
    { config: makeConfig({ default: 1 }), agentId: 'main', runId: 'r2' },
    async () => 'r2',
  );
  assert.equal(ctrl.snapshot().queuedTotal, 1);

  ctrl.reconfigure(makeConfig({ default: 0 }));
  assert.equal(await p2, 'r2');

  gate.resolve();
  assert.equal(await p1, 'r1');
  assert.equal(ctrl.snapshot().activeTotal, 0);
  assert.equal(ctrl.snapshot().queuedTotal, 0);
});

test('re-entrancy for same session and active-memory helper does not deadlock', async () => {
  const ctrl = new AgentSessionAdmissionController();
  const cfg = makeConfig({ default: 1, maxWaitMs: 500 });
  const result = await ctrl.run(
    { config: cfg, agentId: 'main', sessionKey: 'agent:main:thread-1', runId: 'run-1' },
    async () => {
      const same = await ctrl.run(
        { config: cfg, agentId: 'main', sessionKey: 'agent:main:thread-1', runId: 'run-1-inner' },
        async () => 'same-ok',
      );
      const memory = await ctrl.run(
        {
          config: cfg,
          agentId: 'main',
          sessionKey: 'agent:main:thread-1:active-memory:abc123',
          runId: 'run-1-mem',
        },
        async () => 'mem-ok',
      );
      return `${same}+${memory}`;
    },
  );
  assert.equal(result, 'same-ok+mem-ok');
  assert.equal(ctrl.snapshot().activeTotal, 0);
});

test('global singleton supports suspend/resume style repeated acquisition', async () => {
  resetGlobalAgentSessionAdmissionController();
  try {
    const cfg = makeConfig({ default: 1 });
    const first = await withAgentSessionAdmission(
      { config: cfg, agentId: 'main', sessionKey: 'agent:main:s1', runId: 'run-s' },
      async () => 'suspended',
    );
    const second = await withAgentSessionAdmission(
      { config: cfg, agentId: 'main', sessionKey: 'agent:main:s1', runId: 'run-s' },
      async () => 'resumed',
    );
    assert.deepEqual([first, second], ['suspended', 'resumed']);
    assert.equal(getGlobalAgentSessionAdmissionController().snapshot().activeTotal, 0);
  } finally {
    resetGlobalAgentSessionAdmissionController();
  }
});

test('burst above limit bounds peak active sessions and memory while unrelated agents progress', async () => {
  const ctrl = new AgentSessionAdmissionController();
  const cfg = makeConfig({
    default: 1,
    overrides: { main: 2, researcher: 1, reviewer: 2 },
    maxWaitMs: 10_000,
    maxQueuePerAgent: 50,
  });

  // Shared global lane with maxConcurrent = 4 simulating OpenClaw's main lane.
  let globalActive = 0;
  let globalPeak = 0;
  const globalWaiters = [];
  async function withGlobalLane(fn) {
    if (globalActive >= 4) {
      await new Promise((resolve) => globalWaiters.push(resolve));
    }
    globalActive += 1;
    if (globalActive > globalPeak) globalPeak = globalActive;
    try {
      return await fn();
    } finally {
      globalActive -= 1;
      const next = globalWaiters.shift();
      if (next) next();
    }
  }

  const SESSION_BYTES = 4 * 1024 * 1024; // 4 MiB per active session buffer
  let liveSessionBytes = 0;
  let peakSessionBytes = 0;
  const mainGates = [];
  const researcherGates = [];
  let reviewerCompletedWhileOthersQueued = false;

  const runSession = (agentId, id, gatePromise) =>
    ctrl.run({ config: cfg, agentId, runId: id, sessionKey: `agent:${agentId}:${id}` }, () =>
      withGlobalLane(async () => {
        const buf = Buffer.alloc(SESSION_BYTES, 1);
        liveSessionBytes += buf.byteLength;
        if (liveSessionBytes > peakSessionBytes) peakSessionBytes = liveSessionBytes;
        try {
          await gatePromise;
          return buf[0];
        } finally {
          liveSessionBytes -= buf.byteLength;
        }
      }),
    );

  // Launch burst: 10 main (cap 2) + 8 researcher (cap 1) = 18 competing sessions.
  const mainPromises = Array.from({ length: 10 }, (_, i) => {
    const g = deferred();
    mainGates.push(g);
    return runSession('main', `m-${i}`, g.promise);
  });
  const researcherPromises = Array.from({ length: 8 }, (_, i) => {
    const g = deferred();
    researcherGates.push(g);
    return runSession('researcher', `r-${i}`, g.promise);
  });

  await new Promise((r) => setImmediate(r));
  const midSnap = ctrl.snapshot();
  assert.equal(midSnap.perAgent.main.active, 2);
  assert.equal(midSnap.perAgent.main.queued, 8);
  assert.equal(midSnap.perAgent.researcher.active, 1);
  assert.equal(midSnap.perAgent.researcher.queued, 7);
  assert.equal(globalActive, 3); // 2 main + 1 researcher; 1 global lane slot free!

  // Unrelated reviewer agent arrives mid-burst and MUST progress while main & researcher are queued.
  const reviewerDone = await Promise.all([
    runSession('reviewer', 'rev-0', Promise.resolve()),
    runSession('reviewer', 'rev-1', Promise.resolve()),
  ]);
  assert.deepEqual(reviewerDone, [1, 1]);
  const afterReviewerSnap = ctrl.snapshot();
  if (
    afterReviewerSnap.perAgent.main.queued > 0 &&
    afterReviewerSnap.perAgent.researcher.queued > 0
  ) {
    reviewerCompletedWhileOthersQueued = true;
  }
  assert.equal(reviewerCompletedWhileOthersQueued, true);

  // Drain all burst sessions.
  for (const g of mainGates) g.resolve();
  for (const g of researcherGates) g.resolve();
  await Promise.all([...mainPromises, ...researcherPromises]);

  const finalSnap = ctrl.snapshot();
  assert.equal(finalSnap.activeTotal, 0);
  assert.equal(finalSnap.queuedTotal, 0);
  assert.equal(finalSnap.peaks.perAgent.main.active, 2);
  assert.equal(finalSnap.peaks.perAgent.researcher.active, 1);
  assert.equal(finalSnap.peaks.perAgent.reviewer.active, 2);
  // Bounded by the sum of per-agent caps (2 + 1 + 2 = 5), never the burst size (20).
  assert.ok(finalSnap.peaks.activeTotal <= 5, `peak activeTotal=${finalSnap.peaks.activeTotal}`);
  assert.ok(globalPeak <= 4, `globalPeak=${globalPeak}`);
  assert.ok(
    peakSessionBytes <= 4 * SESSION_BYTES,
    `peakSessionBytes=${peakSessionBytes} exceeded ${4 * SESSION_BYTES}`,
  );
  assert.ok(finalSnap.peakRssBytes > 0);
  console.log(
    `[burst-metrics] activeTotalPeak=${finalSnap.peaks.activeTotal} mainPeak=${finalSnap.peaks.perAgent.main.active} researcherPeak=${finalSnap.peaks.perAgent.researcher.active} reviewerPeak=${finalSnap.peaks.perAgent.reviewer.active} globalPeak=${globalPeak} peakSessionMiB=${(peakSessionBytes / 1048576).toFixed(1)} unboundedSessionMiB=${((20 * SESSION_BYTES) / 1048576).toFixed(1)} peakRssMiB=${(finalSnap.peakRssBytes / 1048576).toFixed(1)}`,
  );
});

test('shared resolve vectors match the sidecar queue module', {
  skip: !fs.existsSync(sidecarQueuePath),
}, async () => {
  const sidecarQueue = await import(pathToFileURL(sidecarQueuePath).href);
  const vectors = JSON.parse(fs.readFileSync(resolveVectorsPath, 'utf8'));
  assert.ok(vectors.length > 0);
  for (const vector of vectors) {
    const gateway = resolveSessionConcurrencyFromConfig(vector.config, vector.env);
    const sidecar = sidecarQueue.resolveSessionConcurrencyFromConfig(vector.config, vector.env);
    assert.deepEqual(gateway, vector.expect, vector.name);
    assert.deepEqual(sidecar, vector.expect, vector.name);
  }
});

test('pinned openclaw 2026.10.35 patch anchors, Zod schema validation, and runtime call site', async () => {
  const upstreamDist = ensureOpenclawDist();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-session-concurrency-'));
  try {
    const dist = path.join(tmp, 'dist');
    fs.mkdirSync(dist);
    for (const file of fs.readdirSync(upstreamDist).filter((f) => f.endsWith('.mjs'))) {
      fs.copyFileSync(path.join(upstreamDist, file), path.join(dist, file));
    }

    const patchPy = path.join(here, 'patch.py');
    execFileSync('python3', [patchPy, '--dist', dist, '--mode', 'check']);
    execFileSync('python3', [patchPy, '--dist', dist, '--mode', 'apply']);
    // Idempotent second apply.
    execFileSync('python3', [patchPy, '--dist', dist, '--mode', 'apply']);

    const find = (prefix, contains) =>
      fs
        .readdirSync(dist)
        .filter((f) => f.startsWith(prefix) && f.endsWith('.mjs'))
        .map((f) => path.join(dist, f))
        .find((f) => fs.readFileSync(f, 'utf8').includes(contains));

    const zodSchemaFile = find('zod-schema-', 'const AgentDefaultsSchema = strictObject({');
    const zodCoreFile = find('zod-schema.core-', 'const AgentEntryBaseSchema = strictObject({');
    const embeddedFile = find(
      'embedded-agent-',
      'function createEmbeddedRunLaneController(options) {',
    );
    const schemasBundle = find('schemas-', 'strictObject');

    assert.ok(zodSchemaFile && zodCoreFile && embeddedFile && schemasBundle);
    for (const f of [
      zodSchemaFile,
      zodCoreFile,
      embeddedFile,
      path.join(dist, 'axle-session-admission-queue.mjs'),
      path.join(dist, 'axle-agent-session-concurrency.mjs'),
    ]) {
      execFileSync(process.execPath, ['--check', f]);
    }

    // Extract the patched sessionConcurrency field definition and validate it with OpenClaw's bundled Zod v4.
    const zodSrc = fs.readFileSync(zodSchemaFile, 'utf8');
    const start = zodSrc.indexOf('sessionConcurrency: union([');
    const end = zodSrc.indexOf('/* axle agent-session-concurrency */', start);
    assert.ok(start > 0 && end > start, 'patched sessionConcurrency schema block not found');
    const fieldExpr = zodSrc.slice(start, end).trim().replace(/,$/, '');
    const zod = await import(pathToFileURL(schemasBundle).href);
    const schema = vm.runInNewContext(`strictObject({ ${fieldExpr} })`, {
      strictObject: zod.qn,
      union: zod.or,
      number: zod.Pn,
      record: zod.Un,
      string: zod.Jn,
    });

    assert.equal(schema.safeParse({}).success, true);
    assert.equal(schema.safeParse({ sessionConcurrency: 0 }).success, true);
    assert.equal(schema.safeParse({ sessionConcurrency: 2 }).success, true);
    assert.equal(
      schema.safeParse({
        sessionConcurrency: {
          default: 1,
          overrides: { main: 2, reviewer: 0 },
          maxWaitMs: 30_000,
          maxQueuePerAgent: 25,
        },
      }).success,
      true,
    );
    assert.equal(schema.safeParse({ sessionConcurrency: { default: -1 } }).success, false);
    assert.equal(schema.safeParse({ sessionConcurrency: { maxWaitMs: 0 } }).success, false);
    assert.equal(schema.safeParse({ sessionConcurrency: { maxQueuePerAgent: -1 } }).success, false);
    assert.equal(
      schema.safeParse({ sessionConcurrency: { overrides: { 'Bad Key': 2 } } }).success,
      false,
    );
    assert.equal(schema.safeParse({ sessionConcurrency: { extra: 1 } }).success, false);

    // Verify embedded-agent wraps global-lane enqueue with axleWithAgentSessionAdmission.
    const embeddedSrc = fs.readFileSync(embeddedFile, 'utf8');
    assert.match(
      embeddedSrc,
      /import \{ withAgentSessionAdmission as axleWithAgentSessionAdmission \} from "\.\/axle-agent-session-concurrency\.mjs";/,
    );
    assert.match(
      embeddedSrc,
      /axleWithAgentSessionAdmission\(\{[\s\S]*?\}, \(\) => enqueue\(params, options\.globalLane, runTicket, globalOpts\)\.catch\(rethrowQueueError\)\);/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
