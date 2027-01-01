// `llm` runner task kind (spoke project workflow, plan C62; PRD C2): a coder CLI in the runner image works
// against LiteLLM with a per-run virtual key minted by the Control API at claim (soft_budget = budget_usd is
// an alert, never a stop, tagged runner/tenant/card, lifetime bounded by the run), handed out only in the claim
// response, revoked on result or timeout; the claim carries the paths the runner may touch; spend is read
// from the key's own spend field (TODO C23: tag read-back through src/spend.js).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isCodingAlias, startCodingTurnProxy } from '../../runner/src/coding-turn.mjs';
import { ModelAuthStatus } from '../src/modelauth.js';
import { keyAlias, LitellmKeys, runnerCeilingUsd } from '../src/runnerllm.js';
import {
  parseTenantPolicies,
  Runners,
  TASK_KINDS,
  validateRunnerInput,
  validateRunnerResultInput,
  validateTask,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakeObjects, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: { template: { spec: { containers: [{ name: 'runner', image: 'x' }] } } },
};
const CONTENT = 'example-org/canary-content';
const POLICIES = parseTenantPolicies({
  canary: [{ repo: CONTENT, paths: ['datasets/**', 'dashboards/**', 'wiki/**'], ops: ['write'] }],
});
const CARD = 'https://boards.example.test/cards/1869359967958467778';
const LLM = {
  kind: 'llm',
  brief:
    'Create datasets/projects/manifest.json from docs/templates/datasets/projects/manifest.json with the projects columns.',
  verify: ['duckdb reads the parquet', 'manifest validates'],
};
const BRIEF = {
  title: 'datasets: projects manifest',
  body: 'From card C50.',
  reason: 'card C50',
  card: CARD,
  budget_usd: 6,
  timeout_seconds: 900,
  owns: ['datasets/projects/**'],
  task: LLM,
};

/** Stubbed LiteLLM admin API: records requests, answers /key/generate, /key/delete, /key/list. */
function litellmStub({ spend = 1.25 } = {}) {
  const calls = [];
  const state = { keys: new Map(), fail: null };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({
      path: u.pathname + u.search,
      method: init.method || 'GET',
      auth: init.headers?.authorization,
      body,
    });
    if (state.fail)
      return {
        ok: false,
        status: 500,
        text: async () => 'boom',
        json: async () => ({ error: 'boom' }),
      };
    if (u.pathname === '/key/generate') {
      const key = `sk-${body.key_alias}-${'k'.repeat(24)}`;
      state.keys.set(body.key_alias, { key, spend: 0, ...body });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          key,
          key_alias: body.key_alias,
          expires: new Date(Date.now() + 1200_000).toISOString(),
          max_budget: body.max_budget,
        }),
      };
    }
    if (u.pathname === '/key/delete') {
      for (const a of body.key_aliases || []) state.keys.delete(a);
      return { ok: true, status: 200, json: async () => ({ deleted_keys: body.key_aliases }) };
    }
    if (u.pathname === '/key/list') {
      const alias = u.searchParams.get('key_alias');
      const k = state.keys.get(alias);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          keys: k
            ? [{ key_alias: alias, spend, max_budget: k.max_budget, metadata: k.metadata }]
            : [],
        }),
      };
    }
    return { ok: false, status: 404, text: async () => 'nope', json: async () => ({}) };
  };
  return { fetchImpl, calls, state };
}

test('C62 task validation: llm needs a brief (20 chars .. 64 KiB) and an optional verify[] (<= 20 x 500); edit unchanged; unknown kinds refused', () => {
  assert.deepEqual([...TASK_KINDS], ['edit', 'llm']);
  assert.deepEqual(validateTask(LLM), { kind: 'llm', brief: LLM.brief, verify: LLM.verify });
  assert.deepEqual(validateTask({ kind: 'llm', brief: 'x'.repeat(40) }).verify, []);
  assert.throws(() => validateTask({ kind: 'llm' }), /brief/);
  assert.throws(() => validateTask({ kind: 'llm', brief: 'too short' }), /brief/);
  assert.throws(() => validateTask({ kind: 'llm', brief: 'x'.repeat(65 * 1024) }), /64 KiB/);
  assert.throws(
    () => validateTask({ kind: 'llm', brief: 'x'.repeat(40), verify: 'not a list' }),
    /verify/,
  );
  assert.throws(() => validateTask({ kind: 'llm', brief: 'x'.repeat(40), verify: [42] }), /verify/);
  assert.throws(
    () =>
      validateTask({
        kind: 'llm',
        brief: 'x'.repeat(40),
        verify: Array.from({ length: 21 }, () => 'v'),
      }),
    /verify/,
  );
  assert.throws(
    () =>
      validateTask({
        kind: 'llm',
        brief: 'x'.repeat(40),
        ops: [{ op: 'write', path: 'a', content: 'b' }],
      }),
    /ops/,
  );
  assert.throws(
    () => validateTask({ kind: 'shell', cmd: 'rm -rf' }),
    /task.kind must be one of edit, llm/,
  );
  assert.throws(() => validateTask({ kind: 'edit', ops: [] }), /1-20/);
});

test('C62 briefs: llm tasks need RUNNER_LLM_ENABLED; budget_usd is optional; the claim path set is the policy paths and the owns globs', () => {
  const o = { slug: 'canary', tenantPolicies: POLICIES, maxTimeoutSeconds: 1800, llmEnabled: true };
  const ok = validateTenantRunnerInput(BRIEF, o);
  assert.equal(ok.task.kind, 'llm');
  assert.deepEqual(
    ok.task.paths,
    ['datasets/**', 'dashboards/**', 'wiki/**'],
    'the policy paths ride on the task for the runner',
  );
  assert.deepEqual(ok.owns, ['datasets/projects/**']);
  assert.equal(ok.budgetUsd, 6);
  assert.equal(
    validateTenantRunnerInput({ ...BRIEF, budget_usd: undefined }, o).budgetUsd,
    null,
    'no estimate is fine: budgets never block a run',
  );
  assert.throws(
    () => validateTenantRunnerInput(BRIEF, { ...o, llmEnabled: false }),
    (e) => e.status === 400 && /RUNNER_LLM_ENABLED/.test(e.message),
  );
  assert.throws(
    () => validateTenantRunnerInput(BRIEF, { ...o, llmEnabled: undefined }),
    (e) => e.status === 400 && /RUNNER_LLM_ENABLED/.test(e.message),
    'off by default',
  );
  const hub = validateRunnerInput(
    { repo: 'example-org/fleet', title: 'docs: x', reason: 'why not', budget_usd: 2, task: LLM },
    { allowedRepos: ['example-org/fleet'], llmEnabled: true },
  );
  assert.equal(hub.task.kind, 'llm');
  assert.equal(
    hub.task.paths,
    null,
    'no policy on the fleet -> whole repo (reviewer + CI guard it)',
  );
  assert.equal(
    validateRunnerInput(
      { repo: 'example-org/fleet', title: 'docs: x', reason: 'why not', task: LLM },
      { allowedRepos: ['example-org/fleet'], llmEnabled: true },
    ).task.kind,
    'llm',
  );
  // edit tasks are untouched by the flag
  assert.equal(
    validateTenantRunnerInput(
      {
        ...BRIEF,
        budget_usd: undefined,
        task: {
          kind: 'edit',
          ops: [{ op: 'write', path: 'datasets/projects/m.json', content: '{}' }],
        },
      },
      { ...o, llmEnabled: false },
    ).task.kind,
    'edit',
  );
  // the result may report spend
  assert.equal(
    validateRunnerResultInput({ status: 'failed', error: 'budget exhausted', spend_usd: 6.01 })
      .spendUsd,
    6.01,
  );
  assert.equal(validateRunnerResultInput({ status: 'failed', error: 'x' }).spendUsd, null);
  assert.throws(
    () => validateRunnerResultInput({ status: 'failed', error: 'x', spend_usd: -1 }),
    /spend_usd/,
  );
});

test('C62 LitellmKeys: mint (soft_budget, no max_budget, duration, alias, tags in metadata), spend by alias, revoke by alias; errors surface; disabled without an admin key', async () => {
  const stub = litellmStub({ spend: 2.5 });
  const keys = new LitellmKeys({
    url: 'http://llm-proxy:4000/',
    adminKey: 'sk-admin',
    fetchImpl: stub.fetchImpl,
    now: () => Date.parse('2026-09-22T10:00:00Z'),
  });
  assert.equal(keys.enabled, true);
  assert.equal(keyAlias('0123abcd-4567'), 'runner-0123abcd');
  const minted = await keys.mint({
    runnerId: '0123abcd-4567-89ef-0123-456789abcdef',
    slug: 'canary',
    cardId: '1869359967958467778',
    budgetUsd: 6,
    durationSeconds: 1200,
    model: 'coder',
  });
  assert.equal(minted.alias, 'runner-0123abcd');
  assert.match(minted.key, /^sk-runner-0123abcd-/);
  assert.ok(minted.expiresAt);
  const gen = stub.calls.find((c) => c.path === '/key/generate');
  assert.equal(gen.auth, 'Bearer sk-admin');
  assert.equal(gen.body.soft_budget, 6);
  assert.equal(gen.body.max_budget, undefined, 'never a hard stop');
  assert.equal(gen.body.duration, '1200s');
  assert.equal(gen.body.key_alias, 'runner-0123abcd');
  assert.deepEqual(gen.body.models, ['coder']);
  assert.deepEqual(gen.body.metadata.tags, [
    'agent:runner',
    'job:runner-0123abcd',
    'runner:0123abcd-4567-89ef-0123-456789abcdef',
    'tenant:canary',
    'card:1869359967958467778',
    'project:1869359967958467778',
  ]);
  await keys.mint({
    runnerId: 'abcdef01-0000-0000-0000-000000000000',
    slug: 'canary',
    budgetUsd: 1,
    durationSeconds: 60,
    requester: 'human:casey@brightwire.ai via mcp-axle',
  });
  const human = stub.calls.filter((c) => c.path === '/key/generate').at(-1);
  assert.ok(human.body.metadata.tags.includes('agent:runner'));
  assert.ok(human.body.metadata.tags.includes('human:email:casey@brightwire.ai'));
  await keys.mint({
    runnerId: 'abcdef02-0000-0000-0000-000000000000',
    slug: 'canary',
    budgetUsd: 1,
    durationSeconds: 60,
    requester: 'tenant:canary/francisco-finance',
  });
  const persona = stub.calls.filter((c) => c.path === '/key/generate').at(-1);
  assert.ok(persona.body.metadata.tags.includes('agent:francisco-finance'));
  assert.ok(persona.body.metadata.tags.includes('job:runner-abcdef02'));
  assert.equal(gen.body.metadata.runner, '0123abcd-4567-89ef-0123-456789abcdef');
  assert.equal(gen.body.metadata.tenant, 'canary');
  assert.equal(await keys.spend('runner-0123abcd'), 2.5);
  assert.equal(await keys.spend('runner-unknown'), null);
  assert.deepEqual(await keys.revoke('runner-0123abcd'), {
    revoked: true,
    alias: 'runner-0123abcd',
  });
  assert.deepEqual(stub.calls.find((c) => c.path === '/key/delete').body, {
    key_aliases: ['runner-0123abcd'],
  });
  assert.deepEqual(await keys.revoke('runner-abcdef01'), {
    revoked: true,
    alias: 'runner-abcdef01',
  });
  assert.deepEqual(await keys.revoke('runner-abcdef02'), {
    revoked: true,
    alias: 'runner-abcdef02',
  });
  assert.equal(stub.state.keys.size, 0);
  stub.state.fail = new Error('down');
  await assert.rejects(
    keys.mint({ runnerId: 'x'.repeat(36), slug: 'canary', budgetUsd: 1, durationSeconds: 60 }),
    /key\/generate -> 500/,
  );
  assert.equal(
    await keys.spend('runner-0123abcd'),
    null,
    'spend lookup failure is null, never a throw',
  );
  assert.equal((await keys.revoke('runner-0123abcd')).revoked, false);
  assert.equal(new LitellmKeys({ url: 'http://x', adminKey: '' }).enabled, false);
  await assert.rejects(
    new LitellmKeys({ url: 'http://x', adminKey: '' }).mint({
      runnerId: 'x',
      slug: 's',
      budgetUsd: 1,
      durationSeconds: 60,
    }),
    (e) => e.status === 503,
  );
});

test('C62 lifecycle through Runners: claim mints the key (only in the response, alias stored, audited without the key), result reads spend and revokes, timeout revokes; llm claim without the admin key is 503', async () => {
  const stub = litellmStub({ spend: 3.75 });
  const pool = new MemPool();
  const audit = new FakeAudit();
  audit.objects = new FakeObjects();
  const kube = new FakeKube();
  const github = new FakeGitHubApp();
  const llmKeys = new LitellmKeys({
    url: 'http://llm-proxy:4000',
    adminKey: 'sk-admin',
    fetchImpl: stub.fetchImpl,
  });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    jobTemplate: TEMPLATE,
    llmKeys,
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coder',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        keyGraceSeconds: 300,
      },
    },
  });
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
  const input = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  });
  const rec = await runners.create(input, tenant, { slug: 'canary' });
  assert.equal(rec.task.kind, 'llm');
  assert.equal(rec.llmKeyAlias, null);
  assert.equal(stub.calls.length, 0, 'nothing minted before the claim');
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'canary' };
  const claimed = await runners.claim(rec.id, principal);
  assert.equal(claimed.task.kind, 'llm');
  assert.equal(claimed.task.brief, LLM.brief);
  assert.deepEqual(claimed.task.verify, LLM.verify);
  assert.deepEqual(claimed.paths, {
    policy: ['datasets/**', 'dashboards/**', 'wiki/**'],
    owns: ['datasets/projects/**'],
  });
  assert.equal(claimed.llm.baseUrl, 'http://llm-proxy.platform.svc.cluster.local:4000');
  assert.equal(claimed.llm.model, 'coder');
  assert.equal(claimed.llm.budgetUsd, 6);
  assert.equal(claimed.llm.alias, `runner-${rec.id.slice(0, 8)}`);
  assert.match(claimed.llm.key, /^sk-runner-/);
  const gen = stub.calls.find((c) => c.path === '/key/generate');
  assert.equal(gen.body.soft_budget, 6, 'budget_usd is the key soft budget (alert only)');
  assert.equal(gen.body.max_budget, undefined);
  assert.equal(gen.body.duration, '1200s', 'timeout_seconds + grace');
  assert.ok(gen.body.metadata.tags.includes('card:1869359967958467778'));
  const stored = await runners.get(rec.id);
  assert.equal(stored.llmKeyAlias, claimed.llm.alias);
  assert.ok(
    !JSON.stringify(pool.tables.runners).includes(claimed.llm.key),
    'the key is never stored',
  );
  assert.ok(!JSON.stringify(audit.events).includes(claimed.llm.key), 'the key is never audited');
  const mintedEv = audit.events.find((e) => e.event === 'runner.llm-key-minted');
  assert.deepEqual(
    { alias: mintedEv.data.alias, budgetUsd: mintedEv.data.budgetUsd, model: mintedEv.data.model },
    { alias: claimed.llm.alias, budgetUsd: 6, model: 'coder' },
  );
  // result: spend read from the key, key revoked
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: `https://github.com/${CONTENT}/pull/5`, number: 5 },
      spend_usd: 3.7,
      log: 'ok',
    }),
    principal,
  );
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(done.result.spendUsd, 3.7, 'the runner reports what it saw');
  const after = await runners.get(rec.id);
  assert.equal(
    after.result.keySpendUsd,
    3.75,
    'and the API records the key spend (TODO C23: tag read-back)',
  );
  assert.ok(
    stub.calls.some((c) => c.path === '/key/delete' && c.body.key_aliases[0] === claimed.llm.alias),
    'revoked on result',
  );
  const revokedEv = audit.events.find((e) => e.event === 'runner.llm-key-revoked');
  assert.deepEqual(
    {
      alias: revokedEv.data.alias,
      spendUsd: revokedEv.data.spendUsd,
      budgetUsd: revokedEv.data.budgetUsd,
    },
    { alias: claimed.llm.alias, spendUsd: 3.75, budgetUsd: 6 },
  );
  // timeout path revokes too (distinct card since rec1 already succeeded on the first card)
  const rec2Input = validateTenantRunnerInput(
    { ...BRIEF, card: 'https://boards.example.test/cards/0000000000000002181' },
    {
      slug: 'canary',
      tenantPolicies: POLICIES,
      maxTimeoutSeconds: 1800,
      llmEnabled: true,
    },
  );
  const rec2 = await runners.create(rec2Input, tenant, { slug: 'canary' });
  await runners.claim(rec2.id, { kind: 'runner', runnerId: rec2.id, slug: 'canary' });
  pool.now = Date.now() + 901 * 1000;
  assert.equal(await runners.sweep(), 1);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(
    stub.calls.filter((c) => c.path === '/key/delete').length,
    2,
    'timed-out run revoked its key',
  );
  // no admin key -> llm claims are 503 and the runner stays queued
  const off = new Runners({
    pool: new MemPool(),
    kube: new FakeKube(),
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: null,
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: { enabled: true },
    },
  });
  const rec3 = await off.create(input, tenant, { slug: 'canary' });
  await assert.rejects(
    off.claim(rec3.id, { kind: 'runner', runnerId: rec3.id, slug: 'canary' }),
    (e) => e.status === 503 && /LITELLM_ADMIN_KEY/.test(e.message),
  );
  assert.equal((await off.get(rec3.id)).status, 'queued');
  // an edit task never mints a key
  const editIn = validateTenantRunnerInput(
    {
      ...BRIEF,
      card: 'https://boards.example.test/cards/0000000000000002182',
      budget_usd: undefined,
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'datasets/projects/m.json', content: '{}' }],
      },
    },
    { slug: 'canary', tenantPolicies: POLICIES, maxTimeoutSeconds: 1800 },
  );
  const rec4 = await runners.create(editIn, tenant, { slug: 'canary' });
  const c4 = await runners.claim(rec4.id, { kind: 'runner', runnerId: rec4.id, slug: 'canary' });
  assert.equal(c4.llm, undefined);
  assert.equal(stub.calls.filter((c) => c.path === '/key/generate').length, 2);
});

test('a max card mints the opt-in aliases and tier tag; plan stays on coder', async () => {
  const stub = litellmStub();
  const runners = new Runners({
    pool: new MemPool(),
    kube: new FakeKube(),
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: new LitellmKeys({
      url: 'http://llm-proxy:4000',
      adminKey: 'sk-admin',
      fetchImpl: stub.fetchImpl,
    }),
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coder',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        keyGraceSeconds: 300,
      },
    },
  });
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
  const maxIn = validateTenantRunnerInput(
    { ...BRIEF, task: { ...LLM, modelTier: 'max' } },
    { slug: 'canary', tenantPolicies: POLICIES, maxTimeoutSeconds: 1800, llmEnabled: true },
  );
  const maxRec = await runners.create(maxIn, tenant, { slug: 'canary' });
  const claimed = await runners.claim(maxRec.id, {
    kind: 'runner',
    runnerId: maxRec.id,
    slug: 'canary',
  });
  assert.equal(claimed.llm.model, 'max');
  const gen = stub.calls.find((c) => c.path === '/key/generate');
  assert.deepEqual(gen.body.models, ['max', 'claude-fable-5', 'claude-opus-5-max']);
  assert.ok(gen.body.metadata.tags.includes('agent:francisco-finance'));
  assert.ok(gen.body.metadata.tags.includes('tier:max'));
  const planIn = validateTenantRunnerInput(
    {
      ...BRIEF,
      card: 'https://boards.example.test/cards/1869359967958467790',
      task: { ...LLM, modelTier: 'plan' },
    },
    { slug: 'canary', tenantPolicies: POLICIES, maxTimeoutSeconds: 1800, llmEnabled: true },
  );
  const planRec = await runners.create(planIn, tenant, { slug: 'canary' });
  const planClaim = await runners.claim(planRec.id, {
    kind: 'runner',
    runnerId: planRec.id,
    slug: 'canary',
  });
  assert.equal(planClaim.llm.model, 'coder');
  assert.throws(
    () => validateTask({ ...LLM, modelTier: 'banana' }),
    (e) => e.status === 400,
  );
});

test('F4 spend ceiling: soft_budget stays at budget_usd and max_budget is min(2x, cap); flag off has no max_budget', async () => {
  assert.equal(runnerCeilingUsd(10, 500, { enabled: false }), null);
  assert.equal(runnerCeilingUsd(10, 500, { enabled: true }), 20);
  assert.equal(runnerCeilingUsd(400, 500, { enabled: true }), 500);
  assert.equal(runnerCeilingUsd(10, 15, { enabled: true }), 15);
  const stub = litellmStub({ spend: 12 });
  const runners = new Runners({
    pool: new MemPool(),
    kube: new FakeKube(),
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: new LitellmKeys({
      url: 'http://llm-proxy:4000',
      adminKey: 'sk-admin',
      fetchImpl: stub.fetchImpl,
    }),
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      maxBudgetUsd: 500,
      spendCeiling: true,
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coder',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        keyGraceSeconds: 300,
      },
    },
  });
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
  const input = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  });
  const rec = await runners.create(input, tenant, { slug: 'canary' });
  const claimed = await runners.claim(rec.id, { kind: 'runner', runnerId: rec.id, slug: 'canary' });
  const gen = stub.calls.find((c) => c.path === '/key/generate');
  assert.equal(gen.body.soft_budget, 6, 'passing budget_usd still warns and the key keeps serving');
  assert.equal(gen.body.max_budget, 12);
  assert.equal(claimed.llm.budgetUsd, 6);
  assert.equal(claimed.llm.spendCeiling, true);
  assert.equal(claimed.llm.maxBudgetUsd, 12);
  assert.equal(claimed.llm.key.includes('sk-'), true);
  const off = await new LitellmKeys({
    url: 'http://llm-proxy:4000',
    adminKey: 'sk-admin',
    fetchImpl: stub.fetchImpl,
  }).mint({
    runnerId: 'abcdef99-0000-0000-0000-000000000000',
    slug: 'canary',
    budgetUsd: 6,
    durationSeconds: 60,
  });
  const plain = stub.calls.filter((c) => c.path === '/key/generate').at(-1);
  assert.equal(plain.body.soft_budget, 6);
  assert.equal(plain.body.max_budget, undefined, 'flag off does not set a hard stop');
  assert.equal(off.maxBudgetUsd, undefined);
  const parsed = validateRunnerResultInput({
    status: 'failed',
    error: 'spend ceiling reached',
    ceiling_stopped: true,
    egress_denied: 2,
    mirror_bypass_denied: 1,
    spend_usd: 12,
  });
  assert.equal(parsed.ceilingStopped, true);
  assert.equal(parsed.egressDenied, 2);
  assert.equal(parsed.mirrorBypassDenied, 1);
  assert.throws(
    () => validateRunnerResultInput({ status: 'failed', error: 'x', mirror_bypass_denied: -1 }),
    (err) => err.status === 400,
  );
});

test('a healthy subscription claim uses the coding alias; exhaustion stays on coder; max is unchanged', async () => {
  const stub = litellmStub({ spend: 0 });
  const pool = new MemPool();
  const audit = new FakeAudit();
  let status = {
    failoverOrder: ['openai'],
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: new LitellmKeys({
      url: 'http://llm-proxy:4000',
      adminKey: 'sk-admin',
      fetchImpl: stub.fetchImpl,
    }),
    modelAuth: { read: async () => status },
    spokeCoding: { enabled: true },
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coder',
        harness: 'claude',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        keyGraceSeconds: 300,
      },
    },
  });
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
  const opts = {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  };
  const healthy = await runners.create(validateTenantRunnerInput(BRIEF, opts), tenant, {
    slug: 'canary',
  });
  const claimed = await runners.claim(healthy.id, {
    kind: 'runner',
    runnerId: healthy.id,
    slug: 'canary',
  });
  assert.equal(claimed.llm.model, 'coding');
  assert.match(claimed.llm.key, /^sk-/);
  assert.equal(
    audit.events.some((e) => e.event === 'runner.llm-key-minted'),
    true,
  );
  assert.equal(JSON.stringify(audit.events).includes(claimed.llm.key), false);

  status = {
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai',
            state: 'ok',
            defaultModel: 'openai/gpt-5.6-terra',
            usage: { exhausted: true },
          },
        ],
      },
    ],
  };
  const tired = await runners.create(
    validateTenantRunnerInput(
      { ...BRIEF, card: 'https://boards.example.test/cards/1869359967958467791' },
      opts,
    ),
    tenant,
    { slug: 'canary' },
  );
  const tiredClaim = await runners.claim(tired.id, {
    kind: 'runner',
    runnerId: tired.id,
    slug: 'canary',
  });
  assert.equal(tiredClaim.llm.model, 'coder');
  const tiredEv = audit.events.filter((e) => e.event === 'runner.llm-key-minted').at(-1);
  assert.equal(tiredEv.data.billingReason, 'exhausted');
  assert.equal(tiredEv.data.apiCharge, true);
  assert.equal(tiredEv.data.billingRoute, 'litellm');

  // A status with no capability list: same coder fallback, its own reason, one log line at claim.
  status = {
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const blind = await runners.create(
    validateTenantRunnerInput(
      { ...BRIEF, card: 'https://boards.example.test/cards/1000000000000000001' },
      opts,
    ),
    tenant,
    { slug: 'canary' },
  );
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return write.call(process.stdout, chunk, ...rest);
  };
  let blindClaim;
  try {
    blindClaim = await runners.claim(blind.id, {
      kind: 'runner',
      runnerId: blind.id,
      slug: 'canary',
    });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(blindClaim.llm.model, 'coder');
  const blindEv = audit.events.filter((e) => e.event === 'runner.llm-key-minted').at(-1);
  assert.equal(blindEv.data.billingReason, 'capabilities-missing');
  assert.equal(blindEv.data.billingRoute, 'litellm');
  assert.equal(blindEv.data.apiCharge, true);
  const fallbackLogs = lines.filter((line) =>
    line.includes('"billingReason":"capabilities-missing"'),
  );
  assert.equal(fallbackLogs.length, 1);
  const logged = JSON.parse(fallbackLogs[0]);
  assert.equal(logged.level, 'warn');
  assert.equal(logged.runner, blind.id);
  assert.equal(logged.slug, 'canary');
  assert.match(logged.detail, /no capabilities list/);
  assert.equal(fallbackLogs[0].includes(blindClaim.llm.key), false);

  const maxIn = validateTenantRunnerInput(
    {
      ...BRIEF,
      card: 'https://boards.example.test/cards/1869359967958467792',
      task: { ...LLM, modelTier: 'max' },
    },
    opts,
  );
  const maxRec = await runners.create(maxIn, tenant, { slug: 'canary' });
  const maxClaim = await runners.claim(maxRec.id, {
    kind: 'runner',
    runnerId: maxRec.id,
    slug: 'canary',
  });
  assert.equal(maxClaim.llm.model, 'max');
});

test('a subscription claim succeeds when LiteLLM key minting is unavailable', async () => {
  let minted = 0;
  const spokeCalls = [];
  const runners = new Runners({
    pool: new MemPool(),
    kube: new FakeKube(),
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: {
      enabled: false,
      async mint() {
        minted += 1;
        throw new Error('litellm down');
      },
    },
    modelAuth: {
      read: async () => ({
        capabilities: [{ family: 'openai' }, { family: 'xai' }],
        agents: [
          {
            providers: [
              {
                provider: 'openai',
                state: 'ok',
                defaultModel: 'openai/gpt-5.6-terra',
                usage: { exhausted: false },
              },
            ],
          },
        ],
      }),
    },
    spokeCoding: {
      enabled: true,
      async run() {
        spokeCalls.push('spoke');
        return {
          model: 'openai/gpt-5.6-terra',
          chain: ['openai/gpt-5.6-terra'],
          auth: 'gateway-oauth',
          billing: 'subscription',
          apiCharge: false,
          choices: [{ message: { role: 'assistant', content: 'edited' } }],
        };
      },
    },
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: { enabled: true, model: 'coder', harness: 'claude' },
    },
  });
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'main' };
  const created = await runners.create(
    validateTenantRunnerInput(BRIEF, {
      slug: 'canary',
      tenantPolicies: POLICIES,
      maxTimeoutSeconds: 1800,
      llmEnabled: true,
    }),
    tenant,
    { slug: 'canary' },
  );
  const principal = { kind: 'runner', runnerId: created.id, slug: 'canary' };
  const claimed = await runners.claim(created.id, principal);
  assert.equal(claimed.llm.model, 'coding');
  assert.equal(claimed.llm.key, undefined);
  assert.equal(minted, 0);
  assert.equal((await runners.get(created.id)).status, 'running');
  const turn = await runners.codingTurn(
    created.id,
    { messages: [{ role: 'user', content: 'edit' }] },
    principal,
  );
  assert.equal(turn.choices[0].message.content, 'edited');
  assert.equal(spokeCalls.length, 1);
  assert.equal(minted, 0);
});

test('a subscription claim keeps a fallback key so a later sidecar 404 finishes on coder', async () => {
  const stub = litellmStub({ spend: 0 });
  const pool = new MemPool();
  const kube = new FakeKube();
  const spokeCoding = {
    enabled: true,
    async run() {
      const err = new Error('spoke sidecar does not serve the coding turn');
      err.status = 409;
      err.details = { fallback: 'litellm', model: 'coder' };
      throw err;
    },
  };
  const runners = new Runners({
    pool,
    kube,
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: new LitellmKeys({
      url: 'http://llm-proxy:4000',
      adminKey: 'sk-admin',
      fetchImpl: stub.fetchImpl,
    }),
    modelAuth: {
      read: async () => ({
        capabilities: [{ family: 'openai' }, { family: 'xai' }],
        agents: [
          {
            providers: [
              {
                provider: 'openai',
                state: 'ok',
                defaultModel: 'openai/gpt-5.6-terra',
                usage: { exhausted: false },
              },
            ],
          },
        ],
      }),
    },
    spokeCoding,
    codingGateway: { enabled: true },
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coder',
        harness: 'claude',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
      },
    },
  });
  const created = await runners.create(
    validateTenantRunnerInput(BRIEF, {
      slug: 'canary',
      tenantPolicies: POLICIES,
      maxTimeoutSeconds: 1800,
      llmEnabled: true,
    }),
    { kind: 'tenant', slug: 'canary', persona: 'main' },
    { slug: 'canary' },
  );
  const principal = { kind: 'runner', runnerId: created.id, slug: 'canary' };
  const claimed = await runners.claim(created.id, principal);
  assert.equal(claimed.llm.model, 'coding');
  assert.match(claimed.llm.key, /^sk-/);
  assert.equal(claimed.llm.baseUrl, 'http://llm-proxy.platform.svc.cluster.local:4000');
  const job = kube.jobs.find((item) =>
    item.manifest?.metadata?.name?.includes(created.id.slice(0, 8)),
  );
  const boot = job?.manifest?.spec?.template?.spec?.containers?.[0]?.env?.find(
    (item) => item.name === 'RUNNER_BOOTSTRAP_TOKEN',
  )?.value;
  const calls = [];
  const proxy = await startCodingTurnProxy({
    controlApiUrl: 'http://control-api.platform.svc:8080',
    runnerId: created.id,
    bootstrapToken: boot,
    litellm: { baseUrl: claimed.llm.baseUrl, key: claimed.llm.key },
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith('/coding-turn')) {
        try {
          await runners.codingTurn(
            created.id,
            { messages: [{ role: 'user', content: 'edit' }] },
            principal,
            { token: boot, litellmFallback: true },
          );
        } catch (err) {
          return {
            ok: false,
            status: err.status,
            text: async () => JSON.stringify({ error: err.message, ...err.details }),
          };
        }
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'edited on coder' } }],
          }),
      };
    },
  });
  try {
    const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'coding',
        messages: [{ role: 'user', content: 'edit' }],
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.choices[0].message.content, 'edited on coder');
    assert.equal(
      calls.some((url) => url.endsWith('/coding-turn')),
      true,
    );
    assert.equal(
      calls.some(
        (url) => url === 'http://llm-proxy.platform.svc.cluster.local:4000/v1/chat/completions',
      ),
      true,
    );
  } finally {
    await proxy.close();
  }
});

test('exhausted, disconnected, unsupported, review, and max stay on LiteLLM and skip the coding-turn route', async () => {
  const healthy = {
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const cases = [
    {
      name: 'exhausted',
      status: {
        agents: [
          {
            agentId: 'main',
            providers: [
              {
                provider: 'openai',
                state: 'ok',
                defaultModel: 'openai/gpt-5.6-terra',
                usage: { exhausted: true },
              },
            ],
          },
        ],
      },
      model: 'coder',
      models: ['coder'],
    },
    {
      name: 'disconnected',
      status: { agents: [{ agentId: 'main', providers: [] }] },
      model: 'coder',
      models: ['coder'],
    },
    {
      name: 'unsupported',
      status: {
        agents: [
          {
            agentId: 'main',
            providers: [
              { provider: 'openai', state: 'ok', defaultModel: 'anthropic/claude-sonnet' },
            ],
          },
        ],
      },
      model: 'coder',
      models: ['coder'],
    },
    {
      name: 'review',
      tier: 'review',
      status: healthy,
      model: 'reviewer',
      models: ['reviewer'],
    },
    {
      name: 'max',
      tier: 'max',
      status: healthy,
      model: 'max',
      models: ['max', 'claude-fable-5', 'claude-opus-5-max'],
    },
  ];
  for (const [index, item] of cases.entries()) {
    const hops = [];
    const stub = litellmStub();
    const pool = new MemPool();
    const audit = new FakeAudit();
    const runners = new Runners({
      pool,
      kube: new FakeKube(),
      audit,
      github: new FakeGitHubApp(),
      jobTemplate: TEMPLATE,
      llmKeys: new LitellmKeys({
        url: 'http://llm-proxy:4000',
        adminKey: 'sk-admin',
        fetchImpl: stub.fetchImpl,
      }),
      modelAuth: { read: async () => item.status },
      codingGateway: {
        enabled: true,
        run: async () => {
          hops.push('hub');
          throw new Error('hub gateway must not run a LiteLLM job');
        },
      },
      spokeCoding: {
        enabled: true,
        run: async () => {
          hops.push('spoke');
          throw new Error('spoke sidecar must not run a LiteLLM job');
        },
      },
      config: {
        namespace: 'runners',
        allowedRepos: [],
        timeoutSeconds: 1800,
        bootstrapTtlSeconds: 900,
        hubSlug: 'hub',
        tenantPolicies: POLICIES,
        llm: {
          enabled: true,
          model: 'coding',
          proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
          keyGraceSeconds: 300,
        },
      },
    });
    const card = `https://boards.example.test/cards/18693599679584678${index}`;
    const task = item.tier ? { ...LLM, modelTier: item.tier } : LLM;
    const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
    const created = await runners.create(
      validateTenantRunnerInput(
        { ...BRIEF, card, task },
        {
          slug: 'canary',
          tenantPolicies: POLICIES,
          maxTimeoutSeconds: 1800,
          llmEnabled: true,
        },
      ),
      tenant,
      { slug: 'canary' },
    );
    const principal = { kind: 'runner', runnerId: created.id, slug: 'canary' };
    const claimed = await runners.claim(created.id, principal);
    assert.equal(claimed.llm.model, item.model, item.name);
    assert.equal(isCodingAlias(claimed.llm.model), false, item.name);
    const minted = stub.calls.find((call) => call.path === '/key/generate');
    assert.deepEqual(minted.body.models, item.models, item.name);
    await assert.rejects(
      runners.codingTurn(created.id, { messages: [{ role: 'user', content: 'edit' }] }, principal),
      (err) => err.status === 409 && err.message.includes(item.model),
    );
    assert.deepEqual(hops, [], item.name);
  }
});

test('an unsupported harness does not claim the subscription alias', async () => {
  const healthy = {
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const cases = [
    { harness: 'cursor', model: 'coder' },
    { harness: 'antigravity', model: 'coder' },
    { harness: 'claude', model: 'coding' },
    { harness: 'openclaw', model: 'coding' },
  ];
  for (const [index, item] of cases.entries()) {
    const stub = litellmStub();
    const runners = new Runners({
      pool: new MemPool(),
      kube: new FakeKube(),
      audit: new FakeAudit(),
      github: new FakeGitHubApp(),
      jobTemplate: TEMPLATE,
      llmKeys: new LitellmKeys({
        url: 'http://llm-proxy:4000',
        adminKey: 'sk-admin',
        fetchImpl: stub.fetchImpl,
      }),
      modelAuth: { read: async () => healthy },
      spokeCoding: { enabled: true },
      config: {
        namespace: 'runners',
        allowedRepos: [],
        timeoutSeconds: 1800,
        bootstrapTtlSeconds: 900,
        hubSlug: 'hub',
        tenantPolicies: POLICIES,
        llm: {
          enabled: true,
          model: 'coder',
          harness: item.harness,
          proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
          keyGraceSeconds: 300,
        },
      },
    });
    const card = `https://boards.example.test/cards/18693599679584679${index}`;
    const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
    const created = await runners.create(
      validateTenantRunnerInput(
        { ...BRIEF, card },
        {
          slug: 'canary',
          tenantPolicies: POLICIES,
          maxTimeoutSeconds: 1800,
          llmEnabled: true,
        },
      ),
      tenant,
      { slug: 'canary' },
    );
    const claimed = await runners.claim(created.id, {
      kind: 'runner',
      runnerId: created.id,
      slug: 'canary',
    });
    assert.equal(claimed.llm.model, item.model, item.harness);
    assert.equal(isCodingAlias(claimed.llm.model), item.model === 'coding', item.harness);
  }
});

test('a healthy subscription stays on coder when the coding transport is not configured', async () => {
  const healthy = {
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  let n = 0;
  const claim = async ({ slug, hubSlug, spokeCoding, codingGateway }) => {
    const stub = litellmStub();
    const runners = new Runners({
      pool: new MemPool(),
      kube: new FakeKube(),
      audit: new FakeAudit(),
      github: new FakeGitHubApp(),
      jobTemplate: TEMPLATE,
      llmKeys: new LitellmKeys({
        url: 'http://llm-proxy:4000',
        adminKey: 'sk-admin',
        fetchImpl: stub.fetchImpl,
      }),
      modelAuth: { read: async () => healthy },
      spokeCoding,
      codingGateway,
      config: {
        namespace: 'runners',
        allowedRepos: [],
        timeoutSeconds: 1800,
        bootstrapTtlSeconds: 900,
        hubSlug,
        tenantPolicies: POLICIES,
        llm: {
          enabled: true,
          model: 'coder',
          harness: 'claude',
          proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
          keyGraceSeconds: 300,
        },
      },
    });
    const card = `https://boards.example.test/cards/18693599679584770${n++}`;
    const created = await runners.create(
      validateTenantRunnerInput(
        { ...BRIEF, card },
        {
          slug,
          tenantPolicies: POLICIES,
          maxTimeoutSeconds: 1800,
          llmEnabled: true,
        },
      ),
      { kind: 'tenant', slug, persona: 'francisco-finance' },
      { slug },
    );
    const claimed = await runners.claim(created.id, { kind: 'runner', runnerId: created.id, slug });
    return claimed.llm.model;
  };
  assert.equal(
    await claim({ slug: 'canary', hubSlug: 'hub', spokeCoding: { enabled: false } }),
    'coder',
  );
  assert.equal(await claim({ slug: 'canary', hubSlug: 'hub' }), 'coder');
  assert.equal(
    await claim({ slug: 'canary', hubSlug: 'canary', codingGateway: { enabled: false } }),
    'coder',
  );
  assert.equal(
    await claim({ slug: 'canary', hubSlug: 'hub', spokeCoding: { enabled: true } }),
    'coding',
  );
  assert.equal(
    await claim({
      slug: 'canary',
      hubSlug: 'hub',
      spokeCoding: { enabled: true, supports: async () => false },
    }),
    'coder',
    'an older sidecar that does not advertise /coding-turn stays on coder',
  );
  assert.equal(
    await claim({ slug: 'canary', hubSlug: 'canary', codingGateway: { enabled: true } }),
    'coding',
  );
});

test('claim follows the runner model and the coder command, and agrees with Pulse', async () => {
  const healthy = {
    capabilities: [{ family: 'openai' }, { family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', state: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const claimModel = async (llm) => {
    const stub = litellmStub();
    const runners = new Runners({
      pool: new MemPool(),
      kube: new FakeKube(),
      audit: new FakeAudit(),
      github: new FakeGitHubApp(),
      jobTemplate: TEMPLATE,
      llmKeys: new LitellmKeys({
        url: 'http://llm-proxy:4000',
        adminKey: 'sk-admin',
        fetchImpl: stub.fetchImpl,
      }),
      modelAuth: { read: async () => healthy },
      spokeCoding: { enabled: true },
      config: {
        namespace: 'runners',
        allowedRepos: [],
        timeoutSeconds: 1800,
        bootstrapTtlSeconds: 900,
        hubSlug: 'hub',
        tenantPolicies: POLICIES,
        llm: {
          enabled: true,
          model: 'coder',
          harness: '',
          proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
          keyGraceSeconds: 300,
          ...llm,
        },
      },
    });
    const card = `https://boards.example.test/cards/18693599679584780${claimModel.n++}`;
    const created = await runners.create(
      validateTenantRunnerInput(
        { ...BRIEF, card },
        {
          slug: 'canary',
          tenantPolicies: POLICIES,
          maxTimeoutSeconds: 1800,
          llmEnabled: true,
        },
      ),
      { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' },
      { slug: 'canary' },
    );
    const claimed = await runners.claim(created.id, {
      kind: 'runner',
      runnerId: created.id,
      slug: 'canary',
    });
    return claimed.llm.model;
  };
  claimModel.n = 0;
  assert.equal(
    await claimModel({ model: 'litellm/gpt-5.6-sol', harness: 'claude' }),
    'litellm/gpt-5.6-sol',
  );
  assert.equal(
    await claimModel({ harness: '', coderCommand: 'claude -p --max-turns 10' }),
    'coding',
  );
});

test('a provider the gateway does not serve stays on coder for Pulse and for claim', async () => {
  const row = {
    reportedAt: new Date().toISOString(),
    capabilities: [{ family: 'xai' }],
    agents: [
      {
        agentId: 'main',
        providers: [{ provider: 'openai', status: 'ok', defaultModel: 'openai/gpt-5.6-terra' }],
      },
    ],
  };
  const auth = new ModelAuthStatus({
    pool: {},
    audit: {},
    hubSlug: 'hub',
    codingHarness: 'claude',
    spokeCoding: { enabled: true },
  });
  const view = auth.view('spoke-a', row, null, null);
  assert.equal(view.codingRoute.route, 'litellm');
  assert.equal(view.codingRoute.model, 'coder');
  assert.equal(view.codingRoute.reason, 'unsupported');
  const unknown = auth.view('spoke-a', { ...row, capabilities: null }, null, null);
  assert.equal(unknown.codingRoute.route, 'litellm');
  assert.equal(unknown.codingRoute.model, 'coder');
  assert.equal(unknown.codingRoute.reason, 'capabilities-missing');
  assert.match(unknown.codingRoute.notices[0], /sidecar did not report its capabilities/);

  const stub = litellmStub();
  const runners = new Runners({
    pool: new MemPool(),
    kube: new FakeKube(),
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    llmKeys: new LitellmKeys({
      url: 'http://llm-proxy:4000',
      adminKey: 'sk-admin',
      fetchImpl: stub.fetchImpl,
    }),
    modelAuth: { read: async () => view },
    spokeCoding: { enabled: true },
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coder',
        harness: 'claude',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        keyGraceSeconds: 300,
      },
    },
  });
  const created = await runners.create(
    validateTenantRunnerInput(
      { ...BRIEF, card: 'https://boards.example.test/cards/1869359967958478099' },
      {
        slug: 'canary',
        tenantPolicies: POLICIES,
        maxTimeoutSeconds: 1800,
        llmEnabled: true,
      },
    ),
    { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' },
    { slug: 'canary' },
  );
  const claimed = await runners.claim(created.id, {
    kind: 'runner',
    runnerId: created.id,
    slug: 'canary',
  });
  assert.equal(claimed.llm.model, 'coder');
  assert.equal(isCodingAlias(claimed.llm.model), false);
});

test('C62 schema: llm_key_alias migrates idempotently', () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /ALTER TABLE runners ADD COLUMN IF NOT EXISTS llm_key_alias\s/);
});

test('RUNNER_SPEND_CEILING=true and coding-turn usage work across both coding-alias and metered llm runs', async () => {
  const stub = litellmStub({ spend: 0 });
  const pool = new MemPool();
  const audit = new FakeAudit();
  audit.objects = new FakeObjects();
  const codingGateway = {
    enabled: true,
    async run() {
      return {
        id: 'coding-turn',
        object: 'chat.completion',
        model: 'xai/grok-4.7',
        chain: ['xai/grok-4.7', 'openai/gpt-5.6-sol'],
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
        ],
        usage: {
          prompt_tokens: 900,
          completion_tokens: 210,
          total_tokens: 1110,
          cache_read_input_tokens: 3200,
          cache_creation_input_tokens: 450,
        },
      };
    },
  };
  const runners = new Runners({
    pool,
    kube: new FakeKube(),
    audit,
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    codingGateway,
    llmKeys: new LitellmKeys({
      url: 'http://llm-proxy:4000',
      adminKey: 'sk-admin',
      fetchImpl: stub.fetchImpl,
    }),
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      maxBudgetUsd: 500,
      spendCeiling: true,
      auditRecord: true,
      tenantPolicies: POLICIES,
      llm: {
        enabled: true,
        model: 'coding',
        proxyUrl: 'http://llm-proxy.platform.svc.cluster.local:4000',
        keyGraceSeconds: 300,
      },
    },
  });
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };

  // 1. Coding-alias run with RUNNER_SPEND_CEILING=true and zero LiteLLM spend:
  //    preserves non-zero coding-turn tokens, keeps costUsd='unknown', and does not report ceilingStopped.
  const codingInput = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  });
  const codingRun = await runners.create(codingInput, tenant, { slug: 'canary' });
  const codingPrincipal = { kind: 'runner', runnerId: codingRun.id, slug: 'canary' };
  const codingClaim = await runners.claim(codingRun.id, codingPrincipal);
  assert.equal(codingClaim.llm.spendCeiling, true);
  assert.equal(codingClaim.llm.maxBudgetUsd, 12);
  await runners.codingTurn(
    codingRun.id,
    { messages: [{ role: 'user', content: 'Implement feature' }] },
    codingPrincipal,
  );
  const codingDone = await runners.complete(
    codingRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      spend_usd: 0,
      pr: {
        url: 'https://github.com/acme/canary-content/pull/21',
        number: 21,
        branch: codingRun.branch,
        sha: 'abcdef0123456789abcdef0123456789abcdef01',
      },
    }),
    codingPrincipal,
  );
  assert.deepEqual(codingDone.result.usage, {
    requests: 1,
    failed: 0,
    promptTokens: 900,
    completionTokens: 210,
    totalTokens: 1110,
    cacheReadTokens: 3200,
    cacheWriteTokens: 450,
    cost: 'unknown',
  });
  const codingRecord = await runners.auditRecord({ runId: codingRun.task.runId, slug: 'canary' });
  assert.equal(codingRecord.costUsd, 'unknown');
  assert.equal(codingRecord.usage.promptTokens, 900);

  // 2. Metered llm run hitting RUNNER_SPEND_CEILING=true:
  const llmInput = validateTenantRunnerInput(
    { ...BRIEF, card: 'https://boards.example.test/cards/2', branch: 'card/2' },
    { slug: 'canary', tenantPolicies: POLICIES, maxTimeoutSeconds: 1800, llmEnabled: true },
  );
  const llmRun = await runners.create(llmInput, tenant, { slug: 'canary' });
  const llmPrincipal = { kind: 'runner', runnerId: llmRun.id, slug: 'canary' };
  const llmClaim = await runners.claim(llmRun.id, llmPrincipal);
  assert.equal(llmClaim.llm.spendCeiling, true);
  assert.equal(llmClaim.llm.maxBudgetUsd, 12);
  const llmDone = await runners.complete(
    llmRun.id,
    validateRunnerResultInput({
      status: 'failed',
      error: 'spend ceiling reached',
      ceiling_stopped: true,
      spend_usd: 12,
      usage: { requests: 3, prompt_tokens: 400, completion_tokens: 100 },
    }),
    llmPrincipal,
  );
  assert.equal(llmDone.result.ceilingStopped, true);

  const metrics = await runners.metrics({ slug: 'canary' });
  assert.equal(metrics.ceilingStopped, 1);
  assert.deepEqual(metrics.usage, {
    runsWithUsage: 2,
    requests: 4,
    failed: 0,
    tokens: {
      input: 1300,
      cacheRead: 3200,
      cacheWrite: 450,
      output: 310,
    },
  });
});
