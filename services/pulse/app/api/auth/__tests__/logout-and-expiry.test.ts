import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jwtMock = vi.hoisted(() => ({
  tokens: {} as Record<string, Record<string, unknown> | null>,
  calls: [] as { cookieName?: string; secureCookie?: boolean }[],
}));

vi.mock('@/lib/auth', () => ({ authSecret: () => 'x'.repeat(32) }));
vi.mock('next-auth/jwt', () => ({
  getToken: async (opts: { cookieName?: string; secureCookie?: boolean }) => {
    jwtMock.calls.push({ cookieName: opts.cookieName, secureCookie: opts.secureCookie });
    return opts.cookieName ? (jwtMock.tokens[opts.cookieName] ?? null) : null;
  },
}));

import { resetConfigForTests } from '@/lib/config';
import { GET as federatedLogout } from '../federated-logout/route';
import { GET as sessionExpired } from '../session-expired/route';

const ENV = {
  PULSE_TENANT_SLUG: 'hub',
  PULSE_MODE: 'hub',
  KEYCLOAK_URL: 'https://auth.example.test',
  KEYCLOAK_REALM: 'hub',
  CONTROL_API_URL: 'http://control-api:8080',
  PULSE_DASHBOARDS_BUCKET: 'hub-dashboards',
  PULSE_DATASETS_BUCKET: 'hub-datasets',
  PULSE_PUBLIC_URL: 'https://hub-pulse.example.test',
  PULSE_AUTH_SECRET: 'x'.repeat(32),
};

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  resetConfigForTests();
  jwtMock.tokens = {};
  jwtMock.calls = [];
});

afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfigForTests();
});

describe('GET /api/auth/federated-logout', () => {
  it('reads idToken from __Secure-authjs.session-token, clears all cookies, and sends id_token_hint', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = { idToken: 'id-tok-https' };
    const res = await federatedLogout(new Request('http://pulse:3000/api/auth/federated-logout'));
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.origin + loc.pathname).toBe(
      'https://auth.example.test/realms/hub/protocol/openid-connect/logout',
    );
    expect(loc.searchParams.get('id_token_hint')).toBe('id-tok-https');
    expect(loc.searchParams.get('client_id')).toBe('pulse');
    expect(loc.searchParams.get('post_logout_redirect_uri')).toBe(
      'https://hub-pulse.example.test/auth/signin',
    );
    expect(res.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token')?.maxAge).toBe(0);
    expect(res.cookies.get('__Host-authjs.csrf-token')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.csrf-token')?.maxAge).toBe(0);
  });

  it('clears chunked session cookies on logout', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = { idToken: 'id-tok-https' };
    const res = await federatedLogout(
      new Request('http://pulse:3000/api/auth/federated-logout', {
        headers: {
          cookie:
            '__Secure-authjs.session-token.0=aaa; __Secure-authjs.session-token.1=bbb; authjs.session-token.0=ccc',
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token.0')?.maxAge).toBe(0);
  });

  it('ends the Pulse session after Chat-initiated federated logout', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = {
      idToken: 'id-tok-https',
      sessionMaxExpiresAt: Date.now() + 3_600_000,
      lastActivityAt: Date.now() - 1_000,
    };
    const logout = await federatedLogout(
      new Request('http://pulse:3000/api/auth/federated-logout', {
        headers: { cookie: '__Secure-authjs.session-token=tok' },
      }),
    );
    expect(logout.status).toBe(302);
    expect(logout.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    expect(logout.cookies.get('authjs.session-token')?.maxAge).toBe(0);

    jwtMock.tokens = {};
    const expired = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: { cookie: '' },
      }),
    );
    expect(expired.status).toBe(302);
    expect(expired.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels',
    );
  });

  it('falls back to authjs.session-token when the secure cookie is absent', async () => {
    jwtMock.tokens['authjs.session-token'] = { idToken: 'id-tok-http' };
    const res = await federatedLogout(new Request('http://pulse:3000/api/auth/federated-logout'));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.searchParams.get('id_token_hint')).toBe('id-tok-http');
    expect(jwtMock.calls).toEqual([
      { cookieName: '__Secure-authjs.session-token', secureCookie: true },
      { cookieName: 'authjs.session-token', secureCookie: false },
    ]);
  });
});

describe('GET /api/auth/session-expired', () => {
  it('clears session cookies and redirects to /auth/signin with a safe callbackUrl', async () => {
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels'),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels',
    );
    expect(res.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token')?.maxAge).toBe(0);
  });

  it('clears chunked session cookies when the session is expired', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = {
      sessionMaxExpiresAt: Date.now() - 1,
      lastActivityAt: Date.now() - 1_000,
    };
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: '__Secure-authjs.session-token.0=aaa; __Secure-authjs.session-token.1=bbb',
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
  });

  it('clears a legacy session cookie that has no idle/max timestamps', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = {
      sub: 'u1',
      iat: Math.floor(Date.now() / 1000) - 60,
    };
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: { cookie: '__Secure-authjs.session-token=tok' },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels',
    );
    expect(res.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token')?.maxAge).toBe(0);
  });

  it('clears a legacy chunked session cookie that is missing one timestamp', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = {
      sub: 'u1',
      sessionMaxExpiresAt: Date.now() + 3_600_000,
    };
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: '__Secure-authjs.session-token.0=aaa; __Secure-authjs.session-token.1=bbb',
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels',
    );
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
  });

  it('leaves a valid session unchanged', async () => {
    const now = Date.now();
    jwtMock.tokens['__Secure-authjs.session-token'] = {
      sessionMaxExpiresAt: now + 3_600_000,
      lastActivityAt: now - 1_000,
    };
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: { cookie: '__Secure-authjs.session-token=tok' },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://hub-pulse.example.test/models');
    expect(res.cookies.get('__Secure-authjs.session-token')).toBeUndefined();
    expect(res.cookies.get('authjs.session-token')).toBeUndefined();
  });

  it('clears stale cookies when SessionExpiryWatcher sends the tab through session-expired', async () => {
    jwtMock.tokens['__Secure-authjs.session-token'] = {
      sessionMaxExpiresAt: Date.now() - 1,
      lastActivityAt: Date.now() - 1_000,
    };
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels%3Ftab%3Dhub', {
        headers: {
          cookie: '__Secure-authjs.session-token.0=aaa; __Secure-authjs.session-token.1=bbb',
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels%3Ftab%3Dhub',
    );
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
  });

  it('rejects unsafe callbackUrl values and falls back to /', async () => {
    for (const bad of ['//evil.example/x', 'https://evil.example/x', 'javascript:alert(1)']) {
      const res = await sessionExpired(
        new Request(
          `http://pulse:3000/api/auth/session-expired?callbackUrl=${encodeURIComponent(bad)}`,
        ),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(
        'https://hub-pulse.example.test/auth/signin?callbackUrl=%2F',
      );
    }
  });
});
