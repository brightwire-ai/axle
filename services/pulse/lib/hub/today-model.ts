/**
 * Client-safe Today types and display helpers. Loaders stay in today.ts so a
 * timer refresh can re-render TodayView without bundling the Control API client.
 */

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
