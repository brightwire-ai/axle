/** POST /api/admin/model-auth/default-model: spoke mode, same-origin JSON, pulse-admin. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://spoke-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await orig<typeof import('@/lib/control-api')>();
  return {
    ...actual,
    controlApi: () => ({
      proposeDefaultModel: async () => ({
        model: 'openai/gpt-5.5',
        from: 'openai/gpt-5.6-sol',
        pr: { number: 3, url: 'https://github.example.test/org/fleet/pull/3', reused: false },
      }),
    }),
  };
});

import { POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function postReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/admin/model-auth/default-model', {
    method: 'POST',
    headers,
    body: JSON.stringify({ family: 'openai', model: 'openai/gpt-5.5' }),
  });
}

beforeEach(() => {
  delete process.env.PULSE_MODE;
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('POST /api/admin/model-auth/default-model authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin propose a default model', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ model: 'openai/gpt-5.5' });
  });
});
