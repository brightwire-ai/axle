/** POST /api/specialists/:id/decision: spoke mode, same-origin JSON, spoke-admin. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://spoke-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/human/token', () => ({
  humanAccessFor: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : 'reauth',
  }),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: ORIGIN, slug: 'example' },
    controlApi: { url: 'http://control-api:8080' },
  }),
}));

import { POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
const ctx = { params: Promise.resolve({ id: 'reviewer' }) };

function postReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/specialists/reviewer/decision', {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'approve' }),
  });
}

beforeEach(() => {
  delete process.env.PULSE_MODE;
  state.user = { id: 'admin', roles: ['spoke-admin'] };
  state.humanToken = 'human-jwt';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
});

describe('POST /api/specialists/:id/decision authorization', () => {
  it('returns 401 with no session and 403 without the spoke-admin role', async () => {
    state.user = null;
    expect((await POST(postReq(), ctx)).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq(), ctx)).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }), ctx)).status).toBe(403);
  });

  it('lets a spoke-admin record a decision', async () => {
    const res = await POST(postReq(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
