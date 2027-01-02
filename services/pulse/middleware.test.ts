import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jwtMock = vi.hoisted(() => ({
  tokens: {} as Record<string, Record<string, unknown> | null>,
  encode: vi.fn(async () => 'reencoded-jwt'),
}));

vi.mock('next-auth/jwt', () => ({
  getToken: async (opts: { cookieName?: string }) =>
    opts.cookieName ? (jwtMock.tokens[opts.cookieName] ?? null) : null,
  encode: jwtMock.encode,
}));

import { ACTIVITY_TOUCH_INTERVAL_MS } from './lib/session-policy';
import { middleware } from './middleware';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const SECURE = '__Secure-authjs.session-token';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  process.env.PULSE_MODE = 'hub';
  process.env.PULSE_AUTH_SECRET = 'x'.repeat(32);
  process.env.PULSE_SESSION_IDLE_SECONDS = '3600';
  process.env.PULSE_SESSION_MAX_SECONDS = '7200';
  jwtMock.tokens = {};
  jwtMock.encode.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.PULSE_MODE;
  delete process.env.PULSE_AUTH_SECRET;
  delete process.env.PULSE_SESSION_IDLE_SECONDS;
  delete process.env.PULSE_SESSION_MAX_SECONDS;
});

function req(
  path: string,
  init: { method?: string; cookie?: string; headers?: Record<string, string> } = {},
) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set('cookie', init.cookie);
  return new NextRequest(`https://hub-pulse.example.test${path}`, {
    method: init.method ?? 'GET',
    headers,
  });
}

describe('Pulse middleware session policy', () => {
  it('allows an active session and slides lastActivityAt after 5 minutes', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    const res = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(res.status).toBe(200);
    expect(jwtMock.encode).toHaveBeenCalledTimes(1);
    expect(jwtMock.encode).toHaveBeenCalledWith(
      expect.objectContaining({
        salt: SECURE,
        maxAge: 3600,
        token: expect.objectContaining({ lastActivityAt: NOW }),
      }),
    );
    expect(res.cookies.get(SECURE)?.value).toBe('reencoded-jwt');
    expect(res.cookies.get(SECURE)?.maxAge).toBe(3600);
  });

  it('slides a chunked session by rewriting chunks and clearing the base cookie', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    jwtMock.encode.mockResolvedValueOnce(`${'a'.repeat(4000)}${'b'.repeat(100)}`);
    const res = await middleware(req('/models', { cookie: `${SECURE}.0=aaa; ${SECURE}.1=bbb` }));
    expect(res.status).toBe(200);
    expect(res.cookies.get(`${SECURE}.0`)?.value).toBe('a'.repeat(3936));
    expect(res.cookies.get(`${SECURE}.1`)?.value).toBe(`${'a'.repeat(64)}${'b'.repeat(100)}`);
    expect(res.cookies.get(SECURE)?.maxAge).toBe(0);
    expect(res.cookies.get(`${SECURE}.0`)?.maxAge).toBe(3600);
  });

  it('slides lastActivityAt for an interactive RSC navigation', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    const res = await middleware(req('/queue', { cookie: `${SECURE}=tok`, headers: { rsc: '1' } }));
    expect(res.status).toBe(200);
    expect(jwtMock.encode).toHaveBeenCalledTimes(1);
    expect(res.cookies.get(SECURE)?.value).toBe('reencoded-jwt');
  });

  it('does not slide lastActivityAt for a background refresh request', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    const res = await middleware(
      req('/models', { cookie: `${SECURE}=tok`, headers: { 'x-pulse-background': '1' } }),
    );
    expect(res.status).toBe(200);
    expect(jwtMock.encode).not.toHaveBeenCalled();
    expect(res.cookies.get(SECURE)).toBeUndefined();
  });

  it('does not slide sequential background refresh requests from one timer tick', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    for (const path of ['/api/hub/today', '/api/hub/queue', '/api/hub/fleet']) {
      const res = await middleware(
        req(path, { cookie: `${SECURE}=tok`, headers: { 'x-pulse-background': '1' } }),
      );
      expect(res.status).toBe(200);
    }
    expect(jwtMock.encode).not.toHaveBeenCalled();
  });

  it('slides an interactive navigation during a background refresh', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    const background = await middleware(
      req('/api/hub/today', { cookie: `${SECURE}=tok`, headers: { 'x-pulse-background': '1' } }),
    );
    expect(background.status).toBe(200);
    expect(jwtMock.encode).not.toHaveBeenCalled();

    const interactive = await middleware(
      req('/queue', { cookie: `${SECURE}=tok`, headers: { rsc: '1' } }),
    );
    expect(interactive.status).toBe(200);
    expect(jwtMock.encode).toHaveBeenCalledTimes(1);
    expect(interactive.cookies.get(SECURE)?.value).toBe('reencoded-jwt');
  });

  it('slides an interactive navigation after a background refresh finishes', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    await middleware(
      req('/api/hub/today', { cookie: `${SECURE}=tok`, headers: { 'x-pulse-background': '1' } }),
    );
    expect(jwtMock.encode).not.toHaveBeenCalled();
    const interactive = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(interactive.status).toBe(200);
    expect(jwtMock.encode).toHaveBeenCalledTimes(1);
  });

  it('clears cookies and redirects pages / 401s APIs on idle timeout', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 3_600_000,
      lastActivityAt: NOW - 3_600_000,
    };
    const page = await middleware(req('/models?tab=hub', { cookie: `${SECURE}=tok` }));
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels%3Ftab%3Dhub',
    );
    expect(page.cookies.get(SECURE)?.maxAge).toBe(0);

    const api = await middleware(req('/api/hub/fleet', { cookie: `${SECURE}=tok` }));
    expect(api.status).toBe(401);
    expect(await api.json()).toEqual({
      error: 'Unauthorized: sign in required',
      code: 'SESSION_EXPIRED',
      signInPath: '/auth/signin',
    });
    expect(api.cookies.get(SECURE)?.maxAge).toBe(0);
  });

  it('clears chunked session cookies on idle timeout', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 3_600_000,
      lastActivityAt: NOW - 3_600_000,
    };
    const page = await middleware(req('/models', { cookie: `${SECURE}.0=aaa; ${SECURE}.1=bbb` }));
    expect(page.status).toBe(307);
    expect(page.cookies.get(SECURE)?.maxAge).toBe(0);
    expect(page.cookies.get(`${SECURE}.0`)?.maxAge).toBe(0);
    expect(page.cookies.get(`${SECURE}.1`)?.maxAge).toBe(0);
  });

  it('rejects and clears legacy session cookies missing idle/max timestamps', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      iat: Math.floor(NOW / 1000) - 60,
    };
    const page = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(page.status).toBe(307);
    expect(page.headers.get('location')).toBe(
      'https://hub-pulse.example.test/auth/signin?callbackUrl=%2Fmodels',
    );
    expect(page.cookies.get(SECURE)?.maxAge).toBe(0);

    const api = await middleware(req('/api/models', { cookie: `${SECURE}=tok` }));
    expect(api.status).toBe(401);
    expect(await api.json()).toEqual({
      error: 'Unauthorized: sign in required',
      code: 'SESSION_EXPIRED',
      signInPath: '/auth/signin',
    });
    expect(api.cookies.get(SECURE)?.maxAge).toBe(0);
    expect(jwtMock.encode).not.toHaveBeenCalled();
  });

  it('fails closed when session timeout env values are invalid', async () => {
    process.env.PULSE_SESSION_IDLE_SECONDS = '12h';
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - 2 * 60 * 60 * 1000,
    };
    const page = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(page.status).toBe(307);
    expect(page.cookies.get(SECURE)?.maxAge).toBe(0);

    const api = await middleware(req('/api/models', { cookie: `${SECURE}=tok` }));
    expect(api.status).toBe(401);
    expect(api.cookies.get(SECURE)?.maxAge).toBe(0);
  });

  it('rejects max-lifespan-expired sessions even when recently active', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW - 1,
      lastActivityAt: NOW - 10_000,
    };
    const res = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(res.status).toBe(307);
    expect(res.cookies.get(SECURE)?.maxAge).toBe(0);
  });

  it('rejects hub sessions whose hub token hit refresh-failed', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      hub: { error: 'refresh-failed' },
      sessionMaxExpiresAt: NOW + 3_600_000,
      lastActivityAt: NOW - 1_000,
    };
    const res = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(res.status).toBe(307);
    expect(res.cookies.get(SECURE)?.maxAge).toBe(0);
  });

  it('enforces operator 15-minute expiry and read-only rule', async () => {
    jwtMock.tokens[SECURE] = {
      operator: true,
      operatorExpiresAt: NOW + 60_000,
    };
    expect((await middleware(req('/models'))).status).toBe(200);
    expect(
      (await middleware(req('/api/hub/requests/r1/decision', { method: 'POST' }))).status,
    ).toBe(403);
    expect(jwtMock.encode).not.toHaveBeenCalled();

    jwtMock.tokens[SECURE] = {
      operator: true,
      operatorExpiresAt: NOW - 1,
    };
    const expired = await middleware(req('/models', { cookie: `${SECURE}=tok` }));
    expect(expired.status).toBe(307);
    expect(expired.cookies.get(SECURE)?.maxAge).toBe(0);
  });

  it('keeps spoke sessions on the previous Auth.js lifetime and accepts legacy tokens', async () => {
    process.env.PULSE_MODE = 'spoke';
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      iat: Math.floor(NOW / 1000) - 60,
    };
    const legacy = await middleware(req('/', { cookie: `${SECURE}=tok` }));
    expect(legacy.status).toBe(200);
    expect(legacy.cookies.get(SECURE)).toBeUndefined();

    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 86_400_000,
      lastActivityAt: NOW - 13 * 3_600_000,
    };
    const idle = await middleware(req('/', { cookie: `${SECURE}=tok` }));
    expect(idle.status).toBe(200);
    expect(idle.cookies.get(SECURE)?.maxAge).not.toBe(0);
  });

  it('leaves /api/auth/session and /api/auth/session-expired public without touching lastActivityAt', async () => {
    jwtMock.tokens[SECURE] = {
      sub: 'u1',
      sessionMaxExpiresAt: NOW + 7_200_000,
      lastActivityAt: NOW - ACTIVITY_TOUCH_INTERVAL_MS - 1_000,
    };
    expect((await middleware(req('/api/auth/session'))).status).toBe(200);
    expect((await middleware(req('/api/auth/session-expired?callbackUrl=%2Fmodels'))).status).toBe(
      200,
    );
    expect(jwtMock.encode).not.toHaveBeenCalled();
  });
});
