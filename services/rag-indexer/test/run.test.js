// Phase 3 — orchestrator tests (written BEFORE src/run.js).
// Discipline: ok=true ONLY if all configured sources succeed; partial failure => ok=false
// + names the failed source (no silent drop). Hard failure => non-zero exit semantics.
const test = require('node:test');
const assert = require('node:assert');
const { runAll, buildStatus } = require('../src/run');

// biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
function fakeSource(name, result) {
  return {
    run: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test('all sources succeed -> ok=true, aggregated counts', async () => {
  const status = await runAll({
    sources: ['drive', 'docs'],
    registry: {
      drive: fakeSource('drive', { source: 'drive', indexed: 10, skipped: 2, total: 12 }),
      docs: fakeSource('docs', { source: 'docs', indexed: 5, skipped: 0, total: 5 }),
    },
    ctx: {},
  });
  assert.strictEqual(status.ok, true);
  assert.strictEqual(status.total_docs, 15);
  assert.deepStrictEqual(status.failed_sources, []);
  assert.strictEqual(status.per_source.drive.indexed, 10);
});

test('one source throws -> ok=false, names failed source, others still counted', async () => {
  const status = await runAll({
    sources: ['drive', 'docs'],
    registry: {
      drive: fakeSource('drive', new Error('drive boom')),
      docs: fakeSource('docs', { source: 'docs', indexed: 5, skipped: 0, total: 5 }),
    },
    ctx: {},
  });
  assert.strictEqual(status.ok, false);
  assert.deepStrictEqual(status.failed_sources, ['drive']);
  assert.strictEqual(status.total_docs, 5, 'surviving source still counted');
  assert.match(status.per_source.drive.error, /drive boom/);
});

test('a source-reported incomplete crawl is a failed run and report, even after indexing documents', async () => {
  const reports = [];
  const status = await runAll({
    sources: ['sharepoint'],
    registry: {
      sharepoint: fakeSource('sharepoint', {
        source: 'sharepoint',
        indexed: 3,
        skipped: 0,
        total: 3,
        partial: true,
        error: 'listing partial',
      }),
    },
    ctx: {},
    report: (name, result) => reports.push({ name, result }),
  });
  assert.strictEqual(status.ok, false);
  assert.deepStrictEqual(status.failed_sources, ['sharepoint']);
  assert.strictEqual(status.total_docs, 3);
  assert.strictEqual(reports[0].result.error, 'listing partial');
});

test('a source warning is included in the run summary line', async () => {
  const logs = [];
  const status = await runAll({
    sources: ['gdrive'],
    registry: {
      gdrive: fakeSource('gdrive', {
        source: 'gdrive',
        indexed: 1,
        skipped: 0,
        total: 1,
        warning: 'Drive audience not approved',
      }),
    },
    ctx: {},
    log: (m) => logs.push(m),
  });
  assert.strictEqual(status.ok, true);
  assert.strictEqual(status.per_source.gdrive.warning, 'Drive audience not approved');
  assert.ok(logs.some((m) => String(m).includes('warning=Drive audience not approved')));
});

test('buildStatus carries ran_at + duration + ok', () => {
  const s = buildStatus({
    results: { docs: { indexed: 3, skipped: 0, total: 3 } },
    failed: [],
    started: Date.now() - 2000,
  });
  assert.strictEqual(s.ok, true);
  assert.ok(s.duration_s >= 1);
  assert.ok(s.ran_at.endsWith('Z'));
  assert.strictEqual(s.total_docs, 3);
});
