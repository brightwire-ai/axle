// Shared plumbing of the hub fleet read models (docs/plan/hub-pulse-plan.md 4.5, card HP03): the `shape`
// query, the flat-row projection the dataset producer's `kind: rows` path reads (one JSON array, scalar
// columns only), a short in-memory cache and the per-source `unavailable` reason.

import { HttpError } from './http.js';

/** `shape` query: omitted -> 'default', `rows` -> 'rows', anything else 400. */
export function parseShape(query) {
  const v = typeof query?.get === 'function' ? query.get('shape') : query?.shape;
  if (v === undefined || v === null || v === '') return 'default';
  if (v === 'rows') return 'rows';
  throw new HttpError(400, 'shape must be rows (or omitted)');
}

/** Every row carries exactly `columns`, missing values null (the producer selects manifest columns out of them). */
export function pickColumns(row, columns) {
  return Object.fromEntries(columns.map((c) => [c, row[c] === undefined ? null : row[c]]));
}

/** Reason text for a failed source: an HttpError message (already caller-safe) or a generic line. */
export function reasonOf(err, fallback) {
  if (err instanceof HttpError)
    return err.details?.reason ? `${err.message}: ${err.details.reason}` : err.message;
  return fallback;
}

/** Value cache with a TTL per key; a rejected produce is not cached. */
export class TtlCache {
  constructor({ seconds = 60, now = Date.now, max = 16 } = {}) {
    this.ms = Math.max(0, Number(seconds) || 0) * 1000;
    this.now = now;
    this.max = max;
    this.map = new Map();
  }

  async get(key, produce) {
    const hit = this.map.get(key);
    if (hit && hit.exp > this.now()) return hit.value;
    const value = await produce();
    if (this.ms > 0) {
      this.map.set(key, { value, exp: this.now() + this.ms });
      if (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    }
    return value;
  }
}

/** Per-tenant fan-out width for the fleet read models (team, telemetry reads). */
export const FAN_OUT = 8;

/** `fn` over `items` with at most `limit` in flight; results in input order. A rejection rejects the whole map. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}

/** `promise` or, after `ms`, `{ timedOut: true }`; the timer never keeps the process alive. */
export function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
    timer.unref?.();
  });
  return Promise.race([promise.then((value) => ({ value })), deadline]).finally(() =>
    clearTimeout(timer),
  );
}
