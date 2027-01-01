import { describe, expect, it } from 'vitest';
import { decommissionPreviewPath, loadDecommissionPreview } from '../decommission-preview';

describe('decommission preview loader', () => {
  it('builds a read-only Control API path and refuses a bad slug', () => {
    expect(decommissionPreviewPath('acme')).toBe('/api/tenants/acme/decommission-preview');
    expect(
      decommissionPreviewPath('acme', {
        destinationHub: 'otherhub',
        backupScope: 'data',
        retentionDays: '30',
      }),
    ).toBe(
      '/api/tenants/acme/decommission-preview?destinationHub=otherhub&backupScope=data&retentionDays=30',
    );
    expect(decommissionPreviewPath('NOPE')).toBeNull();
  });

  it('reads the preview through the hub client and never posts', async () => {
    const calls: { method: string; path: string }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      calls.push({ method: init?.method ?? 'GET', path: u.pathname + u.search });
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
    }) as unknown as typeof fetch;

    const result = await loadDecommissionPreview('acme', {
      baseUrl: 'https://control.example.test',
      token: 'a'.repeat(24),
      humanToken: 'b'.repeat(24),
      fetchImpl,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.dryRun).toBe(true);
      expect(result.data.writes).toEqual([]);
      expect(result.data.execution.available).toBe(false);
    }
    expect(calls).toEqual([{ method: 'GET', path: '/api/tenants/acme/decommission-preview' }]);
  });
});
