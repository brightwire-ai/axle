/** POST /api/hub/model-usage/budgets/policy: hub mode, same-origin JSON, pulse-admin. */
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
vi.mock('@/lib/hub/budgets-control', async (orig) => {
  const actual = await orig<typeof import('@/lib/hub/budgets-control')>();
  return {
    ...actual,
    applyBudgetPolicy: async () => ({ ok: true as const, data: { applied: true } }),
  };
});

import { POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
const BODY = { targetKind: 'spoke', slug: 'example', monthlyUsd: 25 };

function postReq(headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/hub/model-usage/budgets/policy', {
    method: 'POST',
    headers,
    body: JSON.stringify(BODY),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('POST /api/hub/model-usage/budgets/policy authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    expect((await POST(postReq({ 'content-type': 'application/json' }))).status).toBe(403);
  });

  it('lets a pulse-admin apply a budget policy', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ applied: true });
  });
});
