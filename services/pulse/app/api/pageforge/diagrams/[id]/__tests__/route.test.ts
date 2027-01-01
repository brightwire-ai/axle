/** PUT/PATCH /api/pageforge/diagrams/:id: signed-in tenant user, CSRF header, operator refused. */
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
      saveDiagramRevision: async () => ({
        pointer: { id: 'diag-1', kind: 'diagrams' },
        version: 'v2',
        revId: 'rev-2',
      }),
      renameAsset: async () => ({
        value: { id: 'diag-1', kind: 'diagrams', currentRevId: 'rev-1' },
        version: 'v2',
      }),
    }),
  };
});

import { PATCH, PUT } from '../route';

const ctx = { params: Promise.resolve({ id: 'diag-1' }) };

function req(method: string, headers: Record<string, string>, body: unknown) {
  return new NextRequest(`${ORIGIN}/api/pageforge/diagrams/diag-1`, {
    method,
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  state.user = { id: 'user-1', email: 'user@example.test', roles: ['pulse-viewer'] };
});

describe('PUT/PATCH /api/pageforge/diagrams/:id authorization', () => {
  it('returns 401 with no session', async () => {
    state.user = null;
    expect((await PUT(req('PUT', { 'x-pulse-csrf': '1' }, { xml: '<mxfile/>' }), ctx)).status).toBe(
      401,
    );
  });

  it('returns 403 for an operator session', async () => {
    state.user = { id: 'op-1', roles: ['pulse-viewer'], operator: true };
    expect((await PUT(req('PUT', { 'x-pulse-csrf': '1' }, { xml: '<mxfile/>' }), ctx)).status).toBe(
      403,
    );
  });

  it('returns 403 when the CSRF header is missing', async () => {
    expect((await PUT(req('PUT', {}, { xml: '<mxfile/>' }), ctx)).status).toBe(403);
    expect((await PATCH(req('PATCH', {}, { title: 'Renamed' }), ctx)).status).toBe(403);
  });

  it('lets a signed-in tenant user save a diagram', async () => {
    const res = await PUT(req('PUT', { 'x-pulse-csrf': '1' }, { xml: '<mxfile/>' }), ctx);
    expect(res.status).toBe(200);
  });
});
