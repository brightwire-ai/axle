// Cross-repository pull request overview for the hub project sweep (pullsweep.js, Repos.pullsOverview,
// GET /api/repos/pulls-overview): buckets, stale, superseded candidates, merge class and merge path,
// suggestions, caps, and the route scope. Read-only: no write method is ever called.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, sha256Hex } from '../src/auth.js';
import {
  approvalsOf,
  mergePathOf,
  pullBucket,
  suggestFor,
  supersededCandidates,
  supersedesRefs,
  titleKey,
  validateStaleDays,
} from '../src/pullsweep.js';
import { Repos } from '../src/repos.js';
import { scopesForRole } from '../src/scopes.js';
import { FakeAudit } from './fakes.js';

const NOW = Date.parse('2026-10-28T12:00:00Z');
const ORG = 'example-org';
const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();
const sha = (c) => c.repeat(40);

const POLICY = {
  version: 1,
  defaults: { unlisted: 'b' },
  repos: {
    'example-org/axle': {
      a: ['docs/*.md'],
      b: ['services/**'],
      core: ['.github/**'],
      green: ['docs/skills/**'],
    },
  },
};

function pr(number, over = {}) {
  return {
    number,
    title: `change ${number}`,
    body: '',
    author: 'dev',
    state: 'open',
    draft: false,
    merged: false,
    mergeable: null,
    mergeableState: 'unknown',
    createdAt: daysAgo(3),
    updatedAt: daysAgo(1),
    mergedAt: null,
    url: `https://github.com/${ORG}/axle/pull/${number}`,
    headRef: `b${number}`,
    baseRef: 'main',
    headSha: sha(String(number % 10)),
    labels: [],
    ...over,
  };
}

class FakeGitHub {
  constructor() {
    this.calls = [];
    this.installed = [
      { fullName: `${ORG}/axle`, name: 'axle' },
      { fullName: `${ORG}/site-platform`, name: 'site-platform' },
      { fullName: `${ORG}/tenant-content`, name: 'tenant-content' },
    ];
    this.open = {
      [`${ORG}/axle`]: [
        pr(1, { title: 'docs: sweep skill', updatedAt: daysAgo(0) }),
        pr(2, { title: 'feat: control-api overview' }),
        pr(3, { title: 'wip', draft: true, updatedAt: daysAgo(40) }),
        pr(4, { title: 'fix: conflict' }),
        pr(5, { title: 'fix: red ci' }),
        pr(6, { title: 'feat: rate limits', createdAt: daysAgo(30), updatedAt: daysAgo(20) }),
        pr(7, { title: 'Feat: rate limits (#6)', createdAt: daysAgo(2) }),
        pr(8, {
          title: 'chore: behind',
          body: 'Supersedes #5 and replaces https://github.com/example-org/axle/pull/4',
        }),
      ],
      [`${ORG}/site-platform`]: [
        pr(11, { title: 'site', url: `https://github.com/${ORG}/site-platform/pull/11` }),
      ],
      [`${ORG}/tenant-content`]: [pr(21)],
    };
    this.detail = {
      1: { mergeable: true, mergeableState: 'clean' },
      2: { mergeable: true, mergeableState: 'clean' },
      3: { mergeable: true, mergeableState: 'draft' },
      4: { mergeable: false, mergeableState: 'dirty' },
      5: { mergeable: true, mergeableState: 'unstable' },
      6: { mergeable: true, mergeableState: 'clean' },
      7: { mergeable: true, mergeableState: 'blocked' },
      8: { mergeable: true, mergeableState: 'behind' },
      11: { mergeable: true, mergeableState: 'clean' },
    };
    this.files = {
      1: ['docs/skills/hub-admin/x.md'],
      2: ['services/control-api/src/a.js'],
      6: ['docs/a.md'],
      7: ['docs/b.md'],
      8: ['docs/skills/c.md'],
    };
    this.reviews = {
      6: [{ author: 'reviewer-app[bot]', state: 'APPROVED' }],
      7: [{ author: 'dev', state: 'APPROVED' }],
    };
  }
  async installationRepositories() {
    this.calls.push('installationRepositories');
    return this.installed;
  }
  async listPullRequests(repo, { state, perPage, page }) {
    this.calls.push(`listPullRequests ${repo} ${state} ${perPage} ${page}`);
    return page === 1 ? this.open[repo] || [] : [];
  }
  async pullRequest(repo, n) {
    this.calls.push(`pullRequest ${repo} ${n}`);
    const base = Object.values(this.open)
      .flat()
      .find((row) => row.number === n);
    return { ...base, ...(this.detail[n] || {}) };
  }
  async commitChecks(repo, headSha) {
    this.calls.push(`commitChecks ${repo}`);
    if (headSha === sha('5')) return { pending: 0, failed: 1, total: 3, names: [] };
    if (headSha === sha('7')) return { pending: 1, failed: 0, total: 3, names: [] };
    return { pending: 0, failed: 0, total: 3, names: [] };
  }
  async listPullRequestReviews(repo, n) {
    this.calls.push(`reviews ${repo} ${n}`);
    return this.reviews[n] || [];
  }
  async pullRequestFiles(repo, n) {
    this.calls.push(`files ${repo} ${n}`);
    return (this.files[n] || ['services/x.js']).map((filename) => ({ filename }));
  }
}

function build({ github = new FakeGitHub(), loadPolicy = async () => POLICY } = {}) {
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: ORG,
      allowlist: ['axle', 'site-platform'],
      hubSlug: 'hub',
      mergeReviewerLogins: ['reviewer-app[bot]'],
      mergeHumanLogins: ['casey'],
    },
    now: () => NOW,
    loadPolicy,
  });
  return { repos, audit, github };
}

test('pure helpers: stale days, title keys, explicit supersedes references, buckets, merge path, suggestions', () => {
  assert.equal(validateStaleDays(undefined), 14);
  assert.equal(validateStaleDays('30'), 30);
  assert.throws(() => validateStaleDays('0'), /1 to 365/);
  assert.equal(titleKey('[WIP]  Feat: Rate limits (#12)'), 'feat: rate limits');
  assert.deepEqual(
    [
      ...supersedesRefs(
        'Supersedes #5, replaces example-org/axle#9 and replaces https://github.com/other/repo/pull/3',
        'example-org/axle',
      ),
    ],
    [5, 9],
  );
  const hits = supersededCandidates('r', [
    { number: 1, title: 'A', createdAt: daysAgo(5) },
    { number: 2, title: 'a', createdAt: daysAgo(1) },
    { number: 3, title: 'B', body: 'supersedes #1', createdAt: daysAgo(0) },
  ]);
  assert.deepEqual(hits.get(1), { by: 3, reason: 'explicit' });
  assert.equal(hits.has(2), false);
  assert.equal(pullBucket({ draft: true }), 'draft');
  assert.equal(
    pullBucket({ mergeableState: 'dirty', checks: { failed: 0, pending: 0, total: 1 } }),
    'conflicted',
  );
  assert.equal(
    pullBucket({
      mergeable: true,
      mergeableState: 'behind',
      checks: { failed: 0, pending: 0, total: 1 },
    }),
    'behind',
  );
  assert.equal(
    pullBucket({
      mergeable: true,
      mergeableState: 'clean',
      checks: { failed: 0, pending: 0, total: 0 },
    }),
    'unknown',
  );
  assert.deepEqual(
    approvalsOf(
      [
        { author: 'me', state: 'APPROVED' },
        { author: 'casey', state: 'APPROVED' },
      ],
      'me',
      { humanLogins: ['casey'] },
    ),
    { reviewer: false, human: true },
  );
  assert.equal(mergePathOf({ bucket: 'ready', mergeClass: 'core', approvals: null }), 'hub-admin');
  assert.equal(
    mergePathOf({ bucket: 'ready', mergeClass: 'a', approvals: { reviewer: false, human: false } }),
    'needs-review',
  );
  assert.equal(
    mergePathOf({ bucket: 'failing', mergeClass: 'a', approvals: { reviewer: true } }),
    null,
  );
  assert.equal(
    suggestFor({ bucket: 'ready', stale: true, supersededBy: 9, mergePath: 'agent' }),
    'close-superseded',
  );
  assert.equal(suggestFor({ bucket: 'draft', stale: true }), 'close-stale');
  assert.equal(
    suggestFor({ bucket: 'ready', stale: true, mergePath: 'agent' }),
    'merge',
    'a ready stale PR is merged, not closed',
  );
});

test('pullsOverview classifies every open PR across the allowlisted repositories and never writes', async () => {
  const { repos, audit, github } = build();
  const out = await repos.pullsOverview({ actor: 'human:casey@example.test via mcp-axle' });
  assert.deepEqual(
    out.repos.map((row) => row.repo),
    [`${ORG}/axle`, `${ORG}/site-platform`],
    'a repo the App reaches outside the allowlist is skipped',
  );
  assert.equal(out.staleDays, 14);
  assert.equal(out.counts.open, 9);
  const by = Object.fromEntries(
    out.pulls.filter((row) => row.repo.endsWith('/axle')).map((row) => [row.number, row]),
  );
  assert.equal(by[1].bucket, 'ready');
  assert.equal(by[1].mergeClass, 'green');
  assert.equal(by[1].mergePath, 'needs-review');
  assert.equal(by[1].suggest, 'request-review');
  assert.equal(by[2].mergeClass, 'b');
  assert.equal(by[2].mergePath, 'hub-admin');
  assert.equal(by[2].suggest, 'hub-admin-decision');
  assert.equal(by[3].bucket, 'draft');
  assert.equal(by[3].stale, true);
  assert.equal(by[3].suggest, 'close-stale');
  assert.equal(by[4].bucket, 'conflicted');
  assert.equal(by[4].supersededBy, 8);
  assert.equal(by[4].suggest, 'close-superseded');
  assert.equal(by[5].bucket, 'failing');
  assert.equal(by[5].supersededReason, 'explicit');
  assert.equal(by[6].mergeClass, 'a');
  assert.equal(by[6].approvals.reviewer, true);
  assert.equal(by[6].supersededBy, 7);
  assert.equal(by[6].supersededReason, 'same-title');
  assert.equal(by[6].stale, true);
  assert.equal(by[7].bucket, 'pending');
  assert.equal(by[7].approvals.reviewer, false, 'a self-approval does not count');
  assert.equal(by[8].bucket, 'behind');
  assert.equal(by[8].suggest, 'update-branch');
  assert.equal(by[8].idleDays, 1);
  assert.equal(JSON.stringify(out).includes('Supersedes #5'), false, 'bodies are not returned');
  assert.equal(
    github.calls.some((call) => /merge|update|close|comment|label/i.test(call)),
    false,
  );
  assert.equal(
    github.calls.some((call) => call.includes('tenant-content')),
    false,
  );
  assert.deepEqual(
    audit.events.map((e) => [e.event, e.subject, e.data.op, e.data.pulls]),
    [['repo.read', '*', 'pulls-overview', 9]],
  );
});

test('pullsOverview: detail off, one repo, an unreadable policy, and caching', async () => {
  const { repos, github } = build({
    loadPolicy: async () => {
      throw new Error('no policy file');
    },
  });
  const quick = await repos.pullsOverview({
    detail: 'false',
    repo: 'axle',
    staleDays: '30',
    actor: 'hub',
  });
  assert.deepEqual(
    quick.repos.map((row) => row.repo),
    [`${ORG}/axle`],
  );
  assert.equal(quick.detail, false);
  assert.equal(quick.pulls.find((row) => row.number === 3).bucket, 'draft');
  assert.equal(quick.pulls.find((row) => row.number === 3).stale, true);
  assert.equal(
    quick.pulls.find((row) => row.number === 6).stale,
    false,
    'twenty days is under thirty',
  );
  assert.ok(
    quick.pulls
      .filter((row) => !row.draft)
      .every((row) => row.bucket === 'unknown' && row.checks === null),
  );
  assert.equal(
    github.calls.some((call) => call.startsWith('pullRequest ')),
    false,
  );
  const full = await repos.pullsOverview({ repo: 'axle', actor: 'hub' });
  assert.match(full.policyError, /no policy file/);
  assert.ok(full.pulls.every((row) => row.mergeClass === null && row.mergePath === null));
  const n = github.calls.length;
  await repos.pullsOverview({ repo: 'axle', actor: 'hub' });
  assert.equal(github.calls.length, n, 'cached');
  await assert.rejects(
    () => repos.pullsOverview({ repo: 'tenant-content', actor: 'hub' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => repos.pullsOverview({ staleDays: 'x', actor: 'hub' }),
    (err) => err.status === 400,
  );
});

test('route: GET /api/repos/pulls-overview needs repos:read; tenant tokens are refused', async () => {
  const { repos } = build();
  const HUB = 'H'.repeat(48);
  const reviewer = mintHubAgentToken('governance');
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const tenant = 'axt_canary_' + 'x'.repeat(43);
  const rows = {
    [reviewer.hash]: {
      id: 'a',
      slug: 'hub',
      kind: 'hub-agent',
      persona: 'governance',
      role: 'reviewer',
      scopes: scopesForRole('reviewer'),
    },
    [sha256Hex(tenant)]: { id: 'd', slug: 'canary', kind: 'tenant' },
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
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = (t) => ({ headers: { authorization: `Bearer ${t}` } });
  try {
    const res = await fetch(`${base}/api/repos/pulls-overview?stale_days=7`, as(reviewer.token));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.staleDays, 7);
    assert.equal(body.counts.open, 9);
    assert.equal((await fetch(`${base}/api/repos/pulls-overview`, as(tenant))).status, 403);
    assert.equal(
      (await fetch(`${base}/api/repos/pulls-overview?stale_days=900`, as(HUB))).status,
      400,
    );
  } finally {
    server.close();
  }
});
