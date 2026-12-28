import { ageHours, type HubClientOptions, type HubResult, hubClient } from './control-api';
import { type FleetModel, type FleetStatus, loadFleet } from './fleet';
import { tileNotice } from './notices';
import { type FleetProjects, loadProjects } from './projects';
import { loadQueue, type QueueModel } from './queue';
import { type FleetSpend, loadSpend, type SpendModel, spendState } from './spend';
import { monthSummary, parseSpendRows, SPEND_ROWS_PATH } from './spend-trends';

/**
 * Hub "Today" home (`/` in hub mode; hub-pulse plan section 3): what is waiting on the operator, whether the fleet
 * is healthy and what it costs, at a glance. Built only from the existing page loaders, read in parallel; every tile
 * degrades on its own with a plain-language notice instead of a scope name.
 */

/** Telemetry older than this is stale. */
export const STALE_HOURS = 2;
/** Needs-human rows shown on the tile. */
export const WAITING_TOP = 3;

/** A tile's data, or a plain-language reason it is missing. */
export type Tile<T> = { ok: true; data: T } | { ok: false; notice: string };

export interface WaitingTile {
  needsHuman: Tile<{
    count: number;
    oldestHours: number | null;
    top: { id: string; slug: string; kind: string; ageHours: number | null }[];
  }>;
  breakglass: Tile<{ open: number }>;
  tickets: Tile<{ open: number; oldestOpenHours: number | null }>;
}

export interface FleetProblem {
  slug: string;
  reasons: string[];
}
export interface FleetTile {
  total: number;
  healthy: number;
  problems: FleetProblem[];
  hubProblems: { component: string; reasons: string[] }[];
  partial: string | null;
}

export interface SpendTile {
  spend24h: number | null;
  spend7d: number | null;
  /** Month to date (calendar month, UTC) and its projection to month end (lib/hub/spend-trends.ts); null when not read. */
  mtd: number | null;
  projectedMonthEnd: number | null;
  /** Why month to date is missing or partial; null when it is complete or was not attempted. */
  monthNote: string | null;
  hardStop: string[];
  softAlert: string[];
  /** Tenants whose budget state the Control API could not determine (only when the loader exposes it). */
  unknown: string[];
  partial: string | null;
}

export interface ProjectsTile {
  stalled: number;
  waitingOnHuman: number;
  overCap: number;
  boards: number;
  tenantsUnavailable: number;
}

export type TodayModule = 'queue' | 'fleet' | 'spend' | 'projects';

export interface TodayModel {
  /** Read time (ms); the "As of" stamp and every age are relative to it. */
  now: number;
  /** Enabled hub modules when filtered; omitted preserves all four tiles. */
  enabledModules?: readonly string[];
  waiting: WaitingTile;
  fleet: Tile<FleetTile>;
  spend: Tile<SpendTile>;
  projects: Tile<ProjectsTile>;
}

/** True when a Today tile's module is enabled (omitted list = all four tiles enabled). */
export function isTodayModuleEnabled(
  mod: TodayModule,
  enabledModules?: readonly string[],
): boolean {
  if (enabledModules === undefined) return true;
  return enabledModules.some((m) => m.toLowerCase() === mod);
}

/** Generic Today header subtitle tailored to the enabled hub modules. */
export function todaySubtitle(enabledModules?: readonly string[]): string {
  if (enabledModules === undefined) {
    return 'What is waiting on you, fleet health and cost at a glance.';
  }
  const hasQueue = isTodayModuleEnabled('queue', enabledModules);
  const hasFleet = isTodayModuleEnabled('fleet', enabledModules);
  const hasSpend = isTodayModuleEnabled('spend', enabledModules);
  const hasProjects = isTodayModuleEnabled('projects', enabledModules);
  if (hasQueue && hasFleet && hasSpend) {
    return 'What is waiting on you, fleet health and cost at a glance.';
  }
  const parts: string[] = [];
  if (hasQueue) parts.push('what is waiting on you');
  if (hasFleet) parts.push('fleet health');
  if (hasSpend) parts.push('cost');
  if (hasProjects) parts.push('projects');
  if (parts.length === 0) return 'Hub operations at a glance.';
  const joined =
    parts.length === 1
      ? parts[0]
      : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)} at a glance.`;
}

/** Turn a refused read into words for the operator (the wording lives in lib/hub/notices.ts). */
export const plainNotice = tileNotice;

const fail = (
  what: string,
  r: { status: number; notice: string },
  admin: boolean,
): { ok: false; notice: string } => ({ ok: false, notice: plainNotice(what, r, admin) });

export function waitingTile(q: QueueModel, admin: boolean): WaitingTile {
  const nh = q.needsHuman;
  return {
    needsHuman: nh.ok
      ? {
          ok: true,
          data: {
            count: nh.data.length,
            // loadQueue sorts oldest first.
            oldestHours: nh.data.length ? ageHours(nh.data[0].createdAt, q.now) : null,
            top: nh.data.slice(0, WAITING_TOP).map((r) => ({
              id: String(r.id),
              slug: String(r.slug ?? ''),
              kind: String(r.kind ?? ''),
              ageHours: ageHours(r.createdAt, q.now),
            })),
          },
        }
      : fail('Requests', nh, admin),
    breakglass: q.breakglass.ok
      ? { ok: true, data: { open: q.breakglass.data.length } }
      : fail('Break-glass windows', q.breakglass, admin),
    tickets: q.tickets.ok
      ? {
          ok: true,
          data: {
            open: q.tickets.data.metrics.open,
            oldestOpenHours: q.tickets.data.metrics.oldestOpenHours,
          },
        }
      : fail('Support tickets', q.tickets, admin),
  };
}

const lc = (s: string | null | undefined) => (s ?? '').toLowerCase();
const DOWN_HEALTH = new Set(['down', 'error', 'failed', 'critical', 'unhealthy', 'missing']);
const WARN_HEALTH = new Set(['degraded', 'warning']);
const RETIRED = new Set(['retired', 'decommissioned']);

function argoReasons(
  argo: { sync?: string | null; health?: string | null } | null | undefined,
): string[] {
  if (!argo) return [];
  const out: string[] = [];
  const health = lc(argo.health);
  if (health === 'degraded' || health === 'missing') out.push(`Argo ${health}`);
  if (lc(argo.sync) === 'outofsync') out.push('Argo out of sync');
  return out;
}

function statusTile(status: FleetStatus, now: number): FleetTile {
  const tenants = status.tenants.filter((t) => !RETIRED.has(lc(t.status)));
  const problems: FleetProblem[] = [];
  for (const t of tenants) {
    const reasons: string[] = [];
    const tel = t.telemetry;
    const health = lc(tel?.health);
    if (DOWN_HEALTH.has(health)) reasons.push('down');
    else if (WARN_HEALTH.has(health)) reasons.push('degraded');
    const age =
      typeof tel?.ageSeconds === 'number' ? tel.ageSeconds / 3600 : ageHours(tel?.reportedAt, now);
    if (!tel || age === null) reasons.push('never reported');
    else if (age > STALE_HOURS) reasons.push('telemetry stale');
    const layers = tel?.driftLayers?.length ? ` (${tel.driftLayers.join(', ')})` : '';
    if (tel?.drift || tel?.expectedDrift || t.pack?.drift || t.chart?.drift)
      reasons.push(`drifted${layers}`);
    reasons.push(...argoReasons(t.argo));
    if (reasons.length) problems.push({ slug: t.slug, reasons });
  }
  const hubProblems = status.hub.flatMap((h) => {
    const reasons = argoReasons(h.argo);
    if (h.probe && h.probe.ok === false) reasons.push('probe failing');
    return reasons.length ? [{ component: h.component, reasons }] : [];
  });
  const unavailable = Object.keys(status.unavailable ?? {});
  return {
    total: tenants.length,
    healthy: tenants.length - problems.length,
    problems,
    hubProblems,
    partial: unavailable.length ? `Partly available: no ${unavailable.join(', ')} data.` : null,
  };
}

export function fleetTile(model: FleetModel, admin: boolean, now = Date.now()): Tile<FleetTile> {
  if (model.source === 'status') return { ok: true, data: statusTile(model.status, now) };
  if (model.source === 'none')
    return {
      ok: false,
      notice: `Fleet health unavailable — ${admin ? 'the Control API did not return fleet data. Sign in again if it repeats.' : 'sign in as a hub admin, or check the Control API.'}`,
    };
  const problems: FleetProblem[] = [];
  for (const r of model.rows) {
    const reasons: string[] = [];
    const health = lc(r.health);
    if (r.telemetryError) reasons.push('telemetry unavailable');
    else {
      if (DOWN_HEALTH.has(health)) reasons.push('down');
      else if (WARN_HEALTH.has(health)) reasons.push('degraded');
      const age = ageHours(r.reportedAt, now);
      if (age === null) reasons.push('never reported');
      else if (age > STALE_HOURS) reasons.push('telemetry stale');
      if (r.drift) reasons.push('drifted');
    }
    if (reasons.length) problems.push({ slug: r.slug, reasons });
  }
  return {
    ok: true,
    data: {
      total: model.rows.length,
      healthy: model.rows.length - problems.length,
      problems,
      hubProblems: [],
      partial: 'Argo, pins and hub components are not shown: the full fleet status is unavailable.',
    },
  };
}

const sumSpend = (s: FleetSpend) =>
  s.tenants.reduce((n, t) => n + (Number.isFinite(t.spendUsd) ? t.spendUsd : 0), 0);

/** Month to date for the Today tile: a summary, a reason it is missing, or null when it was not attempted. */
export type MonthRead =
  | { ok: true; mtd: number; projected: number | null; partialFrom: string | null }
  | { ok: false; note: string }
  | null;

/**
 * The 30 d daily rows for month to date, read only when the 24 h answer came from LiteLLM's daily aggregates: on the
 * spend-log fallback a 30 d read is a capped 30-day log walk (the 2026-10-07 OOM), so the tile skips it.
 */
export async function loadMonth(
  day: SpendModel,
  opts: HubClientOptions,
  now: number,
): Promise<MonthRead> {
  if (!day.spend.ok) return null;
  if (day.spend.data.source !== 'aggregate') {
    return day.spend.data.source === 'spend-logs'
      ? {
          ok: false,
          note: 'Month to date is skipped while LiteLLM daily aggregates are unavailable.',
        }
      : null;
  }
  const res = await hubClient({ ...opts, timeoutMs: opts.timeoutMs ?? 20_000 }).read<unknown>(
    SPEND_ROWS_PATH,
    { scope: 'fleet:read' },
  );
  const rows = res.ok ? parseSpendRows(res.data) : null;
  if (!rows) return { ok: false, note: 'Month to date is unavailable right now.' };
  // The 30 d window starts 29 days back; only on the 31st of a long month does the month start before it.
  const windowStart = new Date(now - 29 * 86_400_000).toISOString().slice(0, 10);
  const s = monthSummary(rows, now, windowStart);
  return {
    ok: true,
    mtd: s.mtdUsd,
    projected: s.projectedUsd,
    partialFrom: s.mtdPartial ? windowStart : null,
  };
}

export function spendTile(
  day: SpendModel,
  week: SpendModel | null,
  admin: boolean,
  month: MonthRead = null,
): Tile<SpendTile> {
  if (!day.spend.ok && !week?.spend.ok)
    return fail('Spend', week && !week.spend.ok ? week.spend : day.spend, admin);
  // Budget flags are per budget period (team spend), not per window: read them from whichever answer arrived.
  const flags = week?.spend.ok ? week.spend.data : day.spend.ok ? day.spend.data : null;
  const hardStop: string[] = [];
  const softAlert: string[] = [];
  const unknown: string[] = [];
  for (const t of flags?.tenants ?? []) {
    // spendState may grow an "unknown" state; compare as text so either shape works.
    const state = String(spendState(t.budget));
    if (state === 'hard-stop') hardStop.push(t.slug);
    else if (state === 'soft-alert') softAlert.push(t.slug);
    else if (state === 'unknown') unknown.push(t.slug);
  }
  const missing = [!day.spend.ok ? '24 h' : null, week && !week.spend.ok ? '7 d' : null].filter(
    Boolean,
  );
  const unavailable = Object.keys({
    ...(day.spend.ok ? day.spend.data.unavailable : {}),
    ...(week?.spend.ok ? week.spend.data.unavailable : {}),
  });
  const partial = [
    missing.length ? `The ${missing.join(' and ')} total is unavailable.` : '',
    unavailable.length ? `Partly available: no ${unavailable.join(', ')} data.` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return {
    ok: true,
    data: {
      spend24h: day.spend.ok ? sumSpend(day.spend.data) : null,
      spend7d: week?.spend.ok ? sumSpend(week.spend.data) : null,
      mtd: month?.ok ? month.mtd : null,
      projectedMonthEnd: month?.ok ? month.projected : null,
      monthNote: !month
        ? null
        : month.ok
          ? month.partialFrom
            ? `Month to date counts from ${month.partialFrom}.`
            : null
          : month.note,
      hardStop,
      softAlert,
      unknown,
      partial: partial || null,
    },
  };
}

export function projectsTile(p: HubResult<FleetProjects>, admin: boolean): Tile<ProjectsTile> {
  if (!p.ok) return fail('Projects', p, admin);
  const out: ProjectsTile = {
    stalled: 0,
    waitingOnHuman: 0,
    overCap: 0,
    boards: 0,
    tenantsUnavailable: 0,
  };
  for (const t of p.data.tenants) {
    if (t.unavailable) out.tenantsUnavailable += 1;
    for (const b of t.boards) {
      out.boards += 1;
      out.stalled += b.stalled ?? 0;
      out.waitingOnHuman += b.waitingOnHuman ?? 0;
      if (b.overCap) out.overCap += 1;
    }
  }
  return { ok: true, data: out };
}

const DISABLED_TILE = { ok: false as const, notice: 'Module disabled.' };
const DISABLED_WAITING: WaitingTile = {
  needsHuman: DISABLED_TILE,
  breakglass: DISABLED_TILE,
  tickets: DISABLED_TILE,
};

/**
 * The Today model: the enabled Queue, Fleet, Spend (24 h) and Projects loaders in parallel. The 7 d total stays on
 * /spend: a 7 d walk of LiteLLM spend logs on every 120 s refresh was the heaviest Control API read (2026-10-07 OOM).
 * Month to date (HP19) adds one 30 d rows read after the 24 h answer, and only when that answer came from the
 * daily aggregates (loadMonth). When `enabledModules` is omitted, all four tiles are fetched.
 */
export async function loadToday(
  opts: HubClientOptions & {
    admin?: boolean;
    now?: number;
    enabledModules?: readonly string[];
  } = {},
): Promise<TodayModel> {
  const now = opts.now ?? Date.now();
  const admin = Boolean(opts.admin);
  const mods = opts.enabledModules;
  const wantQueue = isTodayModuleEnabled('queue', mods);
  const wantFleet = isTodayModuleEnabled('fleet', mods);
  const wantSpend = isTodayModuleEnabled('spend', mods);
  const wantProjects = isTodayModuleEnabled('projects', mods);

  const [waiting, fleet, spend, projects] = await Promise.all([
    wantQueue
      ? loadQueue({ ...opts, now }).then((q) => waitingTile(q, admin))
      : Promise.resolve(DISABLED_WAITING),
    wantFleet
      ? loadFleet(opts).then((f) => fleetTile(f, admin, now))
      : Promise.resolve(DISABLED_TILE),
    wantSpend
      ? loadSpend('24h', opts).then(async (d) =>
          spendTile(d, null, admin, await loadMonth(d, opts, now)),
        )
      : Promise.resolve(DISABLED_TILE),
    wantProjects
      ? loadProjects(opts).then((p) => projectsTile(p, admin))
      : Promise.resolve(DISABLED_TILE),
  ]);
  return {
    now,
    ...(mods !== undefined ? { enabledModules: [...mods] } : {}),
    waiting,
    fleet,
    spend,
    projects,
  };
}
