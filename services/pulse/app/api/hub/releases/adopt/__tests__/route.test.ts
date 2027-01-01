/** POST /api/hub/releases/adopt: hub mode, same-origin JSON, pulse-admin. */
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
vi.mock('@/lib/hub/release-adopt', () => ({
  previewReleaseAdopt: async () => ({
    ok: true as const,
    data: { confirmationId: 'cnf_adopt', version: 'v1.2.3' },
  }),
  confirmReleaseAdopt: async () => ({ ok: true as const, data: { dispatched: true } }),
}));

import { POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function postReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/hub/releases/adopt', {
    method: 'POST',
    headers,
    body: JSON.stringify({ step: 'preview', version: 'v1.2.3' }),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('POST /api/hub/releases/adopt authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin preview adoption', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ confirmationId: 'cnf_adopt' });
  });
});
