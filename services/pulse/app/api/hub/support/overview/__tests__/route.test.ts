import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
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

import { GET } from '../route';

const calls: { method: string; path: string; bearer: string }[] = [];

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const bearer = ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      );
      calls.push({ method: init?.method ?? 'GET', path: u.pathname, bearer });
      return new Response(
        JSON.stringify({
          generatedAt: '2026-12-29T12:00:00.000Z',
          truncated: false,
          tickets: [],
          queues: { open: 0, inProgress: 0, needsAdmin: 0, resolved: 0, escalated: 0 },
          kpis: {
            openCount: 0,
            awaitingAdminApproval: 0,
            timeToFirstResponseMs: { median: null, p90: null, sample: 0 },
            timeToResolutionMs: { median: null, p90: null, sample: 0 },
            resolutionVolume: { autoResolved: 0, adminApproved: 0, other: 0 },
            escalationRate: { escalated: 0, total: 0, ratio: null },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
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
  it('asks an admin with an expired sign-in to sign in again and uses no service token', async () => {
    state.humanToken = null;
    const res = await GET();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ reauth: true });
    expect(calls).toEqual([]);
  });

  it('returns 503 when sign-in refresh must be retried and loads nothing', async () => {
    state.humanToken = null;
    state.humanState = 'retry';
    const res = await GET();
    expect(res.status).toBe(503);
    expect(calls).toEqual([]);
  });

  it('reads the overview with the human token only', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/hub/support/overview',
      bearer: HUMAN,
    });
    expect(calls[0].bearer).not.toBe('axh_pulse_service');
  });
});
