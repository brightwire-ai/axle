import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AZURE_REPORT, GCP_REPORT } from '@/lib/hub/__tests__/cloud-cost-fixtures';
import { CloudCostView } from '../cloud-cost-view';

describe('CloudCostView', () => {
  it('renders GCP cloud spend KPIs, spike alerts, charts, tables, and CSV export links', () => {
    const html = renderToStaticMarkup(
      <CloudCostView model={{ window: '30d', report: { ok: true, data: GCP_REPORT } }} />,
    );
    expect(html).toContain('Google Cloud (GCP)');
    expect(html).toContain('Data complete through');
    expect(html).toContain('2026-10-31');
    expect(html).toContain('Cloud cost anomalies');
    expect(html).toContain('2026-10-30');
    expect(html).toContain('Daily GCP spend trend');
    expect(html).toContain('Daily spend by service');
    expect(html).toContain('Spend by cloud service');
    expect(html).toContain('Spend by namespace');
    expect(html).toContain('Kubernetes Engine');
    expect(html).toContain('Autopilot CPU');
    expect(html).toContain('Secret Manager');
    expect(html).toContain('/api/hub/export/cloud-cost?window=30d&amp;table=daily');
    expect(html).toContain('/api/hub/export/cloud-cost?window=30d&amp;table=services');
    expect(html).toContain('/api/hub/export/cloud-cost?window=30d&amp;table=namespaces');
    expect(html).toContain('/api/hub/export/cloud-cost?window=30d&amp;table=skus');
    expect(html).toContain('/api/hub/export/cloud-cost?window=30d&amp;table=other');
    expect(html).toContain('href="/model-usage/budgets"');
  });

  it('renders Azure cloud spend with Azure labels and not-verified notes', () => {
    const html = renderToStaticMarkup(
      <CloudCostView model={{ window: 'mtd', report: { ok: true, data: AZURE_REPORT } }} />,
    );
    expect(html).toContain('Microsoft Azure');
    expect(html).toContain('Projected month end');
    expect(html).toContain('Spend by tenant / owner');
    expect(html).toContain('Azure Kubernetes Service');
    expect(html).toContain('Key Vault');
    expect(html).toContain('Not verified');
  });

  it('renders unavailable notices gracefully when billing export is not configured', () => {
    const html = renderToStaticMarkup(
      <CloudCostView
        model={{
          window: '30d',
          report: {
            ok: true,
            data: {
              ...AZURE_REPORT,
              summary: null,
              spend: null,
              other_lines: null,
              alerts: null,
              unavailable: {
                billingExport: 'Azure cost is not configured (AZURE_SUBSCRIPTION_ID)',
              },
            },
          },
        }}
      />,
    );
    expect(html).toContain('Microsoft Azure');
    expect(html).toContain('Azure cost is not configured');
  });

  it('renders an error notice when the Control API read fails', () => {
    const html = renderToStaticMarkup(
      <CloudCostView
        model={{
          window: '7d',
          report: { ok: false, status: 503, notice: 'Control API unreachable' },
        }}
      />,
    );
    expect(html).toContain('Control API unreachable');
    expect(html).toContain('href="/spend?window=7d" aria-current="page"');
  });

  it('shows allocated namespace view by default with Raw labels, Spread overhead, and kind badges', () => {
    const html = renderToStaticMarkup(
      <CloudCostView
        model={{
          window: '30d',
          report: {
            ok: true,
            data: {
              ...GCP_REPORT,
              allocation: [
                { owner: 'hub', kind: 'direct', cost_usd: 120, share_pct: 60 },
                { owner: 'alpha', kind: 'usage-share', cost_usd: 50, share_pct: 25 },
                { owner: 'platform overhead', kind: 'overhead', cost_usd: 30, share_pct: 15 },
              ],
            },
          },
        }}
      />,
    );
    expect(html).toContain('Allocated');
    expect(html).toContain('Raw labels');
    expect(html).toContain('Spread overhead');
    expect(html).toContain('direct');
    expect(html).toContain('usage-share');
    expect(html).toContain('overhead');
    expect(html).toContain('platform overhead');
  });
});
