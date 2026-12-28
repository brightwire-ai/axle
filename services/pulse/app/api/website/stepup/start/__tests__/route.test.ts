/**
 * /api/website/stepup/start: a session whose Keycloak sign-in was brokered through an identity provider
 * (the `idp` claim on the session's ID token) cannot complete the step-up — prompt=login / max_age=0 asks
 * for a re-authentication the broker never performs, so Keycloak loops on its login page. The start route
 * refuses such a session with a readable error instead of redirecting to the realm. A realm (password)
 * sign-in still gets the full authorization request.
 */

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'test-auth-secret-0123456789abcdef';
const ORIGIN = 'https://pulse.example.test';
const AUTH_ENDPOINT = 'https://auth.example.test/realms/client-sample/protocol/openid-connect/auth';
const CNF = 'conf-1';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  idp: null as string | null,
  discovered: 0,
}));

vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: ORIGIN },
    auth: {
      keycloakUrl: 'https://auth.example.test',
      realm: 'client-sample',
      clientId: 'pulse',
      adminGroup: 'pulse-admins',
      viewerGroup: 'pulse-viewers',
    },
  }),
  issuerUrl: (cfg: { auth: { keycloakUrl: string; realm: string } }) =>
    `${cfg.auth.keycloakUrl}/realms/${cfg.auth.realm}`,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/modules', () => ({ websiteMode: () => 'review', isFeatureEnabled: () => true }));
vi.mock('@/lib/human/token', () => ({ sessionIdentityProvider: async () => state.idp }));
vi.mock('@/lib/website/stepup', async (orig) => {
  const real = await orig<typeof import('@/lib/website/stepup')>();
  return {
    ...real,
    discover: async () => {
      state.discovered += 1;
      return { authorization_endpoint: AUTH_ENDPOINT } as never;
    },
  };
});

import { STEPUP_COOKIE, type StepupCookie, sealStepup } from '@/lib/website/stepup';
import { GET } from '../route';

function cookie(over: Partial<StepupCookie> = {}): StepupCookie {
  return {
    v: 1,
    confirmationId: CNF,
    requestId: 'req-1',
    nonce: 'nonce-abc',
    action: 'approve',
    note: null,
    userId: 'kc-sub-1',
    summary: { host: null, sha: null, builtAt: null, changedRoutes: [], changedRoutesTotal: 0 },
    exp: Date.now() + 60_000,
    ...over,
  };
}

function req(c = CNF): NextRequest {
  return new NextRequest(`http://pulse:3000/api/website/stepup/start?c=${c}`, {
    headers: { cookie: `${STEPUP_COOKIE}=${sealStepup(cookie(), SECRET)}` },
  });
}

beforeEach(() => {
  process.env.PULSE_AUTH_SECRET = SECRET;
  state.user = { id: 'kc-sub-1', roles: ['spoke-user', 'pulse-viewer'] };
  state.idp = null;
  state.discovered = 0;
});
afterEach(() => {
  delete process.env.PULSE_AUTH_SECRET;
});

describe('GET /api/website/stepup/start', () => {
  it('refuses an identity-provider-brokered session with a readable error instead of the Keycloak loop', async () => {
    state.idp = 'google';
    const res = await GET(req());
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `${ORIGIN}/website/publish/confirm?c=${CNF}&error=brokered`,
    );
    expect(res.headers.get('location')).not.toContain('auth.example.test');
    expect(state.discovered).toBe(0);
  });

  it('a brokered session in the website-setup flow is refused readably too', async () => {
    state.idp = 'google';
    const r = new NextRequest(`http://pulse:3000/api/website/stepup/start?c=${CNF}`, {
      headers: {
        cookie: `${STEPUP_COOKIE}=${sealStepup(cookie({ purpose: 'site-setup' }), SECRET)}`,
      },
    });
    const res = await GET(r);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/website?setup=error-brokered`);
  });

  it('a realm (password) sign-in still gets the full step-up authorization request', async () => {
    const res = await GET(req());
    expect(res.status).toBe(303);
    expect(state.discovered).toBe(1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const url = new URL(res.headers.get('location')!);
    expect(url.origin + url.pathname).toBe(AUTH_ENDPOINT);
    expect(url.searchParams.get('prompt')).toBe('login');
    expect(url.searchParams.get('max_age')).toBe('0');
    expect(url.searchParams.get('nonce')).toBe('nonce-abc');
    expect(res.headers.get('set-cookie')).toContain(STEPUP_COOKIE);
  });

  it('a mismatched confirmation id is refused before anything else', async () => {
    const res = await GET(req('other-confirmation'));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/website?stepup=expired`);
    expect(state.discovered).toBe(0);
  });
});
