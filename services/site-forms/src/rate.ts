/**
 * In-memory sliding window, one replica, same limitation as mail-inbound:
 * a restart clears the counters. A rejected request is not recorded, and the
 * caller must not store it.
 */

const HOUR_MS = 60 * 60 * 1000;

export class SlidingCounter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly windowMs = HOUR_MS) {}

  hit(key: string, nowMs: number): number {
    const arr = (this.hits.get(key) ?? []).filter((t) => t > nowMs - this.windowMs);
    arr.push(nowMs);
    this.hits.set(key, arr);
    if (this.hits.size > 50000) {
      for (const k of this.hits.keys()) {
        if (this.hits.size <= 25000) break;
        this.hits.delete(k);
      }
    }
    return arr.length;
  }

  count(key: string, nowMs: number): number {
    return (this.hits.get(key) ?? []).filter((t) => t > nowMs - this.windowMs).length;
  }
}

export type RateReason = 'rate-client' | 'rate-form';

export class RateLimiter {
  private readonly perClient = new SlidingCounter();
  private readonly perForm = new SlidingCounter();
  constructor(
    private readonly maxPerClient: number,
    private readonly maxPerForm: number,
  ) {}

  /**
   * Records the attempt when it is still under both caps.
   * `0` on either cap disables that cap. A rejection is not recorded.
   */
  check(clientKey: string, formKey: string, nowMs: number): RateReason | null {
    if (this.maxPerClient > 0 && this.perClient.count(clientKey, nowMs) >= this.maxPerClient)
      return 'rate-client';
    if (this.maxPerForm > 0 && this.perForm.count(formKey, nowMs) >= this.maxPerForm)
      return 'rate-form';
    if (this.maxPerClient > 0) this.perClient.hit(clientKey, nowMs);
    if (this.maxPerForm > 0) this.perForm.hit(formKey, nowMs);
    return null;
  }
}
