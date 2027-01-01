// Adapter and route wiring for catalog preflight (llmproxy.js + llmproxy-preflight.js).
// Synthetic catalogs only; fetch and GitHub are mocked. Existing probe tests stay in llmproxy.test.js.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  createAuthenticator,
  mintHubAgentToken,
  mintObserverToken,
  mintRunnerBootstrapToken,
  mintTenantToken,
} from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { LlmProxy, probeAttribution } from '../src/llmproxy.js';
import { PREFLIGHT_DEFAULTS } from '../src/llmproxy-preflight.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const T0 = Date.parse('2026-09-24T09:00:00Z');
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ADMIN = 'sk-' + 'a'.repeat(40);
const URL_ = 'http://llm-proxy.test:4000';
const CATALOG_PATH = 'llm/models.yaml';
const ALLOWLIST_PATH = 'policies/model-allowlist.yaml';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const FAKE_KEY = 'sk-' + 'q'.repeat(40);

const CATALOG_YAML = `
proxy_config:
  model_list:
    - model_name: alpha-large
      litellm_params:
        model: synthetic/alpha-large
    - model_name: alpha-small
      litellm_params:
        model: synthetic/alpha-small
    - model_name: beta-large
      litellm_params:
        model: synthetic/beta-large
    - model_name: shared-rung
      litellm_params:
        model: synthetic/shared-rung
  router_settings:
    fallbacks:
      - alpha-large:
          - alpha-small
          - shared-rung
      - beta-large:
          - shared-rung
`;

const ALLOW_YAML = ['models:', '  default:', '    - alpha-large', '    - alpha-small', ''].join(
  '\n',
);

const LIVE_NAMES = ['alpha-large', 'alpha-small', 'beta-large', 'shared-rung'];

function catalogYaml(names, fallbacks = []) {
  const lines = ['proxy_config:', '  model_list:'];
  for (const name of names) {
    lines.push(`    - model_name: ${name}`);
    lines.push('      litellm_params:');
    lines.push(`        model: synthetic/${name}`);
  }
  if (fallbacks.length) {
    lines.push('  router_settings:');
    lines.push('    fallbacks:');
    for (const [alias, rungs] of fallbacks) {
      lines.push(`      - ${alias}:`);
      for (const rung of rungs) lines.push(`          - ${rung}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function fakeGithub({
  catalog = CATALOG_YAML,
  catalogSha = 'catalog-sha-1',
  allow = ALLOW_YAML,
  missingCatalog = false,
  failCatalog = null,
} = {}) {
  const gh = { calls: [], catalog, catalogSha, allow, missingCatalog, failCatalog };
  gh.getFile = async (repo, path, ref) => {
    gh.calls.push({ repo, path, ref });
    if (path === CATALOG_PATH || path.endsWith('/models.yaml') || path === 'custom/catalog.yaml') {
      if (gh.failCatalog) throw gh.failCatalog;
      if (gh.missingCatalog) return null;
      return { text: gh.catalog, sha: gh.catalogSha };
    }
    if (path === ALLOWLIST_PATH) return { text: gh.allow, sha: 'allow-sha-1' };
    return null;
  };
  return gh;
}

function fakeLitellm({ names = LIVE_NAMES } = {}) {
  const st = {
    calls: [],
    names: [...names],
    chat: null,
    inflight: 0,
    maxInflight: 0,
    delayMs: 0,
    fail: null,
  };
  const json = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => {
        const target = String(name).toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === target) return v;
        }
        return null;
      },
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  st.fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    st.calls.push({
      method: init.method || 'GET',
      path: u.pathname,
      auth: init.headers?.authorization || null,
      body,
    });
    if (st.fail && u.pathname === '/chat/completions') throw st.fail;
    if (init.headers?.authorization !== `Bearer ${ADMIN}` && u.pathname !== '/health/readiness')
      return json(401, { error: 'Authentication Error' });
    if (u.pathname === '/model/info')
      return json(200, {
        data: st.names.map((name) => ({
          model_name: name,
          litellm_params: { model: `synthetic/${name}` },
          model_info: { litellm_provider: 'synthetic' },
        })),
      });
    if (u.pathname === '/chat/completions') {
      st.inflight += 1;
      st.maxInflight = Math.max(st.maxInflight, st.inflight);
      try {
        if (st.delayMs) await new Promise((r) => setTimeout(r, st.delayMs));
        if (typeof st.chat === 'function') return await st.chat(body);
        if (st.chat) return json(st.chat.status, st.chat.body);
        return json(200, {
          id: `chatcmpl-${body.model}`,
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'pong' } }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        });
      } finally {
        st.inflight -= 1;
      }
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
        allowlistPath: ALLOWLIST_PATH,
        catalogPath: CATALOG_PATH,
      },
      probePerHour: 30,
      cacheSeconds: 60,
      hubSlug: 'hub',
      ...config,
    },
  });
  return { svc, audit, github, litellm, clock };
}

const completions = (litellm) => litellm.calls.filter((c) => c.path === '/chat/completions');
const principal = { kind: 'hub-agent', persona: 'modelops', scopes: ['llmproxy:reconcile'] };

function windowLen(svc, actor = 'hub-agent:modelops') {
  return (svc.probeWindow.get(actor) || []).length;
}

test('config: LLM_PROXY_CATALOG_PATH defaults to llm/models.yaml', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db', DB_PASSWORD: 'p' };
  assert.equal(loadConfig(base).llmProxy.catalogPath, 'llm/models.yaml');
  assert.equal(
    loadConfig({ ...base, LLM_PROXY_CATALOG_PATH: 'custom/catalog.yaml' }).llmProxy.catalogPath,
    'custom/catalog.yaml',
  );
});

test('probeAttribution keeps probe tags by default and uses preflight tags when asked', () => {
  assert.deepEqual(probeAttribution(principal).tags, [
    'agent:modelops',
    'job:probe',
    'control-api:probe',
  ]);
  assert.deepEqual(probeAttribution(principal, 'preflight').tags, [
    'agent:modelops',
    'job:preflight',
    'control-api:preflight',
  ]);
});

test('takeProbeSlots is all-or-nothing and takeProbeSlot stays a single-slot charge', () => {
  const { svc } = build({ config: { probePerHour: 3 } });
  svc.takeProbeSlot('actor-a');
  assert.equal(windowLen(svc, 'actor-a'), 1);
  assert.throws(
    () => svc.takeProbeSlots('actor-a', 3),
    (e) => e.status === 429 && e.details.retryAfterSeconds > 0,
  );
  assert.equal(windowLen(svc, 'actor-a'), 1, 'a refused batch records nothing');
  svc.takeProbeSlots('actor-a', 2);
  assert.equal(windowLen(svc, 'actor-a'), 3);
});

test('preflight: healthy catalog is adoptable, shared rung probed once, one-token preflight tags', async () => {
  const { svc, litellm, audit, github } = build();
  const out = await svc.preflight({}, principal);
  assert.equal(out.adoptable, true);
  assert.equal(out.dryRun, false);
  assert.equal(out.planned, 4);
  assert.deepEqual(out.catalog, { path: CATALOG_PATH, ref: 'main', sha: 'catalog-sha-1' });
  assert.equal(out.probeCost.completions, 4);
  assert.equal(out.probeCost.maxTokensEach, 1);
  const chats = completions(litellm);
  assert.equal(chats.length, 4);
  assert.equal(out.probeCost.completions, chats.length);
  assert.deepEqual(chats.map((c) => c.body.model).sort(), [...LIVE_NAMES].sort());
  assert.equal(chats.filter((c) => c.body.model === 'shared-rung').length, 1);
  for (const call of chats) {
    assert.equal(call.body.max_tokens, 1);
    assert.equal(call.body.disable_fallbacks, true);
    assert.equal(call.body.num_retries, 0);
    assert.deepEqual(call.body.metadata.tags, [
      'agent:modelops',
      'job:preflight',
      'control-api:preflight',
    ]);
    assert.equal(call.auth, `Bearer ${ADMIN}`);
  }
  assert.ok(github.calls.some((c) => c.path === CATALOG_PATH && c.ref === 'main'));
  assert.equal(windowLen(svc), 4);
  assert.equal(audit.events.length, 1);
  assert.equal(audit.events[0].event, 'llmproxy.preflight');
  assert.equal(audit.events[0].subject, CATALOG_PATH);
  assert.deepEqual(Object.keys(audit.events[0].data).sort(), [
    'adoptable',
    'aliases',
    'catalogSha',
    'dryRun',
    'planned',
    'summary',
  ]);
  assert.equal(audit.events[0].data.catalogSha, 'catalog-sha-1');
  assert.equal(audit.events[0].data.adoptable, true);
  assert.equal(JSON.stringify(audit.events[0]).includes('pong'), false);
});

test('preflight: concurrency stays at most 2 and each name is probed once with no retry', async () => {
  const litellm = fakeLitellm();
  litellm.delayMs = 30;
  let attempts = 0;
  litellm.chat = (body) => {
    attempts += 1;
    if (body.model === 'alpha-small')
      return {
        ok: false,
        status: 500,
        json: async () => ({ error: { message: 'boom' } }),
        text: async () => '{"error":{"message":"boom"}}',
      };
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: 'chatcmpl-1',
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      text: async () => '{}',
    };
  };
  const { svc } = build({ litellm });
  const out = await svc.preflight({}, principal);
  assert.equal(out.adoptable, false);
  assert.equal(attempts, 4);
  assert.ok(litellm.maxInflight <= 2, `max inflight ${litellm.maxInflight}`);
  assert.equal(completions(litellm).length, 4);
});

test('preflight: bad aliases missing from catalog or live proxy are not probed', async () => {
  const missingCatalog = catalogYaml(
    ['alpha-large', 'alpha-small', 'shared-rung'],
    [['alpha-large', ['alpha-small', 'ghost-rung']]],
  );
  const gh = fakeGithub({ catalog: missingCatalog });
  const live = fakeLitellm({ names: ['alpha-large', 'alpha-small', 'shared-rung'] });
  const a = await build({ github: gh, litellm: live }).svc.preflight({}, principal);
  assert.equal(a.adoptable, false);
  const ghost = a.aliases[0].rungs.find((r) => r.name === 'ghost-rung');
  assert.equal(ghost.outcome, 'static-problem');
  assert.match(ghost.error, /missing-from-catalog/);
  assert.equal(
    completions(live).some((c) => c.body.model === 'ghost-rung'),
    false,
  );

  const gh2 = fakeGithub();
  const live2 = fakeLitellm({ names: ['alpha-large', 'alpha-small', 'beta-large'] });
  const b = await build({ github: gh2, litellm: live2 }).svc.preflight({}, principal);
  assert.equal(b.adoptable, false);
  const shared = b.aliases
    .flatMap((x) => [x.primary, ...x.rungs])
    .find((r) => r.name === 'shared-rung');
  assert.equal(shared.outcome, 'static-problem');
  assert.match(shared.error, /missing-from-proxy/);
  assert.equal(
    completions(live2).some((c) => c.body.model === 'shared-rung'),
    false,
  );
});

test('preflight: provider error on a rung is degraded; on the primary it is fail; errors stay sanitized', async () => {
  const litellm = fakeLitellm();
  litellm.chat = (body) => {
    if (body.model === 'shared-rung')
      return {
        ok: false,
        status: 500,
        json: async () => ({
          error: { message: `upstream exploded key ${ADMIN} ${FAKE_KEY} ${'x'.repeat(400)}` },
        }),
        text: async () => '{}',
      };
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 'ok', usage: {} }),
      text: async () => '{}',
    };
  };
  const { svc, audit } = build({ litellm });
  const degraded = await svc.preflight({}, principal);
  assert.equal(degraded.adoptable, false);
  assert.equal(degraded.aliases.find((a) => a.alias === 'alpha-large').verdict, 'degraded');
  const rung = degraded.aliases
    .find((a) => a.alias === 'alpha-large')
    .rungs.find((r) => r.name === 'shared-rung');
  assert.equal(rung.outcome, 'fail');
  assert.ok(rung.error.length <= 300);
  const dumped = JSON.stringify({ degraded, audit: audit.events });
  assert.equal(dumped.includes(ADMIN), false);
  assert.equal(dumped.includes(FAKE_KEY), false);
  assert.equal(dumped.includes('x'.repeat(301)), false);

  const litellm2 = fakeLitellm();
  litellm2.chat = (body) => {
    if (body.model === 'alpha-large')
      return {
        ok: false,
        status: 412,
        json: async () => ({
          model: 'synthetic/alpha-large',
          error: { message: 'Account acct-9 is suspended', code: '412' },
        }),
        text: async () => '{}',
      };
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 'ok', usage: {} }),
      text: async () => '{}',
    };
  };
  const fail = await build({ litellm: litellm2 }).svc.preflight(
    { aliases: ['alpha-large'] },
    principal,
  );
  assert.equal(fail.aliases[0].verdict, 'fail');
  assert.equal(fail.aliases[0].primary.outcome, 'fail');
  assert.match(fail.aliases[0].primary.error, /suspended or over its limit/);
  assert.equal(JSON.stringify(fail).includes('acct-9'), false);
});

test('preflight: 504 and abort become timeout and unreachable outcomes', async () => {
  const litellm = fakeLitellm();
  litellm.chat = (body) => {
    if (body.model === 'alpha-small')
      return {
        ok: false,
        status: 504,
        json: async () => ({ error: { message: 'gateway timeout' } }),
        text: async () => '{}',
      };
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 'ok', usage: {} }),
      text: async () => '{}',
    };
  };
  const timed = await build({ litellm }).svc.preflight({ aliases: ['alpha-large'] }, principal);
  const rung = timed.aliases[0].rungs.find((r) => r.name === 'alpha-small');
  assert.equal(rung.outcome, 'timeout');

  const down = fakeLitellm();
  const orig = down.fetchImpl;
  down.fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/chat/completions')
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return orig(url, init);
  };
  const aborted = await build({ litellm: down }).svc.preflight(
    { aliases: ['beta-large'] },
    principal,
  );
  // request() maps AbortError to timeout, matching probe().
  assert.equal(aborted.aliases[0].primary.outcome, 'timeout');
  assert.match(aborted.aliases[0].primary.error, /timeout/);

  const refused = fakeLitellm();
  const origRefused = refused.fetchImpl;
  refused.fetchImpl = async (url, init) => {
    if (new URL(url).pathname === '/chat/completions') throw new Error('ECONNREFUSED');
    return origRefused(url, init);
  };
  const unreachable = await build({ litellm: refused }).svc.preflight(
    { aliases: ['beta-large'] },
    principal,
  );
  assert.equal(unreachable.aliases[0].primary.outcome, 'unreachable');
});

test('preflight: invalid input is 400 with zero GitHub and proxy calls; 400 is not audited', async () => {
  const { svc, litellm, github, audit } = build();
  await assert.rejects(svc.preflight({ maxProbes: 21 }, principal), (e) => e.status === 400);
  await assert.rejects(svc.preflight({ maxProbes: 1.5 }, principal), (e) => e.status === 400);
  await assert.rejects(svc.preflight({ maxProbes: 0 }, principal), (e) => e.status === 400);
  await assert.rejects(
    svc.preflight({ aliases: ['bad alias'] }, principal),
    (e) => e.status === 400,
  );
  await assert.rejects(
    svc.preflight({ aliases: Array.from({ length: 51 }, (_, i) => `m${i}`) }, principal),
    (e) => e.status === 400,
  );
  assert.equal(github.calls.length, 0);
  assert.equal(litellm.calls.length, 0);
  assert.equal(audit.events.length, 0);
  assert.equal(windowLen(svc), 0);
});

test('preflight: refused plans, dryRun and 429 make zero completions and charge zero slots', async () => {
  const invalid = fakeGithub({ catalog: 'not: [valid' });
  const a = build({ github: invalid });
  const catalogInvalid = await a.svc.preflight({}, principal);
  assert.equal(catalogInvalid.adoptable, false);
  assert.equal(catalogInvalid.reason, 'catalog-invalid');
  assert.ok(Array.isArray(catalogInvalid.errors) && catalogInvalid.errors.length > 0);
  assert.equal(completions(a.litellm).length, 0);
  assert.equal(windowLen(a.svc), 0);
  assert.equal(a.audit.events[0].data.reason, 'catalog-invalid');
  assert.equal(a.audit.events[0].data.adoptable, false);

  const noChains = fakeGithub({ catalog: catalogYaml(['alpha-large', 'alpha-small']) });
  const b = build({ github: noChains });
  const none = await b.svc.preflight({}, principal);
  assert.equal(none.reason, 'no-targets');
  assert.equal(completions(b.litellm).length, 0);
  assert.equal(windowLen(b.svc), 0);

  const names = Array.from({ length: 21 }, (_, i) => `model-${String(i).padStart(2, '0')}`);
  const over = fakeGithub({ catalog: catalogYaml(names) });
  const live = fakeLitellm({ names });
  const c = build({ github: over, litellm: live });
  const budget = await c.svc.preflight({ aliases: names }, principal);
  assert.equal(budget.reason, 'probe-budget-exceeded');
  assert.equal(budget.adoptable, false);
  assert.equal(budget.planned, 21);
  assert.equal(completions(live).length, 0);
  assert.equal(windowLen(c.svc), 0);

  const d = build();
  const dry = await d.svc.preflight({ dryRun: true }, principal);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.adoptable, false);
  assert.ok(dry.aliases.every((x) => x.verdict === 'unknown'));
  assert.equal(completions(d.litellm).length, 0);
  assert.equal(windowLen(d.svc), 0);
  assert.equal(d.audit.events[0].data.dryRun, true);

  const five = catalogYaml(
    ['p1', 'p2', 'p3', 'p4', 'p5', 'r1'],
    [
      ['p1', ['r1']],
      ['p2', ['r1']],
      ['p3', ['r1']],
      ['p4', ['r1']],
    ],
  );
  const f = build({
    github: fakeGithub({ catalog: five }),
    litellm: fakeLitellm({ names: ['p1', 'p2', 'p3', 'p4', 'p5', 'r1'] }),
    config: { probePerHour: 8 },
  });
  f.svc.takeProbeSlots('hub-agent:modelops', 5);
  await assert.rejects(
    f.svc.preflight({}, principal),
    (err) => err.status === 429 && err.details.retryAfterSeconds > 0,
  );
  assert.equal(completions(f.litellm).length, 0);
  assert.equal(windowLen(f.svc), 5, '3 slots remain; the refused batch charged nothing');
});

test('preflight: missing catalog is 503; live catalog failure follows models() and is 502', async () => {
  const missing = build({ github: fakeGithub({ missingCatalog: true }) });
  await assert.rejects(
    missing.svc.preflight({}, principal),
    (e) => e.status === 503 && /model catalog unavailable/.test(e.message),
  );
  assert.equal(completions(missing.litellm).length, 0);

  const down = fakeLitellm();
  down.fetchImpl = async () => {
    throw new Error('ECONNREFUSED');
  };
  const live = build({ litellm: down });
  await assert.rejects(live.svc.preflight({}, principal), (e) => e.status === 502);
});

test('preflight routes: write scope required; unconfigured 503; tenant and runner 403; no fetch on denial', async () => {
  const HUB = 'H'.repeat(48);
  const tokens = {
    modelops: mintHubAgentToken('modelops'),
    readOnly: mintHubAgentToken('read-only'),
    tenant: mintTenantToken('canary'),
    runner: mintRunnerBootstrapToken('0123456789abcdef'),
  };
  const rows = {
    [tokens.modelops.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'modelops',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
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
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    lookupRunnerToken: async (h) =>
      h === tokens.runner.hash ? { runnerId: '0123456789abcdef', slug: 'hub' } : null,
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
  const { svc, litellm, github } = build();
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
  const post = (t, body) =>
    fetch(`${base}/api/llm-proxy/preflight`, as(t, { method: 'POST', body: JSON.stringify(body) }));
  try {
    assert.equal((await post(tokens.readOnly.token, {})).status, 403);
    assert.equal((await post(tokens.tenant.token, {})).status, 403);
    assert.equal((await post(tokens.runner.token, {})).status, 403);
    assert.equal(litellm.calls.length, 0);
    assert.equal(github.calls.length, 0);

    assert.equal((await post(tokens.modelops.token, { maxProbes: 21 })).status, 400);
    assert.equal((await post(tokens.modelops.token, { maxProbes: 1.2 })).status, 400);
    assert.equal((await post(tokens.modelops.token, { aliases: ['bad alias'] })).status, 400);
    assert.equal((await post(tokens.modelops.token, { dryRun: 'yes' })).status, 400);
    assert.equal(github.calls.length, 0);
    assert.equal(completions(litellm).length, 0);

    const res = await post(tokens.modelops.token, { dryRun: true });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dryRun, true);
    assert.equal(body.adoptable, false);
    assert.equal(completions(litellm).length, 0);

    const live = await post(HUB, {});
    assert.equal(live.status, 200);
    const verdict = await live.json();
    assert.equal(verdict.adoptable, true);
    assert.equal(verdict.catalog.path, CATALOG_PATH);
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
    const res = await fetch(
      `http://127.0.0.1:${off.address().port}/api/llm-proxy/preflight`,
      as(HUB, { method: 'POST', body: '{}' }),
    );
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /LITELLM_ADMIN_KEY/);
  } finally {
    off.close();
  }
});

test('preflight defaults stay at the planner ceiling', () => {
  assert.equal(PREFLIGHT_DEFAULTS.maxProbes, 20);
});

test('preflight: a 2xx served by a fallback is a fail and probe() still treats it as ok', async () => {
  const litellm = fakeLitellm();
  litellm.chat = () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name) => (String(name).toLowerCase() === 'x-axle-failover' ? 'true' : null),
    },
    json: async () => ({
      id: 'chatcmpl-fallback',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    text: async () => '{}',
  });
  const { svc } = build({ litellm, config: { probePerHour: 10 } });
  const out = await svc.preflight({ aliases: ['alpha-large'] }, principal);
  assert.equal(out.adoptable, false);
  assert.equal(out.aliases[0].verdict, 'fail');
  assert.equal(out.aliases[0].primary.ok, false);
  assert.match(out.aliases[0].primary.error, /fallback/);
  for (const call of completions(litellm)) {
    assert.equal(call.body.disable_fallbacks, true);
    assert.equal(call.body.num_retries, 0);
  }

  const probe = await svc.probe({ model: 'alpha-large' }, principal);
  assert.equal(probe.ok, true, 'probe() still treats a failover-served 2xx as ok');
  const probeCall = completions(litellm).at(-1);
  assert.equal(probeCall.body.disable_fallbacks, undefined);
  assert.equal(probeCall.body.num_retries, undefined);
});

test('preflight: chainless catalog refuses {} as no-targets and probes a named alias', async () => {
  const names = ['alpha-large', 'alpha-small'];
  const { svc, litellm } = build({
    github: fakeGithub({ catalog: catalogYaml(names) }),
    litellm: fakeLitellm({ names }),
  });
  const empty = await svc.preflight({}, principal);
  assert.equal(empty.adoptable, false);
  assert.equal(empty.reason, 'no-targets');
  assert.equal(completions(litellm).length, 0);

  const named = await svc.preflight({ aliases: ['alpha-large'] }, principal);
  assert.equal(named.adoptable, true);
  assert.deepEqual(
    completions(litellm).map((c) => c.body.model),
    ['alpha-large'],
  );
});

test('preflight routes: unauthenticated, observer and human callers refused; policy:propose accepted', async () => {
  const HUB = 'H'.repeat(48);
  const tokens = {
    policy: mintHubAgentToken('legacy-policy'),
    observer: mintObserverToken(),
  };
  const rows = {
    [tokens.policy.hash]: {
      id: 'f',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'legacy-policy',
      role: 'governance',
      scopes: ['policy:propose'],
    },
    [tokens.observer.hash]: {
      id: 'obs',
      slug: 'hub',
      kind: 'observer',
      role: 'hub-observer',
      scopes: ['fleet:read'],
      binding: 'hub',
    },
  };
  const hubKey = makeKey('RS256', 'hub-1');
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    observerTokensEnabled: true,
    oidc,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const { svc, litellm, github } = build();
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        llmproxy: svc,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (token, body = {}) =>
    fetch(`${base}/api/llm-proxy/preflight`, {
      method: 'POST',
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post(null, { dryRun: true })).status, 401);
    assert.equal((await post(tokens.observer.token, { dryRun: true })).status, 403);
    const human = mint(hubKey, claims());
    assert.equal((await post(human, { dryRun: true })).status, 403);
    assert.equal(litellm.calls.length, 0);
    assert.equal(github.calls.length, 0);

    const allowed = await post(tokens.policy.token, { dryRun: true });
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).dryRun, true);
  } finally {
    server.close();
  }
});
