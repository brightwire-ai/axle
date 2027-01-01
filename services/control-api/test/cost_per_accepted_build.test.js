// Spoke build lane Phase 3 unit L305: Cost per accepted build by date range
// (PRD G3, F9, F12, section 8 phase 3; joins L217 run ledger + L303 build acceptance + L401 site builds).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import {
  BuildAcceptance,
  MemoryBuildAcceptanceStore,
  PgBuildAcceptanceStore,
} from '../src/build-acceptance.js';
import { HttpError } from '../src/http.js';
import {
  buildIdsForRows,
  latestCommitShaOf,
  summarizeBuilds,
  USAGE_SCOPE_RUNNER_ONLY,
} from '../src/run-ledger.js';
import {
  parseTenantPolicies,
  previewBranch,
  Runners,
  validateRunnerResultInput,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakeObjects, MemPool } from './fakes.js';

const HUB_TOKEN = 'H'.repeat(48);
const ALPHA_REPO = 'example-org/alpha-content';
const BETA_REPO = 'example-org/beta-content';
const TENANT_POLICIES = parseTenantPolicies({
  alpha: [{ repo: ALPHA_REPO, paths: ['dashboards/**', 'site/**', 'wiki/**'], ops: ['write'] }],
  beta: [{ repo: BETA_REPO, paths: ['dashboards/**', 'site/**', 'wiki/**'], ops: ['write'] }],
});
const IMAGE = `registry.example/axle/runner@sha256:${'e'.repeat(64)}`;
const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: { spec: { containers: [{ name: 'runner', image: IMAGE }] } },
  },
};

const SHA_A1 = '1111111111111111111111111111111111111111';
const SHA_A2 = '2222222222222222222222222222222222222222';
const SHA_B1 = '3333333333333333333333333333333333333333';
const SHA_SITE_1 = '4444444444444444444444444444444444444444';
const SHA_SITE_2 = '5555555555555555555555555555555555555555';
const SHA_VOID = '6666666666666666666666666666666666666666';

const REQUESTER = 'requester@example.com';
const APPROVER = 'approver@example.com';

const relayPrincipal = (slug) => ({ kind: 'tenant', slug, persona: '', scopes: [] });

function makeLlmKeys(spendValue = null) {
  return {
    enabled: true,
    async mint({ runnerId }) {
      return {
        key: 'sk-test-l305-key',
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
  withAcceptance = true,
  nowMs = Date.parse('2026-10-10T12:00:00Z'),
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
    files: ['dashboards/open-work.json', 'site/pages/careers.mdx'],
    prAuthor: 'axle-fleet[bot]',
  });
  const store = new MemoryBuildAcceptanceStore();
  const buildAcceptance = withAcceptance
    ? new BuildAcceptance({ store, audit, now, lookupRequester: async () => REQUESTER })
    : null;
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    llmKeys: makeLlmKeys(spendValue),
    jobTemplate: TEMPLATE,
    now,
    buildAcceptance,
    config: {
      namespace: 'runners',
      allowedRepos: ['example-org/axle'],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantRepos: { alpha: ALPHA_REPO, beta: BETA_REPO },
      tenantPolicies: TENANT_POLICIES,
      llm: { enabled: true, model: 'coder' },
      softwareFactory: { enabled: true, evidenceLog: true },
    },
  });
  return { pool, audit, kube, github, store, buildAcceptance, runners, advance, now };
}

test('BuildAcceptance and stores support single-query listByBuildIds / listForBuilds with strict tenant scoping', async () => {
  const memStore = new MemoryBuildAcceptanceStore();
  const svc = new BuildAcceptance({
    store: memStore,
    audit: new FakeAudit(),
    now: () => Date.parse('2026-10-10T12:00:00Z'),
    lookupRequester: async () => REQUESTER,
  });

  await svc.accept(
    'alpha',
    'card:10',
    {
      commitSha: SHA_A1,
      requester: REQUESTER,
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('alpha'),
  );
  await svc.accept(
    'alpha',
    'card:11',
    {
      commitSha: SHA_A2,
      requester: REQUESTER,
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('alpha'),
  );
  await svc.accept(
    'beta',
    'card:10',
    {
      commitSha: SHA_B1,
      requester: REQUESTER,
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('beta'),
  );

  // Empty list short-circuits.
  assert.deepEqual(await svc.listByBuildIds('alpha', []), []);
  assert.deepEqual(await svc.listForBuilds({ slug: 'alpha', buildIds: [' ', ''] }), []);

  // Tenant-scoped batch lookup deduplicates and never leaks beta's card:10.
  const alphaRows = await svc.listForBuilds({
    slug: 'alpha',
    buildIds: ['card:10', 'card:10', 'card:missing', 'card:11'],
  });
  assert.equal(alphaRows.length, 2);
  assert.ok(alphaRows.every((r) => r.slug === 'alpha'));
  assert.deepEqual(alphaRows.map((r) => r.buildId).sort(), ['card:10', 'card:11']);

  // Hub-wide (slug = null) returns matching rows tagged with their owning slug.
  const hubRows = await svc.listByBuildIds(null, ['card:10']);
  assert.equal(hubRows.length, 2);
  assert.deepEqual(hubRows.map((r) => `${r.slug}:${r.commitSha}`).sort(), [
    `alpha:${SHA_A1}`,
    `beta:${SHA_B1}`,
  ]);

  // PgBuildAcceptanceStore issues exactly 1 parameterized ANY() query per call (0 for empty).
  const queries = [];
  const pgRow = {
    slug: 'alpha',
    build_id: 'card:10',
    commit_sha: SHA_A1,
    requester: REQUESTER,
    accepted_by: REQUESTER,
    verified_via: 'pulse_session',
    role: 'requester',
    status: 'accepted',
    voided_by_commit: null,
    target: 'dashboard',
    acceptance_lines: [],
    accepted_at: new Date('2026-10-10T12:00:00Z'),
    updated_at: new Date('2026-10-10T12:00:00Z'),
  };
  const pgStore = new PgBuildAcceptanceStore({
    async query(sql, params) {
      queries.push({ sql, params });
      return { rows: [pgRow] };
    },
  });

  assert.deepEqual(await pgStore.listByBuildIds('alpha', []), []);
  assert.equal(queries.length, 0, 'empty buildIds must not query Postgres');

  const pgScoped = await pgStore.listByBuildIds('alpha', ['card:10', 'card:10', 'card:11']);
  assert.equal(pgScoped.length, 1);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /WHERE slug = \$1 AND build_id = ANY\(\$2::text\[\]\)/);
  assert.deepEqual(queries[0].params, ['alpha', ['card:10', 'card:11']]);

  const pgHub = await pgStore.listByBuildIds(null, ['card:10']);
  assert.equal(pgHub.length, 1);
  assert.equal(queries.length, 2);
  assert.match(queries[1].sql, /WHERE build_id = ANY\(\$1::text\[\]\)/);
  assert.deepEqual(queries[1].params, [['card:10']]);
});

test('summarizeBuilds excludes unaccepted and voided-by-later-commit builds from acceptedBuilds and costPerAcceptedBuild', () => {
  const rows = [
    // Build 1: Metered dashboard (quick) — ACCEPTED at SHA_A1 ($0.40)
    {
      id: 'r-d1',
      slug: 'alpha',
      buildId: 'build-d1',
      target: 'dashboard',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 1, sha: SHA_A1 },
      createdAt: '2026-10-10T10:00:00Z',
      completedAt: '2026-10-10T10:01:00Z',
      result: {
        keySpendUsd: 0.4,
        usage: {
          requests: 2,
          promptTokens: 1000,
          cacheReadTokens: 2000,
          cacheWriteTokens: 400,
          completionTokens: 200,
        },
      },
    },
    // Build 2: Metered dashboard (quick) — ACCEPTED at SHA_A2 ($0.80, 2 runs)
    {
      id: 'r-d2a',
      slug: 'alpha',
      buildId: 'build-d2',
      target: 'dashboard',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 2, sha: SHA_B1 },
      createdAt: '2026-10-10T10:05:00Z',
      completedAt: '2026-10-10T10:05:30Z',
      result: {
        keySpendUsd: 0.3,
        usage: {
          requests: 1,
          promptTokens: 500,
          cacheReadTokens: 1000,
          cacheWriteTokens: 200,
          completionTokens: 100,
        },
      },
    },
    {
      id: 'r-d2b',
      slug: 'alpha',
      buildId: 'build-d2',
      parentRunId: 'r-d2a',
      target: 'dashboard',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'succeeded',
      changeRounds: 1,
      pr: { number: 2, sha: SHA_A2 },
      createdAt: '2026-10-10T10:06:00Z',
      completedAt: '2026-10-10T10:07:30Z',
      result: {
        keySpendUsd: 0.5,
        usage: {
          requests: 3,
          promptTokens: 1500,
          cacheReadTokens: 3000,
          cacheWriteTokens: 600,
          completionTokens: 300,
        },
      },
    },
    // Build 3: Accepted at SHA_A1, then a later commit SHA_VOID pushed -> VOIDED in report!
    // Huge spend ($99.00) must NOT pollute costPerAcceptedBuild.
    {
      id: 'r-void1',
      slug: 'alpha',
      buildId: 'build-voided',
      target: 'dashboard',
      track: 'full',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 3, sha: SHA_A1 },
      createdAt: '2026-10-10T11:00:00Z',
      completedAt: '2026-10-10T11:01:00Z',
      result: {
        keySpendUsd: 50.0,
        usage: { requests: 10, promptTokens: 50000, completionTokens: 10000 },
      },
    },
    {
      id: 'r-void2',
      slug: 'alpha',
      buildId: 'build-voided',
      parentRunId: 'r-void1',
      target: 'dashboard',
      track: 'full',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 3, sha: SHA_VOID },
      createdAt: '2026-10-10T11:05:00Z',
      completedAt: '2026-10-10T11:06:00Z',
      result: {
        keySpendUsd: 49.0,
        usage: { requests: 10, promptTokens: 50000, completionTokens: 10000 },
      },
    },
    // Build 4: Unaccepted build ($88.00) must NOT pollute costPerAcceptedBuild.
    {
      id: 'r-unacc',
      slug: 'alpha',
      buildId: 'build-unaccepted',
      target: 'dashboard',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 4, sha: SHA_B1 },
      createdAt: '2026-10-10T11:10:00Z',
      completedAt: '2026-10-10T11:11:00Z',
      result: {
        keySpendUsd: 88.0,
        usage: { requests: 20, promptTokens: 80000, completionTokens: 20000 },
      },
    },
  ];

  const acceptances = [
    {
      slug: 'alpha',
      buildId: 'build-d1',
      commitSha: SHA_A1,
      acceptedBy: REQUESTER,
      role: 'requester',
      status: 'accepted',
      acceptedAt: '2026-10-10T10:10:00.000Z',
    },
    {
      slug: 'alpha',
      buildId: 'build-d2',
      commitSha: SHA_A2,
      acceptedBy: APPROVER,
      role: 'tenant_approver',
      status: 'accepted',
      acceptedAt: '2026-10-10T10:15:00.000Z',
    },
    // Stored as accepted on SHA_A1, but build-voided's latest commit is SHA_VOID -> voided!
    {
      slug: 'alpha',
      buildId: 'build-voided',
      commitSha: SHA_A1,
      acceptedBy: REQUESTER,
      role: 'requester',
      status: 'accepted',
      acceptedAt: '2026-10-10T11:02:00.000Z',
    },
  ];

  assert.deepEqual(buildIdsForRows(rows).sort(), [
    'build-d1',
    'build-d2',
    'build-unaccepted',
    'build-voided',
  ]);

  const summary = summarizeBuilds(rows, {
    acceptances,
    from: '2026-10-10T00:00:00Z',
    to: '2026-10-10T23:59:59Z',
  });

  assert.equal(summary.usageScope, USAGE_SCOPE_RUNNER_ONLY);
  assert.equal(summary.totalBuilds, 4);
  assert.equal(summary.acceptedBuilds, 2);
  assert.equal(summary.voidedBuilds, 1);
  assert.equal(summary.unacceptedBuilds, 1);

  // Build-level acceptance projections.
  const b1 = summary.builds.find((b) => b.buildId === 'build-d1');
  assert.deepEqual(b1.acceptance, {
    status: 'accepted',
    accepted: true,
    commitSha: SHA_A1,
    acceptedBy: REQUESTER,
    role: 'requester',
    acceptedAt: '2026-10-10T10:10:00.000Z',
    voidedByCommit: null,
  });

  const bVoid = summary.builds.find((b) => b.buildId === 'build-voided');
  assert.deepEqual(bVoid.acceptance, {
    status: 'voided',
    accepted: false,
    commitSha: SHA_A1,
    acceptedBy: REQUESTER,
    role: 'requester',
    acceptedAt: '2026-10-10T11:02:00.000Z',
    voidedByCommit: SHA_VOID,
  });

  const bUnacc = summary.builds.find((b) => b.buildId === 'build-unaccepted');
  assert.deepEqual(bUnacc.acceptance, {
    status: 'unaccepted',
    accepted: false,
    commitSha: SHA_B1,
    acceptedBy: null,
    role: null,
    acceptedAt: null,
    voidedByCommit: null,
  });

  // Average across the 2 accepted builds ONLY:
  // build-d1: input 1000, cacheRead 2000, cacheWrite 400, output 200 (total 3600), req 2, $0.40, coderRuns 1, changeRounds 0, elapsed 60000
  // build-d2: input 2000, cacheRead 4000, cacheWrite 800, output 400 (total 7200), req 4, $0.80, coderRuns 2, changeRounds 1, elapsed 120000
  // Mean: input 1500, cacheRead 3000, cacheWrite 600, output 300, total 5400, req 3, $0.60, coderRuns 1.5, changeRounds 0.5, elapsed 90000
  const expectedAvg = {
    usageScope: USAGE_SCOPE_RUNNER_ONLY,
    tokens: {
      input: 1500,
      cacheRead: 3000,
      cacheWrite: 600,
      output: 300,
      total: 5400,
    },
    requests: 3,
    spendUsd: 0.6,
    coderRuns: 1.5,
    changeRounds: 0.5,
    elapsedMs: 90_000,
  };
  assert.deepEqual(summary.costPerAcceptedBuild, expectedAvg);
  assert.equal(summary.acceptedSummary.usageScope, USAGE_SCOPE_RUNNER_ONLY);
  assert.equal(summary.acceptedSummary.totalBuilds, 4);
  assert.equal(summary.acceptedSummary.acceptedBuilds, 2);
  assert.equal(summary.acceptedSummary.voidedBuilds, 1);
  assert.equal(summary.acceptedSummary.unacceptedBuilds, 1);
  assert.deepEqual(summary.acceptedSummary.costPerAcceptedBuild, expectedAvg);

  // Per-target and per-track rollups.
  assert.equal(summary.byTarget.dashboard.acceptedBuilds, 2);
  assert.equal(summary.byTarget.dashboard.voidedBuilds, 1);
  assert.equal(summary.byTarget.dashboard.unacceptedBuilds, 1);
  assert.deepEqual(summary.byTarget.dashboard.costPerAcceptedBuild, expectedAvg);
  assert.deepEqual(summary.acceptedSummary.byTarget.dashboard.costPerAcceptedBuild, expectedAvg);

  assert.equal(summary.byTrack.quick.acceptedBuilds, 2);
  assert.equal(summary.byTrack.quick.unacceptedBuilds, 1);
  assert.deepEqual(summary.byTrack.quick.costPerAcceptedBuild, expectedAvg);

  // Full track only had the voided build -> 0 accepted builds -> costPerAcceptedBuild MUST be null!
  assert.equal(summary.byTrack.full.acceptedBuilds, 0);
  assert.equal(summary.byTrack.full.voidedBuilds, 1);
  assert.equal(summary.byTrack.full.costPerAcceptedBuild, null);
  assert.equal(summary.acceptedSummary.byTrack.full.costPerAcceptedBuild, null);
});

test('subscription/unknown-spend accepted builds keep spendUsd null (NEVER 0) while reporting tokens and requests; 0 accepted builds returns null', () => {
  const subRows = [
    {
      id: 'r-sub-1',
      slug: 'alpha',
      buildId: 'b-sub-1',
      target: 'dashboard',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 11, sha: SHA_A1 },
      createdAt: '2026-10-10T10:00:00Z',
      completedAt: '2026-10-10T10:00:30Z',
      result: {
        spendUsd: 0, // subscription path reports 0 -> MUST be treated as unknown (null)
        usage: {
          requests: 3,
          promptTokens: 1200,
          cacheReadTokens: 4000,
          cacheWriteTokens: 500,
          completionTokens: 300,
        },
      },
    },
    {
      id: 'r-sub-2',
      slug: 'alpha',
      buildId: 'b-sub-2',
      target: 'dashboard',
      track: 'quick',
      task: { kind: 'llm' },
      status: 'succeeded',
      pr: { number: 12, sha: SHA_A2 },
      createdAt: '2026-10-10T10:05:00Z',
      completedAt: '2026-10-10T10:05:50Z',
      result: {
        usage: {
          requests: 5,
          promptTokens: 2800,
          cacheReadTokens: 6000,
          cacheWriteTokens: 700,
          completionTokens: 500,
        },
      },
    },
  ];
  const subAcceptances = [
    {
      slug: 'alpha',
      buildId: 'b-sub-1',
      commitSha: SHA_A1,
      acceptedBy: REQUESTER,
      role: 'requester',
      status: 'accepted',
      acceptedAt: '2026-10-10T10:01:00.000Z',
    },
    {
      slug: 'alpha',
      buildId: 'b-sub-2',
      commitSha: SHA_A2,
      acceptedBy: REQUESTER,
      role: 'requester',
      status: 'accepted',
      acceptedAt: '2026-10-10T10:06:00.000Z',
    },
  ];

  // Without acceptances: 0 accepted builds -> costPerAcceptedBuild is null.
  const noAcc = summarizeBuilds(subRows);
  assert.equal(noAcc.acceptedBuilds, 0);
  assert.equal(noAcc.unacceptedBuilds, 2);
  assert.equal(noAcc.costPerAcceptedBuild, null);
  assert.equal(noAcc.acceptedSummary.costPerAcceptedBuild, null);

  // With acceptances on subscription path: tokens & requests reported, spendUsd MUST be null (never 0).
  const subOut = summarizeBuilds(subRows, { acceptances: subAcceptances });
  assert.equal(subOut.acceptedBuilds, 2);
  assert.equal(subOut.costPerAcceptedBuild.usageScope, USAGE_SCOPE_RUNNER_ONLY);
  assert.equal(subOut.costPerAcceptedBuild.spendUsd, null);
  assert.notEqual(subOut.costPerAcceptedBuild.spendUsd, 0);
  assert.equal(subOut.costPerAcceptedBuild.requests, 4);
  assert.deepEqual(subOut.costPerAcceptedBuild.tokens, {
    input: 2000,
    cacheRead: 5000,
    cacheWrite: 600,
    output: 400,
    total: 8000,
  });

  // Mixed metered ($1.00) + subscription (null) accepted builds -> spendUsd MUST stay null (never $0.50 or 0!).
  const mixedRows = [
    subRows[0],
    {
      ...subRows[1],
      result: { ...subRows[1].result, keySpendUsd: 1.0 },
    },
  ];
  const mixedOut = summarizeBuilds(mixedRows, { acceptances: subAcceptances });
  assert.equal(mixedOut.acceptedBuilds, 2);
  assert.equal(mixedOut.costPerAcceptedBuild.spendUsd, null);
  assert.equal(mixedOut.costPerAcceptedBuild.requests, 4);

  // Empty ledger -> 0 acceptedBuilds, costPerAcceptedBuild: null.
  const empty = summarizeBuilds([]);
  assert.equal(empty.totalBuilds, 0);
  assert.equal(empty.acceptedBuilds, 0);
  assert.equal(empty.costPerAcceptedBuild, null);
  assert.equal(empty.acceptedSummary.costPerAcceptedBuild, null);

  // Malformed commit SHA on a runner row degrades safely to null without throwing.
  assert.equal(latestCommitShaOf([{ pr: { sha: 'not-a-valid-sha!' } }]), null);
});

test('L401 + L305: target="site" accepted builds report exact cost per accepted site change and void on newer push SHA', async () => {
  const rig = makeRig({ spendValue: 0 });
  const caller = { kind: 'tenant', slug: 'alpha', persona: 'builder' };

  // 1. Metered site PR build -> target='site', buildId='card:801'
  const siteInput = validateTenantRunnerInput(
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
    { slug: 'alpha', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const siteRun = await rig.runners.create(siteInput, caller, { slug: 'alpha' });
  const siteP = { kind: 'runner', runnerId: siteRun.id, slug: 'alpha' };
  await rig.runners.claim(siteRun.id, siteP);
  rig.advance(20_000);
  await rig.runners.complete(
    siteRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${ALPHA_REPO}/pull/201`,
        number: 201,
        branch: siteRun.branch,
        sha: SHA_SITE_1,
      },
      spend_usd: 0.64,
      usage: {
        requests: 4,
        tokens: { input: 3000, cacheRead: 1200, cacheWrite: 300, output: 500 },
      },
    }),
    siteP,
  );

  // 2. Cardless site preview push (edit-only, unaccepted) -> must not taint accepted site build cost.
  const previewRun = await rig.runners.dispatchCard(
    {
      title: 'site: preview hero tweak',
      body: 'Direct preview push.',
      reason: 'site preview',
      pullRequest: false,
      branch: previewBranch('alpha'),
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'site/pages/index.mdx', content: '# Updated\n' }],
      },
    },
    caller,
    { slug: 'alpha', route: 'tenant' },
  );
  const prevP = { kind: 'runner', runnerId: previewRun.id, slug: 'alpha' };
  await rig.runners.claim(previewRun.id, prevP);
  rig.advance(10_000);
  await rig.runners.complete(
    previewRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      push: { sha: SHA_SITE_2, ref: previewBranch('alpha') },
    }),
    prevP,
  );

  // Accept card:801 at SHA_SITE_1 via L303 BuildAcceptance.
  await rig.buildAcceptance.accept(
    'alpha',
    'card:801',
    {
      commitSha: SHA_SITE_1,
      requester: REQUESTER,
      target: 'site',
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('alpha'),
  );

  const siteBuilds = await rig.runners.builds({ slug: 'alpha', target: 'site' });
  assert.equal(siteBuilds.totalBuilds, 2);
  assert.equal(siteBuilds.acceptedBuilds, 1);
  assert.equal(siteBuilds.unacceptedBuilds, 1);
  assert.equal(siteBuilds.voidedBuilds, 0);
  assert.equal(siteBuilds.byTarget.site.acceptedBuilds, 1);
  assert.deepEqual(siteBuilds.byTarget.site.costPerAcceptedBuild, {
    usageScope: USAGE_SCOPE_RUNNER_ONLY,
    tokens: {
      input: 3000,
      cacheRead: 1200,
      cacheWrite: 300,
      output: 500,
      total: 5000,
    },
    requests: 4,
    spendUsd: 0.64,
    coderRuns: 1,
    changeRounds: 0,
    elapsedMs: 20_000,
  });
  assert.deepEqual(
    siteBuilds.acceptedSummary.byTarget.site.costPerAcceptedBuild,
    siteBuilds.byTarget.site.costPerAcceptedBuild,
  );

  // Now simulate a later commit SHA_SITE_2 landing on card:801 -> voids acceptance in the report!
  await rig.buildAcceptance.voidForCommit('alpha', 'card:801', SHA_SITE_2, { actor: 'git-push' });
  const afterVoid = await rig.runners.builds({ slug: 'alpha', target: 'site' });
  assert.equal(afterVoid.acceptedBuilds, 0);
  assert.equal(afterVoid.voidedBuilds, 1);
  assert.equal(afterVoid.unacceptedBuilds, 1);
  assert.equal(afterVoid.costPerAcceptedBuild, null);
  const voidedCard = afterVoid.builds.find((b) => b.buildId === 'card:801');
  assert.equal(voidedCard.acceptance.status, 'voided');
  assert.equal(voidedCard.acceptance.accepted, false);
  assert.equal(voidedCard.acceptance.voidedByCommit, SHA_SITE_2);

  // Accepting the edit-only site preview push (site:<runnerId> at SHA_SITE_2) reports unknown usage/spend as null (never 0).
  await rig.buildAcceptance.accept(
    'alpha',
    `site:${previewRun.id}`,
    {
      commitSha: SHA_SITE_2,
      requester: REQUESTER,
      target: 'site',
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('alpha'),
  );
  const previewAccepted = await rig.runners.builds({
    slug: 'alpha',
    buildId: `site:${previewRun.id}`,
  });
  assert.equal(previewAccepted.acceptedBuilds, 1);
  assert.equal(previewAccepted.costPerAcceptedBuild.usageScope, USAGE_SCOPE_RUNNER_ONLY);
  assert.equal(previewAccepted.costPerAcceptedBuild.spendUsd, null);
  assert.equal(previewAccepted.costPerAcceptedBuild.requests, null);
  assert.deepEqual(previewAccepted.costPerAcceptedBuild.tokens, {
    input: null,
    cacheRead: null,
    cacheWrite: null,
    output: null,
    total: null,
  });
});

test('HTTP routes join ledger + acceptance over from/to date ranges with single batch query, tenant isolation, and graceful degradation when unconfigured', async () => {
  const rig = makeRig({ nowMs: Date.parse('2026-10-10T12:00:00Z') });

  // Instrument listByBuildIds to prove zero N+1 queries.
  let batchCalls = 0;
  const origListByBuildIds = rig.buildAcceptance.listByBuildIds.bind(rig.buildAcceptance);
  rig.buildAcceptance.listByBuildIds = async (slug, ids) => {
    batchCalls += 1;
    return origListByBuildIds(slug, ids);
  };

  // Seed builds across two dates (Oct 1 outside narrow range, Oct 10 inside range) and two tenants
  // sharing the EXACT SAME buildId ('card:10') and commit SHA (SHA_A1) to prove tenant isolation.
  rig.pool.tables.runners.push(
    // Alpha Oct 1 (outside narrow range, accepted)
    {
      id: 'run-a-oct1',
      slug: 'alpha',
      requester: 'tenant:alpha/builder',
      repo: ALPHA_REPO,
      base: 'main',
      branch: 'card/1',
      title: 'alpha oct 1',
      body: '',
      task: { kind: 'llm' },
      reason: 'c1',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-a1',
      pr: { number: 1, url: `https://github.com/${ALPHA_REPO}/pull/1`, sha: SHA_A1 },
      result: {
        keySpendUsd: 9.0,
        usage: { requests: 9, promptTokens: 9000, completionTokens: 1000 },
      },
      card_id: '1',
      build_id: 'card:1',
      target: 'dashboard',
      track: 'full',
      coder_runs: 1,
      change_rounds: 0,
      elapsed_ms: 30_000,
      outcome: 'succeeded',
      created_at: new Date('2026-10-01T10:00:00Z'),
      completed_at: new Date('2026-10-01T10:00:30Z'),
      _seq: 1,
    },
    // Alpha Oct 10 — card:10 (NOT accepted by alpha; ONLY beta accepted card:10!)
    {
      id: 'run-a-oct10-unacc',
      slug: 'alpha',
      requester: 'tenant:alpha/builder',
      repo: ALPHA_REPO,
      base: 'main',
      branch: 'card/10',
      title: 'alpha shared buildId unaccepted',
      body: '',
      task: { kind: 'llm' },
      reason: 'c10',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-a10',
      pr: { number: 10, url: `https://github.com/${ALPHA_REPO}/pull/10`, sha: SHA_A1 },
      result: {
        keySpendUsd: 5.0,
        usage: { requests: 5, promptTokens: 5000, completionTokens: 500 },
      },
      card_id: '10',
      build_id: 'card:10',
      target: 'dashboard',
      track: 'quick',
      coder_runs: 1,
      change_rounds: 0,
      elapsed_ms: 25_000,
      outcome: 'succeeded',
      created_at: new Date('2026-10-10T10:00:00Z'),
      completed_at: new Date('2026-10-10T10:00:25Z'),
      _seq: 2,
    },
    // Alpha Oct 10 — card:20 (accepted metered site build)
    {
      id: 'run-a-oct10-site',
      slug: 'alpha',
      requester: 'tenant:alpha/builder',
      repo: ALPHA_REPO,
      base: 'main',
      branch: 'card/20',
      title: 'alpha site change',
      body: '',
      task: { kind: 'llm' },
      reason: 'c20',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-a20',
      pr: { number: 20, url: `https://github.com/${ALPHA_REPO}/pull/20`, sha: SHA_SITE_1 },
      result: {
        keySpendUsd: 0.75,
        usage: {
          requests: 3,
          promptTokens: 2000,
          cacheReadTokens: 1000,
          cacheWriteTokens: 250,
          completionTokens: 250,
        },
      },
      card_id: '20',
      build_id: 'card:20',
      target: 'site',
      track: 'quick',
      coder_runs: 1,
      change_rounds: 0,
      elapsed_ms: 18_000,
      outcome: 'succeeded',
      created_at: new Date('2026-10-10T11:00:00Z'),
      completed_at: new Date('2026-10-10T11:00:18Z'),
      _seq: 3,
    },
    // Beta Oct 10 — card:10 (SAME buildId & SHA as alpha's unaccepted build, ACCEPTED by beta!)
    {
      id: 'run-b-oct10-acc',
      slug: 'beta',
      requester: 'tenant:beta/builder',
      repo: BETA_REPO,
      base: 'main',
      branch: 'card/10',
      title: 'beta shared buildId accepted',
      body: '',
      task: { kind: 'llm' },
      reason: 'c10',
      ticket: '',
      review: true,
      pull_request: true,
      status: 'succeeded',
      job_name: 'runner-b10',
      pr: { number: 10, url: `https://github.com/${BETA_REPO}/pull/10`, sha: SHA_A1 },
      result: {
        keySpendUsd: 0.25,
        usage: {
          requests: 1,
          promptTokens: 1000,
          cacheReadTokens: 500,
          cacheWriteTokens: 0,
          completionTokens: 100,
        },
      },
      card_id: '10',
      build_id: 'card:10',
      target: 'dashboard',
      track: 'quick',
      coder_runs: 1,
      change_rounds: 0,
      elapsed_ms: 12_000,
      outcome: 'succeeded',
      created_at: new Date('2026-10-10T10:30:00Z'),
      completed_at: new Date('2026-10-10T10:30:12Z'),
      _seq: 4,
    },
  );

  // Record acceptances: alpha accepted card:1 (Oct 1) and card:20 (Oct 10 site); beta accepted card:10 (Oct 10).
  await rig.buildAcceptance.accept(
    'alpha',
    'card:1',
    {
      commitSha: SHA_A1,
      requester: REQUESTER,
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('alpha'),
  );
  await rig.buildAcceptance.accept(
    'alpha',
    'card:20',
    {
      commitSha: SHA_SITE_1,
      requester: REQUESTER,
      target: 'site',
      actor: { email: REQUESTER, roles: ['spoke-user'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('alpha'),
  );
  await rig.buildAcceptance.accept(
    'beta',
    'card:10',
    {
      commitSha: SHA_A1,
      requester: REQUESTER,
      target: 'dashboard',
      actor: { email: APPROVER, roles: ['spoke-admin'], verifiedVia: 'pulse_session' },
    },
    relayPrincipal('beta'),
  );

  const tokens = {
    alpha: mintTenantToken('alpha'),
    beta: mintTenantToken('beta'),
  };
  const tokenRows = {
    [tokens.alpha.hash]: { id: 't-a', slug: 'alpha', kind: 'tenant' },
    [tokens.beta.hash]: { id: 't-b', slug: 'beta', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (h) => tokenRows[h] || null,
  });
  const tenants = {
    list: async () => [{ slug: 'alpha' }, { slug: 'beta' }],
    mustExist: async (slug) => {
      if (!['hub', 'alpha', 'beta'].includes(slug)) throw new HttpError(404, 'unknown tenant');
      return { slug };
    },
  };

  // Note: construct Runners WITHOUT buildAcceptance on the instance to verify app.js route wiring too.
  rig.runners.buildAcceptance = null;
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: rig.audit,
    breakglass: {},
    runners: rig.runners,
    buildAcceptance: rig.buildAcceptance,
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
    // 1. Tenant alpha /runners/builds over Oct 10 only:
    //    - Oct 1 build ($9.00) excluded by date range.
    //    - Beta's acceptance on card:10 MUST NOT leak to alpha's card:10!
    //    - Only alpha's card:20 (site, $0.75) is accepted.
    batchCalls = 0;
    const alphaBuilds = await get(
      '/api/tenants/alpha/runners/builds?from=2026-10-10&to=2026-10-10T23:59:59Z',
      tokens.alpha.token,
    );
    assert.equal(alphaBuilds.status, 200);
    assert.equal(batchCalls, 1, 'must join acceptances in a single batch query (no N+1)');
    assert.equal(alphaBuilds.body.totalBuilds, 2);
    assert.equal(alphaBuilds.body.acceptedBuilds, 1);
    assert.equal(alphaBuilds.body.unacceptedBuilds, 1);
    assert.equal(alphaBuilds.body.costPerAcceptedBuild.spendUsd, 0.75);
    assert.equal(alphaBuilds.body.costPerAcceptedBuild.tokens.total, 3500);
    assert.equal(alphaBuilds.body.byTarget.site.acceptedBuilds, 1);
    assert.equal(alphaBuilds.body.byTarget.site.costPerAcceptedBuild.spendUsd, 0.75);
    assert.equal(alphaBuilds.body.byTarget.dashboard.acceptedBuilds, 0);
    assert.equal(alphaBuilds.body.byTarget.dashboard.costPerAcceptedBuild, null);

    const alphaCard10 = alphaBuilds.body.builds.find((b) => b.buildId === 'card:10');
    assert.equal(alphaCard10.acceptance.status, 'unaccepted', 'tenant B acceptance must not leak');
    assert.equal(alphaCard10.acceptance.accepted, false);

    // 2. Tenant alpha /runners/report over Oct 10 carries the same joined builds summary.
    batchCalls = 0;
    const alphaReport = await get(
      '/api/tenants/alpha/runners/report?from=2026-10-10&to=2026-10-10T23:59:59Z',
      tokens.alpha.token,
    );
    assert.equal(alphaReport.status, 200);
    assert.equal(batchCalls, 1);
    assert.equal(alphaReport.body.builds.acceptedBuilds, 1);
    assert.equal(alphaReport.body.builds.costPerAcceptedBuild.spendUsd, 0.75);

    // 3. Hub-wide /api/runners/builds over Oct 10 sees BOTH alpha/card:10 (unaccepted) and
    //    beta/card:10 (accepted) without colliding, plus alpha/card:20 (accepted).
    batchCalls = 0;
    const hubBuilds = await get(
      '/api/runners/builds?from=2026-10-10&to=2026-10-10T23:59:59Z',
      HUB_TOKEN,
    );
    assert.equal(hubBuilds.status, 200);
    assert.equal(batchCalls, 1, 'hub-wide join also executes in a single batch query');
    assert.equal(hubBuilds.body.totalBuilds, 3);
    assert.equal(hubBuilds.body.acceptedBuilds, 2);
    assert.equal(hubBuilds.body.unacceptedBuilds, 1);
    // Average of alpha/card:20 ($0.75, 3500 tok, 3 req) and beta/card:10 ($0.25, 1600 tok, 1 req):
    // $0.50, 2550 tokens, 2 requests.
    assert.equal(hubBuilds.body.costPerAcceptedBuild.spendUsd, 0.5);
    assert.equal(hubBuilds.body.costPerAcceptedBuild.tokens.total, 2550);
    assert.equal(hubBuilds.body.costPerAcceptedBuild.requests, 2);

    const hubAlpha10 = hubBuilds.body.builds.find(
      (b) => b.slug === 'alpha' && b.buildId === 'card:10',
    );
    const hubBeta10 = hubBuilds.body.builds.find(
      (b) => b.slug === 'beta' && b.buildId === 'card:10',
    );
    assert.equal(hubAlpha10.acceptance.accepted, false);
    assert.equal(hubBeta10.acceptance.accepted, true);
    assert.equal(hubBeta10.acceptance.role, 'tenant_approver');

    // 4. Hub /api/runners/report with ?slug=beta sees only beta's accepted build ($0.25).
    const hubBetaReport = await get(
      '/api/runners/report?slug=beta&from=2026-10-10&to=2026-10-10T23:59:59Z',
      HUB_TOKEN,
    );
    assert.equal(hubBetaReport.status, 200);
    assert.equal(hubBetaReport.body.builds.totalBuilds, 1);
    assert.equal(hubBetaReport.body.builds.acceptedBuilds, 1);
    assert.equal(hubBetaReport.body.builds.costPerAcceptedBuild.spendUsd, 0.25);

    // 5. Cross-tenant HTTP access remains forbidden (403).
    const cross = await get('/api/tenants/beta/runners/builds', tokens.alpha.token);
    assert.equal(cross.status, 403);
  } finally {
    server.close();
  }

  // 6. Graceful degradation when buildAcceptance is absent / not configured.
  const noAccRouter = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: rig.audit,
    breakglass: {},
    runners: rig.runners,
    buildAcceptance: null,
  });
  const noAccServer = createServer(
    createHandler({ router: noAccRouter, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => noAccServer.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(
      `http://127.0.0.1:${noAccServer.address().port}/api/tenants/alpha/runners/builds?from=2026-10-10&to=2026-10-10T23:59:59Z`,
      { headers: { authorization: `Bearer ${tokens.alpha.token}` } },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.totalBuilds, 2);
    assert.equal(body.acceptedBuilds, 0);
    assert.equal(body.unacceptedBuilds, 2);
    assert.equal(body.costPerAcceptedBuild, null);
    assert.ok(body.builds.every((b) => b.acceptance.status === 'unaccepted'));
  } finally {
    noAccServer.close();
  }
});
