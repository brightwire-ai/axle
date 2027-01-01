'use client';

import { useEffect, useRef, useState } from 'react';
import embed from 'vega-embed';
import { usePublicShareToken } from '@/components/dashboards/public-share-context';
import { brandFromDocument, mergeVegaSpecConfig } from '@/lib/brand/vega-config';
import { fetchDataSourceRows } from '@/lib/dashboards/datasource';
import type { VegaLitePanel, WeatherDemoData } from '@/lib/dashboards/types';

export function VegaPanelView({ panel, data }: { panel: VegaLitePanel; data?: WeatherDemoData }) {
  const ref = useRef<HTMLDivElement>(null);
  const [dsRows, setDsRows] = useState<Record<string, unknown>[] | null>(null);
  const [dsError, setDsError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const publicToken = usePublicShareToken();

  // production path: resolve a named dataset via the query API
  useEffect(() => {
    if (!panel.dataSource) return;
    let cancelled = false;
    fetchDataSourceRows(panel.dataSource, publicToken ? { publicToken } : undefined)
      .then((rows) => !cancelled && setDsRows(rows))
      .catch((e) => !cancelled && setDsError(e instanceof Error ? e.message : 'query failed'));
    return () => {
      cancelled = true;
    };
  }, [panel.dataSource, publicToken]);

  useEffect(() => {
    if (!ref.current) return;
    // Choose data: dataSource rows (production) win; else dataKey from the
    // dashboard's bound payload (demo/spike).
    let values: unknown[] = [];
    if (panel.dataSource) {
      if (!dsRows) return; // wait for the query (or error handled below)
      values = dsRows;
    } else if (data) {
      values = panel.dataKey === 'daily' ? data.daily : data.hourly;
    }

    // Brand theme for both app dashboards and public embeds (same panel).
    // Client-safe: read :root CSS vars injected by BrandStyle / globals.
    // Merge: vega defaults ← brandVegaConfig ← spec.config (spec last wins).
    const brand = brandFromDocument(typeof document !== 'undefined' ? document : null);
    const rawSpec = {
      ...(panel.spec as Record<string, unknown>),
      data: { values },
    };
    const spec = mergeVegaSpecConfig(rawSpec, brand);

    let cancelled = false;
    let view: { finalize: () => void } | null = null;
    setRenderError(null);
    embed(ref.current, spec as never, {
      actions: false,
      renderer: 'svg',
      // Keep tooltip handler enabled (default); brand config sets mark.tooltip.
      tooltip: true,
    })
      .then((res) => {
        const nextView = res.view as unknown as { finalize: () => void };
        if (cancelled) {
          nextView.finalize();
          return;
        }
        view = nextView;
      })
      .catch((e) => {
        if (!cancelled) {
          setRenderError(e instanceof Error ? e.message : 'render failed');
        }
      });

    return () => {
      cancelled = true;
      view?.finalize();
    };
  }, [panel, data, dsRows]);

  if (dsError) {
    return (
      <div className="rounded bg-red-50 p-3 text-sm text-red-600">Data query failed: {dsError}</div>
    );
  }
  return (
    <>
      {renderError ? <div className="text-sm text-red-500">Vega error: {renderError}</div> : null}
      <div ref={ref} className={renderError ? 'hidden w-full' : 'w-full'} />
    </>
  );
}
