// Control API status codes map to stable MCP error codes on the mcp-axle edge.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool } from '../src/edge.js';
import { createEdgeServer } from '../src/server.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin',
  email: 'admin@example.test',
};
const SPOKE = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:example',
  slug: 'example',
  subject: 'spoke-1',
};

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function depsFor(status, body, env = {}) {
  return {
    controlApiBase: 'http://control.internal',
    env,
    fetchImpl: async () => jsonResponse(status, body),
  };
}

async function mapped(name, args, principal, status, body, env) {
  try {
    await callTool(name, args, { principal, controlToken: 'tok' }, depsFor(status, body, env));
    assert.fail(`${name} should have failed`);
  } catch (err) {
    return err;
  }
}

test('read tools map Control API 400, 403, 404, and 5xx to MCP error codes', async () => {
  const bad = await mapped('docs_list', { query: { repo: 'example-repo' } }, HUB_ADMIN, 400, {
    error: 'repo required',
  });
  assert.equal(bad.code, 'invalid_params');
  assert.match(bad.message, /repo required/);

  const denied = await mapped('docs_list', { query: { repo: 'example-repo' } }, HUB_ADMIN, 403, {
    error: 'forbidden',
  });
  assert.equal(denied.code, 'forbidden');

  const missing = await mapped('docs_list', { query: { repo: 'example-repo' } }, HUB_ADMIN, 404, {
    error: 'missing',
  });
  assert.equal(missing.code, 'not_found');

  const down = await mapped(
    'docs_list',
    { query: { repo: 'example-repo' } },
    HUB_ADMIN,
    503,
    'not-json',
  );
  assert.equal(down.code, 'dependency_unavailable');
  assert.match(down.message, /control api 503/);
});

test('GitHub extension and workflow handlers map upstream failures', async () => {
  const extEnv = { MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED: 'true' };
  const cases = [
    [403, { error: 'denied' }, 'forbidden'],
    [404, { error: 'missing' }, 'not_found'],
    [409, { error: 'busy' }, 'conflict'],
    [400, { error: 'bad cursor' }, 'invalid_params'],
    [502, { error: 'upstream' }, 'dependency_unavailable'],
  ];
  for (const [status, body, code] of cases) {
    const err = await mapped(
      'repos_projects',
      { repo: 'example-repo' },
      HUB_ADMIN,
      status,
      body,
      extEnv,
    );
    assert.equal(err.code, code, `repos_projects ${status}`);
  }
  const raw = await mapped(
    'repos_discussions',
    { repo: 'example-repo' },
    HUB_ADMIN,
    500,
    'plain failure',
    extEnv,
  );
  assert.equal(raw.code, 'dependency_unavailable');
  assert.match(raw.message, /control api 500/);

  const wfEnv = { MCP_AXLE_WORKFLOWS_ENABLED: 'true' };
  const held = await mapped(
    'repos_workflow_runs',
    { repo: 'example-fleet', workflow: 'install.yml' },
    HUB_ADMIN,
    409,
    { error: 'lease held', code: 'lease_held' },
    wfEnv,
  );
  assert.equal(held.code, 'lease_held');
  const conflict = await mapped(
    'repos_workflow_dispatch',
    { repo: 'example-fleet', workflow: 'install.yml' },
    HUB_ADMIN,
    409,
    { error: 'already running' },
    wfEnv,
  );
  assert.equal(conflict.code, 'conflict');
  const invalid = await mapped(
    'repos_workflow_runs',
    { repo: 'example-fleet', workflow: 'install.yml' },
    HUB_ADMIN,
    400,
    { error: 'limit too high' },
    wfEnv,
  );
  assert.equal(invalid.code, 'invalid_params');
});

test('spoke issue, firecrawl, cancel, and plan tools map Control API failures', async () => {
  const spokeDenied = await mapped('hub_issues', {}, SPOKE, 403, { error: 'nope' });
  assert.equal(spokeDenied.code, 'forbidden');
  const spokeCap = await mapped(
    'hub_issue_file',
    { title: 'Need help', body: 'Please look' },
    SPOKE,
    429,
    { error: 'daily cap' },
  );
  assert.equal(spokeCap.code, 'rate_limited');
  const spokeBad = await mapped('hub_issues', { page: 1 }, SPOKE, 400, { error: 'bad page' });
  assert.equal(spokeBad.code, 'invalid_params');
  const spokeRaw = await mapped('hub_repo_tree', {}, SPOKE, 500, 'broken');
  assert.equal(spokeRaw.code, 'dependency_unavailable');

  const firecrawlEnv = { MCP_AXLE_FIRECRAWL_ENABLED: 'true' };
  const scrapeDenied = await mapped(
    'web_scrape',
    { url: 'https://docs.example.test/' },
    SPOKE,
    403,
    { error: 'blocked' },
    firecrawlEnv,
  );
  assert.equal(scrapeDenied.code, 'forbidden');
  const scrapeCap = await mapped(
    'web_scrape',
    { url: 'https://docs.example.test/' },
    SPOKE,
    429,
    { error: 'quota' },
    firecrawlEnv,
  );
  assert.equal(scrapeCap.code, 'rate_limited');

  const cancelBad = await mapped(
    'requests_cancel',
    { requestId: 'req-1', reason: 'stop' },
    HUB_ADMIN,
    400,
    { error: 'already closed' },
  );
  assert.equal(cancelBad.code, 'invalid_params');
  const cancelDenied = await mapped(
    'requests_cancel',
    { requestId: 'req-1', reason: 'stop' },
    HUB_ADMIN,
    403,
    { error: 'not yours' },
  );
  assert.equal(cancelDenied.code, 'forbidden');
  const cancelDown = await mapped(
    'requests_cancel',
    { requestId: 'req-1', reason: 'stop' },
    HUB_ADMIN,
    502,
    'nope',
  );
  assert.equal(cancelDown.code, 'dependency_unavailable');

  const planHeld = await mapped(
    'plan_list',
    { limit: 5 },
    HUB_ADMIN,
    409,
    { error: 'held', code: 'lease_held' },
    { MCP_AXLE_PLANS_ENABLED: 'true' },
  );
  assert.equal(planHeld.code, 'lease_held');
});

test('MCP tools/call maps invalid_params and unknown methods to JSON-RPC errors', async () => {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async () => ({
      principal: HUB_ADMIN,
      controlToken: 'exchanged-token',
    }),
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const invalid = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'cloud_cost_report', arguments: {} },
      }),
    });
    assert.equal(invalid.status, 200);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.error.code, -32602);
    assert.match(invalidBody.error.message, /since is required/);

    const unknown = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'resources/list' }),
    });
    const unknownBody = await unknown.json();
    assert.equal(unknownBody.error.code, -32601);
  } finally {
    server.close();
  }
});
