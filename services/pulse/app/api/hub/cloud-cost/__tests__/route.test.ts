import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GCP_REPORT } from '@/lib/hub/__tests__/cloud-cost-fixtures';

const state = vi.hoisted(() => ({
  mode: 'hub' as 'hub' | 'spoke',
  roleOk: true,
  windowCalled: '' as string,
  fail: false,
}));

vi.mock('@/lib/modules', () => ({
  pulseMode: () => state.mode,
}));

vi.mock('@/app/api/admin/_guard', () => ({
  requireRole: async () =>
    state.roleOk
      ? { user: { id: 'u1', roles: ['pulse-viewer'] } }
      : { response: new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 }) },
}));

vi.mock('@/lib/hub/human-token', () => ({
  hubReadOptions: async () => ({}),
}));

vi.mock('@/lib/hub/cloud-cost', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/cloud-cost')>();
  return {
    ...real,
    loadCloudCost: async (window: string) => {
      state.windowCalled = window;
      return {
        window,
        report: state.fail
          ? { ok: false as const, status: 503, notice: 'Control API down' }
          : { ok: true as const, data: GCP_REPORT },
      };
    },
  };
});

import { GET as exportCloudCost } from '../../export/cloud-cost/route';
import { GET as getCloudCost } from '../route';

describe('Hub cloud-cost API and CSV export routes', () => {
  beforeEach(() => {
    state.mode = 'hub';
    state.roleOk = true;
    state.windowCalled = '';
    state.fail = false;
  });

  it('returns 404 outside hub mode and 403 without viewer role', async () => {
    state.mode = 'spoke';
    expect((await getCloudCost(new Request('http://pulse/api/hub/cloud-cost'))).status).toBe(404);
    expect(
      (await exportCloudCost(new Request('http://pulse/api/hub/export/cloud-cost'))).status,
    ).toBe(404);

    state.mode = 'hub';
    state.roleOk = false;
    expect((await getCloudCost(new Request('http://pulse/api/hub/cloud-cost'))).status).toBe(403);
    expect(
      (await exportCloudCost(new Request('http://pulse/api/hub/export/cloud-cost'))).status,
    ).toBe(403);
  });

  it('serves JSON cloud-cost model and parses window with 30d fallback', async () => {
    const res = await getCloudCost(new Request('http://pulse/api/hub/cloud-cost?since=mtd'));
    expect(res.status).toBe(200);
    expect(state.windowCalled).toBe('mtd');
    const body = await res.json();
    expect(body.report.ok).toBe(true);
    expect(body.report.data.provider).toBe('gcp');

    await getCloudCost(new Request('http://pulse/api/hub/cloud-cost?since=bogus'));
    expect(state.windowCalled).toBe('30d');
  });

  it('serves CSV downloads for valid tables and 400/502 for bad table or upstream failure', async () => {
    const ok = await exportCloudCost(
      new Request('http://pulse/api/hub/export/cloud-cost?window=30d&table=services'),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/csv');
    expect(ok.headers.get('content-disposition')).toContain('cloud-spend-gcp-30d-services-');
    expect(await ok.text()).toContain('Kubernetes Engine');

    const badTable = await exportCloudCost(
      new Request('http://pulse/api/hub/export/cloud-cost?table=tokens'),
    );
    expect(badTable.status).toBe(400);

    state.fail = true;
    const failed = await exportCloudCost(
      new Request('http://pulse/api/hub/export/cloud-cost?table=daily'),
    );
    expect(failed.status).toBe(502);
  });
});
