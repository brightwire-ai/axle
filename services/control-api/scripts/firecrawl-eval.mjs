// Compare the Firecrawl web_* tools with web_fetch.
//
// Offline (CI, no model, no Firecrawl): parse docs/evals/firecrawl-vs-web-fetch.eval.yaml
// and, when the file is on disk, website-module.eval.yaml. tokens, turns, and
// latency stay null. A live transcript is scored only when you pass --replay.
//
//   node scripts/firecrawl-eval.mjs --offline
//   node scripts/firecrawl-eval.mjs --offline --fixture /path/to/website-module.eval.yaml
//   node scripts/firecrawl-eval.mjs --replay /path/to/transcript.json
//
// Replay shape: { "cases": [{ "id", "arm": "baseline"|"candidate", "tokens", "turns", "latencyMs" }] }

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const PLAN_REL = join('docs', 'evals', 'firecrawl-vs-web-fetch.eval.yaml');

export function repoRoot(from = fileURLToPath(import.meta.url)) {
  let dir = dirname(from);
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(dir, PLAN_REL))) return dir;
    dir = dirname(dir);
  }
  throw new Error('repo root not found');
}

export function loadPlan(text) {
  const doc = parse(text);
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.cases) || !doc.cases.length) {
    throw new Error('eval plan has no cases');
  }
  return doc;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Score a transcript that already contains measured tokens, turns, and latency. */
export function scoreReplay(cases) {
  const byId = new Map();
  for (const row of Array.isArray(cases) ? cases : []) {
    if (!row || (row.arm !== 'baseline' && row.arm !== 'candidate') || typeof row.id !== 'string')
      continue;
    const metrics = {
      tokens: finite(row.tokens),
      turns: finite(row.turns),
      latencyMs: finite(row.latencyMs),
    };
    if (metrics.tokens == null || metrics.turns == null || metrics.latencyMs == null) continue;
    if (!byId.has(row.id)) byId.set(row.id, {});
    byId.get(row.id)[row.arm] = metrics;
  }
  const comparisons = [];
  for (const [id, arms] of byId) {
    if (!arms.baseline || !arms.candidate) continue;
    comparisons.push({
      id,
      tokens: {
        baseline: arms.baseline.tokens,
        candidate: arms.candidate.tokens,
        delta: arms.candidate.tokens - arms.baseline.tokens,
      },
      turns: {
        baseline: arms.baseline.turns,
        candidate: arms.candidate.turns,
        delta: arms.candidate.turns - arms.baseline.turns,
      },
      latencyMs: {
        baseline: arms.baseline.latencyMs,
        candidate: arms.candidate.latencyMs,
        delta: arms.candidate.latencyMs - arms.baseline.latencyMs,
      },
    });
  }
  return comparisons;
}

function mean(rows, metric) {
  if (!rows.length) return null;
  const total = rows.reduce((sum, row) => sum + row[metric].delta, 0);
  return total / rows.length;
}

export function buildReport({ plan, fixturePath, fixtureText = null, replay = null, parseMs }) {
  let fixture = { path: fixturePath || null, present: false, caseCount: null };
  if (fixtureText != null) {
    const doc = parse(fixtureText);
    const cases = Array.isArray(doc?.cases) ? doc.cases : Array.isArray(doc) ? doc : [];
    fixture = { path: fixturePath, present: true, caseCount: cases.length };
  }
  const comparisons = replay ? scoreReplay(replay.cases) : null;
  return {
    mode: replay ? 'replay' : 'offline',
    plan: PLAN_REL,
    skill: plan.skill || null,
    compare: plan.compare || null,
    metrics: comparisons
      ? {
          tokens: mean(comparisons, 'tokens'),
          turns: mean(comparisons, 'turns'),
          latencyMs: mean(comparisons, 'latencyMs'),
        }
      : { tokens: null, turns: null, latencyMs: null },
    measured: {
      parseMs,
      caseCount: plan.cases.length,
      fixturePresent: fixture.present,
      fixtureCaseCount: fixture.caseCount,
      replayCases: comparisons ? comparisons.length : 0,
    },
    fixture,
    cases: plan.cases.map((item) => ({
      id: item.id,
      baselineTools: plan.compare?.baseline || [],
      candidateTools: item.expect?.tools || [],
      forbidden: item.expect?.forbidden || [],
    })),
    comparisons,
    live: replay ? 'replay' : null,
  };
}

export function runOffline({ root = repoRoot(), fixturePath = null, replayPath = null } = {}) {
  const planPath = join(root, PLAN_REL);
  const started = performance.now();
  const plan = loadPlan(readFileSync(planPath, 'utf8'));
  const parseMs = performance.now() - started;
  const fixtureFile =
    fixturePath || join(root, 'spoke-base', 'fixtures', 'website-module.eval.yaml');
  const fixtureText = existsSync(fixtureFile) ? readFileSync(fixtureFile, 'utf8') : null;
  const replay = replayPath ? JSON.parse(readFileSync(replayPath, 'utf8')) : null;
  return buildReport({
    plan,
    fixturePath: fixtureFile,
    fixtureText,
    replay,
    parseMs,
  });
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invoked) {
  const report = runOffline({ fixturePath: arg('--fixture'), replayPath: arg('--replay') });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
