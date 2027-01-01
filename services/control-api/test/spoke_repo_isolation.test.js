// GH-02 acceptance & regression tests: per-spoke repository policy matrix,
// two-synthetic-tenant isolation (tenant-a vs tenant-b), elevated spoke write
// gating, mcp-github internal service auth confinement, and hub comment/issue-state routes.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { GitHubClient } from '../src/github.js';
import {
  DEFAULT_SPOKE_READ_ALLOWLIST,
  parseSpokeRepoDefaults,
  parseSpokeRepoPolicies,
  Repos,
} from '../src/repos.js';
import { SpokeIssueFiling } from '../src/spoke-issue.js';
import { FakeAudit } from './fakes.js';

const HUB_TOKEN = 'H'.repeat(48);
const MCP_GITHUB_TOKEN = 'M'.repeat(48);
const GATEWAY_AUDIT_TOKEN = 'G'.repeat(48);
const TENANT_A_TOKEN = `axt_tenant-a_${'a'.repeat(43)}`;
const TENANT_B_TOKEN = `axt_tenant-b_${'b'.repeat(43)}`;

function makeGitHubFake() {
  const calls = [];
  const files = {
    'brightwire-ai/axle': {
      'README.md': '# Platform repo fixture\n',
    },
    'example-org/tenant-a-content': {
      'fixture.txt': 'tenant-a secret fixture content\n',
    },
    'example-org/tenant-b-content': {
      'fixture.txt': 'tenant-b secret fixture content\n',
    },
    'example-org/shared-team': {
      'fixture.txt': 'shared team repo fixture\n',
    },
    'example-org/hub-repo': {
      'README.md': '# Hub repo\n',
    },
  };
  let nextCommentId = 7100;
  const comments = new Map([
    [
      'example-org/hub-repo:7001',
      {
        id: 7001,
        issueNumber: 42,
        author: 'axle-bot[bot]',
        body: 'initial hub comment',
        url: 'https://github.com/example-org/hub-repo/issues/42#issuecomment-7001',
      },
    ],
    [
      'example-org/tenant-a-content:7010',
      {
        id: 7010,
        issueNumber: 12,
        author: 'axle-bot[bot]',
        body: 'tenant-a comment',
        url: 'https://github.com/example-org/tenant-a-content/issues/12#issuecomment-7010',
      },
    ],
  ]);

  return {
    calls,
    async installationRepositories() {
      calls.push({ name: 'installationRepositories' });
      return [
        {
          fullName: 'example-org/hub-repo',
          name: 'hub-repo',
          description: 'hub',
          defaultBranch: 'main',
          private: true,
          url: 'https://github.com/example-org/hub-repo',
          pushedAt: '2026-12-17T00:00:00Z',
        },
      ];
    },
    async listDirectory(repo, path, ref) {
      calls.push({ name: 'listDirectory', repo, path, ref });
      const repoFiles = files[repo] || {};
      return Object.keys(repoFiles).map((name) => ({
        name,
        path: name,
        type: 'file',
        size: repoFiles[name].length,
        sha: 'abc123',
      }));
    },
    async contentsEntry(repo, path, ref) {
      calls.push({ name: 'contentsEntry', repo, path, ref });
      const text = files[repo]?.[path];
      if (!text) return null;
      return {
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(text, 'utf8').toString('base64'),
        size: Buffer.byteLength(text),
        sha: 'sha-1',
        html_url: `https://github.com/${repo}/blob/${ref}/${path}`,
      };
    },
    async searchCode(repo, q, opts) {
      calls.push({ name: 'searchCode', repo, q, ...opts });
      return {
        total: 1,
        incomplete: false,
        page: 1,
        perPage: 20,
        items: [
          {
            path: 'fixture.txt',
            name: 'fixture.txt',
            sha: 'sha-1',
            url: `https://github.com/${repo}/blob/main/fixture.txt`,
            score: 1,
            textMatches: [{ fragment: files[repo]?.['fixture.txt'] || 'match' }],
          },
        ],
      };
    },
    async listIssues(repo, opts) {
      calls.push({ name: 'listIssues', repo, ...opts });
      const all = [
        {
          number: 11,
          title: `open issue in ${repo}`,
          body: 'open body',
          state: 'open',
          pullRequest: false,
          labels: ['bug'],
          author: 'alice',
          url: `https://github.com/${repo}/issues/11`,
        },
        {
          number: 12,
          title: `closed issue in ${repo}`,
          body: 'closed body',
          state: 'closed',
          pullRequest: false,
          labels: ['from:tenant-a'],
          author: 'alice',
          url: `https://github.com/${repo}/issues/12`,
        },
      ];
      if (opts?.state === 'open') return all.filter((i) => i.state === 'open');
      if (opts?.state === 'closed') return all.filter((i) => i.state === 'closed');
      return all;
    },
    async getIssue(repo, number) {
      calls.push({ name: 'getIssue', repo, number });
      if (number === 99 && repo === 'brightwire-ai/axle') {
        return {
          number: 99,
          title: 'closed platform issue from tenant-b',
          body: 'private',
          state: 'closed',
          pullRequest: false,
          labels: ['from:tenant-b'],
          author: 'bot',
          url: `https://github.com/${repo}/issues/99`,
        };
      }
      return {
        number,
        title: `issue #${number} in ${repo}`,
        body: 'issue body',
        state: 'open',
        pullRequest: false,
        labels: ['bug'],
        author: 'alice',
        url: `https://github.com/${repo}/issues/${number}`,
      };
    },
    async updateIssue(repo, number, patch) {
      calls.push({ name: 'updateIssue', repo, number, patch });
      return {
        number,
        title: `issue #${number} in ${repo}`,
        body: 'issue body',
        state: patch.state || 'open',
        pullRequest: false,
        labels: ['bug'],
        author: 'alice',
        url: `https://github.com/${repo}/issues/${number}`,
      };
    },
    async ensureIssueLabel(repo, label) {
      calls.push({ name: 'ensureIssueLabel', repo, label });
    },
    async createIssue(repo, input) {
      calls.push({ name: 'createIssue', repo, ...input });
      return {
        number: 501,
        url: `https://github.com/${repo}/issues/501`,
        state: 'open',
        labels: input.labels || [],
      };
    },
    async listPullRequests(repo, opts) {
      calls.push({ name: 'listPullRequests', repo, ...opts });
      return [
        {
          number: 10,
          title: `PR #10 in ${repo}`,
          body: 'pr body',
          state: opts?.state === 'closed' ? 'closed' : 'open',
          draft: false,
          headSha: 'a'.repeat(40),
          headRef: 'feat/test',
          baseRef: 'main',
          author: 'alice',
          url: `https://github.com/${repo}/pull/10`,
        },
      ];
    },
    async pullRequest(repo, number) {
      calls.push({ name: 'pullRequest', repo, number });
      return {
        number,
        title: `PR #${number} in ${repo}`,
        body: 'pr body',
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'a'.repeat(40),
        headRef: 'feat/test',
        baseRef: 'main',
        author: 'alice',
        url: `https://github.com/${repo}/pull/${number}`,
      };
    },
    async pullRequestDiff(repo, number) {
      calls.push({ name: 'pullRequestDiff', repo, number });
      return `diff --git a/${repo}/f b/${repo}/f\n`;
    },
    async pullRequestFiles(repo, number) {
      calls.push({ name: 'pullRequestFiles', repo, number });
      return number === 10 ? ['docs/guide.md'] : ['services/control-api/src/auth.js'];
    },
    async commitChecks(repo, sha) {
      calls.push({ name: 'commitChecks', repo, sha });
      return { pending: 0, failed: 0, total: 1, names: ['ci'] };
    },
    async listPullRequestReviews(repo, number) {
      calls.push({ name: 'listPullRequestReviews', repo, number });
      return [{ id: 1, author: 'reviewer-bot[bot]', state: 'APPROVED', body: 'lgtm' }];
    },
    async mergePullRequest(repo, number, opts) {
      calls.push({ name: 'mergePullRequest', repo, number, ...opts });
      return { merged: true, sha: 'b'.repeat(40), message: 'merged' };
    },
    async updatePullRequest(repo, number, patch) {
      calls.push({ name: 'updatePullRequest', repo, number, patch });
      return {
        number,
        state: patch.state || 'closed',
        merged: false,
        headSha: 'a'.repeat(40),
        headRef: 'feat/test',
        baseRef: 'main',
      };
    },
    async convertPullRequestToDraft(repo, number) {
      calls.push({ name: 'convertPullRequestToDraft', repo, number });
      return { draft: true };
    },
    async markPullRequestReady(repo, number) {
      calls.push({ name: 'markPullRequestReady', repo, number });
      return { draft: false };
    },
    async createPullRequestReview(repo, number, input) {
      calls.push({ name: 'createPullRequestReview', repo, number, ...input });
      return {
        id: 8801,
        state: input.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED',
        url: `https://github.com/${repo}/pull/${number}#pullrequestreview-8801`,
      };
    },
    async listIssueComments(repo, number) {
      calls.push({ name: 'listIssueComments', repo, number });
      return [
        {
          id: 7010,
          author: 'axle-bot[bot]',
          body: `comment in ${repo}`,
          url: `https://github.com/${repo}/issues/${number}#issuecomment-7010`,
        },
      ];
    },
    async listReviewComments(repo, number) {
      calls.push({ name: 'listReviewComments', repo, number });
      return [];
    },
    async getIssueComment(repo, id) {
      calls.push({ name: 'getIssueComment', repo, id });
      const found = comments.get(`${repo}:${id}`);
      if (!found) {
        const err = new Error('not found');
        err.status = 404;
        throw err;
      }
      return { ...found };
    },
    async getReviewComment(repo, id) {
      calls.push({ name: 'getReviewComment', repo, id });
      const err = new Error('not found');
      err.status = 404;
      throw err;
    },
    async createIssueComment(repo, number, body) {
      calls.push({ name: 'createIssueComment', repo, number, body });
      nextCommentId += 1;
      const row = {
        id: nextCommentId,
        issueNumber: number,
        author: 'axle-bot[bot]',
        body,
        url: `https://github.com/${repo}/issues/${number}#issuecomment-${nextCommentId}`,
      };
      comments.set(`${repo}:${nextCommentId}`, row);
      return { id: row.id, url: row.url };
    },
    async updateIssueComment(repo, id, body) {
      calls.push({ name: 'updateIssueComment', repo, id, body });
      const existing = comments.get(`${repo}:${id}`);
      if (existing) existing.body = body;
      return { id, url: existing?.url || `https://github.com/${repo}/issues/comments/${id}` };
    },
    async deleteIssueComment(repo, id) {
      calls.push({ name: 'deleteIssueComment', repo, id });
      comments.delete(`${repo}:${id}`);
    },
    async getRepoLabel(repo, name) {
      calls.push({ name: 'getRepoLabel', repo, label: name });
      const known = ['bug', 'docs', 'from:tenant-a', 'affects:tenant-b'];
      const hit = known.find((l) => l.toLowerCase() === String(name).toLowerCase());
      return hit ? { name: hit } : null;
    },
    async addIssueLabels(repo, number, labels) {
      calls.push({ name: 'addIssueLabels', repo, number, labels });
      return labels;
    },
    async removeIssueLabel(repo, number, label) {
      calls.push({ name: 'removeIssueLabel', repo, number, label });
    },
    async botLogin() {
      return 'axle-bot[bot]';
    },
  };
}

test('GH-02 config: default allowlist excludes fleet repo; SPOKE_REPO_DEFAULTS, SPOKE_REPO_POLICIES, and MCP_GITHUB_TOKEN fail closed', () => {
  assert.deepEqual(DEFAULT_SPOKE_READ_ALLOWLIST, ['brightwire-ai/axle']);

  const base = {
    HUB_TOKEN,
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
  };

  const defaults = loadConfig(base);
  assert.deepEqual(defaults.repos.spokeIssue.readAllowlist, ['brightwire-ai/axle']);
  assert.equal(defaults.repos.spokeIssue.readAllowlistExplicit, false);
  assert.equal(defaults.repos.spokeDefaults.platformRepo, 'brightwire-ai/axle');
  assert.equal(defaults.repos.spokeDefaults.includeOwnContentRepos, true);
  assert.deepEqual(defaults.repos.spokeDefaults.ownContentAccess, ['read', 'comment', 'labels']);
  assert.deepEqual(defaults.repos.spokePolicies, {});
  assert.equal(defaults.mcpGithubToken, '');

  // Valid SPOKE_REPO_DEFAULTS + SPOKE_REPO_POLICIES + MCP_GITHUB_TOKEN_FILE
  const dir = mkdtempSync(join(tmpdir(), 'axle-gh02-'));
  try {
    const tokenPath = join(dir, 'mcp-github-token');
    writeFileSync(tokenPath, `${MCP_GITHUB_TOKEN}\n`, 'utf8');
    const configured = loadConfig({
      ...base,
      MCP_GITHUB_TOKEN_FILE: tokenPath,
      SPOKE_REPO_DEFAULTS: JSON.stringify({
        platformRepo: 'brightwire-ai/axle',
        platformAccess: ['read', 'file-issue'],
        includeOwnContentRepos: true,
        ownContentAccess: ['read', 'comment'],
      }),
      SPOKE_REPO_POLICIES: JSON.stringify({
        'tenant-a': {
          dailyCap: 25,
          includeOwnContentRepos: true,
          repos: {
            'example-org/shared-team': ['read', 'comment', 'labels'],
          },
        },
      }),
    });
    assert.equal(configured.mcpGithubToken, MCP_GITHUB_TOKEN);
    assert.deepEqual(configured.repos.spokeDefaults.platformAccess, ['read', 'file-issue']);
    assert.deepEqual(configured.repos.spokeDefaults.ownContentAccess, ['read', 'comment']);
    assert.equal(configured.repos.spokePolicies['tenant-a'].dailyCap, 25);
    assert.deepEqual(configured.repos.spokePolicies['tenant-a'].repos['example-org/shared-team'], [
      'read',
      'comment',
      'labels',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Fail-closed MCP_GITHUB_TOKEN validations
  assert.throws(() => loadConfig({ ...base, MCP_GITHUB_TOKEN: 'short' }), ConfigError);
  assert.throws(() => loadConfig({ ...base, MCP_GITHUB_TOKEN: HUB_TOKEN }), ConfigError);
  assert.throws(
    () =>
      loadConfig({
        ...base,
        GATEWAY_AUDIT_TOKEN,
        MCP_GITHUB_TOKEN: GATEWAY_AUDIT_TOKEN,
      }),
    ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...base, MCP_GITHUB_TOKEN: `axh_main_${'z'.repeat(40)}` }),
    ConfigError,
  );

  // Fail-closed SPOKE_REPO_DEFAULTS validations
  assert.throws(() => loadConfig({ ...base, SPOKE_REPO_DEFAULTS: '{not-json' }), ConfigError);
  assert.throws(
    () => loadConfig({ ...base, SPOKE_REPO_DEFAULTS: JSON.stringify({ unknownKey: true }) }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_DEFAULTS: JSON.stringify({ platformAccess: ['read', 'not-an-op'] }),
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_DEFAULTS: JSON.stringify({ platformRepo: 'brightwire-ai/*' }),
      }),
    ConfigError,
  );
  assert.throws(() => parseSpokeRepoDefaults({ includeOwnContentRepos: 'yes' }), /boolean/);

  // Fail-closed SPOKE_REPO_POLICIES validations
  assert.throws(() => loadConfig({ ...base, SPOKE_REPO_POLICIES: '[]' }), ConfigError);
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_POLICIES: JSON.stringify({ 'Bad Slug': { repos: {} } }),
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_POLICIES: JSON.stringify({
          'tenant-a': { repos: { 'example-org/*': ['read'] } },
        }),
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_POLICIES: JSON.stringify({
          'tenant-a': { repos: { 'example-org/repo': ['push'] } },
        }),
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_POLICIES: JSON.stringify({ 'tenant-a': { dailyCap: 0 } }),
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      parseSpokeRepoPolicies({
        'tenant-a': { repos: { 'Example-Org/Repo': ['read'], 'example-org/repo': ['comment'] } },
      }),
    /duplicates/,
  );
  // Dead 'pull-merge' op is never permitted for spokes.
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_DEFAULTS: JSON.stringify({ platformAccess: ['read', 'pull-merge'] }),
      }),
    ConfigError,
  );
  assert.throws(
    () =>
      loadConfig({
        ...base,
        SPOKE_REPO_POLICIES: JSON.stringify({
          'tenant-a': { repos: { 'example-org/shared': ['read', 'pull-merge'] } },
        }),
      }),
    ConfigError,
  );
  // Traversal segments (.. and .) fail closed in defaults and policies.
  for (const bad of ['../secret', 'example-org/..', './repo', 'example-org/.', 'a..b/repo']) {
    assert.throws(() => parseSpokeRepoDefaults({ platformRepo: bad }), /owner\/name/);
    assert.throws(
      () => parseSpokeRepoPolicies({ 'tenant-a': { repos: { [bad]: ['read'] } } }),
      /owner\/name/,
    );
  }
});

test('GH-02 two-synthetic-tenant acceptance: per-spoke isolation, own content repo reads, cross-tenant 403, and elevated write gating', async () => {
  const github = makeGitHubFake();
  const audit = new FakeAudit();
  const supportStore = new Map([
    ['tenant-a', []],
    ['tenant-b', []],
  ]);
  const requests = {
    async supportRows(slug) {
      return supportStore.get(slug) || [];
    },
    async create(slug, input) {
      const row = {
        id: `req-${(supportStore.get(slug) || []).length + 1}`,
        slug,
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        status: 'open',
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      supportStore.get(slug).push(row);
      return { ...row };
    },
  };
  const tenants = {
    async mustExist(slug) {
      if (slug !== 'tenant-a' && slug !== 'tenant-b') {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return { slug };
    },
  };

  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['example-org/hub-repo'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      tenantContentRepos: {
        'tenant-a': ['example-org/tenant-a-content'],
        'tenant-b': ['example-org/tenant-b-content'],
      },
      spokePolicies: {
        'tenant-a': {
          repos: {
            'example-org/shared-team': [
              'read',
              'file-issue',
              'comment',
              'labels',
              'pull-draft-ready',
              'pull-review',
              'close-issue',
              'close-pull',
            ],
            // Even an explicit misconfiguration naming another spoke's content repo must stay hard-denied.
            'example-org/tenant-b-content': ['read', 'comment'],
          },
        },
      },
    },
  });

  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests,
    tenants,
    config: { enabled: true, repo: 'axle', dailyCap: 20 },
  });

  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpGithubToken: MCP_GITHUB_TOKEN,
    lookupTenantToken: async (hash) => {
      if (hash === sha256Hex(TENANT_A_TOKEN)) return { id: 'ta', slug: 'tenant-a', kind: 'tenant' };
      if (hash === sha256Hex(TENANT_B_TOKEN)) return { id: 'tb', slug: 'tenant-b', kind: 'tenant' };
      return null;
    },
  });

  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        spokeIssue,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const hdrA = { authorization: `Bearer ${TENANT_A_TOKEN}`, 'content-type': 'application/json' };
  const hdrB = { authorization: `Bearer ${TENANT_B_TOKEN}`, 'content-type': 'application/json' };

  try {
    // 1. Each spoke lists ONLY its own authorized repos (no cross-tenant content repo, no fleet repo).
    const listA = await fetch(`${base}/api/tenants/tenant-a/hub-repo/repos`, { headers: hdrA });
    assert.equal(listA.status, 200);
    const bodyA = await listA.json();
    assert.deepEqual(
      bodyA.repos.map((r) => r.repo),
      ['brightwire-ai/axle', 'example-org/shared-team', 'example-org/tenant-a-content'],
    );
    assert.equal(
      bodyA.repos.some((r) => r.repo.includes('tenant-b') || r.repo.includes('fleet-repo')),
      false,
    );

    const listB = await fetch(`${base}/api/tenants/tenant-b/hub-repo/repos`, { headers: hdrB });
    assert.equal(listB.status, 200);
    const bodyB = await listB.json();
    assert.deepEqual(
      bodyB.repos.map((r) => r.repo),
      ['brightwire-ai/axle', 'example-org/tenant-b-content'],
    );

    // 2. Each spoke reads its own test fixture file, tree, code search, issues (with state), and pulls.
    const fileA = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/file?repo=${encodeURIComponent('example-org/tenant-a-content')}&path=fixture.txt`,
      { headers: hdrA },
    );
    assert.equal(fileA.status, 200);
    assert.match((await fileA.json()).text, /tenant-a secret fixture content/);

    const fileB = await fetch(
      `${base}/api/tenants/tenant-b/hub-repo/file?repo=${encodeURIComponent('example-org/tenant-b-content')}&path=fixture.txt`,
      { headers: hdrB },
    );
    assert.equal(fileB.status, 200);
    assert.match((await fileB.json()).text, /tenant-b secret fixture content/);

    const treeA = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/tree?repo=${encodeURIComponent('example-org/tenant-a-content')}`,
      { headers: hdrA },
    );
    assert.equal(treeA.status, 200);
    assert.equal((await treeA.json()).repo, 'example-org/tenant-a-content');

    const searchA = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/search?repo=${encodeURIComponent('example-org/tenant-a-content')}&q=fixture`,
      { headers: hdrA },
    );
    assert.equal(searchA.status, 200);
    assert.equal((await searchA.json()).repo, 'example-org/tenant-a-content');

    const closedContentIssues = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/issues?repo=${encodeURIComponent('example-org/tenant-a-content')}&state=closed`,
      { headers: hdrA },
    );
    assert.equal(closedContentIssues.status, 200);
    const closedBody = await closedContentIssues.json();
    assert.equal(closedBody.state, 'closed');
    assert.deepEqual(
      closedBody.issues.map((i) => i.number),
      [12],
    );

    // Platform repo stays open-only on issues list.
    const closedPlatformIssues = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/issues?repo=${encodeURIComponent('brightwire-ai/axle')}&state=closed`,
      { headers: hdrA },
    );
    assert.equal(closedPlatformIssues.status, 403);

    // Pulls list on own content repo works.
    const pullsA = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/pulls?repo=${encodeURIComponent('example-org/tenant-a-content')}&state=open`,
      { headers: hdrA },
    );
    assert.equal(pullsA.status, 200);
    assert.equal((await pullsA.json()).pulls[0].number, 10);

    // 3. Cross-tenant & ungranted reads AND writes are 403 with ZERO GitHub calls.
    const callsBeforeDenied = github.calls.length;
    const forbiddenReads = [
      ['tenant-a', hdrA, 'example-org/tenant-b-content'],
      ['tenant-a', hdrA, 'your-org/fleet-repo'],
      ['tenant-a', hdrA, 'example-org/ungranted'],
      ['tenant-b', hdrB, 'example-org/tenant-a-content'],
      ['tenant-b', hdrB, 'example-org/shared-team'],
      ['tenant-b', hdrB, 'your-org/fleet-repo'],
    ];
    for (const [slug, headers, repo] of forbiddenReads) {
      const q = encodeURIComponent(repo);
      for (const path of [
        `tree?repo=${q}`,
        `file?repo=${q}&path=fixture.txt`,
        `search?repo=${q}&q=fixture`,
        `issues?repo=${q}`,
        `issues/11?repo=${q}`,
        `issues/11/comments?repo=${q}`,
        `comments/7010?repo=${q}`,
        `pulls?repo=${q}`,
        `pulls/10?repo=${q}`,
        `pulls/10/diff?repo=${q}`,
      ]) {
        const res = await fetch(`${base}/api/tenants/${slug}/hub-repo/${path}`, { headers });
        assert.equal(res.status, 403, `expected 403 for ${slug} GET ${path}`);
      }
      const commentWrite = await fetch(`${base}/api/tenants/${slug}/hub-repo/issues/11/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ repo, body: 'cross-tenant write attempt' }),
      });
      assert.equal(commentWrite.status, 403, `expected 403 for ${slug} comment on ${repo}`);
      const labelWrite = await fetch(`${base}/api/tenants/${slug}/hub-repo/issues/11/labels`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ repo, add: ['bug'] }),
      });
      assert.equal(labelWrite.status, 403, `expected 403 for ${slug} label on ${repo}`);
    }
    assert.equal(
      github.calls.length,
      callsBeforeDenied,
      'refused cross-tenant / ungranted requests must never call GitHub or fall back to platform repo',
    );

    // 4. Optional body.repo on POST /hub-issue checks file-issue permission.
    const fileOnShared = await fetch(`${base}/api/tenants/tenant-a/hub-issue`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        repo: 'example-org/shared-team',
        title: 'team issue',
        body: 'details',
      }),
    });
    assert.equal(fileOnShared.status, 201);
    assert.equal((await fileOnShared.json()).repo, 'example-org/shared-team');

    // Content repo defaults to [read, comment, labels] (no file-issue) -> 403.
    const fileOnContent = await fetch(`${base}/api/tenants/tenant-a/hub-issue`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        repo: 'example-org/tenant-a-content',
        title: 'not allowed',
        body: 'details',
      }),
    });
    assert.equal(fileOnContent.status, 403);

    // 5. Elevated spoke writes are default-denied on content/platform repos and succeed where explicitly granted.
    for (const [path, body] of [
      ['pulls/10/draft', { repo: 'example-org/tenant-a-content' }],
      ['pulls/10/ready', { repo: 'example-org/tenant-a-content' }],
      ['pulls/10/reviews', { repo: 'example-org/tenant-a-content', event: 'COMMENT', body: 'hi' }],
      ['issues/11/state', { repo: 'example-org/tenant-a-content', state: 'closed' }],
      ['pulls/10/state', { repo: 'example-org/tenant-a-content', state: 'closed' }],
    ]) {
      const denied = await fetch(`${base}/api/tenants/tenant-a/hub-repo/${path}`, {
        method: 'POST',
        headers: hdrA,
        body: JSON.stringify(body),
      });
      assert.equal(denied.status, 403, `expected default-deny 403 on ${path}`);
    }

    // Where explicitly granted (tenant-a on example-org/shared-team), elevated writes succeed.
    const draftOk = await fetch(`${base}/api/tenants/tenant-a/hub-repo/pulls/10/draft`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ repo: 'example-org/shared-team' }),
    });
    assert.equal(draftOk.status, 200);
    assert.equal((await draftOk.json()).draft, true);

    const readyOk = await fetch(`${base}/api/tenants/tenant-a/hub-repo/pulls/10/ready`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ repo: 'example-org/shared-team' }),
    });
    assert.equal(readyOk.status, 200);
    assert.equal((await readyOk.json()).draft, false);

    const reviewOk = await fetch(`${base}/api/tenants/tenant-a/hub-repo/pulls/10/reviews`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({
        repo: 'example-org/shared-team',
        event: 'COMMENT',
        body: 'looks good',
      }),
    });
    assert.equal(reviewOk.status, 201);
    assert.equal((await reviewOk.json()).countsAsReviewerApproval, false);

    const closeIssueOk = await fetch(`${base}/api/tenants/tenant-a/hub-repo/issues/11/state`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ repo: 'example-org/shared-team', state: 'closed' }),
    });
    assert.equal(closeIssueOk.status, 200);
    assert.equal((await closeIssueOk.json()).state, 'closed');

    const closePullOk = await fetch(`${base}/api/tenants/tenant-a/hub-repo/pulls/10/state`, {
      method: 'POST',
      headers: hdrA,
      body: JSON.stringify({ repo: 'example-org/shared-team', state: 'closed' }),
    });
    assert.equal(closePullOk.status, 200);
    assert.equal((await closePullOk.json()).state, 'closed');

    // Closed platform issue visibility stays enforced.
    const otherClosedPlatform = await fetch(
      `${base}/api/tenants/tenant-a/hub-repo/issues/99?repo=${encodeURIComponent('brightwire-ai/axle')}`,
      { headers: hdrA },
    );
    assert.equal(otherClosedPlatform.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GH-02 spokeDefaults narrowing and policy revocation work fail-closed', () => {
  const github = makeGitHubFake();
  const repos = new Repos({
    github,
    audit: new FakeAudit(),
    config: {
      issueAllowlist: ['brightwire-ai/axle'],
      spokeDefaults: {
        platformRepo: 'brightwire-ai/axle',
        platformAccess: ['read', 'file-issue'],
        includeOwnContentRepos: true,
        ownContentAccess: ['read'],
      },
      tenantContentRepos: {
        'tenant-a': ['example-org/tenant-a-content'],
      },
      spokePolicies: {
        'tenant-locked': {
          includeOwnContentRepos: false,
          repos: {
            'brightwire-ai/axle': [],
          },
        },
      },
    },
  });

  // tenant-a has read + file-issue on platform repo, NOT comment.
  assert.equal(
    repos.resolveSpokeRepo('tenant-a', 'brightwire-ai/axle', { op: 'read' }),
    'brightwire-ai/axle',
  );
  assert.throws(
    () => repos.resolveSpokeRepo('tenant-a', 'brightwire-ai/axle', { op: 'comment' }),
    (e) => e.status === 403 && /not permitted to comment/.test(e.message),
  );
  // tenant-a has read-only on own content repo because ownContentAccess=['read'].
  assert.equal(
    repos.resolveSpokeRepo('tenant-a', 'example-org/tenant-a-content', { op: 'read' }),
    'example-org/tenant-a-content',
  );
  assert.throws(
    () => repos.resolveSpokeRepo('tenant-a', 'example-org/tenant-a-content', { op: 'comment' }),
    (e) => e.status === 403,
  );
  // tenant-locked revoked platform repo completely.
  assert.deepEqual(repos.listSpokeRepos('tenant-locked').repos, []);
  assert.throws(
    () => repos.resolveSpokeRepo('tenant-locked', '', { op: 'read' }),
    (e) => e.status === 403,
  );
});

test('GH-02 mcp-github internal service auth: confinement, tenant binding, hub routes, and encoded :repo param', async () => {
  const github = makeGitHubFake();
  const audit = new FakeAudit();
  const tenants = {
    async mustExist(slug) {
      return { slug };
    },
    async list() {
      return [];
    },
  };
  const repos = new Repos({
    github,
    audit,
    loadPolicy: async () => ({
      defaults: { unlisted: 'b' },
      repos: {
        'example-org/hub-repo': {
          a: ['docs/**'],
          b: ['services/**'],
        },
      },
    }),
    config: {
      org: 'example-org',
      allowlist: ['example-org/hub-repo'],
      issueAllowlist: ['example-org/hub-repo', 'brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      mergeReviewerLogins: ['reviewer-bot[bot]'],
      mergeHumanLogins: ['human-approver'],
      tenantContentRepos: {
        'tenant-a': ['example-org/tenant-a-content'],
        'tenant-b': ['example-org/tenant-b-content'],
      },
      workflowAllowlist: [{ repo: 'example-org/hub-repo', workflow: 'install.yml', ref: 'main' }],
    },
  });
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [], create: async () => ({ id: 'r1', status: 'open' }) },
    tenants,
    config: { enabled: true, repo: 'axle', dailyCap: 10 },
  });
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpGithubToken: MCP_GITHUB_TOKEN,
    lookupTenantToken: async () => null,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests: {},
        tokens: { list: async () => [] },
        audit,
        breakglass: {},
        repos,
        spokeIssue,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcpHdr = (tenant, persona = '') => ({
    authorization: `Bearer ${MCP_GITHUB_TOKEN}`,
    'content-type': 'application/json',
    ...(tenant ? { 'x-axle-tenant': tenant } : {}),
    ...(persona ? { 'x-axle-persona': persona } : {}),
  });

  try {
    // Missing X-Axle-Tenant -> 403
    const missingTenant = await fetch(`${base}/api/tenants/tenant-a/hub-repo/repos`, {
      headers: mcpHdr(''),
    });
    assert.equal(missingTenant.status, 403);

    // Invalid X-Axle-Persona -> 400
    const badPersona = await fetch(`${base}/api/tenants/tenant-a/hub-repo/repos`, {
      headers: mcpHdr('tenant-a', '../evil'),
    });
    assert.equal(badPersona.status, 400);

    // Spoke mcp-github succeeds on own tenant routes and populates persona in audit + comment footer
    const ownRepos = await fetch(`${base}/api/tenants/tenant-a/hub-repo/repos`, {
      headers: mcpHdr('tenant-a', 'eng'),
    });
    assert.equal(ownRepos.status, 200);
    assert.deepEqual(
      (await ownRepos.json()).repos.map((r) => r.repo),
      ['brightwire-ai/axle', 'example-org/tenant-a-content'],
    );

    const spokeComment = await fetch(`${base}/api/tenants/tenant-a/hub-repo/issues/11/comments`, {
      method: 'POST',
      headers: mcpHdr('tenant-a', 'eng'),
      body: JSON.stringify({ repo: 'example-org/tenant-a-content', body: 'hello from mcp-github' }),
    });
    assert.equal(spokeComment.status, 201);
    const commentCall = github.calls.find((c) => c.name === 'createIssueComment');
    assert.match(commentCall.body, /— spoke tenant-a \(persona eng\), via Axle MCP/);
    const auditRow = audit.events.find((e) => e.data?.op === 'spoke-comment');
    assert.equal(auditRow.actor, 'mcp-github:tenant-a/eng');

    // Spoke mcp-github tenant mismatch -> 403
    const mismatch = await fetch(`${base}/api/tenants/tenant-b/hub-repo/repos`, {
      headers: mcpHdr('tenant-a', 'eng'),
    });
    assert.equal(mismatch.status, 403);

    // Spoke mcp-github cannot access hub /api/repos/* -> 403
    const spokeOnHubRepos = await fetch(`${base}/api/repos`, {
      headers: mcpHdr('tenant-a', 'eng'),
    });
    assert.equal(spokeOnHubRepos.status, 403);

    // Spoke & hub mcp-github confined away from non-repo routes -> 403
    for (const [path, tenant] of [
      ['/api/tenants', 'hub'],
      ['/api/tokens', 'hub'],
      ['/api/tenants/tenant-a/directives', 'tenant-a'],
      ['/api/tenants/tenant-a/secrets', 'tenant-a'],
    ]) {
      const res = await fetch(`${base}${path}`, { headers: mcpHdr(tenant, 'ops') });
      assert.equal(res.status, 403, `mcp-github must be refused on ${path}`);
    }

    // Hub mcp-github uses URL-encoded owner%2Fname on /api/repos/:repo/*
    const encodedRepo = encodeURIComponent('example-org/hub-repo');
    const hubList = await fetch(`${base}/api/repos`, { headers: mcpHdr('hub', 'ops') });
    assert.equal(hubList.status, 200);
    assert.equal((await hubList.json()).repos[0].repo, 'example-org/hub-repo');

    // Unencoded slash fails to match single-segment :repo (404)
    const unencoded = await fetch(`${base}/api/repos/example-org/hub-repo/issues`, {
      headers: mcpHdr('hub', 'ops'),
    });
    assert.equal(unencoded.status, 404);

    // Hub encoded :repo reads & writes: issues, close issue, comments GET/PATCH/DELETE, merge
    const hubIssues = await fetch(`${base}/api/repos/${encodedRepo}/issues`, {
      headers: mcpHdr('hub', 'ops'),
    });
    assert.equal(hubIssues.status, 200);

    const hubFileIssue = await fetch(`${base}/api/repos/${encodedRepo}/issues`, {
      method: 'POST',
      headers: mcpHdr('hub', 'ops'),
      body: JSON.stringify({ title: 'Hub issue', body: 'Opened by hub mcp-github' }),
    });
    assert.equal(hubFileIssue.status, 201);

    const hubCloseIssue = await fetch(`${base}/api/repos/${encodedRepo}/issues/42`, {
      method: 'POST',
      headers: mcpHdr('hub', 'ops'),
      body: JSON.stringify({ state: 'closed' }),
    });
    assert.equal(hubCloseIssue.status, 200);
    assert.equal((await hubCloseIssue.json()).state, 'closed');

    const hubGetComment = await fetch(`${base}/api/repos/${encodedRepo}/comments/7001`, {
      headers: mcpHdr('hub', 'ops'),
    });
    assert.equal(hubGetComment.status, 200);
    assert.equal((await hubGetComment.json()).body, 'initial hub comment');

    const hubCreateComment = await fetch(`${base}/api/repos/${encodedRepo}/issues/42/comments`, {
      method: 'POST',
      headers: mcpHdr('hub', 'ops'),
      body: JSON.stringify({ body: 'hub comment to edit' }),
    });
    assert.equal(hubCreateComment.status, 201);
    const hubCommentId = (await hubCreateComment.json()).id;

    const hubPatchComment = await fetch(
      `${base}/api/repos/${encodedRepo}/comments/${hubCommentId}`,
      {
        method: 'PATCH',
        headers: mcpHdr('hub', 'ops'),
        body: JSON.stringify({ body: 'updated hub comment' }),
      },
    );
    assert.equal(hubPatchComment.status, 200);
    assert.equal((await hubPatchComment.json()).id, hubCommentId);

    const hubDeleteComment = await fetch(
      `${base}/api/repos/${encodedRepo}/comments/${hubCommentId}`,
      {
        method: 'DELETE',
        headers: mcpHdr('hub', 'ops'),
      },
    );
    assert.equal(hubDeleteComment.status, 200);
    assert.equal((await hubDeleteComment.json()).deleted, true);

    // Hub merge respects assertCanMerge with hub-agent callerKind: green PR #10 merges, class b PR #20 stays refused!
    const mergeGreen = await fetch(`${base}/api/repos/${encodedRepo}/pulls/10/merge`, {
      method: 'POST',
      headers: mcpHdr('hub', 'ops'),
      body: JSON.stringify({ sha: 'a'.repeat(40) }),
    });
    assert.equal(mergeGreen.status, 200);
    assert.equal((await mergeGreen.json()).merged, true);

    const mergeClassB = await fetch(`${base}/api/repos/${encodedRepo}/pulls/20/merge`, {
      method: 'POST',
      headers: mcpHdr('hub', 'ops'),
      body: JSON.stringify({ sha: 'a'.repeat(40) }),
    });
    assert.equal(mergeClassB.status, 403);

    // Workflow dispatch stays hub-admin only (not mcp-github).
    const dispatch = await fetch(
      `${base}/api/repos/${encodedRepo}/workflows/install.yml/dispatch`,
      {
        method: 'POST',
        headers: mcpHdr('hub', 'ops'),
        body: JSON.stringify({}),
      },
    );
    assert.equal(dispatch.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('GH-02 GitHubClient.updateIssue sends PATCH /repos/:repo/issues/:number', async () => {
  const seen = [];
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
  });
  client.api = async (method, path, body) => {
    seen.push({ method, path, body });
    return {
      number: 42,
      title: 'Test',
      body: 'Body',
      state: body.state,
      labels: [{ name: 'bug' }],
      user: { login: 'alice' },
      html_url: 'https://github.com/example-org/repo/issues/42',
    };
  };
  const out = await client.updateIssue('example-org/repo', 42, { state: 'closed' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, 'PATCH');
  assert.equal(seen[0].path, '/repos/example-org/repo/issues/42');
  assert.deepEqual(seen[0].body, { state: 'closed' });
  assert.equal(out.state, 'closed');
  assert.equal(out.number, 42);
});

test('GH-02 security regression: platform-edge spoke-reads cannot spoof ?owner=<slug> to read hub spoke content repos or policies, and resolveSpokeRepo rejects traversal', async () => {
  const github = makeGitHubFake();
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['example-org/hub-repo'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      tenantContentRepos: {
        'tenant-b': ['example-org/tenant-b-content'],
      },
      spokePolicies: {
        'tenant-b': {
          repos: {
            'example-org/shared-team': ['read', 'comment'],
          },
        },
      },
    },
  });

  // Runtime resolveSpokeRepo must reject .. and . traversal segments with 400.
  for (const bad of ['../secret', 'example-org/..', './repo', 'example-org/.', '..', '.']) {
    assert.throws(
      () => repos.resolveSpokeRepo('tenant-b', bad, { op: 'read' }),
      (e) => e.status === 400,
      `expected 400 for traversal repo ${bad}`,
    );
  }

  const edgePrincipal = {
    kind: 'platform-edge',
    appId: '4242',
    caller: 'remote-edge',
    slug: null,
    role: '',
    persona: '',
    scopes: [],
  };
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    lookupTenantToken: async () => null,
    verifyPlatformEdge: async () => edgePrincipal,
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: {},
        directives: {},
        telemetry: {},
        requests: null,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        hubSlug: 'hub',
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer a.b.c' };
  try {
    const callsBefore = github.calls.length;
    for (const targetRepo of ['example-org/tenant-b-content', 'example-org/shared-team']) {
      const q = `repo=${encodeURIComponent(targetRepo)}&owner=tenant-b`;
      for (const path of [
        `/api/platform-repos/spoke-reads/issues?${q}`,
        `/api/platform-repos/spoke-reads/issues/11?${q}`,
        `/api/platform-repos/spoke-reads/issues/11/comments?${q}`,
        `/api/platform-repos/spoke-reads/comments/7010?${q}`,
        `/api/platform-repos/spoke-reads/pulls/10?${q}`,
        `/api/platform-repos/spoke-reads/pulls/10/diff?${q}`,
      ]) {
        const res = await fetch(`${base}${path}`, { headers });
        assert.equal(res.status, 403, `expected 403 for platform-edge ${path}`);
      }
    }
    assert.equal(
      github.calls.length,
      callsBefore,
      'refused platform-edge spoke-reads must not call GitHub',
    );

    // Direct issueComments({ spoke: true, owner: 'tenant-b', repo: 'example-org/tenant-b-content' })
    // without explicit slug must also refuse 403.
    await assert.rejects(
      () =>
        repos.issueComments({
          repo: 'example-org/tenant-b-content',
          number: 11,
          actor: 'platform-edge:remote-edge',
          owner: 'tenant-b',
          spoke: true,
        }),
      (e) => e.status === 403,
    );

    // Platform repo read through /api/platform-repos/spoke-reads/* still works cleanly.
    const platformOk = await fetch(
      `${base}/api/platform-repos/spoke-reads/issues/11?repo=${encodeURIComponent('brightwire-ai/axle')}&owner=remote-spoke`,
      { headers },
    );
    assert.equal(platformOk.status, 200);
    assert.equal((await platformOk.json()).repo, 'brightwire-ai/axle');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Phase 5B: SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT blocks tenant control_api_request with 410 while mcp-github still succeeds and non-opted-out tenants emit metadata-only deprecation logs', async () => {
  const baseCfg = {
    HUB_TOKEN,
    DB_HOST: 'db.example.test',
    DB_PASSWORD: 'pw',
  };
  const defaultCfg = loadConfig(baseCfg);
  assert.ok(defaultCfg.repos.spokeIssue.legacyControlApiOptOut instanceof Set);
  assert.equal(defaultCfg.repos.spokeIssue.legacyControlApiOptOut.size, 0);

  const optedCfg = loadConfig({
    ...baseCfg,
    SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT: ' Tenant-A , beta-spoke ',
  });
  assert.deepEqual([...optedCfg.repos.spokeIssue.legacyControlApiOptOut].sort(), [
    'beta-spoke',
    'tenant-a',
  ]);

  const github = makeGitHubFake();
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: ['example-org/hub-repo'],
      issueAllowlist: ['brightwire-ai/axle'],
      issueFrom: 'hub',
      hubSlug: 'hub',
      tenantContentRepos: {
        'tenant-a': ['example-org/tenant-a-content'],
        'tenant-b': ['example-org/tenant-b-content'],
      },
    },
  });
  const tenants = {
    async mustExist(slug) {
      return { slug };
    },
  };
  const requests = {
    async supportRows() {
      return [];
    },
    async create(_slug, input) {
      return { id: 'req-p5b-1', ...input };
    },
  };
  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests,
    tenants,
    config: {
      enabled: true,
      optOut: [],
      legacyControlApiOptOut: optedCfg.repos.spokeIssue.legacyControlApiOptOut,
      repo: 'axle',
      dailyCap: 10,
    },
  });

  const tenantTokens = new Map([
    [sha256Hex(TENANT_A_TOKEN), { slug: 'tenant-a', id: 'tok-a' }],
    [sha256Hex(TENANT_B_TOKEN), { slug: 'tenant-b', id: 'tok-b' }],
  ]);
  const authenticator = createAuthenticator({
    hubToken: HUB_TOKEN,
    mcpGithubToken: MCP_GITHUB_TOKEN,
    lookupTenantToken: async (hash) => tenantTokens.get(hash) || null,
  });

  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants,
        directives: {},
        telemetry: {},
        requests,
        tokens: {},
        audit,
        breakglass: {},
        repos,
        spokeIssue,
        spokeLegacyGithubOptOut: optedCfg.repos.spokeIssue.legacyControlApiOptOut,
        hubSlug: 'hub',
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const captured = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    captured.push(String(chunk));
    return origWrite(chunk, ...rest);
  };

  try {
    const callsBeforeBlocked = github.calls.length;
    // Opted-out tenant-a calling legacy routes via tenant token gets 410 without hitting GitHub.
    for (const [method, path, body] of [
      ['GET', '/api/tenants/tenant-a/hub-repo/file?path=README.md', null],
      ['GET', '/api/tenants/tenant-a/hub-issue', null],
      ['POST', '/api/tenants/tenant-a/hub-issue', { title: 'Legacy issue', body: 'Blocked body' }],
      [
        'POST',
        '/api/tenants/tenant-a/hub-repo/issues/11/comments',
        { body: 'Blocked comment body' },
      ],
    ]) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${TENANT_A_TOKEN}`,
          'x-axle-persona': 'main',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(res.status, 410, `expected 410 for opted-out tenant-a ${method} ${path}`);
      const json = await res.json();
      assert.match(json.error, /use mcp-github/);
    }
    assert.equal(
      github.calls.length,
      callsBeforeBlocked,
      'opted-out tenant-a calls must not touch GitHub',
    );

    // Cross-tenant call from tenant-a to tenant-b stays 403 (scope check runs before opt-out).
    const crossTenant = await fetch(`${base}/api/tenants/tenant-b/hub-repo/file?path=README.md`, {
      headers: { authorization: `Bearer ${TENANT_A_TOKEN}` },
    });
    assert.equal(crossTenant.status, 403);

    // CRITICAL INVARIANT: principal.kind === 'mcp-github' for tenant-a STILL returns 200/201!
    const mcpHeaders = {
      authorization: `Bearer ${MCP_GITHUB_TOKEN}`,
      'x-axle-tenant': 'tenant-a',
      'x-axle-persona': 'engineering',
      'content-type': 'application/json',
    };
    const mcpFile = await fetch(`${base}/api/tenants/tenant-a/hub-repo/file?path=README.md`, {
      headers: mcpHeaders,
    });
    assert.equal(mcpFile.status, 200);
    assert.equal((await mcpFile.json()).path, 'README.md');

    const mcpIssueStatus = await fetch(`${base}/api/tenants/tenant-a/hub-issue`, {
      headers: mcpHeaders,
    });
    assert.equal(mcpIssueStatus.status, 200);

    const mcpComment = await fetch(`${base}/api/tenants/tenant-a/hub-repo/issues/11/comments`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ body: 'Governed mcp-github comment' }),
    });
    assert.equal(mcpComment.status, 201);

    // Non-opted-out tenant-b via legacy tenant token still returns 200 and emits deprecation log.
    const tenantBRes = await fetch(
      `${base}/api/tenants/tenant-b/hub-repo/file?path=README.md&extra=hidden`,
      {
        headers: {
          authorization: `Bearer ${TENANT_B_TOKEN}`,
          'x-axle-persona': 'reviewer',
        },
      },
    );
    assert.equal(tenantBRes.status, 200);

    const deprecationLogs = captured
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry) => entry?.type === 'controlapi.deprecated_spoke_github_route');

    assert.equal(deprecationLogs.length, 1, 'only non-opted-out tenant call emits deprecation log');
    assert.equal(deprecationLogs[0].tenant, 'tenant-b');
    assert.equal(deprecationLogs[0].persona, 'reviewer');
    assert.equal(deprecationLogs[0].path, '/api/tenants/tenant-b/hub-repo/file');
    assert.equal(JSON.stringify(deprecationLogs[0]).includes('extra=hidden'), false);
    assert.equal(JSON.stringify(deprecationLogs[0]).includes(TENANT_B_TOKEN), false);
  } finally {
    process.stdout.write = origWrite;
    await new Promise((resolve) => server.close(resolve));
  }
});
