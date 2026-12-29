// Spoke build lane run ledger, daily seat spend, and site build ledger tests
// (units L217, L220, L401; PRD F12, Q15, N4).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { parseCardBrief, runnerBodyFromCard } from '../src/card-dispatch.js';
import { codingTurnUsage } from '../src/coding-turn.js';
import { HttpError } from '../src/http.js';
import { Reviews } from '../src/reviews.js';
import {
  inferLaneTarget,
  readDailySeatSpend,
  resolveBuildId,
  summarizeBuilds,
  summarizeDailySeatSpend,
  USAGE_SCOPE_RUNNER_ONLY,
  USAGE_SCOPE_SEAT_DAILY,
  validateLaneInput,
  validateUsageInput,
} from '../src/run-ledger.js';
import { assembleRunRecord } from '../src/runner-audit.js';
import {
  parseTenantPolicies,
  previewBranch,
  Runners,
  validateRunnerResultInput,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakeObjects, MemPool } from './fakes.js';

const HUB_TOKEN = 'H'.repeat(48);
const TENANT_REPO = 'example-org/canary-content';
const OTHER_REPO = 'example-org/other-content';
const TENANT_POLICIES = parseTenantPolicies({
  canary: [{ repo: TENANT_REPO, paths: ['dashboards/**', 'site/**', 'wiki/**'], ops: ['write'] }],
  other: [{ repo: OTHER_REPO, paths: ['dashboards/**', 'site/**'], ops: ['write'] }],
});
const IMAGE = `registry.example/axle/runner@sha256:${'d'.repeat(64)}`;
const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: { spec: { containers: [{ name: 'runner', image: IMAGE }] } },
  },
};
const HEAD_SHA = '11223344556677889900aabbccddeeff00112233';
const SECOND_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const TENANT_CALLER = { kind: 'tenant', slug: 'canary', persona: 'builder' };

function makeLlmKeys(spendValue = null) {
  return {
    enabled: true,
    async mint({ runnerId }) {
      return {
        key: 'sk-test-runner-key',
        alias: `runner-${runnerId.slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
    async spend() {
      return spendValue;
    },
    async revoke() {
      return { revoked: true };
    },
  };
}

function makeRig({
  spendValue = null,
  softwareFactory = { enabled: true, evidenceLog: true },
  auditRecord = true,
  spend = null,
  spendAggregate = null,
  nowMs = Date.parse('2026-10-05T12:00:00Z'),
} = {}) {
  let clock = nowMs;
  const now = () => clock;
  const advance = (ms) => {
    clock += ms;
    pool.now = clock;
  };
  const pool = new MemPool();
  pool.now = clock;
  const audit = new FakeAudit();
  audit.objects = new FakeObjects();
  const kube = new FakeKube();
  const github = new FakeGitHubApp({
    slug: 'axle-fleet',
    files: ['dashboards/open-work.json'],
    prAuthor: 'axle-fleet[bot]',
  });
  github.pulls = { [`${TENANT_REPO}#101`]: { headSha: HEAD_SHA } };
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      auto: false,
      tenantPaths: ['dashboards/**', 'site/**', 'wiki/**'],
      softwareFactory,
    },
  });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    reviews,
    llmKeys: makeLlmKeys(spendValue),
    jobTemplate: TEMPLATE,
    now,
    spend,
    spendAggregate,
    config: {
      namespace: 'runners',
      allowedRepos: ['example-org/axle'],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantRepos: { canary: TENANT_REPO, other: OTHER_REPO },
      tenantPolicies: TENANT_POLICIES,
      auditRecord,
      llm: { enabled: true, model: 'coder' },
      softwareFactory,
    },
  });
  return { pool, audit, kube, github, reviews, runners, advance, now };
}

test('schema.sql adds additive nullable lane ledger columns and build_id index on runners with no new tables (N4)', () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  for (const col of [
    'build_id',
    'parent_run_id',
    'review_id',
    'target',
    'track',
    'coder_runs',
    'change_rounds',
    'elapsed_ms',
    'outcome',
  ]) {
    assert.match(
      sql,
      new RegExp(`ALTER TABLE runners ADD COLUMN IF NOT EXISTS ${col}\\s+`),
      `missing additive column ${col}`,
    );
  }
  assert.match(
    sql,
    /CREATE INDEX IF NOT EXISTS runners_build_id_idx ON runners \(slug, build_id\) WHERE build_id IS NOT NULL/,
  );
});

test('validateLaneInput, validateUsageInput, inferLaneTarget, and resolveBuildId reject secrets/malformed values', () => {
  assert.deepEqual(validateLaneInput({}), {});
  assert.deepEqual(
    validateLaneInput({
      target: 'Dashboard',
      track: 'Quick',
      build_id: 'build-42',
      parent_run_id: 'run-parent-1',
      review_id: 'rev-1',
      coder_runs: 2,
      change_rounds: 1,
      elapsed_ms: 45000,
      outcome: 'accepted',
    }),
    {
      target: 'dashboard',
      track: 'quick',
      buildId: 'build-42',
      parentRunId: 'run-parent-1',
      reviewId: 'rev-1',
      coderRuns: 2,
      changeRounds: 1,
      elapsedMs: 45000,
      outcome: 'accepted',
    },
  );

  // Rejects bad track, negative numbers, and secret-shaped ids.
  assert.throws(
    () => validateLaneInput({ track: 'express' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateLaneInput({ target: 'BAD TARGET!' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateLaneInput({ buildId: `ghp_${'a'.repeat(30)}` }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateLaneInput({ parentRunId: 'sk-secret-key' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateLaneInput({ elapsedMs: -5 }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateLaneInput({ changeRounds: -1 }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateUsageInput('bad'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateUsageInput({}),
    (e) => e.status === 400,
  );

  const u = validateUsageInput({
    requests: 4,
    tokens: { input: 1200, cacheRead: 800, cacheWrite: 300, output: 450 },
  });
  assert.equal(u.requests, 4);
  assert.equal(u.promptTokens, 1200);
  assert.equal(u.cacheReadTokens, 800);
  assert.equal(u.cacheWriteTokens, 300);
  assert.equal(u.completionTokens, 450);

  assert.equal(inferLaneTarget({ pullRequest: false }), 'site');
  assert.equal(inferLaneTarget({ branch: 'site-preview/canary' }), 'site');
  assert.equal(inferLaneTarget({ owns: ['site/pages/about.mdx'] }), 'site');
  assert.equal(inferLaneTarget({ owns: ['dashboards/sales.json'] }), 'dashboard');
  assert.equal(inferLaneTarget({ owns: ['wiki/intro.md'] }), 'wiki');
  assert.equal(inferLaneTarget({ owns: ['kiosk/app/index.html'] }), 'app-bundle');
  assert.equal(inferLaneTarget({ owns: ['docs/readme.md'] }), null);

  assert.equal(resolveBuildId({ buildId: 'b-1', cardId: '99' }), 'b-1');
  assert.equal(resolveBuildId({ parentBuildId: 'b-parent', cardId: '99' }), 'b-parent');
  assert.equal(resolveBuildId({ cardId: '99' }), 'card:99');
  assert.equal(resolveBuildId({ target: 'site', runnerId: 'r-site-1' }), 'site:r-site-1');
});

test('codingTurnUsage and assembleRunRecord preserve cache read/write tokens when present without altering empty shape', () => {
  const withCache = codingTurnUsage({
    usage: {
      prompt_tokens: 500,
      completion_tokens: 120,
      total_tokens: 620,
      cache_read_input_tokens: 4000,
      cache_creation_input_tokens: 900,
    },
  });
  assert.deepEqual(withCache, {
    prompt_tokens: 500,
    completion_tokens: 120,
    total_tokens: 620,
    cache_read_input_tokens: 4000,
    cache_creation_input_tokens: 900,
  });

  const runId = '00000000-0000-4000-8000-00000000c001';
  const folded = assembleRunRecord({ runId, runnerId: 'r-1', checkpointShas: [] }, [
    { event: 'runner.coding-turn', data: { runId, usage: withCache } },
    {
      event: 'runner.coding-turn',
      data: {
        runId,
        usage: {
          prompt_tokens: 300,
          completion_tokens: 80,
          total_tokens: 380,
          prompt_tokens_details: { cached_tokens: 1500 },
          cache_write_input_tokens: 100,
        },
      },
    },
  ]);
  assert.deepEqual(folded.usage, {
    requests: 2,
    failed: 0,
    promptTokens: 800,
    completionTokens: 200,
    totalTokens: 1000,
    cacheReadTokens: 5500,
    cacheWriteTokens: 1000,
    cost: 'unknown',
  });
});

test('card-dispatch parses optional target, track, build_id, and parent_run_id from ## SCOPE', () => {
  const description = [
    '## BRIEF',
    'Build an open-work dashboard by owner for the weekly review.',
    '',
    '## BUILD',
    'target: dashboard',
    'track: quick',
    'audience: signed-in tenant users',
    'datasets: work_items',
    'data_class: internal',
    'requester: requester@example.com',
    '',
    '## SCOPE',
    `repo: ${TENANT_REPO}`,
    'target: dashboard',
    'track: quick',
    'build_id: bld-2026-10-05-01',
    'owns:',
    '- dashboards/open-work.json',
    '',
    '## VERIFY',
    '- A1 shows open cards by owner',
    '',
    '## BUDGET',
    'budget_usd: 5',
  ].join('\n');

  const spec = parseCardBrief(description, { cardId: '9001' });
  assert.equal(spec.target, 'dashboard');
  assert.equal(spec.track, 'quick');
  assert.equal(spec.buildId, 'bld-2026-10-05-01');

  const body = runnerBodyFromCard(spec, {
    card: 'https://boards.example.test/cards/9001',
    cardId: '9001',
  });
  assert.equal(body.target, 'dashboard');
  assert.equal(body.track, 'quick');
  assert.equal(body.buildId, 'bld-2026-10-05-01');
});

test('L217: lane fields persisted, child runs and review tied by buildId, change rounds counted, unknown spend stays null (never 0)', async () => {
  const { audit, reviews, runners, advance } = makeRig({ spendValue: 0 });
  runners.reviews = null;

  // 1. First coder run for a dashboard build on Quick track (subscription path: spendValue = 0 -> unknown).
  const firstInput = validateTenantRunnerInput(
    {
      title: 'dashboard: open work by owner',
      body: 'Quick dashboard build.',
      reason: 'card 501',
      card: 'https://boards.example.test/cards/501',
      target: 'dashboard',
      track: 'quick',
      build_id: 'build-dash-501',
      owns: ['dashboards/open-work.json'],
      task: {
        kind: 'llm',
        brief: 'Create dashboards/open-work.json showing open cards by owner.',
        verify: ['A1 shows open cards'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const run1 = await runners.create(firstInput, TENANT_CALLER, { slug: 'canary' });
  assert.equal(run1.buildId, 'build-dash-501');
  assert.equal(run1.target, 'dashboard');
  assert.equal(run1.track, 'quick');
  assert.equal(run1.coderRuns, 1);
  assert.equal(run1.changeRounds, 0);
  assert.equal(run1.outcome, 'queued');

  const p1 = { kind: 'runner', runnerId: run1.id, slug: 'canary' };
  await runners.claim(run1.id, p1);
  // Coding turns with cache read/write tokens on subscription path.
  await audit.append({
    slug: 'canary',
    event: 'runner.coding-turn',
    actor: 'runner',
    subject: run1.id,
    data: {
      runId: run1.task.runId,
      usage: {
        prompt_tokens: 1500,
        completion_tokens: 400,
        total_tokens: 1900,
        cache_read_input_tokens: 6000,
        cache_creation_input_tokens: 1200,
      },
    },
  });
  advance(45_000);
  await runners.complete(
    run1.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/101`,
        number: 101,
        branch: run1.branch,
        sha: HEAD_SHA,
      },
      spend_usd: 0,
    }),
    p1,
  );

  // 2. Request review 1 (ties review_id onto run1) and request changes (change round 1).
  const rev1 = await reviews.requestForRunner(await runners.get(run1.id));
  const rev1Id = rev1.id;
  await reviews.decide(
    rev1Id,
    { event: 'request_changes', body: 'Fix empty-state label', model: 'anthropic/claude' },
    { kind: 'tenant', slug: 'canary', persona: 'reviewer' },
  );
  const run1AfterRev = await runners.get(run1.id);
  assert.equal(run1AfterRev.reviewId, rev1Id);
  assert.equal(run1AfterRev.changeRounds, 1);
  assert.equal(run1AfterRev.elapsedMs, 45_000);
  assert.equal(run1AfterRev.outcome, 'succeeded');

  // 3. Child/fix coder run tied via parentRunId -> inherits buildId, target, track automatically!
  const childInput = validateTenantRunnerInput(
    {
      title: 'dashboard: fix empty-state label',
      body: 'Follow-up fix round.',
      reason: 'card 501 round 2',
      card: 'https://boards.example.test/cards/501',
      parent_run_id: run1.id,
      owns: ['dashboards/open-work.json'],
      task: {
        kind: 'llm',
        brief: 'Add empty-state label to dashboards/open-work.json.',
        verify: ['A1 shows empty state'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  childInput.cardHash = 'fix-round-1';
  const run2 = await runners.create(childInput, TENANT_CALLER, { slug: 'canary' });
  assert.equal(run2.buildId, 'build-dash-501', 'child inherits parent buildId');
  assert.equal(run2.parentRunId, run1.id);
  assert.equal(run2.target, 'dashboard', 'child inherits parent target');
  assert.equal(run2.track, 'quick', 'child inherits parent track');

  const p2 = { kind: 'runner', runnerId: run2.id, slug: 'canary' };
  await runners.claim(run2.id, p2);
  await audit.append({
    slug: 'canary',
    event: 'runner.coding-turn',
    actor: 'runner',
    subject: run2.id,
    data: {
      runId: run2.task.runId,
      usage: {
        prompt_tokens: 900,
        completion_tokens: 250,
        total_tokens: 1150,
        cache_read_input_tokens: 3000,
        cache_creation_input_tokens: 200,
      },
    },
  });
  advance(30_000);
  await runners.complete(
    run2.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/101`,
        number: 101,
        branch: run2.branch,
        sha: SECOND_SHA,
      },
      spend_usd: 0,
    }),
    p2,
  );
  const rev2 = await reviews.requestForRunner(await runners.get(run2.id));
  const rev2Id = rev2.id;
  assert.ok(rev2Id && rev2Id !== rev1Id, 'second run tied to its own review');

  // 4. Verify cost per build folds both runs and both reviews under build-dash-501.
  const report = await runners.metrics({
    slug: 'canary',
    from: '2026-10-05T00:00:00Z',
    to: '2026-10-05T23:59:59Z',
  });
  assert.equal(report.builds.usageScope, USAGE_SCOPE_RUNNER_ONLY);
  assert.equal(report.builds.totalBuilds, 1);
  const b = report.builds.builds[0];
  assert.equal(b.buildId, 'build-dash-501');
  assert.equal(b.cardId, '501');
  assert.equal(b.target, 'dashboard');
  assert.equal(b.track, 'quick');
  assert.deepEqual(b.runIds, [run1.id, run2.id]);
  assert.deepEqual(b.childRunIds, [run2.id]);
  assert.deepEqual(b.reviewIds.sort(), [rev1Id, rev2Id].sort());
  assert.equal(b.reviewId, rev2Id);
  assert.equal(b.runs, 2);
  assert.equal(b.coderRuns, 2);
  assert.equal(b.changeRounds, 1);
  assert.equal(b.elapsedMs, 75_000);
  assert.equal(b.outcome, 'succeeded');
  assert.deepEqual(b.tokens, {
    input: 2400,
    cacheRead: 9000,
    cacheWrite: 1400,
    output: 650,
  });
  assert.equal(b.requests, 2);
  assert.equal(b.spendUsd, null, 'subscription path spend MUST be null, NEVER 0');
  assert.notEqual(b.spendUsd, 0);
  assert.equal(b.usageScope, 'runner_only');
  assert.equal(report.builds.byTarget.dashboard.builds, 1);
  assert.equal(report.builds.byTarget.dashboard.spendUsd, null);
  assert.equal(report.builds.byTrack.quick.builds, 1);

  // 5. Enriched ?run= audit record also exposes lane fields.
  const rec1 = await runners.auditRecord({ runId: run1.task.runId, slug: 'canary' });
  assert.equal(rec1.buildId, 'build-dash-501');
  assert.equal(rec1.target, 'dashboard');
  assert.equal(rec1.track, 'quick');
  assert.equal(rec1.reviewId, rev1Id);
  assert.equal(rec1.changeRounds, 1);
  assert.equal(rec1.elapsedMs, 45_000);
  assert.equal(rec1.costUsd, 'unknown');
});

test('L217 edge cases: metered builds sum USD, mixed metered+subscription keeps spendUsd null, cyclic parentRunId terminates safely', () => {
  const rows = [
    // Metered 2-run build on Full track.
    {
      id: 'r-m1',
      slug: 'canary',
      cardId: '701',
      buildId: 'build-metered',
      target: 'dashboard',
      track: 'full',
      task: { kind: 'llm' },
      status: 'succeeded',
      createdAt: '2026-10-05T10:00:00Z',
      completedAt: '2026-10-05T10:01:00Z',
      result: {
        keySpendUsd: 0.45,
        usage: {
          requests: 3,
          promptTokens: 2000,
          cacheReadTokens: 1000,
          cacheWriteTokens: 200,
          completionTokens: 500,
        },
      },
    },
    {
      id: 'r-m2',
      slug: 'canary',
      cardId: '701',
      parentRunId: 'r-m1',
      task: { kind: 'llm' },
      status: 'succeeded',
      createdAt: '2026-10-05T10:02:00Z',
      completedAt: '2026-10-05T10:02:30Z',
      result: {
        keySpendUsd: 0.3,
        usage: {
          requests: 2,
          promptTokens: 1000,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          completionTokens: 250,
        },
      },
    },
    // Mixed build: one metered run ($0.50) + one subscription run (unknown).
    {
      id: 'r-mix1',
      slug: 'canary',
      buildId: 'build-mixed',
      target: 'automation',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'failed',
      createdAt: '2026-10-05T11:00:00Z',
      completedAt: '2026-10-05T11:00:20Z',
      result: {
        keySpendUsd: 0.5,
        usage: { requests: 1, promptTokens: 500, completionTokens: 100 },
      },
    },
    {
      id: 'r-mix2',
      slug: 'canary',
      buildId: 'build-mixed',
      parentRunId: 'r-mix1',
      task: { kind: 'llm' },
      status: 'succeeded',
      createdAt: '2026-10-05T11:01:00Z',
      completedAt: '2026-10-05T11:01:10Z',
      result: { spendUsd: 0, usage: { requests: 1, promptTokens: 400, completionTokens: 90 } },
    },
    // Cyclic parentRunId pair must not infinite-loop.
    {
      id: 'r-cyc1',
      slug: 'canary',
      parentRunId: 'r-cyc2',
      target: 'wiki',
      task: { kind: 'llm' },
      status: 'succeeded',
      createdAt: '2026-10-05T12:00:00Z',
    },
    {
      id: 'r-cyc2',
      slug: 'canary',
      parentRunId: 'r-cyc1',
      target: 'wiki',
      task: { kind: 'llm' },
      status: 'succeeded',
      createdAt: '2026-10-05T12:00:01Z',
    },
  ];

  const out = summarizeBuilds(rows);
  const metered = out.builds.find((b) => b.buildId === 'build-metered');
  assert.equal(metered.spendUsd, 0.75);
  assert.equal(metered.coderRuns, 2);
  assert.equal(metered.elapsedMs, 90_000);
  assert.deepEqual(metered.tokens, { input: 3000, cacheRead: 1500, cacheWrite: 200, output: 750 });
  assert.equal(metered.requests, 5);
  assert.equal(out.byTrack.full.spendUsd, 0.75);

  const mixed = out.builds.find((b) => b.buildId === 'build-mixed');
  assert.equal(mixed.spendUsd, null, 'mixed metered + unknown build must keep spendUsd null');
  assert.equal(mixed.meteredSpendUsd, 0.5);
  assert.equal(mixed.requests, 2);
  assert.equal(out.byTrack.quick.spendUsd, null);
  assert.equal(out.byTrack.quick.meteredSpendUsd, 0.5);

  // Cyclic rows completed without hanging.
  assert.ok(out.builds.some((b) => b.runIds.includes('r-cyc1')));
});

test('L401: site preview pushes and site PR builds land in the run ledger with target="site", elapsedMs, tokens/requests/spend (null when unknown), and outcome', async () => {
  const { runners, advance } = makeRig({ spendValue: 0 });

  // 1. Cardless site preview push (edit task, pullRequest: false) -> target='site', unknown usage/spend stays null.
  const previewBody = {
    title: 'site: update hero banner',
    body: 'Direct site preview push.',
    reason: 'site preview update',
    pullRequest: false,
    branch: previewBranch('canary'),
    task: {
      kind: 'edit',
      ops: [{ op: 'write', path: 'site/pages/index.mdx', content: '# Hello Site\n' }],
    },
  };
  const sitePreview = await runners.dispatchCard(previewBody, TENANT_CALLER, {
    slug: 'canary',
    route: 'tenant',
  });
  assert.equal(sitePreview.target, 'site');
  assert.equal(sitePreview.buildId, `site:${sitePreview.id}`);
  assert.equal(sitePreview.coderRuns, 0);

  const prevPrincipal = { kind: 'runner', runnerId: sitePreview.id, slug: 'canary' };
  await runners.claim(sitePreview.id, prevPrincipal);
  advance(18_500);
  await runners.complete(
    sitePreview.id,
    validateRunnerResultInput({
      status: 'succeeded',
      push: { sha: SECOND_SHA, ref: previewBranch('canary') },
    }),
    prevPrincipal,
  );

  // 2. Metered site LLM build (e.g. site change with explicit usage & metered spend) alongside a dashboard build.
  const siteLlmInput = validateTenantRunnerInput(
    {
      title: 'site: add careers page',
      body: 'Add careers page.',
      reason: 'card 801',
      card: 'https://boards.example.test/cards/801',
      track: 'quick',
      owns: ['site/pages/careers.mdx'],
      task: {
        kind: 'llm',
        brief: 'Create site/pages/careers.mdx with open roles.',
        verify: ['site builds'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const siteLlm = await runners.create(siteLlmInput, TENANT_CALLER, { slug: 'canary' });
  assert.equal(siteLlm.target, 'site', 'site/** owns infers target=site');
  assert.equal(siteLlm.buildId, 'card:801');

  const siteLlmPrincipal = { kind: 'runner', runnerId: siteLlm.id, slug: 'canary' };
  await runners.claim(siteLlm.id, siteLlmPrincipal);
  advance(22_000);
  await runners.complete(
    siteLlm.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/201`,
        number: 201,
        branch: siteLlm.branch,
        sha: HEAD_SHA,
      },
      spend_usd: 0.62,
      usage: {
        requests: 3,
        tokens: { input: 3200, cacheRead: 1100, cacheWrite: 400, output: 700 },
      },
    }),
    siteLlmPrincipal,
  );

  // 3. Dashboard build in same window so site builds read back cleanly alongside dashboard builds.
  const dashInput = validateTenantRunnerInput(
    {
      title: 'dashboard: pipeline summary',
      body: 'Add pipeline summary.',
      reason: 'card 802',
      card: 'https://boards.example.test/cards/802',
      track: 'quick',
      owns: ['dashboards/pipeline.json'],
      task: {
        kind: 'llm',
        brief: 'Create dashboards/pipeline.json for weekly review.',
        verify: ['schema valid'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const dash = await runners.create(dashInput, TENANT_CALLER, { slug: 'canary' });
  assert.equal(dash.target, 'dashboard');
  const dashPrincipal = { kind: 'runner', runnerId: dash.id, slug: 'canary' };
  await runners.claim(dash.id, dashPrincipal);
  advance(12_000);
  await runners.complete(
    dash.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/202`,
        number: 202,
        branch: dash.branch,
        sha: HEAD_SHA,
      },
      usage: { requests: 1, tokens: { input: 800, cacheRead: 0, cacheWrite: 0, output: 200 } },
    }),
    dashPrincipal,
  );

  // S123 separation stays intact: total counts the 2 PR runs, previewPushes counts the 1 preview push.
  const metrics = await runners.metrics({ slug: 'canary' });
  assert.equal(metrics.total, 2, 'preview push does not inflate S123 card-run total');
  assert.equal(metrics.previewPushes, 1);

  // L401: ALL 3 builds (site preview push + site PR build + dashboard build) appear in builds ledger!
  assert.equal(metrics.builds.totalBuilds, 3);
  assert.equal(metrics.builds.byTarget.site.builds, 2);
  assert.equal(metrics.builds.byTarget.dashboard.builds, 1);

  const previewBuild = metrics.builds.builds.find((b) => b.buildId === `site:${sitePreview.id}`);
  assert.ok(previewBuild);
  assert.equal(previewBuild.target, 'site');
  assert.equal(previewBuild.elapsedMs, 18_500);
  assert.equal(previewBuild.outcome, 'succeeded');
  assert.deepEqual(previewBuild.tokens, {
    input: null,
    cacheRead: null,
    cacheWrite: null,
    output: null,
  });
  assert.equal(previewBuild.requests, null);
  assert.equal(previewBuild.spendUsd, null);
  assert.equal(previewBuild.usageScope, 'runner_only');

  const siteChangeBuild = metrics.builds.builds.find((b) => b.buildId === 'card:801');
  assert.ok(siteChangeBuild);
  assert.equal(siteChangeBuild.target, 'site');
  assert.equal(siteChangeBuild.elapsedMs, 22_000);
  assert.equal(siteChangeBuild.spendUsd, 0.62);
  assert.deepEqual(siteChangeBuild.tokens, {
    input: 3200,
    cacheRead: 1100,
    cacheWrite: 400,
    output: 700,
  });
  assert.equal(siteChangeBuild.requests, 3);
  assert.equal(siteChangeBuild.outcome, 'succeeded');

  // Filter builds by target=site.
  const siteOnly = await runners.builds({ slug: 'canary', target: 'site' });
  assert.equal(siteOnly.totalBuilds, 2);
  assert.ok(siteOnly.builds.every((b) => b.target === 'site'));
});

test('L220: summarizeDailySeatSpend and readDailySeatSpend return per-day per-seat spend/tokens and keep unknown dollars null', async () => {
  // 1. Pure aggregation: metered + subscription (null / 0-with-tokens) preserved cleanly.
  const direct = summarizeDailySeatSpend(
    [
      { day: '2026-10-04', seat: 'main', spendUsd: 1.25, requests: 5, tokens: 12000 },
      { day: '2026-10-04', seat: 'reviewer', spendUsd: 0.45, requests: 2, tokens: 4000 },
      { day: '2026-10-05', seat: 'main', spendUsd: null, requests: 4, tokens: 9500 },
      { day: '2026-10-05', seat: 'engineering', spendUsd: 0, requests: 3, tokens: 7000 },
      { day: '2026-10-06', seat: 'main', spendUsd: 2.0, requests: 6, tokens: 15000 },
    ],
    { slug: 'canary', from: '2026-10-04', to: '2026-10-05' },
  );
  assert.equal(direct.usageScope, USAGE_SCOPE_SEAT_DAILY);
  assert.deepEqual(direct.range, { from: '2026-10-04', to: '2026-10-05' });
  assert.equal(direct.days.length, 2, '2026-10-06 excluded by range');
  assert.equal(direct.days[0].day, '2026-10-04');
  assert.equal(direct.days[0].spendUsd, 1.7);
  assert.equal(direct.days[0].tokens, 16000);
  assert.equal(direct.days[0].requests, 7);
  assert.equal(direct.days[0].bySeat.main.spendUsd, 1.25);
  assert.equal(direct.days[0].bySeat.reviewer.spendUsd, 0.45);

  // Day 2 has unknown dollars (null and 0-with-tokens) -> MUST be null, NEVER 0!
  assert.equal(direct.days[1].day, '2026-10-05');
  assert.equal(direct.days[1].spendUsd, null);
  assert.notEqual(direct.days[1].spendUsd, 0);
  assert.equal(direct.days[1].bySeat.main.spendUsd, null);
  assert.equal(direct.days[1].bySeat.engineering.spendUsd, null);
  assert.equal(direct.days[1].tokens, 16500);
  assert.equal(direct.days[1].requests, 7);
  // Totals across days where one day has unknown dollars -> spendUsd stays null, meteredSpendUsd preserves metered tail.
  assert.equal(direct.totals.spendUsd, null);
  assert.equal(direct.totals.meteredSpendUsd, 1.7);
  assert.equal(direct.totals.tokens, 32500);

  // 2. Primary source: SpendAggregate (gateway keys only; excludes runner-* and *-chat; adds untagged remainder).
  const fakeAggregate = {
    enabled: true,
    async rowsFor(start, end) {
      assert.equal(start, '2026-10-04');
      assert.equal(end, '2026-10-05');
      return {
        truncated: false,
        aliases: {
          h1: 'tenant-canary',
          h2: 'runner-1234',
          h3: 'tenant-canary-chat',
          h4: 'hub-agents',
        },
        rows: [
          {
            day: '2026-10-04',
            keyAlias: 'tenant-canary',
            model: 'm1',
            spendUsd: 1.5,
            requests: 6,
            tokens: 15000,
          },
          {
            day: '2026-10-04',
            keyAlias: 'runner-1234',
            model: 'm1',
            spendUsd: 9.9,
            requests: 20,
            tokens: 99000,
          },
          {
            day: '2026-10-04',
            keyAlias: 'tenant-canary-chat',
            model: 'm1',
            spendUsd: 4.0,
            requests: 10,
            tokens: 40000,
          },
          {
            day: '2026-10-04',
            keyAlias: 'hub-agents',
            model: 'm1',
            spendUsd: 3.0,
            requests: 8,
            tokens: 20000,
          },
        ],
      };
    },
    async tagsFor() {
      return {
        truncated: false,
        entries: [
          {
            day: '2026-10-04',
            tag: 'agent:main',
            keyAlias: 'tenant-canary',
            spendUsd: 1.0,
            requests: 4,
            tokens: 10000,
          },
          {
            day: '2026-10-04',
            tag: 'agent:reviewer',
            keyAlias: 'tenant-canary',
            spendUsd: 0.3,
            requests: 1,
            tokens: 3000,
          },
          {
            day: '2026-10-04',
            tag: 'agent:main',
            keyAlias: 'hub-agents',
            spendUsd: 3.0,
            requests: 8,
            tokens: 20000,
          },
          {
            day: '2026-10-04',
            tag: 'job:daily-digest',
            keyAlias: 'tenant-canary',
            spendUsd: 0.2,
            requests: 1,
            tokens: 2000,
          },
        ],
      };
    },
  };
  const aggOut = await readDailySeatSpend({
    slug: 'canary',
    from: '2026-10-04',
    to: '2026-10-05',
    aggregate: fakeAggregate,
    slugs: ['canary', 'other'],
    hubSlug: 'hub',
  });
  assert.equal(aggOut.source, 'aggregate');
  assert.equal(aggOut.days.length, 1);
  assert.equal(aggOut.days[0].spendUsd, 1.5, 'runner and chat and hub keys excluded');
  assert.equal(aggOut.days[0].bySeat.main.spendUsd, 1.0);
  assert.equal(aggOut.days[0].bySeat.reviewer.spendUsd, 0.3);
  assert.equal(aggOut.days[0].bySeat.unattributed.spendUsd, 0.2, 'untagged gateway remainder kept');
  assert.equal(aggOut.days[0].bySeat.unattributed.tokens, 2000);

  // 3. Fallback source: SpendClient rollup when aggregate fails or is disabled.
  const fakeSpend = {
    enabled: true,
    async windowRollup() {
      return {
        truncated: false,
        cells: [
          {
            alias: 'tenant-canary',
            tenantTags: [],
            keyTenant: '',
            slugUser: '',
            slugEndUser: '',
            persona: 'builder',
            day: '2026-10-05',
            spend: 0, // subscription/zero spend with real tokens -> MUST stay null!
            requests: 4,
            total: 8500,
          },
          {
            alias: 'runner-abcdef',
            tenantTags: [],
            keyTenant: '',
            slugUser: '',
            slugEndUser: '',
            persona: 'builder',
            day: '2026-10-05',
            spend: 5.0,
            requests: 10,
            total: 50000,
          },
        ],
      };
    },
  };
  const logOut = await readDailySeatSpend({
    slug: 'canary',
    from: '2026-10-05',
    to: '2026-10-05',
    aggregate: {
      enabled: true,
      async rowsFor() {
        throw new Error('aggregate 502');
      },
    },
    spend: fakeSpend,
    slugs: ['canary'],
    hubSlug: 'hub',
  });
  assert.equal(logOut.source, 'spend-logs');
  assert.equal(logOut.days.length, 1);
  assert.equal(logOut.days[0].bySeat.builder.tokens, 8500, 'runner-* key excluded');
  assert.equal(logOut.days[0].bySeat.builder.requests, 4);
  assert.equal(logOut.days[0].bySeat.builder.spendUsd, null, 'unknown dollars stay null, never 0');
});

test('HTTP routes: hub & tenant /runners/report, /runners/builds, and /runners/seat-spend enforce auth, date ranges, and return backward-compatible shapes', async () => {
  const fakeSpend = {
    enabled: true,
    async windowRollup() {
      return {
        truncated: false,
        cells: [
          {
            alias: 'tenant-canary',
            tenantTags: [],
            keyTenant: '',
            slugUser: '',
            slugEndUser: '',
            persona: 'main',
            day: '2026-10-05',
            spend: 0.85,
            requests: 3,
            total: 6400,
          },
          {
            alias: 'hub-agents',
            tenantTags: [],
            keyTenant: '',
            slugUser: '',
            slugEndUser: '',
            persona: 'engineering',
            day: '2026-10-05',
            spend: 1.15,
            requests: 4,
            total: 9200,
          },
        ],
      };
    },
  };

  const rig = makeRig({ spend: fakeSpend, nowMs: Date.parse('2026-10-05T10:00:00Z') });
  // Seed one canary dashboard build on Oct 5 and one on Oct 1 (outside narrow range).
  rig.pool.tables.runners.push(
    {
      id: 'run-oct-1',
      slug: 'canary',
      requester: 'tenant:canary/builder',
      repo: TENANT_REPO,
      base: 'main',
      branch: 'card/10',
      title: 'old dashboard',
      body: '',
      task: { kind: 'llm' },
      reason: 'c10',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-10',
      pr: { number: 10, url: `https://github.com/${TENANT_REPO}/pull/10` },
      result: {
        keySpendUsd: 0.5,
        usage: { requests: 2, promptTokens: 1000, completionTokens: 200 },
      },
      card_id: '10',
      build_id: 'card:10',
      target: 'dashboard',
      track: 'quick',
      coder_runs: 1,
      change_rounds: 0,
      elapsed_ms: 15_000,
      outcome: 'succeeded',
      created_at: new Date('2026-10-01T10:00:00Z'),
      completed_at: new Date('2026-10-01T10:00:15Z'),
      _seq: 1,
    },
    {
      id: 'run-oct-5-site',
      slug: 'canary',
      requester: 'tenant:canary/builder',
      repo: TENANT_REPO,
      base: 'main',
      branch: previewBranch('canary'),
      title: 'site preview Oct 5',
      body: '',
      task: { kind: 'edit', ops: [{ op: 'write', path: 'site/index.mdx', content: 'hi' }] },
      reason: 'site preview',
      ticket: '',
      review: false,
      pull_request: false,
      status: 'succeeded',
      job_name: 'runner-s5',
      pr: null,
      result: { push: { sha: SECOND_SHA, ref: previewBranch('canary') } },
      build_id: 'site:run-oct-5-site',
      target: 'site',
      track: 'quick',
      coder_runs: 0,
      change_rounds: 0,
      elapsed_ms: 8_200,
      outcome: 'succeeded',
      created_at: new Date('2026-10-05T10:00:00Z'),
      completed_at: new Date('2026-10-05T10:00:08Z'),
      _seq: 2,
    },
  );

  const tokens = {
    canary: mintTenantToken('canary'),
    other: mintTenantToken('other'),
  };
  const tokenRows = {
    [tokens.canary.hash]: { id: 't1', slug: 'canary', kind: 'tenant' },
    [tokens.other.hash]: { id: 't2', slug: 'other', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (h) => tokenRows[h] || null,
  });
  const tenants = {
    list: async () => [{ slug: 'canary' }, { slug: 'other' }],
    mustExist: async (slug) => {
      if (!['hub', 'canary', 'other'].includes(slug)) throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
  };
  rig.runners.tenants = tenants;

  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: rig.audit,
    breakglass: {},
    runners: rig.runners,
    spend: fakeSpend,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, token = HUB_TOKEN) => {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: await res.json() };
  };

  try {
    // 1. Tenant report includes both builds (runner_only) and seatSpend (seat_daily) for the date range.
    const report = await get(
      '/api/tenants/canary/runners/report?from=2026-10-05&to=2026-10-05T23:59:59Z',
      tokens.canary.token,
    );
    assert.equal(report.status, 200);
    assert.equal(report.body.builds.usageScope, 'runner_only');
    assert.equal(report.body.builds.totalBuilds, 1, 'Oct 1 build excluded by range');
    assert.equal(report.body.builds.builds[0].target, 'site');
    assert.equal(report.body.builds.builds[0].spendUsd, null);
    assert.equal(report.body.seatSpend.usageScope, 'seat_daily');
    assert.equal(report.body.seatSpend.days.length, 1);
    assert.equal(report.body.seatSpend.days[0].bySeat.main.spendUsd, 0.85);
    assert.equal(report.body.seatSpend.days[0].bySeat.main.tokens, 6400);

    // 2. Dedicated tenant builds endpoint with filters.
    const builds = await get(
      '/api/tenants/canary/runners/builds?from=2026-10-01&to=2026-10-06&target=dashboard',
      tokens.canary.token,
    );
    assert.equal(builds.status, 200);
    assert.equal(builds.body.totalBuilds, 1);
    assert.equal(builds.body.builds[0].buildId, 'card:10');
    assert.equal(builds.body.builds[0].spendUsd, 0.5);

    // 3. Dedicated tenant seat-spend endpoint with bare date `to=2026-10-05`.
    const seat = await get(
      '/api/tenants/canary/runners/seat-spend?from=2026-10-05&to=2026-10-05',
      tokens.canary.token,
    );
    assert.equal(seat.status, 200);
    assert.equal(seat.body.days.length, 1);
    assert.equal(seat.body.days[0].day, '2026-10-05');
    assert.equal(seat.body.totals.spendUsd, 0.85);
    assert.equal(seat.body.totals.tokens, 6400);

    // 4. Hub builds & hub seat-spend routes.
    const hubBuilds = await get('/api/runners/builds?from=2026-10-01&to=2026-10-06');
    assert.equal(hubBuilds.status, 200);
    assert.equal(hubBuilds.body.totalBuilds, 2);

    const hubSeat = await get('/api/runners/seat-spend?slug=hub&from=2026-10-05&to=2026-10-05');
    assert.equal(hubSeat.status, 200);
    assert.equal(hubSeat.body.days.length, 1);
    assert.equal(hubSeat.body.days[0].bySeat.engineering.spendUsd, 1.15);
    assert.equal(hubSeat.body.days[0].bySeat.engineering.tokens, 9200);

    // 5. Cross-tenant isolation (403) and invalid range (400).
    const crossBuilds = await get('/api/tenants/canary/runners/builds', tokens.other.token);
    assert.equal(crossBuilds.status, 403);
    const crossSeat = await get('/api/tenants/canary/runners/seat-spend', tokens.other.token);
    assert.equal(crossSeat.status, 403);
    const badRange = await get(
      '/api/tenants/canary/runners/seat-spend?from=2026-10-10&to=2026-10-01',
      tokens.canary.token,
    );
    assert.equal(badRange.status, 400);
  } finally {
    server.close();
  }
});

test('L220: seat-spend route returns 503 when neither SpendAggregate nor SpendClient is configured', async () => {
  const rig = makeRig({ spend: null, spendAggregate: null });
  await assert.rejects(
    rig.runners.seatSpend({ slug: 'canary', from: '2026-10-01', to: '2026-10-05' }),
    (err) => err.status === 503,
  );
});
