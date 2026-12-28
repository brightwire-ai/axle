// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Bounded-concurrency map. Zero deps. Preserves input order in the output array.
// Per-item errors are isolated: a rejected worker yields a {error} sentinel at that
// index instead of aborting the whole batch (the indexer must not let one bad doc
// kill the run — matches the no-silent-drop / keep-going discipline).
async function mapPool(items, concurrency, worker) {
  const limit = Math.max(1, Number(concurrency) || 1);
  const results = new Array(items.length);
  let next = 0;

  async function runner() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await worker(items[i], i);
      } catch (e) {
        results[i] = { error: e.message };
      }
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(runners);
  return results;
}

module.exports = { mapPool };
