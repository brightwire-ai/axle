/**
 * Approve link (docs/plan/pulse-sso-approve-link-plan.md 4.1 and section 6).
 * Opening the page does not file or approve. A spoke-user files and does not approve.
 * A session that cannot approve does not. A rollback files the previous commit, not the dev commit.
 */

import { NextRequest } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ControlApiClient } from '../control-api';
import { normalizeSiteReviewStatus, type SiteReviewStatus } from '../control-api-types';
import {
  describeApproveLink,
  planApproveLinkPost,
  previousReleaseSha,
  recentRollbackTargets,
  releasesFromHistory,
} from '../website/approve-link';
import { STATUS_FIXTURE } from './fixtures/site-review';

const DEV = 'abc1234def5678abc1234def5678abc1234def56';
const PROD = '0000111122223333444455556666777788889999';
const OLDER = '1111222233334444555566667777888899990000';
const THIRD = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd';
const TOKEN = 'session-access-token';

const api = vi.hoisted(() => ({
  getSiteReviewStatus: vi.fn(),
  getSiteReviewHistory: vi.fn(),
  createSitePublishLinkRequest: vi.fn(),
  createSitePublishRequest: vi.fn(),
  preparePublisherConfirmation: vi.fn(),
  publisherApprove: vi.fn(),
}));

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
  access: { token: null as string | null, state: 'none' as 'none' | 'active' },
}));

vi.mock('@/lib/control-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/control-api')>('@/lib/control-api');
  return { ...actual, controlApi: () => api };
});
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/human/token', () => ({ humanAccessFor: async () => state.access }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: 'https://pulse.example.test', slug: 'sample', displayName: 'Sample' },
  }),
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));

function review(over: Record<string, unknown> = {}): SiteReviewStatus {
  const base = {
    ...STATUS_FIXTURE,
    live: { sha: PROD, tag: 'site-v00001111-r1' },
    candidate: { ...STATUS_FIXTURE.candidate, sha: DEV, onMain: true },
  };
  const candidate = { ...base.candidate, ...((over.candidate as object) || {}) };
  return normalizeSiteReviewStatus({ ...base, ...over, candidate });
}

function history() {
  return {
    entries: [
      { event: 'site.published', sha: PROD, at: '2026-09-20T07:59:00Z' },
      { event: 'site.published', sha: OLDER, at: '2026-08-01T00:00:00Z' },
      { event: 'request.applied', sha: THIRD, at: '2026-09-21T00:00:00Z' },
    ],
  };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://pulse.example.test/api/website/publish/link', {
    method: 'POST',
    headers: {
      origin: 'https://pulse.example.test',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'true');
  vi.stubEnv('PULSE_MODULES', 'site');
  state.user = { id: 'u1', email: 'casey@example.test', roles: ['spoke-admin'] };
  state.access = { token: TOKEN, state: 'active' };
  api.getSiteReviewStatus.mockReset().mockResolvedValue(review());
  api.getSiteReviewHistory.mockReset().mockResolvedValue(history());
  api.createSitePublishLinkRequest.mockReset().mockResolvedValue({
    id: 'req-1',
    slug: 'sample',
    kind: 'site-publish',
    summary: 'publish',
    status: 'open',
  });
  api.createSitePublishRequest.mockReset();
  api.preparePublisherConfirmation.mockReset().mockResolvedValue({
    confirmationId: 'cnf-1',
    nonce: 'nonce-1',
    expiresAt: '2026-09-29T10:10:00Z',
    summary: { host: null, sha: DEV, builtAt: null, changedRoutes: [] },
  });
  api.publisherApprove.mockReset().mockResolvedValue({
    id: 'req-1',
    slug: 'sample',
    kind: 'site-publish',
    summary: 'publish',
    status: 'applied',
  });
});

describe('control-api client', () => {
  it('files channel pulse-link and sends link on approve; the console helper stays on pulse', async () => {
    const calls: {
      path: string;
      body: {
        payload?: { channel?: string; rollback?: boolean };
        link?: boolean;
        accessToken?: string;
      };
    }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ path: String(url), body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(
        JSON.stringify({
          id: 'req-1',
          slug: 'sample',
          kind: 'site-publish',
          summary: 'x',
          status: 'open',
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const client = new ControlApiClient({
      baseUrl: 'http://control-api.test',
      slug: 'sample',
      token: 't',
      fetchImpl,
    });
    await client.createSitePublishLinkRequest({
      sha: 'abc1234',
      rollback: true,
      requestedBy: 'a@example.test',
    });
    await client.createSitePublishRequest({ sha: DEV });
    await client.publisherApprove('req-1', {
      confirmationId: 'cnf-1',
      accessToken: TOKEN,
      nonce: 'nonce-1',
      link: true,
    });
    expect(calls[0].body.payload?.channel).toBe('pulse-link');
    expect(calls[0].body.payload?.rollback).toBe(true);
    expect(calls[1].body.payload?.channel).toBe('pulse');
    expect(calls[1].body.payload?.rollback).toBeUndefined();
    expect(calls[2].body).toMatchObject({
      accessToken: TOKEN,
      nonce: 'nonce-1',
      link: true,
      confirmationId: 'cnf-1',
    });
  });
});

describe('approve link choice', () => {
  it('picks the newest applied release that production is not serving', () => {
    expect(
      previousReleaseSha(
        [
          { sha: PROD, at: '2026-09-20T00:00:00Z' },
          { sha: OLDER, at: '2026-08-01T00:00:00Z' },
        ],
        PROD,
      ),
    ).toBe(OLDER);
    expect(previousReleaseSha([{ sha: PROD, at: '2026-09-20T00:00:00Z' }], PROD)).toBeNull();
  });

  it('releasesFromHistory preserves metadata and sorts newest-first', () => {
    const rows = releasesFromHistory({
      entries: [
        {
          id: 'h1',
          env: 'prod',
          event: 'site.published',
          sha: OLDER,
          at: '2026-08-01T10:00:00Z',
          tag: 'site-v11112222-r1',
          sourceHash: null,
          approver: { identity: 'alice@example.test', channel: 'pulse' },
          prs: [{ number: 12, title: 'Update hero', url: null, author: null, mergedAt: null }],
          changedRoutes: [{ route: '/about/', path: 'site/pages/about.mdx', kind: 'page' }],
          requestId: 'r1',
          status: 'applied',
          note: null,
          build: 'ok',
          verify: null,
          ref: 'main',
          publishedAt: null,
          served: false,
        },
        {
          id: 'h2',
          env: 'prod',
          event: 'site.published',
          sha: PROD,
          at: '2026-09-20T10:00:00Z',
          tag: 'site-v00001111-r2',
          sourceHash: null,
          approver: { identity: 'bob@example.test', channel: 'pulse' },
          prs: [{ number: 18, title: 'New pricing', url: null, author: null, mergedAt: null }],
          changedRoutes: [{ route: '/pricing/', path: 'site/pages/pricing.mdx', kind: 'page' }],
          requestId: 'r2',
          status: 'applied',
          note: null,
          build: 'ok',
          verify: null,
          ref: 'main',
          publishedAt: null,
          served: true,
        },
        {
          id: 'h3',
          env: 'prod',
          event: 'request.applied',
          sha: THIRD,
          at: '2026-09-21T10:00:00Z',
          tag: null,
          sourceHash: null,
          approver: null,
          prs: [],
          changedRoutes: [],
          requestId: 'r3',
          status: 'applied',
          note: null,
          build: null,
          verify: null,
          ref: null,
          publishedAt: null,
          served: null,
        },
      ],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      sha: PROD,
      tag: 'site-v00001111-r2',
      approver: 'bob@example.test',
      prs: [{ number: 18, title: 'New pricing' }],
      routes: ['/pricing/'],
    });
    expect(rows[1]).toMatchObject({
      sha: OLDER,
      tag: 'site-v11112222-r1',
      approver: 'alice@example.test',
      prs: [{ number: 12, title: 'Update hero' }],
      routes: ['/about/'],
    });
  });

  it('recentRollbackTargets excludes productionSha, deduplicates, and enforces limit', () => {
    const s4 = '4444555566667777888899990000111122223333';
    const s5 = '5555666677778888999900001111222233334444';
    const targets = recentRollbackTargets(
      [
        { sha: PROD, at: '2026-09-25T00:00:00Z' },
        { sha: OLDER, at: '2026-09-20T00:00:00Z' },
        { sha: OLDER, at: '2026-09-19T00:00:00Z' },
        { sha: THIRD, at: '2026-09-18T00:00:00Z' },
        { sha: s4, at: '2026-09-17T00:00:00Z' },
        { sha: s5, at: '2026-09-16T00:00:00Z' },
      ],
      PROD,
      2,
    );
    expect(targets.map((t) => t.sha)).toEqual([OLDER, THIRD]);
  });

  it('disables a publish that is not on main and does not choose that commit', () => {
    const view = describeApproveLink({
      intent: 'publish',
      shaQuery: null,
      status: review({ candidate: { onMain: false, ref: 'site-preview/sample' } }),
      releases: [],
      roles: ['spoke-admin'],
      email: 'casey@example.test',
      hasAccessToken: true,
    });
    expect(view.enabled).toBe(false);
    expect(view.sha).toBeNull();
    expect(view.reason).toMatch(/not on main/);
    expect(view.buttonLabel).toBe('Approve this publish');
    expect(planApproveLinkPost(view).ok).toBe(false);
  });

  it('a sha equal to production is not a rollback target', () => {
    const view = describeApproveLink({
      intent: 'rollback',
      shaQuery: PROD,
      status: review(),
      releases: [],
      roles: ['spoke-admin'],
      email: 'it@example.test',
      hasAccessToken: true,
    });
    expect(view.sha).toBeNull();
    expect(view.reason).toMatch(/already serves/);
    expect(planApproveLinkPost(view).approve).toBe(false);
  });
});

describe('POST /api/website/publish/link', () => {
  it('answers 404 when the flag is off and calls neither file nor approve', async () => {
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'false');
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(404);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.createSitePublishRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('answers 401 when there is no session and calls neither', async () => {
    state.user = null;
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(401);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('answers 403 for a foreign Origin and calls neither', async () => {
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }, { origin: 'https://evil.example.test' }));
    expect(res.status).toBe(403);
    expect(api.getSiteReviewStatus).not.toHaveBeenCalled();
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('answers 403 when Origin is missing and calls neither', async () => {
    const { POST } = await import('@/app/api/website/publish/link/route');
    const req = new NextRequest('https://pulse.example.test/api/website/publish/link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ intent: 'publish' }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('files then approves for a spoke-admin and sends the session access token', async () => {
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(200);
    expect(api.createSitePublishRequest).not.toHaveBeenCalled();
    expect(api.createSitePublishLinkRequest).toHaveBeenCalledTimes(1);
    expect(api.createSitePublishLinkRequest).toHaveBeenCalledWith(
      expect.objectContaining({ sha: DEV, rollback: false, requestedBy: 'casey@example.test' }),
    );
    expect(api.publisherApprove).toHaveBeenCalledWith('req-1', {
      confirmationId: 'cnf-1',
      nonce: 'nonce-1',
      accessToken: TOKEN,
      link: true,
    });
  });

  it('files for a spoke-user and does not approve', async () => {
    state.user = { id: 'u2', email: 'casey@example.test', roles: ['spoke-user'] };
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(201);
    expect(api.createSitePublishLinkRequest).toHaveBeenCalledTimes(1);
    expect(api.preparePublisherConfirmation).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('does not file an off-main publish', async () => {
    api.getSiteReviewStatus.mockResolvedValue(review({ candidate: { onMain: false } }));
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/not on main/) });
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('files a rollback of the previous sha, not the dev sha', async () => {
    api.getSiteReviewStatus.mockResolvedValue(
      review({
        dev: {
          ...STATUS_FIXTURE.dev,
          manifest: { ...STATUS_FIXTURE.dev.manifest, source: { sha: THIRD, ref: 'main' } },
        },
        candidate: { sha: THIRD, onMain: true },
      }),
    );
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'rollback' }));
    expect(res.status).toBe(200);
    expect(api.createSitePublishLinkRequest).toHaveBeenCalledWith(
      expect.objectContaining({ sha: OLDER, rollback: true }),
    );
    expect(api.createSitePublishLinkRequest.mock.calls[0][0].sha).not.toBe(THIRD);
    expect(api.publisherApprove).toHaveBeenCalledWith(
      'req-1',
      expect.objectContaining({ accessToken: TOKEN, link: true }),
    );
  });

  it('does not file a rollback of the commit production already serves', async () => {
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'rollback', sha: PROD }));
    expect(res.status).toBe(409);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('a spoke-user who finds the request waiting does not file again and does not approve', async () => {
    state.user = { id: 'u2', email: 'casey@example.test', roles: ['spoke-user'] };
    api.getSiteReviewStatus.mockResolvedValue(
      review({
        pending: {
          id: 'req-wait',
          slug: 'sample',
          kind: 'site-publish',
          summary: 'publish',
          status: 'open',
          payload: { sha: DEV },
        },
        waiting: [{ id: 'req-wait', status: 'open', sha: DEV }],
      }),
    );
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(409);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('approves a waiting request for the same sha and does not file another', async () => {
    api.getSiteReviewStatus.mockResolvedValue(
      review({
        pending: {
          id: 'req-wait',
          slug: 'sample',
          kind: 'site-publish',
          summary: 'publish',
          status: 'open',
          payload: { sha: DEV },
        },
        waiting: [{ id: 'req-wait', status: 'open', sha: DEV }],
      }),
    );
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(200);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).toHaveBeenCalledWith(
      'req-wait',
      expect.objectContaining({ accessToken: TOKEN, link: true }),
    );
  });

  it('does not approve a waiting request for a different sha', async () => {
    api.getSiteReviewStatus.mockResolvedValue(
      review({
        pending: {
          id: 'req-other',
          slug: 'sample',
          kind: 'site-publish',
          summary: 'publish',
          status: 'open',
          payload: { sha: OLDER },
        },
        waiting: [{ id: 'req-other', status: 'open', sha: OLDER }],
      }),
    );
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(200);
    expect(api.publisherApprove).toHaveBeenCalledWith(
      'req-1',
      expect.objectContaining({ accessToken: TOKEN }),
    );
    expect(api.publisherApprove).not.toHaveBeenCalledWith('req-other', expect.anything());
  });

  it('leaves the filed request pending when approve fails, and the next click approves it', async () => {
    api.preparePublisherConfirmation.mockRejectedValueOnce(new Error('confirmation store busy'));
    const { POST } = await import('@/app/api/website/publish/link/route');
    const first = await POST(post({ intent: 'publish' }));
    expect(first.status).toBe(502);
    expect(api.createSitePublishLinkRequest).toHaveBeenCalledTimes(1);
    expect(api.publisherApprove).not.toHaveBeenCalled();
    api.getSiteReviewStatus.mockResolvedValue(
      review({
        pending: {
          id: 'req-1',
          slug: 'sample',
          kind: 'site-publish',
          summary: 'publish',
          status: 'open',
          payload: { sha: DEV },
        },
        waiting: [{ id: 'req-1', status: 'open', sha: DEV }],
      }),
    );
    const second = await POST(post({ intent: 'publish' }));
    expect(second.status).toBe(200);
    expect(api.createSitePublishLinkRequest).toHaveBeenCalledTimes(1);
    expect(api.publisherApprove).toHaveBeenCalledWith(
      'req-1',
      expect.objectContaining({ accessToken: TOKEN, link: true }),
    );
  });

  it('refuses an account that cannot request or approve, and does not file', async () => {
    state.user = { id: 'u3', email: 'viewer@example.test', roles: ['pulse-viewer'] };
    const { POST } = await import('@/app/api/website/publish/link/route');
    const res = await POST(post({ intent: 'publish' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      error: expect.stringMatching(/cannot request or approve/),
    });
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });
});

describe('GET /website/publish/link', () => {
  async function render(query: Record<string, string> = { intent: 'publish' }) {
    const { default: Page } = await import('@/app/website/publish/link/page');
    const el = await Page({ searchParams: Promise.resolve(query) });
    return renderToStaticMarkup(el);
  }

  it('shows the commit and one approve button, and does not file or approve', async () => {
    const html = await render();
    expect(html).toContain('Approve this publish');
    expect(html).toContain(`data-commit="${DEV}"`);
    expect(html).toContain(`data-production="${PROD}"`);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.createSitePublishRequest).not.toHaveBeenCalled();
    expect(api.preparePublisherConfirmation).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('is 404 when the flag is off, before any client call', async () => {
    vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'false');
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(api.getSiteReviewStatus).not.toHaveBeenCalled();
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('sends a signed-out person to sign in and back to this link', async () => {
    state.user = null;
    await expect(render({ intent: 'publish', sha: DEV })).rejects.toThrow(
      `REDIRECT /auth/signin?callbackUrl=${encodeURIComponent(`/website/publish/link?intent=publish&sha=${DEV}`)}`,
    );
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('offers a spoke-user a request button and does not approve', async () => {
    state.user = { id: 'u2', email: 'casey@example.test', roles: ['spoke-user'] };
    const html = await render();
    expect(html).toContain('Request this publish');
    expect(html).toContain('A spoke-admin approves by opening this same link.');
    expect(html).not.toContain('Approve this publish');
    expect(api.publisherApprove).not.toHaveBeenCalled();
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
  });

  it('asks an approver with no access token to sign in again, and does not start step-up', async () => {
    state.access = { token: null, state: 'none' };
    const html = await render();
    expect(html).toContain('Sign in again');
    expect(html).toContain('/auth/signin?callbackUrl=');
    expect(html).not.toContain('/api/website/stepup');
    expect(html).not.toContain('prompt=login');
    expect(html).not.toContain('Approve this publish');
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });

  it('tells any other account it cannot request or approve', async () => {
    state.user = { id: 'u3', email: 'viewer@example.test', roles: ['pulse-viewer'] };
    const html = await render();
    expect(html).toContain('This account cannot request or approve a production publish.');
    expect(html).not.toContain('Approve this publish');
    expect(html).not.toContain('Request this publish');
  });

  it('renders a disabled button when the preview is not on main', async () => {
    api.getSiteReviewStatus.mockResolvedValue(review({ candidate: { onMain: false } }));
    const html = await render();
    expect(html).toContain('not on main');
    expect(html).toContain('disabled');
    expect(html).toContain('Approve this publish');
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
  });

  it('shows the rollback commit, production, and the dev commit when those are three different shas', async () => {
    api.getSiteReviewStatus.mockResolvedValue(
      review({
        dev: {
          ...STATUS_FIXTURE.dev,
          manifest: { ...STATUS_FIXTURE.dev.manifest, source: { sha: THIRD, ref: 'main' } },
        },
        candidate: { sha: THIRD, onMain: true },
      }),
    );
    const html = await render({ intent: 'rollback' });
    expect(html).toContain('Approve this rollback');
    expect(html).toContain(`data-commit="${OLDER}"`);
    expect(html).toContain(`data-production="${PROD}"`);
    expect(html).toContain(`data-dev="${THIRD}"`);
    expect(api.createSitePublishLinkRequest).not.toHaveBeenCalled();
    expect(api.publisherApprove).not.toHaveBeenCalled();
  });
});
