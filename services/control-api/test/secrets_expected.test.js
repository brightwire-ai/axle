// Hub Pulse Secrets page, residual items (card PULSE-SECRETS.1): migration labels and filter, "expected but missing"
// names from open requests and ExternalSecrets, referencing ExternalSecrets per row, and the degraded answer when the
// cluster cannot be read. Names and metadata only: ExternalSecrets carry remoteRef keys (names), never values.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  expectedSecretName,
  externalSecretRefsOf,
  INVENTORY_LABEL_KEYS,
  parseInventoryQuery,
  parseProvisionPolicy,
  REFERENCES_MAX,
  REQUEST_SECRET_FIELDS,
  requestSecretRefs,
  SECRET_METADATA_FIELDS,
  Secrets,
} from '../src/secrets.js';
import { FakeAudit, FakeGcp, FakeKube } from './fakes.js';

const human = {
  kind: 'human',
  binding: 'hub',
  slug: null,
  role: 'hub-admin',
  email: 'op@example.test',
  client: 'pulse',
  scopes: ['secrets:read-meta'],
};

/** In-memory request store: the Requests.list shape ({ kind, status, limit }). */
function fakeRequests(rows) {
  const calls = [];
  return {
    calls,
    async list({ kind, status } = {}) {
      calls.push({ kind, status });
      return rows.filter((r) => (!kind || r.kind === kind) && (!status || r.status === status));
    },
  };
}

function es(name, keys, { extract = [] } = {}) {
  return {
    apiVersion: 'external-secrets.io/v1',
    kind: 'ExternalSecret',
    metadata: { name, annotations: { note: 'fixture-annotation-text' } },
    spec: {
      secretStoreRef: { kind: 'SecretStore', name: 'gsm' },
      data: keys.map((k, i) => ({ secretKey: `K${i}`, remoteRef: { key: k } })),
      dataFrom: extract.map((k) => ({ extract: { key: k } })),
    },
    status: { conditions: [{ type: 'Ready', status: 'False', message: 'fixture-status-text' }] },
  };
}

function build({
  requests = [],
  externalSecrets = {},
  kube = true,
  namespaces = ['spoke-acme', 'hub', 'platform'],
} = {}) {
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  const k = kube ? new FakeKube() : null;
  if (k) k.externalSecrets = externalSecrets;
  const secrets = new Secrets({
    gcp,
    audit,
    policy: parseProvisionPolicy(JSON.stringify({ platformNames: ['platform--hub-agents--*'] })),
    hubSlug: 'hub',
  });
  secrets.requests = fakeRequests(requests);
  secrets.kube = k;
  secrets.namespaceSource = namespaces
    ? async () => namespaces.map((namespace) => ({ namespace }))
    : null;
  // Stored "values" are plain fixture words: they exist only so the tests can prove they never come back.
  gcp.secrets['tenant--acme--API_KEY'] = {
    labels: { 'axle-tenant': 'acme', migration: 'legacy-mig', 'migrated-from': 'legacy-project' },
    versions: ['fixture-value-acme'],
  };
  gcp.secrets['tenant--acme--WEBHOOK_TOKEN'] = {
    labels: { 'axle-kind': 'placeholder' },
    versions: [],
  };
  gcp.secrets['tenant--acme--OLD_TOKEN'] = {
    labels: {},
    versions: ['fixture-value-old'],
    versionStates: ['DISABLED'],
  };
  gcp.secrets['platform--hub-agents--PULSE_TOKEN'] = {
    labels: { 'migrated-from': 'legacy-project' },
    versions: ['fixture-value-pulse'],
  };
  return { audit, gcp, kube: k, secrets };
}

function assertNoValue(obj, gcp) {
  const text = JSON.stringify(obj);
  for (const v of Object.values(gcp.secrets).flatMap((s) => s.versions))
    assert.ok(!text.includes(v), 'a stored value leaked');
  for (const marker of [
    'fixture-annotation-text',
    'fixture-status-text',
    'secretKey',
    'secretStoreRef',
  ])
    assert.ok(!text.includes(marker), `${marker} passed through`);
}

test('label allowlist: migration and migrated-from are shown as-is (length-capped); unknown labels are dropped', async () => {
  assert.ok(
    INVENTORY_LABEL_KEYS.includes('migration') && INVENTORY_LABEL_KEYS.includes('migrated-from'),
  );
  const { gcp, secrets } = build();
  gcp.secrets['tenant--acme--LONG'] = {
    labels: {
      migration: 'x'.repeat(64),
      'owner-note': 'free text',
      'migrated-from': 'legacy-project',
    },
    versions: [],
  };
  const out = await secrets.inventory({}, human);
  const row = (n) => out.items.find((r) => r.name === n);
  assert.deepEqual(row('tenant--acme--API_KEY').labels, {
    'axle-tenant': 'acme',
    'migrated-from': 'legacy-project',
    migration: 'legacy-mig',
  });
  assert.deepEqual(
    row('tenant--acme--LONG').labels,
    { 'migrated-from': 'legacy-project' },
    'over-long value and unknown key dropped',
  );
});

test('migration filter: matches either migration label; parsed and validated like the other filters', async () => {
  const { secrets } = build();
  const names = async (f) => (await secrets.inventory(f, human)).items.map((r) => r.name);
  assert.deepEqual(await names({ migration: 'legacy-mig' }), ['tenant--acme--API_KEY']);
  assert.deepEqual(await names({ migration: 'legacy-project' }), [
    'platform--hub-agents--PULSE_TOKEN',
    'tenant--acme--API_KEY',
  ]);
  assert.deepEqual(await names({ migration: 'legacy-project', prefix: 'platform--' }), [
    'platform--hub-agents--PULSE_TOKEN',
  ]);
  assert.deepEqual(await names({ migration: 'nothing-here' }), []);
  const q = (s) => parseInventoryQuery(new URLSearchParams(s));
  assert.deepEqual(q('migration=legacy-mig'), {
    prefix: '',
    tenant: '',
    q: '',
    migration: 'legacy-mig',
  });
  for (const bad of [
    'migration=Legacy',
    'migration=a%20b',
    `migration=${'a'.repeat(64)}`,
    'migration=a.b',
  ])
    assert.throws(
      () => q(bad),
      (e) => e.status === 400,
      bad,
    );
});

test('expected names: only secret-name fields, validated; integration requests name no secret', () => {
  assert.deepEqual(REQUEST_SECRET_FIELDS, { 'secret-rotate': ['name'] });
  for (const ok of [
    'tenant--acme--API_KEY',
    'platform--hub-agents--PULSE_TOKEN',
    'int--serpapi--acme--SERPAPI_API_KEY',
  ])
    assert.equal(expectedSecretName(ok), ok);
  for (const bad of [
    'admin--PROVIDER_KEY',
    'tenant--acme--lower',
    'legacy',
    '',
    'tenant--acme--A B',
    42,
    null,
    `tenant--acme--${'A'.repeat(260)}`,
  ])
    assert.equal(expectedSecretName(bad), null, String(bad));
  const refs = requestSecretRefs([
    {
      id: 'req-1',
      kind: 'secret-rotate',
      status: 'open',
      payload: { name: 'tenant--acme--MISSING_KEY' },
    },
    {
      id: 'req-2',
      kind: 'secret-rotate',
      status: 'needs-human',
      payload: { name: 'admin--PROVIDER_KEY' },
    },
    {
      id: 'req-3',
      kind: 'integration',
      status: 'open',
      payload: {
        server: 'serpapi',
        persona: 'diego',
        tools: ['serpapi/*'],
        name: 'tenant--acme--NOT_A_SECRET_FIELD',
      },
    },
    {
      id: 'req 4!',
      kind: 'secret-rotate',
      status: 'open',
      payload: { name: 'tenant--acme--BAD_ID' },
    },
    {
      id: 'req-5',
      kind: 'secret-rotate',
      status: 'applied',
      payload: { name: 'tenant--acme--DONE_KEY' },
    },
  ]);
  assert.deepEqual(refs, [{ name: 'tenant--acme--MISSING_KEY', source: 'request', ref: 'req-1' }]);
});

test('ExternalSecret refs: remoteRef and extract keys only, validated; object names validated', () => {
  const refs = externalSecretRefsOf('spoke-acme', [
    es(
      'gateway-secrets',
      ['tenant--acme--API_KEY', 'tenant--acme--lowercase-key', 'admin--PROVIDER_KEY'],
      { extract: ['tenant--acme--BUNDLE'] },
    ),
    es('Bad_Name', ['tenant--acme--API_KEY']),
    { metadata: { name: 'empty' } },
    null,
  ]);
  assert.deepEqual(refs, [
    { key: 'tenant--acme--API_KEY', namespace: 'spoke-acme', name: 'gateway-secrets' },
    { key: 'tenant--acme--BUNDLE', namespace: 'spoke-acme', name: 'gateway-secrets' },
  ]);
});

test('missing: absent names from open requests and ExternalSecrets, and expected names with no enabled version', async () => {
  const { gcp, kube, secrets } = build({
    requests: [
      {
        id: 'req-1',
        kind: 'secret-rotate',
        status: 'open',
        payload: { name: 'tenant--acme--ROTATE_GONE' },
      },
      {
        id: 'req-2',
        kind: 'secret-rotate',
        status: 'approved',
        payload: { name: 'tenant--acme--OLD_TOKEN' },
      },
    ],
    externalSecrets: {
      'spoke-acme': [
        es('gateway-secrets', [
          'tenant--acme--API_KEY',
          'tenant--acme--WEBHOOK_TOKEN',
          'tenant--acme--NEVER_MADE',
        ]),
      ],
      platform: [
        es('pulse-secrets', [
          'platform--hub-agents--PULSE_TOKEN',
          'platform--hub-agents--PULSE_EXTRA',
        ]),
      ],
    },
  });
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
  assert.deepEqual(out.unavailable, {});
  assert.deepEqual(out.missing, [
    {
      name: 'platform--hub-agents--PULSE_EXTRA',
      source: 'externalsecret',
      ref: 'platform/pulse-secrets',
      reason: 'absent',
    },
    {
      name: 'tenant--acme--NEVER_MADE',
      source: 'externalsecret',
      ref: 'spoke-acme/gateway-secrets',
      reason: 'absent',
    },
    {
      name: 'tenant--acme--OLD_TOKEN',
      source: 'request',
      ref: 'req-2',
      reason: 'no-enabled-version',
    },
    { name: 'tenant--acme--ROTATE_GONE', source: 'request', ref: 'req-1', reason: 'absent' },
    {
      name: 'tenant--acme--WEBHOOK_TOKEN',
      source: 'externalsecret',
      ref: 'spoke-acme/gateway-secrets',
      reason: 'no-enabled-version',
    },
  ]);
  const row = (n) => out.items.find((r) => r.name === n);
  assert.equal(row('tenant--acme--OLD_TOKEN').noEnabledVersion, true);
  assert.equal(row('tenant--acme--WEBHOOK_TOKEN').noEnabledVersion, true);
  assert.equal(row('tenant--acme--API_KEY').noEnabledVersion, false);
  for (const r of out.items)
    assert.deepEqual(Object.keys(r).sort(), [...SECRET_METADATA_FIELDS].sort());
  assert.deepEqual(
    kube.externalSecretCalls.sort(),
    ['hub', 'platform', 'spoke-acme'],
    'allowlisted namespaces only',
  );
  assertNoValue(out, gcp);
});

test('missing follows the filters; with a migration filter only flagged rows can match', async () => {
  const { secrets } = build({
    requests: [
      {
        id: 'req-1',
        kind: 'secret-rotate',
        status: 'open',
        payload: { name: 'tenant--acme--ROTATE_GONE' },
      },
    ],
    externalSecrets: { platform: [es('pulse-secrets', ['platform--hub-agents--PULSE_EXTRA'])] },
  });
  assert.deepEqual(
    (await secrets.inventory({ prefix: 'platform--' }, human)).missing.map((m) => m.name),
    ['platform--hub-agents--PULSE_EXTRA'],
  );
  assert.deepEqual(
    (await secrets.inventory({ tenant: 'acme', q: 'rotate' }, human)).missing.map((m) => m.name),
    ['tenant--acme--ROTATE_GONE'],
  );
  assert.deepEqual((await secrets.inventory({ migration: 'legacy-project' }, human)).missing, []);
});

test('references: ExternalSecrets per row, sorted, deduped and bounded', async () => {
  const many = Array.from({ length: REFERENCES_MAX + 5 }, (_, i) =>
    es(`consumer-${String(i).padStart(2, '0')}`, ['tenant--acme--API_KEY']),
  );
  const { secrets } = build({
    externalSecrets: {
      'spoke-acme': [...many, es('consumer-00', ['tenant--acme--API_KEY'])],
      hub: [es('pulse-secrets', ['platform--hub-agents--PULSE_TOKEN'])],
    },
  });
  const out = await secrets.inventory({}, human);
  const row = (n) => out.items.find((r) => r.name === n);
  const api = row('tenant--acme--API_KEY');
  assert.equal(api.referencedBy.length, REFERENCES_MAX);
  assert.equal(api.referenceCount, REFERENCES_MAX + 5);
  assert.deepEqual(api.referencedBy[0], {
    kind: 'ExternalSecret',
    namespace: 'spoke-acme',
    name: 'consumer-00',
  });
  assert.deepEqual(row('platform--hub-agents--PULSE_TOKEN').referencedBy, [
    { kind: 'ExternalSecret', namespace: 'hub', name: 'pulse-secrets' },
  ]);
  assert.deepEqual(row('tenant--acme--OLD_TOKEN').referencedBy, []);
  assert.equal(row('tenant--acme--OLD_TOKEN').referenceCount, 0);
});

test('degradation: a cluster role without externalsecrets list -> unavailable.externalSecrets, references null, requests still used', async () => {
  const { kube, secrets } = build({
    requests: [
      {
        id: 'req-1',
        kind: 'secret-rotate',
        status: 'open',
        payload: { name: 'tenant--acme--ROTATE_GONE' },
      },
    ],
  });
  kube.failExternalSecretsWith = Object.assign(new Error('forbidden'), { status: 403 });
  const out = await secrets.inventory({}, human);
  assert.match(
    out.unavailable.externalSecrets,
    /cluster role does not allow listing ExternalSecrets/,
  );
  assert.ok(
    !/apis\/|kubernetes /.test(out.unavailable.externalSecrets),
    'no API path or upstream message',
  );
  for (const r of out.items)
    assert.deepEqual([r.referencedBy, r.referenceCount], [null, null], r.name);
  assert.deepEqual(
    out.missing.map((m) => m.source),
    ['request'],
  );
});

test('degradation: one namespace failing -> partial references with a notice; no Kubernetes client or namespace list -> unavailable', async () => {
  const partial = build({
    externalSecrets: { 'spoke-acme': [es('gateway-secrets', ['tenant--acme--API_KEY'])] },
  });
  partial.kube.failExternalSecretsWith = {
    platform: Object.assign(new Error('boom'), { status: 500 }),
  };
  const p = await partial.secrets.inventory({}, human);
  assert.match(p.unavailable.externalSecrets, /1 of 3 namespaces/);
  assert.equal(p.items.find((r) => r.name === 'tenant--acme--API_KEY').referenceCount, 1);

  const noKube = await build({ kube: false }).secrets.inventory({}, human);
  assert.match(noKube.unavailable.externalSecrets, /no Kubernetes client/);
  const noNs = await build({ namespaces: null }).secrets.inventory({}, human);
  assert.match(noNs.unavailable.externalSecrets, /namespace allowlist/);

  const broken = build();
  broken.secrets.requests = {
    list: async () => {
      throw new Error('db down');
    },
  };
  const b = await broken.secrets.inventory({}, human);
  assert.match(b.unavailable.requests, /could not be read/);
  assert.ok(!b.unavailable.requests.includes('db down'));
  const unwired = build();
  unwired.secrets.requests = null;
  assert.match((await unwired.secrets.inventory({}, human)).unavailable.requests, /not connected/);
});

test('audit: counts only for missing and unavailable, never names', async () => {
  const { audit, kube, secrets } = build({
    requests: [
      {
        id: 'req-1',
        kind: 'secret-rotate',
        status: 'open',
        payload: { name: 'tenant--acme--ROTATE_GONE' },
      },
    ],
  });
  kube.failExternalSecretsWith = Object.assign(new Error('forbidden'), { status: 403 });
  await secrets.inventory({ migration: 'legacy-mig' }, human);
  const ev = audit.events.at(-1);
  assert.deepEqual(ev.data.filter, {
    prefix: null,
    tenant: null,
    q: null,
    migration: 'legacy-mig',
  });
  assert.equal(ev.data.missing, 0);
  assert.deepEqual(ev.data.unavailable, ['externalSecrets']);
  assert.ok(!JSON.stringify(ev).includes('ROTATE_GONE') && !JSON.stringify(ev).includes('API_KEY'));
});
