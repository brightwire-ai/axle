/** GET /api/hub/releases/status: hub mode, pulse-admin. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({
    viewer: true,
    admin: true,
    humanState: 'active',
    humanToken: 'human-jwt',
  }),
}));
vi.mock('@/lib/hub/releases', () => ({
  loadHubReleases: async () => ({
    now: Date.parse('2026-12-18T12:00:00Z'),
    updatesAvailableCount: 0,
    adoptRuns: { ok: true, data: [] },
    fleetPulls: { ok: true, data: [] },
    autoUpdate: { ok: true, data: null },
    deployedApps: [],
  }),
}));

import { GET } from '../route';

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  state.user = { id: 'admin', roles: ['pulse-admin'] };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('GET /api/hub/releases/status authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(403);
  });

  it('lets a pulse-admin read release status', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ updatesAvailableCount: 0, deployedApps: [] });
  });
});
