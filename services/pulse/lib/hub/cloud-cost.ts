import { type HubClientOptions, type HubResult, hubClient } from './control-api';
import { OTHER, type Series } from './spend-trends';

export const CLOUD_COST_WINDOWS = ['7d', '30d', '90d', 'mtd'] as const;
export type CloudCostWindow = (typeof CLOUD_COST_WINDOWS)[number];

export const CLOUD_COST_WINDOW_LABELS: Record<CloudCostWindow, string> = {
  '7d': '7d',
  '30d': '30d',
  '90d': '90d',
  mtd: 'MTD',
};

export function parseCloudCostWindow(raw: string | string[] | null | undefined): CloudCostWindow {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return (CLOUD_COST_WINDOWS as readonly string[]).includes(v ?? '')
    ? (v as CloudCostWindow)
    : '30d';
}

export type CloudProvider = 'gcp' | 'azure';

export interface CloudCostSpendRow {
  day: string;
  service: string;
  sku_group: string;
  namespace: string;
  cost_usd: number;
}

export type CloudCostAllocationKind = 'direct' | 'usage-share' | 'overhead';

export interface CloudCostAllocationRow {
  owner: string;
  kind: CloudCostAllocationKind;
  cost_usd: number;
  share_pct: number;
}

export interface CloudCostOtherLine {
  service: string;
  spend_30d_usd: number;
  prev_30d_usd: number;
  trend_pct: number | null;
  note: string;
}

export interface CloudCostAlert {
  kind: 'wow_7d' | 'delta_30d' | 'daily_spike' | 'ledger_gap';
  day?: string;
  value: number;
  threshold: number;
  ratio?: number;
  service?: string;
  namespace?: string;
}

export interface CloudCostNotVerified {
  what: string;
  reason: string;
}

export interface CloudCostSummary {
  total_30d_usd: number;
  prev_30d_usd: number;
  delta_30d_pct: number | null;
  total_7d_usd: number;
  prev_7d_usd: number;
  delta_7d_pct: number | null;
  window_total_usd?: number;
  prev_window_usd?: number;
  delta_window_pct?: number | null;
  daily_burn_usd?: number | null;
  projected_30d_usd?: number | null;
  projected_month_end_usd?: number | null;
  data_complete_through: string | null;
}

/** `GET /api/fleet/cloud-cost` (`cloud-cost-report.v1`). */
export interface CloudCostReport {
  schema: 'cloud-cost-report.v1';
  provider: CloudProvider;
  window: {
    since: string;
    until: string;
    window: CloudCostWindow;
    data_complete_through: string | null;
    run_rate_basis: string;
  };
  summary: CloudCostSummary | null;
  spend: CloudCostSpendRow[] | null;
  allocation?: CloudCostAllocationRow[] | null;
  unit_prices: {
    cpu_vcpu_month_usd: number | null;
    mem_gib_month_usd: number | null;
    basis: 'derived' | 'list';
    window?: string;
  } | null;
  other_lines: CloudCostOtherLine[] | null;
  alerts: CloudCostAlert[] | null;
  not_verified: CloudCostNotVerified[];
  unavailable: Record<string, string>;
  source: {
    export_table_ref_setting: string;
    generated_at: string;
    previous_run_at: string | null;
  };
}

export interface CloudCostModel {
  window: CloudCostWindow;
  report: HubResult<CloudCostReport>;
}

/** Load cloud infrastructure cost report from Control API (`fleet:read` or `cost:read`). */
export async function loadCloudCost(
  window: CloudCostWindow,
  opts: HubClientOptions = {},
): Promise<CloudCostModel> {
  const client = hubClient({ ...opts, timeoutMs: opts.timeoutMs ?? 45_000 });
  const raw = await client.read<CloudCostReport>(`/api/fleet/cloud-cost?since=${window}`, {
    scope: 'fleet:read',
  });
  const report =
    raw.ok &&
    (raw.data?.schema !== 'cloud-cost-report.v1' ||
      (raw.data?.provider !== 'gcp' && raw.data?.provider !== 'azure'))
      ? {
          ok: false as const,
          status: 502,
          notice: 'Not available: the cloud cost answer was malformed.',
        }
      : raw;
  return { window, report };
}

export interface DailyCloudPoint {
  day: string;
  costUsd: number;
  complete: boolean;
  spike: boolean;
  spikeRatio: number | null;
  topService: string | null;
}

export interface CloudCostBucket {
  name: string;
  costUsd: number;
  sharePct: number;
}

export interface CloudCostSkuRow {
  service: string;
  skuGroup: string;
  namespace: string;
  costUsd: number;
  sharePct: number;
}

export interface CloudCostDailyStacked {
  days: string[];
  series: Series[];
  totals: number[];
}

export interface CloudCostViewModel {
  provider: CloudProvider;
  providerLabel: string;
  providerShort: string;
  namespaceTitle: string;
  namespaceHint: string;
  window: CloudCostWindow;
  generatedAt: string;
  dataCompleteThrough: string | null;
  openDay: string | null;
  windowTotalUsd: number;
  prevWindowUsd: number | null;
  deltaWindowPct: number | null;
  dailyBurnUsd: number | null;
  projected30dUsd: number | null;
  projectedMonthEndUsd: number | null;
  total7dUsd: number | null;
  prev7dUsd: number | null;
  delta7dPct: number | null;
  dailyTotals: DailyCloudPoint[];
  dailyByService: CloudCostDailyStacked;
  byService: CloudCostBucket[];
  byServiceChart: CloudCostBucket[];
  byNamespace: CloudCostBucket[];
  byNamespaceChart: CloudCostBucket[];
  allocation: CloudCostAllocationRow[];
  allocationSpread: CloudCostAllocationRow[];
  byAllocationChart: CloudCostBucket[];
  byAllocationSpreadChart: CloudCostBucket[];
  hasAllocation: boolean;
  bySku: CloudCostSkuRow[];
  otherLines: CloudCostOtherLine[];
  alerts: CloudCostAlert[];
  notVerified: CloudCostNotVerified[];
  unavailable: [string, string][];
  hasSpendData: boolean;
}

const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p;

function topBucketsWithOther(buckets: CloudCostBucket[], limit: number): CloudCostBucket[] {
  if (buckets.length <= limit) return buckets;
  const head = buckets.slice(0, limit);
  const tail = buckets.slice(limit);
  const otherUsd = round(
    tail.reduce((s, b) => s + b.costUsd, 0),
    6,
  );
  const otherPct = round(
    tail.reduce((s, b) => s + b.sharePct, 0),
    2,
  );
  return otherUsd > 0 ? [...head, { name: OTHER, costUsd: otherUsd, sharePct: otherPct }] : head;
}

/** Spread `overhead` allocation rows proportionally to GKE namespace cost. */
export function spreadOverheadAllocation(
  allocationRows: CloudCostAllocationRow[],
  spendRows: CloudCostSpendRow[],
): CloudCostAllocationRow[] {
  if (!allocationRows.length) return [];
  const gkeByNs = new Map<string, number>();
  let totalGke = 0;
  for (const r of spendRows) {
    if (r.service !== 'Kubernetes Engine' || !r.namespace || r.namespace === 'unattributed')
      continue;
    const c = Number.isFinite(r.cost_usd) ? r.cost_usd : 0;
    if (c <= 0) continue;
    gkeByNs.set(r.namespace, (gkeByNs.get(r.namespace) ?? 0) + c);
    totalGke += c;
  }
  if (totalGke <= 0) return allocationRows;

  let overheadTotal = 0;
  const byOwner = new Map<
    string,
    { owner: string; kind: CloudCostAllocationKind; costUsd: number }
  >();
  for (const r of allocationRows) {
    if (r.kind === 'overhead') {
      overheadTotal += Number.isFinite(r.cost_usd) ? r.cost_usd : 0;
    } else {
      const cur = byOwner.get(r.owner) ?? { owner: r.owner, kind: r.kind, costUsd: 0 };
      cur.costUsd += Number.isFinite(r.cost_usd) ? r.cost_usd : 0;
      byOwner.set(r.owner, cur);
    }
  }
  if (overheadTotal !== 0) {
    for (const [ns, gkeCost] of gkeByNs.entries()) {
      const share = overheadTotal * (gkeCost / totalGke);
      const cur = byOwner.get(ns) ?? { owner: ns, kind: 'direct' as const, costUsd: 0 };
      cur.costUsd += share;
      byOwner.set(ns, cur);
    }
  }
  const total = [...byOwner.values()].reduce((s, r) => s + r.costUsd, 0);
  return [...byOwner.values()]
    .map((r) => ({
      owner: r.owner,
      kind: r.kind,
      cost_usd: round(r.costUsd, 4),
      share_pct: total > 0 ? round((r.costUsd / total) * 100, 1) : 0,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || a.owner.localeCompare(b.owner));
}

/**
 * Shape one `cloud-cost-report.v1` into chart-ready series and tables for `/spend`.
 * Works identically for GCP (`k8s-namespace`) and Azure (`axle-tenant` / RG).
 */
export function buildCloudCostView(
  report: CloudCostReport,
  window: CloudCostWindow = report.window.window || '30d',
): CloudCostViewModel {
  const isAzure = report.provider === 'azure';
  const rows = Array.isArray(report.spend) ? report.spend : [];
  const summary = report.summary;
  const alerts = Array.isArray(report.alerts) ? report.alerts : [];
  const notVerified = Array.isArray(report.not_verified) ? report.not_verified : [];
  const otherLines = Array.isArray(report.other_lines) ? report.other_lines : [];
  const unavailable = Object.entries(report.unavailable ?? {}).filter(
    ([, v]) => typeof v === 'string' && v.length > 0,
  );
  const completeThrough =
    report.window.data_complete_through ?? summary?.data_complete_through ?? null;

  const spikeByDay = new Map<string, CloudCostAlert>();
  for (const a of alerts) {
    if (a.kind === 'daily_spike' && a.day) spikeByDay.set(a.day, a);
  }

  // Aggregate by day, by service, by namespace, by (service, sku_group, namespace).
  const dayMap = new Map<string, number>();
  const dayServiceMap = new Map<string, Map<string, number>>();
  const serviceMap = new Map<string, number>();
  const namespaceMap = new Map<string, number>();
  const skuMap = new Map<string, CloudCostSkuRow>();

  let spendSum = 0;
  for (const r of rows) {
    const c = Number.isFinite(r.cost_usd) ? r.cost_usd : 0;
    spendSum += c;
    dayMap.set(r.day, (dayMap.get(r.day) ?? 0) + c);
    const svcOnDay = dayServiceMap.get(r.day) ?? new Map<string, number>();
    svcOnDay.set(r.service, (svcOnDay.get(r.service) ?? 0) + c);
    dayServiceMap.set(r.day, svcOnDay);

    serviceMap.set(r.service, (serviceMap.get(r.service) ?? 0) + c);
    namespaceMap.set(r.namespace, (namespaceMap.get(r.namespace) ?? 0) + c);

    const skuKey = `${r.service}|${r.sku_group}|${r.namespace}`;
    const existing = skuMap.get(skuKey) ?? {
      service: r.service,
      skuGroup: r.sku_group,
      namespace: r.namespace,
      costUsd: 0,
      sharePct: 0,
    };
    existing.costUsd += c;
    skuMap.set(skuKey, existing);
  }

  const days = [...dayMap.keys()].sort((a, b) => a.localeCompare(b));
  const dailyTotals: DailyCloudPoint[] = days.map((day) => {
    const costUsd = round(dayMap.get(day) ?? 0, 4);
    const complete = completeThrough ? day <= completeThrough : true;
    const spike = spikeByDay.get(day);
    const svcEntries = [...(dayServiceMap.get(day)?.entries() ?? [])].sort((a, b) => b[1] - a[1]);
    return {
      day,
      costUsd,
      complete,
      spike: Boolean(spike),
      spikeRatio: spike?.ratio ?? null,
      topService: svcEntries[0]?.[0] ?? null,
    };
  });

  const lastDay = days.length > 0 ? days[days.length - 1] : null;
  const openDay = lastDay && completeThrough && lastDay > completeThrough ? lastDay : null;

  const toBuckets = (m: Map<string, number>): CloudCostBucket[] =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, costUsd]) => ({
        name,
        costUsd: round(costUsd, 4),
        sharePct: spendSum > 0 ? round((costUsd / spendSum) * 100, 1) : 0,
      }));

  const byService = toBuckets(serviceMap);
  const byNamespace = toBuckets(namespaceMap);
  const allocation = Array.isArray(report.allocation) ? report.allocation : [];
  const allocationSpread = spreadOverheadAllocation(allocation, rows);
  const allocationToBuckets = (list: CloudCostAllocationRow[]): CloudCostBucket[] =>
    list.map((r) => ({ name: r.owner, costUsd: r.cost_usd, sharePct: r.share_pct }));
  const bySku = [...skuMap.values()]
    .map((r) => ({
      ...r,
      costUsd: round(r.costUsd, 4),
      sharePct: spendSum > 0 ? round((r.costUsd / spendSum) * 100, 1) : 0,
    }))
    .sort((a, b) => b.costUsd - a.costUsd || a.service.localeCompare(b.service));

  // Stacked daily series: top 6 services + Other.
  const topServices = byService.slice(0, 6).map((s) => s.name);
  const topServiceSet = new Set(topServices);
  const hasOther = byService.length > 6;
  const seriesNames = hasOther ? [...topServices, OTHER] : topServices;
  const series: Series[] = seriesNames.map((name) => ({
    name,
    values: days.map((day) => {
      const m = dayServiceMap.get(day);
      if (!m) return 0;
      if (name !== OTHER) return round(m.get(name) ?? 0, 4);
      let rest = 0;
      for (const [svc, val] of m.entries()) {
        if (!topServiceSet.has(svc)) rest += val;
      }
      return round(rest, 4);
    }),
  }));
  const dailyByService: CloudCostDailyStacked = {
    days,
    series,
    totals: days.map((day) => round(dayMap.get(day) ?? 0, 4)),
  };

  // Fallback burn/window calculations if summary omitted optional fields.
  const completePoints = dailyTotals.filter((d) => d.complete);
  const fallbackBurn =
    completePoints.length > 0
      ? round(completePoints.reduce((s, d) => s + d.costUsd, 0) / completePoints.length, 4)
      : null;
  const windowTotalUsd =
    typeof summary?.window_total_usd === 'number'
      ? summary.window_total_usd
      : window === '30d' && typeof summary?.total_30d_usd === 'number'
        ? summary.total_30d_usd
        : window === '7d' && typeof summary?.total_7d_usd === 'number'
          ? summary.total_7d_usd
          : round(spendSum, 4);
  const prevWindowUsd =
    typeof summary?.prev_window_usd === 'number'
      ? summary.prev_window_usd
      : window === '30d'
        ? (summary?.prev_30d_usd ?? null)
        : window === '7d'
          ? (summary?.prev_7d_usd ?? null)
          : null;
  const deltaWindowPct =
    summary?.delta_window_pct !== undefined
      ? summary.delta_window_pct
      : window === '30d'
        ? (summary?.delta_30d_pct ?? null)
        : window === '7d'
          ? (summary?.delta_7d_pct ?? null)
          : null;
  const dailyBurnUsd =
    summary?.daily_burn_usd !== undefined ? summary.daily_burn_usd : fallbackBurn;
  const projected30dUsd =
    summary?.projected_30d_usd !== undefined
      ? summary.projected_30d_usd
      : dailyBurnUsd != null
        ? round(dailyBurnUsd * 30, 2)
        : null;

  return {
    provider: report.provider,
    providerLabel: isAzure ? 'Microsoft Azure' : 'Google Cloud (GCP)',
    providerShort: isAzure ? 'Azure' : 'GCP',
    namespaceTitle: isAzure ? 'Spend by tenant / owner' : 'Spend by namespace',
    namespaceHint: isAzure
      ? 'Grouped by Azure tenant tag (unattributed = resources without the tenant tag).'
      : 'Grouped by the BigQuery k8s-namespace label (unattributed = shared or non-GKE services).',
    window,
    generatedAt: report.source.generated_at,
    dataCompleteThrough: completeThrough,
    openDay,
    windowTotalUsd,
    prevWindowUsd,
    deltaWindowPct,
    dailyBurnUsd,
    projected30dUsd,
    projectedMonthEndUsd: summary?.projected_month_end_usd ?? null,
    total7dUsd: summary?.total_7d_usd ?? null,
    prev7dUsd: summary?.prev_7d_usd ?? null,
    delta7dPct: summary?.delta_7d_pct ?? null,
    dailyTotals,
    dailyByService,
    byService,
    byServiceChart: topBucketsWithOther(byService, 8),
    byNamespace,
    byNamespaceChart: topBucketsWithOther(byNamespace, 8),
    allocation,
    allocationSpread,
    byAllocationChart: topBucketsWithOther(allocationToBuckets(allocation), 8),
    byAllocationSpreadChart: topBucketsWithOther(allocationToBuckets(allocationSpread), 8),
    hasAllocation: allocation.length > 0,
    bySku,
    otherLines,
    alerts,
    notVerified,
    unavailable,
    hasSpendData: rows.length > 0,
  };
}
