import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://acme-pulse.example.test';
const SENTINEL = 'secret-token-fixture-SHOULD-NOT-SHOW-99';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
}));
const fetchMock = vi.hoisted(() => ({
  fn: null as unknown as (url: string, init?: RequestInit) => Promise<Response>,
  calls: [] as { url: string; body: string | null }[],
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({ tenant: { publicUrl: ORIGIN, slug: 'acme' } }),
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

import { GET } from '@/app/api/admin/integrations/mercury/route';
import { POST } from '@/app/api/admin/integrations/mercury/test/route';

const admin = { id: 'a', roles: ['pulse-admin', 'pulse-viewer', 'spoke-admin'] };
const viewer = { id: 'v', roles: ['pulse-viewer'] };
const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};

function leaky(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'spoke';
  process.env.FEATURE_INTEGRATIONS = 'true';
  state.user = admin;
  fetchMock.calls = [];
  fetchMock.fn = vi.fn(async (url: string, init?: RequestInit) => {
    fetchMock.calls.push({ url, body: init?.body ? String(init.body) : null });
    if (url.endsWith('/integrations/mercury/test'))
      return leaky({
        pass: false,
        status: 'error',
        detail: `refused ${SENTINEL}`,
        checkedAt: '2026-12-07T12:05:00.000Z',
        token: SENTINEL,
        authorization: `Bearer ${SENTINEL}`,
      });
    return leaky({
      server: 'mercury',
      permitted: true,
      configured: true,
      status: 'configured',
      checkedAt: null,
      payload: SENTINEL,
      token: SENTINEL,
    });
  });
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.FEATURE_INTEGRATIONS;
});

describe('Mercury integration routes', () => {
  it('GET is viewer-readable, hub and flag-off are 404, and a token in the upstream body is dropped', async () => {
    state.user = viewer;
    const res = await GET();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      permitted: true,
      status: 'configured',
      checkedAt: null,
      detail: null,
      pass: null,
    });
    expect(text).not.toContain(SENTINEL);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(fetchMock.calls[0].url).toBe(
      'http://control-api.test:8080' + '/api/tenants/acme/integrations/mercury',
    );

    state.user = null;
    expect((await GET()).status).toBe(401);

    process.env.PULSE_MODE = 'hub';
    state.user = viewer;
    expect((await GET()).status).toBe(404);
    process.env.PULSE_MODE = 'spoke';
    delete process.env.FEATURE_INTEGRATIONS;
    expect((await GET()).status).toBe(404);
  });

  it('POST test is pulse-admin, ignores the browser body, and scrubs the detail', async () => {
    const req = new Request('http://pulse/api/admin/integrations/mercury/test', {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify({ value: SENTINEL, token: SENTINEL }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      pass: false,
      status: 'error',
      detail: 'refused [redacted]',
      checkedAt: '2026-12-07T12:05:00.000Z',
    });
    expect(text).not.toContain(SENTINEL);
    expect(fetchMock.calls[0].url).toBe(
      'http://control-api.test:8080' + '/api/tenants/acme/integrations/mercury/test',
    );
    expect(fetchMock.calls[0].body).toBe('{}');
    expect(fetchMock.calls[0].body).not.toContain(SENTINEL);

    state.user = viewer;
    expect((await POST(req)).status).toBe(403);
    state.user = null;
    expect((await POST(req)).status).toBe(401);
    state.user = { id: 'o', roles: ['pulse-admin'], operator: true };
    expect((await POST(req)).status).toBe(403);

    state.user = admin;
    const cross = new Request('http://pulse/api/admin/integrations/mercury/test', {
      method: 'POST',
      headers: { ...HEADERS, origin: 'https://evil.example' },
      body: '{}',
    });
    expect((await POST(cross)).status).toBe(403);

    process.env.PULSE_MODE = 'hub';
    expect((await POST(req)).status).toBe(404);
  });
});
