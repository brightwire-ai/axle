// Work-Topology units 5 & 7 (WT F14, F18, F19) + Spoke Build Lane Phase 2 unit L219 (PL F11):
// Bounded correction-context assembly and machine-enforced check-fix loop on hub and tenant routes.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import {
  buildCorrectionContext,
  CHECKFIX_EVENTS,
  CheckFixLoop,
  decideCheckFixAction,
  evaluateSpendWarnings,
  resolveCheckFixBranch,
  STOP_REASONS,
} from '../src/checkfix.js';
import { loadConfig } from '../src/config.js';
import { GitHubClient } from '../src/github.js';
import { Reviews } from '../src/reviews.js';
import { parseRepoPolicies, parseTenantPolicies, Runners } from '../src/runners.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const HUB_REPO = 'example-org/platform';
const ACME_REPO = 'example-org/acme-content';
const OTHER_REPO = 'example-org/other-content';
const SHA_1 = 'a'.repeat(40);
const SHA_2 = 'b'.repeat(40);
const SHA_3 = 'c'.repeat(40);
const SHA_4 = 'd'.repeat(40);

// Synthetic secret-shaped values constructed at runtime so gitleaks never flags fixtures.
function synthSecrets() {
  const jwt = [
    ['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''),
    ['eyJ', 'zdWIiOiJ0ZXN0In0'].join(''),
    ['c2ln', 'bmF0dXJlMTIzNDU2'].join(''),
  ].join('.');
  const gh = ['ghp', '_', 'a'.repeat(36)].join('');
  const api = ['sk', '-ant-', 'b'.repeat(28)].join('');
  const ax = ['axt', '_acme_', 'c'.repeat(24)].join('');
  const bearer = ['Bearer', ' ', 'd'.repeat(20)].join('');
  return { jwt, gh, api, ax, bearer };
}

class CheckFixGitHub extends FakeGitHubApp {
  constructor(o = {}) {
    super({ files: ['dashboards/revenue.json'], ...o });
    this.checksBySha = o.checksBySha || {};
    this.prByKey = o.prByKey || {};
    this.rerunCalls = [];
    this.rerunFailWith = o.rerunFailWith || null;
    this.rerunReturns = o.rerunReturns || null;
  }
  async pullRequest(repo, number) {
    const custom = this.prByKey[`${repo}#${number}`];
    if (custom) return custom;
    return {
      number,
      title: `PR ${number}`,
      body: '',
      author: this.prAuthor,
      state: 'open',
      merged: false,
      draft: true,
      headSha: SHA_1,
      headRef: `card/${number}`,
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }
  async commitChecks(repo, sha) {
    return (
      this.checksBySha[`${repo}@${sha}`] ||
      this.checksBySha[sha] || {
        pending: 0,
        failed: 0,
        total: 0,
        superseded: 0,
        names: [],
        outcomes: [],
      }
    );
  }
  async rerunFailedJobs(repo, opts = {}) {
    this.rerunCalls.push({ repo, ...opts });
    if (this.rerunFailWith) throw this.rerunFailWith;
    if (this.rerunReturns) return this.rerunReturns;
    return { rerun: true, runIds: ['9001'], count: 1 };
  }
}

function makeTempTemplate() {
  const dir = mkdtempSync(join(tmpdir(), 'axle-checkfix-'));
  const file = join(dir, 'job.json');
  writeFileSync(
    file,
    JSON.stringify({
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: { name: 'runner', namespace: 'runners', labels: {} },
      spec: {
        template: {
          spec: {
            restartPolicy: 'Never',
            containers: [{ name: 'runner', image: 'example.test/runner:test', env: [] }],
          },
        },
      },
    }),
  );
  return { dir, file };
}

async function buildHttpHarness({
  github = new CheckFixGitHub(),
  checkfixEnabled = true,
  checkfixConfig = {},
} = {}) {
  const tpl = makeTempTemplate();
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantPaths: ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
    },
  });
  const tenantReposJson = JSON.stringify({
    acme: [{ repo: ACME_REPO, paths: ['dashboards/**', 'wiki/**'], ops: ['write'] }],
    other: [{ repo: OTHER_REPO, paths: ['dashboards/**', 'wiki/**'], ops: ['write'] }],
  });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    reviews,
    config: {
      jobTemplatePath: tpl.file,
      namespace: 'runners',
      allowedRepos: [HUB_REPO, ACME_REPO, OTHER_REPO],
      repoPolicies: parseRepoPolicies(
        JSON.stringify({ [HUB_REPO]: { paths: ['services/**', 'docs/**'], ops: ['write'] } }),
      ),
      tenantRepos: { acme: ACME_REPO, other: OTHER_REPO },
      tenantPolicies: parseTenantPolicies(tenantReposJson),
      hubSlug: 'hub',
      llm: { enabled: true, model: 'coder', proxyUrl: 'http://llm-proxy.test' },
    },
  });
  const checkfix = new CheckFixLoop({
    pool,
    audit,
    github,
    reviews,
    runners,
    config: {
      enabled: checkfixEnabled,
      hubSlug: 'hub',
      ...checkfixConfig,
    },
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const tokens = new Tokens({
    pool,
    audit,
    gcp: null,
    secretTemplate: 'tenant--{slug}--CONTROL_API_TOKEN',
    tenants,
    hubSlug: 'hub',
  });
  const HUB = 'H'.repeat(48);
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens,
    audit,
    breakglass: {},
    runners,
    reviews,
    checkfix,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: (h) => tokens.lookup(h),
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, init = {}, persona = '') =>
    fetch(base + path, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(persona ? { 'x-axle-persona': persona } : {}),
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  const mintTenant = async (slug) =>
    (
      await (
        await call(`/api/tenants/${slug}/tokens`, HUB, {
          method: 'POST',
          body: { return: true, storeInSecretManager: false },
        })
      ).json()
    ).token;
  const mintHubAgent = async (persona, role) =>
    (
      await (
        await call('/api/tokens', HUB, {
          method: 'POST',
          body: {
            kind: 'hub-agent',
            persona,
            role,
            return: true,
            storeInSecretManager: false,
          },
        })
      ).json()
    ).token;
  const close = () => {
    server.close();
    rmSync(tpl.dir, { recursive: true, force: true });
  };
  return {
    pool,
    audit,
    kube,
    github,
    reviews,
    runners,
    checkfix,
    HUB,
    server,
    call,
    mintTenant,
    mintHubAgent,
    close,
  };
}

function seedRunnerRow(pool, row) {
  pool.tables.runners.push({
    id: row.id,
    slug: row.slug,
    requester:
      row.requester || (row.slug === 'hub' ? 'hub-agent:main' : `tenant:${row.slug}/builder`),
    repo: row.repo,
    base: row.base || 'main',
    branch: row.branch,
    title: row.title || 'Add revenue dashboard',
    body: row.body || 'Initial brief',
    task: row.task || {
      kind: 'llm',
      brief: 'Build dashboard',
      verify: ['npm test'],
      paths: ['dashboards/**'],
    },
    reason: row.reason || 'card dispatch',
    ticket: row.ticket || '',
    review: true,
    pull_request: true,
    status: row.status || 'succeeded',
    job_name: `runner-${row.id.slice(0, 8)}`,
    result: row.result || { report: 'Initial run opened draft PR' },
    pr: row.pr || null,
    created_at: new Date(),
    completed_at: new Date(),
    card: row.card || null,
    card_id: row.cardId || null,
    budget_usd: row.budgetUsd ?? 5,
    timeout_seconds: row.timeoutSeconds ?? 1800,
    tier: row.tier || 'budget',
    owns: row.owns || [],
    dispatch_generation: row.dispatchGeneration || 1,
    dispatch_owner: row.dispatchOwner || 'main',
    supersedes_runner_id: null,
    check_fix_rounds: row.checkFixRounds || 0,
    continuations: 0,
    question: null,
    build_id: row.buildId || null,
    parent_run_id: row.parentRunId || null,
    review_id: row.reviewId || null,
    target: row.target || 'dashboard',
    track: row.track || 'quick',
    coder_runs: 1,
    change_rounds: 0,
    elapsed_ms: 12_000,
    outcome: row.status || 'succeeded',
  });
}

test('WT Unit 5: buildCorrectionContext bounds size, preserves branch, redacts secrets, and never dumps chat/card history', () => {
  const s = synthSecrets();
  const hugeChecks = Array.from({ length: 18 }, (_, i) => ({
    name: `check-${i + 1}`,
    kind: 'check',
    conclusion: 'failure',
    url: `https://github.com/example-org/acme-content/runs/${100 + i}?token=${s.gh}`,
    title: `Failure ${i + 1} with ${s.api}`,
    summary: `Error detail ${i + 1} ${s.jwt} ${s.bearer} ${'x'.repeat(250)}`,
  }));
  const hugeFindings = Array.from({ length: 15 }, (_, i) => ({
    file: `dashboards/file-${i}.json`,
    line: String(10 + i),
    problem: `Missing column with secret ${s.ax}`,
    requiredChange: `Fix column name (never log ${s.gh})`,
  }));

  const ctx = buildCorrectionContext(
    {
      pr: {
        number: 42,
        headRef: 'card/42',
        url: 'https://github.com/example-org/acme-content/pull/42',
        headSha: SHA_1,
      },
      previousRun: {
        id: 'run-prev-1',
        status: 'succeeded',
        dispatchGeneration: 1,
        branch: 'card/42',
        cardId: '42',
        result: {
          spendUsd: 1.45,
          report: `Opened PR with token ${s.gh} and ${s.jwt}\n${'line\n'.repeat(100)}`,
        },
      },
      failedChecks: hugeChecks,
      findings: hugeFindings,
      checkFixRound: 1,
      // Forbidden raw history fields must be completely ignored.
      transcript: 'SECRET_TRANSCRIPT_DO_NOT_INCLUDE',
      chatHistory: ['SECRET_CHAT_HISTORY_DO_NOT_INCLUDE'],
      cardHistory: ['SECRET_CARD_HISTORY_DO_NOT_INCLUDE'],
      comments: ['SECRET_COMMENTS_DO_NOT_INCLUDE'],
      messages: ['SECRET_MESSAGES_DO_NOT_INCLUDE'],
    },
    { maxChars: 1800, maxLines: 45, maxChecks: 6, maxFindings: 5 },
  );

  assert.equal(ctx.branch, 'card/42');
  assert.equal(ctx.headSha, SHA_1);
  assert.equal(ctx.prNumber, 42);
  assert.equal(ctx.generation, 2);
  assert.equal(ctx.checkFixRound, 1);
  assert.equal(ctx.failedChecks.length, 6);
  assert.equal(ctx.findings.length, 5);
  assert.equal(ctx.truncated, true);
  assert.ok(ctx.stats.chars <= 1800, `expected <= 1800 chars, got ${ctx.stats.chars}`);
  assert.ok(ctx.stats.lines <= 45, `expected <= 45 lines, got ${ctx.stats.lines}`);
  assert.ok(ctx.redactions.total > 0, 'expected secret redactions to be counted');

  // Exact branch instruction + check/finding presence.
  assert.match(ctx.text, /Check out existing branch `card\/42`/);
  assert.match(ctx.text, /check-1/);
  assert.match(ctx.text, /dashboards\/file-0\.json:10/);
  assert.match(ctx.text, /run-prev-1/);

  // URL query tokens stripped, zero secret values survive.
  assert.equal(ctx.failedChecks[0].url, 'https://github.com/example-org/acme-content/runs/100');
  for (const leak of [s.jwt, s.gh, s.api, s.ax, s.bearer]) {
    assert.equal(ctx.text.includes(leak), false, 'secret leaked into correction context text');
    assert.equal(
      JSON.stringify(ctx).includes(leak),
      false,
      'secret leaked into structured context',
    );
  }

  // Zero transcript or full card history leakage.
  for (const forbidden of [
    'SECRET_TRANSCRIPT_DO_NOT_INCLUDE',
    'SECRET_CHAT_HISTORY_DO_NOT_INCLUDE',
    'SECRET_CARD_HISTORY_DO_NOT_INCLUDE',
    'SECRET_COMMENTS_DO_NOT_INCLUDE',
    'SECRET_MESSAGES_DO_NOT_INCLUDE',
  ]) {
    assert.equal(ctx.text.includes(forbidden), false, `forbidden history leaked: ${forbidden}`);
  }

  // Branch precedence: PR headRef > explicit > runner.branch > card/<id>.
  assert.equal(
    resolveCheckFixBranch({
      pr: { headRef: 'fix/existing' },
      runner: { branch: 'card/9' },
      cardId: '9',
    }),
    'fix/existing',
  );
  assert.equal(resolveCheckFixBranch({ runner: { branch: 'card/9' }, cardId: '9' }), 'card/9');
  assert.equal(resolveCheckFixBranch({ cardId: '77' }), 'card/77');
});

test('Pure decideCheckFixAction + evaluateSpendWarnings enforce PL F11 & WT F19 deterministically', () => {
  const redA = {
    state: 'failing',
    headSha: SHA_1,
    failedChecks: [
      { name: 'unit-tests', kind: 'check', conclusion: 'failure', summary: '1 failed' },
    ],
  };

  // 1) First red check -> automatic rerun (no fix round consumed).
  const step1 = decideCheckFixAction({ checks: redA, spend: { spendUsd: 6.5, track: 'quick' } });
  assert.equal(step1.action, 'rerun');
  assert.equal(step1.nextState.rerunsUsed, 1);
  assert.equal(step1.nextState.fixRoundsUsed, 0);
  // Exceeding $5 Quick threshold warns and NEVER halts.
  assert.equal(step1.spendWarnings.length, 1);
  assert.equal(step1.spendWarnings[0].halted, false);
  assert.equal(step1.spendWarnings[0].thresholdUsd, 5);

  // 2) Still red on same head after rerun -> fix round 1.
  const step2 = decideCheckFixAction({ checks: redA, state: step1.nextState });
  assert.equal(step2.action, 'dispatch_fix');
  assert.equal(step2.fixRound, 1);
  assert.equal(step2.nextState.fixRoundsUsed, 1);

  // 2b) While fix round 1 runner is active, wait (do not double-dispatch or false-stop).
  const stepWait = decideCheckFixAction({
    checks: redA,
    state: step2.nextState,
    activeFixRunner: { id: 'run-fix-1', status: 'running' },
  });
  assert.equal(stepWait.action, 'wait');
  assert.equal(stepWait.reason, 'fix_runner_active');

  // 3a) Same check failing again after fix round 1 -> IMMEDIATE stop (`same_check_failed_twice`), NO round 2.
  const stepRepeat = decideCheckFixAction({
    checks: { ...redA, headSha: SHA_2 },
    state: step2.nextState,
  });
  assert.equal(stepRepeat.action, 'stop');
  assert.equal(stepRepeat.reason, STOP_REASONS.SAME_CHECK_FAILED_TWICE);
  assert.deepEqual(stepRepeat.repeatedChecks, ['unit-tests']);
  assert.equal(stepRepeat.needsHuman, true);
  assert.match(stepRepeat.failureReport.summary, /unit-tests/);

  // 3b) Different failing check after fix round 1 -> allows fix round 2.
  const redB = {
    state: 'failing',
    headSha: SHA_2,
    failedChecks: [{ name: 'lint', kind: 'check', conclusion: 'failure', summary: 'format error' }],
  };
  const step3 = decideCheckFixAction({ checks: redB, state: step2.nextState });
  assert.equal(step3.action, 'dispatch_fix');
  assert.equal(step3.fixRound, 2);
  assert.equal(step3.nextState.fixRoundsUsed, 2);

  // 4) 3rd distinct failing check after 2 fix rounds -> hard cap stop (`max_fix_rounds_reached`).
  const redC = {
    state: 'failing',
    headSha: SHA_3,
    failedChecks: [
      { name: 'build', kind: 'check', conclusion: 'failure', summary: 'compile fail' },
    ],
  };
  const step4 = decideCheckFixAction({ checks: redC, state: step3.nextState });
  assert.equal(step4.action, 'stop');
  assert.equal(step4.reason, STOP_REASONS.MAX_FIX_ROUNDS_REACHED);
  assert.equal(step4.needsHuman, true);
  assert.match(step4.failureReport.summary, /build/);

  // 5) Calling again after stop stays stopped.
  const step5 = decideCheckFixAction({ checks: redC, state: step4.nextState });
  assert.equal(step5.action, 'stop');
  assert.equal(step5.alreadyStopped, true);

  // Unknown spend never emits a false $0 warning; Full track threshold is $15.
  assert.deepEqual(evaluateSpendWarnings({ spendUsd: null, track: 'quick' }), []);
  assert.deepEqual(evaluateSpendWarnings({ spendUsd: 12, track: 'full' }), []);
  assert.equal(evaluateSpendWarnings({ spendUsd: 15.5, track: 'full' }).length, 1);
});

test('WT F19 hub route fixture: red -> 1 auto-rerun -> still red -> fix round 1 -> green (zero seat turns), and 3rd red round stops', async () => {
  const github = new CheckFixGitHub({
    prByKey: {
      [`${HUB_REPO}#50`]: {
        number: 50,
        title: 'Hub feature',
        body: '',
        author: 'axle-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: SHA_1,
        headRef: 'card/101',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${HUB_REPO}/pull/50`,
      },
      [`${HUB_REPO}#51`]: {
        number: 51,
        title: 'Hub three-strikes',
        body: '',
        author: 'axle-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: SHA_1,
        headRef: 'card/102',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${HUB_REPO}/pull/51`,
      },
    },
    checksBySha: {
      [`${HUB_REPO}@${SHA_1}`]: {
        pending: 0,
        failed: 1,
        total: 2,
        superseded: 0,
        names: ['unit-tests', 'lint'],
        outcomes: [
          {
            name: 'unit-tests',
            kind: 'check',
            state: 'failure',
            id: '11',
            url: `https://github.com/${HUB_REPO}/runs/11`,
            title: 'AssertionError',
            summary: 'expected 200 got 500 in test_checkfix',
          },
          { name: 'lint', kind: 'check', state: 'success', id: '12' },
        ],
      },
      [`${HUB_REPO}@${SHA_2}`]: {
        pending: 0,
        failed: 0,
        total: 2,
        superseded: 0,
        names: ['unit-tests', 'lint'],
        outcomes: [
          { name: 'unit-tests', kind: 'check', state: 'success', id: '21' },
          { name: 'lint', kind: 'check', state: 'success', id: '22' },
        ],
      },
    },
  });

  const h = await buildHttpHarness({ github, checkfixEnabled: true });
  try {
    const mainAgent = await h.mintHubAgent('main', 'admin');
    const reviewerAgent = await h.mintHubAgent('reviewer', 'reviewer');
    const acmeToken = await h.mintTenant('acme');

    seedRunnerRow(h.pool, {
      id: 'run-hub-101',
      slug: 'hub',
      repo: HUB_REPO,
      branch: 'card/101',
      cardId: '101',
      buildId: 'card:101',
      owns: ['services/control-api/src/checkfix.js'],
      task: {
        kind: 'llm',
        brief: 'Implement hub check',
        verify: ['npm test'],
        paths: ['services/**'],
      },
      pr: {
        url: `https://github.com/${HUB_REPO}/pull/50`,
        number: 50,
        branch: 'card/101',
        sha: SHA_1,
      },
    });
    const hubReview = await h.reviews.requestForRunner({
      id: 'run-hub-101',
      slug: 'hub',
      repo: HUB_REPO,
      pr: { url: `https://github.com/${HUB_REPO}/pull/50`, number: 50, sha: SHA_1 },
    });
    // Seed a stored review_finding so unit 5 assembly pulls it into the correction brief automatically.
    h.pool.tables.review_findings = [
      {
        id: 'rf-1',
        slug: 'hub',
        runner_id: 'run-hub-101',
        review_id: hubReview.id,
        head_sha: SHA_1,
        file: 'services/control-api/src/checkfix.js',
        line: '42',
        problem: 'Handle empty outcomes array',
        required_change: 'Default outcomes to []',
        created_at: new Date(),
      },
    ];

    // Auth checks on hub route: tenant refused 403; reviewer (no runners:create) refused 403 on POST.
    let res = await h.call(`/api/reviews/${hubReview.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 403);
    res = await h.call(`/api/reviews/${hubReview.id}/check-fix`, reviewerAgent, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 403);

    // Step 1: red check -> 1 automatic rerun (0 Jobs created).
    res = await h.call(`/api/reviews/${hubReview.id}/check-fix`, mainAgent, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.action, 'rerun');
    assert.equal(body.rerun.attempt, 1);
    assert.equal(h.kube.jobs.length, 0);
    assert.equal(github.rerunCalls.length, 1);

    // Step 2: still red on SHA_1 -> dispatches fix round 1 on SAME branch with bounded context + findings.
    res = await h.call(`/api/reviews/${hubReview.id}/check-fix`, mainAgent, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'dispatch_fix');
    assert.equal(body.fixRound, 1);
    assert.equal(body.runner.branch, 'card/101');
    assert.equal(body.runner.parentRunId, 'run-hub-101');
    assert.equal(body.runner.buildId, 'card:101');
    assert.equal(body.runner.checkFixRounds, 1);
    assert.equal(h.kube.jobs.length, 1);
    assert.match(body.correctionContext.text, /unit-tests/);
    assert.match(body.correctionContext.text, /Handle empty outcomes array/);

    // Mark fix round 1 succeeded and advance PR head to SHA_2 (green).
    const fixRow = h.pool.tables.runners.find((r) => r.id === body.runner.id);
    fixRow.status = 'succeeded';
    github.prByKey[`${HUB_REPO}#50`].headSha = SHA_2;

    // Step 3: checks green -> readyForReviewer with zero additional Jobs.
    res = await h.call(`/api/reviews/${hubReview.id}/check-fix`, mainAgent, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'green');
    assert.equal(body.readyForReviewer, true);
    assert.equal(h.kube.jobs.length, 1);

    // GET /api/reviews/:id/check-fix reflects complete loop state.
    res = await h.call(`/api/reviews/${hubReview.id}/check-fix`, reviewerAgent);
    assert.equal(res.status, 200);
    const state = await res.json();
    assert.equal(state.rerunsUsed, 1);
    assert.equal(state.fixRoundsUsed, 1);
    assert.equal(state.greenHeadSha, SHA_2);
    assert.equal(state.stopped, false);

    // ---- Second hub PR: 3rd red round stops and reports (WT F19 cap) ----
    seedRunnerRow(h.pool, {
      id: 'run-hub-102',
      slug: 'hub',
      repo: HUB_REPO,
      branch: 'card/102',
      cardId: '102',
      buildId: 'card:102',
      task: { kind: 'llm', brief: 'Hub three-strikes', verify: [], paths: ['services/**'] },
      pr: {
        url: `https://github.com/${HUB_REPO}/pull/51`,
        number: 51,
        branch: 'card/102',
        sha: SHA_1,
      },
    });
    const rev51 = await h.reviews.requestForRunner({
      id: 'run-hub-102',
      slug: 'hub',
      repo: HUB_REPO,
      pr: { url: `https://github.com/${HUB_REPO}/pull/51`, number: 51, sha: SHA_1 },
    });
    // Rerun unavailable on this PR -> straight to fix round 1 (unit-tests).
    github.rerunReturns = { rerun: false, runIds: [], count: 0 };
    res = await h.call(`/api/reviews/${rev51.id}/check-fix`, h.HUB, { method: 'POST', body: {} });
    body = await res.json();
    assert.equal(body.action, 'dispatch_fix');
    assert.equal(body.fixRound, 1);
    h.pool.tables.runners.find((r) => r.id === body.runner.id).status = 'succeeded';

    // Round 2: different failing check (`lint`) on SHA_3 -> fix round 2.
    github.prByKey[`${HUB_REPO}#51`].headSha = SHA_3;
    github.checksBySha[`${HUB_REPO}@${SHA_3}`] = {
      pending: 0,
      failed: 1,
      total: 2,
      superseded: 0,
      names: ['unit-tests', 'lint'],
      outcomes: [
        { name: 'unit-tests', kind: 'check', state: 'success', id: '31' },
        { name: 'lint', kind: 'check', state: 'failure', id: '32', summary: 'biome check failed' },
      ],
    };
    res = await h.call(`/api/reviews/${rev51.id}/check-fix`, h.HUB, { method: 'POST', body: {} });
    body = await res.json();
    assert.equal(body.action, 'dispatch_fix');
    assert.equal(body.fixRound, 2);
    h.pool.tables.runners.find((r) => r.id === body.runner.id).status = 'succeeded';

    // 3rd red round: another distinct failing check (`layering`) on SHA_4 -> STOPS immediately!
    github.prByKey[`${HUB_REPO}#51`].headSha = SHA_4;
    github.checksBySha[`${HUB_REPO}@${SHA_4}`] = {
      pending: 0,
      failed: 1,
      total: 3,
      superseded: 0,
      names: ['unit-tests', 'lint', 'layering'],
      outcomes: [
        { name: 'unit-tests', kind: 'check', state: 'success', id: '41' },
        { name: 'lint', kind: 'check', state: 'success', id: '42' },
        {
          name: 'layering',
          kind: 'check',
          state: 'failure',
          id: '43',
          summary: 'layering violation',
        },
      ],
    };
    const jobsBeforeStop = h.kube.jobs.length;
    res = await h.call(`/api/reviews/${rev51.id}/check-fix`, h.HUB, { method: 'POST', body: {} });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'stop');
    assert.equal(body.reason, STOP_REASONS.MAX_FIX_ROUNDS_REACHED);
    assert.equal(body.needsHuman, true);
    assert.match(body.failureReport.summary, /layering/);
    assert.equal(h.kube.jobs.length, jobsBeforeStop, '3rd red round must dispatch zero extra Jobs');
  } finally {
    h.close();
  }
});

test('PL F11 tenant route fixture (L219): auto-rerun, fix rounds 1 & 2, same-check-failed-twice immediate stop, spend warning never halts, green, tenant isolation', async () => {
  const secrets = synthSecrets();
  const github = new CheckFixGitHub({
    prByKey: {
      [`${ACME_REPO}#12`]: {
        number: 12,
        title: 'Revenue dashboard',
        body: '',
        author: 'axle-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: SHA_1,
        headRef: 'card/202',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${ACME_REPO}/pull/12`,
      },
      [`${ACME_REPO}#13`]: {
        number: 13,
        title: 'Repeat failure dashboard',
        body: '',
        author: 'axle-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: SHA_1,
        headRef: 'card/203',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${ACME_REPO}/pull/13`,
      },
      [`${ACME_REPO}#14`]: {
        number: 14,
        title: 'Clean dashboard',
        body: '',
        author: 'axle-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: SHA_4,
        headRef: 'card/204',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${ACME_REPO}/pull/14`,
      },
    },
    checksBySha: {
      [`${ACME_REPO}@${SHA_1}`]: {
        pending: 0,
        failed: 1,
        total: 2,
        superseded: 0,
        names: ['validate-dashboards', 'secrets'],
        outcomes: [
          {
            name: 'validate-dashboards',
            kind: 'check',
            state: 'failure',
            id: '101',
            url: `https://github.com/${ACME_REPO}/runs/101`,
            title: 'Column missing',
            summary: `missing column gross_margin (debug ${secrets.gh})`,
          },
          { name: 'secrets', kind: 'check', state: 'success', id: '102' },
        ],
      },
      [`${ACME_REPO}@${SHA_2}`]: {
        pending: 0,
        failed: 1,
        total: 2,
        superseded: 0,
        names: ['validate-dashboards', 'content/text-is-data'],
        outcomes: [
          { name: 'validate-dashboards', kind: 'check', state: 'success', id: '201' },
          {
            name: 'content/text-is-data',
            kind: 'status',
            state: 'failure',
            id: '202',
            url: 'https://ci.example.test/status/202',
            description: 'Unexpected outbound URL found',
          },
        ],
      },
      [`${ACME_REPO}@${SHA_3}`]: {
        pending: 0,
        failed: 1,
        total: 1,
        superseded: 0,
        names: ['validate-dashboards'],
        outcomes: [
          {
            name: 'validate-dashboards',
            kind: 'check',
            state: 'failure',
            id: '301',
            url: `https://github.com/${ACME_REPO}/runs/301`,
            title: 'Still missing column',
            summary: 'dashboards/revenue.json still references missing column gross_margin',
          },
        ],
      },
      [`${ACME_REPO}@${SHA_4}`]: {
        pending: 0,
        failed: 0,
        total: 2,
        superseded: 0,
        names: ['validate-dashboards', 'secrets'],
        outcomes: [
          { name: 'validate-dashboards', kind: 'check', state: 'success', id: '401' },
          { name: 'secrets', kind: 'check', state: 'success', id: '402' },
        ],
      },
    },
  });

  const h = await buildHttpHarness({ github, checkfixEnabled: true });
  try {
    const acmeToken = await h.mintTenant('acme');
    const otherToken = await h.mintTenant('other');
    const hubAgent = await h.mintHubAgent('main', 'admin');

    // PR #12: metered spend ($6.25) exceeds Quick warning threshold ($5) -> warns and NEVER halts.
    seedRunnerRow(h.pool, {
      id: 'run-acme-12',
      slug: 'acme',
      repo: ACME_REPO,
      branch: 'card/202',
      cardId: '202',
      buildId: 'card:202',
      target: 'dashboard',
      track: 'quick',
      owns: ['dashboards/revenue.json'],
      result: { spendUsd: 6.25, report: `Built dashboard; leaked ${secrets.jwt}` },
      pr: {
        url: `https://github.com/${ACME_REPO}/pull/12`,
        number: 12,
        branch: 'card/202',
        sha: SHA_1,
      },
    });
    const rev12 = await h.reviews.requestForRunner({
      id: 'run-acme-12',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/12`, number: 12, sha: SHA_1 },
    });

    // (1) First red check triggers 1 automatic rerun + emits spend warning without halting!
    let res = await h.call(
      `/api/tenants/acme/reviews/${rev12.id}/check-fix`,
      acmeToken,
      {
        method: 'POST',
        body: {},
      },
      'builder',
    );
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.action, 'rerun');
    assert.equal(body.rerun.attempt, 1);
    assert.equal(h.kube.jobs.length, 0);
    assert.equal(body.spendWarnings.length, 1);
    assert.equal(body.spendWarnings[0].halted, false);
    assert.equal(body.spendWarnings[0].spendUsd, 6.25);

    // (2) Remaining red dispatches fix round 1 with bounded context on SAME branch, preserving parentRunId & buildId!
    res = await h.call(
      `/api/tenants/acme/reviews/${rev12.id}/check-fix`,
      acmeToken,
      {
        method: 'POST',
        body: {},
      },
      'builder',
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'dispatch_fix');
    assert.equal(body.fixRound, 1);
    assert.equal(body.runner.branch, 'card/202');
    assert.equal(body.runner.parentRunId, 'run-acme-12');
    assert.equal(body.runner.buildId, 'card:202');
    assert.equal(
      body.spendWarnings.length,
      1,
      'spend warning still emitted and never halts dispatch',
    );
    assert.match(body.correctionContext.text, /validate-dashboards/);
    assert.equal(
      body.correctionContext.text.includes(secrets.gh),
      false,
      'gh token must be redacted',
    );
    assert.equal(body.correctionContext.text.includes(secrets.jwt), false, 'jwt must be redacted');
    const fix1Id = body.runner.id;
    h.pool.tables.runners.find((r) => r.id === fix1Id).status = 'succeeded';

    // (3) Different failing check (`content/text-is-data`) on SHA_2 allows fix round 2!
    github.prByKey[`${ACME_REPO}#12`].headSha = SHA_2;
    res = await h.call(
      `/api/tenants/acme/reviews/${rev12.id}/check-fix`,
      acmeToken,
      {
        method: 'POST',
        body: {},
      },
      'builder',
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'dispatch_fix');
    assert.equal(body.fixRound, 2);
    assert.equal(body.runner.branch, 'card/202');
    assert.equal(body.runner.parentRunId, fix1Id);
    assert.equal(body.runner.buildId, 'card:202');
    assert.equal(body.runner.checkFixRounds, 2);
    assert.match(body.correctionContext.text, /content\/text-is-data/);

    // (4) PR #13: SAME failing check failing twice stops the card IMMEDIATELY (no fix round 2!).
    seedRunnerRow(h.pool, {
      id: 'run-acme-13',
      slug: 'acme',
      repo: ACME_REPO,
      branch: 'card/203',
      cardId: '203',
      buildId: 'card:203',
      target: 'dashboard',
      track: 'quick',
      owns: ['dashboards/revenue.json'],
      pr: {
        url: `https://github.com/${ACME_REPO}/pull/13`,
        number: 13,
        branch: 'card/203',
        sha: SHA_1,
      },
    });
    const rev13 = await h.reviews.requestForRunner({
      id: 'run-acme-13',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/13`, number: 13, sha: SHA_1 },
    });
    // Rerun on SHA_1 -> still red -> fix round 1 for `validate-dashboards`.
    res = await h.call(`/api/tenants/acme/reviews/${rev13.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    assert.equal((await res.json()).action, 'rerun');
    res = await h.call(`/api/tenants/acme/reviews/${rev13.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    body = await res.json();
    assert.equal(body.action, 'dispatch_fix');
    assert.equal(body.fixRound, 1);
    h.pool.tables.runners.find((r) => r.id === body.runner.id).status = 'succeeded';

    // After fix round 1 pushes SHA_3, `validate-dashboards` fails AGAIN -> IMMEDIATE stop, zero extra Jobs!
    github.prByKey[`${ACME_REPO}#13`].headSha = SHA_3;
    const jobsBeforeRepeat = h.kube.jobs.length;
    res = await h.call(`/api/tenants/acme/reviews/${rev13.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'stop');
    assert.equal(body.status, 'stopped');
    assert.equal(body.reason, STOP_REASONS.SAME_CHECK_FAILED_TWICE);
    assert.equal(body.needsHuman, true);
    assert.deepEqual(body.repeatedChecks, ['validate-dashboards']);
    assert.match(body.failureReport.summary, /validate-dashboards/);
    assert.equal(
      body.failureReport.failedChecks[0].url,
      `https://github.com/${ACME_REPO}/runs/301`,
    );
    assert.equal(
      h.kube.jobs.length,
      jobsBeforeRepeat,
      'same check failing twice must dispatch NO extra runner',
    );

    // GET state for PR #13 shows stopped reason & history.
    res = await h.call(`/api/tenants/acme/reviews/${rev13.id}/check-fix`, acmeToken);
    assert.equal(res.status, 200);
    const st13 = await res.json();
    assert.equal(st13.stopped, true);
    assert.equal(st13.stopReason, STOP_REASONS.SAME_CHECK_FAILED_TWICE);
    assert.equal(st13.rerunsUsed, 1);
    assert.equal(st13.fixRoundsUsed, 1);

    // (6) PR #14: green checks return `green` / readyForReviewer without dispatching a coder.
    seedRunnerRow(h.pool, {
      id: 'run-acme-14',
      slug: 'acme',
      repo: ACME_REPO,
      branch: 'card/204',
      cardId: '204',
      buildId: 'card:204',
      pr: {
        url: `https://github.com/${ACME_REPO}/pull/14`,
        number: 14,
        branch: 'card/204',
        sha: SHA_4,
      },
    });
    const rev14 = await h.reviews.requestForRunner({
      id: 'run-acme-14',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/14`, number: 14, sha: SHA_4 },
    });
    const jobsBeforeGreen = h.kube.jobs.length;
    res = await h.call(`/api/tenants/acme/reviews/${rev14.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.action, 'green');
    assert.equal(body.readyForReviewer, true);
    assert.equal(h.kube.jobs.length, jobsBeforeGreen);

    // (7) Strict tenant isolation: another tenant's token refused (403); cross-tenant review id refused (404); hub-agent refused (403).
    const otherReview = await h.reviews.requestForRunner({
      id: 'run-other-1',
      slug: 'other',
      repo: OTHER_REPO,
      pr: { url: `https://github.com/${OTHER_REPO}/pull/1`, number: 1, sha: SHA_4 },
    });
    assert.equal(
      (await h.call(`/api/tenants/acme/reviews/${rev12.id}/check-fix`, otherToken)).status,
      403,
    );
    assert.equal(
      (
        await h.call(`/api/tenants/acme/reviews/${rev12.id}/check-fix`, otherToken, {
          method: 'POST',
          body: {},
        })
      ).status,
      403,
    );
    assert.equal(
      (await h.call(`/api/tenants/acme/reviews/${otherReview.id}/check-fix`, acmeToken)).status,
      404,
    );
    assert.equal(
      (
        await h.call(`/api/tenants/acme/reviews/${otherReview.id}/check-fix`, acmeToken, {
          method: 'POST',
          body: {},
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.call(`/api/tenants/acme/reviews/${rev12.id}/check-fix`, hubAgent, {
          method: 'POST',
          body: {},
        })
      ).status,
      403,
    );
    // Hub-agent fenced from tenant review on hub endpoint too (403).
    assert.equal((await h.call(`/api/reviews/${rev12.id}/check-fix`, hubAgent)).status, 403);

    // Verify expected audit events exist and contain ZERO raw secrets.
    const cfEvents = h.audit.events.filter((e) => e.event.startsWith('checkfix.'));
    const names = new Set(cfEvents.map((e) => e.event));
    for (const expected of [
      CHECKFIX_EVENTS.RERUN,
      CHECKFIX_EVENTS.FIX_DISPATCHED,
      CHECKFIX_EVENTS.STOPPED,
      CHECKFIX_EVENTS.GREEN,
      CHECKFIX_EVENTS.SPEND_WARNING,
    ]) {
      assert.ok(names.has(expected), `expected audit event ${expected}`);
    }
    const serializedAudit = JSON.stringify(cfEvents);
    assert.equal(serializedAudit.includes(secrets.gh), false, 'raw gh token leaked to audit');
    assert.equal(serializedAudit.includes(secrets.jwt), false, 'raw jwt leaked to audit');
  } finally {
    h.close();
  }
});

test('PL F11 / N4: RUNNER_CHECKFIX_ENABLED defaults to false and stays inert (503) when off', async () => {
  const baseEnv = {
    HUB_TOKEN: 'H'.repeat(40),
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'test-db-password-value',
  };
  assert.equal(loadConfig(baseEnv).runners.checkfix.enabled, false);
  assert.equal(
    loadConfig({ ...baseEnv, RUNNER_CHECKFIX_ENABLED: 'true' }).runners.checkfix.enabled,
    true,
  );
  assert.equal(
    loadConfig({ ...baseEnv, RUNNER_CHECKFIX_ENABLED: 'false' }).runners.checkfix.enabled,
    false,
  );

  const github = new CheckFixGitHub();
  const h = await buildHttpHarness({ github, checkfixEnabled: false });
  try {
    const acmeToken = await h.mintTenant('acme');
    const acmeRev = await h.reviews.requestForRunner({
      id: 'run-off-1',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/9`, number: 9, sha: SHA_1 },
    });
    const hubRev = await h.reviews.requestForRunner({
      id: 'run-off-2',
      slug: 'hub',
      repo: HUB_REPO,
      pr: { url: `https://github.com/${HUB_REPO}/pull/10`, number: 10, sha: SHA_1 },
    });

    assert.equal(
      (await h.call(`/api/tenants/acme/reviews/${acmeRev.id}/check-fix`, acmeToken)).status,
      503,
    );
    assert.equal(
      (
        await h.call(`/api/tenants/acme/reviews/${acmeRev.id}/check-fix`, acmeToken, {
          method: 'POST',
          body: {},
        })
      ).status,
      503,
    );
    assert.equal((await h.call(`/api/reviews/${hubRev.id}/check-fix`, h.HUB)).status, 503);
    assert.equal(
      (await h.call(`/api/reviews/${hubRev.id}/check-fix`, h.HUB, { method: 'POST', body: {} }))
        .status,
      503,
    );
    assert.equal(h.kube.jobs.length, 0);
    assert.equal(github.rerunCalls.length, 0);
  } finally {
    h.close();
  }
});

test('GitHubClient.rerunFailedJobs selects newest failed workflow runs per group and posts rerun-failed-jobs', async () => {
  const now = 1_700_000_000_000;
  const posted = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    if (init.method === 'GET' && u.pathname.endsWith('/actions/runs')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            workflow_runs: [
              // Superseded older failed run for workflow 1 -> must NOT be rerun.
              {
                id: 1001,
                workflow_id: 1,
                event: 'pull_request',
                head_branch: 'card/1',
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-10T01:00:00Z',
              },
              // Newer passing run for workflow 1 -> must NOT be rerun.
              {
                id: 1002,
                workflow_id: 1,
                event: 'pull_request',
                head_branch: 'card/1',
                status: 'completed',
                conclusion: 'success',
                created_at: '2026-12-10T02:00:00Z',
              },
              // Newest failed run for workflow 2 -> MUST be rerun.
              {
                id: 2005,
                workflow_id: 2,
                event: 'pull_request',
                head_branch: 'card/1',
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-10T02:05:00Z',
              },
            ],
          }),
      };
    }
    if (init.method === 'POST' && u.pathname.endsWith('/rerun-failed-jobs')) {
      posted.push(u.pathname);
      return { ok: true, status: 201, text: async () => '' };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: ['ghs', '_', 'test'].join(''), exp: now + 120_000 };
  const res = await client.rerunFailedJobs(ACME_REPO, { headSha: SHA_1 });
  assert.deepEqual(res, { rerun: true, runIds: ['2005'], count: 1 });
  assert.deepEqual(posted, [`/repos/${ACME_REPO}/actions/runs/2005/rerun-failed-jobs`]);
});

test('CheckFixLoop edge cases: concurrent POST serialization, rerun 403 fallback, pending/unavailable checks, and idempotent already-stopped polling', async () => {
  const perm403 = Object.assign(new Error('actions:write denied'), { status: 403 });
  const github = new CheckFixGitHub({
    rerunFailWith: perm403,
    prByKey: {
      [`${ACME_REPO}#30`]: {
        number: 30,
        title: 'Edge case PR',
        body: '',
        author: 'axle-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: SHA_1,
        headRef: 'card/300',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${ACME_REPO}/pull/30`,
      },
    },
    checksBySha: {
      [`${ACME_REPO}@${SHA_1}`]: {
        pending: 1,
        failed: 0,
        total: 1,
        superseded: 0,
        names: ['validate-dashboards'],
        outcomes: [{ name: 'validate-dashboards', kind: 'check', state: 'pending', id: '901' }],
      },
    },
  });

  const h = await buildHttpHarness({ github, checkfixEnabled: true });
  try {
    const acmeToken = await h.mintTenant('acme');
    seedRunnerRow(h.pool, {
      id: 'run-acme-30',
      slug: 'acme',
      repo: ACME_REPO,
      branch: 'card/300',
      cardId: '300',
      buildId: 'card:300',
      result: { spendUsd: 8.0 },
      pr: {
        url: `https://github.com/${ACME_REPO}/pull/30`,
        number: 30,
        branch: 'card/300',
        sha: SHA_1,
      },
    });
    const rev30 = await h.reviews.requestForRunner({
      id: 'run-acme-30',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/30`, number: 30, sha: SHA_1 },
    });

    // Pending checks -> wait, zero Jobs.
    let res = await h.call(`/api/tenants/acme/reviews/${rev30.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.action, 'wait');
    assert.equal(body.reason, 'checks_pending');
    assert.equal(h.kube.jobs.length, 0);

    // Flip to failing; rerunFailedJobs throws 403 -> falls through to fix round 1.
    // Fire two concurrent POSTs: lock serializes them so ONLY 1 Job is created and the 2nd gets wait!
    github.checksBySha[`${ACME_REPO}@${SHA_1}`] = {
      pending: 0,
      failed: 1,
      total: 1,
      superseded: 0,
      names: ['validate-dashboards'],
      outcomes: [
        {
          name: 'validate-dashboards',
          kind: 'check',
          state: 'failure',
          id: '902',
          summary: 'bad schema',
        },
      ],
    };
    const [rA, rB] = await Promise.all([
      h.call(`/api/tenants/acme/reviews/${rev30.id}/check-fix`, acmeToken, {
        method: 'POST',
        body: {},
      }),
      h.call(`/api/tenants/acme/reviews/${rev30.id}/check-fix`, acmeToken, {
        method: 'POST',
        body: {},
      }),
    ]);
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    const [bA, bB] = [await rA.json(), await rB.json()];
    const actions = [bA.action, bB.action].sort();
    assert.deepEqual(actions, ['dispatch_fix', 'wait']);
    assert.equal(h.kube.jobs.length, 1, 'concurrent POSTs must dispatch at most one runner Job');

    // Finish fix round 1; same check fails again -> stopped; polling again emits NO extra audit events.
    const fixId = bA.runner?.id || bB.runner?.id;
    h.pool.tables.runners.find((r) => r.id === fixId).status = 'succeeded';
    github.prByKey[`${ACME_REPO}#30`].headSha = SHA_2;
    github.checksBySha[`${ACME_REPO}@${SHA_2}`] = {
      pending: 0,
      failed: 1,
      total: 1,
      superseded: 0,
      names: ['validate-dashboards'],
      outcomes: [
        {
          name: 'validate-dashboards',
          kind: 'check',
          state: 'failure',
          id: '903',
          summary: 'still bad',
        },
      ],
    };
    res = await h.call(`/api/tenants/acme/reviews/${rev30.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    body = await res.json();
    assert.equal(body.action, 'stop');
    assert.equal(body.alreadyStopped, false);
    const auditCountAfterStop = h.audit.events.length;

    // Polling after stop is side-effect-free (no duplicate stopped or spend-warning events).
    res = await h.call(`/api/tenants/acme/reviews/${rev30.id}/check-fix`, acmeToken, {
      method: 'POST',
      body: {},
    });
    body = await res.json();
    assert.equal(body.action, 'stop');
    assert.equal(body.alreadyStopped, true);
    assert.equal(h.audit.events.length, auditCountAfterStop);
  } finally {
    h.close();
  }
});
