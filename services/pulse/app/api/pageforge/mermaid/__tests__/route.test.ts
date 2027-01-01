/** POST /api/pageforge/mermaid: signed-in tenant user, CSRF header, operator sessions refused. */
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
      createMermaid: async () => ({
        pointer: { id: 'mmd-1', kind: 'mermaid', title: 'Untitled Mermaid diagram' },
        version: 'v1',
        revId: 'rev-1',
      }),
      listAssets: async () => [],
    }),
  };
});

import { POST } from '../route';

function postReq(headers: Record<string, string>) {
  return new NextRequest(`${ORIGIN}/api/pageforge/mermaid`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify({ source: 'graph TD; A-->B;' }),
  });
}

beforeEach(() => {
  state.user = { id: 'user-1', email: 'user@example.test', roles: ['pulse-viewer'] };
});

describe('POST /api/pageforge/mermaid authorization', () => {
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

  it('lets a signed-in tenant user create a Mermaid diagram', async () => {
    const res = await POST(postReq({ 'x-pulse-csrf': '1' }));
    expect(res.status).toBe(201);
  });
});
