/** POST /api/hub/releases/merge: hub mode, same-origin JSON, pulse-admin, human token. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://hub-pulse.example.test';
const SHA = 'a'.repeat(40);

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
  humanToken: null as string | null,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : 'reauth',
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/hub/release-adopt', () => ({
  previewReleaseMerge: async () => ({
    ok: true as const,
    data: { confirmationId: 'cnf_preview', number: 12, sha: SHA },
  }),
  confirmReleaseMerge: async () => ({ ok: true as const, data: { merged: true } }),
}));

import { GET, POST } from '../route';

const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function postReq(body: unknown, headers: Record<string, string> = HEADERS) {
  return new Request('http://pulse:3000/api/hub/releases/merge', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = 'human-jwt';
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

describe('POST /api/hub/releases/merge authorization', () => {
  it('returns 401 with no session and 403 for a viewer', async () => {
    state.user = null;
    expect((await POST(postReq({ step: 'preview', number: 12, sha: SHA }))).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await POST(postReq({ step: 'preview', number: 12, sha: SHA }))).status).toBe(403);
  });

  it('returns 403 when the CSRF origin is missing', async () => {
    const res = await POST(
      postReq({ step: 'preview', number: 12, sha: SHA }, { 'content-type': 'application/json' }),
    );
    expect(res.status).toBe(403);
  });

  it('lets a pulse-admin preview a merge', async () => {
    const res = await POST(postReq({ step: 'preview', number: 12, sha: SHA }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ confirmationId: 'cnf_preview' });
  });

  it('returns 404 on a spoke and 405 for GET', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await POST(postReq({ step: 'preview', number: 12, sha: SHA }))).status).toBe(404);
    process.env.PULSE_MODE = 'hub';
    expect((await GET()).status).toBe(405);
  });
});
