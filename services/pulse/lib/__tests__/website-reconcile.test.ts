/**
 * WR07-WR11 reconcile: Pulse reads the JSON the Control API read model
 * (services/control-api/src/sitereview.js) actually builds. The fixtures here
 * are shaped exactly like computeStatus / computeInventory / history output.
 */

import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ControlApiRequest,
  normalizeSiteReviewHistory,
  normalizeSiteReviewInventory,
  normalizeSiteReviewStatus,
} from '../control-api-types';
import { isFeatureEnabled, isGatedPath, websiteMode } from '../modules';
import { buildNavItems } from '../nav';
import { rowLinks } from '../website/inventory';
import { publishState } from '../website/publish-status';
import { readiness } from '../website/readiness';
import { STEPUP_COOKIE, type StepupCookie, sealStepup, unsealStepup } from '../website/stepup';
import { annotateTimeline } from '../website/timeline';

const LIVE = '1'.repeat(40);
const DEV = '2'.repeat(40);
const MAIN = '3'.repeat(40);
const TAG = 'site-v11111111-r1';
const SECRET = 'test-secret-for-the-stepup-seal-0123456789';

/** sitereview.js computeStatus output. */
const API_STATUS = {
  slug: 'sample',
  dev: {
    url: 'https://site-dev.sample.example.test',
    manifest: {
      builtAt: '2026-09-29T10:00:00.000Z',
      sourceHash: 'h1',
      target: 'dev',
      placeholder: false,
      source: {
        sha: DEV,
        ref: 'refs/heads/main',
        publishedAt: '2026-09-29T09:58:00Z',
        inferred: false,
      },
      checks: null,
      nextScheduledAt: null,
    },
    sourceJson: { sha: MAIN, ref: 'refs/heads/main', publishedAt: '2026-09-29T11:00:00Z' },
  },
  prod: {
    url: 'https://www.sample.example.test',
    manifest: {
      builtAt: '2026-09-28T09:10:00.000Z',
      sourceHash: 'p1',
      target: 'prod',
      placeholder: false,
      source: {
        sha: LIVE,
        ref: `refs/tags/${TAG}`,
        publishedAt: '2026-09-28T09:00:00Z',
        inferred: true,
      },
      checks: null,
      nextScheduledAt: null,
    },
    release: { tag: TAG, sha: LIVE, publishedAt: '2026-09-28T09:00:00Z' },
    verify: { result: 'pass', at: '2026-09-29T12:00:00.000Z', detail: null, servedSha: LIVE },
  },
  pending: null,
  live: { sha: LIVE, tag: TAG },
  candidate: {
    sha: DEV,
    changedRoutes: [
      { path: 'site/blog/hello.mdx', route: '/blog/hello/', kind: 'blog', status: 'modified' },
      { path: 'site/media/logo.png', route: '/media/logo.png', kind: 'asset', status: 'added' },
    ],
    prs: [],
    firstPublish: false,
  },
  main: { sha: MAIN },
  publishers: ['owner@sample.example.test'],
  frozen: false,
  dailyRemaining: 9,
  stale: true,
  warnings: [],
  generatedAt: '2026-09-29T12:00:00.000Z',
};

describe('status: prod.verify from the public endpoint (PRD F8)', () => {
  it('keeps result, detail and servedSha', () => {
    const s = normalizeSiteReviewStatus(API_STATUS);
    expect(s.prod.verify).toEqual({
      result: 'pass',
      at: '2026-09-29T12:00:00.000Z',
      detail: null,
      servedSha: LIVE,
    });
  });
  const applied = {
    id: 'req-9',
    slug: 'sample',
    kind: 'site-publish',
    summary: 'x',
    status: 'applied',
    payload: { sha: DEV },
    application: { tag: 'site-v2-req-9', repo: 'o/sample-content' },
    appliedAt: '2026-09-29T11:59:00Z',
  } as ControlApiRequest;
  const NOW = Date.parse('2026-09-29T12:00:00Z');
  const withProd = (prod: Record<string, unknown>) =>
    normalizeSiteReviewStatus({ ...API_STATUS, prod: { ...API_STATUS.prod, ...prod } });
  it('live only when verify passed AND the public endpoint serves the request sha', () => {
    const at = { source: { sha: DEV }, builtAt: '2026-09-29T12:00:00Z' };
    expect(
      publishState(
        applied,
        withProd({ manifest: at, verify: { result: 'pass', servedSha: DEV } }),
        NOW,
      ).badge,
    ).toBe('live');
    // The bucket says DEV, verify passed against an older expectation, the public site serves LIVE: not live.
    expect(
      publishState(
        applied,
        withProd({ manifest: at, verify: { result: 'pass', servedSha: LIVE } }),
        NOW,
      ).badge,
    ).toBe('building');
    expect(
      publishState(applied, withProd({ manifest: at, verify: { result: 'pass' } }), NOW).badge,
    ).toBe('building');
  });
  it('a verify failure while the CDN still serves the old release is building, not failed; at the sha it is failed', () => {
    const at = { source: { sha: DEV } };
    expect(
      publishState(
        applied,
        withProd({
          manifest: at,
          verify: {
            result: 'fail',
            detail: 'production serves 11111111, expected 22222222',
            servedSha: LIVE,
          },
        }),
        NOW,
      ).badge,
    ).toBe('building');
    expect(
      publishState(
        applied,
        withProd({
          manifest: at,
          verify: { result: 'fail', detail: '/ answered HTTP 503', servedSha: DEV },
        }),
        NOW,
      ).badge,
    ).toBe('failed');
  });
  it('a placeholder dev manifest is no dev build for readiness', () => {
    const s = normalizeSiteReviewStatus({
      ...API_STATUS,
      dev: {
        ...API_STATUS.dev,
        manifest: { ...API_STATUS.dev.manifest, placeholder: true, source: null },
      },
    });
    expect(s.dev.manifest?.placeholder).toBe(true);
    expect(readiness(s).find((i) => i.id === 'build')).toMatchObject({ ok: false });
  });
  it('candidate.changedRoutes null (compare unknown) is reported as unknown, not as no changes', () => {
    const s = normalizeSiteReviewStatus({
      ...API_STATUS,
      candidate: { ...API_STATUS.candidate, changedRoutes: null, prs: null },
    });
    expect(s.candidate.changedRoutes).toEqual([]);
    expect(s.candidate.changedRoutesKnown).toBe(false);
    expect(normalizeSiteReviewStatus(API_STATUS).candidate.changedRoutesKnown).toBe(true);
  });
  it('keeps the read model warnings for display', () => {
    expect(
      normalizeSiteReviewStatus({ ...API_STATUS, warnings: ['compare failed: boom'] }).warnings,
    ).toEqual(['compare failed: boom']);
  });
});

describe('history: sitereview.js entries', () => {
  const entries = [
    {
      ts: '2026-09-29T10:00:00.000Z',
      env: 'dev',
      event: 'site.dev-built',
      actor: 'control-api',
      requestId: null,
      sha: DEV,
      tag: null,
      sourceHash: 'h1',
      builtAt: '2026-09-29T10:00:00.000Z',
      status: null,
      approver: null,
      note: null,
      checks: { internalLinksBroken: 0 },
      prs: [{ number: 12, title: 'Add intro', sha: 'c1' }],
      routes: ['/blog/hello/'],
    },
    {
      ts: '2026-09-29T09:00:00.000Z',
      env: 'dev',
      event: 'site.dev-built',
      actor: 'control-api',
      requestId: null,
      sha: LIVE,
      tag: null,
      sourceHash: 'h0',
      builtAt: null,
      status: null,
      approver: null,
      note: null,
      checks: null,
      prs: null,
      routes: null,
    },
    {
      ts: '2026-09-28T09:05:00.000Z',
      env: 'prod',
      event: 'request.applied',
      actor: 'control-api',
      requestId: 'req-1',
      sha: LIVE,
      tag: null,
      sourceHash: null,
      builtAt: null,
      status: 'applied',
      approver: { kind: 'tenant-user', identity: 'owner@sample.example.test', channel: 'pulse' },
      note: 'release tag created',
      checks: null,
      prs: null,
      routes: null,
    },
    {
      ts: '2026-09-28T09:00:00.000Z',
      env: 'prod',
      event: 'site.published',
      actor: 'control-api',
      requestId: 'req-1',
      sha: LIVE,
      tag: TAG,
      sourceHash: null,
      builtAt: null,
      status: null,
      approver: { kind: 'tenant-user', identity: 'owner@sample.example.test', channel: 'pulse' },
      note: null,
      checks: null,
      prs: null,
      routes: ['/about/'],
    },
  ];
  const h = normalizeSiteReviewHistory({ slug: 'sample', env: 'all', route: null, entries });
  it('reads `routes` as the changed routes (changedRoutes stays a fallback)', () => {
    expect(h.entries[0].changedRoutes).toEqual([{ route: '/blog/hello/', path: null, kind: null }]);
    expect(h.entries[3].changedRoutes.map((r) => r.route)).toEqual(['/about/']);
    expect(
      normalizeSiteReviewHistory({ entries: [{ event: 'site.published', changedRoutes: ['/x/'] }] })
        .entries[0].changedRoutes[0].route,
    ).toBe('/x/');
  });
  it('reads ts, requestId, request status and note', () => {
    expect(h.entries[0].at).toBe('2026-09-29T10:00:00.000Z');
    expect(h.entries[2]).toMatchObject({
      requestId: 'req-1',
      status: 'applied',
      note: 'release tag created',
      approver: { identity: 'owner@sample.example.test', channel: 'pulse' },
    });
    expect(h.entries[0].prs.map((p) => p.number)).toEqual([12]);
  });
  it('derives currently served per env from the status; only build entries (not request rows) are served', () => {
    const t = annotateTimeline(h.entries, normalizeSiteReviewStatus(API_STATUS));
    const served = t
      .filter((e) => e.currentlyServed)
      .map((e) => `${e.env}:${e.event}:${e.sha?.slice(0, 1)}`);
    expect(served.sort()).toEqual(['dev:site.dev-built:2', 'prod:site.published:1']);
  });
});

describe('inventory: sitereview.js rows', () => {
  const status = normalizeSiteReviewStatus(API_STATUS);
  const pr = {
    number: 20,
    title: 'Two posts',
    url: 'https://github.com/o/sample-content/pull/20',
    author: 'agent',
    draft: false,
  };
  const apiRow = (over: Record<string, unknown>) => ({
    path: 'site/blog/hello.mdx',
    route: '/blog/hello/',
    collection: 'blog',
    group: null,
    title: 'Hello',
    titleSource: 'front-matter',
    draft: false,
    pubDate: null,
    issueDate: null,
    state: 'live',
    building: false,
    onMain: true,
    pendingPrs: [],
    ...over,
  });
  const inv = normalizeSiteReviewInventory({
    slug: 'sample',
    rows: [
      apiRow({ pendingPrs: [pr] }),
      apiRow({ path: 'site/blog/new.mdx', route: '/blog/new/', state: 'dev' }),
      apiRow({
        path: 'site/pages/learn/intro.astro',
        route: '/learn/intro/',
        collection: 'pages',
        group: 'learn',
        title: 'Intro',
        titleSource: 'heuristic',
        state: 'dev',
        building: true,
      }),
      apiRow({
        path: 'site/blog/pr-only.mdx',
        route: '/blog/pr-only/',
        title: null,
        titleSource: null,
        state: 'pending-pr',
        onMain: false,
        pendingPrs: [pr],
      }),
      apiRow({ path: 'site/blog/draft.mdx', route: '/blog/draft/', state: 'draft', draft: true }),
    ],
  });
  const by = Object.fromEntries(inv.rows.map((r) => [r.path, r]));
  it('maps state, group, building, titleSource and pendingPrs', () => {
    expect(by['site/blog/hello.mdx'].states).toEqual(['live']);
    expect(by['site/pages/learn/intro.astro']).toMatchObject({
      groups: ['learn'],
      building: true,
      titleSource: 'heuristic',
    });
    expect(by['site/blog/pr-only.mdx'].prs.map((p) => p.number)).toEqual([20]);
    expect(by['site/blog/pr-only.mdx'].pr?.url).toBe(pr.url);
  });
  it('dev link for live or dev rows that are not building; prod link only for live; PR link from pendingPrs', () => {
    expect(rowLinks(by['site/blog/hello.mdx'], status)).toEqual({
      prod: 'https://www.sample.example.test/blog/hello/',
      dev: 'https://site-dev.sample.example.test/blog/hello/',
      pr: pr.url,
    });
    expect(rowLinks(by['site/blog/new.mdx'], status)).toEqual({
      prod: null,
      dev: 'https://site-dev.sample.example.test/blog/new/',
      pr: null,
    });
    expect(rowLinks(by['site/pages/learn/intro.astro'], status)).toEqual({
      prod: null,
      dev: null,
      pr: null,
    });
    expect(rowLinks(by['site/blog/pr-only.mdx'], status)).toEqual({
      prod: null,
      dev: null,
      pr: pr.url,
    });
    expect(rowLinks(by['site/blog/draft.mdx'], status)).toEqual({
      prod: null,
      dev: null,
      pr: null,
    });
  });
});

describe('website setup mode (WR17, PRD S1)', () => {
  it('the flag alone opens /website (setup state); review needs the site module too', () => {
    expect(websiteMode({ FEATURE_WEBSITE_REVIEW: 'true' })).toBe('setup');
    expect(websiteMode({ FEATURE_WEBSITE_REVIEW: 'true', PULSE_MODULES: 'site' })).toBe('review');
    expect(websiteMode({ PULSE_MODULES: 'site' })).toBe('off');
    expect(isFeatureEnabled('websiteReview', { FEATURE_WEBSITE_REVIEW: 'true' })).toBe(false);
    expect(isGatedPath('/website', { FEATURE_WEBSITE_REVIEW: 'true' })).toBe(false);
    expect(isGatedPath('/api/website/setup', { FEATURE_WEBSITE_REVIEW: 'true' })).toBe(false);
    expect(isGatedPath('/website', {})).toBe(true);
  });
  it('nav shows Website with the flag even without the site module', () => {
    expect(
      buildNavItems({
        features: { websiteReview: true },
        modules: ['planka'],
        serviceUrls: {},
      }).some((i) => i.href === '/website'),
    ).toBe(true);
    expect(
      buildNavItems({
        features: { websiteReview: false },
        modules: ['site'],
        serviceUrls: {},
      }).some((i) => i.href === '/website'),
    ).toBe(false);
  });
});

// ---- setup BFF routes ----
const authMock = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/auth', () => ({ auth: async () => authMock.session }));
const capi = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body: unknown }[],
  answers: {} as Record<string, { status: number; body: unknown }>,
}));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await orig<typeof import('../control-api')>();
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    capi.calls.push({
      method,
      path: u.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const a = capi.answers[`${method} ${u.pathname}`] ?? {
      status: 404,
      body: { error: 'not found' },
    };
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  const client = new actual.ControlApiClient({
    baseUrl: 'http://control-api.test',
    slug: 'sample',
    token: 'axt_sample_token',
    fetchImpl,
  });
  return { ...actual, controlApi: () => client };
});

const ENV = {
  FEATURE_WEBSITE_REVIEW: 'true',
  PULSE_MODULES: 'planka',
  PULSE_TENANT_SLUG: 'sample',
  PULSE_CLIENT_NAME: 'Sample Co',
  PULSE_PUBLIC_URL: 'https://sample-pulse.example.test',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'client-sample',
  CONTROL_API_URL: 'http://control-api.test',
  PULSE_DASHBOARDS_BUCKET: 'proj-sample-dashboards',
  PULSE_DATASETS_BUCKET: 'proj-sample-datasets',
  PULSE_AUTH_SECRET: SECRET,
};
const ADMIN = { user: { id: 'kc-sub-1', email: 'it@sample.example.test', roles: ['pulse-admin'] } };

function req(url: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.cookie) headers.cookie = `${STEPUP_COOKIE}=${init.cookie}`;
  return new NextRequest(new URL(url, ENV.PULSE_PUBLIC_URL), {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}
function setupCookie(over: Partial<StepupCookie> = {}): StepupCookie {
  return {
    v: 1,
    purpose: 'site-setup',
    confirmationId: 'setup-1',
    requestId: '',
    nonce: 'n-1',
    action: 'approve',
    note: null,
    userId: 'kc-sub-1',
    summary: { host: null, sha: null, builtAt: null, changedRoutes: [], changedRoutesTotal: 0 },
    exp: Date.now() + 60_000,
    ...over,
  };
}
/** Shape-only compact JWT built at runtime (no signature; the Control API verifies real ones). */
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const ID_TOKEN = [b64({ alg: 'none' }), b64({ sub: 'kc-sub-1' }), 'sig'].join('.');

describe('setup BFF routes', () => {
  beforeEach(async () => {
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    (await import('../config')).resetConfigForTests();
    capi.calls = [];
    capi.answers = {};
    authMock.session = ADMIN;
  });

  it('prepare seals a site-setup step-up cookie and returns the step-up start URL (any signed-in user)', async () => {
    const { POST } = await import('@/app/api/website/setup/prepare/route');
    const res = await POST();
    expect(res.status).toBe(200);
    const body = await res.json();
    const c = unsealStepup(res.cookies.get(STEPUP_COOKIE)?.value, SECRET);
    expect(c).toMatchObject({ purpose: 'site-setup', userId: 'kc-sub-1' });
    expect(body.next).toBe(
      `/api/website/stepup/start?c=${
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        c!.confirmationId
      }`,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(JSON.stringify(body)).not.toContain(c!.nonce);
    authMock.session = null;
    expect((await POST()).status).toBe(401);
  });
  it('setup routes are 404 once the site module is on (review mode) and without the flag', async () => {
    const { POST } = await import('@/app/api/website/setup/prepare/route');
    vi.stubEnv('PULSE_MODULES', 'site');
    expect((await POST()).status).toBe(404);
    vi.stubEnv('PULSE_MODULES', 'planka');
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'false');
    expect((await POST()).status).toBe(404);
  });
  it('submit files module-optin site with the step-up ID token, clears the cookie and never echoes the token', async () => {
    capi.answers['POST /api/tenants/sample/requests'] = {
      status: 201,
      body: {
        id: 'req-s1',
        slug: 'sample',
        kind: 'module-optin',
        summary: 'Website for Sample Co',
        status: 'open',
        payload: { module: 'site' },
      },
    };
    const { POST } = await import('@/app/api/website/setup/route');
    const res = await POST(
      req('/api/website/setup', {
        method: 'POST',
        cookie: sealStepup(setupCookie({ idToken: ID_TOKEN }), SECRET),
      }),
    );
    expect(res.status).toBe(201);
    const call = capi.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/tenants/sample/requests',
    );
    expect(call?.body).toEqual({
      kind: 'module-optin',
      summary: 'Website for Sample Co',
      payload: { module: 'site', title: 'Sample Co', idToken: ID_TOKEN },
    });
    const text = await res.text();
    expect(text).not.toContain(ID_TOKEN);
    expect(JSON.parse(text).request.id).toBe('req-s1');
    expect(res.cookies.get(STEPUP_COOKIE)?.maxAge).toBe(0);
  });
  it('submit refuses without a signed-in site-setup cookie (or with a publisher one)', async () => {
    const { POST } = await import('@/app/api/website/setup/route');
    expect((await POST(req('/api/website/setup', { method: 'POST' }))).status).toBe(409);
    expect(
      (
        await POST(
          req('/api/website/setup', { method: 'POST', cookie: sealStepup(setupCookie(), SECRET) }),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await POST(
          req('/api/website/setup', {
            method: 'POST',
            cookie: sealStepup(setupCookie({ purpose: 'publish', idToken: ID_TOKEN }), SECRET),
          }),
        )
      ).status,
    ).toBe(409);
    expect(capi.calls.length).toBe(0);
  });
  it("status poll returns only this tenant's module-optin site request", async () => {
    capi.answers['GET /api/requests/req-s1'] = {
      status: 200,
      body: {
        id: 'req-s1',
        slug: 'sample',
        kind: 'module-optin',
        summary: 'w',
        status: 'approved',
        payload: { module: 'site' },
      },
    };
    capi.answers['GET /api/requests/req-p1'] = {
      status: 200,
      body: {
        id: 'req-p1',
        slug: 'sample',
        kind: 'site-publish',
        summary: 'p',
        status: 'open',
        payload: {},
      },
    };
    const { GET } = await import('@/app/api/website/setup/route');
    const ok = await GET(req('/api/website/setup?id=req-s1'));
    expect(ok.status).toBe(200);
    expect((await ok.json()).request.status).toBe('approved');
    expect((await GET(req('/api/website/setup?id=req-p1'))).status).toBe(404);
  });
  it('the step-up callback returns a site-setup flow to /website, not to the publisher confirmation', async () => {
    const { GET } = await import('@/app/api/website/stepup/callback/route');
    const sealed = sealStepup(setupCookie({ state: 'state-good', codeVerifier: 'v' }), SECRET);
    const res = await GET(
      req('/api/website/stepup/callback?code=abc&state=state-evil', { cookie: sealed }),
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const loc = new URL(res.headers.get('location')!);
    expect(loc.pathname).toBe('/website');
    expect(loc.searchParams.get('setup')).toBe('error-state');
  });
});

describe('timeline rollbacks ignore request rows', () => {
  it('labels the rollback release, not the request.created row that shares its SHA', () => {
    const e = (event: string, ts: string, sha: string, tag: string | null = null) => ({
      ts,
      env: 'prod',
      event,
      sha,
      tag,
      requestId: 'r',
      routes: null,
    });
    const h = normalizeSiteReviewHistory({
      entries: [
        e('site.published', '2026-09-20T08:00:00Z', LIVE, 't1'),
        e('request.created', '2026-09-21T08:00:00Z', DEV),
        e('site.published', '2026-09-21T09:00:00Z', DEV, 't2'),
        e('request.created', '2026-09-22T08:00:00Z', LIVE),
        e('request.applied', '2026-09-22T08:30:00Z', LIVE),
        e('site.published', '2026-09-22T09:00:00Z', LIVE, 't3'),
      ],
    });
    const t = annotateTimeline(h.entries, normalizeSiteReviewStatus(API_STATUS));
    expect(t.filter((x) => x.rollbackOf).map((x) => `${x.event}:${x.tag}:${x.rollbackOf}`)).toEqual(
      ['site.published:t3:t1'],
    );
  });
});

describe('setup view', () => {
  it('offers Set up the website to a signed-in user, and names sign-in errors', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { WebsiteSetup, setupNotice, SetupRequestView } = await import(
      '@/app/website/website-setup'
    );
    const admin = renderToStaticMarkup(
      createElement(WebsiteSetup, {
        tenantName: 'Sample Co',
        canRequest: true,
        setup: null,
        trackRequestId: null,
      }),
    );
    expect(admin).toContain('Set up the website</button>');
    const viewer = renderToStaticMarkup(
      createElement(WebsiteSetup, {
        tenantName: 'Sample Co',
        canRequest: false,
        setup: null,
        trackRequestId: null,
      }),
    );
    expect(viewer).not.toContain('</button>');
    expect(viewer).toContain('Sign in');
    expect(setupNotice('error-state')).toMatch(/did not match/);
    expect(setupNotice('signed-in')).toBeNull();
    expect(
      renderToStaticMarkup(
        createElement(SetupRequestView, {
          request: { id: 'req-s1-abcdef', status: 'needs-human', decisionNote: 'hub review' },
        }),
      ),
    ).toContain('waiting for the hub');
  });
});
