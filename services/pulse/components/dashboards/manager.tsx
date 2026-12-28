'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { Notice } from '@/components/shared/pulse-ui';
import { Button } from '@/components/ui/button';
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
 * Dashboard management screen: lists dashboards grouped by section, with a
 * shared/private filter. Authoring happens via an agent (chat), so this screen
 * is browse/open + the "new dashboard" action points users at the agent.
 *
 * Default is private — nothing here implies public-by-default. Admins may see
 * a Public pill on cards that currently have an active world-readable link,
 * and manage lifecycle (copy / unpublish) on the Public tab. Minting stays
 * agent/API-only.
 */
export function DashboardManager({
  isAdmin,
  initialData,
  initialError = null,
}: {
  isAdmin: boolean;
  /** Server-loaded dashboard inventory; avoids a blank loading state on SSR/initial render. */
  initialData?: { items: DashboardListItem[]; sections: string[] };
  /** Plain error notice when the server-side load failed. */
  initialError?: string | null;
}) {
  const hasInitial = initialData !== undefined || initialError !== null;
  const [items, setItems] = useState<DashboardListItem[]>(initialData?.items ?? []);
  const [sections, setSections] = useState<string[]>(initialData?.sections ?? []);
  const [tab, setTab] = useState<'shared' | 'private' | 'public'>('shared');
  const [loading, setLoading] = useState(!hasInitial);
  const [error, setError] = useState<string | null>(initialError);
  const [publicKeys, setPublicKeys] = useState<Set<string>>(new Set());
  const [publicItems, setPublicItems] = useState<PublicListItem[]>([]);
  const [publicLoading, setPublicLoading] = useState(isAdmin);

  useEffect(() => {
    if (hasInitial) return;
    fetch('/api/dashboards/list')
      .then(async (r) => {
        if (!r.ok) {
          const body = (await r.json().catch(() => null)) as { error?: string } | null;
          if (r.status === 401) throw new Error('Session expired: sign in again');
          if (r.status === 403) {
            throw new Error(
              body?.error || 'Forbidden: this session does not have permission to list dashboards.',
            );
          }
          throw new Error(body?.error || `Could not load dashboards (HTTP ${r.status}).`);
        }
        return r.json();
      })
      .then((d) => {
        setItems(d.items || []);
        setSections(d.sections || []);
      })
      .catch((e) =>
        setError(e instanceof Error && e.message ? e.message : 'Could not load dashboards.'),
      )
      .finally(() => setLoading(false));
  }, [hasInitial]);

  const refreshPublic = useCallback(async () => {
    if (!isAdmin) {
      setPublicKeys(new Set());
      setPublicItems([]);
      setPublicLoading(false);
      return;
    }
    setPublicLoading(true);
    try {
      const r = await fetch('/api/dashboards/public/list');
      if (r.status === 404 || r.status === 403 || r.status === 401) {
        setPublicItems([]);
        setPublicKeys(new Set());
        return;
      }
      if (!r.ok) {
        // Non-fatal for the manager list — cards still render without Public pills.
        setPublicItems([]);
        setPublicKeys(new Set());
        return;
      }
      const d = (await r.json()) as { items?: PublicListItem[] };
      const list = d.items || [];
      setPublicItems(list);
      setPublicKeys(new Set(list.map((p) => `${p.section}/${p.id}`)));
    } catch {
      setPublicKeys(new Set());
      setPublicItems([]);
    } finally {
      setPublicLoading(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    void refreshPublic();
  }, [refreshPublic]);

  const filtered = items.filter((i) => i.visibility === tab);
  const bySection = sections
    .map((s) => ({ section: s, items: filtered.filter((i) => i.section === s) }))
    .filter((g) => g.items.length > 0);

  const publicCount = useMemo(() => publicKeys.size, [publicKeys]);
  // Casey 2026-08-20: Platform card only on Shared tab, below Models section — never above filter tabs.
  const showPlatformCard = false;

  // biome-ignore lint/correctness/useExhaustiveDependencies: hook dependency list is existing behavior
  const sharedListBody = useMemo(() => {
    type Row =
      | { kind: 'section'; section: string; items: DashboardListItem[] }
      | { kind: 'platform' };

    const rows: Row[] = bySection.map((g) => ({
      kind: 'section' as const,
      section: g.section,
      items: g.items,
    }));

    if (!showPlatformCard) return rows;

    const isModels = (s: string) => {
      const k = s.trim().toLowerCase();
      return k === 'models' || k === 'model';
    };
    const modelsIdx = rows.findIndex((r) => r.kind === 'section' && isModels(r.section));
    if (modelsIdx >= 0) {
      rows.splice(modelsIdx + 1, 0, { kind: 'platform' });
      return rows;
    }
    const financeIdx = rows.findIndex(
      (r) => r.kind === 'section' && r.section.trim().toLowerCase() === 'finance',
    );
    if (financeIdx >= 0) {
      rows.splice(financeIdx, 0, { kind: 'platform' });
      return rows;
    }
    rows.push({ kind: 'platform' });
    return rows;
  }, [bySection, showPlatformCard]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-brand-ink">Dashboards</h1>
          <p className="text-sm text-brand-muted">
            Agent-built data dashboards. New dashboards default to{' '}
            <span className="font-medium text-brand-ink-soft">private</span>. Ask the assistant to
            create or edit one.
            {isAdmin && publicCount > 0 ? (
              <span className="ml-1">
                ({publicCount} public link{publicCount === 1 ? '' : 's'} active on this spoke.)
              </span>
            ) : null}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {(['shared', 'private', ...(isAdmin ? (['public'] as const) : [])] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={
              'touch-target rounded-lg px-3 py-1.5 text-sm font-medium ' +
              (tab === t
                ? t === 'public'
                  ? 'bg-amber-500 text-white'
                  : 'bg-brand-purple text-white'
                : 'border border-brand-border text-brand-ink-soft hover:bg-brand-surface-low')
            }
          >
            {t === 'shared'
              ? 'Shared'
              : t === 'private'
                ? 'My Drafts (Private)'
                : `Public${publicCount > 0 ? ` (${publicCount})` : ''}`}
          </button>
        ))}
      </div>

      {tab === 'public' ? (
        <PublicTab
          items={publicItems}
          loading={loading || publicLoading}
          onRevoked={() => void refreshPublic()}
        />
      ) : loading ? (
        <div className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-6 text-sm text-brand-muted">
          Loading dashboards…
        </div>
      ) : error ? (
        <Notice role="alert" tone="error" notice={error} />
      ) : bySection.length === 0 && !showPlatformCard ? (
        <Notice data-testid="dashboards-empty-state">
          No {tab === 'shared' ? 'shared' : 'private'} dashboards yet.{' '}
          {tab === 'shared' && !isAdmin
            ? 'Ask an admin or the assistant to publish one for signed-in users.'
            : 'Ask the assistant to build one for you. Drafts stay private until shared.'}
        </Notice>
      ) : (
        <div className="space-y-6">
          {sharedListBody.map((row) => {
            if (row.kind === 'platform') {
              return null;
            }
            return (
              <section key={row.section} className="space-y-2">
                <h2 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
                  {row.section}
                </h2>
                <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  {row.items.map((d) => {
                    const isPublic = publicKeys.has(`${d.section}/${d.id}`);
                    return (
                      <Link
                        key={`${d.visibility}/${d.section}/${d.id}`}
                        href={`/dashboards/${d.section}/${d.id}?v=${d.visibility}`}
                        className="touch-target block rounded-[var(--radius-card)] border border-brand-border bg-brand-surface p-4 shadow-[var(--shadow-brand-sm)] transition hover:border-brand-purple"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="material-symbol text-brand-purple">monitoring</span>
                            <span className="font-semibold text-brand-ink">{d.title}</span>
                          </div>
                          <div className="flex shrink-0 flex-col items-end gap-1">
                            <span
                              className={
                                'rounded-full px-2 py-0.5 text-[10px] font-semibold ' +
                                (d.visibility === 'shared'
                                  ? 'bg-brand-purple/10 text-brand-purple'
                                  : 'bg-brand-gold/15 text-brand-gold-deep')
                              }
                            >
                              {d.visibility === 'shared' ? 'Shared' : 'Private'}
                            </span>
                            {d.schema === 'pulse.dashboard.v2' ? (
                              <span
                                className="rounded-full bg-brand-surface-mid px-2 py-0.5 text-[10px] font-semibold text-brand-ink-soft"
                                title="Dashboard document (pulse.dashboard.v2), rendered as HTML on the server"
                              >
                                Document
                              </span>
                            ) : null}
                            {d.builtIn ? (
                              <span
                                className="rounded-full bg-brand-surface-mid px-2 py-0.5 text-[10px] font-semibold text-brand-ink-soft"
                                title="Built-in hub dashboard (upload a bucket copy to override)"
                              >
                                Built-in
                              </span>
                            ) : null}
                            {isPublic ? (
                              <span
                                className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900 ring-1 ring-amber-300"
                                title={PUBLIC_TOOLTIP}
                              >
                                Public
                              </span>
                            ) : null}
                          </div>
                        </div>
                        {d.updatedAt ? (
                          <div className="mt-2 text-xs text-brand-muted">
                            Updated {new Date(d.updatedAt).toLocaleDateString()}
                          </div>
                        ) : null}
                      </Link>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Public tab (admin-only): inventory of live world-readable dashboards.
 * Copy link + Unpublish (revoke). Minting is agent/API-only — not self-serve UI.
 */
function PublicTab({
  items,
  loading,
  onRevoked,
}: {
  items: PublicListItem[];
  loading: boolean;
  onRevoked: () => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [revokeToken, setRevokeToken] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';

  const pending = revokeToken ? items.find((p) => p.token === revokeToken) || null : null;

  async function handleRevoke() {
    if (!revokeToken) return;
    setRevokeError(null);
    const r = await fetch('/api/dashboards/public/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: revokeToken }),
    });
    const body = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) {
      throw new Error(body.error || `HTTP ${r.status}`);
    }
    setRevokeToken(null);
    onRevoked();
  }

  if (loading) {
    return <div className="h-24 animate-pulse rounded-[var(--radius-card)] bg-brand-surface-low" />;
  }

  if (items.length === 0) {
    return (
      <Notice tone="warn">
        No public dashboards. Public links are{' '}
        <span className="font-semibold">world-readable (no login)</span> and are minted by an admin
        or agent on request — there is no self-serve publish control. Default stays private.
      </Notice>
    );
  }

  return (
    <div className="space-y-3">
      <Notice tone="warn">
        These dashboards are <strong>world-readable</strong> — anyone with the link can view them
        with no login. Use <strong>Unpublish</strong> here to revoke a link. New public links are
        minted by admin/agent only.
      </Notice>
      {revokeError ? <Notice role="alert" tone="error" notice={revokeError} /> : null}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {items.map((p) => {
          const url = `${origin}/public/d/${p.token}`;
          return (
            <div
              key={p.token}
              className="min-w-0 rounded-[var(--radius-card)] border border-amber-300 bg-brand-surface p-4 shadow-[var(--shadow-brand-sm)]"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="material-symbol text-amber-600">public</span>
                  <span className="truncate font-semibold text-brand-ink">{p.title}</span>
                </div>
                <span
                  className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-900 ring-1 ring-amber-300"
                  title={PUBLIC_TOOLTIP}
                >
                  Public
                </span>
              </div>
              <div className="mt-1 break-words text-xs text-brand-muted">
                {p.section}/{p.id}
                {p.mintedAt ? ` · since ${new Date(p.mintedAt).toLocaleDateString()}` : ''}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="touch-target inline-flex max-w-full basis-full items-center overflow-hidden text-xs font-medium text-brand-purple hover:underline md:min-w-0 lg:basis-auto lg:flex-1"
                >
                  <span className="min-w-0 flex-1 truncate">{url}</span>
                </a>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="touch-target"
                  onClick={() => {
                    void navigator.clipboard?.writeText(url);
                    setCopied(p.token);
                    setTimeout(() => setCopied(null), 1500);
                  }}
                >
                  <span className="material-symbol text-base">content_copy</span>
                  {copied === p.token ? 'Copied' : 'Copy'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="touch-target"
                  onClick={() => {
                    setRevokeError(null);
                    setRevokeToken(p.token);
                  }}
                >
                  <span className="material-symbol text-base">link_off</span>
                  Unpublish
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      <ConfirmDialog
        open={Boolean(revokeToken)}
        onOpenChange={(open) => {
          if (!open) setRevokeToken(null);
        }}
        title="Unpublish public link?"
        description={
          pending
            ? `The world-readable URL for “${pending.title}” will stop working immediately. Signed-in Shared/Private access is unchanged. A new link can be minted later by an admin or agent.`
            : 'The world-readable URL will stop working immediately. Signed-in Shared/Private access is unchanged.'
        }
        confirmLabel="Unpublish"
        cancelLabel="Keep public"
        tone="destructive"
        icon="link_off"
        onConfirm={async () => {
          try {
            await handleRevoke();
          } catch (e) {
            setRevokeError(e instanceof Error ? e.message : 'Unpublish failed');
            throw e;
          }
        }}
      />
    </div>
  );
}
