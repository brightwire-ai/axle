import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
}));
const fetchMock = vi.hoisted(() => ({
  fn: null as unknown as (url: string, init?: RequestInit) => Promise<Response>,
  calls: [] as string[],
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({ tenant: { publicUrl: 'https://acme-pulse.example.test', slug: 'acme' } }),
}));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await (orig as () => Promise<typeof import('@/lib/control-api')>)();
  return {
    ...actual,
    controlApi: () =>
      new actual.ControlApiClient({
        baseUrl: 'http://control-api.test:8080',
        slug: 'acme',
        token: 'axt_acme_service',
        fetchImpl: ((url: string, init?: RequestInit) =>
          fetchMock.fn(String(url), init)) as unknown as typeof fetch,
      }),
  };
});

import { GET } from '@/app/api/admin/integrations/microsoft-permissions/route';

beforeEach(() => {
  process.env.PULSE_MODE = 'spoke';
  process.env.FEATURE_INTEGRATIONS = 'true';
  state.user = { id: 'a', roles: ['pulse-admin', 'pulse-viewer'] };
  fetchMock.calls = [];
  fetchMock.fn = vi.fn(async (url: string) => {
    fetchMock.calls.push(url);
    return new Response(
      JSON.stringify({
        configured: true,
        scope: 'spoke',
        liveStatus: 'checked',
        tenantId: '11111111-1111-1111-1111-111111111111',
        totals: { apps: 0, declared: 0, granted: 0, missing: 0, extra: 0, followUps: 0 },
        apps: [],
        cloudShellScript: '',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.FEATURE_INTEGRATIONS;
});

describe('GET /api/admin/integrations/microsoft-permissions', () => {
  it('returns normalized Microsoft permissions when FEATURE_INTEGRATIONS is on', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { permissions: { configured: boolean; scope: string } };
    expect(body.permissions.configured).toBe(true);
    expect(body.permissions.scope).toBe('spoke');
    expect(fetchMock.calls[0]).toBe(
      'http://control-api.test:8080' + '/api/tenants/acme/integrations/microsoft-permissions',
    );
  });

  it('404s when FEATURE_INTEGRATIONS is off and 401s when signed out', async () => {
    process.env.FEATURE_INTEGRATIONS = 'false';
    expect((await GET()).status).toBe(404);
    process.env.FEATURE_INTEGRATIONS = 'true';
    state.user = null;
    expect((await GET()).status).toBe(401);
  });
});
