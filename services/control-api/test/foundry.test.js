// Foundry reads (docs/design/foundry-control.md, phase 1): catalogue, availability,
// deployments, and quota. GET only, managed identity, no key material, distinct states.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { ConfigError, loadConfig } from '../src/config.js';
import {
  classifyEntry,
  Foundry,
  indexUsages,
  normModel,
  parseModelItem,
  residencyOfSku,
} from '../src/foundry.js';
import { foundryReadsEnabled } from '../src/foundry-config.js';
import { HttpError } from '../src/http.js';
import { scopesForHumanRole, scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const SUB = '99999999-9999-9999-9999-999999999999';
const CONFIG = {
  enabled: true,
  prepareEnabled: true,
  subscriptionId: SUB,
  resourceGroup: 'rg-example-platform',
  account: 'ai-example',
  location: 'eastus2',
  project: 'axle',
  cacheSeconds: 0,
  prepareTtlSeconds: 3600,
  prepareMax: 500,
};
const HOST = 'https://management.azure.com';

function sku(name, usageName, lifecycleStatus, capabilities) {
  return { name, usageName, lifecycleStatus, capabilities };
}

function modelItem(fields) {
  return {
    kind: fields.format || 'OpenAI',
    primaryKey: 'should-not-leak',
    model: {
      format: fields.format || 'OpenAI',
      name: fields.name,
      version: fields.version,
      publisher: fields.publisher || 'OpenAI',
      lifecycleStatus: fields.lifecycle || 'GenerallyAvailable',
      capabilities: fields.capabilities,
      skus: fields.skus,
    },
  };
}

const MODELS = [
  modelItem({
    name: 'gpt-6-sol',
    version: '2026-09-22',
    skus: [
      sku('DataZoneStandard', 'OpenAI.DataZoneStandard.gpt-6-sol', 'GenerallyAvailable', {
        chatCompletion: 'true',
        area: 'US',
      }),
    ],
  }),
  modelItem({
    name: 'gpt-4.1',
    version: '2025-04-14',
    skus: [sku('Standard', 'OpenAI.Standard.gpt4.1', 'GenerallyAvailable')],
  }),
  modelItem({
    name: 'preview-model',
    version: '1',
    lifecycle: 'Preview',
    skus: [sku('DataZoneStandard', 'OpenAI.DataZoneStandard.preview-model', 'Preview')],
  }),
  modelItem({
    name: 'limited-model',
    version: '1',
    skus: [
      sku('GlobalStandard', 'OpenAI.GlobalStandard.limited-model', 'GenerallyAvailable', {
        limitedAccess: 'true',
      }),
    ],
  }),
  modelItem({
    name: 'no-quota',
    version: '1',
    skus: [sku('Standard', 'OpenAI.Standard.no-quota', 'GenerallyAvailable')],
  }),
];

const ONLY_CENTRAL = modelItem({
  name: 'only-central',
  version: '1',
  skus: [sku('DataZoneStandard', 'OpenAI.DataZoneStandard.only-central', 'GenerallyAvailable')],
});

const USAGES = [
  {
    name: { value: 'OpenAI.DataZoneStandard.gpt-6-sol' },
    limit: 300,
    currentValue: 100,
    unit: 'Count',
  },
  { name: { value: 'OpenAI.Standard.gpt4.1' }, limit: 0, currentValue: 0, unit: 'Count' },
  {
    name: { value: 'OpenAI.DataZoneStandard.preview-model' },
    limit: 0,
    currentValue: 0,
    unit: 'Count',
  },
  {
    name: { value: 'OpenAI.GlobalStandard.limited-model' },
    limit: 50,
    currentValue: 0,
    unit: 'Count',
  },
];

const DEPLOYMENTS = [
  {
    name: 'gpt-6-sol',
    properties: {
      provisioningState: 'Succeeded',
      model: { format: 'OpenAI', name: 'gpt-6-sol', version: '2026-09-22' },
      sku: { name: 'DataZoneStandard', capacity: 100 },
      versionUpgradeOption: 'NoAutoUpgrade',
      raiPolicyName: 'Microsoft.Default',
      primaryKey: 'should-not-leak',
    },
  },
];

const REQUESTS = [
  {
    name: 'req-1',
    properties: {
      provisioningState: 'InProgress',
      message: 'Bearer super-secret-token pending',
      requestSubmitTime: '2026-12-01T00:00:00Z',
      value: [{ limit: 300, name: { value: 'OpenAI.DataZoneStandard.gpt-6-sol' } }],
    },
  },
];

function pathname(url) {
  return new URL(url).pathname;
}

function azure(overrides = {}) {
  const calls = [];
  const pages = { models: 0 };
  const fetchImpl = async (url, init) => {
    calls.push({
      url,
      method: init?.method || 'GET',
      authorization: init?.headers?.authorization,
    });
    const path = pathname(url);
    if (overrides[path]) return overrides[path](url);
    if (path.endsWith('/models')) {
      pages.models += 1;
      const location = path.includes('/locations/centralus/') ? 'centralus' : 'eastus2';
      const value = location === 'centralus' ? [ONLY_CENTRAL] : MODELS;
      if (overrides.nextLink && pages.models === 1 && location === 'eastus2') {
        return json({ value: value.slice(0, 1), nextLink: overrides.nextLink });
      }
      if (overrides.nextLink && pages.models === 2) return json({ value: value.slice(1) });
      return json({ value });
    }
    if (path.endsWith('/usages')) return json({ value: USAGES });
    if (path.endsWith('/deployments')) return json({ value: DEPLOYMENTS });
    if (path.endsWith('/quotaRequests')) return json({ value: REQUESTS });
    return json({ value: [] });
  };
  return { fetchImpl, calls };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function client(extra = {}) {
  const audit = extra.audit || new FakeAudit();
  const transport = extra.transport || azure(extra.azure);
  const foundry = new Foundry({
    config: extra.config || CONFIG,
    audit,
    hubSlug: 'hub',
    tokenSource: extra.tokenSource || (async () => 'test-token'),
    fetchImpl: transport.fetchImpl,
    now: extra.now || (() => Date.parse('2026-12-02T00:00:00Z')),
  });
  return { foundry, audit, calls: transport.calls };
}

const main = {
  kind: 'hub-agent',
  persona: 'main',
  role: 'admin',
  scopes: ['foundry:read'],
};

test('norm and residency match the install quota preflight', () => {
  assert.equal(normModel('gpt-4.1'), normModel('gpt4.1'));
  assert.equal(normModel('text-embedding-3-large'), 'textembedding3large');
  assert.equal(residencyOfSku('DataZoneStandard'), 'data-zone');
  assert.equal(residencyOfSku('GlobalStandard'), 'global');
  assert.equal(residencyOfSku('Standard'), 'regional');
  assert.equal(residencyOfSku('ProvisionedManaged'), 'regional');
});

test('classify: available, insufficient quota, preview, restricted, and unknown quota', () => {
  const index = indexUsages(USAGES);
  const row = (name) =>
    classifyEntry(parseModelItem(MODELS.find((item) => item.model.name === name)), {
      quotaIndex: index,
      deployed: name === 'gpt-6-sol',
    });
  const sol = row('gpt-6-sol');
  assert.equal(sol.id, 'OpenAI/gpt-6-sol/2026-09-22');
  assert.equal(sol.publisher, 'OpenAI');
  assert.equal(sol.state, 'available');
  assert.equal(sol.deployed, true);
  assert.equal(sol.pricing, null);
  assert.equal(sol.pricingStatus, 'not-exposed');
  assert.equal(sol.dataGovernance.residency, 'data-zone');
  assert.deepEqual(sol.dataGovernance.areas, ['US']);
  assert.equal(sol.quota.remaining, 200);
  assert.equal(row('gpt-4.1').state, 'insufficient-quota');
  assert.equal(row('gpt-4.1').dataGovernance.residency, 'regional');
  const preview = row('preview-model');
  assert.equal(preview.state, 'restricted-access');
  assert.equal(preview.preview, true);
  const limited = row('limited-model');
  assert.equal(limited.state, 'restricted-access');
  assert.equal(limited.dataGovernance.residency, 'global');
  assert.equal(limited.quota.remaining, 50);
  assert.equal(row('no-quota').state, 'quota-unknown');
  const leaked = JSON.stringify(sol);
  assert.equal(leaked.includes('should-not-leak'), false);
});

test('a preview with remaining quota stays available and preview', () => {
  const entry = parseModelItem(
    modelItem({
      name: 'preview-open',
      version: '2',
      lifecycle: 'Preview',
      skus: [sku('DataZoneStandard', 'OpenAI.DataZoneStandard.preview-open', 'Preview')],
    }),
  );
  const row = classifyEntry(entry, {
    quotaIndex: indexUsages([
      { name: { value: 'OpenAI.DataZoneStandard.preview-open' }, limit: 10, currentValue: 1 },
    ]),
  });
  assert.equal(row.state, 'available');
  assert.equal(row.preview, true);
});

test('catalogue read joins quota and deployments and audits without the token', async () => {
  const { foundry, audit, calls } = client();
  const body = await foundry.models(new URLSearchParams(), main);
  assert.equal(body.schema, 'foundry-catalogue.v1');
  assert.equal(body.state, 'ok');
  assert.equal(body.target.project, 'axle');
  assert.equal(body.target.location, 'eastus2');
  assert.equal(body.count, 5);
  const byName = Object.fromEntries(body.models.map((row) => [row.name, row.state]));
  assert.deepEqual(byName, {
    'gpt-6-sol': 'available',
    'gpt-4.1': 'insufficient-quota',
    'preview-model': 'restricted-access',
    'limited-model': 'restricted-access',
    'no-quota': 'quota-unknown',
  });
  assert.equal(JSON.stringify(body).includes('should-not-leak'), false);
  assert.equal(JSON.stringify(body).includes('test-token'), false);
  assert.ok(calls.every((call) => call.method === 'GET'));
  assert.ok(calls.every((call) => call.authorization === 'Bearer test-token'));
  assert.equal(audit.events[0].event, 'foundry.read');
  assert.equal(audit.events[0].actor, 'hub-agent:main');
  assert.equal(audit.events[0].subject, 'models');
  assert.equal(JSON.stringify(audit.events).includes('test-token'), false);
});

test('a missing model id is catalogue-unavailable', async () => {
  const { foundry } = client();
  const body = await foundry.models(new URLSearchParams('model=not-a-model'), main);
  assert.equal(body.state, 'catalogue-unavailable');
  assert.equal(body.count, 0);
});

test('azure 403 on the catalogue is unauthorized and drops the error body', async () => {
  const transport = azure();
  const original = transport.fetchImpl;
  transport.fetchImpl = async (url, init) => {
    if (pathname(url).endsWith('/models')) {
      transport.calls.push({ url, method: 'GET', authorization: init.headers.authorization });
      return json({ error: { message: 'Bearer leaked-token' } }, 403);
    }
    return original(url, init);
  };
  const { foundry } = client({ transport });
  const body = await foundry.models(new URLSearchParams(), main);
  assert.equal(body.state, 'unauthorized');
  assert.equal(body.azureStatus, 403);
  assert.equal(body.models.length, 0);
  assert.equal(JSON.stringify(body).includes('leaked-token'), false);
});

test('a 404 catalogue is unsupported-region', async () => {
  const transport = azure();
  const original = transport.fetchImpl;
  transport.fetchImpl = async (url, init) => {
    if (pathname(url).endsWith('/models')) {
      transport.calls.push({ url, method: 'GET' });
      return json({}, 404);
    }
    return original(url, init);
  };
  const { foundry } = client({ transport });
  const body = await foundry.models(new URLSearchParams(), main);
  assert.equal(body.state, 'unsupported-region');
});

test('availability distinguishes the configured region from another region', async () => {
  const { foundry } = client();
  const home = await foundry.availability(new URLSearchParams('model=gpt-6-sol'), main);
  assert.equal(home.state, 'available');
  assert.deepEqual(home.checkedLocations, ['eastus2']);
  const elsewhere = await foundry.availability(
    new URLSearchParams('model=only-central&locations=centralus'),
    main,
  );
  assert.equal(elsewhere.state, 'unsupported-region');
  assert.deepEqual(elsewhere.checkedLocations, ['eastus2', 'centralus']);
  const missing = await foundry.availability(new URLSearchParams('model=missing-model'), main);
  assert.equal(missing.state, 'catalogue-unavailable');
});

test('deployments omit keys', async () => {
  const { foundry } = client();
  const body = await foundry.deployments(new URLSearchParams(), main);
  assert.equal(body.state, 'ok');
  assert.equal(body.count, 1);
  assert.equal(body.deployments[0].name, 'gpt-6-sol');
  assert.equal(body.deployments[0].sku.capacity, 100);
  assert.equal(body.deployments[0].sku.residency, 'data-zone');
  assert.equal(JSON.stringify(body).includes('should-not-leak'), false);
  assert.equal(JSON.stringify(body).includes('primaryKey'), false);
});

test('quota lists usage and pending requests, and a denied request list is not empty', async () => {
  const { foundry } = client();
  const body = await foundry.quota(new URLSearchParams(), main);
  assert.equal(body.state, 'ok');
  const sol = body.usages.find((row) => row.name === 'OpenAI.DataZoneStandard.gpt-6-sol');
  assert.equal(sol.remaining, 200);
  assert.equal(body.requests.state, 'ok');
  assert.equal(body.requests.items[0].id, 'req-1');
  assert.equal(body.requests.items[0].provisioningState, 'InProgress');
  assert.equal(body.requests.items[0].message.includes('super-secret-token'), false);
  assert.match(body.requests.items[0].message, /\[redacted\]/);

  const denied = azure();
  const original = denied.fetchImpl;
  denied.fetchImpl = async (url, init) => {
    if (pathname(url).endsWith('/quotaRequests')) {
      denied.calls.push({ url, method: 'GET' });
      return json({ error: { message: 'nope' } }, 403);
    }
    return original(url, init);
  };
  const second = client({ transport: denied });
  const hidden = await second.foundry.quota(new URLSearchParams(), main);
  assert.equal(hidden.state, 'ok');
  assert.equal(hidden.requests.state, 'unauthorized');
  assert.equal(hidden.requests.count, 0);
  assert.match(hidden.requests.hint, /not an empty request list/);
  assert.ok(hidden.usages.length > 0);
});

test('nextLink must stay on the management host and the configured subscription', async () => {
  const evil = `${HOST}/subscriptions/11111111-1111-1111-1111-111111111111/providers/Microsoft.CognitiveServices/locations/eastus2/models?api-version=2024-10-01`;
  const { foundry, calls } = client({
    azure: { nextLink: `https://evil.example/subscriptions/${SUB}/x` },
  });
  await assert.rejects(() => foundry.models(new URLSearchParams(), main), /management host/);
  assert.equal(
    calls.some((call) => call.url.includes('evil.example')),
    false,
  );
  const other = client({ azure: { nextLink: evil } });
  await assert.rejects(
    () => other.foundry.models(new URLSearchParams(), main),
    /configured subscription/,
  );
  const page = `${HOST}/subscriptions/${SUB}/providers/Microsoft.CognitiveServices/locations/eastus2/models?api-version=2024-10-01&skip=1`;
  const { foundry: paged, calls: pagedCalls } = client({ azure: { nextLink: page } });
  const body = await paged.models(new URLSearchParams(), main);
  assert.equal(body.count, 5);
  assert.ok(pagedCalls.some((call) => call.url.includes('skip=1')));
});

test('reads are cached and a token failure does not echo the assertion', async () => {
  let now = 1_000;
  const { foundry, calls } = client({
    config: { ...CONFIG, cacheSeconds: 60 },
    now: () => now,
  });
  await foundry.models(new URLSearchParams(), main);
  const first = calls.length;
  await foundry.models(new URLSearchParams(), main);
  assert.equal(calls.length, first);
  now += 60_001;
  await foundry.models(new URLSearchParams(), main);
  assert.ok(calls.length > first);
  const failing = client({
    tokenSource: async () => {
      throw new Error('client_assertion secret-value');
    },
  });
  await assert.rejects(
    () => failing.foundry.models(new URLSearchParams(), main),
    (err) => err.status === 503 && !/secret-value/.test(err.message),
  );
});

test('the client source has no write method', () => {
  const src = readFileSync(new URL('../src/foundry.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /method:\s*['"](?:POST|PUT|PATCH|DELETE)['"]/);
  assert.equal(Foundry.prototype.submit, undefined);
  assert.equal(Foundry.prototype.createDeployment, undefined);
});

const baseEnv = {
  HUB_TOKEN: 'x'.repeat(40),
  DB_HOST: '10.0.0.1',
  DB_PASSWORD: 'pw',
  AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
};

const azureEnv = {
  ...baseEnv,
  AXLE_CLOUD_PROVIDER: 'azure',
  AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000000',
  AZURE_CLIENT_ID: '11111111-1111-1111-1111-111111111111',
  AZURE_FEDERATED_TOKEN_FILE: '/var/run/token',
  AXLE_KEYVAULT_PREFIX: 'ax1',
  AZURE_SUBSCRIPTION_ID: SUB,
  FOUNDRY_RESOURCE_GROUP: 'rg-example-platform',
  FOUNDRY_ACCOUNT: 'ai-example',
  FOUNDRY_LOCATION: 'eastus2',
  FOUNDRY_PROJECT: 'axle',
};

test('config enables foundry only when azure and the account are complete', () => {
  assert.equal(loadConfig(baseEnv).foundry.enabled, false);
  assert.throws(
    () => loadConfig({ ...baseEnv, FOUNDRY_ACCOUNT: 'ai-example' }),
    (err) => err instanceof ConfigError && /AXLE_CLOUD_PROVIDER/.test(err.message),
  );
  assert.throws(
    () => loadConfig({ ...azureEnv, FOUNDRY_LOCATION: '' }),
    (err) => err instanceof ConfigError && /required together/.test(err.message),
  );
  assert.throws(
    () => loadConfig({ ...azureEnv, FOUNDRY_LOCATION: 'East US' }),
    (err) => err instanceof ConfigError && /FOUNDRY_LOCATION/.test(err.message),
  );
  const cfg = loadConfig(azureEnv);
  assert.equal(cfg.foundry.enabled, true);
  assert.equal(cfg.foundry.prepareEnabled, false);
  assert.equal(cfg.foundry.location, 'eastus2');
  assert.equal(cfg.foundry.subscriptionId, SUB);
  assert.equal(Object.hasOwn(cfg.foundry, 'apiKey'), false);
  assert.equal(
    loadConfig({ ...azureEnv, FOUNDRY_PREPARE_ENABLED: 'true' }).foundry.prepareEnabled,
    true,
  );
  assert.equal(foundryReadsEnabled(baseEnv), false);
  assert.equal(foundryReadsEnabled(azureEnv), cfg.foundry.enabled);
  assert.equal(foundryReadsEnabled({ ...azureEnv, FOUNDRY_LOCATION: '' }), false);
});

test('routes: 503 unconfigured, 403 without foundry:read, 405 on POST, reads for hub ops', async () => {
  const { foundry } = client();
  const tokens = {
    hub: 'H'.repeat(48),
    modelops: 'modelops-token',
    admin: 'admin-token',
    support: 'support-token',
    legacy: 'legacy-token',
    tenant: 'tenant-token',
    human: 'human-token',
    spoke: 'spoke-token',
  };
  const principals = {
    [tokens.hub]: { kind: 'hub' },
    [tokens.modelops]: {
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.admin]: {
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [tokens.support]: {
      kind: 'hub-agent',
      persona: 'sonya',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [tokens.legacy]: {
      kind: 'hub-agent',
      persona: 'old',
      role: 'admin',
      scopes: ['llmproxy:read'],
    },
    [tokens.tenant]: { kind: 'tenant', slug: 'canary' },
    [tokens.human]: {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'casey@example.test',
      client: 'cursor',
      scopes: scopesForHumanRole('hub-admin'),
    },
    [tokens.spoke]: {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:canary',
      slug: 'canary',
      email: 'it@example.test',
      scopes: ['secrets:write-value'],
    },
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        foundry,
      }),
      authenticator: {
        authenticate(req) {
          const header = req.headers.authorization || '';
          const token = header.startsWith('Bearer ') ? header.slice(7) : '';
          const principal = principals[token];
          if (!principal) throw new HttpError(401, 'authentication required');
          return principal;
        },
      },
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (token, path, method = 'GET') =>
    fetch(`${base}${path}`, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  try {
    assert.equal((await call('', '/api/foundry/models')).status, 401);
    for (const path of [
      '/api/foundry/models',
      '/api/foundry/availability?model=gpt-6-sol',
      '/api/foundry/deployments',
      '/api/foundry/quota',
    ]) {
      assert.equal((await call(tokens.hub, path)).status, 200, `hub ${path}`);
      assert.equal((await call(tokens.modelops, path)).status, 200, `modelops ${path}`);
      assert.equal((await call(tokens.admin, path)).status, 200, `admin ${path}`);
      assert.equal((await call(tokens.human, path)).status, 200, `hub-admin ${path}`);
      assert.equal((await call(tokens.support, path)).status, 403, `support ${path}`);
      assert.equal((await call(tokens.legacy, path)).status, 403, `legacy ${path}`);
      assert.equal((await call(tokens.tenant, path)).status, 403, `tenant ${path}`);
      assert.equal((await call(tokens.spoke, path)).status, 403, `spoke ${path}`);
    }
    assert.equal((await call(tokens.admin, '/api/foundry/models', 'POST')).status, 405);
    assert.equal((await call(tokens.admin, '/api/foundry/availability')).status, 400);
    assert.equal((await call(tokens.admin, '/api/foundry/quota', 'POST')).status, 405);
    assert.equal((await call(tokens.admin, '/api/foundry/deployments', 'POST')).status, 405);
    const off = createServer(
      createHandler({
        router: buildRouter({
          tenants: {},
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: {},
          breakglass: {},
        }),
        authenticator: {
          authenticate(req) {
            if (!req.headers.authorization) throw new HttpError(401, 'authentication required');
            return { kind: 'hub' };
          },
        },
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => off.listen(0, '127.0.0.1', resolve));
    const offBase = `http://127.0.0.1:${off.address().port}`;
    try {
      assert.equal((await fetch(`${offBase}/api/foundry/models`)).status, 401);
      const unconfigured = await fetch(`${offBase}/api/foundry/models`, {
        headers: { authorization: 'Bearer ignored' },
      });
      assert.equal(unconfigured.status, 503);
    } finally {
      off.close();
    }
  } finally {
    server.close();
  }
});

const PREPARE = {
  catalogueId: 'OpenAI/gpt-6-sol/2026-09-22',
  region: 'eastus2',
  deploymentType: 'DataZoneStandard',
  capacity: 10,
  idempotencyKey: 'prep-1',
};

const modelops = {
  kind: 'hub-agent',
  persona: 'miguel',
  role: 'modelops',
  scopes: scopesForRole('modelops'),
};

test('prepare stores an inspectable record and the Azure client only GETs', async () => {
  const { foundry, audit, calls } = client();
  const body = await foundry.prepare(PREPARE, main);
  assert.equal(body.schema, 'foundry-request.v1');
  assert.equal(body.state, 'prepared');
  assert.equal(body.submitted, false);
  assert.equal(body.catalogueId, PREPARE.catalogueId);
  assert.equal(body.region, 'eastus2');
  assert.equal(body.deploymentType, 'DataZoneStandard');
  assert.equal(body.capacity, 10);
  assert.equal(body.idempotencyKey, 'prep-1');
  assert.ok(body.id);
  assert.equal(body.catalogue.state, 'available');
  assert.equal(JSON.stringify(body).includes('test-token'), false);
  assert.equal(JSON.stringify(body).includes('should-not-leak'), false);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.method === 'GET'));
  const prepared = audit.events.find((event) => event.event === 'foundry.prepare');
  assert.ok(prepared);
  assert.equal(prepared.actor, 'hub-agent:main');
  assert.equal(JSON.stringify(audit.events).includes('test-token'), false);
});

test('the same idempotency key returns the same prepare record', async () => {
  const { foundry, calls } = client();
  const first = await foundry.prepare(PREPARE, main);
  const second = await foundry.prepare({ ...PREPARE }, main);
  assert.equal(second.id, first.id);
  assert.deepEqual(second, first);
  const writes = calls.filter((call) => call.method !== 'GET');
  assert.deepEqual(writes, []);
});

test('prepare refuses an unknown catalogue id', async () => {
  const { foundry, calls } = client();
  await assert.rejects(
    () => foundry.prepare({ ...PREPARE, catalogueId: 'OpenAI/not-a-model/1' }, main),
    (err) => err instanceof HttpError && err.status === 400 && /catalogue/.test(err.message),
  );
  assert.ok(calls.every((call) => call.method === 'GET'));
});

test('prepare refuses a deployment type that is not on the catalogue entry', async () => {
  const { foundry } = client();
  await assert.rejects(
    () => foundry.prepare({ ...PREPARE, deploymentType: 'GlobalStandard' }, main),
    (err) => err instanceof HttpError && err.status === 400,
  );
});

test('modelops may prepare; a hub token may prepare', async () => {
  const { foundry } = client();
  const byModelops = await foundry.prepare(
    { ...PREPARE, idempotencyKey: 'prep-modelops' },
    modelops,
  );
  assert.equal(byModelops.state, 'prepared');
  const byHub = await foundry.prepare({ ...PREPARE, idempotencyKey: 'prep-hub' }, { kind: 'hub' });
  assert.equal(byHub.state, 'prepared');
});

test('an unauthorized prepare is 403 and audited as foundry.write.denied', async () => {
  const { foundry, audit, calls } = client();
  const support = {
    kind: 'hub-agent',
    persona: 'sonya',
    role: 'support',
    scopes: scopesForRole('support'),
  };
  await assert.rejects(
    () => foundry.prepare(PREPARE, support),
    (err) => err instanceof HttpError && err.status === 403,
  );
  assert.equal(calls.length, 0);
  const denied = audit.events.find((event) => event.event === 'foundry.write.denied');
  assert.ok(denied);
  assert.equal(denied.actor, 'hub-agent:sonya');
  assert.equal(denied.data?.operation, 'prepare');
});

test('prepare routes: hub ops and modelops succeed; others 403; unconfigured 503', async () => {
  const { foundry, audit, calls } = client();
  const tokens = {
    hub: 'H'.repeat(48),
    modelops: 'modelops-token',
    admin: 'admin-token',
    support: 'support-token',
    tenant: 'tenant-token',
    human: 'human-token',
    spoke: 'spoke-token',
  };
  const principals = {
    [tokens.hub]: { kind: 'hub' },
    [tokens.modelops]: {
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.admin]: {
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [tokens.support]: {
      kind: 'hub-agent',
      persona: 'sonya',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [tokens.tenant]: { kind: 'tenant', slug: 'canary' },
    [tokens.human]: {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'hub-ops-admin@example.test',
      client: 'cursor',
      scopes: scopesForHumanRole('hub-admin'),
    },
    [tokens.spoke]: {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:canary',
      slug: 'canary',
      email: 'it@example.test',
      scopes: ['secrets:write-value'],
    },
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit,
        breakglass: {},
        foundry,
      }),
      authenticator: {
        authenticate(req) {
          const header = req.headers.authorization || '';
          const token = header.startsWith('Bearer ') ? header.slice(7) : '';
          const principal = principals[token];
          if (!principal) throw new HttpError(401, 'authentication required');
          return principal;
        },
      },
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (token, payload) =>
    fetch(`${base}/api/foundry/requests/prepare`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  try {
    const adminRes = await post(tokens.admin, PREPARE);
    assert.equal(adminRes.status, 200);
    const adminBody = await adminRes.json();
    assert.equal(adminBody.state, 'prepared');
    assert.equal(adminBody.submitted, false);
    const replay = await post(tokens.admin, PREPARE);
    assert.equal(replay.status, 200);
    const replayBody = await replay.json();
    assert.equal(replayBody.id, adminBody.id);

    const modelopsRes = await post(tokens.modelops, {
      ...PREPARE,
      idempotencyKey: 'prep-route-mo',
    });
    assert.equal(modelopsRes.status, 200);
    const hubRes = await post(tokens.hub, { ...PREPARE, idempotencyKey: 'prep-route-hub' });
    assert.equal(hubRes.status, 200);

    for (const token of [tokens.support, tokens.tenant, tokens.human, tokens.spoke]) {
      const denied = await post(token, { ...PREPARE, idempotencyKey: `deny-${token}` });
      assert.equal(denied.status, 403, token);
    }
    const deniedEvents = audit.events.filter((event) => event.event === 'foundry.write.denied');
    assert.ok(deniedEvents.length >= 4);
    assert.ok(calls.every((call) => call.method === 'GET'));

    const unknown = await post(tokens.admin, {
      ...PREPARE,
      catalogueId: 'OpenAI/missing/1',
      idempotencyKey: 'prep-missing',
    });
    assert.equal(unknown.status, 400);

    const offFoundry = new Foundry({ config: { enabled: false }, audit: new FakeAudit() });
    const off = createServer(
      createHandler({
        router: buildRouter({
          tenants: {},
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: {},
          breakglass: {},
          foundry: offFoundry,
        }),
        authenticator: {
          authenticate(req) {
            if (!req.headers.authorization) throw new HttpError(401, 'authentication required');
            return { kind: 'hub' };
          },
        },
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => off.listen(0, '127.0.0.1', resolve));
    const offBase = `http://127.0.0.1:${off.address().port}`;
    try {
      const unconfigured = await fetch(`${offBase}/api/foundry/requests/prepare`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer ignored',
          'content-type': 'application/json',
        },
        body: JSON.stringify(PREPARE),
      });
      assert.equal(unconfigured.status, 503);
    } finally {
      off.close();
    }
  } finally {
    server.close();
  }
});

test('the same idempotency key is scoped to the authenticated caller', async () => {
  const { foundry } = client();
  const first = await foundry.prepare(PREPARE, main);
  const other = await foundry.prepare(PREPARE, modelops);
  assert.notEqual(other.id, first.id);
  assert.equal(other.actor, 'hub-agent:miguel');
  const replay = await foundry.prepare(PREPARE, main);
  assert.equal(replay.id, first.id);
});

test('prepare store evicts expired records and does not stay full', async () => {
  let now = Date.parse('2026-12-02T00:00:00Z');
  const { foundry } = client({
    config: { ...CONFIG, prepareTtlSeconds: 60, prepareMax: 2 },
    now: () => now,
  });
  const first = await foundry.prepare({ ...PREPARE, idempotencyKey: 'ttl-1' }, main);
  await foundry.prepare({ ...PREPARE, idempotencyKey: 'ttl-2' }, main);
  const third = await foundry.prepare({ ...PREPARE, idempotencyKey: 'ttl-3' }, main);
  assert.equal(third.state, 'prepared');
  now += 60_001;
  const again = await foundry.prepare({ ...PREPARE, idempotencyKey: 'ttl-1' }, main);
  assert.notEqual(again.id, first.id);
});

test('repeated foundry.write.denied rows from the same principal are coalesced', async () => {
  let now = Date.parse('2026-12-02T00:00:00Z');
  const { foundry, audit } = client({ now: () => now });
  const support = {
    kind: 'hub-agent',
    persona: 'sonya',
    role: 'support',
    scopes: scopesForRole('support'),
  };
  await assert.rejects(
    () => foundry.prepare(PREPARE, support),
    (err) => err instanceof HttpError && err.status === 403,
  );
  await assert.rejects(
    () => foundry.prepare(PREPARE, support),
    (err) => err instanceof HttpError && err.status === 403,
  );
  assert.equal(audit.events.filter((event) => event.event === 'foundry.write.denied').length, 1);
  now += 60_001;
  await assert.rejects(
    () => foundry.prepare(PREPARE, support),
    (err) => err instanceof HttpError && err.status === 403,
  );
  assert.equal(audit.events.filter((event) => event.event === 'foundry.write.denied').length, 2);
});

test('prepare stays off until FOUNDRY_PREPARE_ENABLED is true', async () => {
  const { foundry } = client({ config: { ...CONFIG, prepareEnabled: false } });
  const catalogue = await foundry.models(new URLSearchParams(), main);
  assert.equal(catalogue.state, 'ok');
  await assert.rejects(
    () => foundry.prepare(PREPARE, main),
    (err) =>
      err instanceof HttpError && err.status === 503 && /FOUNDRY_PREPARE_ENABLED/.test(err.message),
  );
});
