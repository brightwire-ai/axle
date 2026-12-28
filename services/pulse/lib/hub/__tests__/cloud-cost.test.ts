import { describe, expect, it } from 'vitest';
import {
  buildCloudCostView,
  type CloudCostReport,
  loadCloudCost,
  parseCloudCostWindow,
} from '../cloud-cost';
import { cloudCostCsv, parseCloudCostTable } from '../csv';
import { AZURE_REPORT, GCP_REPORT } from './cloud-cost-fixtures';
import { json } from './fixtures';

describe('cloud-cost read model and view builder', () => {
  it('parseCloudCostWindow defaults to 30d and accepts 7d, 30d, 90d, mtd', () => {
    expect(parseCloudCostWindow(undefined)).toBe('30d');
    expect(parseCloudCostWindow('7d')).toBe('7d');
    expect(parseCloudCostWindow('90d')).toBe('90d');
    expect(parseCloudCostWindow('mtd')).toBe('mtd');
    expect(parseCloudCostWindow('24h')).toBe('30d');
    expect(parseCloudCostWindow(['90d', '7d'])).toBe('90d');
  });

  it('loadCloudCost reads GET /api/fleet/cloud-cost and rejects malformed payloads', async () => {
    const calls: string[] = [];
    const ok = await loadCloudCost('90d', {
      baseUrl: 'http://control.internal',
      token: 'tok',
      fetchImpl: (async (url: string) => {
        calls.push(new URL(url).pathname + new URL(url).search);
        return json(GCP_REPORT);
      }) as unknown as typeof fetch,
    });
    expect(calls).toEqual(['/api/fleet/cloud-cost?since=90d']);
    expect(ok.report.ok).toBe(true);

    const bad = await loadCloudCost('30d', {
      baseUrl: 'http://control.internal',
      token: 'tok',
      fetchImpl: (async () => json({ schema: 'wrong' })) as unknown as typeof fetch,
    });
    expect(bad.report.ok).toBe(false);
    if (!bad.report.ok) expect(bad.report.notice).toContain('malformed');
  });

  it('buildCloudCostView shapes GCP and Azure reports into charts, spike markers, and open day', () => {
    const gcp = buildCloudCostView(GCP_REPORT, '30d');
    expect(gcp.providerLabel).toBe('Google Cloud (GCP)');
    expect(gcp.openDay).toBe('2026-11-01');
    expect(gcp.dailyTotals.find((d) => d.day === '2026-10-30')?.spike).toBe(true);
    expect(gcp.dailyTotals.find((d) => d.day === '2026-11-01')?.complete).toBe(false);
    expect(gcp.byService[0].name).toBe('Kubernetes Engine');
    expect(gcp.byNamespace[0].name).toBe('spoke-acme');
    expect(gcp.dailyByService.days).toEqual(['2026-10-29', '2026-10-30', '2026-11-01']);

    const az = buildCloudCostView(AZURE_REPORT, '30d');
    expect(az.providerLabel).toBe('Microsoft Azure');
    expect(az.namespaceTitle).toContain('tenant');
    expect(az.byService[0].name).toBe('Azure Kubernetes Service');
    expect(az.notVerified).toHaveLength(1);
  });

  it('cloudCostCsv exports all 5 tables safely with formula-injection protection', () => {
    expect(parseCloudCostTable(null)).toBe('services');
    expect(parseCloudCostTable('invalid')).toBeNull();
    const daily = cloudCostCsv(GCP_REPORT, '30d', 'daily');
    expect(daily).toContain('provider,window,day,cost_usd,complete,spike,spike_ratio,top_service');
    expect(daily).toContain('gcp,30d,2026-10-30,107,true,true,2.89,Kubernetes Engine');

    const svcs = cloudCostCsv(AZURE_REPORT, '7d', 'services');
    expect(svcs).toContain('azure,7d,Azure Kubernetes Service,40,');

    const ns = cloudCostCsv(GCP_REPORT, '30d', 'namespaces');
    expect(ns).toContain('spoke-acme');

    const skus = cloudCostCsv(GCP_REPORT, '30d', 'skus');
    expect(skus).toContain('Autopilot CPU');

    const formulaReport: CloudCostReport = {
      ...GCP_REPORT,
      other_lines: [
        {
          service: '=CMD()',
          spend_30d_usd: 1,
          prev_30d_usd: 1,
          trend_pct: 0,
          note: '+SUM(A1)',
        },
      ],
    };
    const other = cloudCostCsv(formulaReport, '30d', 'other');
    expect(other).toContain("'=CMD()");
    expect(other).toContain("'+SUM(A1)");
  });

  it('builds allocation and spreadOverheadAllocation views when allocation is present', () => {
    const view = buildCloudCostView({
      ...GCP_REPORT,
      allocation: [
        { owner: 'hub', kind: 'direct', cost_usd: 100, share_pct: 50 },
        { owner: 'alpha', kind: 'usage-share', cost_usd: 50, share_pct: 25 },
        { owner: 'platform overhead', kind: 'overhead', cost_usd: 50, share_pct: 25 },
      ],
    });
    expect(view.hasAllocation).toBe(true);
    expect(view.allocation).toHaveLength(3);
    expect(view.byAllocationChart[0].name).toBe('hub');
    expect(view.allocationSpread.every((r) => r.kind !== 'overhead')).toBe(true);
  });
});
