import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : 'reauth',
  }),
}));

import { GET } from '../route';

const calls: { method: string; path: string; bearer: string }[] = [];

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.FEATURE_SPOKE_DECOMMISSION_PREVIEW = 'true';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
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
          dryRun: true,
          writes: [],
          sourceHub: 'hub',
          spoke: { slug: 'acme', status: 'active', namespace: 'spoke-acme' },
          destinationHub: null,
          inventory: {
            workloads: [],
            schedules: [],
            reconcilers: [],
            storage: [],
            dedicatedCloud: [],
          },
          protected: [],
          unobserved: [],
          backup: {
            scopes: [],
            retentionDays: [7, 30, 90, 365],
            selectedScope: 'data',
            selectedRetentionDays: 30,
            estimatedRetentionCostUsd: 0,
            recoverability: 'unverified',
          },
          execution: { available: false, reason: 'preview only' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  );
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.FEATURE_SPOKE_DECOMMISSION_PREVIEW;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('GET /api/hub/fleet/:slug/decommission-preview', () => {
  it('returns the normal forbidden response for a viewer and does not use the service token', async () => {
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.humanToken = null;
    const res = await GET(
      new Request('http://pulse.example.test/api/hub/fleet/acme/decommission-preview'),
      {
        params: Promise.resolve({ slug: 'acme' }),
      },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'Forbidden: pulse-admin role required' });
    expect(calls).toEqual([]);
  });

  it('hides the route when the feature flag is off', async () => {
    delete process.env.FEATURE_SPOKE_DECOMMISSION_PREVIEW;
    const res = await GET(
      new Request('http://pulse.example.test/api/hub/fleet/acme/decommission-preview'),
      {
        params: Promise.resolve({ slug: 'acme' }),
      },
    );
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('reads the preview with the admin token only', async () => {
    const res = await GET(
      new Request('http://pulse.example.test/api/hub/fleet/acme/decommission-preview'),
      {
        params: Promise.resolve({ slug: 'acme' }),
      },
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      path: '/api/tenants/acme/decommission-preview',
      bearer: HUMAN,
    });
    expect(calls[0].bearer).not.toBe('axh_pulse_service');
  });
});
