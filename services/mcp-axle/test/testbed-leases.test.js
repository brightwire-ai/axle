// Testbed verification lease MCP tools & conflict propagation tests (#2529).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectAllowed } from '../src/allowed-tools.js';
import { callTool, toolCatalog } from '../src/edge.js';
import { createObserverTokenVerifier } from '../src/exchange.js';
import { createEdgeServer } from '../src/server.js';

const OBSERVER_TOKEN = `axo_${'b'.repeat(43)}`;

const TESTBED_ENV = {
  HUB_DEPLOYMENT_TIER: 'testbed',
  MCP_AXLE_OBSERVER_TOKENS_ENABLED: 'true',
  MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
  MCP_AXLE_OBSERVER_TESTBED_LEASE: 'true',
  MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
  MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
  MCP_AXLE_WORKFLOWS_ENABLED: 'true',
};

const LEASE_TOOL_NAMES = ['testbed_lease_status', 'testbed_lease_acquire', 'testbed_lease_release'];

function observerPrincipal(scopes) {
  return {
    kind: 'observer',
    role: 'hub-observer',
    tokenId: 'obs-1',
    label: 'Verifier',
    binding: 'hub',
    subject: 'observer:obs-1',
    scopes,
  };
}

test('selectAllowed and toolCatalog withhold lease tools unless testbed + flag + authorized principal', () => {
  const verifyObs = observerPrincipal(['fleet:read', 'testbed:verify']);
  const readOnlyObs = observerPrincipal(['fleet:read']);
  const partner = {
    kind: 'partner-telemetry',
    role: 'partner-telemetry',
    binding: 'hub',
    scopes: ['telemetry:read'],
  };
  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    scopes: ['fleet:read'],
  };
  const hubAgent = {
    kind: 'hub-agent',
    role: 'reviewer',
    binding: 'hub',
    scopes: ['repos:read'],
  };

  // Production hub even with flag true: refused for everyone.
  const prodEnv = { ...TESTBED_ENV, HUB_DEPLOYMENT_TIER: 'production' };
  for (const p of [verifyObs, readOnlyObs, partner, hubAdmin, hubAgent]) {
    const names = selectAllowed(LEASE_TOOL_NAMES, p, prodEnv);
    assert.deepEqual(names, []);
    const catalog = toolCatalog(prodEnv, p).map((t) => t.name);
    for (const n of LEASE_TOOL_NAMES) assert.ok(!catalog.includes(n));
  }

  // Flag off on testbed: refused for everyone.
  const offEnv = { ...TESTBED_ENV, MCP_AXLE_OBSERVER_TESTBED_LEASE: 'false' };
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, verifyObs, offEnv), []);
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, hubAdmin, offEnv), []);

  // Flag on + testbed: allowed only for testbed:verify observer and hub-admin.
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, verifyObs, TESTBED_ENV), LEASE_TOOL_NAMES);
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, hubAdmin, TESTBED_ENV), LEASE_TOOL_NAMES);
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, readOnlyObs, TESTBED_ENV), []);
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, partner, TESTBED_ENV), []);
  assert.deepEqual(selectAllowed(LEASE_TOOL_NAMES, hubAgent, TESTBED_ENV), []);

  const catNames = toolCatalog(TESTBED_ENV, verifyObs).map((t) => t.name);
  for (const n of LEASE_TOOL_NAMES) assert.ok(catNames.includes(n));
  const readCat = toolCatalog(TESTBED_ENV, readOnlyObs).map((t) => t.name);
  for (const n of LEASE_TOOL_NAMES) assert.ok(!readCat.includes(n));
});

test('callTool proxies testbed lease status, acquire, and release with query params', async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    if (init.method === 'POST') {
      return new Response(
        JSON.stringify({
          lease: { id: '11111111-2222-3333-4444-555555555555', mode: 'exclusive' },
          renewed: false,
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ enabled: true, active: false, leases: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const deps = {
    controlApiBase: 'http://control-api.local',
    fetchImpl,
    env: TESTBED_ENV,
  };
  const auth = {
    controlToken: OBSERVER_TOKEN,
    principal: observerPrincipal(['fleet:read', 'testbed:verify']),
  };

  await callTool('testbed_lease_status', {}, auth, deps);
  await callTool(
    'testbed_lease_acquire',
    { mode: 'exclusive', reason: 'Adopt release train', ttlMinutes: 30, holderLabel: 'Conductor' },
    auth,
    deps,
  );
  await callTool(
    'testbed_lease_release',
    { id: '11111111-2222-3333-4444-555555555555', force: true, reason: 'done' },
    auth,
    deps,
  );

  assert.equal(requests[0].method, 'GET');
  assert.equal(requests[0].url, 'http://control-api.local/api/testbed/leases');
  assert.equal(requests[1].method, 'POST');
  assert.deepEqual(requests[1].body, {
    mode: 'exclusive',
    reason: 'Adopt release train',
    ttlMinutes: 30,
    holderLabel: 'Conductor',
  });
  assert.equal(requests[2].method, 'DELETE');
  assert.equal(
    requests[2].url,
    'http://control-api.local/api/testbed/leases/11111111-2222-3333-4444-555555555555?force=true&reason=done',
  );
});

test('propagates 409 lease_held code and blocker details on acquire, workflow dispatch, and pull merge', async () => {
  const heldError = {
    error:
      'lease_held: operation blocked by active exclusive lease held by Conductor A until 2026-12-19T21:00:00.000Z (train adoption)',
    code: 'lease_held',
    lease: {
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      mode: 'exclusive',
      holderId: 'observer:obs-a',
      holderLabel: 'Conductor A',
      reason: 'train adoption',
      expiresAt: '2026-12-19T21:00:00.000Z',
    },
  };
  const deps = {
    controlApiBase: 'http://control-api.local',
    env: TESTBED_ENV,
    fetchImpl: async () =>
      new Response(JSON.stringify(heldError), {
        status: 409,
        headers: { 'content-type': 'application/json' },
      }),
  };
  const auth = {
    controlToken: OBSERVER_TOKEN,
    principal: observerPrincipal([
      'fleet:read',
      'testbed:verify',
      'repos:workflow-dispatch',
      'repos:write',
    ]),
  };

  for (const [tool, args] of [
    ['testbed_lease_acquire', { mode: 'shared', reason: 'Read check' }],
    [
      'repos_workflow_dispatch',
      { repo: 'example-fleet', workflow: 'adopt-release.yml', inputs: { version: 'main' } },
    ],
    ['repos_pull_merge', { repo: 'example-fleet', number: '7' }],
  ]) {
    await assert.rejects(
      () => callTool(tool, args, auth, deps),
      (err) => {
        assert.equal(err.code, 'lease_held', `${tool} should preserve lease_held code`);
        assert.match(err.message, /lease_held/);
        assert.match(err.message, /Conductor A/);
        assert.match(err.message, /2026-12-19T21:00:00\.000Z/);
        return true;
      },
    );
  }
});

test('edge server refuses lease tool on production hub even when called directly', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/observer-tokens/self')) {
      return new Response(JSON.stringify(observerPrincipal(['fleet:read', 'testbed:verify'])), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const server = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => {
      throw new Error('unused');
    },
    verifyObserverToken: createObserverTokenVerifier({
      controlApiBase: 'http://control-api.local',
      fetchImpl,
    }),
    fetchImpl,
    env: { ...TESTBED_ENV, HUB_DEPLOYMENT_TIER: 'production' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${OBSERVER_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'testbed_lease_status', arguments: {} },
      }),
    });
    const json = await res.json();
    assert.ok(json.error, 'should return JSON-RPC error');
    assert.match(json.error.message, /disabled|forbidden|cannot call/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
