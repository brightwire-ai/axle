// Hub Ops exposure for the Foundry reads (docs/design/foundry-control.md).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FOUNDRY_NOT_CONFIGURED } from '../../control-api/src/foundry-config.js';
import { scopesForHumanRole, scopesForRole } from '../../control-api/src/scopes.js';
import { allowedToolNames, callTool, capabilities, toolCatalog } from '../src/edge.js';
import { createEdgeServer } from '../src/server.js';

const TOOLS = ['foundry_models', 'foundry_availability', 'foundry_deployments', 'foundry_quota'];

const UNCONFIGURED = {};
const CONFIGURED = {
  AXLE_CLOUD_PROVIDER: 'azure',
  AZURE_SUBSCRIPTION_ID: '99999999-9999-9999-9999-999999999999',
  FOUNDRY_RESOURCE_GROUP: 'rg-example-platform',
  FOUNDRY_ACCOUNT: 'ai-example',
  FOUNDRY_LOCATION: 'eastus2',
  FOUNDRY_PROJECT: 'example',
};

const hubAdmin = {
  subject: 'sub-1',
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
};

test('foundry reads are offered to hub ops, modelops, and a hub admin, and withheld otherwise', () => {
  const catalog = toolCatalog(CONFIGURED).map((tool) => tool.name);
  for (const name of TOOLS) assert.ok(catalog.includes(name), name);
  const models = toolCatalog(CONFIGURED).find((tool) => tool.name === 'foundry_models');
  assert.match(models.description, /Read-only/);
  assert.match(models.description, /No credentials/);
  const caps = capabilities(CONFIGURED, hubAdmin);
  for (const name of TOOLS) {
    assert.ok(caps.reads.includes(name), name);
    assert.equal(
      caps.withheld.some((tool) => tool.name === name),
      false,
      name,
    );
  }

  const admin = { kind: 'hub-agent', role: 'admin', persona: 'main' };
  const modelops = { kind: 'hub-agent', role: 'modelops', persona: 'miguel' };
  const support = { kind: 'hub-agent', role: 'support', persona: 'sonya' };
  const spoke = { kind: 'tenant', slug: 'canary' };
  const legacy = { kind: 'hub-agent', role: 'admin', persona: 'old', scopes: ['llmproxy:read'] };

  for (const name of TOOLS) {
    assert.ok(allowedToolNames(CONFIGURED, admin).includes(name), `admin ${name}`);
    assert.ok(allowedToolNames(CONFIGURED, modelops).includes(name), `modelops ${name}`);
    assert.ok(allowedToolNames(CONFIGURED, hubAdmin).includes(name), `hub-admin ${name}`);
    assert.equal(allowedToolNames(CONFIGURED, support).includes(name), false, `support ${name}`);
    assert.equal(allowedToolNames(CONFIGURED, spoke).includes(name), false, `spoke ${name}`);
    assert.equal(allowedToolNames(CONFIGURED, legacy).includes(name), false, `legacy ${name}`);
  }
  assert.ok(scopesForRole('admin').includes('foundry:read'));
  assert.ok(scopesForRole('modelops').includes('foundry:read'));
  assert.ok(scopesForHumanRole('hub-admin').includes('foundry:read'));
  assert.equal(scopesForRole('support').includes('foundry:read'), false);
});

test('foundry_models forwards the query string and does not accept a non-string', async () => {
  const seen = [];
  const body = await callTool(
    'foundry_models',
    { query: { model: 'gpt-6-sol' } },
    { controlToken: 'api-token' },
    {
      env: CONFIGURED,
      controlApiBase: 'http://control.internal',
      fetchImpl: async (url, init) => {
        seen.push({ url, authorization: init.headers.authorization });
        return new Response(JSON.stringify({ state: 'ok', models: [] }), { status: 200 });
      },
    },
  );
  assert.equal(body.state, 'ok');
  assert.equal(seen[0].url, 'http://control.internal/api/foundry/models?model=gpt-6-sol');
  assert.equal(seen[0].authorization, 'Bearer api-token');
  await assert.rejects(
    () =>
      callTool(
        'foundry_models',
        { query: { model: { bad: true } } },
        { controlToken: 'api-token' },
        {
          env: CONFIGURED,
          controlApiBase: 'http://control.internal',
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        },
      ),
    /must be a string/,
  );
});

test('an unconfigured hub omits foundry tools and says why', async () => {
  const names = toolCatalog(UNCONFIGURED).map((tool) => tool.name);
  for (const name of TOOLS) assert.equal(names.includes(name), false, name);
  const caps = capabilities(UNCONFIGURED);
  for (const name of TOOLS) {
    assert.equal(caps.reads.includes(name), false, name);
    const withheld = caps.withheld.find((tool) => tool.name === name);
    assert.equal(withheld?.gap, FOUNDRY_NOT_CONFIGURED, name);
  }
  let fetched = 0;
  await assert.rejects(
    () =>
      callTool(
        'foundry_quota',
        {},
        { controlToken: 'api-token' },
        {
          env: UNCONFIGURED,
          controlApiBase: 'http://control.internal',
          fetchImpl: async () => {
            fetched += 1;
            throw new Error('must not be called');
          },
        },
      ),
    (err) => err.code === 'dependency_unavailable' && err.message === FOUNDRY_NOT_CONFIGURED,
  );
  assert.equal(fetched, 0);

  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    env: UNCONFIGURED,
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
    fetchImpl: async () => {
      fetched += 1;
      throw new Error('must not be called');
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const listed = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const listedNames = (await listed.json()).result.tools.map((tool) => tool.name);
    for (const name of TOOLS) assert.equal(listedNames.includes(name), false, name);
    const called = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer mcp-token' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'foundry_models', arguments: {} },
      }),
    });
    const body = await called.json();
    assert.equal(body.error.code, -32003);
    assert.equal(body.error.message, FOUNDRY_NOT_CONFIGURED);
    assert.equal(fetched, 0);
  } finally {
    server.close();
  }
});

test('a partial Foundry setting does not advertise the tools', () => {
  const env = { FOUNDRY_ACCOUNT: 'ai-example' };
  const names = toolCatalog(env).map((tool) => tool.name);
  for (const name of TOOLS) assert.equal(names.includes(name), false, name);
  const gap = capabilities(env).withheld.find((tool) => tool.name === 'foundry_models')?.gap;
  assert.match(gap, /AXLE_CLOUD_PROVIDER=azure/);
});
