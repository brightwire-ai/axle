'use client';

import { useEffect, useState } from 'react';
import { usePublicShareToken } from '@/components/dashboards/public-share-context';
import { fetchDataSourceRows } from '@/lib/dashboards/datasource';
import type { TablePanel } from '@/lib/dashboards/types';

function formatCell(
  value: unknown,
  format: 'text' | 'mono' | 'number' | 'percent' | 'usd' | undefined,
): string {
  if (value === null || value === undefined || value === '') return '—';
  if (format === 'percent') {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return `${n.toFixed(n % 1 === 0 ? 0 : 1)}%`;
  }
  if (format === 'usd') {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    if (n < 0.01) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(2)}`;
  }
  if (format === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return Number.isInteger(n) ? String(n) : n.toFixed(2);
  }
  return String(value);
}

export function TablePanelView({ panel }: { panel: TablePanel }) {
  const [rows, setRows] = useState<Record<string, unknown>[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const publicToken = usePublicShareToken();

  useEffect(() => {
    let cancelled = false;
    fetchDataSourceRows(panel.dataSource, publicToken ? { publicToken } : undefined)
      .then((r) => {
        if (!cancelled) setRows(r);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'query failed');
      });
    return () => {
      cancelled = true;
    };
  }, [panel.dataSource, publicToken]);

  if (error) {
    return (
      <div className="rounded bg-red-50 p-3 text-sm text-red-600">Data query failed: {error}</div>
    );
  }

  if (!rows) {
    return <div className="h-24 animate-pulse rounded bg-brand-surface-low" />;
  }

  if (rows.length === 0) {
    return (
      <div className="rounded bg-brand-surface-low p-4 text-xs text-brand-muted">
        {panel.emptyMessage ?? 'No rows.'}
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-[11px] font-semibold uppercase tracking-wider text-brand-muted">
            {panel.columns.map((c) => (
              <th key={c.field} className="px-2 py-2 whitespace-nowrap">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            <tr key={i} className="border-t border-brand-border/60 align-top">
              {panel.columns.map((c) => {
                const raw = row[c.field];
                const text = formatCell(raw, c.format);
                const mono =
                  c.format === 'mono' ||
                  c.format === 'usd' ||
                  c.format === 'number' ||
                  c.format === 'percent';
                return (
                  <td
                    key={c.field}
                    className={`px-2 py-2 text-brand-ink ${mono ? 'font-mono text-xs text-brand-ink-soft' : ''}`}
                  >
                    {text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
