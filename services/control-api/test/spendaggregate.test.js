// Fleet spend from LiteLLM daily aggregates (`/user/daily/activity`, spendaggregate.js) instead of walking the
// spend logs: normalised rows (model x key joined to the key alias, `(all)` remainders), pagination with has_more
// and the page cap, the 60 s cache, coalesced concurrent reads, the deadline, no key in errors; FleetSpend on the
// aggregate (alias -> tenant, window -> UTC dates, rows columns = the fleet-spend manifest, persona unavailable)
// and its fallback to the spend logs when the aggregate fails.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  FLEET_SPEND_COLUMNS,
  FleetSpend,
  gatewayTenantOfAlias,
  groupAggregate,
  tenantOfKeyAlias,
  UNATTRIBUTED,
  windowDates,
} from '../src/fleetspend.js';
import { normaliseRow } from '../src/spend.js';
import {
  ALL_MODELS,
  metricsOf,
  rowsOfDay,
  SpendAggregate,
  tagEntriesOfDay,
} from '../src/spendaggregate.js';

const KEY = 'sk-admin-SECRET-0123456789abcdef';
const NOW = Date.parse('2026-10-08T09:30:00Z');
const m = (spend, requests = 1, tokens = 100) => ({
  spend,
  prompt_tokens: tokens / 2,
  completion_tokens: tokens / 2,
  total_tokens: tokens,
  successful_requests: requests,
  failed_requests: 0,
  api_requests: requests,
});

function day(date, { keys, models, total = null }) {
  const api_keys = Object.fromEntries(
    Object.entries(keys).map(([hash, [alias, spend, req]]) => [
      hash,
      { metrics: m(spend, req), metadata: { key_alias: alias, team_id: null, user_id: null } },
    ]),
  );
  const mods = Object.fromEntries(
    Object.entries(models).map(([name, perKey]) => [
      name,
      {
        metrics: m(Object.values(perKey || {}).reduce((a, [s]) => a + s, 0)),
        metadata: {},
        ...(perKey
          ? {
              api_key_breakdown: Object.fromEntries(
                Object.entries(perKey).map(([h, [s, r]]) => [h, { metrics: m(s, r) }]),
              ),
            }
          : {}),
      },
    ]),
  );
  const sum = Object.values(keys).reduce((a, [, s]) => a + s, 0);
  return {
    date,
    metrics: m(total ?? sum, 1),
    breakdown: {
      api_keys,
      models: mods,
      model_groups: {},
      providers: {},
      endpoints: {},
      entities: {},
      mcp_servers: {},
    },
  };
}

const PAGE1 = {
  results: [
    day('2026-10-07', {
      keys: {
        h1: ['tenant-acme', 3, 3],
        h2: ['hub-agents', 5, 2],
        h3: ['runner-abc123', 1, 1],
        h4: ['', 0.5, 1],
      },
      models: {
        'vertex_ai/gemini-2.5-flash': { h1: [2, 2], h2: [5, 2] },
        'anthropic/claude-sonnet': { h1: [1, 1], h3: [1, 1], h4: [0.5, 1] },
      },
    }),
  ],
  metadata: { total_spend: 13.5, total_api_requests: 9, page: 1, total_pages: 2, has_more: true },
};
const PAGE2 = {
  results: [
    day('2026-10-08', {
      keys: {
        h5: ['tenant-acme-labs', 2, 4],
        h6: ['tenant-acme-chat', 1, 1],
        h7: ['tenant-gone', 0.25, 1],
      },
      // claude-sonnet has no api_key_breakdown: h5's spend on it is only in h5's own total -> `(all)`.
      models: {
        'vertex_ai/gemini-2.5-flash': { h5: [1.5, 3], h6: [1, 1], h7: [0.25, 1] },
        'anthropic/claude-sonnet': null,
      },
      total: 3.25 + 0.75,
    }),
  ],
  metadata: { total_spend: 13.5, page: 2, total_pages: 2, has_more: false },
};

function fakeFetch(pages, { fail = null, delayMs = 0 } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.authorization });
    if (delayMs)
      await new Promise((r, j) => {
        const t = setTimeout(r, delayMs);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          j(init.signal.reason);
        });
      });
    if (fail) return fail(url);
    const page = Number(new URL(url).searchParams.get('page'));
    const body = pages[page - 1] ?? { results: [], metadata: { has_more: false } };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  fn.calls = calls;
  return fn;
}

const client = (fetch, opts = {}) =>
  new SpendAggregate({
    url: 'http://llm-proxy:4000/',
    key: KEY,
    fetch,
    now: opts.now || (() => NOW),
    ...opts,
  });

test('aggregate rows: model x key joined to the key alias; uncovered key spend and day spend become (all)', () => {
  const rows = rowsOfDay(PAGE1.results[0]);
  const find = (alias, model) => rows.find((r) => r.keyAlias === alias && r.model === model);
  assert.deepEqual(find('tenant-acme', 'vertex_ai/gemini-2.5-flash'), {
    day: '2026-10-07',
    keyAlias: 'tenant-acme',
    model: 'vertex_ai/gemini-2.5-flash',
    spendUsd: 2,
    requests: 2,
    tokens: 100,
    promptTokens: 50,
    completionTokens: 50,
  });
  assert.equal(find('hub-agents', 'vertex_ai/gemini-2.5-flash').spendUsd, 5);
  assert.equal(find('', 'anthropic/claude-sonnet').spendUsd, 0.5, 'an empty alias stays empty');
  assert.ok(!rows.some((r) => r.model === ALL_MODELS), 'fully covered day: no (all) rows');
  assert.equal(
    rows.reduce((a, r) => a + r.spendUsd, 0),
    9.5,
  );

  const rows2 = rowsOfDay(PAGE2.results[0]);
  const labsAll = rows2.find((r) => r.keyAlias === 'tenant-acme-labs' && r.model === ALL_MODELS);
  assert.deepEqual(
    [labsAll.spendUsd, labsAll.requests],
    [0.5, 1],
    'key total 2 minus 1.5 covered by models',
  );
  const dayAll = rows2.find((r) => r.keyAlias === '' && r.model === ALL_MODELS);
  assert.equal(dayAll.spendUsd, 0.75, 'day total 4 minus 3.25 covered by keys');
  assert.equal(
    Math.round(rows2.reduce((a, r) => a + r.spendUsd, 0) * 1e6) / 1e6,
    4,
    'rows add up to the day total',
  );

  // A model with no api_key_breakdown at all on a day: per-key totals under (all).
  const noBreak = rowsOfDay(
    day('2026-10-06', { keys: { k: ['tenant-acme', 7, 3] }, models: { x: null } }),
  );
  assert.deepEqual(
    noBreak.map((r) => [r.keyAlias, r.model, r.spendUsd, r.requests]),
    [['tenant-acme', ALL_MODELS, 7, 3]],
  );
  assert.deepEqual(rowsOfDay({ date: 'nope' }), []);
  assert.deepEqual(
    metricsOf({
      spend: '1.5',
      successful_requests: 2,
      failed_requests: 1,
      prompt_tokens: 3,
      completion_tokens: 4,
    }),
    {
      spendUsd: 1.5,
      requests: 3,
      tokens: 7,
      promptTokens: 3,
      completionTokens: 4,
      successfulRequests: 2,
      failedRequests: 1,
    },
  );
  const failedOnly = rowsOfDay({
    date: '2026-10-08',
    metrics: {
      spend: 0,
      total_tokens: 0,
      api_requests: 1,
      successful_requests: 0,
      failed_requests: 1,
    },
    breakdown: {
      api_keys: {
        h: {
          metrics: {
            spend: 0,
            total_tokens: 0,
            api_requests: 1,
            successful_requests: 0,
            failed_requests: 1,
          },
          metadata: { key_alias: 'tenant-acme' },
        },
      },
      models: {
        rerank: {
          metrics: {
            spend: 0,
            total_tokens: 0,
            api_requests: 1,
            successful_requests: 0,
            failed_requests: 1,
          },
          api_key_breakdown: {
            h: {
              metrics: {
                spend: 0,
                total_tokens: 0,
                api_requests: 1,
                successful_requests: 0,
                failed_requests: 1,
              },
            },
          },
        },
      },
    },
  });
  assert.deepEqual(
    failedOnly.find((r) => r.model === 'rerank'),
    {
      day: '2026-10-08',
      keyAlias: 'tenant-acme',
      model: 'rerank',
      spendUsd: 0,
      requests: 1,
      tokens: 0,
      failedRequests: 1,
      successfulRequests: 0,
    },
  );
  const spent = rowsOfDay(PAGE1.results[0]).find((r) => r.model === 'vertex_ai/gemini-2.5-flash');
  assert.equal(
    spent.failedRequests,
    undefined,
    'a successful row is not marked as a failed attempt',
  );
});

test('aggregate client: walks every page (has_more), admin key, UTC dates; caps pages and flags truncation', async () => {
  const fetch = fakeFetch([PAGE1, PAGE2]);
  const agg = client(fetch);
  const out = await agg.rowsFor('2026-10-07', '2026-10-08');
  assert.equal(out.pages, 2);
  assert.equal(out.truncated, false);
  assert.equal(out.totalSpendUsd, 13.5);
  assert.deepEqual([...new Set(out.rows.map((r) => r.day))], ['2026-10-07', '2026-10-08']);
  assert.equal(fetch.calls.length, 2);
  const u = new URL(fetch.calls[0].url);
  assert.equal(u.origin + u.pathname, 'http://llm-proxy:4000/user/daily/activity');
  assert.deepEqual(
    [u.searchParams.get('start_date'), u.searchParams.get('end_date'), u.searchParams.get('page')],
    ['2026-10-07', '2026-10-08', '1'],
  );
  assert.equal(fetch.calls[0].auth, `Bearer ${KEY}`);
  assert.ok(!JSON.stringify(out).includes(KEY));

  const endless = fakeFetch(
    Array.from({ length: 30 }, () => ({
      ...PAGE1,
      metadata: { page: 1, total_pages: 30, has_more: true },
    })),
  );
  const capped = await client(endless, { maxPages: 3 }).rowsFor('2026-10-01', '2026-10-08');
  assert.equal(capped.pages, 3);
  assert.equal(capped.truncated, true);
  assert.equal(endless.calls.length, 3);
  assert.equal(new SpendAggregate({}).enabled, false);
  await assert.rejects(
    new SpendAggregate({ url: 'http://x' }).rowsFor('2026-10-01', '2026-10-02'),
    (e) => e.status === 503 && /LITELLM_ADMIN_KEY/.test(e.message),
  );
  await assert.rejects(agg.rowsFor('2026-10-08', '2026-10-01'), (e) => e.status === 400);
});

test('aggregate client: cached 60 s per (start, end); concurrent identical reads share one walk', async () => {
  const clock = { t: NOW };
  const fetch = fakeFetch([PAGE1, PAGE2], { delayMs: 10 });
  const agg = client(fetch, { now: () => clock.t });
  const [a, b, c] = await Promise.all([
    agg.rowsFor('2026-10-07', '2026-10-08'),
    agg.rowsFor('2026-10-07', '2026-10-08'),
    agg.rowsFor('2026-10-07', '2026-10-08'),
  ]);
  assert.equal(fetch.calls.length, 2, 'one walk of two pages for three callers');
  assert.equal(a, b);
  assert.equal(b, c);
  await agg.rowsFor('2026-10-07', '2026-10-08');
  assert.equal(fetch.calls.length, 2, 'cached');
  await agg.rowsFor('2026-10-02', '2026-10-08');
  assert.equal(fetch.calls.length, 4, 'per range');
  clock.t += 61_000;
  await agg.rowsFor('2026-10-07', '2026-10-08');
  assert.equal(fetch.calls.length, 6, 'expired after 60 s');
});

test('aggregate client: errors and timeouts never carry the key; failures are not cached', async () => {
  const leaky = fakeFetch([], {
    fail: () => {
      throw new Error(`connect ECONNREFUSED with Bearer ${KEY}`);
    },
  });
  await assert.rejects(client(leaky).rowsFor('2026-10-07', '2026-10-08'), (e) => {
    assert.equal(e.status, 502);
    assert.ok(!e.message.includes(KEY), e.message);
    assert.ok(!JSON.stringify(e.details ?? {}).includes(KEY));
    return true;
  });
  const five = fakeFetch([], {
    fail: () => new Response(`{"error":"bad key ${KEY}"}`, { status: 500 }),
  });
  const agg = client(five);
  await assert.rejects(
    agg.rowsFor('2026-10-07', '2026-10-08'),
    (e) => e.status === 502 && /500/.test(e.message) && !e.message.includes(KEY),
  );
  await assert.rejects(agg.rowsFor('2026-10-07', '2026-10-08'));
  assert.equal(five.calls.length, 2, 'a failure is not cached');
  const slow = fakeFetch([PAGE1], { delayMs: 500 });
  await assert.rejects(
    client(slow, { timeoutMs: 30 }).rowsFor('2026-10-07', '2026-10-08'),
    (e) => e.status === 502 && /timed out/.test(e.message) && !e.message.includes(KEY),
  );
  const junk = fakeFetch([], { fail: () => new Response('<html>', { status: 200 }) });
  await assert.rejects(client(junk).rowsFor('2026-10-07', '2026-10-08'), (e) =>
    /non-JSON/.test(e.message),
  );
  assert.ok(!JSON.stringify(client(five).describe()).includes(KEY));
});

test('alias -> tenant (L1): tenant-<slug>[-suffix] longest first, other aliases the hub, no alias unattributed', () => {
  const order = ['acme-labs', 'acme', 'hub'];
  assert.equal(tenantOfKeyAlias('tenant-acme', order, 'hub'), 'acme');
  assert.equal(tenantOfKeyAlias('tenant-acme-chat', order, 'hub'), 'acme');
  assert.equal(tenantOfKeyAlias('tenant-acme-labs', order, 'hub'), 'acme-labs');
  assert.equal(tenantOfKeyAlias('tenant-acme-labs-chat', order, 'hub'), 'acme-labs');
  assert.equal(
    tenantOfKeyAlias('tenant-gone', order, 'hub'),
    'hub',
    'a slug no longer in the registry is the hub',
  );
  assert.equal(tenantOfKeyAlias('hub-agents', order, 'hub'), 'hub');
  assert.equal(tenantOfKeyAlias('runner-abc123', order, 'hub'), 'hub');
  assert.equal(tenantOfKeyAlias('', order, 'hub'), UNATTRIBUTED);
  assert.equal(tenantOfKeyAlias(null, order, 'hub'), UNATTRIBUTED);
  const groups = groupAggregate(
    [{ day: '2026-10-08', keyAlias: '', model: 'm', spendUsd: 1, requests: 1, tokens: 1 }],
    { slugs: order, hubSlug: 'hub' },
  );
  assert.deepEqual(groups[0], {
    tenant: UNATTRIBUTED,
    day: '2026-10-08',
    keyAlias: UNATTRIBUTED,
    model: 'm',
    persona: UNATTRIBUTED,
    spendUsd: 1,
    requests: 1,
    tokens: 1,
  });
});

test('window -> UTC dates: 24h = yesterday and today, 7d = 7 dates, 30d = 30 dates, all ending today', () => {
  assert.deepEqual(windowDates('24h', NOW), { start: '2026-10-07', end: '2026-10-08' });
  assert.deepEqual(windowDates('7d', NOW), { start: '2026-10-02', end: '2026-10-08' });
  assert.deepEqual(windowDates('30d', NOW), { start: '2026-09-09', end: '2026-10-08' });
  assert.deepEqual(windowDates('24h', Date.parse('2026-10-08T00:00:00Z')), {
    start: '2026-10-07',
    end: '2026-10-08',
  });
  assert.deepEqual(windowDates('7d', Date.parse('2026-03-02T23:59:59Z')), {
    start: '2026-02-24',
    end: '2026-03-02',
  });
  assert.throws(
    () => windowDates('90d', NOW),
    (e) => e.status === 400,
  );
});

// ---- FleetSpend on the aggregate ----

const REGISTRY = [
  { slug: 'acme', budgets: {} },
  { slug: 'acme-labs', budgets: { monthlyUsd: 40 } },
  { slug: 'hub', budgets: {} },
];
const tenantsFake = () => ({ list: async () => REGISTRY.map((t) => ({ ...t })) });
const llmbudget = {
  enabled: true,
  desired: async () => ({
    teams: [{ slug: 'acme', teamId: 'axle-tenant-acme', maxBudget: 100, alertPercent: 80 }],
    spokeSlugs: ['acme', 'acme-labs'],
  }),
  teamInfo: async (id) =>
    id === 'axle-tenant-acme' ? { max_budget: 100, spend: 120, budget_duration: '30d' } : null,
};
const llmproxy = {
  enabled: true,
  listKeyRows: async () => [
    { token: 'hash-1', key_alias: 'tenant-acme', max_budget: null, spend: 30 },
    {
      token: 'hash-3',
      key_alias: 'tenant-acme-labs',
      max_budget: 40,
      spend: 41,
      budget_duration: '30d',
    },
  ],
};

function rig({ aggFetch = fakeFetch([PAGE1, PAGE2]), spendEnabled = true } = {}) {
  const spend = {
    enabled: spendEnabled,
    calls: 0,
    rowsFor: async () => {
      spend.calls += 1;
      return {
        rows: [
          normaliseRow({
            request_id: '1',
            spend: 1.25,
            total_tokens: 10,
            startTime: '2026-10-08T08:00:00Z',
            model: 'm',
            end_user: 'agent:sophia',
            metadata: { user_api_key_alias: 'tenant-acme' },
          }),
        ],
        truncated: true,
        pages: 250,
      };
    },
  };
  const aggregate = aggFetch ? client(aggFetch) : null;
  const svc = new FleetSpend({
    spend,
    aggregate,
    tenants: tenantsFake(),
    llmproxy,
    llmbudget,
    config: { hubSlug: 'hub' },
    now: () => NOW,
  });
  return { svc, spend, aggFetch };
}

test('fleet spend on the aggregate: exact tenant totals, source aggregate, date range, persona unattributed', async () => {
  const { svc, spend, aggFetch } = rig();
  const { out } = await svc.read('24h');
  assert.equal(out.source, 'aggregate');
  assert.equal(spend.calls, 0, 'the spend logs are not walked');
  assert.deepEqual(out.dateRange, { start: '2026-10-07', end: '2026-10-08' });
  assert.equal(new URL(aggFetch.calls[0].url).searchParams.get('start_date'), '2026-10-07');
  assert.equal(out.since, '2026-10-07T00:00:00.000Z');
  assert.equal(out.until, new Date(NOW).toISOString());
  assert.equal(out.truncated, false);
  const by = Object.fromEntries(out.tenants.map((t) => [t.slug, t]));
  assert.equal(by.acme.spendUsd, 4, 'tenant-acme 3 + tenant-acme-chat 1');
  assert.deepEqual(Object.keys(by.acme.byKey).sort(), ['tenant-acme', 'tenant-acme-chat']);
  assert.deepEqual(by.acme.byModel['vertex_ai/gemini-2.5-flash'], {
    spendUsd: 3,
    requests: 3,
    tokens: 200,
    promptTokens: 100,
    completionTokens: 100,
  });
  assert.equal(by['acme-labs'].spendUsd, 2);
  assert.deepEqual(by['acme-labs'].byModel[ALL_MODELS], {
    spendUsd: 0.5,
    requests: 1,
    tokens: 0,
    promptTokens: 0,
    completionTokens: 0,
  });
  assert.equal(by.hub.spendUsd, 6.25, 'hub-agents 5 + runner 1 + tenant-gone 0.25');
  assert.equal(by[UNATTRIBUTED].spendUsd, 1.25, 'no-alias key 0.5 + day remainder 0.75');
  assert.equal(by[UNATTRIBUTED].budget, null);
  assert.equal(
    out.tenants.reduce((a, t) => a + t.spendUsd, 0),
    13.5,
    'equals metadata.total_spend',
  );
  assert.deepEqual(by.acme.byPersona, {
    [UNATTRIBUTED]: {
      spendUsd: 4,
      requests: 4,
      tokens: 300,
      promptTokens: 150,
      completionTokens: 150,
    },
  });
  assert.match(out.notes.persona, /no end_user/);
  assert.equal(out.unavailable.persona, undefined, 'an expected gap is a note, not an outage');
  assert.ok(out.groups.every((g) => g.persona === UNATTRIBUTED));
  // Budget, team and key-cap logic unchanged.
  assert.equal(by.acme.budget.hardStop, true);
  assert.equal(by['acme-labs'].budget.monthlyUsd, 40);
  assert.deepEqual(by['acme-labs'].budget.keyCapped, ['tenant-acme-labs']);
  assert.ok(!JSON.stringify(out).includes(KEY));
  await svc.read('24h');
  assert.equal(aggFetch.calls.length, 4, 'user activity and tag activity, cached per window');
  assert.ok(aggFetch.calls.some((c) => c.url.includes('/tag/daily/activity')));
  assert.ok(aggFetch.calls.some((c) => c.url.includes('/user/daily/activity')));
  const week = (await svc.read('7d')).out;
  assert.deepEqual(week.dateRange, { start: '2026-10-02', end: '2026-10-08' });
});

test('fleet spend rows on the aggregate: the fleet-spend manifest columns, persona unattributed', async () => {
  const manifest = JSON.parse(
    readFileSync(
      new URL('../../../docs/templates/datasets/fleet-spend/manifest.json', import.meta.url),
      'utf8',
    ),
  );
  assert.deepEqual(
    [...FLEET_SPEND_COLUMNS],
    manifest.columns.map((c) => c.name),
    'columns unchanged',
  );
  const { svc } = rig();
  const rows = svc.rows(await svc.read('30d'));
  assert.ok(rows.length >= 8);
  for (const r of rows) assert.deepEqual(Object.keys(r), [...FLEET_SPEND_COLUMNS]);
  assert.ok(rows.every((r) => r.persona === UNATTRIBUTED));
  const r = rows.find(
    (x) =>
      x.tenant === 'acme' && x.key_alias === 'tenant-acme' && x.model === 'anthropic/claude-sonnet',
  );
  assert.deepEqual(
    { day: r.day, usd: r.spend_usd, req: r.requests, budget: r.budget_usd, stop: r.hard_stop },
    { day: '2026-10-07', usd: 1, req: 1, budget: 100, stop: true },
  );
});

test('fleet spend falls back to the spend logs when the aggregate 500s; 503 when both are out', async () => {
  const five = fakeFetch([], { fail: () => new Response(`oops ${KEY}`, { status: 500 }) });
  const { svc, spend } = rig({ aggFetch: five });
  const { out } = await svc.read('24h');
  assert.equal(out.source, 'spend-logs');
  assert.equal(spend.calls, 1);
  assert.equal(out.dateRange, null);
  assert.equal(out.truncated, true, 'the spend-log truncation still shows');
  assert.match(out.unavailable.aggregate, /500/);
  assert.equal(out.notes.persona, undefined, 'spend logs carry personas');
  assert.equal(out.tenants.find((t) => t.slug === 'acme').byPersona.sophia.spendUsd, 1.25);
  assert.equal(
    out.since,
    new Date(NOW - 86_400_000).toISOString(),
    'spend logs keep the exact hours',
  );
  assert.ok(!JSON.stringify(out).includes(KEY), 'no key in the reason');

  const noLogs = rig({ aggFetch: five, spendEnabled: false }).svc;
  await assert.rejects(
    noLogs.read('24h'),
    (e) => e.status === 503 && /500/.test(e.details.reason) && !e.details.reason.includes(KEY),
  );
  const noneAtAll = rig({ aggFetch: null, spendEnabled: false }).svc;
  await assert.rejects(
    noneAtAll.read('24h'),
    (e) =>
      e.status === 503 &&
      /LITELLM_ADMIN_KEY/.test(e.details.reason) &&
      /LITELLM_SPEND_KEY/.test(e.details.reason),
  );
  const logsOnly = rig({ aggFetch: null }).svc;
  assert.equal((await logsOnly.read('24h')).out.source, 'spend-logs');
  assert.equal(
    (await logsOnly.read('24h')).out.unavailable.aggregate,
    undefined,
    'unconfigured aggregate is not a failure',
  );
});

test('fleet spend 48h: spend logs, hub-agents byPersona is the seat, jobs are not personas', async () => {
  const at = new Date(NOW - 3 * 3600_000).toISOString();
  const row = (id, endUser, tags, spend, model, alias = 'hub-agents') =>
    normaliseRow({
      request_id: id,
      spend,
      total_tokens: 100,
      startTime: at,
      model,
      end_user: endUser,
      request_tags: tags,
      metadata: { user_api_key_alias: alias },
    });
  const rows = [
    row('a', 'agent:main', ['agent:main'], 4, 'kimi'),
    row('b', 'agent:engineering', ['agent:engineering'], 2, 'coder'),
    row('c', 'agent:reviewer', ['agent:reviewer'], 1, 'reviewer'),
    row('d', 'agent:sonya-support', [], 0.5, 'default'),
    row('e', 'agent:mateo-reliability', ['job:axle.hub.fleet-health'], 0.4, 'leaf'),
    row('f', 'agent:diego-deployment', [], 0.3, 'default'),
    row('g', 'agent:miguel-model-ops', ['job:heartbeat'], 0.2, 'leaf'),
    row('h', 'agent:oauth-pilot', [], 0.1, 'default'),
    row('i', 'agent:cron:old', ['job:axle.hub.fleet-health'], 0.05, 'leaf'),
    row('j', 'agent:unknown', [], 9, 'kimi'),
    row('k', 'mm:human', ['agent:main'], 3, 'kimi'),
    row('r', 'agent:main', [], 8, 'kimi', 'runner-1'),
    row('s', 'agent:sophia-marketing', ['agent:sophia-marketing'], 1.2, 'default', 'tenant-acme'),
    row('s2', 'agent:main', ['job:acme.daily'], 0.3, 'leaf', 'tenant-acme'),
    row('chat', 'agent:sophia-marketing', [], 9, 'default', 'tenant-acme-chat'),
  ];
  const aggFetch = fakeFetch([PAGE1]);
  const spend = {
    enabled: true,
    calls: 0,
    rowsFor: async () => {
      spend.calls += 1;
      return { rows, truncated: false, pages: 1 };
    },
  };
  const svc = new FleetSpend({
    spend,
    aggregate: client(aggFetch),
    tenants: tenantsFake(),
    llmproxy,
    llmbudget,
    config: { hubSlug: 'hub' },
    now: () => NOW,
  });
  const { out } = await svc.read('48h');
  assert.equal(out.source, 'spend-logs');
  assert.equal(aggFetch.calls.length, 0, '48h does not read the daily aggregate');
  assert.equal(spend.calls, 1);
  assert.equal(out.since, new Date(NOW - 2 * 86_400_000).toISOString());
  assert.match(out.notes.persona, /48h reads spend logs/);
  const hub = out.tenants.find((t) => t.slug === 'hub');
  for (const id of [
    'main',
    'engineering',
    'reviewer',
    'sonya-support',
    'mateo-reliability',
    'diego-deployment',
    'miguel-model-ops',
    'oauth-pilot',
  ]) {
    assert.ok(hub.byPersona[id], id);
  }
  assert.equal(
    hub.byPersona.main.spendUsd,
    15,
    'hub-agents main, the human turn tagged agent:main, and the runner key',
  );
  assert.deepEqual(hub.byUser['mm:human'], { spendUsd: 3, requests: 1, tokens: 100 });
  assert.equal(hub.byPersona['axle.hub.fleet-health'], undefined);
  assert.equal(hub.byPersona.unattributed.spendUsd, 9.05);
  assert.deepEqual(hub.byJob['axle.hub.fleet-health'], {
    spendUsd: 0.45,
    requests: 2,
    tokens: 200,
  });
  assert.equal(hub.byJob.heartbeat.requests, 1);
  const main = out.seats.find((s) => s.tenant === 'hub' && s.persona === 'main');
  assert.equal(main.spendUsd, 7, 'the hub seat is the hub-agents key only');
  assert.equal(main.requests, 2);
  assert.equal(main.tokens, 200);
  assert.deepEqual(
    main.models.map((m) => m.model),
    ['kimi'],
  );
  const sophia = out.seats.find((s) => s.tenant === 'acme' && s.persona === 'sophia-marketing');
  assert.equal(sophia.spendUsd, 1.2, 'spoke gateway key, not the chat key');
  assert.equal(out.seats.find((s) => s.tenant === 'acme' && s.persona === 'main').spendUsd, 0.3);
  assert.equal(
    out.tenants.find((t) => t.slug === 'acme').byPersona['sophia-marketing'].spendUsd,
    10.2,
    'tenant total keeps the chat key',
  );
  assert.ok(
    out.jobs.some(
      (j) =>
        j.tenant === 'hub' &&
        j.job === 'axle.hub.fleet-health' &&
        j.persona === 'mateo-reliability',
    ),
  );
  assert.ok(
    out.jobs.some(
      (j) => j.tenant === 'hub' && j.job === 'axle.hub.fleet-health' && j.persona === UNATTRIBUTED,
    ),
  );
  assert.ok(
    out.jobs.some((j) => j.tenant === 'acme' && j.job === 'acme.daily' && j.persona === 'main'),
  );
  assert.equal(gatewayTenantOfAlias('tenant-acme-labs', ['acme', 'acme-labs'], 'hub'), 'acme-labs');
  assert.equal(gatewayTenantOfAlias('tenant-acme-chat', ['acme', 'acme-labs'], 'hub'), null);
  assert.equal(gatewayTenantOfAlias('hub-agents', ['acme'], 'hub'), 'hub');
  assert.equal(gatewayTenantOfAlias('runner-1', ['acme'], 'hub'), null);
  assert.equal((await rig().svc.read('24h')).out.notes.persona.includes('no end_user'), true);
});

test('fleet spend on the aggregate: tag daily activity fills byPersona, byJob and byUser; a bare tag read stays unattributed', async () => {
  const tagDay = {
    date: '2026-10-08',
    metrics: m(4, 4),
    breakdown: {
      entities: {
        'agent:sophia_marketing': {
          metrics: m(3, 3),
          api_key_breakdown: { h1: { metrics: m(3, 3), metadata: { key_alias: 'tenant-acme' } } },
        },
        'job:acme.daily': {
          metrics: m(1, 1),
          api_key_breakdown: { h1: { metrics: m(1, 1), metadata: { key_alias: 'tenant-acme' } } },
        },
        'human:kc:user-1': {
          metrics: m(3, 2),
          api_key_breakdown: { h1: { metrics: m(3, 2), metadata: { key_alias: 'tenant-acme' } } },
        },
        'agent:unknown': {
          metrics: m(9, 9),
          api_key_breakdown: { h1: { metrics: m(9, 9), metadata: { key_alias: 'tenant-acme' } } },
        },
        'agent:main': { metrics: m(5, 2), api_key_breakdown: { h2: { metrics: m(5, 2) } } },
        'tier:max': {
          metrics: m(0.12, 1),
          api_key_breakdown: {
            h1: { metrics: m(0.12, 1), metadata: { key_alias: 'tenant-acme' } },
          },
        },
        'cf_tier:complex': {
          metrics: m(2, 2),
          api_key_breakdown: { h1: { metrics: m(2, 2), metadata: { key_alias: 'tenant-acme' } } },
        },
      },
    },
  };
  assert.equal(
    tagEntriesOfDay(tagDay, { h2: 'hub-agents' }).find((e) => e.tag === 'agent:main').keyAlias,
    'hub-agents',
  );
  const tagPage = { results: [tagDay], metadata: { page: 1, total_pages: 1, has_more: false } };
  const fetch = fakeFetch([]);
  const orig = fetch;
  const split = async (url, init) => {
    orig.calls.push({ url: String(url), auth: init.headers.authorization });
    const u = new URL(url);
    const page = Number(u.searchParams.get('page'));
    const body = u.pathname.endsWith('/tag/daily/activity')
      ? page === 1
        ? tagPage
        : { results: [], metadata: { has_more: false } }
      : ([PAGE1, PAGE2][page - 1] ?? { results: [], metadata: { has_more: false } });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  split.calls = orig.calls;
  const { svc, spend } = rig({ aggFetch: split });
  const { out } = await svc.read('24h');
  assert.equal(out.source, 'aggregate');
  assert.equal(spend.calls, 0);
  assert.match(out.notes.persona, /tag daily activity/);
  assert.equal(out.unavailable.tags, undefined);
  const acme = out.tenants.find((t) => t.slug === 'acme');
  assert.equal(acme.spendUsd, 4, 'key and model totals stay on the user aggregate');
  assert.deepEqual(acme.byPersona['sophia-marketing'], {
    spendUsd: 3,
    requests: 3,
    tokens: 100,
    promptTokens: 50,
    completionTokens: 50,
  });
  assert.deepEqual(acme.byPersona[UNATTRIBUTED], { spendUsd: 1, requests: 1, tokens: 200 });
  assert.deepEqual(acme.byJob['acme.daily'], {
    spendUsd: 1,
    requests: 1,
    tokens: 100,
    promptTokens: 50,
    completionTokens: 50,
  });
  assert.deepEqual(acme.byUser['kc:user-1'], {
    spendUsd: 3,
    requests: 2,
    tokens: 100,
    promptTokens: 50,
    completionTokens: 50,
  });
  assert.equal(acme.byPersona.unknown, undefined);
  assert.deepEqual(
    acme.byTier,
    { max: { spendUsd: 0.12, requests: 1, tokens: 100, promptTokens: 50, completionTokens: 50 } },
    'tier:max lands in byTier; cf_tier: is not a tier tag',
  );
  const hub = out.tenants.find((t) => t.slug === 'hub');
  assert.equal(hub.byTier, undefined, 'no tier tag, no byTier');
  assert.deepEqual(hub.byPersona.main, {
    spendUsd: 5,
    requests: 2,
    tokens: 100,
    promptTokens: 50,
    completionTokens: 50,
  });
  assert.ok(hub.byPersona[UNATTRIBUTED].spendUsd > 0);
  assert.ok(
    out.groups.every((g) => g.persona === UNATTRIBUTED),
    'model groups stay unattributed so they are not summed with byPersona',
  );

  const down = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/tag/daily/activity')) return new Response('no', { status: 404 });
    return fakeFetch([PAGE1, PAGE2])(url, init);
  };
  down.calls = [];
  const failed = await rig({ aggFetch: down }).svc.read('24h');
  assert.equal(failed.out.source, 'aggregate');
  assert.match(failed.out.unavailable.tags, /404/);
  assert.match(failed.out.notes.persona, /no end_user/);
  assert.deepEqual(failed.out.tenants.find((t) => t.slug === 'acme').byPersona, {
    [UNATTRIBUTED]: {
      spendUsd: 4,
      requests: 4,
      tokens: 300,
      promptTokens: 150,
      completionTokens: 150,
    },
  });
});
