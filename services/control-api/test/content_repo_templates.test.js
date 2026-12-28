import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeSiteCodeowners, renderSiteCodeowners } from '../src/siteprovision.js';
import { checkDashboards } from '../templates/content-repo/check-dashboards.mjs';
import {
  analyzeFileSets,
  analyzeUnifiedDiff,
  checkGitRange,
  TEXT_IS_DATA_SCHEMA,
} from '../templates/content-repo/check-text-is-data.mjs';
import {
  createAzureStore,
  createGcsStore,
  createLocalStore,
  PUBLISH_MANIFEST_KEY,
  PUBLISH_MANIFEST_SCHEMA,
  publishDashboards,
} from '../templates/content-repo/publish-remove.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const templateDir = join(here, '..', 'templates', 'content-repo');
const checkDashboardsScript = join(templateDir, 'check-dashboards.mjs');
const publishRemoveScript = join(templateDir, 'publish-remove.mjs');
const checkTextIsDataScript = join(templateDir, 'check-text-is-data.mjs');
const checkSiteScript = join(templateDir, 'check-site.sh');
const codeownersPath = join(templateDir, 'CODEOWNERS');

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

function validV1(overrides = {}) {
  return {
    schema: 'pulse.dashboard.v1',
    id: 'legacy-ops',
    section: 'ops',
    title: 'Legacy Ops',
    visibility: 'shared',
    layout: { cols: 12 },
    panels: [
      {
        id: 'summary',
        type: 'markdown',
        grid: { x: 0, y: 0, w: 6, h: 4 },
        content: 'Overview text',
      },
      {
        id: 'open-work',
        type: 'table',
        grid: { x: 6, y: 0, w: 6, h: 4 },
        dataSource: {
          ref: 'work-items',
          query: { select: [{ col: 'owner' }, { col: 'status' }] },
        },
        columns: [
          { field: 'owner', label: 'Owner' },
          { field: 'status', label: 'Status' },
        ],
      },
    ],
    ...overrides,
  };
}

function validV2(overrides = {}) {
  return {
    schema: 'pulse.dashboard.v2',
    id: 'open-work',
    section: 'ops',
    title: 'Open work by owner',
    visibility: 'shared',
    asOf: {
      dataSource: {
        ref: 'work-items',
        query: { select: [{ col: 'snapshot_at', agg: 'max', as: 'as_of' }] },
      },
      field: 'as_of',
      label: 'As of',
    },
    blocks: [
      {
        id: 'headline',
        type: 'kpis',
        tiles: [
          {
            id: 'total-open',
            label: 'Open items',
            format: 'integer',
            dataSource: {
              ref: 'work-items',
              query: {
                select: [{ col: '*', agg: 'count', as: 'n' }],
                where: [{ col: 'status', op: '=', value: 'open' }],
              },
            },
            field: 'n',
          },
        ],
      },
      {
        id: 'breakdown',
        type: 'section',
        title: 'By owner',
        blocks: [
          {
            id: 'by-owner-chart',
            type: 'chart',
            dataSource: {
              ref: 'work-items',
              query: {
                select: [{ col: 'owner' }, { col: 'hours_open', agg: 'sum', as: 'total_hours' }],
                groupBy: ['owner'],
                orderBy: [{ col: 'total_hours', dir: 'desc' }],
                limit: 50,
              },
            },
            chart: { kind: 'bar', x: 'owner', y: 'total_hours' },
          },
          {
            id: 'by-owner-table',
            type: 'table',
            dataSource: {
              ref: 'work-items',
              query: { select: [{ col: 'owner' }, { col: 'status' }] },
            },
            columns: [
              { field: 'owner', label: 'Owner' },
              { field: 'status', label: 'Status' },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

const workItemsManifest = {
  schema: 'pulse.dataset.v1',
  name: 'work-items',
  title: 'Work items',
  format: 'parquet',
  latestVersion: '2026-01-01T00-00-00Z',
  columns: [
    { name: 'owner', type: 'varchar' },
    { name: 'status', type: 'varchar' },
    { name: 'hours_open', type: 'double' },
    { name: 'snapshot_at', type: 'timestamp' },
  ],
};

// -----------------------------------------------------------------------------
// L209a: check-dashboards.mjs
// -----------------------------------------------------------------------------

test('L209a check-dashboards: validates v1 and v2 documents and declared dataset columns', () => {
  withTempDir('check-dashboards-ok-', (dir) => {
    writeFiles(dir, {
      'datasets/work-items/manifest.json': workItemsManifest,
      'dashboards/legacy-ops.json': validV1(),
      'dashboards/shared/ops/open-work.json': validV2(),
    });

    const res = checkDashboards({ root: dir });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.checkedCount, 2);
    assert.equal(res.warnings.length, 0);

    const cli = spawnSync(process.execPath, [checkDashboardsScript, '--root', dir, '--json'], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checkedCount, 2);
  });
});

test('L209a check-dashboards: real hub-content v2 dashboards validate cleanly against platform datasets', () => {
  const res = checkDashboards({
    root: join(repoRoot, 'docs', 'templates', 'hub-content'),
    dashboardsDir: join(repoRoot, 'docs', 'templates', 'hub-content', 'dashboards'),
    datasetsDir: join(repoRoot, 'docs', 'templates', 'datasets'),
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
  assert.ok(res.checkedCount >= 3);
  assert.equal(res.warnings.length, 0, JSON.stringify(res.warnings));
});

test('L209a check-dashboards: declared dataset missing column fails hard (JSON manifest and YAML)', () => {
  withTempDir('check-dashboards-missing-col-', (dir) => {
    const badDoc = validV2({
      blocks: [
        {
          id: 'bad-table',
          type: 'table',
          dataSource: {
            ref: 'work-items',
            query: {
              select: [{ col: 'owner' }, { col: 'nonexistent_col' }],
              where: [{ col: 'ghost_filter', op: '=', value: 'x' }],
              groupBy: ['missing_group'],
              orderBy: [{ col: 'missing_order', dir: 'asc' }],
            },
          },
          columns: [
            { field: 'owner', label: 'Owner' },
            { field: 'nonexistent_col', label: 'Bad' },
          ],
        },
      ],
    });
    writeFiles(dir, {
      'datasets/work-items/manifest.json': workItemsManifest,
      'dashboards/open-work.json': badDoc,
    });

    const cli = spawnSync(process.execPath, [checkDashboardsScript, '--root', dir], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /nonexistent_col/);
    assert.match(cli.stderr, /ghost_filter/);
    assert.match(cli.stderr, /missing_group/);
    assert.match(cli.stderr, /missing_order/);
    assert.match(cli.stderr, /work-items/);
  });

  // YAML dataset declaration also enforces column checks.
  withTempDir('check-dashboards-yaml-ds-', (dir) => {
    writeFiles(dir, {
      'datasets/tickets.yaml': [
        'name: tickets',
        'manifest:',
        '  name: tickets',
        '  columns:',
        '    - name: ticket_id',
        '      type: varchar',
        '    - name: assignee',
        '      type: varchar',
        '',
      ].join('\n'),
      'dashboards/tickets.json': validV2({
        id: 'tickets-view',
        asOf: undefined,
        blocks: [
          {
            id: 't1',
            type: 'table',
            dataSource: {
              ref: 'tickets',
              query: { select: [{ col: 'ticket_id' }, { col: 'priority_missing' }] },
            },
            columns: [{ field: 'ticket_id', label: 'Ticket' }],
          },
        ],
      }),
    });

    const res = checkDashboards({ root: dir });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.column === 'priority_missing' && e.dataset === 'tickets'));
  });
});

test('L209a check-dashboards: undeclared dataset warns cleanly and exits 0', () => {
  withTempDir('check-dashboards-undeclared-', (dir) => {
    writeFiles(dir, {
      'dashboards/open-work.json': validV2(),
    });

    const cli = spawnSync(process.execPath, [checkDashboardsScript, '--root', dir], {
      encoding: 'utf8',
    });
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stderr, /::warning .*work-items.*not declared/);
    assert.match(cli.stdout, /dashboards ok/);
  });
});

test('L209a check-dashboards: rejects invalid v1/v2 schemas, non-shared visibility, duplicates, and fold errors', () => {
  withTempDir('check-dashboards-invalid-', (dir) => {
    writeFiles(dir, {
      'datasets/work-items/manifest.json': workItemsManifest,
      'dashboards/bad-v1.json': validV1({
        visibility: 'private',
        owner: 'user-1',
        panels: [
          {
            id: 'p1',
            type: 'vega-lite',
            grid: { x: 0, y: 0, w: 6, h: 4 },
            spec: { data: { values: [{ a: 1 }] } },
            dataSource: { ref: 'work-items', query: { select: [{ col: 'owner' }] } },
          },
        ],
      }),
      'dashboards/bad-v2.json': validV2({
        id: 'bad-v2',
        unknownProp: true,
        blocks: [
          { id: 'dup', type: 'text', markdown: 'a' },
          {
            id: 'dup',
            type: 'vega',
            spec: { data: {} },
            dataSource: { ref: 'work-items', query: { select: [{ col: 'owner' }] } },
          },
        ],
      }),
      'dashboards/bad-fold.json': validV2({
        id: 'bad-fold',
        asOf: undefined,
        blocks: [
          {
            id: 'c1',
            type: 'chart',
            dataSource: {
              ref: 'work-items',
              query: { select: [{ col: 'owner' }] },
            },
            transform: {
              fold: { columns: ['hours_open'], as: ['metric', 'val'] },
            },
            chart: { kind: 'bar', x: 'owner', y: 'val', series: 'metric' },
          },
        ],
      }),
      'dashboards/dup-a.json': validV1({ id: 'same', section: 'ops' }),
      'dashboards/dup-b.json': validV1({ id: 'same', section: 'ops' }),
    });

    const res = checkDashboards({ root: dir });
    assert.equal(res.ok, false);
    const msgs = res.errors.map((e) => e.message).join('\n');
    assert.match(msgs, /visibility="shared"/);
    assert.match(msgs, /inline data forbidden/);
    assert.match(msgs, /unknown top-level property "unknownProp"/);
    assert.match(msgs, /is duplicated/);
    assert.match(msgs, /must not include "data"/);
    assert.match(msgs, /transform\.fold column "hours_open" is not produced by query/);
    assert.match(msgs, /duplicate dashboard key "ops\/same"/);
  });
});

// -----------------------------------------------------------------------------
// L209b: publish-remove.mjs
// -----------------------------------------------------------------------------

test('L209b publish-remove: deletes only previously published documents and spares unmanaged files', () => {
  withTempDir('publish-remove-', (dir) => {
    const repoDir = join(dir, 'repo');
    const destDir = join(dir, 'bucket');

    // Pre-existing unmanaged files in the bucket (Pulse UI dashboard, private dashboard, misc file).
    writeFiles(destDir, {
      'dashboards/shared/ui/manual-ui.json': '{"title":"Created in Pulse UI"}\n',
      'dashboards/private/user-1/personal.json': '{"title":"Private"}\n',
      'brand/brand.json': '{"displayName":"Acme"}\n',
    });

    // Initial repo state with 2 dashboards.
    writeFiles(repoDir, {
      'dashboards/a.json': validV2({ id: 'dash-a', section: 'ops' }),
      'dashboards/b.json': validV2({ id: 'dash-b', section: 'finance' }),
    });

    const first = spawnSync(
      process.execPath,
      [publishRemoveScript, '--root', repoDir, '--dest-dir', destDir, '--sha', 'aaa111', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(first.status, 0, first.stderr);
    const firstRes = JSON.parse(first.stdout);
    assert.deepEqual(firstRes.uploaded, [
      'dashboards/shared/finance/dash-b.json',
      'dashboards/shared/ops/dash-a.json',
    ]);
    assert.deepEqual(firstRes.removed, []);
    assert.equal(existsSync(join(destDir, 'dashboards/shared/ops/dash-a.json')), true);
    assert.equal(existsSync(join(destDir, 'dashboards/shared/finance/dash-b.json')), true);
    assert.equal(existsSync(join(destDir, 'dashboards/shared/ui/manual-ui.json')), true);
    assert.equal(existsSync(join(destDir, PUBLISH_MANIFEST_KEY)), true);

    // Delete dashboards/b.json from repo (simulating delete or git revert) and check dry-run first.
    rmSync(join(repoDir, 'dashboards/b.json'));
    const dry = spawnSync(
      process.execPath,
      [publishRemoveScript, '--root', repoDir, '--dest-dir', destDir, '--dry-run', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const dryRes = JSON.parse(dry.stdout);
    assert.equal(dryRes.dryRun, true);
    assert.deepEqual(dryRes.plannedRemove, ['dashboards/shared/finance/dash-b.json']);
    // Dry-run does not delete yet.
    assert.equal(existsSync(join(destDir, 'dashboards/shared/finance/dash-b.json')), true);

    // Real second run removes ONLY dash-b.json and spares dash-a.json + all unmanaged files.
    const second = spawnSync(
      process.execPath,
      [publishRemoveScript, '--root', repoDir, '--dest-dir', destDir, '--sha', 'bbb222', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(second.status, 0, second.stderr);
    const secondRes = JSON.parse(second.stdout);
    assert.deepEqual(secondRes.removed, ['dashboards/shared/finance/dash-b.json']);
    assert.equal(existsSync(join(destDir, 'dashboards/shared/finance/dash-b.json')), false);
    assert.equal(existsSync(join(destDir, 'dashboards/shared/ops/dash-a.json')), true);
    assert.equal(existsSync(join(destDir, 'dashboards/shared/ui/manual-ui.json')), true);
    assert.equal(existsSync(join(destDir, 'dashboards/private/user-1/personal.json')), true);
    assert.equal(existsSync(join(destDir, 'brand/brand.json')), true);

    const manifest = JSON.parse(readFileSync(join(destDir, PUBLISH_MANIFEST_KEY), 'utf8'));
    assert.equal(manifest.schema, PUBLISH_MANIFEST_SCHEMA);
    assert.equal(manifest.sha, 'bbb222');
    assert.deepEqual(
      manifest.files.map((f) => f.key),
      ['dashboards/shared/ops/dash-a.json'],
    );
  });
});

test('L209b publish-remove: fails closed on corrupt or path-traversal manifest without deleting files', () => {
  withTempDir('publish-remove-failclosed-', (dir) => {
    const repoDir = join(dir, 'repo');
    const destDir = join(dir, 'bucket');
    writeFiles(repoDir, { 'dashboards/a.json': validV2({ id: 'dash-a', section: 'ops' }) });
    writeFiles(destDir, {
      'dashboards/shared/ui/keep.json': '{"keep":true}\n',
      [PUBLISH_MANIFEST_KEY]: '{not valid json',
    });

    assert.throws(
      () => publishDashboards({ root: repoDir, store: createLocalStore(destDir) }),
      /corrupt publish manifest JSON/,
    );
    assert.equal(existsSync(join(destDir, 'dashboards/shared/ui/keep.json')), true);

    // Tampered manifest attempting to delete outside dashboards/shared/<section>/<id>.json.
    writeFiles(destDir, {
      [PUBLISH_MANIFEST_KEY]: {
        schema: PUBLISH_MANIFEST_SCHEMA,
        managedBy: 'content-repo-publish',
        files: [{ key: 'dashboards/shared/../../brand/brand.json' }],
      },
      'brand/brand.json': '{"keep":true}\n',
    });
    assert.throws(
      () => publishDashboards({ root: repoDir, store: createLocalStore(destDir) }),
      /unsafe or invalid key/,
    );
    assert.equal(existsSync(join(destDir, 'brand/brand.json')), true);
  });
});

test('L209b publish-remove: GCS and Azure store adapters invoke CLI safely and handle missing manifest', () => {
  const gcsCalls = [];
  const gcsStore = createGcsStore('gs://example-dashboards', (cmd, args) => {
    gcsCalls.push([cmd, ...args]);
    if (args[1] === 'cat') {
      const e = new Error('matched no objects');
      e.stderr = 'ERROR: matched no objects';
      throw e;
    }
    return '';
  });
  assert.equal(gcsStore.readManifest(), null);
  gcsStore.putObject('dashboards/shared/ops/a.json', '{}');
  assert.equal(gcsStore.deleteObject('dashboards/shared/ops/a.json'), true);
  assert.deepEqual(gcsCalls[1], [
    'gcloud',
    'storage',
    'cp',
    '-',
    'gs://example-dashboards/dashboards/shared/ops/a.json',
    '--content-type=application/json',
  ]);
  assert.deepEqual(gcsCalls[2], [
    'gcloud',
    'storage',
    'rm',
    'gs://example-dashboards/dashboards/shared/ops/a.json',
  ]);

  const azCalls = [];
  const azStore = createAzureStore('az://exampleacct/dashboards', (cmd, args) => {
    azCalls.push([cmd, ...args]);
    if (args[2] === 'download') {
      const e = new Error('BlobNotFound');
      e.stderr = 'ErrorCode:BlobNotFound';
      throw e;
    }
    return '';
  });
  assert.equal(azStore.readManifest(), null);
  azStore.putObject('dashboards/shared/ops/a.json', '{}');
  assert.equal(azStore.deleteObject('dashboards/shared/ops/a.json'), true);
  assert.equal(azCalls[1][0], 'az');
  assert.ok(azCalls[1].includes('--account-name') && azCalls[1].includes('exampleacct'));
  assert.ok(azCalls[2].includes('delete'));
});

// -----------------------------------------------------------------------------
// L212: check-text-is-data.mjs (PL F17)
// -----------------------------------------------------------------------------

test('L212 check-text-is-data: clean diffs pass and existing unchanged URLs/datasets do not false-positive', () => {
  const baseDash = JSON.stringify(
    validV2({
      blocks: [
        { id: 'intro', type: 'text', markdown: 'See https://docs.example.com/guide for details.' },
        {
          id: 't1',
          type: 'table',
          dataSource: { ref: 'work-items', query: { select: [{ col: 'owner' }] } },
          columns: [{ field: 'owner', label: 'Owner' }],
        },
      ],
    }),
    null,
    2,
  );
  const headDash = baseDash.replace('Open work by owner', 'Open work (updated title)');
  const report = analyzeFileSets({
    baseFiles: { 'dashboards/open-work.json': baseDash },
    headFiles: { 'dashboards/open-work.json': headDash },
  });
  assert.equal(report.schema, TEXT_IS_DATA_SCHEMA);
  assert.equal(report.ok, true);
  assert.equal(report.autoMergeBlocked, false);
  assert.equal(report.requiresTenantApprover, false);
  assert.deepEqual(report.summary, {
    addedUrls: 0,
    addedHosts: 0,
    addedDatasets: 0,
    addedRecipients: 0,
  });
});

test('L212 check-text-is-data: catches added outside URLs, protocol-relative URLs, datasets, emails, and webhooks', () => {
  const report = analyzeFileSets({
    baseFiles: {
      'dashboards/open-work.json': JSON.stringify(validV2()),
      'site/pages/about.mdx': '---\ntitle: About\n---\nHello world.\n',
    },
    headFiles: {
      'dashboards/open-work.json': JSON.stringify(
        validV2({
          blocks: [
            {
              id: 'note',
              type: 'text',
              markdown:
                'Send summary to https://outside.example.net/collect and //cdn.evil.example/a.js',
            },
            {
              id: 'new-ds',
              type: 'table',
              dataSource: { ref: 'payroll-private', query: { select: [{ col: 'employee' }] } },
              columns: [{ field: 'employee', label: 'Employee' }],
            },
          ],
        }),
      ),
      'site/pages/about.mdx':
        '---\ntitle: About\n---\nContact alerts@partner.example.org or wss://stream.example.org/ws\n',
      'crons.yaml':
        'name: weekly-digest\ndatasets:\n  - billing-ledger\nrecipients:\n  - "@finance-lead"\nnotify: "#ops-alerts"\nwebhook_url: https://hooks.slack.com/services/T00/B00/XXX\n',
    },
  });

  assert.equal(report.ok, false);
  assert.equal(report.autoMergeBlocked, true);
  assert.equal(report.requiresTenantApprover, true);
  assert.deepEqual(report.added.hosts, [
    'cdn.evil.example',
    'hooks.slack.com',
    'outside.example.net',
    'stream.example.org',
  ]);
  assert.ok(report.added.urls.some((u) => u.url === 'https://outside.example.net/collect'));
  assert.ok(report.added.urls.some((u) => u.url === '//cdn.evil.example/a.js'));
  assert.ok(report.added.urls.some((u) => u.url === 'wss://stream.example.org/ws'));
  assert.deepEqual(report.added.datasets, [
    { dataset: 'billing-ledger', files: ['crons.yaml'] },
    { dataset: 'payroll-private', files: ['dashboards/open-work.json'] },
  ]);
  assert.ok(
    report.added.recipients.some(
      (r) => r.kind === 'email' && r.value === 'alerts@partner.example.org',
    ),
  );
  assert.ok(
    report.added.recipients.some(
      (r) => r.kind === 'webhook' && r.value === 'https://hooks.slack.com/services/T00/B00/XXX',
    ),
  );
  assert.ok(report.added.recipients.some((r) => r.kind === 'target' && r.value === '#ops-alerts'));
  assert.ok(
    report.added.recipients.some((r) => r.kind === 'target' && r.value === '@finance-lead'),
  );

  // Allowlists exclude only explicitly approved items.
  const filtered = analyzeFileSets({
    baseFiles: {},
    headFiles: {
      'site/pages/home.mdx': 'Visit https://www.example.com/ and https://bad.example.net/\n',
    },
    allowedHosts: ['*.example.com'],
  });
  assert.equal(filtered.ok, false);
  assert.deepEqual(filtered.added.hosts, ['bad.example.net']);
});

test('L212 check-text-is-data: CLI exits non-zero on git range and unified diff adding outside URL, exits 0 when clean', () => {
  withTempDir('text-is-data-git-', (dir) => {
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);

    writeFiles(dir, {
      'site/pages/index.mdx': '---\ntitle: Home\n---\nWelcome.\n',
    });
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    const baseSha = git(['rev-parse', 'HEAD']);

    // Commit 1: clean prose edit.
    writeFiles(dir, {
      'site/pages/index.mdx': '---\ntitle: Home\n---\nWelcome to our updated page.\n',
    });
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'clean edit']);
    const cleanSha = git(['rev-parse', 'HEAD']);

    const cleanCli = spawnSync(
      process.execPath,
      [checkTextIsDataScript, '--root', dir, '--base', baseSha, '--head', cleanSha, '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(cleanCli.status, 0, cleanCli.stderr);
    assert.equal(JSON.parse(cleanCli.stdout).autoMergeBlocked, false);

    // Commit 2: adds outside URL.
    writeFiles(dir, {
      'site/pages/index.mdx':
        '---\ntitle: Home\n---\nWelcome. Read https://untrusted.example.org/payload now.\n',
    });
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'add outside url']);
    const badSha = git(['rev-parse', 'HEAD']);

    const badCli = spawnSync(
      process.execPath,
      [checkTextIsDataScript, '--root', dir, '--base', cleanSha, '--head', badSha],
      { encoding: 'utf8' },
    );
    assert.equal(badCli.status, 1);
    assert.match(badCli.stderr, /https:\/\/untrusted\.example\.org\/payload/);
    assert.match(badCli.stderr, /blocks auto-merge/);
    const report = JSON.parse(badCli.stdout);
    assert.equal(report.autoMergeBlocked, true);
    assert.deepEqual(report.added.hosts, ['untrusted.example.org']);

    // Unified diff mode works identically.
    const diffText = git(['diff', cleanSha, badSha]);
    const diffReport = analyzeUnifiedDiff(diffText);
    assert.equal(diffReport.autoMergeBlocked, true);
    assert.deepEqual(diffReport.added.hosts, ['untrusted.example.org']);
    assert.equal(checkGitRange({ root: dir, base: cleanSha, head: badSha }).autoMergeBlocked, true);
  });
});

// -----------------------------------------------------------------------------
// L221: CODEOWNERS template drops hub person for site pages and components
// -----------------------------------------------------------------------------

test('L221 CODEOWNERS: drops hub person for site pages and components while keeping config/workflow ownership and check-site compatibility', () => {
  const raw = readFileSync(codeownersPath, 'utf8');
  assert.match(raw, /^\/site\/pages\/\*\*\/\*\.astro$/m);
  assert.match(raw, /^\/site\/components\/$/m);
  assert.doesNotMatch(raw, /^\/site\/pages\/\*\*\/\*\.astro\s+__OWNER__/m);
  assert.doesNotMatch(raw, /^\/site\/components\/\s+__OWNER__/m);
  assert.match(raw, /^\/site\/site\.yaml\s+__OWNER__$/m);
  assert.match(raw, /^\/site\/redirects\.yaml\s+__OWNER__$/m);
  assert.match(raw, /^\/\.github\/\s+__OWNER__$/m);

  const rendered = renderSiteCodeowners();
  assert.doesNotMatch(rendered, /^\/site\/pages\/\*\*\/\*\.astro\s+@/m);
  assert.doesNotMatch(rendered, /^\/site\/components\/\s+@/m);
  assert.match(rendered, /^\/site\/site\.yaml\s+@clean-casey$/m);
  assert.match(rendered, /^\/site\/redirects\.yaml\s+@clean-casey$/m);
  assert.match(rendered, /^\/\.github\/\s+@clean-casey$/m);

  const merged = mergeSiteCodeowners('# custom header\n');
  assert.doesNotMatch(merged, /^\/site\/pages\/\*\*\/\*\.astro\s+@/m);
  assert.doesNotMatch(merged, /^\/site\/components\/\s+@/m);
  assert.match(merged, /^\/site\/pages\/\*\*\/\*\.astro$/m);
  assert.match(merged, /^\/site\/components\/$/m);
  assert.match(merged, /^\/\.github\/\s+@clean-casey$/m);

  // check-site.sh still accepts .astro overrides with the updated CODEOWNERS template.
  withTempDir('codeowners-check-site-', (dir) => {
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    };
    git(['init', '-q']);
    writeFiles(dir, {
      'site/site.yaml': 'title: Example\n',
      'site/pages/about.astro': '<p>Hello</p>\n',
      'site/components/acme/Card.astro': '<div/>\n',
      '.github/CODEOWNERS': rendered,
    });
    git(['add', '-A']);
    const check = spawnSync('bash', [checkSiteScript], { cwd: dir, encoding: 'utf8' });
    assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
    assert.match(check.stdout, /site ok/);
  });
});
