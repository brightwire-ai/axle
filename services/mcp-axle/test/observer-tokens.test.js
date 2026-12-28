// Read-only observer MCP tokens (`axo_...`) on mcp-axle:
// - disabled by default (401 when verifyObserverToken is unset)
// - verified online via Control API GET /api/observer-tokens/self (instant revocation)
// - advertises and allows ONLY explicit-scope GET/EDGE operator-contract reads
// - blocks pod logs unless observer:logs is present; blocks ALL writes and hub-admin tools

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OBSERVER_DEFAULT_SCOPES, OBSERVER_ROLE } from '../../control-api/src/scopes.js';
import { createObserverTokenVerifier } from '../src/exchange.js';
import { createEdgeServer } from '../src/server.js';

const OBSERVER_TOKEN = `axo_${'a'.repeat(43)}`;

function makeServer({
  enableObserver = true,
  selfStatus = 200,
  selfBody = {
    kind: 'observer',
    role: OBSERVER_ROLE,
    tokenId: 'obs-1',
    label: 'Audit verifier',
    scopes: [...OBSERVER_DEFAULT_SCOPES],
    binding: 'hub',
    subject: 'observer:obs-1',
  },
  upstreamCalls = [],
} = {}) {
  const fetchImpl = async (url, init = {}) => {
    upstreamCalls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).endsWith('/api/observer-tokens/self')) {
      return new Response(JSON.stringify(selfBody), {
        status: selfStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).endsWith('/api/fleet/model-auth/overview')) {
      return new Response(
        JSON.stringify({
          tenants: [{ slug: 'acme', capabilities: [{ family: 'openai' }], agents: [] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).includes('/logs')) {
      return new Response(JSON.stringify({ lines: ['ok'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const verifyObserverToken = enableObserver
    ? createObserverTokenVerifier({
        controlApiBase: 'http://control-api.local',
        fetchImpl,
      })
    : null;
  const server = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => {
      throw Object.assign(new Error('exchange should not be called for axo_ tokens'), {
        code: 'unauthenticated',
      });
    },
    verifyObserverToken,
    fetchImpl,
    env: {
      MCP_AXLE_PLANKA_ENABLED: 'true',
      MCP_AXLE_PLANKA_ALLOW_WRITES: 'true',
      MCP_AXLE_RUNNERS_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
      MCP_AXLE_WORKFLOWS_ENABLED: 'true',
    },
  });
  return server;
}

async function withEdge(server, fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function mcp(base, token, method, params = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, json: await res.json() };
}

test('observer token is refused (401) when MCP_AXLE_OBSERVER_TOKENS_ENABLED is off', async () => {
  await withEdge(makeServer({ enableObserver: false }), async (base) => {
    const res = await mcp(base, OBSERVER_TOKEN, 'tools/list');
    assert.equal(res.status, 401);
  });
});

test('revoked or disabled observer token is immediately refused (401)', async () => {
  await withEdge(
    makeServer({ selfStatus: 401, selfBody: { error: 'invalid token' } }),
    async (base) => {
      const res = await mcp(base, OBSERVER_TOKEN, 'tools/list');
      assert.equal(res.status, 401);
    },
  );
});

test('default observer token advertises only permitted read-only tools, allows fleet_model_auth_overview, and refuses logs and writes before any upstream call', async () => {
  const upstreamCalls = [];
  await withEdge(makeServer({ upstreamCalls }), async (base) => {
    const meRes = await fetch(`${base}/me`, {
      headers: { authorization: `Bearer ${OBSERVER_TOKEN}` },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.kind, 'observer');
    assert.equal(me.role, OBSERVER_ROLE);
    assert.equal(me.label, 'Audit verifier');

    const listRes = await mcp(base, OBSERVER_TOKEN, 'tools/list');
    assert.equal(listRes.status, 200);
    const names = listRes.json.result.tools.map((t) => t.name);
    assert.ok(names.includes('fleet_model_auth_overview'));
    assert.ok(names.includes('fleet_status'));
    assert.ok(names.includes('diagnostics_argocd'));
    assert.ok(names.includes('repos_file'));
    assert.ok(names.includes('operator_identity'));
    // Excluded by default:
    for (const forbidden of [
      'diagnostics_logs',
      'tenants_podLogs',
      'secrets_list',
      'secrets_value_set',
      'requests_approve',
      'requests_preview',
      'hub_conversation',
      'repos_pull_merge',
      'repos_issue_create',
      'tenants_teams_package',
      'tenants_site_render',
      'tenants_announce',
      'tenants_pulse_render',
      'planka_create_card',
      'runners_create',
    ]) {
      assert.equal(names.includes(forbidden), false, `observer must not advertise ${forbidden}`);
    }

    // Allowed read tool succeeds.
    const overview = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'fleet_model_auth_overview',
      arguments: {},
    });
    assert.equal(overview.status, 200);
    assert.equal(overview.json.error, undefined);
    const payload = JSON.parse(overview.json.result.content[0].text);
    assert.equal(payload.tenants[0].slug, 'acme');

    // Forbidden tool calls are refused at the edge without touching Control API tool routes.
    const callsBefore = upstreamCalls.length;
    for (const name of [
      'hub_conversation',
      'requests_approve',
      'diagnostics_logs',
      'secrets_list',
    ]) {
      const denied = await mcp(base, OBSERVER_TOKEN, 'tools/call', { name, arguments: {} });
      assert.equal(denied.status, 200);
      assert.ok(denied.json.error, `${name} should be refused`);
      assert.equal(denied.json.error.code, -32003);
    }
    const nonSelfCalls = upstreamCalls
      .slice(callsBefore)
      .filter((c) => !c.url.endsWith('/api/observer-tokens/self'));
    assert.deepEqual(nonSelfCalls, []);
  });
});

test('observer token with opt-in observer:logs and secrets:read-meta advertises and calls pod logs', async () => {
  await withEdge(
    makeServer({
      selfBody: {
        kind: 'observer',
        role: OBSERVER_ROLE,
        tokenId: 'obs-2',
        label: 'Diagnostics with logs',
        scopes: ['diagnostics:read', 'observer:logs', 'secrets:read-meta'],
        binding: 'hub',
        subject: 'observer:obs-2',
      },
    }),
    async (base) => {
      const listRes = await mcp(base, OBSERVER_TOKEN, 'tools/list');
      const names = listRes.json.result.tools.map((t) => t.name);
      assert.ok(names.includes('diagnostics_logs'));
      assert.ok(names.includes('tenants_podLogs'));
      assert.ok(names.includes('secrets_list'));
      assert.equal(names.includes('fleet_model_auth_overview'), false);
      // Handoff tools stay hidden when MCP_AXLE_OBSERVER_HANDOFF_ENABLED is off.
      assert.equal(names.includes('maintainer_handoff_create'), false);

      const logCall = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
        name: 'diagnostics_logs',
        arguments: { params: { ns: 'hub', pod: 'gw-0' } },
      });
      assert.equal(logCall.json.error, undefined);
    },
  );
});

test('observer:handoff tools stay hidden by default and activate when both edge flag and token scope are present', async () => {
  const upstreamCalls = [];
  const handoffBody = {
    kind: 'observer',
    role: OBSERVER_ROLE,
    tokenId: 'obs-handoff',
    label: 'Maintainer handoff',
    scopes: ['fleet:read', 'observer:handoff'],
    binding: 'hub',
    subject: 'observer:obs-handoff',
  };
  const handoffFetch = async (url, init = {}) => {
    upstreamCalls.push({
      url: String(url),
      method: init.method || 'GET',
      body: init.body ? String(init.body) : null,
    });
    if (String(url).endsWith('/api/observer-tokens/self')) {
      return new Response(JSON.stringify(handoffBody), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).endsWith('/api/maintainer-handoffs') && init.method === 'POST') {
      return new Response(
        JSON.stringify({ handoff: { id: '11111111-1111-4111-8111-111111111111', status: 'open' } }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ ok: true, items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const verifyObserverToken = createObserverTokenVerifier({
    controlApiBase: 'http://control-api.local',
    fetchImpl: handoffFetch,
  });

  // 1) Even with observer:handoff scope on the token, edge flag OFF hides and refuses handoff tools.
  const disabledEdge = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => {
      throw Object.assign(new Error('unexpected exchange'), { code: 'unauthenticated' });
    },
    verifyObserverToken,
    fetchImpl: handoffFetch,
    env: {},
  });
  await withEdge(disabledEdge, async (base) => {
    const listRes = await mcp(base, OBSERVER_TOKEN, 'tools/list');
    const names = listRes.json.result.tools.map((t) => t.name);
    assert.equal(names.includes('maintainer_handoff_create'), false);
    assert.equal(names.includes('maintainer_handoff_list'), false);

    const denied = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'maintainer_handoff_create',
      arguments: {
        kind: 'info-request',
        summary: 'Need fleet check',
        body: 'Please verify ingress.',
      },
    });
    assert.equal(denied.json.error.code, -32003);
  });

  // 2) With edge flag ON + observer:handoff scope, observer tools work while responder reply is refused.
  const enabledEdge = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => ({
      controlToken: 'hub-admin-token',
      principal: {
        subject: 'admin-1',
        email: 'admin@example.com',
        kind: 'human',
        role: 'hub-admin',
        binding: 'hub',
      },
    }),
    verifyObserverToken,
    fetchImpl: handoffFetch,
    env: { MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true' },
  });
  await withEdge(enabledEdge, async (base) => {
    const listRes = await mcp(base, OBSERVER_TOKEN, 'tools/list');
    const names = listRes.json.result.tools.map((t) => t.name);
    assert.ok(names.includes('maintainer_handoff_create'));
    assert.ok(names.includes('maintainer_handoff_list'));
    assert.ok(names.includes('maintainer_handoff_get'));
    assert.ok(names.includes('maintainer_handoff_followup'));
    assert.equal(names.includes('maintainer_handoff_reply'), false);

    const created = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'maintainer_handoff_create',
      arguments: {
        kind: 'info-request',
        summary: 'Need fleet check',
        body: 'Please verify ingress.',
      },
    });
    assert.equal(created.json.error, undefined);
    const createdPayload = JSON.parse(created.json.result.content[0].text);
    assert.equal(createdPayload.handoff.id, '11111111-1111-4111-8111-111111111111');

    const replyDenied = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'maintainer_handoff_reply',
      arguments: {
        id: '11111111-1111-4111-8111-111111111111',
        body: 'Trying to reply as observer',
      },
    });
    assert.equal(replyDenied.json.error.code, -32003);

    // Hub admin sees responder tools only (not create/followup) and can reply.
    const adminList = await mcp(base, 'admin-jwt', 'tools/list');
    const adminNames = adminList.json.result.tools.map((t) => t.name);
    assert.ok(adminNames.includes('maintainer_handoff_list'));
    assert.ok(adminNames.includes('maintainer_handoff_get'));
    assert.ok(adminNames.includes('maintainer_handoff_reply'));
    assert.equal(adminNames.includes('maintainer_handoff_create'), false);
    assert.equal(adminNames.includes('maintainer_handoff_followup'), false);

    const adminReply = await mcp(base, 'admin-jwt', 'tools/call', {
      name: 'maintainer_handoff_reply',
      arguments: {
        id: '11111111-1111-4111-8111-111111111111',
        body: 'Checked ingress; all healthy.',
      },
    });
    assert.equal(adminReply.json.error, undefined);
  });
});

test('testbed observer token preserves testbed write scopes and exercises testbed:verify tools end to end', async () => {
  const selfBody = {
    kind: 'observer',
    role: OBSERVER_ROLE,
    tokenId: 'obs-testbed',
    label: 'Testbed verifier rw',
    scopes: [
      'fleet:read',
      'repos:read',
      'testbed:verify',
      'repos:workflow-dispatch',
      'repos:write',
    ],
    binding: 'hub',
    subject: 'observer:obs-testbed',
  };
  const testbedFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/api/observer-tokens/self')) {
      return new Response(JSON.stringify(selfBody), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/api/tenants/hub/pulse-render?path=%2F')) {
      return new Response(
        JSON.stringify({
          slug: 'hub',
          path: '/',
          requested: 'https://pulse.example.com/',
          operator: 'observer:obs-testbed (Testbed verifier rw)',
          signedIn: true,
          status: 200,
          title: 'Hub Pulse',
          text: 'Healthy',
          consoleErrors: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/api/tenants/hub/directives') && init.method === 'POST') {
      return new Response(
        JSON.stringify({
          id: '11111111-2222-4333-8444-555555555555',
          slug: 'hub',
          status: 'pending',
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('/api/tenants/hub/directives/11111111-2222-4333-8444-555555555555')) {
      return new Response(
        JSON.stringify({
          id: '11111111-2222-4333-8444-555555555555',
          slug: 'hub',
          type: 'run-diagnostic',
          status: 'succeeded',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.includes('/api/repos/example-fleet/workflows/adopt-release.yml/dispatch')) {
      return new Response(JSON.stringify({ dispatched: true }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const verifyObserverToken = createObserverTokenVerifier({
    controlApiBase: 'http://control-api.local',
    fetchImpl: testbedFetch,
  });

  // Production tier stays read-only and refuses testbed tools even with all scopes minted.
  const prodEdge = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => {
      throw Object.assign(new Error('unexpected exchange'), { code: 'unauthenticated' });
    },
    verifyObserverToken,
    fetchImpl: testbedFetch,
    env: {
      HUB_DEPLOYMENT_TIER: 'production',
      MCP_AXLE_WORKFLOWS_ENABLED: 'true',
      MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
      MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
      MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
    },
  });
  await withEdge(prodEdge, async (base) => {
    const listRes = await mcp(base, OBSERVER_TOKEN, 'tools/list');
    const names = listRes.json.result.tools.map((t) => t.name);
    for (const gated of [
      'tenants_pulse_render',
      'tenants_diagnostic_run',
      'tenants_diagnostic_get',
      'repos_workflow_dispatch',
      'repos_pull_merge',
    ]) {
      assert.equal(names.includes(gated), false, `production must hide ${gated}`);
      const denied = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
        name: gated,
        arguments: { slug: 'hub' },
      });
      assert.equal(denied.json.error.code, -32003);
    }
  });

  // Testbed tier with flags on keeps all minted scopes and permits end-to-end tool calls.
  const testbedEdge = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => {
      throw Object.assign(new Error('unexpected exchange'), { code: 'unauthenticated' });
    },
    verifyObserverToken,
    fetchImpl: testbedFetch,
    env: {
      HUB_DEPLOYMENT_TIER: 'testbed',
      MCP_AXLE_WORKFLOWS_ENABLED: 'true',
      MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
      MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
      MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
    },
  });
  await withEdge(testbedEdge, async (base) => {
    const identity = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'operator_identity',
      arguments: {},
    });
    assert.equal(identity.json.error, undefined);
    const idPayload = JSON.parse(identity.json.result.content[0].text);
    assert.ok(idPayload.principal.scopes.includes('repos:workflow-dispatch'));
    assert.ok(idPayload.principal.scopes.includes('repos:write'));
    assert.ok(idPayload.allowedTools.includes('tenants_pulse_render'));
    assert.ok(idPayload.allowedTools.includes('tenants_diagnostic_run'));
    assert.ok(idPayload.allowedTools.includes('tenants_diagnostic_get'));
    assert.ok(idPayload.allowedTools.includes('repos_workflow_dispatch'));
    assert.ok(idPayload.allowedTools.includes('repos_pull_merge'));

    const pulseRes = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'tenants_pulse_render',
      arguments: { slug: 'hub', path: '/' },
    });
    assert.equal(pulseRes.json.error, undefined);
    assert.equal(JSON.parse(pulseRes.json.result.content[0].text).status, 200);

    const diagRun = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'tenants_diagnostic_run',
      arguments: { slug: 'hub', reason: 'Verify live testbed diagnostic' },
    });
    assert.equal(diagRun.json.error, undefined);

    const diagGet = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'tenants_diagnostic_get',
      arguments: {
        slug: 'hub',
        directiveId: '11111111-2222-4333-8444-555555555555',
      },
    });
    assert.equal(diagGet.json.error, undefined);
    assert.equal(JSON.parse(diagGet.json.result.content[0].text).status, 'succeeded');

    const dispRes = await mcp(base, OBSERVER_TOKEN, 'tools/call', {
      name: 'repos_workflow_dispatch',
      arguments: {
        repo: 'example-fleet',
        workflow: 'adopt-release.yml',
        inputs: { version: '0.0.0-dev.20261218000000' },
      },
    });
    assert.equal(dispRes.json.error, undefined);
    assert.equal(JSON.parse(dispRes.json.result.content[0].text).dispatched, true);
  });
});
