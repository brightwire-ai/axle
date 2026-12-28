// Hub Firecrawl proxy: flags, SSRF, robots, per-spoke rate and page budget,
// public-page cache isolation, and the tenant routes. The upstream image is not called.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { FirecrawlProxy } from '../src/firecrawl.js';
import {
  cacheEligible,
  cacheKey,
  classifyTarget,
  DEFAULT_API_PREFIX,
  isDeprecatedFirecrawlPrefix,
  isPrivateIp,
  parseFirecrawlEnv,
  robotsAllows,
  SCHEDULE_TODO,
} from '../src/firecrawl-contract.js';
import { FakeAudit } from './fakes.js';

const PUBLIC = 'https://example.com/docs';
const OTHER = 'https://example.com/other';

function cfg(over = {}) {
  return {
    enabled: true,
    url: 'http://firecrawl.platform.svc:3002',
    apiPrefix: '/v2',
    apiKey: '',
    cacheTtlSeconds: 3600,
    ratePerMinute: 20,
    pagesPerDay: 200,
    maxCrawlPages: 25,
    respectRobots: false,
    userAgent: 'AxleBot',
    ...over,
  };
}

function proxy(fetchImpl, over = {}, resolveHost = async () => ['93.184.216.34'], extra = {}) {
  const audit = new FakeAudit();
  const svc = new FirecrawlProxy({ config: cfg(over), fetchImpl, audit, resolveHost, ...extra });
  return { svc, audit };
}

function responded(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function upstream(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(init.body) : null,
      method: init?.method,
    });
    return handler(String(url), init, calls);
  };
  return { calls, fetchImpl };
}

function scrapeFetch(bodyFor) {
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  return upstream((url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    return responded(200, {
      success: true,
      data: {
        markdown: bodyFor(body),
        metadata: { title: 'Example', statusCode: 200, sourceURL: body.url },
      },
    });
  });
}

const principal = (slug, persona = 'main') => ({ kind: 'tenant', slug, persona });

test('flags: off without FIRECRAWL_ENABLED, URL required when on, http only in-cluster', () => {
  assert.equal(parseFirecrawlEnv({}).enabled, false);
  assert.equal(
    parseFirecrawlEnv({ FIRECRAWL_URL: 'http://firecrawl.platform.svc:3002' }).enabled,
    false,
  );
  assert.throws(
    () => parseFirecrawlEnv({ FIRECRAWL_ENABLED: 'true' }),
    /FIRECRAWL_URL is required/,
  );
  assert.throws(
    () => parseFirecrawlEnv({ FIRECRAWL_ENABLED: 'true', FIRECRAWL_URL: 'http://example.com' }),
    /in-cluster/,
  );
  const on = parseFirecrawlEnv({
    FIRECRAWL_ENABLED: 'true',
    FIRECRAWL_URL: 'http://firecrawl.platform.svc:3002',
    FIRECRAWL_API_KEY: 'secret',
  });
  assert.equal(on.enabled, true);
  assert.equal(on.apiPrefix, '/v2');
  assert.equal(DEFAULT_API_PREFIX, '/v2');
  assert.equal(isDeprecatedFirecrawlPrefix('/v1'), true);
  assert.equal(isDeprecatedFirecrawlPrefix('/v0'), true);
  assert.equal(isDeprecatedFirecrawlPrefix('/v2'), false);
  assert.equal(on.apiKey, 'secret');
  assert.equal(on.respectRobots, true);
  const pinnedV1 = parseFirecrawlEnv({
    FIRECRAWL_ENABLED: 'true',
    FIRECRAWL_URL: 'http://firecrawl.platform.svc:3002',
    FIRECRAWL_API_PREFIX: '/v1',
  });
  assert.equal(pinnedV1.apiPrefix, '/v1');
  assert.equal(isDeprecatedFirecrawlPrefix(pinnedV1.apiPrefix), true);
});

test('SSRF: private, loopback, link-local, metadata, and internal names are refused', () => {
  for (const url of [
    'http://127.0.0.1/',
    'http://10.1.2.3/latest',
    'http://192.168.1.1/',
    'http://172.16.0.1/',
    'http://169.254.169.254/computeMetadata/v1/',
    'http://localhost/',
    'http://metadata.google.internal/',
    'http://db.svc/',
    'http://redis.cluster.local/',
    'http://printer.local/',
    'http://user:pass@example.com/',
    'file:///etc/passwd',
    'http://2130706433/',
  ]) {
    assert.equal(classifyTarget(url).ok, false, url);
  }
  assert.equal(classifyTarget('https://example.com/a').ok, true);
  assert.equal(classifyTarget('http://172.32.0.1/').ok, true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('fd00::1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
});

test('a resolved private address is refused before Firecrawl is called', async () => {
  const { calls, fetchImpl } = scrapeFetch(() => 'nope');
  const { svc } = proxy(fetchImpl, {}, async () => ['10.0.0.5']);
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: PUBLIC },
        principal: principal('acme'),
      }),
    (err) => err.status === 400 && /private/.test(err.message),
  );
  assert.equal(calls.length, 0);
});

test('robots.txt disallow blocks the URL and an allow rule still fetches', async () => {
  const { calls, fetchImpl } = upstream((url, init) => {
    if (url.endsWith('/robots.txt')) {
      return responded(200, 'User-agent: *\nDisallow: /private\nAllow: /private/public\n');
    }
    const body = JSON.parse(init.body);
    return responded(200, {
      success: true,
      data: { markdown: body.url, metadata: { title: 'T', statusCode: 200 } },
    });
  });
  const { svc } = proxy(fetchImpl, { respectRobots: true });
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: 'https://example.com/private/x' },
        principal: principal('acme'),
      }),
    (err) => err.status === 403 && /robots/.test(err.message),
  );
  assert.equal(
    calls.some((call) => call.url.includes('/v2/scrape')),
    false,
  );
  const ok = await svc.handle({
    tool: 'web_scrape',
    slug: 'acme',
    args: { url: 'https://example.com/private/public' },
    principal: principal('acme'),
  });
  assert.ok(calls.some((call) => call.url.endsWith('/v2/scrape')));
  assert.match(ok.markdown, /private\/public/);
  assert.equal(
    robotsAllows(
      'User-agent: AxleBot\nDisallow: /\n\nUser-agent: *\nDisallow:\n',
      'https://example.com/',
      'AxleBot',
    ),
    false,
  );
});

test('public pages are cached across spokes; auth, cookies, and documents are not', async () => {
  const { calls, fetchImpl } = scrapeFetch(
    (body) => `body:${body.headers?.Authorization || 'public'}`,
  );
  const { svc, audit } = proxy(fetchImpl);
  const a = await svc.handle({
    tool: 'web_scrape',
    slug: 'acme',
    args: { url: PUBLIC },
    principal: principal('acme'),
  });
  const b = await svc.handle({
    tool: 'web_scrape',
    slug: 'beta',
    args: { url: `${PUBLIC}#frag` },
    principal: principal('beta'),
  });
  assert.equal(a.cached, false);
  assert.equal(b.cached, true);
  assert.equal(b.markdown, 'body:public');
  assert.equal(b.slug, 'beta');
  assert.equal(calls.length, 1);
  const authed = await svc.handle({
    tool: 'web_scrape',
    slug: 'acme',
    args: { url: PUBLIC, headers: { Authorization: 'Bearer spoke-secret' } },
    principal: principal('acme'),
  });
  assert.equal(authed.cached, false);
  assert.equal(authed.private, true);
  assert.equal(authed.markdown, 'body:Bearer spoke-secret');
  assert.equal(calls.at(-1).body.maxAge, 0);
  const again = await svc.handle({
    tool: 'web_scrape',
    slug: 'beta',
    args: { url: PUBLIC },
    principal: principal('beta'),
  });
  assert.equal(again.cached, true);
  assert.equal(again.markdown, 'body:public');
  assert.equal(calls.length, 2);
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: PUBLIC, document: 'secret file' },
        principal: principal('acme'),
      }),
    (err) => err.status === 400 && /document/.test(err.message),
  );
  assert.equal(cacheEligible('web_scrape', { url: PUBLIC, private: true }), false);
  assert.equal(
    cacheKey('web_scrape', { url: PUBLIC, onlyMainContent: true }),
    cacheKey('web_scrape', { url: `${PUBLIC}#x`, onlyMainContent: true }),
  );
  const hosts = audit.events.map((event) => event.data.host);
  assert.ok(hosts.every((host) => host === 'example.com'));
  assert.ok(audit.events.every((event) => !JSON.stringify(event).includes('spoke-secret')));
  assert.equal(svc.usageView('acme').pages, 2);
  assert.equal(svc.usageView('beta').pages, 0);
  assert.equal(svc.usageView('beta').cachedHits, 2);
});

test('rate limit and page budget are per spoke', async () => {
  const { fetchImpl } = scrapeFetch(() => 'page');
  const { svc } = proxy(fetchImpl, { ratePerMinute: 2, pagesPerDay: 1 });
  await svc.handle({
    tool: 'web_scrape',
    slug: 'acme',
    args: { url: PUBLIC },
    principal: principal('acme'),
  });
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: OTHER },
        principal: principal('acme'),
      }),
    (err) => err.status === 429 && /page budget/.test(err.message),
  );
  const other = await svc.handle({
    tool: 'web_scrape',
    slug: 'beta',
    args: { url: OTHER },
    principal: principal('beta'),
  });
  assert.equal(other.slug, 'beta');
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: PUBLIC },
        principal: principal('acme'),
      }),
    (err) => err.status === 429 && /rate limit/.test(err.message),
  );
});

test('crawl jobs stay on the spoke that started them, and a schedule does not run', async () => {
  const { calls, fetchImpl } = upstream((url, init) => {
    if (url.endsWith('/crawl') && init.method === 'POST') {
      return responded(201, { success: true, id: 'job-1' });
    }
    if (url.endsWith('/crawl/job-1')) {
      return responded(200, {
        success: true,
        status: 'completed',
        completed: 1,
        total: 1,
        data: [{ markdown: 'crawled', metadata: { sourceURL: PUBLIC, title: 'T' } }],
      });
    }
    return responded(500, {});
  });
  const { svc } = proxy(fetchImpl);
  const started = await svc.handle({
    tool: 'web_crawl',
    slug: 'acme',
    args: { url: PUBLIC, limit: 3 },
    principal: principal('acme'),
  });
  assert.equal(started.id, 'job-1');
  assert.equal(started.pages, 3);
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_crawl_status',
        slug: 'beta',
        args: { id: 'job-1' },
        principal: principal('beta'),
      }),
    (err) => err.status === 404,
  );
  const status = await svc.handle({
    tool: 'web_crawl_status',
    slug: 'acme',
    args: { id: 'job-1' },
    principal: principal('acme'),
  });
  assert.equal(status.status, 'completed');
  assert.equal(status.items[0].markdown, 'crawled');
  const schedule = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@daily' },
    principal: principal('acme'),
  });
  assert.equal(schedule.executed, false);
  assert.equal(schedule.todo, SCHEDULE_TODO);
  assert.equal(calls.filter((call) => call.url.endsWith('/crawl')).length, 1);
  const listed = svc.listSchedules('acme');
  assert.equal(listed.count, 1);
  assert.equal(svc.listSchedules('beta').count, 0);
});

test('routes: a tenant token reaches only its slug, and a disabled proxy is 503', async () => {
  const acme = mintTenantToken('acme');
  const beta = mintTenantToken('beta');
  const rows = {
    [acme.hash]: { id: 'acme', slug: 'acme', kind: 'tenant' },
    [beta.hash]: { id: 'beta', slug: 'beta', kind: 'tenant' },
  };
  const { fetchImpl } = scrapeFetch(() => 'from-upstream');
  const { svc } = proxy(fetchImpl);
  const tenants = { mustExist: async (slug) => ({ slug }) };
  const authenticator = createAuthenticator({
    hubToken: 'h'.repeat(48),
    lookupTenantToken: async (hash) => rows[hash] || null,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: new FakeAudit(),
        breakglass: {},
        firecrawl: svc,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, token, body) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-axle-persona': 'main',
      },
      body: JSON.stringify(body),
    });
  try {
    const denied = await post('/api/tenants/acme/web/scrape', beta.token, { url: PUBLIC });
    assert.equal(denied.status, 403);
    const ok = await post('/api/tenants/acme/web/scrape', acme.token, { url: PUBLIC });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.slug, 'acme');
    assert.equal(body.markdown, 'from-upstream');
    const off = new FirecrawlProxy({ config: cfg({ enabled: false, url: '' }) });
    const refused = createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: new FakeAudit(),
          breakglass: {},
          firecrawl: off,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
    await new Promise((resolve) => refused.listen(0, '127.0.0.1', resolve));
    const offRes = await fetch(
      `http://127.0.0.1:${refused.address().port}/api/tenants/acme/web/scrape`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${acme.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url: PUBLIC }),
      },
    );
    assert.equal(offRes.status, 503);
    refused.close();
  } finally {
    server.close();
  }
});

test('eval plan names the website-module comparison', () => {
  const text = readFileSync(
    new URL('../../../docs/evals/firecrawl-vs-web-fetch.eval.yaml', import.meta.url),
    'utf8',
  );
  for (const marker of [
    'website-module.eval.yaml',
    'web_fetch',
    'web_scrape',
    'tokens',
    'turns',
    'latency',
  ]) {
    assert.match(text, new RegExp(marker));
  }
});

test('v2 contracts: scrape, map, crawl, crawl_status, and extract (sync, async, and scrape-json fallback)', async () => {
  let extractPollCount = 0;
  const { calls, fetchImpl } = upstream((url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/v2/scrape') && init.method === 'POST') {
      const jsonFmt = Array.isArray(body?.formats)
        ? body.formats.find((f) => f && typeof f === 'object' && f.type === 'json')
        : null;
      if (jsonFmt) {
        return responded(200, {
          success: true,
          data: {
            json: { extractedFrom: body.url, prompt: jsonFmt.prompt },
            metadata: { title: 'Extracted', statusCode: 200, sourceURL: body.url },
          },
        });
      }
      return responded(200, {
        success: true,
        data: {
          markdown: '# Example Docs',
          links: ['https://example.com/a', 'https://example.com/b'],
          metadata: { title: 'Example', statusCode: 200, sourceURL: body.url },
        },
      });
    }
    if (url.endsWith('/v2/map') && init.method === 'POST') {
      return responded(200, {
        success: true,
        id: 'map-1',
        links: [
          { url: 'https://example.com/docs', title: 'Docs', description: 'Main docs' },
          { url: 'https://example.com/api', title: 'API' },
        ],
      });
    }
    if (url.endsWith('/v2/crawl') && init.method === 'POST') {
      return responded(200, {
        success: true,
        id: '01950000-0000-7000-8000-000000000001',
        url: 'http://firecrawl.platform.svc:3002/v2/crawl/01950000-0000-7000-8000-000000000001',
      });
    }
    if (url.endsWith('/v2/crawl/01950000-0000-7000-8000-000000000001') && init.method === 'GET') {
      return responded(200, {
        success: true,
        status: 'completed',
        completed: 1,
        total: 1,
        data: [{ markdown: 'crawled v2', metadata: { url: PUBLIC, title: 'V2 Page' } }],
      });
    }
    if (url.endsWith('/v2/extract') && init.method === 'POST') {
      if (body.prompt === 'sync') {
        return responded(200, { success: true, data: { pricing: 'free' } });
      }
      if (body.prompt === 'async') {
        return responded(200, { success: true, id: 'ext-async-1', urlTrace: [] });
      }
      return responded(404, {
        success: false,
        code: 'NOT_FOUND',
        error: 'POST /v2/extract is not a Firecrawl API endpoint.',
      });
    }
    if (url.endsWith('/v2/extract/ext-async-1') && init.method === 'GET') {
      extractPollCount += 1;
      if (extractPollCount === 1) {
        return responded(200, { success: true, status: 'processing', data: [] });
      }
      return responded(200, {
        success: true,
        status: 'completed',
        data: { asyncResult: true },
      });
    }
    return responded(500, { error: `unexpected ${init.method} ${url}` });
  });
  const { svc } = proxy(fetchImpl, {}, undefined, {
    sleep: async () => {},
    extractPollIntervalMs: 0,
  });

  // 1. web_scrape with cookies and links format
  const scraped = await svc.handle({
    tool: 'web_scrape',
    slug: 'acme',
    args: { url: PUBLIC, formats: ['markdown', 'links'], cookies: 'session=abc' },
    principal: principal('acme'),
  });
  assert.equal(scraped.markdown, '# Example Docs');
  assert.deepEqual(scraped.links, ['https://example.com/a', 'https://example.com/b']);
  assert.equal(scraped.private, true);
  assert.equal(calls[0].url, 'http://firecrawl.platform.svc:3002/v2/scrape');
  assert.equal(calls[0].body.maxAge, 0);
  assert.equal(calls[0].body.headers.Cookie, 'session=abc');
  assert.equal(calls[0].body.cookies, undefined);

  // 2. web_map normalizes v2 MapDocument[] links and does not send strict-rejected maxAge
  const mapped = await svc.handle({
    tool: 'web_map',
    slug: 'acme',
    args: {
      url: PUBLIC,
      limit: 10,
      search: 'docs',
      headers: { Authorization: 'Bearer map-secret' },
    },
    principal: principal('acme'),
  });
  assert.deepEqual(mapped.links, ['https://example.com/docs', 'https://example.com/api']);
  assert.equal(mapped.count, 2);
  assert.equal(mapped.private, true);
  const mapCall = calls.find((c) => c.url.endsWith('/v2/map'));
  assert.ok(mapCall);
  assert.equal(mapCall.body.maxAge, undefined);
  assert.equal(mapCall.body.ignoreCache, true);
  assert.equal(mapCall.body.useIndex, false);
  assert.equal(mapCall.body.headers.Authorization, 'Bearer map-secret');

  // 3. web_crawl sends maxDiscoveryDepth (not maxDepth) and puts maxAge/headers in scrapeOptions
  const crawled = await svc.handle({
    tool: 'web_crawl',
    slug: 'acme',
    args: {
      url: PUBLIC,
      limit: 5,
      maxDepth: 2,
      headers: { Authorization: 'Bearer crawl-secret' },
    },
    principal: principal('acme'),
  });
  assert.equal(crawled.id, '01950000-0000-7000-8000-000000000001');
  const crawlCall = calls.find((c) => c.url.endsWith('/v2/crawl'));
  assert.ok(crawlCall);
  assert.equal(crawlCall.body.maxDepth, undefined);
  assert.equal(crawlCall.body.maxDiscoveryDepth, 2);
  assert.equal(crawlCall.body.maxAge, undefined);
  assert.equal(crawlCall.body.headers, undefined);
  assert.equal(crawlCall.body.scrapeOptions.maxAge, 0);
  assert.equal(crawlCall.body.scrapeOptions.headers.Authorization, 'Bearer crawl-secret');

  // 4. web_crawl_status reads /v2/crawl/:id and falls back to metadata.url
  const status = await svc.handle({
    tool: 'web_crawl_status',
    slug: 'acme',
    args: { id: crawled.id },
    principal: principal('acme'),
  });
  assert.equal(status.status, 'completed');
  assert.equal(status.items[0].url, PUBLIC);
  assert.equal(status.items[0].markdown, 'crawled v2');

  // 5a. web_extract sync response puts private options inside scrapeOptions
  const extSync = await svc.handle({
    tool: 'web_extract',
    slug: 'acme',
    args: {
      urls: [PUBLIC],
      prompt: 'sync',
      schema: { type: 'object', properties: { pricing: { type: 'string' } } },
      headers: { Authorization: 'Bearer ext-secret' },
    },
    principal: principal('acme'),
  });
  assert.deepEqual(extSync.data, { pricing: 'free' });
  const extSyncCall = calls.find((c) => c.url.endsWith('/v2/extract') && c.body.prompt === 'sync');
  assert.equal(extSyncCall.body.maxAge, undefined);
  assert.equal(extSyncCall.body.scrapeOptions.maxAge, 0);
  assert.equal(extSyncCall.body.scrapeOptions.headers.Authorization, 'Bearer ext-secret');

  // 5b. web_extract async job response polls GET /v2/extract/:id
  const extAsync = await svc.handle({
    tool: 'web_extract',
    slug: 'acme',
    args: { urls: [PUBLIC], prompt: 'async' },
    principal: principal('acme'),
  });
  assert.deepEqual(extAsync.data, { asyncResult: true });
  assert.equal(extractPollCount, 2);

  // 5c. web_extract falls back to POST /v2/scrape json format when /v2/extract is removed (404)
  const extFallback = await svc.handle({
    tool: 'web_extract',
    slug: 'acme',
    args: { urls: [PUBLIC], prompt: 'fallback-json' },
    principal: principal('acme'),
  });
  assert.deepEqual(extFallback.data, { extractedFrom: PUBLIC, prompt: 'fallback-json' });

  // 5d. multi-URL web_extract fallback returns per-URL objects and respects private no-cache
  const extMulti = await svc.handle({
    tool: 'web_extract',
    slug: 'acme',
    args: {
      urls: [PUBLIC, OTHER],
      prompt: 'fallback-multi',
      cookies: 'sid=multi-secret',
    },
    principal: principal('acme'),
  });
  assert.equal(extMulti.private, true);
  assert.equal(extMulti.pages, 2);
  assert.deepEqual(extMulti.data, [
    { url: PUBLIC, data: { extractedFrom: PUBLIC, prompt: 'fallback-multi' } },
    { url: OTHER, data: { extractedFrom: OTHER, prompt: 'fallback-multi' } },
  ]);
  const multiScrapes = calls.filter(
    (c) =>
      c.url.endsWith('/v2/scrape') &&
      Array.isArray(c.body?.formats) &&
      c.body.formats[0]?.prompt === 'fallback-multi',
  );
  assert.equal(multiScrapes.length, 2);
  assert.ok(
    multiScrapes.every((c) => c.body.maxAge === 0 && c.body.headers.Cookie === 'sid=multi-secret'),
  );
});

test('upstream /v1 deprecation and removal responses produce structured actionable errors with secrets redacted', async () => {
  const apiKey = 'fc-super-secret-token-12345';
  const cases = [
    {
      name: 'HTTP 410 ENDPOINT_REMOVED from post-sunset Firecrawl',
      status: 410,
      body: {
        success: false,
        code: 'ENDPOINT_REMOVED',
        error: `/v1/scrape is deprecated. Use /v2/scrape instead. Bearer ${apiKey}`,
        replacement: '/v2/scrape',
      },
    },
    {
      name: 'HTTP 404 NOT_FOUND when /v1 routes are removed upstream',
      status: 404,
      body: {
        success: false,
        code: 'NOT_FOUND',
        error: 'POST /v1/scrape is not a Firecrawl API endpoint.',
      },
    },
    {
      name: 'HTTP 400 mentioning /v1 deprecation',
      status: 400,
      body: {
        success: false,
        error: '/v1/scrape is deprecated; migrate to /v2/scrape',
      },
    },
  ];
  for (const tc of cases) {
    const { svc } = proxy(async () => responded(tc.status, tc.body), { apiPrefix: '/v1', apiKey });
    assert.equal(svc.apiPrefixDeprecated, true, tc.name);
    await assert.rejects(
      () =>
        svc.handle({
          tool: 'web_scrape',
          slug: 'acme',
          args: { url: PUBLIC },
          principal: principal('acme'),
        }),
      (err) => {
        assert.equal(err.status, 502, tc.name);
        assert.match(err.message, /\/v1/, tc.name);
        assert.match(err.message, /\/v2/, tc.name);
        assert.match(err.message, /hubFirecrawl\.apiPrefix|FIRECRAWL_API_PREFIX/, tc.name);
        assert.equal(err.details?.code, 'firecrawl_api_deprecated', tc.name);
        assert.equal(err.details?.configuredApiPrefix, '/v1', tc.name);
        assert.equal(err.details?.recommendedApiPrefix, '/v2', tc.name);
        assert.equal(err.details?.upstreamStatus, tc.status, tc.name);
        assert.match(err.details?.hint || '', /fleet override/i, tc.name);
        const serialized = JSON.stringify({ message: err.message, details: err.details });
        assert.equal(serialized.includes(apiKey), false, `${tc.name} must redact apiKey`);
        return true;
      },
    );
  }

  // Unrelated 500 or 429 on /v1 is not misclassified as deprecation.
  const { svc: err500 } = proxy(async () => responded(500, { error: 'internal boom' }), {
    apiPrefix: '/v1',
  });
  await assert.rejects(
    () =>
      err500.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: PUBLIC },
        principal: principal('acme'),
      }),
    (err) => err.status === 502 && err.details?.code !== 'firecrawl_api_deprecated',
  );

  // Full HTTP route serializes structured deprecation details without leaking the API key.
  const acme = mintTenantToken('acme');
  const { svc: v1Svc } = proxy(
    async () =>
      responded(410, {
        success: false,
        code: 'ENDPOINT_REMOVED',
        error: `/v1/scrape is deprecated. Use /v2/scrape instead. Bearer ${apiKey}`,
        replacement: '/v2/scrape',
      }),
    { apiPrefix: '/v1', apiKey },
  );
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: { mustExist: async (slug) => ({ slug }) },
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: new FakeAudit(),
        breakglass: {},
        firecrawl: v1Svc,
      }),
      authenticator: createAuthenticator({
        hubToken: 'h'.repeat(48),
        lookupTenantToken: async (hash) =>
          hash === acme.hash ? { id: 'acme', slug: 'acme', kind: 'tenant' } : null,
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(
      `http://127.0.0.1:${server.address().port}/api/tenants/acme/web/scrape`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${acme.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ url: PUBLIC }),
      },
    );
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.code, 'firecrawl_api_deprecated');
    assert.equal(body.configuredApiPrefix, '/v1');
    assert.equal(body.recommendedApiPrefix, '/v2');
    assert.equal(body.upstreamStatus, 410);
    assert.equal(body.replacement, '/v2/scrape');
    assert.match(body.error, /FIRECRAWL_API_PREFIX/);
    assert.equal(JSON.stringify(body).includes(apiKey), false);
  } finally {
    server.close();
  }
});

test('header and cookie validation rejects CR-LF, NUL, non-strings, oversized values, and Cookie conflicts', async () => {
  const { calls, fetchImpl } = scrapeFetch(() => 'ok');
  const { svc } = proxy(fetchImpl);
  for (const args of [
    { url: PUBLIC, headers: { Authorization: 'Bearer a\r\nX-Injected: 1' } },
    { url: PUBLIC, headers: { Authorization: 'Bearer a\nb' } },
    { url: PUBLIC, headers: { Authorization: 'Bearer a\0b' } },
    { url: PUBLIC, cookies: 'sid=1\r\nX-Injected: 1' },
    { url: PUBLIC, cookies: 'sid=1\nb' },
    { url: PUBLIC, cookies: 'sid=1\0b' },
    { url: PUBLIC, cookies: 12345 },
    { url: PUBLIC, cookies: 'a'.repeat(2001) },
    { url: PUBLIC, headers: { cookie: 'a=1' }, cookies: 'b=2' },
    { url: PUBLIC, headers: { Cookie: 'a=1' }, cookies: 'b=2' },
  ]) {
    await assert.rejects(
      () =>
        svc.handle({
          tool: 'web_scrape',
          slug: 'acme',
          args,
          principal: principal('acme'),
        }),
      (err) => err.status === 400,
      JSON.stringify(args),
    );
  }
  assert.equal(calls.length, 0);
});

test('deprecation detection avoids false positives on /v2 and /v1 job-status 404s', async () => {
  // On /v2, an upstream 400/410 mentioning /v1 must never emit firecrawl_api_deprecated.
  const { svc: v2Svc } = proxy(
    async () =>
      responded(400, {
        success: false,
        error: 'The /v1/extract option was deprecated; use /v2/scrape instead.',
      }),
    { apiPrefix: '/v2' },
  );
  await assert.rejects(
    () =>
      v2Svc.handle({
        tool: 'web_scrape',
        slug: 'acme',
        args: { url: PUBLIC },
        principal: principal('acme'),
      }),
    (err) => err.status === 502 && err.details?.code !== 'firecrawl_api_deprecated',
  );

  // On /v1, a job-not-found 404 on GET /v1/crawl/:id must not be misclassified as deprecation.
  const { svc: v1Svc } = proxy(
    async (url, init) => {
      if (String(url).endsWith('/v1/crawl') && init?.method === 'POST') {
        return responded(200, { success: true, id: 'job-expired-1' });
      }
      return responded(404, { success: false, error: 'Job not found' });
    },
    { apiPrefix: '/v1' },
  );
  await v1Svc.handle({
    tool: 'web_crawl',
    slug: 'acme',
    args: { url: PUBLIC, limit: 2 },
    principal: principal('acme'),
  });
  await assert.rejects(
    () =>
      v1Svc.handle({
        tool: 'web_crawl_status',
        slug: 'acme',
        args: { id: 'job-expired-1' },
        principal: principal('acme'),
      }),
    (err) =>
      err.status === 502 &&
      err.details?.code !== 'firecrawl_api_deprecated' &&
      /Job not found/.test(err.message),
  );
});

test('extract poll 404 does not trigger scrape-json fallback and pollExtract enforces wall-clock deadline', async () => {
  const { calls, fetchImpl } = upstream((url, init) => {
    if (url.endsWith('/v2/extract') && init.method === 'POST') {
      return responded(200, { success: true, id: 'ext-gone-1' });
    }
    if (url.endsWith('/v2/extract/ext-gone-1') && init.method === 'GET') {
      return responded(404, { success: false, error: 'Extract job not found' });
    }
    return responded(200, { success: true, data: { json: { unexpected: true } } });
  });
  const { svc } = proxy(fetchImpl, {}, undefined, {
    sleep: async () => {},
    extractPollIntervalMs: 0,
  });
  await assert.rejects(
    () =>
      svc.handle({
        tool: 'web_extract',
        slug: 'acme',
        args: { urls: [PUBLIC], prompt: 'expired-poll' },
        principal: principal('acme'),
      }),
    (err) => err.status === 502 && /Extract job not found/.test(err.message),
  );
  assert.equal(
    calls.some((c) => c.url.endsWith('/v2/scrape')),
    false,
    'poll 404 must not re-scrape via /v2/scrape',
  );

  // Wall-clock deadline stops polling even before extractMaxPolls is reached.
  let clock = 1_000_000;
  let polls = 0;
  const { svc: deadlineSvc } = proxy(
    async (url, init) => {
      if (String(url).endsWith('/v2/extract') && init?.method === 'POST') {
        return responded(200, { success: true, id: 'ext-slow-1' });
      }
      polls += 1;
      clock += 600;
      return responded(200, { success: true, status: 'processing', data: [] });
    },
    {},
    undefined,
    {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      extractPollIntervalMs: 100,
      extractMaxPolls: 40,
      extractTimeoutMs: 1_000,
    },
  );
  await assert.rejects(
    () =>
      deadlineSvc.handle({
        tool: 'web_extract',
        slug: 'acme',
        args: { urls: [PUBLIC], prompt: 'slow-poll' },
        principal: principal('acme'),
      }),
    (err) => err.status === 502 && /timed out/i.test(err.message),
  );
  assert.ok(polls <= 2, `expected wall-clock timeout before maxPolls, got ${polls} polls`);
});
