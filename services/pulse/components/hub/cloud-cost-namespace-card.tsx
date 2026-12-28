'use client';

import { type ReactNode, useState } from 'react';
import { BarChartView, themeFromBrand } from '@/components/dashboards/v2/charts';
import type { PodStatus } from '@/components/status-badge';
import type { CloudCostAllocationRow, CloudCostBucket } from '@/lib/hub/cloud-cost';
import { formatUsd } from '@/lib/hub/model-usage-analytics';
import { cell, ExportLink, HubTable, rowCls, StateBadge } from './hub-ui';

const THEME = themeFromBrand('#331956', 'light');

const ALLOCATION_COLUMNS = ['Namespace / owner', 'Method', 'Spend', 'Share'];
const RAW_NAMESPACE_COLUMNS = ['Namespace / owner', 'Spend', 'Share'];

const KIND_TONE: Record<CloudCostAllocationRow['kind'], PodStatus> = {
  direct: 'healthy',
  'usage-share': 'degraded',
  overhead: 'unknown',
};

export function ChartFrame({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <figure className="dv2-block dv2-frame dv2-frame-chart">
      <figcaption className="dv2-block-head">
        <h3>{title}</h3>
        {subtitle ? <p>{subtitle}</p> : null}
      </figcaption>
      {children}
    </figure>
  );
}

export function CloudCostNamespaceCard({
  title,
  hint,
  rawChartRows,
  rawRows,
  allocationRows,
  allocationChartRows,
  allocationSpreadRows,
  allocationSpreadChartRows,
  exportHref,
}: {
  title: string;
  hint: string;
  rawChartRows: { namespace: string; spend_usd: number }[];
  rawRows: CloudCostBucket[];
  allocationRows: CloudCostAllocationRow[];
  allocationChartRows: { namespace: string; spend_usd: number }[];
  allocationSpreadRows: CloudCostAllocationRow[];
  allocationSpreadChartRows: { namespace: string; spend_usd: number }[];
  exportHref: string;
}) {
  const hasAllocation = allocationRows.length > 0;
  const [mode, setMode] = useState<'allocated' | 'raw'>(hasAllocation ? 'allocated' : 'raw');
  const [spreadOverhead, setSpreadOverhead] = useState(false);

  const showAllocated = hasAllocation && mode === 'allocated';
  const activeAlloc = spreadOverhead ? allocationSpreadRows : allocationRows;
  const activeChartRows = showAllocated
    ? spreadOverhead
      ? allocationSpreadChartRows
      : allocationChartRows
    : rawChartRows;
  const subtitle = showAllocated
    ? spreadOverhead
      ? 'Allocated by direct resource, usage share, and GKE-proportional overhead.'
      : 'Allocated by direct resource, usage share, and named overhead buckets.'
    : hint;

  return (
    <div className="space-y-3">
      {hasAllocation ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <fieldset
            className="m-0 inline-flex rounded-md border border-brand-line bg-white p-0.5"
            aria-label="Namespace view mode"
          >
            <button
              type="button"
              onClick={() => setMode('allocated')}
              aria-pressed={showAllocated}
              className={`rounded px-2.5 py-1 font-medium transition ${
                showAllocated
                  ? 'bg-brand-purple text-white'
                  : 'text-brand-ink-soft hover:text-brand-ink'
              }`}
            >
              Allocated
            </button>
            <button
              type="button"
              onClick={() => setMode('raw')}
              aria-pressed={!showAllocated}
              className={`rounded px-2.5 py-1 font-medium transition ${
                !showAllocated
                  ? 'bg-brand-purple text-white'
                  : 'text-brand-ink-soft hover:text-brand-ink'
              }`}
            >
              Raw labels
            </button>
          </fieldset>
          {showAllocated ? (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-brand-ink-soft">
              <input
                type="checkbox"
                checked={spreadOverhead}
                onChange={(e) => setSpreadOverhead(e.target.checked)}
                className="rounded border-brand-line accent-brand-purple"
              />
              <span>Spread overhead</span>
            </label>
          ) : null}
        </div>
      ) : null}

      <ChartFrame title={title} subtitle={subtitle}>
        <BarChartView
          rows={activeChartRows}
          spec={{
            kind: 'bar',
            x: 'namespace',
            y: 'spend_usd',
            orient: 'horizontal',
            format: 'usd',
            labels: 'ends',
          }}
          theme={THEME}
        />
      </ChartFrame>

      {showAllocated ? (
        <HubTable
          columns={ALLOCATION_COLUMNS}
          caption={`${title} (allocated)`}
          count={activeAlloc.length}
          empty="No allocated spend rows."
        >
          {activeAlloc.map((r) => (
            <tr key={`${r.owner}/${r.kind}`} className={rowCls}>
              <td className={`${cell} font-medium text-brand-ink`}>{r.owner}</td>
              <td className={cell}>
                <StateBadge tone={KIND_TONE[r.kind]} label={r.kind} />
              </td>
              <td className={`${cell} tabular-nums`}>{formatUsd(r.cost_usd)}</td>
              <td className={`${cell} tabular-nums text-brand-ink-soft`}>
                {r.share_pct.toFixed(1)}%
              </td>
            </tr>
          ))}
        </HubTable>
      ) : (
        <HubTable
          columns={RAW_NAMESPACE_COLUMNS}
          caption={`${title} (raw labels)`}
          count={rawRows.length}
          empty="No namespace spend rows."
        >
          {rawRows.map((r) => (
            <tr key={r.name} className={rowCls}>
              <td className={`${cell} font-medium text-brand-ink`}>{r.name}</td>
              <td className={`${cell} tabular-nums`}>{formatUsd(r.costUsd)}</td>
              <td className={`${cell} tabular-nums text-brand-ink-soft`}>
                {r.sharePct.toFixed(1)}%
              </td>
            </tr>
          ))}
        </HubTable>
      )}

      <ExportLink href={exportHref} label="Export spend by namespace (CSV)" />
    </div>
  );
}
