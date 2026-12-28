// promote-current-dev (sitepromote.js): the deterministic exact-SHA promotion path. These tests import only
// node-internal modules (no yaml/pg), so they run wherever node --test runs. The requests object is a duck-typed
// store with the same semantics the real Requests class has for the calls SitePromote makes (create, setState,
// list, get); the full-integration pulse approvals live in sitepublish.test.js and requests.test.js.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isStaleForwardRelease,
  PROMOTE_CHANNEL,
  promoteBranchName,
  promotePlan,
  promotePrBody,
  promotePrTitle,
  promotionMergeGate,
  SitePromote,
} from '../src/sitepromote.js';
import { PulseTokenVerifier, parseSitePublish } from '../src/sitepublish.js';
import { jwksFetch, makeKey, mint } from './oidc_helpers.js';

const REPO = 'org/acme-content';
const DEV_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MAIN_SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const MERGE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const OLD_SHA = 'dddddddddddddddddddddddddddddddddddddddd';
const OTHER_SHA = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ROLLBACK_SHA = 'ffffffffffffffffffffffffffffffffffffffff';
const principal = { kind: 'tenant', slug: 'acme' };

function fakeRequests(seed = []) {
  const rows = seed.map((r) => ({
    decisionNote: null,
    approval: null,
    application: {},
    closeReason: null,
    trackingRef: null,
    ...r,
  }));
  let seq = 0;
  return {
    rows,
    async list({ slug } = {}) {
      return rows.filter((r) => (slug ? r.slug === slug : true)).map((r) => ({ ...r }));
    },
    async create(slug, input, who) {
      const row = {
        id: `req-${++seq}`,
        slug,
        kind: input.kind,
        summary: input.summary,
        payload: { ...input.payload },
        status: 'open',
        requester: who?.kind || 'control-api',
        createdAt: new Date().toISOString(),
      };
      rows.push(row);
      return { ...row };
    },
    async setState(r, to, opts = {}) {
      const row = rows.find((x) => x.id === r.id);
      row.status = to;
      if (opts.note !== undefined && opts.note !== null) row.decisionNote = opts.note;
      if (opts.approval) row.approval = opts.approval;
      if (opts.decidedBy) row.decidedBy = opts.decidedBy;
      if (to === 'closed') {
        row.closeReason = opts.closeReason || null;
        row.trackingRef = opts.trackingRef || null;
      }
      return { ...row };
    },
    async get(id) {
      const row = rows.find((x) => x.id === id);
      return row ? { ...row } : null;
    },
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    async refuseSpecialistSitePublish(slug, who) {
      if (who?.kind === 'tenant' && who.persona === 'marketing') {
        throw Object.assign(
          new Error(
            'runtime specialist marketing cannot file site-publish; production publish and rollback stay with main or engineering',
          ),
          { status: 403 },
        );
      }
    },
  };
}

function fakeGithub(state) {
  return {
    headSha: async () => state.mainSha,
    compareStatus: async () => state.compare,
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    createBranch: async (repo, { name, sha }) => {
      if (state.branches.some((b) => b.name === name))
        throw Object.assign(new Error('Reference already exists'), { status: 422 });
      state.branches.push({ name, sha });
      return { ref: `refs/heads/${name}`, sha };
    },
    listBranches: async () =>
      state.branches.map((b) => ({ name: b.name, sha: b.sha, protected: false })),
    listPullRequests: async () =>
      state.prs.filter((p) => p.state === 'open').map((p) => ({ ...p })),
    createPullRequest: async (repo, { title, head, base, body, draft }) => {
      const number = state.prs.length + 10;
      const pr = {
        number,
        title,
        headRef: head,
        baseRef: base,
        body,
        draft,
        author: 'axle-bot',
        state: 'open',
        merged: false,
        headSha: state.devSha,
        url: `https://github.test/${repo}/pull/${number}`,
      };
      state.prs.push(pr);
      return { ...pr };
    },
    commitChecks: async () => {
      state.checksReads += 1;
      return { ...state.checks };
    },
    listPullRequestReviews: async () => state.reviews.map((r) => ({ ...r })),
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    pullRequest: async (repo, number) => {
      const pr = state.prs.find((p) => p.number === number);
      return pr ? { ...pr } : null;
    },
    mergePullRequest: async (repo, number, { sha, method }) => {
      state.mergeCalls.push({ repo, number, sha, method });
      state.mainSha = state.mergeSha;
      const pr = state.prs.find((p) => p.number === number);
      if (pr) {
        pr.merged = true;
        pr.state = 'closed';
        pr.mergeCommit = state.mergeSha;
      }
      return { sha: state.mergeSha, merged: true, message: 'merged' };
    },
    listMergedPullRequests: async () =>
      state.prs
        .filter((p) => p.merged)
        .map((p) => ({
          number: p.number,
          mergeCommit: p.mergeCommit || state.mergeSha,
          headRef: p.headRef,
          baseRef: p.baseRef,
          headSha: p.headSha,
          url: p.url,
        })),
  };
}

function world({ seed = [], ...over } = {}) {
  const state = {
    mainSha: MAIN_SHA,
    compare: 'ahead',
    devSha: DEV_SHA,
    checks: { pending: 0, failed: 0, total: 3, names: ['site-check', 'gitleaks'] },
    reviews: [{ author: 'reviewer-1', state: 'APPROVED' }],
    mergeSha: MERGE_SHA,
    branches: [],
    prs: [],
    mergeCalls: [],
    checksReads: 0,
    sleeps: 0,
    dev: {
      source: { sha: DEV_SHA, ref: 'main' },
      sourceHash: 'src-hash-1',
      builtAt: '2026-10-29T09:00:00Z',
      changedRoutes: ['/blog/hours/'],
    },
    ...over,
  };
  const github = fakeGithub(state);
  const requests = fakeRequests(seed);
  const audit = {
    events: [],
    append: async (e) => {
      audit.events.push(e);
      return e;
    },
  };
  const promote = new SitePromote({
    github,
    requests,
    siteRepos: { acme: REPO },
    devBuild: async (slug) => (slug === 'acme' ? state.dev : null),
    audit,
    now: () => Date.parse('2026-10-29T10:00:00Z'),
    waitSeconds: 0,
    pollSeconds: 0,
    sleep: async () => {
      state.sleeps += 1;
    },
  });
  return { state, github, requests, audit, promote };
}

test('promotePlan: ahead opens a pull request, on-main/behind publishes directly, diverged is refused', () => {
  assert.deepEqual(promotePlan({ devSha: DEV_SHA, mainSha: MAIN_SHA, compare: 'ahead' }), {
    action: 'pr',
  });
  assert.equal(
    promotePlan({ devSha: DEV_SHA, mainSha: DEV_SHA, compare: 'identical' }).action,
    'request',
  );
  assert.equal(
    promotePlan({ devSha: DEV_SHA, mainSha: MAIN_SHA, compare: 'behind' }).action,
    'request',
  );
  const refuse = promotePlan({ devSha: DEV_SHA, mainSha: MAIN_SHA, compare: 'diverged' });
  assert.equal(refuse.action, 'refuse');
  assert.match(refuse.reason, /diverged preview needs a human/);
});

test('promotionMergeGate: only green checks plus an approving review merge; never red, pending, unreviewed or self-approved', () => {
  const checks = { pending: 0, failed: 0, total: 3, names: ['site-check'] };
  assert.deepEqual(
    promotionMergeGate({
      checks,
      reviews: [{ author: 'r1', state: 'APPROVED' }],
      author: 'axle-bot',
    }),
    { merge: true, approval: 'r1' },
  );
  assert.equal(
    promotionMergeGate({
      checks: { ...checks, failed: 1 },
      reviews: [{ author: 'r1', state: 'APPROVED' }],
    }).merge,
    false,
  );
  assert.match(
    promotionMergeGate({ checks: { ...checks, failed: 1 }, reviews: [] }).reason,
    /checks failed/,
  );
  assert.equal(
    promotionMergeGate({
      checks: { ...checks, pending: 2 },
      reviews: [{ author: 'r1', state: 'APPROVED' }],
    }).merge,
    false,
  );
  assert.match(
    promotionMergeGate({ checks: { ...checks, pending: 2 }, reviews: [] }).reason,
    /still pending/,
  );
  assert.equal(
    promotionMergeGate({
      checks: { ...checks, total: 0 },
      reviews: [{ author: 'r1', state: 'APPROVED' }],
    }).merge,
    false,
  );
  assert.match(
    promotionMergeGate({ checks: { ...checks, total: 0 }, reviews: [] }).reason,
    /no completed checks/,
  );
  const unreviewed = promotionMergeGate({ checks, reviews: [], author: 'axle-bot' });
  assert.equal(unreviewed.merge, false);
  assert.match(unreviewed.reason, /source review/);
  assert.equal(
    promotionMergeGate({
      checks,
      reviews: [{ author: 'axle-bot', state: 'APPROVED' }],
      author: 'axle-bot',
    }).merge,
    false,
    'the PR author approving itself is not a review',
  );
  assert.equal(
    promotionMergeGate({
      checks,
      reviews: [{ author: 'r1', state: 'CHANGES_REQUESTED' }],
      author: 'axle-bot',
    }).merge,
    false,
  );
});

test('isStaleForwardRelease: pending site-publish for another sha, never approved/applied rows or a labeled rollback', () => {
  const keep = MERGE_SHA;
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'open', payload: { sha: OLD_SHA } },
      keep,
    ),
    true,
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'needs-human', payload: { sha: OTHER_SHA } },
      keep,
    ),
    true,
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'open', payload: { sha: MERGE_SHA } },
      keep,
    ),
    false,
    'the sha just filed',
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'approved', payload: { sha: OLD_SHA } },
      keep,
    ),
    false,
    'being released',
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'applied', payload: { sha: OLD_SHA } },
      keep,
    ),
    false,
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'open', payload: { sha: ROLLBACK_SHA, rollback: true } },
      keep,
    ),
    false,
    'an explicit rollback stays possible',
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'open', payload: { sha: ROLLBACK_SHA, via: 'rollback' } },
      keep,
    ),
    false,
  );
  assert.equal(
    isStaleForwardRelease(
      { kind: 'site-publish', status: 'closed', payload: { sha: OLD_SHA } },
      keep,
    ),
    false,
  );
  assert.equal(
    isStaleForwardRelease({ kind: 'support', status: 'open', payload: {} }, keep),
    false,
  );
});

test('deterministic names: one branch per (tenant, sha), a fixed title, a body that says what it is', () => {
  assert.equal(promoteBranchName('acme', DEV_SHA), `site-promote/acme-${DEV_SHA.slice(0, 10)}`);
  assert.equal(promoteBranchName('acme', DEV_SHA), promoteBranchName('acme', DEV_SHA));
  assert.equal(
    promotePrTitle('acme', DEV_SHA),
    'Promote the current dev preview to main (aaaaaaaa)',
  );
  const body = promotePrBody({ slug: 'acme', sha: DEV_SHA, builtAt: '2026-10-29T09:00:00Z' });
  assert.match(body, new RegExp(DEV_SHA));
  assert.match(body, /not an authored change/);
  assert.match(body, /exactly one needs-human site-publish/);
  assert.match(body, /No chat approval phrase/);
});

test('promote: ahead of main -> exact-SHA promotion pull request, merge pinned to the sha, exactly one needs-human site-publish for the merge sha', async () => {
  const w = world();
  const out = await w.promote.promote('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(out.action, 'pr');
  assert.equal(out.merged, true);
  assert.equal(out.mergeSha, MERGE_SHA);
  assert.equal(out.pr.number, 10);
  // The branch and the merge are pinned to the exact reviewed sha.
  assert.deepEqual(w.state.branches, [{ name: promoteBranchName('acme', DEV_SHA), sha: DEV_SHA }]);
  assert.deepEqual(w.state.mergeCalls, [
    { repo: REPO, number: 10, sha: DEV_SHA, method: 'squash' },
  ]);
  assert.equal(w.state.prs[0].baseRef, 'main');
  assert.equal(w.state.prs[0].draft, false);
  assert.equal(w.state.prs[0].title, promotePrTitle('acme', DEV_SHA));
  // Exactly one site-publish, needs-human, never approved, bound to the merge sha.
  const rows = w.requests.rows.filter((r) => r.kind === 'site-publish');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.status, 'needs-human');
  assert.equal(row.payload.sha, MERGE_SHA);
  assert.equal(row.payload.channel, PROMOTE_CHANNEL);
  assert.equal(row.payload.via, 'promote-current-dev');
  assert.equal(row.payload.promotionPr, 10);
  assert.equal(row.approval.decision, 'needs-human');
  assert.equal(row.approval.kind, 'promote');
  assert.doesNotMatch(row.status, /approved|applied/, 'filing a publish is not authorization');
  assert.equal(out.request.status, 'needs-human');
  assert.equal(out.filed, true);
  assert.match(row.decisionNote, /the publisher approves this in Pulse/);
  assert.match(row.decisionNote, /not authorization/);
  assert.ok(
    w.audit.events.some(
      (e) =>
        e.event === 'site.promote' &&
        e.subject === DEV_SHA &&
        e.data.merged === true &&
        e.data.mergeSha === MERGE_SHA,
    ),
  );
});

test('promote: never merges red, pending or unreviewed; nothing is filed and nothing is superseded', async () => {
  for (const [checks, reviews, pattern] of [
    [
      { pending: 0, failed: 1, total: 3, names: ['site-check'] },
      [{ author: 'r1', state: 'APPROVED' }],
      /checks failed/,
    ],
    [
      { pending: 2, failed: 0, total: 3, names: ['site-check'] },
      [{ author: 'r1', state: 'APPROVED' }],
      /still pending/,
    ],
    [{ pending: 0, failed: 0, total: 3, names: ['site-check'] }, [], /source review/],
    [
      { pending: 0, failed: 0, total: 3, names: ['site-check'] },
      [{ author: 'axle-bot', state: 'APPROVED' }],
      /source review/,
    ],
  ]) {
    const w = world({ checks, reviews });
    const out = await w.promote.promote('acme', { actor: 'tenant:acme/main', principal });
    assert.equal(out.merged, false, JSON.stringify(out));
    assert.match(out.reason, pattern);
    assert.equal(out.action, 'pr');
    assert.equal(w.state.mergeCalls.length, 0, 'nothing merged');
    assert.equal(w.requests.rows.length, 0, 'nothing filed while the promotion is not merged');
  }
});

test('promote: the dev build already on main files the request directly, without a pull request', async () => {
  const w = world({ mainSha: DEV_SHA, compare: 'identical' });
  const out = await w.promote.promote('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(out.action, 'request');
  assert.equal(out.merged, undefined);
  assert.equal(w.state.prs.length, 0);
  assert.equal(w.state.branches.length, 0);
  assert.equal(out.request.status, 'needs-human');
  const row = await w.requests.get(out.request.id);
  assert.equal(row.payload.sha, DEV_SHA);
  assert.equal(row.payload.origin, 'dev-on-main');
  assert.equal(row.status, 'needs-human');
});

test('promote: a diverged preview is refused; no request, no pull request', async () => {
  const w = world({ compare: 'diverged' });
  await assert.rejects(
    w.promote.promote('acme', { actor: 'tenant:acme/main', principal }),
    (e) => e.status === 409 && /diverged/.test(e.message),
  );
  assert.equal(w.requests.rows.length, 0);
  assert.equal(w.state.prs.length, 0);
});

test('promote: no dev build, no content repo or no devBuild hook are refused before anything is created', async () => {
  await assert.rejects(
    world({ dev: null }).promote.promote('acme', {}),
    (e) => e.status === 409 && /no build manifest/.test(e.message),
  );
  const w = world();
  w.promote.siteRepos = {};
  await assert.rejects(
    w.promote.promote('acme', {}),
    (e) => e.status === 503 && /no content repository/.test(e.message),
  );
});

test('promote: a runtime specialist persona is refused before the pull request, not after the merge', async () => {
  const w = world();
  const specialist = { kind: 'tenant', slug: 'acme', persona: 'marketing' };
  await assert.rejects(
    w.promote.promote('acme', { actor: 'tenant:acme/marketing', principal: specialist }),
    (e) => e.status === 403 && /runtime specialist marketing/.test(e.message),
  );
  assert.equal(w.state.prs.length, 0, 'no promotion pull request');
  assert.equal(w.state.branches.length, 0);
  assert.equal(w.state.mergeCalls.length, 0);
  assert.equal(w.requests.rows.length, 0, 'no publish request');
});

test('promote: stale forward-release requests are superseded and approval-disabled; a labeled rollback and an approved release stay; a second run files nothing new', async () => {
  const seed = [
    {
      id: 'req-old',
      slug: 'acme',
      kind: 'site-publish',
      status: 'open',
      payload: { sha: OLD_SHA, channel: 'pulse' },
    },
    {
      id: 'req-stuck',
      slug: 'acme',
      kind: 'site-publish',
      status: 'needs-human',
      payload: { sha: OTHER_SHA },
    },
    {
      id: 'req-rollback',
      slug: 'acme',
      kind: 'site-publish',
      status: 'open',
      payload: { sha: ROLLBACK_SHA, rollback: true },
    },
    {
      id: 'req-live',
      slug: 'acme',
      kind: 'site-publish',
      status: 'approved',
      payload: { sha: OLD_SHA },
    },
    {
      id: 'req-beta',
      slug: 'beta',
      kind: 'site-publish',
      status: 'open',
      payload: { sha: OLD_SHA },
    },
  ];
  const w = world({ seed });
  const out = await w.promote.promote('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(out.filed, true);
  const by = async (id) => w.requests.get(id);
  const oldRow = await by('req-old');
  assert.equal(oldRow.status, 'closed');
  assert.equal(oldRow.closeReason, 'superseded');
  assert.equal(oldRow.trackingRef, out.request.id);
  assert.match(oldRow.decisionNote, /superseded by the promote-current-dev publish request/);
  assert.match(oldRow.decisionNote, /can no longer be approved/);
  assert.equal((await by('req-stuck')).status, 'closed');
  assert.equal((await by('req-rollback')).status, 'open', 'an explicit rollback stays possible');
  assert.equal((await by('req-live')).status, 'approved', 'a release in flight is not superseded');
  assert.equal((await by('req-beta')).status, 'open', 'another tenant is untouched');
  assert.deepEqual(
    out.superseded ?? [],
    ['req-old', 'req-stuck'],
    'the superseded ids are reported',
  );
  // Approval-disabled is the state machine: closed accepts no approval path.
  assert.equal(['open', 'needs-human'].includes(oldRow.status), false);
  // A second run of the same promotion reuses the request: exactly one per sha.
  const again = await w.promote.promote('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(again.filed, false);
  assert.equal(again.request.id, out.request.id);
  assert.equal(
    w.requests.rows.filter((r) => r.kind === 'site-publish' && r.payload.sha === MERGE_SHA).length,
    1,
  );
});

test('promote: the promotion is pinned — an existing branch at another sha or a moved head is refused, never merged', async () => {
  const w = world();
  w.state.branches.push({ name: promoteBranchName('acme', DEV_SHA), sha: OTHER_SHA });
  await assert.rejects(
    w.promote.promote('acme', { actor: 'a', principal }),
    (e) => e.status === 409 && /another commit/.test(e.message),
  );

  const w2 = world();
  const first = await w2.promote.promote('acme', { actor: 'a', principal });
  assert.equal(first.merged, true);
  // A new preview at a new sha: its own branch and pull request; the old one is history.
  w2.state.dev = { ...w2.state.dev, source: { sha: OTHER_SHA, ref: 'main' } };
  w2.state.devSha = OTHER_SHA;
  w2.state.mergeSha = '1212121212121212121212121212121212121212';
  w2.state.compare = 'ahead';
  const second = await w2.promote.promote('acme', { actor: 'a', principal });
  assert.equal(second.merged, true);
  assert.equal(second.pr.number, 11);
  assert.deepEqual(
    w2.state.branches.map((b) => b.name).sort(),
    [promoteBranchName('acme', DEV_SHA), promoteBranchName('acme', OTHER_SHA)].sort(),
  );

  // A head that moved after the review is never merged at the new tip.
  const w3 = world();
  w3.state.prs.push({
    number: 99,
    title: 't',
    headRef: promoteBranchName('acme', DEV_SHA),
    baseRef: 'main',
    body: '',
    draft: false,
    author: 'axle-bot',
    state: 'open',
    merged: false,
    headSha: OTHER_SHA,
    url: 'u',
  });
  w3.state.branches.push({ name: promoteBranchName('acme', DEV_SHA), sha: DEV_SHA });
  const moved = await w3.promote.promote('acme', { actor: 'a', principal });
  assert.equal(moved.merged, false);
  assert.match(moved.reason, /moved/);
  assert.equal(w3.state.mergeCalls.length, 0);
});

// ---- the split route (plan pulse-request-publish-promote, unit 2): start returns the promotion pull request at
// once, continue advances it by exactly one gate check, and the body-less call of current callers is unchanged. ----

test('start: ahead of main opens (or reuses) one exact-SHA pull request and returns at once, without the check wait', async () => {
  const w = world({ checks: { pending: 3, failed: 0, total: 3, names: ['site-check'] } });
  w.promote.waitSeconds = 600; // a caller that would wait 600s still gets the pull request back immediately
  const out = await w.promote.start('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(out.action, 'pr');
  assert.equal(out.merged, false);
  assert.equal(out.mergeSha, null);
  assert.equal(out.pr.number, 10);
  assert.match(out.pr.url, /\/pull\/10$/);
  assert.equal(out.sha, DEV_SHA);
  assert.equal(w.state.sleeps, 0, 'start never waits for checks');
  assert.equal(w.state.checksReads, 0, 'start does not read the check gate');
  assert.equal(w.state.mergeCalls.length, 0);
  assert.equal(w.requests.rows.length, 0, 'nothing is filed before the merge');
  assert.equal(w.state.branches.length, 1);
  assert.equal(w.state.branches[0].name, promoteBranchName('acme', DEV_SHA));
  assert.equal(w.state.branches[0].sha, DEV_SHA);
  assert.ok(
    w.audit.events.some(
      (e) =>
        e.event === 'site.promote' &&
        e.data.step === 'start' &&
        e.data.pr === 10 &&
        e.data.merged === false,
    ),
  );
  // A re-run reuses the same pull request: exactly one per (tenant, sha).
  const again = await w.promote.start('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(again.pr.number, 10);
  assert.equal(w.state.prs.length, 1);
  assert.equal(w.state.branches.length, 1);
  assert.equal(w.state.checksReads, 0);
});

test('start: the dev build already on main files the one needs-human site-publish, without a pull request', async () => {
  const w = world({ mainSha: DEV_SHA, compare: 'identical' });
  const out = await w.promote.start('acme', { actor: 'tenant:acme/main', principal });
  assert.equal(out.action, 'request');
  assert.equal(out.merged, undefined);
  assert.equal(w.state.prs.length, 0);
  assert.equal(w.state.branches.length, 0);
  assert.equal(out.request.status, 'needs-human');
  const row = await w.requests.get(out.request.id);
  assert.equal(row.payload.sha, DEV_SHA);
  assert.equal(row.payload.origin, 'dev-on-main');
  assert.equal(row.payload.channel, PROMOTE_CHANNEL);
  assert.equal(row.status, 'needs-human');
  assert.notEqual(row.status, 'approved');
  assert.notEqual(row.status, 'applied');
});

test('start: a diverged or unknown compare is refused; no branch, no pull request, no site-publish', async () => {
  for (const compare of ['diverged', null, 'unknown']) {
    const w = world({ compare });
    await assert.rejects(
      w.promote.start('acme', { actor: 'a', principal }),
      (e) => e.status === 409 && /needs a human|unknown/.test(e.message),
    );
    assert.equal(w.requests.rows.length, 0);
    assert.equal(w.state.prs.length, 0);
    assert.equal(w.state.branches.length, 0);
  }
});

test('continue: one green gate check merges the pinned sha and files one needs-human site-publish on channel promote, never approved or applied', async () => {
  const w = world();
  w.promote.waitSeconds = 600;
  const begun = await w.promote.start('acme', { actor: 'tenant:acme/main', principal });
  const out = await w.promote.continue('acme', {
    actor: 'tenant:acme/main',
    principal,
    sha: begun.sha,
    pr: begun.pr.number,
  });
  assert.equal(out.action, 'pr');
  assert.equal(out.merged, true);
  assert.equal(out.mergeSha, MERGE_SHA);
  assert.equal(out.already, false);
  assert.equal(w.state.sleeps, 0, 'continue checks the gate once and does not use the 600s wait');
  assert.equal(w.state.checksReads, 1, 'one gate check');
  assert.deepEqual(w.state.mergeCalls, [
    { repo: REPO, number: 10, sha: DEV_SHA, method: 'squash' },
  ]);
  const rows = w.requests.rows.filter((r) => r.kind === 'site-publish');
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.status, 'needs-human');
  assert.equal(row.payload.sha, MERGE_SHA);
  assert.equal(row.payload.channel, PROMOTE_CHANNEL);
  assert.equal(row.payload.origin, 'merge');
  assert.equal(row.payload.promotionPr, 10);
  assert.equal(row.approval.decision, 'needs-human');
  assert.notEqual(row.status, 'approved', 'filing a publish is not authorization');
  assert.notEqual(row.status, 'applied');
  assert.equal(out.request.status, 'needs-human');
  assert.equal(out.filed, true);
  assert.ok(
    w.audit.events.some(
      (e) =>
        e.event === 'site.promote' &&
        e.data.step === 'continue' &&
        e.data.merged === true &&
        e.data.mergeSha === MERGE_SHA,
    ),
  );
});

test('continue: red, pending, draft or a missing non-author approval leaves the pull request open with the gate reason', async () => {
  for (const [checks, reviews, pattern, draft] of [
    [
      { pending: 0, failed: 1, total: 3, names: ['site-check'] },
      [{ author: 'r1', state: 'APPROVED' }],
      /checks failed/,
      false,
    ],
    [
      { pending: 2, failed: 0, total: 3, names: ['site-check'] },
      [{ author: 'r1', state: 'APPROVED' }],
      /still pending/,
      false,
    ],
    [{ pending: 0, failed: 0, total: 3, names: ['site-check'] }, [], /source review/, false],
    [
      { pending: 0, failed: 0, total: 3, names: ['site-check'] },
      [{ author: 'axle-bot', state: 'APPROVED' }],
      /source review/,
      false,
    ],
    [
      { pending: 0, failed: 0, total: 3, names: ['site-check'] },
      [{ author: 'r1', state: 'APPROVED' }],
      /draft/,
      true,
    ],
  ]) {
    const w = world({ checks, reviews });
    w.promote.waitSeconds = 600;
    const begun = await w.promote.start('acme', { actor: 'a', principal });
    if (draft) w.state.prs[0].draft = true;
    const out = await w.promote.continue('acme', {
      actor: 'a',
      principal,
      sha: begun.sha,
      pr: begun.pr.number,
    });
    assert.equal(out.action, 'pr');
    assert.equal(out.merged, false);
    assert.match(out.reason, pattern);
    assert.equal(out.pr.number, begun.pr.number);
    assert.equal(w.state.sleeps, 0, 'a pending continue does not wait out the 600s budget');
    assert.equal(w.state.checksReads, 1);
    assert.equal(w.state.mergeCalls.length, 0);
    assert.equal(w.requests.rows.length, 0, 'nothing is filed while the promotion is not merged');
    assert.equal(w.state.prs[0].state, 'open', 'the pull request stays open');
  }
});

test('continue: a second continue of an already-merged promotion returns the same site-publish and files nothing new', async () => {
  const w = world();
  const begun = await w.promote.start('acme', { actor: 'a', principal });
  const first = await w.promote.continue('acme', {
    actor: 'a',
    principal,
    sha: begun.sha,
    pr: begun.pr.number,
  });
  assert.equal(first.merged, true);
  assert.equal(first.filed, true);
  const second = await w.promote.continue('acme', {
    actor: 'a',
    principal,
    sha: begun.sha,
    pr: begun.pr.number,
  });
  assert.equal(second.merged, true);
  assert.equal(second.mergeSha, MERGE_SHA);
  assert.equal(second.already, true);
  assert.equal(second.filed, false, 'nothing new is filed');
  assert.equal(second.request.id, first.request.id);
  assert.equal(second.request.status, 'needs-human');
  assert.equal(w.requests.rows.filter((r) => r.kind === 'site-publish').length, 1);
  assert.equal(w.state.mergeCalls.length, 1, 'no second merge');
  // Without the pull request number the pinned sha still resolves to the same merged promotion and request.
  const third = await w.promote.continue('acme', { actor: 'a', principal, sha: begun.sha });
  assert.equal(third.merged, true);
  assert.equal(third.filed, false);
  assert.equal(third.request.id, first.request.id);
  assert.equal(w.requests.rows.filter((r) => r.kind === 'site-publish').length, 1);
});

test('continue: a dev build already on main returns the publish request start filed; with no promotion for the sha it is refused', async () => {
  const w = world({ mainSha: DEV_SHA, compare: 'identical' });
  const begun = await w.promote.start('acme', { actor: 'a', principal });
  const out = await w.promote.continue('acme', { actor: 'a', principal });
  assert.equal(out.action, 'request');
  assert.equal(out.filed, false, 'the same request, reused');
  assert.equal(out.request.id, begun.request.id);
  assert.equal(w.requests.rows.length, 1);
  assert.equal(w.state.prs.length, 0);

  const w2 = world();
  await assert.rejects(
    w2.promote.continue('acme', { actor: 'a', principal, sha: OTHER_SHA }),
    (e) => e.status === 409 && /no promotion pull request/.test(e.message),
  );
  assert.equal(w2.state.prs.length, 0);
  assert.equal(w2.state.branches.length, 0);
  assert.equal(w2.requests.rows.length, 0);
});

test("continue: a pull request number that is not this tenant's exact-SHA promotion is refused", async () => {
  const w = world();
  const begun = await w.promote.start('acme', { actor: 'a', principal });
  w.state.prs.push({
    number: 77,
    title: 't',
    headRef: 'site-promote/beta-abcdef1234',
    baseRef: 'main',
    body: '',
    draft: false,
    author: 'axle-bot',
    state: 'open',
    merged: false,
    headSha: OTHER_SHA,
    url: 'u',
  });
  await assert.rejects(
    w.promote.continue('acme', { actor: 'a', principal, pr: 77 }),
    (e) => e.status === 404 && /not a promotion pull request of tenant acme/.test(e.message),
  );
  await assert.rejects(
    w.promote.continue('acme', { actor: 'a', principal, sha: OTHER_SHA, pr: begun.pr.number }),
    (e) => e.status === 409 && /not the promotion/.test(e.message),
  );
  await assert.rejects(
    w.promote.continue('acme', { actor: 'a', principal, pr: 404 }),
    (e) => e.status === 404,
  );
  assert.equal(w.state.mergeCalls.length, 0);
  assert.equal(w.requests.rows.length, 0);
});

test('start and continue: a runtime specialist persona is refused on every step, before anything is created', async () => {
  const specialist = { kind: 'tenant', slug: 'acme', persona: 'marketing' };
  for (const step of ['start', 'continue']) {
    const w = world();
    await assert.rejects(
      w.promote[step]('acme', {
        actor: 'tenant:acme/marketing',
        principal: specialist,
        sha: DEV_SHA,
        pr: 10,
      }),
      (e) => e.status === 403 && /runtime specialist marketing/.test(e.message),
    );
    assert.equal(w.state.prs.length, 0, 'no promotion pull request');
    assert.equal(w.state.branches.length, 0);
    assert.equal(w.state.mergeCalls.length, 0);
    assert.equal(w.requests.rows.length, 0, 'no publish request');
    assert.equal(w.state.checksReads, 0);
  }
});

test('promote: the body-less call still waits out pending checks, then merges and files one needs-human publish', async () => {
  let t = Date.parse('2026-10-29T10:00:00Z');
  const w = world({ checks: { pending: 1, failed: 0, total: 1, names: ['site-check'] } });
  w.promote.now = () => t;
  w.promote.waitSeconds = 30;
  w.promote.pollSeconds = 10;
  w.promote.sleep = async () => {
    w.state.sleeps += 1;
    t += 10_000;
    if (w.state.sleeps >= 2)
      w.state.checks = { pending: 0, failed: 0, total: 1, names: ['site-check'] };
  };
  const out = await w.promote.promote('acme', { actor: 'tenant:acme/main', principal });
  assert.ok(w.state.sleeps >= 2, 'the body-less call still polls pending checks');
  assert.equal(out.merged, true);
  assert.equal(out.mergeSha, MERGE_SHA);
  assert.equal(out.request.status, 'needs-human');
  assert.equal(
    w.requests.rows.filter(
      (r) =>
        r.kind === 'site-publish' &&
        r.status === 'needs-human' &&
        r.payload.channel === PROMOTE_CHANNEL,
    ).length,
    1,
  );
});

// ---- session-token verification (sitepublish.js PulseTokenVerifier.verifySession): runnable here because the
// module chain needs no external packages. The end-to-end publisher decisions are in sitepublish.test.js. ----

const ACME_ISSUER = 'https://auth.example.test/realms/client-acme';
const NOW = Date.parse('2026-10-29T10:00:00Z');
const T = Math.floor(NOW / 1000);
const pulseKey = makeKey('RS256', 'pulse-1');
const hubRealmKey = makeKey('RS256', 'hub-1');

function sessionVerifier() {
  const config = parseSitePublish(
    JSON.stringify({
      acme: {
        publishers: [
          { identity: 'owner@acme.example' },
          { identity: 'Pinned@Acme.example', keycloakSub: 'pinned-sub' },
        ],
        pulse: { issuer: ACME_ISSUER, clientId: 'pulse' },
      },
    }),
  );
  return new PulseTokenVerifier({
    config,
    fetch: jwksFetch({
      [`${ACME_ISSUER}/protocol/openid-connect/certs`]: [pulseKey],
      'https://auth.example.test/realms/hub/protocol/openid-connect/certs': [hubRealmKey],
    }),
    now: () => NOW,
    hub: {
      issuer: 'https://auth.example.test/realms/hub',
      jwksUrl: 'https://auth.example.test/realms/hub/protocol/openid-connect/certs',
    },
  });
}

function sessionToken(over = {}, key = pulseKey) {
  const base = {
    iss: ACME_ISSUER,
    aud: 'pulse',
    azp: 'pulse',
    typ: 'Bearer',
    sub: 'sub-1',
    exp: T + 300,
    iat: T - 5,
    email: 'owner@acme.example',
    email_verified: true,
    groups: ['spoke-admins'],
  };
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return mint(key, out);
}

// Promote a given preview sha (the spoke tickets: "open a PR from site-preview/<slug> at exactly <sha> into main, do
// not merge, do not publish"). compares[`${base}...${head}`] answers compareStatus; anything else is unknown (null).
function previewWorld(compares, over = {}) {
  const w = world(over);
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  w.github.compareStatus = async (repo, base, head) => compares[`${base}...${head}`] ?? null;
  return w;
}
const PREVIEW_SHA = '94450e34da6e6f26b39bd5b604297e10b6ba094a';
const LATER_SHA = '70b571bca24071ffdf63e2a19c87a5d2761e7fa1';

test('promote sha: a commit on site-preview/<slug> ahead of main opens one pull request pinned to it; never merges, files no publish', async () => {
  const w = previewWorld(
    { [`${PREVIEW_SHA}...site-preview/acme`]: 'ahead', [`main...${PREVIEW_SHA}`]: 'ahead' },
    { devSha: LATER_SHA },
  );
  w.state.branches.push({ name: 'site-preview/acme', sha: LATER_SHA });
  const out = await w.promote.promote('acme', {
    sha: PREVIEW_SHA,
    actor: 'tenant:acme/main',
    principal,
  });
  assert.equal(out.action, 'pr');
  assert.equal(out.sha, PREVIEW_SHA);
  assert.equal(out.merged, false);
  assert.equal(out.publish, 'not filed');
  const branch = w.state.branches.find((b) => b.name === promoteBranchName('acme', PREVIEW_SHA));
  assert.equal(branch.sha, PREVIEW_SHA, 'the later preview commit is excluded');
  assert.equal(w.state.prs.length, 1);
  const pr = w.state.prs[0];
  assert.equal(pr.baseRef, 'main');
  assert.equal(pr.draft, false);
  assert.match(pr.body, new RegExp(PREVIEW_SHA));
  assert.match(pr.body, /site-preview\/acme/);
  assert.match(pr.body, /does not merge|not merged by this path/i);
  assert.equal(out.pr.number, pr.number);
  assert.equal(w.state.mergeCalls.length, 0);
  assert.equal(w.requests.rows.length, 0, 'no site-publish is filed');
  const ev = w.audit.events.find((e) => e.event === 'site.promote');
  assert.equal(ev.data.mode, 'preview-sha');
  assert.equal(ev.data.sha, PREVIEW_SHA);
  // A second call is idempotent: same branch, same pull request.
  const again = await w.promote.promote('acme', {
    sha: PREVIEW_SHA,
    actor: 'tenant:acme/main',
    principal,
  });
  assert.equal(again.pr.number, pr.number);
  assert.equal(w.state.prs.length, 1);
});

test('promote sha: a sha that is not on the preview branch, already on main, or malformed is refused before anything is created', async () => {
  const notOnPreview = previewWorld({
    [`${PREVIEW_SHA}...site-preview/acme`]: 'diverged',
    [`main...${PREVIEW_SHA}`]: 'ahead',
  });
  await assert.rejects(
    notOnPreview.promote.promote('acme', { sha: PREVIEW_SHA, principal }),
    (e) => e.status === 409 && /not on site-preview\/acme/.test(e.message),
  );
  const unknown = previewWorld({});
  await assert.rejects(
    unknown.promote.promote('acme', { sha: PREVIEW_SHA, principal }),
    (e) => e.status === 409 && /not on site-preview\/acme/.test(e.message),
  );
  for (const cmp of ['identical', 'behind']) {
    const onMain = previewWorld({
      [`${PREVIEW_SHA}...site-preview/acme`]: 'identical',
      [`main...${PREVIEW_SHA}`]: cmp,
    });
    await assert.rejects(
      onMain.promote.promote('acme', { sha: PREVIEW_SHA, principal }),
      (e) => e.status === 409 && /already on main/.test(e.message),
    );
    assert.equal(onMain.state.prs.length, 0);
  }
  const bad = previewWorld({});
  for (const sha of ['94450e34', 'zz'.repeat(20), 'main', 42]) {
    await assert.rejects(
      bad.promote.promote('acme', { sha, principal }),
      (e) => e.status === 400 && /40-character/.test(e.message),
    );
  }
  for (const w of [notOnPreview, unknown, bad]) {
    assert.equal(w.state.branches.length, 0);
    assert.equal(w.state.prs.length, 0);
  }
});

test('promote sha: a preview that diverged from main still opens the pull request and says so; a specialist is refused', async () => {
  const w = previewWorld({
    [`${PREVIEW_SHA}...site-preview/acme`]: 'identical',
    [`main...${PREVIEW_SHA}`]: 'diverged',
  });
  const out = await w.promote.promote('acme', { sha: PREVIEW_SHA, principal });
  assert.equal(out.mainCompare, 'diverged');
  assert.match(w.state.prs[0].body, /diverged/);
  const s = previewWorld({
    [`${PREVIEW_SHA}...site-preview/acme`]: 'ahead',
    [`main...${PREVIEW_SHA}`]: 'ahead',
  });
  await assert.rejects(
    s.promote.promote('acme', {
      sha: PREVIEW_SHA,
      principal: { kind: 'tenant', slug: 'acme', persona: 'marketing' },
    }),
    (e) => e.status === 403,
  );
  assert.equal(s.state.prs.length, 0);
});

test('verifySession: an existing session token with spoke-admins or hub-admins verifies without a fresh sign-in; anything else is refused', async () => {
  const v = sessionVerifier();
  const spokeAdmin = await v.verifySession(
    'acme',
    sessionToken({ groups: ['/spoke-admins'], email: 'it@acme.example' }),
  );
  assert.equal(spokeAdmin.role, 'spoke-admin');
  assert.equal(spokeAdmin.authority, 'keycloak');
  assert.equal(spokeAdmin.identity, 'it@acme.example');
  assert.equal(spokeAdmin.via, 'session');
  assert.equal(spokeAdmin.authTime, null);
  const tenantHub = await v.verifySession(
    'acme',
    sessionToken({ groups: ['hub-admins'], email: 'casey@brightwire.ai' }),
  );
  assert.equal(tenantHub.role, 'hub-admin');
  const hubRealm = await v.verifySession(
    'acme',
    sessionToken(
      {
        iss: 'https://auth.example.test/realms/hub',
        groups: ['hub-admins'],
        email: 'casey@brightwire.ai',
        spoke: undefined,
      },
      hubRealmKey,
    ),
  );
  assert.equal(hubRealm.role, 'hub-admin');
  // An access token carries no email: the pinned sub still identifies the transitional publisher.
  const pinned = await v.verifySession(
    'acme',
    sessionToken({ groups: [], email: undefined, sub: 'pinned-sub' }),
  );
  assert.equal(pinned.authority, 'legacy-publisher-list');
  assert.equal(pinned.identity, 'Pinned@Acme.example');
  const noEmailAdmin = await v.verifySession('acme', sessionToken({ email: undefined }));
  assert.equal(noEmailAdmin.role, 'spoke-admin');
  assert.equal(noEmailAdmin.identity, 'sub-1');

  await assert.rejects(
    v.verifySession('acme', sessionToken({ groups: ['spoke-users'], email: 'owner@acme.example' })),
    (e) => e.status === 403 && /spoke-user cannot approve/.test(e.message),
  );
  await assert.rejects(
    v.verifySession(
      'acme',
      sessionToken({ groups: [], email: 'nobody@acme.example', sub: 'other' }),
    ),
    (e) => e.status === 403 && /not a spoke-admin/.test(e.message),
  );
  await assert.rejects(
    v.verifySession(
      'acme',
      sessionToken({
        groups: ['spoke-admins'],
        preferred_username: 'service-account-pulse',
        email: 'it@acme.example',
      }),
    ),
    (e) => e.status === 403 && /service identity/.test(e.message),
  );
  await assert.rejects(
    v.verifySession('acme', sessionToken({ exp: T - 120 })),
    (e) => e.status === 401 && /expired/.test(e.message),
  );
  await assert.rejects(
    v.verifySession('acme', sessionToken({ aud: 'account', azp: 'account' })),
    (e) => e.status === 401 && /audience/.test(e.message),
  );
  await assert.rejects(
    v.verifySession('acme', sessionToken({ typ: 'ID' })),
    (e) => e.status === 401 && /not an access token/.test(e.message),
  );
  await assert.rejects(
    v.verifySession(
      'acme',
      sessionToken({ groups: ['spoke-admins'], email: 'it@acme.example', email_verified: false }),
    ),
    (e) => e.status === 403 && /verified/.test(e.message),
  );
  await assert.rejects(
    v.verifySession('acme', 'not-a-jwt'),
    (e) => e.status === 401 && /malformed/.test(e.message),
  );
  // The cancel decision accepts the same session token (a spoke admin or the requester).
  const cancelWho = await v.verifySession(
    'acme',
    sessionToken({ groups: ['spoke-admins'], email: 'it@acme.example' }),
    { forCancel: true, requestedBy: 'someone@acme.example' },
  );
  assert.equal(cancelWho.via, 'spoke-admin');
  const requester = await v.verifySession(
    'acme',
    sessionToken({ groups: [], email: 'requester@acme.example' }),
    { forCancel: true, requestedBy: 'requester@acme.example' },
  );
  assert.equal(requester.via, 'requester');
  await assert.rejects(
    v.verifySession('acme', sessionToken({ groups: [], email: 'requester@acme.example' }), {
      forCancel: true,
      requestedBy: 'other@acme.example',
    }),
    (e) => e.status === 403,
  );
});

test('verifySession audience: a Pulse-issued access token (azp pulse, aud account/control-api) is accepted; a token another client obtained is refused', async () => {
  const v = sessionVerifier();
  // The real Keycloak shape (Brightwire symptom: "audience not accepted" on Approve).
  for (const aud of [
    'account',
    'control-api',
    ['account', 'control-api'],
    ['control-api', 'account'],
  ]) {
    const ok = await v.verifySession(
      'acme',
      sessionToken({ aud, azp: 'pulse', groups: ['spoke-admins'], email: 'it@acme.example' }),
    );
    assert.equal(ok.role, 'spoke-admin', `aud ${JSON.stringify(aud)}`);
    assert.equal(ok.via, 'session');
  }
  // Hub-realm access token from the hub's Pulse client: same rule.
  const hub = await v.verifySession(
    'acme',
    sessionToken(
      {
        iss: 'https://auth.example.test/realms/hub',
        aud: ['account', 'control-api'],
        azp: 'pulse',
        groups: ['hub-admins'],
        email: 'casey@brightwire.ai',
        spoke: undefined,
      },
      hubRealmKey,
    ),
  );
  assert.equal(hub.role, 'hub-admin');
  // The cancel decision takes the same token.
  const cancel = await v.verifySession(
    'acme',
    sessionToken({
      aud: ['account', 'control-api'],
      azp: 'pulse',
      groups: ['spoke-admins'],
      email: 'it@acme.example',
    }),
    { forCancel: true, requestedBy: 'x@acme.example' },
  );
  assert.equal(cancel.via, 'spoke-admin');

  const refused = [
    { aud: 'account', azp: 'account' }, // the account console's own token
    { aud: ['account', 'control-api'], azp: 'mcp-axle' }, // a foreign client
    { aud: 'control-api', azp: 'control-api' },
    { aud: 'account', azp: undefined }, // no requester named
    { aud: 'pulse', azp: undefined },
    { aud: 'account', azp: 'Pulse' }, // exact match only
    { aud: 'other-api', azp: 'pulse' }, // an audience outside the accepted set
    { aud: undefined, azp: 'pulse' },
  ];
  for (const over of refused) {
    await assert.rejects(
      v.verifySession(
        'acme',
        sessionToken({ groups: ['spoke-admins'], email: 'it@acme.example', ...over }),
      ),
      (e) => e.status === 401 && /audience not accepted/.test(e.message),
      JSON.stringify(over),
    );
  }
  // The audience widening never loosens issuer, signature, expiry or role.
  await assert.rejects(
    v.verifySession(
      'acme',
      sessionToken({ aud: 'account', azp: 'pulse', iss: 'https://auth.example.test/realms/other' }),
    ),
    (e) => e.status === 401 && /issuer/.test(e.message),
  );
  await assert.rejects(
    v.verifySession('acme', sessionToken({ aud: 'account', azp: 'pulse' }, hubRealmKey)),
    (e) => e.status === 401,
  );
  await assert.rejects(
    v.verifySession('acme', sessionToken({ aud: 'account', azp: 'pulse', exp: T - 120 })),
    (e) => e.status === 401 && /expired/.test(e.message),
  );
  await assert.rejects(
    v.verifySession(
      'acme',
      sessionToken({ aud: 'account', azp: 'pulse', groups: ['spoke-users'] }),
    ),
    (e) => e.status === 403,
  );
  // A hub-realm token whose spoke-admin group is not for this tenant stays refused.
  await assert.rejects(
    v.verifySession(
      'acme',
      sessionToken(
        {
          iss: 'https://auth.example.test/realms/hub',
          aud: 'account',
          azp: 'pulse',
          groups: ['spoke-admins'],
          email: 'x@acme.example',
        },
        hubRealmKey,
      ),
    ),
    (e) => e.status === 403,
  );
});

test('ID-token audience is unchanged: aud account with azp pulse is still refused on the step-up path', async () => {
  const v = sessionVerifier();
  const idTok = sessionToken({
    typ: 'ID',
    aud: ['account', 'control-api'],
    azp: 'pulse',
    nonce: 'n-1',
    auth_time: T - 30,
  });
  await assert.rejects(
    v.verify('acme', idTok),
    (e) => e.status === 401 && /audience not accepted/.test(e.message),
  );
  const good = await v.verify(
    'acme',
    sessionToken({ typ: 'ID', aud: 'pulse', azp: 'pulse', nonce: 'n-1', auth_time: T - 30 }),
  );
  assert.equal(good.nonce, 'n-1');
});

test('promotePlan allows diverged preview when main only changed non-site files, fails closed otherwise', () => {
  assert.deepEqual(
    promotePlan({
      devSha: DEV_SHA,
      mainSha: MAIN_SHA,
      compare: 'diverged',
      mainTouchesSite: false,
    }),
    { action: 'pr', reason: 'the preview is behind main on non-site files only' },
  );
  assert.equal(
    promotePlan({
      devSha: DEV_SHA,
      mainSha: MAIN_SHA,
      compare: 'diverged',
      mainTouchesSite: true,
    }).action,
    'refuse',
  );
  assert.equal(
    promotePlan({
      devSha: DEV_SHA,
      mainSha: MAIN_SHA,
      compare: 'diverged',
      mainTouchesSite: null,
    }).action,
    'refuse',
  );
});

test('SitePromote.start opens a PR when main diverged only on non-site files, refuses on site/ changes', async () => {
  const nonSiteState = {
    mainSha: MAIN_SHA,
    devSha: DEV_SHA,
    compare: 'diverged',
    branches: [],
    prs: [],
    audits: [],
  };
  const nonSiteGh = {
    ...fakeGithub(nonSiteState),
    compareCommits: async () => ({
      status: 'diverged',
      files: [{ filename: 'wiki/notes.md' }, { filename: 'datasets/daily.csv' }],
    }),
  };
  const spOk = new SitePromote({
    github: nonSiteGh,
    requests: fakeRequests(),
    siteRepos: { acme: REPO },
    devBuild: async () => ({
      source: { sha: DEV_SHA },
      sourceHash: 'h1',
      builtAt: '2026-12-19T12:00:00Z',
    }),
    audit: { append: async (row) => nonSiteState.audits.push(row) },
  });
  const started = await spOk.start('acme', { actor: 'tenant:acme', principal });
  assert.equal(started.action, 'pr');
  assert.equal(started.merged, false);
  assert.equal(nonSiteState.prs.length, 1);

  const siteState = { ...nonSiteState, branches: [], prs: [], audits: [] };
  const siteGh = {
    ...fakeGithub(siteState),
    compareCommits: async () => ({
      status: 'diverged',
      files: [{ filename: 'wiki/notes.md' }, { filename: 'site/pages/home.mdx' }],
    }),
  };
  const spFail = new SitePromote({
    github: siteGh,
    requests: fakeRequests(),
    siteRepos: { acme: REPO },
    devBuild: async () => ({
      source: { sha: DEV_SHA },
      sourceHash: 'h1',
      builtAt: '2026-12-19T12:00:00Z',
    }),
    audit: { append: async (row) => siteState.audits.push(row) },
  });
  await assert.rejects(
    spFail.start('acme', { actor: 'tenant:acme', principal }),
    (err) => err.status === 409 && /diverged/.test(err.message),
  );
  assert.equal(siteState.prs.length, 0);
});
