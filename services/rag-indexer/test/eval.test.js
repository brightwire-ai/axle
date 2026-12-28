const test = require('node:test');
const assert = require('node:assert');
const { runEval } = require('../src/eval');

function fake(status, calls) {
  return async (url, opts = {}) => {
    calls.push({
      url: String(url),
      method: opts.method || 'GET',
      body: opts.body && JSON.parse(opts.body),
    });
    const ok = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
    if (String(url).endsWith('/status')) return ok(status);
    if (String(url).endsWith('/eval/seed')) return ok({ generated: 3, upserted: 3 });
    if (String(url).endsWith('/eval/run'))
      return ok({
        runs: [
          { mode: 'vector', recall_at_5: 0.9 },
          { mode: 'hybrid', recall_at_5: 0.95 },
        ],
      });
    return { ok: false, status: 404, text: async () => 'nope' };
  };
}

test('seeds when empty, then runs', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  const calls = [];
  const out = await runEval({
    ragUrl: 'http://rag',
    env: { RAG_EVAL_SEED_N: '12' },
    fetchImpl: fake({ eval: { questions: 0 }, totals: { documents: 5 } }, calls),
    log: () => {},
  });
  assert.deepStrictEqual(
    calls.map((c) => c.url.replace('http://rag', '')),
    ['/status', '/eval/seed', '/eval/run'],
  );
  assert.deepStrictEqual(calls[1].body, { n: 12 });
  assert.strictEqual(out.runs.length, 2);
});

test('does not reseed an existing set; skips an empty corpus', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  let calls = [];
  await runEval({
    ragUrl: 'http://rag',
    env: {},
    fetchImpl: fake({ eval: { questions: 7 }, totals: { documents: 5 } }, calls),
    log: () => {},
  });
  assert.deepStrictEqual(
    calls.map((c) => c.url.replace('http://rag', '')),
    ['/status', '/eval/run'],
  );
  calls = [];
  const out = await runEval({
    ragUrl: 'http://rag',
    env: {},
    fetchImpl: fake({ eval: { questions: 0 }, totals: { documents: 0 } }, calls),
    log: () => {},
  });
  assert.deepStrictEqual(out.runs, []);
  assert.strictEqual(calls.length, 1);
});

test('an HTTP error fails the job', async () => {
  process.env.RAG_API_TOKEN = 'tok';
  await assert.rejects(
    () =>
      runEval({
        ragUrl: 'http://rag',
        env: {},
        fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'down' }),
        log: () => {},
      }),
    /HTTP 503/,
  );
});
