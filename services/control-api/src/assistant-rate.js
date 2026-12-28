// Durable assistant rate limits and quotas backed by Postgres `assistant_rate`
// (AX3, PRD hub-admin-assistant-kit section 9.5, acceptance criterion A10).
//
// Atomic check-and-increment survives process restarts and concurrent writers.

const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

export function rateWindowStartIso(nowMs, windowMs = DEFAULT_WINDOW_MS) {
  const bucket = Math.floor(nowMs / windowMs) * windowMs;
  return new Date(bucket).toISOString();
}

export class MemoryAssistantRateStore {
  constructor() {
    this.buckets = new Map();
  }

  #key(scope, key, windowStartIso) {
    return `${scope}\0${key}\0${windowStartIso}`;
  }

  async consume({ scope, key, windowStartIso, limit }) {
    const k = this.#key(scope, key, windowStartIso);
    const cur = this.buckets.get(k) || 0;
    if (cur >= limit) {
      return { allowed: false, count: cur, limit };
    }
    const next = cur + 1;
    this.buckets.set(k, next);
    return { allowed: true, count: next, limit };
  }

  async current({ scope, key, windowStartIso }) {
    return this.buckets.get(this.#key(scope, key, windowStartIso)) || 0;
  }
}

export class PgAssistantRateStore {
  constructor(pool) {
    this.pool = pool;
  }

  async consume({ scope, key, windowStartIso, limit }) {
    const res = await this.pool.query(
      `INSERT INTO assistant_rate (scope, key, window_start, count)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope, key, window_start)
       DO UPDATE SET count = assistant_rate.count + 1
       WHERE assistant_rate.count < $4
       RETURNING count`,
      [scope, key, windowStartIso, limit],
    );
    if (!res.rows.length) {
      return { allowed: false, count: limit, limit };
    }
    return { allowed: true, count: Number(res.rows[0].count), limit };
  }

  async current({ scope, key, windowStartIso }) {
    const res = await this.pool.query(
      `SELECT count FROM assistant_rate WHERE scope = $1 AND key = $2 AND window_start = $3`,
      [scope, key, windowStartIso],
    );
    return res.rows[0] ? Number(res.rows[0].count) : 0;
  }
}

export class AssistantRateLimiter {
  constructor({ store, now = Date.now } = {}) {
    if (!store) throw new Error('AssistantRateLimiter requires a store');
    this.store = store;
    this.now = now;
  }

  /**
   * Atomically consume 1 unit in the current fixed window for `(scope, key)`.
   * Returns `{ allowed, count, limit, windowStart }`.
   */
  async consume({ scope, key, limit, windowMs = DEFAULT_WINDOW_MS }) {
    const cleanScope = String(scope || '').trim();
    const cleanKey = String(key || '').trim();
    const cap = Number(limit);
    if (!cleanScope || !cleanKey || !Number.isInteger(cap) || cap < 1) {
      throw new Error(
        'AssistantRateLimiter.consume requires scope, key, and positive integer limit',
      );
    }
    const windowStart = rateWindowStartIso(this.now(), windowMs);
    const result = await this.store.consume({
      scope: cleanScope,
      key: cleanKey,
      windowStartIso: windowStart,
      limit: cap,
    });
    return { ...result, windowStart };
  }

  async current({ scope, key, windowMs = DEFAULT_WINDOW_MS }) {
    const windowStart = rateWindowStartIso(this.now(), windowMs);
    return this.store.current({
      scope: String(scope || '').trim(),
      key: String(key || '').trim(),
      windowStartIso: windowStart,
    });
  }
}
