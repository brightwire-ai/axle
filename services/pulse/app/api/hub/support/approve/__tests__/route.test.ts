import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const ORIGIN = 'https://hub-pulse.example.test';
const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';
const HASH = 'a'.repeat(64);
const UPDATED = '2026-12-29T12:00:00.000Z';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
  humanState: null as null | 'retry',
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : (state.humanState ?? 'reauth'),
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { POST } from '../route';

const calls: { method: string; path: string; bearer: string; body: unknown }[] = [];

function controlApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const bearer = ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      );
      calls.push({
        method: init?.method ?? 'GET',
        path: u.pathname,
        bearer,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify({ id: ID, status: 'applied' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

function req(
  body: unknown,
  headers: Record<string, string> = {
    origin: ORIGIN,
    'content-type': 'application/json',
    'sec-fetch-site': 'same-origin',
  },
) {
  return new Request(`${ORIGIN}/api/hub/support/approve`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  calls.length = 0;
  controlApi();
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('POST /api/hub/support/approve', () => {
  it('refuses cross-site requests before calling the Control API', async () => {
    const res = await POST(
      req(
        { id: ID, payloadHash: HASH, updatedAt: UPDATED },
        { origin: 'https://evil.example', 'content-type': 'application/json' },
      ),
    );
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('asks an admin with an expired sign-in to sign in again and uses no service token', async () => {
    state.humanToken = null;
    const res = await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reauth: true });
    expect(calls).toEqual([]);
  });

  it('refuses a client-supplied surface and otherwise calls the Support approve route with the human token', async () => {
    const forged = await POST(
      req({ id: ID, payloadHash: HASH, updatedAt: UPDATED, surface: 'pulse-support' }),
    );
    expect(forged.status).toBe(403);
    expect(calls).toEqual([]);

    const res = await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED }));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: `/api/hub/support/requests/${ID}/approve`,
      bearer: HUMAN,
    });
    expect(calls[0].body).toMatchObject({ payloadHash: HASH, updatedAt: UPDATED });
    expect(calls[0].body).not.toHaveProperty('surface');
    expect(calls[0].bearer).not.toBe('axh_pulse_service');
  });
});
