import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  reads: [] as string[],
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/spend', async (orig) => ({
  ...(await orig<typeof import('@/lib/hub/spend')>()),
  loadSpend: async (window: string) => {
    state.reads.push(`spend:${window}`);
    return { window };
  },
}));
vi.mock('@/lib/hub/queue', () => ({
  loadQueue: async () => {
    state.reads.push('queue');
    return { needsHuman: { ok: true, data: [] } };
  },
}));
vi.mock('@/lib/hub/projects', () => ({
  loadProjects: async () => {
    state.reads.push('projects');
    return { ok: true, data: { tenants: [] } };
  },
}));

import { GET as projects } from '../projects/route';
import { GET as queue } from '../queue/route';
import { GET as spend } from '../spend/route';

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.user = null;
  state.reads = [];
});

const routes = [
  ['spend', () => spend(new Request('http://pulse/api/hub/spend?since=30d'))],
  ['queue', () => queue()],
  ['projects', () => projects()],
] as const;

describe('hub page APIs', () => {
  it.each(routes)('%s: 404 in spoke mode even for an admin', async (_name, call) => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    expect((await call()).status).toBe(404);
    expect(state.reads).toEqual([]);
  });
  it.each(routes)('%s: needs a session with the viewer role', async (_name, call) => {
    process.env.PULSE_MODE = 'hub';
    expect((await call()).status).toBe(401);
    state.user = { id: 'u', roles: [] };
    expect((await call()).status).toBe(403);
    expect(state.reads).toEqual([]);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await call()).status).toBe(200);
    expect(state.reads).toHaveLength(1);
  });
  it('spend passes a known window through and defaults an unknown one to 24h', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect(await (await spend(new Request('http://pulse/api/hub/spend?since=30d'))).json()).toEqual(
      { window: '30d' },
    );
    expect(
      await (await spend(new Request('http://pulse/api/hub/spend?since=forever'))).json(),
    ).toEqual({ window: '24h' });
  });
});
