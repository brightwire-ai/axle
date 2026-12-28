import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  heartbeatIntervalMs,
  postHeartbeat,
  startHeartbeat,
} from '../src/heartbeat.mjs';

function makeFakeClock() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  const cleared = [];

  function setIntervalFn(fn, ms) {
    const id = nextId++;
    const handle = {
      id,
      fn,
      ms,
      nextAt: now + ms,
      unreffed: false,
      unref() {
        this.unreffed = true;
        return this;
      },
    };
    timers.set(id, handle);
    return handle;
  }

  function clearIntervalFn(handle) {
    cleared.push(handle);
    if (handle && timers.has(handle.id)) {
      timers.delete(handle.id);
    }
  }

  function advance(deltaMs) {
    const target = now + deltaMs;
    while (true) {
      let earliest = null;
      for (const timer of timers.values()) {
        if (timer.nextAt <= target && (!earliest || timer.nextAt < earliest.nextAt)) {
          earliest = timer;
        }
      }
      if (!earliest) break;
      now = earliest.nextAt;
      earliest.nextAt += earliest.ms;
      earliest.fn();
    }
    now = target;
  }

  return { setIntervalFn, clearIntervalFn, advance, timers, cleared };
}

test('DEFAULT_HEARTBEAT_INTERVAL_MS is 60 seconds and env parser handles valid, zero, and invalid values', () => {
  assert.equal(DEFAULT_HEARTBEAT_INTERVAL_MS, 60_000);
  assert.equal(heartbeatIntervalMs({}), 60_000);
  assert.equal(heartbeatIntervalMs({ RUNNER_HEARTBEAT_INTERVAL_MS: '' }), 60_000);
  assert.equal(heartbeatIntervalMs({ RUNNER_HEARTBEAT_INTERVAL_MS: '   ' }), 60_000);
  assert.equal(heartbeatIntervalMs({ RUNNER_HEARTBEAT_INTERVAL_MS: '0' }), 0);
  assert.equal(heartbeatIntervalMs({ RUNNER_HEARTBEAT_INTERVAL_MS: '15000' }), 15_000);
  assert.equal(heartbeatIntervalMs({ RUNNER_HEARTBEAT_INTERVAL_MS: '  30000  ' }), 30_000);
  for (const bad of ['-1', '-5000', '12.5', 'abc', 'NaN', 'Infinity', '1e3']) {
    assert.equal(
      heartbeatIntervalMs({ RUNNER_HEARTBEAT_INTERVAL_MS: bad }),
      60_000,
      `invalid value ${bad} falls back to default`,
    );
  }
});

test('fake clock: heartbeat fires repeatedly at fixed interval while alive and unrefs the timer', () => {
  const clock = makeFakeClock();
  const payloads = [];

  const hb = startHeartbeat({
    postFn: (payload) => {
      payloads.push(payload);
    },
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });

  assert.equal(clock.timers.size, 1);
  const [handle] = [...clock.timers.values()];
  assert.equal(handle.ms, DEFAULT_HEARTBEAT_INTERVAL_MS);
  assert.equal(handle.unreffed, true, 'timer is unreffed so it never keeps the process alive');
  assert.equal(payloads.length, 0, 'does not fire before first interval');

  clock.advance(59_999);
  assert.equal(payloads.length, 0);

  clock.advance(1);
  assert.deepEqual(payloads, [{ heartbeat: true }]);

  clock.advance(180_000);
  assert.equal(payloads.length, 4);
  for (const p of payloads) {
    assert.deepEqual(p, { heartbeat: true });
  }

  hb.stop();
});

test('fake clock: stop() clears the timer, prevents further heartbeats, and is idempotent', () => {
  const clock = makeFakeClock();
  const payloads = [];
  let capturedTick = null;

  const hb = startHeartbeat({
    intervalMs: 10_000,
    postFn: (payload) => {
      payloads.push(payload);
    },
    setIntervalFn: (fn, ms) => {
      capturedTick = fn;
      return clock.setIntervalFn(fn, ms);
    },
    clearIntervalFn: clock.clearIntervalFn,
  });

  clock.advance(25_000);
  assert.equal(payloads.length, 2);

  hb.stop();
  assert.equal(clock.timers.size, 0, 'timer removed on stop');
  assert.equal(clock.cleared.length, 1, 'clearIntervalFn called once');

  // Advancing time after stop triggers no further heartbeats.
  clock.advance(100_000);
  assert.equal(payloads.length, 2);

  // Even a stray callback invocation after stop is ignored.
  capturedTick();
  assert.equal(payloads.length, 2);

  // Calling stop() repeatedly is idempotent and does not call clearIntervalFn again.
  hb.stop();
  hb.stop();
  assert.equal(clock.cleared.length, 1);
});

test('intervalMs of 0 disables heartbeat without scheduling a timer', () => {
  const clock = makeFakeClock();
  let calls = 0;

  const hb = startHeartbeat({
    intervalMs: 0,
    postFn: () => {
      calls += 1;
    },
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });

  assert.equal(clock.timers.size, 0);
  clock.advance(300_000);
  assert.equal(calls, 0);
  hb.stop();
  assert.equal(clock.cleared.length, 0);
});

test('fake clock: overlapping in-flight ticks are skipped rather than piling up', async () => {
  const clock = makeFakeClock();
  const resolvers = [];
  let calls = 0;

  const hb = startHeartbeat({
    intervalMs: 10_000,
    postFn: () => {
      calls += 1;
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    },
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });

  // First tick starts an in-flight request.
  clock.advance(10_000);
  assert.equal(calls, 1);

  // Three more intervals pass while the first request is still pending.
  clock.advance(30_000);
  assert.equal(calls, 1, 'overlapping ticks do not pile up while previous tick is pending');

  // Resolve the first request and flush microtasks.
  resolvers.shift()();
  await Promise.resolve();
  await Promise.resolve();

  // Next interval fires a new heartbeat.
  clock.advance(10_000);
  assert.equal(calls, 2);

  hb.stop();
  resolvers.shift()();
});

test('fake clock: async rejections and sync throws in postFn are reported via onError and do not stop the timer', async () => {
  const clock = makeFakeClock();
  const errors = [];
  let attempt = 0;

  const hb = startHeartbeat({
    intervalMs: 5_000,
    postFn: () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error('network blip'));
      if (attempt === 2) throw new Error('sync boom');
      return Promise.resolve({ ok: true });
    },
    onError: (err) => {
      errors.push(err.message);
      if (attempt === 2) throw new Error('onError blew up too');
    },
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
  });

  // Attempt 1: async rejection.
  clock.advance(5_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempt, 1);
  assert.deepEqual(errors, ['network blip']);

  // Attempt 2: synchronous throw + onError throwing.
  clock.advance(5_000);
  assert.equal(attempt, 2);
  assert.deepEqual(errors, ['network blip', 'sync boom']);

  // Attempt 3: succeeds after transient errors.
  clock.advance(5_000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempt, 3);
  assert.deepEqual(errors, ['network blip', 'sync boom']);

  hb.stop();
});

test('postHeartbeat posts { heartbeat: true } to /api/runners/:id/progress with runner bearer token', async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => '{"ok":true}',
    };
  };

  const res = await postHeartbeat(
    {
      controlApiUrl: 'http://control-api.axle.svc:8080///',
      id: 'job/1234-abcd',
      bootstrapToken: 'test-runner-token',
    },
    fetchFn,
  );

  assert.deepEqual(res, { ok: true, status: 200 });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'http://control-api.axle.svc:8080/api/runners/job%2F1234-abcd/progress',
  );
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, 'Bearer test-runner-token');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers.accept, 'application/json');
  assert.equal(calls[0].init.headers['user-agent'], 'axle-runner');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0].init.body), { heartbeat: true });
});

test('startHeartbeat works with default Node timers and stops cleanly', () => {
  const hb = startHeartbeat({
    intervalMs: 60_000,
    postFn: async () => ({ ok: true }),
  });
  hb.stop();
  hb.stop();
});

test('postHeartbeat rejects non-2xx responses and missing required claim fields', async () => {
  await assert.rejects(
    () =>
      postHeartbeat(
        { controlApiUrl: 'http://control-api:8080', id: 'run-1', bootstrapToken: 'tok' },
        async () => ({ ok: false, status: 503, text: async () => 'unavailable' }),
      ),
    /HTTP 503/,
  );

  await assert.rejects(
    () => postHeartbeat({ id: 'run-1', bootstrapToken: 'tok' }, async () => ({ ok: true })),
    /controlApiUrl/,
  );

  await assert.rejects(
    () =>
      postHeartbeat(
        { controlApiUrl: 'http://control-api:8080', bootstrapToken: 'tok' },
        async () => ({
          ok: true,
        }),
      ),
    /runner id/,
  );
});

test('runner.mjs wires startHeartbeat on run start and always stops it in finally before process.exit', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../src/runner.mjs', import.meta.url)), 'utf8');
  assert.match(
    src,
    /import\s*\{[^}]*\bheartbeatIntervalMs\b[^}]*\bpostHeartbeat\b[^}]*\bstartHeartbeat\b[^}]*\}\s*from\s*'\.\/heartbeat\.mjs'/,
  );

  const mainAt = src.indexOf('async function main');
  assert.ok(mainAt >= 0, 'main() exists in runner.mjs');
  const mainSrc = src.slice(mainAt);
  const finallyAt = mainSrc.indexOf('} finally {');
  assert.ok(finallyAt > 0, 'main() has a finally block');

  const bodyBeforeFinally = mainSrc.slice(0, finallyAt);
  assert.match(bodyBeforeFinally, /c = await claim\(\)/);
  assert.match(bodyBeforeFinally, /startHeartbeat\(/);
  assert.match(bodyBeforeFinally, /postHeartbeat\(/);
  assert.equal(
    bodyBeforeFinally.includes('process.exit('),
    false,
    'main() try/catch must not call process.exit() directly or finally { heartbeat.stop() } would be skipped',
  );

  const finallyBlock = mainSrc.slice(finallyAt);
  assert.match(finallyBlock, /heartbeat\?\.stop\(\)/);
});
