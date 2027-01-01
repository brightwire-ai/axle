/** POST /api/hub/secrets/create authorization: no session, wrong role, CSRF, allowed admin. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
}));

vi.mock('@/lib/modules', () => ({ pulseMode: () => 'hub' }));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({ token: 'human-jwt', state: 'active' }),
}));
vi.mock('@/lib/hub/secret-entry', async (orig) => {
  const actual = await orig<typeof import('@/lib/hub/secret-entry')>();
  return {
    ...actual,
    createHubSecret: async () => ({
      ok: true as const,
      data: {
        name: 'tenant--example--NEW_KEY',
        family: 'tenant' as const,
        kind: 'human' as const,
        version: '1',
        createdAt: '2026-12-15T12:00:00.000Z',
      },
    }),
  };
});
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { POST } from '../route';

const HEADERS = {
  'content-type': 'application/json',
  origin: ORIGIN,
  'sec-fetch-site': 'same-origin',
};

function postReq(headers: Record<string, string> = HEADERS) {
  return new Request(`${ORIGIN}/api/hub/secrets/create`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'tenant--example--NEW_KEY', value: 'fixture-val' }),
  });
}

beforeEach(() => {
  state.user = { id: 'admin', email: 'admin@example.test', roles: ['pulse-admin'] };
});

describe('POST /api/hub/secrets/create authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin create a secret', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'tenant--example--NEW_KEY', version: '1' });
  });
});
