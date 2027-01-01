/** GET/POST /api/admin/requests: viewer may list, pulse-admin may create. */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await orig<typeof import('@/lib/control-api')>();
  return {
    ...actual,
    controlApi: () => ({
      listRequests: async () => [{ id: 'req-1', kind: 'budget', summary: 'Raise budget' }],
      createRequest: async (input: { kind: string; summary: string }) => ({
        id: 'req-2',
        ...input,
      }),
    }),
  };
});

import { GET, POST } from '../route';

function postReq(body: unknown) {
  return new NextRequest('http://pulse.example.test/api/admin/requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  state.user = { id: 'admin', email: 'admin@example.test', roles: ['pulse-admin'] };
});

describe('GET/POST /api/admin/requests authorization', () => {
  it('returns 401 with no session', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);
    expect((await POST(postReq({ kind: 'budget', summary: 'Raise budget' }))).status).toBe(401);
  });

  it('lets a viewer list requests and refuses a viewer create', async () => {
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(200);
    expect((await POST(postReq({ kind: 'budget', summary: 'Raise budget' }))).status).toBe(403);
  });

  it('lets a pulse-admin list and create requests', async () => {
    const list = await GET();
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ requests: [{ id: 'req-1' }] });

    const created = await POST(postReq({ kind: 'budget', summary: 'Raise budget' }));
    expect(created.status).toBe(201);
  });
});
