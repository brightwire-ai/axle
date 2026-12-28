// diagram_render / html_render (fleet-rendering PRD phase 1): who sees the tools, what reaches the Control API,
// and how previews come back as MCP image content.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolNames, authorize, callTool, toolCatalog } from '../src/edge.js';
import { toolContent } from '../src/server.js';

const hubAdmin = {
  subject: 'sub-1',
  email: 'casey@example.test',
  role: 'hub-admin',
  client: 'cursor',
  kind: 'human',
  binding: 'hub',
};
const agent = (scopes) => ({
  subject: 'agent',
  role: 'reviewer',
  kind: 'hub-agent',
  binding: 'hub',
  ...(scopes ? { scopes } : {}),
});
const reply = (status, body) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
});
const env = { MCP_AXLE_RENDER_ENABLED: 'true' };
const never = {
  env,
  controlApiBase: 'http://control.internal',
  fetchImpl: async () => {
    throw new Error('must not be called');
  },
};

test('the render tools are advertised only where the render service runs, and only to the hub-admin session and hub agents', async () => {
  assert.ok(
    !toolCatalog({}, hubAdmin).some((t) => t.name === 'diagram_render'),
    'not advertised when the hub has no render service',
  );
  const off = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  await assert.rejects(
    () =>
      callTool('diagram_render', { slug: 'acme', source: 'graph TD;a-->b' }, off, {
        ...never,
        env: {},
      }),
    /not provisioned/,
  );
  const names = toolCatalog(env, hubAdmin).map((t) => t.name);
  assert.ok(names.includes('diagram_render') && names.includes('html_render'));
  for (const p of [hubAdmin, agent(), agent(['renders:create']), agent(['repos:read'])]) {
    const allowed = allowedToolNames(env, p);
    assert.ok(
      allowed.includes('diagram_render') && allowed.includes('html_render'),
      JSON.stringify(p),
    );
  }
  for (const p of [
    agent(['tenants:read']),
    { ...hubAdmin, binding: 'tenant:acme' },
    { ...hubAdmin, role: 'spoke-admin', binding: 'tenant:acme' },
  ]) {
    assert.ok(!allowedToolNames(env, p).includes('diagram_render'), JSON.stringify(p));
  }
});

test('diagram_render posts the options to the tenant route and returns the preview as an image block', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  const seen = [];
  const deps = {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, body: JSON.parse(init.body) });
      return reply(200, {
        kind: 'mermaid',
        tenant: 'acme',
        format: 'svg',
        artifact: {
          mimeType: 'image/svg+xml',
          base64: 'PHN2Zz4=',
          bytes: 5,
          width: 300,
          height: 120,
        },
        preview: { mimeType: 'image/png', base64: 'UE5H', width: 1200, height: 480 },
        checks: [{ id: 'edge_crossing', severity: 'warn', message: '1 edge crossing' }],
        summary: { errors: 0, warnings: 1, nodes: 3, edges: 3 },
      });
    },
  };
  const out = await callTool(
    'diagram_render',
    { slug: 'acme', source: 'flowchart LR\n a --> b', format: 'svg', layout: 'elk' },
    auth,
    deps,
  );
  assert.deepEqual(seen, [
    {
      url: 'http://control.internal/api/tenants/acme/render/diagram',
      authorization: 'Bearer api-token',
      body: { source: 'flowchart LR\n a --> b', format: 'svg', layout: 'elk' },
    },
  ]);
  assert.equal(out.artifact.base64, undefined, 'no artifact unless asked');
  assert.equal(out.artifact.width, 300);
  assert.equal(out.checks[0].id, 'edge_crossing');
  const content = toolContent(out);
  assert.deepEqual(content[0], { type: 'image', data: 'UE5H', mimeType: 'image/png' });
  assert.equal(content.length, 2);
  assert.doesNotMatch(content[1].text, /UE5H/, 'the preview is not repeated as text');
  const shipped = await callTool(
    'diagram_render',
    { slug: 'acme', source: 'flowchart LR\n a --> b', includeArtifact: true },
    auth,
    deps,
  );
  assert.equal(shipped.artifact.base64, 'PHN2Zz4=');
  assert.equal(seen[1].body.includeArtifact, undefined, 'includeArtifact is an edge option');
});

test('html_render returns every page preview as an image block', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: agent(['repos:read']), controlToken: 'agent-token' }),
  });
  const deps = {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url) => {
      assert.equal(url, 'http://control.internal/api/tenants/hub/render/html');
      return reply(200, {
        kind: 'html',
        artifact: { mimeType: 'application/pdf', base64: 'JVBERi0=', bytes: 5, pages: 2 },
        previews: [
          { page: 1, mimeType: 'image/png', base64: 'P1', width: 848, height: 1200 },
          { page: 2, mimeType: 'image/png', base64: 'P2', width: 848, height: 1200 },
        ],
      });
    },
  };
  const out = await callTool(
    'html_render',
    { slug: 'hub', html: '<h1>Runbook</h1>', previews: 2 },
    auth,
    deps,
  );
  assert.equal(out.artifact.pages, 2);
  assert.deepEqual(out.previews, [
    { mimeType: 'image/png', page: 1, width: 848, height: 1200 },
    { mimeType: 'image/png', page: 2, width: 848, height: 1200 },
  ]);
  const content = toolContent(out);
  assert.deepEqual(
    content.slice(0, 2).map((c) => c.data),
    ['P1', 'P2'],
  );
  assert.equal(content[2].type, 'text');
});

test('input mistakes and render refusals come back as invalid_params; other sessions are refused locally', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: hubAdmin, controlToken: 'api-token' }),
  });
  await assert.rejects(
    () => callTool('diagram_render', { slug: 'acme', source: 'x', url: 'https://x' }, auth, never),
    /unexpected argument url/,
  );
  await assert.rejects(
    () => callTool('diagram_render', { slug: 'acme', source: ' ' }, auth, never),
    /source is required/,
  );
  await assert.rejects(
    () =>
      callTool('html_render', { slug: 'acme', html: '<p/>', includeArtifact: 'yes' }, auth, never),
    /includeArtifact/,
  );
  const parse = {
    env,
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => reply(422, { error: 'Parse error on line 2', code: 'parse_error' }),
  };
  await assert.rejects(
    () =>
      callTool('diagram_render', { slug: 'acme', source: 'flowchart TD a-->>>b(' }, auth, parse),
    (e) => e.code === 'invalid_params' && /line 2/.test(e.message),
  );
  const spoke = await authorize('mcp-token', {
    exchange: async () => ({
      principal: { ...hubAdmin, kind: 'tenant', binding: 'tenant:acme' },
      controlToken: 'x',
    }),
  });
  await assert.rejects(
    () => callTool('diagram_render', { slug: 'acme', source: 'graph TD;a-->b' }, spoke, never),
    (e) => e.code === 'forbidden',
  );
});
