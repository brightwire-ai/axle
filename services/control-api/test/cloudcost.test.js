// Cloud cost review unit CC1 (docs/plan/cloud-cost-review-plan.md, docs/prd/cloud-cost-review-prd.md
// F1, F2, F4, N1, N2): the read-only GCP billing adapter (cloud/gcp-cost.js), the shared
// cloud-cost-report.v1 builder (cloudcost.js) and GET /api/fleet/cloud-cost (scope cost:read, audited
// cost.read, 60 s cache, shape=rows). The October 2026 fixture replays the LM-COST method: spend by
// day x service x SKU group x namespace, unattributed when the k8s-namespace label is absent, derived
// unit prices within 2 percent of the report's, other_lines with the legacy line, and a negative test
// that the module builds no mutating request. Absent settings answer unavailable.billingExport and
// the route still returns 200 with the reasons.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import {
  bqRows,
  GCP_COST_COLLECTORS,
  GcpCostAdapter,
  gcpCostSql,
  registerGcpCostCollector,
} from '../src/cloud/gcp-cost.js';
import {
  CLOUD_COST_SPEND_COLUMNS,
  CLOUD_COST_SUMMARY_COLUMNS,
  CloudCostReport,
  createCloudCostFromEnv,
  parseCloudCostSince,
  validateCloudCostReport,
} from '../src/cloudcost.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const NOW = Date.parse('2026-11-01T00:00:00Z');
const FIXTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/cloud-cost/2026-10/expected-spend.json', import.meta.url),
    'utf8',
  ),
);
const CLOSE = 0.01;
const DML_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|TRUNCATE|ALTER|GRANT|REVOKE)\b/i;

/** Fake jobs.query transport: dispatches on the `-- axle-cloud-cost: <label>` of the fixed SELECTs. */
function bqFetch(fixture, calls = [], { status = 200 } = {}) {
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
    if (status !== 200) return json(status, { error: 'bigquery is down' });
    const body = init.body ? JSON.parse(init.body) : {};
    const label = /^-- axle-cloud-cost: ([a-z-]+)/.exec(String(body.query || ''))?.[1];
    const key = labels[label];
    if (!key) return json(500, { error: `unexpected query label ${label}` });
    // Like BigQuery: a malformed QueryParameterType is a 400 before any job starts.
    for (const p of body.queryParameters || []) {
      const t = p.parameterType || {};
      if (typeof t.type !== 'string') return json(400, { error: 'invalid parameterType' });
      const badArray = t.type === 'ARRAY' && typeof t.arrayType?.type !== 'string';
      if (badArray) return json(400, { error: 'invalid arrayType' });
    }
    return json(200, fixture.bigquery[key]);
  };
}

const reportRig = ({ fetchImpl, settings = FIXTURE.settings } = {}) =>
  new CloudCostReport({
    adapter: new GcpCostAdapter({
      project: settings.project,
      fetchImpl,
      tokenSource: async () => 'test-token',
    }),
    settings,
    now: () => NOW,
  });

const sum = (rows, key = 'cost_usd') => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);
const close = (a, b, tol = CLOSE) => Math.abs(a - b) <= tol;

// ---- window query ----

test('parseCloudCostSince: 30d default, accepts 7d, 30d, 90d, and mtd', () => {
  const q = (v) => new URLSearchParams(v === undefined ? '' : `since=${v}`);
  assert.equal(parseCloudCostSince(q()), '30d');
  for (const ok of ['7d', '30d', '90d', 'mtd']) assert.equal(parseCloudCostSince(q(ok)), ok);
  for (const bad of ['14d', '1y', 'forever'])
    assert.throws(
      () => parseCloudCostSince(q(bad)),
      (e) => e.status === 400,
      bad,
    );
});

// ---- October fixture replay (the CC1 method gate) ----

test('fixture: jobs.query responses build a schema-valid report: spend, unit_prices, other_lines, legacy line', async () => {
  const report = reportRig({ fetchImpl: bqFetch(FIXTURE) });
  const out = await report.read('30d');
  const check = validateCloudCostReport(out);
  assert.deepEqual(check.errors, []);
  assert.ok(check.valid, 'schema-valid cloud-cost-report.v1');
  assert.equal(out.provider, 'gcp');
  assert.equal(out.window.since, '2026-10-02T00:00:00.000Z');
  assert.equal(out.window.until, '2026-11-01T00:00:00.000Z');
  assert.equal(out.window.data_complete_through, FIXTURE.expected.data_complete_through);
  assert.deepEqual(out.unavailable, {});

  // spend: day x service x sku_group x namespace over the window, exactly the fixture's sums
  assert.equal(out.spend.length, FIXTURE.expected.spend_rows);
  for (const r of out.spend) {
    assert.deepEqual(Object.keys(r), ['day', 'service', 'sku_group', 'namespace', 'cost_usd']);
    for (const v of Object.values(r))
      assert.ok(['string', 'number'].includes(typeof v), 'identifiers and numbers only');
  }
  const byService = new Map();
  for (const r of out.spend) byService.set(r.service, (byService.get(r.service) || 0) + r.cost_usd);
  assert.deepEqual(
    [...byService.keys()].sort(),
    Object.keys(FIXTURE.expected.spend_by_service).sort(),
  );
  for (const [service, usd] of Object.entries(FIXTURE.expected.spend_by_service)) {
    assert.ok(
      close(byService.get(service), usd, 0.05),
      `${service}: ${byService.get(service)} vs ${usd}`,
    );
  }

  // A missing k8s-namespace label is unattributed (PRD 6.1): the raw null rows and the whole
  // unattributed total, which is most of the bill (only GKE lines carry the label).
  const nullNs = FIXTURE.bigquery.spendByDay.rows.find((r) => r.f[4].v === null);
  assert.ok(nullNs, 'the fixture carries rows without the namespace label');
  const mapped = out.spend.find(
    (r) => r.day === nullNs.f[0].v && r.service === nullNs.f[2].v && r.sku_group === nullNs.f[3].v,
  );
  assert.equal(mapped.namespace, 'unattributed');
  const unattributed = sum(out.spend.filter((r) => r.namespace === 'unattributed'));
  assert.ok(
    close(unattributed, FIXTURE.expected.unattributed_30d_usd, 0.05),
    `unattributed ${unattributed} vs ${FIXTURE.expected.unattributed_30d_usd}`,
  );

  // derived unit prices: within 2 percent of the report's (the LM-COST numbers)
  assert.equal(out.unit_prices.basis, 'derived');
  for (const [k, expected] of Object.entries(FIXTURE.expected.unit_prices_lm_cost)) {
    const derived = out.unit_prices[k];
    assert.ok(
      derived !== null && Math.abs(derived - expected) / expected <= 0.02,
      `${k}: ${derived} within 2 percent of ${expected}`,
    );
  }

  // other_lines: the configured service set plus the legacy project line while it bills
  assert.deepEqual(
    out.other_lines.map((l) => l.service).sort(),
    FIXTURE.expected.other_lines.map((l) => l.service).sort(),
  );
  for (const exp of FIXTURE.expected.other_lines) {
    const line = out.other_lines.find((l) => l.service === exp.service);
    assert.ok(
      close(line.spend_30d_usd, exp.spend_30d_usd, 0.05),
      `${exp.service} 30d ${line.spend_30d_usd} vs ${exp.spend_30d_usd}`,
    );
    assert.ok(
      close(line.prev_30d_usd, exp.prev_30d_usd, 0.05),
      `${exp.service} prev ${line.prev_30d_usd} vs ${exp.prev_30d_usd}`,
    );
    assert.ok(typeof line.trend_pct === 'number' || line.trend_pct === null);
    assert.ok(typeof line.note === 'string' && line.note);
  }
  const legacy = out.other_lines.find((l) => l.service === 'legacy project');
  assert.equal(
    legacy.note,
    'the legacy project still bills; the free-tier credit is split across two clusters until its shutdown completes',
  );
  assert.ok(close(legacy.spend_30d_usd, FIXTURE.expected.legacy.spend_30d_usd, 0.05));

  // summary: 30d and 7d pairs, deltas, and the last complete export day
  for (const [k, v] of Object.entries(FIXTURE.expected.summary)) {
    assert.ok(close(out.summary[k], v, 0.05), `summary.${k}: ${out.summary[k]} vs ${v}`);
  }
  assert.equal(out.summary.data_complete_through, FIXTURE.expected.data_complete_through);
  assert.deepEqual(out.not_verified, []);
});

test('fixture: the 2026-10-04 spike shape is in the data (the report found it; CC5 turns it into an alert)', async () => {
  const out = await reportRig({ fetchImpl: bqFetch(FIXTURE) }).read('30d');
  const byDay = new Map();
  for (const r of out.spend) byDay.set(r.day, (byDay.get(r.day) || 0) + r.cost_usd);
  const days = [...byDay.values()].sort((a, b) => a - b);
  const median = days[Math.floor(days.length / 2)];
  assert.ok(
    byDay.get(FIXTURE.expected.spike_day) > 1.9 * median,
    `2026-10-04 ${byDay.get(FIXTURE.expected.spike_day)} vs median ${median}`,
  );
});

test('fixture: shape=rows is the flat cloud-cost array, spend and summary kinds, scalar values only', async () => {
  const report = reportRig({ fetchImpl: bqFetch(FIXTURE) });
  const out = await report.read('30d');
  const rows = report.rows(out);
  const kinds = new Set(rows.map((r) => r.row_kind));
  assert.deepEqual([...kinds], ['spend', 'summary']);
  const spend = rows.filter((r) => r.row_kind === 'spend');
  assert.equal(spend.length, FIXTURE.expected.spend_rows);
  for (const r of spend)
    assert.deepEqual(Object.keys(r), [
      'row_kind',
      'provider',
      'snapshot_at',
      ...CLOUD_COST_SPEND_COLUMNS,
    ]);
  assert.deepEqual([...new Set(spend.map((r) => r.provider))], ['gcp']);
  const summary = rows.filter((r) => r.row_kind === 'summary');
  assert.equal(summary.length, 1);
  assert.deepEqual(Object.keys(summary[0]), [
    'row_kind',
    'provider',
    'snapshot_at',
    ...CLOUD_COST_SUMMARY_COLUMNS,
  ]);
  assert.ok(close(summary[0].total_30d_usd, FIXTURE.expected.summary.total_30d_usd, 0.05));
  assert.equal(summary[0].data_complete_through, FIXTURE.expected.data_complete_through);
  assert.equal(summary[0].not_verified_count, 0);
  // schema-level N2: the row projection is closed and scalar, so no tenant content can ride along
  for (const r of rows)
    for (const v of Object.values(r))
      assert.ok(
        v === null || ['string', 'number', 'boolean'].includes(typeof v),
        'scalar columns only',
      );
});

// ---- read-only by construction (PRD F2, N1: the negative test) ----

test('query parameters use the BigQuery REST shape (ARRAY arrayType object)', async () => {
  const calls = [];
  const report = reportRig({ fetchImpl: bqFetch(FIXTURE, calls) });
  await report.read('30d');
  let arrays = 0;
  for (const c of calls) {
    for (const p of c.body.queryParameters) {
      assert.equal(typeof p.parameterType.type, 'string', p.name);
      if (p.parameterType.type === 'ARRAY') {
        arrays += 1;
        assert.deepEqual(p.parameterType.arrayType, { type: 'STRING' }, p.name);
        assert.ok(Array.isArray(p.parameterValue.arrayValues), p.name);
      } else {
        assert.equal(typeof p.parameterValue.value, 'string', p.name);
      }
    }
  }
  assert.ok(arrays > 0, 'other_services is sent as an ARRAY parameter');
});

test('behavior: strict mock, report reads other-lines and legacy paths', async () => {
  const calls = [];
  const report = reportRig({ fetchImpl: bqFetch(FIXTURE, calls) });
  const out = await report.read('30d');
  assert.equal(out.unavailable?.billingExport, undefined, 'no jobs.query 400');
  assert.ok(out.spend.length > 0);
  const labelsSeen = calls.map((c) => /^-- axle-cloud-cost: ([a-z-]+)/.exec(c.body.query)?.[1]);
  assert.ok(labelsSeen.includes('other-lines'), 'other-lines query ran');
  assert.ok(labelsSeen.includes('legacy-project'), 'legacy-project query ran');
  assert.ok(Array.isArray(out.other_lines) && out.other_lines.length > 0, 'other_lines populated');
});

test('credit sums are NULL-safe: a group with no credits keeps its cost', () => {
  const ref = FIXTURE.settings.exportTableRefs[0];
  for (const name of ['spendByDay', 'dayTotals', 'gkeByNamespace', 'otherLines', 'legacyProject']) {
    const sql = gcpCostSql(name, ref);
    const bare = sql.match(/(?<!IFNULL\()\(SELECT SUM\(c\.amount\) FROM UNNEST\(credits\) AS c\)/g);
    assert.equal(bare, null, `${name}: credit subquery must be wrapped in IFNULL(..., 0)`);
    assert.match(sql, /IFNULL\(\(SELECT SUM\(c\.amount\) FROM UNNEST\(credits\) AS c\), 0\)/, name);
  }
});

test('negative: a full build makes no mutating request — POST jobs.query only, fixed SELECTs only', async () => {
  const calls = [];
  const report = reportRig({ fetchImpl: bqFetch(FIXTURE, calls) });
  const out = await report.read('30d');
  assert.ok(out.spend.length > 0, 'the build really ran');
  assert.ok(calls.length >= 5, 'one call per fixed SELECT');
  for (const c of calls) {
    assert.equal(c.method, 'POST', 'jobs.query is the only verb');
    assert.equal(
      c.url,
      'https://bigquery.googleapis.com/bigquery/v2/projects/example-hub-project/queries',
    );
    assert.equal(c.headers.authorization, 'Bearer test-token');
    assert.deepEqual(
      Object.keys(c.body).sort(),
      ['query', 'queryParameters', 'useLegacySql'].sort(),
      'no destination table, no DDL field',
    );
    assert.equal(c.body.useLegacySql, false);
    assert.ok(
      Array.isArray(c.body.queryParameters) && c.body.queryParameters.length > 0,
      'parameterized',
    );
    const sql = c.body.query.replace(/^--[^\n]*\n/, '').trim();
    assert.match(sql, /^SELECT\b/i);
    assert.doesNotMatch(sql, DML_RE, 'no DML or DDL statement');
  }
  // every statement the module can assemble, over the fixture's table ref, is a plain SELECT
  for (const name of ['spendByDay', 'dayTotals', 'gkeByNamespace', 'otherLines', 'legacyProject']) {
    const sql = gcpCostSql(name, FIXTURE.settings.exportTableRefs[0]).replace(/^--[^\n]*\n/, '');
    assert.match(sql, /^SELECT\b/i, name);
    assert.doesNotMatch(sql, DML_RE, name);
  }
  // a hostile table ref is refused before any request is built
  assert.throws(() => gcpCostSql('spendByDay', 'p.d.t`; DELETE FROM x'), /table ref/);
  // the adapter surface exposes no mutating method
  assert.deepEqual(
    Object.getOwnPropertyNames(GcpCostAdapter.prototype).sort(),
    ['authed', 'constructor', 'metadataToken', 'query'].sort(),
  );
});

test('negative: bqRows reduces jobs.query responses (typed cells, null label, jobComplete false)', () => {
  const rows = bqRows({
    jobComplete: true,
    schema: {
      fields: [
        { name: 'day', type: 'DATE' },
        { name: 'namespace', type: 'STRING' },
        { name: 'cost_usd', type: 'NUMERIC' },
      ],
    },
    rows: [{ f: [{ v: '2026-10-02' }, { v: null }, { v: '8.43' }] }],
  });
  assert.deepEqual(rows, [{ day: '2026-10-02', namespace: null, cost_usd: 8.43 }]);
  assert.deepEqual(bqRows({ jobComplete: false }), []);
  assert.deepEqual(bqRows({}), []);
});

// ---- degradation (PRD F1, F4: absent settings and failed sources are reasons, never crashes) ----

test('absent settings: unavailable.billingExport, everything else null, the report still answers', async () => {
  const out = await new CloudCostReport({ now: () => NOW }).read('30d');
  assert.match(out.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
  assert.equal(out.spend, null);
  assert.equal(out.unit_prices, null);
  assert.equal(out.other_lines, null);
  assert.equal(out.summary, null);
  assert.equal(out.window.data_complete_through, null);
  assert.deepEqual(out.not_verified, []);
  const check = validateCloudCostReport(out);
  assert.deepEqual(check.errors, [], 'a degraded report is still schema-valid');
  assert.deepEqual(Object.keys(out.unavailable), ['billingExport']);
  // the same answer from the env factory with nothing set
  const fromEnv = await createCloudCostFromEnv({ env: {}, now: () => NOW }).read('30d');
  assert.match(fromEnv.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
  assert.equal(fromEnv.spend, null);
});

test('a failed BigQuery read is unavailable.billingExport with the reason; no throw', async () => {
  const out = await reportRig({ fetchImpl: bqFetch(FIXTURE, [], { status: 500 }) }).read('30d');
  assert.match(out.unavailable.billingExport, /jobs\.query/);
  assert.equal(out.spend, null);
  assert.equal(out.summary, null);
  const check = validateCloudCostReport(out);
  assert.deepEqual(check.errors, []);
});

test('the report is cached 60 s per window: one build per cache lifetime', async () => {
  const calls = [];
  const clock = { t: NOW };
  const report = new CloudCostReport({
    adapter: new GcpCostAdapter({
      project: FIXTURE.settings.project,
      fetchImpl: bqFetch(FIXTURE, calls),
      tokenSource: async () => 't',
    }),
    settings: FIXTURE.settings,
    now: () => clock.t,
  });
  await report.read('30d');
  await report.read('30d');
  assert.equal(calls.length, 5, 'one build (5 fixed SELECTs)');
  clock.t += 61_000;
  await report.read('30d');
  assert.equal(calls.length, 10, 'rebuilt after the TTL');
});

test('the collector registry is the CC2-CC5 registration point: no duplicate keys, no shapeless entries', () => {
  assert.ok(
    GCP_COST_COLLECTORS.some((c) => c.key === 'billingExport' && typeof c.run === 'function'),
  );
  assert.throws(
    () => registerGcpCostCollector({ key: 'billingExport', run: async () => ({}) }),
    /duplicate/,
  );
  assert.throws(() => registerGcpCostCollector({ key: 'later-unit' }), /run\(\)/);
});

// ---- route ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-cloud-cost');

async function withCloudCost(fn, cloudCost = reportRig({ fetchImpl: bqFetch(FIXTURE) })) {
  const tokens = {
    modelops: mintHubAgentToken('miguel'),
    support: mintHubAgentToken('sonya'),
    tenant: mintTenantToken('acme'),
  };
  const rows = {
    [tokens.modelops.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.support.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'sonya',
      role: 'support',
      scopes: scopesForRole('support'),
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
    await fn({
      get,
      tokens,
      audit,
      human: () => mint(hubKey, claims({ groups: ['/hub-admins'] })),
    });
  } finally {
    server.close();
  }
}

test('route: hub token, cost:read / fleet:read personas and the hub-realm hub-admin human read it; tenant tokens and scope-less personas 403; audited cost.read', async () => {
  // Not on HUMAN_ROUTES: the operator-contract entry lands with the MCP tool (plan CC6). The
  // hub-realm hub-admin human is admitted by role (the pulse-render precedent), every other human refused.
  assert.equal(HUMAN_ROUTES['GET /api/fleet/cloud-cost'], undefined, 'not an operator route');
  await withCloudCost(async ({ get, tokens, human, audit }) => {
    // modelops by cost:read, the human hub-admin by role and fleet:read, the hub token by kind
    for (const t of [HUB, tokens.modelops.token, human()])
      assert.equal(
        (await get(t, '/api/fleet/cloud-cost')).status,
        200,
        t === HUB ? 'hub token' : t.length > 80 ? 'human' : 'modelops',
      );
    assert.equal(
      (await get(tokens.tenant.token, '/api/fleet/cloud-cost')).status,
      403,
      'tenant token',
    );
    assert.equal(
      (await get(tokens.support.token, '/api/fleet/cloud-cost')).status,
      403,
      'no cost:read',
    );
    const events = audit.events.filter((e) => e.slug === 'hub');
    const cost = events.find((e) => e.event === 'cost.read');
    assert.ok(cost, 'audited cost.read on the hub stream');
    assert.equal(cost.subject, 'fleet/cloud-cost');
    assert.deepEqual(cost.data, {
      shape: 'default',
      since: '30d',
      provider: 'gcp',
      spendRows: FIXTURE.expected.spend_rows,
      unavailable: [],
    });
    assert.ok(
      events.some((e) => e.event === 'cost.read' && e.actor === 'hub-agent:miguel'),
      'the scoped persona is the audited actor',
    );
    assert.ok(
      events.some((e) => e.event === 'cost.read' && e.actor.startsWith('human:')),
      'the human principal is the audited actor',
    );
  });
});

test('route: shape=rows answers the dataset array; bad since / shape 400; absent settings 200 with reasons', async () => {
  await withCloudCost(async ({ get }) => {
    const res = await get(HUB, '/api/fleet/cloud-cost?since=30d&shape=rows');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body) && res.body.length === FIXTURE.expected.spend_rows + 1);
    const spend = res.body.filter((r) => r.row_kind === 'spend');
    assert.deepEqual(Object.keys(spend[0]), [
      'row_kind',
      'provider',
      'snapshot_at',
      ...CLOUD_COST_SPEND_COLUMNS,
    ]);
    assert.equal((await get(HUB, '/api/fleet/cloud-cost?since=7d')).status, 200);
    assert.equal((await get(HUB, '/api/fleet/cloud-cost?since=90d')).status, 200);
    assert.equal((await get(HUB, '/api/fleet/cloud-cost?since=mtd')).status, 200);
    assert.equal((await get(HUB, '/api/fleet/cloud-cost?since=forever')).status, 400);
    assert.equal((await get(HUB, '/api/fleet/cloud-cost?shape=csv')).status, 400);
  });
  await withCloudCost(
    async ({ get, audit }) => {
      const res = await get(HUB, '/api/fleet/cloud-cost');
      assert.equal(res.status, 200, 'absent settings still answer 200');
      assert.match(res.body.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
      assert.equal(res.body.spend, null);
      const rows = await get(HUB, '/api/fleet/cloud-cost?shape=rows');
      assert.equal(rows.status, 200);
      assert.deepEqual(rows.body, [], 'no rows without a source');
      const cost = audit.events.find((e) => e.event === 'cost.read');
      assert.deepEqual(cost.data.unavailable, ['billingExport']);
    },
    new CloudCostReport({ now: () => NOW }),
  );
});

test('route: provider=azure does not query the GCP billing export', async () => {
  let gcp = 0;
  const cloudCost = new CloudCostReport({
    adapter: {
      query: () => {
        gcp += 1;
        throw new Error('gcp should not be queried');
      },
    },
    settings: { exportTableRefs: ['billing.gcp_billing_export_v1'] },
    now: () => NOW,
  });
  await withCloudCost(async ({ get }) => {
    const res = await get(HUB, '/api/fleet/cloud-cost?since=30d&provider=azure');
    assert.equal(res.status, 200);
    assert.equal(res.body.provider, 'azure');
    assert.match(res.body.unavailable.billingExport, /provider=azure/);
    assert.doesNotMatch(res.body.unavailable.billingExport, /GCP_BILLING_EXPORT_TABLE_REFS/);
    assert.equal(res.body.source.export_table_ref_setting, 'AZURE_COST_EXPORT');
    assert.equal(gcp, 0);
    assert.equal((await get(HUB, '/api/fleet/cloud-cost?since=30d&provider=aws')).status, 400);
  }, cloudCost);
});
