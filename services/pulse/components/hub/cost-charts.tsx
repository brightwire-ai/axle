import type { ReactNode } from 'react';
import { BarChartView, LineChartView, themeFromBrand } from '@/components/dashboards/v2/charts';
import { sparklinePath } from '@/lib/dashboards/v2/charts';
import { formatUsd, type HubResult } from '@/lib/hub/control-api';
import {
  burnText,
  CHAIN_FALLBACK_NOTE,
  type CostStory,
  FALLBACK_NOTE,
  formatPct,
  formatUtcDate,
  type HubCost,
  PROXY_ALWAYS_NOTE,
  PROXY_SPEND_NOTE,
  projectedText,
  type SpokeCost,
  topPlusOther,
} from '@/lib/hub/costs';
import { type FleetSpendDay, STATE_LABEL } from '@/lib/hub/spend';
import { STATE_LABELS as AUTH_STATE_LABELS, stateTone } from '@/lib/model-auth';
import {
  formatPercent,
  formatReset,
  QUOTA_WARN_PERCENT,
  type SubscriptionProviderView,
} from '@/lib/model-usage';
import { StateBadge } from './hub-ui';

const THEME = themeFromBrand('#331956', 'light');
const CHART_W = 1080;

const STATE_TONE = {
  'hard-stop': 'down',
  unknown: 'unknown',
  'key-capped': 'degraded',
  'soft-alert': 'degraded',
  within: 'healthy',
  'no-budget': 'unknown',
} as const;

const BAR_COLOR = {
  'hard-stop': '#b91c1c',
  unknown: '#7a6a8a',
  'key-capped': '#c98500',
  'soft-alert': '#c98500',
  within: '#331956',
  'no-budget': '#7a6a8a',
} as const;

function Kpi({ label, value, meta }: { label: string; value: string; meta?: string }) {
  return (
    <div className="dv2-kpi">
      <div className="dv2-kpi-label">{label}</div>
      <div className="dv2-kpi-value">{value}</div>
      {meta ? <div className="dv2-kpi-meta">{meta}</div> : null}
    </div>
  );
}

function ChartFrame({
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

function CapMeter({
  spend,
  cap,
  alertPercent,
  color,
}: {
  spend: number | null;
  cap: number | null;
  alertPercent: number;
  color: string;
}) {
  if (spend == null || cap == null || !(cap > 0))
    return <p className="dv2-empty">No period spend against a cap.</p>;
  const pct = Math.min((spend / cap) * 100, 100);
  const marker = Math.min(Math.max(alertPercent, 0), 100);
  return (
    <div>
      <p className="text-sm font-semibold">
        {formatUsd(spend)} of {formatUsd(cap)} ({formatPct((spend / cap) * 100)})
      </p>
      <div
        className="relative mt-1 h-2 rounded-full"
        style={{ background: 'var(--dv2-card-2, #efe5ef)' }}
        aria-hidden
      >
        <div className="h-2 rounded-full" style={{ width: `${pct}%`, background: color }} />
        <div
          className="absolute top-[-2px] h-3 w-0.5"
          style={{ left: `${marker}%`, background: 'var(--dv2-accent-2, #fdc65c)' }}
          title={`Soft alert ${alertPercent}%`}
        />
      </div>
    </div>
  );
}

function Spark({ values, label }: { values: number[]; label: string }) {
  const { d, last } = sparklinePath(values, 120, 28);
  if (!d) return null;
  return (
    <svg
      viewBox="0 0 120 28"
      className="dv2-spark-svg"
      width={120}
      height={28}
      role="img"
      aria-label={label}
    >
      <path
        d={d}
        fill="none"
        stroke="#331956"
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {last ? <circle cx={last.x} cy={last.y} r={2.5} fill="#331956" /> : null}
    </svg>
  );
}

/** One subscription provider on the chat chain: plan, state, quota window percent and reset. Percent only, never a dollar price. */
function ProviderLine({ p }: { p: SubscriptionProviderView }) {
  return (
    <li>
      <p className="flex flex-wrap items-center gap-2 text-sm font-semibold">
        {p.label}
        {p.plan ? (
          <span className="font-normal text-brand-ink-soft">{p.plan}</span>
        ) : (
          <span className="font-normal text-brand-ink-soft">plan not reported</span>
        )}
        <StateBadge label={AUTH_STATE_LABELS[p.state]} tone={stateTone(p.state)} />
      </p>
      {p.state === 'cooldown' && p.cooldownUntil ? (
        <p className="text-xs text-brand-ink-soft">
          Cooldown until {formatUtcDate(p.cooldownUntil)}
        </p>
      ) : null}
      {p.windows.length > 0 ? (
        <ul className="mt-1 space-y-1">
          {p.windows.map((w) => (
            <li key={w.label} className="text-xs text-brand-ink-soft">
              {w.label} {formatPercent(w.usedPercent)} used
              <span
                className="relative ml-2 inline-block h-1.5 w-20 rounded-full bg-brand-surface-soft align-middle"
                aria-hidden
              >
                <span
                  className="absolute inset-y-0 left-0 rounded-full"
                  style={{
                    width: `${Math.min(w.usedPercent, 100)}%`,
                    background: w.usedPercent >= QUOTA_WARN_PERCENT ? '#c98500' : '#331956',
                  }}
                />
              </span>{' '}
              {formatReset(w.resetAt)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-xs text-brand-ink-soft">No quota window reported.</p>
      )}
      <p className="text-xs text-brand-ink-soft">Quota-exhausted fallbacks: {p.fallbacks}</p>
    </li>
  );
}

function ChainNotes() {
  return (
    <>
      <p className="dv2-note">{PROXY_SPEND_NOTE}</p>
      <p className="dv2-note">{PROXY_ALWAYS_NOTE}</p>
    </>
  );
}

/** The hub tenant's subscriptions beside its proxy spend. Hidden when no sign-in was reported or the viewer is not a hub admin. */
function SubscriptionWaterfall({ subs }: { subs: SubscriptionProviderView[] }) {
  if (subs.length === 0) return null;
  return (
    <div className="rounded-[10px] border border-brand-border bg-white p-3">
      <h3 className="mb-1 text-sm font-semibold text-brand-purple">
        Subscription waterfall (chat chain)
      </h3>
      <p className="mb-2 text-xs text-brand-ink-soft">
        xAI subscription, then OpenAI subscription, then litellm/default. Percent of the quota
        window, never a dollar price.
      </p>
      <ul className="space-y-3">
        {subs.map((p) => (
          <ProviderLine key={p.key} p={p} />
        ))}
      </ul>
      <p className="mt-2 text-xs text-brand-ink-soft">{PROXY_ALWAYS_NOTE}</p>
    </div>
  );
}

function seriesNote(series: HubResult<FleetSpendDay[]> | undefined): string | null {
  if (!series) return null;
  if (!series.ok) return series.notice;
  return null;
}

export function FleetCostSection({
  story,
  series,
}: {
  story: CostStory;
  series?: HubResult<FleetSpendDay[]>;
}) {
  const over = story.spokes.filter((s) => s.state === 'hard-stop').length;
  const soft = story.spokes.filter((s) => s.state === 'soft-alert').length;
  const seriesProblem = seriesNote(series);
  const burnMeta = story.fleetBurn.partialDayExcluded
    ? `Mean of ${story.fleetBurn.sampleDays} complete UTC day${story.fleetBurn.sampleDays === 1 ? '' : 's'}; today is left out`
    : story.fleetBurn.onlyPartial
      ? 'This window is one partial UTC day'
      : undefined;
  return (
    <section className="dv2-section" id="fleet-costs" aria-labelledby="fleet-costs-title">
      <header className="dv2-section-head">
        <h2 id="fleet-costs-title">Fleet costs</h2>
        <p>
          Spoke spend against the LiteLLM team cap, the daily trend, and when that burn would reach
          the cap.
        </p>
      </header>
      <ChainNotes />
      <div className="dv2-kpis" style={{ ['--dv2-kpi-count' as string]: 4 }}>
        <Kpi
          label="Window spend"
          value={formatUsd(story.windowSpendUsd)}
          meta="All tenants, this window"
        />
        <Kpi
          label="Fleet burn"
          value={
            story.fleetBurn.usdPerDay == null ? '—' : `${formatUsd(story.fleetBurn.usdPerDay)}/day`
          }
          meta={burnMeta}
        />
        <Kpi label="Spokes at cap" value={String(over)} meta="Team spend at or over the cap" />
        <Kpi label="Soft alert" value={String(soft)} meta="At the alert line, under the cap" />
      </div>
      {seriesProblem ? <p className="dv2-unavailable">{seriesProblem}</p> : null}
      {!series ? <p className="dv2-note">Daily trend was not requested with this read.</p> : null}
      {story.fleetDaily.length > 0 ? (
        <ChartFrame
          title="Fleet spend per day"
          subtitle="Every tenant, including the hub. The last UTC day is still open."
        >
          <LineChartView
            rows={story.fleetDaily.map((d) => ({ day: d.day, spend_usd: d.spendUsd }))}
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
      <div className="grid gap-3 md:grid-cols-2">
        {story.spokes.map((s) => (
          <SpokeCard key={s.slug} spoke={s} />
        ))}
      </div>
      {story.spokes.length === 0 ? <p className="dv2-empty">No spokes in this window.</p> : null}
      <BurnTable spokes={story.spokes} />
      <p className="dv2-note">
        Cloud infrastructure cost (GCP or Azure billing) lives on the{' '}
        <a href="/spend" className="touch-target font-semibold text-brand-purple underline">
          Cloud spend
        </a>{' '}
        tab.
      </p>
    </section>
  );
}

function SpokeCard({ spoke }: { spoke: SpokeCost }) {
  return (
    <article className="rounded-[10px] border border-brand-border bg-white p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-brand-purple">{spoke.slug}</h3>
        <StateBadge label={STATE_LABEL[spoke.state]} tone={STATE_TONE[spoke.state]} />
      </div>
      <CapMeter
        spend={spoke.periodSpendUsd}
        cap={spoke.capUsd}
        alertPercent={spoke.alertPercent}
        color={BAR_COLOR[spoke.state]}
      />
      <p className="mt-2 text-xs text-brand-ink-soft">
        Window {formatUsd(spoke.windowSpendUsd)} · Burn {burnText(spoke.burn)} · Cap date{' '}
        {projectedText(spoke.projected)}
        {spoke.capSource === 'monthly'
          ? ' · Cap is the monthly budget; LiteLLM did not report a team cap'
          : null}
        {spoke.resetAt ? ` · Resets ${formatUtcDate(spoke.resetAt)}` : null}
      </p>
      <Spark values={spoke.daily.map((d) => d.spendUsd)} label={`${spoke.slug} daily spend`} />
      {spoke.subscriptions.length > 0 ? (
        <div className="mt-2 border-t border-brand-border pt-2">
          <h4 className="text-xs font-semibold text-brand-purple">
            Subscriptions · percent of quota, not dollars
          </h4>
          <ul className="mt-1 space-y-3">
            {spoke.subscriptions.map((p) => (
              <ProviderLine key={p.key} p={p} />
            ))}
          </ul>
        </div>
      ) : null}
    </article>
  );
}

export const BURN_COLUMNS = [
  'Tenant',
  'Window spend',
  'Period spend',
  'Cap',
  'Burn per day',
  'Projected cap date',
] as const;

function BurnTable({ spokes }: { spokes: SpokeCost[] }) {
  return (
    <div className="overflow-x-auto rounded-[10px] border border-brand-border bg-white">
      <table className="w-full text-left text-sm">
        <caption className="p-3 text-left font-semibold text-brand-purple">
          Burn rate and projected cap date
        </caption>
        <thead className="bg-brand-surface-soft">
          <tr>
            {BURN_COLUMNS.map((c) => (
              <th key={c} scope="col" className="p-3 whitespace-nowrap">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {spokes.length === 0 ? (
            <tr className="border-t border-brand-border">
              <td colSpan={BURN_COLUMNS.length} className="p-3 text-brand-ink-soft">
                No spokes.
              </td>
            </tr>
          ) : (
            spokes.map((s) => (
              <tr key={s.slug} className="border-t border-brand-border">
                <th scope="row" className="p-3 font-semibold">
                  {s.slug}
                </th>
                <td className="p-3">{formatUsd(s.windowSpendUsd)}</td>
                <td className="p-3">{formatUsd(s.periodSpendUsd)}</td>
                <td className="p-3">
                  {formatUsd(s.capUsd)}
                  {s.capSource ? (
                    <span className="block text-xs text-brand-ink-soft">
                      {s.capSource === 'team' ? 'LiteLLM team' : 'Monthly budget'}
                    </span>
                  ) : null}
                </td>
                <td className="p-3">{burnText(s.burn)}</td>
                <td className="p-3">{projectedText(s.projected)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

export function HubCostSection({
  story,
  series,
}: {
  story: CostStory;
  series?: HubResult<FleetSpendDay[]>;
}) {
  const hub = story.hub;
  const seriesProblem = seriesNote(series);
  const personaRows = hub.byPersona.map((p) => ({
    persona: p.name === 'unattributed' ? 'unattributed' : p.name,
    spend_usd: p.spendUsd,
  }));
  const modelRows = topPlusOther(hub.byModel, 8).map((m) => ({
    model: m.name,
    spend_usd: m.spendUsd,
  }));
  return (
    <section className="dv2-section" id="hub-costs" aria-labelledby="hub-costs-title">
      <header className="dv2-section-head">
        <h2 id="hub-costs-title">Hub costs</h2>
        <p>
          The hub-agents LiteLLM key against its budget, who and which models spent it, and the
          share logged as default.
        </p>
      </header>
      <ChainNotes />
      <div className="dv2-kpis" style={{ ['--dv2-kpi-count' as string]: 4 }}>
        <Kpi
          label="Key period spend"
          value={formatUsd(hub.keySpendUsd)}
          meta={hub.keyFound ? hub.alias : 'hub-agents was not in the key list'}
        />
        <Kpi
          label="Key cap"
          value={formatUsd(hub.keyCapUsd)}
          meta={
            hub.keyDuration
              ? `per ${hub.keyDuration}`
              : hub.keyCapUsd == null
                ? 'No key cap'
                : undefined
          }
        />
        <Kpi
          label="Of the cap"
          value={hub.basis === 'key' ? formatPct(hub.pctOfCap) : '—'}
          meta={hub.keyResetAt ? `Resets ${formatUtcDate(hub.keyResetAt)}` : undefined}
        />
        <Kpi
          label="Default model share"
          value={formatPct(hub.fallback.share == null ? null : hub.fallback.share * 100)}
          meta={
            hub.fallback.totalUsd > 0
              ? `${formatUsd(hub.fallback.fallbackUsd)} of ${formatUsd(hub.fallback.totalUsd)}`
              : 'No hub-agents model spend'
          }
        />
      </div>
      {hub.basisNote ? <p className="dv2-note">{hub.basisNote}</p> : null}
      {hub.basis === 'team' ? (
        <p className="text-sm">
          Hub team {formatUsd(hub.teamSpendUsd)} of {formatUsd(hub.teamCapUsd)}
          {hub.teamDuration ? ` per ${hub.teamDuration}` : ''}.
        </p>
      ) : hub.teamCapUsd != null ? (
        <p className="dv2-note">
          Hub team, for context: {formatUsd(hub.teamSpendUsd)} of {formatUsd(hub.teamCapUsd)}
          {hub.teamDuration ? ` per ${hub.teamDuration}` : ''}. The meter is the key, not the team.
        </p>
      ) : null}
      <div className={hub.subscriptions.length > 0 ? 'grid gap-3 md:grid-cols-2' : undefined}>
        <div className="rounded-[10px] border border-brand-border bg-white p-3">
          <h3 className="mb-2 text-sm font-semibold text-brand-purple">
            {hub.basis === 'team' ? 'Hub team against its cap' : 'hub-agents against its cap'}
          </h3>
          <CapMeter
            spend={hub.meterSpendUsd}
            cap={hub.meterCapUsd}
            alertPercent={80}
            color={
              hub.pctOfCap != null && hub.pctOfCap >= 100
                ? '#b91c1c'
                : hub.pctOfCap != null && hub.pctOfCap >= 80
                  ? '#c98500'
                  : '#331956'
            }
          />
          <p className="mt-2 text-xs text-brand-ink-soft">
            Burn {burnText(hub.burn)} · Cap date {projectedText(hub.projected)}
          </p>
        </div>
        <SubscriptionWaterfall subs={hub.subscriptions} />
      </div>
      {seriesProblem ? <p className="dv2-unavailable">{seriesProblem}</p> : null}
      {hub.daily.length > 0 ? (
        <ChartFrame
          title="hub-agents spend per day"
          subtitle={
            hub.basis === 'team'
              ? 'Every key on the hub tenant. The last UTC day is still open.'
              : 'The hub-agents key only. The last UTC day is still open.'
          }
        >
          <LineChartView
            rows={hub.daily.map((d) => ({ day: d.day, spend_usd: d.spendUsd }))}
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
      {hub.breakdown === 'tenant' ? (
        <p className="dv2-note">
          Per-key groups were empty, so persona, model and the default share are the whole hub
          tenant, including reviewer and runner keys.
        </p>
      ) : null}
      {hub.breakdown === 'none' ? (
        <p className="dv2-empty">No hub-agents spend in this window.</p>
      ) : null}
      {personaRows.length > 0 || modelRows.length > 0 ? (
        <div
          className="dv2-columns"
          style={{ ['--dv2-cols' as string]: 'minmax(0, 1fr) minmax(0, 1fr)' }}
        >
          {personaRows.length > 0 ? (
            <ChartFrame
              title="Spend by persona"
              subtitle="hub-agents key. Unattributed means end_user was agent:unknown."
            >
              <BarChartView
                rows={personaRows}
                spec={{
                  kind: 'bar',
                  x: 'persona',
                  y: 'spend_usd',
                  orient: 'horizontal',
                  format: 'usd',
                  labels: 'ends',
                }}
                theme={THEME}
              />
            </ChartFrame>
          ) : null}
          {modelRows.length > 0 ? (
            <ChartFrame
              title="Spend by model"
              subtitle={
                hub.byModel.length > 8
                  ? 'Top 8 on the chart. Other is the rest. The list below is every model.'
                  : 'Every model on this key.'
              }
            >
              <BarChartView
                rows={modelRows}
                spec={{
                  kind: 'bar',
                  x: 'model',
                  y: 'spend_usd',
                  orient: 'horizontal',
                  format: 'usd',
                  labels: 'ends',
                }}
                theme={THEME}
              />
              {hub.byModel.length > 8 ? (
                <details className="dv2-twin">
                  <summary>Every model</summary>
                  <div className="dv2-table-wrap">
                    <table className="dv2-table">
                      <thead>
                        <tr>
                          <th scope="col">Model</th>
                          <th scope="col">Spend</th>
                          <th scope="col">Requests</th>
                        </tr>
                      </thead>
                      <tbody>
                        {hub.byModel.map((m) => (
                          <tr key={m.name}>
                            <td>{m.fallback ? `${m.name} (default)` : m.name}</td>
                            <td className="dv2-num">{formatUsd(m.spendUsd)}</td>
                            <td className="dv2-num">{m.requests}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              ) : null}
            </ChartFrame>
          ) : null}
        </div>
      ) : null}
      <FallbackBar hub={hub} />
    </section>
  );
}

function FallbackBar({ hub }: { hub: HubCost }) {
  const share = hub.fallback.share;
  const pct = share == null ? 0 : Math.min(Math.max(share * 100, 0), 100);
  return (
    <figure className="dv2-block dv2-frame dv2-frame-chart">
      <figcaption className="dv2-block-head">
        <h3>Default fallback share</h3>
        <p>
          Share of this spend logged on the LiteLLM <code>default</code> model.
        </p>
      </figcaption>
      {share == null ? (
        <p className="dv2-empty">No model spend to split.</p>
      ) : (
        <>
          <div
            className="flex h-3 overflow-hidden rounded-full"
            role="img"
            aria-label={`Default model ${formatPct(share * 100)}, other models ${formatPct(100 - share * 100)}`}
            style={{ background: '#2a78d6' }}
          >
            <div style={{ width: `${pct}%`, background: '#eb6834' }} />
          </div>
          <ul className="dv2-legend" aria-label="Series">
            <li>
              <span className="dv2-swatch" style={{ background: '#eb6834' }} aria-hidden />
              default · {formatUsd(hub.fallback.fallbackUsd)} ({formatPct(share * 100)})
            </li>
            <li>
              <span className="dv2-swatch" style={{ background: '#2a78d6' }} aria-hidden />
              other models · {formatUsd(hub.fallback.otherUsd)} ({formatPct((1 - share) * 100)})
            </li>
          </ul>
        </>
      )}
      <p className="dv2-note">{FALLBACK_NOTE}</p>
      <p className="dv2-note">
        {CHAIN_FALLBACK_NOTE} Spend on default means the turn ran the chain down to the last hop:
        both subscriptions were skipped or exhausted.
      </p>
    </figure>
  );
}
