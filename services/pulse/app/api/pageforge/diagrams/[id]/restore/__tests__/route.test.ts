/** POST /api/pageforge/diagrams/:id/restore: signed-in tenant user, CSRF header, operator refused. */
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
      restoreDiagramRevision: async () => ({
        pointer: { id: 'diag-1', kind: 'diagrams' },
        version: 'v3',
        revId: 'rev-3',
      }),
    }),
  };
});

import { POST } from '../route';

const ctx = { params: Promise.resolve({ id: 'diag-1' }) };

function postReq(headers: Record<string, string>) {
  return new NextRequest(`${ORIGIN}/api/pageforge/diagrams/diag-1/restore`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify({ revId: 'rev-1', expectedVersion: 'v1' }),
  });
}

beforeEach(() => {
  state.user = { id: 'user-1', email: 'user@example.test', roles: ['pulse-viewer'] };
});

describe('POST /api/pageforge/diagrams/:id/restore authorization', () => {
  it('returns 401 with no session', async () => {
    state.user = null;
    expect((await POST(postReq({ 'x-pulse-csrf': '1' }), ctx)).status).toBe(401);
  });

  it('returns 403 for an operator session', async () => {
    state.user = { id: 'op-1', roles: ['pulse-viewer'], operator: true };
    expect((await POST(postReq({ 'x-pulse-csrf': '1' }), ctx)).status).toBe(403);
  });

  it('returns 403 when the CSRF header is missing', async () => {
    expect((await POST(postReq({}), ctx)).status).toBe(403);
  });

  it('lets a signed-in tenant user restore a revision', async () => {
    const res = await POST(postReq({ 'x-pulse-csrf': '1' }), ctx);
    expect(res.status).toBe(200);
  });
});
