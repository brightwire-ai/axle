/**
 * Mailgun webhook signature: signature == hex(HMAC-SHA256(key, timestamp + token)).
 * Verification is constant-time; timestamps outside the skew window and
 * replayed tokens are refused. The replay cache is in-memory (single replica).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface SignatureFields {
  timestamp?: unknown;
  token?: unknown;
  signature?: unknown;
}

export type SignatureFailure = 'missing' | 'timestamp' | 'skew' | 'mismatch' | 'replay';

export interface VerifyOptions {
  key: string;
  skewSeconds: number;
  nowMs?: () => number;
  replay?: ReplayCache;
}

/** LRU set of seen tokens with a TTL. */
export class ReplayCache {
  private readonly seen = new Map<string, number>();
  constructor(
    private readonly ttlMs = 60 * 60 * 1000,
    private readonly max = 10000,
  ) {}

  /** Returns true if the token was already seen (and still within TTL). Records it otherwise. */
  checkAndRecord(token: string, nowMs: number): boolean {
    this.prune(nowMs);
    const exp = this.seen.get(token);
    if (exp !== undefined && exp > nowMs) {
      // refresh LRU position
      this.seen.delete(token);
      this.seen.set(token, exp);
      return true;
    }
    this.seen.delete(token);
    this.seen.set(token, nowMs + this.ttlMs);
    while (this.seen.size > this.max) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return false;
  }

  get size(): number {
    return this.seen.size;
  }

  private prune(nowMs: number): void {
    // Map iteration is insertion-ordered; expired entries cluster at the front.
    for (const [k, exp] of this.seen) {
      if (exp <= nowMs) this.seen.delete(k);
      else break;
    }
  }
}

export function computeSignature(key: string, timestamp: string, token: string): string {
  return createHmac('sha256', key)
    .update(timestamp + token)
    .digest('hex');
}

function asString(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return null;
}

export function verifySignature(
  fields: SignatureFields,
  opts: VerifyOptions,
): { ok: true } | { ok: false; reason: SignatureFailure } {
  const timestamp = asString(fields.timestamp);
  const token = asString(fields.token);
  const signature = asString(fields.signature);
  if (!timestamp || !token || !signature) return { ok: false, reason: 'missing' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'timestamp' };
  if (token.length > 256 || !/^[A-Za-z0-9._~-]+$/.test(token))
    return { ok: false, reason: 'missing' };

  const nowMs = (opts.nowMs ?? Date.now)();
  const tsMs = Number(timestamp) * 1000;
  if (Math.abs(nowMs - tsMs) > opts.skewSeconds * 1000) return { ok: false, reason: 'skew' };

  const expected = Buffer.from(computeSignature(opts.key, timestamp, token), 'hex');
  let given: Buffer;
  try {
    if (!/^[0-9a-fA-F]+$/.test(signature)) return { ok: false, reason: 'mismatch' };
    given = Buffer.from(signature, 'hex');
  } catch {
    return { ok: false, reason: 'mismatch' };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return { ok: false, reason: 'mismatch' };

  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (opts.replay && opts.replay.checkAndRecord(token, nowMs))
    return { ok: false, reason: 'replay' };
  return { ok: true };
}
