/** POST /api/pageforge/assets/move: signed-in tenant user, CSRF header, operator sessions refused. */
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
      moveAsset: async () => ({
        id: 'diag-1',
        kind: 'diagrams',
        folderId: 'root',
        currentRevId: 'rev-1',
      }),
    }),
  };
});

import { POST } from '../route';

function postReq(headers: Record<string, string>) {
  return new NextRequest(`${ORIGIN}/api/pageforge/assets/move`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify({ kind: 'diagrams', id: 'diag-1', folderId: 'root' }),
  });
}

beforeEach(() => {
  state.user = { id: 'user-1', email: 'user@example.test', roles: ['pulse-viewer'] };
});

describe('POST /api/pageforge/assets/move authorization', () => {
  it('returns 401 with no session', async () => {
    state.user = null;
    expect((await POST(postReq({ 'x-pulse-csrf': '1' }))).status).toBe(401);
  });

  it('returns 403 for an operator session', async () => {
    state.user = { id: 'op-1', roles: ['pulse-viewer'], operator: true };
    expect((await POST(postReq({ 'x-pulse-csrf': '1' }))).status).toBe(403);
  });

  it('returns 403 when the CSRF header is missing', async () => {
    expect((await POST(postReq({}))).status).toBe(403);
  });

  it('lets a signed-in tenant user move an asset', async () => {
    const res = await POST(postReq({ 'x-pulse-csrf': '1' }));
    expect(res.status).toBe(200);
  });
});
