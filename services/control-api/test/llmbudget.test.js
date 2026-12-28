// Budget reconcile (llmbudget.js; docs/prd/budget-control-plane.md phase 1): the fleet `budgets` blocks as policy
// (block extraction, ladder / softAlertPercent / default alert percent, persona caps), alias classification
// (longest slug, suffix keys, hub shared and persona keys, exclusions), the plan (team create / update, keys
// joining their team with no key cap, carried-spend deferral, persona caps and soft budgets, foreign-team
// conflicts, budget-table caps reported), apply with exact LiteLLM bodies and idempotence, off-mode refusal,
// failures (fleet unreadable, empty policy, team write failure blocks its keys, overlap), the thresholds
// computed from team spend (once per period, de-dup across restarts through the audit stream), the auto poll
// and the routes (scopes, 503, body validation).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import {
  BudgetReconciler,
  classifyAlias,
  HUB_TEAM_ID,
  keySoftBudget,
  normaliseBudgets,
  periodOf,
  readBudgetsBlock,
  softBudgetFor,
  spokeTeamId,
  updateBudgetsYaml,
} from '../src/llmbudget.js';
import { LlmProxy } from '../src/llmproxy.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const T0 = Date.parse('2026-09-26T12:00:00Z');
const RESET = '2026-10-01T00:00:00.000Z';
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const ADMIN = 'sk-' + 'b'.repeat(40);
const URL_ = 'http://llm-proxy.test:4000';

const TENANT_A = [
  'tenant:',
  '  slug: tenant-a-energy',
  'budgets:',
  '  # Demo tenant on the fleet default budget, matched by the tenant virtual key (alias tenant-tenant-a-energy, max_budget 500, 30d,',
  '  # models default / text-embedding-005 / gemini-3-flash).',
  '  monthlyUsd: 500',
  '  softAlertPercent: 80',
  '  hardStop: true',
  '  # 2 migrated personas; head-room for roster requests through the Control API.',
  '  maxPersonas: 5',
  '',
  'egress:',
  '  allowlistRef: default',
  '',
].join('\n');
const CANARY = [
  'budgets:',
  '  monthlyUsd: 180',
  '  ladder:',
  '    - at: 90',
  '    - at: 70',
  '    - at: 100',
  '  onExhaustion: block',
  'other: {x: 1}',
  '',
].join('\n');
const LUCKY = ['budgets:', '  monthlyUsd: 500', ''].join('\n');
const SKIPME = ['tenant:', '  slug: skipme', ''].join('\n');
const HUB = [
  'slug: hub',
  'notes: |',
  '  free text: with colons',
  'budgets:',
  '  # Matches hub/values.yaml budgets.monthlyUsd.',
  '  monthlyUsd: 2000',
  '  softAlertPercent: 80',
  '  hardStop: true',
  '  principals:',
  '    agentDefaultUsd: 60',
  '    agents:',
  '      miguel: 120',
  '      Bad_Name: 10',
  '      sofia: -5',
  'egress:',
  '  allowlistRef: default',
  '',
].join('\n');

function fakeGithub(files = {}) {
  const gh = {
    files: {
      'spokes/tenant-a-energy/values.yaml': TENANT_A,
      'spokes/canary/values.yaml': CANARY,
      'spokes/tenant-f/values.yaml': LUCKY,
      'spokes/skipme/values.yaml': SKIPME,
      'hub/agents-values.yaml': HUB,
      ...files,
    },
    calls: 0,
    fail: null,
    listFail: null,
  };
  gh.getFile = async (repo, path, ref) => {
    gh.calls += 1;
    assert.equal(repo, 'example-org/example-fleet');
    assert.equal(ref, 'main');
    if (gh.fail) throw gh.fail;
    return gh.files[path] === undefined
      ? null
      : { text: gh.files[path], sha: `sha-${path.length}` };
  };
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  gh.listDirectory = async (repo, path) => {
    if (gh.listFail) throw gh.listFail;
    if (path !== 'spokes') return null;
    const names = [
      ...new Set(
        Object.keys(gh.files)
          .filter((p) => p.startsWith('spokes/'))
          .map((p) => p.split('/')[1]),
      ),
    ];
    return [
      ...names.map((name) => ({ name, path: `spokes/${name}`, type: 'dir' })),
      { name: 'README.md', path: 'spokes/README.md', type: 'file' },
    ];
  };
  return gh;
}

function fakeLitellm() {
  const future = RESET;
  const st = {
    calls: [],
    teams: {
      'axle-tenant-canary': {
        team_id: 'axle-tenant-canary',
        team_alias: 'tenant-canary',
        max_budget: 25,
        soft_budget: null,
        spend: 20,
        budget_duration: '30d',
        budget_reset_at: future,
        metadata: { owner: 'kept' },
      },
    },
    keys: [
      {
        token: 'hash-tenant-a',
        key_alias: 'tenant-tenant-a-energy',
        max_budget: 500,
        spend: 0,
        budget_reset_at: future,
        team_id: null,
        models: ['default'],
      },
      {
        token: 'hash-tenant-a-chat',
        key_alias: 'tenant-tenant-a-energy-chat',
        max_budget: 500,
        spend: 12.34,
        budget_reset_at: future,
        team_id: null,
      },
      {
        token: 'hash-canary',
        key_alias: 'tenant-canary',
        max_budget: 25,
        spend: 3,
        budget_reset_at: null,
        team_id: null,
      },
      {
        token: 'hash-canary-chat',
        key_alias: 'tenant-canary-chat',
        max_budget: null,
        spend: 0,
        team_id: 'axle-tenant-canary',
        budget_id: 'b-1',
        litellm_budget_table: { max_budget: 50, soft_budget: null },
      },
      {
        token: 'hash-lucky',
        key_alias: 'tenant-tenant-f',
        max_budget: 500,
        spend: 0,
        team_id: 'someone-elses-team',
      },
      { token: 'hash-skip', key_alias: 'tenant-skipme', max_budget: 100, spend: 0, team_id: null },
      { token: 'hash-ghost', key_alias: 'tenant-ghost', max_budget: 100, spend: 0, team_id: null },
      {
        token: 'hash-hub',
        key_alias: 'hub-agents',
        max_budget: 2000,
        spend: 600.5,
        budget_reset_at: future,
        team_id: null,
      },
      { token: 'hash-miguel', key_alias: 'hub-miguel', max_budget: null, spend: 0, team_id: null },
      {
        token: 'hash-sofia',
        key_alias: 'hub-sofia',
        max_budget: 60,
        spend: 1,
        budget_duration: '30d',
        budget_reset_at: future,
        team_id: 'axle-hub',
        budget_id: 'b-2',
        litellm_budget_table: { soft_budget: 48 },
      },
      { token: 'hash-reviewer', key_alias: 'reviewer', max_budget: 50, spend: 2, team_id: null },
      {
        token: 'hash-runner',
        key_alias: 'runner-abcdef12',
        max_budget: 6,
        spend: 0,
        team_id: null,
      },
      { token: 'hash-noalias', key_alias: null, max_budget: null, spend: 0 },
    ],
    failTeam: null,
    failKey: null,
  };
  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  st.fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    st.calls.push({
      method: init.method || 'GET',
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      body,
    });
    if (init.headers?.authorization !== `Bearer ${ADMIN}`)
      return json(401, { error: 'Authentication Error' });
    if (u.pathname === '/key/list')
      return json(200, {
        keys: st.keys,
        total_count: st.keys.length,
        current_page: 1,
        total_pages: 1,
      });
    if (u.pathname === '/team/info') {
      const t = st.teams[u.searchParams.get('team_id')];
      return t
        ? json(200, { team_id: t.team_id, team_info: t, keys: [] })
        : json(404, { detail: { error: 'Team not found' } });
    }
    if (u.pathname === '/team/new') {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (st.failTeam && st.failTeam(body)) return json(500, { error: { message: 'boom' } });
      if (st.teams[body.team_id]) return json(400, { error: 'exists' });
      st.teams[body.team_id] = { ...body, spend: 0, budget_reset_at: RESET };
      return json(200, st.teams[body.team_id]);
    }
    if (u.pathname === '/team/update') {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (st.failTeam && st.failTeam(body)) return json(500, { error: { message: 'boom' } });
      const t = st.teams[body.team_id];
      if (!t) return json(404, { error: 'no team' });
      Object.assign(t, body);
      return json(200, { team_id: t.team_id, data: t });
    }
    if (u.pathname === '/key/update') {
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      if (st.failKey && st.failKey(body)) return json(500, { error: { message: 'boom' } });
      const k = st.keys.find((x) => x.token === body.key);
      if (!k) return json(404, { error: 'no key' });
      for (const f of ['team_id', 'max_budget', 'budget_duration']) if (f in body) k[f] = body[f];
      if ('soft_budget' in body)
        k.litellm_budget_table = {
          ...(k.litellm_budget_table || {}),
          soft_budget: body.soft_budget,
        };
      return json(200, { key_alias: k.key_alias });
    }
    return json(404, { error: 'nope' });
  };
  return st;
}

function build({
  github = fakeGithub(),
  litellm = fakeLitellm(),
  config = {},
  audit = new FakeAudit(),
  chat = null,
  clock = { t: T0 },
} = {}) {
  const llmproxy = new LlmProxy({
    github,
    audit,
    fetchImpl: litellm.fetchImpl,
    now: () => clock.t,
    config: {
      url: URL_,
      adminKey: ADMIN,
      fleet: { repo: 'example-org/example-fleet', base: 'main' },
      hubSlug: 'hub',
    },
  });
  const svc = new BudgetReconciler({
    llmproxy,
    github,
    audit,
    chat,
    now: () => clock.t,
    config: {
      syncMode: 'manual',
      fleet: { repo: 'example-org/example-fleet', base: 'main' },
      hubSlug: 'hub',
      cacheSeconds: 0,
      ...config,
    },
  });
  return { svc, llmproxy, audit, github, litellm, clock };
}

const writes = (litellm) => litellm.calls.filter((c) => c.method === 'POST');
const noSecrets = (o) => {
  const text = JSON.stringify(o);
  assert.ok(!/hash-|"token"|"key":/.test(text), `key material leaked: ${text.slice(0, 300)}`);
  assert.ok(!text.includes(ADMIN), 'admin key leaked');
};

test('policy: budgets block extracted from a larger values file; ladder first rung, softAlertPercent, default; persona caps validated', () => {
  assert.deepEqual(readBudgetsBlock(TENANT_A), {
    monthlyUsd: 500,
    softAlertPercent: 80,
    hardStop: true,
    maxPersonas: 5,
  });
  assert.deepEqual(readBudgetsBlock('tenant:\n  slug: x\n'), {});
  assert.deepEqual(readBudgetsBlock(''), {});
  assert.deepEqual(normaliseBudgets(readBudgetsBlock(TENANT_A)), {
    monthlyUsd: 500,
    alertPercent: 80,
    hardStop: true,
    onExhaustion: 'block',
    agentDefaultUsd: null,
    agents: {},
    principals: {
      agentDefaultUsd: null,
      agents: {},
      perCronDailyUsd: null,
      jobs: {},
      humanDefaultUsd: null,
      humans: {},
    },
  });
  assert.equal(
    normaliseBudgets(readBudgetsBlock(LUCKY)).hardStop,
    true,
    'absent hardStop keeps the enforcing cap',
  );
  assert.equal(normaliseBudgets({ monthlyUsd: 10, hardStop: false }).hardStop, false);
  assert.equal(
    normaliseBudgets(readBudgetsBlock(CANARY)).alertPercent,
    70,
    'lowest ladder rung under 100',
  );
  assert.equal(
    normaliseBudgets(readBudgetsBlock(LUCKY), { defaultAlertPercent: 75 }).alertPercent,
    75,
    'fleet default when the spoke names none',
  );
  const hub = normaliseBudgets(readBudgetsBlock(HUB));
  assert.deepEqual(
    hub,
    {
      monthlyUsd: 2000,
      alertPercent: 80,
      hardStop: true,
      onExhaustion: 'block',
      agentDefaultUsd: 60,
      agents: { miguel: 120 },
      principals: {
        agentDefaultUsd: 60,
        agents: { miguel: 120 },
        perCronDailyUsd: null,
        jobs: {},
        humanDefaultUsd: null,
        humans: {},
      },
    },
    'invalid persona ids and non-positive caps dropped',
  );
  assert.equal(normaliseBudgets({ monthlyUsd: 0 }).monthlyUsd, null);
  assert.equal(normaliseBudgets({ monthlyUsd: 'lots' }).monthlyUsd, null);
  assert.equal(
    normaliseBudgets({ monthlyUsd: 5_000_000 }).monthlyUsd,
    null,
    'implausible caps are not applied',
  );
  assert.equal(
    normaliseBudgets({ monthlyUsd: 10, softAlertPercent: 100 }).alertPercent,
    80,
    'an alert percent of 100 would not sit under the cap',
  );
  assert.equal(softBudgetFor(500, 80), 400);
  assert.equal(softBudgetFor(33.33, 70), 23.33);
  assert.equal(softBudgetFor(0.01, 80), null, 'rounded to the cap: dropped');
  assert.equal(softBudgetFor(null, 80), null);
  assert.equal(keySoftBudget({ soft_budget: 5 }), 5);
  assert.equal(
    keySoftBudget({ litellm_budget_table: { soft_budget: 7 } }),
    7,
    '1.102.0 keeps key soft budgets in the budget table',
  );
  assert.equal(keySoftBudget({}), null);
  assert.equal(periodOf({ budget_reset_at: RESET }, T0), RESET);
  assert.equal(periodOf({}, T0), '2026-09');
});

test('aliases: spoke keys by longest slug and suffix, hub shared and persona keys, exclusions and strangers ignored', () => {
  const o = {
    spokeSlugs: ['tenant-a', 'tenant-a-energy', 'canary'],
    hubShared: ['hub-agents'],
    personaPrefix: 'hub-',
    exclude: ['reviewer'],
  };
  assert.deepEqual(classifyAlias('tenant-tenant-a-energy', o), {
    kind: 'spoke',
    slug: 'tenant-a-energy',
    teamId: 'axle-tenant-tenant-a-energy',
  });
  assert.deepEqual(classifyAlias('tenant-tenant-a-energy-chat', o), {
    kind: 'spoke',
    slug: 'tenant-a-energy',
    teamId: 'axle-tenant-tenant-a-energy',
  });
  assert.deepEqual(classifyAlias('tenant-tenant-a-chat', o), {
    kind: 'spoke',
    slug: 'tenant-a',
    teamId: 'axle-tenant-tenant-a',
  });
  assert.equal(classifyAlias('tenant-ghost', o), null, 'no spoke directory, no team');
  assert.equal(classifyAlias('tenant-canary-Chat', o), null, 'suffix shape enforced');
  assert.deepEqual(classifyAlias('hub-agents', o), { kind: 'hub-shared', teamId: HUB_TEAM_ID });
  assert.deepEqual(classifyAlias('hub-miguel', o), {
    kind: 'hub-persona',
    persona: 'miguel',
    teamId: HUB_TEAM_ID,
  });
  assert.equal(classifyAlias('reviewer', o), null);
  assert.equal(
    classifyAlias('reviewer', { ...o, exclude: [], hubShared: ['reviewer'] }).kind,
    'hub-shared',
    'exclusion is configuration',
  );
  assert.equal(classifyAlias('runner-abcdef12', o), null);
  assert.equal(classifyAlias(null, o), null);
  assert.equal(
    classifyAlias('hub-miguel', { ...o, personaPrefix: '' }),
    null,
    'persona keys off with an empty prefix',
  );
  assert.equal(spokeTeamId('canary'), 'axle-tenant-canary');
});

test('plan (dry run): teams created or updated, keys join their team without a key cap, carried spend deferred, persona caps, conflicts and budget-table caps reported; nothing written', async () => {
  const { svc, litellm, audit } = build();
  const out = await svc.reconcile({ dryRun: true });
  noSecrets(out);
  assert.equal(writes(litellm).length, 0, 'dry run posts nothing');
  assert.equal(audit.events.length, 0, 'dry run audits nothing');
  assert.equal(out.alerts, undefined, 'no thresholds on a dry run');
  const teams = Object.fromEntries(out.teams.map((t) => [t.teamId, t]));
  assert.deepEqual(Object.keys(teams).sort(), [
    'axle-hub',
    'axle-tenant-canary',
    'axle-tenant-tenant-a-energy',
    'axle-tenant-tenant-f',
  ]);
  assert.deepEqual(out.skipped, [{ slug: 'skipme', reason: 'no positive budgets.monthlyUsd' }]);
  assert.equal(teams['axle-tenant-tenant-a-energy'].action, 'create');
  assert.deepEqual(teams['axle-tenant-tenant-a-energy'].changes.maxBudget, { from: null, to: 500 });
  assert.deepEqual(
    {
      action: teams['axle-tenant-canary'].action,
      max: teams['axle-tenant-canary'].changes.maxBudget,
      soft: teams['axle-tenant-canary'].changes.softBudget,
    },
    { action: 'update', max: { from: 25, to: 180 }, soft: { from: null, to: 126 } },
  );
  assert.equal(teams['axle-hub'].softBudget, 1600);
  const keys = Object.fromEntries(out.keys.map((k) => [k.alias, k]));
  assert.deepEqual(Object.keys(keys).sort(), [
    'hub-agents',
    'hub-miguel',
    'hub-sofia',
    'tenant-canary',
    'tenant-canary-chat',
    'tenant-tenant-a-energy',
    'tenant-tenant-a-energy-chat',
    'tenant-tenant-f',
  ]);
  assert.deepEqual(keys['tenant-tenant-a-energy'].changes, {
    teamId: { from: null, to: 'axle-tenant-tenant-a-energy' },
    maxBudget: { from: 500, to: null },
  });
  assert.deepEqual(
    keys['tenant-tenant-a-energy-chat'].changes,
    { teamId: { from: null, to: 'axle-tenant-tenant-a-energy' } },
    'carried spend: cap kept',
  );
  assert.match(
    keys['tenant-tenant-a-energy-chat'].note,
    /kept until 2026-10-01T00:00:00.000Z: the key carries 12.34 USD/,
  );
  assert.deepEqual(
    keys['tenant-canary'].changes.maxBudget,
    { from: 25, to: null },
    'spend with no reset date is not a carried period',
  );
  assert.equal(keys['tenant-canary-chat'].action, 'none');
  assert.match(keys['tenant-canary-chat'].note, /budget-table row still caps this key at 50 USD/);
  assert.equal(keys['tenant-tenant-f'].action, 'conflict');
  assert.match(keys['tenant-tenant-f'].note, /someone-elses-team/);
  assert.deepEqual(
    keys['hub-agents'].changes,
    { teamId: { from: null, to: 'axle-hub' } },
    'shared hub key: 600.5 USD carried, cap kept until reset',
  );
  assert.deepEqual(keys['hub-miguel'].changes, {
    teamId: { from: null, to: 'axle-hub' },
    maxBudget: { from: null, to: 120 },
    softBudget: { from: null, to: 96 },
    budgetDuration: { from: null, to: '30d' },
  });
  assert.equal(
    keys['hub-sofia'].action,
    'none',
    'default persona cap 60 with soft 48 already in place',
  );
  assert.deepEqual(
    { checked: out.checked, changed: out.changed, failed: out.failed },
    { checked: 12, changed: 9, failed: 0 },
  );
});

test('apply: exact LiteLLM bodies, merged team metadata, audit per change, then idempotent; skipped and foreign keys untouched', async () => {
  const { svc, litellm, audit } = build();
  const out = await svc.reconcile({ dryRun: false }, null);
  assert.deepEqual({ changed: out.changed, failed: out.failed }, { changed: 9, failed: 0 });
  const posts = writes(litellm);
  const created = posts.find(
    (c) => c.path === '/team/new' && c.body.team_id === 'axle-tenant-tenant-a-energy',
  ).body;
  assert.deepEqual(created, {
    team_id: 'axle-tenant-tenant-a-energy',
    team_alias: 'tenant-tenant-a-energy',
    max_budget: 500,
    soft_budget: 400,
    budget_duration: '30d',
    models: [],
    metadata: {
      axle_managed_by: 'axle-control-api',
      axle_kind: 'spoke',
      axle_slug: 'tenant-a-energy',
    },
  });
  const upd = posts.find((c) => c.path === '/team/update').body;
  assert.deepEqual(
    upd,
    {
      team_id: 'axle-tenant-canary',
      max_budget: 180,
      soft_budget: 126,
      metadata: {
        owner: 'kept',
        axle_managed_by: 'axle-control-api',
        axle_kind: 'spoke',
        axle_slug: 'canary',
      },
    },
    'unchanged fields are not sent; foreign metadata kept',
  );
  const keyBody = (token) =>
    posts.find((c) => c.path === '/key/update' && c.body.key === token)?.body;
  assert.deepEqual(keyBody('hash-tenant-a'), {
    key: 'hash-tenant-a',
    team_id: 'axle-tenant-tenant-a-energy',
    max_budget: null,
  });
  assert.deepEqual(keyBody('hash-tenant-a-chat'), {
    key: 'hash-tenant-a-chat',
    team_id: 'axle-tenant-tenant-a-energy',
  });
  assert.deepEqual(keyBody('hash-miguel'), {
    key: 'hash-miguel',
    team_id: 'axle-hub',
    max_budget: 120,
    soft_budget: 96,
    budget_duration: '30d',
  });
  for (const t of [
    'hash-lucky',
    'hash-skip',
    'hash-ghost',
    'hash-reviewer',
    'hash-runner',
    'hash-sofia',
    'hash-canary-chat',
  ])
    assert.equal(keyBody(t), undefined, `${t} not written`);
  const teamPosts = posts.filter((c) => c.path.startsWith('/team/')).length;
  const keyPosts = posts.filter((c) => c.path === '/key/update').length;
  assert.deepEqual({ teamPosts, keyPosts }, { teamPosts: 4, keyPosts: 5 });
  assert.ok(teamPosts + keyPosts === out.changed);
  const kinds = audit.events.map((e) => e.event);
  assert.equal(kinds.filter((k) => k === 'llmproxy.budget.team').length, 4);
  assert.equal(kinds.filter((k) => k === 'llmproxy.budget.key').length, 5);
  assert.equal(kinds.filter((k) => k === 'llmproxy.budget.reconciled').length, 1);
  assert.equal(
    audit.events.find(
      (e) => e.event === 'llmproxy.budget.key' && e.subject === 'tenant-tenant-a-energy',
    ).slug,
    'tenant-a-energy',
    'key changes land on the tenant stream',
  );
  assert.equal(
    audit.events.find((e) => e.event === 'llmproxy.budget.reconciled').actor,
    'control-api',
  );
  noSecrets(audit.events);
  // Second pass: nothing left to do (the deferred key cap stays until its reset).
  litellm.calls.length = 0;
  const again = await svc.reconcile({ dryRun: false });
  assert.deepEqual({ changed: again.changed, failed: again.failed }, { changed: 0, failed: 0 });
  assert.equal(writes(litellm).length, 0);
  // After the reset the carried keys lose their cap on the next pass.
  for (const k of litellm.keys) if (k.budget_reset_at === RESET) Object.assign(k, { spend: 0 });
  const later = await svc.reconcile({ dryRun: false });
  assert.deepEqual(
    later.keys.filter((k) => k.action === 'update').map((k) => k.alias),
    ['hub-agents', 'tenant-tenant-a-energy-chat'],
  );
  assert.equal(litellm.keys.find((k) => k.token === 'hash-hub').max_budget, null);
});

test('fleet change reaches LiteLLM: a raised monthlyUsd updates the team cap and soft budget only', async () => {
  const github = fakeGithub();
  const { svc, litellm } = build({ github });
  await svc.reconcile({ dryRun: false });
  github.files['spokes/tenant-a-energy/values.yaml'] = TENANT_A.replace(
    'monthlyUsd: 500',
    'monthlyUsd: 625',
  );
  litellm.calls.length = 0;
  const out = await svc.reconcile({ dryRun: false, slugs: ['tenant-a-energy'] });
  assert.deepEqual(
    out.teams.map((t) => t.teamId),
    ['axle-tenant-tenant-a-energy'],
    'narrowed to one spoke',
  );
  assert.deepEqual(
    writes(litellm).map((c) => [c.path, c.body]),
    [
      [
        '/team/update',
        { team_id: 'axle-tenant-tenant-a-energy', max_budget: 625, soft_budget: 500 },
      ],
    ],
  );
  assert.equal(litellm.teams['axle-tenant-tenant-a-energy'].max_budget, 625);
});

test('off mode: dry run only; apply refused 409 before anything is read', async () => {
  const { svc, litellm } = build({ config: { syncMode: 'off' } });
  await assert.rejects(
    svc.reconcile({ dryRun: false }),
    (e) => e.status === 409 && /LLM_BUDGET_SYNC_MODE=off/.test(e.message),
  );
  assert.equal(litellm.calls.length, 0);
  assert.equal((await svc.reconcile({ dryRun: true })).dryRun, true);
  assert.equal(svc.autoSync, false);
  assert.equal(build({ config: { syncMode: 'auto' } }).svc.autoSync, true);
  assert.equal(build({ github: null }).svc.enabled, false);
});

test('failures: fleet unreadable 503, no budgets anywhere 409, team write failure blocks its keys, overlapping runs 409', async () => {
  const listFail = fakeGithub();
  listFail.listFail = new Error('github down');
  await assert.rejects(
    build({ github: listFail }).svc.reconcile({ dryRun: true }),
    (e) => e.status === 503 && /fleet budgets unavailable/.test(e.message),
  );
  const readFail = fakeGithub();
  readFail.fail = new Error('github down');
  await assert.rejects(
    build({ github: readFail }).svc.reconcile({ dryRun: true }),
    (e) => e.status === 503,
  );
  const empty = fakeGithub();
  empty.files = { 'spokes/skipme/values.yaml': SKIPME, 'hub/agents-values.yaml': 'slug: hub\n' };
  await assert.rejects(
    build({ github: empty }).svc.reconcile({ dryRun: false }),
    (e) => e.status === 409 && /refusing/.test(e.message),
  );
  const litellm = fakeLitellm();
  litellm.failTeam = (b) => b.team_id === 'axle-tenant-tenant-a-energy';
  const { svc, audit } = build({ litellm });
  const out = await svc.reconcile({ dryRun: false });
  const team = out.teams.find((t) => t.teamId === 'axle-tenant-tenant-a-energy');
  assert.equal(team.error, 'llm-proxy unavailable');
  assert.equal(team.upstreamStatus, 500);
  assert.deepEqual(
    out.keys.filter((k) => k.teamId === 'axle-tenant-tenant-a-energy').map((k) => k.action),
    ['blocked', 'blocked'],
    'no key moves into a team that does not exist',
  );
  assert.equal(litellm.keys.find((k) => k.token === 'hash-tenant-a').max_budget, 500, 'cap kept');
  assert.equal(out.failed, 1);
  assert.ok(audit.events.find((e) => e.event === 'llmproxy.budget.reconciled').data.failed === 1);
  const slow = build();
  const orig = slow.svc.desired.bind(slow.svc);
  let release;
  slow.svc.desired = () =>
    new Promise((r) => {
      release = () => r(orig());
    });
  const first = slow.svc.reconcile({ dryRun: true });
  await assert.rejects(
    slow.svc.reconcile({ dryRun: true }),
    (e) => e.status === 409 && /in progress/.test(e.message),
  );
  release();
  await first;
  const keyFail = fakeLitellm();
  keyFail.failKey = (b) => b.key === 'hash-miguel';
  const kf = await build({ litellm: keyFail }).svc.reconcile({ dryRun: false });
  assert.equal(kf.keys.find((k) => k.alias === 'hub-miguel').error, 'llm-proxy unavailable');
  assert.equal(kf.failed, 1);
});

test('thresholds: spoke and hub caps alert from team spend at the first rung and at 100 %, once per period, de-duplicated across restarts; chat post', async () => {
  const litellm = fakeLitellm();
  const audit = new FakeAudit();
  const posts = [];
  const chat = { enabled: true, post: async (m, p) => posts.push({ m, p }) };
  const { svc } = build({ litellm, audit, chat });
  let out = await svc.reconcile({ dryRun: false });
  assert.deepEqual(out.alerts, [], 'canary at 20 of 180 (11 %), new teams at 0');
  litellm.teams['axle-tenant-canary'].spend = 130; // 72 % of 180: over the 70 % ladder rung
  litellm.teams['axle-hub'].spend = 1700; // 85 % of 2000: over softAlertPercent 80
  litellm.teams['axle-tenant-tenant-a-energy'].spend = 399; // 79.8 %: under 80
  out = await svc.reconcile({ dryRun: false });
  assert.deepEqual(out.alerts.map((a) => [a.teamId, a.event, a.threshold]).sort(), [
    ['axle-hub', 'budget.alert', 80],
    ['axle-tenant-canary', 'budget.alert', 70],
  ]);
  const canary = audit.events.find((e) => e.event === 'budget.alert' && e.slug === 'canary');
  assert.deepEqual(
    {
      actor: canary.actor,
      subject: canary.subject,
      spend: canary.data.spend,
      max: canary.data.maxBudget,
      pct: canary.data.percent,
      period: canary.data.period,
      source: canary.data.source,
    },
    {
      actor: 'control-api',
      subject: 'tenant-canary',
      spend: 130,
      max: 180,
      pct: 72.22,
      period: RESET,
      source: 'control-api',
    },
  );
  assert.equal(
    audit.events.find((e) => e.event === 'budget.alert' && e.data.teamId === 'axle-hub').slug,
    'hub',
  );
  assert.equal(posts.length, 2);
  assert.match(
    posts.find((p) => p.p.slug === 'canary').m,
    /budget\.alert\*\* for tenant \*\*canary\*\*: 130 of 180 USD this period \(72 %, threshold 70 %\)\. Resets 2026-10-01\./,
  );
  out = await svc.reconcile({ dryRun: false });
  assert.deepEqual(out.alerts, [], 'once per period');
  litellm.teams['axle-tenant-canary'].spend = 180.5;
  out = await svc.reconcile({ dryRun: false });
  assert.deepEqual(
    out.alerts.map((a) => [a.teamId, a.event, a.threshold]),
    [['axle-tenant-canary', 'budget.exceeded', 100]],
  );
  assert.match(posts.at(-1).m, /:rotating_light: \*\*budget\.exceeded\*\*/);
  // A restarted Control API reads the audit stream before alerting again.
  const restarted = build({ litellm, audit, chat }).svc;
  const before = audit.events.length;
  out = await restarted.reconcile({ dryRun: false });
  assert.deepEqual(out.alerts, []);
  assert.equal(audit.events.filter((e) => e.event.startsWith('budget.')).length, 3);
  assert.ok(audit.events.length >= before);
  // The next period alerts again.
  litellm.teams['axle-tenant-canary'].budget_reset_at = '2026-11-01T00:00:00.000Z';
  out = await restarted.reconcile({ dryRun: false });
  assert.deepEqual(
    out.alerts.map((a) => a.teamId),
    ['axle-tenant-canary'],
  );
  // A failing audit lookup does not stop the alert; a failing chat never throws.
  const flaky = new FakeAudit();
  flaky.list = async () => {
    throw new Error('db down');
  };
  const l2 = fakeLitellm();
  l2.teams['axle-tenant-canary'].spend = 150;
  const res = await build({
    litellm: l2,
    audit: flaky,
    chat: {
      enabled: true,
      post: async () => {
        throw new Error('mm down');
      },
    },
  }).svc.reconcile({ dryRun: false });
  assert.deepEqual(
    res.alerts.map((a) => a.teamId),
    ['axle-tenant-canary'],
  );
});

test('poll: only in auto mode; applies and alerts; audits the summary only when something changed; swallows failures', async () => {
  const manual = build();
  assert.equal(await manual.svc.poll(), null);
  assert.equal(writes(manual.litellm).length, 0);
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const { svc, litellm, audit } = build({ config: { syncMode: 'auto' } });
  const out = await svc.poll();
  assert.equal(out.changed, 9);
  assert.equal(audit.events.filter((e) => e.event === 'llmproxy.budget.reconciled').length, 1);
  const quiet = await svc.poll();
  assert.equal(quiet.changed, 0);
  assert.equal(
    audit.events.filter((e) => e.event === 'llmproxy.budget.reconciled').length,
    1,
    'a quiet tick audits nothing',
  );
  const gh = fakeGithub();
  gh.listFail = new Error('github down');
  assert.equal(await build({ github: gh, config: { syncMode: 'auto' } }).svc.poll(), null);
});

test('config: budgets section defaults, validation and clamps', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db', DB_PASSWORD: 'p' };
  assert.deepEqual(loadConfig(base).llmProxy.budgets, {
    syncMode: 'off',
    syncSeconds: 300,
    alertPercent: 80,
    spokesPath: 'spokes',
    hubValuesPath: 'hub/agents-values.yaml',
    hubSharedAliases: ['hub-agents'],
    hubPersonaPrefix: 'hub-',
    hubServiceKeys: {},
    keyCapAlertCooldownSeconds: 21_600,
  });
  const c = loadConfig({
    ...base,
    LLM_BUDGET_SYNC_MODE: 'auto',
    LLM_BUDGET_SYNC_SECONDS: '5',
    LLM_BUDGET_ALERT_PERCENT: '150',
    LLM_BUDGET_HUB_VALUES_PATH: 'hub/values.yaml',
    LLM_BUDGET_HUB_SHARED_ALIASES: 'hub-agents, hub-shared',
    LLM_BUDGET_HUB_PERSONA_PREFIX: '',
  }).llmProxy.budgets;
  assert.deepEqual(
    {
      mode: c.syncMode,
      secs: c.syncSeconds,
      pct: c.alertPercent,
      hub: c.hubValuesPath,
      shared: c.hubSharedAliases,
      prefix: c.hubPersonaPrefix,
    },
    {
      mode: 'auto',
      secs: 60,
      pct: 99,
      hub: 'hub/values.yaml',
      shared: ['hub-agents', 'hub-shared'],
      prefix: '',
    },
  );
  assert.throws(
    () => loadConfig({ ...base, LLM_BUDGET_SYNC_MODE: 'always' }),
    /LLM_BUDGET_SYNC_MODE/,
  );
});

test('routes: GET plan by read scopes, POST apply by write scopes only, tenant tokens 403, 503 unconfigured, body validation', async () => {
  const HUBTOKEN = 'H'.repeat(48);
  const tokens = {
    modelops: mintHubAgentToken('miguel'),
    support: mintHubAgentToken('support'),
    reviewer: mintHubAgentToken('gabriela'),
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
    [tokens.tenant.hash]: { id: 'g', slug: 'canary', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUBTOKEN,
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
  const servers = [mk({ llmbudget: svc }), mk({}), mk({ llmbudget: build({ github: null }).svc })];
  for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const base = (i) => `http://127.0.0.1:${servers[i].address().port}`;
  const as = (t, init = {}) => ({
    ...init,
    headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
  });
  const post = (t, body, i = 0) =>
    fetch(
      `${base(i)}/api/llm-proxy/budgets/reconcile`,
      as(t, { method: 'POST', body: JSON.stringify(body) }),
    );
  try {
    assert.equal((await fetch(`${base(0)}/api/llm-proxy/budgets`)).status, 401);
    for (const t of [HUBTOKEN, tokens.modelops.token, tokens.support.token])
      assert.equal((await fetch(`${base(0)}/api/llm-proxy/budgets`, as(t))).status, 200);
    for (const t of [tokens.reviewer.token, tokens.tenant.token])
      assert.equal((await fetch(`${base(0)}/api/llm-proxy/budgets`, as(t))).status, 403);
    const plan = await (
      await fetch(`${base(0)}/api/llm-proxy/budgets`, as(tokens.support.token))
    ).json();
    noSecrets(plan);
    assert.deepEqual({ dryRun: plan.dryRun, changed: plan.changed }, { dryRun: true, changed: 9 });
    assert.equal(writes(litellm).length, 0, 'GET never writes');
    assert.equal(
      (await post(tokens.support.token, {})).status,
      403,
      'support reads, does not apply',
    );
    assert.equal((await post(tokens.reviewer.token, {})).status, 403);
    assert.equal((await post(tokens.tenant.token, {})).status, 403);
    assert.equal((await post(tokens.modelops.token, { dryRun: 'yes' })).status, 400);
    assert.equal((await post(tokens.modelops.token, { slugs: 'canary' })).status, 400);
    assert.equal((await post(tokens.modelops.token, { slugs: ['Not A Slug'] })).status, 400);
    assert.equal(
      (
        await post(tokens.modelops.token, {
          slugs: Array.from({ length: 51 }, (_, i) => `spoke-${i}x`),
        })
      ).status,
      400,
    );
    let res = await post(tokens.modelops.token, { slugs: ['canary', 'canary'] });
    assert.equal(res.status, 200);
    const body = await res.json();
    noSecrets(body);
    assert.deepEqual(
      body.teams.map((t) => t.teamId),
      ['axle-tenant-canary'],
    );
    assert.equal(
      audit.events.find((e) => e.event === 'llmproxy.budget.team').actor,
      'hub-agent:miguel',
    );
    res = await post(tokens.modelops.token, { dryRun: true });
    assert.equal((await res.json()).dryRun, true);
    assert.equal(
      (await fetch(`${base(1)}/api/llm-proxy/budgets`, as(HUBTOKEN))).status,
      503,
      'no reconciler',
    );
    assert.equal(
      (await fetch(`${base(2)}/api/llm-proxy/budgets`, as(HUBTOKEN))).status,
      503,
      'no fleet source',
    );
  } finally {
    for (const s of servers) s.close();
  }
});

test('warn-only (hardStop: false): teams and keys carry no max_budget, only a soft budget; carried key caps drop at once; thresholds still alert as warnings', async () => {
  const warn = (text) => text.replace(/hardStop: true/, 'hardStop: false');
  const github = fakeGithub({
    'spokes/tenant-a-energy/values.yaml': warn(TENANT_A),
    'hub/agents-values.yaml': warn(HUB),
  });
  const litellm = fakeLitellm();
  const audit = new FakeAudit();
  const posts = [];
  const chat = { enabled: true, post: async (m, p) => posts.push({ m, p }) };
  const { svc } = build({ github, litellm, audit, chat });
  const out = await svc.reconcile({ dryRun: false });
  const p = writes(litellm);
  const created = p.find(
    (c) => c.path === '/team/new' && c.body.team_id === 'axle-tenant-tenant-a-energy',
  ).body;
  assert.equal(created.max_budget, null, 'no team cap');
  assert.equal(created.soft_budget, 400);
  const keyBody = (token) => p.find((c) => c.path === '/key/update' && c.body.key === token)?.body;
  assert.deepEqual(
    keyBody('hash-tenant-a-chat'),
    { key: 'hash-tenant-a-chat', team_id: 'axle-tenant-tenant-a-energy', max_budget: null },
    'carried spend no longer holds the cap',
  );
  assert.deepEqual(
    keyBody('hash-miguel'),
    { key: 'hash-miguel', team_id: 'axle-hub', soft_budget: 96, budget_duration: '30d' },
    'persona: soft budget only',
  );
  const keys = Object.fromEntries(out.keys.map((k) => [k.alias, k]));
  assert.equal(keys['hub-agents'].changes.maxBudget.to, null, 'shared hub key cap dropped');
  const canary = p.find(
    (c) => c.path === '/team/update' && c.body.team_id === 'axle-tenant-canary',
  ).body;
  assert.equal(canary.max_budget, 180, 'a spoke without hardStop: false keeps enforcing');
  litellm.teams['axle-tenant-tenant-a-energy'].spend = 510;
  const again = await svc.reconcile({ dryRun: false });
  assert.deepEqual(
    again.alerts.map((a) => [a.teamId, a.event]),
    [['axle-tenant-tenant-a-energy', 'budget.exceeded']],
  );
  assert.match(
    posts.find((x) => x.p.slug === 'tenant-a-energy').m,
    /510 of 500 USD .*Warning only: nothing is stopped\./,
  );
  assert.equal(audit.events.find((e) => e.event === 'budget.exceeded').data.hardStop, false);
});

test('updateBudgetsYaml and normaliseBudgets: preserves surrounding sections and parses agents/jobs/humans', () => {
  const updated = updateBudgetsYaml(TENANT_A, (b) => {
    b.monthlyUsd = 750;
    b.softAlertPercent = 85;
    b.onExhaustion = 'throttle';
    b.principals = {
      agentDefaultUsd: 90,
      agents: { main: 150 },
      perCronDailyUsd: 12,
      jobs: { 'acme.daily': 15 },
      humanDefaultUsd: 40,
      humans: { 'kc:user-1': 80 },
    };
    return b;
  });
  assert.ok(updated.includes('slug: tenant-a-energy'), 'preceding section kept');
  assert.ok(updated.includes('allowlistRef: default'), 'following section kept');
  const parsed = normaliseBudgets(readBudgetsBlock(updated));
  assert.equal(parsed.monthlyUsd, 750);
  assert.equal(parsed.alertPercent, 85);
  assert.equal(parsed.onExhaustion, 'throttle');
  assert.deepEqual(parsed.principals, {
    agentDefaultUsd: 90,
    agents: { main: 150 },
    perCronDailyUsd: 12,
    jobs: { 'acme.daily': 15 },
    humanDefaultUsd: 40,
    humans: { 'kc:user-1': 80 },
  });
  const appended = updateBudgetsYaml(SKIPME, (b) => ({ ...b, monthlyUsd: 250 }));
  assert.equal(normaliseBudgets(readBudgetsBlock(appended)).monthlyUsd, 250);
});

test('applyPolicyChange: hybrid immediate LiteLLM enforcement + audited GitOps PR across spoke, agent, job, and user', async () => {
  const github = fakeGithub();
  const openedPrs = [];
  github.openPullRequest = async (opts) => {
    openedPrs.push(opts);
    return {
      number: 40 + openedPrs.length,
      url: `https://github.com/example-org/example-fleet/pull/${40 + openedPrs.length}`,
      branch: opts.branch,
      reused: false,
    };
  };
  const litellm = fakeLitellm();
  const baseFetch = litellm.fetchImpl;
  litellm.fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    if (
      u.pathname === '/tag/update' ||
      u.pathname === '/tag/new' ||
      u.pathname === '/customer/update' ||
      u.pathname === '/customer/new'
    ) {
      litellm.calls.push({ method: init.method || 'GET', path: u.pathname, body });
      if (u.pathname === '/tag/update' && body?.name === 'job:acme.nightly') {
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return baseFetch(url, init);
  };
  const audit = new FakeAudit();
  const { svc } = build({ github, litellm, audit });
  const adminPrincipal = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'admin@example.test',
  };

  // 1. Spoke team cap + GitOps PR
  const spokeRes = await svc.applyPolicyChange(
    {
      targetKind: 'spoke',
      slug: 'tenant-a-energy',
      monthlyUsd: 900,
      alertPercent: 75,
      onExhaustion: 'block',
      reason: 'Q4 enterprise rollout',
    },
    adminPrincipal,
  );
  assert.equal(spokeRes.ok, true);
  assert.equal(spokeRes.enforcement.applied, true);
  assert.equal(spokeRes.enforcement.entity, 'axle-tenant-tenant-a-energy');
  assert.equal(spokeRes.enforcement.maxBudget, 900);
  assert.equal(spokeRes.enforcement.softBudget, 675);
  assert.equal(spokeRes.gitops.status, 'pr_opened');
  assert.equal(spokeRes.gitops.prNumber, 41);
  assert.ok(openedPrs[0].files['spokes/tenant-a-energy/values.yaml'].includes('monthlyUsd: 900'));

  // 2. Hub agent with dedicated key (hub-miguel -> /key/update)
  const agentKeyRes = await svc.applyPolicyChange(
    {
      targetKind: 'agent',
      slug: 'hub',
      principalId: 'miguel',
      monthlyUsd: 240,
      alertPercent: 80,
      syncGitOps: true,
    },
    adminPrincipal,
  );
  assert.equal(agentKeyRes.enforcement.method, '/key/update');
  assert.equal(agentKeyRes.enforcement.entity, 'hub-miguel');
  assert.equal(agentKeyRes.gitops.status, 'pr_opened');

  // 3. Agent without dedicated key falls back to tag budget (/tag/update)
  const agentTagRes = await svc.applyPolicyChange(
    {
      targetKind: 'agent',
      slug: 'tenant-a-energy',
      principalId: 'sophia',
      monthlyUsd: 120,
      syncGitOps: false,
    },
    adminPrincipal,
  );
  assert.equal(agentTagRes.enforcement.method, '/tag/update');
  assert.equal(agentTagRes.enforcement.entity, 'agent:sophia');
  assert.equal(agentTagRes.gitops.status, 'skipped');

  // 4. Job cap creates tag budget on 404 fallback (/tag/new) with default 1d duration
  const jobRes = await svc.applyPolicyChange(
    {
      targetKind: 'job',
      slug: 'tenant-a-energy',
      principalId: 'acme.nightly',
      monthlyUsd: 15,
    },
    adminPrincipal,
  );
  assert.equal(jobRes.enforcement.method, '/tag/new');
  assert.equal(jobRes.enforcement.entity, 'job:acme.nightly');
  assert.equal(jobRes.policy.budgetDuration, '1d');

  // 5. Human end-user cap hits /customer/update
  const userRes = await svc.applyPolicyChange(
    {
      targetKind: 'user',
      slug: 'tenant-a-energy',
      principalId: 'kc:user-42',
      monthlyUsd: 50,
    },
    adminPrincipal,
  );
  assert.equal(userRes.enforcement.method, '/customer/update');
  assert.equal(userRes.enforcement.entity, 'kc:user-42');

  // Validation rejects malformed requests fail-closed
  await assert.rejects(
    svc.applyPolicyChange({ targetKind: 'unknown', slug: 'hub', monthlyUsd: 10 }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    svc.applyPolicyChange({ targetKind: 'agent', slug: 'hub', monthlyUsd: 10 }),
    (e) => e.status === 400,
  );
  await assert.rejects(
    svc.applyPolicyChange({ targetKind: 'spoke', slug: 'tenant-a-energy', monthlyUsd: -5 }),
    (e) => e.status === 400,
  );

  assert.equal(audit.events.filter((e) => e.event === 'llmproxy.budget.policy.updated').length, 5);
  noSecrets(audit.events);
});

test('hub service keys (#2330): reviewer and mcp-image-gen reconcile warn-only while keeping LlmProxy excludeAliases and runner hard caps untouched', async () => {
  const warn = (text) => text.replace(/hardStop: true/, 'hardStop: false');
  const github = fakeGithub({
    'hub/agents-values.yaml': warn(HUB),
  });
  const litellm = fakeLitellm();
  litellm.keys.find((k) => k.key_alias === 'reviewer').spend = 52;
  litellm.keys.find((k) => k.key_alias === 'reviewer').budget_duration = '30d';
  litellm.keys.find((k) => k.key_alias === 'reviewer').budget_reset_at = RESET;
  litellm.keys.push({
    token: 'hash-mcp-image-gen',
    key_alias: 'mcp-image-gen',
    max_budget: 50,
    spend: 42,
    budget_duration: '30d',
    budget_reset_at: RESET,
    team_id: null,
  });
  const runnerRow = litellm.keys.find((k) => k.key_alias === 'runner-abcdef12');
  runnerRow.max_budget = 500;
  runnerRow.spend = 500;
  const audit = new FakeAudit();
  const posts = [];
  const chat = { enabled: true, post: async (m, p) => posts.push({ m, p }) };
  const { svc } = build({
    github,
    litellm,
    audit,
    chat,
    config: {
      excludeAliases: ['reviewer'],
      hubServiceKeys: {
        reviewer: { monthlyUsd: 50, softAlertPercent: 80, hardStop: false },
        'mcp-image-gen': { monthlyUsd: 50 },
      },
    },
  });

  const out = await svc.reconcile({ dryRun: false });
  noSecrets(out);
  const p = writes(litellm);
  const keyBody = (token) => p.find((c) => c.path === '/key/update' && c.body.key === token)?.body;

  // Both hub service keys lose max_budget immediately (even with carried spend), keep soft_budget, and join axle-hub.
  assert.deepEqual(keyBody('hash-reviewer'), {
    key: 'hash-reviewer',
    team_id: 'axle-hub',
    max_budget: null,
    soft_budget: 40,
  });
  assert.deepEqual(keyBody('hash-mcp-image-gen'), {
    key: 'hash-mcp-image-gen',
    team_id: 'axle-hub',
    max_budget: null,
    soft_budget: 40,
  });
  // Runner run-key hard cap is NEVER touched.
  assert.equal(keyBody('hash-runner'), undefined, 'runner key untouched by budget reconcile');
  assert.equal(runnerRow.max_budget, 500, 'runner hard cap preserved');

  // Soft threshold alerts fire for warn-only hub service keys (mcp-image-gen at 84% -> alert, reviewer at 104% -> exceeded).
  const keyAlerts = out.alerts.filter((a) => a.keyAlias);
  assert.deepEqual(keyAlerts.map((a) => [a.keyAlias, a.event, a.threshold]).sort(), [
    ['mcp-image-gen', 'budget.alert', 80],
    ['reviewer', 'budget.exceeded', 100],
  ]);
  // Because max_budget was cleared to null in this pass, neither key fires budget.key_capped.
  assert.equal(
    out.alerts.filter((a) => a.event === 'budget.key_capped').length,
    0,
    'uncapped keys do not fire key_capped',
  );
  assert.ok(
    posts.some(
      (x) => x.m.includes('reviewer') && x.m.includes('Warning only: nothing is stopped.'),
    ),
    'warn-only chat alert posted for reviewer',
  );

  // Second pass is idempotent: no key writes, no duplicate alerts.
  litellm.calls.length = 0;
  const again = await svc.reconcile({ dryRun: false });
  assert.equal(writes(litellm).length, 0);
  assert.deepEqual(again.alerts, []);

  // Safe default: when hub has hardStop: true and a service key does not opt into hardStop: false, hard cap stays.
  const hardLitellm = fakeLitellm();
  hardLitellm.keys.find((k) => k.key_alias === 'reviewer').max_budget = null;
  const { svc: hardSvc } = build({
    litellm: hardLitellm,
    config: {
      excludeAliases: ['reviewer'],
      hubServiceKeys: { reviewer: 50 },
    },
  });
  await hardSvc.reconcile({ dryRun: false });
  assert.equal(
    hardLitellm.keys.find((k) => k.key_alias === 'reviewer').max_budget,
    50,
    'enforcing hub keeps hard cap on hub service key',
  );
});

test('capped hub key alert (#2330): emits deduplicated/rate-limited hub alert for capped hub keys, ignores runner keys, survives restarts', async () => {
  const litellm = fakeLitellm();
  const rev = litellm.keys.find((k) => k.key_alias === 'reviewer');
  rev.max_budget = 50;
  rev.spend = 50.25;
  rev.budget_reset_at = RESET;
  litellm.keys.push({
    token: 'hash-mcp-image-gen',
    key_alias: 'mcp-image-gen',
    max_budget: null,
    spend: 55,
    budget_reset_at: RESET,
    team_id: null,
    litellm_budget_table: { max_budget: 50, soft_budget: 40 },
  });
  // Runner key at its own ceiling must NOT trigger a hub key-capped alert.
  const runner = litellm.keys.find((k) => k.key_alias === 'runner-abcdef12');
  runner.max_budget = 500;
  runner.spend = 500;

  const audit = new FakeAudit();
  const posts = [];
  const chat = { enabled: true, post: async (m, p) => posts.push({ m, p }) };
  const clock = { t: T0 };
  const { svc } = build({
    litellm,
    audit,
    chat,
    clock,
    config: { keyCapAlertCooldownSeconds: 3600 },
  });

  // Dry run emits nothing.
  const dry = await svc.reconcile({ dryRun: true });
  assert.equal(dry.alerts, undefined);
  assert.equal(audit.events.length, 0);

  // First apply detects both capped hub keys (reviewer direct cap, mcp-image-gen budget-table cap) and skips runner.
  const first = await svc.reconcile({ dryRun: false });
  const capped = first.alerts.filter((a) => a.event === 'budget.key_capped');
  assert.deepEqual(
    capped.map((a) => [a.keyAlias, a.maxBudget, a.spend]),
    [
      ['mcp-image-gen', 50, 55],
      ['reviewer', 50, 50.25],
    ],
  );
  assert.equal(
    audit.events.filter((e) => e.event === 'budget.key_capped' && e.slug === 'hub').length,
    2,
  );
  assert.equal(posts.filter((p) => p.m.includes('budget.key_capped')).length, 2);
  noSecrets(audit.events);

  // Second tick inside cooldown is suppressed (no spam).
  clock.t += 300_000; // +5 min
  const second = await svc.reconcile({ dryRun: false });
  assert.deepEqual(
    second.alerts.filter((a) => a.event === 'budget.key_capped'),
    [],
    'deduplicated within cooldown',
  );

  // Restarted instance inside cooldown reads audit stream and stays quiet.
  clock.t += 300_000; // +10 min total
  const restarted = build({
    litellm,
    audit,
    chat,
    clock,
    config: { keyCapAlertCooldownSeconds: 3600 },
  }).svc;
  const afterRestart = await restarted.reconcile({ dryRun: false });
  assert.deepEqual(
    afterRestart.alerts.filter((a) => a.event === 'budget.key_capped'),
    [],
    'deduplicated across restarts within cooldown',
  );

  // After cooldown elapses, still-capped keys alert again; uncapped key stays silent.
  rev.max_budget = null; // reviewer was fixed
  clock.t += 3_600_000; // past 1h cooldown
  const afterCooldown = await restarted.reconcile({ dryRun: false });
  assert.deepEqual(
    afterCooldown.alerts.filter((a) => a.event === 'budget.key_capped').map((a) => a.keyAlias),
    ['mcp-image-gen'],
    'only still-capped key re-alerts after cooldown',
  );
});

test('config (#2330): LLM_BUDGET_HUB_SERVICE_KEYS parses valid entries and fails closed on runner-/tenant- or malformed values', () => {
  const base = { HUB_TOKEN: 'h'.repeat(40), DB_HOST: 'db', DB_PASSWORD: 'p' };
  const parsed = loadConfig({
    ...base,
    LLM_BUDGET_HUB_SERVICE_KEYS: JSON.stringify({
      reviewer: { monthlyUsd: 50, softAlertPercent: 80, hardStop: false },
      'mcp-image-gen': 50,
    }),
    LLM_BUDGET_KEY_CAP_ALERT_COOLDOWN_SECONDS: '1800',
  }).llmProxy.budgets;
  assert.deepEqual(parsed.hubServiceKeys, {
    reviewer: { monthlyUsd: 50, alertPercent: 80, hardStop: false, onExhaustion: 'warn-only' },
    'mcp-image-gen': { monthlyUsd: 50, alertPercent: null, hardStop: null, onExhaustion: null },
  });
  assert.equal(parsed.keyCapAlertCooldownSeconds, 1800);
  assert.throws(
    () =>
      loadConfig({
        ...base,
        LLM_BUDGET_HUB_SERVICE_KEYS: JSON.stringify({ 'runner-abcdef12': { monthlyUsd: 50 } }),
      }),
    /runner-/,
    'runner keys are forbidden in LLM_BUDGET_HUB_SERVICE_KEYS',
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        LLM_BUDGET_HUB_SERVICE_KEYS: JSON.stringify({ 'tenant-acme': { monthlyUsd: 50 } }),
      }),
    /tenant-/,
    'tenant keys are forbidden in LLM_BUDGET_HUB_SERVICE_KEYS',
  );
  assert.throws(
    () => loadConfig({ ...base, LLM_BUDGET_HUB_SERVICE_KEYS: 'not-json' }),
    /LLM_BUDGET_HUB_SERVICE_KEYS/,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        LLM_BUDGET_HUB_SERVICE_KEYS: JSON.stringify({ reviewer: { monthlyUsd: true } }),
      }),
    /monthlyUsd/,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        LLM_BUDGET_HUB_SERVICE_KEYS: JSON.stringify({
          reviewer: { monthlyUsd: 50, hardStop: true, onExhaustion: 'warn-only' },
        }),
      }),
    /warn-only/,
  );
});

test('hub service keys via fleet YAML budgets.serviceKeys and LlmProxy excludeAliases independence', async () => {
  const hubWithServiceKeys = [
    'slug: hub',
    'budgets:',
    '  monthlyUsd: 2000',
    '  softAlertPercent: 80',
    '  hardStop: false',
    '  serviceKeys:',
    '    reviewer:',
    '      monthlyUsd: 50',
    '      softAlertPercent: 80',
    '      hardStop: false',
    '    mcp-image-gen: 50',
    '',
  ].join('\n');
  const github = fakeGithub({
    'hub/agents-values.yaml': hubWithServiceKeys,
    'policies/model-allowlist.yaml': 'models:\n  default:\n    - default\n',
  });
  const litellm = fakeLitellm();
  litellm.keys.find((k) => k.key_alias === 'reviewer').models = ['reviewer'];
  litellm.keys.push({
    token: 'hash-mcp-image-gen',
    key_alias: 'mcp-image-gen',
    max_budget: 50,
    spend: 5,
    team_id: null,
  });
  const { svc, llmproxy } = build({ github, litellm });
  await svc.reconcile({ dryRun: false });
  assert.equal(litellm.keys.find((k) => k.key_alias === 'reviewer').max_budget, null);
  assert.equal(litellm.keys.find((k) => k.key_alias === 'mcp-image-gen').max_budget, null);
  // LlmProxy model-allowlist sync STILL excludes reviewer so its model alias map stays intact.
  const allowPlan = await llmproxy.reconcile({ dryRun: true });
  assert.equal(
    allowPlan.keys.find((k) => k.alias === 'reviewer'),
    undefined,
    'LlmProxy allowlist reconcile still excludes reviewer',
  );
});
