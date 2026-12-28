/**
 * Content inventory logic (docs/plan/pulse-website-review-plan.md 2.4, WR10;
 * PRD F10, F17). Pure: the Control API read model supplies rows and states,
 * this decides which state leads, which links exist and how rows group.
 */

import type { WebsitePageGroup } from '../config';
import type {
  SiteInventoryRow,
  SiteInventoryState,
  SiteReviewInventory,
  SiteReviewStatus,
} from '../control-api-types';
import { formatWhen, routeUrl } from './format';

export const STATE_PRECEDENCE: SiteInventoryState[] = [
  'live',
  'dev',
  'pending-pr',
  'draft',
  'scheduled',
];
export const NOT_IN_DEV_BUILD = 'not in the current dev build';

export const STATE_LABELS: Record<SiteInventoryState, string> = {
  live: 'live',
  dev: 'on dev, awaiting promotion',
  'pending-pr': 'pending PR',
  draft: 'draft',
  scheduled: 'scheduled',
  'build-failed': 'build failed',
};

/** Leading state; build-failed only when nothing else is known; null = unknown. */
export function primaryState(states: SiteInventoryState[]): SiteInventoryState | null {
  for (const s of STATE_PRECEDENCE) if (states.includes(s)) return s;
  return states.includes('build-failed') ? 'build-failed' : null;
}

export interface RowLinks {
  prod: string | null;
  dev: string | null;
  pr: string | null;
}

/**
 * Links only where the page exists (the read model sends no URLs): production
 * for live rows; the dev build for live or dev rows unless the dev build is
 * still building it; the first open PR (`pendingPrs`) for the source review.
 */
export function rowLinks(row: SiteInventoryRow, status: SiteReviewStatus): RowLinks {
  const live = row.states.includes('live');
  const onDev = (live || row.states.includes('dev')) && !row.building;
  return {
    prod: live ? routeUrl(status.prod.url, row.route) : null,
    dev: onDev ? routeUrl(status.dev.url, row.route) : null,
    pr: row.pr?.url ?? row.prs.find((p) => p.url)?.url ?? null,
  };
}

/** Draft, pending and scheduled content the dev build does not contain (no preview offered). */
export function notInDevBuild(row: SiteInventoryRow): boolean {
  const p = primaryState(row.states);
  return p === 'pending-pr' || p === 'draft' || p === 'scheduled';
}

/** F17: never "will publish automatically" unless the builder says when it rebuilds. */
export function scheduleNote(row: SiteInventoryRow, status: SiteReviewStatus): string | null {
  if (!row.states.includes('scheduled')) return null;
  const when = row.pubDate ? formatWhen(row.pubDate) : 'a future date';
  const next = status.dev.manifest?.nextScheduledAt;
  return next
    ? `scheduled for ${when}; the dev build rebuilds at ${formatWhen(next)}`
    : `scheduled for ${when}; requires a rebuild`;
}

export interface InventoryTab {
  id: string;
  label: string;
  collection?: string;
  group?: WebsitePageGroup;
}

const BASE_TABS: InventoryTab[] = [
  { id: 'pages', label: 'Pages', collection: 'pages' },
  { id: 'blog', label: 'Blog', collection: 'blog' },
  { id: 'newsletter', label: 'Newsletter', collection: 'newsletter' },
];

export function inventoryTabs(
  inv: SiteReviewInventory,
  groups: WebsitePageGroup[],
): InventoryTab[] {
  const tabs = [...BASE_TABS];
  if (inv.collections.includes('docs'))
    tabs.push({ id: 'docs', label: 'Docs', collection: 'docs' });
  for (const g of groups) tabs.push({ id: `group:${g.id}`, label: g.label, group: g });
  return tabs;
}

/** Content-repo glob: `**` spans folders, `*` stays within one segment. */
export function globMatch(glob: string, path: string): boolean {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
    } else if (ch === '*') re += '[^/]*';
    else re += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(path);
}

export function rowsForTab(inv: SiteReviewInventory, tab: InventoryTab): SiteInventoryRow[] {
  const rows = tab.group
    ? // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      inv.rows.filter((r) => r.groups.includes(tab.group!.id) || globMatch(tab.group!.glob, r.path))
    : inv.rows.filter((r) => r.collection === tab.collection);
  return [...rows].sort((a, b) => (a.route ?? a.path).localeCompare(b.route ?? b.path));
}
