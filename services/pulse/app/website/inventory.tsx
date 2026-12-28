'use client';

import { useEffect, useMemo, useState } from 'react';
import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import type { PodStatus } from '@/components/status-badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { WebsitePageGroup } from '@/lib/config';
import type {
  SiteInventoryRow,
  SiteInventoryState,
  SiteReviewInventory,
  SiteReviewStatus,
} from '@/lib/control-api-types';
import { cn } from '@/lib/utils';
import {
  inventoryTabs,
  NOT_IN_DEV_BUILD,
  notInDevBuild,
  primaryState,
  rowLinks,
  rowsForTab,
  STATE_LABELS,
  scheduleNote,
} from '@/lib/website/inventory';
import { Badge, ExtLink, Panel, readJson } from './ui';

const STATE_BADGE: Record<SiteInventoryState, PodStatus> = {
  live: 'healthy',
  dev: 'degraded',
  'pending-pr': 'unknown',
  draft: 'unknown',
  scheduled: 'unknown',
  'build-failed': 'down',
};

type StateFilter = 'all' | 'dev' | 'live' | 'draft-scheduled' | 'pending-pr';

const FILTERS: Array<{ id: StateFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'dev', label: 'Updated on Dev' },
  { id: 'live', label: 'Live' },
  { id: 'draft-scheduled', label: 'Draft / Scheduled' },
  { id: 'pending-pr', label: 'In PR' },
];

function matchesFilter(row: SiteInventoryRow, filter: StateFilter, query: string): boolean {
  if (filter !== 'all') {
    const p = primaryState(row.states);
    if (filter === 'draft-scheduled') {
      if (p !== 'draft' && p !== 'scheduled') return false;
    } else if (p !== filter) {
      return false;
    }
  }
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    (row.title ?? '').toLowerCase().includes(q) ||
    (row.route ?? '').toLowerCase().includes(q) ||
    row.path.toLowerCase().includes(q)
  );
}

const INVENTORY_COLUMNS = [
  'Route',
  'Title and source',
  'Type',
  'Author or PR',
  'State',
  'Open',
] as const;

function renderInventoryRow(row: SiteInventoryRow, status: SiteReviewStatus) {
  const p = primaryState(row.states);
  const links = rowLinks(row, status);
  const schedule = scheduleNote(row, status);
  return (
    <tr key={row.path} className={rowCls}>
      <th scope="row" className={`${cell} font-mono text-xs font-normal`}>
        {row.route ?? <span className="text-brand-muted">no route</span>}
      </th>
      <td className={cell}>
        <div className="font-medium text-brand-ink">
          {row.title ?? <span className="text-brand-muted">untitled</span>}
          {row.titleSource === 'heuristic' && (
            <span className="ml-2 text-[10px] font-normal uppercase text-brand-muted">
              title inferred
            </span>
          )}
        </div>
        <div className="font-mono text-[11px] text-brand-muted">{row.path}</div>
      </td>
      <td className={`${cell} text-xs text-brand-ink-soft`}>{row.type ?? row.collection}</td>
      <td className={`${cell} text-xs`}>
        {row.pr ? (
          row.pr.url ? (
            <ExtLink href={row.pr.url}>{row.pr.number ? `PR #${row.pr.number}` : 'PR'}</ExtLink>
          ) : (
            `PR #${row.pr.number ?? '?'}`
          )
        ) : (
          (row.author ?? '')
        )}
      </td>
      <td className={cell}>
        <div className="flex flex-wrap items-center gap-1">
          {p ? (
            <Badge status={STATE_BADGE[p]} label={STATE_LABELS[p]} />
          ) : (
            <span className="text-xs text-brand-muted">unknown</span>
          )}
          {p !== 'build-failed' && row.states.includes('build-failed') && (
            <Badge status="down" label="build failed" />
          )}
        </div>
        {notInDevBuild(row) && (
          <div className="mt-1 text-[11px] text-brand-muted">{NOT_IN_DEV_BUILD}</div>
        )}
        {row.building && (
          <div className="mt-1 text-[11px] text-brand-muted">
            on main; the dev build is picking it up
          </div>
        )}
        {schedule && <div className="mt-1 text-[11px] text-brand-muted">{schedule}</div>}
      </td>
      <td className={`${cell} text-xs`}>
        <div className="flex flex-col gap-0.5">
          {links.prod && <ExtLink href={links.prod}>Production</ExtLink>}
          {links.dev && <ExtLink href={links.dev}>Dev</ExtLink>}
        </div>
      </td>
    </tr>
  );
}

/** Presentational inventory: one tab per collection (Docs when present), then each page group. */
export function InventoryView({
  inventory,
  status,
  pageGroups,
  initialTab = 'pages',
}: {
  inventory: SiteReviewInventory;
  status: SiteReviewStatus;
  pageGroups: WebsitePageGroup[];
  initialTab?: string;
}) {
  const tabs = inventoryTabs(inventory, pageGroups);
  return (
    <Tabs defaultValue={tabs.some((t) => t.id === initialTab) ? initialTab : tabs[0].id}>
      <TabsList>
        {tabs.map((t) => (
          <TabsTrigger key={t.id} value={t.id}>
            {t.label} <span className="text-xs opacity-70">{rowsForTab(inventory, t).length}</span>
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((t) => {
        const rows = rowsForTab(inventory, t);
        return (
          <TabsContent key={t.id} value={t.id} className="mt-3">
            {rows.length ? (
              <StackTable
                caption={`${t.label} content and state`}
                captionSrOnly
                columns={INVENTORY_COLUMNS}
                count={rows.length}
                empty={`No ${t.label.toLowerCase()} content found.`}
              >
                {rows.map((r) => renderInventoryRow(r, status))}
              </StackTable>
            ) : (
              <Notice>No {t.label.toLowerCase()} content found.</Notice>
            )}
          </TabsContent>
        );
      })}
    </Tabs>
  );
}

/** Message for a failed inventory load: a timeout (502 from the BFF) reads as "took too long", others keep the reason. */
export function inventoryLoadError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e ?? '');
  if (/\b50[24]\b/.test(msg) || /abort|timed? ?out/i.test(msg))
    return 'The content list took too long to load. The Control API is reading the content repository; try again in a moment.';
  return msg.replace(/^Control API:\s*/, '') || 'Could not load the content inventory.';
}

/** Lazy-loaded inventory panel with search and status filter pills (#2508). */
export function InventoryPanel({
  status,
  pageGroups,
  initialError = null,
}: {
  status: SiteReviewStatus;
  pageGroups: WebsitePageGroup[];
  initialError?: string | null;
}) {
  const [inventory, setInventory] = useState<SiteReviewInventory | null>(null);
  const [error, setError] = useState<string | null>(initialError);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StateFilter>('all');

  useEffect(() => {
    if (initialError && attempt === 0) return;
    let cancelled = false;
    setError(null);
    fetch('/api/website/inventory', { cache: 'no-store' })
      .then((r) => readJson<{ inventory?: SiteReviewInventory }>(r))
      .then((b) => !cancelled && setInventory(b.inventory ?? { rows: [], collections: [] }))
      .catch((e) => !cancelled && setError(inventoryLoadError(e)));
    return () => {
      cancelled = true;
    };
  }, [attempt, initialError]);

  const filtered = useMemo(() => {
    if (!inventory) return null;
    if (filter === 'all' && !query.trim()) return inventory;
    return {
      collections: inventory.collections,
      rows: inventory.rows.filter((r) => matchesFilter(r, filter, query)),
    };
  }, [inventory, filter, query]);

  return (
    <Panel title="Pages and content" id="inventory">
      {error ? (
        <div className="flex flex-wrap items-center gap-3">
          <Notice role="alert" tone="error" notice={error} className="flex-1" />
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            className="touch-target rounded-full border border-brand-border px-4 py-1.5 text-sm font-semibold text-brand-purple hover:bg-brand-surface-mid"
          >
            Retry
          </button>
        </div>
      ) : filtered ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <label className="min-w-[200px] flex-1">
              <span className="sr-only">Search pages and content</span>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by title, URL, or file path…"
                className="touch-target w-full rounded-full border border-brand-border bg-brand-surface px-4 py-1.5 text-sm text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40"
              />
            </label>
            <fieldset
              className="flex flex-wrap items-center gap-1.5 border-0 p-0"
              aria-label="Filter by state"
            >
              {FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={filter === f.id}
                  onClick={() => setFilter(f.id)}
                  className={cn(
                    'touch-target rounded-full px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40',
                    filter === f.id
                      ? 'bg-brand-purple text-brand-surface'
                      : 'border border-brand-border bg-brand-surface text-brand-ink-soft hover:text-brand-purple',
                  )}
                >
                  {f.label}
                </button>
              ))}
            </fieldset>
          </div>
          <InventoryView inventory={filtered} status={status} pageGroups={pageGroups} />
        </div>
      ) : (
        <p className="text-sm text-brand-muted">Loading content…</p>
      )}
    </Panel>
  );
}
