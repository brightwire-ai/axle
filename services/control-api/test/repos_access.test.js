// Hub repository access: GitHub list paging (the 30-row cap was a missing page/per_page),
// by-number lookup, and hub-agent writes (audit line, spoke refusal, merge-class gate).

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, sha256Hex } from '../src/auth.js';
import { GitHubClient } from '../src/github.js';
import { hubReposCatalog, hubReposTool } from '../src/hub-repos-contract.js';
import { OidcVerifier } from '../src/oidc.js';
import { assertCanMerge, mergeCallerKind } from '../src/repomerge.js';
import { Repos } from '../src/repos.js';
import { RUNNER_AUTHOR, Runners } from '../src/runners.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit, MemPool } from './fakes.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const ORG = 'example-org';
const ALLOW = ['axle', 'site-platform', 'agent-packs'];
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const AUDIT = 'Hub agent (Carlos) for Casey';
const POLICY = {
  defaults: { unlisted: 'b' },
  repos: {
    'example-org/site-platform': {
      core: ['services/control-api/src/auth.js', '.github/**'],
      b: ['src/**'],
      a: ['docs/**'],
    },
  },
};

function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text };
}

function mappedPull(number, extra = {}) {
  return {
    number,
    title: `pr ${number}`,
    body: '',
    author: 'dev',
    state: 'open',
    draft: false,
    merged: false,
    mergeable: true,
    mergeableState: 'clean',
    createdAt: '2026-10-09T00:00:00Z',
    updatedAt: '2026-10-09T00:00:00Z',
    mergedAt: null,
    url: `https://github.com/example-org/site-platform/pull/${number}`,
    headRef: 'docs',
    baseRef: 'main',
    headSha: SHA,
    labels: ['docs'],
    ...extra,
  };
}

/** 130 open pull requests, newest number 900. #826 is index 74, so it is not on the first page of 30. */
function allPulls() {
  return Array.from({ length: 130 }, (_, i) => mappedPull(900 - i));
}

class AccessGitHub {
  constructor() {
    this.calls = [];
    this.merges = [];
    this.reviewsPosted = [];
    this.files = new Map([[826, ['docs/guide.md']]]);
    this.reviews = new Map([
      [
        826,
        [
          {
            id: 1,
            author: 'axle-reviewer[bot]',
            state: 'APPROVED',
            body: '',
            submittedAt: '2026-10-09T01:00:00Z',
            url: null,
          },
        ],
      ],
    ]);
    this.checks = new Map([[SHA, { pending: 0, failed: 0, total: 1, names: ['ci'] }]]);
    this.one = new Map([
      [826, mappedPull(826, { draft: true, title: 'docs: hub access', author: 'carlos' })],
    ]);
  }
  record(name, detail) {
    this.calls.push({ name, ...detail });
  }
  async listPullRequests(repo, opts) {
    this.record('listPullRequests', { repo, ...opts });
    const page = opts.page || 1;
    const per = opts.perPage || 30;
    const all = allPulls();
    return all.slice((page - 1) * per, page * per);
  }
  async pullRequest(repo, number) {
    this.record('pullRequest', { repo, number: Number(number) });
    const pr = this.one.get(Number(number));
    if (!pr) {
      const err = new Error('not found');
      err.status = 404;
      throw err;
    }
    return { ...pr };
  }
  async commitChecks(repo, sha) {
    this.record('commitChecks', { repo, sha });
    return this.checks.get(sha) || { pending: 0, failed: 0, total: 0, names: [] };
  }
  async listPullRequestReviews(repo, number) {
    this.record('listPullRequestReviews', { repo, number: Number(number) });
    return this.reviews.get(Number(number)) || [];
  }
  async pullRequestFiles(repo, number) {
    this.record('pullRequestFiles', { repo, number: Number(number) });
    return this.files.get(Number(number)) || ['docs/guide.md'];
  }
  async pullRequestFilesPage(repo, number, opts) {
    this.record('pullRequestFilesPage', { repo, number: Number(number), ...opts });
    return {
      page: opts.page || 1,
      perPage: opts.perPage || 30,
      files: [
        {
          filename: 'docs/guide.md',
          status: 'modified',
          additions: 1,
          deletions: 0,
          sha: SHA,
          patch: '@@',
        },
      ],
    };
  }
  async pullRequestDiff() {
    return 'diff --git a/docs/guide.md b/docs/guide.md\n';
  }
  async listIssueComments() {
    return [];
  }
  async listReviewComments() {
    return [];
  }
  async listIssues(repo, opts) {
    this.record('listIssues', { repo, ...opts });
    return [];
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async getIssue(repo, number) {
    return {
      number: Number(number),
      title: 'issue',
      body: '',
      author: 'dev',
      state: 'open',
      pullRequest: false,
      createdAt: null,
      updatedAt: null,
      closedAt: null,
      url: 'u',
      labels: [],
    };
  }
  async listCommits() {
    return [];
  }
  async listBranches() {
    return [{ name: 'main', sha: SHA, protected: true }];
  }
  async searchIssues(repo, q, opts) {
    this.record('searchIssues', { repo, q, ...opts });
    return {
      total: 140,
      incomplete: false,
      page: opts.page,
      perPage: opts.perPage,
      items: [
        {
          number: 800 + opts.page,
          title: 'older',
          body: '',
          state: 'open',
          author: 'dev',
          updatedAt: null,
          url: 'u',
          pullRequest: true,
        },
      ],
    };
  }
  async searchCode(repo, q, opts) {
    this.record('searchCode', { repo, q, ...opts });
    return { total: 1, incomplete: false, page: opts.page, perPage: opts.perPage, items: [] };
  }
  async createIssueComment(repo, number, body) {
    this.record('createIssueComment', { repo, number: Number(number), body });
    if (this.failStatus) {
      const err = new Error(this.failMessage || 'Resource not accessible by integration');
      err.status = this.failStatus;
      throw err;
    }
    return { id: 9, url: 'https://github.com/example-org/site-platform/issues/comments/9' };
  }
  async createPullRequest(repo, input) {
    this.record('createPullRequest', { repo, ...input });
    return mappedPull(900, {
      title: input.title,
      draft: input.draft,
      headRef: input.head,
      baseRef: input.base,
    });
  }
  async updatePullRequest(repo, number, patch) {
    this.record('updatePullRequest', { repo, number: Number(number), patch });
    const pr = this.one.get(Number(number)) || mappedPull(Number(number));
    return { ...pr, state: patch.state || pr.state };
  }
  async convertPullRequestToDraft(repo, number) {
    this.record('convertPullRequestToDraft', { repo, number: Number(number) });
    return { draft: true, already: false };
  }
  async markPullRequestReady(repo, number) {
    this.record('markPullRequestReady', { repo, number: Number(number) });
    return { ready: true, already: false };
  }
  async requestReviewers(repo, number, reviewers) {
    this.record('requestReviewers', { repo, number: Number(number), reviewers });
    return { requested: reviewers };
  }
  async createPullRequestReview(repo, number, input) {
    this.record('createPullRequestReview', { repo, number: Number(number), ...input });
    this.reviewsPosted.push(input);
    return {
      id: 3,
      state: input.event,
      url: 'https://github.com/example-org/site-platform/pull/826#pullrequestreview-3',
    };
  }
  async addIssueLabels(repo, number, labels) {
    this.record('addIssueLabels', { repo, number: Number(number), labels });
    return labels;
  }
  async removeIssueLabel(repo, number, name) {
    this.record('removeIssueLabel', { repo, number: Number(number), name });
  }
  async updatePullRequestBranch(repo, number, input) {
    this.record('updatePullRequestBranch', { repo, number: Number(number), ...input });
    return { message: 'updating', url: null };
  }
  async headSha() {
    return SHA;
  }
  async createBranch(repo, input) {
    this.record('createBranch', { repo, ...input });
    return { ref: `refs/heads/${input.name}`, sha: input.sha };
  }
  async mergePullRequest(repo, number, input) {
    this.record('mergePullRequest', { repo, number: Number(number), ...input });
    if (this.failMerge) throw this.failMerge;
    this.merges.push({ number: Number(number), ...input });
    return { sha: input.sha || SHA, merged: true, message: 'merged' };
  }
}

function build(extra = {}) {
  const audit = new FakeAudit();
  const github = new AccessGitHub();
  const repos = new Repos({
    github,
    reviewerGithub: { botLogin: async () => 'axle-reviewer[bot]' },
    audit,
    loadPolicy: async () => POLICY,
    config: {
      org: ORG,
      allowlist: ALLOW,
      hubSlug: 'hub',
      mergeHumanLogins: ['clean-casey'],
      mergeReviewerLogins: [],
      ...extra.config,
    },
    ...extra.repos,
  });
  return { repos, audit, github };
}

test('GitHubClient.listPullRequests sends page, per_page, state, head and base', async () => {
  const seen = [];
  const now = 1_700_000_000_000;
  const fetchImpl = async (url) => {
    seen.push(url);
    return jsonResponse([]);
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  const pulls = await client.listPullRequests('example-org/axle', {
    state: 'all',
    perPage: 100,
    page: 2,
    head: 'example-org:docs',
    base: 'main',
    sort: 'updated',
    direction: 'desc',
  });
  assert.deepEqual(pulls, []);
  assert.equal(seen.length, 1, 'a cached installation token is not re-minted');
  assert.doesNotMatch(seen[0], /access_tokens/);
  const url = seen[0];
  assert.match(url, /\/repos\/example-org\/axle\/pulls\?/);
  assert.match(url, /(?:^|[?&])state=all(?:&|$)/);
  assert.match(url, /(?:^|[?&])per_page=100(?:&|$)/);
  assert.match(url, /(?:^|[?&])page=2(?:&|$)/);
  assert.match(url, /(?:^|[?&])head=example-org%3Adocs(?:&|$)/);
  assert.match(url, /(?:^|[?&])base=main(?:&|$)/);
  assert.match(url, /(?:^|[?&])sort=updated(?:&|$)/);
});

test('GitHubClient.searchIssues sends page so older hits are reachable', async () => {
  const seen = [];
  const now = 1_700_000_000_000;
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'not-used',
    now: () => now,
    fetchImpl: async (url) => {
      seen.push(url);
      return jsonResponse({ total_count: 140, incomplete_results: false, items: [] });
    },
  });
  client.installation = { token: 'ghs_cached', exp: now + 120_000 };
  const out = await client.searchIssues('example-org/axle', '826', { perPage: 100, page: 2 });
  assert.equal(out.page, 2);
  assert.equal(out.perPage, 100);
  assert.match(seen[0], /\/search\/issues\?/);
  assert.match(seen[0], /page=2/);
  assert.match(seen[0], /per_page=100/);
});

test('pulls page 2 is a different slice, and the cache key includes the page', async () => {
  const { repos, github } = build();
  const first = await repos.pulls({
    repo: 'site-platform',
    state: 'all',
    page: 1,
    perPage: 30,
    actor: 'hub-agent:carlos',
  });
  assert.equal(first.count, 30);
  assert.equal(first.pulls[0].number, 900);
  assert.equal(
    first.pulls.some((pr) => pr.number === 826),
    false,
    '#826 is not in the newest 30',
  );
  assert.equal(first.hasNext, true);
  const second = await repos.pulls({
    repo: 'site-platform',
    state: 'all',
    page: 2,
    perPage: 100,
    head: 'example-org:docs',
    base: 'main',
    actor: 'hub-agent:carlos',
  });
  assert.equal(second.page, 2);
  assert.equal(second.perPage, 100);
  assert.equal(
    second.count,
    30,
    'the second page of 100 is the remaining 30, not a repeat of page 1',
  );
  assert.equal(second.pulls[0].number, 800);
  assert.notEqual(second.pulls[0].number, first.pulls[0].number);
  assert.equal(second.head, 'example-org:docs');
  assert.equal(second.base, 'main');
  const lists = github.calls.filter((c) => c.name === 'listPullRequests');
  assert.equal(lists.length, 2);
  assert.equal(lists[1].page, 2);
  assert.equal(lists[1].perPage, 100);
  assert.equal(lists[1].state, 'all');
  assert.equal(lists[1].head, 'example-org:docs');
  const again = await repos.pulls({
    repo: 'site-platform',
    state: 'all',
    page: 2,
    perPage: 100,
    head: 'example-org:docs',
    base: 'main',
    actor: 'hub-agent:carlos',
  });
  assert.equal(again.pulls[0].number, 800);
  assert.equal(
    github.calls.filter((c) => c.name === 'listPullRequests').length,
    2,
    'page 2 is cached separately from page 1',
  );
});

test('pull by number returns draft, mergeable, head sha, checks and reviews even when it is off the first page', async () => {
  const { repos, github } = build();
  const page = await repos.pulls({ repo: 'axle', state: 'open', perPage: 30, actor: 'hub' });
  assert.equal(
    page.pulls.some((pr) => pr.number === 826),
    false,
  );
  const pr = await repos.pull({ repo: 'axle', number: '826', actor: 'hub-agent:carlos' });
  assert.equal(pr.number, 826);
  assert.equal(pr.draft, true);
  assert.equal(pr.merged, false);
  assert.equal(pr.mergeable, true);
  assert.equal(pr.mergeableState, 'clean');
  assert.equal(pr.headSha, SHA);
  assert.equal(pr.checks.total, 1);
  assert.equal(pr.checks.failed, 0);
  assert.equal(pr.checks.unavailable, undefined);
  assert.equal(pr.reviews[0].author, 'axle-reviewer[bot]');
  assert.equal(pr.reviews[0].state, 'APPROVED');
  assert.ok(github.calls.some((c) => c.name === 'pullRequest' && c.number === 826));
});

test('a missing check or status permission is unavailable, and an empty result stays empty', async () => {
  const { repos } = build();
  const empty = await repos.readChecks('example-org/axle', 'c'.repeat(40));
  assert.equal(empty.total, 0);
  assert.equal(empty.unavailable, undefined);
  repos.github.commitChecks = async () => {
    const err = new Error('github commit checks unavailable: checks');
    err.status = 403;
    err.permission = true;
    err.missing = ['checks'];
    throw err;
  };
  const denied = await repos.readChecks('example-org/axle', SHA);
  assert.equal(denied.total, 0);
  assert.equal(denied.unavailable, 'permission');
  assert.deepEqual(denied.missing, ['checks']);
  assert.throws(
    () =>
      assertCanMerge({
        mergeClass: 'green',
        checks: denied,
        reviews: [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }],
        author: 'dev',
        reviewerLogins: ['axle-reviewer[bot]'],
        humanLogins: [],
        callerKind: 'hub-agent',
      }),
    /CI is unavailable \(permission\)/,
  );
  repos.github.commitChecks = async () => {
    const err = new Error('github commit checks unavailable: statuses');
    err.status = 403;
    err.permission = true;
    err.missing = ['statuses'];
    throw err;
  };
  assert.deepEqual((await repos.readChecks('example-org/axle', SHA)).missing, ['statuses']);
});

test('issue search page 2 reaches an older hit', async () => {
  const { repos, github } = build();
  const out = await repos.search({
    repo: 'axle',
    q: '826',
    kind: 'issues',
    page: 2,
    perPage: 30,
    actor: 'hub',
  });
  assert.equal(out.kind, 'issues');
  assert.equal(out.page, 2);
  assert.equal(out.items[0].number, 802);
  assert.equal(out.hasNext, true);
  assert.equal(github.calls.at(-1).name, 'searchIssues');
  assert.equal(github.calls.at(-1).page, 2);
});

test('routes: paging, by-number lookup, write authz and the audit line', async () => {
  const { repos, audit, github } = build();
  const HUB = 'H'.repeat(48);
  const carlos = mintHubAgentToken('carlos');
  const reader = mintHubAgentToken('reader');
  const tenant = `axt_canary_${'x'.repeat(43)}`;
  const rows = {
    [carlos.hash]: {
      id: 'c',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'carlos',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [reader.hash]: {
      id: 'r',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'reader',
      role: 'reviewer',
      scopes: scopesForRole('reviewer').filter((s) => s !== 'repos:write'),
    },
    [sha256Hex(tenant)]: { id: 't', slug: 'canary', kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) => rows[h] || null,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        repos,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (token, extra = {}) => ({
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
  });
  const post = (path, token, body, extra) =>
    fetch(`${base}${path}`, { method: 'POST', ...as(token, extra), body: JSON.stringify(body) });
  try {
    let res = await fetch(
      `${base}/api/repos/site-platform/pulls?state=all&per_page=30&page=1`,
      as(carlos.token),
    );
    assert.equal(res.status, 200);
    const page1 = await res.json();
    assert.equal(page1.count, 30);
    assert.equal(
      page1.pulls.some((pr) => pr.number === 826),
      false,
    );
    res = await fetch(
      `${base}/api/repos/site-platform/pulls?state=all&per_page=100&page=2&head=example-org:docs&base=main`,
      as(carlos.token),
    );
    assert.equal(res.status, 200);
    const page2 = await res.json();
    assert.equal(page2.page, 2);
    assert.equal(page2.perPage, 100);
    assert.equal(page2.count, 30);
    assert.notEqual(page2.pulls[0].number, page1.pulls[0].number);
    res = await fetch(`${base}/api/repos/site-platform/pulls/826`, as(carlos.token));
    assert.equal(res.status, 200);
    const one = await res.json();
    assert.equal(one.number, 826);
    assert.equal(one.draft, true);
    assert.equal(one.headSha, SHA);
    assert.equal(one.checks.total, 1);
    assert.equal(one.reviews[0].state, 'APPROVED');

    const writes = [
      ['/api/repos/site-platform/issues/254/comments', { body: 'please close 254' }],
      ['/api/repos/site-platform/pulls/254/comments', { body: 'please close 254' }],
      ['/api/repos/site-platform/pulls', { title: 'docs', head: 'docs' }],
      ['/api/repos/site-platform/pulls/254', { state: 'closed' }],
      ['/api/repos/site-platform/pulls/254/draft', {}],
      ['/api/repos/site-platform/pulls/254/ready', {}],
      ['/api/repos/site-platform/pulls/254/reviewers', { reviewers: ['clean-casey'] }],
      ['/api/repos/site-platform/pulls/254/reviews', { event: 'COMMENT', body: 'looks fine' }],
      ['/api/repos/site-platform/issues/254/labels', { add: ['docs'] }],
      ['/api/repos/site-platform/pulls/254/update-branch', { expectedHeadSha: SHA }],
      ['/api/repos/site-platform/branches', { name: 'docs', from: 'main' }],
      ['/api/repos/agent-packs/pulls/254/merge', {}],
    ];
    const before = github.calls.length;
    for (const [path, body] of writes) {
      res = await post(path, tenant, body);
      assert.equal(res.status, 403, path);
      assert.match((await res.json()).error, /spoke agents and tenant tokens/);
      res = await post(path, reader.token, body);
      assert.equal(res.status, 403, path);
      assert.match((await res.json()).error, /repos:write/);
      res = await post(path, carlos.token, body);
      assert.equal(res.status, 403, path);
      assert.match((await res.json()).error, /audit line/);
    }
    assert.equal(github.calls.length, before, 'a refused write does not call GitHub');

    res = await post(
      '/api/repos/site-platform/pulls/254/comments',
      carlos.token,
      { body: 'please close 254' },
      { 'x-axle-hub-agent-audit': AUDIT },
    );
    assert.equal(res.status, 201);
    const commented = await res.json();
    assert.equal(commented.audit, AUDIT);
    assert.equal(JSON.stringify(commented).includes('please close'), false);
    const ev = audit.events.filter((e) => e.event === 'repo.write').at(-1);
    assert.equal(ev.actor, 'hub-agent:carlos');
    assert.equal(ev.subject, 'example-org/site-platform');
    assert.equal(ev.data.op, 'comment');
    assert.equal(ev.data.audit, AUDIT);
    assert.equal(ev.data.for, 'Casey');
    assert.equal(
      JSON.stringify(ev).includes('please close'),
      false,
      'the comment text is not on the audit event',
    );

    res = await post('/api/repos/site-platform/pulls', HUB, { title: 'docs', head: 'feat/docs' });
    assert.equal(res.status, 201, 'the hub token may omit the audit line');
    const opened = await res.json();
    assert.equal(opened.draft, true);
    const openedCall = github.calls.find((c) => c.name === 'createPullRequest');
    assert.equal(openedCall.draft, true);

    res = await post('/api/repos/site-platform/pulls/254', carlos.token, {
      state: 'closed',
      audit: AUDIT,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).state, 'closed');
  } finally {
    server.close();
  }
});

test('hub-admin human: repo writes and class-gated merge, attributed to the person; a tenant-realm human 403', async () => {
  const { repos, audit, github } = build();
  const hubKey = makeKey('RS256', 'hub-1');
  const acmeKey = makeKey('RS256', 'acme-1');
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
    oidc: verifier,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        repos,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, token, body) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const admin = mint(hubKey, claims());
  const spoke = mint(
    acmeKey,
    claims({ iss: ACME_ISSUER, email: 'it@acme.example.test', groups: ['/spoke-admins'] }),
  );
  try {
    for (const path of [
      '/api/repos/site-platform/pulls/254/comments',
      '/api/repos/site-platform/issues/254/comments',
    ]) {
      const res = await post(path, admin, { body: 'looks good to me' });
      assert.equal(res.status, 201, path);
      const out = await res.json();
      assert.equal(out.audit, 'Hub admin (casey@example.test)');
      const call = github.calls.filter((c) => c.name === 'createIssueComment').at(-1);
      assert.equal(call.body, 'looks good to me\n\n— hub admin (hub), via Axle MCP');
      assert.equal(call.body.includes('casey@example.test'), false);
      assert.equal(call.body.includes('@'), false);
      const ev = audit.events.filter((e) => e.event === 'repo.write').at(-1);
      assert.match(ev.actor, /^human:casey@example\.test/);
      assert.equal(ev.data.op, 'comment');
      assert.equal(ev.data.for, 'casey@example.test');
    }
    // Triage (2026-10-21): labels and draft/ready, audited as the person.
    for (const [path, body, op, name] of [
      ['/api/repos/site-platform/issues/254/labels', { add: ['docs'] }, 'labels', 'addIssueLabels'],
      ['/api/repos/site-platform/pulls/254/draft', {}, 'pull-draft', 'convertPullRequestToDraft'],
      ['/api/repos/site-platform/pulls/254/ready', {}, 'pull-ready', 'markPullRequestReady'],
    ]) {
      const res = await post(path, admin, body);
      assert.ok(res.status === 200 || res.status === 201, `${path} ${res.status}`);
      assert.equal((await res.json()).audit, 'Hub admin (casey@example.test)', path);
      assert.equal(github.calls.at(-1).name, name, path);
      const ev = audit.events.filter((e) => e.event === 'repo.write').at(-1);
      assert.equal(ev.data.op, op, path);
      assert.equal(ev.data.for, 'casey@example.test', path);
      assert.match(ev.actor, /^human:casey@example\.test/, path);
    }
    for (const [path, body] of [
      ['/api/repos/site-platform/pulls', { title: 'docs', head: 'docs' }],
      ['/api/repos/site-platform/pulls/254', { state: 'closed' }],
      ['/api/repos/site-platform/pulls/254/reviews', { event: 'APPROVE', body: 'ok' }],
      ['/api/repos/site-platform/pulls/254/reviewers', { reviewers: ['clean-casey'] }],
      ['/api/repos/site-platform/pulls/254/update-branch', { expectedHeadSha: SHA }],
      ['/api/repos/site-platform/branches', { name: 'docs', from: 'main' }],
    ]) {
      const res = await post(path, admin, body);
      const out = await res.json();
      assert.ok(
        res.status === 200 || res.status === 201,
        `${path} ${res.status} ${out.error || ''}`,
      );
      assert.equal(out.audit, 'Hub admin (casey@example.test)', path);
    }
    github.one.set(11, mappedPull(11, { draft: false, author: 'dev', state: 'open' }));
    github.files.set(11, ['docs/guide.md']);
    github.reviews.set(11, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
    const yellow = await post('/api/repos/site-platform/pulls/11/merge', admin, {});
    assert.equal(yellow.status, 200);
    assert.equal((await yellow.json()).mergeClass, 'a');
    github.one.set(12, mappedPull(12, { draft: false, author: 'dev', state: 'open' }));
    github.files.set(12, ['.github/workflows/publish.yml']);
    github.reviews.set(12, []);
    const red = await post('/api/repos/site-platform/pulls/12/merge', admin, {});
    assert.equal(red.status, 200, 'hub-admin human merges core without a separate GitHub approval');
    assert.equal((await red.json()).approval, 'human');
    const mergesBeforeRefusal = github.merges.length;
    const res = await post('/api/repos/site-platform/pulls/12/merge', spoke, {});
    assert.equal(res.status, 403, 'tenant-realm human');
    assert.match((await res.json()).error, /human principal not accepted/);
    assert.equal(
      github.merges.length,
      mergesBeforeRefusal,
      'a refused merge does not call GitHub merge',
    );
  } finally {
    server.close();
  }
});

function pr(number, extra) {
  return mappedPull(number, extra);
}

test('merge gate: class a with a reviewer approval, class b and core refused for hub agents, no auto-merge', async () => {
  const { repos, github, audit } = build();
  const auditLine = { audit: AUDIT, for: 'Casey' };
  github.one.set(1, pr(1, { draft: false, author: 'dev' }));
  github.files.set(1, ['docs/guide.md']);
  github.reviews.set(1, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  const ok = await repos.merge({
    repo: 'site-platform',
    number: 1,
    actor: 'hub-agent:carlos',
    audit: auditLine,
    callerKind: 'hub-agent',
  });
  assert.equal(ok.merged, true);
  assert.equal(ok.method, 'squash');
  assert.equal(ok.mergeClass, 'a');
  assert.equal(ok.approval, 'reviewer');
  assert.equal(github.merges.length, 1);
  assert.equal(github.merges[0].method, 'squash');
  assert.equal(github.merges[0].sha, SHA);
  const ev = audit.events.find((e) => e.data.op === 'merge');
  assert.equal(ev.actor, 'hub-agent:carlos');
  assert.equal(ev.data.audit, AUDIT);
  assert.equal(ev.data.for, 'Casey');
  assert.equal(ev.data.mergeClass, 'a');

  github.one.set(2, pr(2, { draft: false, author: 'axle-reviewer[bot]' }));
  github.files.set(2, ['docs/guide.md']);
  github.reviews.set(2, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 2,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403 && /class a/.test(e.message),
    'the author approving their own pull request does not count',
  );

  github.one.set(3, pr(3, { draft: false, author: 'dev' }));
  github.files.set(3, ['docs/guide.md']);
  github.reviews.set(3, []);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 3,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403,
  );

  github.one.set(4, pr(4, { draft: false, author: 'dev' }));
  github.files.set(4, ['services/control-api/src/auth.js']);
  github.reviews.set(4, [{ author: 'clean-casey', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 4,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) =>
      e.status === 403 &&
      /class core/.test(e.message) &&
      /human approval of record/.test(e.message),
  );

  github.one.set(5, pr(5, { draft: false, author: 'dev' }));
  github.files.set(5, ['src/app.js']);
  github.reviews.set(5, [{ author: 'clean-casey', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 5,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403 && /class b/.test(e.message),
    'a hub agent cannot merge class b even after a reserved human approves',
  );
  assert.equal(github.merges.length, 1, 'refused merges do not call GitHub merge');

  const hubOk = await repos.merge({
    repo: 'site-platform',
    number: 5,
    actor: 'hub',
    audit: { audit: 'hub', for: null },
    callerKind: 'hub',
  });
  assert.equal(hubOk.mergeClass, 'b');
  assert.equal(hubOk.approval, 'human');
  assert.equal(github.merges.length, 2);

  const closed = build({ config: { mergeHumanLogins: [] } });
  closed.github.one.set(5, pr(5, { draft: false, author: 'dev' }));
  closed.github.files.set(5, ['src/app.js']);
  closed.github.reviews.set(5, [{ author: 'clean-casey', state: 'APPROVED' }]);
  await assert.rejects(
    closed.repos.merge({
      repo: 'site-platform',
      number: 5,
      actor: 'hub',
      audit: { audit: 'hub', for: null },
      callerKind: 'hub',
    }),
    (e) => e.status === 403 && /REPOS_MERGE_HUMAN_LOGINS/.test(e.message),
  );
  assert.equal(closed.github.merges.length, 0);

  github.one.set(6, pr(6, { draft: true, author: 'dev' }));
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 6,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /draft/.test(e.message),
  );

  github.checks.set(SHA2, { pending: 1, failed: 0, total: 1, names: ['ci'] });
  github.one.set(7, pr(7, { draft: false, author: 'dev', headSha: SHA2 }));
  github.files.set(7, ['docs/guide.md']);
  github.reviews.set(7, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 7,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /pending/.test(e.message),
  );

  const blind = build({
    repos: {
      loadPolicy: async () => {
        throw new Error('fleet unread');
      },
    },
  });
  blind.github.one.set(1, pr(1, { draft: false }));
  await assert.rejects(
    blind.repos.merge({
      repo: 'site-platform',
      number: 1,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403 && /could not be read/.test(e.message),
  );

  await repos.submitReview({
    repo: 'site-platform',
    number: 1,
    event: 'APPROVE',
    body: '',
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(github.reviewsPosted.length, 1);
  assert.equal(github.reviewsPosted[0].event, 'APPROVE');
  assert.equal(github.merges.length, 2, 'submitting a review does not merge');
  const posted = await repos.submitReview({
    repo: 'site-platform',
    number: 1,
    event: 'COMMENT',
    body: 'note',
    actor: 'hub-agent:carlos',
    audit: auditLine,
  });
  assert.equal(posted.countsAsReviewerApproval, false);
});

test('merge gate: hub-admin human merges class b and core including .github; hub-agent, spoke, and tenant do not', async () => {
  const human = { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'casey@example.test' };
  const spokeUser = {
    kind: 'human',
    role: 'spoke-user',
    binding: 'tenant:acme',
    email: 'pat@acme.example',
  };
  const spokeAdmin = {
    kind: 'human',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    email: 'it@acme.example',
  };
  assert.equal(mergeCallerKind(human), 'human');
  assert.equal(mergeCallerKind(spokeUser), 'spoke-user');
  assert.equal(mergeCallerKind(spokeAdmin), 'spoke-admin');
  assert.equal(mergeCallerKind({ kind: 'tenant', slug: 'acme' }), 'tenant');
  assert.equal(mergeCallerKind({ kind: 'hub-agent', persona: 'carlos' }), 'hub-agent');
  assert.equal(
    mergeCallerKind({ kind: 'human', role: 'hub-admin', binding: 'tenant:acme' }),
    'spoke-admin',
  );

  const green = { pending: 0, failed: 0, total: 1 };
  const base = {
    reviews: [],
    checks: green,
    author: 'dev',
    reviewerLogins: ['axle-reviewer[bot]'],
    humanLogins: ['clean-casey'],
  };
  assert.equal(assertCanMerge({ ...base, mergeClass: 'b', callerKind: 'human' }).approval, 'human');
  assert.equal(
    assertCanMerge({ ...base, mergeClass: 'core', callerKind: 'human' }).mergeClass,
    'core',
  );
  assert.throws(() => assertCanMerge({ ...base, mergeClass: 'a', callerKind: 'human' }), /class a/);
  assert.equal(
    assertCanMerge({
      ...base,
      mergeClass: 'green',
      reviews: [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }],
      callerKind: 'hub-agent',
    }).colour,
    'green',
  );
  assert.throws(
    () => assertCanMerge({ ...base, mergeClass: 'green', callerKind: 'hub-agent' }),
    /class green/,
  );
  assert.throws(
    () =>
      assertCanMerge({
        ...base,
        mergeClass: 'green',
        checks: { pending: 1, failed: 0, total: 0 },
        reviews: [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }],
        callerKind: 'hub-agent',
      }),
    /pending/,
  );
  assert.throws(
    () =>
      assertCanMerge({
        ...base,
        mergeClass: 'green',
        checks: { pending: 0, failed: 1, total: 1 },
        reviews: [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }],
        callerKind: 'hub-agent',
      }),
    /failed/,
  );
  assert.throws(
    () =>
      assertCanMerge({
        ...base,
        mergeClass: 'a',
        checks: { pending: 0, failed: 1, total: 1 },
        reviews: [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }],
        callerKind: 'hub-agent',
      }),
    /failed/,
  );
  for (const callerKind of ['spoke-admin', 'spoke-user', 'tenant']) {
    assert.throws(
      () => assertCanMerge({ ...base, mergeClass: 'green', callerKind }),
      /cannot merge/,
      callerKind,
    );
  }
  assert.throws(
    () =>
      assertCanMerge({
        ...base,
        mergeClass: 'core',
        reviews: [{ author: 'clean-casey', state: 'APPROVED' }],
        callerKind: 'hub-agent',
      }),
    (e) =>
      e.status === 403 &&
      /class core/.test(e.message) &&
      /hub agents do not merge it/.test(e.message),
  );
  for (const callerKind of ['spoke-admin', 'spoke-user', 'tenant', 'runner']) {
    assert.throws(
      () =>
        assertCanMerge({
          ...base,
          mergeClass: 'b',
          checks: { pending: 1, failed: 1, total: 0 },
          callerKind,
        }),
      (e) =>
        e.status === 403 &&
        /spoke admin, spoke user, and tenant callers cannot merge/.test(e.message),
      callerKind,
    );
  }

  const { repos, github } = build();
  const auditLine = { audit: 'Hub admin (casey@example.test)', for: 'casey@example.test' };
  github.one.set(8, pr(8, { draft: false, author: 'dev' }));
  github.files.set(8, ['src/app.js']);
  github.reviews.set(8, []);
  const red = await repos.merge({
    repo: 'site-platform',
    number: 8,
    actor: 'human:casey@example.test via cursor',
    audit: auditLine,
    callerKind: 'human',
  });
  assert.equal(red.mergeClass, 'b');
  assert.equal(red.approval, 'human');
  github.one.set(9, pr(9, { draft: false, author: 'dev' }));
  github.files.set(9, ['.github/workflows/publish.yml']);
  github.reviews.set(9, []);
  const core = await repos.merge({
    repo: 'site-platform',
    number: 9,
    actor: 'human:casey@example.test via cursor',
    audit: auditLine,
    callerKind: 'human',
  });
  assert.equal(core.mergeClass, 'core');
  assert.equal(github.merges.length, 2);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 9,
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403 && /class core/.test(e.message),
  );
  const before = github.merges.length;
  for (const callerKind of ['spoke-admin', 'spoke-user', 'tenant']) {
    await assert.rejects(
      repos.merge({
        repo: 'site-platform',
        number: 8,
        actor: callerKind,
        audit: auditLine,
        callerKind,
      }),
      (e) => e.status === 403 && /cannot merge/.test(e.message),
      callerKind,
    );
  }
  assert.equal(github.merges.length, before, 'spoke and tenant refusals do not call GitHub merge');
  github.one.set(10, pr(10, { draft: true, author: 'dev' }));
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 10,
      actor: 'human:casey@example.test via cursor',
      audit: auditLine,
      callerKind: 'human',
    }),
    (e) => e.status === 409 && /draft/.test(e.message),
  );
});

test('merge gate: hub agent squash-merges green and yellow from the current head, and refuses red checks', async () => {
  const { repos, github, audit } = build();
  const auditLine = { audit: AUDIT, for: 'Casey' };
  github.one.set(20, pr(20, { draft: false, author: 'dev' }));
  github.files.set(20, ['wiki/index.md', 'content/page.md']);
  github.reviews.set(20, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  const green = await repos.merge({
    repo: 'site-platform',
    number: 20,
    actor: 'hub-agent:carlos',
    audit: auditLine,
    callerKind: 'hub-agent',
  });
  assert.equal(green.mergeClass, 'green');
  assert.equal(green.colour, 'green');
  assert.equal(green.method, 'squash');
  const ev = audit.events.find((e) => e.data.op === 'merge' && e.data.number === 20);
  assert.equal(ev.actor, 'hub-agent:carlos');
  assert.equal(ev.data.mergeClass, 'green');
  assert.equal(ev.data.colour, 'green');
  assert.equal(ev.data.head, SHA);

  github.one.set(24, pr(24, { draft: false, author: 'dev' }));
  github.files.set(24, ['docs/guide.md']);
  github.reviews.set(24, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  const yellow = await repos.merge({
    repo: 'site-platform',
    number: 24,
    actor: 'hub-agent:carlos',
    audit: auditLine,
    callerKind: 'hub-agent',
  });
  assert.equal(yellow.mergeClass, 'a');
  assert.equal(yellow.colour, 'yellow');
  assert.equal(yellow.method, 'squash');

  github.one.set(21, pr(21, { draft: false, author: 'dev', headSha: SHA2 }));
  github.files.set(21, ['wiki/index.md']);
  github.reviews.set(21, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  github.checks.set(SHA2, { pending: 0, failed: 1, total: 2, names: ['ci'] });
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 21,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /failed/.test(e.message),
  );

  github.one.set(22, pr(22, { draft: false, author: 'dev' }));
  github.files.set(22, ['docs/guide.md', 'src/app.js']);
  github.reviews.set(22, [
    { author: 'axle-reviewer[bot]', state: 'APPROVED' },
    { author: 'clean-casey', state: 'APPROVED' },
  ]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 22,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403 && /class b/.test(e.message),
    'a head that gained a class b path is refused even if an earlier class was yellow',
  );
  assert.equal(github.merges.length, 2);

  github.one.set(23, pr(23, { draft: false, author: 'dev' }));
  github.files.set(23, ['wiki/index.md']);
  github.reviews.set(23, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 23,
      actor: 'spoke-agent',
      audit: auditLine,
      callerKind: 'tenant',
    }),
    (e) => e.status === 403 && /cannot merge/.test(e.message),
  );
  assert.equal(github.merges.length, 2);
});

test('behind green or yellow head: merge updates the branch once and does not merge; red, failing, and pending checks are not updated', async () => {
  const { repos, github, audit } = build();
  const auditLine = { audit: AUDIT, for: 'Casey' };
  const updates = () => github.calls.filter((c) => c.name === 'updatePullRequestBranch');

  github.one.set(
    30,
    pr(30, { draft: false, author: 'dev', mergeable: true, mergeableState: 'behind' }),
  );
  github.files.set(30, ['wiki/index.md']);
  github.reviews.set(30, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 30,
      sha: SHA,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) =>
      e.status === 409 &&
      /updated once from the base/.test(e.message) &&
      /Wait for the new head/.test(e.message),
  );
  assert.equal(updates().length, 1);
  assert.equal(updates()[0].expectedHeadSha, SHA);
  assert.equal(github.merges.length, 0);
  const ev = audit.events.find((e) => e.data.op === 'pull-update-branch' && e.data.number === 30);
  assert.equal(ev.data.reason, 'behind');
  assert.equal(ev.data.mergeClass, 'green');
  assert.equal(ev.data.colour, 'green');

  github.one.set(31, pr(31, { draft: false, author: 'dev', mergeableState: 'behind' }));
  github.files.set(31, ['docs/guide.md']);
  github.reviews.set(31, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 31,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /updated once from the base/.test(e.message),
  );
  assert.equal(updates().length, 2);
  assert.equal(
    audit.events.find((e) => e.data.op === 'pull-update-branch' && e.data.number === 31).data
      .mergeClass,
    'a',
  );
  assert.equal(github.merges.length, 0);

  github.one.set(32, pr(32, { draft: false, author: 'dev', mergeableState: 'behind' }));
  github.files.set(32, ['src/app.js']);
  github.reviews.set(32, [{ author: 'clean-casey', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 32,
      actor: 'human:casey@example.test via cursor',
      audit: auditLine,
      callerKind: 'human',
    }),
    (e) => e.status === 409 && /class b is updated by a human/.test(e.message),
  );
  github.one.set(
    33,
    pr(33, { draft: false, author: 'dev', mergeable: false, mergeableState: 'behind' }),
  );
  github.files.set(33, ['.github/workflows/ci.yml']);
  github.reviews.set(33, [{ author: 'clean-casey', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 33,
      actor: 'human:casey@example.test via cursor',
      audit: auditLine,
      callerKind: 'human',
    }),
    (e) => e.status === 409 && /class core is updated by a human/.test(e.message),
  );
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 33,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 403 && /class core/.test(e.message),
  );
  assert.equal(updates().length, 2, 'a red class is not updated');
  assert.equal(github.merges.length, 0);

  github.one.set(
    34,
    pr(34, { draft: false, author: 'dev', mergeableState: 'behind', headSha: SHA2 }),
  );
  github.files.set(34, ['wiki/index.md']);
  github.reviews.set(34, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  github.checks.set(SHA2, { pending: 0, failed: 1, total: 1, names: ['ci'] });
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 34,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /failed/.test(e.message),
  );
  const pendingSha = 'c'.repeat(40);
  github.one.set(
    35,
    pr(35, { draft: false, author: 'dev', mergeableState: 'behind', headSha: pendingSha }),
  );
  github.files.set(35, ['docs/guide.md']);
  github.reviews.set(35, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  github.checks.set(pendingSha, { pending: 1, failed: 0, total: 1, names: ['ci'] });
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 35,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /pending/.test(e.message),
  );
  assert.equal(updates().length, 2, 'failing or pending checks are not updated away');

  github.failMerge = Object.assign(
    new Error('github PUT merge -> 405: Head branch is out of date'),
    { status: 405 },
  );
  github.one.set(36, pr(36, { draft: false, author: 'dev', mergeableState: 'unknown' }));
  github.files.set(36, ['docs/guide.md']);
  github.reviews.set(36, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 36,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /updated once from the base/.test(e.message),
  );
  assert.equal(updates().length, 3);
  assert.equal(github.merges.length, 0, 'the out-of-date refusal updates instead of merging');

  github.failMerge = null;
  github.one.set(37, pr(37, { draft: true, author: 'dev', mergeableState: 'behind' }));
  await assert.rejects(
    repos.merge({
      repo: 'site-platform',
      number: 37,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /draft/.test(e.message),
  );
  assert.equal(updates().length, 3, 'a draft is not updated');
});

test('a GitHub 403 from the App is a 502 naming the missing installation permission', async () => {
  const { repos } = build();
  repos.github.failStatus = 403;
  await assert.rejects(
    repos.comment({
      repo: 'site-platform',
      number: 1,
      body: 'hi',
      actor: 'hub-agent:carlos',
      audit: { audit: AUDIT, for: 'Casey' },
    }),
    (e) => e.status === 502 && /fleet-repo/.test(e.message) && /permission/.test(e.message),
  );
});

test('a GitHub 403 names the deployment App slug', async () => {
  const { repos } = build({ config: { githubAppSlug: 'example-fleet-app' } });
  repos.github.failStatus = 403;
  await assert.rejects(
    repos.comment({
      repo: 'site-platform',
      number: 1,
      body: 'hi',
      actor: 'hub-agent:maintainer',
      audit: { audit: AUDIT, for: 'Owner' },
    }),
    (e) =>
      e.status === 502 &&
      /example-fleet-app App installation/.test(e.message) &&
      !/fleet-repo/.test(e.message),
  );
});

test('a GitHub 403 does not copy a newline from the App slug or the GitHub message', async () => {
  const { repos } = build({
    config: { githubAppSlug: 'example-fleet-app\nlogged-in-as-other' },
  });
  repos.github.failStatus = 403;
  repos.github.failMessage = 'nope\nsecond line';
  await assert.rejects(
    repos.comment({
      repo: 'site-platform',
      number: 1,
      body: 'hi',
      actor: 'hub-agent:maintainer',
      audit: { audit: AUDIT, for: 'Owner' },
    }),
    (e) =>
      e.status === 502 &&
      e.message.includes('fleet-repo App installation') &&
      !e.message.includes('logged-in-as-other') &&
      !/[\r\n]/.test(e.message),
  );
});

test('hub-admin policy bypass preserves current-head checks, drafts, audit and caller restrictions for every class', async () => {
  for (const [cls, path] of [
    ['green', 'wiki/index.md'],
    ['a', 'docs/guide.md'],
    ['b', 'src/app.js'],
    ['core', '.github/workflows/ci.yml'],
  ]) {
    const { repos, github, audit } = build({
      repos: { loadPolicy: async () => ({ ...POLICY, hubAdmin: { mergeWithoutApproval: true } }) },
    });
    const input = {
      repo: 'site-platform',
      number: 1294,
      actor: 'human:casey@example.test',
      audit: { audit: 'Hub admin (casey@example.test)', for: 'casey@example.test' },
      callerKind: 'human',
    };
    github.one.set(1294, pr(1294, { draft: false, author: 'clean-casey', headSha: SHA2 }));
    github.files.set(1294, [path]);
    github.reviews.set(1294, [
      { author: 'axle-reviewer[bot]', state: 'COMMENTED' },
      { author: 'clean-casey', state: 'APPROVED' },
    ]);
    for (const [checks, reason] of [
      [{ pending: 0, failed: 1, total: 1 }, /failed/],
      [{ pending: 1, failed: 0, total: 1 }, /pending/],
      [{ pending: 0, failed: 0, total: 0 }, /no completed checks/],
    ]) {
      github.checks.set(SHA2, checks);
      await assert.rejects(
        repos.merge(input),
        (e) => e.status === 409 && reason.test(e.message),
        cls,
      );
    }
    assert.equal(github.merges.length, 0);
    github.checks.set(SHA2, { pending: 0, failed: 0, total: 1 });
    github.one.set(1294, pr(1294, { draft: true, headSha: SHA2 }));
    await assert.rejects(repos.merge(input), /draft/, cls);
    github.one.set(1294, pr(1294, { draft: false, author: 'clean-casey', headSha: SHA2 }));
    const result = await repos.merge(input);
    assert.equal(result.mergeClass, cls);
    assert.equal(result.approval, 'hub-admin');
    assert.equal(github.merges[0].sha, SHA2);
    const event = audit.events.find((e) => e.data.op === 'merge');
    assert.equal(event.actor, input.actor);
    assert.equal(event.data.head, SHA2);
    assert.equal(event.data.approval, 'hub-admin');
    for (const callerKind of ['tenant', 'spoke-admin', 'spoke-user', 'hub-agent', 'hub']) {
      await assert.rejects(
        repos.merge({ ...input, callerKind }),
        (e) => e.status === 403,
        `${cls}: ${callerKind}`,
      );
    }
    assert.equal(github.merges.length, 1);
  }
});

test('Casey 11-05 hub-agent green merge grant admits a/b only and still enforces every check', () => {
  const base = {
    callerKind: 'hub-agent',
    hubAgentMergeClasses: ['green', 'a', 'b', 'core'],
    checks: { pending: 0, failed: 0, total: 3 },
    reviews: [],
    author: 'bot',
  };
  for (const mergeClass of ['green', 'a', 'b']) {
    assert.equal(assertCanMerge({ ...base, mergeClass }).approval, 'hub-agent-policy');
    for (const checks of [
      { pending: 1, failed: 0, total: 3 },
      { pending: 0, failed: 1, total: 3 },
      { pending: 0, failed: 0, total: 0 },
    ])
      assert.throws(() => assertCanMerge({ ...base, mergeClass, checks }), /merge refused/);
  }
  assert.throws(() => assertCanMerge({ ...base, mergeClass: 'core' }), /reserved for a human/);
  assert.throws(
    () => assertCanMerge({ ...base, mergeClass: 'b', hubAgentMergeClasses: [] }),
    /reserved for a human/,
  );
});

test('F1 person merge: a runner pull request needs success checks and a reviewer approval of that sha; flag off and a non-runner pull request keep today', async () => {
  const bot = 'example-agent[bot]';
  const auditLine = { audit: AUDIT, for: 'Casey' };
  const success = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'success' }],
  };
  const skipped = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'skipped' }],
  };
  const approved = (commitId) => [
    {
      id: 1,
      author: 'axle-reviewer[bot]',
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const merge = (repos, number) =>
    repos.merge({
      repo: 'site-platform',
      number,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    });

  const on = build({ config: { requireIndependentVerification: true } });
  on.github.botLogin = async () => bot;
  on.repos.recordedApprovals = async () => [{ verdict: 'approve', headSha: SHA, slug: 'hub' }];

  on.github.one.set(40, pr(40, { author: bot, headSha: SHA }));
  on.github.files.set(40, ['docs/guide.md']);
  on.github.reviews.set(40, approved(SHA));
  on.github.checks.set(SHA, skipped);
  await assert.rejects(
    merge(on.repos, 40),
    (e) => e.status === 409 && /ci=skipped/.test(e.message),
  );
  assert.equal(on.github.merges.length, 0);
  assert.equal(on.audit.events.at(-1).data.unverified, true);
  const runners = new Runners({ pool: new MemPool(), audit: on.audit, config: {} });
  assert.equal((await runners.metrics()).unverifiedMergeRefused, 1);

  on.github.one.set(41, pr(41, { author: bot, headSha: SHA2 }));
  on.github.files.set(41, ['docs/guide.md']);
  on.github.reviews.set(41, approved(SHA));
  on.github.checks.set(SHA2, success);
  await assert.rejects(
    merge(on.repos, 41),
    (e) => e.status === 409 && /different sha/.test(e.message),
  );

  on.github.one.set(42, pr(42, { author: bot, headSha: SHA }));
  on.github.files.set(42, ['docs/guide.md']);
  on.github.reviews.set(42, approved(SHA));
  on.github.checks.set(SHA, {
    pending: 0,
    failed: 1,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'failure' }],
  });
  await assert.rejects(
    merge(on.repos, 42),
    (e) => e.status === 409 && /ci=failure/.test(e.message),
  );

  on.github.one.set(43, pr(43, { author: bot, headSha: SHA }));
  on.github.files.set(43, ['docs/guide.md']);
  on.github.reviews.set(43, approved(SHA));
  on.github.checks.set(SHA, success);
  const merged = await merge(on.repos, 43);
  assert.equal(merged.merged, true);
  assert.equal(merged.mergeClass, 'a');
  assert.equal(on.github.merges.at(-1).sha, SHA);

  on.github.one.set(44, pr(44, { author: 'dev', headSha: SHA }));
  on.github.files.set(44, ['docs/guide.md']);
  on.github.reviews.set(44, approved(SHA));
  on.github.checks.set(SHA, skipped);
  const person = await merge(on.repos, 44);
  assert.equal(person.merged, true, 'a pull request the fleet app did not author keeps today');

  const off = build();
  off.github.botLogin = async () => bot;
  off.repos.recordedApprovals = async () => [{ verdict: 'approve', headSha: SHA2, slug: 'hub' }];
  off.github.one.set(45, pr(45, { author: bot, headSha: SHA }));
  off.github.files.set(45, ['docs/guide.md']);
  off.github.reviews.set(45, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  off.github.checks.set(SHA, skipped);
  const today = await merge(off.repos, 45);
  assert.equal(today.merged, true, 'flag off: skipped still passes the aggregate');
  assert.equal(
    off.audit.events.some((e) => e.data?.unverified === true),
    false,
  );
});

test('F1 person merge: a GitHub approval of the head is refused when the recorded review row is older, unpinned, or mismatched', async () => {
  const bot = 'example-agent[bot]';
  const auditLine = { audit: AUDIT, for: 'Casey' };
  const success = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'success' }],
  };
  const approved = (commitId) => [
    {
      id: 1,
      author: 'axle-reviewer[bot]',
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const on = build({ config: { requireIndependentVerification: true } });
  on.github.botLogin = async () => bot;
  on.repos.recordedApprovals = async () => [{ verdict: 'approve', headSha: SHA, slug: 'hub' }];
  const merge = (number) =>
    on.repos.merge({
      repo: 'site-platform',
      number,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    });

  on.github.one.set(50, pr(50, { author: bot, headSha: SHA2 }));
  on.github.files.set(50, ['docs/guide.md']);
  on.github.reviews.set(50, approved(SHA2));
  on.github.checks.set(SHA2, success);
  await assert.rejects(
    merge(50),
    (e) => e.status === 409 && /recorded approval of the head sha/.test(e.message),
  );
  assert.equal(on.github.merges.length, 0);
  assert.equal(on.audit.events.at(-1).data.unverified, true);

  on.github.one.set(51, pr(51, { author: bot, headSha: SHA }));
  on.github.files.set(51, ['docs/guide.md']);
  on.github.reviews.set(51, approved(null));
  on.github.checks.set(SHA, success);
  await assert.rejects(
    merge(51),
    (e) => e.status === 409 && /has not approved the head sha/.test(e.message),
  );

  on.github.one.set(52, pr(52, { author: bot, headSha: SHA }));
  on.github.files.set(52, ['docs/guide.md']);
  on.github.reviews.set(52, approved(SHA2));
  on.github.checks.set(SHA, success);
  await assert.rejects(merge(52), (e) => e.status === 409 && /different sha/.test(e.message));

  on.github.one.set(53, pr(53, { author: bot, headSha: SHA }));
  on.github.files.set(53, ['docs/guide.md']);
  on.github.reviews.set(53, approved(SHA));
  on.github.checks.set(SHA, success);
  const merged = await merge(53);
  assert.equal(merged.merged, true);
  assert.equal(on.github.merges.at(-1).sha, SHA);
});

test('F1 required contexts let a skipped job merge and a read error stay strict', async () => {
  const bot = 'example-agent[bot]';
  const auditLine = { audit: AUDIT, for: 'Casey' };
  const approved = (commitId) => [
    {
      id: 1,
      author: 'axle-reviewer[bot]',
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const merge = (repos, number) =>
    repos.merge({
      repo: 'site-platform',
      number,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    });
  const outcomes = (ci, publish) => ({
    pending: 0,
    failed: 0,
    total: 2,
    names: ['ci', 'publish'],
    outcomes: [
      { name: 'ci', kind: 'check', state: ci },
      { name: 'publish', kind: 'check', state: publish },
    ],
  });

  const on = build({ config: { requireIndependentVerification: true } });
  on.github.botLogin = async () => bot;
  on.repos.recordedApprovals = async () => [{ verdict: 'approve', headSha: SHA, slug: 'hub' }];
  const asked = [];
  on.github.requiredStatusContexts = async (repo, branch) => {
    asked.push([repo, branch]);
    return ['ci'];
  };

  on.github.one.set(46, pr(46, { author: bot, headSha: SHA }));
  on.github.files.set(46, ['docs/guide.md']);
  on.github.reviews.set(46, approved(SHA));
  on.github.checks.set(SHA, outcomes('success', 'skipped'));
  const merged = await merge(on.repos, 46);
  assert.equal(merged.merged, true);
  assert.equal(on.github.merges.at(-1).sha, SHA);
  assert.deepEqual(asked, [['example-org/site-platform', 'main']]);

  on.github.one.set(47, pr(47, { author: bot, headSha: SHA2 }));
  on.github.files.set(47, ['docs/guide.md']);
  on.github.reviews.set(47, approved(SHA2));
  on.github.checks.set(SHA2, outcomes('skipped', 'success'));
  await assert.rejects(
    merge(on.repos, 47),
    (e) => e.status === 409 && /ci=skipped/.test(e.message),
  );
  const refused = on.audit.events.at(-1);
  assert.equal(refused.event, 'review.merge-skipped');
  assert.equal(refused.data.unverified, true);
  assert.equal(refused.data.sha, SHA2);
  assert.equal(refused.data.kind, 'not-success');
  assert.match(refused.data.reason, /ci=skipped/);
  assert.equal(refused.data.required, 1);

  on.github.requiredStatusContexts = async () => {
    throw new Error('protection unavailable');
  };
  on.github.one.set(48, pr(48, { author: bot, headSha: SHA }));
  on.github.files.set(48, ['docs/guide.md']);
  on.github.reviews.set(48, approved(SHA));
  on.github.checks.set(SHA, outcomes('success', 'skipped'));
  await assert.rejects(
    merge(on.repos, 48),
    (e) => e.status === 409 && /publish=skipped/.test(e.message),
  );
  assert.equal(on.audit.events.at(-1).data.required, 0);
  assert.equal(on.github.merges.length, 1);
});

test('F1 person merge: a pull request a person opened with a runner commit is runner work; a verified web-flow merge and a missing commit reader keep today', async () => {
  const bot = 'example-agent[bot]';
  const auditLine = { audit: AUDIT, for: 'Casey' };
  const success = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'success' }],
  };
  const skipped = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [{ name: 'ci', kind: 'check', state: 'skipped' }],
  };
  const approved = (commitId) => [
    {
      id: 1,
      author: 'axle-reviewer[bot]',
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-02T00:00:00Z',
    },
  ];
  const merge = (repos, number) =>
    repos.merge({
      repo: 'site-platform',
      number,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    });
  const runnerCommit = {
    sha: 'c'.repeat(40),
    parents: 1,
    authorLogin: null,
    authorName: RUNNER_AUTHOR.name,
    authorEmail: RUNNER_AUTHOR.email,
    committerLogin: null,
    committerName: RUNNER_AUTHOR.name,
    committerEmail: RUNNER_AUTHOR.email,
    verified: false,
  };
  const webFlowMerge = {
    sha: 'd'.repeat(40),
    parents: 2,
    authorLogin: bot,
    authorName: 'GitHub',
    authorEmail: 'noreply@github.com',
    committerLogin: 'web-flow',
    committerName: 'GitHub',
    committerEmail: 'noreply@github.com',
    verified: true,
  };

  const on = build({ config: { requireIndependentVerification: true } });
  on.github.botLogin = async () => bot;
  let commits = [runnerCommit];
  on.github.pullRequestCommits = async () => commits;

  on.github.one.set(50, pr(50, { author: 'dev', headSha: SHA }));
  on.github.files.set(50, ['docs/guide.md']);
  on.github.reviews.set(50, approved(SHA));
  on.github.checks.set(SHA, skipped);
  await assert.rejects(
    merge(on.repos, 50),
    (e) => e.status === 409 && /ci=skipped/.test(e.message),
  );
  assert.equal(on.github.merges.length, 0);

  on.github.checks.set(SHA, success);
  on.github.reviews.set(50, []);
  await assert.rejects(
    merge(on.repos, 50),
    (e) => e.status === 409 && /not approved the head sha/.test(e.message),
  );
  assert.equal(on.github.merges.length, 0);

  on.github.reviews.set(50, approved(SHA));
  await assert.rejects(
    merge(on.repos, 50),
    (e) => e.status === 409 && /recorded approval of the head sha/.test(e.message),
  );
  on.repos.recordedApprovals = async () => [{ verdict: 'approve', headSha: SHA, slug: 'hub' }];
  const merged = await merge(on.repos, 50);
  assert.equal(merged.merged, true);
  assert.equal(merged.mergeClass, 'a');
  assert.equal(on.github.merges.at(-1).sha, SHA);

  commits = [webFlowMerge];
  on.github.one.set(51, pr(51, { author: 'dev', headSha: SHA }));
  on.github.files.set(51, ['docs/guide.md']);
  on.github.reviews.set(51, approved(SHA));
  on.github.checks.set(SHA, skipped);
  const webFlow = await merge(on.repos, 51);
  assert.equal(webFlow.merged, true, 'a verified web-flow merge from main is not runner work');

  on.github.pullRequestCommits = async () => {
    throw new Error('commits unavailable');
  };
  on.github.one.set(52, pr(52, { author: 'dev', headSha: SHA }));
  on.github.files.set(52, ['docs/guide.md']);
  on.github.reviews.set(52, approved(SHA));
  on.github.checks.set(SHA, skipped);
  const mergesBeforeThrow = on.github.merges.length;
  await assert.rejects(
    merge(on.repos, 52),
    (e) => e.status === 409 && /ci=skipped/.test(e.message),
  );
  assert.equal(on.github.merges.length, mergesBeforeThrow);

  const bare = build({ config: { requireIndependentVerification: true } });
  bare.github.botLogin = async () => bot;
  bare.github.one.set(53, pr(53, { author: 'dev', headSha: SHA }));
  bare.github.files.set(53, ['docs/guide.md']);
  bare.github.reviews.set(53, approved(SHA));
  bare.github.checks.set(SHA, skipped);
  const today = await merge(bare.repos, 53);
  assert.equal(today.merged, true, 'a client without pullRequestCommits keeps today');
});

test('F1 repos_pull_merge enqueues, reports a failed merge group, and reports a removal', async () => {
  const bot = 'example-agent[bot]';
  const auditLine = { audit: AUDIT, for: 'Casey' };
  const success = {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['secrets (gitleaks)'],
    outcomes: [{ name: 'secrets (gitleaks)', kind: 'check', state: 'success' }],
  };
  const approved = (commitId) => [
    {
      id: 1,
      author: 'axle-reviewer[bot]',
      state: 'APPROVED',
      commitId,
      submittedAt: '2026-12-08T00:00:00Z',
    },
  ];
  const { repos, github } = build({ config: { requireIndependentVerification: true } });
  github.botLogin = async () => bot;
  repos.recordedApprovals = async () => [
    { verdict: 'approve', headSha: SHA, slug: 'hub' },
    { verdict: 'approve', headSha: SHA2, slug: 'hub' },
  ];
  github.requiredStatusContexts = async () => ['secrets (gitleaks)'];
  github.queue = { enabled: true, inQueue: false, base: 'main', id: 'PR_node' };
  github.enqueued = [];
  github.pullRequestQueue = async () => github.queue;
  github.mergeOrEnqueue = async (repo, number, opts) => {
    if (github.queueError) throw github.queueError;
    github.enqueued.push({ repo, number, sha: opts.sha });
    return {
      queued: true,
      merged: false,
      position: 2,
      state: 'AWAITING_CHECKS',
      sha: opts.sha,
      via: 'merge-queue',
      message: 'enqueued in the merge queue at position 2',
    };
  };
  const merge = (number) =>
    repos.merge({
      repo: 'site-platform',
      number,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    });

  github.one.set(60, pr(60, { author: bot, headSha: SHA, draft: false }));
  github.files.set(60, ['docs/guide.md']);
  github.reviews.set(60, approved(SHA));
  github.checks.set(SHA, success);
  const queued = await merge(60);
  assert.equal(queued.merged, false);
  assert.equal(queued.queued, true);
  assert.equal(queued.position, 2);
  assert.equal(queued.state, 'AWAITING_CHECKS');
  assert.match(queued.message, /position 2/);
  assert.equal(github.merges.length, 0);
  assert.equal(github.enqueued.length, 1);
  assert.equal(github.enqueued[0].sha, SHA);

  github.checks.set(SHA2, { pending: 1, failed: 0, total: 1, names: ['secrets (gitleaks)'] });
  github.one.set(61, pr(61, { author: bot, headSha: SHA2, draft: false }));
  github.files.set(61, ['docs/guide.md']);
  github.reviews.set(61, approved(SHA2));
  await assert.rejects(merge(61), (e) => e.status === 409 && /pending/.test(e.message));
  assert.equal(github.enqueued.length, 1, 'F1 refuses before enqueue');

  const failed = new Error('merge group checks failed; the pull request was not merged');
  failed.queue = 'merge-group-failed';
  failed.status = 409;
  github.queueError = failed;
  github.one.set(62, pr(62, { author: bot, headSha: SHA, draft: false }));
  github.files.set(62, ['docs/guide.md']);
  github.reviews.set(62, approved(SHA));
  await assert.rejects(
    merge(62),
    (e) => e.status === 409 && /merge group checks failed/.test(e.message),
  );
  assert.equal(github.merges.length, 0, 'a failed merge group is not a direct merge');

  const removed = new Error('pull request was removed from the merge queue; it was not merged');
  removed.queue = 'removed';
  removed.status = 409;
  github.queueError = removed;
  github.one.set(63, pr(63, { author: bot, headSha: SHA, draft: false }));
  github.files.set(63, ['docs/guide.md']);
  github.reviews.set(63, approved(SHA));
  await assert.rejects(
    merge(63),
    (e) => e.status === 409 && /removed from the merge queue/.test(e.message),
  );
  assert.equal(github.merges.length, 0, 'a removal is not a direct merge');
  assert.equal(github.enqueued.length, 1);
});

test('a behind head is enqueued when the queue is on and updated when it is off', async () => {
  const { repos, github } = build();
  const auditLine = { audit: AUDIT, for: 'Casey' };
  github.queue = { enabled: true, inQueue: false, base: 'main', id: 'PR_node' };
  github.enqueued = [];
  github.pullRequestQueue = async () => github.queue;
  github.mergeOrEnqueue = async (_repo, _number, opts) => {
    github.enqueued.push(opts.sha);
    return {
      queued: true,
      merged: false,
      position: 1,
      state: 'QUEUED',
      sha: opts.sha,
      message: 'enqueued in the merge queue at position 1',
    };
  };
  github.one.set(70, pr(70, { draft: false, author: 'dev', mergeableState: 'behind' }));
  github.files.set(70, ['docs/guide.md']);
  github.reviews.set(70, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  const queued = await repos.merge({
    repo: 'site-platform',
    number: 70,
    actor: 'hub-agent:carlos',
    audit: auditLine,
    callerKind: 'hub-agent',
  });
  assert.equal(queued.queued, true);
  assert.equal(github.enqueued.length, 1);
  assert.equal(
    github.calls.some((c) => c.name === 'updatePullRequestBranch'),
    false,
    'a queue does not update a behind head first',
  );

  const off = build();
  off.github.one.set(71, pr(71, { draft: false, author: 'dev', mergeableState: 'behind' }));
  off.github.files.set(71, ['docs/guide.md']);
  off.github.reviews.set(71, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
  await assert.rejects(
    off.repos.merge({
      repo: 'site-platform',
      number: 71,
      actor: 'hub-agent:carlos',
      audit: auditLine,
      callerKind: 'hub-agent',
    }),
    (e) => e.status === 409 && /updated once from the base/.test(e.message),
  );
  assert.equal(off.github.merges.length, 0);
});

test('MCP merge guidance exposes the explicit class-b grant and keeps core human-only', () => {
  for (const tool of [
    hubReposTool('repos_pull_merge'),
    hubReposCatalog({ kind: 'human', role: 'hub-admin', binding: 'hub' }).find(
      (t) => t.name === 'repos_pull_merge',
    ),
  ]) {
    assert.match(tool.description, /hubAgent\.mergeWhenGreen/);
    assert.match(tool.description, /core.*always refused for hub agents/i);
    assert.match(tool.description, /merge queue/);
  }
});

test('assistantAccounts merge boundary: dedicated assistant accounts cannot merge class b/core or bypass review', async () => {
  const assistant = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'Assistant@Example.Test',
  };
  const realHuman = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'operator@example.test',
  };
  const accounts = ['human:assistant@example.test'];

  assert.equal(mergeCallerKind(assistant, accounts), 'assistant');
  assert.equal(mergeCallerKind(realHuman, accounts), 'human');
  assert.equal(mergeCallerKind(assistant, []), 'human');

  const green = { pending: 0, failed: 0, total: 1 };
  const base = {
    reviews: [],
    checks: green,
    author: 'dev',
    reviewerLogins: ['axle-reviewer[bot]'],
    humanLogins: ['reserved-admin'],
    callerKind: 'assistant',
    hubAdminMergeWithoutApproval: true,
    hubAgentMergeClasses: ['green', 'a', 'b'],
  };

  for (const mergeClass of ['b', 'core']) {
    assert.throws(
      () =>
        assertCanMerge({
          ...base,
          mergeClass,
          reviews: [{ author: 'reserved-admin', state: 'APPROVED' }],
        }),
      (e) =>
        e.status === 403 &&
        new RegExp(`class ${mergeClass}`).test(e.message) &&
        /assistant accounts do not merge it/.test(e.message),
      `assistant refused on ${mergeClass}`,
    );
  }

  for (const mergeClass of ['green', 'a']) {
    assert.throws(
      () => assertCanMerge({ ...base, mergeClass }),
      (e) => e.status === 403 && /needs an approving review/.test(e.message),
      `assistant cannot bypass review on ${mergeClass} via hubAdminMergeWithoutApproval`,
    );
    const ok = assertCanMerge({
      ...base,
      mergeClass,
      reviews: [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }],
    });
    assert.equal(ok.mergeClass, mergeClass);
    assert.equal(ok.approval, 'reviewer');
  }

  // End-to-end HTTP route test with assistantQueue.assistantAccounts configured.
  const { repos, github } = build({
    repos: { loadPolicy: async () => ({ ...POLICY, hubAdmin: { mergeWithoutApproval: true } }) },
  });
  const hubKey = makeKey('RS256', 'hub-1');
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
    oidc: verifier,
  });
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit: {},
        breakglass: {},
        repos,
        assistantQueue: { assistantAccounts: ['human:assistant@example.test'] },
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const post = (path, token, body) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const assistantToken = mint(hubKey, claims({ email: 'assistant@example.test' }));
  const humanToken = mint(hubKey, claims({ email: 'operator@example.test' }));
  try {
    github.one.set(91, mappedPull(91, { draft: false, author: 'dev', state: 'open' }));
    github.files.set(91, ['.github/workflows/ci.yml']);
    github.reviews.set(91, [{ author: 'reserved-admin', state: 'APPROVED' }]);
    const coreRefused = await post('/api/repos/site-platform/pulls/91/merge', assistantToken, {});
    assert.equal(coreRefused.status, 403);
    assert.match((await coreRefused.json()).error, /assistant accounts do not merge it/);
    assert.equal(github.merges.length, 0);

    github.one.set(92, mappedPull(92, { draft: false, author: 'dev', state: 'open' }));
    github.files.set(92, ['docs/guide.md']);
    github.reviews.set(92, []);
    const unreviewedRefused = await post(
      '/api/repos/site-platform/pulls/92/merge',
      assistantToken,
      {},
    );
    assert.equal(unreviewedRefused.status, 403);
    assert.equal(github.merges.length, 0);

    github.reviews.set(92, [{ author: 'axle-reviewer[bot]', state: 'APPROVED' }]);
    const reviewedOk = await post('/api/repos/site-platform/pulls/92/merge', assistantToken, {});
    assert.equal(reviewedOk.status, 200);
    assert.equal((await reviewedOk.json()).approval, 'reviewer');

    // A real human hub admin not listed in assistantAccounts keeps human merge rights.
    const humanOk = await post('/api/repos/site-platform/pulls/91/merge', humanToken, {});
    assert.equal(humanOk.status, 200);
    assert.equal((await humanOk.json()).approval, 'hub-admin');
  } finally {
    server.close();
  }
});
