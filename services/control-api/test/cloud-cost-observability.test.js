// Cloud cost review unit CC4 (docs/plan/cloud-cost-review-plan.md 5 CC4, docs/prd/
// cloud-cost-review-prd.md F1, F2, 6.1 `databases` and `logging`, 6.2 Cloud SQL / Logging sources, 6.3
// Databases and Logs, N1, N2): the managed-databases and logging sections — `databases` rows from the
// SQL Admin instance list plus 30-day Monitoring metrics (CPU, memory, disk, connections p95) with the
// candidate tier, lever and constraint per PRD 6.3 (an availability change stays high risk in the finding
// text and is never applied), and the `logging` section from the 7-day byte_count series by log,
// namespace, container and severity plus sinks, buckets, exclusions and retention from the Logging read
// API, with the exclusion candidates (over 2 GiB per 7 days below WARNING, control-plane components,
// DEBUG severity) and `flow_log_sampling`. The module registers its collectors and its `database` /
// `logging` row kinds through CC1's registration points (registerGcpCostCollector,
// registerCloudCostRowKind); importing it here is what wires it into the report, and no CC1, CC2 or CC3
// file is edited.
//
// The fixture: the October 2026 billing half is CC1's (test/fixtures/cloud-cost/2026-10/
// expected-spend.json, read here, never rewritten); the SQL Admin instance list, the Monitoring series
// and the Logging read API answers are this file's October stand-in for the sources CC4 adds. The two
// LM-COST database rows (the REGIONAL primary with the candidate tier unchanged and the memory p95
// constraint, the second with the shared-core candidate) and the seven-source logging table reproduce
// within 5 percent — the CC4 method gate. The per-instance SQL spend (222 + 18 = 240 USD) and the logging
// service line (60 USD) match the CC1 fixture's own service lines. Degradation: `unavailable.sql` and
// `unavailable.logging` with reasons, the other sections still answering; the negative test pins that
// the module builds no mutating request.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { GCP_COST_COLLECTORS, GcpCostAdapter } from '../src/cloud/gcp-cost.js';
import {
  assembleDatabases,
  assembleLogging,
  candidateExclusionOf,
  candidateTier,
  DATABASE_COLUMNS,
  defaultRetentionDays,
  engineOf,
  FLOW_LOG_DEFAULT_SAMPLING,
  flowLogSamplingOf,
  gcpLoggingSpendSql,
  gcpSqlSpendSql,
  instanceOfResourceId,
  isControlPlaneSource,
  isReadOnlyObservabilitySql,
  LOG_BYTE_COUNT_METRIC,
  LOG_EXCLUSION_THRESHOLD_GIB,
  LOGGING_SOURCE_COLUMNS,
  logBytesBySource,
  loggingBuckets,
  loggingBucketsEndpoint,
  loggingExclusions,
  loggingExclusionsEndpoint,
  loggingSinks,
  loggingSinksEndpoint,
  monitoringTimeSeriesEndpoint,
  monitoringTimeSeriesUrl,
  needGibOf,
  p95Of,
  SEVERITY_RANK,
  SQL_METRIC_TYPES,
  SQL_TIERS,
  severityRank,
  sqlAdminInstances,
  sqlInstancesEndpoint,
  sqlMetricSeries,
} from '../src/cloud/gcp-observability.js';
import {
  CLOUD_COST_ROW_KINDS,
  CloudCostReport,
  validateCloudCostReport,
} from '../src/cloudcost.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';
import { HUB_JWKS, jwksFetch, makeKey, oidcConfig } from './oidc_helpers.js';

const NOW = Date.parse('2026-11-01T00:00:00Z');
const BILLING_FIXTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/cloud-cost/2026-10/expected-spend.json', import.meta.url),
    'utf8',
  ),
);
const CLOSE = 0.05; // the method gate's tolerance (plan CC4 acceptance 2, PRD G7)
const DML_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|TRUNCATE|ALTER|GRANT|REVOKE)\b/i;

const GiB = 2 ** 30;

// ---- the October sources CC4 adds: SQL Admin, Monitoring, the Logging read API ----

// The two LM-COST instances: the REGIONAL primary nobody chose on purpose (a hard-coded Terraform
// value), and the small zonal instance the shared-core tier carries.
const SQL_INSTANCES = {
  items: [
    {
      name: 'hub-primary',
      databaseVersion: 'POSTGRES_15',
      settings: { tier: 'db-custom-4-16384', availabilityType: 'REGIONAL', dataDiskSizeGb: 100 },
    },
    {
      name: 'spoke-edge',
      databaseVersion: 'POSTGRES_15',
      settings: { tier: 'db-custom-2-8192', availabilityType: 'ZONAL', dataDiskSizeGb: 20 },
    },
  ],
};

// 30 daily p95-aligned points per instance and metric (the p95 of the window is the 29th of 30 sorted:
// one spike day never moves it). Memory and disk in bytes, CPU a fraction, connections a count.
const p95Points = (v, spike) => Array.from({ length: 30 }, (_, i) => (i === 29 ? spike : v));
const SQL_POINTS = {
  cpu: { 'hub-primary': p95Points(0.31, 0.44), 'spoke-edge': p95Points(0.04, 0.09) },
  mem: {
    'hub-primary': p95Points(Math.round(11.2 * GiB), Math.round(11.9 * GiB)),
    'spoke-edge': p95Points(Math.round(0.32 * GiB), Math.round(0.45 * GiB)),
  },
  disk: {
    'hub-primary': p95Points(Math.round(34 * GiB), Math.round(35 * GiB)),
    'spoke-edge': p95Points(Math.round(2.1 * GiB), Math.round(2.4 * GiB)),
  },
  conn: { 'hub-primary': p95Points(18, 26), 'spoke-edge': p95Points(3, 7) },
};

const sqlMetricBody = (name) => ({
  timeSeries: Object.entries(SQL_POINTS[name]).map(([instance, values]) => ({
    metric: { type: SQL_METRIC_TYPES[name], labels: { database_id: instance } },
    points: values.map((v) => ({
      interval: { endTime: '2026-10-31T00:00:00Z' },
      value: { doubleValue: v },
    })),
  })),
});

// The seven-source logging table: three INFO streams over 2 GiB per 7 days, one ERROR stream that is
// not a candidate, the control-plane API server, the unsampled VPC flow logs, one DEBUG stream.
const LOG_SOURCES = [
  { log: 'stdout', namespace: 'platform', container: 'gateway', severity: 'INFO', gib: 6.2 },
  { log: 'stderr', namespace: 'platform', container: 'site-builder', severity: 'ERROR', gib: 1.1 },
  { log: 'stdout', namespace: 'hub-agents', container: 'runner', severity: 'INFO', gib: 4.5 },
  { log: 'stdout', namespace: 'legacy-ops', container: 'web', severity: 'INFO', gib: 2.6 },
  {
    log: 'stdout',
    namespace: 'kube-system',
    container: 'kube-apiserver',
    severity: 'INFO',
    gib: 0.9,
  },
  {
    log: 'compute.googleapis.com/vpc_flows',
    namespace: '',
    container: '',
    severity: 'INFO',
    gib: 8.4,
  },
  { log: 'stdout', namespace: 'platform', container: 'hub-chat', severity: 'DEBUG', gib: 0.3 },
];
const LOG_BYTES = {
  timeSeries: LOG_SOURCES.map((s) => ({
    metric: {
      type: LOG_BYTE_COUNT_METRIC,
      labels: { log: s.log, namespace: s.namespace, container: s.container, severity: s.severity },
    },
    points: [
      {
        interval: { endTime: '2026-10-31T00:00:00Z' },
        value: { int64Value: String(Math.round(s.gib * GiB)) },
      },
    ],
  })),
};

// `_Default` has no exclusions (the LM-COST finding) and 30-day retention; `_Required` is locked at 365.
const SINKS = {
  sinks: [
    {
      name: 'fleet-to-bigquery',
      destination: 'bigquery.googleapis.com/projects/example-hub-project/datasets/fleet_logs',
      filter: 'severity>=WARNING',
      writerIdentity: 'serviceAccount:logging@example-hub-project.iam.gserviceaccount.com',
    },
  ],
};
const EXCLUSIONS = { exclusions: [] };
const BUCKETS = {
  buckets: [
    { name: '_Required', retentionDays: 365, locked: true },
    { name: '_Default', retentionDays: 30, locked: false },
  ],
};

// The spend SELECT answers: per-instance SQL lines (222 + 18 = 240 USD, the CC1 fixture's Cloud SQL
// service line) and the logging service line (30 x 2 = 60 USD, its Cloud Logging line).
const OCTOBER_DAYS = Array.from(
  { length: 30 },
  (_, i) => `2026-10-${String(i + 2).padStart(2, '0')}`,
);
const bqBody = (fields, rows) => ({
  kind: 'bigquery#queryResponse',
  jobComplete: true,
  schema: { fields: fields.map(([name, type]) => ({ name, type, mode: 'NULLABLE' })) },
  rows: rows.map((r) => ({
    f: fields.map(([name]) => ({ v: r[name] === null ? null : String(r[name]) })),
  })),
});
const SQL_SPEND_BQ = bqBody(
  [
    ['day', 'DATE'],
    ['resource_id', 'STRING'],
    ['cost_usd', 'NUMERIC'],
  ],
  OCTOBER_DAYS.flatMap((day) => [
    {
      day,
      resource_id: '//cloudsql.googleapis.com/projects/example-hub-project/instances/hub-primary',
      cost_usd: 7.4,
    },
    {
      day,
      resource_id: '//cloudsql.googleapis.com/projects/example-hub-project/instances/spoke-edge',
      cost_usd: 0.6,
    },
  ]),
);
const LOGGING_SPEND_BQ = bqBody(
  [
    ['day', 'DATE'],
    ['cost_usd', 'NUMERIC'],
  ],
  OCTOBER_DAYS.map((day) => ({ day, cost_usd: 2 })),
);

// ---- the expected sections (the LM-COST tables) ----

const EXPECTED_DATABASES = [
  {
    instance: 'hub-primary',
    engine: 'postgres',
    tier: 'db-custom-4-16384',
    availability: 'REGIONAL',
    cpu_p95: 0.31,
    mem_p95_pct: 70,
    disk_used_pct: 34,
    conn_p95: 18,
    spend_30d_usd: 222,
    candidate_tier: 'db-custom-4-16384',
    lever: 'availability REGIONAL',
    constraint: /db-custom-2-8192/,
  },
  {
    instance: 'spoke-edge',
    engine: 'postgres',
    tier: 'db-custom-2-8192',
    availability: 'ZONAL',
    cpu_p95: 0.04,
    mem_p95_pct: 4,
    disk_used_pct: 10.5,
    conn_p95: 3,
    spend_30d_usd: 18,
    candidate_tier: 'db-f1-micro',
    lever: /db-f1-micro \(shared core\)/,
    constraint: /shared-core capacity is capped/,
  },
];

const EXPECTED_LOGGING = [
  {
    log: 'compute.googleapis.com/vpc_flows',
    namespace: '',
    container: '',
    severity: 'INFO',
    gib: 8.4,
    cand: true,
  },
  {
    log: 'stdout',
    namespace: 'platform',
    container: 'gateway',
    severity: 'INFO',
    gib: 6.2,
    cand: true,
  },
  {
    log: 'stdout',
    namespace: 'hub-agents',
    container: 'runner',
    severity: 'INFO',
    gib: 4.5,
    cand: true,
  },
  {
    log: 'stdout',
    namespace: 'legacy-ops',
    container: 'web',
    severity: 'INFO',
    gib: 2.6,
    cand: true,
  },
  {
    log: 'stderr',
    namespace: 'platform',
    container: 'site-builder',
    severity: 'ERROR',
    gib: 1.1,
    cand: false,
  },
  {
    log: 'stdout',
    namespace: 'kube-system',
    container: 'kube-apiserver',
    severity: 'INFO',
    gib: 0.9,
    cand: true,
  },
  {
    log: 'stdout',
    namespace: 'platform',
    container: 'hub-chat',
    severity: 'DEBUG',
    gib: 0.3,
    cand: true,
  },
];
const LOGGING_TOTAL_7D_GIB = 24; // the seven sources
const LOGGING_STORED_30D_GIB = 102.86; // the 7-day rate over the 30-day retention window
const LOGGING_SPEND_30D_USD = 60; // the CC1 fixture's Cloud Logging service line

// ---- fakes ----

function gcpFetch(
  calls = [],
  {
    sqladminStatus = 200,
    monitoringStatus = 200,
    bytesStatus = 200,
    loggingStatus = 200,
    bqStatus = 200,
  } = {},
) {
  const labels = {
    'spend-by-day': 'spendByDay',
    'day-totals': 'dayTotals',
    'gke-by-namespace': 'gkeByNamespace',
    'other-lines': 'otherLines',
    'legacy-project': 'legacyProject',
  };
  const json = (code, body) => ({ ok: code < 400, status: code, json: async () => body });
  return async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : null,
    });
    const u = decodeURIComponent(String(url));
    if (u.startsWith('https://sqladmin.googleapis.com/')) {
      if (sqladminStatus !== 200) return json(sqladminStatus, { error: 'sqladmin is down' });
      return json(200, SQL_INSTANCES);
    }
    if (u.startsWith('https://monitoring.googleapis.com/v3/')) {
      if (u.includes(LOG_BYTE_COUNT_METRIC)) {
        if (bytesStatus !== 200) return json(bytesStatus, { error: 'monitoring is down' });
        return json(200, LOG_BYTES);
      }
      if (monitoringStatus !== 200) return json(monitoringStatus, { error: 'monitoring is down' });
      for (const name of Object.keys(SQL_METRIC_TYPES)) {
        if (u.includes(SQL_METRIC_TYPES[name])) return json(200, sqlMetricBody(name));
      }
      return json(500, { error: `unexpected monitoring filter ${u}` });
    }
    if (u.startsWith('https://logging.googleapis.com/v2/')) {
      if (loggingStatus !== 200)
        return json(loggingStatus, { error: 'the logging read api is down' });
      if (u.endsWith('/sinks')) return json(200, SINKS);
      if (u.endsWith('/exclusions')) return json(200, EXCLUSIONS);
      if (u.includes('/buckets')) return json(200, BUCKETS);
      return json(500, { error: `unexpected logging path ${u}` });
    }
    if (bqStatus !== 200) return json(bqStatus, { error: 'bigquery is down' });
    const body = init.body ? JSON.parse(init.body) : {};
    const label = /^-- axle-cloud-cost: ([a-z-]+)/.exec(String(body.query || ''))?.[1];
    if (label === 'sql-by-instance') return json(200, SQL_SPEND_BQ);
    if (label === 'logging-spend') return json(200, LOGGING_SPEND_BQ);
    const key = labels[label];
    if (!key) return json(500, { error: `unexpected query label ${label}` });
    return json(200, BILLING_FIXTURE.bigquery[key]);
  };
}

const SETTINGS = { ...BILLING_FIXTURE.settings };

const rig = ({ fetchImpl, settings = SETTINGS } = {}) =>
  new CloudCostReport({
    adapter: new GcpCostAdapter({
      project: SETTINGS.project,
      fetchImpl,
      tokenSource: async () => 'test-token',
    }),
    settings,
    now: () => NOW,
  });

const close = (a, e, tol = Math.max(CLOSE * Math.abs(e), 0.01)) =>
  a !== null && a !== undefined && Math.abs(a - e) <= tol;

// ---- registration through CC1's points ----

test("the collectors and the row kinds are registered through CC1's registries", () => {
  assert.deepEqual(
    GCP_COST_COLLECTORS.map((c) => c.key),
    ['billingExport', 'sql', 'logging'],
  );
  for (const c of GCP_COST_COLLECTORS) assert.equal(typeof c.run, 'function', c.key);
  const kinds = CLOUD_COST_ROW_KINDS.map((k) => k.kind);
  assert.ok(kinds.includes('database'), 'the database row kind registers');
  assert.ok(kinds.includes('logging'), 'the logging row kind registers');
  assert.deepEqual(CLOUD_COST_ROW_KINDS.find((k) => k.kind === 'database').columns, [
    'row_kind',
    'provider',
    'snapshot_at',
    ...DATABASE_COLUMNS,
  ]);
  assert.deepEqual(CLOUD_COST_ROW_KINDS.find((k) => k.kind === 'logging').columns, [
    'row_kind',
    'provider',
    'snapshot_at',
    ...LOGGING_SOURCE_COLUMNS,
  ]);
});

// ---- October fixture replay (the CC4 method gate: the two database rows) ----

test('fixture: the SQL Admin list plus the 30-day metrics build the two database rows within 5 percent', async () => {
  const out = await rig({ fetchImpl: gcpFetch() }).read('30d');
  assert.deepEqual(validateCloudCostReport(out).errors, [], 'schema-valid cloud-cost-report.v1');
  assert.deepEqual(out.unavailable, {}, 'every source answered');
  assert.equal(
    out.spend.length,
    BILLING_FIXTURE.expected.spend_rows,
    'the billing sections still answer',
  );

  assert.equal(out.databases.length, EXPECTED_DATABASES.length, 'two instances');
  assert.ok(
    out.databases.every(
      (r, i, a) => i === 0 || (a[i - 1].spend_30d_usd ?? -1) >= (r.spend_30d_usd ?? -1),
    ),
    'ranked by spend_30d_usd',
  );
  const spendSum = out.databases.reduce((s, r) => s + (r.spend_30d_usd || 0), 0);
  assert.ok(
    close(spendSum, BILLING_FIXTURE.expected.spend_by_service['Cloud SQL']),
    `the instance lines add to the Cloud SQL service line (${spendSum})`,
  );

  for (const exp of EXPECTED_DATABASES) {
    const row = out.databases.find((r) => r.instance === exp.instance);
    assert.ok(row, `row ${exp.instance}`);
    assert.deepEqual(Object.keys(row), [
      'instance',
      'engine',
      'tier',
      'availability',
      'cpu_p95',
      'mem_p95_pct',
      'disk_used_pct',
      'conn_p95',
      'spend_30d_usd',
      'candidate_tier',
      'lever',
      'constraint',
    ]);
    assert.equal(row.engine, exp.engine, `${exp.instance} engine`);
    assert.equal(row.tier, exp.tier, `${exp.instance} tier`);
    assert.equal(row.availability, exp.availability, `${exp.instance} availability`);
    assert.ok(
      close(row.cpu_p95, exp.cpu_p95, Math.max(CLOSE * exp.cpu_p95, 0.001)),
      `${exp.instance} cpu_p95 ${row.cpu_p95} vs ${exp.cpu_p95}`,
    );
    assert.ok(
      close(row.mem_p95_pct, exp.mem_p95_pct, Math.max(CLOSE * exp.mem_p95_pct, 0.05)),
      `${exp.instance} mem_p95_pct ${row.mem_p95_pct} vs ${exp.mem_p95_pct}`,
    );
    assert.ok(
      close(row.disk_used_pct, exp.disk_used_pct, Math.max(CLOSE * exp.disk_used_pct, 0.05)),
      `${exp.instance} disk_used_pct ${row.disk_used_pct} vs ${exp.disk_used_pct}`,
    );
    assert.ok(
      close(row.conn_p95, exp.conn_p95, Math.max(CLOSE * exp.conn_p95, 0.05)),
      `${exp.instance} conn_p95 ${row.conn_p95} vs ${exp.conn_p95}`,
    );
    assert.ok(
      close(row.spend_30d_usd, exp.spend_30d_usd),
      `${exp.instance} spend ${row.spend_30d_usd} vs ${exp.spend_30d_usd}`,
    );
    assert.ok(row.constraint, `${exp.instance} constraint`);
    if (exp.constraint instanceof RegExp)
      assert.match(row.constraint, exp.constraint, `${exp.instance} constraint names the rule`);
    for (const v of Object.values(row))
      assert.ok(
        v === null || ['string', 'number', 'object', 'boolean'].includes(typeof v),
        'identifiers and numbers only (PRD N2)',
      );
  }

  // the primary: the candidate tier is unchanged (memory p95 rules the smaller tier out, named in the
  // constraint) and the lever is the availability, high risk and not applied
  const primary = out.databases.find((r) => r.instance === 'hub-primary');
  assert.equal(primary.candidate_tier, primary.tier, 'the primary stays on its tier');
  assert.equal(
    primary.lever,
    'availability REGIONAL',
    'the primary lever is the availability value',
  );
  assert.match(
    primary.constraint,
    /db-custom-2-8192 \(8 GiB\) is ruled out/,
    'the smaller tier is named',
  );
  assert.match(primary.constraint, /high risk/, 'an availability change is high risk');
  assert.match(primary.constraint, /not applied/, 'the availability change is not applied');
  assert.match(primary.constraint, /committed-use discount/, 'the no-risk alternative is offered');

  // the second: the shared-core candidate
  const edge = out.databases.find((r) => r.instance === 'spoke-edge');
  assert.equal(edge.candidate_tier, 'db-f1-micro');
  assert.match(edge.lever, /db-f1-micro \(shared core\)/);
  assert.match(edge.constraint, /shared-core capacity is capped/);
});

// ---- October fixture replay (the CC4 method gate: the seven-source logging table) ----

test('fixture: the byte_count series plus the sinks build the seven-source logging table within 5 percent', async () => {
  const out = await rig({ fetchImpl: gcpFetch() }).read('30d');
  assert.deepEqual(validateCloudCostReport(out).errors, []);
  assert.deepEqual(out.unavailable, {});

  const log = out.logging;
  assert.ok(log && typeof log === 'object');
  assert.equal(log.by_source.length, EXPECTED_LOGGING.length, 'seven sources');
  assert.ok(
    log.by_source.every((r, i, a) => i === 0 || a[i - 1].gib_7d >= r.gib_7d),
    'ranked by gib_7d',
  );
  for (const exp of EXPECTED_LOGGING) {
    const row = log.by_source.find(
      (r) =>
        r.log === exp.log &&
        r.namespace === exp.namespace &&
        r.container === exp.container &&
        r.severity === exp.severity,
    );
    assert.ok(row, `source ${exp.log}/${exp.namespace}/${exp.container}/${exp.severity}`);
    assert.deepEqual(Object.keys(row), [
      'log',
      'namespace',
      'container',
      'severity',
      'gib_7d',
      'candidate_exclusion',
    ]);
    assert.ok(
      close(row.gib_7d, exp.gib),
      `${exp.container || exp.log} gib_7d ${row.gib_7d} vs ${exp.gib}`,
    );
    assert.equal(
      row.candidate_exclusion,
      exp.cand,
      `${exp.container || exp.log} candidate_exclusion`,
    );
  }
  assert.equal(
    log.by_source.filter((r) => r.candidate_exclusion).length,
    6,
    'six candidate exclusions',
  );

  assert.ok(
    close(log.stored_30d_gib, LOGGING_STORED_30D_GIB),
    `stored_30d_gib ${log.stored_30d_gib} vs ${LOGGING_STORED_30D_GIB}`,
  );
  assert.ok(
    close(log.spend_30d_usd, LOGGING_SPEND_30D_USD),
    `spend_30d_usd ${log.spend_30d_usd} vs ${LOGGING_SPEND_30D_USD}`,
  );
  assert.ok(
    close(log.spend_30d_usd, BILLING_FIXTURE.expected.spend_by_service['Cloud Logging']),
    'the logging line matches the CC1 fixture service line',
  );
  assert.equal(log.retention_days, 30, 'the _Default retention');
  assert.deepEqual(log.exclusions, [], 'no exclusions on the fixture (the LM-COST finding)');
  assert.deepEqual(log.sinks, [
    {
      name: 'fleet-to-bigquery',
      destination: 'bigquery.googleapis.com/projects/example-hub-project/datasets/fleet_logs',
      filter: 'severity>=WARNING',
    },
  ]);
  assert.equal(
    log.flow_log_sampling,
    FLOW_LOG_DEFAULT_SAMPLING,
    'the unsampled flow-log default (1.0), the number PRD 6.3 flags above 0.1',
  );
  const gib7 = log.by_source.reduce((s, r) => s + r.gib_7d, 0);
  assert.ok(close(gib7, LOGGING_TOTAL_7D_GIB), `the seven sources total ${gib7} GiB over 7 days`);
});

test('fixture: shape=rows carries the database and logging row kinds, scalar columns only', async () => {
  const report = rig({ fetchImpl: gcpFetch() });
  const out = await report.read('30d');
  const rows = report.rows(out);
  const kinds = [...new Set(rows.map((r) => r.row_kind))];
  assert.deepEqual(kinds.sort(), ['database', 'logging', 'spend', 'summary']);
  const databases = rows.filter((r) => r.row_kind === 'database');
  assert.equal(databases.length, EXPECTED_DATABASES.length);
  for (const r of databases) {
    assert.deepEqual(Object.keys(r), ['row_kind', 'provider', 'snapshot_at', ...DATABASE_COLUMNS]);
    for (const v of Object.values(r))
      assert.ok(
        v === null || ['string', 'number', 'boolean'].includes(typeof v),
        'scalar columns only (the dataset contract)',
      );
  }
  assert.equal(databases[0].instance, 'hub-primary', 'ranked worst first');
  assert.equal(databases[0].candidate_tier, 'db-custom-4-16384');
  assert.equal(databases[0].lever, 'availability REGIONAL');
  const logging = rows.filter((r) => r.row_kind === 'logging');
  assert.equal(logging.length, EXPECTED_LOGGING.length);
  for (const r of logging) {
    assert.deepEqual(Object.keys(r), [
      'row_kind',
      'provider',
      'snapshot_at',
      ...LOGGING_SOURCE_COLUMNS,
    ]);
    assert.equal(typeof r.candidate_exclusion, 'boolean');
    for (const v of Object.values(r))
      assert.ok(
        v === null || ['string', 'number', 'boolean'].includes(typeof v),
        'scalar columns only',
      );
  }
  assert.equal(logging.find((r) => r.log === 'compute.googleapis.com/vpc_flows').gib_7d, 8.4);
  assert.equal(logging.find((r) => r.container === 'site-builder').candidate_exclusion, false);
  assert.deepEqual([...new Set(databases.map((r) => r.provider))], ['gcp']);
});

// ---- the candidate-tier rule and the reducers (pure, pinned as tables) ----

test('candidateTier: the smallest tier whose memory carries p95 plus 25 percent headroom', () => {
  const idOf = (t) => t?.id || null;
  assert.equal(
    idOf(candidateTier(SQL_TIERS, 11.2)),
    'db-custom-4-16384',
    'the primary: 14 GiB needed, 8 GiB ruled out',
  );
  assert.equal(
    idOf(candidateTier(SQL_TIERS, 0.32)),
    'db-f1-micro',
    'the second: 0.4 GiB needed, the shared-core tier carries it',
  );
  assert.equal(
    idOf(candidateTier(SQL_TIERS, 6.4)),
    'db-custom-2-8192',
    'need exactly 8 GiB: the tier carries it',
  );
  assert.equal(
    idOf(candidateTier(SQL_TIERS, 6.5)),
    'db-custom-4-16384',
    'need 8.125 GiB: the next tier up',
  );
  assert.equal(idOf(candidateTier(SQL_TIERS, 40)), null, 'no tier in the ladder carries it');
  assert.equal(idOf(candidateTier(SQL_TIERS, null)), null);
  assert.equal(idOf(candidateTier(SQL_TIERS, 7, 10)), 'db-custom-2-8192', 'headroom is a setting');
  assert.equal(needGibOf(11.2), 14);
  assert.equal(needGibOf(0.32), 0.4);
  assert.deepEqual(
    candidateTier(
      [
        { id: 'b', memory_gib: 8 },
        { id: 'a', memory_gib: 1 },
      ],
      0.5,
    ).id,
    'a',
    'the ladder sorts, unsorted input carries',
  );
});

test('candidateExclusionOf: over 2 GiB below WARNING, control-plane components, DEBUG severity', () => {
  const over = (gib, severity, extra = {}) => ({
    bytes: Math.round(gib * GiB),
    severity,
    ...extra,
  });
  assert.equal(candidateExclusionOf(over(6.2, 'INFO')), true, 'over 2 GiB at INFO');
  assert.equal(candidateExclusionOf(over(1.1, 'INFO')), false, 'under the threshold');
  assert.equal(candidateExclusionOf(over(2, 'INFO')), false, 'exactly 2 GiB is not over');
  assert.equal(candidateExclusionOf(over(8.4, 'ERROR')), false, 'ERROR is not below WARNING');
  assert.equal(
    candidateExclusionOf(over(8.4, 'WARNING')),
    false,
    'WARNING itself is not below WARNING',
  );
  assert.equal(candidateExclusionOf(over(0.3, 'DEBUG')), true, 'DEBUG severity always');
  assert.equal(
    candidateExclusionOf(
      over(0.9, 'INFO', { namespace: 'kube-system', container: 'kube-apiserver' }),
    ),
    true,
    'a control-plane namespace',
  );
  assert.equal(
    candidateExclusionOf(over(0.5, 'INFO', { container: 'kubelet' })),
    true,
    'a control-plane component',
  );
  assert.equal(
    candidateExclusionOf(over(0.5, 'INFO', { log: 'container-runtime' })),
    true,
    'a control-plane log',
  );
  assert.equal(
    candidateExclusionOf(over(0.5, 'ERROR', { namespace: 'platform', container: 'web' })),
    false,
  );
  assert.equal(candidateExclusionOf({ gib_7d: 3, severity: 'INFO' }), true, 'the GiB form carries');
  assert.equal(
    candidateExclusionOf(over(1.1, 'INFO'), { thresholdGib: 1 }),
    true,
    'the threshold is a setting',
  );
  assert.equal(candidateExclusionOf({}), false, 'an empty source is no candidate');
  assert.equal(LOG_EXCLUSION_THRESHOLD_GIB, 2);
  assert.ok(
    severityRank('DEBUG') < severityRank('WARNING') &&
      severityRank('WARNING') < severityRank('ERROR'),
  );
  assert.equal(severityRank(''), SEVERITY_RANK.DEFAULT);
  assert.equal(isControlPlaneSource({ namespace: 'kube-system' }), true);
  assert.equal(isControlPlaneSource({ namespace: 'platform', container: 'web' }), false);
});

test('flow_log_sampling: present flow logs read as the unsampled default, absent as null', () => {
  assert.equal(
    flowLogSamplingOf([{ log: 'compute.googleapis.com/vpc_flows', bytes: 1 }]),
    FLOW_LOG_DEFAULT_SAMPLING,
  );
  assert.equal(FLOW_LOG_DEFAULT_SAMPLING, 1);
  assert.equal(flowLogSamplingOf([{ log: 'stdout', bytes: 1 }]), null);
  assert.equal(flowLogSamplingOf([]), null);
});

test('p95Of: nearest-rank, missing values and single points', () => {
  assert.equal(p95Of([3, 1, 2]), 3, 'three points: the largest is the p95');
  assert.equal(
    p95Of(p95Points(0.31, 0.44)),
    0.31,
    'a 30-point window: one spike day never moves it',
  );
  assert.equal(p95Of([5]), 5);
  assert.equal(p95Of([]), null);
  assert.equal(p95Of(['nan', null, 7]), 7, 'unreadable points skip');
});

test('reducers: engines, resource ids, instance lists, metric series, bytes, sinks and buckets', () => {
  assert.equal(engineOf('POSTGRES_15'), 'postgres');
  assert.equal(engineOf('MYSQL_8_0'), 'mysql');
  assert.equal(engineOf('SQLSERVER_2017_STANDARD'), 'sqlserver');
  assert.equal(engineOf(''), '');
  assert.equal(
    instanceOfResourceId(
      '//cloudsql.googleapis.com/projects/example-hub-project/instances/hub-primary',
    ),
    'hub-primary',
  );
  assert.equal(instanceOfResourceId('cloudsql.googleapis.com:hub-primary'), 'hub-primary');
  assert.equal(instanceOfResourceId(''), '');

  assert.deepEqual(sqlAdminInstances(SQL_INSTANCES), [
    {
      instance: 'hub-primary',
      engine: 'postgres',
      tier: 'db-custom-4-16384',
      availability: 'REGIONAL',
      disk_gb: 100,
    },
    {
      instance: 'spoke-edge',
      engine: 'postgres',
      tier: 'db-custom-2-8192',
      availability: 'ZONAL',
      disk_gb: 20,
    },
  ]);
  assert.deepEqual(sqlAdminInstances({ items: [{ name: 'x' }, { nope: 1 }, null] }), [
    { instance: 'x', engine: '', tier: '', availability: 'ZONAL', disk_gb: null },
  ]);

  const series = sqlMetricSeries(sqlMetricBody('cpu'));
  assert.equal(series.length, 2);
  assert.equal(series.find((s) => s.instance === 'hub-primary').values.length, 30);
  assert.deepEqual(
    sqlMetricSeries({
      timeSeries: [{ metric: { labels: {} }, points: [{ value: { doubleValue: 1 } }] }],
    }),
    [],
    'no database_id: skipped',
  );
  assert.deepEqual(sqlMetricSeries({}), []);

  const sources = logBytesBySource(LOG_BYTES);
  assert.equal(sources.length, 7);
  const flows = sources.find((s) => s.log === 'compute.googleapis.com/vpc_flows');
  assert.ok(close(flows.bytes / GiB, 8.4), 'the int64 byte count reduces');
  const merged = logBytesBySource({
    timeSeries: [
      {
        metric: { labels: { log: 'stdout', namespace: 'p', container: 'c', severity: 'INFO' } },
        points: [{ value: { doubleValue: 5 } }],
      },
      {
        metric: { labels: { log: 'stdout', namespace: 'p', container: 'c', severity: 'INFO' } },
        points: [{ value: { doubleValue: 7 } }],
      },
    ],
  });
  assert.equal(merged.length, 1, 'series merge per source');
  assert.equal(merged[0].bytes, 12);

  assert.deepEqual(loggingSinks(SINKS), [
    {
      name: 'fleet-to-bigquery',
      destination: 'bigquery.googleapis.com/projects/example-hub-project/datasets/fleet_logs',
      filter: 'severity>=WARNING',
    },
  ]);
  assert.deepEqual(loggingExclusions(EXCLUSIONS), []);
  assert.deepEqual(loggingBuckets(BUCKETS), [
    { name: '_Required', retentionDays: 365 },
    { name: '_Default', retentionDays: 30 },
  ]);
  assert.equal(defaultRetentionDays(loggingBuckets(BUCKETS)), 30);
  assert.equal(defaultRetentionDays([]), null);
});

test('endpoints and the read-only URLs the module builds', () => {
  assert.equal(
    sqlInstancesEndpoint('example-hub-project'),
    'https://sqladmin.googleapis.com/sql/v1beta4/projects/example-hub-project/instances',
  );
  assert.equal(
    monitoringTimeSeriesEndpoint('example-hub-project'),
    'https://monitoring.googleapis.com/v3/projects/example-hub-project/timeSeries',
  );
  assert.equal(
    loggingSinksEndpoint('example-hub-project'),
    'https://logging.googleapis.com/v2/projects/example-hub-project/sinks',
  );
  assert.equal(
    loggingExclusionsEndpoint('example-hub-project'),
    'https://logging.googleapis.com/v2/projects/example-hub-project/exclusions',
  );
  assert.equal(
    loggingBucketsEndpoint('example-hub-project'),
    'https://logging.googleapis.com/v2/projects/example-hub-project/locations/global/buckets',
  );

  const url = monitoringTimeSeriesUrl('example-hub-project', {
    metricType: SQL_METRIC_TYPES.cpu,
    sinceMs: Date.parse('2026-10-02T00:00:00Z'),
    untilMs: NOW,
    alignmentPeriod: '86400s',
    aligner: 'ALIGN_PERCENTILE_95',
  });
  assert.ok(
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    url.startsWith(monitoringTimeSeriesEndpoint('example-hub-project') + '?'),
    'the read API endpoint',
  );
  const q = new URL(url).searchParams;
  assert.equal(q.get('filter'), `metric.type = "${SQL_METRIC_TYPES.cpu}"`, 'a fixed metric filter');
  assert.equal(q.get('interval.startTime'), '2026-10-02T00:00:00.000Z');
  assert.equal(q.get('aggregation.alignmentPeriod'), '86400s');
  assert.equal(q.get('aggregation.perSeriesAligner'), 'ALIGN_PERCENTILE_95');
  assert.throws(
    () =>
      monitoringTimeSeriesUrl('p', {
        metricType: 'x" OR 1=1',
        sinceMs: 0,
        untilMs: 1,
        alignmentPeriod: '1s',
        aligner: 'A',
      }),
    /metric type is required/,
    'no filter injection',
  );
});

// ---- assembly edges (pure) ----

test('assembleDatabases: missing metrics, an unknown tier and no prices still answer', () => {
  const instances = sqlAdminInstances(SQL_INSTANCES);
  const metrics = {
    cpu: { 'hub-primary': 0.31, 'spoke-edge': 0.04 },
    mem: { 'hub-primary': Math.round(11.2 * GiB) },
    disk: {},
    conn: { 'hub-primary': 18 },
  };
  const rows = assembleDatabases(instances, metrics, {});
  const edge = rows.find((r) => r.instance === 'spoke-edge');
  assert.equal(edge.mem_p95_pct, null, 'no memory samples: no percent, no candidate');
  assert.equal(edge.candidate_tier, null);
  assert.equal(edge.lever, null);
  assert.match(edge.constraint, /no memory metric/);
  assert.equal(edge.disk_used_pct, null);
  assert.equal(edge.conn_p95, null);
  assert.equal(edge.cpu_p95, 0.04, 'the method still answers what it can see');
  assert.equal(edge.spend_30d_usd, null, 'no billing read: null money');

  const unknown = assembleDatabases(
    [
      {
        instance: 'odd',
        engine: 'postgres',
        tier: 'db-custom-16-65536',
        availability: 'ZONAL',
        disk_gb: null,
      },
    ],
    { mem: { odd: Math.round(0.32 * GiB) } },
    {},
  );
  assert.equal(unknown[0].candidate_tier, 'db-f1-micro', 'the ladder still proposes a candidate');
  assert.match(unknown[0].lever, /db-f1-micro/);
  assert.match(unknown[0].constraint, /a tier not in the ladder/);
  assert.equal(unknown[0].disk_used_pct, null, 'no disk size: no percent');
});

test('assembleLogging: the stored estimate follows retention, the threshold is a setting', () => {
  const sources = logBytesBySource(LOG_BYTES);
  const section = assembleLogging(sources, {
    retentionDays: 30,
    spend_30d_usd: 60,
    exclusions: [],
    sinks: [],
  });
  assert.equal(section.by_source.length, 7);
  assert.ok(close(section.stored_30d_gib, 102.86), 'the 7-day rate over 30 days');
  const shorter = assembleLogging(sources, { retentionDays: 7 });
  assert.ok(close(shorter.stored_30d_gib, 24), 'a 7-day retention stores the 7-day volume');
  const unknown = assembleLogging(sources, {});
  assert.equal(unknown.retention_days, null);
  assert.ok(close(unknown.stored_30d_gib, 102.86), 'unknown retention assumes 30 days');
  assert.equal(unknown.flow_log_sampling, 1);
  assert.equal(
    assembleLogging([], {}).by_source.length,
    0,
    'an empty window answers empty, not null',
  );
  const strict = assembleLogging(sources, { thresholdGib: 100 });
  assert.deepEqual(
    strict.by_source.filter((r) => r.candidate_exclusion).map((r) => r.container || r.namespace),
    ['kube-apiserver', 'hub-chat'],
    'only the DEBUG and control-plane rows stay candidates at a high threshold',
  );
});

// ---- degradation (PRD F1, F4: reasons, never crashes; the other sections still answer) ----

test('degradation: a failed SQL Admin read is unavailable.sql; logging and spend still answer', async () => {
  const out = await rig({ fetchImpl: gcpFetch([], { sqladminStatus: 500 }) }).read('30d');
  assert.match(out.unavailable.sql, /sql instances unreadable/);
  assert.equal(out.databases, null);
  assert.equal(out.spend.length, BILLING_FIXTURE.expected.spend_rows);
  assert.equal(
    out.logging.by_source.length,
    EXPECTED_LOGGING.length,
    'the logging section is not blamed',
  );
  assert.equal(out.unavailable.logging, undefined);
  assert.deepEqual(
    validateCloudCostReport(out).errors,
    [],
    'a degraded report is still schema-valid',
  );
});

test('degradation: a failed metric read is unavailable.sql; a failed byte read is unavailable.logging', async () => {
  const metricsDown = await rig({ fetchImpl: gcpFetch([], { monitoringStatus: 500 }) }).read('30d');
  assert.match(metricsDown.unavailable.sql, /sql metrics unreadable/);
  assert.equal(metricsDown.databases, null);
  assert.equal(
    metricsDown.logging.by_source.length,
    EXPECTED_LOGGING.length,
    'the byte read rode the same source but succeeded',
  );

  const bytesDown = await rig({ fetchImpl: gcpFetch([], { bytesStatus: 500 }) }).read('30d');
  assert.match(bytesDown.unavailable.logging, /logging bytes unreadable/);
  assert.equal(bytesDown.logging, null);
  assert.equal(
    bytesDown.databases.length,
    EXPECTED_DATABASES.length,
    'the databases section is not blamed',
  );
  assert.equal(bytesDown.unavailable.sql, undefined);
  assert.deepEqual(validateCloudCostReport(bytesDown).errors, []);
});

test('degradation: a failed Logging read API is unavailable.logging; databases still answers', async () => {
  const out = await rig({ fetchImpl: gcpFetch([], { loggingStatus: 500 }) }).read('30d');
  assert.match(out.unavailable.logging, /logging sinks and exclusions unreadable/);
  assert.equal(out.logging, null);
  assert.equal(out.databases.length, EXPECTED_DATABASES.length);
  assert.equal(out.spend.length, BILLING_FIXTURE.expected.spend_rows);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('degradation: absent settings leave every source named, the report still 200-shaped', async () => {
  const out = await new CloudCostReport({ now: () => NOW }).read('30d');
  assert.deepEqual(Object.keys(out.unavailable).sort(), ['billingExport', 'logging', 'sql']);
  assert.match(out.unavailable.sql, /GCP_PROJECT/);
  assert.match(out.unavailable.logging, /GCP_PROJECT/);
  assert.equal(out.databases, null);
  assert.equal(out.logging, null);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

test('degradation: no billing export still answers both sections, with null money columns', async () => {
  const out = await rig({
    fetchImpl: gcpFetch(),
    settings: { ...SETTINGS, exportTableRefs: [] },
  }).read('30d');
  assert.match(out.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
  assert.equal(out.databases.length, EXPECTED_DATABASES.length, 'tiers and metrics still answer');
  assert.ok(out.databases.every((r) => r.spend_30d_usd === null));
  assert.equal(
    out.databases.find((r) => r.instance === 'hub-primary').lever,
    'availability REGIONAL',
    'the lever needs no prices',
  );
  assert.equal(out.logging.by_source.length, EXPECTED_LOGGING.length);
  assert.equal(out.logging.spend_30d_usd, null);
  assert.equal(out.logging.retention_days, 30);
  assert.deepEqual(validateCloudCostReport(out).errors, []);
});

// ---- read-only by construction (PRD F2, N1: the negative test) ----

test('negative: a full build makes no mutating request — GET reads, POST jobs.query SELECTs only', async () => {
  const calls = [];
  const out = await rig({ fetchImpl: gcpFetch(calls) }).read('30d');
  assert.equal(out.databases.length, EXPECTED_DATABASES.length, 'the build really ran');
  assert.equal(out.logging.by_source.length, EXPECTED_LOGGING.length);

  const bq = calls.filter((c) => c.url.startsWith('https://bigquery.googleapis.com/'));
  const sqladmin = calls.filter((c) => c.url.startsWith('https://sqladmin.googleapis.com/'));
  const monitoring = calls.filter((c) => c.url.startsWith('https://monitoring.googleapis.com/'));
  const logging = calls.filter((c) => c.url.startsWith('https://logging.googleapis.com/'));

  assert.equal(bq.length, 7, 'the five billing SELECTs plus the two CC4 spend SELECTs');
  for (const c of bq) {
    assert.equal(c.method, 'POST');
    assert.equal(
      c.url,
      'https://bigquery.googleapis.com/bigquery/v2/projects/example-hub-project/queries',
    );
    assert.deepEqual(
      Object.keys(c.body).sort(),
      ['query', 'queryParameters', 'useLegacySql'].sort(),
      'no destination table, no DDL field',
    );
    assert.equal(c.body.useLegacySql, false);
    const sql = c.body.query.replace(/^--[^\n]*\n/, '').trim();
    assert.match(sql, /^SELECT\b/i);
    assert.doesNotMatch(sql, DML_RE, 'no DML or DDL statement');
  }
  assert.equal(
    bq.filter((c) => /^-- axle-cloud-cost: sql-by-instance/.test(c.body.query)).length,
    1,
    'the fixed per-instance SQL SELECT',
  );
  assert.equal(
    bq.filter((c) => /^-- axle-cloud-cost: logging-spend/.test(c.body.query)).length,
    1,
    'the fixed logging service-line SELECT',
  );
  assert.ok(isReadOnlyObservabilitySql(gcpSqlSpendSql('p.b.t')));
  assert.ok(isReadOnlyObservabilitySql(gcpLoggingSpendSql('p.b.t')));
  assert.equal(isReadOnlyObservabilitySql('DELETE FROM `p.b.t`'), false);
  assert.throws(() => gcpSqlSpendSql('bad`ref'), /plain dataset\.table name/);
  assert.throws(() => gcpLoggingSpendSql('DROP TABLE x'), /plain dataset\.table name/);

  assert.equal(sqladmin.length, 1, 'one instance-list GET');
  for (const c of sqladmin) {
    assert.equal(c.method, 'GET', 'the SQL Admin read API is read-only');
    assert.equal(c.url, sqlInstancesEndpoint('example-hub-project'));
    assert.equal(
      c.headers.authorization,
      'Bearer test-token',
      'same token source as the billing adapter',
    );
  }

  assert.equal(monitoring.length, 5, 'four metric GETs plus the byte_count GET');
  for (const c of monitoring) {
    assert.equal(c.method, 'GET', 'the Monitoring read API is read-only');
    const u = decodeURIComponent(c.url);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    assert.ok(u.startsWith(monitoringTimeSeriesEndpoint('example-hub-project') + '?'));
    if (u.includes(LOG_BYTE_COUNT_METRIC)) {
      assert.ok(
        u.includes('aggregation.alignmentPeriod=604800s') &&
          u.includes('aggregation.perSeriesAligner=ALIGN_SUM'),
        'the 7-day byte SUM',
      );
      assert.ok(u.includes('interval.startTime=2026-10-25T00:00:00.000Z'), 'a 7-day window');
    } else {
      assert.ok(
        u.includes('aggregation.alignmentPeriod=86400s') &&
          u.includes('aggregation.perSeriesAligner=ALIGN_PERCENTILE_95'),
        'the daily p95 aligner',
      );
      assert.ok(u.includes('interval.startTime=2026-10-02T00:00:00.000Z'), 'a 30-day window');
      // URLSearchParams encodes spaces as '+', which decodeURIComponent leaves in place.
      const filter = new URL(c.url).searchParams.get('filter');
      assert.ok(
        Object.values(SQL_METRIC_TYPES).some((t) => filter === `metric.type = "${t}"`),
        'only the four fixed Cloud SQL metrics',
      );
    }
  }

  assert.equal(logging.length, 3, 'sinks, exclusions and buckets');
  assert.deepEqual(
    logging.map((c) => c.url).sort(),
    [
      loggingBucketsEndpoint('example-hub-project'),
      loggingExclusionsEndpoint('example-hub-project'),
      loggingSinksEndpoint('example-hub-project'),
    ].sort(),
  );
  for (const c of logging) assert.equal(c.method, 'GET', 'the Logging read API is read-only');
});

// ---- the route serves the assembled sections through CC1's registration points ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-cloud-cost-observability');

async function withCloudCost(fn, cloudCost) {
  const tokens = { modelops: mintHubAgentToken('miguel'), tenant: mintTenantToken('acme') };
  const rows = {
    [tokens.modelops.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.tenant.hash]: { id: 'c', slug: 'acme', kind: 'tenant' },
  };
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    oidc: verifier,
  });
  const audit = new FakeAudit();
  const tenants = {
    list: async () => [{ slug: 'hub' }],
    get: async () => null,
    mustExist: async (s) => ({ slug: s }),
  };
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    hubSlug: 'hub',
    cloudCost,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (token, path) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({ get, tokens, audit });
  } finally {
    server.close();
  }
}

test('route: GET /api/fleet/cloud-cost serves the databases and logging sections and their rows; audited cost.read', async () => {
  await withCloudCost(
    async ({ get, tokens, audit }) => {
      const res = await get(HUB, '/api/fleet/cloud-cost');
      assert.equal(res.status, 200);
      assert.equal(
        res.body.databases.length,
        EXPECTED_DATABASES.length,
        'the registered collectors built the section',
      );
      assert.equal(res.body.databases[0].lever, 'availability REGIONAL');
      assert.equal(res.body.logging.by_source.length, EXPECTED_LOGGING.length);
      assert.deepEqual(res.body.unavailable, {});

      const rows = await get(HUB, '/api/fleet/cloud-cost?since=30d&shape=rows');
      assert.equal(rows.status, 200);
      const databases = rows.body.filter((r) => r.row_kind === 'database');
      const logging = rows.body.filter((r) => r.row_kind === 'logging');
      assert.equal(databases.length, EXPECTED_DATABASES.length);
      assert.equal(logging.length, EXPECTED_LOGGING.length);
      assert.deepEqual(Object.keys(databases[0]), [
        'row_kind',
        'provider',
        'snapshot_at',
        ...DATABASE_COLUMNS,
      ]);
      assert.equal(
        logging.find((r) => r.log === 'compute.googleapis.com/vpc_flows').candidate_exclusion,
        true,
      );

      assert.equal(
        (await get(tokens.tenant.token, '/api/fleet/cloud-cost')).status,
        403,
        'tenant token',
      );
      const cost = audit.events.find((e) => e.event === 'cost.read');
      assert.ok(cost, 'audited cost.read');
      assert.equal(cost.subject, 'fleet/cloud-cost');
      assert.equal(cost.data.provider, 'gcp');
      assert.equal(cost.data.spendRows, BILLING_FIXTURE.expected.spend_rows);
      assert.deepEqual(cost.data.unavailable, []);
    },
    rig({ fetchImpl: gcpFetch() }),
  );
});

test('route: a degraded source is a 200 with the reason, through the same registration points', async () => {
  await withCloudCost(
    async ({ get, audit }) => {
      const res = await get(HUB, '/api/fleet/cloud-cost');
      assert.equal(res.status, 200);
      assert.match(res.body.unavailable.sql, /sql instances unreadable/);
      assert.equal(res.body.databases, null);
      assert.equal(
        res.body.logging.by_source.length,
        EXPECTED_LOGGING.length,
        'the logging section still answers',
      );
      assert.equal(res.body.spend.length, BILLING_FIXTURE.expected.spend_rows);
      const rows = await get(HUB, '/api/fleet/cloud-cost?shape=rows');
      assert.equal(
        rows.body.filter((r) => r.row_kind === 'database').length,
        0,
        'no database rows without the source',
      );
      assert.equal(
        rows.body.filter((r) => r.row_kind === 'logging').length,
        EXPECTED_LOGGING.length,
      );
      const cost = audit.events.find((e) => e.event === 'cost.read');
      assert.deepEqual(cost.data.unavailable, ['sql']);
    },
    rig({ fetchImpl: gcpFetch([], { sqladminStatus: 500 }) }),
  );
});
