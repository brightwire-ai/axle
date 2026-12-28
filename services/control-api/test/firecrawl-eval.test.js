// Offline Firecrawl vs web_fetch harness. Live tokens, turns, and latency stay
// null unless a transcript is passed in. The synthetic replay only checks the scorer.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildReport,
  loadPlan,
  repoRoot,
  runOffline,
  scoreReplay,
} from '../scripts/firecrawl-eval.mjs';

const root = repoRoot(fileURLToPath(import.meta.url));

test('offline report parses the plan and does not invent live metrics', () => {
  const report = runOffline({ root });
  assert.equal(report.mode, 'offline');
  assert.equal(report.skill, 'website-module');
  assert.equal(report.measured.caseCount, 4);
  assert.equal(report.measured.fixturePresent, false);
  assert.equal(report.metrics.tokens, null);
  assert.equal(report.metrics.turns, null);
  assert.equal(report.metrics.latencyMs, null);
  assert.equal(report.live, null);
  assert.equal(typeof report.measured.parseMs, 'number');
  assert.ok(report.measured.parseMs >= 0);
  assert.deepEqual(
    report.cases.map((item) => item.id),
    ['public-page-markdown', 'link-discovery', 'multi-page-facts', 'leave-search-and-browser'],
  );
  assert.ok(report.cases[0].candidateTools.includes('web_scrape'));
  assert.ok(report.cases[0].baselineTools.includes('web_fetch'));
  assert.ok(report.cases[3].forbidden.includes('web_crawl'));
});

test('a present fixture is counted and a partial replay is not filled in', () => {
  const plan = loadPlan(
    'skill: website-module\ncompare:\n  baseline: [web_fetch]\n  metrics: [tokens, turns, latency]\ncases:\n  - id: one\n    expect:\n      tools: [web_scrape]\n',
  );
  const report = buildReport({
    plan,
    fixturePath: 'website-module.eval.yaml',
    fixtureText: 'cases:\n  - id: a\n  - id: b\n',
    parseMs: 1.25,
  });
  assert.equal(report.measured.fixturePresent, true);
  assert.equal(report.measured.fixtureCaseCount, 2);
  assert.equal(report.metrics.tokens, null);
  const comparisons = scoreReplay([
    { id: 'one', arm: 'baseline', tokens: 10, turns: 2, latencyMs: 40 },
    { id: 'one', arm: 'candidate', tokens: 4, turns: 1, latencyMs: 15 },
    { id: 'skipped', arm: 'baseline', tokens: 1, turns: 1 },
  ]);
  assert.equal(comparisons.length, 1);
  assert.equal(comparisons[0].tokens.delta, -6);
  assert.equal(comparisons[0].turns.delta, -1);
  assert.equal(comparisons[0].latencyMs.delta, -25);
});

test('the offline script exits 0 and prints the same empty live metrics', () => {
  const script = join(root, 'services', 'control-api', 'scripts', 'firecrawl-eval.mjs');
  const ran = spawnSync(process.execPath, [script, '--offline'], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const report = JSON.parse(ran.stdout);
  assert.equal(report.metrics.tokens, null);
  assert.equal(report.metrics.turns, null);
  assert.equal(report.metrics.latencyMs, null);
  assert.equal(report.measured.caseCount, 4);
  assert.equal(typeof report.measured.parseMs, 'number');
});
