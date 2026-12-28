// Read-only Azure Cost Management adapter tests (docs/prd/cloud-cost-review-prd.md F1, F3, 6.4;
// docs/plan/cloud-cost-review-plan.md 4.4, CC11): verifies schema parity with GCP (`cloud-cost-report.v1`),
// 2-grouping Azure Cost Management query compliance, bounded pagination (`nextLink`), tag/RG owner
// allocation with zero double-counting, multi-window (`7d`, `30d`, `90d`, `mtd`) + spike alerts,
// graceful degradation on missing settings or HTTP 429/500, and read-only-by-construction guarantees.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AZURE_COST_API_VERSION,
  AzureCostAdapter,
  azureCostQueryBody,
  combineAzureSpendRows,
  normalizeAzureCostScope,
  normalizeAzureDay,
  parseAzureCostResponse,
} from '../src/cloud/azure-cost.js';
import {
  CloudCostReport,
  computeCloudCostAlerts,
  createCloudCostFromEnv,
  validateCloudCostReport,
} from '../src/cloudcost.js';

const NOW = Date.parse('2026-11-15T12:00:00Z');
const SUB_ID = '00000000-0000-0000-0000-000000000001';
const SCOPE = `/subscriptions/${SUB_ID}`;

function azureResponse(columns, rows, nextLink = null) {
  return {
    properties: {
      nextLink,
      columns: columns.map(([name, type]) => ({ name, type })),
      rows,
    },
  };
}

function makeAzureFetch(calls = [], { status = 200, paginated = false, untagged = false } = {}) {
  const json = (code, body) => ({ ok: code < 400, status: code, json: async () => body });
  return async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body,
    });
    if (status !== 200) return json(status, { error: 'cost management unavailable' });
    const grouping = body?.dataset?.grouping || [];
    const names = grouping.map((g) => g.name);
    // 1. Daily totals by ServiceName (includes prior window + spike day 2026-11-10 + partial open day 2026-11-15)
    if (names.length === 1 && names[0] === 'ServiceName') {
      const rows = [
        // Prior 30d baseline (Oct 1 .. Oct 15)
        [18.0, 20261005, 'Azure Kubernetes Service'],
        [6.0, 20261005, 'Azure Database for PostgreSQL'],
        [2.0, 20261005, 'Key Vault'],
        // Current window (Nov 1 .. Nov 14 complete + Nov 15 partial open day)
        [20.0, 20261108, 'Azure Kubernetes Service'],
        [5.0, 20261108, 'Azure Database for PostgreSQL'],
        [20.0, 20261109, 'Azure Kubernetes Service'],
        [5.0, 20261109, 'Azure Database for PostgreSQL'],
        // Spike day: 2026-11-10 = $90 (vs median $25 -> 3.6x spike!)
        [80.0, 20261110, 'Azure Kubernetes Service'],
        [10.0, 20261110, 'Azure Database for PostgreSQL'],
        [20.0, 20261111, 'Azure Kubernetes Service'],
        [5.0, 20261111, 'Azure Database for PostgreSQL'],
        [20.0, 20261112, 'Azure Kubernetes Service'],
        [5.0, 20261112, 'Azure Database for PostgreSQL'],
        [20.0, 20261113, 'Azure Kubernetes Service'],
        [5.0, 20261113, 'Azure Database for PostgreSQL'],
        [21.0, 20261114, 'Azure Kubernetes Service'],
        [5.0, 20261114, 'Azure Database for PostgreSQL'],
        [3.0, 20261114, 'Key Vault'],
        // Open UTC day (2026-11-15) with huge partial cost — must NOT raise a spike alert!
        [250.0, 20261115, 'Azure Kubernetes Service'],
      ];
      return json(
        200,
        azureResponse(
          [
            ['PreTaxCost', 'Number'],
            ['UsageDate', 'Number'],
            ['ServiceName', 'String'],
          ],
          rows,
        ),
      );
    }
    // 2. ServiceName + MeterSubCategory (with optional pagination test)
    if (names.includes('MeterSubCategory')) {
      if (paginated && !String(url).includes('page=2')) {
        return json(
          200,
          azureResponse(
            [
              ['PreTaxCost', 'Number'],
              ['UsageDate', 'Number'],
              ['ServiceName', 'String'],
              ['MeterSubCategory', 'String'],
            ],
            [
              [20.0, 20261108, 'Azure Kubernetes Service', 'D-series VMs'],
              [5.0, 20261108, 'Azure Database for PostgreSQL', 'Flexible Server'],
            ],
            `https://management.azure.com${SCOPE}/providers/Microsoft.CostManagement/query?api-version=${AZURE_COST_API_VERSION}&page=2`,
          ),
        );
      }
      return json(
        200,
        azureResponse(
          [
            ['PreTaxCost', 'Number'],
            ['UsageDate', 'Number'],
            ['ServiceName', 'String'],
            ['MeterSubCategory', 'String'],
          ],
          paginated
            ? [
                [80.0, 20261110, 'Azure Kubernetes Service', 'D-series VMs'],
                [10.0, 20261110, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [3.0, 20261114, 'Key Vault', 'Secret Operations'],
              ]
            : [
                [20.0, 20261108, 'Azure Kubernetes Service', 'D-series VMs'],
                [5.0, 20261108, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [20.0, 20261109, 'Azure Kubernetes Service', 'D-series VMs'],
                [5.0, 20261109, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [60.0, 20261110, 'Azure Kubernetes Service', 'D-series VMs'],
                [20.0, 20261110, 'Azure Kubernetes Service', 'Load Balancer'],
                [10.0, 20261110, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [20.0, 20261111, 'Azure Kubernetes Service', 'D-series VMs'],
                [5.0, 20261111, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [20.0, 20261112, 'Azure Kubernetes Service', 'D-series VMs'],
                [5.0, 20261112, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [20.0, 20261113, 'Azure Kubernetes Service', 'D-series VMs'],
                [5.0, 20261113, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [21.0, 20261114, 'Azure Kubernetes Service', 'D-series VMs'],
                [5.0, 20261114, 'Azure Database for PostgreSQL', 'Flexible Server'],
                [3.0, 20261114, 'Key Vault', 'Secret Operations'],
                [250.0, 20261115, 'Azure Kubernetes Service', 'D-series VMs'],
              ],
        ),
      );
    }
    // 3. ServiceName + TagKey (axle-tenant)
    const ownerRows = untagged
      ? [
          [80.0, 20261110, 'Azure Kubernetes Service', ''],
          [10.0, 20261110, 'Azure Database for PostgreSQL', null],
        ]
      : [
          [15.0, 20261108, 'Azure Kubernetes Service', 'axle-tenant:acme'],
          [5.0, 20261108, 'Azure Kubernetes Service', ''],
          [5.0, 20261108, 'Azure Database for PostgreSQL', 'acme'],
          [60.0, 20261110, 'Azure Kubernetes Service', 'acme'],
          [20.0, 20261110, 'Azure Kubernetes Service', 'beta'],
          [10.0, 20261110, 'Azure Database for PostgreSQL', 'acme'],
          [3.0, 20261114, 'Key Vault', ''],
        ];
    return json(
      200,
      azureResponse(
        [
          ['PreTaxCost', 'Number'],
          ['UsageDate', 'Number'],
          ['ServiceName', 'String'],
          ['TagValue', 'String'],
        ],
        ownerRows,
      ),
    );
  };
}

test('normalizeAzureDay and normalizeAzureCostScope validate inputs strictly', () => {
  assert.equal(normalizeAzureDay(20261110), '2026-11-10');
  assert.equal(normalizeAzureDay('2026-11-10T00:00:00Z'), '2026-11-10');
  assert.equal(normalizeAzureDay('bad'), '');
  assert.equal(normalizeAzureCostScope('', SUB_ID), `/subscriptions/${SUB_ID}`);
  assert.equal(
    normalizeAzureCostScope(`/subscriptions/${SUB_ID}/resourceGroups/rg-hub`),
    `/subscriptions/${SUB_ID}/resourceGroups/rg-hub`,
  );
  assert.throws(() => normalizeAzureCostScope('/subscriptions/sub/../admin'), /azure cost scope/);
  assert.throws(
    () => normalizeAzureCostScope('/providers/Microsoft.Authorization'),
    /azure cost scope/,
  );
});

test('azureCostQueryBody enforces the 2-grouping Azure Cost Management API limit', () => {
  const body = azureCostQueryBody({
    from: Date.parse('2026-11-01T00:00:00Z'),
    to: Date.parse('2026-11-15T00:00:00Z'),
    grouping: [
      { type: 'Dimension', name: 'ServiceName' },
      { type: 'Dimension', name: 'MeterSubCategory' },
    ],
  });
  assert.equal(body.type, 'ActualCost');
  assert.equal(body.timeframe, 'Custom');
  assert.equal(body.dataset.grouping.length, 2);
  assert.throws(
    () =>
      azureCostQueryBody({
        from: NOW - 86_400_000,
        to: NOW,
        grouping: [
          { type: 'Dimension', name: 'ServiceName' },
          { type: 'Dimension', name: 'MeterSubCategory' },
          { type: 'TagKey', name: 'axle-tenant' },
        ],
      }),
    /at most 2/,
  );
});

test('combineAzureSpendRows allocates SKU cost across tenant shares without double counting', () => {
  const skuRows = [
    { UsageDate: 20261110, ServiceName: 'AKS', MeterSubCategory: 'VMs', PreTaxCost: 60 },
    { UsageDate: 20261110, ServiceName: 'AKS', MeterSubCategory: 'LB', PreTaxCost: 20 },
  ];
  const ownerRows = [
    { UsageDate: 20261110, ServiceName: 'AKS', TagValue: 'acme', PreTaxCost: 60 },
    { UsageDate: 20261110, ServiceName: 'AKS', TagValue: 'beta', PreTaxCost: 20 },
  ];
  const combined = combineAzureSpendRows(skuRows, ownerRows, 'axle-tenant');
  const total = combined.reduce((s, r) => s + r.cost_usd, 0);
  assert.equal(total, 80);
  const acmeTotal = combined
    .filter((r) => r.namespace === 'acme')
    .reduce((s, r) => s + r.cost_usd, 0);
  const betaTotal = combined
    .filter((r) => r.namespace === 'beta')
    .reduce((s, r) => s + r.cost_usd, 0);
  const vmTotal = combined.filter((r) => r.sku_group === 'VMs').reduce((s, r) => s + r.cost_usd, 0);
  assert.equal(acmeTotal, 60);
  assert.equal(betaTotal, 20);
  assert.equal(vmTotal, 60);
});

test('Azure report validates against cloud-cost-report.v1, flags complete-day spike, excludes partial open day', async () => {
  const calls = [];
  const report = new CloudCostReport({
    azureAdapter: new AzureCostAdapter({
      scope: SCOPE,
      fetchImpl: makeAzureFetch(calls),
      tokenSource: async () => 'azure-mgmt-token',
    }),
    settings: { azure: { scope: SCOPE, scopeSettingName: 'AZURE_COST_SCOPE' } },
    config: { provider: 'azure' },
    now: () => NOW,
  });

  const out = await report.read('30d', 'azure');
  const check = validateCloudCostReport(out);
  assert.deepEqual(check.errors, []);
  assert.ok(check.valid);
  assert.equal(out.provider, 'azure');
  assert.equal(out.window.data_complete_through, '2026-11-14');
  assert.equal(out.source.export_table_ref_setting, 'AZURE_COST_SCOPE');
  assert.deepEqual(out.unavailable, {});
  assert.ok(out.spend.length > 0);
  assert.ok(out.other_lines.some((l) => l.service === 'Key Vault'));
  assert.ok(out.other_lines.some((l) => l.service === 'Azure Database for PostgreSQL'));

  // Spike alert fires on 2026-11-10 (complete day), NOT on 2026-11-15 (open partial day with $250!)
  const spikes = out.alerts.filter((a) => a.kind === 'daily_spike');
  assert.equal(spikes.length, 1);
  assert.equal(spikes[0].day, '2026-11-10');
  assert.equal(spikes[0].service, 'Azure Kubernetes Service');
  assert.equal(spikes[0].namespace, 'acme');
  assert.ok(
    !spikes.some((a) => a.day === '2026-11-15'),
    'partial open day must never raise a spike',
  );

  // Verify run-rate summary fields are computed
  assert.ok(typeof out.summary.daily_burn_usd === 'number' && out.summary.daily_burn_usd > 0);
  assert.ok(typeof out.summary.projected_30d_usd === 'number' && out.summary.projected_30d_usd > 0);
  assert.ok(
    typeof out.summary.projected_month_end_usd === 'number' &&
      out.summary.projected_month_end_usd > 0,
  );
  // All Azure queries are strictly <= 2 groupings and POST to Cost Management query endpoint
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.method, 'POST');
    assert.match(
      c.url,
      new RegExp(
        `^https://management\\.azure\\.com${SCOPE}/providers/Microsoft\\.CostManagement/query\\?api-version=`,
      ),
    );
    assert.equal(c.headers.authorization, 'Bearer azure-mgmt-token');
    assert.ok(c.body.dataset.grouping.length <= 2);
  }
});

test('Azure adapter follows nextLink pagination and refuses off-origin nextLink', async () => {
  const calls = [];
  const adapter = new AzureCostAdapter({
    scope: SCOPE,
    fetchImpl: makeAzureFetch(calls, { paginated: true }),
    tokenSource: async () => 'tok',
  });
  const rows = await adapter.query(
    azureCostQueryBody({
      from: NOW - 7 * 86_400_000,
      to: NOW,
      grouping: [
        { type: 'Dimension', name: 'ServiceName' },
        { type: 'Dimension', name: 'MeterSubCategory' },
      ],
    }),
  );
  assert.equal(rows.length, 5);
  assert.equal(calls.length, 2);

  // Hostile nextLink pointing outside Cost Management query endpoint must be rejected
  const evilAdapter = new AzureCostAdapter({
    scope: SCOPE,
    tokenSource: async () => 'tok',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () =>
        azureResponse([['PreTaxCost', 'Number']], [[1]], 'https://evil.example.com/steal-token'),
    }),
  });
  await assert.rejects(
    () => evilAdapter.query(azureCostQueryBody({ from: NOW - 86_400_000, to: NOW, grouping: [] })),
    /left the Cost Management query endpoint/,
  );
});

test('Azure adapter degrades cleanly on missing config, HTTP 429, and untagged resources', async () => {
  // Missing config
  const unconfigured = await createCloudCostFromEnv({
    env: { AXLE_CLOUD_PROVIDER: 'azure' },
    now: () => NOW,
  }).read('30d', 'azure');
  assert.equal(unconfigured.provider, 'azure');
  assert.match(unconfigured.unavailable.billingExport, /AZURE_SUBSCRIPTION_ID/);
  assert.equal(unconfigured.spend, null);
  assert.ok(validateCloudCostReport(unconfigured).valid);

  // HTTP 429 rate limit degrades without throwing
  const rateLimited = await new CloudCostReport({
    azureAdapter: new AzureCostAdapter({
      scope: SCOPE,
      fetchImpl: makeAzureFetch([], { status: 429 }),
      tokenSource: async () => 'tok',
    }),
    config: { provider: 'azure' },
    now: () => NOW,
  }).read('7d', 'azure');
  assert.match(rateLimited.unavailable.billingExport, /429/);
  assert.equal(rateLimited.spend, null);
  assert.ok(validateCloudCostReport(rateLimited).valid);

  // Untagged resources record a not_verified entry
  const untagged = await new CloudCostReport({
    azureAdapter: new AzureCostAdapter({
      scope: SCOPE,
      fetchImpl: makeAzureFetch([], { untagged: true }),
      tokenSource: async () => 'tok',
    }),
    config: { provider: 'azure' },
    now: () => NOW,
  }).read('mtd', 'azure');
  assert.equal(untagged.window.run_rate_basis, 'month-to-date');
  assert.ok(untagged.not_verified.some((nv) => nv.what === 'namespace attribution'));
  assert.ok(validateCloudCostReport(untagged).valid);
});

test('negative: AzureCostAdapter exposes only read-only methods and rejects non-ActualCost queries', async () => {
  assert.deepEqual(
    Object.getOwnPropertyNames(AzureCostAdapter.prototype).sort(),
    ['authed', 'constructor', 'query', 'queryUrl'].sort(),
  );
  const adapter = new AzureCostAdapter({
    scope: SCOPE,
    tokenSource: async () => 'tok',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  });
  await assert.rejects(() => adapter.query({ type: 'Usage', timeframe: 'Custom' }), /ActualCost/);
  assert.deepEqual(parseAzureCostResponse({}), { rows: [], nextLink: null });
});

test('computeCloudCostAlerts respects configurable thresholds and never fires on partial days', () => {
  const spend = [
    { day: '2026-11-10', service: 'Compute', sku_group: 'VM', namespace: 'hub', cost_usd: 10 },
    { day: '2026-11-11', service: 'Compute', sku_group: 'VM', namespace: 'hub', cost_usd: 10 },
    { day: '2026-11-12', service: 'Compute', sku_group: 'VM', namespace: 'hub', cost_usd: 10 },
    { day: '2026-11-13', service: 'Compute', sku_group: 'VM', namespace: 'hub', cost_usd: 25 },
    { day: '2026-11-14', service: 'Compute', sku_group: 'VM', namespace: 'hub', cost_usd: 99 },
  ];
  const alerts = computeCloudCostAlerts({
    spend,
    summary: { data_complete_through: '2026-11-13', delta_7d_pct: 25, delta_30d_pct: 10 },
    untilMs: Date.parse('2026-11-14T12:00:00Z'),
    thresholds: { dailySpikeMultiple: 2.0, wow7dPct: 20, delta30dPct: 15 },
  });
  assert.deepEqual(
    alerts.map((a) => a.kind),
    ['daily_spike', 'wow_7d'],
  );
  assert.equal(alerts[0].day, '2026-11-13');
});
