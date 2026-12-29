// Hub fleet read models (docs/plan/hub-pulse-plan.md section 3 pages 1, 2, 4; 4.5 datasets; card HP03):
// GET /api/fleet/status (registry x telemetry x versions.yaml pins x Argo Applications, hub components with the
// llm-proxy probe, G2), GET /api/fleet/spend (tenant x key x model x persona, budgets, 60 s cache),
// GET /api/fleet/projects (sweep counts only; schema-level proof that no card text can appear) and
// GET /api/llm/keys (budget fields, never a token). Each: shape=rows, partial data with `unavailable`, 503 with
// a reason, scopes (fleet:read; cost:read / llmproxy:read where accepted), the human hub-admin, audit events.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { Diagnostics } from '../src/diagnostics.js';
import {
  boardRow,
  FLEET_PROJECT_COLUMNS,
  FLEET_PROJECT_FIELDS,
  FleetProjects,
  FORBIDDEN_PROJECT_FIELDS,
} from '../src/fleetprojects.js';
import { parseShape, TtlCache } from '../src/fleetread.js';
import {
  FLEET_SPEND_COLUMNS,
  FleetSpend,
  parseFleetSince,
  tenantOfRow,
  UNATTRIBUTED,
} from '../src/fleetspend.js';
import { FLEET_STATUS_COLUMNS, FleetStatus, pinsFrom } from '../src/fleetstatus.js';
import { LLM_KEY_COLUMNS, LLM_KEY_FIELDS, LlmKeys } from '../src/llmkeys.js';
import { LlmProxy } from '../src/llmproxy.js';
import { parseYaml } from '../src/miniyaml.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { normaliseRow } from '../src/spend.js';
import { FakeAudit, FakeKube } from './fakes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const NOW = Date.parse('2026-10-06T12:00:00Z');
const H = (n) => new Date(NOW - n * 3600_000).toISOString();
const HASH = (c) => c.repeat(64);
const VERSIONS = [
  '# Stable-channel pins.',
  'axle:',
  '  chart: "0.0.0-dev.1"',
  '  charts:',
  '    axle-hub: "0.0.0-dev.9"',
  '    axle-spoke: "0.0.0-dev.2"  # current spoke pin',
  'packs:',
  '  acme-pack: "1.2.0"',
  '  hub: "0.1.1"',
  'modules:',
  '  planka: "0.0.0-dev.3"',
  '',
].join('\n');
const REGISTRY = [
  {
    slug: 'acme',
    profile: 'standard',
    status: 'active',
    packName: 'acme-pack',
    packVersion: '1.2.0',
    namespace: '',
    budgets: {},
  },
  {
    slug: 'acme-labs',
    profile: 'lite',
    status: 'active',
    packName: 'labs-pack',
    packVersion: '',
    namespace: '',
    budgets: { monthlyUsd: 40 },
  },
  {
    slug: 'hub',
    profile: 'standard',
    status: 'active',
    packName: 'hub',
    packVersion: '0.1.1',
    namespace: 'hub',
    budgets: {},
  },
];
const tenantsFake = (list = REGISTRY) => ({
  list: async () => list.map((t) => ({ ...t })),
  get: async (s) => list.find((t) => t.slug === s) || null,
  mustExist: async (s) => ({ slug: s }),
});

function app(
  name,
  { ns, chart = null, rev = null, sync = 'Synced', health = 'Healthy', op = null } = {},
) {
  return {
    metadata: { name },
    spec: {
      project: name.startsWith('spoke-') ? 'spokes' : 'axle-hub',
      destination: { namespace: ns, server: 'https://kubernetes.default.svc' },
      source: {
        repoURL: 'oci://registry.example.test/charts',
        ...(chart ? { chart, targetRevision: rev } : { path: 'x', targetRevision: 'main' }),
      },
    },
    status: {
      sync: { status: sync, revision: 'abcdef1234567890' },
      health: { status: health },
      ...(op ? { operationState: op } : {}),
    },
  };
}

function statusRig({ diag = true, docsFail = null, llm = true } = {}) {
  const kube = new FakeKube();
  kube.apps.argocd = [
    app('spoke-acme', { ns: 'tenant-acme', chart: 'axle-spoke', rev: '0.0.0-dev.2' }),
    app('spoke-acme-labs', {
      ns: 'tenant-acme-labs',
      chart: 'axle-spoke',
      rev: '0.0.0-dev.1',
      sync: 'OutOfSync',
      health: 'Degraded',
      op: { phase: 'Failed', message: 'one or more objects failed to apply' },
    }),
    app('spoke-acme-labs-planka', { ns: 'tenant-acme-labs', chart: 'planka', rev: '0.0.0-dev.3' }),
    app('hub-agents', { ns: 'hub', chart: 'axle-spoke', rev: '0.0.0-dev.2' }),
    app('hub-chat', { ns: 'hub', sync: 'Synced', health: 'Progressing' }),
    app('axle-platform', { ns: 'platform' }),
    app('keycloak', { ns: 'keycloak' }),
    app('llm-proxy', { ns: 'platform' }),
  ];
  const tenants = tenantsFake();
  const audit = new FakeAudit();
  const diagnostics = diag
    ? new Diagnostics({
        kube,
        tenants,
        audit,
        config: {
          namespacePrefix: 'tenant-',
          platformNamespaces: ['platform'],
          argocdNamespace: 'argocd',
          hubSlug: 'hub',
        },
      })
    : null;
  const telemetry = {
    latest: async (slug) =>
      slug === 'acme'
        ? {
            latest: {
              reportedAt: new Date(NOW - 90_000),
              health: 'ok',
              drift: false,
              hashes: { agents: HASH('a') },
              packVersion: '1.2.0',
              openclawVersion: '2026.9.30',
              body: { sidecarVersion: '0.4.1', env: 'secret-ish payload' },
            },
            expected: { hashes: { agents: HASH('b') } },
          }
        : { latest: null, history: [], expected: null },
  };
  const docs = {
    enabled: true,
    calls: [],
    read: async (q) => {
      docs.calls.push(q);
      if (docsFail) throw docsFail;
      return { repo: q.repo, path: q.path, ref: q.ref, sha: 'pinsha', text: VERSIONS };
    },
  };
  const llmproxy = llm
    ? {
        enabled: true,
        health: async () => ({
          ready: true,
          live: true,
          readiness: { litellmVersion: '1.80.0' },
          at: new Date(NOW).toISOString(),
        }),
      }
    : { enabled: false };
  const svc = new FleetStatus({
    tenants,
    telemetry,
    docs,
    diagnostics,
    llmproxy,
    config: {
      fleetRepo: 'example-org/example-fleet',
      fleetBase: 'main',
      hubSlug: 'hub',
      namespacePrefix: 'tenant-',
    },
    now: () => NOW,
  });
  return { svc, docs, kube };
}

test('parseShape and TtlCache', async () => {
  const q = (v) => new URLSearchParams(v === undefined ? '' : `shape=${v}`);
  assert.equal(parseShape(q()), 'default');
  assert.equal(parseShape(q('rows')), 'rows');
  assert.throws(
    () => parseShape(q('csv')),
    (e) => e.status === 400,
  );
  let t = 0;
  let n = 0;
  const c = new TtlCache({ seconds: 60, now: () => t });
  await c.get('k', async () => ++n);
  await c.get('k', async () => ++n);
  assert.equal(n, 1);
  t = 61_000;
  await c.get('k', async () => ++n);
  assert.equal(n, 2);
  await assert.rejects(
    c.get('x', async () => {
      throw new Error('boom');
    }),
  );
  assert.equal(await c.get('x', async () => 'ok'), 'ok', 'a failure is not cached');
});

test('fleet status: registry x telemetry x versions.yaml pins x Argo, worst-of rollup, drift', async () => {
  const { svc, docs } = statusRig();
  const out = await svc.status();
  assert.deepEqual(out.unavailable, {});
  assert.deepEqual(
    docs.calls,
    [{ repo: 'example-org/example-fleet', path: 'versions.yaml', ref: 'main' }],
    'pins come through the docs proxy',
  );
  assert.equal(out.pins.chart, '0.0.0-dev.2');
  assert.equal(out.pins.sha, 'pinsha');
  const acme = out.tenants.find((t) => t.slug === 'acme');
  assert.equal(acme.namespace, 'tenant-acme');
  assert.deepEqual(acme.pack, {
    name: 'acme-pack',
    version: '1.2.0',
    desired: '1.2.0',
    pin: '1.2.0',
    drift: false,
  });
  assert.deepEqual(acme.chart, { version: '0.0.0-dev.2', pin: '0.0.0-dev.2', drift: false });
  assert.equal(acme.openclawVersion, '2026.9.30');
  assert.equal(acme.sidecarVersion, '0.4.1');
  assert.equal(acme.telemetry.ageSeconds, 90);
  assert.equal(acme.telemetry.expectedDrift, true);
  assert.deepEqual(acme.telemetry.driftLayers, ['agents']);
  assert.equal(acme.argo.count, 1);
  assert.equal(acme.argo.sync, 'Synced');
  const labs = out.tenants.find((t) => t.slug === 'acme-labs');
  assert.equal(labs.telemetry, null, 'no telemetry yet');
  assert.equal(labs.argo.count, 2, 'the spoke and its module Application');
  assert.equal(labs.argo.sync, 'OutOfSync');
  assert.equal(labs.argo.health, 'Degraded');
  assert.equal(labs.argo.error, 'one or more objects failed to apply');
  assert.deepEqual(labs.chart, { version: '0.0.0-dev.1', pin: '0.0.0-dev.2', drift: true });
  assert.ok(
    !JSON.stringify(out).includes('secret-ish payload'),
    'telemetry body fields are picked, not copied',
  );
});

test('fleet status G2: every Application no spoke claims is a hub component; llm-proxy carries the probe', async () => {
  const { svc } = statusRig();
  const out = await svc.status();
  assert.deepEqual(
    out.hub.map((h) => h.component),
    ['axle-platform', 'hub-agents', 'hub-chat', 'keycloak', 'llm-proxy'],
  );
  assert.equal(out.hub.find((h) => h.component === 'hub-chat').argo.health, 'Progressing');
  assert.deepEqual(out.hub.find((h) => h.component === 'llm-proxy').probe, {
    ok: true,
    ready: true,
    live: true,
    version: '1.80.0',
    at: new Date(NOW).toISOString(),
  });
  assert.equal(out.hub.find((h) => h.component === 'keycloak').probe, null);
  assert.equal(
    out.tenants.find((t) => t.slug === 'hub').argo.count,
    2,
    'the hub registry row still sees its own namespace',
  );
});

test('fleet status degrades per source: no Argo, no pins, no proxy -> partial data with reasons', async () => {
  const { svc } = statusRig({
    diag: false,
    docsFail: Object.assign(new Error('x'), { status: 403 }),
    llm: false,
  });
  const out = await svc.status();
  assert.deepEqual(Object.keys(out.unavailable).sort(), ['argo', 'llmProxy', 'pins']);
  assert.match(out.unavailable.argo, /diagnostics not available/);
  assert.match(out.unavailable.llmProxy, /LITELLM_ADMIN_KEY/);
  assert.equal(out.pins, null);
  assert.deepEqual(out.hub, []);
  const acme = out.tenants.find((t) => t.slug === 'acme');
  assert.equal(acme.argo, null);
  assert.deepEqual(acme.chart, { version: null, pin: null, drift: null });
  assert.equal(acme.telemetry.ageSeconds, 90, 'telemetry still answers');
});

test('fleet status rows: one per tenant then one per hub component, exactly the fleet-health columns', async () => {
  const { svc } = statusRig();
  const rows = svc.rows(await svc.status());
  assert.equal(rows.length, 3 + 5);
  for (const r of rows) assert.deepEqual(Object.keys(r), [...FLEET_STATUS_COLUMNS]);
  const acme = rows.find((r) => r.slug === 'acme');
  assert.equal(acme.kind, 'tenant');
  assert.equal(acme.drift, true, 'expected-hash drift counts');
  assert.equal(acme.drift_layers, 'agents');
  assert.equal(acme.snapshot_at, new Date(NOW).toISOString());
  const proxy = rows.find((r) => r.component === 'llm-proxy');
  assert.deepEqual(
    {
      kind: proxy.kind,
      slug: proxy.slug,
      probe_ok: proxy.probe_ok,
      argo_health: proxy.argo_health,
    },
    { kind: 'hub', slug: 'hub', probe_ok: true, argo_health: 'Healthy' },
  );
  assert.equal(
    pinsFrom(parseYaml('axle:\n  chart: "x"\n')).chart,
    'x',
    'axle.chart is the fallback pin',
  );
});

// ---- spend ----

const spendRow = (o) =>
  normaliseRow({
    request_id: o.id,
    spend: o.spend,
    total_tokens: o.tokens ?? 100,
    startTime: o.at || H(2),
    model: o.model || 'gemini-2.5-flash',
    end_user: o.endUser || '',
    metadata: o.alias ? { user_api_key_alias: o.alias } : {},
    request_tags: o.tags || [],
  });

function spendRig({ budgets = true, proxy = true, spendEnabled = true } = {}) {
  const clock = { t: NOW };
  const rows = [
    spendRow({ id: '1', alias: 'tenant-acme', spend: 1.5, endUser: 'agent:sophia_marketing' }),
    spendRow({ id: '2', alias: 'tenant-acme', spend: 0.5, endUser: 'agent:unknown' }),
    spendRow({ id: '3', alias: 'tenant-acme-chat', spend: 0.25, model: 'claude-sonnet' }),
    spendRow({ id: '4', alias: 'tenant-acme-labs', spend: 2, at: H(30) }),
    spendRow({ id: '5', alias: 'hub-agents', spend: 3, endUser: 'agent:carlos' }),
    spendRow({ id: '6', spend: 0.1 }),
    spendRow({ id: '7', alias: 'tenant-acme', spend: 9, at: H(24 * 40) }),
  ];
  const spend = {
    enabled: spendEnabled,
    calls: 0,
    rowsFor: async () => {
      spend.calls += 1;
      return { rows, truncated: false, pages: 1 };
    },
  };
  const llmbudget = budgets
    ? {
        enabled: true,
        desired: async () => ({
          teams: [
            { slug: 'acme', teamId: 'axle-tenant-acme', maxBudget: 100, alertPercent: 80 },
            { slug: 'hub', teamId: 'axle-hub', maxBudget: 500, alertPercent: 80 },
          ],
          spokeSlugs: ['acme', 'acme-labs'],
        }),
        teamInfo: async (id) =>
          id === 'axle-tenant-acme'
            ? {
                team_id: id,
                max_budget: 100,
                spend: 120,
                budget_duration: '30d',
                budget_reset_at: '2026-11-01T00:00:00Z',
              }
            : null,
      }
    : { enabled: false };
  const llmproxy = proxy
    ? {
        enabled: true,
        listKeyRows: async () => [
          {
            token: 'hash-1',
            key_name: 'sk-...1',
            key_alias: 'tenant-acme',
            max_budget: null,
            spend: 30,
            budget_duration: null,
          },
          {
            token: 'hash-2',
            key_name: 'sk-...2',
            key_alias: 'tenant-acme-chat',
            max_budget: 10,
            spend: 4,
            budget_duration: '30d',
            budget_reset_at: '2026-11-01T00:00:00Z',
          },
          {
            token: 'hash-3',
            key_name: 'sk-...3',
            key_alias: 'tenant-acme-labs',
            max_budget: 40,
            spend: 41,
            budget_duration: '30d',
          },
          {
            token: 'hash-4',
            key_name: 'sk-...4',
            key_alias: 'hub-agents',
            max_budget: null,
            spend: 200,
          },
          { token: 'hash-5', key_name: 'sk-...5', key_alias: null },
        ],
      }
    : { enabled: false };
  const svc = new FleetSpend({
    spend,
    tenants: tenantsFake(),
    llmproxy,
    llmbudget,
    config: { hubSlug: 'hub' },
    now: () => clock.t,
  });
  return { svc, spend, clock };
}

test('fleet spend: since window, tenant attribution longest slug first, unattributed end users and rows', () => {
  assert.equal(parseFleetSince(new URLSearchParams('')), '24h');
  for (const v of ['24h', '7d', '30d'])
    assert.equal(parseFleetSince(new URLSearchParams(`since=${v}`)), v);
  for (const v of ['1h', '31d', 'yesterday'])
    assert.throws(
      () => parseFleetSince(new URLSearchParams(`since=${v}`)),
      (e) => e.status === 400,
    );
  const order = ['acme-labs', 'acme', 'hub'];
  assert.equal(
    tenantOfRow(spendRow({ alias: 'tenant-acme-labs', spend: 1 }), order, 'hub'),
    'acme-labs',
  );
  assert.equal(
    tenantOfRow(spendRow({ alias: 'tenant-acme-chat', spend: 1 }), order, 'hub'),
    'acme',
  );
  assert.equal(tenantOfRow(spendRow({ alias: 'runner-abc', spend: 1 }), order, 'hub'), 'hub');
  assert.equal(tenantOfRow(spendRow({ spend: 1 }), order, 'hub'), UNATTRIBUTED);
});

test('fleet spend: grouped by tenant x key x model x persona with budgets from fleet, LiteLLM team and keys', async () => {
  const { svc } = spendRig();
  const { out } = await svc.read('7d');
  assert.equal(out.window, '7d');
  assert.deepEqual(out.unavailable, {});
  const acme = out.tenants.find((t) => t.slug === 'acme');
  assert.equal(acme.spendUsd, 2.25, 'the 40-day-old row is outside 7d');
  assert.deepEqual(acme.byPersona, {
    'sophia-marketing': { spendUsd: 1.5, requests: 1, tokens: 100 },
    [UNATTRIBUTED]: { spendUsd: 0.75, requests: 2, tokens: 200 },
  });
  assert.deepEqual(Object.keys(acme.byKey).sort(), ['tenant-acme', 'tenant-acme-chat']);
  assert.equal(acme.budget.monthlyUsd, 100);
  assert.equal(acme.budget.source, 'fleet');
  assert.equal(acme.budget.softAlertUsd, 80);
  assert.equal(acme.budget.softAlert, true);
  assert.equal(acme.budget.hardStop, true, 'team spend 120 over its 100 cap');
  assert.equal(acme.budget.budgetDuration, '30d');
  assert.deepEqual(
    acme.budget.keys.map((k) => k.alias),
    ['tenant-acme', 'tenant-acme-chat'],
  );
  const labs = out.tenants.find((t) => t.slug === 'acme-labs');
  assert.equal(labs.spendUsd, 2);
  assert.equal(labs.budget.monthlyUsd, 40, 'registry budgets.monthlyUsd where the fleet has none');
  assert.equal(labs.budget.source, 'registry');
  assert.equal(labs.budget.hardStop, false, 'L2: a key over its cap is not a team hard stop');
  assert.deepEqual(labs.budget.keyCapped, ['tenant-acme-labs'], 'key spend 41 over its 40 cap');
  const hub = out.tenants.find((t) => t.slug === 'hub');
  assert.equal(hub.spendUsd, 3);
  assert.deepEqual(
    hub.budget.keys.map((k) => k.alias),
    ['hub-agents'],
  );
  const un = out.tenants.find((t) => t.slug === UNATTRIBUTED);
  assert.equal(un.spendUsd, 0.1);
  assert.equal(un.budget, null);
  assert.equal(out.groups[0].tenant, 'hub', 'groups sorted by spend');
  const text = JSON.stringify(out);
  assert.ok(!/hash-|sk-\.\.\.|key_name|"token"/.test(text), 'no key material');
});

test('fleet spend: cached 60 s per window; rows carry the fleet-spend columns', async () => {
  const { svc, spend, clock } = spendRig();
  const res = await svc.read('24h');
  await svc.read('24h');
  assert.equal(spend.calls, 1, 'second read within 60 s is cached');
  await svc.read('7d');
  assert.equal(spend.calls, 2, 'per window');
  clock.t += 61_000;
  await svc.read('24h');
  assert.equal(spend.calls, 3);
  const rows = svc.rows(res);
  assert.ok(rows.length >= 5);
  for (const r of rows) assert.deepEqual(Object.keys(r), [...FLEET_SPEND_COLUMNS]);
  const r1 = rows.find((r) => r.tenant === 'acme' && r.persona === 'sophia-marketing');
  assert.deepEqual(
    {
      day: r1.day,
      key: r1.key_alias,
      usd: r1.spend_usd,
      budget: r1.budget_usd,
      pct: r1.soft_alert_pct,
      stop: r1.hard_stop,
    },
    { day: '2026-10-06', key: 'tenant-acme', usd: 1.5, budget: 100, pct: 80, stop: true },
  );
  assert.ok(rows.some((r) => r.persona === UNATTRIBUTED));
  assert.ok(!rows.some((r) => r.tenant === 'acme-labs'), '30 h old row is outside 24h');
});

test('fleet spend: a warn-only spoke keeps its budgetUsd as monthlyUsd and still soft-alerts', async () => {
  // `budgets.hardStop: false` (warn-only): the reconciler enforces no cap, so the team's maxBudget is null while
  // budgetUsd is the monthly budget. Reading maxBudget here would show the spoke as having no budget at all.
  const warnOnly = async (team, spend) => {
    const llmbudget = {
      enabled: true,
      desired: async () => ({
        teams: [{ slug: 'acme', teamId: 'axle-tenant-acme', ...team }],
        spokeSlugs: ['acme'],
      }),
      teamInfo: async (id) =>
        id === 'axle-tenant-acme'
          ? { team_id: id, max_budget: null, spend, budget_duration: '30d' }
          : null,
    };
    const svc = new FleetSpend({
      spend: { enabled: true, rowsFor: async () => ({ rows: [], truncated: false }) },
      tenants: tenantsFake([{ slug: 'acme', profile: 'standard', status: 'active', budgets: {} }]),
      llmproxy: { enabled: false },
      llmbudget,
      config: { hubSlug: 'hub' },
      now: () => NOW,
    });
    const { out } = await svc.read('24h');
    return out.tenants.find((t) => t.slug === 'acme').budget;
  };
  const b = await warnOnly(
    { budgetUsd: 1000, hardStop: false, maxBudget: null, alertPercent: 80 },
    838,
  );
  assert.equal(b.monthlyUsd, 1000, 'budgetUsd, not the null enforced maxBudget');
  assert.equal(b.source, 'fleet');
  assert.equal(b.alertPercent, 80);
  assert.equal(b.softAlertUsd, 800);
  assert.equal(b.softAlert, true, 'spend 838 is over the 800 soft budget');
  assert.equal(b.hardStop, false, 'warn-only: the team is never over a cap it does not have');
  const soft = await warnOnly(
    { budgetUsd: 1000, hardStop: false, maxBudget: null, softBudget: 750, alertPercent: 80 },
    760,
  );
  assert.equal(soft.softAlertUsd, 750, 'the policy soft budget passes through');
  assert.equal(soft.softAlert, true);
});

test('fleet spend degrades: no budget policy or proxy -> unavailable; no spend key -> 503 with reason', async () => {
  const { svc } = spendRig({ budgets: false, proxy: false });
  const { out } = await svc.read('24h');
  assert.match(out.unavailable.budgets, /budget policy not configured/);
  assert.match(out.unavailable.keys, /LITELLM_ADMIN_KEY/);
  assert.equal(out.tenants.find((t) => t.slug === 'acme').budget.keys.length, 0);
  const off = spendRig({ spendEnabled: false }).svc;
  await assert.rejects(
    off.read('24h'),
    (e) => e.status === 503 && /LITELLM_SPEND_KEY/.test(e.details.reason),
  );
  const failing = spendRig().svc;
  failing.spend.rowsFor = async () => {
    throw Object.assign(new Error('llm proxy answered 500 on spend logs'), { status: 502 });
  };
  await assert.rejects(failing.read('24h'), (e) => e.status === 503 && Boolean(e.details.reason));
});

// ---- projects ----

const SECRET = [
  'TOP SECRET CARD TITLE',
  'PRIVATE DESCRIPTION BODY',
  'CONFIDENTIAL COMMENT TEXT',
  'FINDING DETAIL TEXT',
  'EPIC TITLE TEXT',
];
const LISTS7 = ['Backlog', 'In Progress', 'QA', 'Question', 'Blockers', 'Human Review', 'Done'];

function sweepBoard() {
  const c = (id, list, o = {}) => ({
    id,
    name: `${SECRET[0]} ${id}`,
    description: SECRET[1],
    list,
    labels: o.labels || [],
    state: { card: id, status: o.status || 'in-progress', owner_type: o.ownerType || 'persona' },
    createdAt: H(100),
    updatedAt: o.updatedAt || H(5),
    lastComment: { shape: 'REPORT', by: 'x', at: o.commentAt || H(3), text: SECRET[2] },
  });
  const epic = {
    id: 'EPIC',
    name: SECRET[4],
    list: 'Backlog',
    state: { card: 'EPIC', status: 'executing', phase: 'P1', estimate_usd: 100, cap_usd: 150 },
    createdAt: H(200),
  };
  return {
    board: { id: 'b1', name: 'Runway dashboard', projectId: 'p1' },
    lists: LISTS7.map((name, i) => ({ id: `l${i}`, name, cards: 0 })),
    epic,
    cards: [
      epic,
      c('C01', 'In Progress'),
      c('C02', 'Human Review', { commentAt: H(50), ownerType: 'human', status: 'human-review' }),
      c('C03', 'Backlog', { labels: ['needs-human'], commentAt: H(10) }),
      c('C04', 'Done', { status: 'done' }),
      c('C05', 'QA'),
    ],
    windowSpendUsd: 120,
    findings: [
      { rule: 'OVER_ESTIMATE', cardId: 'EPIC', card: SECRET[4], detail: SECRET[3], action: 'turn' },
      { rule: 'QA_WAIT', cardId: 'C05', card: SECRET[0], detail: SECRET[3], action: 'turn' },
      {
        rule: 'NO_REPORT',
        cardId: 'C01',
        card: SECRET[0],
        detail: SECRET[3],
        action: 'turn',
        escalate: true,
      },
      { rule: 'QA_WAIT', cardId: 'C05', card: SECRET[0], detail: SECRET[3], action: 'turn' },
    ],
    counts: { cards: 6 },
    mode: 'report',
    runId: 'run-1',
    sweptAt: H(1),
    history: [{ findings: [{ card: SECRET[0], detail: SECRET[3] }] }],
  };
}

function projectsRig({ enabled = true, runners = true } = {}) {
  const sweep = {
    enabled,
    tenantSlugs: ['other', 'acme'],
    projects: async (slug) => {
      if (slug === 'other')
        throw Object.assign(new Error('relation project_sweep does not exist'), { status: 500 });
      return {
        slug,
        mode: 'report',
        runId: 'run-1',
        sweptAt: H(1),
        rules: [],
        boards: [sweepBoard()],
      };
    },
  };
  const runnerRows = {
    running: [{ slug: 'acme', cardId: 'C01', ticket: 'C01', title: SECRET[0] }],
    queued: [
      {
        slug: 'acme',
        cardId: null,
        ticket: 'https://boards.example.test/cards/C05',
        title: SECRET[0],
      },
      { slug: 'acme', cardId: 'zzz', ticket: 'nope' },
    ],
  };
  const r = runners ? { list: async ({ status }) => runnerRows[status] || [] } : null;
  return new FleetProjects({ sweep, runners: r, now: () => NOW });
}

test('fleet projects: counts per tenant x board from the sweep read model', async () => {
  const out = await projectsRig().read();
  assert.deepEqual(
    out.tenants.map((t) => t.slug),
    ['acme', 'other'],
  );
  const acme = out.tenants[0];
  assert.equal(acme.runnersInFlight, 3);
  const b = acme.boards[0];
  assert.equal(b.tenant, 'acme');
  assert.equal(b.boardName, 'Runway dashboard');
  assert.equal(b.profile, 'standard');
  assert.equal(b.phase, 'P1');
  assert.equal(b.cards, 5, 'the EPIC is not counted');
  assert.deepEqual(b.byList, {
    Backlog: 1,
    'In Progress': 1,
    QA: 1,
    Question: 0,
    Blockers: 0,
    'Human Review': 1,
    Done: 1,
  });
  assert.equal(b.waitingOnHuman, 2, 'Human Review and the needs-human label');
  assert.equal(b.oldestWaitingHours, 50);
  assert.equal(b.stalled, 2, 'distinct stalled cards');
  assert.equal(b.findings, 4);
  assert.deepEqual(b.rules, { OVER_ESTIMATE: 1, QA_WAIT: 2, NO_REPORT: 1 });
  assert.equal(b.overEstimate, true);
  assert.equal(b.overCap, false);
  assert.deepEqual([b.estimateUsd, b.capUsd, b.windowSpendUsd], [100, 150, 120]);
  assert.equal(b.runnersInFlight, 2, 'by card id and by card number in the ticket');
  const other = out.tenants[1];
  assert.deepEqual(other.boards, []);
  assert.match(other.unavailable, /sweep read model unreadable/);
  assert.equal(other.runnersInFlight, 0);
});

test('fleet projects schema: no card title, description, comment text or finding detail can appear', async () => {
  // Field level: the allowlist names no text field, and every row has exactly the allowlist.
  for (const f of FORBIDDEN_PROJECT_FIELDS) {
    assert.ok(!FLEET_PROJECT_FIELDS.includes(f), `${f} is not a project field`);
    assert.ok(!FLEET_PROJECT_COLUMNS.includes(f), `${f} is not a dataset column`);
  }
  const svc = projectsRig();
  const out = await svc.read();
  const rows = svc.rows(out);
  for (const b of out.tenants.flatMap((t) => t.boards))
    assert.deepEqual(Object.keys(b), [...FLEET_PROJECT_FIELDS]);
  for (const r of rows) assert.deepEqual(Object.keys(r), [...FLEET_PROJECT_COLUMNS]);
  // Value level: whatever the snapshot holds, no card text reaches either shape.
  const hostile = sweepBoard();
  hostile.board.extra = SECRET[0];
  hostile.cards.push({
    id: 'C09',
    name: SECRET[0],
    description: SECRET[1],
    list: 'Done',
    comments: [{ text: SECRET[2] }],
  });
  const one = boardRow('acme', hostile, { runners: [], nowMs: NOW });
  for (const text of [JSON.stringify(out), JSON.stringify(rows), JSON.stringify(one)]) {
    for (const s of SECRET) assert.ok(!text.includes(s), `${s} leaked`);
  }
  // OpenAPI level: the documented board object is closed and lists exactly the allowlist.
  const spec = readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8').split('\n');
  // biome-ignore lint/complexity/useIndexOf: index lookup is existing behavior
  const start = spec.findIndex((l) => l === '    FleetProjectBoard:');
  assert.ok(start > 0, 'FleetProjectBoard schema exists');
  const block = [];
  for (const l of spec.slice(start + 1)) {
    if (/^ {4}\S/.test(l) || /^ {2}\S/.test(l)) break;
    block.push(l);
  }
  assert.ok(
    block.some((l) => l.trim() === 'additionalProperties: false'),
    'closed schema',
  );
  const props = block.map((l) => /^ {8}([A-Za-z]+): /.exec(l)?.[1]).filter(Boolean);
  assert.deepEqual(props, [...FLEET_PROJECT_FIELDS]);
});

test('fleet projects: rows by standard list role; workflow boards map Review onto QA; 503 without the sweep', async () => {
  const svc = projectsRig();
  const rows = svc.rows(await svc.read());
  assert.equal(rows.length, 1);
  assert.deepEqual(
    {
      qa: rows[0].cards_qa,
      hr: rows[0].cards_human_review,
      other: rows[0].cards_other,
      lists: JSON.parse(rows[0].list_counts).QA,
    },
    { qa: 1, hr: 1, other: 0, lists: 1 },
  );
  const wf = sweepBoard();
  wf.lists = [
    'Intake',
    'P0 Research',
    'Plan',
    'Ready',
    'In Progress',
    'Review',
    'Human Review',
    'Blockers',
    'Done',
  ].map((name) => ({ name }));
  wf.cards = [
    wf.epic,
    { id: 'W1', list: 'Review', state: {} },
    { id: 'W2', list: 'Intake', state: {} },
  ];
  const row = svc.rows({
    generatedAt: 'x',
    tenants: [{ boards: [boardRow('acme', wf, { runners: null, nowMs: NOW })] }],
  })[0];
  assert.deepEqual(
    {
      profile: row.profile,
      qa: row.cards_qa,
      other: row.cards_other,
      runners: row.runners_in_flight,
    },
    { profile: 'workflow-v1', qa: 1, other: 1, runners: null },
  );
  const noRunners = await projectsRig({ runners: false }).read();
  assert.match(noRunners.unavailable.runners, /runners are not configured/);
  await assert.rejects(
    projectsRig({ enabled: false }).read(),
    (e) => e.status === 503 && /SWEEP_TENANTS/.test(e.details.reason),
  );
});

test('fleet projects: Admin Review and mixed boards aggregate into cards_human_review and waitingOnHuman', () => {
  const svc = projectsRig();
  const mixed = sweepBoard();
  mixed.lists = [
    'Backlog',
    'In Progress',
    'QA',
    'Question',
    'Blockers',
    'Admin Review',
    'Human Review',
    'Done',
  ].map((name, i) => ({ id: `l-${i}`, name }));
  mixed.cards = [
    mixed.epic,
    {
      id: 'A1',
      list: 'Admin Review',
      labels: ['needs-admin'],
      updatedAt: H(4),
      state: { status: 'admin-review', owner_type: 'persona' },
    },
    {
      id: 'H1',
      list: 'Human Review',
      labels: ['human-only'],
      updatedAt: H(8),
      state: { status: 'human-review', owner_type: 'human' },
    },
  ];
  const br = boardRow('acme', mixed, { runners: null, nowMs: NOW });
  assert.equal(br.profile, 'standard');
  assert.equal(br.waitingOnHuman, 2);
  const row = svc.rows({ generatedAt: 'x', tenants: [{ boards: [br] }] })[0];
  assert.equal(row.cards_human_review, 2);
  assert.equal(row.cards_other, 0);
});

// ---- llm keys ----

// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ADMIN = 'sk-' + 'a'.repeat(40);
function keysProxy({ fail = false } = {}) {
  const keys = [
    {
      token: 'hash-a',
      key_name: 'sk-...aaaa',
      key_alias: 'tenant-acme-labs',
      models: ['gemini-2.5-flash', 'simple'],
      max_budget: 40,
      spend: 12.5,
      budget_duration: '30d',
      budget_reset_at: '2026-11-01T00:00:00Z',
      team_id: 'axle-tenant-acme-labs',
      metadata: { note: 'private' },
    },
    {
      token: 'hash-b',
      key_name: 'sk-...bbbb',
      key_alias: 'hub-agents',
      models: ['gemini-2.5-flash'],
      max_budget: null,
      spend: 200,
      budget_duration: null,
    },
    {
      token: 'hash-c',
      key_name: 'sk-...cccc',
      key_alias: 'tenant-acme',
      models: [],
      max_budget: 100,
      spend: 1,
      budget_duration: '30d',
      expires: '2027-01-01T00:00:00Z',
      blocked: true,
    },
    { token: 'hash-d', key_name: 'sk-...dddd', key_alias: null, models: [] },
  ];
  const fetchImpl = async (url) => {
    if (fail) throw new Error('ECONNREFUSED');
    const u = new URL(url);
    if (u.pathname === '/key/list')
      return { ok: true, status: 200, json: async () => ({ keys, total_pages: 1 }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return new LlmProxy({
    fetchImpl,
    config: { url: 'http://llm-proxy.test:4000', adminKey: ADMIN },
  });
}

test('llm keys: the key listing shaped to budget fields, tenant by alias, never a token', async () => {
  const svc = new LlmKeys({
    llmproxy: keysProxy(),
    tenants: tenantsFake(),
    config: { hubSlug: 'hub' },
    now: () => NOW,
  });
  const out = await svc.read();
  assert.equal(out.count, 4);
  assert.deepEqual(
    out.keys.map((k) => k.alias),
    ['hub-agents', 'tenant-acme', 'tenant-acme-labs', null],
  );
  for (const k of out.keys) assert.deepEqual(Object.keys(k), [...LLM_KEY_FIELDS]);
  const labs = out.keys.find((k) => k.alias === 'tenant-acme-labs');
  assert.deepEqual(labs, {
    alias: 'tenant-acme-labs',
    tenant: 'acme-labs',
    teamId: 'axle-tenant-acme-labs',
    maxBudget: 40,
    spend: 12.5,
    budgetDuration: '30d',
    budgetResetAt: '2026-11-01T00:00:00.000Z',
    models: ['gemini-2.5-flash', 'simple'],
    blocked: false,
    expires: null,
  });
  assert.equal(out.keys.find((k) => k.alias === 'tenant-acme').tenant, 'acme');
  assert.equal(out.keys.find((k) => k.alias === 'hub-agents').tenant, 'hub');
  const rows = svc.rows(out);
  for (const r of rows) assert.deepEqual(Object.keys(r), [...LLM_KEY_COLUMNS]);
  assert.equal(rows.find((r) => r.alias === 'tenant-acme-labs').models, 'gemini-2.5-flash,simple');
  for (const text of [JSON.stringify(out), JSON.stringify(rows)])
    assert.ok(!/hash-|sk-\.\.\.|key_name|"token"|private|a{40}/.test(text), 'no key material');
  await assert.rejects(
    new LlmKeys({ llmproxy: keysProxy({ fail: true }), tenants: tenantsFake() }).read(),
    (e) => e.status === 503 && e.details.reason === 'llm-proxy unavailable',
  );
  await assert.rejects(
    new LlmKeys({ llmproxy: new LlmProxy({ config: {} }), tenants: tenantsFake() }).read(),
    (e) => e.status === 503 && /LITELLM_ADMIN_KEY/.test(e.details.reason),
  );
});

// ---- routes ----

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-fleet');

async function withRoutes(fn, svcOver = {}) {
  const tokens = {
    reliability: mintHubAgentToken('mateo'),
    modelops: mintHubAgentToken('miguel'),
    support: mintHubAgentToken('sonya'),
    tenant: mintTenantToken('acme'),
  };
  const rows = {
    [tokens.reliability.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'mateo',
      role: 'reliability',
      scopes: scopesForRole('reliability'),
    },
    [tokens.modelops.hash]: {
      id: 'b',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'miguel',
      role: 'modelops',
      scopes: scopesForRole('modelops'),
    },
    [tokens.support.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'sonya',
      role: 'support',
      scopes: scopesForRole('support'),
    },
    [tokens.tenant.hash]: { id: 'd', slug: 'acme', kind: 'tenant' },
  };
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
    oidc: verifier,
  });
  const audit = new FakeAudit();
  const status = statusRig().svc;
  const spend = spendRig().svc;
  const projects = projectsRig();
  const keys = new LlmKeys({ llmproxy: keysProxy(), tenants: tenantsFake(), now: () => NOW });
  const router = buildRouter({
    tenants: tenantsFake(),
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    fleetStatus: status,
    fleetSpend: spend,
    fleetProjects: projects,
    llmkeys: keys,
    hubSlug: 'hub',
    ...svcOver,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (token, path) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn({
      get,
      tokens,
      audit,
      human: () => mint(hubKey, claims({ groups: ['/hub-admins'] })),
    });
  } finally {
    server.close();
  }
}

const ROUTES = ['/api/fleet/status', '/api/fleet/spend', '/api/fleet/projects', '/api/llm/keys'];

test('routes: hub-admin human, hub token and fleet:read personas read; tenant tokens and scope-less personas 403', async () => {
  for (const k of ROUTES)
    assert.equal(HUMAN_ROUTES[`GET ${k}`], 'hub', `${k} is a hub operator route`);
  await withRoutes(async ({ get, tokens, human, audit }) => {
    for (const path of ROUTES) {
      for (const t of [HUB, tokens.reliability.token, human()])
        assert.equal((await get(t, path)).status, 200, path);
      const tenant = await get(tokens.tenant.token, path);
      assert.equal(tenant.status, 403, `tenant ${path}`);
    }
    // Model Ops (no fleet:read) reads spend by cost:read and keys by llmproxy:read; support (llmproxy:read) only keys.
    assert.deepEqual(
      await Promise.all(ROUTES.map(async (p) => (await get(tokens.modelops.token, p)).status)),
      [403, 200, 403, 200],
    );
    assert.deepEqual(
      await Promise.all(ROUTES.map(async (p) => (await get(tokens.support.token, p)).status)),
      [403, 403, 403, 200],
    );
    const events = audit.events.filter((e) => e.slug === 'hub');
    assert.deepEqual([...new Set(events.map((e) => e.event))].sort(), [
      'fleet.read',
      'llm.read',
      'spend.read',
    ]);
    const humanRead = events.find(
      (e) => e.actor.startsWith('human:') && e.subject === 'fleet/status',
    );
    assert.ok(humanRead, 'the human principal is the audited actor');
    assert.equal(humanRead.data.shape, 'default');
    assert.ok(!JSON.stringify(audit.events).includes(SECRET[0]), 'audit data is counts only');
  });
});

test('routes: shape=rows returns flat arrays; bad shape / since 400; missing services 503 with reason', async () => {
  await withRoutes(async ({ get }) => {
    for (const [path, cols] of [
      ['/api/fleet/status', FLEET_STATUS_COLUMNS],
      ['/api/fleet/spend?since=30d', FLEET_SPEND_COLUMNS],
      ['/api/fleet/projects', FLEET_PROJECT_COLUMNS],
      ['/api/llm/keys', LLM_KEY_COLUMNS],
    ]) {
      const res = await get(HUB, `${path}${path.includes('?') ? '&' : '?'}shape=rows`);
      assert.equal(res.status, 200, path);
      assert.ok(Array.isArray(res.body) && res.body.length > 0, path);
      assert.deepEqual(Object.keys(res.body[0]), [...cols], path);
    }
    assert.equal((await get(HUB, '/api/fleet/status?shape=csv')).status, 400);
    assert.equal((await get(HUB, '/api/fleet/spend?since=90d')).status, 400);
    const spend = await get(HUB, '/api/fleet/spend');
    assert.equal(spend.body.window, '24h');
  });
  await withRoutes(
    async ({ get }) => {
      for (const path of ROUTES) {
        const res = await get(HUB, path);
        assert.equal(res.status, 503, path);
        assert.equal(res.body.reason, 'not configured', path);
      }
    },
    { fleetStatus: null, fleetSpend: null, fleetProjects: null, llmkeys: null },
  );
  await withRoutes(
    async ({ get }) => {
      const res = await get(HUB, '/api/fleet/projects');
      assert.equal(res.status, 503);
      assert.match(res.body.reason, /SWEEP_TENANTS/);
    },
    { fleetProjects: projectsRig({ enabled: false }) },
  );
});

// ---- review defects (hub Pulse code review, 2026-10-07) ----

const manyTenants = (n) =>
  Array.from({ length: n }, (_, i) => ({
    slug: `t${String(i).padStart(2, '0')}x`,
    profile: 'lite',
    status: 'active',
    packName: 'p',
    packVersion: '',
    namespace: '',
    budgets: {},
  }));

test('fleet spend: a failed team read is budgetUnknown with a reason, never "within"; named under unavailable.team', async () => {
  const { svc } = spendRig();
  svc.llmbudget.teamInfo = async (id) => {
    if (id === 'axle-tenant-acme')
      throw Object.assign(new Error('socket hang up'), { status: 502 });
    return null;
  };
  const { out } = await svc.read('24h');
  const acme = out.tenants.find((t) => t.slug === 'acme');
  assert.equal(acme.budget.softAlert, null);
  assert.equal(acme.budget.hardStop, null);
  assert.equal(acme.budget.team, null);
  assert.equal(typeof acme.budget.budgetUnknown, 'string');
  assert.match(acme.budget.budgetUnknown, /LiteLLM team/);
  assert.deepEqual(Object.keys(out.unavailable.team), ['acme']);
  assert.equal(
    out.tenants.find((t) => t.slug === 'acme-labs').budget.budgetUnknown,
    null,
    'an absent team is not a failure',
  );
  const row = svc.rows(await svc.read('24h')).find((r) => r.tenant === 'acme');
  assert.equal(row.hard_stop, null, 'the dataset does not claim a known state either');
});

test('fleet spend: without a budget policy the team cannot be read, so the state is unknown too', async () => {
  const { svc } = spendRig({ budgets: false });
  const { out } = await svc.read('24h');
  const labs = out.tenants.find((t) => t.slug === 'acme-labs');
  assert.equal(labs.budget.monthlyUsd, 40);
  assert.match(labs.budget.budgetUnknown, /budget policy not configured/);
  assert.equal(labs.budget.softAlert, null);
  assert.equal(labs.budget.hardStop, null);
  assert.equal(
    out.unavailable.team,
    undefined,
    'the policy reason is already under unavailable.budgets',
  );
});

test('fleet spend: team reads run in parallel, at most 8 at a time', async () => {
  const list = manyTenants(20);
  let inFlight = 0;
  let peak = 0;
  const llmbudget = {
    enabled: true,
    desired: async () => ({ teams: [], spokeSlugs: list.map((t) => t.slug) }),
    teamInfo: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return null;
    },
  };
  const spend = { enabled: true, rowsFor: async () => ({ rows: [], truncated: false }) };
  const svc = new FleetSpend({
    spend,
    tenants: tenantsFake(list),
    llmproxy: { enabled: false },
    llmbudget,
    config: { hubSlug: 'hub' },
    now: () => NOW,
  });
  const { out } = await svc.read('24h');
  assert.equal(out.tenants.length, 20);
  assert.deepEqual(
    out.tenants.map((t) => t.slug),
    list.map((t) => t.slug),
    'registry order is kept',
  );
  assert.ok(peak > 1, `parallel (peak ${peak})`);
  assert.ok(peak <= 8, `bounded (peak ${peak})`);
});

test('fleet spend L1: a key alias wins over tags and end user; a spoke cannot shift spend to another tenant', () => {
  const order = ['acme-labs', 'acme', 'hub'];
  const row = normaliseRow({
    request_id: 'x',
    spend: 1,
    total_tokens: 1,
    startTime: H(1),
    model: 'm',
    end_user: 'acme-labs',
    user: 'acme-labs',
    metadata: { user_api_key_alias: 'tenant-acme' },
    request_tags: ['tenant:acme-labs'],
  });
  assert.equal(tenantOfRow(row, order, 'hub'), 'acme');
  const hubKeyRow = normaliseRow({
    request_id: 'y',
    spend: 1,
    total_tokens: 1,
    startTime: H(1),
    model: 'm',
    end_user: 'acme',
    metadata: { user_api_key_alias: 'hub-agents' },
    request_tags: ['tenant:acme'],
  });
  assert.equal(
    tenantOfRow(hubKeyRow, order, 'hub'),
    'acme',
    'a non-tenant alias still falls back to tags (hub personas acting for a tenant)',
  );
  const noAlias = normaliseRow({
    request_id: 'z',
    spend: 1,
    total_tokens: 1,
    startTime: H(1),
    model: 'm',
    end_user: '',
    metadata: {},
    request_tags: ['tenant:acme-labs'],
  });
  assert.equal(tenantOfRow(noAlias, order, 'hub'), 'acme-labs');
});

test('fleet spend L2: a capped key is keyCapped, not a team hard stop', async () => {
  const { svc } = spendRig();
  const { out } = await svc.read('24h');
  const labs = out.tenants.find((t) => t.slug === 'acme-labs');
  assert.equal(labs.budget.hardStop, false, 'no team over its cap');
  assert.deepEqual(labs.budget.keyCapped, ['tenant-acme-labs']);
  const acme = out.tenants.find((t) => t.slug === 'acme');
  assert.equal(acme.budget.hardStop, true);
  assert.deepEqual(acme.budget.keyCapped, []);
});

test('fleet spend (#2330): hub service keys show softBudget and keyCapped clears when maxBudget is null; budget-table cap detected', async () => {
  const { svc } = spendRig();
  svc.llmproxy = {
    enabled: true,
    listKeyRows: async () => [
      {
        key_alias: 'hub-agents',
        max_budget: null,
        spend: 120,
        budget_duration: '30d',
      },
      {
        key_alias: 'reviewer',
        max_budget: null,
        spend: 42,
        budget_duration: '30d',
        litellm_budget_table: { soft_budget: 40 },
      },
      {
        key_alias: 'mcp-image-gen',
        max_budget: null,
        spend: 55,
        budget_duration: '30d',
        litellm_budget_table: { max_budget: 50, soft_budget: 40 },
      },
    ],
  };
  const { out } = await svc.read('24h');
  const hub = out.tenants.find((t) => t.slug === 'hub');
  const rev = hub.budget.keys.find((k) => k.alias === 'reviewer');
  assert.equal(rev.maxBudget, null);
  assert.equal(rev.softBudget, 40);
  const img = hub.budget.keys.find((k) => k.alias === 'mcp-image-gen');
  assert.equal(img.maxBudget, 50, 'budget-table max_budget surfaces as effective maxBudget');
  assert.equal(img.softBudget, 40);
  assert.deepEqual(hub.budget.keyCapped, ['mcp-image-gen']);
});

test('fleet status: a slow llm-proxy probe times out on its own deadline and the page still answers', async () => {
  const { svc } = statusRig();
  svc.llmproxy = { enabled: true, health: () => new Promise(() => {}) };
  svc.cfg.probeTimeoutMs = 50;
  // withDeadline unrefs its timer so a hung probe cannot hold the process open. Node's test
  // runner treats an empty ref set as finished and cancels the test before that timer fires.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const started = Date.now();
    const out = await svc.status();
    assert.ok(Date.now() - started < 2000, 'did not wait for the proxy');
    assert.match(out.unavailable.llmProxy, /timed out/);
    assert.equal(out.tenants.length, 3);
    assert.equal(out.hub.find((h) => h.component === 'llm-proxy').probe, null);
  } finally {
    clearInterval(keepAlive);
  }
});

test('fleet status: per-tenant telemetry is read in parallel (bounded) and the answer is cached 30 s', async () => {
  const list = manyTenants(20);
  let inFlight = 0;
  let peak = 0;
  let lists = 0;
  const telemetry = {
    latest: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { latest: null };
    },
  };
  const clock = { t: NOW };
  const tenants = {
    list: async () => {
      lists += 1;
      return list.map((t) => ({ ...t }));
    },
  };
  const svc = new FleetStatus({
    tenants,
    telemetry,
    config: { hubSlug: 'hub' },
    now: () => clock.t,
  });
  const out = await svc.status();
  assert.deepEqual(
    out.tenants.map((t) => t.slug),
    list.map((t) => t.slug),
  );
  assert.ok(peak > 1 && peak <= 8, `bounded parallel (peak ${peak})`);
  await svc.status();
  assert.equal(lists, 1, 'cached');
  clock.t += 31_000;
  await svc.status();
  assert.equal(lists, 2, 'expires after 30 s');
});

test('audit route: ?prefix= filters server-side by event prefix; bad prefixes 400', async () => {
  const audit = new FakeAudit();
  for (const event of ['token.minted', 'request.approved', 'budget.spend', 'token.revoked'])
    await audit.append({ slug: 'hub', event, actor: 'hub', subject: '', data: {} });
  await withRoutes(
    async ({ get }) => {
      const res = await get(HUB, '/api/tenants/hub/audit?prefix=token.&limit=10');
      assert.equal(res.status, 200);
      assert.deepEqual(
        res.body.map((e) => e.event),
        ['token.revoked', 'token.minted'],
      );
      for (const bad of [
        'token',
        'Token.',
        'token.%',
        '.',
        `${'a'.repeat(40)}.`,
        'to_ken.',
        'token..',
      ]) {
        assert.equal(
          (await get(HUB, `/api/tenants/hub/audit?prefix=${encodeURIComponent(bad)}`)).status,
          400,
          bad,
        );
      }
      assert.equal((await get(HUB, '/api/tenants/hub/audit?prefix=request.')).body.length, 1);
      assert.equal(
        (await get(HUB, '/api/tenants/hub/audit')).body.length,
        4,
        'no prefix: unchanged',
      );
    },
    { audit },
  );
});

test('#2165: spoke pulseUrl is parsed from roster/registration, sanitized, and exposed only to hub-admins / hub', async () => {
  const { parseRoster, validateTenantInput } = await import('../src/tenants.js');
  const parsed = parseRoster(
    [
      'tenants:',
      '  - slug: alpha',
      '    profile: standard',
      '    pulseUrl: "https://alpha-pulse.example.test/"',
      '    pulseEnabled: true',
      '  - slug: beta',
      '    profile: lite',
      '    pulseEnabled: false',
      '  - slug: gamma',
      '    profile: standard',
      '    pulseUrl: "http://insecure.example.test"',
      '  - slug: hub',
      '    profile: standard',
      '    namespace: hub',
      '    pulseUrl: "https://hub-pulse.example.test"',
    ].join('\n'),
  );
  const bySlug = Object.fromEntries(parsed.map((t) => [t.slug, t]));
  assert.equal(bySlug.alpha.pulseUrl, 'https://alpha-pulse.example.test');
  assert.equal(bySlug.alpha.pulseEnabled, true);
  assert.equal(bySlug.beta.pulseEnabled, false);
  assert.equal(bySlug.beta.pulseUrl || '', '');
  assert.equal(bySlug.gamma.pulseUrl, '');
  assert.throws(
    () => validateTenantInput({ slug: 'alpha', pulseUrl: 'http://insecure.example.test' }),
    (e) => e.status === 400,
  );

  const pulseRegistry = [
    {
      slug: 'acme',
      profile: 'standard',
      status: 'active',
      packName: 'acme-pack',
      packVersion: '1.2.0',
      namespace: '',
      budgets: {},
      pulseUrl: 'https://acme-pulse.example.test',
      pulseEnabled: true,
    },
    {
      slug: 'acme-labs',
      profile: 'lite',
      status: 'active',
      packName: 'labs-pack',
      packVersion: '',
      namespace: '',
      budgets: {},
      pulseUrl: '',
      pulseEnabled: false,
    },
    {
      slug: 'hub',
      profile: 'standard',
      status: 'active',
      packName: 'hub',
      packVersion: '0.1.1',
      namespace: 'hub',
      budgets: {},
      pulseUrl: 'https://hub-pulse.example.test',
      pulseEnabled: true,
    },
  ];
  const tenants = tenantsFake(pulseRegistry);
  const fleetStatus = new FleetStatus({
    tenants,
    telemetry: { latest: async () => null },
    config: { hubSlug: 'hub', namespacePrefix: 'tenant-' },
    now: () => NOW,
  });

  await withRoutes(
    async ({ get, tokens, human }) => {
      // Hub-admin human sees spoke pulseUrl on active spokes, null on disabled/hub.
      const adminFleet = await get(human(), '/api/fleet/status');
      assert.equal(adminFleet.status, 200);
      const fleetBySlug = Object.fromEntries(adminFleet.body.tenants.map((t) => [t.slug, t]));
      assert.equal(fleetBySlug.acme.pulseUrl, 'https://acme-pulse.example.test');
      assert.equal(fleetBySlug.acme.pulseEnabled, true);
      assert.equal(fleetBySlug['acme-labs'].pulseUrl, null);
      assert.equal(fleetBySlug['acme-labs'].pulseEnabled, false);
      assert.equal(fleetBySlug.hub.pulseUrl, null);

      const adminTenants = await get(human(), '/api/tenants');
      assert.equal(adminTenants.status, 200);
      const tenantsBySlug = Object.fromEntries(adminTenants.body.map((t) => [t.slug, t]));
      assert.equal(tenantsBySlug.acme.pulseUrl, 'https://acme-pulse.example.test');
      assert.equal(tenantsBySlug['acme-labs'].pulseUrl, null);
      assert.equal(tenantsBySlug.hub.pulseUrl, null);

      // Spoke tenant token and observer token must NOT receive pulseUrl.
      const tenantRes = await get(tokens.tenant.token, '/api/tenants');
      assert.equal(tenantRes.status, 200);
      assert.equal(tenantRes.body[0].pulseUrl, undefined);

      // Hub-agent with tenants:read can read spoke pulseUrl for MCP/assistant answers.
      const agentTenants = await get(tokens.reliability.token, '/api/tenants');
      assert.equal(agentTenants.status, 200);
      const agentBySlug = Object.fromEntries(agentTenants.body.map((t) => [t.slug, t]));
      assert.equal(agentBySlug.acme.pulseUrl, 'https://acme-pulse.example.test');
    },
    { tenants, fleetStatus },
  );
});
