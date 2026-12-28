import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ControlApiRequest,
  normalizePublisherConfirmation,
  normalizeSiteReviewStatus,
} from '../control-api-types';
import { confirmRoute } from '../website/publish-roles';
import {
  approveGate,
  canCancel,
  canWithdraw,
  devCheckWarnings,
  pollDelayMs,
  publishState,
  requestPublishBlock,
  siteReleaseDecision,
} from '../website/publish-status';
import {
  authFreshness,
  buildAuthorizeUrl,
  idTokenClaims,
  STEPUP_COOKIE,
  STEPUP_TTL_MS,
  type StepupCookie,
  sealStepup,
  unsealStepup,
} from '../website/stepup';
import { STATUS_FIXTURE } from './fixtures/site-review';

const SECRET = 'test-auth-secret-0123456789abcdef';
const SHA = 'abc1234def5678abc1234def5678abc1234def56';
const NOW = Date.parse('2026-09-29T10:05:00Z');

function cookie(over: Partial<StepupCookie> = {}): StepupCookie {
  return {
    v: 1,
    confirmationId: 'conf-1',
    requestId: 'req-1',
    nonce: 'nonce-abc',
    action: 'approve',
    note: null,
    userId: 'kc-sub-1',
    summary: {
      host: 'www.sample.example.test',
      sha: SHA,
      builtAt: '2026-09-29T10:00:00Z',
      changedRoutes: [{ route: '/blog/hello/', path: null, kind: null }],
      changedRoutesTotal: 1,
    },
    exp: NOW + STEPUP_TTL_MS,
    ...over,
  };
}

function fakeIdToken(claims: Record<string, unknown>): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'RS256' })}.${b(claims)}.sig`;
}

describe('step-up cookie (sealed, short-lived, httpOnly)', () => {
  it('round-trips through seal and unseal', () => {
    const c = cookie();
    expect(unsealStepup(sealStepup(c, SECRET), SECRET, NOW)).toEqual(c);
  });
  it('is unreadable without the key and refuses a tampered value', () => {
    const v = sealStepup(cookie({ idToken: 'header.payload.sig' }), SECRET);
    expect(v).not.toContain('nonce-abc');
    expect(v).not.toContain('payload');
    expect(unsealStepup(v, 'another-secret-0123456789abcdef', NOW)).toBeNull();
    // Flip one ciphertext byte. Rewriting the second-to-last base64url character
    // to "A" or "B" leaves the seal unchanged whenever that character is already
    // the replacement (~1 in 64), so the auth tag still verifies.
    const raw = Buffer.from(v, 'base64url');
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 1] ^= 0x01;
    const flipped = tampered.toString('base64url');
    expect(Buffer.from(flipped, 'base64url').equals(tampered)).toBe(true);
    expect(tampered.equals(raw)).toBe(false);
    expect(unsealStepup(flipped, SECRET, NOW)).toBeNull();
    expect(unsealStepup('garbage', SECRET, NOW)).toBeNull();
    expect(unsealStepup(undefined, SECRET, NOW)).toBeNull();
  });
  it('expires after five minutes', () => {
    expect(STEPUP_TTL_MS).toBe(5 * 60 * 1000);
    const v = sealStepup(cookie(), SECRET);
    expect(unsealStepup(v, SECRET, NOW + STEPUP_TTL_MS - 1)).not.toBeNull();
    expect(unsealStepup(v, SECRET, NOW + STEPUP_TTL_MS + 1)).toBeNull();
  });
});

describe('step-up authorization request', () => {
  it('asks Keycloak for a fresh login bound to the confirmation nonce, with PKCE S256 and state', () => {
    const u = new URL(
      buildAuthorizeUrl(
        'https://auth.example.test/realms/client-sample/protocol/openid-connect/auth',
        {
          clientId: 'pulse',
          redirectUri: 'https://sample-pulse.example.test/api/website/stepup/callback',
          nonce: 'nonce-abc',
          state: 'state-xyz',
          codeChallenge: 'challenge-123',
        },
      ),
    );
    expect(u.origin + u.pathname).toBe(
      'https://auth.example.test/realms/client-sample/protocol/openid-connect/auth',
    );
    const p = u.searchParams;
    expect(p.get('prompt')).toBe('login');
    expect(p.get('max_age')).toBe('0');
    expect(p.get('nonce')).toBe('nonce-abc');
    expect(p.get('state')).toBe('state-xyz');
    expect(p.get('code_challenge')).toBe('challenge-123');
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('response_type')).toBe('code');
    expect(p.get('client_id')).toBe('pulse');
    expect(p.get('scope')).toBe('openid email profile groups');
    expect(p.get('redirect_uri')).toBe(
      'https://sample-pulse.example.test/api/website/stepup/callback',
    );
  });
  it('reads ID token claims for display and checks auth_time freshness (UX only; the Control API decides)', () => {
    const t = fakeIdToken({
      email: 'Casey@Example.test',
      auth_time: NOW / 1000 - 30,
      nonce: 'nonce-abc',
      sub: 'kc-sub-1',
    });
    expect(idTokenClaims(t)).toEqual({
      email: 'casey@example.test',
      authTime: NOW / 1000 - 30,
      nonce: 'nonce-abc',
      sub: 'kc-sub-1',
    });
    expect(idTokenClaims('not-a-jwt')).toEqual({
      email: null,
      authTime: null,
      nonce: null,
      sub: null,
    });
    expect(authFreshness(NOW / 1000 - 30, NOW)).toEqual({ fresh: true, ageSeconds: 30 });
    expect(authFreshness(NOW / 1000 - 601, NOW).fresh).toBe(false);
    expect(authFreshness(null, NOW).fresh).toBe(false);
  });
});

describe('publisher confirmation normalizer (plan 2.3)', () => {
  it('keeps confirmationId, nonce, expiresAt and the summary', () => {
    const c = normalizePublisherConfirmation({
      confirmationId: 'conf-1',
      nonce: 'n',
      expiresAt: '2026-09-29T10:10:00Z',
      summary: {
        host: 'www.x.test',
        sha: SHA,
        builtAt: '2026-09-29T10:00:00Z',
        changedRoutes: ['/a/'],
      },
    });
    expect(c).toEqual({
      confirmationId: 'conf-1',
      nonce: 'n',
      expiresAt: '2026-09-29T10:10:00Z',
      summary: {
        host: 'www.x.test',
        sha: SHA,
        builtAt: '2026-09-29T10:00:00Z',
        changedRoutes: [{ route: '/a/', path: null, kind: null }],
      },
    });
  });
  it('refuses an answer without confirmationId or nonce', () => {
    expect(normalizePublisherConfirmation({ nonce: 'n' })).toBeNull();
    expect(normalizePublisherConfirmation({ confirmationId: 'c' })).toBeNull();
  });
});

// ---- approval gate and post-approval status ----
const pending: ControlApiRequest = {
  id: 'req-1',
  slug: 'sample',
  kind: 'site-publish',
  summary: 'publish',
  status: 'open',
  payload: { sha: SHA, channel: 'pulse' },
};
const statusWith = (over: Record<string, unknown> = {}) =>
  normalizeSiteReviewStatus({ ...STATUS_FIXTURE, pending, ...over });

describe('dev build from a preview branch (not on main)', () => {
  const offMain = (over: Record<string, unknown> = {}) =>
    statusWith({
      candidate: {
        ...STATUS_FIXTURE.candidate,
        sha: SHA,
        ref: 'site-preview/brightwire',
        onMain: false,
      },
      ...over,
    });
  it('blocks approve with the reason and the branch name', () => {
    const g = approveGate(offMain(), 'casey@example.test');
    expect(g).toMatchObject({ visible: true, enabled: false });
    expect(g.reason).toMatch(/not on main/);
    expect(g.reason).toMatch(/site-preview\/brightwire/);
  });
  it('offers Request publish when the pending request is for another commit than dev serves', async () => {
    const { canRequestPublish } = await import('../website/publish-status');
    expect(canRequestPublish(statusWith({ pending: null }))).toBe(true);
    expect(canRequestPublish(statusWith())).toBe(false);
    expect(
      canRequestPublish(
        statusWith({
          pending: {
            ...pending,
            status: 'needs-human',
            payload: { sha: 'fff0000fff0000fff0000fff0000fff0000fff00' },
          },
        }),
      ),
    ).toBe(true);
    expect(
      canRequestPublish(
        statusWith({
          pending: {
            ...pending,
            status: 'approved',
            payload: { sha: 'fff0000fff0000fff0000fff0000fff0000fff00' },
          },
        }),
      ),
    ).toBe(false);
  });
  it('blocks Request publish too, so Pulse never files a request the Control API must refuse', () => {
    expect(requestPublishBlock(offMain({ pending: null }))).toMatch(/not on main/);
    expect(requestPublishBlock(statusWith({ pending: null }))).toBeNull();
    expect(
      requestPublishBlock(
        statusWith({ pending: null, candidate: { ...STATUS_FIXTURE.candidate, onMain: null } }),
      ),
    ).toBeNull();
  });
  it("says ahead by N and behind by M (or diverged) from the compare, not just 'not on main'", () => {
    const diverged = statusWith({
      candidate: {
        ...STATUS_FIXTURE.candidate,
        sha: SHA,
        ref: 'site-preview/brightwire',
        onMain: false,
        aheadBy: 2,
        behindBy: 3,
      },
      pending: null,
    });
    expect(requestPublishBlock(diverged)).toMatch(
      /ahead by 2 and behind by 3 commits \(diverged\)/,
    );
    expect(
      approveGate(statusWith({ candidate: diverged.candidate }), 'casey@example.test').reason,
    ).toMatch(/ahead by 2 and behind by 3 commits \(diverged\)/);
    const aheadOnly = statusWith({
      candidate: { ...STATUS_FIXTURE.candidate, sha: SHA, onMain: false, aheadBy: 4, behindBy: 0 },
      pending: null,
    });
    expect(requestPublishBlock(aheadOnly)).toMatch(/ahead by 4 commits/);
    expect(requestPublishBlock(aheadOnly)).not.toMatch(/diverged/);
    // Unknown counts still block with the plain reason.
    expect(requestPublishBlock(offMain({ pending: null }))).not.toMatch(/compare with main/);
  });
  it('lists the dev check warnings (noindex routes, broken links, missing assets) before a promote', () => {
    const checks = {
      internalLinks: { broken: [{ route: '/about/', href: '/team/' }] },
      assets: { missing: [{ route: '/about/', href: '/media/x.png' }] },
      robots: { noindexRoutes: ['/legal/', '/draft/'] },
      canonical: { mismatches: [] },
      ranAt: '2026-11-02T10:00:00Z',
    };
    const s = statusWith({
      dev: { ...STATUS_FIXTURE.dev, manifest: { ...STATUS_FIXTURE.dev.manifest, checks } },
    });
    const warnings = devCheckWarnings(s);
    expect(warnings.join('\n')).toMatch(/2 routes marked noindex: \/legal\/, \/draft\//);
    expect(warnings.join('\n')).toMatch(/1 broken internal link: \/about\/ → \/team\//);
    expect(warnings.join('\n')).toMatch(/1 missing asset: \/about\/ → \/media\/x\.png/);
    expect(devCheckWarnings(statusWith())).toEqual([]);
    expect(
      devCheckWarnings(
        statusWith({
          dev: {
            ...STATUS_FIXTURE.dev,
            manifest: { ...STATUS_FIXTURE.dev.manifest, checks: null },
          },
        }),
      ),
    ).toEqual([]);
  });
});

describe('withdraw (rollout RO01): a publisher can close a superseded or changes-requested request', () => {
  const other = 'fff0000fff0000fff0000fff0000fff0000fff00';
  it('is offered to a listed publisher when the dev site serves another commit than the request', () => {
    expect(
      canWithdraw(
        statusWith({ pending: { ...pending, payload: { sha: other } } }),
        'casey@example.test',
      ),
    ).toBe(true);
  });
  it('is offered when changes were requested (needs-human), even for the current build', () => {
    expect(
      canWithdraw(
        statusWith({ pending: { ...pending, status: 'needs-human' } }),
        'casey@example.test',
      ),
    ).toBe(true);
  });
  it("is not offered for the current build's open request (approve or request changes instead)", () => {
    expect(canWithdraw(statusWith(), 'casey@example.test')).toBe(false);
  });
  it('is never offered to non-publishers, without a request, or once the request is approved or applied', () => {
    expect(
      canWithdraw(
        statusWith({ pending: { ...pending, payload: { sha: other } } }),
        'viewer@example.test',
      ),
    ).toBe(false);
    expect(canWithdraw(statusWith({ pending: null }), 'casey@example.test')).toBe(false);
    expect(
      canWithdraw(
        statusWith({ pending: { ...pending, status: 'approved', payload: { sha: other } } }),
        'casey@example.test',
      ),
    ).toBe(false);
    expect(
      canWithdraw(
        statusWith({ pending: { ...pending, status: 'applied', payload: { sha: other } } }),
        'casey@example.test',
      ),
    ).toBe(false);
  });
  it('step-up cookie carries a withdraw action', () => {
    const c: StepupCookie = {
      v: 1,
      confirmationId: 'cnf_w',
      requestId: 'r-1',
      nonce: 'n'.repeat(32),
      action: 'withdraw',
      note: null,
      userId: 'u1',
      summary: { host: null, sha: other, builtAt: null, changedRoutes: [], changedRoutesTotal: 0 },
      exp: Date.now() + STEPUP_TTL_MS,
    };
    const back = unsealStepup(sealStepup(c, 'secret-1'), 'secret-1');
    expect(back?.action).toBe('withdraw');
  });
});

describe('site release roles', () => {
  const publishers = ['casey@example.test'];
  it('spoke-admin and hub-admin approve; spoke-user may only request, even when the email is still listed', () => {
    expect(siteReleaseDecision(['spoke-admin'], 'new@example.test', [])).toBe('approve');
    expect(siteReleaseDecision(['hub-admin'], 'casey@brightwire.ai', [])).toBe('approve');
    expect(siteReleaseDecision(['spoke-user'], 'casey@example.test', publishers)).toBe('request');
    expect(
      siteReleaseDecision(['spoke-user', 'spoke-admin'], 'casey@example.test', publishers),
    ).toBe('approve');
    expect(siteReleaseDecision(['pulse-viewer'], 'casey@example.test', publishers)).toBe('approve');
    expect(siteReleaseDecision(['pulse-viewer'], 'viewer@example.test', publishers)).toBe('none');
    expect(siteReleaseDecision(undefined, 'casey@example.test', publishers)).toBe('approve');
    expect(
      approveGate(statusWith(), 'casey@example.test', { roles: ['spoke-user'] }),
    ).toMatchObject({ visible: false });
    expect(
      approveGate(statusWith({ publishers: [] }), 'it@example.test', { roles: ['spoke-admin'] }),
    ).toMatchObject({ visible: true, enabled: true });
  });
});

describe('approve gate', () => {
  it('shows an enabled Approve for a listed publisher when the dev build is the requested SHA', () => {
    expect(approveGate(statusWith(), 'casey@example.test')).toMatchObject({
      visible: true,
      enabled: true,
      reason: null,
    });
  });
  it('hides the button for a viewer who is not a listed publisher', () => {
    expect(approveGate(statusWith(), 'viewer@example.test')).toMatchObject({
      visible: false,
      enabled: false,
    });
    expect(approveGate(statusWith(), null)).toMatchObject({ visible: false });
    expect(approveGate(statusWith({ publishers: [] }), 'casey@example.test')).toMatchObject({
      visible: false,
    });
  });
  it('a newer dev build than the request disables approve with the reason', () => {
    const s = statusWith({
      pending: { ...pending, payload: { sha: 'fff0000fff0000fff0000fff0000fff0000fff00' } },
    });
    const g = approveGate(s, 'casey@example.test');
    expect(g).toMatchObject({ visible: true, enabled: false });
    expect(g.reason).toMatch(/dev site now serves abc1234d/);
  });
  it('a Control API refusal (stale build, limit, frozen) disables approve with the Control API reason', () => {
    const g = approveGate(statusWith(), 'casey@example.test', {
      controlApiReason: 'dev build changed since the confirmation was prepared',
    });
    expect(g).toMatchObject({
      enabled: false,
      reason: 'dev build changed since the confirmation was prepared',
    });
  });
  it('frozen, daily limit, missing dev commit and readiness failures block; a newer main commit only warns', () => {
    expect(approveGate(statusWith({ frozen: true }), 'casey@example.test').enabled).toBe(false);
    expect(approveGate(statusWith({ dailyRemaining: 0 }), 'casey@example.test').enabled).toBe(
      false,
    );
    expect(
      approveGate(
        statusWith({ dev: { ...STATUS_FIXTURE.dev, manifest: { builtAt: 'x' } } }),
        'casey@example.test',
      ).reason,
    ).toMatch(/source commit/);
    expect(
      approveGate(statusWith(), 'casey@example.test', { readinessBlock: 'broken link on /about/' }),
    ).toMatchObject({ enabled: false, reason: 'broken link on /about/' });
    const stale = approveGate(statusWith({ stale: true }), 'casey@example.test');
    expect(stale.enabled).toBe(true);
    expect(stale.warning).toMatch(/newer commit/i);
  });
  it('no pending request: nothing to approve', () => {
    expect(
      approveGate(normalizeSiteReviewStatus(STATUS_FIXTURE), 'casey@example.test'),
    ).toMatchObject({ visible: true, enabled: false });
  });
});

describe('post-approval status badges (plan 2.4)', () => {
  const applied: ControlApiRequest = {
    ...pending,
    status: 'applied',
    application: { tag: 'site-vabc1234d-req-1', sha: SHA, repo: 'o/sample-content' },
    appliedAt: '2026-09-29T10:01:00Z',
  } as ControlApiRequest;
  const prodAt = (manifest: Record<string, unknown>, verify?: unknown, release?: unknown) =>
    normalizeSiteReviewStatus({
      ...STATUS_FIXTURE,
      prod: {
        url: STATUS_FIXTURE.prod.url,
        manifest,
        ...(release ? { release } : {}),
        ...(verify !== undefined ? { verify } : {}),
      },
    });
  const old = {
    builtAt: '2026-09-20T08:00:00Z',
    source: { sha: '0000111122223333444455556666777788889999' },
  };

  it('approved: request applied, tag exists, no release snapshot yet', () => {
    expect(publishState(applied, prodAt(old), NOW).badge).toBe('approved');
  });
  it('building: release snapshot at the SHA, prod manifest not yet', () => {
    expect(
      publishState(applied, prodAt(old, undefined, { tag: 'site-vabc1234d-req-1', sha: SHA }), NOW)
        .badge,
    ).toBe('building');
  });
  it('live only when verify passed and the public endpoint serves the request SHA (prod.verify.servedSha)', () => {
    expect(
      publishState(
        applied,
        prodAt({ source: { sha: SHA } }, { result: 'pass', servedSha: SHA }),
        NOW,
      ).badge,
    ).toBe('live');
    expect(
      publishState(
        applied,
        prodAt({ release: { sha: SHA, tag: 't' } }, { ok: true, servedSha: SHA }),
        NOW,
      ).badge,
    ).toBe('live');
    expect(
      publishState(applied, prodAt({ source: { sha: SHA } }, { result: 'pass' }), NOW).badge,
    ).toBe('building');
    expect(publishState(applied, prodAt({ source: { sha: SHA } }), NOW).badge).toBe('building');
    expect(
      publishState(applied, prodAt({ source: { sha: SHA } }, { result: 'unknown' }), NOW).badge,
    ).toBe('building');
    expect(publishState(applied, prodAt(old, { result: 'pass' }), NOW).badge).not.toBe('live');
  });
  it('a successful API answer alone never yields live', () => {
    expect(publishState(applied, normalizeSiteReviewStatus({}), NOW).badge).toBe('approved');
  });
  it('failed: verify failed at the SHA, a failed build, or 30 minutes without progress', () => {
    expect(
      publishState(
        applied,
        prodAt({ source: { sha: SHA } }, { result: 'fail', servedSha: SHA }),
        NOW,
      ).badge,
    ).toBe('failed');
    expect(
      publishState(applied, prodAt({ ...old, build: 'failed' }, undefined, { sha: SHA }), NOW)
        .badge,
    ).toBe('failed');
    expect(publishState(applied, prodAt(old), Date.parse('2026-09-29T10:31:01Z')).badge).toBe(
      'failed',
    );
    expect(
      publishState(
        {
          ...applied,
          status: 'needs-human',
          decisionNote: 'application failed: tag exists',
        } as ControlApiRequest,
        prodAt(old),
        NOW,
      ).badge,
    ).toBe('failed');
  });
  it('links the public site only when live', () => {
    expect(
      publishState(
        applied,
        prodAt({ source: { sha: SHA } }, { result: 'pass', servedSha: SHA }),
        NOW,
      ).links.site,
    ).toBe('https://www.sample.example.test');
    expect(publishState(applied, prodAt(old), NOW).links.site).toBeNull();
    expect(publishState(applied, prodAt(old), NOW).links.tag).toBe(
      'https://github.com/o/sample-content/releases/tag/site-vabc1234d-req-1',
    );
  });
  it('waiting and changes-requested are distinct from the four release badges', () => {
    expect(publishState(pending, prodAt(old), NOW).badge).toBe('waiting');
    expect(publishState({ ...pending, status: 'rejected' }, prodAt(old), NOW).badge).toBe(
      'changes-requested',
    );
    expect(publishState({ ...pending, status: 'closed' }, prodAt(old), NOW).detail).toMatch(
      /not refused/,
    );
  });
  it('a withdrawn request says withdrawn by the role-named publisher, not refused; a real rejection keeps its wording', () => {
    const withdrawn = {
      ...pending,
      status: 'rejected',
      approval: {
        decision: 'withdrawn',
        kind: 'tenant-user',
        role: 'spoke-admin',
        note: 'superseded by the new build',
      },
    } as ControlApiRequest;
    const s = publishState(withdrawn, prodAt(old), NOW);
    expect(s.badge).toBe('changes-requested');
    expect(s.detail).toBe(
      'Withdrawn by the spoke-admin in Pulse: superseded by the new build. Nothing was published.',
    );
    const byHub = {
      ...pending,
      status: 'rejected',
      approval: { decision: 'withdrawn', kind: 'hub-admin' },
    } as ControlApiRequest;
    expect(publishState(byHub, prodAt(old), NOW).detail).toBe(
      'Withdrawn by the hub-admin in Pulse. Nothing was published.',
    );
    const legacy = {
      ...pending,
      status: 'rejected',
      approval: { decision: 'withdrawn', kind: 'tenant-user' },
    } as ControlApiRequest;
    expect(publishState(legacy, prodAt(old), NOW).detail).toBe(
      'Withdrawn by the publisher in Pulse. Nothing was published.',
    );
    expect(publishState({ ...pending, status: 'rejected' }, prodAt(old), NOW).detail).toBe(
      'Changes were requested.',
    );
  });
  it('polls every 10 s for five minutes, then every minute', () => {
    expect(pollDelayMs(0)).toBe(10_000);
    expect(pollDelayMs(5 * 60_000 - 1)).toBe(10_000);
    expect(pollDelayMs(5 * 60_000)).toBe(60_000);
  });
});

// ---- BFF routes: prepare, approve, reject, callback ----
const authMock = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/lib/auth', () => ({ auth: async () => authMock.session }));
const capi = vi.hoisted(() => ({
  calls: [] as { method: string; path: string; body: unknown }[],
  answers: {} as Record<string, { status: number; body: unknown }>,
}));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await orig<typeof import('../control-api')>();
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname + new URL(String(url)).search;
    const method = init?.method ?? 'GET';
    capi.calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const a = capi.answers[`${method} ${new URL(String(url)).pathname}`] ?? {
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
  PULSE_MODULES: 'site',
  PULSE_TENANT_SLUG: 'sample',
  PULSE_PUBLIC_URL: 'https://sample-pulse.example.test',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'client-sample',
  CONTROL_API_URL: 'http://control-api.test',
  PULSE_DASHBOARDS_BUCKET: 'proj-sample-dashboards',
  PULSE_DATASETS_BUCKET: 'proj-sample-datasets',
  PULSE_AUTH_SECRET: SECRET,
};

function req(url: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.cookie) headers.cookie = `${STEPUP_COOKIE}=${init.cookie}`;
  return new NextRequest(new URL(url, ENV.PULSE_PUBLIC_URL), {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
}

describe('BFF publish routes', () => {
  beforeEach(async () => {
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    (await import('../config')).resetConfigForTests();
    capi.calls = [];
    capi.answers = {
      'GET /api/tenants/sample/site-review': { status: 200, body: { ...STATUS_FIXTURE, pending } },
    };
    authMock.session = {
      user: { id: 'kc-sub-1', email: 'casey@example.test', roles: ['pulse-viewer'] },
    };
  });

  it('prepare returns the summary (no nonce) and seals the nonce into the step-up cookie', async () => {
    capi.answers['POST /api/tenants/sample/requests/req-1/publisher-confirmation'] = {
      status: 200,
      body: {
        confirmationId: 'conf-1',
        nonce: 'nonce-abc',
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        summary: {
          host: 'www.sample.example.test',
          sha: SHA,
          builtAt: '2026-09-29T10:00:00Z',
          changedRoutes: ['/blog/hello/'],
        },
      },
    };
    const { POST } = await import('@/app/api/website/publish/prepare/route');
    const res = await POST(
      req('/api/website/publish/prepare', {
        method: 'POST',
        body: { requestId: 'req-1', action: 'approve' },
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain('nonce-abc');
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      confirmationId: 'conf-1',
      next: '/website/publish/confirm?c=conf-1',
      summary: { host: 'www.sample.example.test', sha: SHA },
    });
    const set = res.cookies.get(STEPUP_COOKIE);
    expect(set?.httpOnly).toBe(true);
    expect(set?.sameSite).toBe('lax');
    const sealed = unsealStepup(set?.value, SECRET, Date.now());
    expect(sealed).toMatchObject({
      confirmationId: 'conf-1',
      requestId: 'req-1',
      nonce: 'nonce-abc',
      action: 'approve',
      userId: 'kc-sub-1',
    });
    expect(sealed?.idToken).toBeUndefined();
  });
  it('prepare refuses a viewer who is not a listed publisher before calling the Control API', async () => {
    authMock.session = {
      user: { id: 'kc-sub-2', email: 'viewer@example.test', roles: ['pulse-viewer'] },
    };
    const { POST } = await import('@/app/api/website/publish/prepare/route');
    const res = await POST(
      req('/api/website/publish/prepare', {
        method: 'POST',
        body: { requestId: 'req-1', action: 'approve' },
      }),
    );
    expect(res.status).toBe(403);
    expect(capi.calls.some((c) => c.path.includes('publisher-confirmation'))).toBe(false);
  });
  it('prepare cancel is only for a spoke admin or hub admin, and the reason is sealed for step-up', async () => {
    const { POST } = await import('@/app/api/website/publish/prepare/route');
    const denied = await POST(
      req('/api/website/publish/prepare', {
        method: 'POST',
        body: { requestId: 'req-1', action: 'cancel', note: 'stale' },
      }),
    );
    expect(denied.status).toBe(403);
    expect(capi.calls.some((c) => c.path.includes('publisher-cancel'))).toBe(false);
    const missing = await POST(
      req('/api/website/publish/prepare', {
        method: 'POST',
        body: { requestId: 'req-1', action: 'cancel' },
      }),
    );
    expect(missing.status).toBe(400);
    authMock.session = {
      user: { id: 'kc-sub-1', email: 'lead@example.test', roles: ['spoke-admin', 'pulse-viewer'] },
    };
    capi.answers['POST /api/tenants/sample/requests/req-1/publisher-cancel-confirmation'] = {
      status: 200,
      body: {
        confirmationId: 'conf-c',
        nonce: 'nonce-cancel',
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        summary: { sha: SHA, status: 'open', intent: 'cancel' },
      },
    };
    const res = await POST(
      req('/api/website/publish/prepare', {
        method: 'POST',
        body: { requestId: 'req-1', action: 'cancel', note: 'stale preview' },
      }),
    );
    expect(res.status).toBe(200);
    const sealed = unsealStepup(res.cookies.get(STEPUP_COOKIE)?.value, SECRET, Date.now());
    expect(sealed).toMatchObject({
      confirmationId: 'conf-c',
      action: 'cancel',
      note: 'stale preview',
      nonce: 'nonce-cancel',
    });
    expect(
      capi.calls.some(
        (c) => c.path === '/api/tenants/sample/requests/req-1/publisher-cancel-confirmation',
      ),
    ).toBe(true);
  });
  it('prepare surfaces the Control API reason (stale build) as a 409', async () => {
    capi.answers['POST /api/tenants/sample/requests/req-1/publisher-confirmation'] = {
      status: 409,
      body: { error: 'dev build abc1234d is not the requested commit' },
    };
    const { POST } = await import('@/app/api/website/publish/prepare/route');
    const res = await POST(
      req('/api/website/publish/prepare', {
        method: 'POST',
        body: { requestId: 'req-1', action: 'approve' },
      }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      'Control API: dev build abc1234d is not the requested commit',
    );
  });

  it('approve forwards the fresh ID token once and clears the cookie; the token never reaches the browser', async () => {
    const idToken = fakeIdToken({
      email: 'casey@example.test',
      auth_time: Math.floor(Date.now() / 1000),
      nonce: 'nonce-abc',
    });
    capi.answers['POST /api/tenants/sample/requests/req-1/publisher-approve'] = {
      status: 200,
      body: { ...pending, status: 'applied' },
    };
    const { POST } = await import('@/app/api/website/publish/approve/route');
    const sealed = sealStepup(cookie({ idToken, exp: Date.now() + 60_000 }), SECRET);
    const res = await POST(
      req('/api/website/publish/approve', {
        method: 'POST',
        body: { confirmationId: 'conf-1' },
        cookie: sealed,
      }),
    );
    expect(res.status).toBe(200);
    const call = capi.calls.find(
      (c) => c.path === '/api/tenants/sample/requests/req-1/publisher-approve',
    );
    expect(call?.body).toEqual({ confirmationId: 'conf-1', idToken });
    const text = await res.text();
    expect(text).not.toContain(idToken);
    const cleared = res.cookies.get(STEPUP_COOKIE);
    expect(cleared?.value).toBe('');
    expect(cleared?.maxAge).toBe(0);
  });
  it('approve refuses without a step-up token, for another confirmation, or for another Pulse user', async () => {
    const { POST } = await import('@/app/api/website/publish/approve/route');
    const noToken = sealStepup(cookie({ exp: Date.now() + 60_000 }), SECRET);
    expect(
      (
        await POST(
          req('/api/website/publish/approve', {
            method: 'POST',
            body: { confirmationId: 'conf-1' },
            cookie: noToken,
          }),
        )
      ).status,
    ).toBe(409);
    const withToken = sealStepup(cookie({ idToken: 'a.b.c', exp: Date.now() + 60_000 }), SECRET);
    expect(
      (
        await POST(
          req('/api/website/publish/approve', {
            method: 'POST',
            body: { confirmationId: 'conf-2' },
            cookie: withToken,
          }),
        )
      ).status,
    ).toBe(409);
    authMock.session = {
      user: { id: 'kc-sub-9', email: 'casey@example.test', roles: ['pulse-viewer'] },
    };
    expect(
      (
        await POST(
          req('/api/website/publish/approve', {
            method: 'POST',
            body: { confirmationId: 'conf-1' },
            cookie: withToken,
          }),
        )
      ).status,
    ).toBe(409);
    expect(capi.calls.some((c) => c.path.includes('publisher-approve'))).toBe(false);
  });
  it('reject forwards the note typed before the step-up', async () => {
    const idToken = fakeIdToken({ email: 'casey@example.test' });
    capi.answers['POST /api/tenants/sample/requests/req-1/publisher-reject'] = {
      status: 200,
      body: { ...pending, status: 'needs-human' },
    };
    const { POST } = await import('@/app/api/website/publish/reject/route');
    const sealed = sealStepup(
      cookie({
        action: 'reject',
        note: 'Hero image is cropped on mobile',
        idToken,
        exp: Date.now() + 60_000,
      }),
      SECRET,
    );
    const res = await POST(
      req('/api/website/publish/reject', {
        method: 'POST',
        body: { confirmationId: 'conf-1' },
        cookie: sealed,
      }),
    );
    expect(res.status).toBe(200);
    expect(capi.calls.find((c) => c.path.endsWith('/publisher-reject'))?.body).toEqual({
      confirmationId: 'conf-1',
      idToken,
      note: 'Hero image is cropped on mobile',
    });
  });

  it('the step-up callback refuses a state mismatch and never exchanges the code', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const { GET } = await import('@/app/api/website/stepup/callback/route');
    const sealed = sealStepup(
      cookie({ state: 'state-good', codeVerifier: 'verifier', exp: Date.now() + 60_000 }),
      SECRET,
    );
    const res = await GET(
      req('/api/website/stepup/callback?code=abc&state=state-evil', { cookie: sealed }),
    );
    expect(res.status).toBe(303);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const loc = new URL(res.headers.get('location')!);
    expect(loc.pathname).toBe('/website/publish/confirm');
    expect(loc.searchParams.get('c')).toBe('conf-1');
    expect(loc.searchParams.get('error')).toBe('state');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('request files a site-publish with channel pulse for the served dev SHA (not a client-supplied one)', async () => {
    capi.answers['GET /api/tenants/sample/site-review'] = { status: 200, body: STATUS_FIXTURE };
    capi.answers['POST /api/tenants/sample/requests'] = {
      status: 201,
      body: { ...pending, id: 'req-2' },
    };
    const { POST } = await import('@/app/api/website/request/route');
    // The route takes no body at all: the SHA comes from the read model's dev manifest.
    const res = await POST();
    expect(res.status).toBe(201);
    const call = capi.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/tenants/sample/requests',
    );
    expect(call?.body).toMatchObject({
      kind: 'site-publish',
      payload: {
        sha: SHA,
        channel: 'pulse',
        hostnames: ['www.sample.example.test'],
        requestedBy: 'casey@example.test',
        via: 'pulse',
      },
    });
  });
});

describe('cancel a pending publish request', () => {
  it('is offered to a spoke admin or hub admin while the request is still pending', () => {
    for (const status of ['open', 'needs-human', 'approved'] as const) {
      expect(canCancel(statusWith({ pending: { ...pending, status } }), true)).toBe(true);
    }
    expect(canCancel(statusWith(), false)).toBe(false);
    expect(canCancel(statusWith({ pending: { ...pending, status: 'applied' } }), true)).toBe(false);
    expect(canCancel(statusWith({ pending: { ...pending, status: 'cancelled' } }), true)).toBe(
      false,
    );
    expect(canCancel(statusWith({ pending: null }), true)).toBe(false);
  });
  it('a cancelled request says nothing was published', () => {
    const cancelled = {
      ...pending,
      status: 'cancelled',
      decisionNote: 'stale preview',
    } as ControlApiRequest;
    expect(publishState(cancelled, statusWith({ pending: null }), NOW)).toMatchObject({
      badge: 'changes-requested',
      detail: 'stale preview',
    });
  });
  it('the review panel shows a reason field and Cancel for a spoke admin, and hides it otherwise', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ReviewPanel } = await import('@/app/website/review-panel');
    const adminHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: statusWith(),
        viewer: { email: 'lead@example.test', isPublisher: false, canCancel: true },
        onChanged: () => {},
      }),
    );
    expect(adminHtml).toContain('Cancel request');
    expect(adminHtml).toContain('aria-expanded="false"');
    expect(adminHtml).not.toContain('Why cancel this request?');
    expect(adminHtml).not.toContain('Approve for production');
    const viewerHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: statusWith(),
        viewer: { email: 'viewer@example.test', isPublisher: false, canCancel: false },
        onChanged: () => {},
      }),
    );
    expect(viewerHtml).not.toContain('Cancel request');
  });
  it('the confirm panel names cancel and says nothing is published', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ConfirmPanel } = await import('@/app/website/publish/confirm/confirm-panel');
    const html = renderToStaticMarkup(
      createElement(ConfirmPanel, {
        confirmationId: 'cnf_c',
        requestId: 'req-1',
        action: 'cancel',
        note: 'stale preview',
        summary: { host: null, sha: SHA, builtAt: null, changedRoutes: [], changedRoutesTotal: 0 },
        signedInAs: 'lead@example.test',
        sessionEmail: 'lead@example.test',
        authTime: NOW / 1000,
        viaSession: false,
        expiresAt: NOW + STEPUP_TTL_MS,
      }),
    );
    expect(html).toContain('Cancel request');
    expect(html).toContain('Nothing is published');
    expect(html).toContain('stale preview');
  });
  it('the confirm panel confirms with the current session and offers no second sign-in', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ConfirmPanel } = await import('@/app/website/publish/confirm/confirm-panel');
    const html = renderToStaticMarkup(
      createElement(ConfirmPanel, {
        confirmationId: 'cnf_a',
        requestId: 'req-2',
        action: 'approve',
        note: null,
        summary: {
          host: 'www.sample.example.test',
          sha: SHA,
          builtAt: '2026-09-29T10:00:00Z',
          changedRoutes: [{ route: '/blog/hello/', path: null, kind: null }],
          changedRoutesTotal: 1,
        },
        signedInAs: 'lead@example.test',
        sessionEmail: 'lead@example.test',
        authTime: null,
        viaSession: true,
        // The panel reads the wall clock, so the confirmation must still be live to render the session text.
        expiresAt: Date.now() + STEPUP_TTL_MS,
      }),
    );
    expect(html).toContain('no second sign-in');
    expect(html).not.toContain('Sign in again');
    expect(html).toContain('Approve for production');
  });
});

describe('review panel and status badge rendering', () => {
  it('a non-publisher sees no Approve button; a publisher sees it enabled', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ReviewPanel } = await import('@/app/website/review-panel');
    const viewerHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: statusWith(),
        viewer: { email: 'viewer@example.test', isPublisher: false },
        onChanged: () => {},
      }),
    );
    expect(viewerHtml).not.toContain('Approve for production');
    expect(viewerHtml).toContain('Only a spoke-admin of this spoke can approve');
    const pubHtml = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: statusWith(),
        viewer: { email: 'casey@example.test', isPublisher: true },
        onChanged: () => {},
      }),
    );
    expect(pubHtml).toContain('Approve for production');
    expect(pubHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>.{0,200}Approve for production/);
  });
  it('a stale dev build renders Approve disabled with the reason, linked by aria-describedby', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ReviewPanel } = await import('@/app/website/review-panel');
    const s = statusWith({
      pending: { ...pending, payload: { sha: 'fff0000fff0000fff0000fff0000fff0000fff00' } },
    });
    const html = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: s,
        viewer: { email: 'casey@example.test', isPublisher: true },
        onChanged: () => {},
      }),
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-describedby="approve-reason"/);
    expect(html).toContain('The dev site now serves abc1234d');
  });
  it('the badge names its state in text and links the site only when live', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { PublishBadgeView } = await import('@/app/website/publish-tracker');
    const applied = {
      ...pending,
      status: 'applied',
      application: { tag: 'site-vabc-req-1', repo: 'o/sample-content' },
      appliedAt: new Date().toISOString(),
    } as ControlApiRequest;
    const live = normalizeSiteReviewStatus({
      ...STATUS_FIXTURE,
      prod: {
        url: STATUS_FIXTURE.prod.url,
        manifest: { source: { sha: SHA } },
        verify: { result: 'pass', servedSha: SHA },
      },
    });
    const html = renderToStaticMarkup(
      createElement(PublishBadgeView, { request: applied, status: live }),
    );
    expect(html).toContain('live');
    expect(html).toContain('Open the live site');
    const building = renderToStaticMarkup(
      createElement(PublishBadgeView, {
        request: applied,
        status: normalizeSiteReviewStatus(STATUS_FIXTURE),
      }),
    );
    expect(building).not.toContain('Open the live site');
  });
  it('the review panel shows the dev check warnings beside Request publish', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ReviewPanel } = await import('@/app/website/review-panel');
    const checks = {
      internalLinks: { broken: [{ route: '/about/', href: '/team/' }] },
      assets: { missing: [] },
      robots: { noindexRoutes: ['/draft/'] },
      canonical: { mismatches: [] },
      ranAt: '2026-11-02T10:00:00Z',
    };
    const s = statusWith({
      pending: null,
      dev: { ...STATUS_FIXTURE.dev, manifest: { ...STATUS_FIXTURE.dev.manifest, checks } },
    });
    const html = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: s,
        viewer: { email: 'casey@example.test', isPublisher: true },
        onChanged: () => {},
      }),
    );
    expect(html).toContain('Dev build checks to fix before this goes to production');
    expect(html).toMatch(/1 route marked noindex: \/draft\//);
    expect(html).toMatch(/1 broken internal link: \/about\/ → \/team\//);
    const clean = renderToStaticMarkup(
      createElement(ReviewPanel, {
        status: statusWith({ pending: null }),
        viewer: { email: 'casey@example.test', isPublisher: true },
        onChanged: () => {},
      }),
    );
    expect(clean).not.toContain('Dev build checks');
  });
  it('the pending panel lists the rest of the waiting queue with a count and marks live-sha rows skipped', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { IdentityPanels } = await import('@/app/website/website-review');
    const LIVE_SHA = '0000111122223333444455556666777788889999';
    const waiting = [
      { id: 'req-1', status: 'open', sha: SHA, createdAt: '2026-09-29T11:30:00Z' },
      {
        id: 'req-975dabce',
        status: 'needs-human',
        sha: 'fff0000fff0000fff0000fff0000fff0000fff00',
        createdAt: '2026-09-27T10:40:00Z',
      },
    ];
    const staleWaiting = [
      { id: 'req-live', status: 'open', sha: LIVE_SHA, createdAt: '2026-09-26T09:00:00Z' },
    ];
    const s = statusWith({ pending: { ...pending, id: 'req-1' }, waiting, staleWaiting });
    const html = renderToStaticMarkup(createElement(IdentityPanels, { status: s }));
    expect(html).toContain('1 more publish request waiting');
    expect(html).toContain('req-975d');
    expect(html).toContain('needs-human');
    expect(html).toContain('Skipped, already live in production');
    expect(html).toContain('req-live');
    // No other waiting rows: no queue list, no stale note.
    const quiet = renderToStaticMarkup(createElement(IdentityPanels, { status: statusWith() }));
    expect(quiet).not.toContain('more publish request');
    expect(quiet).not.toContain('Skipped, already live');
  });
});

describe('session confirm path (2026-10-29: no second Keycloak login; 2026-10-30: a dead token re-signs in, never the step-up; 2026-11-01: no role anywhere is refused)', () => {
  const TOKEN = 'access-token-of-the-session';
  const active = { token: TOKEN, state: 'active' as const };
  it('a spoke-admin or hub-admin session with a usable token confirms approve, reject, withdraw and cancel directly', () => {
    for (const action of ['approve', 'reject', 'withdraw', 'cancel'] as const) {
      expect(confirmRoute(action, ['spoke-admin', 'pulse-viewer'], active)).toEqual({
        route: 'session',
        reason: 'ok',
      });
      expect(confirmRoute(action, ['hub-admin'], active)).toEqual({
        route: 'session',
        reason: 'ok',
      });
    }
  });
  it('a session with the role but no usable token is re-signed-in the ordinary way (never the step-up), with the reason', () => {
    // No token kept (signed in before Pulse stored one), the refresh refused, or a transient refresh failure:
    // the step-up (prompt=login, max_age=0) cannot complete for an identity-provider-brokered Keycloak user.
    expect(confirmRoute('approve', ['spoke-admin'], { token: null, state: 'none' })).toEqual({
      route: 'resign',
      reason: 'token-none',
    });
    expect(confirmRoute('approve', ['spoke-admin'], { token: null, state: 'reauth' })).toEqual({
      route: 'resign',
      reason: 'token-reauth',
    });
    expect(confirmRoute('approve', ['hub-admin'], { token: null, state: 'reauth' })).toEqual({
      route: 'resign',
      reason: 'token-reauth',
    });
    expect(confirmRoute('cancel', ['spoke-admin'], { token: null, state: 'retry' })).toEqual({
      route: 'resign',
      reason: 'token-retry',
    });
    expect(confirmRoute('withdraw', ['hub-admin'], { token: null, state: 'none' })).toEqual({
      route: 'resign',
      reason: 'token-none',
    });
  });
  it('a session without the role in any checked source is refused, never the step-up (a non-admin must not loop)', () => {
    for (const roles of [['spoke-user'], ['pulse-admin'], ['pulse-viewer'], undefined] as (
      | string[]
      | undefined
    )[]) {
      expect(confirmRoute('approve', roles, active), JSON.stringify(roles)).toEqual({
        route: 'refuse',
        reason: 'role-missing',
      });
    }
    expect(confirmRoute('cancel', ['spoke-user'], active)).toEqual({
      route: 'refuse',
      reason: 'role-missing',
    });
    expect(confirmRoute('withdraw', ['pulse-admin', 'pulse-viewer'], active)).toEqual({
      route: 'refuse',
      reason: 'role-missing',
    });
  });
  it('no role but only sign-in-time evidence (no usable token, rolesCurrent false) is one ordinary re-sign-in; current evidence refuses', () => {
    expect(
      confirmRoute('approve', ['pulse-viewer'], { token: null, state: 'none' }, false),
    ).toEqual({ route: 'resign', reason: 'role-stale' });
    expect(confirmRoute('approve', ['pulse-viewer'], { token: null, state: 'none' }, true)).toEqual(
      { route: 'refuse', reason: 'role-missing' },
    );
    // A usable token is current evidence whatever rolesCurrent says.
    expect(confirmRoute('approve', ['pulse-viewer'], active, false)).toEqual({
      route: 'refuse',
      reason: 'role-missing',
    });
  });
});
