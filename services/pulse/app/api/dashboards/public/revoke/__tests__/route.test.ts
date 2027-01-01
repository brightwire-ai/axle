/** POST /api/dashboards/public/revoke: session required, pulse-admin only. */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TOKEN = 'a'.repeat(24);

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/dashboards/store', async (orig) => {
  const actual = await orig<typeof import('@/lib/dashboards/store')>();
  return {
    ...actual,
    getPublicDashboard: async () => ({ section: 'ops', id: 'fleet' }),
    deletePublicDashboard: async () => true,
  };
});

import { POST } from '../route';

function postReq() {
  return new NextRequest('http://pulse.example.test/api/dashboards/public/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: TOKEN }),
  });
}

beforeEach(() => {
  process.env.FEATURE_DASHBOARDS = 'true';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.FEATURE_DASHBOARDS;
});

describe('POST /api/dashboards/public/revoke authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('lets a pulse-admin revoke a public dashboard', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
