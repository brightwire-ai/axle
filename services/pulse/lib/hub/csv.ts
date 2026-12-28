import { type CsvValue, csvCell, csvFileName, csvResponse, toCsv } from '@/lib/shared/csv';
import { buildCloudCostView, type CloudCostReport, type CloudCostWindow } from './cloud-cost';
import type { FleetProjects } from './projects';
import type { TicketRow } from './queue';
import { type FleetSpend, type SpendWindow, spendState } from './spend';

export { type CsvValue, csvCell, csvFileName, csvResponse, toCsv };

/**
 * CSV export for the hub pages (HP18): Spend (per-tenant table and the model, key and persona breakdowns), Projects and
 * Queue tickets. The rows are built from the same read models as the pages and carry the same fields only: no ticket
 * summaries or evidence, no card titles or comments, no audit `data`.
 *
 * Shared RFC 4180 + formula-injection primitives live in lib/shared/csv.ts (#2299) and are re-exported above.
 */

export const SPEND_TABLES = ['tenants', 'models', 'keys', 'personas', 'jobs', 'users'] as const;
export type SpendTable = (typeof SPEND_TABLES)[number];

export function parseSpendTable(raw: string | null | undefined): SpendTable | null {
  const v = raw ?? 'tenants';
  return (SPEND_TABLES as readonly string[]).includes(v) ? (v as SpendTable) : null;
}

export const SPEND_TENANT_HEADER = [
  'tenant',
  'window',
  'window_spend_usd',
  'requests',
  'monthly_budget_usd',
  'budget_source',
  'soft_alert_usd',
  'alert_percent',
  'budget_state',
  'keys_capped',
  'team_cap_usd',
  'team_spend_usd',
  'team_budget_period',
  'team_resets_at',
] as const;
export const SPEND_BUCKET_HEADER: Record<Exclude<SpendTable, 'tenants'>, readonly string[]> = {
  models: ['tenant', 'window', 'model', 'spend_usd', 'requests'],
  keys: ['tenant', 'window', 'key_alias', 'spend_usd', 'requests'],
  personas: ['tenant', 'window', 'persona', 'spend_usd', 'requests'],
  jobs: ['tenant', 'window', 'job', 'spend_usd', 'requests'],
  users: ['tenant', 'window', 'user', 'spend_usd', 'requests'],
};

const BUCKET_FIELD = {
  models: 'byModel',
  keys: 'byKey',
  personas: 'byPersona',
  jobs: 'byJob',
  users: 'byUser',
} as const;

/** The Spend page tables as CSV (the same fields as components/hub/spend-view.tsx). */
export function spendCsv(spend: FleetSpend, window: SpendWindow, table: SpendTable): string {
  if (table === 'tenants') {
    return toCsv(
      SPEND_TENANT_HEADER,
      spend.tenants.map((t) => {
        const b = t.budget;
        return [
          t.slug,
          window,
          t.spendUsd,
          t.requests ?? null,
          b?.monthlyUsd ?? null,
          b?.source ?? null,
          b?.softAlertUsd ?? null,
          b?.alertPercent ?? null,
          spendState(b),
          (b?.keyCapped ?? []).join(' '),
          b?.team?.maxBudget ?? null,
          b?.team?.spend ?? null,
          b?.team?.budgetDuration ?? null,
          b?.team?.budgetResetAt ?? null,
        ];
      }),
    );
  }
  const field = BUCKET_FIELD[table];
  const rows = spend.tenants
    .flatMap((t) =>
      Object.entries(t[field] ?? {}).map(([name, b]) => ({
        slug: t.slug,
        name,
        spendUsd: b.spendUsd,
        requests: b.requests ?? null,
      })),
    )
    .sort((a, b) => b.spendUsd - a.spendUsd);
  return toCsv(
    SPEND_BUCKET_HEADER[table],
    rows.map((r) => [r.slug, window, r.name, r.spendUsd, r.requests]),
  );
}

export const PROJECT_HEADER = [
  'tenant',
  'board_id',
  'board',
  'phase',
  'status',
  'cards',
  'waiting_on_human',
  'oldest_waiting_hours',
  'stalled',
  'over_estimate',
  'over_cap',
  'window_spend_usd',
  'estimate_usd',
  'cap_usd',
  'runners_in_flight',
  'swept_at',
] as const;

/** The Projects page rows as CSV: board metrics only (the read model has no card titles or comments). */
export function projectsCsv(projects: FleetProjects): string {
  return toCsv(
    PROJECT_HEADER,
    projects.tenants.flatMap((t) =>
      t.boards.map((b) => [
        t.slug,
        String(b.boardId ?? ''),
        b.boardName ?? null,
        b.phase ?? null,
        b.status ?? null,
        b.cards ?? 0,
        b.waitingOnHuman ?? 0,
        typeof b.oldestWaitingHours === 'number'
          ? Math.round(b.oldestWaitingHours * 10) / 10
          : null,
        b.stalled ?? 0,
        b.overEstimate ?? null,
        b.overCap ?? null,
        b.windowSpendUsd ?? null,
        b.estimateUsd ?? null,
        b.capUsd ?? null,
        b.runnersInFlight ?? null,
        t.sweptAt ?? null,
      ]),
    ),
  );
}

export const TICKET_HEADER = [
  'ticket',
  'tenant',
  'category',
  'severity',
  'status',
  'created_at',
  'age_hours',
] as const;

/** Queue tickets as CSV: metadata only (lib/hub/queue.ts ticketRows never carries the summary or evidence). */
export function ticketsCsv(rows: TicketRow[]): string {
  return toCsv(
    TICKET_HEADER,
    rows.map((t) => [
      t.id,
      t.slug,
      t.category,
      t.severity,
      t.status,
      t.createdAt,
      t.ageHours === null ? null : Math.round(t.ageHours * 10) / 10,
    ]),
  );
}

export const CLOUD_COST_TABLES = ['daily', 'services', 'namespaces', 'skus', 'other'] as const;
export type CloudCostTable = (typeof CLOUD_COST_TABLES)[number];

export function parseCloudCostTable(raw: string | null | undefined): CloudCostTable | null {
  const v = raw ?? 'services';
  return (CLOUD_COST_TABLES as readonly string[]).includes(v) ? (v as CloudCostTable) : null;
}

export const CLOUD_COST_CSV_HEADERS: Record<CloudCostTable, readonly string[]> = {
  daily: [
    'provider',
    'window',
    'day',
    'cost_usd',
    'complete',
    'spike',
    'spike_ratio',
    'top_service',
  ],
  services: ['provider', 'window', 'service', 'cost_usd', 'share_pct'],
  namespaces: ['provider', 'window', 'namespace', 'cost_usd', 'share_pct'],
  skus: ['provider', 'window', 'service', 'sku_group', 'namespace', 'cost_usd', 'share_pct'],
  other: ['provider', 'window', 'service', 'spend_usd', 'prev_usd', 'trend_pct', 'note'],
};

/** Cloud Spend tables as RFC 4180 CSV with formula-injection protection. */
export function cloudCostCsv(
  report: CloudCostReport,
  window: CloudCostWindow,
  table: CloudCostTable,
): string {
  const view = buildCloudCostView(report, window);
  const p = report.provider;
  if (table === 'daily') {
    return toCsv(
      CLOUD_COST_CSV_HEADERS.daily,
      view.dailyTotals.map((d) => [
        p,
        window,
        d.day,
        d.costUsd,
        d.complete,
        d.spike,
        d.spikeRatio,
        d.topService,
      ]),
    );
  }
  if (table === 'services') {
    return toCsv(
      CLOUD_COST_CSV_HEADERS.services,
      view.byService.map((s) => [p, window, s.name, s.costUsd, s.sharePct]),
    );
  }
  if (table === 'namespaces') {
    return toCsv(
      CLOUD_COST_CSV_HEADERS.namespaces,
      view.byNamespace.map((n) => [p, window, n.name, n.costUsd, n.sharePct]),
    );
  }
  if (table === 'skus') {
    return toCsv(
      CLOUD_COST_CSV_HEADERS.skus,
      view.bySku.map((r) => [p, window, r.service, r.skuGroup, r.namespace, r.costUsd, r.sharePct]),
    );
  }
  return toCsv(
    CLOUD_COST_CSV_HEADERS.other,
    view.otherLines.map((l) => [
      p,
      window,
      l.service,
      l.spend_30d_usd,
      l.prev_30d_usd,
      l.trend_pct,
      l.note,
    ]),
  );
}
