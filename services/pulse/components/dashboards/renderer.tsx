'use client';

import { type CSSProperties, useEffect, useState } from 'react';
import { clampGrid, DEFAULT_COLS, panelPlacementStyle } from '@/lib/dashboards/layout';
import type { DashboardSpec, WeatherDemoData } from '@/lib/dashboards/types';
import { HtmlKioskPanelView } from './panels/html-kiosk-panel';
import { KpiPanelView } from './panels/kpi-panel';
import { MarkdownPanelView, PanelDescriptionView } from './panels/markdown-panel';
import { TablePanelView } from './panels/table-panel';
import { VegaPanelView } from './panels/vega-panel';

/**
 * Dashboard renderer. Packs panels into layout.cols (default 12).
 *
 * md+ placement: grid-column / grid-row from clamped (x,y,w,h).
 * <md: stack full-width in document order (see globals.css `.dashboard-grid`).
 *
 * Data: legacy panels may bind to ONE demo payload via `dataUrl`; v2 KPI and
 * named dataSource panels resolve through their structured dataset query API.
 * Public pages provide the share token through panel context, so the same
 * renderer is safe on both authenticated and token-gated paths.
 */
export function DashboardRenderer({
  spec,
  dataUrl,
  hideTitle,
}: {
  spec: DashboardSpec;
  dataUrl?: string;
  hideTitle?: boolean;
}) {
  const [data, setData] = useState<WeatherDemoData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!dataUrl) return;
    fetch(dataUrl)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json()).error || `HTTP ${r.status}`);
        return r.json();
      })
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : 'load failed'));
  }, [dataUrl]);

  const cols =
    spec.layout && typeof spec.layout.cols === 'number' && spec.layout.cols > 0
      ? spec.layout.cols
      : DEFAULT_COLS;

  return (
    <div className="dashboard-root space-y-4">
      {!hideTitle ? (
        <div className="dashboard-header-block">
          <h1 className="text-xl font-bold tracking-tight text-brand-ink sm:text-2xl">
            {spec.title}
          </h1>
          {data?.location ? (
            <p className="mt-0.5 text-xs text-brand-muted sm:text-sm">
              {data.location}
              {data.fetchedAt ? ` · updated ${new Date(data.fetchedAt).toLocaleString()}` : ''}
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div className="rounded-[var(--radius-card)] border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700">
          Failed to load data: {error}
        </div>
      ) : null}

      <div
        className="dashboard-grid"
        style={{
          // Drive column count from layout.cols (default 12).
          ['--dashboard-cols' as string]: String(cols),
        }}
      >
        {spec.panels.map((panel) => {
          const { grid } = clampGrid(panel.grid, cols);
          const placement = panelPlacementStyle(grid);

          const isKiosk = panel.type === 'html-kiosk';
          return (
            <div
              key={panel.id}
              className={
                isKiosk
                  ? 'dashboard-panel dashboard-panel-kiosk p-0'
                  : 'dashboard-panel rounded-[var(--radius-card)] border border-brand-border bg-brand-surface shadow-[var(--shadow-brand-sm)]'
              }
              style={placement as CSSProperties}
              data-grid-x={grid.x}
              data-grid-y={grid.y}
              data-grid-w={grid.w}
              data-grid-h={grid.h}
            >
              {panel.title && !isKiosk ? (
                <h2 className="dashboard-panel-title mb-2 text-xs font-semibold uppercase tracking-wide text-brand-ink-soft">
                  {panel.title}
                </h2>
              ) : null}

              {(() => {
                const hasDataSource =
                  (panel.type === 'vega-lite' || panel.type === 'table') && !!panel.dataSource;
                const hasKpiDataSource =
                  panel.type === 'kpi' && panel.metrics.some((metric) => !!metric.dataSource);
                const hasStaticKpi =
                  panel.type === 'kpi' &&
                  panel.metrics.some((metric) => 'value' in metric && metric.value !== undefined);
                const needsPayload =
                  !hasDataSource &&
                  !hasKpiDataSource &&
                  !hasStaticKpi &&
                  panel.type !== 'markdown' &&
                  panel.type !== 'table' &&
                  panel.type !== 'html-kiosk';
                if (needsPayload && !data && dataUrl) {
                  return <PanelSkeleton />;
                }
                if (needsPayload && !dataUrl) {
                  return (
                    <div className="rounded bg-brand-surface-low px-3 py-2 text-xs text-brand-muted">
                      No data source wired for this panel yet.
                    </div>
                  );
                }
                return null;
              })()}

              {panel.type === 'markdown' ? <MarkdownPanelView panel={panel} /> : null}

              {panel.type === 'kpi' ? <KpiPanelView panel={panel} data={data} /> : null}
              {panel.type === 'vega-lite' && (panel.dataSource || data) ? (
                <VegaPanelView panel={panel} data={data ?? undefined} />
              ) : null}
              {panel.type === 'table' ? <TablePanelView panel={panel} /> : null}

              {panel.type === 'html-kiosk' ? <HtmlKioskPanelView panel={panel} /> : null}

              {typeof (panel as { description?: unknown }).description === 'string' &&
              (panel as { description?: string }).description?.trim() ? (
                <PanelDescriptionView content={(panel as { description: string }).description} />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Dense loading skeleton — BI-style pulse bars, not a tall empty block. */
function PanelSkeleton() {
  return (
    <div className="dashboard-panel-skeleton flex flex-col gap-2" aria-hidden="true">
      <div className="h-3 w-1/3 animate-pulse rounded bg-brand-surface-mid" />
      <div className="h-8 w-1/2 animate-pulse rounded bg-brand-surface-low" />
      <div className="mt-1 h-24 w-full animate-pulse rounded bg-brand-surface-low" />
    </div>
  );
}
