// Spoke Firecrawl tools on the Axle MCP edge. The edge advertises them only when
// MCP_AXLE_FIRECRAWL_ENABLED=true and the principal is a spoke. The slug is the
// principal's, and the call is forwarded to the Control API.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FIRECRAWL_TOOLS } from '../../control-api/src/firecrawl-contract.js';
import { allowedToolNames, authorize, callTool, capabilities, toolCatalog } from '../src/edge.js';

const spoke = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  slug: 'acme',
  persona: 'main',
};
const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  subject: 's',
};
const ON = { MCP_AXLE_FIRECRAWL_ENABLED: 'true' };

test('Firecrawl tools are withheld until the edge flag is on, and then only for a spoke', () => {
  assert.equal(
    toolCatalog({}, spoke).some((tool) => FIRECRAWL_TOOLS.includes(tool.name)),
    false,
  );
  assert.ok(
    capabilities({}, spoke).withheld.some(
      (tool) => tool.name === 'web_scrape' && /MCP_AXLE_FIRECRAWL_ENABLED/.test(tool.gap),
    ),
  );
  const catalog = toolCatalog(ON, spoke);
  for (const name of FIRECRAWL_TOOLS) {
    assert.ok(
      catalog.some((tool) => tool.name === name),
      name,
    );
    assert.ok(allowedToolNames(ON, spoke).includes(name), name);
  }
  assert.equal(
    toolCatalog(ON, admin).some((tool) => tool.name === 'web_scrape'),
    false,
  );
  assert.equal(allowedToolNames(ON, admin).includes('web_scrape'), false);
  assert.ok(capabilities(ON, admin).firecrawl.enabled);
  assert.ok(
    capabilities(ON, admin).withheld.some(
      (tool) => tool.name === 'web_scrape' && /spoke principal/.test(tool.gap),
    ),
  );
  const scrape = catalog.find((tool) => tool.name === 'web_scrape');
  assert.equal(scrape.inputSchema.additionalProperties, false);
  assert.deepEqual(scrape.inputSchema.required, ['url']);
});

test('web_scrape forwards to the tenant route and drops the private flag', async () => {
  const seen = [];
  const deps = {
    env: ON,
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({
        url,
        method: init.method,
        body: JSON.parse(init.body),
        persona: init.headers['x-axle-persona'],
      });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            tool: 'web_scrape',
            slug: 'acme',
            markdown: 'hello',
            cached: false,
            private: false,
            pages: 1,
          }),
      };
    },
  };
  const out = await callTool(
    'web_scrape',
    { url: 'https://example.com/docs' },
    { principal: spoke, controlToken: 'tenant-token' },
    deps,
  );
  assert.equal(out.markdown, 'hello');
  assert.equal(seen[0].url, 'http://control.internal/api/tenants/acme/web/scrape');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].persona, 'main');
  assert.equal(seen[0].body.url, 'https://example.com/docs');
  assert.equal(seen[0].body.private, undefined);
  await assert.rejects(
    () =>
      callTool(
        'web_scrape',
        { url: 'https://example.com' },
        { principal: admin, controlToken: 'x' },
        deps,
      ),
    (err) => err.code === 'forbidden',
  );
  await assert.rejects(
    () =>
      callTool(
        'web_scrape',
        { url: 'https://example.com' },
        { principal: spoke, controlToken: 'x' },
        { ...deps, env: {} },
      ),
    (err) => err.code === 'forbidden' && /MCP_AXLE_FIRECRAWL_ENABLED/.test(err.message),
  );
});

test('tenants_diagnostic_run can ask the sidecar for the web/scrape smoke', async () => {
  const admin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'casey@example.test',
    subject: 's',
  };
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: admin, controlToken: 'api-token' }),
  });
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body ? JSON.parse(init.body) : null });
      return {
        ok: true,
        status: 201,
        text: async () =>
          JSON.stringify({
            id: 'd2b1c3a4-0000-4000-8000-000000000009',
            slug: 'example',
            type: 'run-diagnostic',
            status: 'queued',
          }),
      };
    },
  };
  const out = await callTool(
    'tenants_diagnostic_run',
    {
      slug: 'example',
      reason: 'firecrawl spoke path',
      checks: ['web-scrape'],
    },
    auth,
    deps,
  );
  assert.equal(out.id, 'd2b1c3a4-0000-4000-8000-000000000009');
  assert.deepEqual(seen[0].body, {
    type: 'run-diagnostic',
    reason: 'firecrawl spoke path',
    params: { checks: ['web-scrape'] },
  });
  assert.equal(seen[0].url, 'http://control.internal/api/tenants/example/directives');
  await assert.rejects(
    () =>
      callTool(
        'tenants_diagnostic_run',
        { slug: 'brightwire', reason: 'probe it', checks: ['restart'] },
        auth,
        deps,
      ),
    (err) => err.code === 'invalid_params' && /web-scrape/.test(err.message),
  );
});

test('tenants_diagnostic_get surfaces failed web-scrape check at top level even when status is done', async () => {
  const auth = await authorize('mcp-token', {
    exchange: async () => ({ principal: admin, controlToken: 'api-token' }),
  });
  const failedDeps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: 'd2b1c3a4-0000-4000-8000-000000000010',
          slug: 'example',
          type: 'run-diagnostic',
          status: 'done',
          result: {
            gateway: { health: 'ok' },
            webScrape: {
              ok: false,
              status: 502,
              host: 'example.com',
              pages: 0,
              markdownBytes: 0,
              code: 'firecrawl_api_deprecated',
              error:
                'Firecrawl API prefix /v1 is deprecated upstream (HTTP 410); set hubFirecrawl.apiPrefix or FIRECRAWL_API_PREFIX to /v2',
            },
          },
        }),
    }),
  };
  const failed = await callTool(
    'tenants_diagnostic_get',
    { slug: 'example', directiveId: 'd2b1c3a4-0000-4000-8000-000000000010' },
    auth,
    failedDeps,
  );
  assert.equal(failed.status, 'done');
  assert.equal(failed.checksOk, false);
  assert.deepEqual(failed.failedChecks, ['web-scrape']);
  assert.equal(failed.result.webScrape.ok, false);
  assert.equal(failed.result.webScrape.status, 502);

  const okDeps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          id: 'd2b1c3a4-0000-4000-8000-000000000011',
          slug: 'example',
          type: 'run-diagnostic',
          status: 'done',
          result: {
            gateway: { health: 'ok' },
            webScrape: {
              ok: true,
              status: 200,
              host: 'example.com',
              pages: 1,
              markdownBytes: 120,
              error: null,
            },
          },
        }),
    }),
  };
  const passed = await callTool(
    'tenants_diagnostic_get',
    { slug: 'example', directiveId: 'd2b1c3a4-0000-4000-8000-000000000011' },
    auth,
    okDeps,
  );
  assert.equal(passed.checksOk, true);
  assert.deepEqual(passed.failedChecks, []);

  // Malformed webScrape (null/non-object) and explicit checksOk: false must fail closed.
  for (const [id, result, wantFailed] of [
    [
      'd2b1c3a4-0000-4000-8000-000000000012',
      { gateway: { health: 'ok' }, webScrape: null },
      ['web-scrape'],
    ],
    [
      'd2b1c3a4-0000-4000-8000-000000000013',
      { gateway: { health: 'ok' }, webScrape: false },
      ['web-scrape'],
    ],
    [
      'd2b1c3a4-0000-4000-8000-000000000014',
      { gateway: { health: 'ok' }, checksOk: false, failedChecks: [] },
      [],
    ],
  ]) {
    const res = await callTool(
      'tenants_diagnostic_get',
      { slug: 'example', directiveId: id },
      auth,
      {
        controlApiBase: 'http://control.internal',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ id, slug: 'example', type: 'run-diagnostic', status: 'done', result }),
        }),
      },
    );
    assert.equal(res.checksOk, false, id);
    assert.deepEqual(res.failedChecks, wantFailed, id);
  }
});

test('web_scrape surfaces actionable Firecrawl deprecation error from Control API', async () => {
  const deps = {
    env: ON,
    controlApiBase: 'http://control.internal',
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      text: async () =>
        JSON.stringify({
          error:
            'Firecrawl API prefix /v1 is deprecated upstream (HTTP 410); set hubFirecrawl.apiPrefix or FIRECRAWL_API_PREFIX to /v2',
          code: 'firecrawl_api_deprecated',
          configuredApiPrefix: '/v1',
          recommendedApiPrefix: '/v2',
        }),
    }),
  };
  await assert.rejects(
    () =>
      callTool(
        'web_scrape',
        { url: 'https://example.com/docs' },
        { principal: spoke, controlToken: 'tenant-token' },
        deps,
      ),
    (err) =>
      err.code === 'dependency_unavailable' &&
      /FIRECRAWL_API_PREFIX/.test(err.message) &&
      err.body?.code === 'firecrawl_api_deprecated',
  );
});
