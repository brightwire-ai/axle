// Route-level dispatch for POST /api/tenants/:slug/site-promote (plan pulse-request-publish-promote, unit 2):
// the body-less call of current callers keeps working (start and the gate wait inline), a body
// {action:'start'} returns the promotion pull request at once, and {action:'continue'} advances it by exactly
// one gate check. `{sha}` with no action stays the preview-sha path (one pull request, no merge, no publish).
// Unlike sitepromote.test.js this file imports app.js, so it needs the control-api dependencies (yaml, pg)
// installed — like repos.test.js and the other route tests. The SitePromote behavior itself (every gate,
// every refusal, the filed publish) is covered in sitepromote.test.js; this file proves the route dispatch,
// the tokens that reach it, and the 403 for a runtime specialist.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { HttpError } from '../src/http.js';
import { PROMOTE_CHANNEL, promoteBranchName, SitePromote } from '../src/sitepromote.js';

const REPO = 'org/acme-content';
const DEV_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MERGE_SHA = 'cccccccccccccccccccccccccccccccccccccccc';
const PREVIEW_SHA = '94450e34da6e6f26b39bd5b604297e10b6ba094a';

function fakeRequests() {
  const rows = [];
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
      if (opts.note) row.decisionNote = opts.note;
      if (opts.approval) row.approval = opts.approval;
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
        throw new HttpError(
          403,
          'runtime specialist marketing cannot file site-publish; production publish and rollback stay with main or engineering',
        );
      }
    },
  };
}

function fakeGithub(state) {
  return {
    headSha: async () => state.mainSha,
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    compareStatus: async (repo, base, head) =>
      state.compares ? (state.compares[`${base}...${head}`] ?? null) : state.compare,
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

function world(over = {}) {
  const state = {
    mainSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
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
    },
    ...over,
  };
  const requests = fakeRequests();
  const audit = {
    events: [],
    append: async (e) => {
      audit.events.push(e);
      return e;
    },
  };
  const promote = new SitePromote({
    github: fakeGithub(state),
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
  return { state, requests, promote };
}

const HUB_TOKEN = 'H'.repeat(48);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const TENANT_TOKEN = 'axt_' + 't'.repeat(43);
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const SPECIALIST_TOKEN = 'axt_' + 's'.repeat(43);

function boot(w) {
  const router = buildRouter({
    tenants: { mustExist: async () => {} },
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: {},
    breakglass: {},
    sitePromote: w.promote,
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async (hash) => {
      if (hash === sha256Hex(TENANT_TOKEN)) return { kind: 'tenant', slug: 'acme' };
      if (hash === sha256Hex(SPECIALIST_TOKEN))
        return { kind: 'tenant', slug: 'acme', persona: 'marketing' };
      return null;
    },
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` }),
    ),
  );
}

function post(base, token, body, persona) {
  return fetch(`${base}/api/tenants/acme/site-promote`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(persona ? { 'x-axle-persona': persona } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('site-promote route: the body-less call keeps working; start returns the pull request at once; continue advances one gate check', async () => {
  // The body-less call of current callers: start and the inline wait, the merged result as before.
  const green = world();
  const g = await boot(green);
  try {
    const plainRes = await post(g.base, HUB_TOKEN);
    const plain = await plainRes.json();
    assert.equal(plainRes.status, 200);
    assert.equal(plain.action, 'pr');
    assert.equal(plain.merged, true);
    assert.equal(plain.mergeSha, MERGE_SHA);
    assert.equal(plain.request.status, 'needs-human');
    assert.equal(green.requests.rows.filter((r) => r.kind === 'site-publish').length, 1);
    assert.equal(green.requests.rows[0].payload.channel, PROMOTE_CHANNEL);
    assert.notEqual(green.requests.rows[0].status, 'approved');
    assert.notEqual(green.requests.rows[0].status, 'applied');
    // The tenant service token relays the same steps and reuses the request: nothing new is filed.
    const relayed = await (await post(g.base, TENANT_TOKEN)).json();
    assert.equal(relayed.filed, false);
    assert.equal(relayed.request.id, plain.request.id);
    // A runtime specialist is 403 on the body-less call and on both named steps (persona from the header).
    const prsBeforeSpecialist = green.state.prs.length;
    const branchesBeforeSpecialist = green.state.branches.length;
    assert.equal((await post(g.base, SPECIALIST_TOKEN, undefined, 'marketing')).status, 403);
    assert.equal(
      (await post(g.base, SPECIALIST_TOKEN, { action: 'start' }, 'marketing')).status,
      403,
    );
    assert.equal(
      (await post(g.base, SPECIALIST_TOKEN, { action: 'continue' }, 'marketing')).status,
      403,
    );
    assert.equal(green.requests.rows.length, 1, 'the specialist files nothing');
    assert.equal(
      green.state.prs.length,
      prsBeforeSpecialist,
      'the specialist opens no further pull request',
    );
    assert.equal(green.state.branches.length, branchesBeforeSpecialist);
  } finally {
    g.server.close();
  }

  // The split: start returns the pull request while checks are pending; one continue leaves it open with the
  // gate reason; a green continue merges and files exactly one needs-human publish on channel promote.
  const w = world({ checks: { pending: 3, failed: 0, total: 3, names: ['site-check'] } });
  const s = await boot(w);
  try {
    const begunRes = await post(s.base, TENANT_TOKEN, { action: 'start' });
    const begun = await begunRes.json();
    assert.equal(begunRes.status, 200);
    assert.equal(begun.action, 'pr');
    assert.equal(begun.merged, false);
    assert.equal(begun.pr.number, 10);
    assert.match(begun.pr.url, /\/pull\/10$/);
    assert.equal(begun.sha, DEV_SHA);
    assert.equal(w.state.sleeps, 0, 'no check wait inside start');
    assert.equal(w.state.checksReads, 0);
    assert.deepEqual(
      w.state.branches.map((b) => b.name),
      [promoteBranchName('acme', DEV_SHA)],
    );
    assert.equal(w.requests.rows.length, 0, 'nothing is filed before the merge');

    const held = await (
      await post(s.base, TENANT_TOKEN, { action: 'continue', sha: begun.sha, pr: begun.pr.number })
    ).json();
    assert.equal(held.merged, false);
    assert.match(held.reason, /still pending/);
    assert.equal(w.state.prs[0].state, 'open', 'the pull request stays open');
    assert.equal(w.state.checksReads, 1, 'one gate check');
    assert.equal(w.requests.rows.length, 0);

    w.state.checks = { pending: 0, failed: 0, total: 3, names: ['site-check'] };
    const done = await (
      await post(s.base, TENANT_TOKEN, { action: 'continue', sha: begun.sha, pr: begun.pr.number })
    ).json();
    assert.equal(done.merged, true);
    assert.equal(done.mergeSha, MERGE_SHA);
    assert.equal(done.request.status, 'needs-human');
    const rows = w.requests.rows.filter((r) => r.kind === 'site-publish');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.channel, PROMOTE_CHANNEL);
    assert.equal(rows[0].payload.sha, MERGE_SHA);
    assert.equal(rows[0].status, 'needs-human');
    assert.notEqual(rows[0].status, 'approved');
    assert.notEqual(rows[0].status, 'applied');

    const again = await (
      await post(s.base, TENANT_TOKEN, { action: 'continue', sha: begun.sha, pr: begun.pr.number })
    ).json();
    assert.equal(again.merged, true);
    assert.equal(again.filed, false, 'a second continue files nothing new');
    assert.equal(again.request.id, done.request.id);
    assert.equal(w.requests.rows.filter((r) => r.kind === 'site-publish').length, 1);

    const foreign = await post(s.base, TENANT_TOKEN, { action: 'continue', pr: 77 });
    assert.equal(foreign.status, 404);
  } finally {
    s.server.close();
  }

  // Diverged creates nothing.
  const diverged = world({ compare: 'diverged' });
  const d = await boot(diverged);
  try {
    const res = await post(d.base, TENANT_TOKEN, { action: 'start' });
    assert.equal(res.status, 409);
    assert.equal(diverged.state.prs.length, 0);
    assert.equal(diverged.state.branches.length, 0);
    assert.equal(diverged.requests.rows.length, 0);
  } finally {
    d.server.close();
  }
});

test('site-promote route: {sha} with no action still opens one preview pull request and does not merge or publish', async () => {
  const w = world({
    devSha: '70b571bca24071ffdf63e2a19c87a5d2761e7fa1',
    compares: {
      [`${PREVIEW_SHA}...site-preview/acme`]: 'ahead',
      [`main...${PREVIEW_SHA}`]: 'ahead',
    },
  });
  const s = await boot(w);
  try {
    const res = await post(s.base, TENANT_TOKEN, { sha: PREVIEW_SHA });
    const out = await res.json();
    assert.equal(res.status, 200);
    assert.equal(out.action, 'pr');
    assert.equal(out.sha, PREVIEW_SHA);
    assert.equal(out.merged, false);
    assert.equal(out.publish, 'not filed');
    assert.equal(w.state.mergeCalls.length, 0);
    assert.equal(w.state.checksReads, 0);
    assert.equal(w.requests.rows.length, 0);
    assert.equal(w.state.prs.length, 1);
    assert.match(w.state.prs[0].body, /not merged by this path/);
    const specialist = await post(s.base, SPECIALIST_TOKEN, { sha: PREVIEW_SHA }, 'marketing');
    assert.equal(specialist.status, 403);
    assert.equal(w.state.prs.length, 1, 'the specialist opens no second pull request');
  } finally {
    s.server.close();
  }
});
