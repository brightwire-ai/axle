import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocateByLoggingBytes,
  allocateByVertexShare,
  allocateCloudCost,
  allocateCloudSqlCost,
  litellmVertexSpendByOwner,
  mapBucketNameToSlug,
  mapDbNameToSlug,
  spreadOverheadAllocation,
} from '../src/cloud/gcp-allocation.js';
import { GcpCostAdapter, gcpCostSql } from '../src/cloud/gcp-cost.js';
import {
  CloudCostReport,
  cloudCostSettingsFromEnv,
  validateCloudCostReport,
} from '../src/cloudcost.js';

const SLUGS = ['alpha', 'beta-corp', 'gamma'];

test('mapDbNameToSlug maps hub DBs, <app>_<slug>, and <slug>_rag via roster', () => {
  for (const hubDb of [
    'control_api',
    'keycloak',
    'litellm',
    'mattermost',
    'planka_hub',
    'openwebui_hub',
  ]) {
    assert.equal(mapDbNameToSlug(hubDb, { slugs: SLUGS }), 'hub');
  }
  assert.equal(mapDbNameToSlug('planka_alpha', { slugs: SLUGS }), 'alpha');
  assert.equal(mapDbNameToSlug('twenty_beta_corp', { slugs: SLUGS }), 'beta-corp');
  assert.equal(mapDbNameToSlug('akaunting_gamma', { slugs: SLUGS }), 'gamma');
  assert.equal(mapDbNameToSlug('alpha_rag', { slugs: SLUGS }), 'alpha');
  assert.equal(mapDbNameToSlug('beta_corp_rag', { slugs: SLUGS }), 'beta-corp');
  assert.equal(mapDbNameToSlug('postgres', { slugs: SLUGS }), null);
  assert.equal(mapDbNameToSlug('information_schema', { slugs: SLUGS }), null);
});

test('mapBucketNameToSlug extracts tenant slug from backup bucket names', () => {
  assert.equal(mapBucketNameToSlug('axle-000001-alpha-backups', { slugs: SLUGS }), 'alpha');
  assert.equal(mapBucketNameToSlug('axle-000001-beta-corp-backups', { slugs: SLUGS }), 'beta-corp');
  assert.equal(
    mapBucketNameToSlug('//storage.googleapis.com/projects/_/buckets/axle-000001-gamma-backups', {
      slugs: SLUGS,
    }),
    'gamma',
  );
  assert.equal(mapBucketNameToSlug('unrelated-bucket', { slugs: SLUGS }), null);
});

test('allocateCloudSqlCost weights by sizeBytes when available and falls back to equal split', () => {
  const weighted = allocateCloudSqlCost(
    100,
    [
      { name: 'planka_alpha', sizeBytes: 300 },
      { name: 'twenty_beta_corp', sizeBytes: 100 },
      { name: 'postgres', sizeBytes: 50 },
    ],
    { slugs: SLUGS },
  );
  assert.deepEqual(weighted, [
    { owner: 'alpha', cost_usd: 75 },
    { owner: 'beta-corp', cost_usd: 25 },
  ]);

  const equal = allocateCloudSqlCost(
    90,
    [{ name: 'planka_alpha' }, { name: 'planka_hub' }, { name: 'gamma_rag' }],
    { slugs: SLUGS },
  );
  assert.deepEqual(equal, [
    { owner: 'alpha', cost_usd: 30 },
    { owner: 'hub', cost_usd: 30 },
    { owner: 'gamma', cost_usd: 30 },
  ]);
});

test('litellmVertexSpendByOwner and allocateByVertexShare route reviewer and runner-* to hub', () => {
  const fleetSpend = {
    tenants: [
      {
        slug: 'alpha',
        spendUsd: 30,
        byKey: { 'alpha-main': 30 },
        byModel: { 'vertex_ai/gemini-2.5-pro': 30 },
      },
      {
        slug: 'hub',
        spendUsd: 70,
        byKey: { reviewer: 50, 'runner-1': 20 },
        byModel: { 'vertex_ai/gemini-2.5-flash': 70 },
      },
    ],
  };
  const shares = litellmVertexSpendByOwner(fleetSpend);
  assert.deepEqual(shares, { alpha: 30, hub: 70 });

  const allocated = allocateByVertexShare(200, shares);
  assert.deepEqual(allocated, [
    { owner: 'hub', cost_usd: 140 },
    { owner: 'alpha', cost_usd: 60 },
  ]);
});

test('allocateByLoggingBytes splits logging cost by byte_count per namespace', () => {
  const allocated = allocateByLoggingBytes(30, [
    { namespace: 'spoke-alpha', bytes: 200 },
    { namespace: 'platform', bytes: 100 },
    { namespace: '', bytes: 50 },
  ]);
  assert.deepEqual(allocated, [
    { owner: 'spoke-alpha', cost_usd: 20 },
    { owner: 'platform', cost_usd: 10 },
  ]);
});

test('allocateCloudCost assigns every dollar to exactly one row with no unattributed row', () => {
  const spendRows = [
    // Direct GKE
    {
      project: 'prod',
      service: 'Kubernetes Engine',
      sku_group: 'CPU',
      namespace: 'spoke-alpha',
      cost_usd: 500,
    },
    {
      project: 'prod',
      service: 'Kubernetes Engine',
      sku_group: 'CPU',
      namespace: 'hub',
      cost_usd: 300,
    },
    // Legacy project
    {
      project: 'legacy-proj',
      service: 'Compute Engine',
      sku_group: 'VM',
      namespace: 'unattributed',
      cost_usd: 149,
    },
    // Cloud SQL + Storage (unattributed in standard export)
    {
      project: 'prod',
      service: 'Cloud SQL',
      sku_group: 'DB',
      namespace: 'unattributed',
      cost_usd: 233,
    },
    {
      project: 'prod',
      service: 'Cloud Storage',
      sku_group: 'Bucket',
      namespace: 'unattributed',
      cost_usd: 16,
    },
    // Vertex AI
    {
      project: 'prod',
      service: 'Vertex AI',
      sku_group: 'Gemini',
      namespace: 'unattributed',
      cost_usd: 167,
    },
    // Logging
    {
      project: 'prod',
      service: 'Cloud Logging',
      sku_group: 'Log',
      namespace: 'unattributed',
      cost_usd: 29,
    },
    // Platform overhead services
    {
      project: 'prod',
      service: 'Artifact Registry',
      sku_group: 'Storage',
      namespace: 'unattributed',
      cost_usd: 47,
    },
    {
      project: 'prod',
      service: 'Networking',
      sku_group: 'LB',
      namespace: 'unattributed',
      cost_usd: 39,
    },
  ];
  const resourceRows = [
    {
      project: 'prod',
      service: 'Cloud SQL',
      resource_name: '//sqladmin.googleapis.com/projects/prod/instances/axle-pg',
      namespace: null,
      cost_usd: 233,
    },
    {
      project: 'prod',
      service: 'Cloud Storage',
      resource_name: '//storage.googleapis.com/projects/_/buckets/axle-000001-alpha-backups',
      namespace: null,
      cost_usd: 16,
    },
  ];
  const totalUsd = spendRows.reduce((s, r) => s + r.cost_usd, 0);

  const allocation = allocateCloudCost({
    spendRows,
    resourceRows,
    legacyProjectId: 'legacy-proj',
    databasesByInstance: {
      'axle-pg': [{ name: 'planka_alpha' }, { name: 'control_api' }],
    },
    loggingSources: [
      { namespace: 'spoke-alpha', bytes: 200 },
      { namespace: 'hub', bytes: 100 },
    ],
    litellmSpendByOwner: { alpha: 100, hub: 67 },
    slugs: SLUGS,
  });

  assert.ok(allocation.every((r) => r.owner !== 'unattributed'));
  assert.ok(
    allocation.some(
      (r) => r.owner === 'legacy: legacy-proj' && r.kind === 'overhead' && r.cost_usd === 149,
    ),
  );
  assert.ok(allocation.some((r) => r.owner === 'platform overhead' && r.kind === 'overhead'));
  assert.ok(allocation.some((r) => r.kind === 'direct'));
  assert.ok(allocation.some((r) => r.kind === 'usage-share'));

  const sum = allocation.reduce((s, r) => s + r.cost_usd, 0);
  assert.ok(Math.abs(sum - totalUsd) <= 0.01, `expected sum ${sum} within $0.01 of ${totalUsd}`);
});

test('spreadOverheadAllocation spreads overhead proportionally to GKE namespace cost', () => {
  const allocation = [
    { owner: 'spoke-alpha', kind: 'direct', cost_usd: 75, share_pct: 37.5 },
    { owner: 'hub', kind: 'direct', cost_usd: 25, share_pct: 12.5 },
    { owner: 'platform overhead', kind: 'overhead', cost_usd: 100, share_pct: 50 },
  ];
  const gkeByNamespace = { 'spoke-alpha': 75, hub: 25 };
  const spread = spreadOverheadAllocation(allocation, gkeByNamespace);
  assert.equal(spread.length, 2);
  assert.equal(spread.find((r) => r.owner === 'spoke-alpha').cost_usd, 150);
  assert.equal(spread.find((r) => r.owner === 'hub').cost_usd, 50);
});

test('cloudCostSettingsFromEnv reads GCP_BILLING_RESOURCE_EXPORT_TABLE_REFS and gcpCostSql builds resourceSpend', () => {
  const settings = cloudCostSettingsFromEnv({
    GCP_BILLING_EXPORT_TABLE_REFS: 'p.d.billing',
    GCP_BILLING_RESOURCE_EXPORT_TABLE_REFS: 'p.d.resource_billing',
  });
  assert.deepEqual(settings.resourceExportTableRefs, ['p.d.resource_billing']);
  const sql = gcpCostSql('resourceSpend', 'p.d.resource_billing');
  assert.match(sql, /resource\.name AS resource_name/);
  assert.match(sql, /SELECT/i);
});

test('CloudCostReport builds allocation section and passes validateCloudCostReport', async () => {
  const queries = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    if (body.query.includes('spend-by-day')) {
      return new Response(
        JSON.stringify({
          schema: {
            fields: [
              { name: 'day', type: 'DATE' },
              { name: 'project', type: 'STRING' },
              { name: 'service', type: 'STRING' },
              { name: 'sku_group', type: 'STRING' },
              { name: 'namespace', type: 'STRING' },
              { name: 'cost_usd', type: 'FLOAT64' },
            ],
          },
          rows: [
            {
              f: [
                { v: '2026-12-10' },
                { v: 'prod' },
                { v: 'Kubernetes Engine' },
                { v: 'CPU' },
                { v: 'hub' },
                { v: 100 },
              ],
            },
            {
              f: [
                { v: '2026-12-10' },
                { v: 'prod' },
                { v: 'Artifact Registry' },
                { v: 'Storage' },
                { v: null },
                { v: 20 },
              ],
            },
          ],
        }),
      );
    }
    if (body.query.includes('day-totals')) {
      return new Response(
        JSON.stringify({
          schema: {
            fields: [
              { name: 'day', type: 'DATE' },
              { name: 'cost_usd', type: 'FLOAT64' },
            ],
          },
          rows: [{ f: [{ v: '2026-12-10' }, { v: 120 }] }],
        }),
      );
    }
    return new Response(JSON.stringify({ schema: { fields: [] }, rows: [] }));
  };

  const adapter = new GcpCostAdapter({
    project: 'prod',
    fetchImpl,
    tokenSource: async () => 'tok',
  });
  const service = new CloudCostReport({
    adapter,
    settings: { exportTableRefs: ['prod.billing.export'] },
    now: () => Date.UTC(2026, 11, 15),
  });
  const report = await service.read('30d', 'gcp');
  const v = validateCloudCostReport(report);
  assert.equal(v.valid, true, v.errors.join('; '));
  assert.ok(Array.isArray(report.allocation));
  assert.ok(report.allocation.every((r) => r.owner !== 'unattributed'));
  const sum = report.allocation.reduce((s, r) => s + r.cost_usd, 0);
  assert.ok(Math.abs(sum - 120) <= 0.01);
});
