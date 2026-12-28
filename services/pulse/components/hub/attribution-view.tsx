'use client';

import { useMemo, useState } from 'react';
import {
  type AttributionDataset,
  type AttributionDimension,
  formatCostPerMillion,
  formatExactInt,
  formatTokens,
  formatUsd,
} from '@/lib/hub/model-usage-analytics';
import type { SpendWindow } from '@/lib/hub/spend';
import { cn } from '@/lib/utils';

const DIMENSIONS: readonly {
  id: AttributionDimension;
  label: string;
  icon: string;
  csvTable?: 'tenants' | 'models' | 'keys' | 'personas' | 'jobs' | 'users';
  guardrailKind?: 'spoke' | 'agent' | 'job' | 'user';
}[] = [
  {
    id: 'tenants',
    label: 'Workspaces',
    icon: 'domain',
    csvTable: 'tenants',
    guardrailKind: 'spoke',
  },
  { id: 'providers', label: 'Providers', icon: 'hub' },
  { id: 'models', label: 'Models', icon: 'neurology', csvTable: 'models' },
  {
    id: 'personas',
    label: 'Agents / Personas',
    icon: 'smart_toy',
    csvTable: 'personas',
    guardrailKind: 'agent',
  },
  { id: 'jobs', label: 'Scheduled Jobs', icon: 'schedule', csvTable: 'jobs', guardrailKind: 'job' },
  {
    id: 'users',
    label: 'Human End-Users',
    icon: 'person',
    csvTable: 'users',
    guardrailKind: 'user',
  },
  { id: 'keys', label: 'Virtual Keys', icon: 'key', csvTable: 'keys' },
];

type SortKey = 'spend' | 'tokens' | 'requests' | 'unit';

export function AttributionView({
  window,
  dataset,
  isAdmin,
}: {
  window: SpendWindow;
  dataset: AttributionDataset;
  isAdmin: boolean;
}) {
  const [dimension, setDimension] = useState<AttributionDimension>('providers');
  const [tenantFilter, setTenantFilter] = useState<string>('all');
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [query, setQuery] = useState<string>('');
  const [sortBy, setSortBy] = useState<SortKey>('spend');

  const dimMeta = DIMENSIONS.find((d) => d.id === dimension) ?? DIMENSIONS[0];

  const filtered = useMemo(() => {
    const rawRows = dataset.byDimension[dimension] ?? [];
    const q = query.trim().toLowerCase();
    return rawRows
      .filter((r) => {
        if (dimension !== 'providers' && tenantFilter !== 'all' && r.tenant !== tenantFilter)
          return false;
        if (
          (dimension === 'models' || dimension === 'providers') &&
          providerFilter !== 'all' &&
          r.provider !== providerFilter
        )
          return false;
        if (
          q &&
          !r.label.toLowerCase().includes(q) &&
          !r.tenant.toLowerCase().includes(q) &&
          !(r.provider ?? '').toLowerCase().includes(q) &&
          !(r.secondary ?? '').toLowerCase().includes(q)
        )
          return false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === 'tokens') return b.tokens - a.tokens || b.spendUsd - a.spendUsd;
        if (sortBy === 'requests') return b.requests - a.requests || b.spendUsd - a.spendUsd;
        if (sortBy === 'unit')
          return (b.costPer1M ?? -1) - (a.costPer1M ?? -1) || b.spendUsd - a.spendUsd;
        return b.spendUsd - a.spendUsd || a.label.localeCompare(b.label);
      });
  }, [dataset.byDimension, dimension, tenantFilter, providerFilter, query, sortBy]);

  const totals = useMemo(() => {
    const spend = filtered.reduce((s, r) => s + r.spendUsd, 0);
    const tokens = filtered.reduce((s, r) => s + r.tokens, 0);
    const requests = filtered.reduce((s, r) => s + r.requests, 0);
    return { spend, tokens, requests };
  }, [filtered]);

  const exportHref = dimMeta.csvTable
    ? `/api/hub/export/spend?window=${encodeURIComponent(window)}&table=${dimMeta.csvTable}`
    : null;

  return (
    <div className="space-y-6">
      {/* Dimension selector strip */}
      <div role="tablist" aria-label="Attribution dimensions" className="flex flex-wrap gap-2">
        {DIMENSIONS.map((d) => {
          const count = dataset.byDimension[d.id]?.length ?? 0;
          const active = d.id === dimension;
          return (
            <button
              key={d.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setDimension(d.id)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-sm font-semibold transition-colors',
                active
                  ? 'border-brand-purple bg-brand-purple text-white shadow-brand-sm'
                  : 'border-brand-border bg-white text-brand-ink hover:border-brand-purple-mid hover:bg-brand-surface-low',
              )}
            >
              <span className="material-symbol text-base" aria-hidden>
                {d.icon}
              </span>
              {d.label}
              <span
                className={cn(
                  'rounded-full px-1.5 py-0.5 text-[11px] tabular-nums',
                  active ? 'bg-white/20 text-white' : 'bg-brand-surface-mid text-brand-ink-soft',
                )}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Filter & Export toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-brand-border bg-white p-4 shadow-brand-sm">
        <div className="flex flex-wrap items-center gap-3">
          {dimension !== 'providers' ? (
            <label className="flex items-center gap-1.5 text-xs font-semibold text-brand-ink-soft">
              Workspace
              <select
                value={tenantFilter}
                onChange={(e) => setTenantFilter(e.target.value)}
                className="rounded-lg border border-brand-border bg-brand-surface-low px-2.5 py-1.5 text-xs font-medium text-brand-ink"
              >
                <option value="all">All workspaces ({dataset.tenants.length})</option>
                {dataset.tenants.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {dimension === 'models' || dimension === 'providers' ? (
            <label className="flex items-center gap-1.5 text-xs font-semibold text-brand-ink-soft">
              Provider
              <select
                value={providerFilter}
                onChange={(e) => setProviderFilter(e.target.value)}
                className="rounded-lg border border-brand-border bg-brand-surface-low px-2.5 py-1.5 text-xs font-medium text-brand-ink"
              >
                <option value="all">All providers ({dataset.providers.length})</option>
                {dataset.providers.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <label className="flex items-center gap-1.5 text-xs font-semibold text-brand-ink-soft">
            Sort
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              className="rounded-lg border border-brand-border bg-brand-surface-low px-2.5 py-1.5 text-xs font-medium text-brand-ink"
            >
              <option value="spend">Spend (highest)</option>
              <option value="tokens">Tokens (highest)</option>
              <option value="requests">Requests (highest)</option>
              <option value="unit">Cost / 1M tokens</option>
            </select>
          </label>

          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name, model, agent, job, user…"
            aria-label="Filter attribution rows"
            className="w-60 rounded-lg border border-brand-border bg-brand-surface-low px-3 py-1.5 text-xs text-brand-ink placeholder:text-brand-muted"
          />
        </div>

        <div className="flex items-center gap-3">
          {exportHref ? (
            <a
              href={exportHref}
              download
              className="touch-target inline-flex items-center gap-1 rounded-full border border-brand-purple px-3.5 py-1.5 text-xs font-semibold text-brand-purple hover:bg-brand-purple hover:text-white"
            >
              <span className="material-symbol text-sm" aria-hidden>
                download
              </span>
              Export {dimMeta.label} CSV
            </a>
          ) : null}
        </div>
      </div>

      {/* Summary Bar */}
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-brand-border bg-white p-3.5">
          <dt className="text-xs text-brand-ink-soft">Filtered spend</dt>
          <dd className="mt-0.5 text-lg font-extrabold text-brand-purple tabular-nums">
            {formatUsd(totals.spend)}
          </dd>
        </div>
        <div className="rounded-xl border border-brand-border bg-white p-3.5">
          <dt className="text-xs text-brand-ink-soft">Filtered tokens</dt>
          <dd className="mt-0.5 text-lg font-extrabold text-brand-purple tabular-nums">
            {formatTokens(totals.tokens)}
          </dd>
        </div>
        <div className="rounded-xl border border-brand-border bg-white p-3.5">
          <dt className="text-xs text-brand-ink-soft">Blended unit cost</dt>
          <dd className="mt-0.5 text-lg font-extrabold text-brand-purple tabular-nums">
            {formatCostPerMillion(totals.spend, totals.tokens)}
          </dd>
        </div>
        <div className="rounded-xl border border-brand-border bg-white p-3.5">
          <dt className="text-xs text-brand-ink-soft">Agent attribution coverage</dt>
          <dd className="mt-0.5 text-lg font-extrabold text-brand-purple tabular-nums">
            {dataset.attributedSpendPct != null ? `${dataset.attributedSpendPct.toFixed(0)}%` : '—'}
          </dd>
        </div>
      </dl>

      {/* Main Attribution Table */}
      <div className="overflow-x-auto rounded-2xl border border-brand-border bg-white shadow-brand-sm">
        <table className="w-full text-left text-sm">
          <caption className="border-b border-brand-border bg-brand-surface-low px-4 py-3 text-left font-bold text-brand-purple">
            {dimMeta.label} breakdown ({filtered.length} row{filtered.length === 1 ? '' : 's'})
          </caption>
          <thead className="bg-brand-surface-low/60 text-xs uppercase tracking-wide text-brand-ink-soft">
            <tr>
              {dimension !== 'providers' && dimension !== 'tenants' ? (
                <th scope="col" className="px-4 py-3">
                  Workspace
                </th>
              ) : null}
              <th scope="col" className="px-4 py-3">
                {dimMeta.label.replace(/s$/, '')}
              </th>
              <th scope="col" className="px-4 py-3">
                Spend &amp; Share
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Tokens
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                Requests
              </th>
              <th scope="col" className="px-4 py-3 text-right">
                $/1M Tokens
              </th>
              {isAdmin && dimMeta.guardrailKind ? (
                <th scope="col" className="px-4 py-3 text-right">
                  Guardrail
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr className="border-t border-brand-border">
                <td colSpan={7} className="px-4 py-8 text-center text-sm text-brand-ink-soft">
                  No matching {dimMeta.label.toLowerCase()} in this window.
                </td>
              </tr>
            ) : (
              filtered.map((r) => {
                const canCap =
                  isAdmin &&
                  dimMeta.guardrailKind &&
                  r.tenant !== 'unattributed' &&
                  !r.label.startsWith('Unattributed');
                const capHref = canCap
                  ? `/model-usage/budgets?target=${encodeURIComponent(r.tenant)}&kind=${dimMeta.guardrailKind}${
                      dimMeta.guardrailKind !== 'spoke'
                        ? `&principal=${encodeURIComponent(r.label)}`
                        : ''
                    }`
                  : null;
                return (
                  <tr
                    key={r.id}
                    className="border-t border-brand-border hover:bg-brand-surface-low/40"
                  >
                    {dimension !== 'providers' && dimension !== 'tenants' ? (
                      <td className="px-4 py-3 font-semibold text-brand-ink">{r.tenant}</td>
                    ) : null}
                    <th scope="row" className="px-4 py-3 font-semibold text-brand-purple">
                      <div className="break-all">{r.label}</div>
                      {r.secondary ? (
                        <span className="block text-xs font-normal text-brand-ink-soft">
                          {r.secondary}
                        </span>
                      ) : null}
                    </th>
                    <td className="min-w-44 px-4 py-3 tabular-nums">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-semibold text-brand-ink">
                          {formatUsd(r.spendUsd)}
                        </span>
                        <span className="text-xs text-brand-ink-soft">
                          {r.sharePct.toFixed(1)}%
                        </span>
                      </div>
                      <div
                        aria-hidden
                        className="mt-1 h-1.5 w-full rounded-full bg-brand-surface-mid"
                      >
                        <div
                          className="h-1.5 rounded-full bg-brand-purple"
                          style={{ width: `${Math.min(Math.max(r.sharePct, 1), 100)}%` }}
                        />
                      </div>
                    </td>
                    <td
                      className="px-4 py-3 text-right tabular-nums"
                      title={r.tokens > 0 ? `${formatExactInt(r.tokens)} tokens` : undefined}
                    >
                      <span className="font-medium text-brand-ink">
                        {r.tokens > 0 ? formatTokens(r.tokens) : '—'}
                      </span>
                      {r.promptTokens > 0 || r.completionTokens > 0 ? (
                        <span className="block text-[11px] text-brand-ink-soft">
                          {formatTokens(r.promptTokens)} in / {formatTokens(r.completionTokens)} out
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {formatExactInt(r.requests)}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-brand-ink-soft">
                      {formatCostPerMillion(r.spendUsd, r.tokens)}
                    </td>
                    {isAdmin && dimMeta.guardrailKind ? (
                      <td className="px-4 py-3 text-right">
                        {capHref ? (
                          <a
                            href={capHref}
                            className="inline-flex items-center gap-1 rounded-full border border-brand-border bg-white px-2.5 py-1 text-xs font-semibold text-brand-purple hover:border-brand-purple hover:bg-brand-purple hover:text-white"
                          >
                            Set cap
                          </a>
                        ) : (
                          <span className="text-xs text-brand-muted">—</span>
                        )}
                      </td>
                    ) : null}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Attribution clarity note */}
      <p
        role="note"
        className="rounded-xl border border-brand-border bg-brand-surface-low p-3.5 text-xs text-brand-ink-soft"
      >
        <strong className="text-brand-ink">Attribution methodology:</strong> Workspace attribution
        is enforced by hub-minted virtual keys (a spoke cannot reassign spend across tenants). Agent
        personas, scheduled jobs, and human end-users come from verified request tags (
        <code>agent:</code>, <code>job:</code>, <code>human:</code>). Requests without an agent tag
        appear as unattributed.
      </p>
    </div>
  );
}
