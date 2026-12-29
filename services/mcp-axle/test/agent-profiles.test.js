import assert from 'node:assert/strict';
import test from 'node:test';
import { principalScopes } from '../src/allowed-tools.js';
import { allowedToolNames, callTool, toolCatalog } from '../src/edge.js';
import { createTokenExchange } from '../src/exchange.js';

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
