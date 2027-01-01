/** middleware.ts session handling for a non-public path such as /api/wiki. */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  token: null as null | Record<string, unknown>,
}));

vi.mock('next-auth/jwt', () => ({
  getToken: async () => state.token,
}));

import { middleware } from '../middleware';

beforeEach(() => {
  process.env.PULSE_MODE = 'spoke';
  process.env.PULSE_DOCS_BUCKET = 'docs-bucket';
  process.env.PULSE_AUTH_SECRET = 'x'.repeat(32);
  state.token = null;
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.PULSE_DOCS_BUCKET;
  delete process.env.PULSE_AUTH_SECRET;
});

describe('middleware session handling', () => {
  it('returns 401 JSON for /api/wiki with no session', async () => {
    const res = await middleware(new NextRequest('https://pulse.example.test/api/wiki'));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  it('lets a signed-in session through to /api/wiki', async () => {
    const now = Date.now();
    state.token = {
      sub: 'user-1',
      sessionMaxExpiresAt: now + 86_400_000,
      lastActivityAt: now,
    };
    const res = await middleware(new NextRequest('https://pulse.example.test/api/wiki'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('redirects a page request with no session to sign-in', async () => {
    const res = await middleware(new NextRequest('https://pulse.example.test/wiki'));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/auth/signin');
  });

  it('lets a public health path through with no session', async () => {
    const res = await middleware(new NextRequest('https://pulse.example.test/api/healthz'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });
});
