/** A read-model answer shaped like plan 2.2 `GET /api/tenants/:slug/site-review`. */
export const STATUS_FIXTURE = {
  dev: {
    status: 'built',
    url: 'https://site-dev.sample.example.test',
    manifest: {
      builtAt: '2026-09-29T10:00:00Z',
      sourceHash: 'h-dev-1',
      source: {
        sha: 'abc1234def5678abc1234def5678abc1234def56',
        ref: 'main',
        publishedAt: '2026-09-29T09:58:00Z',
      },
      checks: {
        internalLinks: { broken: [] },
        assets: { missing: [] },
        robots: { noindexRoutes: [] },
        canonical: { mismatches: [] },
        ranAt: '2026-09-29T10:00:00Z',
      },
      nextScheduledAt: null,
    },
    sourceJson: { sha: 'abc1234def5678abc1234def5678abc1234def56', ref: 'main' },
  },
  prod: {
    url: 'https://www.sample.example.test',
    manifest: {
      builtAt: '2026-09-20T08:00:00Z',
      sourceHash: 'h-prod-1',
      source: { sha: '0000111122223333444455556666777788889999' },
      release: { tag: 'site-v00001111-r1', sha: '0000111122223333444455556666777788889999' },
    },
    release: {
      tag: 'site-v00001111-r1',
      sha: '0000111122223333444455556666777788889999',
      publishedAt: '2026-09-20T07:59:00Z',
    },
  },
  pending: null,
  live: { sha: '0000111122223333444455556666777788889999', tag: 'site-v00001111-r1' },
  candidate: {
    sha: 'abc1234def5678abc1234def5678abc1234def56',
    changedRoutes: [
      '/blog/hello/',
      { route: '/about/', path: 'site/pages/about.astro', kind: 'page' },
      { path: 'site/media/logo.png', kind: 'asset' },
    ],
    prs: [
      {
        number: 12,
        title: 'Hello post',
        url: 'https://github.com/o/sample-content/pull/12',
        author: 'engineering-bot',
        mergedAt: '2026-09-29T09:58:00Z',
      },
    ],
  },
  publishers: ['Casey@Example.test'],
  frozen: false,
  dailyRemaining: 3,
  stale: false,
};

/** A failed attempt preserves the manifest identity of the build still being served. */
export const FAILED_STATUS_FIXTURE = {
  ...STATUS_FIXTURE,
  dev: {
    ...STATUS_FIXTURE.dev,
    status: 'failed',
    manifest: {
      ...STATUS_FIXTURE.dev.manifest,
      failed: {
        status: 'failed',
        sha: 'deadbeef12345678901234567890123456789012',
        reason: 'Build failed: <script>alert("reason")</script> [redacted:github-token]',
        errorTail: [
          '<img src=x onerror="alert(1)">',
          'token=[redacted:generic-secret]',
          'Error: missing import',
        ],
      },
    },
  },
};

/** Older records know a failure happened but have no attempted SHA or tail. */
export const LEGACY_FAILED_STATUS_FIXTURE = {
  ...STATUS_FIXTURE,
  dev: {
    ...STATUS_FIXTURE.dev,
    status: undefined,
    manifest: { ...STATUS_FIXTURE.dev.manifest, failed: { at: '2026-09-29T11:00:00Z' } },
  },
};
