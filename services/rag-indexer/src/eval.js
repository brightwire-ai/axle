// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Nightly retrieval eval (RG04): `node src/eval.js`, run by the module's rag-eval CronJob with
// the indexer image. Talks only to the tenant rag-api (never the database):
//   1. GET /status; when the tenant has no eval questions and RAG_EVAL_SEED_WHEN_EMPTY is on,
//      POST /eval/seed (synthetic paraphrase + keyword questions from the tenant's own corpus);
//   2. POST /eval/run (default configurations: vector, hybrid, and hybrid+rerank when a rerank
//      provider is configured); the API records one eval_runs row per configuration;
//   3. prints one JSON line per run. Exit 1 when a call fails, 0 otherwise (a low score is data,
//      not a failure).
// Env: RAG_API_URL, RAG_API_TOKEN (required); RAG_EVAL_SEED_WHEN_EMPTY (true), RAG_EVAL_SEED_N (40),
//      RAG_EVAL_TIMEOUT_MS (900000)
const { _authHeaders } = require('./ragClient');
const { withTimeout } = require('./fetchTimeout');

async function call(fetchImpl, url, method = 'GET', body) {
  const res = await fetchImpl(url, {
    method,
    headers: _authHeaders(body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok)
    throw new Error(
      `${method} ${url.replace(/^https?:\/\/[^/]+/, '')} -> HTTP ${res.status}: ${text.slice(0, 200)}`,
    );
  return JSON.parse(text || '{}');
}

async function runEval({ ragUrl, env = process.env, fetchImpl = fetch, log = console.log }) {
  const timed = withTimeout(fetchImpl, Math.max(10000, Number(env.RAG_EVAL_TIMEOUT_MS) || 900000));
  const status = await call(timed, `${ragUrl}/status`);
  let seeded = null;
  const seedWhenEmpty = String(env.RAG_EVAL_SEED_WHEN_EMPTY || 'true').toLowerCase() !== 'false';
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (seedWhenEmpty && ((status.eval && status.eval.questions) || 0) === 0) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (((status.totals && status.totals.documents) || 0) === 0) {
      log(JSON.stringify({ type: 'rag.eval', skipped: 'no embedded documents to seed from' }));
      return { runs: [], seeded: null };
    }
    seeded = await call(timed, `${ragUrl}/eval/seed`, 'POST', {
      n: Math.max(1, Number(env.RAG_EVAL_SEED_N) || 40),
    });
    log(JSON.stringify({ type: 'rag.eval.seed', ...seeded }));
  }
  const { runs } = await call(timed, `${ragUrl}/eval/run`, 'POST', {});
  for (const r of runs) log(JSON.stringify({ type: 'rag.eval.run', ...r }));
  return { runs, seeded };
}

if (require.main === module) {
  const ragUrl = String(process.env.RAG_API_URL || '').replace(/\/+$/, '');
  if (!ragUrl) {
    console.error('FATAL: missing required env RAG_API_URL');
    process.exit(2);
  }
  runEval({ ragUrl })
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(`FATAL: ${e.message}`);
      process.exit(1);
    });
}

module.exports = { runEval };
