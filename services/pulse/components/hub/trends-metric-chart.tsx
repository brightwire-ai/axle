'use client';

import { useState } from 'react';
import { formatTokens, formatUsd } from '@/lib/hub/model-usage-analytics';
import type { DailySeries } from '@/lib/hub/spend-trends';
import { cn } from '@/lib/utils';
import { cell, HubTable, rowCls } from './hub-ui';
import { StackedBarChart } from './svg-charts';

function TokenDailyTable({ caption, data }: { caption: string; data: DailySeries }) {
  const columns = ['Day', ...data.series.map((s) => s.name), 'Total'];
  const rows = data.days.map((d, i) => ({ d, i })).reverse();
  return (
    <details className="text-sm">
      <summary className="inline-flex min-h-10 max-md:min-h-11 cursor-pointer items-center font-semibold text-brand-purple">
        Data table: {caption}
      </summary>
      <div className="mt-2">
        <HubTable caption={caption} columns={columns} count={rows.length} empty="No days.">
          {rows.map(({ d, i }) => (
            <tr key={d} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold tabular-nums`}>
                {d}
              </th>
              {data.series.map((s) => (
                <td key={s.name} className={`${cell} tabular-nums`}>
                  {formatTokens(s.values[i])}
                </td>
              ))}
              <td className={`${cell} font-semibold tabular-nums`}>
                {formatTokens(data.totals[i])}
              </td>
            </tr>
          ))}
        </HubTable>
      </div>
    </details>
  );
}

function CostDailyTable({ caption, data }: { caption: string; data: DailySeries }) {
  const columns = ['Day', ...data.series.map((s) => s.name), 'Total'];
  const rows = data.days.map((d, i) => ({ d, i })).reverse();
  return (
    <details className="text-sm">
      <summary className="inline-flex min-h-10 max-md:min-h-11 cursor-pointer items-center font-semibold text-brand-purple">
        Data table: {caption}
      </summary>
      <div className="mt-2">
        <HubTable caption={caption} columns={columns} count={rows.length} empty="No days.">
          {rows.map(({ d, i }) => (
            <tr key={d} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold tabular-nums`}>
                {d}
              </th>
              {data.series.map((s) => (
                <td key={s.name} className={`${cell} tabular-nums`}>
                  {formatUsd(s.values[i])}
                </td>
              ))}
              <td className={`${cell} font-semibold tabular-nums`}>{formatUsd(data.totals[i])}</td>
            </tr>
          ))}
        </HubTable>
      </div>
    </details>
  );
}

/**
 * Interactive 30-day fleet stacked bar chart toggling between Spend (USD) and Token Volume.
 * Defaults to Spend (USD) on SSR so initial HTML and accessibility table twins stay deterministic.
 */
export function FleetMetricChart({
  days,
  range,
  asOf,
  costSeries,
  tokenSeries,
}: {
  days: string[];
  range: string;
  asOf: string;
  costSeries: DailySeries;
  tokenSeries: DailySeries;
}) {
  const [metric, setMetric] = useState<'cost' | 'tokens'>('cost');
  const hasTokens = tokenSeries.totals.some((v) => v > 0);

  return (
    <div className="space-y-3">
      {hasTokens ? (
        <div className="flex items-center justify-end">
          <fieldset
            aria-label="Daily chart metric"
            className="inline-flex rounded-full border border-brand-border bg-brand-surface-low p-1"
          >
            <button
              type="button"
              onClick={() => setMetric('cost')}
              aria-pressed={metric === 'cost'}
              className={cn(
                'touch-target rounded-full px-3 py-1 text-xs font-semibold transition-colors',
                metric === 'cost'
                  ? 'bg-brand-purple text-white'
                  : 'text-brand-ink-soft hover:text-brand-purple',
              )}
            >
              Spend (USD)
            </button>
            <button
              type="button"
              onClick={() => setMetric('tokens')}
              aria-pressed={metric === 'tokens'}
              className={cn(
                'touch-target rounded-full px-3 py-1 text-xs font-semibold transition-colors',
                metric === 'tokens'
                  ? 'bg-brand-purple text-white'
                  : 'text-brand-ink-soft hover:text-brand-purple',
              )}
            >
              Token volume
            </button>
          </fieldset>
        </div>
      ) : null}

      {metric === 'cost' ? (
        <>
          <StackedBarChart
            id="fleet-daily"
            title={`Daily spend by tenant, ${range} · ${asOf}`}
            days={days}
            series={costSeries.series}
          />
          <CostDailyTable caption={`Daily spend by tenant, ${range}`} data={costSeries} />
        </>
      ) : (
        <>
          <StackedBarChart
            id="fleet-daily-tokens"
            title={`Daily tokens by tenant, ${range} · ${asOf}`}
            days={days}
            series={tokenSeries.series}
            formatValue={formatTokens}
            empty="No token volume in this range."
          />
          <TokenDailyTable caption={`Daily tokens by tenant, ${range}`} data={tokenSeries} />
        </>
      )}
    </div>
  );
}
