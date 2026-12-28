// Cloud power inventory route (issue #2238 part b): Azure adapter through
// GET /api/fleet/cloud-power, spoke agents/admins and tenant tokens refused,
// an unsupported resource returned with its reason, an unmarked resource left
// out, unset Azure settings fail closed, and another provider answering
// "not supported yet".

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { AzurePowerInventory } from '../src/cloud/azure-power.js';
import { GcpPowerInventory, RUNNER_NOT_INSTALLED } from '../src/cloud/gcp-power.js';
import {
  CLOUD_POWER_NOT_SUPPORTED,
  CloudPowerInventory,
  createCloudPowerFromEnv,
} from '../src/cloudpower.js';
import { HttpError } from '../src/http.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const HOST = 'https://management.azure.com';
const SUB_ID = '00000000-0000-0000-0000-000000000001';
const INSTALLATION = 'example';
const TAG = 'axle-installation';
const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-cloud-power');

function json(status, body) {
  return { ok: status < 400, status, json: async () => body };
}

function resource(type, name, tags = { [TAG]: INSTALLATION }) {
  return {
    id: `/subscriptions/${SUB_ID}/resourceGroups/example-rg/providers/${type}/${name}`,
    name,
    type,
    tags,
  };
}

function azureInventory(fetchImpl, extra = {}) {
  const azure = new AzurePowerInventory({
    subscriptionId: SUB_ID,
    installation: INSTALLATION,
    tokenSource: async () => 'azure-mgmt-token',
    fetchImpl,
    runnerWorkflowId: extra.runnerWorkflowId || '',
  });
  return new CloudPowerInventory({
    provider: 'azure',
    azure,
    runnerWorkflowId: extra.runnerWorkflowId || '',
    runnerWorkflowName: extra.runnerWorkflowName || '',
    installation: INSTALLATION,
  });
}

async function withRoute(fn, { cloudPower, authenticator, audit = new FakeAudit() }) {
  const router = buildRouter({
    tenants: {
      list: async () => [{ slug: 'hub' }],
      get: async () => null,
      mustExist: async (slug) => ({ slug }),
    },
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    hubSlug: 'hub',
    cloudPower,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (token, path) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({ get, audit });
  } finally {
    server.close();
  }
}

function realAuthenticator(rows) {
  return createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (hash) => rows[hash] || null,
    oidc: new OidcVerifier({
      config: oidcConfig(),
      fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
    }),
  });
}

test('route: azure fixtures keep an unsupported resource, drop an unmarked one, and audit the read', async () => {
  assert.equal(HUMAN_ROUTES['GET /api/fleet/cloud-power'], undefined, 'not an operator route');
  const calls = [];
  const cluster = resource('Microsoft.ContainerService/managedClusters', 'example-cluster');
  const nat = resource('Microsoft.Network/natGateways', 'example-nat');
  const foreign = resource('Microsoft.Network/natGateways', 'other-nat', { [TAG]: 'someone-else' });
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).includes('/resources?')) return json(200, { value: [foreign, nat, cluster] });
    if (String(url).includes('managedClusters')) {
      return json(200, { properties: { powerState: { code: 'Stopped' } } });
    }
    return json(500, {});
  };
  const reliability = mintHubAgentToken('reliability');
  const narrow = mintHubAgentToken('narrow');
  const powerOnly = mintHubAgentToken('power-only');
  const spokeAgent = mintHubAgentToken('spoke-agent');
  const tenant = mintTenantToken('example');
  const rows = {
    [reliability.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reliability',
      role: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [narrow.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'narrow',
      role: 'support',
      scopes: [],
    },
    [powerOnly.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'power-only',
      role: 'support',
      scopes: ['cloud-power:read'],
    },
    [spokeAgent.hash]: {
      id: 'e',
      slug: 'example',
      kind: 'hub-agent',
      persona: 'spoke-agent',
      role: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [tenant.hash]: { id: 'd', slug: 'example', kind: 'tenant' },
  };
  const audit = new FakeAudit();
  await withRoute(
    async ({ get }) => {
      const res = await get(reliability.token, '/api/fleet/cloud-power');
      assert.equal(res.status, 200);
      assert.equal(res.body.schema, 'cloud-power-inventory.v1');
      assert.equal(res.body.provider, 'azure');
      assert.equal(res.body.reason, null);
      assert.equal(res.body.runner.installed, true);
      assert.equal(res.body.runner.name, 'example-runner');
      assert.deepEqual(
        res.body.resources.map((row) => row.name),
        ['example-cluster', 'example-nat'],
      );
      const listed = Object.fromEntries(res.body.resources.map((row) => [row.name, row]));
      assert.equal(listed['example-nat'].supported, false);
      assert.equal(listed['example-nat'].reason, 'no stop operation');
      assert.equal(listed['example-cluster'].state, 'Stopped');
      assert.equal(listed['example-cluster'].pause, 'stop');
      assert.equal(
        res.body.resources.some((row) => row.name === 'other-nat'),
        false,
      );
      for (const call of calls) {
        assert.equal(call.method, 'GET');
        assert.ok(call.url.startsWith(`${HOST}/subscriptions/${SUB_ID}/`));
      }

      assert.equal((await get(HUB, '/api/fleet/cloud-power')).status, 200);
      assert.equal((await get(powerOnly.token, '/api/fleet/cloud-power')).status, 200);
      const human = mint(hubKey, claims({ groups: ['/hub-admins'] }));
      assert.equal((await get(human, '/api/fleet/cloud-power')).status, 200);

      const spoke = await get(tenant.token, '/api/fleet/cloud-power');
      assert.equal(spoke.status, 403);
      assert.match(spoke.body.error, /spoke and tenant tokens/);
      const spokeBound = await get(spokeAgent.token, '/api/fleet/cloud-power');
      assert.equal(spokeBound.status, 403);
      assert.match(spokeBound.body.error, /spoke and tenant tokens/);
      assert.equal((await get(narrow.token, '/api/fleet/cloud-power')).status, 403);

      const gcp = await get(HUB, '/api/fleet/cloud-power?provider=gcp');
      assert.equal(gcp.status, 200);
      assert.equal(gcp.body.reason, CLOUD_POWER_NOT_SUPPORTED);
      assert.deepEqual(gcp.body.resources, []);
      assert.equal((await get(HUB, '/api/fleet/cloud-power?provider=aws')).status, 400);

      const event = audit.events.find((row) => row.event === 'cloud-power.read');
      assert.ok(event);
      assert.equal(event.subject, 'fleet/cloud-power');
      assert.equal(event.data.provider, 'azure');
      assert.equal(event.data.resources, 2);
      assert.equal(event.data.runnerInstalled, true);
      assert.equal(event.actor, 'hub-agent:reliability');
    },
    {
      audit,
      cloudPower: azureInventory(fetchImpl, {
        runnerWorkflowId: 'example-runner',
        runnerWorkflowName: 'example-runner',
      }),
      authenticator: realAuthenticator(rows),
    },
  );
});

test('route: gcp fixtures return labelled resources, Autopilot unsupported, Cloud SQL and workstation supported runner not installed, and cross-provider refused', async () => {
  const calls = [];
  const project = 'example-project';
  const gkeHost = 'https://container.googleapis.com';
  const sqlHost = 'https://sqladmin.googleapis.com';
  const computeHost = 'https://compute.googleapis.com';
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET' });
    if (u.startsWith(`${gkeHost}/`)) {
      return json(200, {
        clusters: [
          {
            name: 'example-cluster',
            location: 'us-central1',
            status: 'RUNNING',
            autopilot: { enabled: true },
            resourceLabels: { [TAG]: INSTALLATION },
          },
          {
            name: 'unlabelled-cluster',
            location: 'us-central1',
            status: 'RUNNING',
            autopilot: { enabled: true },
          },
        ],
      });
    }
    if (u.startsWith(`${sqlHost}/`)) {
      return json(200, {
        items: [
          {
            name: 'example-pg',
            state: 'RUNNABLE',
            settings: { userLabels: { [TAG]: INSTALLATION } },
          },
          {
            name: 'foreign-pg',
            state: 'RUNNABLE',
            settings: { userLabels: { [TAG]: 'someone-else' } },
          },
        ],
      });
    }
    if (u.startsWith(`${computeHost}/`)) {
      return json(200, {
        items: {
          'zones/us-central1-a': {
            instances: [
              {
                name: 'example-workstation',
                status: 'RUNNING',
                labels: { [TAG]: INSTALLATION },
              },
            ],
          },
        },
      });
    }
    return json(500, {});
  };
  const gcp = new GcpPowerInventory({
    projectId: project,
    installation: INSTALLATION,
    tokenSource: async () => 'gcp-metadata-token',
    fetchImpl,
  });
  const cloudPower = new CloudPowerInventory({
    provider: 'gcp',
    gcp,
    installation: INSTALLATION,
  });
  const tenant = mintTenantToken('example');
  const audit = new FakeAudit();
  await withRoute(
    async ({ get }) => {
      const res = await get(HUB, '/api/fleet/cloud-power');
      assert.equal(res.status, 200);
      assert.equal(res.body.schema, 'cloud-power-inventory.v1');
      assert.equal(res.body.provider, 'gcp');
      assert.equal(res.body.installation, INSTALLATION);
      assert.equal(res.body.reason, null);
      assert.equal(res.body.runner.installed, false);
      assert.equal(res.body.runner.name, null);
      assert.deepEqual(res.body.unavailable, []);
      assert.deepEqual(
        res.body.resources.map((row) => row.name),
        ['example-workstation', 'example-cluster', 'example-pg'],
      );
      const byName = Object.fromEntries(res.body.resources.map((row) => [row.name, row]));
      assert.equal(byName['example-cluster'].supported, false);
      assert.match(byName['example-cluster'].reason, /no cluster stop/i);
      assert.equal(byName['example-pg'].supported, true);
      assert.equal(byName['example-pg'].reason, RUNNER_NOT_INSTALLED);
      assert.equal(byName['example-workstation'].supported, true);
      assert.equal(byName['example-workstation'].reason, RUNNER_NOT_INSTALLED);
      for (const call of calls) {
        assert.equal(call.method, 'GET');
      }

      const spoke = await get(tenant.token, '/api/fleet/cloud-power');
      assert.equal(spoke.status, 403);

      const asked = await get(HUB, '/api/fleet/cloud-power?provider=azure');
      assert.equal(asked.status, 200);
      assert.equal(asked.body.reason, CLOUD_POWER_NOT_SUPPORTED);
      assert.deepEqual(asked.body.resources, []);

      const event = audit.events.find((row) => row.event === 'cloud-power.read');
      assert.ok(event);
      assert.equal(event.data.provider, 'gcp');
      assert.equal(event.data.resources, 3);
      assert.equal(event.data.runnerInstalled, false);
    },
    {
      audit,
      cloudPower,
      authenticator: realAuthenticator({
        [tenant.hash]: { id: 'd', slug: 'example', kind: 'tenant' },
      }),
    },
  );
});

test('route: unset GCP inventory env vars fail closed without calling a cloud API, and azure query answers not supported yet', async () => {
  let called = 0;
  const cloudPower = createCloudPowerFromEnv({
    env: { AXLE_CLOUD_PROVIDER: 'gcp' },
    fetchImpl: async () => {
      called += 1;
      throw new Error('must not be called');
    },
  });
  await withRoute(
    async ({ get }) => {
      const res = await get(HUB, '/api/fleet/cloud-power');
      assert.equal(res.status, 200);
      assert.equal(res.body.provider, 'gcp');
      assert.equal(res.body.reason, null);
      assert.equal(res.body.runner.installed, false);
      assert.deepEqual(res.body.resources, []);
      assert.ok(res.body.unavailable.length > 0);
      assert.match(res.body.unavailable[0].reason, /not configured/);
      const asked = await get(HUB, '/api/fleet/cloud-power?provider=azure');
      assert.equal(asked.body.reason, CLOUD_POWER_NOT_SUPPORTED);
      assert.equal(called, 0);
    },
    {
      cloudPower,
      authenticator: realAuthenticator({}),
    },
  );
});

test('route: unset Azure inventory env vars fail closed without calling a cloud API', async () => {
  let called = 0;
  const cloudPower = createCloudPowerFromEnv({
    env: { AXLE_CLOUD_PROVIDER: 'azure' },
    fetchImpl: async () => {
      called += 1;
      throw new Error('must not be called');
    },
  });
  await withRoute(
    async ({ get }) => {
      const res = await get(HUB, '/api/fleet/cloud-power');
      assert.equal(res.status, 200);
      assert.equal(res.body.provider, 'azure');
      assert.equal(res.body.reason, null);
      assert.equal(res.body.runner.installed, false);
      assert.deepEqual(res.body.resources, []);
      assert.ok(res.body.unavailable.length > 0);
      assert.match(res.body.unavailable[0].reason, /not configured/);
      assert.equal(called, 0);
    },
    {
      cloudPower,
      authenticator: realAuthenticator({}),
    },
  );
});

test('route: the restricted assistant needs assistant:cloud-power-read; a spoke human is refused', async () => {
  const tokens = {
    assistant: 'assistant-with-scope',
    bare: 'assistant-without-scope',
    poller: 'assistant-poller',
    spokeHuman: 'spoke-human',
  };
  const principals = {
    [tokens.assistant]: {
      kind: 'assistant',
      tier: 'restricted',
      role: 'hub-admin-assistant',
      binding: 'hub',
      client: 'axle-admin-test',
      scopes: ['assistant:cloud-power-read'],
    },
    [tokens.bare]: {
      kind: 'assistant',
      tier: 'restricted',
      role: 'hub-admin-assistant',
      binding: 'hub',
      client: 'axle-admin-test',
      scopes: ['fleet:read'],
    },
    [tokens.poller]: {
      kind: 'assistant',
      tier: 'poller',
      role: 'hub-admin-assistant',
      binding: 'hub',
      client: 'axle-poller',
      scopes: ['mentions:read'],
    },
    [tokens.spokeHuman]: {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant:example',
      email: 'admin@example.test',
      scopes: ['secrets:write-value'],
    },
  };
  await withRoute(
    async ({ get }) => {
      const ok = await get(tokens.assistant, '/api/fleet/cloud-power');
      assert.equal(ok.status, 200);
      assert.equal(ok.body.provider, 'azure');
      assert.equal((await get(tokens.bare, '/api/fleet/cloud-power')).status, 403);
      assert.match(
        (await get(tokens.bare, '/api/fleet/cloud-power')).body.error,
        /assistant:cloud-power-read/,
      );
      assert.equal((await get(tokens.poller, '/api/fleet/cloud-power')).status, 403);
      const spoke = await get(tokens.spokeHuman, '/api/fleet/cloud-power');
      assert.equal(spoke.status, 403);
      assert.match(spoke.body.error, /not accepted|tenant-bound/);
    },
    {
      cloudPower: new CloudPowerInventory({ provider: 'azure' }),
      authenticator: {
        authenticate: async (req) => {
          const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
          const principal = principals[token];
          if (!principal) throw new HttpError(401, 'invalid token');
          return principal;
        },
      },
    },
  );
});

test('the opt-in power reader role is read actions only', () => {
  const tf = readFileSync(
    new URL('../../../terraform/azure/modules/identities/main.tf', import.meta.url),
    'utf8',
  );
  const start = tf.indexOf('resource "azurerm_role_definition" "control_api_power_reader"');
  const end = tf.indexOf('resource "azurerm_role_assignment" "control_api_power_reader"');
  assert.ok(start > 0 && end > start);
  const block = tf.slice(start, end);
  const actions = [...block.matchAll(/"(Microsoft\.[^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(actions, [
    'Microsoft.Resources/subscriptions/resources/read',
    'Microsoft.ContainerService/managedClusters/read',
    'Microsoft.DBforPostgreSQL/flexibleServers/read',
    'Microsoft.DBforMySQL/flexibleServers/read',
  ]);
  const variables = readFileSync(
    new URL('../../../terraform/azure/modules/identities/variables.tf', import.meta.url),
    'utf8',
  );
  assert.match(variables, /variable "control_api_power_reader_enabled"[\s\S]*?default\s+=\s+false/);
});
