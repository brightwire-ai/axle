// Issue #2606: governed app source, complete paginated diffs, pull lookup by (repo, prNumber, headSha),
// checks/statuses permission diagnostics, stale-head rejection, dual terminal report delivery, and
// runnerProfile gating for isolated Python + Chromium verification.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { GitHubClient } from '../src/github.js';
import { paginateRedactedDiff, Repos } from '../src/repos.js';
import { Reviews, validateDecisionInput } from '../src/reviews.js';
import {
  parseRepoPolicies,
  parseTenantPolicies,
  RUNNER_PROFILES,
  Runners,
} from '../src/runners.js';
import { SpokeIssueFiling } from '../src/spoke-issue.js';
import { FakeAudit } from './fakes.js';

const APP_REPO = 'example-org/alpha-app';
const CONTENT_REPO = 'example-org/alpha-content';
const OTHER_REPO = 'example-org/beta-content';
const SHA1 = '1'.repeat(40);
const SHA2 = '2'.repeat(40);
const SECRET_TOKEN = `ghp_${'Z'.repeat(36)}`;

function makePool({ reviewRows = [], runnerRows = [] } = {}) {
  const reviews = [...reviewRows];
  const runners = [...runnerRows];
  return {
    reviews,
    runners,
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT') && q.includes('FROM reviews WHERE id = $1')) {
        const hit = reviews.find((r) => r.id === params[0]);
        return { rows: hit ? [{ ...hit }] : [] };
      }
      if (q.startsWith('SELECT') && q.includes('FROM reviews WHERE slug = $1 AND pr_number = $2')) {
        const hits = reviews.filter(
          (r) => r.slug === params[0] && Number(r.prNumber) === Number(params[1]),
        );
        return { rows: hits.map((r) => ({ ...r })) };
      }
      if (
        q.startsWith('SELECT') &&
        q.includes('FROM reviews WHERE slug = $1 AND lower(repo) = lower($2) AND pr_number = $3')
      ) {
        const hits = reviews.filter(
          (r) =>
            r.slug === params[0] &&
            String(r.repo).toLowerCase() === String(params[1]).toLowerCase() &&
            Number(r.prNumber) === Number(params[2]),
        );
        return { rows: hits.map((r) => ({ ...r })) };
      }
      if (q.startsWith('SELECT') && q.includes('FROM reviews')) {
        let out = [...reviews];
        if (q.includes('status = $')) {
          const m = /status = \$(\d+)/.exec(q);
          if (m) out = out.filter((r) => r.status === params[Number(m[1]) - 1]);
        }
        if (q.includes('slug = $')) {
          const m = /slug = \$(\d+)/.exec(q);
          if (m) out = out.filter((r) => r.slug === params[Number(m[1]) - 1]);
        }
        if (q.includes('lower(repo) = lower($')) {
          const m = /lower\(repo\) = lower\(\$(\d+)\)/.exec(q);
          if (m)
            out = out.filter(
              (r) =>
                String(r.repo).toLowerCase() === String(params[Number(m[1]) - 1]).toLowerCase(),
            );
        }
        if (q.includes('pr_number = $')) {
          const m = /pr_number = \$(\d+)/.exec(q);
          if (m) out = out.filter((r) => Number(r.prNumber) === Number(params[Number(m[1]) - 1]));
        }
        if (q.includes('lower(head_sha) = $')) {
          const m = /lower\(head_sha\) = \$(\d+)/.exec(q);
          if (m)
            out = out.filter(
              (r) =>
                String(r.headSha || '').toLowerCase() ===
                String(params[Number(m[1]) - 1]).toLowerCase(),
            );
        }
        const limit = Number(params[0]) || 100;
        return { rows: out.slice(0, limit).map((r) => ({ ...r })) };
      }
      if (q.startsWith('INSERT INTO reviews')) {
        const [id, runnerId, slug, repo, prNumber, prUrl, routine, headSha] = params;
        const row = {
          id,
          runnerId,
          slug,
          repo,
          prNumber,
          prUrl,
          routine,
          status: 'pending',
          headSha,
          reviewer: null,
          model: null,
          summary: null,
          githubReviewId: null,
          verdict: null,
          postedAs: null,
          merge: null,
          createdAt: new Date().toISOString(),
          decidedAt: null,
        };
        reviews.unshift(row);
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (q.startsWith('UPDATE reviews SET status =')) {
        const hit = reviews.find((r) => r.id === params[0]);
        if (hit) {
          hit.status = params[1];
          if (q.includes('github_review_id = $6')) {
            hit.reviewer = params[2];
            hit.model = params[3];
            hit.summary = params[4];
            hit.githubReviewId = params[5];
            hit.verdict = params[6];
            hit.postedAs = params[7];
          }
          hit.decidedAt = new Date().toISOString();
          return { rows: [{ ...hit }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (
        q.startsWith('SELECT') &&
        q.includes('FROM runners WHERE slug = $1 AND lower(repo) = lower($2)')
      ) {
        const hits = runners.filter(
          (r) =>
            r.slug === params[0] &&
            String(r.repo).toLowerCase() === String(params[1]).toLowerCase(),
        );
        return { rows: hits.map((r) => ({ ...r })) };
      }
      if (q.startsWith('UPDATE runners SET')) return { rows: [], rowCount: 0 };
      if (q.startsWith('SELECT') && q.includes('FROM runners WHERE id = $1')) {
        const hit = runners.find((r) => r.id === params[0]);
        return { rows: hit ? [{ ...hit }] : [] };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function makeTenantPolicies() {
  return parseTenantPolicies(
    JSON.stringify({
      alpha: [
        { repo: CONTENT_REPO, paths: ['wiki/**', 'site/**'], ops: ['write'] },
        {
          repo: APP_REPO,
          paths: ['src/**', 'tests/**'],
          ops: ['write', 'replace'],
          sourcePaths: ['src/**', 'tests/**', 'pyproject.toml'],
          runnerProfile: 'python-chromium',
        },
      ],
      beta: [{ repo: OTHER_REPO, paths: ['wiki/**'], ops: ['write'] }],
    }),
  );
}

test('paginateRedactedDiff redacts secrets straddling page boundaries before slicing', () => {
  const prefix = 'a'.repeat(1010);
  const suffix = 'b'.repeat(1500);
  const raw = `${prefix}\ntoken=${SECRET_TOKEN}\n${suffix}`;
  const p1 = paginateRedactedDiff(raw, { page: 1, limit: 1024 });
  const p2 = paginateRedactedDiff(raw, { offset: p1.nextOffset, limit: 1024 });
  const p3 = paginateRedactedDiff(raw, { offset: p2.nextOffset, limit: 1024 });
  assert.equal(p1.hasNext, true);
  assert.equal(p1.complete, false);
  assert.equal(p1.redactions, 1);
  assert.equal(p2.hasNext, true);
  assert.equal(p3.hasNext, false);
  assert.equal(p3.complete, true);
  const combined = p1.diff + p2.diff + p3.diff;
  assert.equal(combined.includes(SECRET_TOKEN), false);
  assert.match(combined, /\[redacted/);
  assert.equal(combined.length, p1.totalBytes);
});

test('GitHubClient.pullRequestDiffPaginated falls back to paginated files on 406 and commitChecks reports partial permissions', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, accept: init?.headers?.accept });
    if (
      url.endsWith(`/repos/${APP_REPO}/pulls/42`) &&
      init?.headers?.accept === 'application/vnd.github.diff'
    ) {
      return new Response('too large', { status: 406 });
    }
    if (url.includes(`/repos/${APP_REPO}/pulls/42/files?`)) {
      return new Response(
        JSON.stringify([
          {
            filename: 'src/app.py',
            status: 'modified',
            additions: 2,
            deletions: 1,
            patch: '@@ -1 +1 @@\n-old\n+new',
          },
          { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, patch: null },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes(`/commits/${SHA1}/check-runs`)) {
      return new Response(
        JSON.stringify({
          check_runs: [
            {
              id: 101,
              name: 'pytest',
              status: 'completed',
              conclusion: 'success',
              html_url: 'https://github.com/check/101',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes(`/commits/${SHA1}/status`)) {
      return new Response(JSON.stringify({ message: 'forbidden' }), { status: 403 });
    }
    if (url.includes(`/actions/runs?`)) {
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    fetchImpl,
  });
  client.installationToken = async () => 'fake-inst-token';

  const diff = await client.pullRequestDiffPaginated(APP_REPO, 42);
  assert.equal(diff.assembledFromFiles, true);
  assert.equal(diff.hardTruncated, false);
  assert.deepEqual(diff.omittedFiles, ['assets/logo.png']);
  assert.match(diff.text, /diff --git a\/src\/app\.py b\/src\/app\.py/);

  await assert.rejects(
    () => client.commitChecks(APP_REPO, SHA1),
    (err) => {
      assert.equal(err.permission, true);
      assert.deepEqual(err.missing, ['statuses']);
      assert.deepEqual(err.missingPermissions, ['Commit statuses: Read-only']);
      assert.equal(err.partial.checks[0].name, 'pytest');
      assert.equal(err.partial.checks[0].state, 'success');
      return true;
    },
  );
});

test('HTTP routes: pull lookup, external/merged PR, paginated diff/files, permission diagnostics, stale-head rejection, and dual terminal reports', async () => {
  const tenantPolicies = makeTenantPolicies();
  const audit = new FakeAudit();
  const fullDiff = `diff --git a/src/a.py b/src/a.py\n+${'x'.repeat(2400)}\n`;
  const longPatch = `@@ -1 +1 @@\n+${'y'.repeat(2500)}`;
  let currentHead = SHA1;
  const prState = 'closed';
  const prMerged = true;
  let checksPermissionError = false;
  const followupEvents = [];
  const postedReviews = [];

  const github = {
    async pullRequest(repo, num) {
      if (repo === APP_REPO && Number(num) === 42) {
        return {
          number: 42,
          url: `https://github.com/${APP_REPO}/pull/42`,
          title: 'App maintenance fix',
          state: prState,
          draft: false,
          merged: prMerged,
          headSha: currentHead,
          baseSha: '0'.repeat(40),
          headRef: 'fix/app',
          baseRef: 'main',
          author: 'external-dev',
        };
      }
      if (repo === APP_REPO && Number(num) === 77) {
        return {
          number: 77,
          url: `https://github.com/${APP_REPO}/pull/77`,
          title: 'Draft app PR',
          state: 'open',
          draft: true,
          merged: false,
          headSha: currentHead,
          baseSha: '0'.repeat(40),
          headRef: 'card/77-app',
          baseRef: 'main',
          author: 'axle-runner[bot]',
        };
      }
      return null;
    },
    async pullRequestDiffPaginated(repo, num) {
      assert.equal(repo, APP_REPO);
      assert.ok([42, 77].includes(Number(num)));
      return {
        text: fullDiff,
        totalBytes: fullDiff.length,
        hardTruncated: false,
        assembledFromFiles: false,
        omittedFiles: [],
      };
    },
    async pullRequestFilesPage() {
      return {
        page: 1,
        perPage: 30,
        files: [
          {
            filename: 'src/a.py',
            status: 'modified',
            additions: 1,
            deletions: 0,
            sha: 'c'.repeat(40),
            patch: longPatch,
          },
        ],
      };
    },
    async pullRequestFiles() {
      return ['src/a.py'];
    },
    async commitChecks() {
      if (checksPermissionError) {
        const err = new Error('missing statuses');
        err.status = 403;
        err.permission = true;
        err.missing = ['statuses'];
        err.missingPermissions = ['Commit statuses: Read-only'];
        err.partial = {
          checks: [{ name: 'ci', kind: 'check', state: 'success', id: '99' }],
        };
        throw err;
      }
      return {
        pending: 0,
        failed: 0,
        total: 1,
        superseded: 0,
        names: ['python-verify'],
        outcomes: [{ name: 'python-verify', kind: 'check', state: 'success', id: '1' }],
      };
    },
    async createPullRequestReview(repo, num, payload) {
      postedReviews.push({ repo, num, payload });
      return { id: 500 + postedReviews.length, commitId: payload.commitId || currentHead };
    },
    async createCommitStatus() {
      return { state: 'pending' };
    },
    async login() {
      return 'axle-app[bot]';
    },
  };

  const pool = makePool({
    runnerRows: [
      {
        id: 'runner-77',
        slug: 'alpha',
        repo: APP_REPO,
        status: 'succeeded',
        pr: JSON.stringify({ number: 77, sha: SHA1 }),
        result: JSON.stringify({
          verify: {
            headSha: SHA1,
            total: 1,
            passed: 1,
            failed: 0,
            notRun: 0,
            truncated: false,
            outcomes: ['pass'],
          },
        }),
      },
    ],
  });

  const delegatedFollowup = {
    async handleReviewWebhook(ev) {
      followupEvents.push(ev);
    },
  };

  const reviews = new Reviews({
    pool,
    audit,
    github,
    delegatedFollowup,
    config: {
      hubSlug: 'hub',
      tenantPolicies,
      tenantPaths: ['wiki/**'],
    },
  });

  const repos = new Repos({
    github,
    audit,
    config: {
      hubSlug: 'hub',
      org: 'example-org',
      allowlist: [CONTENT_REPO, APP_REPO],
      tenantContentRepos: {
        alpha: [CONTENT_REPO, APP_REPO],
        beta: [OTHER_REPO],
      },
    },
  });

  const tenants = {
    mustExist: async (s) => ({ slug: s }),
    list: async () => [],
    get: async (s) => ({ slug: s }),
  };

  const spokeIssue = new SpokeIssueFiling({
    repos,
    requests: { supportRows: async () => [] },
    tenants,
    config: { repo: 'example-org/axle' },
  });

  const alpha = mintTenantToken('alpha');
  const beta = mintTenantToken('beta');
  const agent = mintHubAgentToken('deployment');
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit,
    breakglass: {},
    reviews,
    repos,
    spokeIssue,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator: createAuthenticator({
        hubToken: 'H'.repeat(48),
        lookupTenantToken: async (hash) => {
          if (hash === alpha.hash) return { id: 't1', slug: 'alpha' };
          if (hash === beta.hash) return { id: 't2', slug: 'beta' };
          if (hash === agent.hash)
            return {
              id: 'a1',
              slug: 'hub',
              kind: 'hub-agent',
              persona: 'deployment',
              scopes: ['repos:read'],
            };
          return null;
        },
      }),
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (path, token, opts = {}) =>
    fetch(base + path, {
      method: opts.method || 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    });

  try {
    // 1. Merged external PR #42 with empty reviews table resolves cleanly without 404.
    const lookupRes = await req(`/api/tenants/alpha/pulls/42?repo=${APP_REPO}`, alpha.token);
    assert.equal(lookupRes.status, 200);
    const lookup = await lookupRes.json();
    assert.equal(lookup.repo, APP_REPO);
    assert.equal(lookup.prNumber, 42);
    assert.equal(lookup.merged, true);
    assert.equal(lookup.reviewStatus, 'missing');
    assert.equal(lookup.review, null);
    assert.equal(lookup.verifyEvidence.status, 'missing');
    assert.equal(lookup.checks.state, 'passing');

    // Cross-tenant and unauthorized repo are denied (403).
    assert.equal(
      (await req(`/api/tenants/alpha/pulls/42?repo=${OTHER_REPO}`, alpha.token)).status,
      403,
    );
    assert.equal(
      (await req(`/api/tenants/beta/pulls/42?repo=${APP_REPO}`, beta.token)).status,
      403,
    );

    // 2. Ambiguous PR lookup without repo when multiple repos are configured returns 409.
    assert.equal((await req('/api/tenants/alpha/pulls/42', alpha.token)).status, 409);

    // 3. Checks permission diagnostics surface missingPermissions and partialOutcomes.
    checksPermissionError = true;
    const permRes = await req(`/api/tenants/alpha/pulls/42/checks?repo=${APP_REPO}`, alpha.token);
    assert.equal(permRes.status, 200);
    const perm = await permRes.json();
    assert.equal(perm.state, 'unavailable');
    assert.equal(perm.unavailable, 'permission');
    assert.deepEqual(perm.missing, ['statuses']);
    assert.deepEqual(perm.missingPermissions, ['Commit statuses: Read-only']);
    assert.equal(perm.partialOutcomes[0].name, 'ci');
    checksPermissionError = false;

    // 4. Complete paginated diff reassembles identically to full diff.
    const d1 = await (
      await req(`/api/tenants/alpha/pulls/42/diff?repo=${APP_REPO}&page=1&limit=1024`, alpha.token)
    ).json();
    const d2 = await (
      await req(
        `/api/tenants/alpha/pulls/42/diff?repo=${APP_REPO}&offset=${d1.nextOffset}&limit=1024`,
        alpha.token,
      )
    ).json();
    const d3 = await (
      await req(
        `/api/tenants/alpha/pulls/42/diff?repo=${APP_REPO}&offset=${d2.nextOffset}&limit=1024`,
        alpha.token,
      )
    ).json();
    assert.equal(d1.diff + d2.diff + d3.diff, fullDiff);
    assert.equal(d3.complete, true);

    // Paginated PR files reassemble large patches.
    const f1 = await (
      await req(
        `/api/tenants/alpha/pulls/42/files?repo=${APP_REPO}&patchOffset=0&patchLimit=1024`,
        alpha.token,
      )
    ).json();
    assert.equal(f1.files[0].patchTruncated, true);
    const f2 = await (
      await req(
        `/api/tenants/alpha/pulls/42/files?repo=${APP_REPO}&patchOffset=${f1.files[0].patchNextOffset}&patchLimit=2048`,
        alpha.token,
      )
    ).json();
    assert.equal(f2.files[0].patchTruncated, false);
    assert.equal(f1.files[0].patch + f2.files[0].patch, longPatch);

    // hub-repo diff and files routes also support pagination.
    const hd = await (
      await req(
        `/api/tenants/alpha/hub-repo/pulls/42/diff?repo=${APP_REPO}&page=1&limit=1024`,
        alpha.token,
      )
    ).json();
    assert.equal(hd.hasNext, true);
    const hf = await (
      await req(
        `/api/tenants/alpha/hub-repo/pulls/42/files?repo=${APP_REPO}&patchOffset=0&patchLimit=1024`,
        alpha.token,
      )
    ).json();
    assert.equal(hf.files[0].filename, 'src/a.py');

    // 5. Runner verify evidence is 'present' on SHA1 and 'stale' after push to SHA2.
    const evFresh = await (
      await req(`/api/tenants/alpha/pulls/77?repo=${APP_REPO}&headSha=${SHA1}`, alpha.token)
    ).json();
    assert.equal(evFresh.verifyEvidence.status, 'present');
    assert.equal(evFresh.verifyEvidence.passed, 1);

    // 6. POST /api/tenants/alpha/reviews creates a review row for open PR #77 on SHA1.
    const badRepo = await req('/api/tenants/alpha/reviews', alpha.token, {
      method: 'POST',
      body: { repo: OTHER_REPO, prNumber: 77 },
    });
    assert.equal(badRepo.status, 403);

    const createdRes = await req('/api/tenants/alpha/reviews', alpha.token, {
      method: 'POST',
      body: { repo: APP_REPO, prNumber: 77, headSha: SHA1 },
    });
    assert.equal(createdRes.status, 201);
    const created = await createdRes.json();
    assert.equal(created.headSha, SHA1);

    // Filter GET /api/tenants/alpha/reviews by repo, prNumber, headSha.
    const filtered = await (
      await req(
        `/api/tenants/alpha/reviews?repo=${APP_REPO}&prNumber=77&headSha=${SHA1}`,
        alpha.token,
      )
    ).json();
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, created.id);

    // Dual terminal report: posting review decision triggers delegatedFollowup.handleReviewWebhook.
    const decRes = await req(`/api/tenants/alpha/reviews/${created.id}/decision`, alpha.token, {
      method: 'POST',
      body: { event: 'comment', body: 'Reviewed synthetic head', headSha: SHA1 },
    });
    assert.equal(decRes.status, 200);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(followupEvents.length, 1);
    assert.equal(followupEvents[0].repo, APP_REPO);
    assert.equal(followupEvents[0].prNumber, 77);
    assert.equal(followupEvents[0].commitId, SHA1);

    // 7. New push moves head from SHA1 -> SHA2: stale lookups & decisions return 409.
    currentHead = SHA2;
    assert.equal(
      (await req(`/api/tenants/alpha/pulls/77?repo=${APP_REPO}&headSha=${SHA1}`, alpha.token))
        .status,
      409,
    );
    assert.equal(
      (await req(`/api/tenants/alpha/pulls/77/diff?repo=${APP_REPO}&headSha=${SHA1}`, alpha.token))
        .status,
      409,
    );
    const evStale = await (
      await req(`/api/tenants/alpha/pulls/77?repo=${APP_REPO}`, alpha.token)
    ).json();
    assert.equal(evStale.verifyEvidence.status, 'stale');
    assert.equal(evStale.reviewStatus, 'stale');

    const staleDecision = await req(
      `/api/tenants/alpha/reviews/${created.id}/decision`,
      alpha.token,
      { method: 'POST', body: { event: 'request_changes', body: 'Stale review must fail closed' } },
    );
    assert.equal(staleDecision.status, 409);

    const staleComment = await req(
      `/api/tenants/alpha/reviews/${created.id}/decision`,
      alpha.token,
      { method: 'POST', body: { event: 'comment', body: 'Stale explicit headSha', headSha: SHA1 } },
    );
    assert.equal(staleComment.status, 409);

    // validateDecisionInput rejects malformed headSha.
    assert.throws(() => validateDecisionInput({ event: 'comment', body: 'ok', headSha: 'short' }));
  } finally {
    server.close();
  }
});

test('runnerProfile config validation, Python VERIFY gating, and fail-closed template loading', () => {
  assert.deepEqual([...RUNNER_PROFILES], ['default', 'python-chromium']);

  const tenantPolicies = makeTenantPolicies();
  assert.equal(tenantPolicies.alpha[0].runnerProfile, undefined);
  assert.equal(tenantPolicies.alpha[1].runnerProfile, 'python-chromium');

  const repoPolicies = parseRepoPolicies({
    [APP_REPO]: { paths: ['src/**'], ops: ['write'], runnerProfile: 'python-chromium' },
  });
  assert.equal(repoPolicies[APP_REPO].runnerProfile, 'python-chromium');

  assert.throws(
    () =>
      parseTenantPolicies({
        alpha: [{ repo: APP_REPO, paths: ['src/**'], ops: ['write'], runnerProfile: 'root-shell' }],
      }),
    /runnerProfile/,
  );
  assert.throws(
    () =>
      parseRepoPolicies({
        [APP_REPO]: { paths: ['src/**'], ops: ['write'], runnerProfile: 'unsafe' },
      }),
    /runnerProfile/,
  );

  const defaultTemplate = { kind: 'Job', metadata: { name: 'default' } };
  const pyTemplate = { kind: 'Job', metadata: { name: 'python-chromium' } };
  const svc = new Runners({
    pool: makePool(),
    audit: new FakeAudit(),
    jobTemplate: defaultTemplate,
    jobTemplates: { 'python-chromium': pyTemplate },
    config: { tenantPolicies, repoPolicies },
  });
  assert.equal(svc.runnerProfileFor('alpha', CONTENT_REPO), 'default');
  assert.equal(svc.runnerProfileFor('alpha', APP_REPO), 'python-chromium');
  assert.equal(svc.loadTemplate('default'), defaultTemplate);
  assert.equal(svc.loadTemplate('python-chromium'), pyTemplate);

  // Missing python-chromium template fails closed with 503.
  const noPy = new Runners({
    pool: makePool(),
    audit: new FakeAudit(),
    jobTemplate: defaultTemplate,
    config: { tenantPolicies },
  });
  assert.throws(
    () => noPy.loadTemplate('python-chromium'),
    (err) => err.status === 503,
  );
});

test('Reviews.diff fails closed with 409 when headSha is requested and live head is unavailable', async () => {
  const reviewRow = {
    id: 'rev-diff-fail-closed',
    runnerId: null,
    slug: 'alpha',
    repo: APP_REPO,
    prNumber: 77,
    prUrl: `https://github.com/${APP_REPO}/pull/77`,
    routine: false,
    status: 'pending',
    headSha: SHA1,
  };
  const baseDiff = 'diff --git a/src/app.py b/src/app.py\n+ok\n';

  // Case 1: pullRequest() throws
  const reviewsThrow = new Reviews({
    pool: makePool({ reviewRows: [reviewRow] }),
    audit: new FakeAudit(),
    github: {
      async pullRequest() {
        throw new Error('github unavailable');
      },
      async pullRequestDiffPaginated() {
        return {
          text: baseDiff,
          totalBytes: baseDiff.length,
          hardTruncated: false,
          assembledFromFiles: false,
          omittedFiles: [],
        };
      },
    },
  });
  await assert.rejects(
    () => reviewsThrow.diff('rev-diff-fail-closed', { headSha: SHA1 }),
    (err) =>
      err.status === 409 &&
      err.details?.stale === true &&
      err.details?.expectedHeadSha === SHA1 &&
      err.details?.actualHeadSha === null,
  );
  // Without headSha, fallback diff still succeeds
  const fallback = await reviewsThrow.diff('rev-diff-fail-closed');
  assert.equal(fallback.diff, baseDiff);
  assert.equal(fallback.headSha, SHA1);

  // Case 2: pullRequest() returns no headSha
  const reviewsEmpty = new Reviews({
    pool: makePool({ reviewRows: [reviewRow] }),
    audit: new FakeAudit(),
    github: {
      async pullRequest() {
        return { number: 77, state: 'open', headSha: null };
      },
      async pullRequestDiffPaginated() {
        return {
          text: baseDiff,
          totalBytes: baseDiff.length,
          hardTruncated: false,
          assembledFromFiles: false,
          omittedFiles: [],
        };
      },
    },
  });
  await assert.rejects(
    () => reviewsEmpty.diff('rev-diff-fail-closed', { headSha: SHA1 }),
    (err) =>
      err.status === 409 &&
      err.details?.stale === true &&
      err.details?.expectedHeadSha === SHA1 &&
      err.details?.actualHeadSha === null,
  );
});
