// Fair render queue (fleet-rendering PRD N4). One process-wide queue in front of both engines:
//   - at most `concurrency` renders run at once (Chromium is the memory ceiling);
//   - at most `perTenant` of them for one tenant, so one tenant's burst queues behind its own work only;
//   - the batch lane (module callers: an Akaunting month-end run) never takes the last `reserveInteractive`
//     slots, so an interactive diagram render always finds a slot;
//   - the queue is bounded overall and per tenant, and a job that waits longer than `maxWaitMs` is refused
//     (503 busy) instead of holding the caller's connection.
// FIFO among eligible jobs. State is in memory: the service is stateless across restarts by design (N3).

import { RenderError } from './errors.js';

export class FairScheduler {
  constructor({
    concurrency = 2,
    perTenant = 1,
    reserveInteractive = 1,
    queueMax = 32,
    perTenantQueueMax = 8,
    maxWaitMs = 30_000,
    now = Date.now,
  } = {}) {
    if (!(concurrency >= 1)) throw new Error('concurrency must be at least 1');
    this.concurrency = concurrency;
    this.perTenant = Math.max(1, Math.min(perTenant, concurrency));
    this.batchMax = Math.max(1, concurrency - Math.max(0, reserveInteractive));
    this.queueMax = queueMax;
    this.perTenantQueueMax = perTenantQueueMax;
    this.maxWaitMs = maxWaitMs;
    this.now = now;
    this.queue = [];
    this.running = 0;
    this.runningBatch = 0;
    this.byTenant = new Map();
  }

  get stats() {
    return { running: this.running, runningBatch: this.runningBatch, queued: this.queue.length };
  }

  /**
   * Run fn when a slot is free. fn receives {queueMs}. lane is 'interactive' or 'batch'.
   * @template T
   * @param {{ tenant: string, lane?: 'interactive'|'batch' }} job
   * @param {(meta: { queueMs: number }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  run({ tenant, lane = 'interactive' }, fn) {
    if (this.queue.length >= this.queueMax)
      return Promise.reject(new RenderError(503, 'busy', 'render queue is full; retry shortly'));
    const queuedForTenant = this.queue.filter((j) => j.tenant === tenant).length;
    if (queuedForTenant >= this.perTenantQueueMax)
      return Promise.reject(
        new RenderError(429, 'busy', 'too many queued renders for this tenant; retry shortly'),
      );
    return new Promise((resolve, reject) => {
      const job = {
        tenant,
        lane: lane === 'batch' ? 'batch' : 'interactive',
        fn,
        resolve,
        reject,
        enqueuedAt: this.now(),
        timer: null,
      };
      if (this.maxWaitMs > 0) {
        job.timer = setTimeout(() => {
          const i = this.queue.indexOf(job);
          if (i === -1) return;
          this.queue.splice(i, 1);
          reject(new RenderError(503, 'busy', 'render queue wait exceeded; retry shortly'));
        }, this.maxWaitMs);
      }
      this.queue.push(job);
      this.pump();
    });
  }

  eligible(job) {
    if (this.running >= this.concurrency) return false;
    if ((this.byTenant.get(job.tenant) || 0) >= this.perTenant) return false;
    if (job.lane === 'batch' && this.runningBatch >= this.batchMax) return false;
    return true;
  }

  pump() {
    for (let i = 0; i < this.queue.length && this.running < this.concurrency; ) {
      const job = this.queue[i];
      if (!this.eligible(job)) {
        i += 1;
        continue;
      }
      this.queue.splice(i, 1);
      this.start(job);
    }
  }

  start(job) {
    if (job.timer) clearTimeout(job.timer);
    this.running += 1;
    if (job.lane === 'batch') this.runningBatch += 1;
    this.byTenant.set(job.tenant, (this.byTenant.get(job.tenant) || 0) + 1);
    const queueMs = this.now() - job.enqueuedAt;
    Promise.resolve()
      .then(() => job.fn({ queueMs }))
      .then(job.resolve, job.reject)
      .finally(() => {
        this.running -= 1;
        if (job.lane === 'batch') this.runningBatch -= 1;
        const left = (this.byTenant.get(job.tenant) || 1) - 1;
        if (left > 0) this.byTenant.set(job.tenant, left);
        else this.byTenant.delete(job.tenant);
        this.pump();
      });
  }
}
