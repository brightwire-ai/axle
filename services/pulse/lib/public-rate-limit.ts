/**
 * Best-effort in-memory token bucket for public unauthenticated surfaces.
 * Per-process only (no Redis) — soft DoS brake, not a hard multi-replica quota.
 */

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const buckets = new Map<string, Bucket>();

/** Prune stale keys occasionally so long-lived pods don't leak memory. */
const MAX_KEYS = 10_000;
const PRUNE_EVERY = 200;
let opsSincePrune = 0;

function prune(now: number, idleMs: number) {
  for (const [k, b] of buckets) {
    if (now - b.updatedAt > idleMs) buckets.delete(k);
  }
  // Hard cap: drop oldest half if still over limit.
  if (buckets.size > MAX_KEYS) {
    const keys = [...buckets.entries()]
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      .slice(0, Math.floor(buckets.size / 2));
    for (const [k] of keys) buckets.delete(k);
  }
}

/**
 * Take one token from `key`'s bucket.
 * @param capacity max burst
 * @param refillPerMs tokens added per ms (e.g. 20/min → 20/60000)
 */
export function takeToken(
  key: string,
  opts: { capacity?: number; refillPerMs?: number } = {},
): RateLimitResult {
  const capacity = opts.capacity ?? 30;
  const refillPerMs = opts.refillPerMs ?? 30 / 60_000; // 30/min default
  const now = Date.now();

  opsSincePrune += 1;
  if (opsSincePrune >= PRUNE_EVERY) {
    opsSincePrune = 0;
    prune(now, 15 * 60_000);
  }

  let b = buckets.get(key);
  if (!b) {
    b = { tokens: capacity, updatedAt: now };
    buckets.set(key, b);
  } else {
    const elapsed = Math.max(0, now - b.updatedAt);
    b.tokens = Math.min(capacity, b.tokens + elapsed * refillPerMs);
    b.updatedAt = now;
  }

  if (b.tokens < 1) {
    const need = 1 - b.tokens;
    const retryAfterMs = Math.ceil(need / refillPerMs);
    return { allowed: false, remaining: 0, retryAfterMs };
  }

  b.tokens -= 1;
  return {
    allowed: true,
    remaining: Math.floor(b.tokens),
    retryAfterMs: 0,
  };
}

/** Test helper — clear all buckets. */
export function resetRateLimitForTests() {
  buckets.clear();
  opsSincePrune = 0;
}
