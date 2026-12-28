// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Wraps a fetch impl with a hard per-request timeout via AbortController.
// WHY: a stalled Drive export (HTTP that never completes) hung the whole run for 7+ min
// until activeDeadlineSeconds killed it (c=4 canary 2026-06-29). Every upstream call now
// has a deadline so one bad request fails fast and the worker pool keeps moving.
function withTimeout(fetchImpl, timeoutMs) {
  return async (url, opts = {}) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...opts, signal: ac.signal });
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error(`request timeout after ${timeoutMs}ms`);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { withTimeout };
