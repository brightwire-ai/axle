import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AUDITOR_ALLOWED_MCP_TOOLS } from '../../control-api/src/coding-agent-contract.js';
import { principalScopes } from '../src/allowed-tools.js';
import { allowedToolNames, callTool, toolCatalog } from '../src/edge.js';
import { createTokenExchange } from '../src/exchange.js';
import { createEdgeServer } from '../src/server.js';

const CODING_AGENT = {
  kind: 'coding-agent',
  lane: 'coding-agent',
  role: 'coding-agent',
  agentTool: 'claude-code',
  branchPrefix: 'agent/claude-code/',
  binding: 'hub',
  client: 'axle-coder-claude',
  scopes: ['agent-profile:read', 'agent-git:push', 'repos:read', 'docs:read'],
};

const AUDITOR = {
  kind: 'auditor',
  lane: 'auditor',
  role: 'independent-auditor',
  agentTool: 'grok-bot',
  branchPrefix: '',
  binding: 'hub',
  client: 'axle-auditor-grok',
  scopes: ['agent-profile:read', 'repos:read', 'docs:read'],
};

const HUB_ADMIN = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'admin@example.com' };

function fakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${b}.sig`;
}

test('createTokenExchange maps listed coding-agent and auditor service accounts without hub-admin role', async () => {
  const issuer = 'https://auth.example.test/realms/hub';
  const exchange = createTokenExchange({
    issuer,
    clientId: 'mcp-axle',
    clientSecret: 'a'.repeat(16),
    audience: 'control-api',
    codingAgentClients: [
      { clientId: 'axle-coder-claude', lane: 'coding-agent', tool: 'claude-code' },
      { clientId: 'axle-auditor-grok', lane: 'auditor', tool: 'grok-bot' },
    ],
    fetchImpl: async (_url, opts) => {
      const subject = opts.body.get('subject_token');
      const username =
        subject === 'tok-coder'
          ? 'service-account-axle-coder-claude'
          : 'service-account-axle-auditor-grok';
      const accessToken = fakeJwt({
        iss: issuer,
        aud: ['control-api'],
        sub: `sub-${subject}`,
        preferred_username: username,
        azp: 'mcp-axle',
        groups: [],
      });
      return new Response(JSON.stringify({ access_token: accessToken }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const coder = await exchange('tok-coder');
  assert.equal(coder.principal.kind, 'coding-agent');
  assert.equal(coder.principal.role, 'coding-agent');
  assert.equal(coder.principal.agentTool, 'claude-code');
  assert.equal(coder.principal.branchPrefix, 'agent/claude-code/');
  assert.deepEqual(coder.principal.scopes, [
    'agent-profile:read',
    'agent-git:push',
    'repos:read',
    'docs:read',
  ]);

  const auditor = await exchange('tok-auditor');
  assert.equal(auditor.principal.kind, 'auditor');
  assert.equal(auditor.principal.role, 'independent-auditor');
  assert.equal(auditor.principal.agentTool, 'grok-bot');
  assert.equal(auditor.principal.branchPrefix, '');
  assert.deepEqual(auditor.principal.scopes, ['agent-profile:read', 'repos:read', 'docs:read']);
  for (const denied of ['diagnostics:read', 'tenants:read', 'fleet:read']) {
    assert.ok(
      !auditor.principal.scopes.includes(denied),
      `auditor must not receive scope ${denied}`,
    );
  }
});

test('agent_profile and agent_git_token stay withheld by default and enforce lane allowlists when enabled', () => {
  const offEnv = {};
  const profileOnlyEnv = { MCP_AXLE_AGENT_PROFILES_ENABLED: 'true' };
  const pushOnEnv = {
    MCP_AXLE_AGENT_PROFILES_ENABLED: 'true',
    MCP_AXLE_AGENT_GIT_PUSH_ENABLED: 'true',
  };

  assert.equal(
    toolCatalog(offEnv, CODING_AGENT).some((t) => t.name === 'agent_profile'),
    false,
  );
  assert.equal(
    toolCatalog(offEnv, CODING_AGENT).some((t) => t.name === 'agent_git_token'),
    false,
  );

  // Coding agent sees agent_profile when enabled, agent_git_token only when push is also enabled,
  // and never sees merge, secrets, or admin tools.
  const coderProfileOnly = allowedToolNames(profileOnlyEnv, CODING_AGENT);
  assert.ok(coderProfileOnly.includes('agent_profile'));
  assert.ok(!coderProfileOnly.includes('agent_git_token'));
  assert.ok(coderProfileOnly.includes('repos_pull_open'));
  assert.ok(coderProfileOnly.includes('repos_issue_comment'));
  assert.ok(!coderProfileOnly.includes('repos_pull_merge'));
  assert.ok(!coderProfileOnly.includes('mention_queue_admin'));

  const coderWithPush = allowedToolNames(pushOnEnv, CODING_AGENT);
  assert.ok(coderWithPush.includes('agent_git_token'));

  // Auditor gets zero hub/tenant/fleet/diagnostics/testbed/handoff tools, and never sees agent_git_token or repos_pull_open.
  assert.deepEqual(principalScopes({ kind: 'auditor', binding: 'hub' }), [
    'agent-profile:read',
    'repos:read',
    'docs:read',
  ]);
  const auditorTools = allowedToolNames(pushOnEnv, AUDITOR);
  for (const kept of [
    'agent_profile',
    'docs_list',
    'docs_read',
    'repos_list',
    'repos_pulls_overview',
    'repos_issue_comment',
  ]) {
    assert.ok(auditorTools.includes(kept), `auditor should keep ${kept}`);
  }
  const deniedAuditorTools = [
    'tenants_list',
    'tenants_get',
    'fleet_status',
    'diagnostics_argocd',
    'diagnostics_pods',
    'diagnostics_events',
    'diagnostics_logs',
    'tenants_podLogs',
    'partner_telemetry_tenants',
    'testbed_lease_status',
    'agent_git_token',
    'repos_pull_open',
    'repos_pull_merge',
  ];
  for (const denied of deniedAuditorTools) {
    assert.ok(!auditorTools.includes(denied), `auditor must not get ${denied}`);
  }

  const testbedAuditorTools = allowedToolNames(
    {
      ...pushOnEnv,
      HUB_DEPLOYMENT_TIER: 'testbed',
      MCP_AXLE_OBSERVER_TESTBED_LEASE: 'true',
      MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true',
    },
    AUDITOR,
  );
  for (const denied of [
    ...deniedAuditorTools,
    'maintainer_handoff_list',
    'maintainer_handoff_get',
  ]) {
    assert.ok(!testbedAuditorTools.includes(denied), `auditor on testbed must not get ${denied}`);
  }

  // Hub admin sees agent_profile when enabled, never agent_git_token.
  assert.equal(
    toolCatalog(pushOnEnv, HUB_ADMIN).some((t) => t.name === 'agent_profile'),
    true,
  );
  assert.equal(
    toolCatalog(pushOnEnv, HUB_ADMIN).some((t) => t.name === 'agent_git_token'),
    false,
  );
});

test('agent_profile, agent_git_token, forced-draft repos_pull_open, and auditor maintainer: comments enforce guardrails', async () => {
  const seen = [];
  const deps = {
    controlApiBase: 'http://control-api.test',
    env: {
      MCP_AXLE_AGENT_PROFILES_ENABLED: 'true',
      MCP_AXLE_AGENT_GIT_PUSH_ENABLED: 'true',
    },
    fetchImpl: async (url, opts) => {
      seen.push({
        url,
        method: opts.method || 'GET',
        body: opts.body ? JSON.parse(opts.body) : null,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const coderAuth = { principal: CODING_AGENT, controlToken: 'tok-coder' };
  const auditorAuth = { principal: AUDITOR, controlToken: 'tok-auditor' };

  // Coding agent reads its own profile, refused on another tool.
  await callTool('agent_profile', {}, coderAuth, deps);
  assert.equal(seen[0].url, 'http://control-api.test/api/hub/agent-profile');
  await assert.rejects(
    () => callTool('agent_profile', { tool: 'antigravity' }, coderAuth, deps),
    /may only read its own profile/,
  );

  // Coding agent mints branch-scoped push token; main and cross-tool prefixes refused before HTTP call.
  await callTool(
    'agent_git_token',
    { repo: 'example-org/axle', branch: 'agent/claude-code/issue-2328' },
    coderAuth,
    deps,
  );
  assert.equal(seen[1].url, 'http://control-api.test/api/hub/agent-git/token');
  assert.deepEqual(seen[1].body, {
    repo: 'example-org/axle',
    branch: 'agent/claude-code/issue-2328',
  });
  await assert.rejects(
    () =>
      callTool('agent_git_token', { repo: 'example-org/axle', branch: 'main' }, coderAuth, deps),
    /must start with agent\/claude-code\//,
  );
  await assert.rejects(
    () =>
      callTool(
        'agent_git_token',
        { repo: 'example-org/axle', branch: 'agent/antigravity/issue-1' },
        coderAuth,
        deps,
      ),
    /must start with agent\/claude-code\//,
  );

  // Auditor refused on agent_git_token.
  await assert.rejects(
    () =>
      callTool(
        'agent_git_token',
        { repo: 'example-org/axle', branch: 'agent/grok-bot/x' },
        auditorAuth,
        deps,
      ),
    /coding-agent|cannot call/i,
  );

  // Coding agent repos_pull_open forces draft: true and rejects non-agent/<tool>/* head branches.
  await callTool(
    'repos_pull_open',
    {
      repo: 'axle',
      head: 'agent/claude-code/issue-2328',
      base: 'main',
      title: 'Draft fix',
      body: 'Acceptance criteria met',
      draft: false,
    },
    coderAuth,
    deps,
  );
  assert.equal(seen[2].body.draft, true);
  assert.equal(seen[2].body.head, 'agent/claude-code/issue-2328');

  await assert.rejects(
    () =>
      callTool(
        'repos_pull_open',
        {
          repo: 'axle',
          head: 'agent/antigravity/hijack',
          base: 'main',
          title: 'Bad head',
          body: 'x',
        },
        coderAuth,
        deps,
      ),
    /must start with agent\/claude-code\//,
  );

  // Auditor repos_issue_comment requires `maintainer:` prefix.
  await assert.rejects(
    () =>
      callTool(
        'repos_issue_comment',
        { repo: 'axle', number: '2328', body: 'Looks stalled' },
        auditorAuth,
        deps,
      ),
    /must start with maintainer:/,
  );
  await callTool(
    'repos_issue_comment',
    { repo: 'axle', number: '2328', body: 'maintainer: stalled agent:running' },
    auditorAuth,
    deps,
  );
  assert.equal(seen[3].body.body, 'maintainer: stalled agent:running');
});

const REMOVED_AUDITOR_TOOLS = [
  'tenants_list',
  'tenants_get',
  'fleet_status',
  'diagnostics_argocd',
  'diagnostics_pods',
  'diagnostics_events',
];

const TESTBED_OBSERVER_ENV = {
  MCP_AXLE_AGENT_PROFILES_ENABLED: 'true',
  MCP_AXLE_AGENT_GIT_PUSH_ENABLED: 'true',
  HUB_DEPLOYMENT_TIER: 'testbed',
  MCP_AXLE_OBSERVER_TESTBED_VERIFY: 'true',
  MCP_AXLE_OBSERVER_TESTBED_LEASE: 'true',
  MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true',
  MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH: 'true',
  MCP_AXLE_OBSERVER_REPO_WRITES: 'true',
  MCP_AXLE_WORKFLOWS_ENABLED: 'true',
  MCP_AXLE_PLANKA_ENABLED: 'true',
  MCP_AXLE_RUNNERS_ENABLED: 'true',
  MCP_AXLE_MENTION_QUEUE_ENABLED: 'true',
  MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true',
};

const NON_HUB_AUDITOR = { ...AUDITOR, binding: 'tenant:acme' };

async function withEdge(server, fn) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function mcpPost(base, token, method, params = {}) {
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

test('toolCatalog enforces the auditor allowlist including in testbed env with observer flags', () => {
  // Confirm an unfiltered catalog includes the removed and non-allowlisted tools so exclusions are meaningful.
  const unfilteredNames = toolCatalog(TESTBED_OBSERVER_ENV, HUB_ADMIN).map((t) => t.name);
  for (const name of [
    ...REMOVED_AUDITOR_TOOLS,
    'diagnostics_logs',
    'tenants_podLogs',
    'hub_conversation',
    'testbed_lease_status',
    'maintainer_handoff_list',
    'repos_pull_open',
    'repos_pull_merge',
    'secrets_list',
  ]) {
    assert.ok(unfilteredNames.includes(name), `unfiltered catalog should contain ${name}`);
  }

  for (const [label, env, expectProfile] of [
    ['default off env', {}, false],
    [
      'agent profiles + push env',
      { MCP_AXLE_AGENT_PROFILES_ENABLED: 'true', MCP_AXLE_AGENT_GIT_PUSH_ENABLED: 'true' },
      true,
    ],
    ['testbed observer env', TESTBED_OBSERVER_ENV, true],
  ]) {
    const catalogNames = toolCatalog(env, AUDITOR).map((t) => t.name);
    const allowed = allowedToolNames(env, AUDITOR);
    assert.deepEqual(catalogNames, allowed, `${label}: toolCatalog must equal allowedToolNames`);
    for (const name of catalogNames) {
      assert.ok(
        AUDITOR_ALLOWED_MCP_TOOLS.includes(name),
        `${label}: ${name} is outside AUDITOR_ALLOWED_MCP_TOOLS`,
      );
    }
    if (expectProfile) {
      assert.deepEqual([...catalogNames].sort(), [...AUDITOR_ALLOWED_MCP_TOOLS].sort());
    } else {
      assert.equal(catalogNames.includes('agent_profile'), false);
    }
    for (const denied of [
      ...REMOVED_AUDITOR_TOOLS,
      'diagnostics_logs',
      'tenants_podLogs',
      'hub_conversation',
      'partner_telemetry_tenants',
      'testbed_lease_status',
      'maintainer_handoff_list',
      'maintainer_handoff_get',
      'agent_git_token',
      'repos_pull_open',
      'repos_pull_merge',
      'secrets_list',
      'operator_identity',
      'operator_capabilities',
      'mention_queue_ack',
    ]) {
      assert.equal(
        catalogNames.includes(denied),
        false,
        `${label}: auditor must not see ${denied}`,
      );
    }
  }

  // Non-hub binding sees zero tools.
  assert.deepEqual(toolCatalog(TESTBED_OBSERVER_ENV, NON_HUB_AUDITOR), []);
  assert.deepEqual(allowedToolNames(TESTBED_OBSERVER_ENV, NON_HUB_AUDITOR), []);
  assert.deepEqual(toolCatalog(TESTBED_OBSERVER_ENV, { ...AUDITOR, binding: undefined }), []);
});

test('callTool refuses removed, early-dispatched, and privileged tools for auditors before upstream calls and permits allowlisted reads', async () => {
  const seen = [];
  const deps = {
    controlApiBase: 'http://control-api.test',
    env: TESTBED_OBSERVER_ENV,
    fetchImpl: async (url, opts = {}) => {
      seen.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {} });
      return new Response(JSON.stringify({ ok: true, repos: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  assert.equal(deps.env.MCP_AXLE_AGENT_PROFILES_ENABLED, 'true');
  assert.equal(deps.env.MCP_AXLE_AGENT_GIT_PUSH_ENABLED, 'true');
  const auditorAuth = { principal: AUDITOR, controlToken: 'tok-auditor' };
  const nonHubAuth = { principal: NON_HUB_AUDITOR, controlToken: 'tok-auditor-bad' };

  const deniedCalls = [
    ['tenants_list', {}],
    ['tenants_get', { params: { slug: 'acme' } }],
    ['fleet_status', {}],
    ['diagnostics_argocd', {}],
    ['diagnostics_pods', { params: { ns: 'hub' } }],
    ['diagnostics_events', { params: { ns: 'hub' } }],
    ['hub_conversation', { persona: 'main', message: 'hello' }],
    ['partner_telemetry_tenants', {}],
    ['tenants_telemetry', { slug: 'acme' }],
    ['tenants_expected_hashes', { slug: 'acme' }],
    ['operator_identity', {}],
    ['operator_capabilities', {}],
    ['testbed_lease_status', {}],
    ['maintainer_handoff_list', {}],
    ['agent_git_token', { repo: 'example-org/axle', branch: 'agent/grok-bot/audit-check' }],
    [
      'repos_pull_open',
      {
        repo: 'axle',
        head: 'agent/grok-bot/audit-check',
        base: 'main',
        title: 'Audit change',
        body: 'Proposed change',
      },
    ],
    ['repos_pull_merge', { repo: 'axle', number: '1' }],
  ];

  for (const [name, args] of deniedCalls) {
    await assert.rejects(
      () => callTool(name, args, auditorAuth, deps),
      (err) => err.code === 'forbidden' && err.message === `auditor principal cannot call ${name}`,
      `auditor callTool(${name}) must reject at edge gate with forbidden`,
    );
  }
  assert.equal(seen.length, 0, 'refused auditor calls must make zero upstream requests');

  // Non-hub binding auditor cannot call otherwise allowed tools.
  for (const [name, args] of [
    ['repos_list', {}],
    ['docs_list', {}],
    ['agent_profile', {}],
    ['repos_issue_comment', { repo: 'axle', number: '1', body: 'maintainer: audit note' }],
  ]) {
    await assert.rejects(
      () => callTool(name, args, nonHubAuth, deps),
      (err) => err.code === 'forbidden' && err.message === `auditor principal cannot call ${name}`,
      `non-hub auditor callTool(${name}) must reject at edge gate with forbidden`,
    );
  }
  assert.equal(seen.length, 0, 'non-hub auditor calls must make zero upstream requests');

  // Allowlisted read tool reaches upstream for a hub-bound auditor.
  const res = await callTool('repos_list', {}, auditorAuth, deps);
  assert.deepEqual(res, { ok: true, repos: [] });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://control-api.test/api/repos');
  assert.equal(seen[0].headers.authorization, 'Bearer tok-auditor');
});

test('MCP wire handler enforces auditor allowlist on tools/list, tools/call, and /mentions/renew', async () => {
  const seen = [];
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control-api.test',
    env: TESTBED_OBSERVER_ENV,
    exchange: async (token) => {
      if (token === 'auditor-tok') {
        return { principal: { ...AUDITOR, subject: 'sub-auditor' }, controlToken: 'api-auditor' };
      }
      if (token === 'auditor-bad-binding') {
        return {
          principal: { ...NON_HUB_AUDITOR, subject: 'sub-auditor-bad' },
          controlToken: 'api-auditor-bad',
        };
      }
      throw Object.assign(new Error('invalid token'), { code: 'unauthenticated' });
    },
    fetchImpl: async (url, opts = {}) => {
      seen.push({ url: String(url), method: opts.method || 'GET', headers: opts.headers || {} });
      return new Response(JSON.stringify({ repos: ['example-org/axle'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await withEdge(server, async (base) => {
    const listRes = await mcpPost(base, 'auditor-tok', 'tools/list');
    assert.equal(listRes.status, 200);
    const listedNames = listRes.json.result.tools.map((t) => t.name);
    assert.deepEqual(listedNames, allowedToolNames(TESTBED_OBSERVER_ENV, AUDITOR));
    assert.deepEqual([...listedNames].sort(), [...AUDITOR_ALLOWED_MCP_TOOLS].sort());
    for (const removed of REMOVED_AUDITOR_TOOLS) {
      assert.equal(listedNames.includes(removed), false);
    }

    const badListRes = await mcpPost(base, 'auditor-bad-binding', 'tools/list');
    assert.equal(badListRes.status, 200);
    assert.deepEqual(badListRes.json.result.tools, []);

    for (const [name, args] of [
      ['tenants_list', {}],
      ['tenants_get', { params: { slug: 'acme' } }],
      ['fleet_status', {}],
      ['diagnostics_argocd', {}],
      ['diagnostics_pods', { params: { ns: 'hub' } }],
      ['diagnostics_events', { params: { ns: 'hub' } }],
      ['hub_conversation', { persona: 'main', message: 'hello' }],
      ['partner_telemetry_tenants', {}],
    ]) {
      const denied = await mcpPost(base, 'auditor-tok', 'tools/call', { name, arguments: args });
      assert.equal(denied.status, 200);
      assert.equal(denied.json.error?.code, -32003, `wire tools/call(${name}) must be refused`);
    }

    const badCall = await mcpPost(base, 'auditor-bad-binding', 'tools/call', {
      name: 'repos_list',
      arguments: {},
    });
    assert.equal(badCall.status, 200);
    assert.equal(badCall.json.error?.code, -32003);

    const renewRes = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer auditor-tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ postId: 'turn:abc', responder: 'grok-bot' }),
    });
    assert.equal(renewRes.status, 403);
    assert.equal(seen.length, 0, 'refused wire calls must make zero upstream requests');

    const okCall = await mcpPost(base, 'auditor-tok', 'tools/call', {
      name: 'repos_list',
      arguments: {},
    });
    assert.equal(okCall.status, 200);
    assert.equal(okCall.json.error, undefined);
    assert.deepEqual(JSON.parse(okCall.json.result.content[0].text), {
      repos: ['example-org/axle'],
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://control-api.test/api/repos');
    assert.equal(seen[0].headers.authorization, 'Bearer api-auditor');
  });
});

test('POST /mentions/renew still succeeds for an allowed non-auditor caller', async () => {
  const seen = [];
  const turnPostId = `turn:${'d'.repeat(24)}`;
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control-api.test',
    env: TESTBED_OBSERVER_ENV,
    exchange: async (token) => {
      if (token === 'hub-admin-tok') {
        return {
          principal: { ...HUB_ADMIN, subject: 'sub-hub-admin' },
          controlToken: 'api-hub-admin',
        };
      }
      throw Object.assign(new Error('invalid token'), { code: 'unauthenticated' });
    },
    fetchImpl: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      seen.push({
        url: String(url),
        method: opts.method || 'GET',
        authorization: opts.headers?.authorization,
        body,
      });
      const args = body?.arguments || {};
      return new Response(
        JSON.stringify({
          id: 'turn-1',
          postId: args.postId,
          status: 'acked',
          action: 'renew',
          responder: args.responder,
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    },
  });

  await withEdge(server, async (base) => {
    const ok = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer hub-admin-tok',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ postId: turnPostId, responder: 'claude-code' }),
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.action, 'renew');
    assert.equal(body.postId, turnPostId);
    assert.equal(body.responder, 'claude-code');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://control-api.test/api/hub/mentions');
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].authorization, 'Bearer api-hub-admin');
    assert.deepEqual(seen[0].body, {
      name: 'mention_queue_ack',
      arguments: { action: 'renew', postId: turnPostId, responder: 'claude-code' },
    });
  });
});

test('mcp-axle build.yaml extraPaths lists services/control-api/src/coding-agent-contract.js', () => {
  const text = readFileSync(new URL('../build.yaml', import.meta.url), 'utf8');
  const match = /^extraPaths:\n((?:[ \t]+-[ \t]+.+\n)+)/m.exec(text);
  assert.ok(match, 'build.yaml must declare extraPaths');
  const paths = match[1]
    .split('\n')
    .map((line) => line.replace(/^[ \t]+-[ \t]+/, '').trim())
    .filter(Boolean);
  assert.ok(
    paths.includes('services/control-api/src/coding-agent-contract.js'),
    'build.yaml extraPaths must include services/control-api/src/coding-agent-contract.js',
  );
});
