import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlApiClient } from '../control-api';
import {
  normalizeSiteChangedRoutes,
  normalizeSiteHistoryEntry,
  normalizeSiteReviewCompare,
  normalizeSiteReviewHistory,
  normalizeSiteReviewInventory,
  normalizeSiteReviewStatus,
} from '../control-api-types';

import {
  FAILED_STATUS_FIXTURE,
  LEGACY_FAILED_STATUS_FIXTURE,
  STATUS_FIXTURE,
} from './fixtures/site-review';

describe('site-review status normalizer (plan 2.2)', () => {
  it('preserves API failure diagnostics separately from served identity and bounds the tail', () => {
    const s = normalizeSiteReviewStatus(FAILED_STATUS_FIXTURE);
    expect(s.dev.status).toBe('failed');
    expect(s.dev.manifest?.failed?.sha).toBe(FAILED_STATUS_FIXTURE.dev.manifest.failed.sha);
    expect(s.dev.manifest?.source?.sha).toBe(STATUS_FIXTURE.dev.manifest.source.sha);
    const bounded = normalizeSiteReviewStatus({
      dev: {
        status: {},
        manifest: {
          failed: {
            sha: {},
            reason: 'r'.repeat(2000),
            errorTail: [
              null,
              {},
              // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
              ...Array.from({ length: 100 }, (_, i) => `${i}:` + 'x'.repeat(600)),
            ],
          },
        },
      },
    });
    expect(bounded.dev.status).toBeNull();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const failed = bounded.dev.manifest!.failed!;
    expect(failed.sha).toBeNull();
    expect(failed.reason).toHaveLength(1500);
    expect(failed.errorTail.length).toBeLessThanOrEqual(40);
    expect(failed.errorTail.join('\n').length).toBeLessThanOrEqual(4000);
    expect(failed.errorTail.at(-1)).toMatch(/^99:/);
    expect(
      normalizeSiteReviewStatus({ dev: { manifest: { failed: 'bad' } } }).dev.manifest?.failed,
    ).toBeNull();
    expect(normalizeSiteReviewStatus({}).dev.status).toBeNull();
    expect(normalizeSiteReviewStatus(STATUS_FIXTURE).dev.manifest?.failed).toBeNull();
  });
  it('keeps dev and prod identity, live, candidate and publishers', () => {
    const s = normalizeSiteReviewStatus(STATUS_FIXTURE);
    expect(s.dev.url).toBe('https://site-dev.sample.example.test');
    expect(s.dev.manifest?.source?.sha).toBe('abc1234def5678abc1234def5678abc1234def56');
    expect(s.dev.manifest?.builtAt).toBe('2026-09-29T10:00:00Z');
    expect(s.prod.release?.tag).toBe('site-v00001111-r1');
    expect(s.live).toEqual({
      sha: '0000111122223333444455556666777788889999',
      tag: 'site-v00001111-r1',
    });
    expect(s.candidate.prs[0]).toMatchObject({
      number: 12,
      url: 'https://github.com/o/sample-content/pull/12',
    });
    expect(s.publishers).toEqual(['casey@example.test']);
    expect(s.frozen).toBe(false);
    expect(s.dailyRemaining).toBe(3);
    expect(s.stale).toBe(false);
  });
  it('maps changed routes given as strings or objects; assets keep their path and have no route', () => {
    expect(normalizeSiteChangedRoutes(STATUS_FIXTURE.candidate.changedRoutes)).toEqual([
      { route: '/blog/hello/', path: null, kind: null },
      { route: '/about/', path: 'site/pages/about.astro', kind: 'page' },
      { route: null, path: 'site/media/logo.png', kind: 'asset' },
    ]);
  });
  it('treats unknown or missing fields defensively (never throws, labels unknown as null)', () => {
    const s = normalizeSiteReviewStatus({
      dev: { manifest: 'nope' },
      candidate: { changedRoutes: [null, 3, {}], prs: [{ url: 'javascript:alert(1)' }] },
      publishers: [1, 'a@b.test'],
    });
    expect(s.dev.url).toBeNull();
    expect(s.dev.manifest).toBeNull();
    expect(s.prod.manifest).toBeNull();
    expect(s.live).toEqual({ sha: null, tag: null });
    expect(s.candidate.changedRoutes).toEqual([]);
    expect(s.candidate.prs[0].url).toBeNull();
    expect(s.publishers).toEqual(['a@b.test']);
    expect(s.dailyRemaining).toBeNull();
    expect(normalizeSiteReviewStatus(null).pending).toBeNull();
    expect(normalizeSiteReviewStatus('x').stale).toBe(false);
  });
  it('refuses non-https dev and prod URLs so the page never links a javascript: or plain-http target', () => {
    const s = normalizeSiteReviewStatus({
      dev: { url: 'javascript:alert(1)' },
      prod: { url: 'http://www.sample.example.test' },
    });
    expect(s.dev.url).toBeNull();
    expect(s.prod.url).toBeNull();
  });
});

describe('site-review history, compare and inventory normalizers (tolerant of array or wrapped answers)', () => {
  it('history accepts an array or {entries}', () => {
    const e = { at: '2026-09-29T10:00:00Z', env: 'dev', event: 'site.dev-built', sha: 'abc1234' };
    expect(normalizeSiteReviewHistory([e]).entries).toHaveLength(1);
    expect(normalizeSiteReviewHistory({ entries: [e] }).entries[0]).toMatchObject({
      env: 'dev',
      sha: 'abc1234',
      event: 'site.dev-built',
      ref: null,
      publishedAt: null,
    });
    expect(normalizeSiteReviewHistory({ entries: 'x' }).entries).toEqual([]);
  });
  it('a dev build uses builtAt as the clock and keeps the source ref and publishedAt', () => {
    const e = normalizeSiteHistoryEntry({
      ts: '2026-10-22T23:56:41.000Z',
      event: 'site.dev-built',
      data: {
        builtAt: '2026-10-22T16:00:29.000Z',
        source: { sha: 'abc1234', ref: 'site-preview/acme', publishedAt: '2026-10-22T16:00:00Z' },
      },
    });
    expect(e).toMatchObject({
      at: '2026-10-22T16:00:29.000Z',
      sha: 'abc1234',
      ref: 'site-preview/acme',
      publishedAt: '2026-10-22T16:00:00Z',
      env: 'dev',
    });
  });
  it('compare returns changed routes', () => {
    expect(
      normalizeSiteReviewCompare({ a: 'aaaaaaa', b: 'bbbbbbb', changedRoutes: ['/x/'] }),
    ).toEqual({
      a: 'aaaaaaa',
      b: 'bbbbbbb',
      changedRoutes: [{ route: '/x/', path: null, kind: null }],
    });
  });
  it('inventory accepts {rows} or an array', () => {
    const row = {
      collection: 'blog',
      route: '/blog/a/',
      title: 'A',
      path: 'site/blog/a.mdx',
      state: 'live',
    };
    expect(normalizeSiteReviewInventory({ rows: [row] }).rows).toHaveLength(1);
    expect(normalizeSiteReviewInventory([row]).rows[0]).toMatchObject({
      collection: 'blog',
      path: 'site/blog/a.mdx',
      states: ['live'],
    });
  });
});

describe('ControlApiClient site-review reads (tenant token, plan 2.2 routes)', () => {
  function client(fetchImpl: typeof fetch) {
    return new ControlApiClient({
      baseUrl: 'http://control-api.test:8080',
      slug: 'sample',
      token: 'axt_sample_token',
      fetchImpl,
    });
  }
  it('GET /api/tenants/:slug/site-review, normalized', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe('http://control-api.test:8080/api/tenants/sample/site-review');
      return new Response(JSON.stringify(STATUS_FIXTURE), { status: 200 });
    }) as unknown as typeof fetch;
    const s = await client(fetchImpl).getSiteReviewStatus();
    expect(s.candidate.changedRoutes).toHaveLength(3);
  });
  it('inventory passes page groups as groups=<id>:<glob>, comma-separated', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = new URL(String(url));
      expect(u.pathname).toBe('/api/tenants/sample/site-review/inventory');
      expect(u.searchParams.get('groups')).toBe(
        'learn:site/pages/learn/**,legal:site/pages/legal/**',
      );
      return new Response(JSON.stringify({ rows: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await client(fetchImpl).getSiteReviewInventory([
      { id: 'learn', label: 'Learning Hub', glob: 'site/pages/learn/**' },
      { id: 'legal', label: 'Legal', glob: 'site/pages/legal/**' },
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it('history passes env and route filters; compare passes a and b', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify(urls.length === 1 ? { entries: [] } : { changedRoutes: [] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await client(fetchImpl).getSiteReviewHistory({ env: 'prod', route: '/blog/a/' });
    await client(fetchImpl).compareSiteReview('aaaaaaa', 'bbbbbbb');
    expect(urls[0]).toBe(
      'http://control-api.test:8080/api/tenants/sample/site-review/history?env=prod&route=%2Fblog%2Fa%2F',
    );
    expect(urls[1]).toBe(
      'http://control-api.test:8080/api/tenants/sample/site-review/compare?a=aaaaaaa&b=bbbbbbb',
    );
  });
});

// ---- BFF gate: /api/website/* (flag off -> 404, then any signed-in tenant user) ----
const authMock = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/auth', () => ({ auth: async () => authMock.session }));

describe('BFF /api/website/* gate', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    authMock.session = { user: { id: 'u1', email: 'casey@example.test', roles: ['pulse-viewer'] } };
  });
  it('answers 404 when the flag is off, before looking at the session', async () => {
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'false');
    vi.stubEnv('PULSE_MODULES', 'site');
    authMock.session = null;
    const { websiteGate } = await import('@/app/api/website/_guard');
    const g = await websiteGate();
    expect('response' in g && g.response.status).toBe(404);
  });
  it('answers 404 when the site module is off', async () => {
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'true');
    vi.stubEnv('PULSE_MODULES', 'planka');
    const { websiteGate } = await import('@/app/api/website/_guard');
    const g = await websiteGate();
    expect('response' in g && g.response.status).toBe(404);
  });
  it('requires a session (401) but no Pulse role: tenant realms grant none, and dev SSO admits any realm user', async () => {
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'true');
    vi.stubEnv('PULSE_MODULES', 'site');
    const { websiteGate, websiteFlagGate } = await import('@/app/api/website/_guard');
    authMock.session = null;
    let g = await websiteGate();
    expect('response' in g && g.response.status).toBe(401);
    authMock.session = { user: { id: 'u2', roles: [] } };
    g = await websiteGate();
    expect('user' in g).toBe(true);
    g = await websiteFlagGate();
    expect('user' in g).toBe(true);
    authMock.session = { user: { id: 'u3', roles: ['pulse-viewer'] } };
    g = await websiteGate();
    expect('user' in g).toBe(true);
  });
  it('website setup needs a signed-in user in setup mode, not pulse-admin', async () => {
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'true');
    vi.stubEnv('PULSE_MODULES', 'planka');
    vi.stubEnv('PULSE_SERVICE_URLS', '');
    const { websiteSetupGate } = await import('@/app/api/website/_guard');
    authMock.session = null;
    let g = await websiteSetupGate();
    expect('response' in g && g.response.status).toBe(401);
    authMock.session = { user: { id: 'u4', roles: [] } };
    g = await websiteSetupGate();
    expect('user' in g).toBe(true);
  });
});

describe('website format helpers', () => {
  it('routeUrl links only a known https base and an absolute route', async () => {
    const { routeUrl, shortSha, sameSha, formatWhen } = await import('../website/format');
    expect(routeUrl('https://site-dev.x.test/', '/blog/a/')).toBe(
      'https://site-dev.x.test/blog/a/',
    );
    expect(routeUrl(null, '/blog/a/')).toBeNull();
    expect(routeUrl('https://x.test', null)).toBeNull();
    expect(routeUrl('https://x.test', '//evil.test/')).toBeNull();
    expect(shortSha('abc1234def5678')).toBe('abc1234d');
    expect(shortSha(null)).toBe('unknown');
    expect(sameSha('abc1234', 'ABC1234def5678')).toBe(true);
    expect(sameSha('abc1234', 'abc1235')).toBe(false);
    expect(sameSha(null, 'abc1234')).toBe(false);
    expect(formatWhen('2026-09-29T10:00:00Z')).toBe('2026-09-29 10:00 UTC');
    expect(formatWhen('nope')).toBe('unknown');
  });
});

describe('Website page panels (server render)', () => {
  it('shows dev and prod identity, changed routes with dev links and PR links', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { IdentityPanels, ChangesPanel } = await import('@/app/website/website-review');
    const s = normalizeSiteReviewStatus(STATUS_FIXTURE);
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(IdentityPanels, { status: s }),
        createElement(ChangesPanel, { status: s }),
      ),
    );
    expect(html).toContain('site-dev.sample.example.test');
    expect(html).toContain('abc1234d');
    expect(html).toContain('site-v00001111-r1');
    expect(html).toContain('href="https://site-dev.sample.example.test/blog/hello/"');
    expect(html).toContain('href="https://github.com/o/sample-content/pull/12"');
    expect(html).toContain('site/media/logo.png');
    expect(html).not.toContain('href="https://site-dev.sample.example.test/site/media');
  });
  it.each([
    ['failed', FAILED_STATUS_FIXTURE],
    ['successful', STATUS_FIXTURE],
    ['legacy', LEGACY_FAILED_STATUS_FIXTURE],
  ])(
    'renders %s build identity without confusing attempted and served commits',
    async (kind, fixture) => {
      const { renderToStaticMarkup } = await import('react-dom/server');
      const { createElement } = await import('react');
      const { IdentityPanels } = await import('@/app/website/website-review');
      const html = renderToStaticMarkup(
        createElement(IdentityPanels, { status: normalizeSiteReviewStatus(fixture) }),
      );
      expect(html).toMatch(/Currently served commit<\/dt><dd[^>]*>abc1234d<\/dd>/);
      if (kind === 'successful') {
        expect(html).toMatch(/Build status<\/dt><dd[^>]*>built<\/dd>/);
        expect(html).not.toContain('Failed attempted commit');
        expect(html).not.toContain('Error tail');
      } else {
        expect(html).toContain('The last build attempt failed');
        if (kind === 'failed') {
          expect(html).toMatch(/Build status<\/dt><dd[^>]*>failed<\/dd>/);
          expect(html).toMatch(/Failed attempted commit<\/dt><dd[^>]*>deadbeef<\/dd>/);
          expect(html).toContain('&lt;script&gt;');
          expect(html).toContain('&lt;img');
          expect(html).not.toContain('<script>');
          expect(html).not.toContain('<img');
          expect(html).toContain('[redacted:github-token]');
          expect(html).toContain('token=[redacted:generic-secret]');
          expect(html).toContain('Error: missing import');
        } else {
          expect(html).toContain('Build failure reason unavailable.');
          expect(html).not.toContain('Error tail');
          expect(html).not.toContain('deadbeef');
        }
      }
    },
  );

  it('does not claim a previous build exists when the first attempt failed', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { IdentityPanels } = await import('@/app/website/website-review');
    const status = normalizeSiteReviewStatus({
      dev: { status: 'failed', manifest: { failed: { sha: 'deadbeef' } } },
    });
    const html = renderToStaticMarkup(createElement(IdentityPanels, { status }));
    expect(html).toContain('No served commit is reported.');
    expect(html).not.toContain('still serves the previous build');
    expect(html).toContain('deadbeef');
  });

  it('says unknown instead of guessing when the read model is empty', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { IdentityPanels } = await import('@/app/website/website-review');
    const html = renderToStaticMarkup(
      createElement(IdentityPanels, { status: normalizeSiteReviewStatus({}) }),
    );
    expect(html).toContain('unknown');
    expect(html).toContain('No site-publish request is waiting.');
  });
});
