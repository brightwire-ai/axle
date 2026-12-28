import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolNames, callTool, capabilities, toolCatalog } from '../src/edge.js';

const SHA = 'a'.repeat(40);
const AUDIT = 'Hub agent (Carlos) for Casey';

const HUB_ADMIN = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'admin@example.test' };
const HUB_AGENT_RW = { kind: 'hub-agent', role: 'deployment', persona: 'main', binding: 'hub' };
const HUB_AGENT_RO = {
  kind: 'hub-agent',
  role: 'reader',
  persona: 'reader',
  binding: 'hub',
  scopes: ['repos:read'],
};
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'it@acme.example.test',
};
const SPOKE_TENANT = { kind: 'tenant', slug: 'acme' };
const CODING_AGENT = {
  kind: 'coding-agent',
  lane: 'coding-agent',
  role: 'coding-agent',
  agentTool: 'antigravity',
  branchPrefix: 'agent/antigravity/',
  binding: 'hub',
  client: 'axle-coder-agy',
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
  scopes: ['agent-profile:read', 'repos:read', 'docs:read', 'diagnostics:read', 'tenants:read'],
};
const OBSERVER_RO = {
  kind: 'observer',
  role: 'hub-observer',
  tokenId: 'obs-1',
  binding: 'hub',
  scopes: ['fleet:read', 'repos:read'],
};
const OBSERVER_UNPRIV = {
  kind: 'observer',
  role: 'hub-observer',
  tokenId: 'obs-2',
  binding: 'hub',
  scopes: ['fleet:read'],
};
const ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  binding: 'hub',
  client: 'axle-assistant',
  scopes: ['repos:read'],
};

const EXT_TOOLS = [
  'repos_projects',
  'repos_sub_issues',
  'repos_check_run',
  'repos_deployments',
  'repos_discussions',
];

test('GitHub platform extension tools are default-off and withheld when MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED is not true', async () => {
  const offCatalog = toolCatalog({}, HUB_ADMIN).map((t) => t.name);
  for (const name of EXT_TOOLS) {
    assert.equal(offCatalog.includes(name), false, `${name} must be withheld by default`);
  }
  const offCaps = capabilities({}, HUB_ADMIN);
  assert.equal(offCaps.githubExtensions.enabled, false);
  for (const name of EXT_TOOLS) {
    assert.ok(
      offCaps.withheld.some(
        (w) => w.name === name && /MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED/.test(w.gap),
      ),
      `${name} missing withheld reason`,
    );
    await assert.rejects(
      () =>
        callTool(
          name,
          { repo: 'example-repo' },
          { principal: HUB_ADMIN, controlToken: 'tok-1' },
          {
            controlApiBase: 'http://control.internal',
            env: {},
            fetchImpl: async () => new Response('{}'),
          },
        ),
      (e) => e.code === 'forbidden',
    );
  }
});

test('GitHub platform extension tools enforce principal, lane, and scope gating when enabled', async () => {
  const env = { MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true' };

  // Hub-admin human & RW hub-agent see all 5 tools.
  for (const principal of [HUB_ADMIN, HUB_AGENT_RW]) {
    const names = toolCatalog(env, principal).map((t) => t.name);
    const allowed = allowedToolNames(env, principal);
    for (const tool of EXT_TOOLS) {
      assert.ok(names.includes(tool), `${principal.kind} should see ${tool}`);
      assert.ok(allowed.includes(tool), `${principal.kind} should be allowed ${tool}`);
    }
  }

  // Read-only hub-agent & privileged observer see read tools only (never repos_check_run).
  for (const principal of [HUB_AGENT_RO, OBSERVER_RO]) {
    const allowed = allowedToolNames(env, principal);
    for (const roTool of [
      'repos_projects',
      'repos_sub_issues',
      'repos_deployments',
      'repos_discussions',
    ]) {
      assert.ok(allowed.includes(roTool), `${principal.kind} should be allowed ${roTool}`);
    }
    assert.equal(allowed.includes('repos_check_run'), false);
  }

  // Tenant, spoke-admin, coding-agent, auditor, assistant, and unprivileged observer NEVER see any extension tool.
  for (const principal of [
    SPOKE_TENANT,
    SPOKE_ADMIN,
    CODING_AGENT,
    AUDITOR,
    ASSISTANT,
    OBSERVER_UNPRIV,
  ]) {
    const names = toolCatalog(env, principal).map((t) => t.name);
    const allowed = allowedToolNames(env, principal);
    for (const tool of EXT_TOOLS) {
      assert.equal(names.includes(tool), false, `${principal.kind} must not see ${tool}`);
      assert.equal(allowed.includes(tool), false, `${principal.kind} must not be allowed ${tool}`);
    }
  }
});

test('GitHub platform extension tools validate parameters, enforce write blocks, and forward to Control API', async () => {
  const seen = [];
  const deps = {
    controlApiBase: 'http://control-api.internal',
    env: { MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true' },
    fetchImpl: async (url, init = {}) => {
      seen.push({
        url: String(url),
        method: init.method || 'GET',
        headers: init.headers || {},
        body: init.body ? JSON.parse(init.body) : null,
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };

  // Hub-admin calls all 5 endpoints cleanly.
  const adminAuth = { principal: HUB_ADMIN, controlToken: 'tok-admin' };
  await callTool(
    'repos_projects',
    { repo: 'example-repo', projectNumber: 7, limit: 10 },
    adminAuth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control-api.internal/api/repos/example-repo/projects?project_number=7&limit=10',
  );
  assert.equal(seen.at(-1).method, 'GET');

  await callTool(
    'repos_sub_issues',
    { repo: 'example-repo', number: '10', action: 'list' },
    adminAuth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control-api.internal/api/repos/example-repo/issues/10/sub-issues',
  );
  assert.equal(seen.at(-1).method, 'GET');

  await callTool(
    'repos_sub_issues',
    { repo: 'example-repo', number: '10', action: 'link', subIssueNumber: 12 },
    adminAuth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control-api.internal/api/repos/example-repo/issues/10/sub-issues',
  );
  assert.equal(seen.at(-1).method, 'POST');
  assert.deepEqual(seen.at(-1).body, { subIssueNumber: 12 });

  await callTool(
    'repos_check_run',
    {
      repo: 'example-repo',
      name: 'ext/smoke',
      headSha: SHA,
      status: 'completed',
      conclusion: 'success',
    },
    adminAuth,
    deps,
  );
  assert.equal(seen.at(-1).url, 'http://control-api.internal/api/repos/example-repo/check-runs');
  assert.equal(seen.at(-1).method, 'POST');

  await callTool(
    'repos_deployments',
    { repo: 'example-repo', environment: 'staging', perPage: 5 },
    adminAuth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control-api.internal/api/repos/example-repo/deployments?environment=staging&per_page=5',
  );

  await callTool(
    'repos_discussions',
    { repo: 'example-repo', discussionNumber: 12, limit: 15 },
    adminAuth,
    deps,
  );
  assert.equal(
    seen.at(-1).url,
    'http://control-api.internal/api/repos/example-repo/discussions?discussion_number=12&limit=15',
  );

  // Hub-agent requires audit on write operations and forwards x-axle-hub-agent-audit.
  const agentAuth = { principal: HUB_AGENT_RW, controlToken: 'tok-agent' };
  await assert.rejects(
    () =>
      callTool(
        'repos_check_run',
        { repo: 'example-repo', name: 'ext/smoke', headSha: SHA, status: 'queued' },
        agentAuth,
        deps,
      ),
    (e) => e.code === 'invalid_params' && /audit/.test(e.message),
  );
  await callTool(
    'repos_check_run',
    { repo: 'example-repo', name: 'ext/smoke', headSha: SHA, status: 'queued', audit: AUDIT },
    agentAuth,
    deps,
  );
  assert.equal(seen.at(-1).headers['x-axle-hub-agent-audit'], AUDIT);

  // Observer, coding-agent, auditor, tenant cannot invoke write or disallowed tools (never hits fetch).
  const callsBeforeDenials = seen.length;
  await assert.rejects(
    () =>
      callTool(
        'repos_sub_issues',
        { repo: 'example-repo', number: '10', action: 'link', subIssueNumber: 12 },
        { principal: OBSERVER_RO, controlToken: 'tok-obs' },
        deps,
      ),
    (e) => e.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_projects',
        { repo: 'example-repo' },
        { principal: CODING_AGENT, controlToken: 'tok-coder' },
        deps,
      ),
    (e) => e.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_discussions',
        { repo: 'example-repo' },
        { principal: AUDITOR, controlToken: 'tok-aud' },
        deps,
      ),
    (e) => e.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_deployments',
        { repo: 'example-repo' },
        { principal: SPOKE_TENANT, controlToken: 'tok-ten' },
        deps,
      ),
    (e) => e.code === 'forbidden',
  );
  assert.equal(seen.length, callsBeforeDenials);
});
