/** PageForge folder writes: signed-in tenant user, CSRF header, operator sessions refused. */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | {
    id: string;
    email?: string;
    roles: string[];
    operator?: boolean;
  },
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/pageforge/store', async (orig) => {
  const actual = await orig<typeof import('@/lib/pageforge/store')>();
  return {
    ...actual,
    getPageforgeStore: () => ({
      createFolder: async () => ({ id: 'folder-1', name: 'Notes', parentId: 'root' }),
      renameFolder: async () => ({ id: 'folder-1', name: 'Renamed', parentId: 'root' }),
      deleteEmptyFolder: async () => undefined,
      getFolders: async () => ({ value: { folders: [] }, version: 'v1' }),
    }),
  };
});

import { DELETE, PATCH, POST } from '../route';

function req(method: string, headers: Record<string, string>, body?: unknown, qs = '') {
  return new NextRequest(`${ORIGIN}/api/pageforge/folders${qs}`, {
    method,
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  state.user = { id: 'user-1', email: 'user@example.test', roles: ['pulse-viewer'] };
});

describe('PageForge folder write authorization', () => {
  it('returns 401 with no session', async () => {
    state.user = null;
    expect((await POST(req('POST', { 'x-pulse-csrf': '1' }, { name: 'Notes' }))).status).toBe(401);
  });

  it('returns 403 for an operator session', async () => {
    state.user = { id: 'op-1', roles: ['pulse-viewer'], operator: true };
    expect((await POST(req('POST', { 'x-pulse-csrf': '1' }, { name: 'Notes' }))).status).toBe(403);
  });

  it('returns 403 when the CSRF header is missing', async () => {
    expect((await POST(req('POST', {}, { name: 'Notes' }))).status).toBe(403);
    expect((await PATCH(req('PATCH', {}, { id: 'folder-1', name: 'Renamed' }))).status).toBe(403);
    expect((await DELETE(req('DELETE', {}, undefined, '?id=folder-1'))).status).toBe(403);
  });

  it('lets a signed-in tenant user create a folder', async () => {
    const res = await POST(req('POST', { 'x-pulse-csrf': '1' }, { name: 'Notes' }));
    expect(res.status).toBe(201);
  });
});
