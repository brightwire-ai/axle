import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { SAVE_RESPONSE_BUDGET_MS } from '../src/default-model-save-response.js';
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
  mergeWaitSeconds = 300,
  mergePollSeconds = 5,
  saveResponseBudgetMs = SAVE_RESPONSE_BUDGET_MS,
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
  const github = makeFakeGitHub({ policy, checks, requiredContexts });
  const status = new ModelAuthStatus({
    pool,
    audit,
    tenants,
    github,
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

  // Flips green: background tick merges.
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
