import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AttributionView } from '@/components/hub/attribution-view';
import {
  BudgetGuardrailsPanel,
  extractGuardrailInventory,
} from '@/components/hub/budget-guardrails-panel';
import { ModelUsageTabs } from '@/components/hub/model-usage-chrome';
import { ModelUsageOverview } from '@/components/hub/model-usage-overview';
import {
  buildAttributionDataset,
  buildOverviewSummary,
  buildProviderRollup,
  costPerMillionTokens,
  detectBurnAnomalies,
  formatCostPerMillion,
  formatExactInt,
  formatTokens,
  resolveModelProvider,
} from '@/lib/hub/model-usage-analytics';
import type { FleetSpend, LlmCatalog } from '@/lib/hub/spend';
import { FLEET_SPEND } from './fixtures';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

const CATALOG: LlmCatalog = {
  count: 3,
  allowlistTier: 'default',
  models: [
    {
      name: 'kimi-k3',
      provider: 'fireworks_ai',
      upstream: 'fireworks_ai/accounts/fireworks/models/kimi-k3',
      inAllowlist: true,
      costs: { inputPerToken: 0.0000006, outputPerToken: 0.0000025 },
      limits: { maxInputTokens: 128000, maxOutputTokens: 8192 },
      tenantVisible: true,
    },
    {
      name: 'claude-opus',
      provider: 'anthropic',
      upstream: 'anthropic/claude-opus-4-1',
      inAllowlist: true,
      costs: null,
      limits: null,
      tenantVisible: true,
    },
  ],
};

const RICH_SPEND: FleetSpend = {
  ...(FLEET_SPEND as FleetSpend),
  tenants: [
    {
      ...(FLEET_SPEND.tenants[0] as FleetSpend['tenants'][number]),
      promptTokens: 700_000,
      completionTokens: 300_000,
      byModel: {
        'kimi-k3': {
          spendUsd: 30,
          requests: 600,
          tokens: 750_000,
          promptTokens: 500_000,
          completionTokens: 250_000,
        },
        'claude-opus': {
          spendUsd: 11.5,
          requests: 300,
          tokens: 250_000,
          promptTokens: 200_000,
          completionTokens: 50_000,
        },
      },
      byJob: {
        'hub.fleet-health': { spendUsd: 6.25, requests: 45, tokens: 120_000 },
      },
      byUser: {
        'kc:user-1': { spendUsd: 12.0, requests: 110, tokens: 210_000 },
      },
      budget: {
        ...(FLEET_SPEND.tenants[0].budget as NonNullable<FleetSpend['tenants'][number]['budget']>),
        policy: {
          hardStop: true,
          onExhaustion: 'block',
          principals: {
            agentDefaultUsd: 60,
            agents: { santiago: 120 },
            perCronDailyUsd: 10,
            jobs: { 'hub.fleet-health': 15 },
            humanDefaultUsd: 40,
            humans: { 'kc:user-1': 50 },
          },
        },
      },
    },
    FLEET_SPEND.tenants[1] as FleetSpend['tenants'][number],
  ],
};

describe('model-usage analytics', () => {
  it('formats tokens, integers, and cost per 1M tokens cleanly', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(842)).toBe('842');
    expect(formatTokens(14_250)).toBe('14.3K');
    expect(formatTokens(2_380_000)).toBe('2.38M');
    expect(formatTokens(1_250_000_000)).toBe('1.25B');
    expect(formatExactInt(1_234_567)).toBe('1,234,567');
    expect(costPerMillionTokens(10, 2_000_000)).toBeCloseTo(5);
    expect(formatCostPerMillion(10, 2_000_000)).toBe('$5.00 / 1M');
    expect(formatCostPerMillion(10, 0)).toBe('—');
  });

  it('resolves enterprise providers from catalog first and heuristics as fallback', () => {
    expect(resolveModelProvider('kimi-k3', CATALOG).label).toBe('Fireworks AI');
    expect(resolveModelProvider('claude-opus', CATALOG).label).toBe('Anthropic');
    expect(resolveModelProvider('vertex_ai/gemini-2.5-pro').label).toBe('Google Vertex AI');
    expect(resolveModelProvider('azure/gpt-4o').label).toBe('Azure AI / Foundry');
    expect(resolveModelProvider('gpt-4.1').label).toBe('OpenAI');
    expect(resolveModelProvider('xai/grok-4').label).toBe('xAI');
    expect(resolveModelProvider('litellm/default').label).toBe('Proxy Default Route');
  });

  it('rolls up spend, tokens, and unit cost across providers', () => {
    const rollup = buildProviderRollup(RICH_SPEND, CATALOG);
    expect(rollup.map((p) => p.label)).toEqual(['Fireworks AI', 'Anthropic']);
    expect(rollup[0]).toMatchObject({
      spendUsd: 30,
      tokens: 750_000,
      requests: 600,
      tenantCount: 1,
    });
    expect(rollup[1]).toMatchObject({
      spendUsd: 11.5,
      tokens: 250_000,
      requests: 300,
    });
  });

  it('detects burn-rate anomalies (>= 2.5x median and >= $5 delta) while ignoring noise', () => {
    const days = [
      '2026-10-01',
      '2026-10-02',
      '2026-10-03',
      '2026-10-04',
      '2026-10-05',
      '2026-10-06',
    ];
    const rows = [
      // tenant-a: steady $4/day then $22 on latest complete day (2026-10-05) -> 5.5x spike
      { tenant: 'tenant-a', day: '2026-10-01', spendUsd: 4 },
      { tenant: 'tenant-a', day: '2026-10-02', spendUsd: 4 },
      { tenant: 'tenant-a', day: '2026-10-03', spendUsd: 4 },
      { tenant: 'tenant-a', day: '2026-10-04', spendUsd: 4 },
      { tenant: 'tenant-a', day: '2026-10-05', spendUsd: 22 },
      // tenant-b: tiny $0.50 -> $2.00 -> below $5 floor, must not alert
      { tenant: 'tenant-b', day: '2026-10-01', spendUsd: 0.5 },
      { tenant: 'tenant-b', day: '2026-10-05', spendUsd: 2.0 },
    ];
    const anomalies = detectBurnAnomalies(rows, days);
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]).toMatchObject({
      tenant: 'tenant-a',
      day: '2026-10-05',
      spendUsd: 22,
      medianUsd: 4,
    });
    expect(anomalies[0].multiplier).toBeCloseTo(5.5);
  });

  it('builds attribution dataset across all 7 dimensions including jobs and providers', () => {
    const ds = buildAttributionDataset(RICH_SPEND, CATALOG);
    expect(ds.byDimension.providers).toHaveLength(2);
    expect(ds.byDimension.jobs).toHaveLength(1);
    expect(ds.byDimension.jobs[0].label).toBe('hub.fleet-health');
    expect(ds.byDimension.users[0].label).toBe('kc:user-1');
    expect(ds.totalTokens).toBe(1_001_000);
  });

  it('builds executive overview summary with prioritized alerts', () => {
    const summary = buildOverviewSummary({
      spend: RICH_SPEND,
      catalog: CATALOG,
      budgetPlan: {
        dryRun: true,
        syncMode: 'manual',
        teams: [],
        keys: [],
        skipped: [],
        checked: 4,
        changed: 2,
        failed: 0,
        at: '2026-10-06T12:00:00Z',
      },
      quotaWarnings: ['SuperGrok (xAI) is at 5h 90% of its current quota.'],
      hubSlug: 'hub',
    });
    expect(summary.spokesAtCap).toBe(1);
    expect(summary.spokesSoftAlert).toBe(1);
    expect(summary.driftCount).toBe(2);
    expect(summary.alerts.some((a) => a.severity === 'critical')).toBe(true);
    expect(summary.alerts.some((a) => a.id === 'budget-drift')).toBe(true);
  });
});

describe('Model Usage 4-tab UI rendering', () => {
  it('renders all 4 navigation tabs with aria-current on the active tab', () => {
    const html = renderToStaticMarkup(<ModelUsageTabs current="attribution" window="7d" />);
    expect(html).toContain('href="/model-usage?window=7d"');
    expect(html).toContain('href="/model-usage/attribution?window=7d" aria-current="page"');
    expect(html).toContain('href="/model-usage/budgets?window=7d"');
    expect(html).toContain('href="/model-usage/trends"');
  });

  it('renders ModelUsageOverview with KPIs, multi-provider matrix, and alerts', () => {
    const summary = buildOverviewSummary({
      spend: RICH_SPEND,
      catalog: CATALOG,
      hubSlug: 'hub',
    });
    const html = renderToStaticMarkup(
      <ModelUsageOverview
        window="7d"
        summary={summary}
        subscriptions={[]}
        subscriptionStale={false}
        spendNotice={null}
        subNotice={null}
        truncated={false}
        unavailableNotice={null}
        isAdmin={true}
      />,
    );
    expect(html).toContain('Multi-provider visibility');
    expect(html).toContain('Fireworks AI');
    expect(html).toContain('Anthropic');
    expect(html).toContain('1M');
    expect(html).toContain('Active governance alerts');
    expect(html).toContain('Configure budgets &amp; guardrails');
  });

  it('renders AttributionView with dimension tabs and filter controls', () => {
    const ds = buildAttributionDataset(RICH_SPEND, CATALOG);
    const html = renderToStaticMarkup(<AttributionView window="7d" dataset={ds} isAdmin={true} />);
    expect(html).toContain('Scheduled Jobs');
    expect(html).toContain('Human End-Users');
    expect(html).toContain('Fireworks AI');
  });

  it('extracts fine-grained guardrail inventory and gates controls by admin role', () => {
    const inv = extractGuardrailInventory(RICH_SPEND, 'hub');
    expect(inv.items.some((i) => i.targetKind === 'agent' && i.principalId === 'santiago')).toBe(
      true,
    );
    expect(
      inv.items.some((i) => i.targetKind === 'job' && i.principalId === 'hub.fleet-health'),
    ).toBe(true);
    expect(inv.items.some((i) => i.targetKind === 'user' && i.principalId === 'kc:user-1')).toBe(
      true,
    );

    const adminHtml = renderToStaticMarkup(
      <BudgetGuardrailsPanel
        spend={RICH_SPEND}
        hubSlug="hub"
        isAdmin={true}
        budgetPlan={null}
        planNotice={null}
      />,
    );
    expect(adminHtml).toContain('Apply guardrail');
    expect(adminHtml).toContain('Enforce immediately on model gateway');
    expect(adminHtml).toContain('Open audited GitOps PR in fleet repo');
    expect(adminHtml).toContain('Scheduled Job');
    expect(adminHtml).toContain('Human End-User');

    const viewerHtml = renderToStaticMarkup(
      <BudgetGuardrailsPanel
        spend={RICH_SPEND}
        hubSlug="hub"
        isAdmin={false}
        budgetPlan={null}
        planNotice={null}
      />,
    );
    expect(viewerHtml).toContain('Read-only viewer');
    expect(viewerHtml).not.toContain('Apply guardrail');
  });
});
