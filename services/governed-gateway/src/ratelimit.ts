/** Per-tenant token bucket. Process-local (one replica per gateway in v1). */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; updated: number }>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Returns true when the call is admitted. */
  take(tenant: string, perMinute: number): boolean {
    if (perMinute <= 0) return false;
    const t = this.now();
    const b = this.buckets.get(tenant) ?? { tokens: perMinute, updated: t };
    const refill = ((t - b.updated) / 60_000) * perMinute;
    b.tokens = Math.min(perMinute, b.tokens + refill);
    b.updated = t;
    if (b.tokens < 1) {
      this.buckets.set(tenant, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(tenant, b);
    return true;
  }
}
