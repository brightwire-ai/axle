import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDashboards } from '../templates/content-repo/check-dashboards.mjs';
import {
  PRODUCER_SCHEMA_VERSION,
  validateDatasetProducers,
} from '../templates/content-repo/check-dataset-producers.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const templateDir = join(here, '..', 'templates', 'content-repo');
const checkProducersScript = join(templateDir, 'check-dataset-producers.mjs');
const checkDashboardsScript = join(templateDir, 'check-dashboards.mjs');
const producerSchemaPath = join(repoRoot, 'schemas', 'pulse-dataset-producer.v1.json');

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  }
}

function makeCsvProducer(overrides = {}) {
  return {
    schemaVersion: 'pulse.dataset-producer.v1',
    name: 'sales_summary',
    title: 'Sales summary',
    description: 'Monthly regional revenue summary.',
    kind: 'static-csv',
    source: {
      path: 'datasets/sales_summary/data.csv',
    },
    publicSafe: false,
    audience: {
      scope: 'all_signed_in',
    },
    columns: [
      { name: 'region', type: 'string', nullable: false, description: 'Sales region' },
      { name: 'revenue', type: 'number', nullable: false },
      { name: 'order_count', type: 'integer', nullable: false },
      { name: 'as_of', type: 'date', nullable: false },
    ],
    ...overrides,
  };
}

function makeV2Dashboard(datasetRef, selectCols, extra = {}) {
  return {
    schema: 'pulse.dashboard.v2',
    id: 'overview',
    section: 'sales',
    title: 'Sales overview',
    visibility: 'shared',
    blocks: [
      {
        id: 'summary-table',
        type: 'table',
        dataSource: {
          ref: datasetRef,
          query: {
            select: selectCols.map((col) => ({ col })),
            ...(extra.query || {}),
          },
        },
        columns: selectCols.map((col) => ({ field: col, label: col })),
      },
    ],
    ...(extra.doc || {}),
  };
}

test('Q14 schema: schemas/pulse-dataset-producer.v1.json exists and enforces strict Draft 2020-12 rules', () => {
  const schema = JSON.parse(readFileSync(producerSchemaPath, 'utf8'));
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, 'https://axle.dev/schemas/pulse-dataset-producer.v1.json');
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schemaVersion.const, PRODUCER_SCHEMA_VERSION);
  assert.deepEqual(schema.properties.kind.enum, [
    'static-csv',
    'static-json',
    'derived-query',
    'scheduled-export',
  ]);
  assert.deepEqual(schema.properties.columns.items.properties.type.enum, [
    'string',
    'number',
    'integer',
    'boolean',
    'date',
    'datetime',
  ]);
});

test('Q14 producers: validates static-csv, static-json, derived-query, and scheduled-export across JSON and YAML layouts', () => {
  withTempDir('producers-valid-', (dir) => {
    writeFiles(dir, {
      'datasets/sales_summary/data.csv':
        '\uFEFF"region","revenue","order_count","as_of"\n"north",1200.5,14,"2026-12-01"\n',
      'datasets/sales_summary/producer.json': makeCsvProducer(),

      'datasets/demo_metrics/rows.json': {
        rows: [
          {
            metric_key: 'latency_ms',
            value: 42.5,
            healthy: true,
            recorded_at: '2026-12-01T12:00:00Z',
          },
        ],
      },
      'datasets/demo_metrics.producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'demo_metrics',
        title: 'Demo metrics',
        kind: 'static-json',
        source: {
          path: 'datasets/demo_metrics/rows.json',
          recordsPath: 'rows',
        },
        audience: {
          scope: 'groups',
          groups: ['ops-leads'],
          roles: ['pulse-admin'],
        },
        columns: [
          { name: 'metric_key', type: 'string', nullable: false },
          { name: 'value', type: 'number', nullable: false },
          { name: 'healthy', type: 'boolean', nullable: false },
          { name: 'recorded_at', type: 'datetime', nullable: false },
        ],
      },

      'datasets/regional_totals/producer.yaml': [
        'schemaVersion: pulse.dataset-producer.v1',
        'name: regional_totals',
        'title: Regional totals',
        'kind: derived-query',
        'source:',
        '  fromDataset: sales_summary',
        '  select:',
        '    - col: region',
        '    - col: revenue',
        '      agg: sum',
        '      as: total_revenue',
        '  groupBy:',
        '    - region',
        'columns:',
        '  - name: region',
        '    type: string',
        '  - name: total_revenue',
        '    type: number',
        '',
      ].join('\n'),

      'datasets/nightly_snapshot/producer.yml': [
        'schemaVersion: "pulse.dataset-producer.v1"',
        'name: nightly_snapshot',
        'title: Nightly snapshot',
        'kind: scheduled-export',
        'schedule: "0 6 * * 1-5"',
        'publicSafe: true',
        'audience:',
        '  scope: all_signed_in',
        'source:',
        '  readModel: project_health',
        '  format: parquet',
        'columns:',
        '  - name: project_key',
        '    type: string',
        '  - name: open_items',
        '    type: integer',
        '',
      ].join('\n'),
    });

    const res = validateDatasetProducers(dir);
    assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
    assert.equal(res.checkedCount, 4);
    assert.deepEqual(res.producers.map((p) => p.name).sort(), [
      'demo_metrics',
      'nightly_snapshot',
      'regional_totals',
      'sales_summary',
    ]);

    const cli = spawnSync(process.execPath, [checkProducersScript, '--root', dir, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checkedCount, 4);
  });
});

test('Q14 producers: rejects path traversal, absolute paths, external URLs, and symlink escape', () => {
  withTempDir('producers-path-traversal-', (dir) => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'producers-outside-'));
    try {
      const outsideCsv = join(outsideDir, 'secret.csv');
      writeFileSync(outsideCsv, 'region,revenue,order_count,as_of\nnorth,1,1,2026-12-01\n');

      writeFiles(dir, {
        'datasets/traversal_csv/producer.json': makeCsvProducer({
          name: 'traversal_csv',
          source: { path: '../secret.csv' },
        }),
        'datasets/abs_csv/producer.json': makeCsvProducer({
          name: 'abs_csv',
          source: { path: '/etc/passwd' },
        }),
        'datasets/url_csv/producer.json': makeCsvProducer({
          name: 'url_csv',
          source: { path: 'https://example.com/data.csv' },
        }),
        'datasets/escape_link/producer.json': makeCsvProducer({
          name: 'escape_link',
          source: { path: 'datasets/escape_link/link.csv' },
        }),
      });
      symlinkSync(outsideCsv, join(dir, 'datasets/escape_link/link.csv'));

      const res = validateDatasetProducers(dir);
      assert.equal(res.ok, false);
      const byFile = new Map();
      for (const e of res.errors) {
        const list = byFile.get(e.file) || [];
        list.push(e.message);
        byFile.set(e.file, list);
      }
      assert.ok(
        (byFile.get('datasets/traversal_csv/producer.json') || []).some((m) =>
          /relative|traversal|\.\./i.test(m),
        ),
        JSON.stringify(res.errors),
      );
      assert.ok(
        (byFile.get('datasets/abs_csv/producer.json') || []).some((m) =>
          /relative|absolute/i.test(m),
        ),
        JSON.stringify(res.errors),
      );
      assert.ok(
        (byFile.get('datasets/url_csv/producer.json') || []).some((m) =>
          /relative|url|protocol/i.test(m),
        ),
        JSON.stringify(res.errors),
      );
      assert.ok(
        (byFile.get('datasets/escape_link/producer.json') || []).some((m) =>
          /escapes|outside|repository/i.test(m),
        ),
        JSON.stringify(res.errors),
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test('Q14 producers: rejects unknown fields (apiKey, command), embedded credentials, and publicSafe with restricted audience', () => {
  withTempDir('producers-security-', (dir) => {
    const fakeBearer = ['Bearer', 'a'.repeat(24)].join(' ');
    const fakeApiKey = ['sk', 'a'.repeat(24)].join('-');
    const fakeGhToken = ['ghp', 'a'.repeat(36)].join('_');
    const fakeCredUrl = ['https://user', 'pass@example.com/export'].join(':');

    writeFiles(dir, {
      'datasets/with_unknown/data.csv': 'region,revenue,order_count,as_of\nnorth,10,1,2026-12-01\n',
      'datasets/with_unknown/producer.json': makeCsvProducer({
        name: 'with_unknown',
        source: { path: 'datasets/with_unknown/data.csv' },
        apiKey: fakeApiKey,
      }),
      'datasets/with_creds/data.csv': 'region,revenue,order_count,as_of\nnorth,10,1,2026-12-01\n',
      'datasets/with_creds/producer.json': makeCsvProducer({
        name: 'with_creds',
        description: `Pulls using ${fakeBearer} and ${fakeGhToken} from ${fakeCredUrl}`,
        source: { path: 'datasets/with_creds/data.csv' },
      }),
      'datasets/public_restricted/data.csv':
        'region,revenue,order_count,as_of\nnorth,10,1,2026-12-01\n',
      'datasets/public_restricted/producer.json': makeCsvProducer({
        name: 'public_restricted',
        source: { path: 'datasets/public_restricted/data.csv' },
        publicSafe: true,
        audience: {
          scope: 'groups',
          groups: ['managers'],
        },
      }),
      'datasets/bad_kind/producer.json': makeCsvProducer({
        name: 'bad_kind',
        kind: 'shell-exec',
        source: { command: 'cat /etc/passwd' },
      }),
    });

    const res = validateDatasetProducers(dir);
    assert.equal(res.ok, false);
    const msgs = res.errors.map((e) => `${e.file}: ${e.message}`).join('\n');
    assert.match(msgs, /with_unknown.*unknown|apiKey/i);
    assert.match(msgs, /with_creds.*credential|secret/i);
    assert.match(msgs, /public_restricted.*publicSafe.*audience/i);
    assert.match(msgs, /bad_kind.*kind/i);
  });
});

test('Q14 producers: rejects mismatched slug, duplicate names, duplicate columns, CSV/JSON column mismatches, invalid cron, and manifest conflicts', () => {
  withTempDir('producers-integrity-', (dir) => {
    writeFiles(dir, {
      'datasets/wrong_dir/data.csv': 'region,revenue,order_count,as_of\nnorth,10,1,2026-12-01\n',
      'datasets/wrong_dir/producer.json': makeCsvProducer({
        name: 'other_name',
        source: { path: 'datasets/wrong_dir/data.csv' },
      }),

      'datasets/dup_ds/data.csv': 'region,revenue,order_count,as_of\nnorth,10,1,2026-12-01\n',
      'datasets/dup_ds/producer.json': makeCsvProducer({
        name: 'dup_ds',
        source: { path: 'datasets/dup_ds/data.csv' },
      }),
      'datasets/dup_ds.producer.json': makeCsvProducer({
        name: 'dup_ds',
        source: { path: 'datasets/dup_ds/data.csv' },
      }),

      'datasets/dup_cols/data.csv': 'region,revenue\nnorth,10\n',
      'datasets/dup_cols/producer.json': makeCsvProducer({
        name: 'dup_cols',
        source: { path: 'datasets/dup_cols/data.csv' },
        columns: [
          { name: 'region', type: 'string' },
          { name: 'region', type: 'string' },
        ],
      }),

      'datasets/csv_mismatch/data.csv': 'region,actual_col\nnorth,10\n',
      'datasets/csv_mismatch/producer.json': makeCsvProducer({
        name: 'csv_mismatch',
        source: { path: 'datasets/csv_mismatch/data.csv' },
        columns: [
          { name: 'region', type: 'string' },
          { name: 'declared_col', type: 'number' },
        ],
      }),

      'datasets/json_mismatch/data.json': [{ region: 'north', unexpected_key: 5 }],
      'datasets/json_mismatch/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'json_mismatch',
        kind: 'static-json',
        source: { path: 'datasets/json_mismatch/data.json' },
        columns: [
          { name: 'region', type: 'string' },
          { name: 'expected_key', type: 'integer' },
        ],
      },

      'datasets/bad_cron/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'bad_cron',
        kind: 'scheduled-export',
        schedule: '99 * * * *',
        source: { readModel: 'demo_metrics' },
        columns: [{ name: 'metric_key', type: 'string' }],
      },

      'datasets/manifest_conflict/data.csv': 'region,revenue\nnorth,10\n',
      'datasets/manifest_conflict/manifest.json': {
        schema: 'pulse.dataset.v1',
        name: 'manifest_conflict',
        title: 'Manifest conflict',
        format: 'csv',
        latestVersion: '2026-12-01',
        columns: [{ name: 'region', type: 'varchar' }],
      },
      'datasets/manifest_conflict/producer.json': makeCsvProducer({
        name: 'manifest_conflict',
        source: { path: 'datasets/manifest_conflict/data.csv' },
        columns: [
          { name: 'region', type: 'string' },
          { name: 'revenue', type: 'number' },
        ],
      }),
    });

    const res = validateDatasetProducers(dir);
    assert.equal(res.ok, false);
    const msgs = res.errors.map((e) => `${e.file}: ${e.message}`).join('\n');
    assert.match(msgs, /wrong_dir.*does not match.*other_name/i);
    assert.match(msgs, /dup_ds.*duplicate/i);
    assert.match(msgs, /dup_cols.*duplicate column "region"/i);
    assert.match(msgs, /csv_mismatch.*declared_col|actual_col/i);
    assert.match(msgs, /json_mismatch.*expected_key|unexpected_key/i);
    assert.match(msgs, /bad_cron.*cron|schedule/i);
    assert.match(msgs, /manifest_conflict.*conflict|manifest/i);
  });
});

test('Q14 producers: rejects dangling, self-referencing, and cyclic derived-query fromDataset', () => {
  withTempDir('producers-cycles-', (dir) => {
    writeFiles(dir, {
      'datasets/dangling/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'dangling',
        kind: 'derived-query',
        source: { fromDataset: 'does_not_exist' },
        columns: [{ name: 'region', type: 'string' }],
      },
      'datasets/self_loop/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'self_loop',
        kind: 'derived-query',
        source: { fromDataset: 'self_loop' },
        columns: [{ name: 'region', type: 'string' }],
      },
      'datasets/cycle_a/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'cycle_a',
        kind: 'derived-query',
        source: { fromDataset: 'cycle_b' },
        columns: [{ name: 'region', type: 'string' }],
      },
      'datasets/cycle_b/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'cycle_b',
        kind: 'derived-query',
        source: { fromDataset: 'cycle_a' },
        columns: [{ name: 'region', type: 'string' }],
      },
    });

    const res = validateDatasetProducers(dir);
    assert.equal(res.ok, false);
    const msgs = res.errors.map((e) => `${e.file}: ${e.message}`).join('\n');
    assert.match(msgs, /dangling.*does_not_exist/i);
    assert.match(msgs, /self_loop.*cycle|itself/i);
    assert.match(msgs, /cycle_a.*cycle/i);
  });
});

test('Q14 integration: check-dashboards.mjs column-checks dashboards against tenant-declared dataset producers', () => {
  withTempDir('producers-dashboard-ok-', (dir) => {
    writeFiles(dir, {
      'datasets/sales_summary/data.csv':
        'region,revenue,order_count,as_of\nnorth,1000,10,2026-12-01\n',
      'datasets/sales_summary/producer.json': makeCsvProducer(),
      'datasets/demo_metrics/producer.yaml': [
        'schemaVersion: pulse.dataset-producer.v1',
        'name: demo_metrics',
        'kind: derived-query',
        'source:',
        '  fromDataset: sales_summary',
        '  select:',
        '    - col: region',
        '    - col: revenue',
        '      agg: sum',
        '      as: total_revenue',
        '  groupBy:',
        '    - region',
        'columns:',
        '  - name: region',
        '    type: string',
        '  - name: total_revenue',
        '    type: number',
        '',
      ].join('\n'),
      'dashboards/overview.json': makeV2Dashboard('sales_summary', ['region', 'revenue']),
      'dashboards/derived.json': makeV2Dashboard('demo_metrics', ['region', 'total_revenue'], {
        doc: { id: 'derived-overview' },
      }),
    });

    const res = checkDashboards({ root: dir });
    assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
    assert.equal(res.checkedCount, 2);
    assert.equal(res.warnings.length, 0, JSON.stringify(res.warnings));
    assert.ok(res.declaredDatasets.includes('sales_summary'));
    assert.ok(res.declaredDatasets.includes('demo_metrics'));

    const cli = spawnSync(process.execPath, [checkDashboardsScript, '--root', dir, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).ok, true);
  });

  // Broken column on a tenant-declared producer MUST fail check-dashboards.mjs hard!
  withTempDir('producers-dashboard-bad-col-', (dir) => {
    writeFiles(dir, {
      'datasets/sales_summary/data.csv':
        'region,revenue,order_count,as_of\nnorth,1000,10,2026-12-01\n',
      'datasets/sales_summary/producer.json': makeCsvProducer(),
      'dashboards/overview.json': makeV2Dashboard('sales_summary', ['region', 'missing_margin'], {
        query: {
          where: [{ col: 'ghost_segment', op: '=', value: 'vip' }],
        },
      }),
    });

    const res = checkDashboards({ root: dir });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => e.dataset === 'sales_summary' && e.column === 'missing_margin'),
      JSON.stringify(res.errors),
    );
    assert.ok(
      res.errors.some((e) => e.dataset === 'sales_summary' && e.column === 'ghost_segment'),
      JSON.stringify(res.errors),
    );

    const cli = spawnSync(process.execPath, [checkDashboardsScript, '--root', dir], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /missing_margin/);
    assert.match(cli.stderr, /sales_summary/);
  });

  // Invalid producer declaration is surfaced cleanly by check-dashboards.mjs too.
  withTempDir('producers-dashboard-bad-producer-', (dir) => {
    writeFiles(dir, {
      'datasets/sales_summary/data.csv': 'region,wrong_col\nnorth,1000\n',
      'datasets/sales_summary/producer.json': makeCsvProducer(),
      'dashboards/overview.json': makeV2Dashboard('sales_summary', ['region']),
    });

    const res = checkDashboards({ root: dir });
    assert.equal(res.ok, false);
    assert.ok(
      res.errors.some((e) => /sales_summary.*producer\.json/.test(e.file)),
      JSON.stringify(res.errors),
    );
  });
});

test('Q14 producers: edge cases (derived-query column checks, manifest coexistence, YAML comment secrets, misplaced files, CLI exit 1)', () => {
  // Derived query over an existing manifest.json + matching producer/manifest passes cleanly.
  withTempDir('producers-manifest-ok-', (dir) => {
    writeFiles(dir, {
      'datasets/sales_summary/data.csv':
        'region,revenue,order_count,as_of\nnorth,1000,10,2026-12-01\n',
      'datasets/sales_summary/manifest.json': {
        schema: 'pulse.dataset.v1',
        name: 'sales_summary',
        title: 'Sales summary',
        format: 'csv',
        latestVersion: '2026-12-01',
        columns: [
          { name: 'region', type: 'varchar' },
          { name: 'revenue', type: 'double' },
          { name: 'order_count', type: 'integer' },
          { name: 'as_of', type: 'date' },
        ],
      },
      'datasets/sales_summary/producer.json': makeCsvProducer(),
      'datasets/region_rollup/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'region_rollup',
        kind: 'derived-query',
        source: {
          fromDataset: 'sales_summary',
          select: [{ col: 'region' }, { col: 'revenue', agg: 'sum', as: 'total_revenue' }],
          where: [{ col: 'order_count', op: '>', value: 0 }],
          groupBy: ['region'],
          orderBy: [{ col: 'total_revenue', dir: 'desc' }],
          limit: 50,
        },
        columns: [
          { name: 'region', type: 'string' },
          { name: 'total_revenue', type: 'number' },
        ],
      },
    });

    const res = validateDatasetProducers(dir);
    assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
    assert.equal(res.checkedCount, 2);
  });

  // Rejects bad derived-query upstream columns, non-nullable nulls, YAML comment credentials,
  // schedule on static-csv, misplaced nested producer, and exits 1 on CLI.
  withTempDir('producers-edge-fail-', (dir) => {
    const fakeCommentKey = ['sk', 'b'.repeat(24)].join('-');
    writeFiles(dir, {
      'datasets/base_data/data.json': [{ region: 'north', revenue: null }],
      'datasets/base_data/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'base_data',
        kind: 'static-json',
        source: { path: 'datasets/base_data/data.json' },
        columns: [
          { name: 'region', type: 'string', nullable: false },
          { name: 'revenue', type: 'number', nullable: false },
        ],
      },
      'datasets/bad_derived/producer.json': {
        schemaVersion: 'pulse.dataset-producer.v1',
        name: 'bad_derived',
        kind: 'derived-query',
        source: {
          fromDataset: 'base_data',
          select: [{ col: 'region' }, { col: 'no_such_col' }],
          where: [{ col: 'ghost_where', op: '=', value: 'x' }],
          groupBy: ['ghost_group'],
        },
        columns: [{ name: 'region', type: 'string' }],
      },
      'datasets/comment_secret/data.csv': 'region\nnorth\n',
      'datasets/comment_secret/producer.yaml': [
        `# accidental secret: ${fakeCommentKey}`,
        'schemaVersion: pulse.dataset-producer.v1',
        'name: comment_secret',
        'kind: static-csv',
        'schedule: "0 6 * * *"',
        'source:',
        '  path: datasets/comment_secret/data.csv',
        'columns:',
        '  - name: region',
        '    type: string',
        '',
      ].join('\n'),
      'datasets/nested/deep/producer.json': makeCsvProducer({ name: 'deep' }),
    });

    const cli = spawnSync(process.execPath, [checkProducersScript, '--root', dir], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /non-nullable column "revenue"/i);
    assert.match(cli.stderr, /no_such_col/);
    assert.match(cli.stderr, /ghost_where/);
    assert.match(cli.stderr, /ghost_group/);
    assert.match(cli.stderr, /comment_secret.*credential|secret/i);
    assert.match(cli.stderr, /schedule is only allowed/i);
    assert.match(cli.stderr, /nested\/deep\/producer\.json/);
  });
});
