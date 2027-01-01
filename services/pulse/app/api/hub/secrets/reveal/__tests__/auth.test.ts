/** POST /api/hub/secrets/reveal authorization: no session, wrong role, CSRF, allowed admin. */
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
    revealHubSecret: async () => ({
      ok: true as const,
      data: {
        name: 'tenant--example--API_KEY',
        value: 'fixture-revealed-val',
        mode: 'copy' as const,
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
  return new Request(`${ORIGIN}/api/hub/secrets/reveal`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'tenant--example--API_KEY', mode: 'copy' }),
  });
}

beforeEach(() => {
  state.user = { id: 'admin', email: 'admin@example.test', roles: ['pulse-admin'] };
});

describe('POST /api/hub/secrets/reveal authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin reveal a secret', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'tenant--example--API_KEY', mode: 'copy' });
  });
});
