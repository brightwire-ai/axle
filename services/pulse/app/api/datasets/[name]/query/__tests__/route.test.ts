import { beforeEach, describe, expect, it, vi } from 'vitest';

// --- mocks ---
let sessionUser: {
  id: string;
  roles: string[];
  groups?: string[];
  operator?: boolean;
  viewerOnly?: boolean;
  allowedPath?: string;
} | null = { id: 'u1', roles: ['pulse-viewer'], groups: [] };
vi.mock('@/lib/auth', () => ({ auth: async () => (sessionUser ? { user: sessionUser } : null) }));

const manifestStore: Record<string, unknown> = {};
vi.mock('@/lib/datasets/resolve', () => ({
  getDatasetManifest: async (name: string) => manifestStore[name] ?? null,
  getDatasetSource: async () => ({
    sourceUrl: 'gs://test/data.parquet',
    accessToken: 'tok',
  }),
}));

const { runMock } = vi.hoisted(() => ({
  runMock: vi.fn(async () => [{ zone: 'north', avg_temp: 65 }]),
}));
vi.mock('@/lib/datasets/duck', async (orig) => {
  const actual = await (orig as () => Promise<Record<string, unknown>>)();
  return { ...actual, runStructuredQuery: runMock };
});

import { POST } from '@/app/api/datasets/[name]/query/route';

function req(body: unknown) {
  return new Request('http://t/api/datasets/x/query', {
    method: 'POST',
    body: JSON.stringify(body),
  }) as unknown as import('next/server').NextRequest;
}
const ctx = (name: string) => ({ params: Promise.resolve({ name }) });

beforeEach(() => {
  process.env.FEATURE_DASHBOARDS = 'true';
  sessionUser = { id: 'u1', roles: ['pulse-viewer'], groups: [] };
  for (const k of Object.keys(manifestStore)) delete manifestStore[k];
  manifestStore['sa-weather'] = {
    schema: 'pulse.dataset.v1',
    name: 'sa-weather',
    title: 'x',
    format: 'parquet',
    latestVersion: 'v1',
    columns: [{ name: 'temp', type: 'double' }],
  };
  manifestStore['exec-kpi'] = {
    schema: 'pulse.dataset.v1',
    name: 'exec-kpi',
    title: 'Executive KPIs',
    format: 'parquet',
    latestVersion: 'v1',
    columns: [{ name: 'temp', type: 'double' }],
    publicSafe: false,
    audience: { scope: 'groups', groups: ['managers'], roles: ['spoke-admin'] },
  };
  runMock.mockClear();
});

describe('POST /api/datasets/[name]/query', () => {
  it('401 when unauthenticated', async () => {
    sessionUser = null;
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('sa-weather'));
    expect(res.status).toBe(401);
  });

  it('404 when feature flag off', async () => {
    process.env.FEATURE_DASHBOARDS = 'false';
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('sa-weather'));
    expect(res.status).toBe(404);
  });

  it('404 when dataset missing', async () => {
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('nope'));
    expect(res.status).toBe(404);
  });

  it('200 returns rows for a valid structured query (omitted audience backward-compat)', async () => {
    const res = await POST(
      req({
        select: [{ col: 'zone' }, { agg: 'avg', col: 'temp', as: 'avg_temp' }],
        groupBy: ['zone'],
      }),
      ctx('sa-weather'),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows).toEqual([{ zone: 'north', avg_temp: 65 }]);
    expect(runMock).toHaveBeenCalledOnce();
  });

  it('400 on missing select', async () => {
    const res = await POST(req({ groupBy: ['zone'] }), ctx('sa-weather'));
    expect(res.status).toBe(400);
  });

  it('200 allows explicit all_signed_in audience for any signed-in user', async () => {
    manifestStore['open-metrics'] = {
      ...(manifestStore['sa-weather'] as Record<string, unknown>),
      name: 'open-metrics',
      audience: { scope: 'all_signed_in' },
    };
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('open-metrics'));
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledOnce();
  });

  it('200 allows a signed-in user matching an allowed group (with case and path normalization)', async () => {
    sessionUser = { id: 'u2', roles: ['pulse-viewer'], groups: ['/tenant/Managers'] };
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('exec-kpi'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows).toEqual([{ zone: 'north', avg_temp: 65 }]);
    expect(runMock).toHaveBeenCalledOnce();
  });

  it('200 allows a signed-in user matching an allowed role', async () => {
    sessionUser = { id: 'u3', roles: ['pulse-viewer', 'spoke-admin'], groups: [] };
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('exec-kpi'));
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledOnce();
  });

  it('403 refuses a signed-in user outside the restricted audience without leaking groups or rows', async () => {
    sessionUser = { id: 'u4', roles: ['pulse-viewer'], groups: ['engineering'] };
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('exec-kpi'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('dataset_audience_forbidden');
    expect(JSON.stringify(body)).not.toContain('managers');
    expect(JSON.stringify(body)).not.toContain('spoke-admin');
    expect(JSON.stringify(body)).not.toContain('engineering');
    expect(body.rows).toBeUndefined();
    expect(runMock).not.toHaveBeenCalled();
  });

  it('403 refuses pulse-admin when not explicitly listed in audience groups or roles', async () => {
    sessionUser = { id: 'u5', roles: ['pulse-admin', 'pulse-viewer'], groups: ['pulse-admins'] };
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('exec-kpi'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('dataset_audience_forbidden');
    expect(runMock).not.toHaveBeenCalled();
  });

  it('403 refuses operator and viewerOnly sessions on restricted datasets', async () => {
    manifestStore['viewer-only-test'] = {
      ...(manifestStore['exec-kpi'] as Record<string, unknown>),
      name: 'viewer-only-test',
      audience: { scope: 'groups', roles: ['pulse-viewer'] },
    };
    sessionUser = {
      id: 'operator:admin@example.test',
      roles: ['pulse-viewer'],
      groups: [],
      operator: true,
      viewerOnly: true,
      allowedPath: '/dashboards/preview',
    };
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('viewer-only-test'));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe('dataset_audience_forbidden');
    expect(runMock).not.toHaveBeenCalled();
  });

  it('401 refuses unauthenticated caller on restricted dataset', async () => {
    sessionUser = null;
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('exec-kpi'));
    expect(res.status).toBe(401);
    expect(runMock).not.toHaveBeenCalled();
  });

  it('413 when the JSON body exceeds the dataset query cap', async () => {
    const oversized = new Request('http://t/api/datasets/x/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"select":[{"col":"temp"}],"pad":"${'x'.repeat(70_000)}"}`,
    }) as unknown as import('next/server').NextRequest;
    const res = await POST(oversized, ctx('sa-weather'));
    expect(res.status).toBe(413);
    expect(runMock).not.toHaveBeenCalled();
  });

  it('returns a generic error and keeps the status when the query throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    runMock.mockRejectedValueOnce(new Error('duckdb failed at gs://internal-bucket/path'));
    const res = await POST(req({ select: [{ col: 'temp' }] }), ctx('sa-weather'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Query failed' });
    expect(spy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('internal-bucket');
    spy.mockRestore();
  });
});
