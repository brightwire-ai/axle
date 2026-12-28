'use client';

import { useEffect, useMemo, useState } from 'react';
import { usePublicShareToken } from '@/components/dashboards/public-share-context';
import { fetchDataSourceRows } from '@/lib/dashboards/datasource';
import {
  extractKpiScalar,
  formatKpiDeltaPercent,
  formatKpiNumber,
  kpiDeltaTone,
  kpiDeltaToneClass,
  kpiTargetProgress,
  resolveKpiValue,
} from '@/lib/dashboards/kpi';
import type { KpiMetric, KpiPanel, WeatherDemoData } from '@/lib/dashboards/types';

export function KpiPanelView({
  panel,
  data,
}: {
  panel: KpiPanel;
  /** Optional demo/bound payload for legacy `{key,label,unit}` metrics. */
  data?: WeatherDemoData | null;
}) {
  const publicToken = usePublicShareToken();
  const dsMetrics = useMemo(() => panel.metrics.filter((m) => m.dataSource?.ref), [panel.metrics]);

  // key → resolved scalar from dataSource (null = empty/error/non-numeric)
  const [dsValues, setDsValues] = useState<Record<string, number | null>>({});
  const [dsErrors, setDsErrors] = useState<Record<string, string>>({});
  const [dsLoading, setDsLoading] = useState(false);

  useEffect(() => {
    if (dsMetrics.length === 0) {
      setDsValues({});
      setDsErrors({});
      setDsLoading(false);
      return;
    }
    let cancelled = false;
    setDsLoading(true);

    Promise.all(
      dsMetrics.map(async (m) => {
        try {
          const rows = await fetchDataSourceRows(
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            m.dataSource!,
            publicToken ? { publicToken } : undefined,
          );
          return { key: m.key, value: extractKpiScalar(rows), error: null as string | null };
        } catch (e) {
          return {
            key: m.key,
            value: null as number | null,
            error: e instanceof Error ? e.message : 'query failed',
          };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const values: Record<string, number | null> = {};
      const errors: Record<string, string> = {};
      for (const r of results) {
        values[r.key] = r.value;
        if (r.error) errors[r.key] = r.error;
      }
      setDsValues(values);
      setDsErrors(errors);
      setDsLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [dsMetrics, publicToken]);

  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 sm:gap-3">
      {panel.metrics.map((m) => (
        <KpiMetricCard
          key={m.key}
          metric={m}
          data={data}
          dsValue={m.dataSource ? dsValues[m.key] : undefined}
          dsError={m.dataSource ? dsErrors[m.key] : undefined}
          dsLoading={!!m.dataSource && dsLoading && !(m.key in dsValues)}
        />
      ))}
    </div>
  );
}

function KpiMetricCard({
  metric,
  data,
  dsValue,
  dsError,
  dsLoading,
}: {
  metric: KpiMetric;
  data?: WeatherDemoData | null;
  dsValue?: number | null;
  dsError?: string;
  dsLoading?: boolean;
}) {
  const value = resolveKpiValue(metric, { dsValue, data });
  const hasDelta = typeof metric.delta === 'number' && Number.isFinite(metric.delta);
  const tone = hasDelta ? kpiDeltaTone(metric.delta, metric.sense) : 'neutral';
  const progress = kpiTargetProgress(value, metric.target);
  const spark =
    Array.isArray(metric.sparkline) && metric.sparkline.length >= 2
      ? metric.sparkline.filter((n) => typeof n === 'number' && Number.isFinite(n))
      : null;

  return (
    <div
      className="rounded-[calc(var(--radius-card)-0.25rem)] border border-brand-border bg-brand-surface-low px-3 py-2.5 shadow-[var(--shadow-brand-sm)]"
      data-kpi-key={metric.key}
    >
      <div className="text-[11px] font-medium uppercase tracking-wide text-brand-muted">
        {metric.label}
      </div>

      {dsError ? (
        <div className="mt-0.5 text-xs text-[var(--color-status-down-fg)]" title={dsError}>
          —
        </div>
      ) : dsLoading ? (
        <div
          className="mt-1 h-7 w-16 animate-pulse rounded bg-brand-surface-mid"
          aria-hidden="true"
        />
      ) : (
        <div className="mt-0.5 flex items-baseline gap-1.5">
          <div className="text-xl font-bold tabular-nums text-brand-purple sm:text-2xl">
            {formatKpiNumber(value)}
            {metric.unit ? (
              <span className="ml-1 text-xs font-normal text-brand-ink-soft sm:text-sm">
                {metric.unit}
              </span>
            ) : null}
          </div>
          {hasDelta ? (
            <span
              className={`text-[11px] font-semibold tabular-nums ${kpiDeltaToneClass(tone)}`}
              data-kpi-delta
              data-kpi-delta-tone={tone}
              data-kpi-delta-sense={metric.sense ?? 'up-good'}
            >
              {/** biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow */}
              {formatKpiDeltaPercent(metric.delta!)}
            </span>
          ) : null}
        </div>
      )}

      {progress !== null ? (
        <div
          className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-brand-surface-mid"
          data-kpi-target
          role="progressbar"
          aria-valuenow={Math.round(progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-[var(--color-brand-gold)]"
            style={{ width: `${Math.round(progress * 100)}%` }}
          />
        </div>
      ) : null}

      {spark && spark.length >= 2 ? (
        <div className="mt-1.5" data-kpi-sparkline>
          <KpiSparkline values={spark} />
        </div>
      ) : null}
    </div>
  );
}

/** Lightweight inline SVG sparkline — no Vega dependency. */
function KpiSparkline({ values }: { values: number[] }) {
  const w = 72;
  const h = 18;
  const pad = 1;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values
    .map((v, i) => {
      const x = pad + (i / Math.max(1, values.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - min) / span) * (h - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      className="block text-brand-purple"
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={pts}
      />
    </svg>
  );
}
