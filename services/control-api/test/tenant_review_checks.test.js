// Spoke Build Lane unit L207 (PRD section 8 phase 2, F11): tenant route returns a PR's structured
// check results (check runs + commit statuses on the head sha) with strict tenant isolation.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator } from '../src/auth.js';
import { GitHubClient } from '../src/github.js';
import { Reviews } from '../src/reviews.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const ACME_REPO = 'example-org/acme-content';
const OTHER_REPO = 'example-org/other-content';
const HUB_REPO = 'example-org/fleet';
const HEAD_ACME = 'c'.repeat(40);
const HEAD_OTHER = 'd'.repeat(40);

class ChecksGitHub extends FakeGitHubApp {
  constructor(o = {}) {
    super({ files: ['dashboards/revenue.json'], ...o });
    this.checksBySha = o.checksBySha || {};
    this.prByKey = o.prByKey || {};
    this.failChecksWith = o.failChecksWith || null;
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
      draft: false,
      headSha: repo === ACME_REPO ? HEAD_ACME : HEAD_OTHER,
      headRef: `card/${number}`,
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }
  async commitChecks(repo, sha) {
    if (this.failChecksWith) throw this.failChecksWith;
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
}

async function buildHttpHarness({ github = new ChecksGitHub() } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantPaths: ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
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
    reviews,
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
  const mintHubAgent = async () =>
    (
      await (
        await call('/api/tokens', HUB, {
          method: 'POST',
          body: {
            kind: 'hub-agent',
            persona: 'governance',
            role: 'governance',
            return: true,
            storeInSecretManager: false,
          },
        })
      ).json()
    ).token;
  return { pool, audit, github, reviews, HUB, server, call, mintTenant, mintHubAgent };
}

test('L207: tenant reads structured check runs and commit statuses for its own review and pull; another tenant is refused', async () => {
  const github = new ChecksGitHub({
    checksBySha: {
      [HEAD_ACME]: {
        pending: 1,
        failed: 2,
        total: 4,
        superseded: 1,
        names: ['validate-dashboards', 'secrets (gitleaks)', 'build-preview', 'ci/policy'],
        outcomes: [
          {
            name: 'validate-dashboards',
            kind: 'check',
            state: 'failure',
            id: '101',
            url: 'https://github.com/example-org/acme-content/runs/101',
            title: 'Column validation failed',
            summary:
              'dashboards/revenue.json references missing column "gross_margin" on dataset sales',
          },
          {
            name: 'secrets (gitleaks)',
            kind: 'check',
            state: 'success',
            id: '102',
            url: 'https://github.com/example-org/acme-content/runs/102',
          },
          {
            name: 'build-preview',
            kind: 'check',
            state: 'pending',
            id: '103',
          },
          {
            name: 'ci/policy',
            kind: 'status',
            state: 'failure',
            id: '201',
            url: 'https://ci.example.test/builds/201',
            description: 'Missing schema version header',
          },
        ],
      },
      [HEAD_OTHER]: {
        pending: 0,
        failed: 0,
        total: 1,
        superseded: 0,
        names: ['validate'],
        outcomes: [{ name: 'validate', kind: 'check', state: 'success', id: '301' }],
      },
    },
  });

  const h = await buildHttpHarness({ github });
  try {
    const acmeToken = await h.mintTenant('acme');
    const otherToken = await h.mintTenant('other');
    const hubAgent = await h.mintHubAgent();

    const acmeReview = await h.reviews.requestForRunner({
      id: 'run-acme-1',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/12`, number: 12, sha: HEAD_ACME },
    });
    const otherReview = await h.reviews.requestForRunner({
      id: 'run-other-1',
      slug: 'other',
      repo: OTHER_REPO,
      pr: { url: `https://github.com/${OTHER_REPO}/pull/12`, number: 12, sha: HEAD_OTHER },
    });
    const hubReview = await h.reviews.requestForRunner({
      id: 'run-hub-1',
      slug: 'hub',
      repo: HUB_REPO,
      pr: { url: `https://github.com/${HUB_REPO}/pull/99`, number: 99, sha: 'e'.repeat(40) },
    });

    // Builder seat on acme reads checks by review id -> 200 with structured results.
    let res = await h.call(
      `/api/tenants/acme/reviews/${acmeReview.id}/checks`,
      acmeToken,
      {},
      'builder',
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.id, acmeReview.id);
    assert.equal(body.slug, 'acme');
    assert.equal(body.repo, ACME_REPO);
    assert.equal(body.prNumber, 12);
    assert.equal(body.headSha, HEAD_ACME);
    assert.equal(body.state, 'failing');
    assert.deepEqual(body.summary, {
      total: 4,
      passed: 1,
      failed: 2,
      pending: 1,
      superseded: 1,
    });
    assert.equal(body.checks.length, 4);
    assert.equal(body.checkRuns.length, 3);
    assert.equal(body.commitStatuses.length, 1);
    assert.equal(body.failedChecks.length, 2);
    assert.equal(body.failedChecks[0].name, 'validate-dashboards');
    assert.equal(body.failedChecks[0].conclusion, 'failure');
    assert.equal(body.failedChecks[0].status, 'completed');
    assert.match(body.failedChecks[0].summary, /gross_margin/);
    assert.equal(body.failedChecks[1].name, 'ci/policy');
    assert.equal(body.failedChecks[1].kind, 'status');
    assert.equal(body.failedChecks[1].summary, 'Missing schema version header');

    // Same tenant can also read by pull number -> 200 with identical structured check results.
    res = await h.call('/api/tenants/acme/pulls/12/checks', acmeToken, {}, 'builder');
    assert.equal(res.status, 200);
    const byPull = await res.json();
    assert.equal(byPull.repo, ACME_REPO);
    assert.equal(byPull.prNumber, 12);
    assert.equal(byPull.failedChecks.length, 2);

    // Tenant isolation: other tenant's token on acme route -> 403.
    res = await h.call(`/api/tenants/acme/reviews/${acmeReview.id}/checks`, otherToken);
    assert.equal(res.status, 403);
    res = await h.call('/api/tenants/acme/pulls/12/checks', otherToken);
    assert.equal(res.status, 403);

    // Tenant isolation: acme token requesting other tenant's review id under acme slug -> 404.
    res = await h.call(`/api/tenants/acme/reviews/${otherReview.id}/checks`, acmeToken);
    assert.equal(res.status, 404);

    // Tenant isolation: acme token requesting hub review id under acme slug -> 404.
    res = await h.call(`/api/tenants/acme/reviews/${hubReview.id}/checks`, acmeToken);
    assert.equal(res.status, 404);

    // Tenant isolation: acme token requesting hub PR number 99 -> 404 (not in acme reviews).
    res = await h.call('/api/tenants/acme/pulls/99/checks', acmeToken);
    assert.equal(res.status, 404);

    // Tenant isolation: hub-agent cannot use tenant checks route -> 403.
    res = await h.call(`/api/tenants/acme/reviews/${acmeReview.id}/checks`, hubAgent);
    assert.equal(res.status, 403);

    // Hub token (operator) can read tenant checks -> 200.
    res = await h.call(`/api/tenants/acme/reviews/${acmeReview.id}/checks`, h.HUB);
    assert.equal(res.status, 200);

    // Invalid PR number -> 400.
    res = await h.call('/api/tenants/acme/pulls/not-a-number/checks', acmeToken);
    assert.equal(res.status, 400);
  } finally {
    h.server.close();
  }
});

test('L207: GitHub permission refusal returns unavailable state without 500; passing and empty check sets report clean states', async () => {
  const permErr = Object.assign(new Error('github commit checks unavailable: checks'), {
    status: 403,
    permission: true,
    missing: ['checks'],
  });
  const gh = new ChecksGitHub({ failChecksWith: permErr });
  const h = await buildHttpHarness({ github: gh });
  try {
    const acmeToken = await h.mintTenant('acme');
    const review = await h.reviews.requestForRunner({
      id: 'run-perm',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/5`, number: 5, sha: HEAD_ACME },
    });

    let res = await h.call(`/api/tenants/acme/reviews/${review.id}/checks`, acmeToken);
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.state, 'unavailable');
    assert.equal(body.unavailable, 'permission');
    assert.deepEqual(body.missing, ['checks']);
    assert.deepEqual(body.checks, []);

    // All checks passing
    gh.failChecksWith = null;
    gh.checksBySha[HEAD_ACME] = {
      pending: 0,
      failed: 0,
      total: 2,
      superseded: 0,
      names: ['lint', 'validate'],
      outcomes: [
        { name: 'lint', kind: 'check', state: 'success', id: '1' },
        { name: 'validate', kind: 'check', state: 'skipped', id: '2' },
      ],
    };
    res = await h.call(`/api/tenants/acme/reviews/${review.id}/checks`, acmeToken);
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.state, 'passing');
    assert.equal(body.summary.passed, 2);
    assert.equal(body.summary.failed, 0);
    assert.deepEqual(body.failedChecks, []);

    // Zero checks
    gh.checksBySha[HEAD_ACME] = {
      pending: 0,
      failed: 0,
      total: 0,
      superseded: 0,
      names: [],
      outcomes: [],
    };
    res = await h.call(`/api/tenants/acme/reviews/${review.id}/checks`, acmeToken);
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.state, 'none');
  } finally {
    h.server.close();
  }
});

test('L207: real GitHubClient.commitChecks carries optional title, summary, description, and url for failed checks', async () => {
  const now = 1_700_000_000_000;
  const fetchImpl = async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/check-runs')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            check_runs: [
              {
                id: 501,
                name: 'dashboard-schema',
                status: 'completed',
                conclusion: 'failure',
                html_url: 'https://github.com/example-org/acme-content/runs/501',
                output: {
                  title: 'Missing dataset column',
                  summary: 'Column "net_arr" not found in dataset "billing"',
                },
              },
            ],
          }),
      };
    }
    if (pathname.endsWith('/status')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            statuses: [
              {
                id: 601,
                context: 'content/text-is-data',
                state: 'failure',
                description: 'Found new outbound host: api.example.org',
                target_url: 'https://ci.example.test/status/601',
              },
            ],
          }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ workflow_runs: [] }) };
  };
  const client = new GitHubClient({
    appId: '1',
    installationId: '2',
    privateKeyPem: 'unused',
    now: () => now,
    fetchImpl,
  });
  client.installation = { token: 'ghs_test', exp: now + 120_000 };
  const checks = await client.commitChecks(ACME_REPO, HEAD_ACME);
  assert.equal(checks.failed, 2);
  assert.equal(checks.outcomes[0].title, 'Missing dataset column');
  assert.match(checks.outcomes[0].summary, /net_arr/);
  assert.equal(checks.outcomes[0].url, 'https://github.com/example-org/acme-content/runs/501');
  assert.equal(checks.outcomes[1].description, 'Found new outbound host: api.example.org');
  assert.equal(checks.outcomes[1].url, 'https://ci.example.test/status/601');
});

test('L207 edge cases: multi-repo PR number disambiguation (409 -> 200 with ?repo=), live headSha, and cancelled/timed_out/error failures', async () => {
  const SECOND_REPO = 'example-org/acme-site';
  const LIVE_HEAD = 'f'.repeat(40);
  const gh = new ChecksGitHub({
    prByKey: {
      [`${ACME_REPO}#7`]: {
        number: 7,
        title: 'dashboards: v2',
        body: '',
        author: 'example-agent[bot]',
        state: 'open',
        merged: false,
        draft: true,
        headSha: LIVE_HEAD,
        headRef: 'card/7',
        baseRef: 'main',
        mergeableState: 'clean',
        url: `https://github.com/${ACME_REPO}/pull/7`,
      },
    },
    checksBySha: {
      [LIVE_HEAD]: {
        pending: 0,
        failed: 3,
        total: 4,
        superseded: 0,
        names: ['lint', 'unit', 'e2e', 'status/gate'],
        outcomes: [
          { name: 'lint', kind: 'check', state: 'success', id: '1' },
          { name: 'unit', kind: 'check', state: 'timed_out', id: '2' },
          { name: 'e2e', kind: 'check', state: 'cancelled', id: '3' },
          { name: 'status/gate', kind: 'status', state: 'error', id: '4', description: 'timeout' },
        ],
      },
      [HEAD_OTHER]: {
        pending: 0,
        failed: 0,
        total: 1,
        superseded: 0,
        names: ['site-build'],
        outcomes: [{ name: 'site-build', kind: 'check', state: 'success', id: '9' }],
      },
    },
  });
  const h = await buildHttpHarness({ github: gh });
  try {
    const acmeToken = await h.mintTenant('acme');
    const r1 = await h.reviews.requestForRunner({
      id: 'run-multi-1',
      slug: 'acme',
      repo: ACME_REPO,
      pr: { url: `https://github.com/${ACME_REPO}/pull/7`, number: 7, sha: HEAD_ACME },
    });
    await h.reviews.requestForRunner({
      id: 'run-multi-2',
      slug: 'acme',
      repo: SECOND_REPO,
      pr: { url: `https://github.com/${SECOND_REPO}/pull/7`, number: 7, sha: HEAD_OTHER },
    });

    // Live PR headSha supersedes older review.headSha, and timed_out/cancelled/error all surface in failedChecks.
    let res = await h.call(`/api/tenants/acme/reviews/${r1.id}/checks`, acmeToken);
    assert.equal(res.status, 200);
    const live = await res.json();
    assert.equal(live.headSha, LIVE_HEAD);
    assert.equal(live.draft, true);
    assert.equal(live.state, 'failing');
    assert.equal(live.failedChecks.length, 3);
    assert.deepEqual(
      live.failedChecks.map((c) => c.conclusion),
      ['timed_out', 'cancelled', 'error'],
    );

    // Pull number 7 exists in two acme repos -> 409 without ?repo=.
    res = await h.call('/api/tenants/acme/pulls/7/checks', acmeToken);
    assert.equal(res.status, 409);

    // Invalid ?repo= -> 400.
    res = await h.call('/api/tenants/acme/pulls/7/checks?repo=bad', acmeToken);
    assert.equal(res.status, 400);

    // Valid ?repo= disambiguates cleanly -> 200.
    res = await h.call(
      `/api/tenants/acme/pulls/7/checks?repo=${encodeURIComponent(SECOND_REPO)}`,
      acmeToken,
    );
    assert.equal(res.status, 200);
    const siteChecks = await res.json();
    assert.equal(siteChecks.repo, SECOND_REPO);
    assert.equal(siteChecks.state, 'passing');
  } finally {
    h.server.close();
  }
});
