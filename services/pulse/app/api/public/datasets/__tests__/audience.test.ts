import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  sessionUser: { id: 'admin-1', email: 'admin@example.test', roles: ['pulse-admin'] } as unknown,
  publicDashboard: null as unknown,
  storedDashboard: null as unknown,
  manifests: {} as Record<string, unknown>,
  runStructuredQuery: vi.fn(async () => [{ v: 1 }]),
  putPublicDashboard: vi.fn(async () => undefined),
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => (state.sessionUser ? { user: state.sessionUser } : null),
}));

vi.mock('@/lib/dashboards/store', () => ({
  getPublicDashboard: async () => state.publicDashboard,
  getDashboard: async () => state.storedDashboard,
  putPublicDashboard: state.putPublicDashboard,
  isValidShareToken: (t: string) => /^[A-Za-z0-9_-]{24,}$/.test(t),
}));

vi.mock('@/lib/datasets/resolve', () => ({
  getDatasetManifest: async (name: string) => state.manifests[name] ?? null,
  getDatasetSource: async () => ({
    sourceUrl: 'gs://test-datasets/datasets/exec-kpi/v1.parquet',
    accessToken: 'tok',
  }),
}));

vi.mock('@/lib/datasets/duck', async (orig) => {
  const actual = await orig<typeof import('@/lib/datasets/duck')>();
  return { ...actual, runStructuredQuery: state.runStructuredQuery };
});

import { POST as mintPost } from '@/app/api/dashboards/public/mint/route';
import { POST as publicSinglePost } from '@/app/api/public/datasets/[name]/query/route';
import { POST as publicBatchPost } from '@/app/api/public/datasets/batch/route';
import { resetRateLimitForTests } from '@/lib/public-rate-limit';

const SHARE_TOKEN = 'S'.repeat(32);

const PUBLIC_DASHBOARD = {
  schema: 'pulse.dashboard.v1',
  id: 'pub-1',
  section: 'ops',
  title: 'Public Dashboard',
  visibility: 'public',
  shareToken: SHARE_TOKEN,
  layout: { cols: 12 },
  panels: [
    {
      id: 'p1',
      type: 'table',
      grid: { x: 0, y: 0, w: 12, h: 4 },
      dataSource: { ref: 'exec-kpi', query: { select: [{ col: 'v' }] } },
    },
  ],
};

beforeEach(() => {
  process.env.FEATURE_DASHBOARDS = 'true';
  process.env.FEATURE_PUBLIC_DASHBOARDS = 'true';
  resetRateLimitForTests();
  state.publicDashboard = PUBLIC_DASHBOARD;
  state.storedDashboard = { ...PUBLIC_DASHBOARD, visibility: 'shared', shareToken: undefined };
  state.sessionUser = { id: 'admin-1', email: 'admin@example.test', roles: ['pulse-admin'] };
  state.manifests = {
    'exec-kpi': {
      schema: 'pulse.dataset.v1',
      name: 'exec-kpi',
      title: 'Executive KPIs',
      format: 'parquet',
      latestVersion: 'v1',
      columns: [{ name: 'v', type: 'double' }],
      // Defense-in-depth scenario: even if someone bypassed manifest validation and
      // wrote both publicSafe: true and a restricted audience, public routes MUST refuse.
      publicSafe: true,
      audience: { scope: 'groups', groups: ['managers'] },
    },
  };
  state.runStructuredQuery.mockClear();
  state.putPublicDashboard.mockClear();
});

describe('public routes refuse restricted-audience datasets (PL Q8 defense in depth)', () => {
  it('POST /api/public/datasets/[name]/query returns 403 for a restricted dataset even if publicSafe: true', async () => {
    const req = new NextRequest('http://pulse.test/api/public/datasets/exec-kpi/query', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pulse-share-token': SHARE_TOKEN,
      },
      body: JSON.stringify({ select: [{ col: 'v' }] }),
    });
    const res = await publicSinglePost(req, { params: Promise.resolve({ name: 'exec-kpi' }) });
    expect(res.status).toBe(403);
    expect(state.runStructuredQuery).not.toHaveBeenCalled();
  });

  it('POST /api/public/datasets/batch returns 403 for a restricted dataset even if publicSafe: true', async () => {
    const req = new NextRequest('http://pulse.test/api/public/datasets/batch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pulse-share-token': SHARE_TOKEN,
      },
      body: JSON.stringify({
        queries: [{ dataset: 'exec-kpi', query: { select: [{ col: 'v' }] } }],
      }),
    });
    const res = await publicBatchPost(req);
    expect(res.status).toBe(403);
    expect(state.runStructuredQuery).not.toHaveBeenCalled();
  });

  it('POST /api/dashboards/public/mint returns 422 when a bound dataset has a restricted audience', async () => {
    const req = new NextRequest('http://pulse.test/api/dashboards/public/mint', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ section: 'ops', id: 'pub-1' }),
    });
    const res = await mintPost(req);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.offending).toEqual(['exec-kpi']);
    expect(state.putPublicDashboard).not.toHaveBeenCalled();
  });

  it('POST /api/public/datasets/[name]/query returns 413 when the body exceeds the cap', async () => {
    const req = new NextRequest('http://pulse.test/api/public/datasets/exec-kpi/query', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pulse-share-token': SHARE_TOKEN,
      },
      body: `{"select":[{"col":"v"}],"pad":"${'x'.repeat(70_000)}"}`,
    });
    const res = await publicSinglePost(req, { params: Promise.resolve({ name: 'exec-kpi' }) });
    expect(res.status).toBe(413);
    expect(state.runStructuredQuery).not.toHaveBeenCalled();
  });

  it('POST /api/public/datasets/batch returns 413 when the body exceeds the cap', async () => {
    const req = new NextRequest('http://pulse.test/api/public/datasets/batch', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pulse-share-token': SHARE_TOKEN,
      },
      body: `{"queries":[{"dataset":"exec-kpi","query":{"select":[{"col":"v"}]}}],"pad":"${'x'.repeat(140_000)}"}`,
    });
    const res = await publicBatchPost(req);
    expect(res.status).toBe(413);
    expect(state.runStructuredQuery).not.toHaveBeenCalled();
  });
});
