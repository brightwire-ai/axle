import { HttpError } from '../http.js';

export const MAX_QUEUE_SECONDS_CEILING = 1800;
export const MAX_TURN_SECONDS_CEILING = 3600;

export const DEFAULT_TURN_LIMITS = Object.freeze({
  turnsPerMinute: 6,
  turnsPerDay: 100,
  maxQueueSeconds: 900,
  maxTurnSeconds: 900,
  conversationMessages: 20,
  conversationCharacters: 32000,
  maxFiles: 5,
  maxFileBytes: 25 * 1024 * 1024,
});

export class TurnLimits {
  constructor() {
    this.windows = new Map();
  }

  check(key, limit, now) {
    // Prune idle users as well as the current window so memory stays bounded.
    for (const [user, times] of this.windows) {
      const live = times.filter((at) => at > now - 60000);
      if (live.length) this.windows.set(user, live);
      else this.windows.delete(user);
    }
    if ((this.windows.get(key)?.length || 0) >= limit)
      throw new HttpError(429, 'assistant turn limit reached', { reason: 'rate' });
  }

  record(key, now) {
    this.windows.set(key, [...(this.windows.get(key) || []), now]);
  }
}
