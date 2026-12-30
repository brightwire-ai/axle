import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const ORIGIN = 'https://hub-pulse.example.test';
const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';
const HASH = 'a'.repeat(64);
const UPDATED = '2026-12-29T12:00:00.000Z';
const NOTE = 'Reset the stuck queue item and verified the spoke.';
const CNF = `cnf_${'b'.repeat(32)}`;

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
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (u.pathname === `/api/requests/${ID}`)
        return j({ id: ID, slug: 'acme', kind: 'support', status: 'needs-human' });
      if (u.pathname === '/api/confirmations') return j({ id: CNF });
      if (u.pathname === `/api/confirmations/${CNF}/accept`) return j({ id: CNF, confirmed: true });
      return j({ id: ID, status: 'applied' });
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
        { id: ID, payloadHash: HASH, updatedAt: UPDATED, note: NOTE },
        { origin: 'https://evil.example', 'content-type': 'application/json' },
      ),
    );
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('asks an admin with an expired sign-in to sign in again and uses no service token', async () => {
    state.humanToken = null;
    const res = await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED, note: NOTE }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reauth: true });
    expect(calls).toEqual([]);
  });

  it('refuses a client-supplied surface and otherwise calls the Support approve route with the human token', async () => {
    const forged = await POST(
      req({
        id: ID,
        payloadHash: HASH,
        updatedAt: UPDATED,
        note: NOTE,
        surface: 'pulse-support',
      }),
    );
    expect(forged.status).toBe(403);
    expect(calls).toEqual([]);

    const res = await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED, note: NOTE }));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: `/api/hub/support/requests/${ID}/approve`,
      bearer: HUMAN,
    });
    expect(calls[0].body).toMatchObject({ payloadHash: HASH, updatedAt: UPDATED, note: NOTE });
    expect(calls[0].body).not.toHaveProperty('surface');
    expect(calls[0].bearer).not.toBe('axh_pulse_service');
  });

  it('refuses a viewer and a retrying sign-in without calling the Control API', async () => {
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect(
      (await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED, note: NOTE }))).status,
    ).toBe(403);
    state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
    state.humanToken = null;
    state.humanState = 'retry';
    const retry = await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED, note: NOTE }));
    expect(retry.status).toBe(503);
    expect(calls).toEqual([]);
  });

  it('refuses a client-supplied channel before calling the Control API', async () => {
    const res = await POST(
      req({ id: ID, payloadHash: HASH, updatedAt: UPDATED, note: NOTE, channel: 'mcp' }),
    );
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('returns 400 when the overview revision or note is missing', async () => {
    expect((await POST(req({ id: ID, note: NOTE }))).status).toBe(400);
    expect((await POST(req({ id: ID, payloadHash: HASH, updatedAt: UPDATED }))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('previews with a request.applied confirmation and keeps the applied effect', async () => {
    const preview = await POST(req({ id: ID, step: 'preview' }));
    expect(preview.status).toBe(200);
    const body = await preview.json();
    expect(body.confirmationId).toBe(CNF);
    expect(body.preview.effect).toMatch(/marking it applied/);
    expect(body.preview.auditEvent).toBe('request.applied');
    expect(calls.some((c) => c.path === '/api/confirmations')).toBe(true);
    expect(calls.find((c) => c.path === '/api/confirmations')?.body).toMatchObject({
      action: 'request.applied',
      requestId: ID,
    });

    const decided = await POST(
      req({
        id: ID,
        step: 'confirm',
        confirmationId: CNF,
        payloadHash: HASH,
        updatedAt: UPDATED,
        note: NOTE,
      }),
    );
    expect(decided.status).toBe(200);
    expect(calls.some((c) => c.path === `/api/confirmations/${CNF}/accept`)).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.path === `/api/hub/support/requests/${ID}/approve` &&
          (c.body as { note?: string; confirmationId?: string }).note === NOTE,
      ),
    ).toBe(true);
  });
});
