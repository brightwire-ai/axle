import type { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  deleteOk: false,
  hasDefault: false,
  putError: null as Error | null,
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => ({ user: { id: 'admin-1', roles: ['pulse-admin'] } }),
}));

vi.mock('@/lib/dashboards/store', () => ({
  getDashboard: async () => null,
  putDashboard: async (doc: unknown) => {
    if (state.putError) throw state.putError;
    return doc;
  },
  deleteDashboard: async () => state.deleteOk,
}));

vi.mock('@/lib/dashboards/defaults', () => ({
  getDefaultHubDashboard: () => (state.hasDefault ? { id: 'fleet-health', section: 'ops' } : null),
}));

import { DELETE, PUT } from '../route';

describe('DELETE /api/dashboards/doc/[visibility]/[section]/[id]', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    state.deleteOk = false;
    state.hasDefault = false;
    state.putError = null;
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

describe('PUT /api/dashboards/doc/[visibility]/[section]/[id]', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    state.putError = null;
  });

  const spec = {
    schema: 'pulse.dashboard.v1',
    id: 'ops-health',
    section: 'ops',
    title: 'Ops',
    visibility: 'shared',
    layout: { cols: 12 },
    panels: [],
  };

  it('returns 413 when the body exceeds the dashboard PUT cap', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    const req = new Request('http://pulse.test/api/dashboards/doc/shared/ops/ops-health', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: `{"pad":"${'x'.repeat(530_000)}"}`,
    }) as unknown as NextRequest;
    const res = await PUT(req, {
      params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'ops-health' }),
    });
    expect(res.status).toBe(413);
  });

  it('returns 409 when the stored dashboard version does not match', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.putError = Object.assign(new Error('dashboard was updated concurrently'), {
      conflict: true,
    });
    const req = new Request('http://pulse.test/api/dashboards/doc/shared/ops/ops-health', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(spec),
    }) as unknown as NextRequest;
    const res = await PUT(req, {
      params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'ops-health' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Dashboard was updated concurrently' });
  });
});
