import { encode } from 'next-auth/jwt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth', () => ({ authSecret: () => 'x'.repeat(32) }));

import { resetConfigForTests } from '@/lib/config';
import { GET as federatedLogout } from '../federated-logout/route';
import { GET as sessionExpired } from '../session-expired/route';

const AUTH_SECRET = 'x'.repeat(32);

async function encodedCookie(name: string, token: Record<string, unknown>): Promise<string> {
  const value = await encode({ token, secret: AUTH_SECRET, salt: name });
  return `${name}=${value}`;
}

async function chunkedCookie(name: string, token: Record<string, unknown>): Promise<string> {
  const value = await encode({ token, secret: AUTH_SECRET, salt: name });
  const mid = Math.ceil(value.length / 2);
  return `${name}.0=${value.slice(0, mid)}; ${name}.1=${value.slice(mid)}`;
}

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
});

afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  resetConfigForTests();
});

describe('GET /api/auth/federated-logout', () => {
  it('reads idToken from a real __Secure-authjs.session-token cookie and sends id_token_hint', async () => {
    const res = await federatedLogout(
      new Request('http://pulse:3000/api/auth/federated-logout', {
        headers: {
          cookie: await encodedCookie('__Secure-authjs.session-token', { idToken: 'id-tok-https' }),
        },
      }),
    );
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

  it('reads idToken from chunked session cookies and clears those chunks', async () => {
    const res = await federatedLogout(
      new Request('http://pulse:3000/api/auth/federated-logout', {
        headers: {
          cookie: `${await chunkedCookie('__Secure-authjs.session-token', { idToken: 'id-tok-chunked' })}; authjs.session-token.0=ccc`,
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location') ?? '').searchParams.get('id_token_hint')).toBe(
      'id-tok-chunked',
    );
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
    expect(res.cookies.get('authjs.session-token.0')?.maxAge).toBe(0);
  });

  it('ends the Pulse session after Chat-initiated federated logout', async () => {
    const logout = await federatedLogout(
      new Request('http://pulse:3000/api/auth/federated-logout', {
        headers: {
          cookie: await encodedCookie('__Secure-authjs.session-token', {
            idToken: 'id-tok-https',
            sessionMaxExpiresAt: Date.now() + 3_600_000,
            lastActivityAt: Date.now() - 1_000,
          }),
        },
      }),
    );
    expect(logout.status).toBe(302);
    expect(logout.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    expect(logout.cookies.get('authjs.session-token')?.maxAge).toBe(0);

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

  it('falls back to a real authjs.session-token cookie when the secure cookie is absent', async () => {
    const res = await federatedLogout(
      new Request('http://pulse:3000/api/auth/federated-logout', {
        headers: {
          cookie: await encodedCookie('authjs.session-token', { idToken: 'id-tok-http' }),
        },
      }),
    );
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.searchParams.get('id_token_hint')).toBe('id-tok-http');
  });

  it('omits id_token_hint when the request has no session cookie', async () => {
    const res = await federatedLogout(new Request('http://pulse:3000/api/auth/federated-logout'));
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.searchParams.get('id_token_hint')).toBeNull();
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
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: await chunkedCookie('__Secure-authjs.session-token', {
            sessionMaxExpiresAt: Date.now() - 1,
            lastActivityAt: Date.now() - 1_000,
          }),
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.cookies.get('__Secure-authjs.session-token.0')?.maxAge).toBe(0);
    expect(res.cookies.get('__Secure-authjs.session-token.1')?.maxAge).toBe(0);
  });

  it('clears a legacy session cookie that has no idle/max timestamps', async () => {
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: await encodedCookie('__Secure-authjs.session-token', {
            sub: 'u1',
            iat: Math.floor(Date.now() / 1000) - 60,
          }),
        },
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
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: await chunkedCookie('__Secure-authjs.session-token', {
            sub: 'u1',
            sessionMaxExpiresAt: Date.now() + 3_600_000,
          }),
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

  it('clears a live-looking session when timeout env values are invalid', async () => {
    process.env.PULSE_SESSION_IDLE_SECONDS = '12h';
    const now = Date.now();
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: await encodedCookie('__Secure-authjs.session-token', {
            sessionMaxExpiresAt: now + 3_600_000,
            lastActivityAt: now - 1_000,
          }),
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels',
    );
    expect(res.cookies.get('__Secure-authjs.session-token')?.maxAge).toBe(0);
    delete process.env.PULSE_SESSION_IDLE_SECONDS;
  });

  it('leaves a valid session unchanged', async () => {
    const now = Date.now();
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels', {
        headers: {
          cookie: await encodedCookie('__Secure-authjs.session-token', {
            sessionMaxExpiresAt: now + 3_600_000,
            lastActivityAt: now - 1_000,
          }),
        },
      }),
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://hub-pulse.example.test/models');
    expect(res.cookies.get('__Secure-authjs.session-token')).toBeUndefined();
    expect(res.cookies.get('authjs.session-token')).toBeUndefined();
  });

  it('clears stale cookies when SessionExpiryWatcher sends the tab through session-expired', async () => {
    const res = await sessionExpired(
      new Request('http://pulse:3000/api/auth/session-expired?callbackUrl=%2Fmodels%3Ftab%3Dhub', {
        headers: {
          cookie: await chunkedCookie('__Secure-authjs.session-token', {
            sessionMaxExpiresAt: Date.now() - 1,
            lastActivityAt: Date.now() - 1_000,
          }),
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
