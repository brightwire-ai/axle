import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const SERVICE = 'axh_pulse_service';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean; viewerOnly?: boolean },
  humanToken: null as string | null,
  humanState: 'reauth' as 'active' | 'reauth' | 'retry' | 'none',
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : state.humanState,
  }),
}));

import { GET } from '../route';

const calls: { path: string; bearer: string }[] = [];
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'admin-1', roles: ['pulse-admin'] };
  state.humanToken = HUMAN;
  state.humanState = 'active';
  calls.length = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      calls.push({ path: u.pathname + u.search, bearer: auth.replace(/^Bearer /, '') });
      if (u.pathname === '/api/hub/support/overview') {
        return jsonRes({
          generatedAt: '2026-12-29T12:00:00Z',
          truncated: false,
          platformRepo: 'example-org/axle',
          kpis: {
            openCount: 1,
            awaitingAdminApproval: 1,
            inProgressCount: 0,
            resolvedCount: 0,
            escalatedCount: 0,
            timeToFirstResponseMs: { median: 60_000, p95: 60_000, sample: 1 },
            timeToResolutionMs: { median: null, p95: null, sample: 0 },
            resolutionVolume: { autoResolved: 0, adminApproved: 0, other: 0 },
            escalationRate: { escalated: 0, total: 1, ratio: 0 },
          },
          tickets: [
            {
              id: 'tkt-1',
              slug: 'acme',
              status: 'needs-human',
              queueState: 'needs-admin',
              category: 'ops',
              severity: 'low',
              createdAt: '2026-12-29T11:00:00Z',
              summary: 'SECRET CUSTOMER BODY',
            },
          ],
        });
      }
      return jsonRes({ error: 'unexpected' }, 404);
    }),
  );
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('GET /api/hub/support/overview', () => {
  it('returns 404 on spokes without calling Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    const res = await GET();
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('returns 401 when unauthenticated and 403 for viewers or operator sessions without calling Control API', async () => {
    state.user = null;
    expect((await GET()).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(403);

    state.user = { id: 'op', roles: ['pulse-admin'], operator: true };
    expect((await GET()).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('returns 503 on retry and 401 reauth when human token is absent (never falls back to service token)', async () => {
    state.humanToken = null;
    state.humanState = 'retry';
    expect((await GET()).status).toBe(503);

    state.humanState = 'reauth';
    const reauth = await GET();
    expect(reauth.status).toBe(401);
    const body = await reauth.json();
    expect(body.reauth).toBe(true);
    expect(calls).toEqual([]);
  });

  it('returns 200 with no-store using human-only token and never leaks tokens or raw summaries', async () => {
    const res = await GET(
      new Request('https://hub.example.test/api/hub/support/overview?limit=25'),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.overview.ok).toBe(true);
    expect(body.overview.data.rows).toHaveLength(1);
    expect(calls).toEqual([{ path: '/api/hub/support/overview?limit=25', bearer: HUMAN }]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(HUMAN);
    expect(raw).not.toContain(SERVICE);
    expect(raw).not.toContain('SECRET CUSTOMER BODY');
  });
});
