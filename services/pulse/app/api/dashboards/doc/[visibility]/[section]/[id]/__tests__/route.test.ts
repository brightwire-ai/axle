import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { id: 'admin-1', roles: ['pulse-admin'] } as null | { id: string; roles: string[] },
  deleteOk: false,
  hasDefault: false,
  putOwner: null as string | null,
  deleteOwner: null as string | null,
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => (state.user ? { user: state.user } : null),
}));

vi.mock('@/lib/dashboards/store', () => ({
  getDashboard: async () => null,
  putDashboard: async (doc: unknown, ownerSub: string) => {
    state.putOwner = ownerSub;
    return doc;
  },
  deleteDashboard: async (_visibility: string, _section: string, _id: string, ownerSub: string) => {
    state.deleteOwner = ownerSub;
    return state.deleteOk;
  },
}));

vi.mock('@/lib/dashboards/defaults', () => ({
  getDefaultHubDashboard: () => (state.hasDefault ? { id: 'fleet-health', section: 'ops' } : null),
}));

import { DELETE, PUT } from '../route';

describe('DELETE /api/dashboards/doc/[visibility]/[section]/[id]', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    state.user = { id: 'admin-1', roles: ['pulse-admin'] };
    state.deleteOk = false;
    state.hasDefault = false;
    state.putOwner = null;
    state.deleteOwner = null;
  });

  const req = new NextRequest(
    'http://pulse.example.test/api/dashboards/doc/shared/ops/fleet-health',
    { method: 'DELETE' },
  );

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

describe('PUT and DELETE /api/dashboards/doc authorization', () => {
  const saved = { ...process.env };
  const req = new NextRequest('http://pulse.example.test/api/dashboards/doc/private/ops/mine', {
    method: 'DELETE',
  });

  afterEach(() => {
    process.env = { ...saved };
    state.user = { id: 'admin-1', roles: ['pulse-admin'] };
    state.deleteOk = false;
    state.hasDefault = false;
    state.putOwner = null;
    state.deleteOwner = null;
  });

  function putReq(body: unknown) {
    return new NextRequest('http://pulse.example.test/api/dashboards/doc/private/ops/mine', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  const privateDoc = {
    id: 'mine',
    section: 'ops',
    visibility: 'private',
    title: 'Mine',
    owner: 'someone-else',
  };

  it('returns 401 with no session on PUT and DELETE', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.user = null;
    expect(
      (
        await PUT(putReq(privateDoc), {
          params: Promise.resolve({ visibility: 'private', section: 'ops', id: 'mine' }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await DELETE(req, {
          params: Promise.resolve({ visibility: 'private', section: 'ops', id: 'mine' }),
        })
      ).status,
    ).toBe(401);
  });

  it('returns 403 when a viewer writes or deletes a shared dashboard', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.user = { id: 'viewer-1', roles: ['pulse-viewer'] };
    const shared = { id: 'fleet', section: 'ops', visibility: 'shared', title: 'Fleet' };
    expect(
      (
        await PUT(putReq(shared), {
          params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'fleet' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await DELETE(req, {
          params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'fleet' }),
        })
      ).status,
    ).toBe(403);
  });

  it('lets a signed-in user write their own private dashboard and forces the owner', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.user = { id: 'owner-a', roles: ['pulse-viewer'] };
    const res = await PUT(putReq(privateDoc), {
      params: Promise.resolve({ visibility: 'private', section: 'ops', id: 'mine' }),
    });
    expect(res.status).toBe(200);
    expect(state.putOwner).toBe('owner-a');
    expect(((await res.json()) as { dashboard: { owner: string } }).dashboard.owner).toBe(
      'owner-a',
    );
  });

  it('deletes a private dashboard only under the caller owner key', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.user = { id: 'owner-b', roles: ['pulse-viewer'] };
    state.deleteOk = false;
    const res = await DELETE(req, {
      params: Promise.resolve({ visibility: 'private', section: 'ops', id: 'mine' }),
    });
    expect(res.status).toBe(404);
    expect(state.deleteOwner).toBe('owner-b');
  });

  it('lets a pulse-admin write a shared dashboard', async () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    state.user = { id: 'admin-1', roles: ['pulse-admin'] };
    const shared = { id: 'fleet', section: 'ops', visibility: 'shared', title: 'Fleet' };
    const res = await PUT(putReq(shared), {
      params: Promise.resolve({ visibility: 'shared', section: 'ops', id: 'fleet' }),
    });
    expect(res.status).toBe(200);
  });
});
