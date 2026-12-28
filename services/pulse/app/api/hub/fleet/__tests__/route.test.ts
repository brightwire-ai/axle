import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  reads: 0,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/fleet', () => ({
  loadFleet: async () => {
    state.reads += 1;
    return {
      source: 'basic',
      notice: 'Not available: the Pulse token lacks `fleet:read`.',
      rows: [{ slug: 'canary', name: 'Canary', health: 'ok' }],
    };
  },
}));

import { GET } from '../route';

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.user = null;
  state.reads = 0;
});

describe('GET /api/hub/fleet', () => {
  it('stays hidden in spoke mode even for an admin', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    expect((await GET()).status).toBe(404);
    expect(state.reads).toBe(0);
  });
  it('requires a session with the viewer role', async () => {
    process.env.PULSE_MODE = 'hub';
    expect((await GET()).status).toBe(401);
    state.user = { id: 'u', roles: [] };
    expect((await GET()).status).toBe(403);
    expect(state.reads).toBe(0);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ source: 'basic', rows: [{ slug: 'canary' }] });
    expect(state.reads).toBe(1);
  });
});
