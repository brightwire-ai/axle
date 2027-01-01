import { formatUsd } from '@/lib/hub/control-api';
import { formatCostPerMillion, formatTokens } from '@/lib/hub/model-usage-analytics';
import {
  capDateText,
  type DailySeries,
  FALLBACK_HELP,
  FORMULA_HELP,
  HUB_AGENTS_ALIAS,
  type TrendsData,
  type TrendsModel,
} from '@/lib/hub/spend-trends';
import { cell, HubNotice, HubTable, rowCls, StateBadge } from './hub-ui';
import { ExecKpiCard, type ModelUsageTab, ModelUsageTabs } from './model-usage-chrome';
import { STATE_LABEL } from './spend-view';
import { BulletChart, StackedBarChart } from './svg-charts';
import { FleetMetricChart } from './trends-metric-chart';

export const PROJECTION_COLUMNS = [
  'Tenant',
  'Month to date',
  'Burn rate (avg/day, last 7 d)',
  'Projected month end',
  'Budget',
  'Projected cap date',
  'Budget state',
];
export const HUB_MODEL_COLUMNS = ['Model', 'Spend (30 d)', 'Share of hub-agents', 'Requests'];
export const HUB_PERSONA_COLUMNS = ['Persona', 'Spend (30 d)', 'Requests'];

/** "As of 2026-10-08 14:05 UTC". */
export function asOfStamp(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `As of ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const monthName = (monthStart: string) =>
  new Date(`${monthStart}T00:00:00Z`).toLocaleString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
const usdOrDash = (n: number | null | undefined) => (n == null ? '—' : formatUsd(n));
const sharePct = (s: number) => `${(s * 100).toFixed(1)}%`;

/** The table twin of a daily stacked chart: one row per day, one column per series, and the day total. */
function DailyTable({ caption, data }: { caption: string; data: DailySeries }) {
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

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-brand-ink-soft">{label}</dt>
      <dd className="text-xl font-extrabold text-brand-purple tabular-nums">{value}</dd>
      {hint ? <dd className="text-xs text-brand-ink-soft">{hint}</dd> : null}
    </div>
  );
}

function FleetSection({ t }: { t: TrendsData }) {
  const asOf = asOfStamp(t.asOf);
  const range = t.days.length ? `${t.days[0]} to ${t.days[t.days.length - 1]}` : 'no dates';
  const month = monthName(t.clock.monthStart);
  const elapsedPct =
    t.clock.daysInMonth > 0
      ? Math.min(100, Math.max(0, Math.round((t.clock.elapsedDays / t.clock.daysInMonth) * 100)))
      : 0;
  const budgetConsumedPct =
    t.total.budgetUsd != null && t.total.budgetUsd > 0
      ? Math.round((t.total.mtdUsd / t.total.budgetUsd) * 100)
      : null;
  const paceTone =
    budgetConsumedPct != null && budgetConsumedPct > elapsedPct + 15
      ? 'warning'
      : t.total.projectedUsd != null &&
          t.total.budgetUsd != null &&
          t.total.projectedUsd > t.total.budgetUsd
        ? 'critical'
        : 'healthy';

  return (
    <section aria-labelledby="trends-fleet" className="space-y-5">
      <h2 id="trends-fleet" className="text-xl font-bold text-brand-purple">
        Fleet forecasting &amp; pace
      </h2>

      {/* Executive Forecasting KPI Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <ExecKpiCard
          label={`Month to date (${month})`}
          value={formatUsd(t.total.mtdUsd)}
          sub={
            t.mtdPartial
              ? `From ${t.dataStart}: the data starts after the 1st.`
              : `${elapsedPct}% of ${month} elapsed`
          }
          icon="calendar_today"
        />
        <ExecKpiCard
          label="Burn rate (avg/day, last 7 d)"
          value={usdOrDash(t.total.burnPerDay)}
          sub={
            t.total.tokens30d > 0
              ? `30d tokens: ${formatTokens(t.total.tokens30d)} (${formatCostPerMillion(t.total.spend30d, t.total.tokens30d)})`
              : 'Based on last 7 complete UTC days'
          }
          icon="local_fire_department"
        />
        <ExecKpiCard
          label="Projected month end"
          value={usdOrDash(t.total.projectedUsd)}
          sub={
            t.total.budgetUsd != null && t.total.projectedUsd != null
              ? `${Math.round((t.total.projectedUsd / t.total.budgetUsd) * 100)}% of combined monthly budgets`
              : 'Linear projection at 7d burn rate'
          }
          tone={paceTone}
          icon="trending_up"
        />
        <ExecKpiCard
          label="Budgets set"
          value={usdOrDash(t.total.budgetUsd)}
          sub={`${t.total.budgetedTenants} tenant${t.total.budgetedTenants === 1 ? '' : 's'} with a budget${budgetConsumedPct != null ? ` · ${budgetConsumedPct}% MTD vs ${elapsedPct}% month elapsed` : ''}`}
          icon="shield"
        />
      </div>

      {/* Burn-Rate Anomalies Banner */}
      {t.anomalies.length > 0 ? (
        <section
          aria-label="Burn-rate anomalies"
          className="rounded-2xl border border-brand-gold bg-[var(--color-status-degraded-bg)]/45 p-4"
        >
          <div className="flex items-center gap-2 font-bold text-brand-gold-deep">
            <span className="material-symbol text-lg" aria-hidden>
              warning
            </span>
            Burn-rate anomalies detected ({t.anomalies.length})
          </div>
          <ul className="mt-2 space-y-1.5 text-sm text-brand-ink">
            {t.anomalies.map((a) => (
              <li key={`${a.tenant}-${a.day}`}>
                <strong>{a.tenant}</strong> spent{' '}
                <span className="font-semibold tabular-nums">{formatUsd(a.spendUsd)}</span> on{' '}
                {a.day} (
                {Number.isFinite(a.multiplier) ? `${a.multiplier.toFixed(1)}×` : 'new spike'} vs
                trailing 7-day median {formatUsd(a.medianUsd)}).
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Interactive Cost vs Token 30d Chart + Table Twin */}
      <FleetMetricChart
        days={t.days}
        range={range}
        asOf={asOf}
        costSeries={t.fleet}
        tokenSeries={t.fleetTokens}
      />

      <BulletChart
        id="fleet-budget"
        title={`Month to date vs budget, ${month} · ${asOf}`}
        items={t.tenants.map((x) => ({
          name: x.slug,
          actual: x.mtdUsd,
          projected: x.projectedUsd,
          target: x.budgetUsd,
          note: x.budgetSource === 'team cap' ? 'team cap' : undefined,
        }))}
      />
      <HubTable
        caption={`Burn rate and projection, ${month} · ${asOf}`}
        columns={PROJECTION_COLUMNS}
        count={t.tenants.length}
        empty="No tenants."
      >
        {[
          ...t.tenants.map((x) => (
            <tr key={x.slug} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                {x.slug}
                {x.tokens30d > 0 ? (
                  <span className="block text-xs font-normal text-brand-ink-soft tabular-nums">
                    30d: {formatTokens(x.tokens30d)} tok ·{' '}
                    {formatCostPerMillion(x.spend30d, x.tokens30d)}
                  </span>
                ) : null}
              </th>
              <td className={`${cell} tabular-nums`}>{formatUsd(x.mtdUsd)}</td>
              <td className={`${cell} tabular-nums`}>{usdOrDash(x.burnPerDay)}</td>
              <td className={`${cell} tabular-nums`}>{usdOrDash(x.projectedUsd)}</td>
              <td className={`${cell} tabular-nums`}>
                {usdOrDash(x.budgetUsd)}
                {x.budgetSource === 'team cap' ? (
                  <span className="block text-xs text-brand-ink-soft">LiteLLM team cap</span>
                ) : null}
              </td>
              <td className={cell} data-cap-date={x.capDate.kind}>
                {capDateText(x.capDate, t.clock)}
              </td>
              <td className={cell}>
                <StateBadge
                  label={STATE_LABEL[x.state]}
                  tone={
                    x.state === 'within'
                      ? 'healthy'
                      : x.state === 'hard-stop'
                        ? 'down'
                        : x.state === 'soft-alert' || x.state === 'key-capped'
                          ? 'degraded'
                          : 'unknown'
                  }
                />
              </td>
            </tr>
          )),
          <tr
            key="__fleet"
            className={`${rowCls} bg-brand-surface-mid font-semibold`}
            data-fleet-total
          >
            <th scope="row" className={cell}>
              Fleet total
            </th>
            <td className={`${cell} tabular-nums`}>{formatUsd(t.total.mtdUsd)}</td>
            <td className={`${cell} tabular-nums`}>{usdOrDash(t.total.burnPerDay)}</td>
            <td className={`${cell} tabular-nums`}>{usdOrDash(t.total.projectedUsd)}</td>
            <td className={`${cell} tabular-nums`}>{usdOrDash(t.total.budgetUsd)}</td>
            <td className={cell}>Per tenant</td>
            <td className={cell}>—</td>
          </tr>,
        ]}
      </HubTable>
    </section>
  );
}

function HubSection({ t }: { t: TrendsData }) {
  const asOf = asOfStamp(t.asOf);
  const h = t.hub;
  return (
    <section aria-labelledby="trends-hub" className="space-y-4">
      <h2 id="trends-hub" className="text-xl font-bold text-brand-purple">
        Hub costs: the <code>{HUB_AGENTS_ALIAS}</code> key
      </h2>
      {!h ? (
        <HubNotice>
          No spend and no budget on the {HUB_AGENTS_ALIAS} key in the last 30 days.
        </HubNotice>
      ) : (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Month to date" value={formatUsd(h.mtdUsd)} />
            <Stat label="Burn rate (avg/day, last 7 d)" value={usdOrDash(h.burnPerDay)} />
            <Stat label="Projected month end" value={usdOrDash(h.projectedUsd)} />
            <Stat
              label="Key budget period"
              value={
                h.key?.maxBudget != null
                  ? `${usdOrDash(h.key.spend)} of ${formatUsd(h.key.maxBudget)}`
                  : 'No key budget'
              }
              hint={
                [
                  h.key?.budgetDuration ? `per ${h.key.budgetDuration}` : '',
                  h.key?.budgetResetAt ? `resets ${h.key.budgetResetAt.slice(0, 10)}` : '',
                ]
                  .filter(Boolean)
                  .join(', ') || undefined
              }
            />
          </dl>
          <StackedBarChart
            id="hub-daily"
            title={`Daily ${HUB_AGENTS_ALIAS} spend by model, last 30 days · ${asOf}`}
            days={t.days}
            series={h.daily.series}
            reference={
              h.dailyBudgetUsd != null
                ? {
                    value: h.dailyBudgetUsd,
                    label: `Daily share of the key budget: ${formatUsd(h.dailyBudgetUsd)} (${formatUsd(h.key?.maxBudget)} per ${h.key?.budgetDuration})`,
                  }
                : null
            }
          />
          <DailyTable caption={`Daily ${HUB_AGENTS_ALIAS} spend by model`} data={h.daily} />
          <p
            role="note"
            className="rounded-xl border border-brand-gold bg-brand-surface-soft p-3 text-sm"
          >
            <strong>Fallback share is approximate.</strong> {FALLBACK_HELP}
          </p>
          <HubTable
            caption={`${HUB_AGENTS_ALIAS} spend by model, last 30 days · ${asOf}`}
            columns={HUB_MODEL_COLUMNS}
            count={h.byModel.length}
            empty="No spend on this key."
          >
            {h.byModel.map((m) => (
              <tr key={m.model} className={rowCls}>
                <th scope="row" className={`${cell} font-semibold break-all`}>
                  {m.model}
                </th>
                <td className={`${cell} tabular-nums`}>{formatUsd(m.spendUsd)}</td>
                <td className={`${cell} tabular-nums`}>{sharePct(m.share)}</td>
                <td className={`${cell} tabular-nums`}>{m.requests}</td>
              </tr>
            ))}
          </HubTable>
          {h.personas ? (
            <HubTable
              caption={`${HUB_AGENTS_ALIAS} spend by persona, last 30 days · ${asOf}`}
              columns={HUB_PERSONA_COLUMNS}
              count={h.personas.length}
              empty="No persona spend."
            >
              {h.personas.map((p) => (
                <tr key={p.persona} className={rowCls}>
                  <th scope="row" className={`${cell} font-semibold`}>
                    {p.persona}
                  </th>
                  <td className={`${cell} tabular-nums`}>{formatUsd(p.spendUsd)}</td>
                  <td className={`${cell} tabular-nums`}>{p.requests}</td>
                </tr>
              ))}
            </HubTable>
          ) : (
            <HubNotice>
              Spend by persona is not available: LiteLLM&apos;s daily aggregates carry no persona,
              and the hub-agents requests are not tagged <code>agent:&lt;persona&gt;</code> today.
              The breakdown appears here once the data carries it.
            </HubNotice>
          )}
        </>
      )}
    </section>
  );
}

export function SpendTrendsView({ model }: { model: TrendsModel }) {
  const { trends } = model;
  if (!trends.ok) return <HubNotice what="Spend trends" notice={trends.notice} />;
  const t = trends.data;
  return (
    <>
      <p role="note" className="text-xs text-brand-ink-soft" data-formula-help>
        {FORMULA_HELP}
      </p>
      {t.source === 'spend-logs' && (
        <HubNotice>
          LiteLLM daily aggregates were unavailable; these trends come from the spend logs
          {t.truncated ? ', which were truncated: totals are lower bounds' : ''}.
        </HubNotice>
      )}
      {t.source !== 'spend-logs' && t.truncated && (
        <HubNotice>The LiteLLM page walk was truncated: totals are lower bounds.</HubNotice>
      )}
      {t.unavailable && <HubNotice>Partly available: {t.unavailable}.</HubNotice>}
      <FleetSection t={t} />
      <HubSection t={t} />
    </>
  );
}

/** Hub Model usage 4-tab navigation (re-exported for backwards compatibility). */
export function ModelUsageSectionTabs({ current }: { current: ModelUsageTab }) {
  return <ModelUsageTabs current={current} />;
}

/** Backwards-compatible alias for the LLM spend sub-tabs now mounted under /model-usage. */
export function SpendSectionTabs({ current }: { current: 'breakdown' | 'trends' }) {
  return <ModelUsageTabs current={current === 'breakdown' ? 'budgets' : 'trends'} />;
}
