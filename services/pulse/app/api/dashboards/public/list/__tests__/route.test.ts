/** GET /api/dashboards/public/list: session required, pulse-admin only. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/dashboards/store', () => ({
  listPublicDashboards: async () => [{ id: 'fleet', section: 'ops' }],
}));

import { GET } from '../route';

beforeEach(() => {
  process.env.FEATURE_DASHBOARDS = 'true';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.FEATURE_DASHBOARDS;
});

describe('GET /api/dashboards/public/list authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(403);
  });

  it('lets a pulse-admin list public dashboards', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ id: 'fleet', section: 'ops' }] });
  });
});
