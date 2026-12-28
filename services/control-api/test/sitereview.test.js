// WR04 (docs/plan/pulse-website-review-plan.md 2.2): the per-tenant site-review read model. Manifests and
// .source.json snapshots come from the tenant docs bucket (cloud/objects get), the content repository from the GitHub
// App; both are faked here.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { AuditStream } from '../src/audit.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { objectValue } from '../src/cloud/index.js';
import { createObjects } from '../src/cloud/objects/objects.js';
import { ConfigError, loadConfig } from '../src/config.js';
import {
  approveLinksFor,
  devBuildEventTime,
  frontMatter,
  parseGroups,
  routeForPath,
  routesForFiles,
  SITE_OBJECTS,
  SiteReview,
  VERIFY_SETTLE_MS,
} from '../src/sitereview.js';
import { fakeStorage } from './fake-storage.js';
import { FakeAudit, FakeObjects, FakeSiteGitHub } from './fakes.js';

const LIVE = '1'.repeat(40);
const DEV0 = '4'.repeat(40);
const DEV = '2'.repeat(40);
const MAIN = '3'.repeat(40);
const TAG = 'site-v11111111-r1';
const NOW = Date.parse('2026-09-29T12:00:00Z');
const BUCKET = 'p-acme-docs';
const REPO = 'your-org/content-repo';

function objects({ devManifest = {}, prodManifest = {} } = {}) {
  return {
    [`${BUCKET}/website/dev/.manifest.json`]: {
      builtAt: '2026-09-29T10:00:00.000Z',
      sourceHash: 'h1',
      target: 'dev',
      url: 'https://site-dev.acme.example.test',
      noindex: true,
      source: { sha: DEV, ref: 'refs/heads/main', publishedAt: '2026-09-29T09:58:00Z' },
      checks: {
        internalLinks: { broken: [{ route: '/a/', href: '/b/' }] },
        assets: { missing: ['/media/x.png'] },
        robots: { noindexRoutes: [] },
        canonical: { mismatches: [] },
        ranAt: '2026-09-29T10:00:00.000Z',
      },
      nextScheduledAt: '2026-10-05T00:00:00.000Z',
      ...devManifest,
    },
    [`${BUCKET}/website/src/main/.source.json`]: {
      sha: MAIN,
      ref: 'refs/heads/main',
      publishedAt: '2026-09-29T11:00:00Z',
    },
    [`${BUCKET}/website/prod/.manifest.json`]: {
      builtAt: '2026-09-28T09:10:00.000Z',
      sourceHash: 'p1',
      target: 'prod',
      url: 'https://www.acme.example.test',
      noindex: false,
      release: { tag: TAG, sha: LIVE, publishedAt: '2026-09-28T09:00:00Z' },
      ...prodManifest,
    },
    [`${BUCKET}/website/release.json`]: {
      tag: TAG,
      sha: LIVE,
      publishedAt: '2026-09-28T09:00:00Z',
    },
    [`${BUCKET}/website/src/release/${TAG}/.source.json`]: {
      sha: LIVE,
      ref: `refs/tags/${TAG}`,
      publishedAt: '2026-09-28T09:00:00Z',
    },
  };
}

function statusGithub(extra = {}) {
  return new FakeSiteGitHub({
    heads: { main: MAIN },
    compares: {
      [`${LIVE}...${DEV}`]: {
        files: [
          { filename: 'site/blog/hello.mdx', status: 'modified' },
          { filename: 'site/pages/learn/intro.astro', status: 'added' },
          { filename: 'site/media/logo.png', status: 'added' },
          { filename: 'README.md', status: 'modified' },
        ],
        commits: [
          { sha: 'c0', message: 'README only (#11)', date: '2026-09-29T07:00:00Z' },
          { sha: 'c1', message: 'Add intro (#12)', date: '2026-09-29T08:00:00Z' },
        ],
      },
    },
    merged: [
      {
        number: 11,
        title: 'README only',
        author: 'agent',
        mergedAt: '2026-09-29T07:00:00Z',
        url: 'https://github.com/x/pull/11',
        mergeCommit: 'c0',
      },
      {
        number: 12,
        title: 'Add intro',
        author: 'agent',
        mergedAt: '2026-09-29T08:00:00Z',
        url: 'https://github.com/x/pull/12',
        mergeCommit: 'c1',
      },
      {
        number: 9,
        title: 'Older, already live',
        author: 'agent',
        mergedAt: '2026-09-29T06:00:00Z',
        url: 'https://github.com/x/pull/9',
        mergeCommit: 'c-old',
      },
    ],
    prFiles: { 11: ['README.md'], 12: ['site/pages/learn/intro.astro'] },
    ...extra,
  });
}

const PENDING = {
  id: 'req-2',
  slug: 'acme',
  kind: 'site-publish',
  status: 'open',
  payload: { sha: DEV },
  createdAt: '2026-09-29T11:30:00Z',
};
function fakeRequests(
  rows = [
    PENDING,
    {
      id: 'req-1',
      slug: 'acme',
      kind: 'site-publish',
      status: 'applied',
      appliedAt: '2026-09-29T02:00:00Z',
      payload: { sha: LIVE },
    },
    { id: 'req-b', slug: 'acme', kind: 'budget', status: 'open', payload: {} },
  ],
) {
  return { list: async ({ slug } = {}) => rows.filter((r) => !slug || r.slug === slug) };
}

/** Public production site fake: `${url}/.manifest.json` and `${url}/`. Records calls; no credentials are ever sent. */
function publicSite({
  sha = LIVE,
  manifestStatus = 200,
  rootStatus = 200,
  body,
  throws = null,
} = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (throws) throw throws;
    if (String(url).endsWith('/.manifest.json')) {
      const text =
        body ?? JSON.stringify({ target: 'prod', release: { tag: TAG, sha }, source: { sha } });
      return new Response(text, {
        status: manifestStatus,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('<html></html>', { status: rootStatus });
  };
  f.calls = calls;
  return f;
}

function make({
  gcp,
  github = statusGithub(),
  audit = new FakeAudit(),
  requests = fakeRequests(),
  clock = { t: NOW },
  sitePublish,
  fetch = publicSite(),
  pulseUrlTemplate = '',
} = {}) {
  if (!gcp) {
    gcp = new FakeObjects();
    gcp.store = objects();
  }
  const sr = new SiteReview({
    objects: gcp,
    github,
    audit,
    requests,
    siteRepos: { acme: REPO },
    sitePublish: sitePublish ?? {
      acme: {
        publishers: [{ identity: 'owner@acme.example.test', msteamsAadObjectId: null }],
        dailyLimit: 10,
        windowHours: 48,
        frozen: false,
      },
    },
    bucketTemplate: 'p-{slug}-docs',
    pulseUrlTemplate,
    now: () => clock.t,
    fetch,
  });
  return { sr, gcp, github, audit, clock, fetch };
}

test('route mapping golden: blog, newsletter, pages (.astro, .mdx, .md, index, home), media as asset, other site files', () => {
  assert.deepEqual(
    routesForFiles([
      { filename: 'site/blog/hello.mdx', status: 'modified' },
      { filename: 'site/newsletter/2026-09.md', status: 'added' },
      { filename: 'site/pages/learn/intro.astro', status: 'added' },
      { filename: 'site/pages/about.mdx', status: 'modified' },
      { filename: 'site/pages/legal/terms.md', status: 'modified' },
      { filename: 'site/pages/index.astro', status: 'modified' },
      { filename: 'site/pages/home.mdx', status: 'modified' },
      { filename: 'site/pages/learn/index.astro', status: 'modified' },
      { filename: 'site/media/img/logo.png', status: 'added' },
      { filename: 'site/site.yaml', status: 'modified' },
      {
        filename: 'site/blog/renamed.mdx',
        status: 'renamed',
        previousFilename: 'site/blog/old.mdx',
      },
      { filename: 'README.md', status: 'modified' },
      { filename: 'wiki/page.md', status: 'modified' },
    ]),
    [
      { path: 'site/blog/hello.mdx', route: '/blog/hello/', kind: 'blog', status: 'modified' },
      { path: 'site/blog/old.mdx', route: '/blog/old/', kind: 'blog', status: 'removed' },
      { path: 'site/blog/renamed.mdx', route: '/blog/renamed/', kind: 'blog', status: 'renamed' },
      {
        path: 'site/newsletter/2026-09.md',
        route: '/newsletter/2026-09/',
        kind: 'newsletter',
        status: 'added',
      },
      { path: 'site/pages/home.mdx', route: '/', kind: 'page', status: 'modified' },
      { path: 'site/pages/index.astro', route: '/', kind: 'page', status: 'modified' },
      { path: 'site/pages/about.mdx', route: '/about/', kind: 'page', status: 'modified' },
      { path: 'site/pages/learn/index.astro', route: '/learn/', kind: 'page', status: 'modified' },
      {
        path: 'site/pages/learn/intro.astro',
        route: '/learn/intro/',
        kind: 'page',
        status: 'added',
      },
      {
        path: 'site/pages/legal/terms.md',
        route: '/legal/terms/',
        kind: 'page',
        status: 'modified',
      },
      {
        path: 'site/media/img/logo.png',
        route: '/media/img/logo.png',
        kind: 'asset',
        status: 'added',
      },
      { path: 'site/site.yaml', route: null, kind: 'other', status: 'modified' },
    ],
  );
  assert.equal(
    routeForPath('site/blog/drafts/x.mdx').kind,
    'other',
    'nested blog files are not posts',
  );
  assert.equal(routeForPath('docs/x.md'), null);
});

test('status joins dev and prod manifests, .source.json, the pending request, compare routes and merged PRs; stale when main moved', async () => {
  const { sr } = make();
  const s = await sr.status('acme');
  assert.equal(s.slug, 'acme');
  assert.equal(s.approveLinks, null, 'an empty Pulse URL template leaves approveLinks null');
  assert.equal(s.dev.url, 'https://site-dev.acme.example.test');
  assert.deepEqual(s.dev.manifest.source, {
    sha: DEV,
    ref: 'refs/heads/main',
    publishedAt: '2026-09-29T09:58:00Z',
    inferred: false,
  });
  assert.equal(s.dev.manifest.sourceHash, 'h1');
  assert.equal(s.dev.manifest.nextScheduledAt, '2026-10-05T00:00:00.000Z');
  assert.deepEqual(s.dev.manifest.checks.internalLinks.broken, [{ route: '/a/', href: '/b/' }]);
  assert.equal(
    s.dev.sourceJson.sha,
    MAIN,
    'the published main snapshot is reported beside the build',
  );
  assert.equal(s.prod.url, 'https://www.acme.example.test');
  assert.deepEqual(s.prod.release, { tag: TAG, sha: LIVE, publishedAt: '2026-09-28T09:00:00Z' });
  assert.deepEqual(
    s.prod.manifest.source,
    { sha: LIVE, ref: `refs/tags/${TAG}`, publishedAt: '2026-09-28T09:00:00Z', inferred: true },
    'prod has no manifest source yet: inferred from the release snapshot',
  );
  assert.deepEqual(s.live, { sha: LIVE, tag: TAG });
  assert.equal(s.candidate.sha, DEV);
  assert.deepEqual(
    s.candidate.changedRoutes.map((r) => r.route),
    ['/blog/hello/', '/learn/intro/', '/media/logo.png'],
  );
  assert.deepEqual(
    s.candidate.prs.map((p) => p.number),
    [12],
    'only merged PRs in the range that touch site/**',
  );
  assert.deepEqual(s.candidate.prs[0].routes, ['/learn/intro/']);
  assert.equal(s.pending.id, 'req-2');
  assert.deepEqual(
    s.waiting.map((w) => w.id),
    ['req-2'],
  );
  assert.deepEqual(s.waiting[0], {
    id: 'req-2',
    status: 'open',
    sha: DEV,
    createdAt: '2026-09-29T11:30:00Z',
  });
  assert.deepEqual(s.staleWaiting, []);
  assert.deepEqual(s.publishers, ['owner@acme.example.test']);
  assert.equal(s.frozen, false);
  assert.equal(s.dailyRemaining, 9);
  assert.equal(s.main.sha, MAIN);
  assert.equal(s.stale, true, 'main head differs from dev source.sha');
  assert.deepEqual(s.warnings, []);
});

test('stale is false when main equals the dev source sha; no pending request; unconfigured publishing', async () => {
  const github = statusGithub({ heads: { main: DEV } });
  const { sr } = make({ github, requests: fakeRequests([]), sitePublish: {} });
  const s = await sr.status('acme');
  assert.equal(s.stale, false);
  assert.equal(s.pending, null);
  assert.deepEqual(s.publishers, []);
  assert.equal(s.dailyRemaining, null);
});

test('missing manifest source falls back to .source.json and is labelled inferred; checks and nextScheduledAt tolerated absent', async () => {
  const gcp = new FakeObjects();
  gcp.store = objects({
    devManifest: { source: undefined, checks: undefined, nextScheduledAt: undefined },
  });
  const { sr } = make({ gcp, github: statusGithub({ compares: {} }) });
  const s = await sr.status('acme');
  assert.deepEqual(s.dev.manifest.source, {
    sha: MAIN,
    ref: 'refs/heads/main',
    publishedAt: '2026-09-29T11:00:00Z',
    inferred: true,
  });
  assert.equal(s.dev.manifest.checks, null);
  assert.equal(s.dev.manifest.nextScheduledAt, null);
  assert.equal(s.stale, false);
  assert.equal(s.candidate.changedRoutes, null, 'compare unknown -> null, with a warning');
  assert.equal(s.warnings.length, 1);
});

test('no bucket objects at all: nulls, never a throw', async () => {
  const gcp = new FakeObjects();
  gcp.store = {};
  const { sr } = make({ gcp });
  const s = await sr.status('acme');
  assert.equal(s.dev.manifest, null);
  assert.equal(s.prod.manifest, null);
  assert.deepEqual(s.live, { sha: null, tag: null });
  assert.equal(s.candidate.sha, null);
  assert.deepEqual(s.candidate.changedRoutes, []);
  assert.equal(s.stale, true);
});

test('status is cached 30 s', async () => {
  const { sr, gcp, clock } = make();
  await sr.status('acme');
  const gets = gcp.gets;
  await sr.status('acme');
  assert.equal(gcp.gets, gets);
  clock.t += 31_000;
  await sr.status('acme');
  assert.ok(gcp.gets > gets);
});

test('invalidateStatus drops the cached status for that tenant only, so the next read recomputes (RO02)', async () => {
  const { sr, gcp } = make();
  await sr.status('acme');
  const gets = gcp.gets;
  await sr.status('acme');
  assert.equal(gcp.gets, gets, 'still cached');
  sr.invalidateStatus('other');
  await sr.status('acme');
  assert.equal(gcp.gets, gets, 'another tenant does not evict acme');
  sr.invalidateStatus('acme');
  await sr.status('acme');
  assert.ok(gcp.gets > gets, 'recomputed after invalidation');
});

test('site.dev-built is appended once per new dev sourceHash (idempotent across cache misses and restarts)', async () => {
  const { sr, gcp, audit, clock, github } = make();
  await sr.status('acme');
  clock.t += 31_000;
  await sr.status('acme');
  let rows = audit.events.filter((e) => e.event === 'site.dev-built');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].subject, 'h1');
  assert.equal(rows[0].actor, 'control-api');
  assert.equal(rows[0].ts, '2026-09-29T10:00:00.000Z', 'the audit clock is builtAt, not the read');
  assert.deepEqual(rows[0].data, {
    sourceHash: 'h1',
    source: {
      sha: DEV,
      ref: 'refs/heads/main',
      publishedAt: '2026-09-29T09:58:00Z',
      inferred: false,
    },
    builtAt: '2026-09-29T10:00:00.000Z',
    checks: {
      internalLinksBroken: 1,
      assetsMissing: 1,
      noindexRoutes: 0,
      canonicalMismatches: 0,
      ranAt: '2026-09-29T10:00:00.000Z',
    },
  });
  // A fresh process (empty memory) sees the audit row and does not append again.
  const again = make({ gcp, github, audit, clock });
  await again.sr.status('acme');
  assert.equal(audit.events.filter((e) => e.event === 'site.dev-built').length, 1);
  // A new build appends.
  gcp.store[`${BUCKET}/website/dev/.manifest.json`] = {
    ...gcp.store[`${BUCKET}/website/dev/.manifest.json`],
    sourceHash: 'h2',
    builtAt: '2026-09-29T12:10:00.000Z',
  };
  clock.t += 31_000;
  await sr.status('acme');
  rows = audit.events.filter((e) => e.event === 'site.dev-built');
  assert.deepEqual(
    rows.map((r) => r.data.sourceHash),
    ['h1', 'h2'],
  );
});

test('watchDevBuilds records site.dev-built from the bucket without a site-review read, idempotent on sourceHash', async () => {
  const { sr, github, audit } = make();
  const first = await sr.watchDevBuilds();
  assert.deepEqual(first, { slugs: 1, recorded: 1 });
  assert.equal(github.calls.length, 0, 'the watch reads the manifest, not GitHub');
  const row = audit.events.find((e) => e.event === 'site.dev-built');
  assert.equal(row.ts, '2026-09-29T10:00:00.000Z');
  assert.equal(row.data.source.ref, 'refs/heads/main');
  assert.equal(row.data.source.publishedAt, '2026-09-29T09:58:00Z');
  const second = await sr.watchDevBuilds();
  assert.equal(second.recorded, 0);
  assert.equal(audit.events.filter((e) => e.event === 'site.dev-built').length, 1);
  assert.equal(devBuildEventTime('not-a-date', NOW).toISOString(), new Date(NOW).toISOString());
  assert.equal(
    devBuildEventTime('2026-09-29T13:30:00.000Z', NOW).toISOString(),
    new Date(NOW).toISOString(),
    'more than an hour ahead is not the clock',
  );
  assert.equal(
    devBuildEventTime('2026-09-29T12:30:00.000Z', NOW).toISOString(),
    '2026-09-29T12:30:00.000Z',
  );
});

test('devBuild(slug) reads the dev manifest uncached: {source: {sha}, sourceHash, builtAt}, with the .source.json fallback', async () => {
  const { sr, gcp } = make();
  assert.deepEqual(await sr.devBuild('acme'), {
    source: {
      sha: DEV,
      ref: 'refs/heads/main',
      publishedAt: '2026-09-29T09:58:00Z',
      inferred: false,
    },
    sourceHash: 'h1',
    builtAt: '2026-09-29T10:00:00.000Z',
    changedRoutes: ['/blog/hello/', '/learn/intro/', '/media/logo.png'],
  });
  gcp.store[`${BUCKET}/website/dev/.manifest.json`] = {
    sourceHash: 'h9',
    builtAt: '2026-09-29T12:00:00.000Z',
  };
  assert.deepEqual(
    await sr.devBuild('acme'),
    {
      source: {
        sha: MAIN,
        ref: 'refs/heads/main',
        publishedAt: '2026-09-29T11:00:00Z',
        inferred: true,
      },
      sourceHash: 'h9',
      builtAt: '2026-09-29T12:00:00.000Z',
      changedRoutes: [],
    },
    'the cached candidate is another build: no routes claimed',
  );
  gcp.store = {};
  assert.equal(await sr.devBuild('acme'), null);
});

function inventoryGithub() {
  return new FakeSiteGitHub({
    heads: { main: MAIN },
    tree: [
      { path: 'site/blog/hello.mdx' },
      { path: 'site/blog/new.mdx' },
      { path: 'site/blog/draft.mdx' },
      { path: 'site/blog/later.mdx' },
      { path: 'site/newsletter/2026-09.mdx' },
      { path: 'site/pages/about.mdx' },
      { path: 'site/pages/learn/intro.astro' },
      { path: 'site/media/logo.png' },
      { path: 'site/site.yaml' },
      { path: 'README.md' },
    ],
    files: {
      'site/blog/hello.mdx': '---\ntitle: "Hello world"\npubDate: 2026-09-01\n---\nBody',
      'site/blog/new.mdx': "---\ntitle: 'New post'\npubDate: 2026-09-29\n---\n",
      'site/blog/draft.mdx': '---\ntitle: Draft post\ndraft: true\npubDate: 2026-09-20\n---\n',
      'site/blog/later.mdx': '---\ntitle: Later post\npubDate: 2026-10-05T00:00:00Z\n---\n',
      'site/newsletter/2026-09.mdx': '---\ntitle: September\nissueDate: 2026-09-15\n---\n',
      'site/pages/about.mdx': '---\ntitle: About us\n---\n',
    },
    compares: {
      [`${LIVE}...${MAIN}`]: {
        files: [
          'site/blog/new.mdx',
          'site/blog/draft.mdx',
          'site/blog/later.mdx',
          'site/pages/learn/intro.astro',
        ].map((filename) => ({ filename, status: 'added' })),
        commits: [],
      },
      [`${DEV}...${MAIN}`]: {
        files: [{ filename: 'site/pages/learn/intro.astro', status: 'added' }],
        commits: [{ sha: MAIN, message: 'Intro (#14)', date: '2026-09-29T10:00:00Z' }],
      },
    },
    openPrs: [
      {
        number: 20,
        title: 'Two posts',
        author: 'agent',
        draft: false,
        url: 'https://github.com/x/pull/20',
        updatedAt: '2026-09-29T11:00:00Z',
      },
      {
        number: 21,
        title: 'Unrelated',
        author: 'agent',
        draft: false,
        url: 'https://github.com/x/pull/21',
      },
    ],
    prFiles: { 20: ['site/blog/pr-only.mdx', 'site/blog/hello.mdx'], 21: ['README.md'] },
  });
}

test('inventory states: live, dev-only, pending PR, draft, scheduled, build-failed; page groups; front matter', async () => {
  const { sr } = make({ github: inventoryGithub() });
  const inv = await sr.inventory('acme', { groups: 'learn:site/pages/learn/**' });
  const by = Object.fromEntries(inv.rows.map((r) => [r.path, r]));
  assert.equal(inv.sha, MAIN);
  assert.equal(inv.live.sha, LIVE);
  assert.equal(inv.dev.sha, DEV);
  assert.equal(by['site/blog/hello.mdx'].state, 'live');
  assert.equal(by['site/blog/hello.mdx'].title, 'Hello world');
  assert.equal(by['site/blog/hello.mdx'].route, '/blog/hello/');
  assert.deepEqual(
    by['site/blog/hello.mdx'].pendingPrs.map((p) => p.number),
    [20],
  );
  assert.equal(by['site/blog/new.mdx'].state, 'dev');
  assert.equal(by['site/blog/new.mdx'].title, 'New post');
  assert.equal(by['site/blog/draft.mdx'].state, 'draft');
  assert.equal(by['site/blog/draft.mdx'].draft, true);
  assert.equal(by['site/blog/later.mdx'].state, 'scheduled');
  assert.equal(by['site/blog/later.mdx'].pubDate, '2026-10-05T00:00:00Z');
  assert.equal(by['site/newsletter/2026-09.mdx'].state, 'live');
  assert.equal(by['site/newsletter/2026-09.mdx'].issueDate, '2026-09-15');
  assert.equal(by['site/newsletter/2026-09.mdx'].collection, 'newsletter');
  assert.equal(by['site/pages/about.mdx'].state, 'live');
  assert.equal(by['site/pages/about.mdx'].collection, 'pages');
  assert.equal(
    by['site/pages/learn/intro.astro'].state,
    'build-failed',
    'on main two hours, not on dev',
  );
  assert.equal(by['site/pages/learn/intro.astro'].group, 'learn');
  assert.equal(by['site/pages/learn/intro.astro'].title, null);
  assert.equal(by['site/blog/pr-only.mdx'].state, 'pending-pr');
  assert.equal(by['site/blog/pr-only.mdx'].onMain, false);
  assert.equal(by['site/blog/pr-only.mdx'].route, '/blog/pr-only/');
  assert.equal(by['site/media/logo.png'], undefined, 'assets are not inventory rows');
  assert.equal(by['site/site.yaml'], undefined);
  assert.deepEqual(inv.groups, [{ id: 'learn', glob: 'site/pages/learn/**', count: 1 }]);
  assert.deepEqual(inv.counts, {
    live: 3,
    dev: 1,
    'pending-pr': 1,
    draft: 1,
    scheduled: 1,
    'build-failed': 1,
  });
});

test('inventory: a fresh main commit not yet on dev is dev (building), not build-failed; nothing live before the first publish', async () => {
  const github = inventoryGithub();
  github.compares[`${DEV}...${MAIN}`].commits[0].date = '2026-09-29T11:55:00Z';
  const gcp = new FakeObjects();
  gcp.store = objects();
  delete gcp.store[`${BUCKET}/website/prod/.manifest.json`];
  delete gcp.store[`${BUCKET}/website/release.json`];
  const { sr } = make({ github, gcp });
  const inv = await sr.inventory('acme', {});
  const by = Object.fromEntries(inv.rows.map((r) => [r.path, r]));
  assert.equal(by['site/pages/learn/intro.astro'].state, 'dev');
  assert.equal(by['site/pages/learn/intro.astro'].building, true);
  assert.equal(by['site/blog/hello.mdx'].state, 'dev', 'no live release: on dev at most');
  assert.equal(by['site/pages/learn/intro.astro'].group, null);
});

test('inventory is cached 60 s per tenant and groups query', async () => {
  const { sr, github, clock } = make({ github: inventoryGithub() });
  await sr.inventory('acme', {});
  const n = github.calls.length;
  clock.t += 45_000;
  await sr.inventory('acme', {});
  assert.equal(github.calls.length, n);
  clock.t += 20_000;
  await sr.inventory('acme', {});
  await sr.settle();
  assert.ok(github.calls.length > n, 'expired: refreshed (in the background)');
});

test('parseGroups and frontMatter', () => {
  assert.deepEqual(parseGroups('learn:site/pages/learn/**, legal:site/pages/legal/*'), [
    { id: 'learn', glob: 'site/pages/learn/**' },
    { id: 'legal', glob: 'site/pages/legal/*' },
  ]);
  assert.deepEqual(parseGroups(''), []);
  assert.throws(
    () => parseGroups('bad id:site/x'),
    (e) => e.status === 400,
  );
  assert.throws(
    () => parseGroups('x:docs/**'),
    (e) => e.status === 400,
  );
  assert.deepEqual(frontMatter('---\ntitle: "A: b"\ndraft: false\ntags: [a, b]\n---\nx'), {
    title: 'A: b',
    draft: false,
    tags: '[a, b]',
  });
  assert.deepEqual(frontMatter('no front matter'), {});
});

function historyAudit() {
  const audit = new FakeAudit();
  const ev = (ts, event, subject, data, actor = 'control-api') =>
    audit.events.push({ id: `${event}-${ts}`, ts, slug: 'acme', event, actor, subject, data });
  ev(
    '2026-09-28T08:00:00.000Z',
    'request.created',
    'req-1',
    { kind: 'site-publish', summary: 'Publish', payload: { sha: LIVE } },
    'tenant:acme',
  );
  ev(
    '2026-09-28T08:30:00.000Z',
    'request.approved',
    'req-1',
    { kind: 'site-publish', from: 'open', note: 'verified' },
    'tenant-user:owner@acme.example.test',
  );
  ev('2026-09-28T08:30:01.000Z', 'site.published', 'req-1', {
    repo: REPO,
    tag: TAG,
    sha: LIVE,
    approvedBy: 'tenant-user:owner@acme.example.test',
    approver: { kind: 'tenant-user', identity: 'owner@acme.example.test', channel: 'msteams' },
  });
  ev('2026-09-28T08:30:02.000Z', 'request.applied', 'req-1', {
    kind: 'site-publish',
    from: 'approved',
    note: 'tag',
  });
  ev(
    '2026-09-28T09:00:00.000Z',
    'request.created',
    'req-b',
    { kind: 'budget', payload: {} },
    'tenant:acme',
  );
  ev('2026-09-29T07:00:00.000Z', 'site.dev-built', 'h0', {
    sourceHash: 'h0',
    source: { sha: DEV0 },
    builtAt: '2026-09-29T07:00:00.000Z',
    checks: null,
  });
  ev('2026-09-29T10:00:00.000Z', 'site.dev-built', 'h1', {
    sourceHash: 'h1',
    source: { sha: DEV },
    builtAt: '2026-09-29T10:00:00.000Z',
    checks: null,
  });
  return audit;
}

test('history merges site.published, site.dev-built and site-publish request rows, newest first, with tags, PRs and routes', async () => {
  const github = new FakeSiteGitHub({
    compares: {
      [`${DEV0}...${DEV}`]: {
        files: [{ filename: 'site/pages/learn/intro.astro', status: 'added' }],
        commits: [{ sha: 'c1', message: 'Add intro (#12)\n\nbody', date: '2026-09-29T08:00:00Z' }],
      },
    },
  });
  const { sr } = make({ github, audit: historyAudit() });
  const h = await sr.history('acme', {});
  assert.deepEqual(
    h.entries.map((e) => [e.event, e.env]),
    [
      ['site.dev-built', 'dev'],
      ['site.dev-built', 'dev'],
      ['request.applied', 'prod'],
      ['site.published', 'prod'],
      ['request.approved', 'prod'],
      ['request.created', 'prod'],
    ],
  );
  const newest = h.entries[0];
  assert.equal(newest.sha, DEV);
  assert.equal(newest.ref, null, 'a row recorded without a ref stays unknown');
  assert.equal(newest.publishedAt, null);
  assert.equal(newest.sourceHash, 'h1');
  assert.deepEqual(newest.prs, [{ number: 12, title: 'Add intro', sha: 'c1' }]);
  assert.deepEqual(newest.routes, ['/learn/intro/']);
  assert.equal(
    h.entries[1].routes,
    null,
    'the oldest dev build has no predecessor to compare with',
  );
  const pub = h.entries.find((e) => e.event === 'site.published');
  assert.equal(pub.tag, TAG);
  assert.equal(pub.sha, LIVE);
  assert.equal(pub.requestId, 'req-1');
  assert.equal(pub.approver.channel, 'msteams');

  const prod = await sr.history('acme', { env: 'prod' });
  assert.ok(prod.entries.every((e) => e.env === 'prod'));
  assert.equal(prod.entries.length, 4);
  const dev = await sr.history('acme', { env: 'dev', route: '/learn/intro/' });
  assert.deepEqual(
    dev.entries.map((e) => e.sourceHash),
    ['h1'],
  );
  await assert.rejects(
    () => sr.history('acme', { env: 'staging' }),
    (e) => e.status === 400,
  );
});

test('history clock for site.dev-built is builtAt, with ref and publishedAt, even when the row was written hours later', async () => {
  const audit = historyAudit();
  audit.events.push({
    id: 'late',
    ts: '2026-10-22T23:56:41.000Z',
    slug: 'acme',
    event: 'site.dev-built',
    actor: 'control-api',
    subject: 'h-late',
    data: {
      sourceHash: 'h-late',
      source: {
        sha: 'a'.repeat(40),
        ref: 'site-preview/acme',
        publishedAt: '2026-10-22T16:00:00Z',
      },
      builtAt: '2026-10-22T16:00:29.000Z',
    },
  });
  const { sr } = make({ audit });
  const h = await sr.history('acme', { env: 'dev' });
  const late = h.entries[0];
  assert.equal(late.sourceHash, 'h-late');
  assert.equal(
    late.ts,
    '2026-10-22T16:00:29.000Z',
    'the displayed time is the build, not the read at 23:56Z',
  );
  assert.equal(late.ref, 'site-preview/acme');
  assert.equal(late.publishedAt, '2026-10-22T16:00:00Z');
  assert.equal(late.builtAt, '2026-10-22T16:00:29.000Z');
});

test('compare returns changed routes and PRs between two SHAs; bad sha is 400', async () => {
  const { sr } = make();
  const c = await sr.compare('acme', LIVE, DEV);
  assert.equal(c.status, 'ahead');
  assert.deepEqual(
    c.changedRoutes.map((r) => r.route),
    ['/blog/hello/', '/learn/intro/', '/media/logo.png'],
  );
  assert.deepEqual(
    c.prs.map((p) => p.number),
    [11, 12],
  );
  await assert.rejects(
    () => sr.compare('acme', 'nope', DEV),
    (e) => e.status === 400,
  );
  await assert.rejects(
    () => sr.compare('acme', LIVE, MAIN),
    (e) => e.status === 404,
  );
});

test('objects get + objectValue: JSON and text by content type, 404 -> null, other errors throw with status; identity bearer', async () => {
  const seen = [];
  const answers = {
    'website/dev/.manifest.json': () =>
      new Response(JSON.stringify({ sourceHash: 'h1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    'website/notes.txt': () =>
      new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }),
    'website/missing.json': () => new Response('{"error":{}}', { status: 404 }),
    'website/denied.json': () => new Response('{"error":{}}', { status: 403 }),
  };
  const objects = createObjects({
    token: async () => 'tok',
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      const name = decodeURIComponent(new URL(url).pathname.split('/o/')[1]);
      return answers[name]();
    },
  });
  const get = async (name) => objectValue(await objects.get(`gs://p-acme-docs/${name}`));
  assert.deepEqual(await get('website/dev/.manifest.json'), { sourceHash: 'h1' });
  assert.equal(await get('website/notes.txt'), 'hello');
  assert.equal(await get('website/missing.json'), null);
  await assert.rejects(
    () => get('website/denied.json'),
    (e) => e.status === 403,
  );
  assert.equal(
    seen[0].url,
    'https://storage.googleapis.com/storage/v1/b/p-acme-docs/o/website%2Fdev%2F.manifest.json?alt=media',
  );
  assert.equal(seen[0].auth, 'Bearer tok');
});

test('site review reads az:// docs containers through Blob REST with the same results', async () => {
  const s = await fakeStorage();
  try {
    const objects = createObjects({
      token: async () => 'test-token',
      blobEndpoint: s.blobEndpoint,
    });
    await objects.put(
      'az://stax1hub/acme-docs/website/dev/.manifest.json',
      JSON.stringify({ sourceHash: 'h1', builtAt: '2026-09-29T12:00:00.000Z' }),
      { contentType: 'application/json' },
    );
    const sr = new SiteReview({
      objects,
      audit: new FakeAudit(),
      bucketTemplate: 'az://stax1hub/{slug}-docs',
      now: () => NOW,
    });
    assert.equal(sr.enabled, true);
    assert.deepEqual(await sr.readJson('acme', SITE_OBJECTS.devManifest), {
      sourceHash: 'h1',
      builtAt: '2026-09-29T12:00:00.000Z',
    });
    assert.equal(await sr.readJson('acme', SITE_OBJECTS.prodManifest), null);
    assert.equal(s.requests.at(-1).path, '/blob/stax1hub/acme-docs/website/prod/.manifest.json');
  } finally {
    await s.close();
  }
});

test('routes: tenant token reads its own site review (all four routes); another tenant gets 403; unconfigured is 503; human routes are tenant-bound', async () => {
  const acme = mintTenantToken('acme');
  const other = mintTenantToken('other');
  const { sr } = make();
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const lookupTenantToken = async (h) =>
    h === acme.hash
      ? { id: 't1', slug: 'acme' }
      : h === other.hash
        ? { id: 't2', slug: 'other' }
        : null;
  const serve = async (sitereview, fn) => {
    const router = buildRouter({
      tenants,
      directives: {},
      telemetry: {},
      requests: {},
      tokens: {},
      audit: new FakeAudit(),
      breakglass: {},
      sitereview,
    });
    const server = createServer(
      createHandler({
        router,
        authenticator: createAuthenticator({ hubToken: 'H'.repeat(48), lookupTenantToken }),
        readiness: async () => true,
      }),
    );
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
      server.close();
    }
  };
  const get = (base, path, tok) =>
    fetch(base + path, { headers: { authorization: `Bearer ${tok.token}` } });
  await serve(sr, async (base) => {
    let res = await get(base, '/api/tenants/acme/site-review', acme);
    assert.equal(res.status, 200);
    const own = await res.json();
    assert.equal(own.candidate.sha, DEV);
    assert.equal(own.approveLinks, null);
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    res = await get(base, '/api/tenants/acme/site-review/compare?a=' + LIVE + '&b=' + DEV, acme);
    assert.equal(res.status, 200);
    res = await get(base, '/api/tenants/acme/site-review/history?env=prod', acme);
    assert.equal(res.status, 200);
    for (const path of [
      '/api/tenants/acme/site-review',
      '/api/tenants/acme/site-review/inventory',
      '/api/tenants/acme/site-review/history',
      `/api/tenants/acme/site-review/compare?a=${LIVE}&b=${DEV}`,
    ]) {
      res = await get(base, path, other);
      assert.equal(res.status, 403, path);
    }
  });
  await serve(null, async (base) => {
    assert.equal((await get(base, '/api/tenants/acme/site-review', acme)).status, 503);
  });
  for (const p of ['', '/inventory', '/history', '/compare'])
    assert.equal(HUMAN_ROUTES[`GET /api/tenants/:slug/site-review${p}`], 'tenant');
});

test('SITE_BUCKET_TEMPLATE defaults to the audit template with -docs and must contain {slug}', () => {
  const base = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  assert.equal(loadConfig(base).siteBucketTemplate, 'proj-{slug}-docs');
  assert.equal(
    loadConfig({ ...base, SITE_BUCKET_TEMPLATE: 'x-{slug}-web' }).siteBucketTemplate,
    'x-{slug}-web',
  );
  assert.equal(loadConfig({ ...base, AUDIT_BUCKET_TEMPLATE: '' }).siteBucketTemplate, '');
  assert.throws(() => loadConfig({ ...base, SITE_BUCKET_TEMPLATE: 'fixed' }), ConfigError);
  assert.equal(loadConfig(base).siteDevWatchSeconds, 60);
  assert.equal(loadConfig({ ...base, SITE_DEV_WATCH_SECONDS: '15' }).siteDevWatchSeconds, 15);
  assert.equal(loadConfig({ ...base, SITE_DEV_WATCH_SECONDS: '1' }).siteDevWatchSeconds, 15);
});

test('AuditStream.list eventPrefix filters with LIKE on the literal prefix', async () => {
  const seen = [];
  const audit = new AuditStream({
    pool: {
      query: async (sql, args) => {
        seen.push({ sql, args });
        return { rows: [] };
      },
    },
    objects: null,
    bucketTemplate: '',
  });
  await audit.list('acme', { eventPrefix: 'request.', limit: 50 });
  assert.match(seen[0].sql, /event LIKE \$3/);
  assert.deepEqual(seen[0].args, ['acme', 50, 'request.%']);
});

// ---- reconcile (WR07-WR11): production verify, devBuild routes, .astro titles ----

test('prod.verify passes when the public manifest serves the release sha and / answers; no credentials, 10 s timeout', async () => {
  const fetch = publicSite();
  const { sr } = make({ fetch });
  const s = await sr.status('acme');
  assert.deepEqual(s.prod.verify, {
    result: 'pass',
    at: new Date(NOW).toISOString(),
    detail: null,
    servedSha: LIVE,
  });
  assert.deepEqual(
    fetch.calls.map((c) => c.url),
    ['https://www.acme.example.test/.manifest.json', 'https://www.acme.example.test/'],
  );
  for (const c of fetch.calls) {
    assert.equal(c.init.credentials, 'omit');
    assert.equal(c.init.headers?.authorization, undefined);
    assert.ok(c.init.signal, 'every public fetch has an abort signal (timeout)');
  }
  await sr.status('acme');
  assert.equal(fetch.calls.length, 2, 'cached with the status');
});

test('prod.verify fails with detail on a different served sha, a non-200 manifest, non-JSON, a failing / or a network error', async () => {
  const cases = [
    [publicSite({ sha: DEV }), /serves 22222222.*expected 11111111/],
    [publicSite({ manifestStatus: 404 }), /HTTP 404/],
    [publicSite({ body: '<html>' }), /not JSON/],
    [publicSite({ rootStatus: 503 }), /\/ answered HTTP 503/],
    [publicSite({ throws: new Error('ECONNREFUSED') }), /ECONNREFUSED/],
  ];
  for (const [fetch, re] of cases) {
    const { sr } = make({ fetch });
    const v = (await sr.status('acme')).prod.verify;
    assert.equal(v.result, 'fail', String(re));
    assert.match(v.detail, re);
  }
  const { sr } = make({ fetch: publicSite({ sha: DEV }) });
  assert.equal((await sr.status('acme')).prod.verify.servedSha, DEV);
});

test('prod.verify is unknown when there is no production release', async () => {
  const gcp = new FakeObjects();
  gcp.store = objects();
  delete gcp.store[`${BUCKET}/website/prod/.manifest.json`];
  delete gcp.store[`${BUCKET}/website/release.json`];
  const fetch = publicSite();
  const { sr } = make({ gcp, fetch });
  const v = (await sr.status('acme')).prod.verify;
  assert.equal(v.result, 'unknown');
  assert.equal(v.servedSha, null);
  assert.equal(fetch.calls.length, 0);
});

test('inventory: .astro pages get a heuristic title from the first <h1> or a title= prop; front matter titles are labelled', async () => {
  const github = inventoryGithub();
  github.tree.push({ path: 'site/pages/pricing.astro' });
  github.files['site/pages/learn/intro.astro'] =
    '---\nimport Base from "../../layouts/Base.astro";\n---\n<Base title="Learn the basics">\n  <h1 class="x">Intro <em>to</em> energy</h1>\n</Base>\n';
  github.files['site/pages/pricing.astro'] = "---\n---\n<Base title={'Pricing plans'} />\n";
  const { sr } = make({ github });
  const inv = await sr.inventory('acme', {});
  const by = Object.fromEntries(inv.rows.map((r) => [r.path, r]));
  assert.equal(by['site/pages/learn/intro.astro'].title, 'Intro to energy');
  assert.equal(by['site/pages/learn/intro.astro'].titleSource, 'heuristic');
  assert.equal(by['site/pages/pricing.astro'].title, 'Pricing plans');
  assert.equal(by['site/pages/pricing.astro'].titleSource, 'heuristic');
  assert.equal(by['site/blog/hello.mdx'].titleSource, 'front-matter');
  assert.equal(by['site/blog/pr-only.mdx'].titleSource, null);
});

test('a failed dev build is visible: dev.status failed, the attempted sha, a bounded redacted error tail, and a warning', async () => {
  const gcp = new FakeObjects();
  const tail = [
    ...Array.from({ length: 60 }, (_, i) => `out ${i}`),
    '[vite]: Rollup failed to resolve import "./review-set.json" from "src/components/home/Nav.astro"',
    'remote https://bot:s3cretpassw0rd@github.com/x failed',
  ];
  gcp.store = objects({
    devManifest: {
      failed: {
        status: 'failed',
        at: '2026-09-29T11:30:00.000Z',
        sourceHash: 'h2',
        sha: '9'.repeat(40),
        ref: 'site-preview/acme',
        reason: 'astro build exited 1: Rollup failed to resolve import "./review-set.json"',
        errorTail: tail,
      },
    },
  });
  const { sr } = make({ gcp });
  const s = await sr.status('acme');
  assert.equal(s.dev.status, 'failed');
  assert.equal(s.dev.manifest.source.sha, DEV, 'the served commit is unchanged');
  const f = s.dev.manifest.failed;
  assert.equal(f.status, 'failed');
  assert.equal(f.sha, '9'.repeat(40));
  assert.equal(f.ref, 'site-preview/acme');
  assert.equal(f.at, '2026-09-29T11:30:00.000Z');
  assert.match(f.reason, /review-set\.json/);
  assert.ok(f.errorTail.length <= 40);
  assert.match(f.errorTail.at(-2), /review-set\.json/);
  assert.doesNotMatch(JSON.stringify(f), /s3cretpassw0rd/);
  assert.ok(
    s.warnings.some(
      (w) =>
        /last dev build failed/.test(w) && w.includes('99999999') && w.includes(DEV.slice(0, 8)),
    ),
    s.warnings.join(' | '),
  );
});

test('a dev build with no failure is dev.status built; a legacy failed record without status still reads as failed', async () => {
  const { sr } = make();
  const ok = await sr.status('acme');
  assert.equal(ok.dev.status, 'built');
  assert.equal(ok.dev.manifest.failed, null);
  const gcp = new FakeObjects();
  gcp.store = objects({
    devManifest: {
      failed: {
        at: '2026-09-29T11:30:00.000Z',
        sourceHash: 'h2',
        reason: 'astro build exited 1: boom',
      },
    },
  });
  const legacy = await make({ gcp }).sr.status('acme');
  assert.equal(legacy.dev.status, 'failed');
  assert.deepEqual(legacy.dev.manifest.failed.errorTail, []);
  assert.equal(legacy.dev.manifest.failed.sha, null);
  const none = new FakeObjects();
  none.store = {};
  assert.equal(
    (await make({ gcp: none, github: statusGithub({ compares: {} }) }).sr.status('acme')).dev
      .status,
    'none',
  );
});

test('candidate.onMain: a dev build from a preview branch commit that is not on main is flagged, with the ref, ahead/behind counts, and warns', async () => {
  const github = statusGithub();
  github.compares[`${DEV}...${MAIN}`] = {
    status: 'diverged',
    aheadBy: 3,
    behindBy: 2,
    commits: [],
  };
  const { sr } = make({ github });
  const s = await sr.status('acme');
  assert.equal(s.candidate.onMain, false);
  assert.equal(s.candidate.ref, 'refs/heads/main');
  // User orientation (dev against main): aheadBy counts the dev-only commits (GitHub behind_by), behindBy the main-only ones.
  assert.equal(s.candidate.aheadBy, 2);
  assert.equal(s.candidate.behindBy, 3);
  assert.ok(
    s.warnings.some((w) => /not on main/.test(w)),
    'names the reason',
  );
});

test('candidate.onMain: true when main is ahead of or equal to the dev commit; null when the compare is unknown', async () => {
  let github = statusGithub();
  github.compares[`${DEV}...${MAIN}`] = { status: 'ahead', commits: [{ sha: MAIN }] };
  let s = await make({ github }).sr.status('acme');
  assert.equal(s.candidate.onMain, true);
  github = statusGithub({ heads: { main: DEV } });
  s = await make({ github }).sr.status('acme');
  assert.equal(s.candidate.onMain, true, 'dev built from main head');
  s = await make({ github: statusGithub() }).sr.status('acme');
  assert.equal(s.candidate.onMain, null, 'compare unknown');
  assert.deepEqual(s.warnings, []);
});

test('pending prefers the request for the served dev commit over an older stuck one (superseded)', async () => {
  const OLD = 'a'.repeat(40);
  const stuck = {
    id: 'req-old',
    slug: 'acme',
    kind: 'site-publish',
    status: 'needs-human',
    payload: { sha: OLD },
    createdAt: '2026-09-29T08:00:00Z',
  };
  let s = await make({ requests: fakeRequests([stuck, PENDING]) }).sr.status('acme');
  assert.equal(
    s.pending.id,
    'req-2',
    'the request for the dev commit wins even when listed after the stuck one',
  );
  s = await make({ requests: fakeRequests([stuck]) }).sr.status('acme');
  assert.equal(
    s.pending.id,
    'req-old',
    'with no request for the dev commit, the newest pending one is shown',
  );
});

test('a waiting row whose sha already ships in production does not hold the slot; the queue and the stale rows are reported', async () => {
  const NEXT = '6'.repeat(40);
  const shipped = {
    id: 'req-live',
    slug: 'acme',
    kind: 'site-publish',
    status: 'open',
    payload: { sha: LIVE },
    createdAt: '2026-09-27T10:28:00Z',
  };
  const next = {
    id: 'req-next',
    slug: 'acme',
    kind: 'site-publish',
    status: 'needs-human',
    payload: { sha: NEXT },
    createdAt: '2026-09-30T09:00:00Z',
  };
  let s = await make({ requests: fakeRequests([shipped, next]) }).sr.status('acme');
  assert.equal(
    s.pending.id,
    'req-next',
    'the live-sha row does not fill the slot once the older request closes',
  );
  assert.deepEqual(
    s.waiting.map((w) => w.id),
    ['req-next'],
  );
  assert.deepEqual(
    s.staleWaiting.map((w) => w.id),
    ['req-live'],
  );
  assert.deepEqual(s.staleWaiting[0], {
    id: 'req-live',
    status: 'open',
    sha: LIVE,
    createdAt: '2026-09-27T10:28:00Z',
  });
  // Only the stale row open: no pending, and the queue is empty (the row is never auto-closed).
  s = await make({ requests: fakeRequests([shipped]) }).sr.status('acme');
  assert.equal(s.pending, null);
  assert.deepEqual(s.waiting, []);
  assert.deepEqual(
    s.staleWaiting.map((w) => w.id),
    ['req-live'],
  );
});

test('inventory: an expired cache entry is served at once and refreshed in the background (stale-while-revalidate)', async () => {
  const github = inventoryGithub();
  const { sr, clock } = make({ github });
  const first = await sr.inventory('acme', {});
  const n = first.rows.length;
  github.tree.push({ path: 'site/blog/added.mdx' });
  github.files['site/blog/added.mdx'] = '---\ntitle: Added\npubDate: 2026-09-01\n---\n';
  clock.t += 65_000;
  const stale = await sr.inventory('acme', {});
  assert.equal(stale.rows.length, n, 'the expired value is returned without waiting for GitHub');
  await sr.settle();
  const fresh = await sr.inventory('acme', {});
  assert.equal(fresh.rows.length, n + 1, 'the background refresh landed');
  clock.t += 11 * 60_000;
  github.tree.push({ path: 'site/blog/added2.mdx' });
  github.files['site/blog/added2.mdx'] = '---\ntitle: Added 2\npubDate: 2026-09-01\n---\n';
  const old = await sr.inventory('acme', {});
  assert.equal(
    old.rows.length,
    n + 2,
    'a value older than ten TTLs is recomputed inline, never served',
  );
});

test('inventory reads front matter and open-PR files in parallel, bounded', async () => {
  const github = inventoryGithub();
  let inFlight = 0;
  let maxInFlight = 0;
  const slow =
    (fn) =>
    async (...a) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 2));
      try {
        return await fn(...a);
      } finally {
        inFlight -= 1;
      }
    };
  github.getFile = slow(github.getFile.bind(github));
  github.pullRequestFiles = slow(github.pullRequestFiles.bind(github));
  const { sr } = make({ github });
  const inv = await sr.inventory('acme', {});
  assert.equal(inv.rows.length, 8);
  assert.ok(maxInFlight >= 2, `reads overlap (max in flight ${maxInFlight})`);
  assert.ok(maxInFlight <= 8, 'bounded concurrency');
});

test('candidate.prs: a PR whose head is the dev commit counts even when its merge commit is outside the compare range (preview branch tip)', async () => {
  const github = statusGithub();
  github.compares[`${LIVE}...${DEV}`].commits.push({
    sha: DEV,
    message: 'site(about): link the Learning Hub',
    date: '2026-09-29T11:00:00Z',
  });
  github.merged.push({
    number: 31,
    title: 'About links the Learning Hub',
    author: 'casey',
    mergedAt: '2026-09-29T11:00:00Z',
    url: 'https://github.com/x/pull/31',
    mergeCommit: 'm-outside',
    headSha: DEV,
  });
  github.prFiles[31] = ['site/pages/about.astro'];
  const s = await make({ github }).sr.status('acme');
  assert.deepEqual(
    s.candidate.prs.map((p) => p.number),
    [12, 31],
  );
  assert.deepEqual(s.candidate.prs[1].routes, ['/about/']);
});

test('prodVerify: a served-sha mismatch within VERIFY_SETTLE_MS of builtAt is pending, after it is fail', async () => {
  const want = 'a'.repeat(40);
  const old = 'b'.repeat(40);
  const built = Date.parse('2026-10-07T13:55:00.000Z');
  let t = built + 30_000;
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  const fetchImpl = async (url) => ({
    status: 200,
    text: async () => JSON.stringify({ source: { sha: old } }),
    body: { cancel: async () => {} },
  });
  const sr = new SiteReview({
    objects: {},
    audit: { write: async () => {} },
    now: () => t,
    fetch: fetchImpl,
  });
  const prod = {
    url: 'https://example.test',
    manifest: { source: { sha: want }, builtAt: new Date(built).toISOString() },
  };
  const p = await sr.prodVerify(prod);
  assert.equal(p.result, 'pending');
  assert.equal(p.servedSha, old);
  t = built + VERIFY_SETTLE_MS + 1;
  assert.equal((await sr.prodVerify(prod)).result, 'fail');
});

test('stale: main ahead of the dev commit with no site-route changes is not stale; a site-route change is', async () => {
  const quiet = statusGithub();
  quiet.compares[`${DEV}...${MAIN}`] = {
    status: 'ahead',
    files: [{ filename: 'README.md', status: 'modified' }],
    commits: [],
  };
  const a = await make({ github: quiet }).sr.status('acme');
  assert.equal(a.candidate.onMain, true);
  assert.equal(a.stale, false, 'README-only main commit does not make the dev build stale');
  const busy = statusGithub();
  busy.compares[`${DEV}...${MAIN}`] = {
    status: 'ahead',
    files: [{ filename: 'site/blog/new.mdx', status: 'added' }],
    commits: [],
  };
  assert.equal((await make({ github: busy }).sr.status('acme')).stale, true);
});

test('approveLinks: https Pulse URLs for publish and rollback, or null when the template cannot be a link', async () => {
  const publish = 'https://pulse.example.test/acme/website/publish/link?intent=publish';
  const rollback = 'https://pulse.example.test/acme/website/publish/link?intent=rollback';
  assert.deepEqual(approveLinksFor('https://pulse.example.test/{slug}/', 'acme'), {
    publish,
    rollback,
  });
  for (const link of [publish, rollback]) {
    const u = new URL(link);
    assert.equal(u.protocol, 'https:');
    assert.equal(u.searchParams.get('token'), null);
    assert.equal(u.searchParams.get('nonce'), null);
    assert.equal(u.searchParams.get('confirmation'), null);
    assert.equal(u.searchParams.get('confirmationId'), null);
  }
  assert.equal(approveLinksFor('', 'acme'), null);
  assert.equal(approveLinksFor('   ', 'acme'), null);
  assert.equal(approveLinksFor('http://pulse.example.test/{slug}', 'acme'), null);
  assert.equal(approveLinksFor('https://user:secret@pulse.example.test/{slug}', 'acme'), null);
  assert.equal(approveLinksFor('https://pulse.example.test/{slug}/{namespace}', 'acme'), null);
  assert.equal(approveLinksFor('https://pulse.example.test/{slug}?ticket=1', 'acme'), null);
  assert.equal(approveLinksFor('not a url', 'acme'), null);

  const { sr } = make({ pulseUrlTemplate: 'https://pulse.example.test/{slug}/' });
  const s = await sr.status('acme');
  assert.deepEqual(s.approveLinks, { publish, rollback });

  const acme = mintTenantToken('acme');
  const other = mintTenantToken('other');
  const tenants = {
    mustExist: async (slug) => ({ slug }),
    list: async () => [],
    get: async (slug) => ({ slug }),
  };
  const lookupTenantToken = async (h) =>
    h === acme.hash
      ? { id: 't1', slug: 'acme' }
      : h === other.hash
        ? { id: 't2', slug: 'other' }
        : null;
  const router = buildRouter({
    tenants,
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: new FakeAudit(),
    breakglass: {},
    sitereview: sr,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator: createAuthenticator({ hubToken: 'H'.repeat(48), lookupTenantToken }),
      readiness: async () => true,
    }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (path, tok) =>
      fetch(base + path, { headers: { authorization: `Bearer ${tok.token}` } });
    const own = await get('/api/tenants/acme/site-review', acme);
    assert.equal(own.status, 200);
    assert.deepEqual((await own.json()).approveLinks, { publish, rollback });
    const denied = await get('/api/tenants/acme/site-review', other);
    assert.equal(denied.status, 403);
  } finally {
    server.close();
  }
});

test('status exposes activePublish for unverified recent releases and clears it once prod is verified live or stale', async () => {
  const TARGET_SHA = '7'.repeat(40);
  const nowMs = Date.parse('2026-12-19T18:00:00Z');
  const recentApplied = {
    id: 'req-active',
    slug: 'acme',
    kind: 'site-publish',
    status: 'applied',
    payload: { sha: TARGET_SHA },
    appliedAt: '2026-12-19T17:45:00Z',
    createdAt: '2026-12-19T17:44:00Z',
  };
  const oldApplied = {
    id: 'req-old',
    slug: 'acme',
    kind: 'site-publish',
    status: 'applied',
    payload: { sha: TARGET_SHA },
    appliedAt: '2026-12-19T14:00:00Z',
    createdAt: '2026-12-19T13:59:00Z',
  };
  const approvedRow = {
    id: 'req-approved',
    slug: 'acme',
    kind: 'site-publish',
    status: 'approved',
    payload: { sha: TARGET_SHA },
    updatedAt: '2026-12-19T12:00:00Z',
    createdAt: '2026-12-19T11:59:00Z',
  };

  // Recently applied, prod still serves LIVE (not TARGET_SHA) -> activePublish populated.
  const s1 = await make({
    clock: { t: nowMs },
    requests: fakeRequests([recentApplied]),
  }).sr.status('acme');
  assert.equal(s1.activePublish?.id, 'req-active');

  // Recently applied, prod verified live at TARGET_SHA -> activePublish is null.
  const s2 = await make({
    clock: { t: nowMs },
    requests: fakeRequests([
      {
        ...recentApplied,
        payload: { sha: LIVE },
      },
    ]),
  }).sr.status('acme');
  assert.equal(s2.activePublish, null);

  // Applied more than 2h ago -> activePublish is null.
  const s3 = await make({
    clock: { t: nowMs },
    requests: fakeRequests([oldApplied]),
  }).sr.status('acme');
  assert.equal(s3.activePublish, null);

  // Approved (not yet applied) -> activePublish populated even if older than 2h.
  const s4 = await make({
    clock: { t: nowMs },
    requests: fakeRequests([approvedRow]),
  }).sr.status('acme');
  assert.equal(s4.activePublish?.id, 'req-approved');
});
