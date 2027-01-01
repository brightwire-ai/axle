/** Spoke GET/PATCH /api/admin/telemetry-opt-in: viewer read, pulse-admin write, CSRF on PATCH. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://spoke-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({ token: 'human-jwt', state: 'active' }),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: ORIGIN, slug: 'example' },
    controlApi: { url: 'http://control-api:8080' },
  }),
}));

import { GET, PATCH } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function patchReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/admin/telemetry-opt-in', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ level: 'config' }),
  });
}

beforeEach(() => {
  delete process.env.PULSE_MODE;
  process.env.CONTROL_API_TOKEN = 'tenant-token';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ level: 'config' }), { status: 200 })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CONTROL_API_TOKEN;
  delete process.env.PULSE_MODE;
});

describe('GET/PATCH /api/admin/telemetry-opt-in authorization', () => {
  it('returns 401 with no session', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);
    expect((await PATCH(patchReq())).status).toBe(401);
  });

  it('lets a viewer read and refuses a viewer write', async () => {
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(200);
    expect((await PATCH(patchReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing on PATCH', async () => {
    expect((await PATCH(patchReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin update the opt-in level', async () => {
    const res = await PATCH(patchReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ level: 'config' });
  });
});
