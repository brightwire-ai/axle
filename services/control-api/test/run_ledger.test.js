// SF Phase 1 (unit S123, PRD 8.1 & decision 40): Run ledger fields.
// - Elapsed seconds from run opening/created to terminal event (omitted when absent).
// - Metered USD where metered; unknown cost stays 'unknown', NEVER 0.
// - Preview pushes write an append-only record keyed by runnerId with kind 'preview-push'
//   and pushed sha, counted apart from card runs when evidenceLog is on.
// - Check results at ready: runner.check-results emitted by reviews.js when a ready
//   runner PR's checks conclude (gated by softwareFactory.enabled && evidenceLog),
//   allowlisted/bounded/N2-safe, and folded by assembleRunRecord into record.checkResults.
// - Flags off -> zero behavioral change.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditStream } from '../src/audit.js';
import { GitHubClient } from '../src/github.js';
import { Reviews } from '../src/reviews.js';
import {
  buildCheckResultsEvent,
  buildPreviewPushEvent,
  CHECK_RESULTS_EVENT,
  MAX_CHECK_RESULTS,
  PREVIEW_RECORDED_EVENT,
  validateCheckResults,
  validatePreviewPush,
} from '../src/run-evidence.js';
import { AUDIT_RECORD_EVENT, assembleRunRecord } from '../src/runner-audit.js';
import {
  parseTenantPolicies,
  previewBranch,
  Runners,
  validateRunnerInput,
  validateRunnerResultInput,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakeObjects, MemPool } from './fakes.js';

const DIGEST = 'c'.repeat(64);
const IMAGE = `registry.example/axle/runner@sha256:${DIGEST}`;
const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: { spec: { containers: [{ name: 'runner', image: IMAGE }] } },
  },
};

const HUB_REPO = 'example-org/axle';
const TENANT_REPO = 'example-org/canary-content';
const TENANT_POLICIES = parseTenantPolicies({
  canary: [{ repo: TENANT_REPO, paths: ['wiki/**', 'site/**'], ops: ['write'] }],
});
const HEAD_SHA = '11223344556677889900aabbccddeeff00112233';
const SECOND_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const RUN_ID = '00000000-0000-4000-8000-000000000123';
const OTHER_RUN_ID = '00000000-0000-4000-8000-000000000999';
const HUB_AGENT = { kind: 'hub-agent', persona: 'engineering', slug: 'hub' };
const TENANT_CALLER = { kind: 'tenant', slug: 'canary', persona: 'builder' };

const FAKE_GHP = `ghp_${'a'.repeat(36)}`;
const FAKE_SK = `sk-proj-${'b'.repeat(24)}`;
const FAKE_JWT = `eyJhbGciOiJIUzI1NiJ9.${'eyJzdWIiOiIxIn0'}.${'sig'.repeat(6)}`;

function makeLlmKeys(spendValue = 0.42) {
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

function makeRig(opts = {}) {
  const { auditRecord = true, spendValue = 0.42, reviews = null } = opts;
  const softwareFactory = Object.hasOwn(opts, 'softwareFactory')
    ? opts.softwareFactory
    : { enabled: true, evidenceLog: true };
  const pool = new MemPool();
  const audit = new FakeAudit();
  audit.objects = new FakeObjects();
  const kube = new FakeKube();
  const github = new FakeGitHubApp({ slug: 'axle-fleet' });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    reviews,
    llmKeys: makeLlmKeys(spendValue),
    jobTemplate: TEMPLATE,
    config: {
      namespace: 'runners',
      allowedRepos: [HUB_REPO],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantRepos: { canary: TENANT_REPO },
      tenantPolicies: TENANT_POLICIES,
      auditRecord,
      llm: { enabled: true, model: 'coder' },
      ...(softwareFactory !== undefined ? { softwareFactory } : {}),
    },
  });
  return { pool, audit, kube, github, runners };
}

test('assembleRunRecord computes rounded non-negative elapsedSeconds and omits it when timestamps are absent', () => {
  const opening = {
    runId: RUN_ID,
    runnerId: 'runner-1',
    checkpointShas: [],
    modelKeyAlias: null,
    finalSha: null,
    pullRequestNumber: null,
  };

  // No timestamps -> elapsedSeconds omitted so existing callers see identical shape.
  const noTs = assembleRunRecord(opening, [
    { event: 'runner.succeeded', data: { runId: RUN_ID, sha: HEAD_SHA } },
  ]);
  assert.equal('elapsedSeconds' in noTs, false);

  // Opening without terminal event -> elapsedSeconds omitted.
  const running = assembleRunRecord(opening, [
    { event: AUDIT_RECORD_EVENT, ts: '2026-10-01T10:00:00.000Z', data: { runId: RUN_ID } },
  ]);
  assert.equal('elapsedSeconds' in running, false);

  // Succeeded run: 125.6 seconds -> rounded to 126.
  const succeeded = assembleRunRecord(opening, [
    { event: AUDIT_RECORD_EVENT, ts: '2026-10-01T10:00:00.000Z', data: { runId: RUN_ID } },
    { event: 'runner.succeeded', ts: '2026-10-01T10:02:05.600Z', data: { runId: RUN_ID } },
  ]);
  assert.equal(succeeded.elapsedSeconds, 126);

  // Failed run using runner.created fallback timestamp.
  const failed = assembleRunRecord(opening, [
    { event: 'runner.created', ts: '2026-10-01T10:00:00.000Z', data: { runId: RUN_ID } },
    { event: 'runner.failed', ts: '2026-10-01T10:00:42.200Z', data: { runId: RUN_ID } },
  ]);
  assert.equal(failed.elapsedSeconds, 42);

  // Timed-out run.
  const timedOut = assembleRunRecord(opening, [
    { event: AUDIT_RECORD_EVENT, ts: '2026-10-01T10:00:00.000Z', data: { runId: RUN_ID } },
    { event: 'runner.timed-out', ts: '2026-10-01T10:30:00.000Z', data: { runId: RUN_ID } },
  ]);
  assert.equal(timedOut.elapsedSeconds, 1800);

  // Clock skew (end before start) clamps to 0, never negative.
  const skewed = assembleRunRecord(opening, [
    { event: AUDIT_RECORD_EVENT, ts: '2026-10-01T10:05:00.000Z', data: { runId: RUN_ID } },
    { event: 'runner.succeeded', ts: '2026-10-01T10:04:55.000Z', data: { runId: RUN_ID } },
  ]);
  assert.equal(skewed.elapsedSeconds, 0);
});

test('assembleRunRecord reports metered USD when metered and keeps unknown cost as "unknown", NEVER 0', () => {
  const opening = {
    runId: RUN_ID,
    runnerId: 'runner-1',
    checkpointShas: [],
    modelKeyAlias: null,
    finalSha: null,
    pullRequestNumber: null,
  };

  // 1. Metered LiteLLM key settlement -> numeric USD.
  const keyMetered = assembleRunRecord(opening, [
    {
      event: 'runner.llm-key-revoked',
      data: { runId: RUN_ID, alias: 'runner-1', spendUsd: 1.23456 },
    },
    { event: 'runner.succeeded', data: { runId: RUN_ID, sha: HEAD_SHA, spendUsd: 0.99 } },
  ]);
  assert.equal(keyMetered.costUsd, 1.2346, 'key settlement USD wins over self-reported spend');

  // 2. Metered spend reported on terminal event -> numeric USD.
  const reportedMetered = assembleRunRecord(opening, [
    { event: 'runner.succeeded', data: { runId: RUN_ID, sha: HEAD_SHA, spendUsd: 0.75 } },
  ]);
  assert.equal(reportedMetered.costUsd, 0.75);

  // 3. Zero spend on key revocation or terminal event -> MUST stay 'unknown', NEVER 0!
  const zeroKey = assembleRunRecord(opening, [
    { event: 'runner.llm-key-revoked', data: { runId: RUN_ID, spendUsd: 0 } },
    { event: 'runner.succeeded', data: { runId: RUN_ID, spendUsd: 0 } },
  ]);
  assert.equal(zeroKey.costUsd, 'unknown');
  assert.notEqual(zeroKey.costUsd, 0);

  // 4. Subscription coding turns with zero/null spend -> both costUsd and usage.cost stay 'unknown'.
  const subscription = assembleRunRecord(opening, [
    {
      event: 'runner.coding-turn',
      data: {
        runId: RUN_ID,
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      },
    },
    { event: 'runner.llm-key-revoked', data: { runId: RUN_ID, spendUsd: 0 } },
  ]);
  assert.equal(subscription.costUsd, 'unknown');
  assert.equal(subscription.usage.cost, 'unknown');
  assert.notEqual(subscription.costUsd, 0);
  assert.notEqual(subscription.usage.cost, 0);

  // 5. Missing spend -> 'unknown'.
  const missing = assembleRunRecord(opening, []);
  assert.equal(missing.costUsd, 'unknown');
});

test('Runners end-to-end records metered USD vs unknown and elapsedSeconds on ?run= record', async () => {
  // Metered run (key spend = 0.37)
  const meteredRig = makeRig({ spendValue: 0.37 });
  const input = validateRunnerInput(
    {
      repo: HUB_REPO,
      title: 'ledger: metered run',
      body: 'From card 301.',
      reason: 'card 301',
      task: { kind: 'llm', brief: 'Implement feature and verify.', verify: ['npm test'] },
    },
    { allowedRepos: [HUB_REPO], llmEnabled: true },
  );
  const rec = await meteredRig.runners.create(input, HUB_AGENT);
  const principal = { kind: 'runner', runnerId: rec.id, slug: rec.slug };
  await meteredRig.runners.claim(rec.id, principal);
  await meteredRig.runners.complete(
    rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${HUB_REPO}/pull/91`,
        number: 91,
        branch: rec.branch,
        sha: HEAD_SHA,
      },
    }),
    principal,
  );
  const meteredRecord = await meteredRig.runners.auditRecord({ runId: rec.task.runId });
  assert.equal(meteredRecord.costUsd, 0.37);
  assert.equal(typeof meteredRecord.elapsedSeconds, 'number');
  assert.ok(meteredRecord.elapsedSeconds >= 0);

  // Subscription / zero-key-spend run (key spend = 0) -> costUsd MUST stay 'unknown', never 0.
  const subRig = makeRig({ spendValue: 0 });
  const rec2 = await subRig.runners.create(input, HUB_AGENT);
  const principal2 = { kind: 'runner', runnerId: rec2.id, slug: rec2.slug };
  await subRig.runners.claim(rec2.id, principal2);
  await subRig.audit.append({
    slug: 'hub',
    event: 'runner.coding-turn',
    actor: 'runner',
    subject: rec2.id,
    data: {
      runId: rec2.task.runId,
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    },
  });
  await subRig.runners.complete(
    rec2.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${HUB_REPO}/pull/92`,
        number: 92,
        branch: rec2.branch,
        sha: HEAD_SHA,
      },
      spend_usd: 0,
    }),
    principal2,
  );
  const subRecord = await subRig.runners.auditRecord({ runId: rec2.task.runId });
  assert.equal(subRecord.costUsd, 'unknown');
  assert.equal(subRecord.usage.cost, 'unknown');
  assert.equal(typeof subRecord.elapsedSeconds, 'number');
});

test('preview push with evidenceLog on writes runner.preview-recorded keyed by runnerId and counts apart from card runs', async () => {
  const { audit, runners } = makeRig({
    softwareFactory: { enabled: true, evidenceLog: true },
    auditRecord: true,
  });

  // 1. One card PR run on canary.
  const cardInput = validateTenantRunnerInput(
    {
      title: 'wiki: update docs',
      body: 'Update wiki.',
      reason: 'card 401',
      owns: ['wiki/**'],
      task: { kind: 'llm', brief: 'Update wiki/index.md and verify.', verify: ['docs build'] },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const cardRun = await runners.create(cardInput, TENANT_CALLER, { slug: 'canary' });
  const cardPrincipal = { kind: 'runner', runnerId: cardRun.id, slug: 'canary' };
  await runners.claim(cardRun.id, cardPrincipal);
  await runners.complete(
    cardRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/15`,
        number: 15,
        branch: cardRun.branch,
        sha: HEAD_SHA,
      },
    }),
    cardPrincipal,
  );

  // 2. One direct site preview push (edit task, pullRequest: false, no card, no runId).
  const previewInput = validateTenantRunnerInput(
    {
      title: 'site: preview banner',
      body: 'Preview push.',
      reason: 'site preview',
      pullRequest: false,
      branch: previewBranch('canary'),
      owns: ['site/**'],
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'site/index.html', content: '<h1>Preview</h1>' }],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const prevRun = await runners.create(previewInput, TENANT_CALLER, { slug: 'canary' });
  const prevPrincipal = { kind: 'runner', runnerId: prevRun.id, slug: 'canary' };
  await runners.claim(prevRun.id, prevPrincipal);
  await runners.complete(
    prevRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      push: { sha: SECOND_SHA, ref: previewBranch('canary') },
    }),
    prevPrincipal,
  );

  // Verify append-only preview record keyed by runnerId.
  const previewEvents = audit.events.filter((e) => e.event === PREVIEW_RECORDED_EVENT);
  assert.equal(previewEvents.length, 1);
  assert.equal(previewEvents[0].slug, 'canary');
  assert.equal(previewEvents[0].subject, prevRun.id);
  assert.deepEqual(previewEvents[0].data, {
    kind: 'preview-push',
    runId: prevRun.id,
    runnerId: prevRun.id,
    repo: TENANT_REPO,
    ref: previewBranch('canary'),
    sha: SECOND_SHA,
  });

  // Readable via ?run=<runnerId>
  const previewRecord = await runners.auditRecord({ runId: prevRun.id, slug: 'canary' });
  assert.equal(previewRecord.kind, 'preview-push');
  assert.equal(previewRecord.runnerId, prevRun.id);
  assert.equal(previewRecord.finalSha, SECOND_SHA);
  assert.deepEqual(previewRecord.previewPush, {
    runnerId: prevRun.id,
    sha: SECOND_SHA,
    ref: previewBranch('canary'),
    repo: TENANT_REPO,
  });

  // Counted apart from card runs: total/succeeded/auditRecorded stay 1; previewPushes is 1.
  const metrics = await runners.metrics({ slug: 'canary' });
  assert.equal(metrics.total, 1, 'preview push must not inflate card run total');
  assert.equal(metrics.succeeded, 1, 'preview push must not inflate card run succeeded');
  assert.equal(metrics.auditRecorded, 1, 'preview push must not inflate auditRecorded');
  assert.equal(metrics.previewPushes, 1);
  assert.equal((await runners.metrics({ slug: 'other' })).previewPushes, 0);
});

test('preview push with flags off writes no runner.preview-recorded event and leaves metrics unchanged', async () => {
  for (const sf of [
    undefined,
    { enabled: false, evidenceLog: false },
    { enabled: true, evidenceLog: false },
    { enabled: false, evidenceLog: true },
  ]) {
    const { audit, runners } = makeRig({ softwareFactory: sf, auditRecord: false });
    const previewInput = validateTenantRunnerInput(
      {
        title: 'site: preview off',
        body: 'Preview push.',
        reason: 'site preview',
        pullRequest: false,
        branch: previewBranch('canary'),
        owns: ['site/**'],
        task: {
          kind: 'edit',
          ops: [{ op: 'write', path: 'site/index.html', content: '<p>Off</p>' }],
        },
      },
      { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
    );
    const prevRun = await runners.create(previewInput, TENANT_CALLER, { slug: 'canary' });
    const prevPrincipal = { kind: 'runner', runnerId: prevRun.id, slug: 'canary' };
    await runners.claim(prevRun.id, prevPrincipal);
    await runners.complete(
      prevRun.id,
      validateRunnerResultInput({
        status: 'succeeded',
        push: { sha: SECOND_SHA, ref: previewBranch('canary') },
      }),
      prevPrincipal,
    );
    assert.equal(
      audit.events.some((e) => e.event === PREVIEW_RECORDED_EVENT),
      false,
    );
    const metrics = await runners.metrics({ slug: 'canary' });
    assert.equal(metrics.total, 1, 'flags off preserves today total');
    assert.equal(metrics.previewPushes, 0);
  }
});

test('buildCheckResultsEvent and validatePreviewPush enforce allowlists, bounds, and N2 secret rejection', () => {
  assert.equal(CHECK_RESULTS_EVENT, 'runner.check-results');
  assert.equal(PREVIEW_RECORDED_EVENT, 'runner.preview-recorded');

  const built = buildCheckResultsEvent({
    runId: RUN_ID,
    runnerId: 'runner-1',
    sha: HEAD_SHA.toUpperCase(),
    checks: [
      {
        name: 'ci / test',
        conclusion: 'SUCCESS',
        runId: 10042,
        output: 'RAW-LOG-MUST-NOT-PERSIST',
        token: FAKE_GHP,
      },
      {
        name: 'lint / biome',
        state: 'failure',
        checkRunId: '10043',
        brief: 'BRIEF-MUST-NOT-PERSIST',
      },
      {
        name: 'axle/independent-review',
        state: 'success',
      },
    ],
    extraSecret: FAKE_SK,
    modelKeyAlias: 'secret-alias',
  });
  assert.deepEqual(built, {
    runId: RUN_ID,
    runnerId: 'runner-1',
    sha: HEAD_SHA,
    checks: [
      { name: 'ci / test', conclusion: 'success', runId: '10042' },
      { name: 'lint / biome', conclusion: 'failure', runId: '10043' },
      { name: 'axle/independent-review', conclusion: 'success', runId: null },
    ],
  });
  const dumped = JSON.stringify(built);
  assert.equal(dumped.includes('RAW-LOG'), false);
  assert.equal(dumped.includes('BRIEF-MUST-NOT-PERSIST'), false);
  assert.equal(dumped.includes('secret-alias'), false);
  assert.equal(dumped.includes('ghp_'), false);
  assert.equal(dumped.includes('sk-'), false);

  // Bounded at MAX_CHECK_RESULTS.
  const many = Array.from({ length: MAX_CHECK_RESULTS + 20 }, (_, i) => ({
    name: `chk-${i}`,
    conclusion: 'success',
    runId: String(i + 1),
  }));
  const bounded = buildCheckResultsEvent({
    runId: RUN_ID,
    runnerId: 'runner-1',
    sha: HEAD_SHA,
    checks: many,
  });
  assert.equal(bounded.checks.length, MAX_CHECK_RESULTS);

  // Rejects empty, pending, secret-bearing, malformed, and never throws.
  for (const bad of [
    null,
    {},
    { runId: RUN_ID, sha: 'not-a-sha', checks: [{ name: 'ci', conclusion: 'success' }] },
    { runId: RUN_ID, sha: HEAD_SHA, checks: [] },
    { runId: RUN_ID, sha: HEAD_SHA, checks: [{ name: 'ci', conclusion: 'pending' }] },
    { runId: RUN_ID, sha: HEAD_SHA, checks: [{ name: FAKE_GHP, conclusion: 'success' }] },
    {
      runId: RUN_ID,
      sha: HEAD_SHA,
      checks: [{ name: 'ci', conclusion: 'success', runId: `Bearer ${FAKE_JWT}` }],
    },
    { runId: FAKE_SK, sha: HEAD_SHA, checks: [{ name: 'ci', conclusion: 'success' }] },
    { sha: HEAD_SHA, checks: [{ name: 'ci', conclusion: 'success' }] },
  ]) {
    assert.equal(buildCheckResultsEvent(bad), null);
  }
  const throwing = {
    get sha() {
      throw new Error('boom');
    },
  };
  assert.equal(buildCheckResultsEvent(throwing), null);
  assert.equal(validateCheckResults(throwing), null);
  assert.equal(validatePreviewPush(throwing), null);
  assert.equal(
    buildPreviewPushEvent({ runnerId: 'r-1', sha: 'bad-sha', repo: HUB_REPO, ref: 'main' }),
    null,
  );
  assert.equal(
    buildPreviewPushEvent({ runnerId: FAKE_GHP, sha: HEAD_SHA, repo: HUB_REPO, ref: 'main' }),
    null,
  );
});

test('assembleRunRecord folds runner.check-results into record.checkResults and omits it when absent', () => {
  const opening = {
    runId: RUN_ID,
    runnerId: 'runner-1',
    checkpointShas: [],
    modelKeyAlias: null,
    finalSha: null,
    pullRequestNumber: null,
  };

  // Absent (or belongs to another run) -> omitted.
  const withoutChecks = assembleRunRecord(opening, [
    {
      event: CHECK_RESULTS_EVENT,
      data: buildCheckResultsEvent({
        runId: OTHER_RUN_ID,
        runnerId: 'runner-other',
        sha: HEAD_SHA,
        checks: [{ name: 'ci', conclusion: 'success', runId: '55' }],
      }),
    },
  ]);
  assert.equal('checkResults' in withoutChecks, false);

  // Matching event -> folded; later malformed event does not overwrite.
  const withChecks = assembleRunRecord(opening, [
    {
      event: CHECK_RESULTS_EVENT,
      data: {
        ...buildCheckResultsEvent({
          runId: RUN_ID,
          runnerId: 'runner-1',
          sha: HEAD_SHA,
          checks: [
            { name: 'ci / unit', conclusion: 'success', runId: '9001' },
            { name: 'lint', conclusion: 'neutral', runId: '9002' },
          ],
        }),
        logs: 'MUST-NOT-FOLD',
      },
    },
    {
      event: CHECK_RESULTS_EVENT,
      data: { runId: RUN_ID, sha: HEAD_SHA, checks: [{ name: 'bad', conclusion: 'pending' }] },
    },
  ]);
  assert.deepEqual(withChecks.checkResults, {
    sha: HEAD_SHA,
    checks: [
      { name: 'ci / unit', conclusion: 'success', runId: '9001' },
      { name: 'lint', conclusion: 'neutral', runId: '9002' },
    ],
  });
  assert.equal(JSON.stringify(withChecks).includes('MUST-NOT-FOLD'), false);
});

test('reviews.js emits runner.check-results when ready runner PR checks conclude (flags on), dedupes per sha, and skips when flags off / draft / pending / manual', async () => {
  const makeReviewRig = (opts = {}) => {
    const {
      draft = false,
      checksResponse = {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['ci / test', 'lint'],
        outcomes: [
          { name: 'ci / test', kind: 'check', state: 'success', runId: '701' },
          { name: 'lint', kind: 'check', state: 'success', runId: '702' },
        ],
      },
    } = opts;
    const softwareFactory = Object.hasOwn(opts, 'softwareFactory')
      ? opts.softwareFactory
      : { enabled: true, evidenceLog: true };
    const pool = new MemPool();
    const audit = new FakeAudit();
    audit.objects = new FakeObjects();
    const github = new FakeGitHubApp({
      files: ['docs/guide.md'],
      slug: 'axle-fleet',
      prAuthor: 'axle-fleet[bot]',
    });
    github.pulls = {
      [`${HUB_REPO}#42`]: {
        state: 'open',
        merged: false,
        draft,
        headSha: HEAD_SHA,
        headRef: 'card/42',
        baseRef: 'main',
      },
    };
    github.commitChecks = async () => checksResponse;
    github.mergePullRequest = async () => ({ sha: HEAD_SHA });
    github.listPullRequestReviews = async () => [];
    const policy = { paths: ['docs/**'], method: 'squash', waitSeconds: 0 };
    const reviews = new Reviews({
      pool,
      audit,
      github,
      config: {
        hubSlug: 'hub',
        auto: false,
        routinePaths: ['docs/**'],
        autoMerge: { [HUB_REPO]: policy },
        mergePollSeconds: 0,
        ...(softwareFactory !== undefined ? { softwareFactory } : {}),
      },
    });
    return { pool, audit, github, reviews, policy };
  };

  // Seed a runner row with runId + review row and approve it -> autoMerge runs.
  const runAutoMerge = async (opts, { runnerId = 'runner-42', withRunId = true } = {}) => {
    const rig = makeReviewRig(opts);
    if (runnerId) {
      rig.pool.tables.runners.push({
        id: runnerId,
        slug: 'hub',
        requester: 'hub-agent:engineering',
        repo: HUB_REPO,
        branch: 'card/42',
        task: withRunId ? { kind: 'llm', runId: RUN_ID } : { kind: 'llm' },
        status: 'succeeded',
        created_at: new Date('2026-10-01T10:00:00Z'),
      });
    }
    const review = {
      id: 'rev-42',
      runnerId,
      slug: 'hub',
      repo: HUB_REPO,
      prNumber: 42,
      prUrl: `https://github.com/${HUB_REPO}/pull/42`,
      routine: true,
      status: 'approved',
      headSha: HEAD_SHA,
      createdAt: new Date('2026-10-01T10:01:00Z'),
    };
    rig.pool.tables.reviews.push({
      id: review.id,
      runner_id: runnerId,
      slug: 'hub',
      repo: HUB_REPO,
      pr_number: 42,
      pr_url: review.prUrl,
      routine: true,
      status: 'approved',
      head_sha: HEAD_SHA,
      created_at: review.createdAt,
    });
    await rig.reviews.autoMerge(review, rig.policy);
    return { ...rig, review };
  };

  // 1. Flags on, ready runner PR, passing checks conclude -> 1 runner.check-results event + folds into assembleRunRecord.
  const ok = await runAutoMerge({ softwareFactory: { enabled: true, evidenceLog: true } });
  const events = ok.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, {
    runId: RUN_ID,
    runnerId: 'runner-42',
    sha: HEAD_SHA,
    checks: [
      { name: 'ci / test', conclusion: 'success', runId: '701' },
      { name: 'lint', conclusion: 'success', runId: '702' },
    ],
  });
  // Calling recordCheckResults again for the same (runnerId, sha) is deduplicated.
  assert.equal(
    await ok.reviews.recordCheckResults(ok.review, {
      sha: HEAD_SHA,
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        outcomes: [{ name: 'ci / test', state: 'success', runId: '701' }],
      },
      draft: false,
    }),
    false,
  );
  assert.equal(ok.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT).length, 1);

  // Folding into assembleRunRecord returns the exact checkResults.
  const folded = assembleRunRecord(
    { runId: RUN_ID, runnerId: 'runner-42', checkpointShas: [] },
    ok.audit.events,
  );
  assert.deepEqual(folded.checkResults, {
    sha: HEAD_SHA,
    checks: [
      { name: 'ci / test', conclusion: 'success', runId: '701' },
      { name: 'lint', conclusion: 'success', runId: '702' },
    ],
  });

  // 2. Failing checks that conclude are also recorded!
  const failed = await runAutoMerge({
    softwareFactory: { enabled: true, evidenceLog: true },
    checksResponse: {
      pending: 0,
      failed: 1,
      total: 2,
      names: ['ci / test', 'lint'],
      outcomes: [
        { name: 'ci / test', kind: 'check', state: 'failure', runId: '801' },
        { name: 'lint', kind: 'check', state: 'success', runId: '802' },
      ],
    },
  });
  const failedEvents = failed.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT);
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].data.checks[0].conclusion, 'failure');

  // 3. Pending checks (not concluded) -> NOT recorded.
  const pending = await runAutoMerge({
    softwareFactory: { enabled: true, evidenceLog: true },
    checksResponse: {
      pending: 1,
      failed: 0,
      total: 1,
      names: ['ci / test'],
      outcomes: [{ name: 'ci / test', kind: 'check', state: 'pending', runId: '901' }],
    },
  });
  assert.equal(pending.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT).length, 0);

  // 4. Draft PR -> NOT recorded.
  const draftRun = await runAutoMerge({
    softwareFactory: { enabled: true, evidenceLog: true },
    draft: true,
  });
  assert.equal(draftRun.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT).length, 0);

  // 5. Manual (non-runner) PR -> NOT recorded.
  const manual = await runAutoMerge(
    { softwareFactory: { enabled: true, evidenceLog: true } },
    { runnerId: null },
  );
  assert.equal(manual.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT).length, 0);

  // 6. Flags off -> ZERO runner.check-results events.
  for (const sf of [
    undefined,
    { enabled: false, evidenceLog: false },
    { enabled: true, evidenceLog: false },
    { enabled: false, evidenceLog: true },
  ]) {
    const off = await runAutoMerge({ softwareFactory: sf });
    assert.equal(off.audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT).length, 0);
  }
});

test('reviews.sweepTenantReady records runner.check-results when marking a green tenant runner PR ready', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHubApp({ slug: 'axle-fleet' });
  github.pulls = {
    [`${TENANT_REPO}#7`]: {
      state: 'open',
      merged: false,
      draft: true,
      headSha: HEAD_SHA,
    },
  };
  github.commitChecks = async () => ({
    pending: 0,
    failed: 0,
    total: 1,
    names: ['site / build'],
    outcomes: [{ name: 'site / build', kind: 'check', state: 'success', runId: '55501' }],
  });
  github.markPullRequestReady = async () => ({ ready: true });

  pool.tables.runners.push({
    id: 'runner-tenant-7',
    slug: 'canary',
    repo: TENANT_REPO,
    task: { kind: 'llm', runId: RUN_ID },
    created_at: new Date(),
  });
  pool.tables.reviews.push({
    id: 'rev-tenant-7',
    runner_id: 'runner-tenant-7',
    slug: 'canary',
    repo: TENANT_REPO,
    pr_number: 7,
    pr_url: `https://github.com/${TENANT_REPO}/pull/7`,
    routine: true,
    status: 'pending',
    head_sha: HEAD_SHA,
    created_at: new Date(),
  });

  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantReadyRepos: new Set([`canary ${TENANT_REPO}`]),
      softwareFactory: { enabled: true, evidenceLog: true },
    },
  });

  const out = await reviews.sweepTenantReady();
  assert.equal(out.marked, 1);
  const ev = audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].slug, 'canary');
  assert.deepEqual(ev[0].data, {
    runId: RUN_ID,
    runnerId: 'runner-tenant-7',
    sha: HEAD_SHA,
    checks: [{ name: 'site / build', conclusion: 'success', runId: '55501' }],
  });
});

test('real GitHubClient.commitChecks feeds non-null check-run and commit-status ids into runner.check-results', async () => {
  const now = 1_700_000_000_000;
  const jsonResponse = (body) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  });
  const realGithub = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl: async (url) => {
      const requestUrl = new URL(String(url));
      if (requestUrl.pathname.endsWith('/check-runs')) {
        return jsonResponse({
          check_runs: [
            { id: 90101, name: 'ci / test', status: 'completed', conclusion: 'success' },
            { id: 90102, name: 'lint / biome', status: 'completed', conclusion: 'neutral' },
          ],
        });
      }
      if (requestUrl.pathname.endsWith('/actions/runs')) {
        return jsonResponse({ workflow_runs: [] });
      }
      if (requestUrl.pathname.endsWith('/status')) {
        return jsonResponse({
          statuses: [{ id: 80201, context: 'axle/independent-review', state: 'success' }],
        });
      }
      return jsonResponse({});
    },
  });
  realGithub.installation = { token: 'ghs_cached', exp: now + 120_000 };

  const pool = new MemPool();
  const audit = new FakeAudit();
  const github = new FakeGitHubApp({
    files: ['docs/guide.md'],
    slug: 'axle-fleet',
    prAuthor: 'axle-fleet[bot]',
  });
  github.pulls = {
    [`${HUB_REPO}#48`]: {
      state: 'open',
      merged: false,
      draft: false,
      headSha: HEAD_SHA,
      headRef: 'card/48',
      baseRef: 'main',
    },
  };
  github.commitChecks = (repo, sha) => realGithub.commitChecks(repo, sha);
  github.mergePullRequest = async () => ({ sha: HEAD_SHA });
  github.listPullRequestReviews = async () => [];

  pool.tables.runners.push({
    id: 'runner-48',
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: HUB_REPO,
    branch: 'card/48',
    task: { kind: 'llm', runId: RUN_ID },
    status: 'succeeded',
    created_at: new Date('2026-10-01T10:00:00Z'),
  });
  const review = {
    id: 'rev-48',
    runnerId: 'runner-48',
    slug: 'hub',
    repo: HUB_REPO,
    prNumber: 48,
    prUrl: `https://github.com/${HUB_REPO}/pull/48`,
    routine: true,
    status: 'approved',
    headSha: HEAD_SHA,
    createdAt: new Date('2026-10-01T10:01:00Z'),
  };
  pool.tables.reviews.push({
    id: review.id,
    runner_id: review.runnerId,
    slug: 'hub',
    repo: HUB_REPO,
    pr_number: 48,
    pr_url: review.prUrl,
    routine: true,
    status: 'approved',
    head_sha: HEAD_SHA,
    created_at: review.createdAt,
  });

  const policy = { paths: ['docs/**'], method: 'squash', waitSeconds: 0 };
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      auto: false,
      routinePaths: ['docs/**'],
      autoMerge: { [HUB_REPO]: policy },
      mergePollSeconds: 0,
      softwareFactory: { enabled: true, evidenceLog: true },
    },
  });

  await reviews.autoMerge(review, policy);

  const events = audit.events.filter((e) => e.event === CHECK_RESULTS_EVENT);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, {
    runId: RUN_ID,
    runnerId: 'runner-48',
    sha: HEAD_SHA,
    checks: [
      { name: 'ci / test', conclusion: 'success', runId: '90101' },
      { name: 'lint / biome', conclusion: 'neutral', runId: '90102' },
      { name: 'axle/independent-review', conclusion: 'success', runId: '80201' },
    ],
  });
});

test('audit.eventsForRun and ?run=<runnerId> resolve an llm preview push when task.runId !== runnerId', async () => {
  const { audit, runners } = makeRig({
    softwareFactory: { enabled: true, evidenceLog: true },
    auditRecord: true,
  });

  const llmPreviewInput = validateTenantRunnerInput(
    {
      title: 'site: llm preview update',
      body: 'Update site preview.',
      reason: 'card 505',
      pullRequest: false,
      branch: previewBranch('canary'),
      owns: ['site/**'],
      task: {
        kind: 'llm',
        brief: 'Update site/index.html for preview and verify it builds.',
        verify: ['preview builds'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const prevRun = await runners.create(llmPreviewInput, TENANT_CALLER, { slug: 'canary' });
  assert.ok(prevRun.task.runId, 'auditRecord=true assigns task.runId on llm preview push');
  assert.notEqual(prevRun.task.runId, prevRun.id, 'task.runId differs from runnerId');

  const prevPrincipal = { kind: 'runner', runnerId: prevRun.id, slug: 'canary' };
  await runners.claim(prevRun.id, prevPrincipal);
  await runners.complete(
    prevRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      push: { sha: SECOND_SHA, ref: previewBranch('canary') },
    }),
    prevPrincipal,
  );

  // Querying by runnerId (?run=<runnerId>) must find the preview push record even when task.runId !== runnerId.
  const byRunnerId = await runners.auditRecord({ runId: prevRun.id, slug: 'canary' });
  assert.equal(byRunnerId.kind, 'preview-push');
  assert.equal(byRunnerId.runnerId, prevRun.id);
  assert.equal(byRunnerId.runId, prevRun.task.runId);
  assert.equal(byRunnerId.finalSha, SECOND_SHA);
  assert.deepEqual(byRunnerId.previewPush, {
    runnerId: prevRun.id,
    sha: SECOND_SHA,
    ref: previewBranch('canary'),
    repo: TENANT_REPO,
  });

  // Querying by task.runId still works and returns the same preview push details.
  const byRunId = await runners.auditRecord({ runId: prevRun.task.runId, slug: 'canary' });
  assert.equal(byRunId.kind, 'preview-push');
  assert.equal(byRunId.runnerId, prevRun.id);
  assert.equal(byRunId.finalSha, SECOND_SHA);
  assert.deepEqual(byRunId.previewPush, byRunnerId.previewPush);

  // Cross-tenant isolation holds when querying by runnerId.
  await assert.rejects(
    runners.auditRecord({ runId: prevRun.id, slug: 'other' }),
    (err) => err.status === 404,
  );

  // Also verify real AuditStream.eventsForRun SQL matches runner.preview-recorded by runnerId and scopes slug on both OR branches.
  const queries = [];
  const rows = audit.events.map((e, idx) => ({ id: `ev-${idx}`, ...e }));
  const spyPool = {
    async query(sql, args) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, args: [...args] });
      assert.match(
        normalized,
        /WHERE \(data->>'runId' = \$1 OR \(event = 'runner\.preview-recorded' AND data->>'runnerId' = \$1\)\)/,
      );
      const idArg = args[0];
      const slugArg = normalized.includes('AND slug = $2') ? args[1] : null;
      return {
        rows: rows.filter(
          (r) =>
            (r.data?.runId === idArg ||
              (r.event === PREVIEW_RECORDED_EVENT && r.data?.runnerId === idArg)) &&
            (!slugArg || r.slug === slugArg),
        ),
      };
    },
  };
  const realAudit = new AuditStream({ pool: spyPool, objects: null, bucketTemplate: '' });
  const matched = await realAudit.eventsForRun(prevRun.id, { slug: 'canary' });
  assert.equal(matched.length, 1);
  assert.equal(matched[0].event, PREVIEW_RECORDED_EVENT);
  assert.equal(matched[0].data.runnerId, prevRun.id);
  assert.match(queries.at(-1).sql, /AND slug = \$2 ORDER BY ts ASC, id ASC$/);
  const wrongSlug = await realAudit.eventsForRun(prevRun.id, { slug: 'other' });
  assert.equal(wrongSlug.length, 0);
});

test('L217/L401: lane fields persist on runners, fold into metrics.builds alongside site preview builds, and keep unknown spend null', async () => {
  const { audit, runners } = makeRig({
    softwareFactory: { enabled: true, evidenceLog: true },
    auditRecord: true,
    spendValue: 0,
  });

  // 1. Wiki/coding run with explicit lane fields on subscription path.
  const codingInput = validateTenantRunnerInput(
    {
      title: 'wiki: add onboarding guide',
      body: 'Onboarding guide.',
      reason: 'card 610',
      card: 'https://boards.example.test/cards/610',
      target: 'wiki',
      track: 'quick',
      build_id: 'bld-610',
      owns: ['wiki/**'],
      task: { kind: 'llm', brief: 'Write wiki/onboarding.md and verify.', verify: ['docs build'] },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const run = await runners.create(codingInput, TENANT_CALLER, { slug: 'canary' });
  const principal = { kind: 'runner', runnerId: run.id, slug: 'canary' };
  await runners.claim(run.id, principal);
  await audit.append({
    slug: 'canary',
    event: 'runner.coding-turn',
    actor: 'runner',
    subject: run.id,
    data: {
      runId: run.task.runId,
      usage: {
        prompt_tokens: 400,
        completion_tokens: 150,
        total_tokens: 550,
        cache_read_input_tokens: 1200,
        cache_creation_input_tokens: 300,
      },
    },
  });
  await runners.complete(
    run.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/61`,
        number: 61,
        branch: run.branch,
        sha: HEAD_SHA,
      },
      spend_usd: 0,
    }),
    principal,
  );

  // 2. Site preview push lands in ledger with target: 'site' and unknown spend null.
  const previewInput = validateTenantRunnerInput(
    {
      title: 'site: update footer',
      body: 'Update footer.',
      reason: 'site preview',
      pullRequest: false,
      branch: previewBranch('canary'),
      owns: ['site/**'],
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'site/footer.html', content: '<footer>ok</footer>' }],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const prev = await runners.create(previewInput, TENANT_CALLER, { slug: 'canary' });
  const prevPrincipal = { kind: 'runner', runnerId: prev.id, slug: 'canary' };
  await runners.claim(prev.id, prevPrincipal);
  await runners.complete(
    prev.id,
    validateRunnerResultInput({
      status: 'succeeded',
      push: { sha: SECOND_SHA, ref: previewBranch('canary') },
    }),
    prevPrincipal,
  );

  const rec = await runners.auditRecord({ runId: run.task.runId, slug: 'canary' });
  assert.equal(rec.buildId, 'bld-610');
  assert.equal(rec.target, 'wiki');
  assert.equal(rec.track, 'quick');
  assert.equal(rec.outcome, 'succeeded');
  assert.equal(rec.costUsd, 'unknown');

  const metrics = await runners.metrics({ slug: 'canary' });
  assert.equal(metrics.builds.usageScope, 'runner_only');
  assert.equal(metrics.builds.totalBuilds, 2);
  const wikiBuild = metrics.builds.builds.find((b) => b.buildId === 'bld-610');
  assert.equal(wikiBuild.spendUsd, null);
  assert.deepEqual(wikiBuild.tokens, { input: 400, cacheRead: 1200, cacheWrite: 300, output: 150 });
  const siteBuild = metrics.builds.builds.find((b) => b.target === 'site');
  assert.ok(siteBuild);
  assert.equal(siteBuild.spendUsd, null);
  assert.equal(siteBuild.outcome, 'succeeded');
});
