import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { SAVE_RESPONSE_BUDGET_MS } from '../src/default-model-save-response.js';
import { ClassicBranchProtectionPermissionError, GitHubClient } from '../src/github.js';
import { HttpError } from '../src/http.js';
import { INDEPENDENT_REVIEW_CONTEXT } from '../src/independent-review.js';
import { clearMergeClassesCache } from '../src/mergeclasses.js';
import { ModelAuthStatus, validateStatusInput } from '../src/modelauth.js';
import { FakeAudit, FakePool } from './fakes.js';

const HUMAN_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  client: 'pulse',
};

const VALUES = [
  'sidecar:',
  '  modelAuthChain:',
  '    enabled: true',
  '    openaiModel: openai/gpt-5.6-sol',
  '    xaiToolCap: 350',
  '',
].join('\n');

const ALLOWLIST = [
  'egress:',
  '  allowlist:',
  '    - class: openai-subscription',
  '      hosts:',
  '        - .openai.com',
  '        - .chatgpt.com',
  '',
].join('\n');

const POLICY_GRANT = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  '  org/fleet:',
  '    b:',
  '      - spokes/**',
  'hubAgent:',
  '  mergeWhenGreen:',
  '    - b',
  '',
].join('\n');

const POLICY_NO_GRANT = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  '  org/fleet:',
  '    b:',
  '      - spokes/**',
  '',
].join('\n');

function pickerReport(defaultModel = 'openai/gpt-5.6-sol', nowMs = Date.now()) {
  return validateStatusInput({
    reportedAt: new Date(nowMs).toISOString(),
    agents: [
      {
        agentId: 'main',
        providers: [
          {
            provider: 'openai-codex',
            status: 'ok',
            defaultModel,
            models: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-5.7'] },
            gatewayModels: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5', 'openai/gpt-5.7'] },
          },
        ],
      },
    ],
  });
}

function patchOf(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const out = [`@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`];
  for (let i = start; i < endA; i++) out.push(`-${a[i]}`);
  for (let i = start; i < endB; i++) out.push(`+${b[i]}`);
  return out.length > 1 ? out.join('\n') : null;
}

function makeFakeGitHub({
  policy = POLICY_GRANT,
  checks = null,
  requiredContexts = ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
  queueEnabled = false,
  reviews = [],
} = {}) {
  let nextPr = 41;
  let nextSeq = 1;
  const files = {
    'main:spokes/acme/values.yaml': VALUES,
    'main:spokes/acme/egress-allowlist.yaml': ALLOWLIST,
    'main:policies/merge-classes.yaml': policy,
  };
  const heads = { main: 'base-sha' };
  const prs = new Map();
  const prFileDetails = {};
  const openCalls = [];
  const mergeCalls = [];

  const gh = {
    files,
    heads,
    prs,
    prFileDetails,
    openCalls,
    mergeCalls,
    checks,
    requiredContexts,
    queueEnabled,
    reviews,
    async getFile(_repo, path, ref) {
      const key = `${ref}:${path}`;
      if (Object.hasOwn(files, key)) return { text: files[key], sha: `blob-${key}` };
      return null;
    },
    async headSha(_repo, branch) {
      return heads[branch] ?? 'base-sha';
    },
    async listPullRequests(_repo, { state = 'open', head } = {}) {
      const branch = head ? head.split(':').slice(1).join(':') : null;
      return [...prs.values()]
        .filter((p) => (state === 'all' || p.state === state) && (!branch || p.headRef === branch))
        .map((p) => ({ ...p }));
    },
    async openPullRequest(input) {
      openCalls.push(structuredClone(input));
      const existing = [...prs.values()].find(
        (p) => p.state === 'open' && p.headRef === input.branch,
      );
      const sha = `sha-${nextSeq++}`;
      heads[input.branch] = sha;
      const changed = [];
      for (const [path, text] of Object.entries(input.files || {})) {
        const before = files[`${input.base}:${path}`] ?? '';
        files[`${sha}:${path}`] = text;
        changed.push({ filename: path, status: 'modified', patch: patchOf(before, text) });
      }
      if (existing) {
        existing.headSha = sha;
        existing.title = input.title;
        existing.body = input.body;
        prFileDetails[existing.number] = changed;
        return {
          number: existing.number,
          url: existing.url,
          branch: input.branch,
          sha,
          reused: true,
        };
      }
      const number = nextPr++;
      const url = `https://github.example/org/fleet/pull/${number}`;
      prs.set(number, {
        number,
        url,
        headRef: input.branch,
        headRepo: 'org/fleet',
        headSha: sha,
        baseRef: input.base,
        state: 'open',
        merged: false,
        draft: input.draft === true,
        mergeable: true,
        mergeableState: 'clean',
        author: input.author?.name || 'axle-control-api',
        title: input.title,
        body: input.body,
      });
      prFileDetails[number] = changed;
      return { number, url, branch: input.branch, sha, reused: false };
    },
    async updatePullRequest(_repo, number, patch = {}) {
      const pr = prs.get(Number(number));
      if (!pr) return null;
      if (patch.title !== undefined) pr.title = patch.title;
      if (patch.body !== undefined) pr.body = patch.body;
      return { ...pr };
    },
    async pullRequest(_repo, number) {
      const pr = prs.get(Number(number));
      return pr ? { ...pr } : null;
    },
    async pullRequestFilesPage(_repo, number) {
      return { files: prFileDetails[Number(number)] || [] };
    },
    async requiredStatusContexts() {
      return [...gh.requiredContexts];
    },
    async pullRequestQueue() {
      return { enabled: gh.queueEnabled };
    },
    async commitChecks(repo, sha) {
      if (typeof gh.checks === 'function') return gh.checks(repo, sha);
      if (gh.checks) return gh.checks;
      return {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
        ],
      };
    },
    async listPullRequestReviews(repo, number, opts) {
      if (typeof gh.reviews === 'function') return gh.reviews(repo, number, opts);
      return Array.isArray(gh.reviews) ? gh.reviews.map((r) => ({ ...r })) : [];
    },
    async mergePullRequest(repo, number, { method = 'squash', sha, title } = {}) {
      const pr = prs.get(Number(number));
      if (pr) {
        pr.merged = true;
        pr.state = 'closed';
        pr.mergeCommitSha = `merge-${number}`;
      }
      mergeCalls.push({ repo, number: Number(number), method, sha, title });
      return { sha: `merge-${number}`, merged: true, message: 'ok' };
    },
  };
  return gh;
}

function makeRig({
  policy = POLICY_GRANT,
  checks = null,
  requiredContexts = ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
  expectIndependentReview = true,
  saveRequiredChecks = [],
  mergeWaitSeconds = 300,
  mergePollSeconds = 5,
  saveResponseBudgetMs = SAVE_RESPONSE_BUDGET_MS,
  reviews = [],
  reviewerGithub = null,
  mergeReviewerLogins = [],
  mergeHumanLogins = [],
} = {}) {
  let nowMs = Date.parse('2026-12-30T00:00:00Z');
  const sleeps = [];
  const pool = new FakePool();
  const audit = new FakeAudit();
  const tenants = {
    get: async (slug) => ({ slug, namespace: slug === 'hub' ? 'hub' : '' }),
    list: async () => [{ slug: 'acme' }],
    mustExist: async (slug) => ({ slug }),
  };
  const github = makeFakeGitHub({ policy, checks, requiredContexts, reviews });
  const status = new ModelAuthStatus({
    pool,
    audit,
    tenants,
    github,
    reviewerGithub,
    mergeReviewerLogins,
    mergeHumanLogins,
    fleet: { repo: 'org/fleet', base: 'main' },
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    mergeWaitSeconds,
    mergePollSeconds,
    saveResponseBudgetMs,
    expectIndependentReview,
    saveRequiredChecks,
  });
  return {
    pool,
    audit,
    tenants,
    github,
    status,
    sleeps,
    now: () => nowMs,
    advanceMs: (ms) => {
      nowMs += ms;
    },
  };
}

async function withSaveServer(rig, fn) {
  const router = buildRouter({
    tenants: rig.tenants,
    directives: {},
    modelAuth: rig.status,
    audit: rig.audit,
    telemetry: {},
    requests: {},
    tokens: {},
    breakglass: {},
  });
  const authenticator = {
    async authenticate() {
      return HUMAN_ADMIN;
    },
  };
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn({ call });
  } finally {
    server.close();
  }
}

test('independent review pending > 5 minutes: Save returns 202 promptly, repeat Save never duplicates PR, background reconciler merges only after approval, no false applied before reconciliation', async () => {
  clearMergeClassesCache();
  const rig = makeRig({
    checks: {
      pending: 1,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
      ],
    },
    mergeWaitSeconds: 300,
    mergePollSeconds: 5,
    expectIndependentReview: true,
  });
  await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
    kind: 'tenant',
    slug: 'acme',
  });

  await withSaveServer(rig, async ({ call }) => {
    const t0 = rig.now();
    const first = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
      family: 'openai',
      model: 'openai/gpt-5.5',
    });
    const elapsed = rig.now() - t0;

    assert.equal(first.status, 202);
    assert.ok(elapsed < SAVE_RESPONSE_BUDGET_MS, `expected prompt response, got ${elapsed}ms`);
    assert.equal(rig.sleeps.length, 0, 'pending independent review returns without polling sleep');
    assert.equal(first.body.merged, false);
    assert.equal(first.body.applied, false);
    assert.equal(first.body.reconciled, false);
    assert.equal(first.body.state, 'pending-review');
    assert.deepEqual(first.body.outstanding, [INDEPENDENT_REVIEW_CONTEXT]);
    assert.equal(first.body.currentModel, 'openai/gpt-5.6-sol');
    assert.equal(first.body.requestedModel, 'openai/gpt-5.5');
    assert.equal(first.body.continueOutsideRequest, true);
    assert.equal(first.body.pr.number, 41);
    assert.equal(first.body.pr.url, 'https://github.example/org/fleet/pull/41');
    assert.equal(rig.github.mergeCalls.length, 0);

    // Advance past 5 minutes across multiple background reconcile ticks while review is still pending.
    for (const deltaMs of [60_000, 120_000, 120_000, 60_000]) {
      rig.advanceMs(deltaMs);
      const tick = await rig.status.reconcilePendingSaves();
      assert.equal(tick.merged, 0, 'must never merge while independent review is pending');
      assert.equal(rig.github.mergeCalls.length, 0);
    }

    // Refresh at +6m shows current vs requested model, PR link, and outstanding independent review.
    const statusView = await call('GET', '/api/tenants/acme/model-auth');
    assert.equal(statusView.status, 200);
    assert.equal(statusView.body.pendingSaves.openai.state, 'pending-review');
    assert.equal(statusView.body.pendingSaves.openai.currentModel, 'openai/gpt-5.6-sol');
    assert.equal(statusView.body.pendingSaves.openai.requestedModel, 'openai/gpt-5.5');
    assert.deepEqual(statusView.body.pendingSaves.openai.outstanding, [INDEPENDENT_REVIEW_CONTEXT]);
    assert.equal(statusView.body.pendingSaves.openai.pr.number, 41);
    assert.equal(statusView.body.pendingSaves.openai.applied, false);
    assert.equal(statusView.body.pendingSaves.openai.reconciled, false);

    const pickersView = await call('GET', '/api/tenants/acme/model-auth/pickers');
    assert.equal(pickersView.status, 200);
    assert.equal(pickersView.body.pendingSaves.openai.pr.number, 41);
    assert.equal(pickersView.body.pickers[0].pendingSave.state, 'pending-review');

    const fleetView = await call('GET', '/api/fleet/model-auth');
    assert.equal(fleetView.status, 200);
    assert.equal(fleetView.body.tenants[0].pendingSaves.openai.pr.number, 41);

    // Repeat Save sequentially and concurrently: zero duplicate PRs or commits.
    const repeat = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
      family: 'openai',
      model: 'openai/gpt-5.5',
    });
    assert.equal(repeat.status, 202);
    assert.equal(repeat.body.pr.number, 41);
    assert.equal(repeat.body.pr.reused, true);
    assert.equal(rig.github.openCalls.length, 1);

    const [c1, c2] = await Promise.all([
      call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      }),
      call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      }),
    ]);
    assert.equal(c1.status, 202);
    assert.equal(c2.status, 202);
    assert.equal(c1.body.pr.number, 41);
    assert.equal(c2.body.pr.number, 41);
    assert.equal(c1.body.pr.reused, true);
    assert.equal(c2.body.pr.reused, true);
    assert.equal(rig.github.openCalls.length, 1, 'concurrent repeat Save must not duplicate PR');

    // At +7 minutes, independent review approves; background reconciler merges PR #41.
    rig.advanceMs(60_000);
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
      ],
    };
    const mergedTick = await rig.status.reconcilePendingSaves();
    assert.equal(mergedTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(rig.github.mergeCalls[0].sha, 'sha-1');
    assert.ok(
      rig.audit.events.some(
        (e) => e.event === 'model-auth.default-model.merged' && e.data.pr.number === 41,
      ),
    );

    // Refresh BEFORE sidecar reconciliation: merged=true, applied=false, reconciled=false.
    const beforeReconcile = await call('GET', '/api/tenants/acme/model-auth');
    assert.equal(beforeReconcile.body.pendingSaves.openai.merged, true);
    assert.equal(beforeReconcile.body.pendingSaves.openai.state, 'merged');
    assert.equal(beforeReconcile.body.pendingSaves.openai.applied, false);
    assert.equal(beforeReconcile.body.pendingSaves.openai.reconciled, false);
    assert.equal(beforeReconcile.body.pendingSaves.openai.currentModel, 'openai/gpt-5.6-sol');
    assert.equal(beforeReconcile.body.pendingSaves.openai.requestedModel, 'openai/gpt-5.5');

    // Repeat Save after merge but before reconciliation returns PR #41 without opening a new PR.
    const afterMergeSave = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
      family: 'openai',
      model: 'openai/gpt-5.5',
    });
    assert.equal(afterMergeSave.status, 200);
    assert.equal(afterMergeSave.body.merged, true);
    assert.equal(afterMergeSave.body.applied, false);
    assert.equal(afterMergeSave.body.reconciled, false);
    assert.equal(afterMergeSave.body.pr.number, 41);
    assert.equal(afterMergeSave.body.pr.reused, true);
    assert.equal(rig.github.openCalls.length, 1);

    // Sidecar reports the new default model: pending save clears as reconciled.
    await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const afterReconcile = await call('GET', '/api/tenants/acme/model-auth');
    assert.equal(afterReconcile.body.pendingSaves, undefined);
    const pickersAfter = await call('GET', '/api/tenants/acme/model-auth/pickers');
    assert.equal(pickersAfter.body.pickers[0].current, 'openai/gpt-5.5');
    assert.equal(pickersAfter.body.pendingSaves, undefined);
  });

  clearMergeClassesCache();
});

test('non-review pending checks stop at SAVE_RESPONSE_BUDGET_MS and merge later in background', async () => {
  clearMergeClassesCache();
  const rig = makeRig({
    checks: {
      pending: 1,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'pending' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
      ],
    },
    mergeWaitSeconds: 300,
    mergePollSeconds: 5,
    saveResponseBudgetMs: 15_000,
  });
  await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
    kind: 'tenant',
    slug: 'acme',
  });

  const t0 = rig.now();
  const out = await rig.status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  const elapsed = rig.now() - t0;

  assert.ok(elapsed <= 15_000, `in-request wait exceeded 15s budget: ${elapsed}ms`);
  assert.equal(out.merged, false);
  assert.equal(out.applied, false);
  assert.equal(out.state, 'pending-checks');
  assert.equal(out.continueOutsideRequest, true);
  assert.deepEqual(out.outstanding, ['fleet-ci']);
  assert.equal(rig.github.mergeCalls.length, 0);

  // Still pending after 6 minutes: background tick refuses to merge.
  rig.advanceMs(360_000);
  const stillPending = await rig.status.reconcilePendingSaves();
  assert.equal(stillPending.merged, 0);
  assert.equal(rig.github.mergeCalls.length, 0);

  // Flips green: advance past backoff and background tick merges.
  rig.advanceMs(15_000);
  rig.github.checks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };
  const merged = await rig.status.reconcilePendingSaves();
  assert.equal(merged.merged, 1);
  assert.equal(rig.github.mergeCalls.length, 1);
  clearMergeClassesCache();
});

test('background reconciler preserves all approval and safety gates', async () => {
  const pendingReviewChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  async function seedPending(opts = {}) {
    clearMergeClassesCache();
    const rig = makeRig({ checks: pendingReviewChecks, ...opts });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, false);
    assert.equal(out.state, 'pending-review');
    return rig;
  }

  // 1. Failed independent review never merges and stops polling.
  {
    const rig = await seedPending();
    rig.github.checks = {
      pending: 0,
      failed: 1,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'failure' },
      ],
    };
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'failed-checks');
  }

  // 2. Skipped or neutral required independent review is never green.
  for (const state of ['skipped', 'neutral']) {
    const rig = await seedPending();
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state },
      ],
    };
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0, `${state} review must not merge`);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'checks-unavailable');
  }

  // 3. Moved PR head never merges.
  {
    const rig = await seedPending();
    rig.github.prs.get(41).headSha = 'sha-moved';
    rig.github.checks = greenChecks;
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'head-moved');
  }

  // 4. Widened PR diff never merges.
  {
    const rig = await seedPending();
    rig.github.prFileDetails[41].push({
      filename: 'policies/merge-classes.yaml',
      status: 'modified',
      patch: '-  unlisted: b\n+  unlisted: a',
    });
    rig.github.checks = greenChecks;
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'not-merged');
  }

  // 5. Missing hubAgent.mergeWhenGreen grant never merges.
  {
    const rig = await seedPending({ policy: POLICY_NO_GRANT });
    rig.github.checks = greenChecks;
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'not-merged');
  }

  // 6. Branch behind base without merge queue never merges.
  {
    const rig = await seedPending();
    rig.github.prs.get(41).mergeableState = 'behind';
    rig.github.queueEnabled = false;
    rig.github.checks = greenChecks;
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'behind-base');
  }

  clearMergeClassesCache();
});

test('reconcilePendingSaves isolates per-row errors, backs off the failing row, and keeps processing later rows', async () => {
  clearMergeClassesCache();
  const rig = makeRig({
    checks: {
      pending: 1,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
      ],
    },
    expectIndependentReview: true,
  });
  rig.github.files['main:spokes/beta/values.yaml'] = VALUES;
  rig.github.files['main:spokes/beta/egress-allowlist.yaml'] = ALLOWLIST;
  await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
    kind: 'tenant',
    slug: 'acme',
  });
  await rig.status.put('beta', pickerReport('openai/gpt-5.6-sol', rig.now()), {
    kind: 'tenant',
    slug: 'beta',
  });

  const saveA = await rig.status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  rig.advanceMs(1_000);
  const saveB = await rig.status.saveDefaultModel(
    'beta',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(saveA.pr.number, 41);
  assert.equal(saveB.pr.number, 42);

  // Row 1 (acme, older updated_at) throws a transient 502; row 2 (beta) is green.
  let pullReads = 0;
  const origPullRequest = rig.github.pullRequest.bind(rig.github);
  rig.github.pullRequest = async (repo, number) => {
    pullReads += 1;
    if (Number(number) === 41) {
      const err = new Error('GitHub 502 Bad Gateway');
      err.status = 502;
      throw err;
    }
    return origPullRequest(repo, number);
  };
  rig.github.checks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  const tick1 = await rig.status.reconcilePendingSaves();
  assert.equal(tick1.errors, 1);
  assert.equal(tick1.merged, 1);
  assert.equal(rig.github.mergeCalls.length, 1);
  assert.equal(rig.github.mergeCalls[0].number, 42);

  const rowA = await rig.status.getPendingSave('acme', 'openai');
  assert.equal(rowA.attempts, 1);
  assert.ok(rowA.nextAttemptAt, 'failing row must be scheduled for backoff');

  // Immediate second tick defers row 1 without calling GitHub.
  const readsBefore = pullReads;
  const tick2 = await rig.status.reconcilePendingSaves();
  assert.equal(tick2.deferred, 1);
  assert.equal(tick2.errors, 0);
  assert.equal(pullReads, readsBefore);
  clearMergeClassesCache();
});

test('reconcilePendingSaves re-reads row inside save lock and does not overwrite a newer Save with head-moved', async () => {
  clearMergeClassesCache();
  const rig = makeRig({
    checks: {
      pending: 1,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
      ],
    },
    expectIndependentReview: true,
  });
  await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
    kind: 'tenant',
    slug: 'acme',
  });

  // Save A opens PR #41 at sha-1 for gpt-5.5.
  const saveA = await rig.status.saveDefaultModel(
    'acme',
    { family: 'openai', model: 'openai/gpt-5.5' },
    HUMAN_ADMIN,
  );
  assert.equal(saveA.pr.number, 41);
  assert.equal(saveA.pr.sha, 'sha-1');

  // Simulate Save B running while reconcilePendingSaves waited on the lock after reading Save A's snapshot.
  const origWithSaveLock = rig.status._withSaveLock.bind(rig.status);
  let injected = false;
  rig.status._withSaveLock = async (slug, family, fn) => {
    if (!injected) {
      injected = true;
      const saveB = await rig.status.saveDefaultModel(
        slug,
        { family, model: 'openai/gpt-5.7' },
        HUMAN_ADMIN,
      );
      assert.equal(saveB.pr.number, 41);
      assert.equal(saveB.pr.sha, 'sha-2');
      assert.equal(saveB.state, 'pending-review');
    }
    return origWithSaveLock(slug, family, fn);
  };

  const raceTick = await rig.status.reconcilePendingSaves();
  rig.status._withSaveLock = origWithSaveLock;
  assert.equal(raceTick.checked, 0);
  assert.equal(raceTick.merged, 0);
  assert.equal(rig.github.mergeCalls.length, 0);

  // DB row still reflects Save B (not clobbered with head-moved).
  const afterRace = await rig.status.getPendingSave('acme', 'openai');
  assert.equal(afterRace.requestedModel, 'openai/gpt-5.7');
  assert.equal(afterRace.prSha, 'sha-2');
  assert.equal(afterRace.state, 'pending-review');

  // Guarded update with stale expectedPrSha returns false and leaves row untouched.
  const guarded = await rig.status.updatePendingSaveState('acme', 'openai', {
    state: 'head-moved',
    reason: 'stale write',
    expectedPrSha: 'sha-1',
  });
  assert.equal(guarded, false);
  assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'pending-review');

  // Once checks go green, the next reconcile tick merges Save B (sha-2).
  rig.github.checks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };
  const mergedTick = await rig.status.reconcilePendingSaves();
  assert.equal(mergedTick.merged, 1);
  assert.equal(rig.github.mergeCalls.length, 1);
  assert.equal(rig.github.mergeCalls[0].sha, 'sha-2');
  clearMergeClassesCache();
});

test('skipped and neutral checks pass when required list is empty, but never bypass independent review or unknown states', async () => {
  // 1. In-request Save merges with skipped/neutral optional check when no required contexts exist.
  for (const state of ['skipped', 'neutral']) {
    clearMergeClassesCache();
    const rig = makeRig({
      expectIndependentReview: false,
      requiredContexts: [],
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'optional-job'],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: 'optional-job', state },
        ],
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, true, `expected in-request merge for ${state} optional check`);
    assert.equal(out.state, 'merged');
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 2. Background reconciler also merges with skipped/neutral optional check when required list is empty.
  for (const state of ['skipped', 'neutral']) {
    clearMergeClassesCache();
    const rig = makeRig({
      expectIndependentReview: false,
      requiredContexts: [],
      checks: {
        pending: 1,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'optional-job'],
        outcomes: [
          { name: 'fleet-ci', state: 'pending' },
          { name: 'optional-job', state },
        ],
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, false);
    assert.equal(out.state, 'pending-checks');

    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['fleet-ci', 'optional-job'],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: 'optional-job', state },
      ],
    };
    const tick = await rig.status.reconcilePendingSaves();
    assert.equal(tick.merged, 1, `expected background merge for ${state} optional check`);
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 3. Even when required list is empty, axle/independent-review skipped/neutral is never treated as success.
  for (const state of ['skipped', 'neutral']) {
    clearMergeClassesCache();
    const rig = makeRig({
      expectIndependentReview: false,
      requiredContexts: [],
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: INDEPENDENT_REVIEW_CONTEXT, state },
        ],
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 409,
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  // 4. Unknown/bogus outcome state with empty required list still fails closed.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      expectIndependentReview: false,
      requiredContexts: [],
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'optional-job'],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: 'optional-job', state: 'bogus' },
        ],
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 409,
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  // 5. With expectIndependentReview enabled, skipped/neutral independent review still refuses.
  for (const state of ['skipped', 'neutral']) {
    clearMergeClassesCache();
    const rig = makeRig({
      expectIndependentReview: true,
      requiredContexts: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: INDEPENDENT_REVIEW_CONTEXT, state },
        ],
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 409,
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  clearMergeClassesCache();
});

test('reconciler backoff, terminal gate refusal, recovery from failed-checks and behind-base, and visible expiry', async () => {
  const pendingReviewChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  async function seedPending(opts = {}) {
    clearMergeClassesCache();
    const rig = makeRig({ checks: pendingReviewChecks, ...opts });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, false);
    assert.equal(out.state, 'pending-review');
    return rig;
  }

  // 1. Gate refusal (not-merged) is terminal: zero further GitHub calls across hours.
  {
    const rig = await seedPending({ policy: POLICY_NO_GRANT });
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    rig.github.checks = greenChecks;
    await rig.status.reconcilePendingSaves();
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'not-merged');
    assert.equal(rig.github.mergeCalls.length, 0);
    const callsAfterRefusal = pullCalls;

    for (const deltaMs of [15_000, 60_000, 3_600_000]) {
      rig.advanceMs(deltaMs);
      const tick = await rig.status.reconcilePendingSaves();
      assert.equal(tick.checked, 0);
    }
    assert.equal(pullCalls, callsAfterRefusal, 'terminal not-merged must not retry GitHub');
    const row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.state, 'not-merged');
    assert.equal(row.reconciled, false);
    assert.equal(row.merged, false);
  }

  // 2. Active backoff defers immediate back-to-back ticks and merges after review approves past 5m.
  {
    const rig = await seedPending();
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    const t1 = await rig.status.reconcilePendingSaves();
    assert.equal(t1.pending, 1);
    assert.equal(pullCalls, 1);

    // Back-to-back tick before 15s backoff elapses makes zero GitHub calls.
    const t2 = await rig.status.reconcilePendingSaves();
    assert.equal(t2.deferred, 1);
    assert.equal(pullCalls, 1);

    // Advance past 5m and flip review green: reconciler merges.
    rig.advanceMs(6 * 60_000);
    rig.github.checks = greenChecks;
    const t3 = await rig.status.reconcilePendingSaves();
    assert.equal(t3.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 3. Recovery from failed-checks after backoff when CI re-run passes on the same SHA.
  {
    const rig = await seedPending();
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    rig.github.checks = {
      pending: 0,
      failed: 1,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'failure' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
      ],
    };
    await rig.status.reconcilePendingSaves();
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'failed-checks');
    const callsAtFail = pullCalls;

    // Deferred at +15s (60s backoff for recoverable states).
    rig.advanceMs(15_000);
    const deferred = await rig.status.reconcilePendingSaves();
    assert.equal(deferred.deferred, 1);
    assert.equal(pullCalls, callsAtFail);

    // CI re-run turns green; at +60s reconciler re-verifies gates and merges.
    rig.advanceMs(60_000);
    rig.github.checks = greenChecks;
    const recovered = await rig.status.reconcilePendingSaves();
    assert.equal(recovered.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 4. Recovery from behind-base after backoff when base catches up on the same SHA.
  {
    const rig = await seedPending();
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    rig.github.prs.get(41).mergeableState = 'behind';
    rig.github.queueEnabled = false;
    rig.github.checks = greenChecks;
    await rig.status.reconcilePendingSaves();
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'behind-base');
    const callsAtBehind = pullCalls;

    rig.advanceMs(15_000);
    const deferred = await rig.status.reconcilePendingSaves();
    assert.equal(deferred.deferred, 1);
    assert.equal(pullCalls, callsAtBehind);

    rig.advanceMs(60_000);
    rig.github.prs.get(41).mergeableState = 'clean';
    const recovered = await rig.status.reconcilePendingSaves();
    assert.equal(recovered.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 5. Expiry transitions to visible terminal expired state (never applied/reconciled) and stops GitHub calls.
  {
    const rig = await seedPending();
    await withSaveServer(rig, async ({ call }) => {
      let pullCalls = 0;
      const origPull = rig.github.pullRequest.bind(rig.github);
      rig.github.pullRequest = async (repo, number) => {
        pullCalls += 1;
        return origPull(repo, number);
      };
      rig.advanceMs(24 * 60 * 60 * 1000 + 1_000);
      await rig.status.reconcilePendingSaves();
      assert.equal(pullCalls, 0, 'expiry should not call GitHub');

      const statusView = await call('GET', '/api/tenants/acme/model-auth');
      assert.equal(statusView.status, 200);
      assert.equal(statusView.body.pendingSaves.openai.state, 'expired');
      assert.equal(statusView.body.pendingSaves.openai.applied, false);
      assert.equal(statusView.body.pendingSaves.openai.reconciled, false);
      assert.equal(statusView.body.pendingSaves.openai.currentModel, 'openai/gpt-5.6-sol');
      assert.equal(statusView.body.pendingSaves.openai.requestedModel, 'openai/gpt-5.5');

      rig.advanceMs(3_600_000);
      const afterExpiry = await rig.status.reconcilePendingSaves();
      assert.equal(afterExpiry.checked, 0);
      assert.equal(pullCalls, 0);
    });
  }

  clearMergeClassesCache();
});

const POLICY_CLASS_A_APPROVAL = [
  'version: 1',
  'defaults:',
  '  unlisted: b',
  'repos:',
  '  org/fleet:',
  '    a:',
  '      - spokes/**',
  '',
].join('\n');

test('gateway reporting requestedModel never reconciles an open unmerged PR or an unreadable PR state', async () => {
  const pendingChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };

  // 1. Open unmerged PR stays tracked across put(), buildPendingSavesMap(), and reconcilePendingSaves()
  //    even after the gateway reports requestedModel, and reconciles only once merged or closed on GitHub.
  {
    clearMergeClassesCache();
    const rig = makeRig({ checks: pendingChecks, expectIndependentReview: true });
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'pending-review');
    const callsAfterSave = pullCalls;

    // Gateway starts reporting requestedModel out-of-band while PR #41 is still open & unmerged.
    await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    assert.equal(pullCalls, callsAfterSave, 'status put must not call GitHub');
    let row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.reconciled, false, 'put() must not reconcile an unmerged PR');
    assert.equal(row.merged, false);

    // HTTP reads (buildPendingSavesMap) must keep the open unmerged PR tracked without calling GitHub.
    await withSaveServer(rig, async ({ call }) => {
      const statusView = await call('GET', '/api/tenants/acme/model-auth');
      assert.equal(statusView.status, 200);
      assert.equal(statusView.body.pendingSaves.openai.pr.number, 41);
      assert.equal(statusView.body.pendingSaves.openai.merged, false);
      assert.equal(statusView.body.pendingSaves.openai.reconciled, false);
      const pickersView = await call('GET', '/api/tenants/acme/model-auth/pickers');
      assert.equal(pickersView.status, 200);
      assert.equal(pickersView.body.pendingSaves.openai.pr.number, 41);
      const fleetView = await call('GET', '/api/fleet/model-auth');
      assert.equal(fleetView.status, 200);
      assert.equal(fleetView.body.tenants[0].pendingSaves.openai.pr.number, 41);
    });
    assert.equal(pullCalls, callsAfterSave, 'read paths must not poll GitHub');
    row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.reconciled, false, 'buildPendingSavesMap must not reconcile an unmerged PR');

    // Reconciler checks GitHub, sees PR #41 is still open & unmerged with pending checks -> stays tracked & backs off.
    const tick1 = await rig.status.reconcilePendingSaves();
    assert.equal(tick1.reconciled, 0);
    assert.equal(tick1.pending, 1);
    assert.equal(pullCalls, callsAfterSave + 1);
    row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.reconciled, false);
    assert.equal(row.merged, false);
    assert.ok(row.nextAttemptAt, 'open unmerged PR must back off');

    // Immediate next tick defers without calling GitHub.
    const tick2 = await rig.status.reconcilePendingSaves();
    assert.equal(tick2.deferred, 1);
    assert.equal(pullCalls, callsAfterSave + 1);

    // Once PR #41 is closed externally on GitHub without merging, reconciler marks it closed + reconciled.
    rig.advanceMs(60_000);
    rig.github.prs.get(41).state = 'closed';
    rig.github.prs.get(41).merged = false;
    const closedTick = await rig.status.reconcilePendingSaves();
    assert.equal(closedTick.checked, 1);
    row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.state, 'closed');
    assert.equal(row.merged, false);
    assert.equal(row.reconciled, true);
  }

  // 2. When PR #41 WAS merged externally on GitHub and gateway already reports requestedModel,
  //    reconciler confirms merged on GitHub, audits the merge, and marks merged + reconciled.
  {
    clearMergeClassesCache();
    const rig = makeRig({ checks: pendingChecks, expectIndependentReview: true });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.github.prs.get(41).merged = true;
    rig.github.prs.get(41).state = 'closed';
    rig.github.prs.get(41).mergeCommitSha = 'ext-merge-41';
    await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const tick = await rig.status.reconcilePendingSaves();
    assert.equal(tick.reconciled, 1);
    const row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.state, 'merged');
    assert.equal(row.merged, true);
    assert.equal(row.mergeSha, 'ext-merge-41');
    assert.equal(row.reconciled, true);
    assert.ok(
      rig.audit.events.some(
        (e) =>
          e.event === 'model-auth.default-model.merged' &&
          e.data.pr.number === 41 &&
          e.data.pr.mergeSha === 'ext-merge-41',
      ),
    );
  }

  // 3. When GitHub PR state cannot be read (502 error, null, or malformed state) while gateway reports requestedModel,
  //    row is NOT marked reconciled, errors are isolated per row, and backoff prevents retry storms.
  {
    clearMergeClassesCache();
    const rig = makeRig({ checks: pendingChecks, expectIndependentReview: true });
    rig.github.files['main:spokes/beta/values.yaml'] = VALUES;
    rig.github.files['main:spokes/beta/egress-allowlist.yaml'] = ALLOWLIST;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.put('beta', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'beta',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.advanceMs(1_000);
    await rig.status.saveDefaultModel(
      'beta',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );

    // Gateway reports requestedModel for acme, while GitHub 502s on PR #41; beta PR #42 is merged externally.
    await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    rig.github.prs.get(42).merged = true;
    rig.github.prs.get(42).state = 'closed';
    await rig.status.put('beta', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'beta',
    });

    let pr41Reads = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      if (Number(number) === 41) {
        pr41Reads += 1;
        if (pr41Reads === 1) {
          const err = new Error('GitHub 502 Bad Gateway');
          err.status = 502;
          throw err;
        }
        if (pr41Reads === 2) return null;
        return { number: 41, state: 'unknown', merged: false };
      }
      return origPull(repo, number);
    };

    const tick1 = await rig.status.reconcilePendingSaves();
    assert.equal(tick1.errors, 1);
    assert.equal(tick1.reconciled, 1, 'beta row still reconciles despite acme error');
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).reconciled, false);
    assert.equal((await rig.status.getPendingSave('beta', 'openai')).reconciled, true);

    // Immediate tick defers acme without calling GitHub.
    const tickDeferred = await rig.status.reconcilePendingSaves();
    assert.equal(tickDeferred.deferred, 1);
    assert.equal(pr41Reads, 1);

    // After backoff, null response still refuses to guess and backs off again.
    rig.advanceMs(120_000);
    const tick2 = await rig.status.reconcilePendingSaves();
    assert.equal(tick2.reconciled, 0);
    assert.equal(pr41Reads, 2);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).reconciled, false);

    // After backoff, malformed non-open/non-closed PR state still fails closed and never reconciles.
    rig.advanceMs(300_000);
    const tick3 = await rig.status.reconcilePendingSaves();
    assert.equal(tick3.reconciled, 0);
    assert.equal(pr41Reads, 3);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).reconciled, false);
  }

  // 4. Terminal non-closed row (not-merged) stays tracked when gateway reports requestedModel while PR is open
  //    (never merges or reconciles), backs off, and closes once PR is closed on GitHub.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_NO_GRANT,
      checks: pendingChecks,
      expectIndependentReview: true,
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
      ],
    };
    await rig.status.reconcilePendingSaves();
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'not-merged');

    // Gateway now reports requestedModel while PR #41 is still open.
    await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    const tick1 = await rig.status.reconcilePendingSaves();
    assert.equal(tick1.merged, 0);
    assert.equal(tick1.reconciled, 0);
    assert.equal(pullCalls, 1);
    assert.equal(rig.github.mergeCalls.length, 0);
    const rowAfterOpen = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(rowAfterOpen.state, 'not-merged');
    assert.equal(rowAfterOpen.reconciled, false);

    // Immediate tick defers without calling GitHub.
    const tick2 = await rig.status.reconcilePendingSaves();
    assert.equal(tick2.deferred, 1);
    assert.equal(pullCalls, 1);

    // Closing PR #41 on GitHub finally marks the row closed + reconciled.
    rig.advanceMs(120_000);
    rig.github.prs.get(41).state = 'closed';
    await rig.status.reconcilePendingSaves();
    const rowAfterClose = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(rowAfterClose.state, 'closed');
    assert.equal(rowAfterClose.reconciled, true);
  }

  // 5. Open unmerged PR with gateway reporting requestedModel still expires at TTL without marking reconciled
  //    and backs off instead of triggering an immediate GitHub poll.
  {
    clearMergeClassesCache();
    const rig = makeRig({ checks: pendingChecks, expectIndependentReview: true });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    let pullCalls = 0;
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      pullCalls += 1;
      return origPull(repo, number);
    };
    rig.advanceMs(24 * 60 * 60 * 1000 + 1_000);
    await rig.status.reconcilePendingSaves();
    assert.equal(pullCalls, 0, 'expiry should not call GitHub');
    const expired = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(expired.state, 'expired');
    assert.equal(expired.reconciled, false);
    assert.equal(expired.merged, false);

    // Immediate tick after expiry defers without polling GitHub.
    const deferred = await rig.status.reconcilePendingSaves();
    assert.equal(deferred.deferred, 1);
    assert.equal(pullCalls, 0);
  }

  clearMergeClassesCache();
});

test('approval-required policy: background and foreground paths load reviews/logins, block unapproved PRs, merge approved PRs, and fail closed on load errors', async () => {
  const pendingChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  // 1. Approval-required (class a, no hubAgent.mergeWhenGreen):
  //    approval-pending (empty, non-reviewer, self-approval) does NOT merge;
  //    once approved by reviewer app botLogin(), background reconciler merges cleanly.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: pendingChecks,
      expectIndependentReview: true,
      reviewerGithub: {
        async botLogin() {
          return 'hub-reviewer[bot]';
        },
      },
      mergeHumanLogins: ['owner-human'],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'pending-review');

    // Checks go green, but PR has no approving review yet -> must NOT merge and stays pending-review (not terminal not-merged).
    rig.github.checks = greenChecks;
    rig.github.reviews = [
      { author: 'axle-control-api', state: 'APPROVED', commitId: 'sha-1' }, // self-approval by PR author
      { author: 'random-user', state: 'APPROVED', commitId: 'sha-1' }, // unconfigured approver
      { author: 'hub-reviewer[bot]', state: 'COMMENTED', commitId: 'sha-1' }, // not an approval
    ];
    const unapprovedTick = await rig.status.reconcilePendingSaves();
    assert.equal(unapprovedTick.merged, 0);
    assert.equal(unapprovedTick.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 0);
    const pendingRow = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(pendingRow.state, 'pending-review');
    assert.equal(pendingRow.merged, false);
    assert.equal(pendingRow.reconciled, false);
    assert.match(pendingRow.reason || '', /needs an approving review/);

    // Reviewer bot submits APPROVED review -> after backoff, background reconciler merges!
    rig.advanceMs(60_000);
    rig.github.reviews.push({ author: 'hub-reviewer[bot]', state: 'APPROVED', commitId: 'sha-1' });
    const approvedTick = await rig.status.reconcilePendingSaves();
    assert.equal(approvedTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(rig.github.mergeCalls[0].number, 41);
    const mergedRow = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(mergedRow.state, 'merged');
    assert.equal(mergedRow.merged, true);
    assert.equal(mergedRow.reconciled, false);
    const mergedAudit = rig.audit.events.find((e) => e.event === 'model-auth.default-model.merged');
    assert.equal(mergedAudit.data.mergeClass, 'a');
    assert.equal(mergedAudit.data.approval, 'reviewer');
  }

  // 2. Approval-required approved by configured reserved human login (mergeHumanLogins) merges in background.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: pendingChecks,
      expectIndependentReview: true,
      mergeHumanLogins: ['owner-human'],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.github.checks = greenChecks;
    rig.github.reviews = [{ author: 'owner-human', state: 'APPROVED', commitId: 'sha-1' }];
    const tick = await rig.status.reconcilePendingSaves();
    assert.equal(tick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    const mergedAudit = rig.audit.events.find((e) => e.event === 'model-auth.default-model.merged');
    assert.equal(mergedAudit.data.approval, 'human');
  }

  // 3. Synchronous foreground Save with approval-required policy:
  //    stays pending (no merge) when unapproved, merges immediately when approved.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: greenChecks,
      expectIndependentReview: false,
      requiredContexts: ['fleet-ci'],
      mergeReviewerLogins: ['reviewer-bot[bot]'],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const pendingSave = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(pendingSave.merged, false);
    assert.equal(pendingSave.state, 'pending-review');
    assert.equal(pendingSave.continueOutsideRequest, true);
    assert.equal(rig.github.mergeCalls.length, 0);

    // Repeat Save after reviewer approves merges immediately synchronously.
    rig.github.reviews = [{ author: 'reviewer-bot[bot]', state: 'APPROVED', commitId: 'sha-1' }];
    const approvedSave = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(approvedSave.merged, true);
    assert.equal(approvedSave.state, 'merged');
    assert.equal(approvedSave.approval, 'reviewer');
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 4. Failing to load PR reviews (throws error or incomplete listPullRequestReviewsAll) fails closed in background and foreground.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: pendingChecks,
      expectIndependentReview: true,
      mergeReviewerLogins: ['reviewer-bot[bot]'],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );

    rig.github.checks = greenChecks;
    rig.github.reviews = () => {
      throw new Error('GitHub reviews endpoint 502');
    };
    const errTick = await rig.status.reconcilePendingSaves();
    assert.equal(errTick.errors, 1);
    assert.equal(errTick.merged, 0);
    assert.equal(rig.github.mergeCalls.length, 0);
    const afterErr = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(
      afterErr.state,
      'pending-review',
      'transient review-load error must not brick row',
    );
    assert.ok(afterErr.nextAttemptAt, 'transient review-load error must back off');

    // Incomplete paginated reviews (complete: false) also fail closed.
    rig.advanceMs(120_000);
    rig.github.listPullRequestReviewsAll = async () => ({
      items: [{ author: 'reviewer-bot[bot]', state: 'APPROVED', commitId: 'sha-1' }],
      complete: false,
      pages: 50,
    });
    const incompleteTick = await rig.status.reconcilePendingSaves();
    assert.equal(incompleteTick.errors, 1);
    assert.equal(incompleteTick.merged, 0);
    assert.equal(rig.github.mergeCalls.length, 0);

    // Foreground Save also fails closed when reviews cannot be loaded.
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 502 && /reviews/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  // 5. Failing to resolve reviewerGithub.botLogin() fails closed (never merges) and backs off.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: pendingChecks,
      expectIndependentReview: true,
      reviewerGithub: {
        async botLogin() {
          throw new Error('GitHub App identity unavailable');
        },
      },
      reviews: [{ author: 'hub-reviewer[bot]', state: 'APPROVED', commitId: 'sha-1' }],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.github.checks = greenChecks;
    const tick = await rig.status.reconcilePendingSaves();
    assert.equal(tick.errors, 1);
    assert.equal(tick.merged, 0);
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'pending-review');
  }

  // 6. Missing listPullRequestReviews capability when approval is required fails closed (no merge).
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: pendingChecks,
      expectIndependentReview: true,
      mergeReviewerLogins: ['reviewer-bot[bot]'],
    });
    delete rig.github.listPullRequestReviews;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.github.checks = greenChecks;
    const tick = await rig.status.reconcilePendingSaves();
    assert.equal(tick.errors, 1);
    assert.equal(tick.merged, 0);
    assert.equal(rig.github.mergeCalls.length, 0);

    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 502 && /reviews/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  clearMergeClassesCache();
});

test('approval-required policy: approvals must match current head commitId in both foreground and background paths', async () => {
  const pendingChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  // 1. Background path (reconcilePendingSave): Save 1 (sha-1) is approved, then Save 2 reuses PR #41
  //    with sha-2. Approval on sha-1 and missing/null commitId approvals must NOT merge sha-2;
  //    only an approval matching sha-2 merges it.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: pendingChecks,
      expectIndependentReview: true,
      reviewerGithub: {
        async botLogin() {
          return 'hub-reviewer[bot]';
        },
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const save1 = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(save1.pr.number, 41);
    assert.equal(save1.pr.sha, 'sha-1');

    // Save 2 pushes a new head commit (sha-2) on the reused PR branch.
    const save2 = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.7' },
      HUMAN_ADMIN,
    );
    assert.equal(save2.pr.number, 41);
    assert.equal(save2.pr.sha, 'sha-2');
    assert.equal(save2.merged, false);

    // Checks turn green on sha-2, but the only APPROVED review is for older sha-1 -> must NOT merge.
    rig.github.checks = greenChecks;
    rig.github.reviews = [{ author: 'hub-reviewer[bot]', state: 'APPROVED', commitId: 'sha-1' }];
    const staleTick = await rig.status.reconcilePendingSaves();
    assert.equal(staleTick.merged, 0, 'approval on older SHA must not merge newer head');
    assert.equal(staleTick.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'pending-review');

    // Missing, null, or blank commitId approvals must NOT merge.
    rig.advanceMs(60_000);
    rig.github.reviews = [
      { author: 'hub-reviewer[bot]', state: 'APPROVED' },
      { author: 'hub-reviewer[bot]', state: 'APPROVED', commitId: null },
      { author: 'hub-reviewer[bot]', state: 'APPROVED', commitId: '   ' },
    ];
    const missingCommitTick = await rig.status.reconcilePendingSaves();
    assert.equal(missingCommitTick.merged, 0, 'missing/null commitId must not count as approval');
    assert.equal(missingCommitTick.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'pending-review');

    // Approval matching current head sha-2 merges cleanly.
    rig.advanceMs(60_000);
    rig.github.reviews.push({ author: 'hub-reviewer[bot]', state: 'APPROVED', commitId: 'sha-2' });
    const headApprovedTick = await rig.status.reconcilePendingSaves();
    assert.equal(headApprovedTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(rig.github.mergeCalls[0].sha, 'sha-2');
    const mergedRow = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(mergedRow.state, 'merged');
    assert.equal(mergedRow.merged, true);
  }

  // 2. Foreground path (landWhenGreen via saveDefaultModel): approval on sha-1 or missing/null commitId
  //    must NOT merge sha-2; only an approval on sha-2 merges immediately.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_CLASS_A_APPROVAL,
      checks: greenChecks,
      expectIndependentReview: false,
      requiredContexts: ['fleet-ci'],
      mergeReviewerLogins: ['reviewer-bot[bot]'],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const save1 = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(save1.pr.number, 41);
    assert.equal(save1.pr.sha, 'sha-1');
    assert.equal(save1.merged, false);
    assert.equal(save1.state, 'pending-review');

    // Reviewer approved earlier sha-1, then admin saves a different model (sha-2 on same PR).
    rig.github.reviews = [{ author: 'reviewer-bot[bot]', state: 'APPROVED', commitId: 'sha-1' }];
    const staleForeground = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.7' },
      HUMAN_ADMIN,
    );
    assert.equal(staleForeground.pr.number, 41);
    assert.equal(staleForeground.pr.sha, 'sha-2');
    assert.equal(
      staleForeground.merged,
      false,
      'foreground Save must not merge using older SHA approval',
    );
    assert.equal(staleForeground.state, 'pending-review');
    assert.equal(rig.github.mergeCalls.length, 0);

    // Missing or null commitId must not merge in foreground path either.
    rig.github.reviews = [
      { author: 'reviewer-bot[bot]', state: 'APPROVED' },
      { author: 'reviewer-bot[bot]', state: 'APPROVED', commitId: null },
    ];
    const missingCommitForeground = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.7' },
      HUMAN_ADMIN,
    );
    assert.equal(
      missingCommitForeground.merged,
      false,
      'foreground Save must not merge with missing/null commitId',
    );
    assert.equal(missingCommitForeground.state, 'pending-review');
    assert.equal(rig.github.mergeCalls.length, 0);

    // Approval matching current head sha-2 merges immediately in foreground path.
    rig.github.reviews = [
      { author: 'reviewer-bot[bot]', state: 'APPROVED', commitId: 'sha-1' },
      { author: 'reviewer-bot[bot]', state: 'APPROVED', commitId: 'sha-2' },
    ];
    const approvedForeground = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.7' },
      HUMAN_ADMIN,
    );
    assert.equal(approvedForeground.merged, true);
    assert.equal(approvedForeground.state, 'merged');
    assert.equal(approvedForeground.approval, 'reviewer');
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(rig.github.mergeCalls[0].sha, 'sha-2');
  }

  clearMergeClassesCache();
});

test('cross-instance race: second reconciler refusal or backoff cannot overwrite an already-merged row, and reconciling the merged row still works', async () => {
  const pendingChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  function makeInstancePair() {
    clearMergeClassesCache();
    let nowMs = Date.parse('2026-12-30T00:00:00Z');
    const pool = new FakePool();
    const audit = new FakeAudit();
    const tenants = {
      get: async (slug) => ({ slug, namespace: slug === 'hub' ? 'hub' : '' }),
      list: async () => [{ slug: 'acme' }],
      mustExist: async (slug) => ({ slug }),
    };
    const github = makeFakeGitHub({
      policy: POLICY_GRANT,
      checks: pendingChecks,
      requiredContexts: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    });
    const mkStatus = () =>
      new ModelAuthStatus({
        pool,
        audit,
        tenants,
        github,
        fleet: { repo: 'org/fleet', base: 'main' },
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
        expectIndependentReview: true,
      });
    return {
      pool,
      audit,
      github,
      instanceA: mkStatus(),
      instanceB: mkStatus(),
      now: () => nowMs,
      advanceMs: (ms) => {
        nowMs += ms;
      },
    };
  }

  // 1. Two reconcilers race on mergePullRequest: instanceA merges and persists merged=true;
  //    instanceB receives a merge refusal ({ merged: false }) and attempts to write not-merged.
  //    The merged row must remain intact, and reconciling it once the gateway updates must work.
  {
    const pair = makeInstancePair();
    await pair.instanceA.put('acme', pickerReport('openai/gpt-5.6-sol', pair.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const saved = await pair.instanceA.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.pr.number, 41);
    assert.equal(saved.merged, false);

    pair.github.checks = greenChecks;
    const origMerge = pair.github.mergePullRequest.bind(pair.github);
    let mergeAttempt = 0;
    let bothEnteredResolve;
    const bothEntered = new Promise((resolve) => {
      bothEnteredResolve = resolve;
    });
    let releaseB;
    const waitB = new Promise((resolve) => {
      releaseB = resolve;
    });
    const origAuditAppend = pair.audit.append.bind(pair.audit);
    pair.audit.append = async (ev) => {
      const out = await origAuditAppend(ev);
      if (ev.event === 'model-auth.default-model.merged') {
        releaseB();
      }
      return out;
    };
    pair.github.mergePullRequest = async (repo, number, opts) => {
      mergeAttempt += 1;
      const myAttempt = mergeAttempt;
      if (mergeAttempt === 2) bothEnteredResolve();
      await bothEntered;
      if (myAttempt === 1) {
        return origMerge(repo, number, opts);
      }
      // Instance B waits until instance A has merged and written merged=true to DB, then receives GitHub refusal.
      await waitB;
      return { sha: null, merged: false, message: 'Pull Request is not mergeable' };
    };

    const [resA, resB] = await Promise.all([
      pair.instanceA.reconcilePendingSaves(),
      pair.instanceB.reconcilePendingSaves(),
    ]);
    assert.equal(resA.merged, 1);
    assert.equal(resB.merged, 0);

    const row = await pair.instanceA.getPendingSave('acme', 'openai');
    assert.equal(
      row.state,
      'merged',
      'refusal from racing reconciler must not overwrite merged row',
    );
    assert.equal(row.merged, true);
    assert.equal(row.mergeSha, 'merge-41');
    assert.equal(row.reconciled, false);
    assert.equal(
      pair.audit.events.filter((e) => e.event === 'model-auth.default-model.merged').length,
      1,
    );

    // Backoff write and unmerged upsert for the same merged PR also cannot overwrite it.
    const backoffOk = await pair.instanceB.recordPendingSaveBackoff('acme', 'openai', 'sha-1', 0);
    assert.equal(backoffOk, false);
    const afterBackoff = await pair.instanceA.getPendingSave('acme', 'openai');
    assert.equal(afterBackoff.merged, true);
    assert.equal(afterBackoff.attempts, 0);
    assert.equal(afterBackoff.nextAttemptAt, null);

    const staleUpsert = await pair.instanceB.upsertPendingSave({
      slug: 'acme',
      family: 'openai',
      target: 'spoke',
      requestedModel: 'openai/gpt-5.5',
      fromModel: 'openai/gpt-5.6-sol',
      path: 'spokes/acme/values.yaml',
      key: 'sidecar.modelAuthChain.openaiModel',
      prNumber: 41,
      prUrl: saved.pr.url,
      prBranch: saved.pr.branch,
      prSha: 'sha-1',
      state: 'pending-review',
      outstanding: [],
      reason: 'stale foreground write',
      merged: false,
      mergeSha: null,
      reconciled: false,
      actor: 'human:admin@example.test',
    });
    assert.equal(staleUpsert, false);
    const afterUpsert = await pair.instanceA.getPendingSave('acme', 'openai');
    assert.equal(afterUpsert.state, 'merged');
    assert.equal(afterUpsert.merged, true);
    assert.equal(afterUpsert.mergeSha, 'merge-41');

    // Legitimate transition: once gateway reports requestedModel, reconciling the merged row works.
    await pair.pool.query(
      `INSERT INTO model_auth_status (slug, reported_at, agents, failover_order, capabilities, seats) VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        'acme',
        new Date(pair.now()).toISOString(),
        JSON.stringify(pickerReport('openai/gpt-5.5', pair.now()).agents),
        null,
        null,
        null,
      ],
    );
    const reconciledTick = await pair.instanceB.reconcilePendingSaves();
    assert.equal(reconciledTick.reconciled, 1);
    const reconciledRow = await pair.instanceA.getPendingSave('acme', 'openai');
    assert.equal(reconciledRow.merged, true);
    assert.equal(reconciledRow.state, 'merged');
    assert.equal(reconciledRow.reconciled, true);
  }

  // 2. Two reconcilers race where instanceB receives HttpError(409) or a 502 error (backoff path):
  //    neither overwrites the merged row written by instanceA.
  for (const mode of ['409', '502']) {
    const pair = makeInstancePair();
    await pair.instanceA.put('acme', pickerReport('openai/gpt-5.6-sol', pair.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await pair.instanceA.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    pair.github.checks = greenChecks;
    const origMerge = pair.github.mergePullRequest.bind(pair.github);
    let mergeAttempt = 0;
    let bothEnteredResolve;
    const bothEntered = new Promise((resolve) => {
      bothEnteredResolve = resolve;
    });
    let releaseB;
    const waitB = new Promise((resolve) => {
      releaseB = resolve;
    });
    const origAuditAppend = pair.audit.append.bind(pair.audit);
    pair.audit.append = async (ev) => {
      const out = await origAuditAppend(ev);
      if (ev.event === 'model-auth.default-model.merged') {
        releaseB();
      }
      return out;
    };
    pair.github.mergePullRequest = async (repo, number, opts) => {
      mergeAttempt += 1;
      const myAttempt = mergeAttempt;
      if (mergeAttempt === 2) bothEnteredResolve();
      await bothEntered;
      if (myAttempt === 1) {
        return origMerge(repo, number, opts);
      }
      await waitB;
      if (mode === '409') {
        throw new HttpError(409, 'Pull Request is already merged');
      }
      const err = new Error('GitHub 502 Bad Gateway');
      err.status = 502;
      throw err;
    };

    const [resA] = await Promise.all([
      pair.instanceA.reconcilePendingSaves(),
      pair.instanceB.reconcilePendingSaves(),
    ]);
    assert.equal(resA.merged, 1);

    const row = await pair.instanceA.getPendingSave('acme', 'openai');
    assert.equal(row.state, 'merged', `${mode} race must not overwrite merged row`);
    assert.equal(row.merged, true);
    assert.equal(row.mergeSha, 'merge-41');
    assert.equal(row.attempts, 0);
    assert.equal(row.nextAttemptAt, null);
  }

  clearMergeClassesCache();
});

test('hubAgent.mergeWhenGreen grant skips reading PR reviews and reviewer botLogin even if those reads fail', async () => {
  const pendingChecks = {
    pending: 1,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'pending' },
    ],
  };
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' },
    ],
  };

  // 1. Foreground granted merge succeeds without calling listPullRequestReviews* or botLogin().
  {
    clearMergeClassesCache();
    let reviewReads = 0;
    let botLoginReads = 0;
    const rig = makeRig({
      policy: POLICY_GRANT,
      checks: greenChecks,
      expectIndependentReview: true,
      reviews: () => {
        reviewReads += 1;
        throw new Error('reviews endpoint unavailable');
      },
      reviewerGithub: {
        async botLogin() {
          botLoginReads += 1;
          throw new Error('reviewer GitHub App unavailable');
        },
      },
    });
    rig.github.listPullRequestReviewsAll = async () => {
      reviewReads += 1;
      throw new Error('reviewsAll endpoint unavailable');
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, true);
    assert.equal(out.state, 'merged');
    assert.equal(out.approval, 'hub-agent-policy');
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(reviewReads, 0, 'granted foreground merge must not read PR reviews');
    assert.equal(botLoginReads, 0, 'granted foreground merge must not resolve reviewer botLogin');
  }

  // 2. Background granted merge succeeds without calling listPullRequestReviews* or botLogin().
  {
    clearMergeClassesCache();
    let reviewReads = 0;
    let botLoginReads = 0;
    const rig = makeRig({
      policy: POLICY_GRANT,
      checks: pendingChecks,
      expectIndependentReview: true,
      reviews: () => {
        reviewReads += 1;
        throw new Error('reviews endpoint unavailable');
      },
      reviewerGithub: {
        async botLogin() {
          botLoginReads += 1;
          throw new Error('reviewer GitHub App unavailable');
        },
      },
    });
    rig.github.listPullRequestReviewsAll = async () => {
      reviewReads += 1;
      throw new Error('reviewsAll endpoint unavailable');
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);

    rig.github.checks = greenChecks;
    const tick = await rig.status.reconcilePendingSaves();
    assert.equal(tick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(reviewReads, 0, 'granted background merge must not read PR reviews');
    assert.equal(botLoginReads, 0, 'granted background merge must not resolve reviewer botLogin');
  }

  // 3. Core class never uses the hubAgent.mergeWhenGreen grant and still fails closed when reviews fail.
  {
    clearMergeClassesCache();
    const policyCoreListed = [
      'version: 1',
      'defaults:',
      '  unlisted: core',
      'repos:',
      '  org/fleet:',
      '    core:',
      '      - spokes/**',
      'hubAgent:',
      '  mergeWhenGreen:',
      '    - a',
      '    - b',
      '    - green',
      '    - core',
      '',
    ].join('\n');
    let reviewReads = 0;
    const rig = makeRig({
      policy: policyCoreListed,
      checks: greenChecks,
      expectIndependentReview: true,
      reviews: () => {
        reviewReads += 1;
        throw new Error('reviews endpoint unavailable');
      },
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 502 && /reviews/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.ok(reviewReads > 0, 'core class must never bypass approval loading');
  }

  clearMergeClassesCache();
});

test('foreground Save fails closed when requiredStatusContexts throws, returns malformed data, or lacks baseRef, persists pending row, and recovers when read succeeds', async () => {
  const observedGreenChecks = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['fleet-ci'],
    outcomes: [{ name: 'fleet-ci', state: 'success' }],
  };

  // 1. Foreground Save when requiredStatusContexts throws: never merges, persists tracked pending row
  //    (202 checks-unavailable), repeat Save reuses PR without merging, and background reconciler
  //    enforces the newly-read required ruleset checks once protection metadata recovers.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: observedGreenChecks,
      expectIndependentReview: false,
      requiredContexts: ['fleet-ci'],
    });
    rig.github.requiredStatusContexts = async () => {
      const err = new Error('github GET /rules/branches/main -> 403: Forbidden');
      err.status = 403;
      throw err;
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await withSaveServer(rig, async ({ call }) => {
      const first = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(first.status, 202, 'unreadable required checks must not return 200');
      assert.equal(first.body.merged, false);
      assert.equal(first.body.applied, false);
      assert.equal(first.body.reconciled, false);
      assert.equal(first.body.state, 'checks-unavailable');
      assert.equal(first.body.continueOutsideRequest, true);
      assert.equal(first.body.pr.number, 41);
      assert.match(first.body.reason || '', /required status checks could not be read/);
      assert.equal(rig.github.mergeCalls.length, 0, 'must never merge when required contexts fail');

      // Pending row is persisted and visible on status reads (never stranded).
      const savedRow = await rig.status.getPendingSave('acme', 'openai');
      assert.ok(savedRow, 'foreground failure must persist tracked pending save row');
      assert.equal(savedRow.prNumber, 41);
      assert.equal(savedRow.state, 'checks-unavailable');
      assert.equal(savedRow.merged, false);
      assert.equal(savedRow.reconciled, false);

      const statusView = await call('GET', '/api/tenants/acme/model-auth');
      assert.equal(statusView.status, 200);
      assert.equal(statusView.body.pendingSaves.openai.state, 'checks-unavailable');
      assert.equal(statusView.body.pendingSaves.openai.pr.number, 41);

      // Repeat Save while still unreadable reuses the PR without duplicating or merging.
      const repeat = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(repeat.status, 202);
      assert.equal(repeat.body.merged, false);
      assert.equal(repeat.body.state, 'checks-unavailable');
      assert.equal(repeat.body.pr.number, 41);
      assert.equal(repeat.body.pr.reused, true);
      assert.equal(rig.github.openCalls.length, 1);
      assert.equal(rig.github.mergeCalls.length, 0);

      // Protection metadata recovers and reveals a required ruleset check that has not reported yet.
      rig.github.requiredStatusContexts = async () => ['fleet-ci', 'ruleset-gate'];
      const gatedTick = await rig.status.reconcilePendingSaves();
      assert.equal(gatedTick.merged, 0, 'must wait for recovered required ruleset check');
      assert.equal(gatedTick.pending, 1);
      assert.equal(rig.github.mergeCalls.length, 0);
      const waitingRow = await rig.status.getPendingSave('acme', 'openai');
      assert.equal(waitingRow.state, 'checks-not-started');
      assert.deepEqual(waitingRow.outstanding, ['ruleset-gate']);

      // Once the required ruleset check passes, background reconciler merges cleanly.
      rig.advanceMs(20_000);
      rig.github.checks = {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'ruleset-gate'],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: 'ruleset-gate', state: 'success' },
        ],
      };
      const mergedTick = await rig.status.reconcilePendingSaves();
      assert.equal(mergedTick.merged, 1);
      assert.equal(rig.github.mergeCalls.length, 1);
      assert.equal(rig.github.mergeCalls[0].number, 41);
      assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'merged');
    });
  }

  // 2. Malformed requiredStatusContexts results in foreground Save fail closed and never merge.
  const sparse = new Array(1);
  for (const [label, malformed] of [
    ['null', null],
    ['undefined', undefined],
    ['object', { contexts: ['fleet-ci'] }],
    ['string', 'fleet-ci'],
    ['empty string entry', ['']],
    ['whitespace string entry', ['   ']],
    ['mixed null entry', ['fleet-ci', null]],
    ['non-string entry', [42]],
    ['sparse array hole', sparse],
  ]) {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: observedGreenChecks,
      expectIndependentReview: false,
    });
    rig.github.requiredStatusContexts = async () => malformed;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, false, `${label}: must not merge`);
    assert.equal(out.state, 'checks-unavailable', `${label}: must be checks-unavailable`);
    assert.equal(out.continueOutsideRequest, true, `${label}: must continue in background`);
    assert.match(out.reason || '', /malformed/, `${label}: reason should note malformed data`);
    assert.equal(rig.github.mergeCalls.length, 0, `${label}: mergePullRequest must not be called`);
    const row = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(row.state, 'checks-unavailable', `${label}: pending row must be persisted`);
  }

  // 3. Missing fresh.baseRef when requiredStatusContexts is present also fails closed.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: observedGreenChecks,
      expectIndependentReview: false,
    });
    const origPull = rig.github.pullRequest.bind(rig.github);
    rig.github.pullRequest = async (repo, number) => {
      const pr = await origPull(repo, number);
      return pr ? { ...pr, baseRef: null } : null;
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, false);
    assert.equal(out.state, 'checks-unavailable');
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  // 4. Unbounded landWhenGreen caller (enableProviderPlugin) refuses with 502 and never merges.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: observedGreenChecks,
      expectIndependentReview: false,
    });
    rig.github.requiredStatusContexts = async () => {
      const err = new Error('github protection 503');
      err.status = 503;
      throw err;
    };
    await assert.rejects(
      () => rig.status.enableProviderPlugin('acme', { family: 'xai' }, HUMAN_ADMIN),
      (err) => err.status === 502 && /required status checks could not be read/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  clearMergeClassesCache();
});

test('background reconciler fails closed on requiredStatusContexts errors/malformed data, retries with backoff, isolates rows, and recovers cleanly', async () => {
  // 1. Two rows: row A fails requiredStatusContexts (error, then malformed) while observed checks
  //    are green and expectIndependentReview is false; row B succeeds and merges independently.
  //    Row A stays unmerged, backs off, then enforces recovered required checks and merges once green.
  {
    clearMergeClassesCache();
    const pendingChecks = {
      pending: 1,
      failed: 0,
      total: 1,
      names: ['fleet-ci'],
      outcomes: [{ name: 'fleet-ci', state: 'pending' }],
    };
    const rig = makeRig({
      checks: pendingChecks,
      expectIndependentReview: false,
      requiredContexts: ['fleet-ci'],
    });
    rig.github.files['main:spokes/beta/values.yaml'] = VALUES;
    rig.github.files['main:spokes/beta/egress-allowlist.yaml'] = ALLOWLIST;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await rig.status.put('beta', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'beta',
    });

    const saveA = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    rig.advanceMs(1_000);
    const saveB = await rig.status.saveDefaultModel(
      'beta',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saveA.pr.number, 41);
    assert.equal(saveB.pr.number, 42);

    // Observed checks look green for both, including an optional skipped check.
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['fleet-ci', 'optional-job'],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: 'optional-job', state: 'skipped' },
      ],
    };

    // Row A (acme, PR #41) hits a 502 on requiredStatusContexts; row B (beta, PR #42) reads [].
    let reqCalls = 0;
    rig.github.requiredStatusContexts = async () => {
      reqCalls += 1;
      if (reqCalls === 1) {
        const err = new Error('GitHub 502 Bad Gateway');
        err.status = 502;
        throw err;
      }
      return [];
    };

    const tick1 = await rig.status.reconcilePendingSaves();
    assert.equal(tick1.merged, 1, 'beta row must still merge cleanly');
    assert.equal(tick1.pending, 1, 'acme row must stay pending');
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal(rig.github.mergeCalls[0].number, 42, 'only beta PR #42 may merge');

    const rowA1 = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(rowA1.state, 'checks-unavailable');
    assert.equal(rowA1.merged, false);
    assert.equal(rowA1.reconciled, false);
    assert.equal(rowA1.attempts, 1);
    assert.ok(rowA1.nextAttemptAt, 'failing row must schedule backoff');
    assert.match(rowA1.reason || '', /required status checks could not be read/);

    // Immediate next tick defers row A without calling GitHub.
    const callsBeforeDefer = reqCalls;
    const deferTick = await rig.status.reconcilePendingSaves();
    assert.equal(deferTick.deferred, 1);
    assert.equal(reqCalls, callsBeforeDefer);
    assert.equal(rig.github.mergeCalls.length, 1);

    // After 60s backoff, malformed requiredStatusContexts result still fails closed and backs off.
    rig.advanceMs(60_000);
    rig.github.requiredStatusContexts = async () => {
      reqCalls += 1;
      return { malformed: true };
    };
    const tick2 = await rig.status.reconcilePendingSaves();
    assert.equal(tick2.merged, 0);
    assert.equal(tick2.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    const rowA2 = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(rowA2.state, 'checks-unavailable');
    assert.equal(rowA2.attempts, 2);
    assert.match(rowA2.reason || '', /malformed/);

    // Still deferred at +60s (2nd recoverable backoff is 120s).
    rig.advanceMs(60_000);
    const deferTick2 = await rig.status.reconcilePendingSaves();
    assert.equal(deferTick2.deferred, 1);

    // After 120s backoff, requiredStatusContexts recovers and reveals a required ruleset check.
    rig.advanceMs(60_000);
    rig.github.requiredStatusContexts = async () => ['fleet-ci', 'ruleset-required'];
    const tick3 = await rig.status.reconcilePendingSaves();
    assert.equal(tick3.merged, 0, 'must not merge before recovered required check reports');
    assert.equal(tick3.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    const rowA3 = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(rowA3.state, 'checks-not-started');
    assert.deepEqual(rowA3.outstanding, ['ruleset-required']);

    // Once ruleset-required succeeds, background reconciler merges row A after active backoff.
    rig.advanceMs(20_000);
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 3,
      names: ['fleet-ci', 'optional-job', 'ruleset-required'],
      outcomes: [
        { name: 'fleet-ci', state: 'success' },
        { name: 'optional-job', state: 'skipped' },
        { name: 'ruleset-required', state: 'success' },
      ],
    };
    const tick4 = await rig.status.reconcilePendingSaves();
    assert.equal(tick4.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 2);
    assert.equal(rig.github.mergeCalls[1].number, 41);
    const rowA4 = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(rowA4.state, 'merged');
    assert.equal(rowA4.merged, true);
  }

  // 2. Recovery to genuinely unprotected branch (requiredStatusContexts returns []) still tolerates
  //    optional skipped/neutral checks and merges cleanly.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'optional-job'],
        outcomes: [
          { name: 'fleet-ci', state: 'success' },
          { name: 'optional-job', state: 'neutral' },
        ],
      },
      expectIndependentReview: false,
    });
    rig.github.requiredStatusContexts = async () => {
      const err = new Error('transient 503');
      err.status = 503;
      throw err;
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'checks-unavailable');
    assert.equal(rig.github.mergeCalls.length, 0);

    // Later read succeeds with empty [] (genuinely unprotected branch): optional neutral check is tolerated.
    rig.github.requiredStatusContexts = async () => [];
    const recoveredTick = await rig.status.reconcilePendingSaves();
    assert.equal(recoveredTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'merged');
  }

  // 3. Even when expectIndependentReview is true and axle/independent-review is already green,
  //    failing requiredStatusContexts must still fail closed in both foreground and background.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: [INDEPENDENT_REVIEW_CONTEXT],
        outcomes: [{ name: INDEPENDENT_REVIEW_CONTEXT, state: 'success' }],
      },
      expectIndependentReview: true,
    });
    rig.github.requiredStatusContexts = async () => {
      const err = new Error('GitHub 403 Forbidden');
      err.status = 403;
      throw err;
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'checks-unavailable');
    assert.equal(rig.github.mergeCalls.length, 0);

    const bgFail = await rig.status.reconcilePendingSaves();
    assert.equal(bgFail.merged, 0);
    assert.equal(bgFail.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'checks-unavailable');
  }

  clearMergeClassesCache();
});

function makeJsonReply(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => text,
  };
}

function makeRealRequiredContextsReader(fetchImpl, { permissions } = {}) {
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = {
    token: 'ghs_cached',
    exp: now + 120_000,
    ...(permissions ? { permissions } : {}),
  };
  return (repo, branch) => client.requiredStatusContexts(repo, branch);
}

test('classic branch protection 403 fails closed when MODEL_SAVE_REQUIRED_CHECKS is unset and enforces configured checks when set across foreground and unbounded Save paths', async () => {
  const classicForbiddenEmptyRules = ({
    permissions = { contents: 'write', pull_requests: 'write' },
  } = {}) =>
    makeRealRequiredContextsReader(
      async (url) => {
        if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
        return makeJsonReply({ message: 'Resource not accessible by integration' }, 403, {
          'x-ratelimit-remaining': '4999',
        });
      },
      { permissions },
    );

  // 1. Classic 403 with MODEL_SAVE_REQUIRED_CHECKS unset (or empty/whitespace/commas-only):
  //    never merges even when all observed checks are green; returns HTTP 202 pending with a
  //    clear message naming administration permission and MODEL_SAVE_REQUIRED_CHECKS, and
  //    persists the pending row so status/picker reads and the reconciler see it.
  for (const [label, saveRequiredChecks] of [
    ['unset (default)', undefined],
    ['empty string', ''],
    ['whitespace only', '   \t  '],
    ['commas and spaces only', ' , ,  , '],
    ['empty array', []],
  ]) {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'status', state: 'success' },
        ],
      },
      expectIndependentReview: false,
      saveRequiredChecks,
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await withSaveServer(rig, async ({ call }) => {
      const res = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(res.status, 202, `${label}: must stay pending (202)`);
      assert.equal(res.body.merged, false, `${label}: must not merge`);
      assert.equal(res.body.applied, false, `${label}: must not be applied`);
      assert.equal(res.body.state, 'checks-unavailable', `${label}: expected checks-unavailable`);
      assert.equal(res.body.continueOutsideRequest, true, `${label}: must continue in background`);
      assert.match(
        res.body.reason || '',
        /administration/i,
        `${label}: pending response must name missing administration permission`,
      );
      assert.match(
        res.body.reason || '',
        /MODEL_SAVE_REQUIRED_CHECKS/,
        `${label}: pending response must name MODEL_SAVE_REQUIRED_CHECKS`,
      );
      assert.equal(rig.github.mergeCalls.length, 0, `${label}: mergePullRequest must not run`);

      const row = await rig.status.getPendingSave('acme', 'openai');
      assert.ok(row, `${label}: pending row must be persisted`);
      assert.equal(row.state, 'checks-unavailable');
      assert.equal(row.merged, false);
      assert.match(row.reason || '', /administration/i);
      assert.match(row.reason || '', /MODEL_SAVE_REQUIRED_CHECKS/);

      const statusView = await call('GET', '/api/tenants/acme/model-auth');
      assert.equal(statusView.status, 200);
      assert.equal(statusView.body.pendingSaves.openai.state, 'checks-unavailable');
      assert.match(statusView.body.pendingSaves.openai.reason || '', /administration/i);
      assert.match(statusView.body.pendingSaves.openai.reason || '', /MODEL_SAVE_REQUIRED_CHECKS/);
    });
  }

  // 2. Classic 403 with MODEL_SAVE_REQUIRED_CHECKS set (trimmed, ignoring empty entries) and all
  //    configured checks green -> merges immediately, even when an unrelated optional check is
  //    skipped or neutral.
  for (const optionalState of ['skipped', 'neutral']) {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 3,
        names: ['fleet-ci', 'deploy/status', 'optional-job'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'status', state: 'success' },
          { name: 'optional-job', kind: 'check', state: optionalState },
        ],
      },
      expectIndependentReview: false,
      saveRequiredChecks: '  fleet-ci , , deploy/status ,  ',
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await withSaveServer(rig, async ({ call }) => {
      const res = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(res.status, 200, `optional=${optionalState}: must merge`);
      assert.equal(res.body.merged, true);
      assert.equal(res.body.state, 'merged');
      assert.equal(rig.github.mergeCalls.length, 1);
    });
  }

  // 3. Classic 403 with MODEL_SAVE_REQUIRED_CHECKS set: missing, pending, or zero checks stay
  //    pending (HTTP 202) and persist the pending row; never merge.
  for (const [label, checks, expectedState, expectedOutstanding] of [
    [
      'configured check missing while another check succeeded',
      {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      'checks-not-started',
      ['deploy/status'],
    ],
    [
      'configured check pending',
      {
        pending: 1,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'status', state: 'pending' },
        ],
      },
      'pending-checks',
      ['deploy/status'],
    ],
    [
      'no checks on head',
      {
        pending: 0,
        failed: 0,
        total: 0,
        names: [],
        outcomes: [],
      },
      'checks-not-started',
      ['fleet-ci', 'deploy/status'],
    ],
  ]) {
    clearMergeClassesCache();
    const rig = makeRig({
      checks,
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci, deploy/status',
      saveResponseBudgetMs: 0,
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await withSaveServer(rig, async ({ call }) => {
      const res = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(res.status, 202, `${label}: expected 202`);
      assert.equal(res.body.merged, false, `${label}: must not merge`);
      assert.equal(res.body.state, expectedState, `${label}: unexpected state`);
      assert.deepEqual(
        res.body.outstanding,
        expectedOutstanding,
        `${label}: unexpected outstanding`,
      );
      assert.equal(rig.github.mergeCalls.length, 0, `${label}: mergePullRequest must not run`);
      const row = await rig.status.getPendingSave('acme', 'openai');
      assert.equal(row.state, expectedState, `${label}: pending row must be persisted`);
    });
  }

  // 4. Classic 403 with MODEL_SAVE_REQUIRED_CHECKS set: failed, skipped, neutral, or unknown
  //    configured check must NEVER merge.
  for (const [label, badState, expectedRe] of [
    ['failed configured check', 'failure', /checks failed/],
    ['error configured check', 'error', /checks failed/],
    ['skipped configured check', 'skipped', /did not conclude success/],
    ['neutral configured check', 'neutral', /did not conclude success/],
    ['unknown configured check', 'unknown', /did not conclude success/],
  ]) {
    clearMergeClassesCache();
    const isFail = badState === 'failure' || badState === 'error';
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: isFail ? 1 : 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'check', state: badState },
        ],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci, deploy/status',
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 409 && expectedRe.test(err.message),
      `${label}: must refuse merge`,
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  // 5. Independent review and approval requirements remain enforced with MODEL_SAVE_REQUIRED_CHECKS.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'status', state: 'success' },
        ],
      },
      expectIndependentReview: true,
      saveRequiredChecks: 'fleet-ci, deploy/status',
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const pending = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(pending.merged, false);
    assert.equal(pending.state, 'pending-review');
    assert.deepEqual(pending.outstanding, [INDEPENDENT_REVIEW_CONTEXT]);
    assert.equal(rig.github.mergeCalls.length, 0);

    // Once independent review also succeeds, repeat Save merges.
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 3,
      names: ['fleet-ci', 'deploy/status', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', kind: 'check', state: 'success' },
        { name: 'deploy/status', kind: 'status', state: 'success' },
        { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
      ],
    };
    const merged = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(merged.merged, true);
    assert.equal(merged.state, 'merged');
    assert.equal(rig.github.mergeCalls.length, 1);
  }
  {
    // Approval requirement (no hubAgent.mergeWhenGreen grant) is still enforced.
    clearMergeClassesCache();
    const rig = makeRig({
      policy: POLICY_NO_GRANT,
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci',
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 403 && /hub agents do not merge/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  // 6. Successfully readable branch protection and rulesets stay unchanged and are NEVER
  //    overridden or weakened by MODEL_SAVE_REQUIRED_CHECKS.
  {
    // 6a. Classic protection 200 defines 'classic-gate'; MODEL_SAVE_REQUIRED_CHECKS='fleet-ci'
    //     does NOT override it.
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci',
      saveResponseBudgetMs: 0,
    });
    rig.github.requiredStatusContexts = makeRealRequiredContextsReader(async (url) => {
      if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
      return makeJsonReply({ required_status_checks: { contexts: ['classic-gate'] } });
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const pending = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(pending.merged, false);
    assert.equal(pending.state, 'checks-not-started');
    assert.deepEqual(pending.outstanding, ['classic-gate']);
    assert.equal(rig.github.mergeCalls.length, 0);

    // When 'classic-gate' succeeds (without 'fleet-ci'), it merges.
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 1,
      names: ['classic-gate'],
      outcomes: [{ name: 'classic-gate', kind: 'check', state: 'success' }],
    };
    const merged = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(merged.merged, true);
    assert.equal(rig.github.mergeCalls.length, 1);
  }
  {
    // 6b. Classic 403 + Rulesets 200 defining 'ruleset-gate': MODEL_SAVE_REQUIRED_CHECKS='fleet-ci'
    //     does NOT weaken or override the ruleset-defined check.
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci',
      saveResponseBudgetMs: 0,
    });
    rig.github.requiredStatusContexts = makeRealRequiredContextsReader(async (url) => {
      if (String(url).includes('/rules/branches/')) {
        return makeJsonReply([
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'ruleset-gate' }] },
          },
        ]);
      }
      return makeJsonReply({ message: 'Resource not accessible by integration' }, 403);
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const pending = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(pending.merged, false);
    assert.equal(pending.state, 'checks-not-started');
    assert.deepEqual(pending.outstanding, ['ruleset-gate']);
    assert.equal(rig.github.mergeCalls.length, 0);
  }
  {
    // 6c. Synthetic ClassicBranchProtectionPermissionError carrying rulesetContexts still
    //     enforces BOTH rulesetContexts and MODEL_SAVE_REQUIRED_CHECKS (never weakens rulesets).
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci',
      saveResponseBudgetMs: 0,
    });
    rig.github.requiredStatusContexts = async () => {
      throw new ClassicBranchProtectionPermissionError(new Error('403'), {
        repo: 'org/fleet',
        branch: 'main',
        rulesetContexts: ['ruleset-gate'],
      });
    };
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const pending = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(pending.merged, false);
    assert.equal(pending.state, 'checks-not-started');
    assert.deepEqual(pending.outstanding, ['ruleset-gate']);
    assert.equal(rig.github.mergeCalls.length, 0);
  }
  {
    // 6d. Unprotected branch (classic 404 + rulesets 200 []) stays unchanged even if
    //     MODEL_SAVE_REQUIRED_CHECKS is set (optional skipped check still merges).
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['other-ci', 'optional-job'],
        outcomes: [
          { name: 'other-ci', kind: 'check', state: 'success' },
          { name: 'optional-job', kind: 'check', state: 'skipped' },
        ],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci',
    });
    rig.github.requiredStatusContexts = makeRealRequiredContextsReader(async (url) => {
      if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
      return makeJsonReply({ message: 'Branch not protected' }, 404);
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, true);
    assert.equal(out.state, 'merged');
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  // 7. Other model-auth Save paths (enableProviderPlugin and saveSubscriptionEgress):
  //    - 403 with list unset -> returns HTTP 202 pending with the clear message;
  //    - 403 with list set and missing check -> returns HTTP 202 pending;
  //    - 403 with list set and skipped configured check -> refuses 409;
  //    - 403 with list set and configured checks green (even with optional skipped) -> merges.
  for (const [label, path] of [
    ['enableProviderPlugin', '/api/tenants/acme/model-auth/plugin'],
    ['saveSubscriptionEgress', '/api/tenants/acme/model-auth/egress'],
  ]) {
    // 7a. Unset list -> 202 pending with clear permission + config message.
    clearMergeClassesCache();
    const rigUnset = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: '',
      mergeWaitSeconds: 0,
    });
    rigUnset.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await withSaveServer(rigUnset, async ({ call }) => {
      const res = await call('POST', path, { family: 'xai' });
      assert.equal(res.status, 202, `${label} unset: expected 202`);
      assert.equal(res.body.merged, false, `${label} unset: must not merge`);
      assert.match(
        res.body.reason || '',
        /administration/i,
        `${label} unset: must name permission`,
      );
      assert.match(
        res.body.reason || '',
        /MODEL_SAVE_REQUIRED_CHECKS/,
        `${label} unset: must name config`,
      );
      assert.equal(rigUnset.github.mergeCalls.length, 0);
    });

    // 7b. Configured list: missing check stays 202 pending, skipped configured check refuses 409,
    //     all configured checks green (with optional skipped) merges 200.
    clearMergeClassesCache();
    const rigSet = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci, deploy/status',
      mergeWaitSeconds: 0,
    });
    rigSet.github.requiredStatusContexts = classicForbiddenEmptyRules();
    await withSaveServer(rigSet, async ({ call }) => {
      const missingRes = await call('POST', path, { family: 'xai' });
      assert.equal(missingRes.status, 202, `${label} missing: expected 202`);
      assert.equal(missingRes.body.merged, false);
      assert.match(missingRes.body.reason || '', /deploy\/status/);
      assert.equal(rigSet.github.mergeCalls.length, 0);

      rigSet.github.checks = {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'check', state: 'skipped' },
        ],
      };
      const skippedRes = await call('POST', path, { family: 'xai' });
      assert.equal(skippedRes.status, 409, `${label} skipped configured: must refuse 409`);
      assert.equal(rigSet.github.mergeCalls.length, 0);

      rigSet.github.checks = {
        pending: 0,
        failed: 0,
        total: 3,
        names: ['fleet-ci', 'deploy/status', 'optional-job'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'status', state: 'success' },
          { name: 'optional-job', kind: 'check', state: 'skipped' },
        ],
      };
      const mergedRes = await call('POST', path, { family: 'xai' });
      assert.equal(mergedRes.status, 200, `${label} green: must merge`);
      assert.equal(mergedRes.body.merged, true);
      assert.equal(rigSet.github.mergeCalls.length, 1);
    });
  }

  // 8. Every other error STILL fails closed EVEN when MODEL_SAVE_REQUIRED_CHECKS IS set and
  //    all configured checks are green: rate-limit 403, unreadable rulesets (403/404/500/malformed),
  //    network errors, and 403 when administration permission is granted.
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['fleet-ci'],
    outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
  };
  const failClosedReaders = [
    [
      'rate-limit 403 (x-ratelimit-remaining: 0)',
      makeRealRequiredContextsReader(async (url) => {
        if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
        return makeJsonReply({ message: 'Forbidden' }, 403, { 'x-ratelimit-remaining': '0' });
      }),
    ],
    [
      'secondary rate-limit 403 (retry-after)',
      makeRealRequiredContextsReader(async (url) => {
        if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
        return makeJsonReply({ message: 'Forbidden' }, 403, { 'retry-after': '60' });
      }),
    ],
    [
      'classic 403 + rulesets 403 (unreadable rulesets)',
      makeRealRequiredContextsReader(async () =>
        makeJsonReply({ message: 'Resource not accessible by integration' }, 403),
      ),
    ],
    [
      'classic 403 + rulesets 404 (missing branch)',
      makeRealRequiredContextsReader(async (url) => {
        if (String(url).includes('/rules/branches/'))
          return makeJsonReply({ message: 'Not Found' }, 404);
        return makeJsonReply({ message: 'Resource not accessible by integration' }, 403);
      }),
    ],
    [
      'classic 403 + rulesets 500',
      makeRealRequiredContextsReader(async (url) => {
        if (String(url).includes('/rules/branches/'))
          return makeJsonReply({ message: 'Server Error' }, 500);
        return makeJsonReply({ message: 'Resource not accessible by integration' }, 403);
      }),
    ],
    [
      'classic 403 + malformed rulesets',
      makeRealRequiredContextsReader(async (url) => {
        if (String(url).includes('/rules/branches/')) return makeJsonReply({ bad: true }, 200);
        return makeJsonReply({ message: 'Resource not accessible by integration' }, 403);
      }),
    ],
    [
      'network error',
      makeRealRequiredContextsReader(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    ],
    [
      'classic 403 despite administration:read permission',
      classicForbiddenEmptyRules({ permissions: { administration: 'read', contents: 'write' } }),
    ],
  ];
  for (const [label, reader] of failClosedReaders) {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: greenChecks,
      expectIndependentReview: false,
      saveRequiredChecks: 'fleet-ci',
    });
    rig.github.requiredStatusContexts = reader;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const out = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(out.merged, false, `${label}: must fail closed and not merge`);
    assert.equal(out.state, 'checks-unavailable', `${label}: must be checks-unavailable`);
    assert.equal(rig.github.mergeCalls.length, 0, `${label}: must not merge`);
  }

  clearMergeClassesCache();
});

test('classic branch protection 403 in background reconciler: fails closed with clear message when unset, enforces MODEL_SAVE_REQUIRED_CHECKS when set, and recovers after permission grant or config update', async () => {
  const classicForbiddenEmptyRules = makeRealRequiredContextsReader(
    async (url) => {
      if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
      return makeJsonReply({ message: 'Resource not accessible by integration' }, 403, {
        'x-ratelimit-remaining': '4999',
      });
    },
    { permissions: { contents: 'write', pull_requests: 'write' } },
  );

  // 1. Foreground Save on classic 403 with list unset persists pending row; background
  //    reconciler keeps it pending with the clear message until operator grants administration
  //    permission, then reconciler merges cleanly.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'status', state: 'success' },
        ],
      },
      expectIndependentReview: false,
      saveRequiredChecks: '',
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'checks-unavailable');
    assert.match(saved.reason || '', /administration/i);
    assert.match(saved.reason || '', /MODEL_SAVE_REQUIRED_CHECKS/);
    assert.equal(rig.github.mergeCalls.length, 0);

    // Background reconciler while still 403 + unset keeps it pending with the clear message.
    const bgStillBlocked = await rig.status.reconcilePendingSaves();
    assert.equal(bgStillBlocked.merged, 0);
    assert.equal(bgStillBlocked.pending, 1);
    assert.equal(rig.github.mergeCalls.length, 0);
    const blockedRow = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(blockedRow.state, 'checks-unavailable');
    assert.match(blockedRow.reason || '', /administration/i);
    assert.match(blockedRow.reason || '', /MODEL_SAVE_REQUIRED_CHECKS/);

    // Operator grants Administration: Read-only -> classic protection reads 200 -> merges!
    rig.advanceMs(120_000);
    rig.github.requiredStatusContexts = makeRealRequiredContextsReader(
      async (url) => {
        if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
        return makeJsonReply({
          required_status_checks: { contexts: ['fleet-ci', 'deploy/status'] },
        });
      },
      { permissions: { administration: 'read', contents: 'write', pull_requests: 'write' } },
    );
    const mergedTick = await rig.status.reconcilePendingSaves();
    assert.equal(mergedTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal((await rig.status.getPendingSave('acme', 'openai')).state, 'merged');
  }

  // 2. Foreground Save on classic 403 with list unset persists pending row; operator sets
  //    MODEL_SAVE_REQUIRED_CHECKS and restarts Control API (new ModelAuthStatus on same pool).
  //    Reconciler enforces every configured check (blocks missing/pending/failed/skipped/neutral/
  //    unknown and other errors), tolerates unrelated optional checks, and merges once green.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: false,
      saveRequiredChecks: '',
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'checks-unavailable');
    assert.equal(rig.github.mergeCalls.length, 0);

    // Simulate Control API restart with MODEL_SAVE_REQUIRED_CHECKS configured, sharing DB pool.
    const restarted = new ModelAuthStatus({
      pool: rig.pool,
      audit: rig.audit,
      tenants: rig.tenants,
      github: rig.github,
      fleet: { repo: 'org/fleet', base: 'main' },
      now: rig.now,
      sleep: async (ms) => rig.advanceMs(ms),
      expectIndependentReview: false,
      saveRequiredChecks: '  fleet-ci , , deploy/status ',
    });

    // Missing configured check 'deploy/status' -> checks-not-started, unmerged.
    await restarted.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    const missingRow = await restarted.getPendingSave('acme', 'openai');
    assert.equal(missingRow.state, 'checks-not-started');
    assert.deepEqual(missingRow.outstanding, ['deploy/status']);

    // Pending configured check -> pending-checks, unmerged.
    rig.advanceMs(120_000);
    rig.github.checks = {
      pending: 1,
      failed: 0,
      total: 2,
      names: ['fleet-ci', 'deploy/status'],
      outcomes: [
        { name: 'fleet-ci', kind: 'check', state: 'success' },
        { name: 'deploy/status', kind: 'status', state: 'pending' },
      ],
    };
    await restarted.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    assert.equal((await restarted.getPendingSave('acme', 'openai')).state, 'pending-checks');

    // Failed configured check -> failed-checks (pending, unmerged).
    rig.advanceMs(120_000);
    rig.github.checks = {
      pending: 0,
      failed: 1,
      total: 2,
      names: ['fleet-ci', 'deploy/status'],
      outcomes: [
        { name: 'fleet-ci', kind: 'check', state: 'success' },
        { name: 'deploy/status', kind: 'status', state: 'failure' },
      ],
    };
    await restarted.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    const failedRow = await restarted.getPendingSave('acme', 'openai');
    assert.equal(failedRow.state, 'failed-checks');
    assert.deepEqual(failedRow.outstanding, ['deploy/status']);

    // Skipped, neutral, or unknown configured check -> checks-unavailable, unmerged.
    for (const badState of ['skipped', 'neutral', 'unknown']) {
      rig.advanceMs(300_000);
      rig.github.checks = {
        pending: 0,
        failed: 0,
        total: 2,
        names: ['fleet-ci', 'deploy/status'],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'success' },
          { name: 'deploy/status', kind: 'check', state: badState },
        ],
      };
      await restarted.reconcilePendingSaves();
      assert.equal(rig.github.mergeCalls.length, 0, `${badState} must not merge in background`);
      const row = await restarted.getPendingSave('acme', 'openai');
      assert.equal(row.state, 'checks-unavailable', `${badState} must keep checks-unavailable`);
      assert.deepEqual(row.outstanding, ['deploy/status']);
    }

    // Rate-limit 403 or unreadable rulesets 403 still fails closed even with configured checks green.
    rig.advanceMs(300_000);
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 3,
      names: ['fleet-ci', 'deploy/status', 'optional-job'],
      outcomes: [
        { name: 'fleet-ci', kind: 'check', state: 'success' },
        { name: 'deploy/status', kind: 'status', state: 'success' },
        { name: 'optional-job', kind: 'check', state: 'skipped' },
      ],
    };
    rig.github.requiredStatusContexts = makeRealRequiredContextsReader(async (url) => {
      if (String(url).includes('/rules/branches/')) return makeJsonReply([]);
      return makeJsonReply({ message: 'API rate limit exceeded' }, 403, {
        'x-ratelimit-remaining': '0',
      });
    });
    await restarted.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0, 'rate-limit 403 must fail closed in background');
    assert.equal((await restarted.getPendingSave('acme', 'openai')).state, 'checks-unavailable');

    // Restore classic-403 permission error with configured checks green (and optional skipped) -> merges!
    rig.advanceMs(300_000);
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules;
    const mergedTick = await restarted.reconcilePendingSaves();
    assert.equal(mergedTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
    assert.equal((await restarted.getPendingSave('acme', 'openai')).state, 'merged');
  }

  // 3. With expectIndependentReview enabled + MODEL_SAVE_REQUIRED_CHECKS, background reconciler
  //    requires BOTH configured checks and axle/independent-review to conclude success.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 0,
        total: 1,
        names: ['fleet-ci'],
        outcomes: [{ name: 'fleet-ci', kind: 'check', state: 'success' }],
      },
      expectIndependentReview: true,
      saveRequiredChecks: 'fleet-ci',
      saveResponseBudgetMs: 0,
    });
    rig.github.requiredStatusContexts = classicForbiddenEmptyRules;
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    const saved = await rig.status.saveDefaultModel(
      'acme',
      { family: 'openai', model: 'openai/gpt-5.5' },
      HUMAN_ADMIN,
    );
    assert.equal(saved.merged, false);
    assert.equal(saved.state, 'pending-review');
    assert.equal(rig.github.mergeCalls.length, 0);

    // Independent review green, configured check skipped -> stays unmerged.
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 2,
      names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', kind: 'check', state: 'skipped' },
        { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
      ],
    };
    await rig.status.reconcilePendingSaves();
    assert.equal(rig.github.mergeCalls.length, 0);
    const skippedRow = await rig.status.getPendingSave('acme', 'openai');
    assert.equal(skippedRow.state, 'checks-unavailable');
    assert.deepEqual(skippedRow.outstanding, ['fleet-ci']);

    // Both configured check and independent review green (+ optional skipped) -> merges!
    rig.advanceMs(300_000);
    rig.github.checks = {
      pending: 0,
      failed: 0,
      total: 3,
      names: ['fleet-ci', 'optional-job', INDEPENDENT_REVIEW_CONTEXT],
      outcomes: [
        { name: 'fleet-ci', kind: 'check', state: 'success' },
        { name: 'optional-job', kind: 'check', state: 'skipped' },
        { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
      ],
    };
    const mergedTick = await rig.status.reconcilePendingSaves();
    assert.equal(mergedTick.merged, 1);
    assert.equal(rig.github.mergeCalls.length, 1);
  }

  clearMergeClassesCache();
});

test('bounded foreground Save persists checks-unavailable pending row when commitChecks returns unavailable or throws, never merges, and reconciles once checks recover', async () => {
  const greenChecks = {
    pending: 0,
    failed: 0,
    total: 2,
    names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    outcomes: [
      { name: 'fleet-ci', kind: 'check', state: 'success' },
      { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
    ],
  };

  // 1. commitChecks returns { unavailable: true } through HTTP Save entry point:
  //    returns 202 promptly, persists checks-unavailable row, does not merge, and
  //    reconciles cleanly once checks recover.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: { unavailable: true },
      expectIndependentReview: true,
      requiredContexts: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await withSaveServer(rig, async ({ call }) => {
      const res = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(res.status, 202);
      assert.equal(res.body.merged, false);
      assert.equal(res.body.applied, false);
      assert.equal(res.body.reconciled, false);
      assert.equal(res.body.state, 'checks-unavailable');
      assert.equal(res.body.continueOutsideRequest, true);
      assert.equal(res.body.pr.number, 41);
      assert.equal(rig.sleeps.length, 0);
      assert.equal(rig.github.mergeCalls.length, 0);

      // Pending row is persisted and visible on status read.
      const row = await rig.status.getPendingSave('acme', 'openai');
      assert.ok(row, 'unavailable commitChecks must persist a pending save row');
      assert.equal(row.prNumber, 41);
      assert.equal(row.state, 'checks-unavailable');
      assert.equal(row.merged, false);
      assert.equal(row.reconciled, false);

      const statusView = await call('GET', '/api/tenants/acme/model-auth');
      assert.equal(statusView.status, 200);
      assert.equal(statusView.body.pendingSaves.openai.state, 'checks-unavailable');
      assert.equal(statusView.body.pendingSaves.openai.pr.number, 41);

      // Repeat Save while still unavailable reuses PR #41 without duplicating or merging.
      const repeat = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(repeat.status, 202);
      assert.equal(repeat.body.pr.number, 41);
      assert.equal(repeat.body.pr.reused, true);
      assert.equal(repeat.body.state, 'checks-unavailable');
      assert.equal(rig.github.openCalls.length, 1);
      assert.equal(rig.github.mergeCalls.length, 0);

      // Checks recover -> background reconciler merges PR #41.
      rig.github.checks = greenChecks;
      const tick = await rig.status.reconcilePendingSaves();
      assert.equal(tick.merged, 1);
      assert.equal(rig.github.mergeCalls.length, 1);
      assert.equal(rig.github.mergeCalls[0].number, 41);
      const mergedRow = await rig.status.getPendingSave('acme', 'openai');
      assert.equal(mergedRow.state, 'merged');
      assert.equal(mergedRow.merged, true);
      assert.equal(mergedRow.reconciled, false);

      // Gateway reports the saved model -> pending save clears as reconciled.
      await rig.status.put('acme', pickerReport('openai/gpt-5.5', rig.now()), {
        kind: 'tenant',
        slug: 'acme',
      });
      const afterReconcile = await call('GET', '/api/tenants/acme/model-auth');
      assert.equal(afterReconcile.body.pendingSaves, undefined);
    });
  }

  // 2. commitChecks throws a transient error (502) on initial read and during polling:
  //    returns 202, persists checks-unavailable row, never merges, and reconciles on recovery.
  for (const [label, throwOnCall] of [
    ['initial commitChecks throws 502', 1],
    ['second poll commitChecks throws 502', 2],
  ]) {
    clearMergeClassesCache();
    let calls = 0;
    const rig = makeRig({
      checks: async () => {
        calls += 1;
        if (calls >= throwOnCall) {
          const err = new Error('github GET /commits/sha-1/check-runs -> 502: Bad Gateway');
          err.status = 502;
          throw err;
        }
        return {
          pending: 1,
          failed: 0,
          total: 2,
          names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
          outcomes: [
            { name: 'fleet-ci', kind: 'check', state: 'pending' },
            { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
          ],
        };
      },
      expectIndependentReview: true,
      requiredContexts: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });

    await withSaveServer(rig, async ({ call }) => {
      const res = await call('POST', '/api/tenants/acme/model-auth/default-model/save', {
        family: 'openai',
        model: 'openai/gpt-5.5',
      });
      assert.equal(res.status, 202, `${label}: expected 202`);
      assert.equal(res.body.merged, false, `${label}: must not merge`);
      assert.equal(res.body.state, 'checks-unavailable', `${label}: expected checks-unavailable`);
      assert.equal(res.body.continueOutsideRequest, true, `${label}: must continue in background`);
      assert.match(res.body.reason || '', /commit checks could not be read/);
      assert.equal(rig.github.mergeCalls.length, 0);

      const row = await rig.status.getPendingSave('acme', 'openai');
      assert.ok(row, `${label}: pending row must be persisted`);
      assert.equal(row.state, 'checks-unavailable');
      assert.equal(row.prNumber, 41);

      // Recovery via background reconciler merges cleanly.
      rig.github.checks = greenChecks;
      const tick = await rig.status.reconcilePendingSaves();
      assert.equal(tick.merged, 1, `${label}: reconciler must merge after recovery`);
      assert.equal(rig.github.mergeCalls.length, 1);
    });
  }

  // 3. Terminal failures remain terminal: failed checks and unbounded unavailable checks still refuse.
  {
    clearMergeClassesCache();
    const rig = makeRig({
      checks: {
        pending: 0,
        failed: 1,
        total: 2,
        names: ['fleet-ci', INDEPENDENT_REVIEW_CONTEXT],
        outcomes: [
          { name: 'fleet-ci', kind: 'check', state: 'failure' },
          { name: INDEPENDENT_REVIEW_CONTEXT, kind: 'status', state: 'success' },
        ],
      },
      expectIndependentReview: true,
    });
    await rig.status.put('acme', pickerReport('openai/gpt-5.6-sol', rig.now()), {
      kind: 'tenant',
      slug: 'acme',
    });
    await assert.rejects(
      () =>
        rig.status.saveDefaultModel(
          'acme',
          { family: 'openai', model: 'openai/gpt-5.5' },
          HUMAN_ADMIN,
        ),
      (err) => err.status === 409 && /checks failed/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);

    // Unbounded caller still refuses { unavailable: true } with 409.
    rig.github.checks = { unavailable: true };
    await assert.rejects(
      () => rig.status.enableProviderPlugin('acme', { family: 'xai' }, HUMAN_ADMIN),
      (err) => err.status === 409 && /CI is unavailable/.test(err.message),
    );
    assert.equal(rig.github.mergeCalls.length, 0);
  }

  clearMergeClassesCache();
});
