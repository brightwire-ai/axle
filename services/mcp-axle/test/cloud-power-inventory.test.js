// cloud_power_inventory follows cloud_cost_report: listed for a hub admin, a
// hub-bound hub agent, and a restricted assistant with assistant:cloud-power-read.
// Spoke agents and spoke/tenant tokens are refused before the route is called.
// The tool holds no cloud credential.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASSISTANT_RESTRICTED_SCOPES } from '../../control-api/src/scopes.js';
import { allowedToolNames, authorize, callTool, toolCatalog } from '../src/edge.js';

const hubAdmin = {
  subject: 'sub-1',
  email: 'admin@example.test',
  role: 'hub-admin',
  client: 'cursor',
  kind: 'human',
  binding: 'hub',
};
const hubAgent = { kind: 'hub-agent', persona: 'main', role: 'reliability', binding: 'hub' };
const narrowAgent = {
  kind: 'hub-agent',
  persona: 'narrow',
  role: 'support',
  binding: 'hub',
  scopes: [],
};
const spokeBoundAgent = {
  kind: 'hub-agent',
  persona: 'spoke-agent',
  role: 'reliability',
  binding: 'tenant:example',
  slug: 'example',
  subject: 'spoke-agent-1',
};
const assistant = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  client: 'axle-admin-test',
  subject: 'assistant:axle-admin-test',
  scopes: [...ASSISTANT_RESTRICTED_SCOPES],
};
const assistantWithout = {
  ...assistant,
  subject: 'assistant:narrow',
  scopes: ['assistant:policy-read'],
};
const spokeAgent = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:example',
  slug: 'example',
  subject: 'spoke-1',
};

const inventory = {
  schema: 'cloud-power-inventory.v1',
  provider: 'azure',
  installation: 'example',
  reason: null,
  runner: { installed: false, name: null },
  resources: [],
  unavailable: [],
};

function neverFetch() {
  return {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
}

test('cloud_power_inventory is listed for a hub admin, a hub-bound hub agent, and the assistant scope', () => {
  for (const session of [hubAdmin, hubAgent, assistant]) {
    const tool = toolCatalog(process.env, session).find(
      (item) => item.name === 'cloud_power_inventory',
    );
    assert.ok(tool, session.kind);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(tool.inputSchema.properties.provider.enum, ['gcp', 'azure']);
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'credential'), false);
    assert.match(tool.description, /no cloud credential/i);
    assert.match(tool.description, /not supported yet/i);
    assert.ok(allowedToolNames(process.env, session).includes('cloud_power_inventory'));
  }
  assert.equal(
    toolCatalog().some((item) => item.name === 'cloud_power_inventory'),
    false,
  );
  assert.equal(
    toolCatalog(process.env, spokeAgent).some((item) => item.name === 'cloud_power_inventory'),
    false,
  );
  assert.equal(
    toolCatalog(process.env, spokeBoundAgent).some((item) => item.name === 'cloud_power_inventory'),
    false,
  );
  assert.equal(allowedToolNames(process.env, spokeAgent).includes('cloud_power_inventory'), false);
  assert.equal(
    allowedToolNames(process.env, spokeBoundAgent).includes('cloud_power_inventory'),
    false,
  );
  assert.equal(allowedToolNames(process.env, narrowAgent).includes('cloud_power_inventory'), false);
  assert.equal(
    allowedToolNames(process.env, assistantWithout).includes('cloud_power_inventory'),
    false,
  );
  assert.ok(ASSISTANT_RESTRICTED_SCOPES.includes('assistant:cloud-power-read'));
});

test('cloud_power_inventory is refused for spoke agents and tenant tokens before the route is called', async () => {
  const never = neverFetch();
  const spokeAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: spokeAgent, controlToken: 'spoke-token' }),
  });
  await assert.rejects(
    () => callTool('cloud_power_inventory', {}, spokeAuth, never),
    (err) =>
      err.code === 'forbidden' &&
      /hub admin, a hub agent, or the hub admin assistant/.test(err.message),
  );
  const spokeBoundAuth = await authorize('mcp-token', {
    exchange: async () => ({ principal: spokeBoundAgent, controlToken: 'spoke-bound-token' }),
  });
  await assert.rejects(
    () => callTool('cloud_power_inventory', {}, spokeBoundAuth, never),
    (err) => err.code === 'forbidden',
  );
  const tenantRealm = await authorize('mcp-token', {
    exchange: async () => ({
      principal: {
        kind: 'human',
        role: 'spoke-admin',
        binding: 'tenant:example',
        subject: 'spoke-human',
        email: 'admin@example.test',
      },
      controlToken: 'tenant-token',
    }),
  });
  await assert.rejects(
    () => callTool('cloud_power_inventory', { provider: 'azure' }, tenantRealm, never),
    (err) => err.code === 'forbidden',
  );
});

test('cloud_power_inventory calls GET /api/fleet/cloud-power and returns the body unchanged', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200, text: async () => JSON.stringify(inventory) };
    },
  };
  const body = await callTool('cloud_power_inventory', {}, auth, deps);
  assert.deepEqual(body, inventory);
  const withProvider = await callTool('cloud_power_inventory', { provider: 'azure' }, auth, deps);
  assert.deepEqual(withProvider, inventory);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].body, undefined);
  assert.equal(new URL(seen[0].url).pathname, '/api/fleet/cloud-power');
  assert.equal(new URL(seen[0].url).search, '');
  assert.equal(new URL(seen[1].url).searchParams.get('provider'), 'azure');
  assert.equal(seen[0].headers.authorization, 'Bearer api-token');
  assert.deepEqual(Object.keys(seen[0].headers).sort(), ['accept', 'authorization']);

  const never = neverFetch();
  await assert.rejects(
    () => callTool('cloud_power_inventory', { credential: 'secret' }, auth, never),
    (err) => err.code === 'invalid_params' && /credential/.test(err.message),
  );
  await assert.rejects(
    () => callTool('cloud_power_inventory', { provider: 'aws' }, auth, never),
    (err) => err.code === 'invalid_params' && /provider/.test(err.message),
  );

  const agentAuth = { principal: hubAgent, controlToken: 'agent-token' };
  const agentBody = await callTool('cloud_power_inventory', {}, agentAuth, deps);
  assert.deepEqual(agentBody, inventory);
  assert.equal(seen[2].headers.authorization, 'Bearer agent-token');

  const assistantAuth = { principal: assistant, controlToken: 'sa-token' };
  await callTool('cloud_power_inventory', {}, assistantAuth, deps);
  assert.equal(seen[3].headers.authorization, 'Bearer sa-token');

  await assert.rejects(
    () =>
      callTool(
        'cloud_power_inventory',
        {},
        { principal: assistantWithout, controlToken: 'no' },
        never,
      ),
    (err) => err.code === 'forbidden' && /cannot call cloud_power_inventory/.test(err.message),
  );
});
