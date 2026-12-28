// Opt-in Partner Telemetry Isolation tests on mcp-axle:
// - disabled by default (401 when MCP_AXLE_PARTNER_TELEMETRY_ENABLED / verifyPartnerTelemetryToken is off)
// - verified online via Control API GET /api/partner-telemetry-tokens/self
// - exposes ONLY telemetry-only tools (`operator_identity`, `partner_telemetry_tenants`,
//   `tenants_telemetry`, `tenants_expected_hashes`)
// - NEVER grants `repos:*`, `maintainer_handoff_create` / `maintainer_handoff_followup`,
//   `testbed:verify` (`tenants_diagnostic_run`, `tenants_pulse_render`, `tenants_site_render`),
//   or `repos:workflow-dispatch` / `repos_pull_merge`, even when all testbed/handoff flags are true.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PARTNER_TELEMETRY_ROLE } from '../../control-api/src/scopes.js';
import { createPartnerTelemetryTokenVerifier } from '../src/exchange.js';
import { createEdgeServer } from '../src/server.js';

const PARTNER_TOKEN = `axp_${'p'.repeat(43)}`;

function makeServer({
  enablePartnerTelemetry = true,
  selfStatus = 200,
  selfBody = {
    kind: 'partner-telemetry',
    role: PARTNER_TELEMETRY_ROLE,
    tokenId: 'pt-1',
    label: 'Partner telemetry reader',
    scopes: ['telemetry:read'],
    binding: 'hub',
    subject: 'partner-telemetry:pt-1',
  },
  optedInSlugs = ['acme'],
  upstreamCalls = [],
} = {}) {
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    upstreamCalls.push({ url: u, method: init.method || 'GET' });
    if (u.endsWith('/api/partner-telemetry-tokens/self')) {
      return new Response(JSON.stringify(selfBody), {
        status: selfStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.endsWith('/api/partner-telemetry/tenants')) {
      return new Response(
        JSON.stringify({
          tenants: optedInSlugs.map((slug) => ({ slug, telemetryOptIn: 'config' })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const telMatch = /\/api\/tenants\/([^/]+)\/telemetry(\?.*)?$/.exec(u);
    if (telMatch) {
      const slug = decodeURIComponent(telMatch[1]);
      if (!optedInSlugs.includes(slug)) {
        return new Response(JSON.stringify({ error: 'unknown tenant' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ latest: { health: 'ok', drift: false }, history: [], expected: null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    const hashMatch = /\/api\/tenants\/([^/]+)\/expected-hashes$/.exec(u);
    if (hashMatch) {
      const slug = decodeURIComponent(hashMatch[1]);
      if (!optedInSlugs.includes(slug)) {
        return new Response(JSON.stringify({ error: 'unknown tenant' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ hashes: { agents: 'a'.repeat(64) } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected upstream call' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  };

  const verifyPartnerTelemetryToken = enablePartnerTelemetry
    ? createPartnerTelemetryTokenVerifier({
        controlApiBase: 'http://control-api.local',
        fetchImpl,
      })
    : null;

  const server = createEdgeServer({
    resource: 'https://mcp.example.com/mcp',
    issuer: 'https://auth.example.com/realms/hub',
    controlApiBase: 'http://control-api.local',
    exchange: async () => {
      throw Object.assign(new Error('exchange should not be called for axp_ tokens'), {
        code: 'unauthenticated',
      });
    },
    verifyPartnerTelemetryToken,
    fetchImpl,
    // Even with EVERY testbed, handoff, workflow, repo-write, and planka flag turned ON,
    // partner telemetry tokens stay isolated to telemetry-only tools.
    env: {
      HUB_DEPLOYMENT_TIER: 'testbed',
      MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true',
      MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
      MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
      MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
      MCP_AXLE_WORKFLOWS_ENABLED: 'true',
      MCP_AXLE_PLANKA_ENABLED: 'true',
      MCP_AXLE_PLANKA_ALLOW_WRITES: 'true',
      MCP_AXLE_RUNNERS_ENABLED: 'true',
      MCP_AXLE_RUNNERS_ALLOW_WRITES: 'true',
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

test('partner telemetry token is refused (401) when MCP_AXLE_PARTNER_TELEMETRY_ENABLED is off', async () => {
  await withEdge(makeServer({ enablePartnerTelemetry: false }), async (base) => {
    const res = await mcp(base, PARTNER_TOKEN, 'tools/list');
    assert.equal(res.status, 401);
  });
});

test('revoked or disabled partner telemetry token is immediately refused (401)', async () => {
  await withEdge(
    makeServer({ selfStatus: 401, selfBody: { error: 'invalid or revoked token' } }),
    async (base) => {
      const res = await mcp(base, PARTNER_TOKEN, 'tools/list');
      assert.equal(res.status, 401);
    },
  );
});

test('partner telemetry token rejects non-telemetry scopes from malformed upstream and strips widened scopes', async () => {
  await withEdge(
    makeServer({
      selfBody: {
        kind: 'partner-telemetry',
        role: PARTNER_TELEMETRY_ROLE,
        tokenId: 'pt-bad',
        label: 'Bad scopes',
        scopes: ['repos:read', 'testbed:verify'],
        binding: 'hub',
        subject: 'partner-telemetry:pt-bad',
      },
    }),
    async (base) => {
      const res = await mcp(base, PARTNER_TOKEN, 'tools/list');
      assert.equal(res.status, 200);
      assert.equal(res.json.error?.code, -32003);
    },
  );

  await withEdge(
    makeServer({
      selfBody: {
        kind: 'partner-telemetry',
        role: PARTNER_TELEMETRY_ROLE,
        tokenId: 'pt-wide',
        label: 'Widened upstream',
        scopes: [
          'telemetry:read',
          'repos:read',
          'repos:write',
          'repos:workflow-dispatch',
          'observer:handoff',
          'testbed:verify',
        ],
        binding: 'hub',
        subject: 'partner-telemetry:pt-wide',
      },
    }),
    async (base) => {
      const me = await (
        await fetch(`${base}/me`, { headers: { authorization: `Bearer ${PARTNER_TOKEN}` } })
      ).json();
      assert.deepEqual(me.scopes, ['telemetry:read']);
      assert.deepEqual(me.allowedTools.sort(), [
        'operator_identity',
        'partner_telemetry_tenants',
        'tenants_expected_hashes',
        'tenants_telemetry',
      ]);
    },
  );
});

test('partner telemetry token exposes ONLY telemetry tools and blocks repos, handoffs, testbed:verify, and workflow/repo writes before upstream calls', async () => {
  const upstreamCalls = [];
  await withEdge(makeServer({ upstreamCalls }), async (base) => {
    const meRes = await fetch(`${base}/me`, {
      headers: { authorization: `Bearer ${PARTNER_TOKEN}` },
    });
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.kind, 'partner-telemetry');
    assert.equal(me.role, PARTNER_TELEMETRY_ROLE);
    assert.deepEqual(me.scopes, ['telemetry:read']);

    const listRes = await mcp(base, PARTNER_TOKEN, 'tools/list');
    assert.equal(listRes.status, 200);
    const names = listRes.json.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'operator_identity',
      'partner_telemetry_tenants',
      'tenants_expected_hashes',
      'tenants_telemetry',
    ]);

    // Explicitly verify forbidden tools are absent and fail before any upstream call.
    const forbiddenTools = [
      ['repos_list', {}],
      ['repos_file', { params: { repo: 'example-fleet' }, query: { path: 'README.md' } }],
      ['repos_pulls', { params: { repo: 'example-fleet' } }],
      ['repos_comment', { repo: 'example-fleet', number: 1, body: 'hi' }],
      ['repos_pull_merge', { repo: 'example-fleet', number: 1 }],
      ['repos_workflow_dispatch', { repo: 'example-fleet', workflow: 'adopt-release.yml' }],
      ['repos_workflow_runs', { repo: 'example-fleet', workflow: 'adopt-release.yml' }],
      ['maintainer_handoff_create', { kind: 'verify_build', summary: 'x', body: 'y' }],
      ['maintainer_handoff_followup', { id: '11111111-1111-4111-8111-111111111111', body: 'y' }],
      ['maintainer_handoff_list', {}],
      ['tenants_diagnostic_run', { slug: 'hub', reason: 'test' }],
      [
        'tenants_diagnostic_get',
        { slug: 'hub', directiveId: '11111111-1111-4111-8111-111111111111' },
      ],
      ['tenants_pulse_render', { slug: 'hub', path: '/' }],
      ['tenants_site_render', { params: { slug: 'hub' } }],
      ['fleet_status', {}],
      ['diagnostics_logs', { params: { ns: 'hub', pod: 'gw-0' } }],
      ['tenants_podLogs', { params: { slug: 'acme', pod: 'gw-0' } }],
      ['secrets_list', {}],
      ['planka_create_card', {}],
      ['runners_create', {}],
    ];
    const callsBefore = upstreamCalls.length;
    for (const [toolName, args] of forbiddenTools) {
      const denied = await mcp(base, PARTNER_TOKEN, 'tools/call', {
        name: toolName,
        arguments: args,
      });
      assert.equal(denied.status, 200);
      assert.ok(denied.json.error, `${toolName} must be refused`);
      assert.equal(denied.json.error.code, -32003, `${toolName} must return -32003`);
    }
    const nonSelfCalls = upstreamCalls
      .slice(callsBefore)
      .filter((c) => !c.url.endsWith('/api/partner-telemetry-tokens/self'));
    assert.deepEqual(nonSelfCalls, []);

    // Allowed telemetry reads succeed for opted-in tenant and fail closed for non-opted-in tenant.
    const listTenants = await mcp(base, PARTNER_TOKEN, 'tools/call', {
      name: 'partner_telemetry_tenants',
      arguments: {},
    });
    assert.equal(listTenants.json.error, undefined);
    assert.deepEqual(JSON.parse(listTenants.json.result.content[0].text).tenants, [
      { slug: 'acme', telemetryOptIn: 'config' },
    ]);

    const okTel = await mcp(base, PARTNER_TOKEN, 'tools/call', {
      name: 'tenants_telemetry',
      arguments: { slug: 'acme' },
    });
    assert.equal(okTel.json.error, undefined);
    assert.equal(JSON.parse(okTel.json.result.content[0].text).latest.health, 'ok');

    const okHashes = await mcp(base, PARTNER_TOKEN, 'tools/call', {
      name: 'tenants_expected_hashes',
      arguments: { slug: 'acme' },
    });
    assert.equal(okHashes.json.error, undefined);

    const offTel = await mcp(base, PARTNER_TOKEN, 'tools/call', {
      name: 'tenants_telemetry',
      arguments: { slug: 'private-co' },
    });
    assert.equal(offTel.json.error.code, -32003);
  });
});
