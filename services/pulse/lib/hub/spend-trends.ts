import { type HubClientOptions, type HubResult, hubClient } from './control-api';
import {
  type BurnAnomaly,
  costPerMillionTokens,
  detectBurnAnomalies,
} from './model-usage-analytics';
import { type FleetSpend, type SpendState, spendState } from './spend';

/**
 * Hub cost trends (card HP19): the legacy hub-ops "Cost Command" and "Budget & burn" boards, rebuilt on the Control
 * API fleet spend read model. Everything is derived in Pulse from two reads of the same 30 d answer, made one after
 * the other so the second is a Control API cache hit (one LiteLLM walk, one round of budget reads):
 *
 *   GET /api/fleet/spend?since=30d              tenants, budgets, team caps, key caps, source, dateRange
 *   GET /api/fleet/spend?since=30d&shape=rows   one row per tenant x UTC day x key alias x model x persona
 *
 * Calendar months are UTC. The formulas (shown on the page in FORMULA_HELP):
 *   month to date (MTD)  spend on the UTC dates of the current month, today included (today is partial)
 *   burn rate            spend on the last 7 complete UTC days / the number of those days in the data (normally 7)
 *   projected month end  MTD + burn rate x days left in the month (the rest of today included)
 *   projected cap date   the day MTD + burn rate x t reaches the budget; "over" when MTD already has; none after
 *                        the month ends (the month resets) or when nothing is burning
 */

export const DAY_MS = 86_400_000;
/** The hub's shared agent key (control-api llmbudget hubShared). */
export const HUB_AGENTS_ALIAS = 'hub-agents';
export const BURN_DAYS = 7;
/** Series drawn with their own hue; the rest fold into "Other" (8 categorical slots, the 8th is Other). */
export const TOP_SERIES = 7;
export const OTHER = 'Other';
export const UNATTRIBUTED = 'unattributed';

export const FORMULA_HELP =
  "Calendar months in UTC. Month to date = spend on this month's UTC dates, today included. " +
  `Burn rate = spend on the last ${BURN_DAYS} complete UTC days ÷ ${BURN_DAYS}. Projected month end = month to date + burn rate × days left in the month. ` +
  'Projected cap date = the day month to date plus burn reaches the budget (the fleet budget, else the LiteLLM team cap).';

export const FALLBACK_HELP =
  'LiteLLM does not record whether a call was a fallback. The share of each model on the hub-agents key approximates it: ' +
  'a model that is configured only as a fallback (for example kimi-k3 on Fireworks while the primary is refused) shows its fallback share here.';

/** One `shape=rows` row (control-api FLEET_SPEND_COLUMNS), the fields the trends use. */
export interface SpendDayRow {
  tenant: string;
  day: string;
  keyAlias: string;
  model: string;
  persona: string;
  spendUsd: number;
  requests: number;
  tokens?: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const num = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v)
    ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))
      ? Number(v)
      : 0;
const str = (v: unknown, dflt: string) => (typeof v === 'string' && v ? v : dflt);

/** The `shape=rows` answer as typed rows; null when the answer is not an array (an older Control API, a proxy page). */
export function parseSpendRows(data: unknown): SpendDayRow[] | null {
  if (!Array.isArray(data)) return null;
  const out: SpendDayRow[] = [];
  for (const r of data) {
    if (!r || typeof r !== 'object') continue;
    const x = r as Record<string, unknown>;
    const day = typeof x.day === 'string' ? x.day.slice(0, 10) : '';
    if (!DATE_RE.test(day)) continue;
    out.push({
      tenant: str(x.tenant, UNATTRIBUTED),
      day,
      keyAlias: str(x.key_alias, UNATTRIBUTED),
      model: str(x.model, UNATTRIBUTED),
      persona: str(x.persona, UNATTRIBUTED),
      spendUsd: num(x.spend_usd),
      requests: num(x.requests),
      tokens: num(x.tokens),
    });
  }
  return out;
}

export const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dateMs = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** Inclusive list of UTC dates from start to end (empty when start > end or either is malformed). */
export function datesBetween(start: string, end: string): string[] {
  if (!DATE_RE.test(start) || !DATE_RE.test(end)) return [];
  const out: string[] = [];
  for (let t = dateMs(start); t <= dateMs(end) && out.length < 400; t += DAY_MS)
    out.push(utcDate(t));
  return out;
}

export interface MonthClock {
  today: string;
  /** YYYY-MM-01 of the current UTC month. */
  monthStart: string;
  /** Last UTC date of the month. */
  monthEnd: string;
  daysInMonth: number;
  /** Days since the month started, fractional (today's elapsed part included). */
  elapsedDays: number;
  /** Days left in the month, the rest of today included. */
  remainingDays: number;
}

export function monthClock(nowMs: number): MonthClock {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const startMs = Date.UTC(y, m, 1);
  const nextMs = Date.UTC(y, m + 1, 1);
  const daysInMonth = Math.round((nextMs - startMs) / DAY_MS);
  const elapsedDays = (nowMs - startMs) / DAY_MS;
  return {
    today: utcDate(nowMs),
    monthStart: utcDate(startMs),
    monthEnd: utcDate(nextMs - DAY_MS),
    daysInMonth,
    elapsedDays,
    remainingDays: daysInMonth - elapsedDays,
  };
}

/** Spend per UTC date. */
export function dailyTotals(rows: SpendDayRow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.day, (m.get(r.day) ?? 0) + r.spendUsd);
  return m;
}

/** Month-to-date spend from per-day totals. */
export function monthToDate(daily: Map<string, number>, clock: MonthClock): number {
  let s = 0;
  for (const [day, v] of daily) if (day >= clock.monthStart && day <= clock.today) s += v;
  return s;
}

/**
 * Average spend per day over the last `days` complete UTC days (yesterday backwards), counting only dates the data
 * covers (on or after `dataStart`); null when the data covers none of them.
 */
export function burnRate(
  daily: Map<string, number>,
  nowMs: number,
  dataStart: string | null,
  days = BURN_DAYS,
): { perDay: number | null; days: number } {
  let sum = 0;
  let n = 0;
  const today = dateMs(utcDate(nowMs));
  for (let i = 1; i <= days; i++) {
    const d = utcDate(today - i * DAY_MS);
    if (dataStart && d < dataStart) continue;
    sum += daily.get(d) ?? 0;
    n += 1;
  }
  return { perDay: n ? sum / n : null, days: n };
}

export function projectMonthEnd(
  mtd: number,
  perDay: number | null,
  clock: MonthClock,
): number | null {
  return perDay == null ? null : mtd + perDay * clock.remainingDays;
}

export type CapDate =
  | { kind: 'no-budget' }
  | { kind: 'over'; since: string | null }
  | { kind: 'projected'; date: string }
  | { kind: 'after-month-end' }
  | { kind: 'no-burn' };

/**
 * When month-to-date spend reaches `cap` at the burn rate. `over` carries the first date the running MTD reached it
 * (null when the data does not show it). Past the month end the calendar month resets, so there is no cap date.
 */
export function capDate(args: {
  mtd: number;
  perDay: number | null;
  cap: number | null | undefined;
  clock: MonthClock;
  nowMs: number;
  daily?: Map<string, number>;
}): CapDate {
  const { mtd, perDay, cap, clock, nowMs, daily } = args;
  if (cap == null || !Number.isFinite(cap) || cap <= 0) return { kind: 'no-budget' };
  if (mtd >= cap) {
    let run = 0;
    let since: string | null = null;
    for (const d of datesBetween(clock.monthStart, clock.today)) {
      run += daily?.get(d) ?? 0;
      if (run >= cap) {
        since = d;
        break;
      }
    }
    return { kind: 'over', since };
  }
  if (perDay == null || perDay <= 0) return { kind: 'no-burn' };
  const at = nowMs + ((cap - mtd) / perDay) * DAY_MS;
  const date = utcDate(at);
  return date > clock.monthEnd ? { kind: 'after-month-end' } : { kind: 'projected', date };
}

export function capDateText(c: CapDate, clock: MonthClock): string {
  switch (c.kind) {
    case 'no-budget':
      return 'No budget';
    case 'over':
      return c.since ? `Over since ${c.since}` : 'Over';
    case 'projected':
      return c.date;
    case 'after-month-end':
      return `Not this month (resets ${utcDate(dateMs(clock.monthEnd) + DAY_MS)})`;
    case 'no-burn':
      return 'Not at this rate';
  }
}

export interface Series {
  name: string;
  values: number[];
}
export interface DailySeries {
  days: string[];
  series: Series[];
  totals: number[];
}

/**
 * Per-day metric split by `keyOf` (rows it maps to null are left out) over `days`. The `top` largest groups over the
 * whole range keep their own series, in descending order; the rest fold into "Other" (last).
 */
export function dailySeries(
  rows: SpendDayRow[],
  days: string[],
  keyOf: (r: SpendDayRow) => string | null,
  top = TOP_SERIES,
  metricOf: (r: SpendDayRow) => number = (r) => r.spendUsd,
): DailySeries {
  const index = new Map(days.map((d, i) => [d, i]));
  const byKey = new Map<string, number[]>();
  const sums = new Map<string, number>();
  for (const r of rows) {
    const i = index.get(r.day);
    const k = keyOf(r);
    if (i === undefined || k === null) continue;
    const val = metricOf(r);
    const v = byKey.get(k) ?? new Array<number>(days.length).fill(0);
    v[i] += val;
    byKey.set(k, v);
    sums.set(k, (sums.get(k) ?? 0) + val);
  }
  const ranked = [...sums].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
  const keep = ranked.length > top + 1 ? ranked.slice(0, top) : ranked;
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const series: Series[] = keep.map((k) => ({ name: k, values: byKey.get(k)! }));
  const rest = ranked.slice(keep.length);
  if (rest.length) {
    const other = new Array<number>(days.length).fill(0);
    // biome-ignore-start lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    for (const k of rest)
      byKey.get(k)!.forEach((v, i) => {
        other[i] += v;
      });
    // biome-ignore-end lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    series.push({ name: OTHER, values: other });
  }
  const totals = days.map((_, i) => series.reduce((s, x) => s + x.values[i], 0));
  return { days, series, totals };
}

type Tenant = FleetSpend['tenants'][number];

export interface TenantTrend {
  slug: string;
  mtdUsd: number;
  burnPerDay: number | null;
  projectedUsd: number | null;
  budgetUsd: number | null;
  budgetSource: 'budget' | 'team cap' | null;
  capDate: CapDate;
  state: SpendState;
  tokens30d: number;
  spend30d: number;
  costPer1M: number | null;
}

/** The budget a projection is measured against: the fleet monthly budget, else the LiteLLM team cap. */
export function budgetOf(b: Tenant['budget']): {
  usd: number | null;
  source: TenantTrend['budgetSource'];
} {
  if (b?.monthlyUsd != null && Number.isFinite(b.monthlyUsd))
    return { usd: b.monthlyUsd, source: 'budget' };
  if (b?.team?.maxBudget != null && Number.isFinite(b.team.maxBudget))
    return { usd: b.team.maxBudget, source: 'team cap' };
  return { usd: null, source: null };
}

export interface HubAgentsCosts {
  daily: DailySeries;
  byModel: { model: string; spendUsd: number; requests: number; tokens: number; share: number }[];
  totalUsd: number;
  totalTokens: number;
  mtdUsd: number;
  burnPerDay: number | null;
  projectedUsd: number | null;
  /** The key's LiteLLM budget (never the key). */
  key: {
    maxBudget: number | null;
    spend: number | null;
    budgetDuration: string | null;
    budgetResetAt: string | null;
  } | null;
  /** maxBudget spread per day of its budget period; null when the period cannot be read. */
  dailyBudgetUsd: number | null;
  /** Persona rows, only when the data carries a persona other than unattributed. */
  personas: { persona: string; spendUsd: number; requests: number; tokens: number }[] | null;
}

export interface TrendsData {
  /** Read time; every "As of" is this. */
  asOf: number;
  clock: MonthClock;
  days: string[];
  /** First UTC date the data covers. */
  dataStart: string;
  /** The month started before the data does (the 31st of a 31-day month): MTD is missing the first days. */
  mtdPartial: boolean;
  source: FleetSpend['source'] | null;
  truncated: boolean;
  fleet: DailySeries;
  fleetTokens: DailySeries;
  anomalies: BurnAnomaly[];
  tenants: TenantTrend[];
  total: {
    mtdUsd: number;
    burnPerDay: number | null;
    projectedUsd: number | null;
    budgetUsd: number | null;
    budgetedTenants: number;
    tokens30d: number;
    spend30d: number;
    costPer1M: number | null;
  };
  hub: HubAgentsCosts | null;
  unavailable: string | null;
}

/** LiteLLM budget_duration ("30d", "1mo", "24h", "2w") in days; null when not one of those. */
export function durationDays(d: string | null | undefined): number | null {
  const m = /^(\d+)\s*(mo|d|h|w)$/.exec((d ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!n) return null;
  return m[2] === 'mo' ? n * 30 : m[2] === 'w' ? n * 7 : m[2] === 'h' ? n / 24 : n;
}

function hubAgents(
  rows: SpendDayRow[],
  tenants: Tenant[],
  days: string[],
  clock: MonthClock,
  nowMs: number,
  dataStart: string,
): HubAgentsCosts | null {
  const mine = rows.filter((r) => r.keyAlias === HUB_AGENTS_ALIAS);
  const keyRow =
    tenants.flatMap((t) => t.budget?.keys ?? []).find((k) => k.alias === HUB_AGENTS_ALIAS) ?? null;
  if (!mine.length && !keyRow) return null;
  const models = new Map<string, { spendUsd: number; requests: number; tokens: number }>();
  const personas = new Map<string, { spendUsd: number; requests: number; tokens: number }>();
  for (const r of mine) {
    const m = models.get(r.model) ?? { spendUsd: 0, requests: 0, tokens: 0 };
    m.spendUsd += r.spendUsd;
    m.requests += r.requests;
    m.tokens += r.tokens ?? 0;
    models.set(r.model, m);
    if (r.persona && r.persona !== UNATTRIBUTED) {
      const p = personas.get(r.persona) ?? { spendUsd: 0, requests: 0, tokens: 0 };
      p.spendUsd += r.spendUsd;
      p.requests += r.requests;
      p.tokens += r.tokens ?? 0;
      personas.set(r.persona, p);
    }
  }
  const totalUsd = mine.reduce((s, r) => s + r.spendUsd, 0);
  const totalTokens = mine.reduce((s, r) => s + (r.tokens ?? 0), 0);
  const daily = dailyTotals(mine);
  const mtdUsd = monthToDate(daily, clock);
  const burn = burnRate(daily, nowMs, dataStart);
  const key = keyRow
    ? {
        maxBudget: keyRow.maxBudget ?? null,
        spend: keyRow.spend ?? null,
        budgetDuration: keyRow.budgetDuration ?? null,
        budgetResetAt: keyRow.budgetResetAt ?? null,
      }
    : null;
  const periodDays = durationDays(key?.budgetDuration);
  return {
    daily: dailySeries(mine, days, (r) => r.model),
    byModel: [...models]
      .map(([model, v]) => ({ model, ...v, share: totalUsd > 0 ? v.spendUsd / totalUsd : 0 }))
      .sort((a, b) => b.spendUsd - a.spendUsd),
    totalUsd,
    totalTokens,
    mtdUsd,
    burnPerDay: burn.perDay,
    projectedUsd: projectMonthEnd(mtdUsd, burn.perDay, clock),
    key,
    dailyBudgetUsd: key?.maxBudget != null && periodDays ? key.maxBudget / periodDays : null,
    personas: personas.size
      ? [...personas]
          .map(([persona, v]) => ({ persona, ...v }))
          .sort((a, b) => b.spendUsd - a.spendUsd)
      : null,
  };
}

/** The trends model from the 30 d default answer and its rows. */
export function buildTrends(spend: FleetSpend, rows: SpendDayRow[], nowMs: number): TrendsData {
  const clock = monthClock(nowMs);
  const end = spend.dateRange?.end ?? clock.today;
  const start =
    spend.dateRange?.start ??
    (spend.since ? utcDate(Date.parse(spend.since)) : utcDate(dateMs(end) - 29 * DAY_MS));
  const days = datesBetween(start, end);
  const byTenant = new Map<string, SpendDayRow[]>();
  for (const r of rows) byTenant.set(r.tenant, [...(byTenant.get(r.tenant) ?? []), r]);
  const slugs = [...new Set([...spend.tenants.map((t) => t.slug), ...byTenant.keys()])];
  const bySlug = new Map(spend.tenants.map((t) => [t.slug, t]));
  const tenants: TenantTrend[] = slugs
    .map((slug) => {
      const tenantRows = byTenant.get(slug) ?? [];
      const daily = dailyTotals(tenantRows);
      const mtdUsd = monthToDate(daily, clock);
      const burn = burnRate(daily, nowMs, start);
      const b = bySlug.get(slug)?.budget ?? null;
      const budget = budgetOf(b);
      const rowTokens = tenantRows.reduce((s, r) => s + (r.tokens ?? 0), 0);
      const tokens30d = rowTokens > 0 ? rowTokens : (bySlug.get(slug)?.tokens ?? 0);
      const spend30d = tenantRows.reduce((s, r) => s + r.spendUsd, 0);
      return {
        slug,
        mtdUsd,
        burnPerDay: burn.perDay,
        projectedUsd: projectMonthEnd(mtdUsd, burn.perDay, clock),
        budgetUsd: budget.usd,
        budgetSource: budget.source,
        capDate: capDate({
          mtd: mtdUsd,
          perDay: burn.perDay,
          cap: budget.usd,
          clock,
          nowMs,
          daily,
        }),
        state: spendState(b),
        tokens30d,
        spend30d,
        costPer1M: costPerMillionTokens(spend30d, tokens30d),
      };
    })
    .sort((a, b) => b.mtdUsd - a.mtdUsd || a.slug.localeCompare(b.slug));
  const fleetDaily = dailyTotals(rows);
  const fleetMtd = monthToDate(fleetDaily, clock);
  const fleetBurn = burnRate(fleetDaily, nowMs, start);
  const budgeted = tenants.filter((t) => t.budgetUsd != null);
  const totalTokens30d = tenants.reduce((s, t) => s + t.tokens30d, 0);
  const totalSpend30d = tenants.reduce((s, t) => s + t.spend30d, 0);
  const unavailable = Object.entries(spend.unavailable ?? {})
    .map(([k, v]) =>
      typeof v === 'string' ? `${k}: ${v}` : `${k}: ${Object.keys(v ?? {}).join(', ')}`,
    )
    .join('; ');
  return {
    asOf: nowMs,
    clock,
    days,
    dataStart: start,
    mtdPartial: clock.monthStart < start,
    source: spend.source ?? null,
    truncated: Boolean(spend.truncated),
    fleet: dailySeries(rows, days, (r) => r.tenant),
    fleetTokens: dailySeries(
      rows,
      days,
      (r) => r.tenant,
      TOP_SERIES,
      (r) => r.tokens ?? 0,
    ),
    anomalies: detectBurnAnomalies(rows, days),
    tenants,
    total: {
      mtdUsd: fleetMtd,
      burnPerDay: fleetBurn.perDay,
      projectedUsd: projectMonthEnd(fleetMtd, fleetBurn.perDay, clock),
      budgetUsd: budgeted.length ? budgeted.reduce((s, t) => s + (t.budgetUsd ?? 0), 0) : null,
      budgetedTenants: budgeted.length,
      tokens30d: totalTokens30d,
      spend30d: totalSpend30d,
      costPer1M: costPerMillionTokens(totalSpend30d, totalTokens30d),
    },
    hub: hubAgents(rows, spend.tenants, days, clock, nowMs, start),
    unavailable: unavailable || null,
  };
}

export interface TrendsModel {
  trends: HubResult<TrendsData>;
}

const ROWS_PATH = '/api/fleet/spend?since=30d&shape=rows';

/**
 * Trends page model. The default 30 d read first, then the rows: the second read is a Control API cache hit (60 s)
 * instead of a second LiteLLM walk and budget fan-out.
 */
export async function loadSpendTrends(
  opts: HubClientOptions & { now?: number } = {},
): Promise<TrendsModel> {
  const client = hubClient({ ...opts, timeoutMs: opts.timeoutMs ?? 45_000 });
  const spend = await client.read<FleetSpend>('/api/fleet/spend?since=30d', {
    scope: 'fleet:read',
  });
  if (!spend.ok) return { trends: spend };
  if (!Array.isArray(spend.data?.tenants))
    return {
      trends: { ok: false, status: 502, notice: 'Not available: the spend answer was malformed.' },
    };
  const raw = await client.read<unknown>(ROWS_PATH, { scope: 'fleet:read' });
  if (!raw.ok) return { trends: raw };
  const rows = parseSpendRows(raw.data);
  if (!rows)
    return {
      trends: {
        ok: false,
        status: 502,
        notice: 'Not available: the daily spend rows were malformed.',
      },
    };
  return { trends: { ok: true, data: buildTrends(spend.data, rows, opts.now ?? Date.now()) } };
}

/** Month-to-date and projection for the Today tile, from the 30 d rows only. */
export function monthSummary(
  rows: SpendDayRow[],
  nowMs: number,
  dataStart: string | null,
): { mtdUsd: number; projectedUsd: number | null; burnPerDay: number | null; mtdPartial: boolean } {
  const clock = monthClock(nowMs);
  const daily = dailyTotals(rows);
  const mtdUsd = monthToDate(daily, clock);
  const burn = burnRate(daily, nowMs, dataStart);
  return {
    mtdUsd,
    projectedUsd: projectMonthEnd(mtdUsd, burn.perDay, clock),
    burnPerDay: burn.perDay,
    mtdPartial: dataStart != null && clock.monthStart < dataStart,
  };
}

export { ROWS_PATH as SPEND_ROWS_PATH };
