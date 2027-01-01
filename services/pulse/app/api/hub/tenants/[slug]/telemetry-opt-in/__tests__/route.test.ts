/** Hub GET/PATCH /api/hub/tenants/:slug/telemetry-opt-in: pulse-admin, CSRF on PATCH. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({ token: 'human-jwt', state: 'active' }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/hub/control-api', async (orig) => {
  const actual = await orig<typeof import('@/lib/hub/control-api')>();
  return {
    ...actual,
    hubClient: () => ({
      read: async () => ({ ok: true as const, data: { level: 'off' } }),
    }),
    hubWrite: async () => ({ ok: true as const, data: { level: 'config' } }),
  };
});

import { GET, PATCH } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
const ctx = { params: Promise.resolve({ slug: 'example' }) };

function patchReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/hub/tenants/example/telemetry-opt-in', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ level: 'config' }),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('GET/PATCH /api/hub/tenants/:slug/telemetry-opt-in authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await GET(new Request('http://pulse:3000/x'), ctx)).status).toBe(401);
    expect((await PATCH(patchReq(), ctx)).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET(new Request('http://pulse:3000/x'), ctx)).status).toBe(403);
    expect((await PATCH(patchReq(), ctx)).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing on PATCH', async () => {
    expect((await PATCH(patchReq({ 'content-type': 'application/json' }), ctx)).status).toBe(403);
  });

  it('lets a pulse-admin read and update a spoke opt-in', async () => {
    const read = await GET(new Request('http://pulse:3000/x'), ctx);
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({ level: 'off' });

    const write = await PATCH(patchReq(), ctx);
    expect(write.status).toBe(200);
    expect(await write.json()).toEqual({ level: 'config' });
  });
});
