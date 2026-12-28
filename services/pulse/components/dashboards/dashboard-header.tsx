'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import type { DashboardListItem } from '@/lib/dashboards/store';

type PublicListItem = {
  token: string;
  title: string;
  section: string;
  id: string;
  mintedAt?: string;
};

const PUBLIC_TOOLTIP = 'World-readable — anyone with the link can view, no login required.';

/**
 * Header for a single dashboard view: breadcrumb + back link, a visibility
 * badge (Shared / Private draft / Public), and a switcher dropdown to jump
 * between dashboards the user can see.
 *
 * Public link lifecycle (mint/revoke) is admin/agent-only and managed from
 * the Dashboards Manager Public tab — not from this header.
 */
export function DashboardHeader({
  section,
  id,
  title,
  visibility,
  isAdmin = false,
  viewerOnly = false,
}: {
  section: string;
  id: string;
  title: string;
  visibility: 'shared' | 'private';
  isAdmin?: boolean;
  /** Scoped single-path render session: skip switcher list fetch and Link prefetches to avoid 403s. */
  viewerOnly?: boolean;
}) {
  const router = useRouter();
  const [items, setItems] = useState<DashboardListItem[]>([]);
  const [publicItems, setPublicItems] = useState<PublicListItem[]>([]);

  useEffect(() => {
    if (viewerOnly) return;
    fetch('/api/dashboards/list')
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((d) => setItems(d.items || []))
      .catch(() => setItems([]));
  }, [viewerOnly]);

  useEffect(() => {
    if (!isAdmin) {
      setPublicItems([]);
      return;
    }
    let cancelled = false;
    fetch('/api/dashboards/public/list')
      .then(async (r) => {
        if (r.status === 404 || r.status === 403 || r.status === 401) {
          return { items: [] as PublicListItem[] };
        }
        if (!r.ok) return { items: [] as PublicListItem[] };
        return r.json() as Promise<{ items?: PublicListItem[] }>;
      })
      .then((d) => {
        if (!cancelled) setPublicItems(d.items || []);
      })
      .catch(() => {
        if (!cancelled) setPublicItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const activePublic = useMemo(
    () => publicItems.find((p) => p.section === section && p.id === id) || null,
    [publicItems, section, id],
  );

  // Non-admins still need the Public badge when a world-readable link is live.
  // List is admin-gated above; for non-admin we infer nothing extra (badge only
  // when isAdmin and list says so). Shared viewers may not see Public unless
  // the parent passes enough context — keep prior admin-only list behavior.
  const showPublicBadge = Boolean(activePublic);

  const onSwitch = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const v = e.target.value;
    if (v) router.push(v);
  };

  const current = `/dashboards/${section}/${id}?v=${visibility}`;
  const shared = items.filter((i) => i.visibility === 'shared');
  const priv = items.filter((i) => i.visibility === 'private');

  const badge = showPublicBadge ? (
    <span
      title={PUBLIC_TOOLTIP}
      className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900 ring-1 ring-amber-300"
    >
      Public
    </span>
  ) : (
    <span
      className={
        'rounded-full px-2.5 py-0.5 text-xs font-semibold ' +
        (visibility === 'shared'
          ? 'bg-brand-purple/10 text-brand-purple'
          : 'bg-brand-gold/15 text-brand-gold-deep')
      }
      title={
        visibility === 'shared'
          ? 'Visible to signed-in users on this spoke'
          : 'Private draft — only you can see this'
      }
    >
      {visibility === 'shared' ? 'Shared' : 'Private draft'}
    </span>
  );

  return (
    <div className="space-y-3">
      {/* Breadcrumb + back */}
      <div className="flex flex-wrap items-center gap-2 text-sm text-brand-muted">
        <Link
          href="/dashboards"
          prefetch={viewerOnly ? false : undefined}
          className="touch-target flex items-center gap-1 font-medium text-brand-purple hover:underline"
        >
          <span className="material-symbol text-base">arrow_back</span>
          Dashboards
        </Link>
        <span className="text-brand-border">/</span>
        <Link
          href={`/dashboards?section=${section}`}
          prefetch={viewerOnly ? false : undefined}
          className="touch-target hover:underline"
        >
          {section}
        </Link>
        <span className="text-brand-border">/</span>
        <span className="text-brand-ink-soft">{title}</span>
      </div>

      {/* Title row: badge + switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold text-brand-ink">{title}</h1>
          {badge}
          {showPublicBadge ? (
            <span className="text-xs font-medium text-amber-800" title={PUBLIC_TOOLTIP}>
              World-readable link active
            </span>
          ) : null}
        </div>

        {items.length > 1 ? (
          <label className="flex items-center gap-2 text-sm text-brand-muted">
            <span className="material-symbol text-base">swap_horiz</span>
            <select
              value={current}
              onChange={onSwitch}
              className="touch-target rounded-lg border border-brand-border bg-brand-surface px-3 py-1.5 text-sm font-medium text-brand-ink"
            >
              {shared.length > 0 && (
                <optgroup label="Shared">
                  {shared.map((d) => (
                    <option
                      key={`s-${d.section}-${d.id}`}
                      value={`/dashboards/${d.section}/${d.id}?v=shared`}
                    >
                      {d.title}
                    </option>
                  ))}
                </optgroup>
              )}
              {priv.length > 0 && (
                <optgroup label="My Drafts (Private)">
                  {priv.map((d) => (
                    <option
                      key={`p-${d.section}-${d.id}`}
                      value={`/dashboards/${d.section}/${d.id}?v=private`}
                    >
                      {d.title}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        ) : null}
      </div>
    </div>
  );
}
