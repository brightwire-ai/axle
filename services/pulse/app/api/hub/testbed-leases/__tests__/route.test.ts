import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.admin.SIGNATURE-HUMAN';
const SERVICE = 'axh_pulse_service';
const ORIGIN = 'https://hub-pulse.example.test';
const LEASE_ID = '11111111-2222-3333-4444-555555555555';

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

import { DELETE as forceRelease } from '../[id]/route';
import { GET as listLeases } from '../route';

const calls: { method: string; path: string; search: string; bearer: string }[] = [];
let upstream: (method: string, path: string, search: string) => Response;
const j = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

function deleteReq(path: string, body: unknown = {}, origin: string | null = ORIGIN): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (origin !== null) headers.origin = origin;
  return new Request(`${ORIGIN}${path}`, {
    method: 'DELETE',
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
  upstream = () =>
    j({ enabled: true, deploymentTier: 'testbed', active: false, mode: null, leases: [] });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const bearer = String(
      (init?.headers as Record<string, string> | undefined)?.authorization ?? '',
    ).replace(/^Bearer /, '');
    calls.push({ method: init?.method ?? 'GET', path: u.pathname, search: u.search, bearer });
    return upstream(init?.method ?? 'GET', u.pathname, u.search);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
});

describe('/api/hub/testbed-leases routes', () => {
  it('404s in spoke mode and enforces CSRF and pulse-admin role', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await listLeases()).status).toBe(404);
    expect(
      (
        await forceRelease(deleteReq(`/api/hub/testbed-leases/${LEASE_ID}`), {
          params: Promise.resolve({ id: LEASE_ID }),
        })
      ).status,
    ).toBe(404);

    process.env.PULSE_MODE = 'hub';
    expect(
      (
        await forceRelease(
          deleteReq(`/api/hub/testbed-leases/${LEASE_ID}`, {}, 'https://evil.example'),
          { params: Promise.resolve({ id: LEASE_ID }) },
        )
      ).status,
    ).toBe(403);

    state.user = { id: 'u2', email: 'viewer@example.com', roles: ['pulse-viewer'] };
    expect((await listLeases()).status).toBe(403);
    expect(
      (
        await forceRelease(deleteReq(`/api/hub/testbed-leases/${LEASE_ID}`), {
          params: Promise.resolve({ id: LEASE_ID }),
        })
      ).status,
    ).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it('uses only human token and degrades 403/404 on GET into disabled status', async () => {
    state.humanToken = null;
    expect((await listLeases()).status).toBe(401);
    expect(calls).toHaveLength(0);

    state.humanToken = HUMAN;
    upstream = () => j({ error: 'disabled on production' }, 403);
    const res = await listLeases();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      enabled: false,
      deploymentTier: 'production',
      active: false,
      mode: null,
      leases: [],
    });
    expect(calls[0].bearer).toBe(HUMAN);
  });

  it('proxies force-release DELETE with force=true and reason query params', async () => {
    upstream = () => j({ released: true, forced: true, activeCount: 0 });
    const res = await forceRelease(
      deleteReq(`/api/hub/testbed-leases/${LEASE_ID}`, { reason: 'stuck run' }),
      { params: Promise.resolve({ id: LEASE_ID }) },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ released: true, forced: true, activeCount: 0 });
    expect(calls).toEqual([
      {
        method: 'DELETE',
        path: `/api/testbed/leases/${LEASE_ID}`,
        search: '?force=true&reason=stuck+run',
        bearer: HUMAN,
      },
    ]);
  });
});
