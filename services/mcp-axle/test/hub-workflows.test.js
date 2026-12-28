import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolNames, callTool, capabilities, toolCatalog } from '../src/edge.js';

const HUB_ADMIN = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'admin@example.test' };
const HUB_AGENT = { kind: 'hub-agent', role: 'deployment', persona: 'main', binding: 'hub' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'it@acme.example.test',
};
const SPOKE_TENANT = { kind: 'tenant', slug: 'acme' };

test('hub workflows tools are withheld by default and advertised only to hub-admin when MCP_AXLE_WORKFLOWS_ENABLED=true', async () => {
  // Flag off: absent from catalog and listed in withheld.
  const offCatalog = toolCatalog({}, HUB_ADMIN).map((t) => t.name);
  assert.equal(offCatalog.includes('repos_workflow_dispatch'), false);
  assert.equal(offCatalog.includes('repos_workflow_runs'), false);
  const offCaps = capabilities({}, HUB_ADMIN);
  assert.equal(offCaps.workflows.enabled, false);
  assert.ok(
    offCaps.withheld.some(
      (w) => w.name === 'repos_workflow_dispatch' && /MCP_AXLE_WORKFLOWS_ENABLED/.test(w.gap),
    ),
  );

  // Flag on: advertised to hub-admin only, never to hub-agent, spoke-admin, or tenant.
  const env = { MCP_AXLE_WORKFLOWS_ENABLED: 'true' };
  const adminNames = toolCatalog(env, HUB_ADMIN).map((t) => t.name);
  assert.ok(adminNames.includes('repos_workflow_dispatch'));
  assert.ok(adminNames.includes('repos_workflow_runs'));
  const adminAllowed = allowedToolNames(env, HUB_ADMIN);
  assert.ok(adminAllowed.includes('repos_workflow_dispatch'));
  assert.ok(adminAllowed.includes('repos_workflow_runs'));

  for (const principal of [HUB_AGENT, SPOKE_ADMIN, SPOKE_TENANT]) {
    const names = toolCatalog(env, principal).map((t) => t.name);
    assert.equal(names.includes('repos_workflow_dispatch'), false);
    assert.equal(names.includes('repos_workflow_runs'), false);
    const caps = capabilities(env, principal);
    assert.ok(
      caps.withheld.some(
        (w) => w.name === 'repos_workflow_dispatch' && /hub-admin sessions/.test(w.gap),
      ),
    );
  }
});

test('repos_workflow_dispatch and repos_workflow_runs validate arguments and forward to control-api', async () => {
  const seen = [];
  const deps = {
    controlApiBase: 'http://control-api.internal',
    env: { MCP_AXLE_WORKFLOWS_ENABLED: 'true' },
    fetchImpl: async (url, init) => {
      seen.push({
        url: String(url),
        method: init.method,
        body: init.body ? JSON.parse(init.body) : null,
      });
      return new Response(JSON.stringify({ ok: true, runs: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const auth = { principal: HUB_ADMIN, controlToken: 'tok-1' };

  await callTool(
    'repos_workflow_dispatch',
    {
      repo: 'example-fleet',
      workflow: 'install.yml',
      inputs: { conformance_checks: 'argo-health' },
    },
    auth,
    deps,
  );
  assert.equal(
    seen[0].url,
    'http://control-api.internal/api/repos/example-fleet/workflows/install.yml/dispatch',
  );
  assert.equal(seen[0].method, 'POST');
  assert.deepEqual(seen[0].body, { inputs: { conformance_checks: 'argo-health' } });

  await callTool(
    'repos_workflow_runs',
    { repo: 'example-fleet', workflow: 'install.yml', limit: 3 },
    auth,
    deps,
  );
  assert.equal(
    seen[1].url,
    'http://control-api.internal/api/repos/example-fleet/workflows/install.yml/runs?limit=3',
  );
  assert.equal(seen[1].method, 'GET');

  // Refusals: disabled flag, non-hub-admin principal, slash in repo, bad workflow name, bad input value.
  await assert.rejects(
    () =>
      callTool(
        'repos_workflow_dispatch',
        { repo: 'example-fleet', workflow: 'install.yml' },
        auth,
        { ...deps, env: {} },
      ),
    (e) => e.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_workflow_dispatch',
        { repo: 'example-fleet', workflow: 'install.yml' },
        { principal: HUB_AGENT, controlToken: 'tok-2' },
        deps,
      ),
    (e) => e.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_workflow_dispatch',
        { repo: 'org/example-fleet', workflow: 'install.yml' },
        auth,
        deps,
      ),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_workflow_dispatch',
        { repo: 'example-fleet', workflow: '../evil.yml' },
        auth,
        deps,
      ),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () =>
      callTool(
        'repos_workflow_dispatch',
        { repo: 'example-fleet', workflow: 'install.yml', inputs: { conformance_checks: 'a;b' } },
        auth,
        deps,
      ),
    (e) => e.code === 'invalid_params',
  );
});
