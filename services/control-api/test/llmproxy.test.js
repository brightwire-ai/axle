// LiteLLM management (llmproxy.js; docs/plan/llm-proxy-management-plan.md, PRD 12.1 policies): the fleet
// allowlist tier as source of truth (parse, validate, cache), readiness/liveliness only, the catalog stripped
// of credentials, keys without their token fields, managed/excluded aliases and drift, the reconciler (dry-run,
// apply with the full allowlist per drifted key, empty allowlist refused, alias filter, overlap 409, audit
// events without key material), the auto poll, the probe (validation, per-actor rate limit, redaction, audit)
// and the routes (503 unconfigured, scopes including the legacy ones, tenant tokens never).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import {
  ALIAS_RE,
  aliasGlobToRegExp,
  aliasIsManaged,
  LlmProxy,
  MODEL_RE,
  providerAccountMessage,
} from '../src/llmproxy.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const T0 = Date.parse('2026-09-24T09:00:00Z');
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ADMIN = 'sk-' + 'a'.repeat(40);
const URL_ = 'http://llm-proxy.test:4000';
const ALLOW_YAML = [
  '# Models tenant virtual keys may call.',
  '# The Control API mints keys from this list (PRD 12.1).',
  'models:',
  '  default:',
  '    - gemini-2.5-flash',
  '    - gemini-2.5-pro  # trailing comment',
  '    # Auto-router tier aliases',
  '    - simple',
  '    - text-embedding-005',
  '    - "claude-opus-4-8"',
  '    - gemini-2.5-flash',
  '    - bad model name!',
  '    - 1234',
  '  reviewer:',
  '    - reviewer',
  '',
].join('\n');
const ALLOW = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'simple',
  'text-embedding-005',
  'claude-opus-4-8',
];

/** Fleet repo stand-in: one file, a sha, a call counter, optional failure. */
function fakeGithub({ text = ALLOW_YAML, sha = 'sha-1' } = {}) {
  const gh = { calls: 0, text, sha, fail: null, missing: false };
  gh.getFile = async (repo, path, ref) => {
    gh.calls += 1;
    gh.last = { repo, path, ref };
    if (gh.fail) throw gh.fail;
    if (gh.missing) return null;
    return { text: gh.text, sha: gh.sha };
  };
  return gh;
}

/** LiteLLM stand-in: routes by method + path, records every call (bodies included), mutable key table. */
function fakeLitellm() {
  const st = {
    calls: [],
    keys: [
      {
        token: 'hash-tenant-canary',
        key_name: 'sk-...abcd',
        key_alias: 'tenant-canary',
        models: [
          'gemini-2.5-flash',
          'gemini-2.5-pro',
          'simple',
          'text-embedding-005',
          'claude-opus-4-8',
        ],
        max_budget: 100,
        spend: 12.5,
        budget_reset_at: '2026-10-01T00:00:00Z',
        expires: null,
        blocked: false,
        team_id: null,
        created_at: '2026-09-01T00:00:00Z',
        metadata: { tags: ['tenant:canary'] },
      },
      {
        token: 'hash-tenant-alpha',
        key_name: 'sk-...ef01',
        key_alias: 'tenant-alpha',
        models: ['gemini-2.5-flash', 'old-model'],
        max_budget: 50,
        spend: 1,
        budget_reset_at: null,
        expires: null,
        blocked: false,
        team_id: 't1',
        created_at: '2026-09-02T00:00:00Z',
      },
      {
        token: 'hash-hub-agents',
        key_name: 'sk-...2345',
        key_alias: 'hub-agents',
        models: ['gemini-2.5-flash'],
        max_budget: 200,
        spend: 40,
        blocked: false,
      },
      {
        token: 'hash-reviewer',
        key_name: 'sk-...6789',
        key_alias: 'reviewer',
        models: ['reviewer'],
        max_budget: 20,
        spend: 0.5,
        blocked: false,
      },
      {
        token: 'hash-runner',
        key_name: 'sk-...aaaa',
        key_alias: 'runner-abcdef12',
        models: ['coder'],
        max_budget: 6,
        spend: 0,
        expires: '2026-09-24T10:00:00Z',
        blocked: false,
      },
      {
        token: 'hash-noalias',
        key_name: 'sk-...bbbb',
        key_alias: null,
        models: [],
        max_budget: null,
        spend: 0,
        blocked: true,
      },
    ],
    models: [
      {
        model_name: 'gemini-2.5-flash',
        litellm_params: {
          model: 'vertex_ai/gemini-2.5-flash',
          vertex_project: 'p',
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          api_key: 'sk-' + 'v'.repeat(40),
          api_base: 'https://x',
        },
        model_info: {
          id: 'm1',
          input_cost_per_token: 0.0000003,
          output_cost_per_token: 0.0000025,
          max_input_tokens: 1048576,
          max_output_tokens: 65535,
          tenant_visible: true,
          litellm_provider: 'vertex_ai',
        },
      },
      {
        model_name: 'grok-4.6',
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        litellm_params: { model: 'xai/grok-4.6', api_key: 'xai-' + 'k'.repeat(40) },
        model_info: { id: 'm2', tenant_visible: false, litellm_provider: 'xai' },
      },
      {
        model_name: 'reviewer',
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        litellm_params: { model: 'gpt-5.5', aws_secret_access_key: 'AKIA' + 'Q'.repeat(16) },
        model_info: {
          id: 'm3',
          litellm_provider: 'openai',
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          description: 'token = "sk-' + 'z'.repeat(40) + '"',
        },
      },
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      { model_name: 'sk-' + 'w'.repeat(40), litellm_params: { model: 'openai/x' }, model_info: {} },
    ],
    health: {
      readiness: {
        status: 200,
        body: { status: 'connected', db: 'connected', litellm_version: '1.77.0', cache: null },
      },
      liveliness: { status: 200, body: "I'm alive!" },
    },
    chat: null, // override: {status, body} or a function
    failUpdate: null,
    fail: null,
  };
  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  st.fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    st.calls.push({
      method: init.method || 'GET',
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      auth: init.headers?.authorization || null,
      body,
    });
    if (st.fail) throw st.fail;
    if (u.pathname === '/health/readiness')
      return json(st.health.readiness.status, st.health.readiness.body);
    if (u.pathname === '/health/liveliness')
      return json(st.health.liveliness.status, st.health.liveliness.body);
    if (u.pathname === '/health')
      throw new Error('/health must never be called: it probes providers');
    if (init.headers?.authorization !== `Bearer ${ADMIN}`)
      return json(401, { error: 'Authentication Error' });
    if (u.pathname === '/model/info') return json(200, { data: st.models });
    if (u.pathname === '/key/list') {
      const size = Number(u.searchParams.get('size'));
      const page = Number(u.searchParams.get('page'));
      const start = (page - 1) * size;
      return json(200, {
        keys: st.keys.slice(start, start + size),
        total_count: st.keys.length,
        current_page: page,
        total_pages: Math.max(1, Math.ceil(st.keys.length / size)),
      });
    }
    if (u.pathname === '/key/update') {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (st.failUpdate && st.failUpdate(body))
        return json(500, { error: { message: `boom for ${body.key}` } });
      const k = st.keys.find((x) => x.token === body.key);
      if (!k) return json(404, { error: 'no such key' });
      k.models = [...body.models];
      return json(200, { key: body.key, models: k.models });
    }
    if (u.pathname === '/chat/completions') {
      if (typeof st.chat === 'function') return st.chat(body);
      if (st.chat) return json(st.chat.status, st.chat.body);
      return json(200, {
        id: 'chatcmpl-1',
        model: body.model,
        choices: [{ message: { role: 'assistant', content: 'pong' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
    }
    return json(404, { error: 'nope' });
  };
  return st;
}

function build({
  github = fakeGithub(),
  litellm = fakeLitellm(),
  config = {},
  clock = { t: T0 },
} = {}) {
  const audit = new FakeAudit();
  const svc = new LlmProxy({
    github,
    audit,
    fetchImpl: litellm.fetchImpl,
    now: () => clock.t,
    config: {
      url: URL_,
      adminKey: ADMIN,
      fleet: {
        repo: 'example-org/example-fleet',
        base: 'main',
        allowlistPath: 'policies/model-allowlist.yaml',
      },
      tier: 'default',
      managedAliases: ['tenant-*', 'hub-agents'],
      excludeAliases: ['reviewer'],
      syncMode: 'manual',
      syncSeconds: 300,
      probePerHour: 3,
      cacheSeconds: 60,
      hubSlug: 'hub',
      ...config,
    },
  });
  return { svc, audit, github, litellm, clock };
}

const noSecrets = (o) => {
  const text = JSON.stringify(o);
  assert.ok(
    !/hash-|sk-\.\.\.|key_name|"token"|"key":/.test(text),
    `key material leaked: ${text.slice(0, 200)}`,
  );
  assert.ok(!text.includes(ADMIN), 'admin key leaked');
  assert.ok(
    !text.includes('v'.repeat(40)) &&
      !text.includes('k'.repeat(40)) &&
      !text.includes('z'.repeat(40)) &&
      !text.includes('w'.repeat(40)),
    'provider credential leaked',
  );
};

test('config: llmProxy section defaults, lists, sync mode validation, clamps', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db', DB_PASSWORD: 'p' };
  const c = loadConfig(base).llmProxy;
  assert.equal(c.url, 'http://llm-proxy.platform.svc.cluster.local:4000');
  assert.equal(c.adminKey, '');
  assert.equal(c.allowlistPath, 'policies/model-allowlist.yaml');
  assert.equal(c.tier, 'default');
  assert.deepEqual(c.managedAliases, ['tenant-*', 'hub-agents']);
  assert.deepEqual(c.excludeAliases, ['reviewer']);
  assert.equal(c.syncMode, 'manual');
  assert.equal(c.syncSeconds, 300);
  assert.equal(c.probePerHour, 30);
  assert.equal(c.cacheSeconds, 60);
  const d = loadConfig({
    ...base,
    LLM_PROXY_URL: 'http://x:4000/',
    LITELLM_ADMIN_KEY: 'k',
    LLM_PROXY_SYNC_MODE: 'auto',
    LLM_PROXY_SYNC_SECONDS: '10',
    LLM_PROXY_PROBE_PER_HOUR: '0',
    LLM_PROXY_MANAGED_ALIASES: ' tenant-* , hub-agents,chat-*',
    LLM_PROXY_EXCLUDE_ALIASES: '',
    LLM_PROXY_ALLOWLIST_TIER: 'premium',
  }).llmProxy;
  assert.equal(d.url, 'http://x:4000');
  assert.equal(d.syncMode, 'auto');
  assert.equal(d.syncSeconds, 60, 'floor 60 s');
  assert.equal(d.probePerHour, 1, 'floor 1');
  assert.deepEqual(d.managedAliases, ['tenant-*', 'hub-agents', 'chat-*']);
  assert.deepEqual(
    d.excludeAliases,
    ['reviewer'],
    'an empty exclude list falls back to the default: the reviewer key is never blanked by omission',
  );
  assert.equal(d.tier, 'premium');
  assert.throws(() => loadConfig({ ...base, LLM_PROXY_SYNC_MODE: 'yes' }), /LLM_PROXY_SYNC_MODE/);
  // runners.llm keeps its own fields.
  assert.equal(loadConfig({ ...base, LITELLM_ADMIN_KEY: 'k' }).runners.llm.adminKey, 'k');
});

test('enabled / autoSync / managedAlias: admin key gates the routes; auto needs github and the fleet repo; exclude wins over *', () => {
  const { svc } = build();
  assert.equal(svc.enabled, true);
  assert.equal(svc.autoSync, false, 'manual mode');
  assert.equal(build({ config: { adminKey: '' } }).svc.enabled, false);
  assert.equal(build({ config: { syncMode: 'auto' } }).svc.autoSync, true);
  assert.equal(
    build({ github: null, config: { syncMode: 'auto' } }).svc.autoSync,
    false,
    'no allowlist source, no loop',
  );
  assert.equal(
    build({ config: { syncMode: 'auto', fleet: { repo: '', base: 'main' } } }).svc.autoSync,
    false,
  );
  assert.equal(svc.managedAlias('tenant-canary'), true);
  assert.equal(svc.managedAlias('tenant-canary-chat'), true);
  assert.equal(svc.managedAlias('hub-agents'), true);
  assert.equal(svc.managedAlias('hub-agents-2'), false);
  assert.equal(svc.managedAlias('reviewer'), false);
  assert.equal(svc.managedAlias('runner-abcdef12'), false);
  assert.equal(svc.managedAlias(null), false);
  assert.equal(
    aliasIsManaged('reviewer', ['*'], ['reviewer']),
    false,
    'reviewer excluded even under *',
  );
  assert.equal(aliasIsManaged('anything', ['*'], ['reviewer']), true);
  assert.equal(aliasIsManaged('tenant.x', ['tenant*'], []), true);
  assert.ok(
    aliasGlobToRegExp('a.b').test('a.b') && !aliasGlobToRegExp('a.b').test('aXb'),
    'dots are literal',
  );
  assert.ok(
    MODEL_RE.test('vertex_ai/gemini-2.5-flash') &&
      MODEL_RE.test('claude-opus-4-8') &&
      !MODEL_RE.test('bad model') &&
      !MODEL_RE.test('-x') &&
      !MODEL_RE.test('a'.repeat(81)),
  );
  assert.ok(ALIAS_RE.test('tenant-canary') && !ALIAS_RE.test('Tenant') && !ALIAS_RE.test('-x'));
});

test('allowlist: parses the tier through comments, dedupes, drops invalid names, caches for cacheSeconds, 503 without a source, 500 without the tier', async () => {
  const { svc, github, clock } = build();
  const a = await svc.allowlist();
  assert.deepEqual(a, {
    tier: 'default',
    models: ALLOW,
    path: 'policies/model-allowlist.yaml',
    sha: 'sha-1',
    fetchedAt: new Date(T0).toISOString(),
  });
  assert.deepEqual(github.last, {
    repo: 'example-org/example-fleet',
    path: 'policies/model-allowlist.yaml',
    ref: 'main',
  });
  a.models.push('mutated');
  clock.t += 30_000;
  const b = await svc.allowlist();
  assert.equal(github.calls, 1, 'cached');
  assert.deepEqual(b.models, ALLOW, 'cache is not mutable from outside');
  clock.t += 31_000;
  github.sha = 'sha-2';
  assert.equal((await svc.allowlist()).sha, 'sha-2');
  assert.equal(github.calls, 2, 'refetched after the cache expired');
  assert.equal(
    (await build({ config: { tier: 'reviewer' } }).svc.allowlist()).models[0],
    'reviewer',
  );
  await assert.rejects(
    build({ config: { tier: 'premium' } }).svc.allowlist(),
    (e) => e.status === 500 && /no tier premium/.test(e.message),
  );
  await assert.rejects(
    build({ github: null }).svc.allowlist(),
    (e) => e.status === 503 && /allowlist unavailable/.test(e.message),
  );
  const missing = fakeGithub();
  missing.missing = true;
  await assert.rejects(
    build({ github: missing }).svc.allowlist(),
    (e) => e.status === 503 && /allowlist unavailable/.test(e.message),
  );
  const failing = fakeGithub();
  failing.fail = new Error('github down');
  await assert.rejects(build({ github: failing }).svc.allowlist(), (e) => e.status === 503);
  await assert.rejects(
    build({ github: fakeGithub({ text: 'models: [' }) }).svc.allowlist(),
    (e) => e.status === 500 || e.status === 503,
  );
});

test('health: readiness and liveliness only, no auth first then the admin key on 401, unreachable reported not thrown', async () => {
  const { svc, litellm, clock } = build();
  const h = await svc.health();
  assert.deepEqual(h, {
    ready: true,
    live: true,
    readiness: { httpStatus: 200, status: 'connected', db: 'connected', litellmVersion: '1.77.0' },
    liveliness: { httpStatus: 200 },
    url: URL_,
    at: new Date(clock.t).toISOString(),
  });
  assert.deepEqual(
    litellm.calls.map((c) => `${c.method} ${c.path} ${c.auth ? 'auth' : 'anon'}`).sort(),
    ['GET /health/liveliness anon', 'GET /health/readiness anon'],
  );
  assert.ok(!litellm.calls.some((c) => c.path === '/health'), '/health is never called');
  litellm.calls.length = 0;
  litellm.health.readiness = { status: 401, body: { error: 'auth' } };
  const orig = litellm.fetchImpl;
  litellm.fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/health/readiness' && init.headers?.authorization)
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: 'connected', db: 'connected' }),
      };
    return orig(url, init);
  };
  const svc2 = new LlmProxy({
    github: fakeGithub(),
    audit: new FakeAudit(),
    fetchImpl: litellm.fetchImpl,
    now: () => T0,
    config: { url: URL_, adminKey: ADMIN },
  });
  const h2 = await svc2.health();
  assert.equal(h2.ready, true, 'retried with the admin key after 401');
  assert.equal(h2.readiness.litellmVersion, null);
  const down = fakeLitellm();
  down.fail = Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' });
  const h3 = await build({ litellm: down }).svc.health();
  assert.deepEqual(
    { ready: h3.ready, live: h3.live, rs: h3.readiness.httpStatus, ls: h3.liveliness.httpStatus },
    { ready: false, live: false, rs: null, ls: null },
  );
});

test('models: catalog stripped to typed fields, provider from the upstream prefix, allowlist membership, credentials never copied, sk- shapes redacted', async () => {
  const { svc, litellm } = build();
  const m = await svc.models();
  noSecrets(m);
  assert.equal(m.count, 4);
  assert.equal(m.allowlistTier, 'default');
  const flash = m.models.find((x) => x.name === 'gemini-2.5-flash');
  assert.deepEqual(flash, {
    name: 'gemini-2.5-flash',
    provider: 'vertex_ai',
    upstream: 'vertex_ai/gemini-2.5-flash',
    inAllowlist: true,
    costs: { inputPerToken: 0.0000003, outputPerToken: 0.0000025 },
    limits: { maxInputTokens: 1048576, maxOutputTokens: 65535 },
    tenantVisible: true,
  });
  const grok = m.models.find((x) => x.name === 'grok-4.6');
  assert.deepEqual(grok, {
    name: 'grok-4.6',
    provider: 'xai',
    upstream: 'xai/grok-4.6',
    inAllowlist: false,
    costs: null,
    limits: null,
    tenantVisible: false,
  });
  const rev = m.models.find((x) => x.name === 'reviewer');
  assert.equal(
    rev.provider,
    'openai',
    'model_info.litellm_provider when the upstream has no prefix',
  );
  assert.equal(rev.upstream, 'gpt-5.5');
  assert.ok(
    !('description' in rev) && !('aws_secret_access_key' in rev),
    'nothing but the typed fields',
  );
  assert.equal(Object.keys(flash).length, 7);
  const odd = m.models.find((x) => x.name.startsWith('[redacted') || x.name.startsWith('sk-'));
  assert.ok(
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    odd && odd.name.startsWith('[redacted:'),
    'a key-shaped alias is redacted on the way out',
  );
  assert.equal(litellm.calls.filter((c) => c.path === '/model/info')[0].auth, `Bearer ${ADMIN}`);
  // Allowlist unreadable: the catalog still answers, membership unknown.
  const { svc: noAllow } = build({ github: null });
  const m2 = await noAllow.models();
  assert.equal(m2.allowlistTier, null);
  assert.equal(m2.allowlistError, 'model allowlist unavailable');
  assert.equal(m2.models[0].inAllowlist, null);
  // Upstream failure -> 502 with the status, never the body.
  const bad = fakeLitellm();
  bad.models = null;
  const orig = bad.fetchImpl;
  bad.fetchImpl = async (url, init) =>
    new URL(url).pathname === '/model/info'
      ? {
          ok: false,
          status: 500,
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          json: async () => ({ error: 'internal ' + ADMIN }),
          text: async () => 'x',
        }
      : orig(url, init);
  await assert.rejects(
    build({ litellm: bad }).svc.models(),
    (e) =>
      e.status === 502 &&
      e.message === 'llm-proxy unavailable' &&
      e.details.upstream.status === 500 &&
      !JSON.stringify(e.details).includes(ADMIN),
  );
});

test('keys: paged listing, sorted by alias, token/key_name never returned, managed vs excluded vs unmanaged, drift against the allowlist', async () => {
  const { svc, litellm } = build();
  const k = await svc.keys();
  noSecrets(k);
  assert.equal(k.count, 6);
  assert.deepEqual(k.allowlist, { tier: 'default', count: 5, sha: 'sha-1' });
  assert.deepEqual(k.managedAliases, ['tenant-*', 'hub-agents']);
  assert.deepEqual(
    k.keys.map((x) => x.alias),
    ['hub-agents', 'reviewer', 'runner-abcdef12', 'tenant-alpha', 'tenant-canary', null],
  );
  const canary = k.keys.find((x) => x.alias === 'tenant-canary');
  assert.deepEqual(canary, {
    alias: 'tenant-canary',
    managed: true,
    models: ALLOW,
    modelCount: 5,
    maxBudget: 100,
    spend: 12.5,
    budgetResetAt: '2026-10-01T00:00:00.000Z',
    expires: null,
    blocked: false,
    teamId: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    drift: { missing: [], extra: [], inSync: true },
  });
  const alpha = k.keys.find((x) => x.alias === 'tenant-alpha');
  assert.deepEqual(alpha.drift, {
    missing: ['gemini-2.5-pro', 'simple', 'text-embedding-005', 'claude-opus-4-8'],
    extra: ['old-model'],
    inSync: false,
  });
  assert.equal(alpha.teamId, 't1');
  const reviewer = k.keys.find((x) => x.alias === 'reviewer');
  assert.equal(reviewer.managed, false);
  assert.equal(reviewer.drift, null, 'unmanaged keys carry no drift');
  const noalias = k.keys.find((x) => x.alias === null);
  assert.deepEqual(
    { managed: noalias.managed, blocked: noalias.blocked, maxBudget: noalias.maxBudget },
    { managed: false, blocked: true, maxBudget: null },
  );
  assert.deepEqual(
    litellm.calls.filter((c) => c.path === '/key/list').map((c) => c.query),
    [{ return_full_object: 'true', size: '100', page: '1' }],
  );
  // Paging: 250 keys -> 3 pages; the 20-page cap holds.
  const many = fakeLitellm();
  many.keys = Array.from({ length: 250 }, (_, i) => ({
    token: `h${i}`,
    key_alias: `tenant-${String(i).padStart(3, '0')}`,
    models: ALLOW,
  }));
  const { svc: big, litellm: bigL } = build({ litellm: many });
  assert.equal((await big.keys()).count, 250);
  assert.deepEqual(
    bigL.calls.filter((c) => c.path === '/key/list').map((c) => c.query.page),
    ['1', '2', '3'],
  );
  // Allowlist unreadable: keys still list, drift unknown.
  const k2 = await build({ github: null }).svc.keys();
  assert.equal(k2.allowlist.error, 'model allowlist unavailable');
  assert.equal(k2.keys.find((x) => x.alias === 'tenant-alpha').drift, null);
});

test('reconcile: dry-run posts nothing; apply posts the full allowlist per drifted key only; audit carries aliases and diffs, never tokens', async () => {
  const { svc, litellm, audit } = build();
  const principal = { kind: 'hub-agent', persona: 'miguel', scopes: ['llmproxy:reconcile'] };
  const dry = await svc.reconcile({ dryRun: true }, principal);
  noSecrets(dry);
  assert.deepEqual(
    {
      dryRun: dry.dryRun,
      tier: dry.tier,
      allowlistCount: dry.allowlistCount,
      sha: dry.sha,
      checked: dry.checked,
      changed: dry.changed,
      failed: dry.failed,
    },
    {
      dryRun: true,
      tier: 'default',
      allowlistCount: 5,
      sha: 'sha-1',
      checked: 3,
      changed: 2,
      failed: 0,
    },
  );
  assert.deepEqual(
    dry.keys.map((k) => k.alias),
    ['hub-agents', 'tenant-alpha', 'tenant-canary'],
    'reviewer, runner and alias-less keys are never checked',
  );
  assert.deepEqual(
    dry.keys.find((k) => k.alias === 'tenant-alpha'),
    {
      alias: 'tenant-alpha',
      changed: true,
      added: ['gemini-2.5-pro', 'simple', 'text-embedding-005', 'claude-opus-4-8'],
      removed: ['old-model'],
    },
  );
  assert.deepEqual(
    dry.keys.find((k) => k.alias === 'tenant-canary'),
    { alias: 'tenant-canary', changed: false, added: [], removed: [] },
  );
  assert.equal(
    litellm.calls.filter((c) => c.path === '/key/update').length,
    0,
    'dry-run never writes',
  );
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, 'llmproxy.reconciled');
  assert.deepEqual(audit.events[0].data, {
    dryRun: true,
    auto: false,
    checked: 3,
    changed: 2,
    failed: 0,
    tier: 'default',
    sha: 'sha-1',
    aliases: ['hub-agents', 'tenant-alpha'],
  });
  assert.equal(audit.events[0].actor, 'hub-agent:miguel');
  audit.events.length = 0;

  const out = await svc.reconcile({}, principal);
  noSecrets(out);
  assert.deepEqual(
    { dryRun: out.dryRun, checked: out.checked, changed: out.changed, failed: out.failed },
    { dryRun: false, checked: 3, changed: 2, failed: 0 },
  );
  const updates = litellm.calls.filter((c) => c.path === '/key/update');
  assert.deepEqual(
    updates.map((c) => c.body).sort((a, b) => a.key.localeCompare(b.key)),
    [
      { key: 'hash-hub-agents', models: ALLOW },
      { key: 'hash-tenant-alpha', models: ALLOW },
    ],
    'the token is used in-process for /key/update and nowhere else',
  );
  assert.ok(updates.every((c) => c.auth === `Bearer ${ADMIN}`));
  assert.deepEqual(litellm.keys.find((k) => k.key_alias === 'tenant-alpha').models, ALLOW);
  assert.deepEqual(
    litellm.keys.find((k) => k.key_alias === 'reviewer').models,
    ['reviewer'],
    'reviewer untouched',
  );
  assert.deepEqual(
    litellm.keys.find((k) => k.key_alias === 'runner-abcdef12').models,
    ['coder'],
    'unmanaged untouched',
  );
  assert.equal(
    litellm.keys.find((k) => k.key_alias === 'tenant-alpha').max_budget,
    50,
    'only models are sent; budgets stay',
  );
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['llmproxy.key.updated', 'llmproxy.key.updated', 'llmproxy.reconciled'],
  );
  const upd = audit.events.find((e) => e.subject === 'tenant-alpha');
  assert.deepEqual(upd.data, {
    alias: 'tenant-alpha',
    added: ['gemini-2.5-pro', 'simple', 'text-embedding-005', 'claude-opus-4-8'],
    removed: ['old-model'],
    tier: 'default',
    sha: 'sha-1',
  });
  for (const e of audit.events) noSecrets(e);
  assert.deepEqual(audit.events[2].data.aliases, ['hub-agents', 'tenant-alpha']);

  // Second pass: nothing drifts, no key.updated, the manual summary is still audited.
  audit.events.length = 0;
  litellm.calls.length = 0;
  const again = await svc.reconcile({}, principal);
  assert.equal(again.changed, 0);
  assert.equal(litellm.calls.filter((c) => c.path === '/key/update').length, 0);
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['llmproxy.reconciled'],
  );
});

test('reconcile: empty allowlist refused (409), alias filter, per-key update failure counted, overlap 409, control-api actor without principal', async () => {
  const empty = fakeGithub({ text: 'models:\n  default: []\n  reviewer:\n    - reviewer\n' });
  const { svc: e, litellm: eL, audit: eA } = build({ github: empty });
  await assert.rejects(
    e.reconcile({}, null),
    (err) => err.status === 409 && /refusing to blank/.test(err.message),
  );
  assert.equal(eL.calls.filter((c) => c.path === '/key/update').length, 0);
  assert.equal(eA.events.length, 0, 'nothing happened, nothing audited');
  const onlyInvalid = fakeGithub({ text: 'models:\n  default:\n    - "bad name"\n' });
  await assert.rejects(
    build({ github: onlyInvalid }).svc.reconcile({}, null),
    (err) => err.status === 409,
  );

  const { svc, litellm, audit } = build();
  const out = await svc.reconcile({ aliases: ['tenant-alpha', 'reviewer', 'nope'] }, null);
  assert.deepEqual(
    out.keys.map((k) => k.alias),
    ['tenant-alpha'],
    'filter narrows; it never widens to excluded or unknown aliases',
  );
  assert.equal(out.checked, 1);
  assert.deepEqual(
    litellm.calls.filter((c) => c.path === '/key/update').map((c) => c.body.key),
    ['hash-tenant-alpha'],
  );
  assert.deepEqual(
    litellm.keys.find((k) => k.key_alias === 'hub-agents').models,
    ['gemini-2.5-flash'],
    'outside the filter: untouched',
  );
  assert.ok(audit.events.every((ev) => ev.actor === 'control-api'));

  const flaky = fakeLitellm();
  flaky.failUpdate = (body) => body.key === 'hash-hub-agents';
  const { svc: f, audit: fA } = build({ litellm: flaky });
  const r = await f.reconcile({}, null);
  assert.deepEqual({ changed: r.changed, failed: r.failed }, { changed: 1, failed: 1 });
  const hub = r.keys.find((k) => k.alias === 'hub-agents');
  assert.equal(hub.changed, false);
  assert.equal(hub.error, 'llm-proxy unavailable');
  assert.ok(
    !JSON.stringify(r).includes('hash-hub-agents'),
    'upstream error bodies are never surfaced',
  );
  assert.deepEqual(
    fA.events.map((ev) => ev.event),
    ['llmproxy.key.updated', 'llmproxy.reconciled'],
  );
  assert.equal(fA.events[1].data.failed, 1);

  // Concurrency: a second reconcile while one runs is 409.
  const slow = fakeLitellm();
  let release;
  const gate = new Promise((res) => (release = res));
  const orig = slow.fetchImpl;
  slow.fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/key/list') await gate;
    return orig(url, init);
  };
  const { svc: s } = build({ litellm: slow });
  const first = s.reconcile({ dryRun: true }, null);
  await new Promise((r2) => setImmediate(r2));
  await assert.rejects(
    s.reconcile({ dryRun: true }, null),
    (err) => err.status === 409 && /in progress/.test(err.message),
  );
  release();
  assert.equal((await first).checked, 3);
  await s.reconcile({ dryRun: true }, null);
});

test('poll: manual mode does nothing; auto applies, audits only when something changed, swallows failures', async () => {
  const manual = build();
  assert.equal(await manual.svc.poll(), null);
  assert.equal(manual.litellm.calls.length, 0);

  const { svc, litellm, audit } = build({ config: { syncMode: 'auto' } });
  const out = await svc.poll();
  assert.equal(out.changed, 2);
  assert.equal(litellm.calls.filter((c) => c.path === '/key/update').length, 2);
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['llmproxy.key.updated', 'llmproxy.key.updated', 'llmproxy.reconciled'],
  );
  assert.equal(audit.events[2].actor, 'control-api');
  assert.equal(audit.events[2].data.auto, true);
  audit.events.length = 0;
  const quiet = await svc.poll();
  assert.equal(quiet.changed, 0);
  assert.equal(
    audit.events.length,
    0,
    'an unchanged automatic pass is not an audit row every five minutes',
  );
  // Hand-edited key drifts back on the next tick.
  litellm.keys.find((k) => k.key_alias === 'tenant-canary').models = ['gemini-2.5-flash'];
  assert.equal((await svc.poll()).changed, 1);
  assert.deepEqual(litellm.keys.find((k) => k.key_alias === 'tenant-canary').models, ALLOW);
  // Failures never throw out of the loop.
  const down = fakeLitellm();
  down.fail = new Error('ECONNREFUSED');
  assert.equal(await build({ litellm: down, config: { syncMode: 'auto' } }).svc.poll(), null);
  const noGh = fakeGithub();
  noGh.missing = true;
  assert.equal(await build({ github: noGh, config: { syncMode: 'auto' } }).svc.poll(), null);
});

test('probe: validation, catalog or allowlist membership, rate limit per actor, audit, upstream verdict with redacted message, unreachable reported', async () => {
  const { svc, litellm, audit, clock } = build();
  const miguel = { kind: 'hub-agent', persona: 'miguel', scopes: [] };
  await assert.rejects(svc.probe({ model: 'bad model' }, miguel), (e) => e.status === 400);
  await assert.rejects(svc.probe({}, miguel), (e) => e.status === 400);
  await assert.rejects(
    svc.probe({ model: 'gemini-2.5-flash', maxTokens: 0 }, miguel),
    (e) => e.status === 400,
  );
  await assert.rejects(
    svc.probe({ model: 'gemini-2.5-flash', maxTokens: 999 }, miguel),
    (e) => e.status === 400,
  );
  assert.equal(
    litellm.calls.filter((c) => c.path === '/chat/completions').length,
    0,
    'validation happens before any call',
  );
  assert.equal(audit.events.length, 0);
  audit.events.length = 0;
  // Fresh limiter for the real calls (the invalid attempts above consumed slots by design: validation of the
  // model shape is free, the catalog lookup is not).
  const { svc: p, litellm: pl, audit: pa, clock: pc } = build({ config: { probePerHour: 2 } });
  const ok = await p.probe({ model: 'gemini-2.5-flash' }, miguel);
  noSecrets(ok);
  assert.deepEqual(ok, {
    ok: true,
    status: 200,
    latencyMs: 0,
    model: 'gemini-2.5-flash',
    id: 'chatcmpl-1',
    usage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
    error: null,
  });
  const call = pl.calls.find((c) => c.path === '/chat/completions');
  assert.deepEqual(call.body, {
    model: 'gemini-2.5-flash',
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    user: 'agent:miguel',
    metadata: { tags: ['agent:miguel', 'job:probe', 'control-api:probe'] },
    litellm_metadata: {
      tags: ['agent:miguel', 'job:probe', 'control-api:probe'],
      end_user: 'agent:miguel',
    },
  });
  assert.equal(call.auth, `Bearer ${ADMIN}`);
  assert.deepEqual(
    pa.events.map((e) => e.event),
    ['llmproxy.probe'],
  );
  assert.deepEqual(pa.events[0].data, {
    model: 'gemini-2.5-flash',
    ok: true,
    status: 200,
    latencyMs: 0,
  });
  assert.equal(pa.events[0].actor, 'hub-agent:miguel');
  // An allowlist entry not (yet) in the catalog is probeable; an unknown alias is 400.
  pl.chat = {
    status: 400,
    body: {
      error: {
        message:
          `Invalid model name passed in model=simple; key ${ADMIN} sk-${'q'.repeat(40)} ` +
          'x'.repeat(400),
      },
    },
  };
  const bad = await p.probe({ model: 'simple', maxTokens: 4 }, miguel);
  noSecrets(bad);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);
  assert.ok(
    bad.error.length <= 300 &&
      bad.error.includes('[redacted') &&
      !bad.error.includes('q'.repeat(40)),
    'redacted and capped',
  );
  await assert.rejects(
    p.probe({ model: 'gemini-2.5-flash' }, miguel),
    (e) => e.status === 429 && e.details.retryAfterSeconds > 0,
    'third probe within the hour',
  );
  await assert.rejects(
    p.probe({ model: 'not-a-model' }, { kind: 'hub' }),
    (e) => e.status === 400 && /unknown model/.test(e.message),
    'other actor has its own budget; unknown alias refused',
  );
  pc.t += 3600_000 + 1;
  pl.chat = null;
  assert.equal((await p.probe({ model: 'gemini-2.5-flash' }, miguel)).ok, true, 'window slid');
  // Unreachable proxy: ok false, status null, no throw; still audited.
  const down = fakeLitellm();
  const orig = down.fetchImpl;
  down.fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/chat/completions')
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    return orig(url, init);
  };
  const { svc: d, audit: da } = build({ litellm: down });
  const r = await d.probe({ model: 'gemini-2.5-flash' }, { kind: 'hub' });
  assert.deepEqual(
    { ok: r.ok, status: r.status, error: r.error },
    { ok: false, status: null, error: 'llm-proxy timeout' },
  );
  assert.equal(da.events[0].actor, 'hub');
  void clock;
});

test('routes: 503 when unconfigured; reads by llmproxy:read or legacy cost:read / directives:diagnostic; reconcile and probe by llmproxy:reconcile or legacy policy:propose only; tenant tokens 403; body validation', async () => {
  const HUB = 'H'.repeat(48);
  const tokens = {
    modelops: mintHubAgentToken('miguel'),
    support: mintHubAgentToken('support'),
    reviewer: mintHubAgentToken('gabriela'),
    legacyCost: mintHubAgentToken('legacy-cost'),
    legacyDiag: mintHubAgentToken('legacy-diag'),
    legacyPolicy: mintHubAgentToken('legacy-policy'),
    readOnly: mintHubAgentToken('read-only'),
    tenant: mintTenantToken('canary'),
  };
  const rows = {
    [tokens.modelops.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.support.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'support',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [tokens.reviewer.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'gabriela',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
    [tokens.legacyCost.hash]: {
      id: 'd',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'legacy-cost',
      role: 'modelops',
      scopes: ['cost:read'],
    },
    [tokens.legacyDiag.hash]: {
      id: 'e',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'legacy-diag',
      role: 'reliability',
      scopes: ['directives:diagnostic'],
    },
    [tokens.legacyPolicy.hash]: {
      id: 'f',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'legacy-policy',
      role: 'governance',
      scopes: ['policy:propose'],
    },
    [tokens.readOnly.hash]: {
      id: 'h',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'read-only',
      role: 'reliability',
      scopes: ['llmproxy:read'],
    },
    [tokens.tenant.hash]: { id: 'g', slug: 'canary', kind: 'tenant' },
  };
  assert.ok(
    !scopesForRole('reviewer').some(
      (s) =>
        s.startsWith('llmproxy:') ||
        ['cost:read', 'directives:diagnostic', 'policy:propose'].includes(s),
    ),
    'reviewer holds none of the accepted scopes',
  );
  assert.ok(
    scopesForRole('support').includes('llmproxy:read') &&
      !scopesForRole('support').includes('llmproxy:reconcile') &&
      scopesForRole('support').includes('directives:diagnostic'),
  );
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const mk = (svc) =>
    createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: {},
          breakglass: {},
          ...svc,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );
  const { svc, litellm, audit } = build();
  const server = mk({ llmproxy: svc });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t, init = {}) => ({
    ...init,
    headers: {
      authorization: `Bearer ${t}`,
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const post = (t, path, body) =>
    fetch(`${base}${path}`, as(t, { method: 'POST', body: JSON.stringify(body) }));
  try {
    assert.equal((await fetch(`${base}/api/llm-proxy/health`)).status, 401);
    for (const path of [
      '/api/llm-proxy/health',
      '/api/llm-proxy/models',
      '/api/llm-proxy/keys',
      '/api/llm-proxy/allowlist',
    ]) {
      assert.equal((await fetch(`${base}${path}`, as(HUB))).status, 200, `hub ${path}`);
      assert.equal(
        (await fetch(`${base}${path}`, as(tokens.modelops.token))).status,
        200,
        `modelops ${path}`,
      );
      assert.equal(
        (await fetch(`${base}${path}`, as(tokens.support.token))).status,
        200,
        `support ${path}`,
      );
      assert.equal(
        (await fetch(`${base}${path}`, as(tokens.legacyCost.token))).status,
        200,
        `legacy cost:read ${path}`,
      );
      assert.equal(
        (await fetch(`${base}${path}`, as(tokens.legacyDiag.token))).status,
        200,
        `legacy directives:diagnostic ${path}`,
      );
      assert.equal(
        (await fetch(`${base}${path}`, as(tokens.reviewer.token))).status,
        403,
        `reviewer ${path}`,
      );
      assert.equal(
        (await fetch(`${base}${path}`, as(tokens.tenant.token))).status,
        403,
        `tenant ${path}`,
      );
    }
    let res = await fetch(`${base}/api/llm-proxy/keys`, as(tokens.support.token));
    const keys = await res.json();
    noSecrets(keys);
    assert.equal(keys.count, 6);
    res = await fetch(`${base}/api/llm-proxy/allowlist`, as(tokens.legacyCost.token));
    assert.deepEqual((await res.json()).models, ALLOW);

    // Reconcile: write scopes.
    assert.equal(
      (await post(tokens.readOnly.token, '/api/llm-proxy/reconcile', { dryRun: true })).status,
      403,
      'llmproxy:read alone cannot reconcile',
    );
    assert.equal(
      (await post(tokens.legacyCost.token, '/api/llm-proxy/reconcile', { dryRun: true })).status,
      403,
      'cost:read is a read scope',
    );
    assert.equal(
      (await post(tokens.support.token, '/api/llm-proxy/reconcile', { dryRun: true })).status,
      403,
      'directives:diagnostic is a read scope here: support cannot reconcile',
    );
    assert.equal(
      (await post(tokens.reviewer.token, '/api/llm-proxy/reconcile', { dryRun: true })).status,
      403,
    );
    assert.equal(
      (await post(tokens.tenant.token, '/api/llm-proxy/reconcile', { dryRun: true })).status,
      403,
    );
    assert.equal(
      (await post(tokens.modelops.token, '/api/llm-proxy/reconcile', { dryRun: 'yes' })).status,
      400,
    );
    assert.equal(
      (await post(tokens.modelops.token, '/api/llm-proxy/reconcile', { aliases: 'tenant-alpha' }))
        .status,
      400,
    );
    assert.equal(
      (await post(tokens.modelops.token, '/api/llm-proxy/reconcile', { aliases: ['Tenant Alpha'] }))
        .status,
      400,
    );
    assert.equal(
      (
        await post(tokens.modelops.token, '/api/llm-proxy/reconcile', {
          aliases: Array.from({ length: 51 }, (_, i) => `a${i}`),
        })
      ).status,
      400,
    );
    res = await post(tokens.legacyPolicy.token, '/api/llm-proxy/reconcile', { dryRun: true });
    assert.equal(res.status, 200, 'legacy policy:propose reconciles');
    let body = await res.json();
    noSecrets(body);
    assert.deepEqual({ dryRun: body.dryRun, changed: body.changed }, { dryRun: true, changed: 2 });
    assert.equal(litellm.calls.filter((c) => c.path === '/key/update').length, 0);
    res = await post(tokens.modelops.token, '/api/llm-proxy/reconcile', {
      aliases: ['tenant-alpha'],
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.deepEqual(
      { dryRun: body.dryRun, checked: body.checked, changed: body.changed },
      { dryRun: false, checked: 1, changed: 1 },
    );
    assert.deepEqual(
      litellm.calls.filter((c) => c.path === '/key/update').map((c) => c.body.key),
      ['hash-tenant-alpha'],
    );
    assert.equal(
      audit.events.filter((e) => e.event === 'llmproxy.key.updated')[0].actor,
      'hub-agent:miguel',
    );
    assert.equal(
      (await post(tokens.legacyDiag.token, '/api/llm-proxy/reconcile', {})).status,
      403,
      'legacy directives:diagnostic does not reconcile',
    );

    // Probe.
    assert.equal(
      (await post(tokens.readOnly.token, '/api/llm-proxy/probe', { model: 'gemini-2.5-flash' }))
        .status,
      403,
    );
    assert.equal(
      (await post(tokens.legacyCost.token, '/api/llm-proxy/probe', { model: 'gemini-2.5-flash' }))
        .status,
      403,
    );
    assert.equal((await post(tokens.modelops.token, '/api/llm-proxy/probe', {})).status, 400);
    assert.equal(
      (
        await post(tokens.modelops.token, '/api/llm-proxy/probe', {
          model: 'gemini-2.5-flash',
          maxTokens: 1.5,
        })
      ).status,
      400,
    );
    res = await post(tokens.modelops.token, '/api/llm-proxy/probe', { model: 'gemini-2.5-flash' });
    assert.equal(res.status, 200);
    body = await res.json();
    noSecrets(body);
    assert.equal(body.ok, true);
    assert.equal((await post(HUB, '/api/llm-proxy/probe', { model: 'nope-model' })).status, 400);
    assert.equal((await fetch(`${base}/api/llm-proxy/probe`, as(HUB))).status, 405);
  } finally {
    server.close();
  }
  const off = mk({
    llmproxy: new LlmProxy({
      github: null,
      audit: new FakeAudit(),
      config: { url: URL_, adminKey: '' },
    }),
  });
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${off.address().port}/api/llm-proxy/health`, as(HUB));
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /LITELLM_ADMIN_KEY/);
    assert.equal(
      (
        await fetch(
          `http://127.0.0.1:${off.address().port}/api/llm-proxy/reconcile`,
          as(HUB, { method: 'POST', body: '{}' }),
        )
      ).status,
      503,
    );
  } finally {
    off.close();
  }
  const none = mk({});
  await new Promise((r) => none.listen(0, '127.0.0.1', r));
  try {
    assert.equal(
      (await fetch(`http://127.0.0.1:${none.address().port}/api/llm-proxy/models`, as(HUB))).status,
      503,
      'service absent',
    );
  } finally {
    none.close();
  }
});

test('probe: a stubbed 412 billing answer names the provider account, not a schema error', async () => {
  const { svc, litellm } = build({ config: { probePerHour: 5 } });
  const miguel = { kind: 'hub-agent', persona: 'miguel', scopes: [] };
  litellm.chat = {
    status: 412,
    body: {
      model: 'fireworks_ai/accounts/fireworks/models/glm-5p3',
      error: {
        message:
          'Account acct-9 is suspended, possibly due to reaching the monthly spending limit or failure to pay past invoices',
        type: 'invalid_request_error',
        code: '412',
      },
    },
  };
  const suspended = await svc.probe({ model: 'gemini-2.5-flash' }, miguel);
  assert.equal(suspended.ok, false);
  assert.equal(suspended.status, 412);
  assert.equal(suspended.error, 'The fireworks provider account is suspended or over its limit.');
  assert.equal(suspended.error.includes('acct-9'), false);
  assert.equal(/schema|format/i.test(suspended.error), false);

  litellm.chat = {
    status: 400,
    body: {
      error: {
        message: 'maxOutputTokens 131072 exceeds the limit of 65536',
        type: 'invalid_request_error',
      },
    },
  };
  const schema = await svc.probe({ model: 'gemini-2.5-flash' }, miguel);
  assert.equal(schema.ok, false);
  assert.equal(schema.status, 400);
  assert.match(schema.error, /maxOutputTokens 131072/);
  assert.equal(/provider account is suspended/.test(schema.error), false);

  assert.equal(
    providerAccountMessage({
      status: 412,
      body: { error: { message: 'precondition failed' } },
      model: 'gemini-3-flash',
    }),
    'The gemini provider account is suspended or over its limit.',
  );

  // openai-compatible must not falsely resolve to "openai"
  assert.equal(
    providerAccountMessage({
      status: 412,
      body: { error: { message: 'openai-compatible precondition failed' } },
      model: 'litellm/default',
    }),
    'The provider account is suspended or over its limit.',
  );
  assert.equal(
    providerAccountMessage({
      status: 412,
      body: { error: { message: 'openai-compatible upstream fireworks_ai account suspended' } },
      model: 'litellm/default',
    }),
    'The fireworks provider account is suspended or over its limit.',
  );
});
