/**
 * Fleet and hub cost story for the Spend page. Pure: it only reshapes Control API reads
 * (`GET /api/fleet/spend`, `shape=rows`, `GET /api/llm/keys`, `GET /api/tenants/:slug/model-auth`).
 * It does not invent a cap, a period spend, or a fallback flag the logs do not carry.
 */

import type { ModelAuthTenant } from '../model-auth';
import { type SubscriptionProviderView, waterfallProviders } from '../model-usage';
import { formatUsd } from './control-api';
import {
  type FleetSpend,
  type FleetSpendDay,
  type HubKeyRow,
  type SpendBucket,
  type SpendState,
  spendState,
} from './spend';

export const HUB_AGENTS_ALIAS = 'hub-agents';
export const UNATTRIBUTED = 'unattributed';

/**
 * The chat chain (services/sidecar/src/modelchain.js): a chat turn tries the xAI subscription, then the OpenAI
 * subscription, then litellm/default on the proxy. The dollar charts on the hub cost pages are that last hop
 * only; these notes keep the two apart on the page.
 */
export const PROXY_SPEND_NOTE =
  'Every dollar on this page is the LiteLLM key: pay-as-you-go proxy spend, not the chat model. A chat turn tries the xAI subscription first, then the OpenAI subscription, and only then litellm/default on the proxy.';
export const PROXY_ALWAYS_NOTE =
  'Tool loops, subagents, compaction, and embeddings stay on the proxy even when the chat turn runs on a subscription.';
export const CHAIN_FALLBACK_NOTE =
  'A quota fallback is the next hop in the chat chain — the other subscription first, then litellm/default — not a jump straight to the LiteLLM default.';

/**
 * The LiteLLM alias `default` (gateway name `litellm/default`) is the last hop of the chat chain, after the
 * xAI and OpenAI subscriptions. Spend logs store the model name, not a separate "this was a fallback" flag,
 * so a request that asked for `default` counts here too.
 */
export const FALLBACK_NOTE =
  'Logged as the model name default (litellm/default). A request that asked for default and one that reached it after the chat chain ran out look the same. Fleet spend rows do not include model_group, so this share is not a confirmed fallback count.';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 86_400_000;

const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

export function isFallbackModel(model: string): boolean {
  return (
    model
      .trim()
      .toLowerCase()
      .replace(/^litellm\//, '') === 'default'
  );
}

export function formatUtcDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export function formatPct(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded.toFixed(0)}%` : `${rounded.toFixed(1)}%`;
}

/** Inclusive UTC dates from `since` through `until`. Empty when either timestamp is missing or unparseable. */
export function utcDayList(sinceIso: string | undefined, untilIso: string | undefined): string[] {
  if (!sinceIso || !untilIso) return [];
  const start = Date.parse(`${sinceIso.slice(0, 10)}T00:00:00Z`);
  const end = Date.parse(`${untilIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const days: string[] = [];
  for (let t = start; t <= end && days.length < 400; t += DAY_MS)
    days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

export interface DayPoint {
  day: string;
  spendUsd: number;
}

export interface Burn {
  usdPerDay: number | null;
  sampleDays: number;
  /** The open UTC day was left out of the mean because an earlier day exists. */
  partialDayExcluded: boolean;
  /** The window is a single UTC day, so the mean is that partial day. */
  onlyPartial: boolean;
  /** The day series was not loaded. A loaded series of zeros is not missing. */
  missing: boolean;
}

/**
 * Mean daily spend. The last UTC day of the window is still open, so it is left out when an earlier
 * day exists. Days with no rows count as zero. A one-day window uses that partial day and says so.
 */
export function burnOf(totals: Map<string, number> | null, windowDays: string[]): Burn {
  if (totals === null)
    return {
      usdPerDay: null,
      sampleDays: 0,
      partialDayExcluded: false,
      onlyPartial: false,
      missing: true,
    };
  if (windowDays.length === 0)
    return {
      usdPerDay: null,
      sampleDays: 0,
      partialDayExcluded: false,
      onlyPartial: false,
      missing: false,
    };
  const onlyPartial = windowDays.length === 1;
  const sample = onlyPartial ? windowDays : windowDays.slice(0, -1);
  const sum = sample.reduce((a, d) => a + (totals.get(d) ?? 0), 0);
  return {
    usdPerDay: round6(sum / sample.length),
    sampleDays: sample.length,
    partialDayExcluded: !onlyPartial,
    onlyPartial,
    missing: false,
  };
}

export function burnText(b: Burn): string {
  if (b.missing || b.usdPerDay == null) return '—';
  const base = `${formatUsd(b.usdPerDay)}/day`;
  if (b.onlyPartial) return `${base} (partial day)`;
  if (b.partialDayExcluded)
    return `${base} over ${b.sampleDays} complete day${b.sampleDays === 1 ? '' : 's'}`;
  return base;
}

export type ProjectedCap =
  | { kind: 'date'; iso: string }
  | { kind: 'over' }
  | { kind: 'after-reset'; reset: string }
  | { kind: 'no-burn' }
  | { kind: 'no-cap' }
  | { kind: 'unknown'; reason: string };

/**
 * When period spend, continuing at the complete-day burn, would reach the cap.
 * Compared with the budget reset so a cap that renews first is not reported as a hit.
 */
export function projectCap(
  cap: number | null,
  period: number | null,
  burn: Burn,
  untilIso: string | undefined,
  resetAt: string | null | undefined,
): ProjectedCap {
  if (cap == null) return { kind: 'no-cap' };
  if (period == null) return { kind: 'unknown', reason: 'Period spend was not read' };
  if (period >= cap) return { kind: 'over' };
  if (burn.missing || burn.usdPerDay == null)
    return { kind: 'unknown', reason: 'Daily spend was not loaded' };
  if (burn.usdPerDay <= 0) return { kind: 'no-burn' };
  const untilMs = untilIso ? Date.parse(untilIso) : NaN;
  if (!Number.isFinite(untilMs)) return { kind: 'unknown', reason: 'Window end is unknown' };
  const hitMs = untilMs + ((cap - period) / burn.usdPerDay) * DAY_MS;
  if (resetAt) {
    const resetMs = Date.parse(resetAt);
    if (Number.isFinite(resetMs) && hitMs >= resetMs)
      return { kind: 'after-reset', reset: new Date(resetMs).toISOString() };
  }
  return { kind: 'date', iso: new Date(hitMs).toISOString() };
}

export function projectedText(p: ProjectedCap): string {
  switch (p.kind) {
    case 'date':
      return formatUtcDate(p.iso);
    case 'over':
      return 'Already at the cap';
    case 'after-reset':
      return `After reset (${formatUtcDate(p.reset)})`;
    case 'no-burn':
      return 'No burn';
    case 'no-cap':
      return 'No cap';
    case 'unknown':
      return p.reason;
  }
}

export interface SpokeCost {
  slug: string;
  windowSpendUsd: number;
  requests: number;
  capUsd: number | null;
  /** Team cap when LiteLLM reported one, otherwise the fleet monthly budget (no period spend in that case). */
  capSource: 'team' | 'monthly' | null;
  periodSpendUsd: number | null;
  pctOfCap: number | null;
  alertPercent: number;
  resetAt: string | null;
  burn: Burn;
  /** One point per UTC day in the window, zero-filled. Empty when the series was not loaded. */
  daily: DayPoint[];
  projected: ProjectedCap;
  state: SpendState;
  /** Subscription providers on this tenant's chat chain. Percent and state only, never a dollar price. */
  subscriptions: SubscriptionProviderView[];
}

export interface NamedSpend {
  name: string;
  spendUsd: number;
  requests: number;
  fallback?: boolean;
}

export interface FallbackShare {
  fallbackUsd: number;
  otherUsd: number;
  totalUsd: number;
  /** fallback / total, or null when there is no hub-agents spend in the window. */
  share: number | null;
  models: NamedSpend[];
}

export interface HubCost {
  alias: string;
  /** Present when GET /api/llm/keys listed hub-agents. */
  keyFound: boolean;
  keySpendUsd: number | null;
  keyCapUsd: number | null;
  keyDuration: string | null;
  keyResetAt: string | null;
  teamSpendUsd: number | null;
  teamCapUsd: number | null;
  teamDuration: string | null;
  teamResetAt: string | null;
  /** Which figure the meter, burn and projection use. */
  basis: 'key' | 'team' | 'none';
  basisNote: string | null;
  meterSpendUsd: number | null;
  meterCapUsd: number | null;
  pctOfCap: number | null;
  burn: Burn;
  daily: DayPoint[];
  projected: ProjectedCap;
  byPersona: NamedSpend[];
  byModel: NamedSpend[];
  /** `key` is hub-agents groups; `tenant` is the whole hub tenant because those groups were empty. */
  breakdown: 'key' | 'tenant' | 'none';
  fallback: FallbackShare;
  /** The hub tenant's subscription providers on the chat chain. Percent and state only, never a dollar price. */
  subscriptions: SubscriptionProviderView[];
}

export interface CostStory {
  windowDays: string[];
  until: string | null;
  fleetDaily: DayPoint[];
  fleetBurn: Burn;
  windowSpendUsd: number;
  spokes: SpokeCost[];
  hub: HubCost;
}

export interface CostInputs {
  spend: FleetSpend | null;
  /** Null when the day series was not requested or failed. An empty array is a real zero. */
  days: FleetSpendDay[] | null;
  hubKeys: HubKeyRow[];
  hubSlug?: string;
  /** Per-tenant model sign-ins (`GET /api/tenants/:slug/model-auth`), keyed by slug, for the subscription waterfall. */
  modelAuth?: Record<string, ModelAuthTenant | null>;
  /** The hub tenant's own model sign-ins, when the caller already read them (the model-usage hub block). */
  hubModelAuth?: ModelAuthTenant | null;
}

function pct(spend: number | null, cap: number | null): number | null {
  if (spend == null || cap == null || !(cap > 0)) return null;
  return (spend / cap) * 100;
}

function dailyMap(
  days: FleetSpendDay[] | null,
  pred: (d: FleetSpendDay) => boolean,
): Map<string, number> | null {
  if (days === null) return null;
  const m = new Map<string, number>();
  for (const d of days) {
    if (!pred(d)) continue;
    m.set(d.day, (m.get(d.day) ?? 0) + d.spendUsd);
  }
  return m;
}

function fillDays(totals: Map<string, number> | null, windowDays: string[]): DayPoint[] {
  if (totals === null) return [];
  return windowDays.map((day) => ({ day, spendUsd: round6(totals.get(day) ?? 0) }));
}

function bucketList(
  bucket: Record<string, SpendBucket> | undefined,
  markFallback = false,
): NamedSpend[] {
  return Object.entries(bucket ?? {})
    .map(([name, b]) => ({
      name,
      spendUsd: b.spendUsd,
      requests: b.requests ?? 0,
      ...(markFallback ? { fallback: isFallbackModel(name) } : {}),
    }))
    .sort((a, b) => b.spendUsd - a.spendUsd);
}

function fallbackOf(models: NamedSpend[]): FallbackShare {
  let fallbackUsd = 0;
  let otherUsd = 0;
  for (const m of models) {
    if (m.fallback ?? isFallbackModel(m.name)) fallbackUsd += m.spendUsd;
    else otherUsd += m.spendUsd;
  }
  fallbackUsd = round6(fallbackUsd);
  otherUsd = round6(otherUsd);
  const totalUsd = round6(fallbackUsd + otherUsd);
  return {
    fallbackUsd,
    otherUsd,
    totalUsd,
    share: totalUsd > 0 ? fallbackUsd / totalUsd : null,
    models,
  };
}

function spokeOf(
  t: FleetSpend['tenants'][number],
  days: FleetSpendDay[] | null,
  windowDays: string[],
  until: string | undefined,
  auth?: ModelAuthTenant | null,
): SpokeCost {
  const teamCap = t.budget?.team?.maxBudget;
  const monthly = t.budget?.monthlyUsd;
  const capUsd =
    typeof teamCap === 'number' ? teamCap : typeof monthly === 'number' ? monthly : null;
  const capSource =
    typeof teamCap === 'number'
      ? ('team' as const)
      : typeof monthly === 'number'
        ? ('monthly' as const)
        : null;
  const periodSpendUsd = typeof t.budget?.team?.spend === 'number' ? t.budget.team.spend : null;
  const totals = dailyMap(days, (d) => d.tenant === t.slug);
  const burn = burnOf(totals, windowDays);
  return {
    slug: t.slug,
    windowSpendUsd: t.spendUsd,
    requests: t.requests ?? 0,
    capUsd,
    capSource,
    periodSpendUsd,
    pctOfCap: pct(periodSpendUsd, capUsd),
    alertPercent: t.budget?.alertPercent ?? 80,
    resetAt: t.budget?.team?.budgetResetAt ?? null,
    burn,
    daily: fillDays(totals, windowDays),
    projected: projectCap(capUsd, periodSpendUsd, burn, until, t.budget?.team?.budgetResetAt),
    state: spendState(t.budget),
    subscriptions: waterfallProviders(auth),
  };
}

function num(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function hubOf(input: CostInputs, windowDays: string[], until: string | undefined): HubCost {
  const hubSlug = input.hubSlug || 'hub';
  const tenants = input.spend?.tenants ?? [];
  const hub =
    tenants.find((t) => t.slug === hubSlug) ??
    tenants.find(
      (t) =>
        t.budget?.keys?.some((k) => k.alias === HUB_AGENTS_ALIAS) ||
        Boolean(t.byKey?.[HUB_AGENTS_ALIAS]),
    );
  const listed = input.hubKeys.find((k) => k.alias === HUB_AGENTS_ALIAS);
  const budgetKey = hub?.budget?.keys?.find((k) => k.alias === HUB_AGENTS_ALIAS);
  const keySpendUsd = num(listed?.spend) ?? num(budgetKey?.spend);
  const keyCapUsd = num(listed?.maxBudget) ?? num(budgetKey?.maxBudget);
  const keyDuration = listed?.budgetDuration ?? budgetKey?.budgetDuration ?? null;
  const keyResetAt = listed?.budgetResetAt ?? budgetKey?.budgetResetAt ?? null;
  const teamSpendUsd = num(hub?.budget?.team?.spend);
  const teamCapUsd = num(hub?.budget?.team?.maxBudget) ?? num(hub?.budget?.monthlyUsd);
  const teamDuration = hub?.budget?.team?.budgetDuration ?? hub?.budget?.budgetDuration ?? null;
  const teamResetAt = hub?.budget?.team?.budgetResetAt ?? null;

  let basis: HubCost['basis'] = 'none';
  let basisNote: string | null = null;
  let meterSpendUsd: number | null = null;
  let meterCapUsd: number | null = null;
  let resetAt: string | null = null;
  if (keyCapUsd != null && keySpendUsd != null) {
    basis = 'key';
    meterSpendUsd = keySpendUsd;
    meterCapUsd = keyCapUsd;
    resetAt = keyResetAt;
    basisNote = `hub-agents key spend against its own ${keyDuration ?? 'period'} cap.`;
  } else if (teamCapUsd != null && teamSpendUsd != null) {
    basis = 'team';
    meterSpendUsd = teamSpendUsd;
    meterCapUsd = teamCapUsd;
    resetAt = teamResetAt;
    basisNote =
      keyCapUsd == null
        ? 'hub-agents has no key cap. The meter is the hub team, which also includes the other hub keys.'
        : 'The hub-agents key cap is set but its period spend was not read. The meter is the hub team.';
  } else if (keySpendUsd != null && keyCapUsd == null) {
    basisNote = 'hub-agents has no key cap, and the hub team cap was not read.';
  }

  const groups = (input.spend?.groups ?? []).filter((g) => g.keyAlias === HUB_AGENTS_ALIAS);
  const namedPersona = Object.keys(hub?.byPersona ?? {}).some((k) => k && k !== 'unattributed');
  let byPersona: NamedSpend[];
  let byModel: NamedSpend[];
  let breakdown: HubCost['breakdown'];
  if (groups.length) {
    breakdown = 'key';
    // Tag daily activity fills tenant.byPersona while model groups stay unattributed. Prefer the named seats.
    byPersona = namedPersona ? bucketList(hub?.byPersona) : fold(groups, (g) => g.persona);
    byModel = fold(groups, (g) => g.model).map((m) => ({
      ...m,
      fallback: isFallbackModel(m.name),
    }));
  } else if (
    hub &&
    (Object.keys(hub.byModel ?? {}).length || Object.keys(hub.byPersona ?? {}).length)
  ) {
    breakdown = 'tenant';
    byPersona = bucketList(hub.byPersona);
    byModel = bucketList(hub.byModel, true);
  } else {
    breakdown = 'none';
    byPersona = [];
    byModel = [];
  }

  const dayPred =
    basis === 'team'
      ? (d: FleetSpendDay) => d.tenant === (hub?.slug ?? hubSlug)
      : (d: FleetSpendDay) => d.keyAlias === HUB_AGENTS_ALIAS;
  const totals = dailyMap(input.days, dayPred);
  const burn = burnOf(totals, windowDays);
  return {
    alias: HUB_AGENTS_ALIAS,
    keyFound: Boolean(listed || budgetKey),
    keySpendUsd,
    keyCapUsd,
    keyDuration,
    keyResetAt,
    teamSpendUsd,
    teamCapUsd,
    teamDuration,
    teamResetAt,
    basis,
    basisNote,
    meterSpendUsd,
    meterCapUsd,
    pctOfCap: pct(meterSpendUsd, meterCapUsd),
    burn,
    daily: fillDays(totals, windowDays),
    projected: projectCap(meterCapUsd, meterSpendUsd, burn, until, resetAt),
    byPersona,
    byModel,
    breakdown,
    fallback: fallbackOf(byModel),
    subscriptions: waterfallProviders(
      input.hubModelAuth ?? input.modelAuth?.[hub?.slug ?? hubSlug] ?? null,
    ),
  };
}

function fold(
  groups: NonNullable<FleetSpend['groups']>,
  nameOf: (g: NonNullable<FleetSpend['groups']>[number]) => string,
): NamedSpend[] {
  const m = new Map<string, NamedSpend>();
  for (const g of groups) {
    const name = nameOf(g) || UNATTRIBUTED;
    const b = m.get(name) ?? { name, spendUsd: 0, requests: 0 };
    b.spendUsd = round6(b.spendUsd + g.spendUsd);
    b.requests += g.requests ?? 0;
    m.set(name, b);
  }
  return [...m.values()].sort((a, b) => b.spendUsd - a.spendUsd);
}

export function buildCostStory(input: CostInputs): CostStory {
  const hubSlug = input.hubSlug || 'hub';
  const until = input.spend?.until ?? null;
  const observed = input.days ? [...new Set(input.days.map((d) => d.day))] : [];
  const windowDays = utcDayList(input.spend?.since, input.spend?.until);
  const days = windowDays.length ? windowDays : observed.sort();
  const fleetTotals = dailyMap(input.days, () => true);
  const tenants = input.spend?.tenants ?? [];
  return {
    windowDays: days,
    until,
    fleetDaily: fillDays(fleetTotals, days),
    fleetBurn: burnOf(fleetTotals, days),
    windowSpendUsd: round6(tenants.reduce((a, t) => a + (t.spendUsd || 0), 0)),
    spokes: tenants
      .filter((t) => t.slug !== hubSlug && t.slug !== UNATTRIBUTED)
      .map((t) => spokeOf(t, input.days, days, input.spend?.until, input.modelAuth?.[t.slug]))
      .sort(
        (a, b) => (b.pctOfCap ?? -1) - (a.pctOfCap ?? -1) || b.windowSpendUsd - a.windowSpendUsd,
      ),
    hub: hubOf(input, days, input.spend?.until),
  };
}

/** Top rows for a chart, with the rest folded into Other so a long tail stays readable. The full list stays in the table. */
export function topPlusOther(
  rows: NamedSpend[],
  limit: number,
): { name: string; spendUsd: number }[] {
  const sorted = [...rows].sort((a, b) => b.spendUsd - a.spendUsd);
  if (sorted.length <= limit) return sorted.map((r) => ({ name: r.name, spendUsd: r.spendUsd }));
  const head = sorted.slice(0, limit);
  const rest = sorted.slice(limit).reduce((a, r) => a + r.spendUsd, 0);
  return [
    ...head.map((r) => ({ name: r.name, spendUsd: r.spendUsd })),
    { name: 'Other', spendUsd: round6(rest) },
  ];
}
