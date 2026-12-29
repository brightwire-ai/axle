/**
 * Hub Admin Assistant settings API route (/api/hub/admin/assistant-settings, #2405):
 * hub mode only (404 on spokes), pulse-admin only, CSRF same-origin JSON check on PUT,
 * human hub-admin token only (never leaks tokens to browser), persists across reload.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const SERVICE = 'axh_pulse_service';
const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
  humanToken: null as string | null,
  humanState: null as null | 'retry',
  persistedMode: false,
  configured: false,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : (state.humanState ?? 'reauth'),
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { GET, PUT } from '../route';

const calls: {
  method: string;
  path: string;
  bearer: string;
  body: Record<string, unknown> | null;
}[] = [];

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function putReq(
  body: unknown,
  {
    origin = ORIGIN,
    contentType = 'application/json',
  }: { origin?: string; contentType?: string } = {},
) {
  return new Request(`${ORIGIN}/api/hub/admin/assistant-settings`, {
    method: 'PUT',
    headers: {
      origin,
      'content-type': contentType,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'admin', email: 'admin@example.test', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  state.persistedMode = false;
  state.configured = false;
  calls.length = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const authHeader = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path: u.pathname,
        bearer: authHeader.replace(/^Bearer /, ''),
        body,
      });
      if (u.pathname === '/api/hub/admin/assistant/settings') {
        if (method === 'PUT') {
          state.persistedMode = Boolean(body?.needsAdminAutoMode);
          state.configured = true;
        }
        return jsonRes({
          deploymentId: 'hub-dep-1',
          needsAdminAutoMode: state.persistedMode,
          effectiveMode: state.persistedMode ? 'on' : 'off',
          configured: state.configured,
          source: state.configured ? 'stored' : 'default',
          defaultMode: 'off',
          updatedBy: state.configured ? 'human:admin@example.test via pulse' : null,
          updatedAt: state.configured ? '2026-12-20T00:00:00.000Z' : null,
        });
      }
      return jsonRes({ error: 'unexpected route' }, 404);
    }),
  );
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('/api/hub/admin/assistant-settings', () => {
  it('returns 404 on spokes without calling Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    const g = await GET();
    const p = await PUT(putReq({ needsAdminAutoMode: true }));
    expect(g.status).toBe(404);
    expect(p.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('rejects unauthenticated and non-admin viewer sessions without calling Control API', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);
    expect((await PUT(putReq({ needsAdminAutoMode: true }))).status).toBe(401);

    state.user = { id: 'viewer', email: 'viewer@example.test', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(403);
    expect((await PUT(putReq({ needsAdminAutoMode: true }))).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('rejects cross-origin PUT (CSRF) and invalid payload', async () => {
    const cross = await PUT(
      putReq({ needsAdminAutoMode: true }, { origin: 'https://evil.example' }),
    );
    expect(cross.status).toBe(403);

    const badBody = await PUT(putReq({ needsAdminAutoMode: 'true' }));
    expect(badBody.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('reads default OFF, saves ON using the human token only, reflects persisted state on reload, and never leaks tokens', async () => {
    const initial = await GET();
    expect(initial.status).toBe(200);
    const initialBody = await initial.json();
    expect(initialBody.needsAdminAutoMode).toBe(false);
    expect(initialBody.source).toBe('default');
    expect(JSON.stringify(initialBody)).not.toContain(HUMAN);
    expect(JSON.stringify(initialBody)).not.toContain(SERVICE);

    const updated = await PUT(putReq({ needsAdminAutoMode: true }));
    expect(updated.status).toBe(200);
    const updatedBody = await updated.json();
    expect(updatedBody.needsAdminAutoMode).toBe(true);
    expect(updatedBody.effectiveMode).toBe('on');
    expect(updatedBody.source).toBe('stored');
    expect(JSON.stringify(updatedBody)).not.toContain(HUMAN);
    expect(JSON.stringify(updatedBody)).not.toContain(SERVICE);

    // Subsequent GET (reload) returns the persisted ON state.
    const reloaded = await GET();
    expect(reloaded.status).toBe(200);
    expect((await reloaded.json()).needsAdminAutoMode).toBe(true);

    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
  });

  it('accepts optional validated surface on PUT and rejects invalid surface values', async () => {
    const okSupport = await PUT(
      putReq({ needsAdminAutoMode: true, surface: 'pulse-support' }),
    );
    expect(okSupport.status).toBe(200);
    expect(calls[calls.length - 1]?.body).toEqual({
      needsAdminAutoMode: true,
      surface: 'pulse-support',
    });

    const okAdmin = await PUT(putReq({ needsAdminAutoMode: false, surface: 'pulse-admin' }));
    expect(okAdmin.status).toBe(200);
    expect(calls[calls.length - 1]?.body).toEqual({
      needsAdminAutoMode: false,
      surface: 'pulse-admin',
    });

    const countBefore = calls.length;
    const badSurface = await PUT(putReq({ needsAdminAutoMode: true, surface: 'open-webui' }));
    expect(badSurface.status).toBe(400);
    expect(calls).toHaveLength(countBefore);
  });

  it('fails closed when human sign-in token is missing or refresh failed', async () => {
    state.humanToken = null;
    state.humanState = 'retry';
    expect((await GET()).status).toBe(503);
    expect((await PUT(putReq({ needsAdminAutoMode: true }))).status).toBe(503);

    state.humanState = null;
    expect((await GET()).status).toBe(401);
    expect((await PUT(putReq({ needsAdminAutoMode: true }))).status).toBe(401);
    expect(calls).toEqual([]);
  });
});
