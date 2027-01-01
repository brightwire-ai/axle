// Issue 135: recursive subagent refusal stays, and a governed coding job from
// an admitted seat is not refused as a recursive subagent.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import pg from 'pg';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { trustedChildPersona } from '../src/child-scope.js';
import { deactivateDuplicateActiveSubagents, migrate } from '../src/db.js';
import { Directives } from '../src/directives.js';
import { parseRepoPolicies, previewBranch, Runners } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakePool, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};
const REPO = 'example-org/fleet';
const CARD = 'https://boards.example.test/cards/15';
const ENGINEERING = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  scopes: ['runners:create'],
};
const MAIN = { ...ENGINEERING, persona: 'main' };

function description({
  runner = 'coding',
  agent = 'engineering',
  repo = REPO,
  brief = 'Write the release note for the card.\nSource: example-org/fleet:docs/status/note.md',
  verify = 'the note names the card',
  owns = 'docs/**',
  budget = 8,
} = {}) {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    repo ? `repo: ${repo}` : '',
    'base: main',
    'owns:',
    `- ${owns}`,
    agent ? `agent: ${agent}` : '',
    '## VERIFY',
    `- ${verify}`,
    '## BUDGET',
    `budget_usd: ${budget}`,
    'timeout_seconds: 900',
    'tier: budget',
    `runner: ${runner}`,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function cardsFor(texts) {
  const calls = [];
  return {
    calls,
    async call(slug, tool, args) {
      calls.push({ slug, tool, args });
      if (tool === 'planka_create_comment') return { item: { id: `c${calls.length}` } };
      if (tool !== 'planka_get_card') throw new Error('Card not found');
      const text = texts[String(args.cardId)];
      if (!text) throw new Error('Card not found');
      return { item: { id: args.cardId, description: text } };
    },
  };
}

function rig({ texts, childScope = true, config = {}, llmKeys = null } = {}) {
  const pool = new MemPool();
  const directivePool = new FakePool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const cards = cardsFor(texts);
  const directives = new Directives({
    pool: directivePool,
    kube: null,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards,
    directives,
    jobTemplate: TEMPLATE,
    llmKeys,
    config: {
      allowedRepos: [REPO],
      hubSlug: 'hub',
      timeoutSeconds: 1800,
      llm: { enabled: true },
      childScope,
      ...config,
    },
  });
  return { pool, directivePool, audit, kube, cards, directives, runners };
}

function markDirective(directivePool, id, status) {
  const row = directivePool.directives.find((d) => d.id === id);
  assert.ok(row, `directive ${id}`);
  row.status = status;
  return row;
}

test('same-card replay with child scope off ignores a stale tenant persona header', async () => {
  const slug = 'spoke';
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
  };
  const r = rig({
    texts,
    childScope: false,
    config: {
      tenantRepos: { [slug]: REPO },
      tenantPolicies: {
        [slug]: [{ repo: REPO, paths: ['docs/**'], ops: ['write'] }],
      },
    },
  });
  const main = { kind: 'tenant', slug, persona: 'main', admittedAgent: 'main' };
  const first = await r.runners.dispatchCard({ cardId: '15' }, main, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });
  const stale = { kind: 'tenant', slug, persona: 'reviewer', admittedAgent: 'main' };
  const replay = await r.runners.dispatchCard({ cardId: '15' }, stale, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });
  assert.equal(replay.runId, first.runId);
  assert.equal(r.directivePool.directives.length, 1);
});

test('same-seat replay returns the existing report and creates no second directive', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
  };
  const r = rig({ texts, childScope: false });
  const first = await r.runners.dispatchCard({ card: CARD }, MAIN);
  assert.equal(first.kind, 'subagent');
  assert.equal(first.agent, 'engineering');
  assert.equal(r.directivePool.directives.length, 1);

  const replay = await r.runners.dispatchCard({ card: CARD }, MAIN);
  assert.equal(replay.kind, 'subagent');
  assert.equal(replay.runId, first.runId);
  assert.equal(replay.directiveId, first.directiveId);
  assert.equal(replay.id, first.id);
  assert.equal(r.directivePool.directives.length, 1, 'replay creates no second directive');
  assert.equal(
    r.cards.calls.filter((c) => c.tool === 'planka_create_comment').length,
    1,
    'replay posts no second queued report',
  );
});

test('duplicate active admission of the same seat on another card is a conflict', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
    16: description({ runner: 'subagent', agent: 'engineering' }),
  };
  const r = rig({ texts, childScope: false });
  const first = await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '16' }, MAIN),
    (e) => e.status === 409 && /already/.test(e.message) && e.message.includes(first.directiveId),
  );
  assert.equal(r.directivePool.directives.length, 1);
});

test('a genuine terminal failure releases the seat so a later dispatch is accepted', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
  };
  const r = rig({ texts, childScope: false });
  const first = await r.runners.dispatchCard({ card: CARD }, MAIN);
  markDirective(r.directivePool, first.directiveId, 'failed');
  const next = await r.runners.dispatchCard({ card: CARD }, MAIN);
  assert.equal(next.kind, 'subagent');
  assert.notEqual(next.runId, first.runId);
  assert.equal(r.directivePool.directives.length, 2);
});

test('Main to Reviewer admits the reviewer seat once', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'reviewer' }),
  };
  const r = rig({ texts, childScope: true });
  const started = await r.runners.dispatchCard({ card: CARD }, MAIN);
  assert.equal(started.kind, 'subagent');
  assert.equal(started.agent, 'reviewer');
  const replay = await r.runners.dispatchCard({ card: CARD }, MAIN);
  assert.equal(replay.runId, started.runId);
  assert.equal(r.directivePool.directives.length, 1);
});

test('Main to Engineering to coding: an admitted seat can launch a budgeted coding job', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
    17: description({ runner: 'coding', budget: 2 }),
  };
  const r = rig({ texts, childScope: true });
  const admitted = await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  assert.equal(admitted.agent, 'engineering');
  assert.equal(
    r.directivePool.directives[0].params.omitRunnerDispatch,
    undefined,
    'an admitted seat keeps runner dispatch so it can launch a coding job',
  );

  const coding = await r.runners.dispatchCard({ cardId: '17' }, ENGINEERING);
  assert.equal(coding.task.kind, 'llm');
  assert.equal(r.pool.tables.runners.length, 1);
  assert.equal(r.kube.jobs.length, 1);
  assert.equal(r.directivePool.directives.length, 1, 'coding does not create a subagent directive');
});

test('recursive subagent dispatch from an admitted child seat stays refused', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
    16: description({ runner: 'subagent', agent: 'reviewer' }),
  };
  const r = rig({ texts, childScope: true });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '16' }, ENGINEERING),
    (e) => e.status === 403 && /child of a child/.test(e.message),
  );
  assert.equal(r.directivePool.directives.length, 1);
  assert.equal((await r.runners.metrics()).childScopeRefused, 1);
});

test('coding from an admitted child still fails closed on policy, budget, and scope', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
    17: description({ runner: 'coding', budget: 2 }),
    18: description({ runner: 'coding', owns: 'secrets/**', budget: 2 }),
  };
  const humanOnly = parseRepoPolicies({
    [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['human'] },
  });
  const unbound = rig({
    texts,
    childScope: true,
    config: { repoPolicies: humanOnly, policyFailClosed: true },
  });
  await unbound.runners.dispatchCard({ cardId: '15' }, MAIN);
  await assert.rejects(
    unbound.runners.dispatchCard({ cardId: '17' }, ENGINEERING),
    (e) => e.status === 403 && /refused before a job was started/.test(e.message),
  );
  assert.equal(unbound.pool.tables.runners.length, 0);
  assert.equal(unbound.kube.jobs.length, 0);

  const bound = parseRepoPolicies({
    [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['hub-agent'] },
  });
  const scoped = rig({
    texts,
    childScope: true,
    config: { repoPolicies: bound, policyFailClosed: true },
  });
  await scoped.runners.dispatchCard({ cardId: '15' }, MAIN);
  await assert.rejects(
    scoped.runners.dispatchCard({ cardId: '18' }, ENGINEERING),
    (e) => e.status === 403 || e.status === 400,
  );
  assert.equal(scoped.pool.tables.runners.length, 0);

  const capped = rig({
    texts: {
      15: description({ runner: 'subagent', agent: 'engineering' }),
      17: description({ runner: 'coding', budget: 9999 }),
    },
    childScope: true,
    config: { maxBudgetUsd: 8 },
  });
  await capped.runners.dispatchCard({ cardId: '15' }, MAIN);
  await assert.rejects(
    capped.runners.dispatchCard({ cardId: '17' }, ENGINEERING),
    (e) => e.status === 400 && /budget/.test(e.message),
  );
  assert.equal(capped.pool.tables.runners.length, 0);
});

test('a child turn cannot launch a cardless site-preview push', async () => {
  const slug = 'spoke';
  const content = 'example-org/content';
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
  };
  const r = rig({
    texts,
    childScope: true,
    config: {
      tenantRepos: { [slug]: content },
      tenantPolicies: {
        [slug]: [{ repo: content, paths: ['site/**'], ops: ['write', 'replace'] }],
      },
    },
  });
  const main = { kind: 'tenant', slug, persona: 'main', admittedAgent: 'main' };
  await r.runners.dispatchCard({ cardId: '15' }, main, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });
  const preview = {
    title: 'site: tweak the hero',
    reason: 'dev site iteration for the hero line',
    body: 'dev site iteration for the hero line',
    base: 'main',
    branch: previewBranch(slug),
    pullRequest: false,
    task: {
      kind: 'edit',
      ops: [{ op: 'replace', path: 'site/pages/home.mdx', find: 'Welcome', replace: 'Hello' }],
    },
  };
  const child = {
    kind: 'tenant',
    slug,
    persona: 'engineering',
    admittedAgent: 'engineering',
  };
  await assert.rejects(
    r.runners.dispatchCard(preview, child, {
      slug,
      route: 'tenant',
      admittedPersona: 'engineering',
    }),
    (e) => e.status === 403 && /child turn/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0);
  assert.equal(r.kube.jobs.length, 0);
});

test('recursive subagent refusal uses the authenticated session, not X-Axle-Persona', async () => {
  assert.deepEqual(
    trustedChildPersona(
      { kind: 'tenant', persona: 'reviewer', admittedAgent: 'engineering' },
      'engineering',
    ),
    { persona: '', mismatch: true, missing: false },
  );
  assert.deepEqual(
    trustedChildPersona({ kind: 'tenant', persona: '', admittedAgent: 'engineering' }, ''),
    { persona: 'engineering', mismatch: false, missing: false },
  );
  assert.deepEqual(trustedChildPersona({ kind: 'hub-agent', persona: 'engineering' }, ''), {
    persona: 'engineering',
    mismatch: false,
    missing: false,
  });

  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
    16: description({ runner: 'subagent', agent: 'reviewer' }),
  };
  const r = rig({ texts, childScope: true });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);

  const omitted = { kind: 'tenant', slug: 'hub', persona: '', admittedAgent: 'engineering' };
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '16' }, omitted, { admittedPersona: 'engineering' }),
    (e) => e.status === 403 && /child of a child/.test(e.message),
  );

  const forged = {
    kind: 'tenant',
    slug: 'hub',
    persona: 'reviewer',
    admittedAgent: 'engineering',
  };
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '16' }, forged, { admittedPersona: 'engineering' }),
    (e) => e.status === 403 && /failing closed/.test(e.message),
  );
  assert.equal(r.directivePool.directives.length, 1);
});

test('a tenant dispatch with no trusted session stamp fails closed on all three child-scope paths', async () => {
  assert.deepEqual(trustedChildPersona({ kind: 'tenant', persona: 'engineering' }, ''), {
    persona: '',
    mismatch: false,
    missing: true,
  });

  const slug = 'spoke';
  const content = 'example-org/content';
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    16: description({ runner: 'subagent', agent: 'reviewer' }),
    17: description({ runner: 'coding', budget: 8 }),
  };
  const r = rig({
    texts,
    childScope: true,
    config: {
      maxBudgetUsd: 25,
      tenantRepos: { [slug]: content },
      tenantPolicies: {
        [slug]: [{ repo: content, paths: ['site/**', 'docs/**'], ops: ['write', 'replace'] }],
      },
    },
  });
  const main = { kind: 'tenant', slug, persona: 'main', admittedAgent: 'main' };
  await r.runners.dispatchCard({ cardId: '15' }, main, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });

  const unstamped = { kind: 'tenant', slug, persona: 'engineering' };
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '16' }, unstamped, { slug, route: 'tenant' }),
    (e) => e.status === 403 && /trusted session stamp/.test(e.message),
  );
  assert.equal(
    r.directivePool.directives.length,
    1,
    'recursive subagent creates no second directive',
  );

  const preview = {
    title: 'site: tweak the hero',
    reason: 'dev site iteration for the hero line',
    body: 'dev site iteration for the hero line',
    base: 'main',
    branch: previewBranch(slug),
    pullRequest: false,
    task: {
      kind: 'edit',
      ops: [{ op: 'replace', path: 'site/pages/home.mdx', find: 'Welcome', replace: 'Hello' }],
    },
  };
  await assert.rejects(
    r.runners.dispatchCard(preview, unstamped, { slug, route: 'tenant' }),
    (e) => e.status === 403 && /trusted session stamp/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0, 'cardless preview creates no runner');

  await assert.rejects(
    r.runners.dispatchCard({ cardId: '17' }, unstamped, { slug, route: 'tenant' }),
    (e) => e.status === 403 && /trusted session stamp/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0, 'coding job above the child budget is not created');
  assert.equal(r.kube.jobs.length, 0);
});

function childKeys() {
  const mints = [];
  return {
    mints,
    enabled: true,
    async mint(body) {
      mints.push(body);
      return {
        alias: `runner-${String(body.runnerId).slice(0, 8)}`,
        key: 'sk-child',
        budgetUsd: body.budgetUsd,
        expiresAt: '2099-01-01T00:00:00Z',
      };
    },
    async spend() {
      return 0;
    },
    async revoke() {
      return { revoked: true };
    },
  };
}

test('replaying an active subagent card after parent spend returns the existing run', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 8 }),
    16: description({ runner: 'subagent', agent: 'reviewer', budget: 8 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 8,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  const first = await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  assert.equal(first.kind, 'subagent');
  assert.equal(first.parent.remainingUsd, 8);
  assert.equal(r.directivePool.directives.length, 1);

  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  parent.result = { spendUsd: 6 };

  const replay = await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  assert.equal(replay.kind, 'subagent');
  assert.equal(replay.runId, first.runId);
  assert.equal(replay.directiveId, first.directiveId);
  assert.equal(replay.id, first.id);
  assert.equal(r.directivePool.directives.length, 1, 'replay creates no second directive');
  assert.equal(
    r.cards.calls.filter((c) => c.tool === 'planka_create_comment').length,
    1,
    'replay posts no second queued report',
  );

  await assert.rejects(
    r.runners.dispatchCard({ cardId: '16' }, MAIN),
    (e) => e.status === 403 && /remaining 0/.test(e.message),
  );
  assert.equal(r.directivePool.directives.length, 1, 'a different card is still refused');
});

test('same-card replay uses the trusted session stamp', async () => {
  const slug = 'spoke';
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 8 }),
  };
  const keys = childKeys();
  const r = rig({
    texts,
    childScope: true,
    llmKeys: keys,
    config: {
      maxBudgetUsd: 25,
      tenantRepos: { [slug]: REPO },
      tenantPolicies: {
        [slug]: [{ repo: REPO, paths: ['docs/**'], ops: ['write'] }],
      },
    },
  });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug,
    requester: `tenant:${slug}/main`,
    status: 'running',
    card_id: '10',
    budget_usd: 8,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  const main = { kind: 'tenant', slug, persona: 'main', admittedAgent: 'main' };
  const first = await r.runners.dispatchCard({ cardId: '15' }, main, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });
  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  parent.result = { spendUsd: 6 };

  const unstamped = { kind: 'tenant', slug, persona: 'main' };
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '15' }, unstamped, { slug, route: 'tenant' }),
    (e) => e.status === 403 && /trusted session stamp/.test(e.message),
  );

  const replay = await r.runners.dispatchCard({ cardId: '15' }, main, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });
  assert.equal(replay.runId, first.runId);
  assert.equal(r.directivePool.directives.length, 1);
});

test('a child cannot use same-card replay to skip the recursive-subagent refusal', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 8 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 8,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  const first = await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  parent.result = { spendUsd: 6 };

  await assert.rejects(
    r.runners.dispatchCard({ cardId: '15' }, ENGINEERING),
    (e) => e.status === 403 && /child of a child/.test(e.message),
  );
  assert.equal(r.directivePool.directives.length, 1);
  assert.equal(r.directivePool.directives[0].id, first.directiveId);
});

test('a stamped child turn cannot exceed the parent remaining budget', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 8 }),
    17: description({ runner: 'coding', budget: 8 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 8,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  const admitted = await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  assert.equal(admitted.parent.runnerId, 'parent-runner');
  assert.equal(admitted.parent.remainingUsd, 8);

  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  parent.result = { spendUsd: 6 };

  const stamped = { kind: 'tenant', slug: 'hub', persona: '', admittedAgent: 'engineering' };
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '17' }, stamped, { admittedPersona: 'engineering' }),
    (e) => e.status === 403 && /remaining 2/.test(e.message),
  );
  assert.equal(
    r.pool.tables.runners.filter((row) => row.id !== 'parent-runner').length,
    0,
    'no coding row above the live parent remainder',
  );

  const coding = await r.runners.dispatchCard({ cardId: '18' }, stamped, {
    admittedPersona: 'engineering',
  });
  assert.equal(coding.task.kind, 'llm');
  assert.equal(coding.budgetUsd, 2);
});

test('a child coding job is refused after the parent runner is no longer active', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 8 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 8,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  parent.status = 'succeeded';
  parent.result = { spendUsd: 0 };

  await assert.rejects(
    r.runners.dispatchCard({ cardId: '18' }, ENGINEERING),
    (e) => e.status === 403 && /parent runner is missing|no longer active/.test(e.message),
  );
  assert.equal(
    r.pool.tables.runners.filter((row) => row.id !== 'parent-runner').length,
    0,
    'no coding row after the parent authority ended',
  );
});

test('concurrent child coding jobs cannot exceed the parent remaining budget', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
    19: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);

  const results = await Promise.allSettled([
    r.runners.dispatchCard({ cardId: '18' }, ENGINEERING),
    r.runners.dispatchCard({ cardId: '19' }, ENGINEERING),
  ]);
  const admitted = results.filter((row) => row.status === 'fulfilled');
  const refused = results.filter((row) => row.status === 'rejected');
  assert.equal(
    admitted.length,
    1,
    'only one concurrent child coding job fits the parent remainder',
  );
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.status, 403);
  assert.equal(
    r.pool.tables.runners.filter((row) => row.id !== 'parent-runner').length,
    1,
    'the second concurrent job does not create a runner',
  );
});

test('a stamped tenant child counts reserved jobs against the parent remainder', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
    19: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);

  const stamped = { kind: 'tenant', slug: 'hub', persona: '', admittedAgent: 'engineering' };
  const first = await r.runners.dispatchCard({ cardId: '18' }, stamped, {
    admittedPersona: 'engineering',
  });
  assert.equal(first.task.kind, 'llm');
  assert.equal(first.budgetUsd, 2);
  const firstRow = r.pool.tables.runners.find((row) => row.id === first.id);
  assert.equal(firstRow.requester, 'tenant:hub/engineering');

  await assert.rejects(
    r.runners.dispatchCard({ cardId: '19' }, stamped, { admittedPersona: 'engineering' }),
    (e) => e.status === 403 && /remaining 0/.test(e.message),
  );
  assert.equal(
    r.pool.tables.runners.filter((row) => row.id !== 'parent-runner').length,
    1,
    'the second stamped child job does not create a runner',
  );
});

test('a non-coding runner does not consume the child coding budget', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  r.pool.tables.runners.push({
    id: 'edit-runner',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    status: 'running',
    card_id: '11',
    budget_usd: 2,
    task: { kind: 'edit' },
    result: {},
    created_at: new Date('2026-12-02T00:01:00Z'),
    _seq: 1,
  });

  const coding = await r.runners.dispatchCard({ cardId: '18' }, ENGINEERING);
  assert.equal(coding.task.kind, 'llm');
  assert.equal(coding.budgetUsd, 2);
});

test('parent spend during child admission cannot oversubscribe the remainder', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    repo: REPO,
    branch: 'card/10-parent',
    title: 'parent',
    task: { kind: 'llm' },
    pull_request: true,
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);

  let releaseParentRead;
  const parentReadHeld = new Promise((resolve) => {
    releaseParentRead = resolve;
  });
  let sawParentRead = false;
  const original = r.pool.query.bind(r.pool);
  r.pool.query = async (sql, args = []) => {
    const result = await original(sql, args);
    if (
      String(sql).includes('budget_usd AS "budgetUsd", result, status FROM runners') &&
      args[0] === 'parent-runner' &&
      r.runners.childBudgetLocks.has('parent-runner')
    ) {
      sawParentRead = true;
      await parentReadHeld;
    }
    return result;
  };

  const dispatch = r.runners.dispatchCard({ cardId: '18' }, ENGINEERING);
  const started = Date.now();
  while (!sawParentRead) {
    if (Date.now() - started > 2000) throw new Error('child admission did not read the parent');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  let spendSettled = false;
  const spend = r.runners
    .progress('parent-runner', { spendUsd: 2 }, { kind: 'runner', runnerId: 'parent-runner' })
    .then((value) => {
      spendSettled = true;
      return value;
    });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(spendSettled, false, 'parent spend waits for the child admission lock');

  releaseParentRead();
  const coding = await dispatch;
  await spend;
  assert.equal(coding.task.kind, 'llm');
  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  assert.equal(parent.result.spendUsd, 2);
});

test('concurrent subagent admissions cannot exceed the parent remaining budget', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    16: description({ runner: 'subagent', agent: 'reviewer', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });

  const results = await Promise.allSettled([
    r.runners.dispatchCard({ cardId: '15' }, MAIN),
    r.runners.dispatchCard({ cardId: '16' }, MAIN),
  ]);
  const admitted = results.filter((row) => row.status === 'fulfilled');
  const refused = results.filter((row) => row.status === 'rejected');
  assert.equal(admitted.length, 1, 'only one concurrent subagent fits the parent remainder');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.status, 403);
  assert.equal(r.directivePool.directives.length, 1, 'the second seat does not create a directive');
});

function oneConnectionPool() {
  const inner = new MemPool();
  let held = false;
  const waiters = [];
  const acquire = async () => {
    if (held) await new Promise((resolve) => waiters.push(resolve));
    held = true;
  };
  const release = () => {
    held = false;
    const next = waiters.shift();
    if (next) next();
  };
  return {
    tables: inner.tables,
    async query(sql, args) {
      await acquire();
      try {
        return await inner.query(sql, args);
      } finally {
        release();
      }
    },
    async connect() {
      await acquire();
      return {
        query: (sql, args) => {
          if (/pg_advisory_(lock|unlock)/.test(String(sql))) return Promise.resolve({ rows: [] });
          return inner.query(sql, args);
        },
        release,
      };
    },
  };
}

test('child coding admission finishes when the pool has one connection', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  const pool = oneConnectionPool();
  r.runners.pool = pool;
  pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  const coding = await Promise.race([
    (async () => {
      await r.runners.dispatchCard({ cardId: '15' }, MAIN);
      return r.runners.dispatchCard({ cardId: '18' }, ENGINEERING);
    })(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('child coding admission waited on the pool')), 1000),
    ),
  ]);
  assert.equal(coding.task.kind, 'llm');
});

test('repeated child budget admissions leave no retained lock entries', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'running',
    card_id: '10',
    budget_usd: 8,
    result: { spendUsd: 0 },
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  const coding = await r.runners.dispatchCard({ cardId: '18' }, ENGINEERING);
  assert.equal(coding.task.kind, 'llm');
  assert.equal(r.runners.childBudgetLocks.size, 0);
});

test('parent claim waits for the child admission lock', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const keys = childKeys();
  const r = rig({ texts, childScope: true, llmKeys: keys, config: { maxBudgetUsd: 25 } });
  r.pool.tables.runners.push({
    id: 'parent-runner',
    slug: 'hub',
    requester: 'hub-agent:main',
    status: 'queued',
    card_id: '10',
    budget_usd: 2,
    result: { spendUsd: 0 },
    repo: REPO,
    branch: 'card/10-parent',
    title: 'parent',
    task: { kind: 'llm' },
    pull_request: true,
    created_at: new Date('2026-12-02T00:00:00Z'),
    _seq: 0,
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);

  let releaseParentRead;
  const parentReadHeld = new Promise((resolve) => {
    releaseParentRead = resolve;
  });
  let sawParentRead = false;
  const original = r.pool.query.bind(r.pool);
  r.pool.query = async (sql, args = []) => {
    const result = await original(sql, args);
    if (
      String(sql).includes('budget_usd AS "budgetUsd", result, status FROM runners') &&
      args[0] === 'parent-runner' &&
      r.runners.childBudgetLocks.has('parent-runner')
    ) {
      sawParentRead = true;
      await parentReadHeld;
    }
    return result;
  };

  const dispatch = r.runners.dispatchCard({ cardId: '18' }, ENGINEERING);
  const started = Date.now();
  while (!sawParentRead) {
    if (Date.now() - started > 2000) throw new Error('child admission did not read the parent');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  let claimSettled = false;
  const claim = r.runners
    .claim('parent-runner', { kind: 'runner', runnerId: 'parent-runner' })
    .then((value) => {
      claimSettled = true;
      return value;
    })
    .catch((err) => {
      claimSettled = true;
      throw err;
    });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(claimSettled, false, 'parent claim waits for the child admission lock');

  releaseParentRead();
  const coding = await dispatch;
  await claim;
  assert.equal(coding.task.kind, 'llm');
  const parent = r.pool.tables.runners.find((row) => row.id === 'parent-runner');
  assert.equal(parent.status, 'running');
});

test('a child coding job cannot exceed the child or parent budget cap', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    17: description({ runner: 'coding', budget: 8 }),
    18: description({ runner: 'coding', budget: 2 }),
  };
  const r = rig({ texts, childScope: true, config: { maxBudgetUsd: 25 } });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  await assert.rejects(
    r.runners.dispatchCard({ cardId: '17' }, ENGINEERING),
    (e) => e.status === 403 && /above the child's remaining 2/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0);
  const coding = await r.runners.dispatchCard({ cardId: '18' }, ENGINEERING);
  assert.equal(coding.task.kind, 'llm');
  assert.equal(coding.budgetUsd, 2);
  assert.equal(r.pool.tables.runners.length, 1);
});

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function governedCodingInput({ cardId = '17', budgetUsd = 2 } = {}) {
  return {
    repo: REPO,
    title: 'Write the note',
    body: 'Write the release note for the card.\nSource: example-org/fleet:docs/status/note.md',
    reason: `dispatched from card ${cardId}`,
    cardId,
    budgetUsd,
    timeoutSeconds: 900,
    task: {
      kind: 'llm',
      brief: 'Write the release note for the card.\nSource: example-org/fleet:docs/status/note.md',
    },
  };
}

test('a child cannot use runners.create for a non-governed edit, preview, or pull repair', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    17: description({ runner: 'coding', budget: 2 }),
  };
  const r = rig({ texts, childScope: true });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);

  await assert.rejects(
    r.runners.create(
      {
        repo: REPO,
        title: 'edit the note',
        body: 'edit',
        reason: 'direct edit',
        task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/note.md', content: 'x\n' }] },
      },
      ENGINEERING,
    ),
    (e) => e.status === 403 && /child turn/.test(e.message),
  );
  await assert.rejects(
    r.runners.create(
      {
        repo: REPO,
        title: 'preview',
        body: 'preview',
        reason: 'preview',
        pullRequest: false,
        branch: previewBranch('hub'),
        task: {
          kind: 'edit',
          ops: [{ op: 'replace', path: 'site/pages/home.mdx', find: 'A', replace: 'B' }],
        },
      },
      ENGINEERING,
    ),
    (e) => e.status === 403 && /child turn/.test(e.message),
  );
  await assert.rejects(
    r.runners.create(
      {
        ...governedCodingInput(),
        pull: 12,
        cardId: null,
      },
      ENGINEERING,
    ),
    (e) => e.status === 403 && /child turn/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0);
  assert.equal(r.kube.jobs.length, 0);

  await assert.rejects(
    r.runners.create(governedCodingInput(), ENGINEERING),
    (e) => e.status === 403 && /child turn/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0);

  const coding = await r.runners.dispatchCard({ cardId: '17' }, ENGINEERING);
  assert.equal(coding.task.kind, 'llm');
  assert.equal(r.pool.tables.runners.length, 1);
});

test('a tenant create with no trusted session stamp fails closed', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
  };
  const r = rig({ texts, childScope: true });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  const unstamped = { kind: 'tenant', slug: 'hub', persona: 'engineering' };
  await assert.rejects(
    r.runners.create(
      {
        repo: REPO,
        title: 'edit the note',
        body: 'edit',
        reason: 'direct edit',
        task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/note.md', content: 'x\n' }] },
      },
      unstamped,
      { slug: 'hub' },
    ),
    (e) => e.status === 403 && /trusted session stamp/.test(e.message),
  );
  assert.equal(r.pool.tables.runners.length, 0);
});

test('an internal create keeps a trusted capability and does not need a tenant stamp', async () => {
  const r = rig({ texts: {}, childScope: true });
  const created = await r.runners.create(
    {
      repo: REPO,
      title: 'seed',
      body: 'seed',
      reason: 'internal',
      task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/note.md', content: 'x\n' }] },
    },
    { kind: 'control-api', slug: null, requester: 'control-api:request:1' },
    { slug: 'hub', internalCreate: true },
  );
  assert.equal(created.task.kind, 'edit');
});

test('route and tool dispatch refuse a child non-governed runner create', async () => {
  const slug = 'spoke';
  const content = 'example-org/content';
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering', budget: 2 }),
    16: description({ runner: 'subagent', agent: 'reviewer', budget: 2 }),
    17: description({ runner: 'coding', budget: 2 }),
  };
  const r = rig({
    texts,
    childScope: true,
    config: {
      tenantRepos: { [slug]: content, hub: REPO },
      tenantPolicies: {
        [slug]: [{ repo: content, paths: ['site/**', 'docs/**'], ops: ['write', 'replace'] }],
      },
    },
  });
  await r.runners.dispatchCard({ cardId: '15' }, MAIN);
  const main = { kind: 'tenant', slug, persona: 'main', admittedAgent: 'main' };
  await r.runners.dispatchCard({ cardId: '15' }, main, {
    slug,
    route: 'tenant',
    admittedPersona: 'main',
  });

  const engineeringToken = mintHubAgentToken('engineering');
  const tenantToken = `axt_${randomBytes(24).toString('base64url')}`;
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (hash) => {
      if (hash === engineeringToken.hash) {
        return {
          id: 'agent-engineering',
          slug: 'hub',
          kind: 'hub-agent',
          persona: 'engineering',
          role: 'engineering',
          scopes: ['runners:create'],
        };
      }
      if (hash === sha256Hex(tenantToken)) {
        return { id: 'tenant-spoke', slug, kind: 'tenant', scopes: ['runners:create'] };
      }
      return null;
    },
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: { mustExist: async (name) => ({ slug: name }) },
        directives: r.directives,
        telemetry: {},
        requests: {},
        tokens: {},
        audit: r.audit,
        breakglass: {},
        runners: r.runners,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const preview = {
      title: 'site: tweak the hero',
      reason: 'dev site iteration for the hero line',
      body: 'dev site iteration for the hero line',
      base: 'main',
      branch: previewBranch(slug),
      pullRequest: false,
      task: {
        kind: 'edit',
        ops: [{ op: 'replace', path: 'site/pages/home.mdx', find: 'Welcome', replace: 'Hello' }],
      },
    };
    const tenantPreview = await fetch(`${base}/api/tenants/${slug}/runners`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${tenantToken}`,
        'content-type': 'application/json',
        'x-axle-agent': 'engineering',
      },
      body: JSON.stringify(preview),
    });
    assert.equal(tenantPreview.status, 403);
    assert.match((await tenantPreview.json()).error, /child turn/);

    const recursive = await fetch(`${base}/api/runners`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${engineeringToken.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cardId: '16' }),
    });
    assert.equal(recursive.status, 403);
    assert.match((await recursive.json()).error, /child of a child/);

    const coding = await fetch(`${base}/api/runners`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${engineeringToken.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ cardId: '17' }),
    });
    assert.equal(coding.status, 201);
    assert.equal((await coding.json()).task.kind, 'llm');

    await assert.rejects(
      r.runners.dispatchCard({ cardId: '16' }, ENGINEERING, { route: 'hub' }),
      (e) => e.status === 403 && /child of a child/.test(e.message),
    );
  } finally {
    server.close();
  }
});

test('duplicate subagent migration cancels a running directive before failing it', async () => {
  const rows = [
    {
      id: 'old',
      slug: 'hub',
      status: 'running',
      params: { agent: 'engineering', cardId: '15' },
      result: null,
      created_at: '2026-12-01T00:00:00Z',
    },
    {
      id: 'new',
      slug: 'hub',
      status: 'running',
      params: { agent: 'engineering', cardId: '16' },
      result: null,
      created_at: '2026-12-02T00:00:00Z',
    },
  ];
  const execution = { active: true, cancelled: false };
  const pool = {
    async query(sql, args = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith(`SELECT to_regclass('public.directives')`))
        return { rows: [{ name: 'directives' }] };
      if (s.startsWith('SELECT id, slug, status, params, result, created_at'))
        return { rows: rows.map((row) => ({ ...row, params: { ...row.params } })) };
      if (s.startsWith('UPDATE directives')) {
        const row = rows.find((item) => item.id === args[0]);
        assert.ok(row);
        if (s.includes("status = 'failed'")) {
          assert.equal(execution.cancelled, true, 'cancel happens before the row is failed');
          assert.equal(row.status, 'running');
          row.status = 'failed';
          row.result = { ...(row.result || {}), ...JSON.parse(args[1]) };
        } else {
          row.result = { ...(row.result || {}), ...JSON.parse(args[1]) };
          row.params = { ...row.params, cancelRequested: true };
        }
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`unexpected query: ${s}`);
    },
  };
  await deactivateDuplicateActiveSubagents(pool, {
    cancelExecution: async (row) => {
      assert.equal(row.id, 'old');
      assert.equal(row.status, 'running');
      assert.equal(execution.active, true);
      execution.cancelled = true;
      execution.active = false;
    },
  });
  assert.equal(execution.cancelled, true);
  assert.equal(execution.active, false);
  assert.equal(rows.find((row) => row.id === 'old').status, 'failed');
  assert.equal(rows.find((row) => row.id === 'old').result.cancelled, true);
  assert.equal(rows.find((row) => row.id === 'new').status, 'running');
});

test('migrate cancels an actually active duplicate subagent before deactivating it', {
  skip: process.env.ADMISSION_TEST_DATABASE_URL
    ? false
    : 'set ADMISSION_TEST_DATABASE_URL to a throwaway Postgres to run this',
}, async () => {
  const url = process.env.ADMISSION_TEST_DATABASE_URL;
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const slug = `mg${Date.now().toString(36)}`;
  const executions = new Map();
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS tenants (
         slug text PRIMARY KEY,
         profile text NOT NULL DEFAULT 'standard',
         display_name text NOT NULL DEFAULT '',
         pack_name text NOT NULL DEFAULT '',
         pack_version text NOT NULL DEFAULT '',
         status text NOT NULL DEFAULT 'active',
         policy_set text NOT NULL DEFAULT 'default',
         budgets jsonb NOT NULL DEFAULT '{}'::jsonb,
         source text NOT NULL DEFAULT 'roster',
         updated_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    await pool.query(
      `CREATE TABLE IF NOT EXISTS directives (
         id text PRIMARY KEY,
         slug text NOT NULL REFERENCES tenants(slug) ON DELETE CASCADE,
         type text NOT NULL,
         reason text NOT NULL,
         ticket text NOT NULL DEFAULT '',
         params jsonb NOT NULL DEFAULT '{}'::jsonb,
         requester text NOT NULL,
         status text NOT NULL,
         result jsonb,
         created_at timestamptz NOT NULL DEFAULT now(),
         dispatched_at timestamptz,
         completed_at timestamptz
       )`,
    );
    await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, [slug]);
    await pool.query(
      `INSERT INTO directives (id, slug, type, reason, params, requester, status, created_at)
       VALUES
         ($1, $3, 'run-subagent', 'old', $4::jsonb, 'hub-agent:main', 'running', '2026-12-01T00:00:00Z'),
         ($2, $3, 'run-subagent', 'new', $5::jsonb, 'hub-agent:main', 'running', '2026-12-02T00:00:00Z')`,
      [
        `${slug}-old`,
        `${slug}-new`,
        slug,
        JSON.stringify({ agent: 'engineering', cardId: '15', runId: 'old-run' }),
        JSON.stringify({ agent: 'engineering', cardId: '16', runId: 'new-run' }),
      ],
    );
    executions.set(`${slug}-old`, { active: true, cancelled: false });
    executions.set(`${slug}-new`, { active: true, cancelled: false });

    await migrate(pool, {
      cancelExecution: async (row) => {
        const live = executions.get(row.id);
        assert.equal(row.status, 'running', 'cancel runs while the directive is still active');
        assert.equal(live?.active, true, 'the gateway execution is still active at cancel');
        live.cancelled = true;
        live.active = false;
      },
    });

    const rows = await pool.query(
      `SELECT id, status, result FROM directives WHERE slug = $1 ORDER BY id`,
      [slug],
    );
    const old = rows.rows.find((row) => row.id === `${slug}-old`);
    const newer = rows.rows.find((row) => row.id === `${slug}-new`);
    assert.equal(executions.get(`${slug}-old`).cancelled, true);
    assert.equal(executions.get(`${slug}-old`).active, false);
    assert.equal(old.status, 'failed');
    assert.equal(old.result?.cancelled, true);
    assert.equal(newer.status, 'running');
    assert.equal(executions.get(`${slug}-new`).active, true);
    const idx = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE indexname = 'directives_active_subagent_seat_idx'`,
    );
    assert.equal(idx.rows.length, 1);
  } finally {
    await pool.query(`DELETE FROM directives WHERE slug = $1`, [slug]).catch(() => {});
    await pool.query(`DELETE FROM tenants WHERE slug = $1`, [slug]).catch(() => {});
    await pool.end();
  }
});

test('coding-job lookup of a subagent id names the subagent instead of unknown runner', async () => {
  const texts = {
    15: description({ runner: 'subagent', agent: 'engineering' }),
  };
  const r = rig({ texts, childScope: false });
  const started = await r.runners.dispatchCard({ card: CARD }, MAIN);
  await assert.rejects(
    r.runners.mustGet(started.id),
    (e) => e.status === 404 && /subagent/.test(e.message) && !/^unknown runner$/.test(e.message),
  );
  await assert.rejects(
    r.runners.mustGet(started.runId),
    (e) => e.status === 404 && /unknown runner/.test(e.message),
  );
});
