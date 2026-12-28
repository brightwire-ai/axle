// Tenant window spend (plan C23, PRD D7): LiteLLM spend-log rows attributed to a tenant (key alias
// tenant-<slug>[-suffix], tag tenant:<slug>, end-user slug) and to a persona (end_user agent:<id>,
// agent:/persona: tags, openclaw/<agentId> model alias), aggregated over a window with an optional
// persona or bw_correlation_id prefix filter. Stubbed LiteLLM; the route enforces cost:read or the
// tenant's own token; the sweep's window-spend hook clamps to the maximum window.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { formatHubSeatReadout } from '../../../tools/hub-seat-spend.mjs';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import {
  FleetSpend,
  gatewayJobTable,
  gatewaySeatTable,
  groupJobs,
  groupSpend,
  groupsFromRollup,
} from '../src/fleetspend.js';
import { scopesForRole } from '../src/scopes.js';
import {
  aggregateRollup,
  aggregateSpend,
  correlationOfRow,
  jobOfRow,
  keyAliasOfRow,
  normaliseRow,
  OTHER_KEY,
  parseSince,
  parseSpendQuery,
  personaOfRow,
  rollupRows,
  rowMatchesTenant,
  SPEND_CARDINALITY,
  SPEND_DEFAULTS,
  SpendClient,
} from '../src/spend.js';
import { FakeAudit } from './fakes.js';

const NOW = Date.parse('2026-09-22T12:00:00.000Z');
const iso = (h) => new Date(NOW - h * 3600_000).toISOString();
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const KEY = 'sk-' + 'l'.repeat(40);

// LiteLLM SpendLogs rows as `/spend/logs/ui` returns them (metadata sometimes a JSON string, tags sometimes a string).
const ROWS = [
  {
    request_id: 'r1',
    api_key: 'h1',
    spend: 0.012,
    total_tokens: 1200,
    prompt_tokens: 1000,
    completion_tokens: 200,
    startTime: iso(2),
    model: 'gemini-2.5-flash',
    user: 'canary',
    end_user: 'agent:sophia-marketing',
    request_tags: ['tenant:canary'],
    metadata: {
      user_api_key_alias: 'tenant-canary',
      spend_logs_metadata: { bw_correlation_id: 'sweep:canary:C01:1700000000000' },
    },
  },
  {
    request_id: 'r2',
    api_key: 'h2',
    spend: 0.005,
    total_tokens: 500,
    prompt_tokens: 400,
    completion_tokens: 100,
    startTime: iso(3),
    model: 'default',
    user: '',
    end_user: 'agent:unknown',
    request_tags: '["tenant:canary"]',
    metadata: JSON.stringify({ user_api_key_alias: 'tenant-canary-chat' }),
  },
  {
    request_id: 'r3',
    api_key: 'h3',
    spend: 9.5,
    total_tokens: 10,
    prompt_tokens: 5,
    completion_tokens: 5,
    startTime: iso(2),
    model: 'default',
    user: 'alpha',
    end_user: 'agent:sophia-marketing',
    request_tags: ['tenant:alpha'],
    metadata: { user_api_key_alias: 'tenant-alpha' },
  },
  {
    request_id: 'r4',
    api_key: 'h1',
    spend: 0.02,
    total_tokens: 100,
    prompt_tokens: 50,
    completion_tokens: 50,
    startTime: iso(5),
    model: 'gemini-2.5-pro',
    user: 'canary',
    end_user: 'mm:9oqxn39hm7y53n8izapgfdafja',
    request_tags: ['tenant:canary', 'agent:francisco_finance'],
    metadata: {
      user_api_key_alias: 'tenant-canary',
      bw_correlation_id: 'sweep:canary:C02:1700000000005',
    },
  },
  {
    request_id: 'r5',
    api_key: 'h1',
    spend: 0.003,
    total_tokens: 30,
    prompt_tokens: 20,
    completion_tokens: 10,
    startTime: iso(1),
    model: 'openclaw/sophia_marketing',
    user: 'canary',
    end_user: 'kc:sub-1',
    request_tags: [],
    metadata: { user_api_key_alias: 'tenant-canary' },
  },
  {
    request_id: 'r6',
    api_key: 'h9',
    spend: 0.5,
    total_tokens: 30,
    prompt_tokens: 20,
    completion_tokens: 10,
    startTime: iso(1),
    model: 'reviewer',
    user: '',
    end_user: '',
    request_tags: [],
    metadata: { user_api_key_alias: 'reviewer' },
  },
  {
    request_id: 'r7',
    api_key: 'h1',
    spend: 0.001,
    total_tokens: 1,
    prompt_tokens: 1,
    completion_tokens: 0,
    startTime: iso(40),
    model: 'default',
    user: 'canary',
    end_user: 'agent:sophia-marketing',
    request_tags: ['tenant:canary'],
    metadata: { user_api_key_alias: 'tenant-canary' },
  },
];

test('parseSince: ISO, durations, defaults; parseSpendQuery validates persona, correlation and the window', () => {
  assert.equal(parseSince('24h', NOW), NOW - 24 * 3600_000);
  assert.equal(parseSince('7d', NOW), NOW - 7 * 86400_000);
  assert.equal(parseSince('30m', NOW), NOW - 30 * 60_000);
  assert.equal(parseSince('2026-09-21T12:00:00Z', NOW), NOW - 24 * 3600_000);
  assert.equal(parseSince('', NOW), null);
  assert.throws(
    () => parseSince('yesterday', NOW),
    (e) => e.status === 400,
  );
  assert.throws(
    () => parseSince('2026-13-40', NOW),
    (e) => e.status === 400,
  );
  const q = (o) => new URLSearchParams(o);
  const w = parseSpendQuery(q({}), { now: NOW });
  assert.equal(w.sinceMs, NOW - SPEND_DEFAULTS.defaultWindowHours * 3600_000);
  assert.equal(w.untilMs, NOW);
  assert.equal(w.persona, null);
  assert.equal(w.correlation, null);
  const p = parseSpendQuery(
    q({ since: '48h', persona: 'Sophia_Marketing', correlation: 'sweep:canary:C01:' }),
    { now: NOW },
  );
  assert.equal(p.persona, 'sophia-marketing', 'persona normalised to the persona id');
  assert.equal(p.correlation, 'sweep:canary:C01:');
  assert.throws(
    () => parseSpendQuery(q({ persona: 'bad persona!' }), { now: NOW }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => parseSpendQuery(q({ correlation: 'a b' }), { now: NOW }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => parseSpendQuery(q({ since: '40d' }), { now: NOW, maxWindowDays: 31 }),
    (e) => e.status === 400 && /window/.test(e.message),
  );
  assert.throws(
    () => parseSpendQuery(q({ since: '1h', until: '2h' }), { now: NOW }),
    (e) => e.status === 400,
    'until before since',
  );
  assert.equal(
    parseSpendQuery(q({ since: '1h', until: iso(0.5) }), { now: NOW }).untilMs,
    NOW - 1800_000,
  );
});

test('attribution: tenant by key alias, tag or end-user slug; persona by end_user agent tag, request tag or openclaw/<agentId> model; correlation from either metadata place', () => {
  const rows = ROWS.map(normaliseRow);
  assert.ok(rowMatchesTenant(rows[0], 'canary'));
  assert.ok(
    rowMatchesTenant(rows[1], 'canary'),
    'chat key alias tenant-<slug>-chat and a JSON-string tag list',
  );
  assert.ok(!rowMatchesTenant(rows[2], 'canary'));
  assert.ok(rowMatchesTenant(rows[2], 'alpha'));
  assert.ok(!rowMatchesTenant(rows[5], 'canary'), 'the reviewer key belongs to no tenant');
  assert.ok(
    !rowMatchesTenant(
      normaliseRow({ metadata: { user_api_key_alias: 'tenant-canaryx' } }),
      'canary',
    ),
    'prefix match needs the dash',
  );
  assert.ok(
    !rowMatchesTenant(normaliseRow({ user: 'canary is great' }), 'canary'),
    'free text never resolves',
  );
  assert.equal(keyAliasOfRow(rows[1]), 'tenant-canary-chat');
  assert.equal(personaOfRow(rows[0]), 'sophia-marketing');
  assert.equal(personaOfRow(rows[1]), null, 'agent:unknown is unattributed');
  assert.equal(
    personaOfRow(rows[3]),
    'francisco-finance',
    'agent:<id> request tag wins over a human end-user tag; underscores normalised',
  );
  assert.equal(personaOfRow(rows[4]), 'sophia-marketing', 'openclaw/<agentId> model alias');
  assert.equal(
    personaOfRow(normaliseRow({ end_user: 'agent:cron:abc' })),
    null,
    'cron/heartbeat/subagent tags are not personas',
  );
  assert.equal(
    personaOfRow(normaliseRow({ end_user: 'agent:main' })),
    'main',
    'the chief of staff is a seat',
  );
  assert.equal(
    personaOfRow(normaliseRow({ end_user: 'mm:person' })),
    null,
    'a human tag is not a persona',
  );
  assert.equal(
    personaOfRow(
      normaliseRow({ metadata: { user_api_key_end_user_id: 'agent:mateo-reliability' } }),
    ),
    'mateo-reliability',
  );
  assert.equal(
    personaOfRow(normaliseRow({ metadata: { tags: ['agent:engineering'] } })),
    'engineering',
    'metadata tags count when request_tags is empty',
  );
  assert.equal(
    jobOfRow(
      normaliseRow({ request_tags: ['job:axle.hub.fleet-health'], end_user: 'agent:cron:x' }),
    ),
    'axle.hub.fleet-health',
  );
  assert.equal(jobOfRow(normaliseRow({ end_user: 'agent:main' })), null);
  assert.equal(correlationOfRow(rows[0]), 'sweep:canary:C01:1700000000000');
  assert.equal(correlationOfRow(rows[3]), 'sweep:canary:C02:1700000000005');
  assert.equal(correlationOfRow(rows[1]), null);
  assert.equal(
    correlationOfRow(normaliseRow({ request_tags: ['bw_correlation_id:sweep:x:y:1'] })),
    'sweep:x:y:1',
  );
});

test('aggregateSpend: window totals per tenant, byPersona with unattributed, byCorrelation, byKey; persona and correlation-prefix filters; rows outside the window are dropped', () => {
  const rows = ROWS.map(normaliseRow);
  const all = aggregateSpend(rows, { slug: 'canary', sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
  assert.equal(all.rows, 4, 'r7 is older than the window; r3 and r6 are other keys');
  assert.equal(all.windowSpendUsd, 0.04);
  assert.equal(all.requests, 4);
  assert.deepEqual(all.tokens, { prompt: 1470, completion: 360, total: 1830 });
  assert.deepEqual(all.byPersona['sophia-marketing'], { spendUsd: 0.015, requests: 2 });
  assert.deepEqual(all.byPersona['francisco-finance'], { spendUsd: 0.02, requests: 1 });
  assert.deepEqual(all.byPersona.unattributed, { spendUsd: 0.005, requests: 1 });
  assert.deepEqual(all.byCorrelation, {
    'sweep:canary:C01:1700000000000': { spendUsd: 0.012, requests: 1 },
    'sweep:canary:C02:1700000000005': { spendUsd: 0.02, requests: 1 },
  });
  assert.deepEqual(all.byKey, {
    'tenant-canary': { spendUsd: 0.035, requests: 3 },
    'tenant-canary-chat': { spendUsd: 0.005, requests: 1 },
  });
  assert.deepEqual(Object.keys(all.byModel).sort(), [
    'default',
    'gemini-2.5-flash',
    'gemini-2.5-pro',
    'openclaw/sophia_marketing',
  ]);
  const one = aggregateSpend(rows, {
    slug: 'canary',
    sinceMs: NOW - 24 * 3600_000,
    untilMs: NOW,
    persona: 'sophia-marketing',
  });
  assert.equal(one.windowSpendUsd, 0.015);
  assert.equal(one.requests, 2);
  assert.deepEqual(Object.keys(one.byPersona), ['sophia-marketing']);
  const corr = aggregateSpend(rows, {
    slug: 'canary',
    sinceMs: NOW - 24 * 3600_000,
    untilMs: NOW,
    correlation: 'sweep:canary:C02:',
  });
  assert.equal(corr.windowSpendUsd, 0.02);
  assert.equal(corr.requests, 1);
  const none = aggregateSpend(rows, { slug: 'nobody', sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
  assert.equal(none.windowSpendUsd, 0);
  assert.deepEqual(none.byPersona, {});
  assert.deepEqual(all.byJob, {});
});

test('hub seats: agent:main is a persona; a job tag lands in byJob and not in byPersona; human tags stay out', () => {
  const seat = (endUser, tags, spend, model) =>
    normaliseRow({
      request_id: endUser + spend,
      spend,
      total_tokens: 10,
      prompt_tokens: 8,
      completion_tokens: 2,
      startTime: iso(1),
      model,
      end_user: endUser,
      request_tags: ['tenant:hub', ...(tags || [])],
      metadata: { user_api_key_alias: 'hub-agents' },
    });
  const rows = [
    seat('agent:main', [], 1.5, 'kimi'),
    seat('agent:unknown', [], 0.2, 'kimi'),
    seat('agent:cron:old', ['job:axle.hub.fleet-health'], 0.4, 'leaf'),
    seat('agent:mateo-reliability', ['job:axle.hub.fleet-health'], 0.6, 'leaf'),
    seat('mm:human', [], 9, 'kimi'),
    seat('agent:engineering', [], 2, 'coder'),
    seat('agent:reviewer', [], 0.1, 'reviewer'),
    seat('agent:sonya-support', [], 0.3, 'default'),
    seat('agent:diego-deployment', [], 0.4, 'default'),
    seat('agent:miguel-model-ops', [], 0.5, 'default'),
    seat('agent:oauth-pilot', [], 0.7, 'default'),
  ];
  const out = aggregateSpend(rows, { slug: 'hub', sinceMs: NOW - 48 * 3600_000, untilMs: NOW });
  assert.equal(out.byPersona.main.spendUsd, 1.5);
  assert.equal(out.byPersona.unattributed.spendUsd, 9.6, 'unknown + job-only cron + the human tag');
  assert.equal(out.byPersona['axle.hub.fleet-health'], undefined, 'a job key is not a persona');
  assert.deepEqual(out.byJob['axle.hub.fleet-health'], { spendUsd: 1, requests: 2 });
  assert.equal(out.byPersona['mateo-reliability'].spendUsd, 0.6);
  for (const id of [
    'engineering',
    'reviewer',
    'sonya-support',
    'diego-deployment',
    'miguel-model-ops',
    'oauth-pilot',
  ]) {
    assert.ok(out.byPersona[id], id);
  }
  assert.equal(out.byPersona['mm:human'], undefined);
  assert.deepEqual(out.byUser['mm:human'], { spendUsd: 9, requests: 1 });
});

// ---------------------------------------------------------------------------
// Stubbed LiteLLM: records the bearer and query, pages the rows, optionally answers the plain array shape.
function fakeLitellm({ rows = ROWS, pageSize = 3, shape = 'ui', fail = null } = {}) {
  const calls = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push({
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      auth: req.headers.authorization || '',
    });
    if (fail) {
      res.writeHead(fail, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `nope ${KEY}` } }));
    }
    if (req.headers.authorization !== `Bearer ${KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Authentication Error' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (shape === 'array') return res.end(JSON.stringify(rows));
    const page = Number(url.searchParams.get('page') || 1);
    const size = Number(url.searchParams.get('page_size') || pageSize);
    const data = rows.slice((page - 1) * size, page * size);
    res.end(
      JSON.stringify({
        data,
        total: rows.length,
        page,
        page_size: size,
        total_pages: Math.ceil(rows.length / size),
      }),
    );
  });
  return {
    server,
    calls,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    stop() {
      server.close();
    },
  };
}

test('SpendClient: bearer key, /spend/logs/ui with the window as start_date/end_date, every page fetched, rows cached per window; a plain array answer and an upstream failure (no key echoed) are handled', async () => {
  const lm = fakeLitellm({ pageSize: 3 });
  const url = await lm.start();
  try {
    let t = NOW;
    const client = new SpendClient({ url, key: KEY, pageSize: 3, cacheSeconds: 60, now: () => t });
    assert.equal(client.enabled, true);
    const out = await client.windowSpend('canary', { sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
    assert.equal(out.slug, 'canary');
    assert.equal(out.windowSpendUsd, 0.04);
    assert.equal(out.since, new Date(NOW - 24 * 3600_000).toISOString());
    assert.equal(out.until, new Date(NOW).toISOString());
    assert.equal(out.truncated, false);
    assert.equal(lm.calls.length, 3, 'seven rows in pages of three');
    assert.ok(lm.calls.every((c) => c.path === '/spend/logs/ui' && c.auth === `Bearer ${KEY}`));
    assert.equal(lm.calls[0].query.start_date, '2026-09-21 12:00:00');
    assert.equal(lm.calls[0].query.end_date, '2026-09-22 12:00:00');
    assert.deepEqual(
      lm.calls.map((c) => c.query.page),
      ['1', '2', '3'],
    );
    const again = await client.windowSpend('alpha', { sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
    assert.equal(again.windowSpendUsd, 9.5, 'another tenant, same window: served from the cache');
    assert.equal(lm.calls.length, 3);
    t += 61_000;
    await client.windowSpend('canary', { sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
    assert.equal(lm.calls.length, 6, 'cache expired');
    assert.equal(JSON.stringify(out).includes(KEY), false);
  } finally {
    lm.stop();
  }
  const arr = fakeLitellm({ shape: 'array' });
  const url2 = await arr.start();
  try {
    const client = new SpendClient({
      url: url2,
      key: KEY,
      logsPath: '/spend/logs',
      now: () => NOW,
    });
    const out = await client.windowSpend('canary', { sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
    assert.equal(out.windowSpendUsd, 0.04);
    assert.equal(arr.calls.length, 1);
    assert.equal(arr.calls[0].path, '/spend/logs');
  } finally {
    arr.stop();
  }
  const bad = fakeLitellm({ fail: 500 });
  const url3 = await bad.start();
  try {
    const client = new SpendClient({ url: url3, key: KEY, now: () => NOW });
    await assert.rejects(
      client.windowSpend('canary', { sinceMs: NOW - 3600_000, untilMs: NOW }),
      (e) => e.status === 502 && !String(e.message).includes(KEY),
    );
  } finally {
    bad.stop();
  }
  const off = new SpendClient({ url: 'http://llm-proxy:4000', key: '' });
  assert.equal(off.enabled, false);
});

test('truncation: more pages than maxPages marks the answer truncated instead of failing', async () => {
  const lm = fakeLitellm({ pageSize: 2 });
  const url = await lm.start();
  try {
    const client = new SpendClient({ url, key: KEY, pageSize: 2, maxPages: 2, now: () => NOW });
    const out = await client.windowSpend('canary', { sinceMs: NOW - 24 * 3600_000, untilMs: NOW });
    assert.equal(out.truncated, true);
    assert.equal(lm.calls.length, 2);
  } finally {
    lm.stop();
  }
});

test('spendForSweep: the sweep hook returns a number, clamps the window to maxWindowDays and yields null when unconfigured', async () => {
  const lm = fakeLitellm();
  const url = await lm.start();
  try {
    const client = new SpendClient({ url, key: KEY, maxWindowDays: 31, now: () => NOW });
    const v = await client.spendForSweep('canary', new Date(NOW - 100 * 86400_000).toISOString());
    assert.equal(v, 0.041, 'r7 (40 h ago) is inside a 31-day window');
    assert.equal(
      lm.calls[0].query.start_date,
      new Date(NOW - 31 * 86400_000).toISOString().slice(0, 19).replace('T', ' '),
      'clamped to the maximum window',
    );
    assert.equal(
      await client.spendForSweep('canary', null),
      0.041,
      'no EPIC start: the maximum window',
    );
    assert.equal(await new SpendClient({ url, key: '' }).spendForSweep('canary', null), null);
  } finally {
    lm.stop();
  }
});

test('GET /api/tenants/:slug/spend: the tenant reads its own slug, another tenant is 403, cost:read personas read any, a persona without the scope is 403, bad query 400, unconfigured 503', async () => {
  const lm = fakeLitellm();
  const url = await lm.start();
  const canaryTok = mintTenantToken('canary');
  const alphaTok = mintTenantToken('alpha');
  const miguel = mintHubAgentToken('modelops');
  const mateo = mintHubAgentToken('reliability');
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const audit = new FakeAudit();
  async function withServer(svc, fn) {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit,
      breakglass: {},
      ...svc,
    });
    const authenticator = createAuthenticator({
      hubToken: 'H'.repeat(48),
      lookupTenantToken: async (hash) => {
        if (hash === canaryTok.hash) return { id: 't1', slug: 'canary' };
        if (hash === alphaTok.hash) return { id: 't2', slug: 'alpha' };
        if (hash === miguel.hash)
          return {
            id: 'a1',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'modelops',
            persona: 'modelops',
            scopes: scopesForRole('modelops'),
          };
        if (hash === mateo.hash)
          return {
            id: 'a2',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'reliability',
            persona: 'reliability',
            scopes: scopesForRole('reliability'),
          };
        return null;
      },
    });
    const server = createServer(
      createHandler({ router, authenticator, readiness: async () => true }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.close();
    }
  }
  const get = (base, path, token, persona) =>
    fetch(`${base}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        ...(persona ? { 'x-axle-persona': persona } : {}),
      },
    });
  try {
    const spend = new SpendClient({ url, key: KEY, now: () => NOW });
    await withServer({ spend }, async (base) => {
      const ok = await get(
        base,
        '/api/tenants/canary/spend?since=24h&persona=sophia-marketing',
        canaryTok.token,
        'sophia-marketing',
      );
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.slug, 'canary');
      assert.equal(body.persona, 'sophia-marketing');
      assert.equal(body.windowSpendUsd, 0.015);
      assert.equal(body.requests, 2);
      assert.equal(body.since, new Date(NOW - 24 * 3600_000).toISOString());
      assert.equal(JSON.stringify(body).includes(KEY), false);
      const all = await (await get(base, '/api/tenants/canary/spend', canaryTok.token)).json();
      assert.equal(all.windowSpendUsd, 0.04);
      assert.equal(all.persona, null);
      assert.ok(all.byPersona['francisco-finance']);
      assert.equal(
        (await get(base, '/api/tenants/canary/spend', alphaTok.token)).status,
        403,
        'a tenant token reads its own slug only',
      );
      assert.equal(
        (await get(base, '/api/tenants/canary/spend', miguel.token)).status,
        200,
        'cost:read (modelops) reads any tenant',
      );
      assert.equal(
        (await get(base, '/api/tenants/canary/spend', mateo.token)).status,
        403,
        'reliability has no cost:read',
      );
      assert.equal(
        (await get(base, '/api/tenants/canary/spend', 'H'.repeat(48))).status,
        200,
        'hub token',
      );
      assert.equal(
        (await get(base, '/api/tenants/canary/spend?since=nonsense', canaryTok.token)).status,
        400,
      );
      assert.equal(
        (await get(base, '/api/tenants/canary/spend?since=90d', canaryTok.token)).status,
        400,
        'window over the maximum',
      );
      assert.equal(
        (await get(base, '/api/tenants/canary/spend?persona=Bad%20Name', canaryTok.token)).status,
        400,
      );
      const ev = audit.events.find((e) => e.event === 'spend.read');
      assert.equal(ev.slug, 'canary');
      assert.equal(ev.actor, 'tenant:canary/sophia-marketing');
      assert.equal(ev.data.persona, 'sophia-marketing');
      assert.equal(ev.data.windowSpendUsd, 0.015);
    });
    await withServer({ spend: new SpendClient({ url, key: '' }) }, async (base) => {
      assert.equal((await get(base, '/api/tenants/canary/spend', canaryTok.token)).status, 503);
    });
    await withServer({}, async (base) => {
      assert.equal((await get(base, '/api/tenants/canary/spend', canaryTok.token)).status, 503);
    });
  } finally {
    lm.stop();
  }
});

test('SpendClient memory bound: small default pages; concurrent reads of one window share a walk; different windows walk one at a time', async () => {
  assert.equal(SPEND_DEFAULTS.pageSize, 20);
  assert.equal(SPEND_DEFAULTS.maxPages * SPEND_DEFAULTS.pageSize, 5000);
  const lm = fakeLitellm({ pageSize: 2 });
  const url = await lm.start();
  try {
    const client = new SpendClient({ url, key: KEY, pageSize: 2, cacheSeconds: 0, now: () => NOW });
    let active = 0;
    let peak = 0;
    const realFetchPage = client.fetchPage.bind(client);
    client.fetchPage = async (...a) => {
      active++;
      peak = Math.max(peak, active);
      try {
        return await realFetchPage(...a);
      } finally {
        active--;
      }
    };
    const w1 = { sinceMs: NOW - 24 * 3600_000, untilMs: NOW };
    const w2 = { sinceMs: NOW - 7 * 24 * 3600_000, untilMs: NOW };
    const [a, b, c] = await Promise.all([
      client.windowRollup(w1.sinceMs, w1.untilMs),
      client.windowRollup(w1.sinceMs, w1.untilMs),
      client.windowRollup(w2.sinceMs, w2.untilMs),
    ]);
    assert.equal(a, b, 'same window shares one walk');
    assert.equal(a.rows, undefined, 'the rollup does not materialise rows');
    assert.equal(c.rowsInWindow, a.rowsInWindow);
    assert.ok(
      a.cells.length > 0 &&
        a.cells.length <= SPEND_CARDINALITY.maxCells + SPEND_CARDINALITY.maxIdentities + 1,
    );
    assert.equal(peak, 1, 'never two pages in flight');
    assert.equal(client.stats.fetches, 2, 'two walks: one per window');
  } finally {
    lm.stop();
  }
});

const bounds = { sinceMs: NOW - 48 * 3600_000, untilMs: NOW };
const q = (extra = {}) => ({ slug: 'canary', ...bounds, ...extra });

function spendOf(body) {
  const { truncated, source, generatedAt, ...rest } = body;
  return rest;
}

test('rollup matches aggregateSpend on a small window, including persona and correlation filters', () => {
  const extra = [
    normaliseRow({
      request_id: 'meta',
      spend: 0.25,
      total_tokens: 4,
      prompt_tokens: 3,
      completion_tokens: 1,
      startTime: iso(1),
      model: 'default',
      request_tags: [],
      metadata: { user_api_key_metadata: { tenant: 'canary' } },
    }),
    normaliseRow({
      request_id: 'user',
      spend: 0.1,
      total_tokens: 2,
      prompt_tokens: 1,
      completion_tokens: 1,
      startTime: iso(1),
      model: 'default',
      user: 'canary',
      request_tags: ['job:canary.daily', 'bw_correlation_id:sweep:canary:C02:extra'],
    }),
    normaliseRow({
      request_id: 'same',
      spend: 0.2,
      total_tokens: 2,
      prompt_tokens: 1,
      completion_tokens: 1,
      startTime: iso(1),
      model: 'default',
      user: 'canary',
      end_user: 'agent:main',
      request_tags: ['tenant:canary', 'job:canary.daily'],
      metadata: {
        user_api_key_alias: 'tenant-canary',
        bw_correlation_id: 'sweep:canary:C02:1700000000099',
      },
    }),
    // Same seat, model and job as r1, different correlation: one cell, two correlation buckets.
    normaliseRow({
      request_id: 'r1b',
      spend: 0.008,
      total_tokens: 8,
      prompt_tokens: 5,
      completion_tokens: 3,
      startTime: iso(2),
      model: 'gemini-2.5-flash',
      user: 'canary',
      end_user: 'agent:sophia-marketing',
      request_tags: ['tenant:canary'],
      metadata: {
        user_api_key_alias: 'tenant-canary',
        spend_logs_metadata: { bw_correlation_id: 'sweep:canary:C01:again' },
      },
    }),
  ];
  const rows = [...ROWS.map(normaliseRow), ...extra];
  const rolled = rollupRows(rows, bounds);
  assert.ok(rolled.cells.length < rows.length, 'rows that share a seat, job and model merge');
  const weird = [
    normaliseRow({
      request_id: 'weird',
      spend: 2,
      total_tokens: 1,
      prompt_tokens: 1,
      completion_tokens: 0,
      startTime: iso(1),
      model: 'not a model',
      end_user: 'agent:main',
      request_tags: ['tenant:canary'],
      metadata: { user_api_key_alias: 'bad alias' },
    }),
  ];
  const bucketed = aggregateRollup(rollupRows(weird, bounds).cells, q());
  assert.equal(bucketed.windowSpendUsd, 2);
  assert.deepEqual(bucketed.byModel[OTHER_KEY], { spendUsd: 2, requests: 1 });
  assert.equal(bucketed.byModel['not a model'], undefined);
  assert.deepEqual(bucketed.byKey[OTHER_KEY], { spendUsd: 2, requests: 1 });
  assert.equal(
    rolled.cells.some((c) => c.messages || c.id),
    false,
  );
  for (const query of [
    q(),
    q({ persona: 'sophia-marketing' }),
    q({ correlation: 'sweep:canary:C02:' }),
    q({ slug: 'alpha' }),
    q({ slug: 'nobody' }),
  ]) {
    assert.deepEqual(
      aggregateRollup(rolled.cells, query),
      aggregateSpend(rows, query),
      JSON.stringify(query),
    );
  }
});

test('fleet spend from the rollup matches the row grouping, the seat table and the hub readout', async () => {
  const at = new Date(NOW - 3 * 3600_000).toISOString();
  const raw = [
    {
      request_id: 'a',
      spend: 4,
      total_tokens: 100,
      prompt_tokens: 80,
      completion_tokens: 20,
      startTime: at,
      model: 'kimi',
      end_user: 'agent:main',
      request_tags: ['agent:main'],
      metadata: { user_api_key_alias: 'hub-agents' },
    },
    {
      request_id: 'b',
      spend: 2,
      total_tokens: 40,
      prompt_tokens: 30,
      completion_tokens: 10,
      startTime: at,
      model: 'coder',
      end_user: 'agent:engineering',
      request_tags: ['agent:engineering'],
      metadata: { user_api_key_alias: 'hub-agents' },
    },
    {
      request_id: 'e',
      spend: 0.4,
      total_tokens: 10,
      prompt_tokens: 8,
      completion_tokens: 2,
      startTime: at,
      model: 'leaf',
      end_user: 'agent:mateo-reliability',
      request_tags: ['job:axle.hub.fleet-health'],
      metadata: { user_api_key_alias: 'hub-agents' },
    },
    {
      request_id: 'i',
      spend: 0.05,
      total_tokens: 5,
      prompt_tokens: 4,
      completion_tokens: 1,
      startTime: at,
      model: 'leaf',
      end_user: 'agent:cron:old',
      request_tags: ['job:axle.hub.fleet-health'],
      metadata: { user_api_key_alias: 'hub-agents' },
    },
    {
      request_id: 'r',
      spend: 8,
      total_tokens: 10,
      prompt_tokens: 8,
      completion_tokens: 2,
      startTime: at,
      model: 'kimi',
      end_user: 'agent:main',
      request_tags: [],
      metadata: { user_api_key_alias: 'runner-1' },
    },
    {
      request_id: 's',
      spend: 1.2,
      total_tokens: 12,
      prompt_tokens: 10,
      completion_tokens: 2,
      startTime: at,
      model: 'default',
      end_user: 'agent:sophia-marketing',
      request_tags: ['agent:sophia-marketing'],
      metadata: { user_api_key_alias: 'tenant-acme' },
    },
    {
      request_id: 's2',
      spend: 0.3,
      total_tokens: 6,
      prompt_tokens: 4,
      completion_tokens: 2,
      startTime: at,
      model: 'leaf',
      end_user: 'agent:main',
      request_tags: ['job:acme.daily'],
      metadata: { user_api_key_alias: 'tenant-acme' },
    },
    {
      request_id: 'chat',
      spend: 9,
      total_tokens: 9,
      prompt_tokens: 8,
      completion_tokens: 1,
      startTime: at,
      model: 'default',
      end_user: 'agent:sophia-marketing',
      request_tags: [],
      metadata: { user_api_key_alias: 'tenant-acme-chat' },
    },
  ];
  const rows = raw.map(normaliseRow);
  const slugs = ['acme', 'acme-labs', 'hub'];
  const opts = { slugs, hubSlug: 'hub', ...bounds };
  const rolled = rollupRows(rows, bounds);
  const projected = groupsFromRollup(rolled.cells, { slugs, hubSlug: 'hub' });
  const bySpend = (a, b) =>
    b.spendUsd - a.spendUsd ||
    String(a.persona || a.job).localeCompare(String(b.persona || b.job)) ||
    String(a.model || '').localeCompare(String(b.model || ''));
  assert.deepEqual([...projected.groups].sort(bySpend), [...groupSpend(rows, opts)].sort(bySpend));
  assert.deepEqual(
    [...projected.jobGroups].sort(bySpend),
    [...groupJobs(rows, opts)].sort(bySpend),
  );
  assert.deepEqual(
    gatewaySeatTable(projected.groups, { slugs, hubSlug: 'hub' }),
    gatewaySeatTable(groupSpend(rows, opts), { slugs, hubSlug: 'hub' }),
  );
  assert.deepEqual(
    gatewayJobTable(projected.jobGroups, { slugs, hubSlug: 'hub' }),
    gatewayJobTable(groupJobs(rows, opts), { slugs, hubSlug: 'hub' }),
  );

  const tenants = { list: async () => slugs.map((slug) => ({ slug, budgets: {} })) };
  const lm = fakeLitellm({ rows: raw, pageSize: 3 });
  const url = await lm.start();
  try {
    const now = () => NOW;
    const live = new FleetSpend({
      spend: new SpendClient({ url, key: KEY, pageSize: 3, now }),
      tenants,
      config: { hubSlug: 'hub' },
      now,
    });
    const legacy = new FleetSpend({
      spend: { enabled: true, rowsFor: async () => ({ rows, truncated: false, pages: 1 }) },
      tenants,
      config: { hubSlug: 'hub' },
      now,
    });
    const a = (await live.read('48h')).out;
    const b = (await legacy.read('48h')).out;
    assert.equal(a.source, 'spend-logs');
    assert.deepEqual(spendOf(a), spendOf(b));
    assert.equal(formatHubSeatReadout(a), formatHubSeatReadout(b));
    assert.equal(lm.calls.length, Math.ceil(raw.length / 3));
    const again = await live.read('48h');
    assert.equal(
      lm.calls.length,
      Math.ceil(raw.length / 3),
      'fleet cache and the rollup are not walked twice',
    );
    assert.equal(again.out.seats.length, a.seats.length);
  } finally {
    lm.stop();
  }
});

test('high-cardinality spend logs stay bounded, keep totals, and bucket overflow keys as other', async () => {
  // 250 pages is the production walk. Every row is unique on seat, model, job and correlation and
  // carries a prompt body, which is what blew the ~512 MB heap when the window was retained.
  const pageSize = 20;
  const pages = SPEND_DEFAULTS.maxPages + 1;
  const many = [];
  for (let i = 0; i < pages * pageSize; i++) {
    const day = i % 2 === 0 ? iso(1) : iso(30);
    many.push({
      request_id: `m${i}`,
      spend: 0.5,
      total_tokens: 10,
      prompt_tokens: 7,
      completion_tokens: 3,
      startTime: day,
      model: `model-${i}`,
      user: 'canary',
      end_user: `agent:seat-${i}`,
      request_tags: ['tenant:canary', `job:job-${i}`, `bw_correlation_id:corr-${i}`],
      metadata: { user_api_key_alias: 'tenant-canary', bw_correlation_id: `corr-${i}` },
      messages: [{ role: 'user', content: `PROMPT-SECRET-${i}-${'x'.repeat(2048)}` }],
    });
  }
  const kept = many.slice(0, SPEND_DEFAULTS.maxPages * pageSize);
  const rows = kept.map(normaliseRow);
  const old = aggregateSpend(rows, q());
  const lm = fakeLitellm({ rows: many, pageSize });
  const url = await lm.start();
  try {
    let t = NOW;
    const client = new SpendClient({
      url,
      key: KEY,
      pageSize,
      maxPages: SPEND_DEFAULTS.maxPages,
      cacheSeconds: 60,
      now: () => t,
    });
    let active = 0;
    let peak = 0;
    const realFetchPage = client.fetchPage.bind(client);
    client.fetchPage = async (...a) => {
      active++;
      peak = Math.max(peak, active);
      try {
        return await realFetchPage(...a);
      } finally {
        active--;
      }
    };
    const out = await client.windowSpend('canary', bounds);
    assert.equal(out.truncated, true);
    assert.equal(lm.calls.length, SPEND_DEFAULTS.maxPages);
    assert.equal(peak, 1, 'never two pages in flight');
    assert.equal(out.requests, old.requests);
    assert.equal(out.rows, old.rows);
    assert.equal(out.windowSpendUsd, old.windowSpendUsd);
    assert.deepEqual(out.tokens, old.tokens);
    const personaRequests = Object.values(out.byPersona).reduce((s, b) => s + b.requests, 0);
    assert.equal(personaRequests, out.requests, 'every request is in a named seat or other');
    assert.ok(out.byPersona[OTHER_KEY], 'seats past the cap fold into other');
    assert.equal(Object.keys(out.byPersona).length, SPEND_CARDINALITY.maxPersonas + 1);
    assert.ok(out.byModel[OTHER_KEY]);
    assert.equal(Object.keys(out.byModel).length, SPEND_CARDINALITY.maxModels + 1);
    assert.ok(out.byJob[OTHER_KEY]);
    assert.equal(Object.keys(out.byJob).length, SPEND_CARDINALITY.maxJobs + 1);
    assert.ok(out.byCorrelation[OTHER_KEY]);
    assert.equal(Object.keys(out.byCorrelation).length, SPEND_CARDINALITY.maxCorrelations + 1);
    const named = out.byPersona['seat-0'];
    assert.deepEqual(named, old.byPersona['seat-0'], 'a seat under the cap matches the old output');

    const rollup = await client.windowRollup(bounds.sinceMs, bounds.untilMs);
    assert.equal(lm.calls.length, SPEND_DEFAULTS.maxPages, 'same window does not walk again');
    assert.equal(rollup.rows, undefined);
    assert.ok(
      rollup.cells.length <= SPEND_CARDINALITY.maxCells + SPEND_CARDINALITY.maxIdentities + 1,
    );
    assert.ok(
      rollup.cells.length < kept.length / 10,
      `cells ${rollup.cells.length} must not track a row each`,
    );
    const cached = JSON.stringify([...client.cache.values()][0].value);
    assert.equal(cached.includes('PROMPT-SECRET'), false, 'prompt content is never cached');
    assert.equal(cached.includes('messages'), false);
    assert.ok(
      Buffer.byteLength(cached) < 256 * 1024,
      `cached rollup is ${Buffer.byteLength(cached)} bytes`,
    );

    t += 61_000;
    await client.windowSpend('canary', bounds);
    assert.equal(lm.calls.length, SPEND_DEFAULTS.maxPages * 2, 'cache expired');
  } finally {
    lm.stop();
  }

  // A wide seat x model x day grid hits the cell cap. Totals stay exact; the map does not.
  const wide = [];
  for (let p = 0; p < 40; p++) {
    for (let m = 0; m < 40; m++) {
      for (let d = 0; d < 2; d++) {
        wide.push(
          normaliseRow({
            request_id: `w${p}-${m}-${d}`,
            spend: 0.5,
            total_tokens: 4,
            prompt_tokens: 3,
            completion_tokens: 1,
            startTime: iso(d === 0 ? 1 : 20),
            model: `grid-model-${m}`,
            end_user: `agent:grid-seat-${p}`,
            request_tags: ['tenant:canary'],
            metadata: { user_api_key_alias: 'tenant-canary' },
          }),
        );
      }
    }
  }
  const wideOld = aggregateSpend(wide, q());
  const wideRoll = rollupRows(wide, bounds);
  const wideNew = aggregateRollup(wideRoll.cells, q());
  assert.equal(wide.length, 3200);
  assert.ok(
    wideRoll.cells.length <= SPEND_CARDINALITY.maxCells + SPEND_CARDINALITY.maxIdentities + 1,
  );
  assert.ok(wideRoll.cells.length < wide.length);
  assert.equal(wideNew.requests, wideOld.requests);
  assert.equal(wideNew.windowSpendUsd, wideOld.windowSpendUsd);
  assert.deepEqual(wideNew.tokens, wideOld.tokens);
});

test('SpendClient cache evicts expired windows and keeps a hard entry bound', async () => {
  const row = {
    request_id: 'one',
    spend: 0.5,
    total_tokens: 1,
    prompt_tokens: 1,
    completion_tokens: 0,
    startTime: iso(1),
    model: 'default',
    end_user: 'agent:main',
    request_tags: ['tenant:canary'],
    metadata: { user_api_key_alias: 'tenant-canary' },
  };
  const lm = fakeLitellm({ rows: [row], pageSize: 4 });
  const url = await lm.start();
  try {
    const client = new SpendClient({
      url,
      key: KEY,
      pageSize: 4,
      maxPages: 1,
      cacheSeconds: 3600,
      now: () => NOW,
    });
    for (let i = 0; i < SPEND_DEFAULTS.cacheMaxEntries + 4; i++) {
      await client.windowSpend('canary', {
        sinceMs: NOW - 24 * 3600_000,
        untilMs: NOW + i * 60_000,
      });
      assert.ok(client.cache.size <= SPEND_DEFAULTS.cacheMaxEntries);
    }
    assert.equal(client.cache.size, SPEND_DEFAULTS.cacheMaxEntries);
    const cached = JSON.stringify([...client.cache.values()]);
    assert.equal(cached.includes('"rows"'), false);
  } finally {
    lm.stop();
  }
});
