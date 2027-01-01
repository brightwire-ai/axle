/** POST /api/dashboards/public/mint: session required, pulse-admin only. */
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/dashboards/store', () => ({
  getDashboard: async () => ({
    id: 'fleet',
    section: 'ops',
    visibility: 'shared',
    title: 'Fleet',
    panels: [],
  }),
  putPublicDashboard: async () => undefined,
}));
vi.mock('@/lib/dashboards/public-allowlist', () => ({
  extractDatasetRefs: () => [],
}));
vi.mock('@/lib/dashboards/validate', () => ({
  normalizeDashboardInput: (spec: unknown) => spec,
  validateDashboard: () => [],
}));
vi.mock('@/lib/dashboards/share-token', () => ({
  mintShareToken: () => 'a'.repeat(24),
}));

import { POST } from '../route';

function postReq() {
  return new NextRequest('http://pulse.example.test/api/dashboards/public/mint', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ section: 'ops', id: 'fleet' }),
  });
}

beforeEach(() => {
  process.env.FEATURE_DASHBOARDS = 'true';
  process.env.FEATURE_PUBLIC_DASHBOARDS = 'true';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.FEATURE_DASHBOARDS;
  delete process.env.FEATURE_PUBLIC_DASHBOARDS;
});

describe('POST /api/dashboards/public/mint authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq())).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq())).status).toBe(403);
  });

  it('lets a pulse-admin mint a public dashboard', async () => {
    const res = await POST(postReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ token: 'a'.repeat(24) });
  });
});
