// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Orchestrator. Runs configured sources, aggregates counts, writes a status artifact.
// Discipline (matches fleet-diagnostic): NO silent drops — a source that throws is
// recorded in failed_sources with its error, and ok=false. Surviving sources still count.
// `report(name, result)` (optional) records each source's outcome in rag-api sync_state
// (POST /sync/<name>); a reporting failure is logged and never fails the run.
const fs = require('node:fs');
const path = require('node:path');

async function runAll({ sources, registry, ctx, log = () => {}, report }) {
  const started = Date.now();
  const results = {};
  const failed = [];
  for (const name of sources) {
    try {
      const r = await registry[name].run({ ...ctx, log });
      results[name] = r;
      if (r.error) failed.push(name);
      const extra = [];
      if (r.unchanged !== undefined) extra.push(`unchanged=${r.unchanged}`);
      if (r.reconciled !== undefined) extra.push(`reconciled=${r.reconciled}`);
      if (r.warning) extra.push(`warning=${r.warning}`);
      log(
        `${name}: indexed=${r.indexed} skipped=${r.skipped} total=${r.total}${r.skippedReason ? ` (${r.skippedReason})` : ''}${
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          extra.length ? ' ' + extra.join(' ') : ''
        }`,
      );
    } catch (e) {
      failed.push(name);
      results[name] = { source: name, indexed: 0, skipped: 0, total: 0, error: e.message };
      log(`SOURCE FAILED ${name}: ${e.message}`);
    }
    if (report) {
      try {
        await report(name, results[name]);
      } catch (e) {
        log(`sync report ${name} failed: ${e.message}`);
      }
    }
  }
  return buildStatus({ results, failed, started });
}

function buildStatus({ results, failed, started }) {
  const total_docs = Object.values(results).reduce((n, r) => n + (r.indexed || 0), 0);
  return {
    ok: failed.length === 0,
    total_docs,
    failed_sources: failed,
    per_source: results,
    duration_s: Math.round((Date.now() - started) / 1000),
    ran_at: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  };
}

function writeStatus(statusPath, status) {
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  fs.writeFileSync(statusPath, JSON.stringify(status, null, 2));
}

module.exports = { runAll, buildStatus, writeStatus };
