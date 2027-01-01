/** POST /api/hub/observer-consent/approve: hub mode, same-origin JSON, pulse-admin, human token. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : 'reauth',
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/hub/control-api', () => ({
  hubWrite: async () => ({
    ok: true as const,
    data: {
      code: 'one-time-code',
      expiresAt: '2099-01-01T00:00:00.000Z',
      redirectUrl: 'https://consumer.example.test/callback',
      deploymentTier: 'testbed',
      scopes: ['observe'],
    },
  }),
}));

import { POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
const BODY = {
  label: 'observer',
  scopes: ['observe'],
  expiresInDays: 7,
  consumerCallback: 'https://consumer.example.test/callback',
  state: 's1',
};

function postReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/hub/observer-consent/approve', {
    method: 'POST',
    headers,
    body: JSON.stringify(BODY),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = 'human-jwt';
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('POST /api/hub/observer-consent/approve authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    const res = await POST(postReq({ 'content-type': 'application/json' }));
    expect(res.status).toBe(403);
  });

  it('lets a pulse-admin approve observer consent', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ code: 'one-time-code' });
  });
});
