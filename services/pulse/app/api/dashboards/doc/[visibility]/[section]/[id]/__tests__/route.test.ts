import type { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  deleteOk: false,
  hasDefault: false,
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: 'admin-1', roles: ['pulse-admin'] } }),
}));

vi.mock('@/lib/dashboards/store', () => ({
  getDashboard: async () => null,
  putDashboard: async (doc: unknown) => doc,
  deleteDashboard: async () => state.deleteOk,
}));

vi.mock('@/lib/dashboards/defaults', () => ({
  getDefaultHubDashboard: () => (state.hasDefault ? { id: 'fleet-health', section: 'ops' } : null),
}));

import { DELETE } from '../route';

describe('DELETE /api/dashboards/doc/[visibility]/[section]/[id]', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    state.deleteOk = false;
    state.hasDefault = false;
  });

  const req = {} as NextRequest;

  it('returns 405 when attempting to delete a built-in default with no bucket override', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.deleteOk = false;
    state.hasDefault = true;

    const res = await DELETE(req, {
      params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'fleet-health' }),
    });
    expect(res.status).toBe(405);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/Built-in default/);
  });

  it('returns 200 when deleting a bucket override of a built-in default', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.deleteOk = true;
    state.hasDefault = true;

    const res = await DELETE(req, {
      params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'fleet-health' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('returns 404 for a missing non-default dashboard', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.deleteOk = false;
    state.hasDefault = false;

    const res = await DELETE(req, {
      params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'missing' }),
    });
    expect(res.status).toBe(404);
  });
});
