import Link from 'next/link';
import { BarChartView, LineChartView, themeFromBrand } from '@/components/dashboards/v2/charts';
import { ChartHoverLayer } from '@/components/dashboards/v2/hover';
import {
  buildCloudCostView,
  CLOUD_COST_WINDOW_LABELS,
  CLOUD_COST_WINDOWS,
  type CloudCostAlert,
  type CloudCostModel,
  type CloudCostWindow,
} from '@/lib/hub/cloud-cost';
import { formatUsd } from '@/lib/hub/control-api';
import type { CloudCostTable } from '@/lib/hub/csv';
import { ChartFrame, CloudCostNamespaceCard } from './cloud-cost-namespace-card';
import { cell, ExportLink, HubNotice, HubTable, HubTabs, rowCls, StateBadge } from './hub-ui';
import { StackedBarChart } from './svg-charts';

const THEME = themeFromBrand('#331956', 'light');
const CHART_W = 1080;

export const SKU_COLUMNS = ['Service', 'SKU group', 'Namespace / owner', 'Spend', 'Share'];
export const OTHER_LINE_COLUMNS = ['Service', 'Current period', 'Prior period', 'Change', 'Notes'];
export const SERVICE_COLUMNS = ['Service', 'Spend', 'Share'];
export const NAMESPACE_COLUMNS = ['Namespace / owner', 'Spend', 'Share'];

/** CSV export link for one Cloud Spend table in the active window. */
export const cloudCostExportHref = (window: CloudCostWindow, table: CloudCostTable) =>
  `/api/hub/export/cloud-cost?window=${encodeURIComponent(window)}&table=${table}`;

function formatDelta(pct: number | null | undefined): string {
  if (pct == null || !Number.isFinite(pct)) return '—';
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function deltaTone(pct: number | null | undefined): 'down' | 'degraded' | 'healthy' | 'unknown' {
  if (pct == null || !Number.isFinite(pct)) return 'unknown';
  if (pct >= 20) return 'down';
  if (pct >= 10) return 'degraded';
  return 'healthy';
}

function Kpi({
  label,
  value,
  meta,
  badge,
}: {
  label: string;
  value: string;
  meta?: string;
  badge?: { label: string; tone: 'down' | 'degraded' | 'healthy' | 'unknown' } | null;
}) {
  return (
    <div className="dv2-kpi">
      <div className="dv2-kpi-label">{label}</div>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="dv2-kpi-value">{value}</span>
        {badge ? <StateBadge label={badge.label} tone={badge.tone} /> : null}
      </div>
      {meta ? <div className="dv2-kpi-meta">{meta}</div> : null}
    </div>
  );
}

function alertDescription(a: CloudCostAlert): string {
  if (a.kind === 'daily_spike') {
    const parts = [
      `${a.day ?? 'Spike day'}: ${formatUsd(a.value)}`,
      a.ratio
        ? `(${a.ratio.toFixed(1)}× trailing median)`
        : `(threshold ${formatUsd(a.threshold)})`,
    ];
    if (a.service) parts.push(`· top service: ${a.service}`);
    if (a.namespace && a.namespace !== 'unattributed') parts.push(`· owner: ${a.namespace}`);
    return parts.join(' ');
  }
  if (a.kind === 'wow_7d') {
    return `7-day spend up ${formatDelta(a.value)} vs prior 7 days (alert threshold +${a.threshold}%).`;
  }
  if (a.kind === 'delta_30d') {
    return `30-day spend up ${formatDelta(a.value)} vs prior 30 days (alert threshold +${a.threshold}%).`;
  }
  return `${a.kind}: ${a.value} (threshold ${a.threshold})`;
}

export function CloudCostView({ model }: { model: CloudCostModel }) {
  const { window, report } = model;
  if (!report.ok) {
    return (
      <>
        <HubTabs
          label="Cloud spend window"
          items={CLOUD_COST_WINDOWS.map((w) => ({
            href: `/spend?window=${w}`,
            label: CLOUD_COST_WINDOW_LABELS[w],
            current: w === window,
          }))}
        />
        <HubNotice what="Cloud spend" notice={report.notice} />
      </>
    );
  }

  const view = buildCloudCostView(report.data, window);
  const spikeAlerts = view.alerts.filter((a) => a.kind === 'daily_spike');
  const rangeLabel =
    view.dailyTotals.length > 0
      ? `${view.dailyTotals[0].day} to ${view.dailyTotals[view.dailyTotals.length - 1].day}`
      : 'no dates';

  const projectionValue =
    window === 'mtd'
      ? view.projectedMonthEndUsd != null
        ? formatUsd(view.projectedMonthEndUsd)
        : '—'
      : view.projected30dUsd != null
        ? formatUsd(view.projected30dUsd)
        : '—';
  const projectionLabel = window === 'mtd' ? 'Projected month end' : 'Projected 30d run rate';
  const projectionMeta =
    window === 'mtd'
      ? view.projected30dUsd != null
        ? `30d run rate: ${formatUsd(view.projected30dUsd)}`
        : 'Based on complete UTC days'
      : view.projectedMonthEndUsd != null
        ? `Projected month end: ${formatUsd(view.projectedMonthEndUsd)}`
        : 'Based on complete UTC days';

  const serviceChartRows = view.byServiceChart.map((b) => ({
    service: b.name,
    spend_usd: b.costUsd,
  }));
  const namespaceChartRows = view.byNamespaceChart.map((b) => ({
    namespace: b.name,
    spend_usd: b.costUsd,
  }));
  const allocationChartRows = view.byAllocationChart.map((b) => ({
    namespace: b.name,
    spend_usd: b.costUsd,
  }));
  const allocationSpreadChartRows = view.byAllocationSpreadChart.map((b) => ({
    namespace: b.name,
    spend_usd: b.costUsd,
  }));

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <HubTabs
          label="Cloud spend window"
          items={CLOUD_COST_WINDOWS.map((w) => ({
            href: `/spend?window=${w}`,
            label: CLOUD_COST_WINDOW_LABELS[w],
            current: w === window,
          }))}
        />
        <div className="flex flex-wrap items-center gap-2 text-xs text-brand-ink-soft">
          <StateBadge label={view.providerLabel} tone="healthy" />
          {view.dataCompleteThrough ? (
            <span data-complete-through>
              Data complete through <strong>{view.dataCompleteThrough}</strong>
            </span>
          ) : null}
          {view.openDay ? (
            <span>· {view.openDay} is still open (excluded from burn &amp; spikes)</span>
          ) : null}
        </div>
      </div>

      {view.unavailable.length > 0 ? (
        <div className="space-y-2">
          {view.unavailable.map(([source, reason]) => (
            <HubNotice key={source}>
              <strong>{source}:</strong> {reason}
            </HubNotice>
          ))}
        </div>
      ) : null}

      {view.alerts.length > 0 ? (
        <section
          aria-label="Cloud cost alerts"
          data-cloud-alerts
          className="rounded-xl border border-brand-gold bg-brand-surface-soft p-3 text-sm"
        >
          <div className="mb-1 flex items-center gap-2 font-semibold text-brand-purple">
            <StateBadge
              label={`${view.alerts.length} alert${view.alerts.length === 1 ? '' : 's'}`}
              tone="down"
            />
            <span>Cloud cost anomalies &amp; threshold alerts</span>
          </div>
          <ul className="list-disc space-y-1 pl-5 text-brand-ink">
            {view.alerts.map((a, idx) => (
              <li key={`${a.kind}-${a.day ?? idx}`}>{alertDescription(a)}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {view.hasSpendData ? (
        <div className="dv2-root dv2-width-full space-y-6" data-theme="light">
          <div className="dv2-kpis" style={{ ['--dv2-kpi-count' as string]: 4 }}>
            <Kpi
              label={`Cloud spend (${CLOUD_COST_WINDOW_LABELS[window]})`}
              value={formatUsd(view.windowTotalUsd)}
              badge={
                view.deltaWindowPct != null
                  ? {
                      label: formatDelta(view.deltaWindowPct),
                      tone: deltaTone(view.deltaWindowPct),
                    }
                  : null
              }
              meta={
                view.prevWindowUsd != null
                  ? `Prior period: ${formatUsd(view.prevWindowUsd)}`
                  : `${view.providerShort} billed total`
              }
            />
            <Kpi
              label="Daily burn rate"
              value={view.dailyBurnUsd != null ? `${formatUsd(view.dailyBurnUsd)}/day` : '—'}
              meta={
                view.dataCompleteThrough
                  ? `Mean across complete UTC days through ${view.dataCompleteThrough}`
                  : 'Mean per complete UTC day'
              }
            />
            <Kpi label={projectionLabel} value={projectionValue} meta={projectionMeta} />
            <Kpi
              label="Last 7 days vs prior 7d"
              value={view.total7dUsd != null ? formatUsd(view.total7dUsd) : '—'}
              badge={
                view.delta7dPct != null
                  ? { label: formatDelta(view.delta7dPct), tone: deltaTone(view.delta7dPct) }
                  : null
              }
              meta={
                spikeAlerts.length > 0
                  ? `${spikeAlerts.length} daily spike${spikeAlerts.length === 1 ? '' : 's'} flagged`
                  : view.prev7dUsd != null
                    ? `Prior 7d: ${formatUsd(view.prev7dUsd)}`
                    : undefined
              }
            />
          </div>

          {view.dailyTotals.length > 0 ? (
            <ChartFrame
              title={`Daily ${view.providerShort} spend trend`}
              subtitle={
                spikeAlerts.length > 0
                  ? `${rangeLabel} · Spike day${spikeAlerts.length === 1 ? '' : 's'}: ${spikeAlerts.map((s) => s.day).join(', ')}.`
                  : `${rangeLabel}${view.openDay ? ` · ${view.openDay} is still open.` : ''}`
              }
            >
              <LineChartView
                rows={view.dailyTotals.map((d) => ({ day: d.day, spend_usd: d.costUsd }))}
                spec={{
                  kind: 'line',
                  x: 'day',
                  y: 'spend_usd',
                  xType: 'time',
                  format: 'usd',
                  area: true,
                }}
                theme={THEME}
                width={CHART_W}
              />
            </ChartFrame>
          ) : null}

          {view.dailyByService.days.length > 0 ? (
            <section className="space-y-3" aria-label="Daily spend by cloud service">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-bold text-brand-purple">Daily spend by service</h2>
                <ExportLink
                  href={cloudCostExportHref(window, 'daily')}
                  label="Export daily cloud spend (CSV)"
                />
              </div>
              <StackedBarChart
                id="cloud-daily-by-service"
                title={`Daily ${view.providerShort} spend by top services, ${rangeLabel}`}
                days={view.dailyByService.days}
                series={view.dailyByService.series}
              />
              <details className="text-sm">
                <summary className="inline-flex min-h-10 cursor-pointer items-center font-semibold text-brand-purple">
                  Data table: Daily cloud spend by service ({view.dailyByService.days.length} days)
                </summary>
                <div className="mt-2">
                  <HubTable
                    caption={`Daily ${view.providerShort} spend by service`}
                    columns={[
                      'Day',
                      ...view.dailyByService.series.map((s) => s.name),
                      'Total',
                      'Status',
                    ]}
                    count={view.dailyByService.days.length}
                    empty="No daily spend rows."
                  >
                    {[...view.dailyTotals].reverse().map((pt) => {
                      const idx = view.dailyByService.days.indexOf(pt.day);
                      return (
                        <tr key={pt.day} className={rowCls}>
                          <th scope="row" className={`${cell} font-semibold tabular-nums`}>
                            {pt.day}
                          </th>
                          {view.dailyByService.series.map((s) => (
                            <td key={s.name} className={`${cell} tabular-nums`}>
                              {formatUsd(s.values[idx] ?? 0)}
                            </td>
                          ))}
                          <td className={`${cell} font-semibold tabular-nums`}>
                            {formatUsd(pt.costUsd)}
                          </td>
                          <td className={cell}>
                            {pt.spike ? (
                              <StateBadge
                                label={
                                  pt.spikeRatio ? `Spike (${pt.spikeRatio.toFixed(1)}×)` : 'Spike'
                                }
                                tone="down"
                              />
                            ) : !pt.complete ? (
                              <StateBadge label="Open day" tone="unknown" />
                            ) : (
                              'Complete'
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </HubTable>
                </div>
              </details>
            </section>
          ) : null}

          <div
            className="dv2-columns"
            style={{ ['--dv2-cols' as string]: 'minmax(0, 1fr) minmax(0, 1fr)' }}
          >
            <div className="space-y-2">
              <ChartFrame
                title="Spend by cloud service"
                subtitle={
                  view.byService.length > 8
                    ? `Top 8 services plus Other (${view.byService.length} total).`
                    : `All ${view.byService.length} billed ${view.providerShort} services in this window.`
                }
              >
                <BarChartView
                  rows={serviceChartRows}
                  spec={{
                    kind: 'bar',
                    x: 'service',
                    y: 'spend_usd',
                    orient: 'horizontal',
                    format: 'usd',
                    labels: 'ends',
                  }}
                  theme={THEME}
                />
              </ChartFrame>
              <ExportLink
                href={cloudCostExportHref(window, 'services')}
                label="Export spend by service (CSV)"
              />
            </div>

            <CloudCostNamespaceCard
              title={view.namespaceTitle}
              hint={view.namespaceHint}
              rawChartRows={namespaceChartRows}
              rawRows={view.byNamespace}
              allocationRows={view.allocation}
              allocationChartRows={allocationChartRows}
              allocationSpreadRows={view.allocationSpread}
              allocationSpreadChartRows={allocationSpreadChartRows}
              exportHref={cloudCostExportHref(window, 'namespaces')}
            />
          </div>

          <ChartHoverLayer />
        </div>
      ) : view.unavailable.length === 0 ? (
        <HubNotice>No {view.providerShort} cloud spend recorded in this window.</HubNotice>
      ) : null}

      {view.hasSpendData ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-bold text-brand-purple">Top SKU groups</h2>
            <ExportLink
              href={cloudCostExportHref(window, 'skus')}
              label="Export SKU breakdown (CSV)"
            />
          </div>
          <HubTable
            caption={`Top SKU groups (${CLOUD_COST_WINDOW_LABELS[window]})`}
            columns={SKU_COLUMNS}
            count={view.bySku.length}
            empty="No SKU rows."
          >
            {view.bySku.slice(0, 30).map((r) => (
              <tr key={`${r.service}/${r.skuGroup}/${r.namespace}`} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold`}>
                  {r.service}
                </th>
                <td className={cell}>{r.skuGroup}</td>
                <td className={cell}>{r.namespace}</td>
                <td className={`${cell} tabular-nums`}>{formatUsd(r.costUsd)}</td>
                <td className={`${cell} tabular-nums`}>{r.sharePct.toFixed(1)}%</td>
              </tr>
            ))}
          </HubTable>
        </section>
      ) : null}

      {view.otherLines.length > 0 ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-lg font-bold text-brand-purple">Tracked infrastructure lines</h2>
            <ExportLink
              href={cloudCostExportHref(window, 'other')}
              label="Export tracked lines (CSV)"
            />
          </div>
          <HubTable
            caption="Tracked service lines vs prior period"
            columns={OTHER_LINE_COLUMNS}
            count={view.otherLines.length}
            empty="No tracked lines."
          >
            {view.otherLines.map((l) => (
              <tr key={l.service} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold`}>
                  {l.service}
                </th>
                <td className={`${cell} tabular-nums`}>{formatUsd(l.spend_30d_usd)}</td>
                <td className={`${cell} tabular-nums`}>{formatUsd(l.prev_30d_usd)}</td>
                <td className={`${cell} tabular-nums`}>{formatDelta(l.trend_pct)}</td>
                <td className={`${cell} text-brand-ink-soft`}>{l.note}</td>
              </tr>
            ))}
          </HubTable>
        </section>
      ) : null}

      {view.notVerified.length > 0 ? (
        <section
          aria-label="Not verified"
          className="rounded-xl border border-brand-border bg-brand-surface-low p-3 text-sm"
        >
          <h3 className="mb-1 font-semibold text-brand-purple">Not verified</h3>
          <ul className="list-disc space-y-1 pl-5 text-brand-ink-soft">
            {view.notVerified.map((item) => (
              <li key={item.what}>
                <strong>{item.what}:</strong> {item.reason}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <p className="text-sm text-brand-ink-soft">
        Looking for LiteLLM token spend, tenant caps, or subscription quotas?{' '}
        <Link href="/model-usage/budgets" className="font-semibold text-brand-purple underline">
          Open Model usage &amp; LLM budgets
        </Link>
        .
      </p>
    </>
  );
}
