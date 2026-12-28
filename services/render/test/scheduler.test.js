import assert from 'node:assert/strict';
import test from 'node:test';
import { FairScheduler } from '../src/scheduler.js';

function gate() {
  let open;
  const p = new Promise((r) => {
    open = r;
  });
  return { p, open };
}
const tick = () => new Promise((r) => setImmediate(r));

test('one tenant cannot hold more than its per-tenant share; another tenant still runs', async () => {
  const s = new FairScheduler({ concurrency: 2, perTenant: 1, maxWaitMs: 0 });
  const g = gate();
  const order = [];
  const a1 = s.run({ tenant: 'a' }, async () => {
    order.push('a1');
    await g.p;
  });
  const a2 = s.run({ tenant: 'a' }, async () => {
    order.push('a2');
  });
  const b1 = s.run({ tenant: 'b' }, async () => {
    order.push('b1');
  });
  await b1;
  assert.deepEqual(order, ['a1', 'b1'], 'b1 overtook a2, which waits for a1');
  g.open();
  await Promise.all([a1, a2]);
  assert.deepEqual(order, ['a1', 'b1', 'a2']);
});

test('a month-end batch never takes the reserved interactive slot', async () => {
  const s = new FairScheduler({
    concurrency: 2,
    perTenant: 2,
    reserveInteractive: 1,
    maxWaitMs: 0,
  });
  const g = gate();
  const running = [];
  const batch = [1, 2, 3].map((i) =>
    s.run({ tenant: `books-${i}`, lane: 'batch' }, async () => {
      running.push(`batch${i}`);
      await g.p;
    }),
  );
  await tick();
  assert.deepEqual(running, ['batch1'], 'only one batch job runs while the other slot is reserved');
  const diagram = s.run({ tenant: 'acme', lane: 'interactive' }, async () => {
    running.push('diagram');
  });
  await diagram;
  assert.ok(running.includes('diagram'));
  g.open();
  await Promise.all(batch);
});

test('queue bounds: overall and per tenant, typed busy errors', async () => {
  const s = new FairScheduler({ concurrency: 1, queueMax: 2, perTenantQueueMax: 1, maxWaitMs: 0 });
  const g = gate();
  const first = s.run({ tenant: 'a' }, () => g.p);
  const queued = s.run({ tenant: 'a' }, async () => {});
  await assert.rejects(
    s.run({ tenant: 'a' }, async () => {}),
    (err) => err.status === 429 && err.code === 'busy',
  );
  const other = s.run({ tenant: 'b' }, async () => {});
  await assert.rejects(
    s.run({ tenant: 'c' }, async () => {}),
    (err) => err.status === 503 && err.code === 'busy',
  );
  g.open();
  await Promise.all([first, queued, other]);
  assert.deepEqual(s.stats, { running: 0, runningBatch: 0, queued: 0 });
});

test('a job that waits past maxWaitMs is refused, and a failing job frees its slot', async () => {
  const s = new FairScheduler({ concurrency: 1, maxWaitMs: 20 });
  const g = gate();
  const hog = s.run({ tenant: 'a' }, () => g.p);
  await assert.rejects(
    s.run({ tenant: 'b' }, async () => {}),
    (err) => err.code === 'busy',
  );
  g.open();
  await hog;
  await assert.rejects(
    s.run({ tenant: 'a' }, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(await s.run({ tenant: 'a' }, async ({ queueMs }) => typeof queueMs), 'number');
});
