import type { BudgetReconcileResult } from './budgets-control';
import {
  type FleetSpend,
  type FleetSpendDay,
  type LlmCatalog,
  type SpendBucket,
  type SpendState,
  spendState,
} from './spend';

/**
 * Pure client-safe enterprise AI governance analytics for HubPulse Model Usage:
 * - Currency, token, and unit-economics formatters (zero server/token imports)
 * - Multi-provider resolution (LiteLLM catalog first, canonical provider heuristics fallback)
 * - Burn-rate anomaly detection (> 2.5x trailing 7-day median with $5 minimum delta)
 * - Attribution dimension tables (spokes, providers, models, agents, jobs, human end-users, keys)
 * - Executive overview rollup across metered APIs + seat subscriptions + budget guardrails
 */

export const BUDGET_TARGET_KINDS = ['spoke', 'hub', 'agent', 'job', 'user'] as const;
export const BUDGET_DURATIONS = ['1d', '7d', '30d'] as const;
export const EXHAUSTION_MODES = ['block', 'warn-only', 'throttle'] as const;

export const ANOMALY_MULTIPLIER = 2.5;
export const ANOMALY_MIN_DELTA_USD = 5;

/** Format a USD figure consistently for client and server components without importing token modules. */
export function formatUsd(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `$${n.toFixed(2)}`;
}

/** Format token count compactly (e.g. 842, 14.2K, 2.38M, 1.14B). */
export function formatTokens(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return '—';
  if (n === 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2).replace(/\.?0+$/, '')}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}

/** Format an exact integer with comma separators (locale-independent). */
export function formatExactInt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Blended cost per 1M tokens in USD, or null when tokens are zero/absent. */
export function costPerMillionTokens(
  spendUsd: number | null | undefined,
  tokens: number | null | undefined,
): number | null {
  if (spendUsd == null || tokens == null || !Number.isFinite(spendUsd) || !Number.isFinite(tokens))
    return null;
  if (tokens <= 0 || spendUsd < 0) return null;
  return (spendUsd / tokens) * 1_000_000;
}

export function formatCostPerMillion(
  spendUsd: number | null | undefined,
  tokens: number | null | undefined,
): string {
  const c = costPerMillionTokens(spendUsd, tokens);
  if (c == null) return '—';
  return `${formatUsd(c)} / 1M`;
}

export interface ProviderIdentity {
  id: string;
  label: string;
}

const PROVIDER_META: Record<string, ProviderIdentity> = {
  openai: { id: 'openai', label: 'OpenAI' },
  anthropic: { id: 'anthropic', label: 'Anthropic' },
  google: { id: 'google', label: 'Google Vertex AI' },
  azure: { id: 'azure', label: 'Azure AI / Foundry' },
  xai: { id: 'xai', label: 'xAI' },
  fireworks: { id: 'fireworks', label: 'Fireworks AI' },
  bedrock: { id: 'bedrock', label: 'AWS Bedrock' },
  mistral: { id: 'mistral', label: 'Mistral' },
  cohere: { id: 'cohere', label: 'Cohere' },
  proxy_default: { id: 'proxy_default', label: 'Proxy Default Route' },
  other: { id: 'other', label: 'Other Providers' },
};

export function canonicalProvider(raw: string | null | undefined): ProviderIdentity {
  const s = (raw ?? '').trim().toLowerCase();
  if (!s) return PROVIDER_META.other;
  if (s === 'default' || s === 'litellm/default') return PROVIDER_META.proxy_default;
  if (s.includes('anthropic') || s.includes('claude')) return PROVIDER_META.anthropic;
  if (
    s.includes('vertex') ||
    s.includes('google') ||
    s.includes('gemini') ||
    s.includes('text-embedding-00')
  )
    return PROVIDER_META.google;
  if (s.includes('azure') || s.includes('foundry')) return PROVIDER_META.azure;
  if (s.includes('xai') || s.includes('grok')) return PROVIDER_META.xai;
  if (
    s.includes('fireworks') ||
    s.includes('kimi') ||
    s.includes('deepseek') ||
    s.includes('qwen') ||
    s.includes('llama')
  )
    return PROVIDER_META.fireworks;
  if (s.includes('bedrock')) return PROVIDER_META.bedrock;
  if (s.includes('mistral') || s.includes('mixtral')) return PROVIDER_META.mistral;
  if (s.includes('cohere') || s.includes('command-r')) return PROVIDER_META.cohere;
  if (
    s.includes('openai') ||
    /^gpt[-.]/.test(s) ||
    /^o[134]([-.]|$)/.test(s) ||
    s.includes('text-embedding-3')
  )
    return PROVIDER_META.openai;
  return {
    id: s.replace(/[^a-z0-9_-]+/g, '_') || 'other',
    label: s
      .split(/[_\s/-]+/)
      .filter(Boolean)
      .map((p) => p[0].toUpperCase() + p.slice(1))
      .join(' '),
  };
}

/** Resolve a LiteLLM model alias or upstream string to its enterprise provider using the live catalog when available. */
export function resolveModelProvider(
  modelName: string,
  catalog?: LlmCatalog | null,
): ProviderIdentity {
  const clean = modelName.trim();
  const bare = clean.replace(/^litellm\//i, '');
  if (catalog?.models?.length) {
    const entry = catalog.models.find(
      (m) => m.name === clean || m.name === bare || m.upstream === clean,
    );
    if (entry) {
      if (entry.provider && entry.provider !== 'unknown') return canonicalProvider(entry.provider);
      if (entry.upstream) return canonicalProvider(entry.upstream);
    }
  }
  const slash = bare.indexOf('/');
  if (slash > 0) return canonicalProvider(bare.slice(0, slash));
  return canonicalProvider(bare);
}

export interface ProviderUsageRow {
  id: string;
  label: string;
  spendUsd: number;
  sharePct: number;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
  requests: number;
  costPer1M: number | null;
  tenantCount: number;
  models: { name: string; spendUsd: number; tokens: number; requests: number }[];
}

export function buildProviderRollup(
  spend: FleetSpend | null | undefined,
  catalog?: LlmCatalog | null,
): ProviderUsageRow[] {
  if (!spend?.tenants?.length) return [];
  const map = new Map<
    string,
    {
      id: string;
      label: string;
      spendUsd: number;
      tokens: number;
      promptTokens: number;
      completionTokens: number;
      requests: number;
      tenants: Set<string>;
      models: Map<string, { name: string; spendUsd: number; tokens: number; requests: number }>;
    }
  >();

  // Build token lookup from groups when older Control APIs omit tokens on tenant.byModel.
  const groupTokens = new Map<string, { tokens: number; prompt: number; completion: number }>();
  for (const g of spend.groups ?? []) {
    const k = `${g.tenant}|${g.model}`;
    const prev = groupTokens.get(k) ?? { tokens: 0, prompt: 0, completion: 0 };
    prev.tokens += g.tokens ?? 0;
    prev.prompt += g.promptTokens ?? 0;
    prev.completion += g.completionTokens ?? 0;
    groupTokens.set(k, prev);
  }

  for (const t of spend.tenants) {
    for (const [modelName, bucket] of Object.entries(t.byModel ?? {})) {
      const prov = resolveModelProvider(modelName, catalog);
      const gt = groupTokens.get(`${t.slug}|${modelName}`);
      const tokens = bucket.tokens ?? gt?.tokens ?? 0;
      const prompt = bucket.promptTokens ?? gt?.prompt ?? 0;
      const completion = bucket.completionTokens ?? gt?.completion ?? 0;
      const requests = bucket.requests ?? 0;
      const row = map.get(prov.id) ?? {
        id: prov.id,
        label: prov.label,
        spendUsd: 0,
        tokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        requests: 0,
        tenants: new Set<string>(),
        models: new Map(),
      };
      row.spendUsd += bucket.spendUsd;
      row.tokens += tokens;
      row.promptTokens += prompt;
      row.completionTokens += completion;
      row.requests += requests;
      if (bucket.spendUsd > 0 || requests > 0) row.tenants.add(t.slug);
      const m = row.models.get(modelName) ?? {
        name: modelName,
        spendUsd: 0,
        tokens: 0,
        requests: 0,
      };
      m.spendUsd += bucket.spendUsd;
      m.tokens += tokens;
      m.requests += requests;
      row.models.set(modelName, m);
      map.set(prov.id, row);
    }
  }

  const totalSpend = [...map.values()].reduce((s, r) => s + r.spendUsd, 0);
  return [...map.values()]
    .map((r) => ({
      id: r.id,
      label: r.label,
      spendUsd: r.spendUsd,
      sharePct: totalSpend > 0 ? (r.spendUsd / totalSpend) * 100 : 0,
      tokens: r.tokens,
      promptTokens: r.promptTokens,
      completionTokens: r.completionTokens,
      requests: r.requests,
      costPer1M: costPerMillionTokens(r.spendUsd, r.tokens),
      tenantCount: r.tenants.size,
      models: [...r.models.values()].sort((a, b) => b.spendUsd - a.spendUsd),
    }))
    .sort((a, b) => b.spendUsd - a.spendUsd || a.label.localeCompare(b.label));
}

export interface BurnAnomaly {
  tenant: string;
  day: string;
  spendUsd: number;
  medianUsd: number;
  multiplier: number;
  deltaUsd: number;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Detect burn-rate spikes per tenant: compares the latest complete UTC day against the trailing 7 complete days'
 * median. Flags when spend >= 2.5x median (or > $15 when median is 0) AND delta >= $5 to avoid low-dollar noise.
 */
export function detectBurnAnomalies(
  rows: readonly Pick<FleetSpendDay, 'tenant' | 'day' | 'spendUsd'>[] | null | undefined,
  allDays?: readonly string[],
): BurnAnomaly[] {
  if (!rows?.length) return [];
  const days = allDays?.length ? [...allDays].sort() : [...new Set(rows.map((r) => r.day))].sort();
  // Need at least 3 days (today open + latest complete day + >=1 baseline day).
  if (days.length < 3) return [];
  const complete = days.slice(0, -1);
  const latestDay = complete[complete.length - 1];
  const baselineDays = complete.slice(Math.max(0, complete.length - 8), -1);
  if (!baselineDays.length) return [];

  const byTenant = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const m = byTenant.get(r.tenant) ?? new Map<string, number>();
    m.set(r.day, (m.get(r.day) ?? 0) + r.spendUsd);
    byTenant.set(r.tenant, m);
  }

  const out: BurnAnomaly[] = [];
  for (const [tenant, daily] of byTenant) {
    const latest = daily.get(latestDay) ?? 0;
    if (latest < ANOMALY_MIN_DELTA_USD) continue;
    const baseValues = baselineDays.map((d) => daily.get(d) ?? 0);
    const med = median(baseValues);
    const delta = latest - med;
    if (delta < ANOMALY_MIN_DELTA_USD) continue;
    if (med > 0 && latest >= med * ANOMALY_MULTIPLIER) {
      out.push({
        tenant,
        day: latestDay,
        spendUsd: latest,
        medianUsd: med,
        multiplier: latest / med,
        deltaUsd: delta,
      });
    } else if (med === 0 && latest >= ANOMALY_MIN_DELTA_USD * 3) {
      out.push({
        tenant,
        day: latestDay,
        spendUsd: latest,
        medianUsd: 0,
        multiplier: Infinity,
        deltaUsd: delta,
      });
    }
  }
  return out.sort((a, b) => b.deltaUsd - a.deltaUsd);
}

export type AttributionDimension =
  | 'tenants'
  | 'providers'
  | 'models'
  | 'personas'
  | 'jobs'
  | 'users'
  | 'keys';

export interface AttributionRow {
  id: string;
  tenant: string;
  label: string;
  secondary?: string;
  provider?: string;
  spendUsd: number;
  sharePct: number;
  tokens: number;
  promptTokens: number;
  completionTokens: number;
  requests: number;
  costPer1M: number | null;
}

function flattenBuckets(
  spend: FleetSpend,
  pick: (t: FleetSpend['tenants'][number]) => Record<string, SpendBucket> | undefined,
  totalSpend: number,
  extra?: (slug: string, name: string) => { label?: string; secondary?: string; provider?: string },
): AttributionRow[] {
  return spend.tenants
    .flatMap((t) =>
      Object.entries(pick(t) ?? {}).map(([name, b]) => {
        const meta = extra ? extra(t.slug, name) : {};
        const tokens = b.tokens ?? 0;
        return {
          id: `${t.slug}/${name}`,
          tenant: t.slug,
          label: meta.label ?? name,
          secondary: meta.secondary,
          provider: meta.provider,
          spendUsd: b.spendUsd,
          sharePct: totalSpend > 0 ? (b.spendUsd / totalSpend) * 100 : 0,
          tokens,
          promptTokens: b.promptTokens ?? 0,
          completionTokens: b.completionTokens ?? 0,
          requests: b.requests ?? 0,
          costPer1M: costPerMillionTokens(b.spendUsd, tokens),
        };
      }),
    )
    .sort((a, b) => b.spendUsd - a.spendUsd || a.label.localeCompare(b.label));
}

export interface AttributionDataset {
  totalSpendUsd: number;
  totalTokens: number;
  totalRequests: number;
  attributedSpendPct: number | null;
  tenants: string[];
  providers: string[];
  byDimension: Record<AttributionDimension, AttributionRow[]>;
}

export function buildAttributionDataset(
  spend: FleetSpend | null | undefined,
  catalog?: LlmCatalog | null,
): AttributionDataset {
  if (!spend?.tenants?.length) {
    return {
      totalSpendUsd: 0,
      totalTokens: 0,
      totalRequests: 0,
      attributedSpendPct: null,
      tenants: [],
      providers: [],
      byDimension: {
        tenants: [],
        providers: [],
        models: [],
        personas: [],
        jobs: [],
        users: [],
        keys: [],
      },
    };
  }
  const totalSpendUsd = spend.tenants.reduce((s, t) => s + (t.spendUsd || 0), 0);
  const totalTokens = spend.tenants.reduce((s, t) => s + (t.tokens || 0), 0);
  const totalRequests = spend.tenants.reduce((s, t) => s + (t.requests || 0), 0);

  let attributedSpend = 0;
  for (const t of spend.tenants) {
    for (const [name, b] of Object.entries(t.byPersona ?? {})) {
      if (name !== 'unattributed') attributedSpend += b.spendUsd;
    }
  }
  const attributedSpendPct = totalSpendUsd > 0 ? (attributedSpend / totalSpendUsd) * 100 : null;

  const providerRollup = buildProviderRollup(spend, catalog);
  const tenantRows: AttributionRow[] = spend.tenants
    .map((t) => ({
      id: t.slug,
      tenant: t.slug,
      label: t.slug,
      secondary: t.budget?.monthlyUsd != null ? `Cap ${formatUsd(t.budget.monthlyUsd)}` : 'No cap',
      spendUsd: t.spendUsd,
      sharePct: totalSpendUsd > 0 ? (t.spendUsd / totalSpendUsd) * 100 : 0,
      tokens: t.tokens ?? 0,
      promptTokens: t.promptTokens ?? 0,
      completionTokens: t.completionTokens ?? 0,
      requests: t.requests ?? 0,
      costPer1M: costPerMillionTokens(t.spendUsd, t.tokens ?? 0),
    }))
    .sort((a, b) => b.spendUsd - a.spendUsd);

  const providerRows: AttributionRow[] = providerRollup.map((p) => ({
    id: p.id,
    tenant: 'all',
    label: p.label,
    secondary: `${p.models.length} model${p.models.length === 1 ? '' : 's'} · ${p.tenantCount} workspace${p.tenantCount === 1 ? '' : 's'}`,
    provider: p.label,
    spendUsd: p.spendUsd,
    sharePct: p.sharePct,
    tokens: p.tokens,
    promptTokens: p.promptTokens,
    completionTokens: p.completionTokens,
    requests: p.requests,
    costPer1M: p.costPer1M,
  }));

  const modelRows = flattenBuckets(
    spend,
    (t) => t.byModel,
    totalSpendUsd,
    (_slug, name) => {
      const prov = resolveModelProvider(name, catalog);
      return { provider: prov.label, secondary: prov.label };
    },
  );

  const personaRows = flattenBuckets(
    spend,
    (t) => t.byPersona,
    totalSpendUsd,
    (_slug, name) => ({
      label: name === 'unattributed' ? 'Unattributed (no agent tag)' : name,
    }),
  );
  const jobRows = flattenBuckets(spend, (t) => t.byJob, totalSpendUsd);
  const userRows = flattenBuckets(spend, (t) => t.byUser, totalSpendUsd);
  const keyRows = flattenBuckets(spend, (t) => t.byKey, totalSpendUsd);

  return {
    totalSpendUsd,
    totalTokens,
    totalRequests,
    attributedSpendPct,
    tenants: spend.tenants.map((t) => t.slug).sort(),
    providers: providerRollup.map((p) => p.label),
    byDimension: {
      tenants: tenantRows,
      providers: providerRows,
      models: modelRows,
      personas: personaRows,
      jobs: jobRows,
      users: userRows,
      keys: keyRows,
    },
  };
}

export interface GovernanceAlert {
  id: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  detail: string;
  href: string;
  actionLabel: string;
}

export interface OverviewSummary {
  windowSpendUsd: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalRequests: number;
  costPer1M: number | null;
  totalMonthlyBudgetUsd: number;
  totalPeriodSpendUsd: number;
  overallUtilizationPct: number | null;
  spokesTotal: number;
  spokesAtCap: number;
  spokesSoftAlert: number;
  spokesWithin: number;
  spokesNoBudget: number;
  driftCount: number;
  providers: ProviderUsageRow[];
  anomalies: BurnAnomaly[];
  alerts: GovernanceAlert[];
  spokeHealth: {
    slug: string;
    isHub: boolean;
    windowSpendUsd: number;
    tokens: number;
    periodSpendUsd: number | null;
    capUsd: number | null;
    pctOfCap: number | null;
    alertPercent: number;
    state: SpendState;
    onExhaustion: string;
    resetAt: string | null;
  }[];
}

export function buildOverviewSummary(args: {
  spend: FleetSpend | null;
  series?: FleetSpendDay[] | null;
  catalog?: LlmCatalog | null;
  budgetPlan?: BudgetReconcileResult | null;
  quotaWarnings?: readonly string[];
  hubSlug?: string;
}): OverviewSummary {
  const { spend, series, catalog, budgetPlan, quotaWarnings = [], hubSlug = 'hub' } = args;
  const tenants = spend?.tenants ?? [];
  let windowSpendUsd = 0;
  let totalTokens = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalRequests = 0;
  let totalMonthlyBudgetUsd = 0;
  let totalPeriodSpendUsd = 0;
  let spokesAtCap = 0;
  let spokesSoftAlert = 0;
  let spokesWithin = 0;
  let spokesNoBudget = 0;

  const spokeHealth: OverviewSummary['spokeHealth'] = [];
  const alerts: GovernanceAlert[] = [];

  for (const t of tenants) {
    windowSpendUsd += t.spendUsd || 0;
    totalTokens += t.tokens || 0;
    promptTokens += t.promptTokens || 0;
    completionTokens += t.completionTokens || 0;
    totalRequests += t.requests || 0;

    if (t.slug === 'unattributed') continue;
    const b = t.budget;
    const state = spendState(b);
    const capUsd = b?.team?.maxBudget ?? b?.monthlyUsd ?? null;
    const periodSpendUsd = b?.team?.spend ?? null;
    if (capUsd != null && capUsd > 0) totalMonthlyBudgetUsd += capUsd;
    if (periodSpendUsd != null && periodSpendUsd > 0) totalPeriodSpendUsd += periodSpendUsd;

    if (state === 'hard-stop') {
      spokesAtCap += 1;
      alerts.push({
        id: `cap-${t.slug}`,
        severity: 'critical',
        title: `${t.slug} reached its budget cap`,
        detail: `Period spend ${formatUsd(periodSpendUsd)} against ${formatUsd(capUsd)} cap. Metered requests are refused until reset or cap increase.`,
        href: '/model-usage/budgets',
        actionLabel: 'Adjust guardrail',
      });
    } else if (state === 'soft-alert' || state === 'key-capped') {
      spokesSoftAlert += 1;
      alerts.push({
        id: `soft-${t.slug}`,
        severity: 'warning',
        title: `${t.slug} crossed soft alert threshold`,
        detail: `Period spend ${formatUsd(periodSpendUsd)} of ${formatUsd(capUsd)} (${b?.alertPercent ?? 80}% alert line).`,
        href: '/model-usage/budgets',
        actionLabel: 'Review budget',
      });
    } else if (state === 'within') {
      spokesWithin += 1;
    } else {
      spokesNoBudget += 1;
    }

    spokeHealth.push({
      slug: t.slug,
      isHub: t.slug === hubSlug,
      windowSpendUsd: t.spendUsd || 0,
      tokens: t.tokens || 0,
      periodSpendUsd,
      capUsd,
      pctOfCap:
        periodSpendUsd != null && capUsd != null && capUsd > 0
          ? (periodSpendUsd / capUsd) * 100
          : null,
      alertPercent: b?.alertPercent ?? 80,
      state,
      onExhaustion:
        b?.policy?.onExhaustion ?? (b?.policy?.hardStop === false ? 'warn-only' : 'block'),
      resetAt: b?.team?.budgetResetAt ?? null,
    });
  }

  spokeHealth.sort(
    (a, b) => (b.pctOfCap ?? -1) - (a.pctOfCap ?? -1) || b.windowSpendUsd - a.windowSpendUsd,
  );

  const anomalies = detectBurnAnomalies(series);
  for (const a of anomalies) {
    alerts.push({
      id: `anomaly-${a.tenant}-${a.day}`,
      severity: 'warning',
      title: `Burn spike detected on ${a.tenant}`,
      detail: `${formatUsd(a.spendUsd)} on ${a.day} (${Number.isFinite(a.multiplier) ? `${a.multiplier.toFixed(1)}×` : 'new spike'} vs 7-day median ${formatUsd(a.medianUsd)}).`,
      href: '/model-usage/trends',
      actionLabel: 'Inspect trend',
    });
  }

  for (const w of quotaWarnings) {
    alerts.push({
      id: `quota-${w}`,
      severity: 'warning',
      title: 'Subscription quota pressure',
      detail: w,
      href: '/models',
      actionLabel: 'Manage subscriptions',
    });
  }

  const driftCount = budgetPlan?.changed ?? 0;
  if (driftCount > 0) {
    alerts.push({
      id: 'budget-drift',
      severity: 'info',
      title: `${driftCount} budget policy drift${driftCount === 1 ? '' : 's'} detected`,
      detail:
        'Live LiteLLM caps differ from fleet GitOps policy. Review or reconcile on the Budgets & Guardrails tab.',
      href: '/model-usage/budgets',
      actionLabel: 'Reconcile drift',
    });
  }

  return {
    windowSpendUsd,
    totalTokens,
    promptTokens,
    completionTokens,
    totalRequests,
    costPer1M: costPerMillionTokens(windowSpendUsd, totalTokens),
    totalMonthlyBudgetUsd,
    totalPeriodSpendUsd,
    overallUtilizationPct:
      totalMonthlyBudgetUsd > 0 ? (totalPeriodSpendUsd / totalMonthlyBudgetUsd) * 100 : null,
    spokesTotal: spokeHealth.length,
    spokesAtCap,
    spokesSoftAlert,
    spokesWithin,
    spokesNoBudget,
    driftCount,
    providers: buildProviderRollup(spend, catalog),
    anomalies,
    alerts,
    spokeHealth,
  };
}
