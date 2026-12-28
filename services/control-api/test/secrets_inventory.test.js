// Hub Pulse Secrets page (card PULSE-SECRETS): GET /api/secrets?view=metadata lists names and metadata only.
// No value is read (no payload call exists in the route module), each row carries exactly the allowlisted keys,
// labels are allowlisted, and every list is audited `secrets.list` with the filter and counts only.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildRouter } from '../src/app.js';
import { GcpClient, secretMetaOf } from '../src/gcp.js';
import { scopesForRole } from '../src/scopes.js';
import {
  INVENTORY_LABEL_KEYS,
  INVENTORY_MAX,
  inventoryRow,
  inventoryScopeOf,
  parseInventoryQuery,
  parseProvisionPolicy,
  SECRET_METADATA_FIELDS,
  Secrets,
} from '../src/secrets.js';
import { FakeAudit, FakeGcp } from './fakes.js';

const admin = {
  kind: 'hub-agent',
  persona: 'carlos',
  role: 'admin',
  scopes: scopesForRole('admin'),
};
const human = {
  kind: 'human',
  binding: 'hub',
  slug: null,
  role: 'hub-admin',
  email: 'op@example.test',
  client: 'pulse',
  scopes: ['secrets:read-meta'],
};

function build() {
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const secrets = new Secrets({
    gcp,
    audit,
    policy: parseProvisionPolicy(JSON.stringify({ platformNames: ['platform--hub-agents--*'] })),
    hubSlug: 'hub',
  });
  // Stored "values" are plain fixture words: they exist only so the tests can prove they never come back.
  gcp.secrets['platform--hub-agents--CONTROL_API_TOKEN_X'] = {
    labels: {
      'axle-managed-by': 'control-api',
      'axle-kind': 'generate',
      'owner-note': 'free text label',
    },
    versions: ['fixture-value-platform-one', 'fixture-value-platform-two'],
    versionTimes: ['2026-09-01T00:00:00Z', '2026-10-01T00:00:00Z'],
    versionStates: ['DISABLED', 'ENABLED'],
    rotation: { nextRotationTime: '2026-12-01T00:00:00Z', rotationPeriod: '7776000s' },
    replication: { mode: 'automatic', locations: [] },
    extra: {
      annotations: { note: 'fixture-annotation-text' },
      etag: '"abc"',
      payload: { data: 'Zml4dHVyZQ==' },
    },
  };
  gcp.secrets['platform--control-api--HUB_TOKEN'] = {
    labels: {},
    versions: ['fixture-value-control-plane'],
  };
  gcp.secrets['tenant--acme--API_KEY'] = {
    labels: { 'axle-tenant': 'acme' },
    versions: ['fixture-value-acme'],
    replication: { mode: 'user-managed', locations: ['us-central1', 'us-east1'] },
  };
  gcp.secrets['tenant--other--API_KEY'] = { labels: {}, versions: [] };
  gcp.secrets['int--serpapi--acme--SERPAPI_API_KEY'] = {
    labels: { 'axle-integration': 'serpapi' },
    versions: ['fixture-value-int'],
  };
  gcp.secrets['admin--PROVIDER_KEY'] = { labels: {}, versions: ['fixture-value-provider'] };
  gcp.secrets['legacy-unprefixed'] = { labels: {}, versions: ['fixture-value-legacy'] };
  return { audit, gcp, secrets };
}

function assertNoValue(obj, gcp) {
  const text = JSON.stringify(obj);
  for (const v of Object.values(gcp.secrets).flatMap((s) => s.versions))
    assert.ok(!text.includes(v), 'a stored value leaked');
  assert.ok(
    !text.includes('fixture-annotation-text') && !text.includes('Zml4dHVyZQ=='),
    'annotations and payload fields never pass through',
  );
}

test('inventory: every platform--, tenant-- and int-- name with allowlisted metadata; admin-- and unprefixed names never listed', async () => {
  const { gcp, secrets } = build();
  const out = await secrets.inventory({}, human);
  assert.deepEqual(Object.keys(out).sort(), [
    'count',
    'filter',
    'items',
    'missing',
    'missingTruncated',
    'truncated',
    'unavailable',
    'view',
  ]);
  // No request store or cluster wired in this fixture: both expected-name sources say so instead of guessing.
  assert.deepEqual(Object.keys(out.unavailable).sort(), ['externalSecrets', 'requests']);
  assert.deepEqual(out.missing, []);
  assert.equal(out.view, 'metadata');
  assert.deepEqual(
    out.items.map((r) => r.name),
    [
      'int--serpapi--acme--SERPAPI_API_KEY',
      'platform--control-api--HUB_TOKEN',
      'platform--hub-agents--CONTROL_API_TOKEN_X',
      'tenant--acme--API_KEY',
      'tenant--other--API_KEY',
    ],
  );
  for (const row of out.items)
    assert.deepEqual(Object.keys(row).sort(), [...SECRET_METADATA_FIELDS].sort(), row.name);
  assertNoValue(out, gcp);

  const p = out.items.find((r) => r.name === 'platform--hub-agents--CONTROL_API_TOKEN_X');
  assert.deepEqual(
    p.labels,
    { 'axle-managed-by': 'control-api', 'axle-kind': 'generate' },
    'owner-note is not an allowlisted label',
  );
  assert.equal(p.scope, 'platform');
  assert.equal(p.group, 'hub-agents');
  assert.equal(p.versionCount, 2);
  assert.equal(p.enabledVersionCount, 1);
  assert.deepEqual(p.latestVersion, {
    id: '2',
    state: 'ENABLED',
    createdAt: '2026-10-01T00:00:00.000Z',
  });
  assert.equal(p.lastRotatedAt, '2026-10-01T00:00:00.000Z');
  assert.deepEqual(p.rotation, {
    nextRotationTime: '2026-12-01T00:00:00.000Z',
    rotationPeriod: '7776000s',
  });
  assert.deepEqual(p.replication, { mode: 'automatic', locations: [] });
  assert.equal(p.protected, false);

  const cp = out.items.find((r) => r.name === 'platform--control-api--HUB_TOKEN');
  assert.equal(cp.protected, true, 'control-plane names show, flagged');
  assert.equal(cp.lastRotatedAt, null, 'one version is not a rotation');

  const t = out.items.find((r) => r.name === 'tenant--acme--API_KEY');
  assert.equal(t.scope, 'tenant');
  assert.equal(t.tenant, 'acme');
  assert.deepEqual(t.replication, { mode: 'user-managed', locations: ['us-central1', 'us-east1'] });
  const empty = out.items.find((r) => r.name === 'tenant--other--API_KEY');
  assert.equal(empty.versionCount, 0);
  assert.equal(empty.latestVersion, null);
  const i = out.items.find((r) => r.name === 'int--serpapi--acme--SERPAPI_API_KEY');
  assert.deepEqual(
    [i.scope, i.family, i.tenant, i.integration],
    ['tenant', 'int', 'acme', 'serpapi'],
  );
  assert.ok(!gcp.versionListCalls.includes('admin--PROVIDER_KEY'));
});

test('inventory filters: prefix, tenant and name text', async () => {
  const { secrets } = build();
  const names = async (f) => (await secrets.inventory(f, human)).items.map((r) => r.name);
  assert.deepEqual(await names({ prefix: 'platform--' }), [
    'platform--control-api--HUB_TOKEN',
    'platform--hub-agents--CONTROL_API_TOKEN_X',
  ]);
  assert.deepEqual(await names({ prefix: 'tenant--acme--' }), ['tenant--acme--API_KEY']);
  assert.deepEqual(await names({ tenant: 'acme' }), [
    'int--serpapi--acme--SERPAPI_API_KEY',
    'tenant--acme--API_KEY',
  ]);
  assert.deepEqual(await names({ q: 'serp' }), ['int--serpapi--acme--SERPAPI_API_KEY']);
  assert.deepEqual(await names({ prefix: 'tenant--', q: 'api_key' }), [
    'tenant--acme--API_KEY',
    'tenant--other--API_KEY',
  ]);
});

test('inventory query: only the documented shapes', () => {
  const q = (s) => parseInventoryQuery(new URLSearchParams(s));
  assert.deepEqual(q(''), { prefix: '', tenant: '', q: '', migration: '' });
  assert.deepEqual(q('prefix=tenant--acme--&tenant=acme&q=API_KEY'), {
    prefix: 'tenant--acme--',
    tenant: 'acme',
    q: 'API_KEY',
    migration: '',
  });
  for (const bad of [
    'prefix=admin--',
    'prefix=tenant',
    'prefix=tenant--acme',
    'prefix=x--',
    'tenant=Acme',
    'tenant=a',
    'q=a%20b',
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    'q=' + 'a'.repeat(81),
    'q=%25',
  ]) {
    assert.throws(
      () => q(bad),
      (e) => e.status === 400,
      bad,
    );
  }
});

test('inventory audit: secrets.list on the hub stream with the filter and counts only, never names or values', async () => {
  const { audit, gcp, secrets } = build();
  await secrets.inventory({ prefix: 'tenant--' }, human);
  const ev = audit.events.at(-1);
  assert.equal(ev.event, 'secrets.list');
  assert.equal(ev.slug, 'hub');
  assert.equal(ev.actor, 'human:op@example.test via pulse');
  assert.deepEqual(ev.data, {
    view: 'metadata',
    filter: { prefix: 'tenant--', tenant: null, q: null, migration: null },
    count: 2,
    platform: 0,
    tenant: 2,
    truncated: false,
    missing: 0,
    unavailable: ['externalSecrets', 'requests'],
  });
  assert.ok(!JSON.stringify(ev).includes('API_KEY'), 'no names in the audit record');
  assertNoValue(ev, gcp);
  // The older route lists are audited too.
  await secrets.list(null, admin);
  assert.deepEqual(audit.events.at(-1).data, { view: 'route', route: 'hub', count: 1 });
  await secrets.list('acme', admin);
  assert.equal(audit.events.at(-1).slug, 'acme');
  assert.equal(audit.events.at(-1).event, 'secrets.list');
});

test('inventory: a failed version read leaves version fields null; more than 500 names is truncated', async () => {
  const { gcp, secrets } = build();
  gcp.versionsFailFor = ['tenant--acme--API_KEY'];
  const row = (await secrets.inventory({ tenant: 'acme', prefix: 'tenant--' }, human)).items[0];
  assert.deepEqual(
    [row.versionCount, row.enabledVersionCount, row.latestVersion, row.lastRotatedAt],
    [null, null, null, null],
  );
  for (let n = 0; n < INVENTORY_MAX + 5; n++)
    gcp.secrets[`tenant--bulk--K${String(n).padStart(4, '0')}`] = { labels: {}, versions: [] };
  const big = await secrets.inventory({ tenant: 'bulk' }, human);
  assert.equal(big.count, INVENTORY_MAX);
  assert.equal(big.truncated, true);
});

test('inventoryRow: schema allowlist holds against unexpected input', () => {
  const row = inventoryRow(
    {
      name: 'tenant--acme--K',
      createTime: 'not a date',
      labels: { 'axle-kind': 'Has Upper', 'axle-tenant': 'acme', secret: 'x' },
      rotation: { rotationPeriod: 'soon', nextRotationTime: 5 },
      replication: { mode: 'weird', locations: ['us-central1', 'bad location!'] },
      payload: 'x',
    },
    inventoryScopeOf('tenant--acme--K'),
    [{ id: 'abc', state: 'SOMETHING', createTime: '2026-10-01T00:00:00Z', payload: { data: 'x' } }],
  );
  assert.deepEqual(Object.keys(row).sort(), [...SECRET_METADATA_FIELDS].sort());
  assert.deepEqual(row.labels, { 'axle-tenant': 'acme' });
  assert.equal(row.createdAt, null);
  assert.deepEqual(row.latestVersion, {
    id: null,
    state: null,
    createdAt: '2026-10-01T00:00:00.000Z',
  });
  assert.deepEqual(row.rotation, { nextRotationTime: null, rotationPeriod: null });
  assert.deepEqual(row.replication, { mode: 'unknown', locations: ['us-central1'] });
  for (const k of INVENTORY_LABEL_KEYS)
    assert.match(k, /^(?:axle-[a-z-]+|migrated-from|migration)$/);
  assert.deepEqual(
    [row.noEnabledVersion, row.referencedBy, row.referenceCount],
    [true, null, null],
    'no ENABLED version; references unknown without a cluster read',
  );
  assert.equal(inventoryScopeOf('admin--KEY'), null);
  assert.equal(inventoryScopeOf('legacy'), null);
});

test('no value access code path: the route module and the secrets routes never call a payload read', () => {
  const ACCESS =
    /accessSecret|AccessSecretVersion|versions\/[^\s'"`]*:access|:access\b|\.access\s*\(|payload\s*\?\.\s*data|payload\.data/;
  const mod = readFileSync(new URL('../src/secrets.js', import.meta.url), 'utf8');
  assert.ok(!ACCESS.test(mod), `secrets.js contains a value access: ${mod.match(ACCESS)?.[0]}`);
  const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  const block = app.slice(
    app.indexOf('// ---- secrets: allowlisted provision'),
    app.indexOf('// ---- releases:'),
  );
  assert.ok(block.length > 200, 'found the secrets route block');
  assert.ok(!ACCESS.test(block), 'the secrets routes contain a value access');
  // PULSE-SECRETS.1: the ExternalSecret read is the namespaced list, never a Secret, and no secret-store sync call.
  const k8s = readFileSync(new URL('../src/k8s.js', import.meta.url), 'utf8');
  const es = k8s.slice(k8s.indexOf('listExternalSecrets('), k8s.indexOf('listArgoApplications('));
  assert.match(
    es,
    /\/apis\/external-secrets\.io\/v1\/namespaces\/\$\{namespace\}\/externalsecrets\?/,
  );
  assert.ok(
    !/\/secrets\b|['"]POST['"]|['"]PATCH['"]/.test(es.replace('/externalsecrets', '')),
    'listExternalSecrets is a GET of ExternalSecrets only',
  );
  assert.ok(
    !/\/api\/v1\/namespaces\/[^'"`]*\/secrets/.test(mod),
    'secrets.js reads no Kubernetes Secret',
  );
  // The two metadata helpers in gcp.js stay metadata-only too.
  const gcp = readFileSync(new URL('../src/gcp.js', import.meta.url), 'utf8');
  for (const fn of ['listSecretVersionsMeta', 'listSecrets', 'secretMetaOf']) {
    const start = gcp.indexOf(fn);
    const body = gcp.slice(start, gcp.indexOf('\n  }\n', start) + 4);
    assert.ok(start > 0 && !ACCESS.test(body), `${fn} reads no payload`);
  }
});

test('gcp: version metadata and secret listing call versions.list / secrets.list only, and drop annotations', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    const body = String(url).includes('/versions?')
      ? {
          versions: [
            {
              name: 'projects/p/secrets/tenant--acme--K/versions/1',
              state: 'ENABLED',
              createTime: '2026-09-01T00:00:00Z',
            },
            {
              name: 'projects/p/secrets/tenant--acme--K/versions/2',
              state: 'ENABLED',
              createTime: '2026-10-01T00:00:00Z',
            },
          ],
        }
      : {
          secrets: [
            {
              name: 'projects/p/secrets/tenant--acme--K',
              createTime: '2026-09-01T00:00:00Z',
              labels: {},
              annotations: { a: 'b' },
              replication: { userManaged: { replicas: [{ location: 'us-east1' }] } },
              rotation: { rotationPeriod: '86400s' },
            },
          ],
        };
    return { ok: true, status: 200, json: async () => body };
  };
  const gcp = new GcpClient({ project: 'p', fetchImpl, tokenSource: async () => 'test-bearer' });
  const v = await gcp.listSecretVersionsMeta('tenant--acme--K');
  assert.deepEqual(
    v.map((x) => x.id),
    ['2', '1'],
    'newest first',
  );
  const list = await gcp.listSecrets({});
  assert.deepEqual(list, [
    {
      name: 'tenant--acme--K',
      createTime: '2026-09-01T00:00:00Z',
      labels: {},
      replication: { mode: 'user-managed', locations: ['us-east1'] },
      rotation: { nextRotationTime: null, rotationPeriod: '86400s' },
    },
  ]);
  assert.ok(urls.every((u) => !u.includes(':access')));
  assert.deepEqual(secretMetaOf({ name: 'x', replication: { automatic: {} } }).replication, {
    mode: 'automatic',
    locations: [],
  });
});

test('route: GET /api/secrets?view=metadata for an admin persona; unknown view is 400; the default view is unchanged', async () => {
  const { secrets } = build();
  const router = buildRouter({
    tenants: {},
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    secrets,
  });
  const run = (path) => {
    const url = new URL(`http://x${path}`);
    const m = router.match('GET', url.pathname);
    const handler = m.route.handlers.at(-1);
    return (async () => handler({ principal: admin, params: m.params, query: url.searchParams }))();
  };
  const out = await run('/api/secrets?view=metadata&prefix=platform--');
  assert.equal(out.count, 2);
  await assert.rejects(run('/api/secrets?view=values'), (e) => e.status === 400);
  await assert.rejects(run('/api/secrets?view=metadata&prefix=admin--'), (e) => e.status === 400);
  const legacy = await run('/api/secrets');
  assert.deepEqual(
    legacy.map((r) => r.name),
    ['platform--hub-agents--CONTROL_API_TOKEN_X'],
  );
});
