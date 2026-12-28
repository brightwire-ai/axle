// Authenticated spoke-path smoke: the sidecar posts through its loopback
// control proxy, which attaches the tenant token. A non-loopback caller and a
// proxy without `web` do not reach the hub.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ControlApiProxy } from '../src/controlproxy.js';
import { createHandlers } from '../src/handlers.js';
import { probeWebScrape, WEB_SMOKE_URL } from '../src/web-smoke.js';

const TOKEN = 'axt_canary_secret';

function proxy(fetchImpl, resources) {
  return new ControlApiProxy({
    baseUrl: 'http://control-api:8080',
    token: TOKEN,
    slug: 'canary',
    resources: resources || ['web'],
    fetchImpl,
  });
}

test('probe posts example.com through the loopback proxy with the tenant token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      authorization: init.headers.authorization,
      body: init.body,
      persona: init.headers['x-axle-persona'],
    });
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          tool: 'web_scrape',
          slug: 'canary',
          host: 'example.com',
          markdown: 'Example Domain',
          cached: false,
          private: false,
          pages: 1,
        }),
    };
  };
  const result = await probeWebScrape({ controlProxy: proxy(fetchImpl), slug: 'canary' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.host, 'example.com');
  assert.equal(result.markdownBytes, 'Example Domain'.length);
  assert.equal(result.markdown, undefined);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(result).includes('Example Domain'), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://control-api:8080' + '/api/tenants/canary/web/scrape');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].persona, 'main');
  assert.equal(JSON.parse(calls[0].body).url, WEB_SMOKE_URL);

  const blocked = [];
  const closed = proxy(async () => {
    blocked.push(1);
    return { status: 200, text: async () => '{}' };
  });
  const refused = await closed.handle(
    { method: 'POST', socket: { remoteAddress: '10.0.0.8' }, headers: {} },
    new URL('http://127.0.0.1/control-api/api/tenants/canary/web/scrape'),
    async () => '{}',
  );
  assert.equal(refused.status, 403);
  assert.equal(blocked.length, 0);
});

test('a proxy without web does not call the hub', async () => {
  let called = 0;
  const result = await probeWebScrape({
    controlProxy: proxy(async () => {
      called += 1;
      return { status: 200, text: async () => '{}' };
    }, ['runners']),
    slug: 'canary',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.match(result.error, /allowlist/);
  assert.equal(called, 0);
  const off = await probeWebScrape({ controlProxy: null, slug: 'canary' });
  assert.equal(off.status, 503);
});

test('run-diagnostic includes webScrape only when the check is requested', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'web-smoke-'));
  const calls = [];
  const controlProxy = proxy(async (url, init) => {
    calls.push(String(url));
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          tool: 'web_scrape',
          slug: 'canary',
          host: 'example.com',
          markdown: 'ok',
          private: false,
          pages: 1,
        }),
    };
  });
  const handlers = createHandlers({
    config: {
      slug: 'canary',
      stateDir: dir,
      layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
      pod: { name: 'gw-1' },
      packVersion: 'test',
      openclawVersion: 'test',
      restart: { mode: 'signal' },
    },
    gateway: {
      health: async () => ({ health: 'ok', live: { status: 200 }, ready: { status: 200 } }),
      findPid: async () => 1,
    },
    kube: {},
    state: { paused: false },
    backup: null,
    controlProxy,
  });
  const plain = await handlers['run-diagnostic']({ params: {} });
  assert.equal(plain.webScrape, undefined);
  assert.equal(plain.gateway.health, 'ok');
  assert.equal(calls.length, 0);
  const checked = await handlers['run-diagnostic']({ params: { checks: ['web-scrape'] } });
  assert.equal(checked.webScrape.ok, true);
  assert.equal(checked.webScrape.host, 'example.com');
  assert.equal(checked.checksOk, true);
  assert.deepEqual(checked.failedChecks, []);
  assert.equal(calls.length, 1);
});

test('probe fails when web_scrape returns empty content on HTTP 200', async () => {
  const controlProxy = proxy(async () => ({
    status: 200,
    text: async () =>
      JSON.stringify({
        tool: 'web_scrape',
        slug: 'canary',
        host: 'example.com',
        markdown: '   \n\t ',
        cached: false,
        private: false,
        pages: 1,
      }),
  }));
  const result = await probeWebScrape({ controlProxy, slug: 'canary' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 200);
  assert.match(result.error, /empty content/i);
});

test('run-diagnostic surfaces failed web-scrape check with actionable error even when diagnostic completes', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'web-smoke-fail-'));
  const controlProxy = proxy(async () => ({
    status: 502,
    text: async () =>
      JSON.stringify({
        error:
          'Firecrawl API prefix /v1 is deprecated upstream (HTTP 410); set hubFirecrawl.apiPrefix or FIRECRAWL_API_PREFIX to /v2',
        code: 'firecrawl_api_deprecated',
      }),
  }));
  const handlers = createHandlers({
    config: {
      slug: 'canary',
      stateDir: dir,
      layers: { base: dir, policy: dir, skills: dir, plugins: dir, pack: join(dir, 'pack.yaml') },
      pod: { name: 'gw-1' },
      packVersion: 'test',
      openclawVersion: 'test',
      restart: { mode: 'signal' },
    },
    gateway: {
      health: async () => ({ health: 'ok', live: { status: 200 }, ready: { status: 200 } }),
      findPid: async () => 1,
    },
    kube: {},
    state: { paused: false },
    backup: null,
    controlProxy,
  });
  try {
    const checked = await handlers['run-diagnostic']({ params: { checks: ['web-scrape'] } });
    assert.equal(checked.gateway.health, 'ok');
    assert.equal(checked.webScrape.ok, false);
    assert.equal(checked.webScrape.status, 502);
    assert.equal(checked.webScrape.code, 'firecrawl_api_deprecated');
    assert.match(checked.webScrape.error, /\/v2/);
    assert.equal(checked.checksOk, false);
    assert.deepEqual(checked.failedChecks, ['web-scrape']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
