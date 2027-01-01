import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.admin.SIGNATURE-HUMAN';
const SERVICE = 'axh_pulse_service';
const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
  humanToken: null as string | null,
  humanState: null as null | 'retry',
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : (state.humanState ?? 'reauth'),
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { POST as revoke } from '../[id]/revoke/route';
import { GET as list, POST as mint } from '../route';

const calls: { method: string; path: string; bearer: string; body: unknown }[] = [];
let upstream: (method: string, path: string) => Response;
const j = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

function postReq(path: string, body: unknown, origin: string | null = ORIGIN): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin !== null) headers.origin = origin;
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  calls.length = 0;
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'https://control.example.test';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'u1', email: 'admin@example.com', roles: ['pulse-admin'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  upstream = () => j({ tokens: [] });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const bearer = String(
      (init?.headers as Record<string, string> | undefined)?.authorization ?? '',
    ).replace(/^Bearer /, '');
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init?.method ?? 'GET', path: u.pathname, bearer, body });
    return upstream(init?.method ?? 'GET', u.pathname);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
});

describe('/api/hub/observer-tokens routes', () => {
  it('404s in spoke mode and enforces CSRF and pulse-admin role', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await list()).status).toBe(404);
    expect((await mint(postReq('/api/hub/observer-tokens', { label: 'a' }))).status).toBe(404);
    expect(
      (
        await revoke(
          postReq('/api/hub/observer-tokens/11111111-1111-1111-1111-111111111111/revoke', {}),
          {
            params: Promise.resolve({ id: '11111111-1111-1111-1111-111111111111' }),
          },
        )
      ).status,
    ).toBe(404);

    process.env.PULSE_MODE = 'hub';
    expect(
      (await mint(postReq('/api/hub/observer-tokens', { label: 'a' }, 'https://evil.example')))
        .status,
    ).toBe(403);
    state.user = { id: 'u2', email: 'viewer@example.com', roles: ['pulse-viewer'] };
    expect((await list()).status).toBe(403);
    expect((await mint(postReq('/api/hub/observer-tokens', { label: 'a' }))).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('returns 413 when a hub mutation body exceeds the cap', async () => {
    const oversized = new Request(`${ORIGIN}/api/hub/observer-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: `{"label":"${'x'.repeat(70_000)}"}`,
    });
    expect((await mint(oversized)).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('uses only the hub admin human token (never service token) and reports disabled cleanly on 404', async () => {
    state.humanToken = null;
    expect((await list()).status).toBe(401);
    expect((await mint(postReq('/api/hub/observer-tokens', { label: 'a' }))).status).toBe(401);
    expect(calls).toHaveLength(0);

    state.humanToken = HUMAN;
    upstream = () => j({ error: 'observer tokens are disabled on this hub' }, 404);
    const disabled = await list();
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({
      enabled: false,
      handoffEnabled: false,
      deploymentTier: 'production',
      testbedVerifyEnabled: false,
      allowWorkflowDispatch: false,
      allowRepoWrites: false,
      tokens: [],
    });
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/observer-tokens', bearer: HUMAN });

    upstream = () =>
      j(
        {
          tokens: [],
          handoffEnabled: true,
          deploymentTier: 'testbed',
          testbedVerifyEnabled: true,
          allowWorkflowDispatch: true,
          allowRepoWrites: true,
        },
        200,
      );
    const enabledRes = await list();
    expect(enabledRes.status).toBe(200);
    expect(await enabledRes.json()).toEqual({
      enabled: true,
      handoffEnabled: true,
      deploymentTier: 'testbed',
      testbedVerifyEnabled: true,
      allowWorkflowDispatch: true,
      allowRepoWrites: true,
      tokens: [],
    });
  });

  it('rejects disallowed admin scopes locally before calling Control API, and mints/revokes valid tokens', async () => {
    const badScope = await mint(
      postReq('/api/hub/observer-tokens', {
        label: 'Bad',
        expiresInDays: 30,
        scopes: ['requests:approve'],
      }),
    );
    expect(badScope.status).toBe(400);
    expect(calls).toHaveLength(0);

    const tokenId = '11111111-2222-3333-4444-555555555555';
    upstream = (method, path) => {
      if (method === 'POST' && path === '/api/observer-tokens') {
        return j(
          {
            id: tokenId,
            label: 'Testbed verifier',
            role: 'hub-observer',
            scopes: [
              'fleet:read',
              'diagnostics:read',
              'releases:read',
              'repos:read',
              'observer:handoff',
            ],
            createdBy: 'human:admin@example.com via pulse',
            createdAt: '2026-12-11T15:00:00Z',
            expiresAt: '2026-12-18T15:00:00Z',
            revokedAt: null,
            lastUsedAt: null,
            token: `axo_${'x'.repeat(43)}`,
          },
          201,
        );
      }
      return j({ id: tokenId, revoked: true, revokedAt: '2026-12-11T15:05:00Z' }, 200);
    };

    const minted = await mint(
      postReq('/api/hub/observer-tokens', {
        label: 'Testbed verifier',
        expiresInDays: 7,
        scopes: [
          'fleet:read',
          'diagnostics:read',
          'releases:read',
          'repos:read',
          'observer:handoff',
        ],
      }),
    );
    expect(minted.status).toBe(201);
    const body = await minted.json();
    expect(body.token).toMatch(/^axo_/);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/observer-tokens', bearer: HUMAN });

    const rev = await revoke(postReq(`/api/hub/observer-tokens/${tokenId}/revoke`, {}), {
      params: Promise.resolve({ id: tokenId }),
    });
    expect(rev.status).toBe(200);
    expect(calls[1]).toMatchObject({
      method: 'POST',
      path: `/api/observer-tokens/${tokenId}/revoke`,
      bearer: HUMAN,
    });
  });
});
