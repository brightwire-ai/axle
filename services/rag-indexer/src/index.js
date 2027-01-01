// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Entrypoint: env -> sources -> orchestrator -> status artifact. Runs as the module's
// CronJob in the tenant namespace as ServiceAccount module-rag-api (Workload Identity to
// the tenant GSA for the docs bucket). Talks only to the tenant's rag-api.
//
// Env contract:
//   RAG_SOURCES     comma list: gcs,files (required)
//   RAG_API_URL     e.g. http://rag-api:8100 (required)
//   RAG_API_TOKEN   bearer for rag-api (required; mounted from Secret module-rag-api-secrets)
//   GCS_BUCKET / GCS_PREFIX / GCS_COLLECTION      gcs source (see sources/gcs.js)
//   FILES_ROOT / FILES_ROOTS / FILES_COLLECTION   files source (see sources/files.js)
//   RAG_CONCURRENCY RAG_REQUEST_TIMEOUT_MS RAG_INCREMENTAL RAG_RECONCILE RAG_RECONCILE_DRY_RUN
//   RAG_FORCE_REINDEX
//   STATUS_PATH     where to write status json (default /tmp/rag-sync.json)
//   RAG_SYNC_REPORT false disables POST /sync/<source> (rag-api < 0.4.0)
const { selectSources, REGISTRY } = require('./sources');
const { runAll, writeStatus } = require('./run');
const { postSync } = require('./ragClient');

function requireEnv(k) {
  const v = process.env[k];
  if (!v) throw new Error(`missing required env ${k}`);
  return v;
}

function loadCtx() {
  requireEnv('RAG_API_TOKEN');
  return {
    ragUrl: requireEnv('RAG_API_URL').replace(/\/+$/, ''),
    filesRoot: process.env.FILES_ROOT,
    filesRoots: process.env.FILES_ROOTS,
    filesCollection: process.env.FILES_COLLECTION,
  };
}

async function main() {
  const sources = selectSources(process.env.RAG_SOURCES);
  const ctx = loadCtx();
  const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
  const report = (name, r) => {
    const { source, error, ...counts } = r || {};
    return postSync(ctx.ragUrl, name, {
      ok: !error,
      error: error || null,
      counts,
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      cursor: r && r.cursor ? String(r.cursor) : null,
    });
  };
  const status = await runAll({
    sources,
    registry: REGISTRY,
    ctx,
    log,
    report: process.env.RAG_SYNC_REPORT === 'false' ? undefined : report,
  });
  const statusPath = process.env.STATUS_PATH || '/tmp/rag-sync.json';
  try {
    writeStatus(statusPath, status);
  } catch (e) {
    log(`status write failed: ${e.message}`);
  }
  log(
    `DONE ok=${status.ok} total_docs=${status.total_docs} failed=${status.failed_sources.join(',') || 'none'}`,
  );
  process.exit(status.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`FATAL: ${e.message}`);
    process.exit(2);
  });
}
module.exports = { loadCtx };
