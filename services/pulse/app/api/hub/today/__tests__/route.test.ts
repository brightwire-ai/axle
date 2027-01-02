import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  loads: 0,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/today-page', () => ({
  loadTodayPageModel: async () => {
    state.loads += 1;
    return { model: { now: 1, waiting: {}, fleet: {}, spend: {}, projects: {} } };
  },
}));

import { GET } from '../route';

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.user = null;
  state.loads = 0;
});

describe('GET /api/hub/today', () => {
  it('stays hidden in spoke mode even for an admin', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    expect((await GET()).status).toBe(404);
    expect(state.loads).toBe(0);
  });

  it('requires a session with the viewer role', async () => {
    process.env.PULSE_MODE = 'hub';
    expect((await GET()).status).toBe(401);
    state.user = { id: 'u', roles: [] };
    expect((await GET()).status).toBe(403);
    expect(state.loads).toBe(0);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ now: 1 });
    expect(state.loads).toBe(1);
  });
});
