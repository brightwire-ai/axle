import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://hub-pulse.example.test';
const SERVICE = 'axh_pulse_service';
const CODE = `axc_${'a'.repeat(64)}`;

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: ORIGIN },
    controlApi: { url: 'https://control.example.test' },
  }),
}));

import { POST } from '../route';

const calls: { path: string; bearer: string; body: unknown }[] = [];

function postReq(
  body: unknown,
  origin: string | null = ORIGIN,
  authorization: string | null = null,
): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin !== null) headers.origin = origin;
  if (authorization) headers.authorization = authorization;
  return new Request(`${ORIGIN}/api/hub/observer-consent/exchange`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  calls.length = 0;
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'u1', email: 'admin@example.com', roles: ['pulse-admin'] };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const bearer = String(
      (init?.headers as Record<string, string> | undefined)?.authorization ?? '',
    ).replace(/^Bearer /, '');
    const parsed = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null;
    calls.push({ path: new URL(url).pathname, bearer, body: parsed });
    return new Response(JSON.stringify({ token: 'axo_test', tokenId: 'tok-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_TOKEN;
});

describe('POST /api/hub/observer-consent/exchange', () => {
  it('requires a signed-in pulse-admin on the browser path', async () => {
    state.user = null;
    expect((await POST(postReq({ code: CODE }))).status).toBe(401);
    expect(calls).toHaveLength(0);

    state.user = { id: 'u2', email: 'viewer@example.com', roles: ['pulse-viewer'] };
    expect((await POST(postReq({ code: CODE }))).status).toBe(403);
    expect(calls).toHaveLength(0);

    state.user = { id: 'u1', email: 'admin@example.com', roles: ['pulse-admin'] };
    expect((await POST(postReq({ code: CODE }, 'https://evil.example'))).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('exchanges a code for a server-to-server caller with the hub service token', async () => {
    state.user = null;
    const ok = await POST(postReq({ code: CODE }, null, `Bearer ${SERVICE}`));
    expect(ok.status).toBe(200);
    expect(calls).toEqual([
      {
        path: '/api/observer-tokens/consent-exchange',
        bearer: SERVICE,
        body: { code: CODE },
      },
    ]);
  });

  it('refuses a server-to-server caller with a missing or invalid service token', async () => {
    state.user = null;
    expect((await POST(postReq({ code: CODE }, null))).status).toBe(401);
    expect((await POST(postReq({ code: CODE }, null, 'Bearer wrong-token'))).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('forwards a valid code for a hub admin and does not echo upstream error text', async () => {
    const ok = await POST(postReq({ code: CODE }));
    expect(ok.status).toBe(200);
    expect(calls).toEqual([
      {
        path: '/api/observer-tokens/consent-exchange',
        bearer: SERVICE,
        body: { code: CODE },
      },
    ]);

    vi.stubGlobal('fetch', async () => {
      return new Response(JSON.stringify({ error: 'internal path /var/secret leaked' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    });
    const failed = await POST(postReq({ code: CODE }));
    expect(failed.status).toBe(400);
    expect(await failed.json()).toEqual({ error: 'Consent exchange failed.' });
  });
});
