// Scheduled crawl sweep: due rows run through the Firecrawl proxy, pages stay
// on that spoke, failures back off, and a spoke's concurrency and page budget
// cap how many start. No model is called.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { Directives, diagnosticFailedChecks, validateDirectiveInput } from '../src/directives.js';
import { FirecrawlProxy } from '../src/firecrawl.js';
import { backoffMs, FirecrawlScheduler, nextCronAt } from '../src/firecrawl-schedule.js';
import { FakeAudit } from './fakes.js';

const PUBLIC = 'https://example.com/docs';
const OTHER = 'https://example.com/other';
const T0 = Date.parse('2026-11-26T12:34:00.000Z');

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
    scheduleEnabled: true,
    scheduleConcurrency: 1,
    ...over,
  };
}

function responded(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function crawlUpstream({ statusFor = () => 'completed', markdown = 'crawled page' } = {}) {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init?.method, body });
    if (String(url).endsWith('/crawl') && init?.method === 'POST') {
      n += 1;
      return responded(200, { success: true, id: `job-${n}` });
    }
    const id = String(url).split('/').pop();
    return responded(200, {
      success: true,
      status: statusFor(id, calls),
      completed: 1,
      total: 1,
      data: [{ markdown, metadata: { sourceURL: body?.url || PUBLIC, title: 'Docs' } }],
    });
  };
  return { calls, fetchImpl };
}

function world(fetchImpl, over = {}, now = () => T0) {
  const audit = new FakeAudit();
  const svc = new FirecrawlProxy({
    config: cfg(over),
    fetchImpl,
    audit,
    now,
    resolveHost: async () => ['93.184.216.34'],
  });
  const scheduler = new FirecrawlScheduler({
    proxy: svc,
    now,
    concurrency: over.scheduleConcurrency,
    staleMs: over.staleMs,
  });
  return { svc, scheduler, audit };
}

const principal = (slug) => ({ kind: 'tenant', slug, persona: 'main' });

test('next cron is the following UTC slot, and backoff starts at one hour', () => {
  assert.equal(new Date(nextCronAt('@hourly', T0)).toISOString(), '2026-11-26T13:00:00.000Z');
  assert.equal(new Date(nextCronAt('@daily', T0)).toISOString(), '2026-11-27T00:00:00.000Z');
  assert.equal(new Date(nextCronAt('15 4 * * *', T0)).toISOString(), '2026-11-27T04:15:00.000Z');
  assert.equal(backoffMs(1), 60 * 60 * 1000);
  assert.equal(backoffMs(2), 2 * 60 * 60 * 1000);
  assert.equal(backoffMs(8), 24 * 60 * 60 * 1000);
});

test('a due schedule crawls through the proxy and stores pages for that spoke only', async () => {
  const { calls, fetchImpl } = crawlUpstream();
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, { maxReferences: 2 }, () => now);
  const schedule = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly', limit: 2 },
    principal: principal('acme'),
  });
  assert.equal(schedule.executed, false);
  assert.equal(schedule.status, 'scheduled');
  assert.equal(schedule.nextRunAt, '2026-11-26T13:00:00.000Z');
  assert.equal(calls.filter((call) => call.url.endsWith('/crawl')).length, 0);

  const early = await scheduler.tick();
  assert.deepEqual(early.started, []);

  now = Date.parse('2026-11-26T13:00:30.000Z');
  const ran = await scheduler.tick();
  assert.deepEqual(ran.started, [schedule.id]);
  assert.deepEqual(ran.stored, [schedule.id]);
  const crawlCalls = calls.filter(
    (call) => call.method === 'POST' && call.url.endsWith('/v2/crawl'),
  );
  assert.equal(crawlCalls.length, 1);
  assert.equal(crawlCalls[0].body.url, 'https://example.com/docs');
  assert.ok(calls.some((call) => call.method === 'GET' && call.url.includes('/v2/crawl/job-1')));
  assert.ok(calls.every((call) => !String(call.url).includes('/extract')));
  assert.equal(svc.cache.size, 0, 'scheduled pages are not written to the shared cache');

  const listed = svc.listReferences('acme');
  assert.equal(listed.count, 1);
  assert.equal(listed.items[0].pageCount, 1);
  assert.equal(listed.items[0].markdown, undefined);
  const full = svc.getReference('acme', listed.items[0].id);
  assert.equal(full.pages[0].markdown, 'crawled page');
  assert.equal(full.private, false);
  assert.equal(svc.listReferences('beta').count, 0);
  assert.throws(
    () => svc.getReference('beta', full.id),
    (err) => err.status === 404,
  );
  assert.equal(svc.usageView('acme').pages, 2);
  assert.equal(svc.usageView('beta').pages, 0);
  const row = svc.listSchedules('acme').items[0];
  assert.equal(row.executed, true);
  assert.equal(row.lastReferenceId, full.id);
  assert.equal(row.failures, 0);
  assert.equal(row.nextRunAt, '2026-11-26T14:00:00.000Z');
});

test('one spoke runs one scheduled crawl at a time; another spoke is not blocked', async () => {
  const { calls, fetchImpl } = crawlUpstream({ statusFor: () => 'scraping' });
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, {}, () => now);
  const first = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly' },
    principal: principal('acme'),
  });
  const second = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: OTHER, cron: '@hourly' },
    principal: principal('acme'),
  });
  const other = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'beta',
    args: { url: PUBLIC, cron: '@hourly' },
    principal: principal('beta'),
  });
  now = Date.parse('2026-11-26T13:00:30.000Z');
  const ran = await scheduler.tick();
  assert.equal(ran.started.length, 2);
  assert.ok(ran.skipped.some((row) => row.reason === 'concurrency' && row.slug === 'acme'));
  const posts = calls.filter((call) => call.method === 'POST' && call.url.endsWith('/crawl'));
  assert.equal(posts.length, 2);
  assert.equal(
    svc.scheduleById(first.id).status === 'running' ||
      svc.scheduleById(second.id).status === 'running',
    true,
  );
  assert.equal(
    [first, second, other].filter((row) => svc.scheduleById(row.id).status === 'running').length,
    2,
  );
});

test('a failed crawl backs off and does not retry inside the hour', async () => {
  const { calls, fetchImpl } = crawlUpstream({ statusFor: () => 'failed' });
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, {}, () => now);
  const schedule = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly' },
    principal: principal('acme'),
  });
  now = Date.parse('2026-11-26T13:00:30.000Z');
  await scheduler.tick();
  const row = svc.scheduleById(schedule.id);
  assert.equal(row.status, 'backoff');
  assert.equal(row.failures, 1);
  assert.equal(row.nextRunAt, now + backoffMs(1));
  assert.equal(svc.listReferences('acme').count, 0);
  const posts = () =>
    calls.filter((call) => call.method === 'POST' && call.url.endsWith('/crawl')).length;
  assert.equal(posts(), 1);
  now += 60_000;
  await scheduler.tick();
  assert.equal(posts(), 1);
  now = row.nextRunAt;
  await scheduler.tick();
  assert.equal(posts(), 2);
  assert.equal(svc.scheduleById(schedule.id).failures, 2);
});

test('a page-budget miss waits until the next UTC day and does not call Firecrawl', async () => {
  const { calls, fetchImpl } = crawlUpstream();
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, { pagesPerDay: 2 }, () => now);
  const schedule = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly', limit: 10 },
    principal: principal('acme'),
  });
  now = Date.parse('2026-11-26T13:00:30.000Z');
  const ran = await scheduler.tick();
  assert.ok(ran.skipped.some((row) => row.reason === 'budget'));
  assert.equal(calls.filter((call) => call.url.includes('/v2/crawl')).length, 0);
  assert.equal(svc.scheduleById(schedule.id).nextRunAt, Date.parse('2026-11-27T00:00:00.000Z'));
  assert.equal(svc.scheduleById(schedule.id).lastError, 'page budget');
});

test('a stale running claim is dropped without another crawl', async () => {
  const { calls, fetchImpl } = crawlUpstream({ statusFor: () => 'scraping' });
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, { staleMs: 1000 }, () => now);
  const schedule = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly' },
    principal: principal('acme'),
  });
  now = Date.parse('2026-11-26T13:00:30.000Z');
  await scheduler.tick();
  assert.equal(svc.scheduleById(schedule.id).status, 'running');
  now += 60_000;
  await scheduler.tick();
  assert.equal(svc.scheduleById(schedule.id).status, 'backoff');
  assert.equal(svc.scheduleById(schedule.id).lastError, 'stale');
  assert.equal(
    calls.filter((call) => call.method === 'POST' && call.url.endsWith('/crawl')).length,
    1,
  );
});

test('reference reads are the tenant token on its own slug', async () => {
  const { fetchImpl } = crawlUpstream();
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, {}, () => now);
  await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly' },
    principal: principal('acme'),
  });
  now = Date.parse('2026-11-26T13:00:30.000Z');
  await scheduler.tick();
  const acme = mintTenantToken('acme');
  const beta = mintTenantToken('beta');
  const rows = {
    [acme.hash]: { id: 'acme', slug: 'acme', kind: 'tenant' },
    [beta.hash]: { id: 'beta', slug: 'beta', kind: 'tenant' },
  };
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
  const id = svc.listReferences('acme').items[0].id;
  try {
    const denied = await fetch(`${base}/api/tenants/acme/web/references/${id}`, {
      headers: { authorization: `Bearer ${beta.token}` },
    });
    assert.equal(denied.status, 403);
    const ok = await fetch(`${base}/api/tenants/acme/web/references/${id}`, {
      headers: { authorization: `Bearer ${acme.token}` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.slug, 'acme');
    assert.equal(body.pages[0].markdown, 'crawled page');
    const missing = await fetch(`${base}/api/tenants/beta/web/references/${id}`, {
      headers: { authorization: `Bearer ${beta.token}` },
    });
    assert.equal(missing.status, 404);
  } finally {
    server.close();
  }
});

test('run-diagnostic accepts only the web-scrape check', () => {
  const ok = validateDirectiveInput({
    type: 'run-diagnostic',
    reason: 'probe the path',
    params: { checks: ['web-scrape'] },
  });
  assert.deepEqual(ok.params.checks, ['web-scrape']);
  assert.equal(
    validateDirectiveInput({ type: 'run-diagnostic', reason: 'probe', params: { anything: true } })
      .params.anything,
    true,
  );
  assert.throws(
    () =>
      validateDirectiveInput({
        type: 'run-diagnostic',
        reason: 'probe',
        params: { checks: ['restart'] },
      }),
    (err) => err.status === 400 && /web-scrape/.test(err.message),
  );
});

test('a scheduled crawl hitting deprecated /v1 backs off and records the /v2 migration hint', async () => {
  const fetchImpl = async () =>
    responded(410, {
      success: false,
      code: 'ENDPOINT_REMOVED',
      error: '/v1/crawl is deprecated. Use /v2/crawl instead.',
      replacement: '/v2/crawl',
    });
  let now = T0;
  const { svc, scheduler } = world(fetchImpl, { apiPrefix: '/v1' }, () => now);
  const schedule = await svc.handle({
    tool: 'web_crawl_schedule',
    slug: 'acme',
    args: { url: PUBLIC, cron: '@hourly' },
    principal: principal('acme'),
  });
  now = Date.parse('2026-11-26T13:00:30.000Z');
  await scheduler.tick();
  const row = svc.scheduleById(schedule.id);
  assert.equal(row.status, 'backoff');
  assert.equal(row.failures, 1);
  assert.match(row.lastError, /FIRECRAWL_API_PREFIX|hubFirecrawl\.apiPrefix/);
  assert.match(row.lastError, /\/v2/);
});

test('diagnosticFailedChecks and Directives.complete surface failed webScrape checks in audit', async () => {
  assert.deepEqual(diagnosticFailedChecks({ gateway: { health: 'ok' } }), []);
  assert.deepEqual(
    diagnosticFailedChecks({
      gateway: { health: 'ok' },
      webScrape: { ok: true, status: 200, pages: 1, markdownBytes: 50 },
    }),
    [],
  );
  assert.deepEqual(
    diagnosticFailedChecks({
      gateway: { health: 'ok' },
      webScrape: { ok: false, status: 502, pages: 0, markdownBytes: 0, error: 'deprecated' },
    }),
    ['web-scrape'],
  );
  assert.deepEqual(diagnosticFailedChecks({ gateway: { health: 'ok' }, webScrape: null }), [
    'web-scrape',
  ]);
  assert.deepEqual(diagnosticFailedChecks({ gateway: { health: 'ok' }, webScrape: false }), [
    'web-scrape',
  ]);

  let stored = {
    id: '00000000-0000-4000-8000-000000000042',
    slug: 'acme',
    type: 'run-diagnostic',
    lane: 'serial',
    reason: 'spoke firecrawl smoke',
    ticket: '',
    params: { checks: ['web-scrape'] },
    requester: 'human:admin@example.com',
    status: 'dispatched',
    result: null,
    progress: null,
    progressAt: null,
    createdAt: new Date(T0).toISOString(),
    dispatchedAt: new Date(T0).toISOString(),
    completedAt: null,
  };
  const pool = {
    query: async (sql, args) => {
      if (sql.includes('FROM directives WHERE slug = $1 AND id = $2')) {
        return { rows: [stored] };
      }
      if (sql.startsWith('UPDATE directives SET status = $3')) {
        stored = { ...stored, status: args[2], result: JSON.parse(args[3]) };
        return { rowCount: 1, rows: [] };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  const audit = new FakeAudit();
  const directives = new Directives({
    pool,
    kube: null,
    audit,
    k8sConfig: {
      namespacePrefix: 'tenant-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 60,
  });
  await directives.complete(
    'acme',
    stored.id,
    {
      status: 'done',
      result: {
        gateway: { health: 'ok' },
        webScrape: {
          ok: false,
          status: 502,
          pages: 0,
          markdownBytes: 0,
          error:
            'Firecrawl API prefix /v1 is deprecated upstream (HTTP 410); set hubFirecrawl.apiPrefix or FIRECRAWL_API_PREFIX to /v2',
        },
      },
    },
    { kind: 'tenant', slug: 'acme' },
  );
  const doneEvent = audit.events.find((e) => e.event === 'directive.done');
  assert.ok(doneEvent);
  assert.equal(doneEvent.data.checksOk, false);
  assert.deepEqual(doneEvent.data.failedChecks, ['web-scrape']);

  // Explicit checksOk: false with empty failedChecks must also stay fail-closed in audit.
  stored = {
    ...stored,
    id: '00000000-0000-4000-8000-000000000043',
    status: 'dispatched',
    result: null,
  };
  await directives.complete(
    'acme',
    stored.id,
    {
      status: 'done',
      result: { gateway: { health: 'ok' }, checksOk: false, failedChecks: [] },
    },
    { kind: 'tenant', slug: 'acme' },
  );
  const explicitFail = audit.events.find(
    (e) => e.event === 'directive.done' && e.subject === stored.id,
  );
  assert.ok(explicitFail);
  assert.equal(explicitFail.data.checksOk, false);
  assert.deepEqual(explicitFail.data.failedChecks, []);
});
