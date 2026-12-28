import { CATEGORICAL_LIGHT, OTHER as OTHER_GRAY } from '@/lib/dashboards/v2/palette';
import {
  type BulletRow,
  bullet,
  bulletMax,
  labelSlots,
  PLOT_H,
  PLOT_W,
  pct,
  stackedBars,
  yOf,
} from '@/lib/hub/charts';
import { formatUsd } from '@/lib/hub/model-usage-analytics';
import { OTHER, type Series } from '@/lib/hub/spend-trends';

/**
 * Server-rendered SVG charts for the hub (HP19). No client JS: each mark carries an SVG <title> (the browser's own
 * hover tip), and every chart is paired with a table on the page (the accessible twin). Series hues are the
 * validated dashboards palette (lib/dashboards/v2/palette.ts) in fixed order; chrome uses the brand tokens. The app
 * shell is light only, so the charts are too.
 */

/**
 * Colors by entity: the kept series take hues in name order (not rank), so a tenant keeps its hue when the ranking
 * shifts; "Other" is always the gray.
 */
export function seriesColors(names: string[]): Map<string, string> {
  const named = names.filter((n) => n !== OTHER).sort((a, b) => a.localeCompare(b));
  const out = new Map<string, string>(
    named.map((n, i) => [n, CATEGORICAL_LIGHT[i] ?? OTHER_GRAY.light]),
  );
  if (names.includes(OTHER)) out.set(OTHER, OTHER_GRAY.light);
  return out;
}

const shortDay = (d: string) => d.slice(5);
const usdShort = (n: number) =>
  n >= 1000
    ? `$${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
    : `$${n >= 10 ? n.toFixed(0) : n.toFixed(n === 0 ? 0 : 1)}`;

function Legend({ names, colors }: { names: string[]; colors: Map<string, string> }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-brand-ink-soft" aria-label="Legend">
      {names.map((n) => (
        <li key={n} className="flex min-w-0 items-center gap-1.5 break-all">
          <span
            aria-hidden
            className="inline-block size-2.5 shrink-0 rounded-sm"
            style={{ background: colors.get(n) }}
          />
          {n}
        </li>
      ))}
    </ul>
  );
}

export interface StackedBarChartProps {
  id: string;
  title: string;
  /** One label per slot (UTC dates). */
  days: string[];
  series: Series[];
  /** Horizontal reference line (e.g. a daily budget). */
  reference?: { value: number; label: string } | null;
  /** Shown instead of the plot when there is no spend at all. */
  empty?: string;
  /** Optional value formatter (defaults to USD currency). */
  formatValue?: (n: number) => string;
}

/** Daily stacked columns with a formatted axis. A single series draws without a legend (the title names it). */
export function StackedBarChart({
  id,
  title,
  days,
  series,
  reference = null,
  empty = 'No spend in this range.',
  formatValue,
}: StackedBarChartProps) {
  const fmt = formatValue ?? formatUsd;
  const fmtAxis = formatValue ?? usdShort;
  const geom = stackedBars(
    series.map((s) => s.values),
    days.length,
    { ref: reference?.value ?? null },
  );
  const colors = seriesColors(series.map((s) => s.name));
  const total = geom.slots.reduce((s, x) => s + x.total, 0);
  const titleId = `${id}-title`;
  return (
    <figure
      aria-labelledby={titleId}
      data-chart={id}
      className="min-w-0 space-y-2 rounded-xl border border-brand-border bg-brand-surface-low p-3 sm:p-4"
    >
      <figcaption id={titleId} className="font-semibold text-brand-purple">
        {title}
      </figcaption>
      {total <= 0 && !reference ? (
        <p className="text-sm text-brand-ink-soft">{empty}</p>
      ) : (
        <>
          {series.length > 1 && <Legend names={series.map((s) => s.name)} colors={colors} />}
          <div className="relative pl-12">
            <div
              aria-hidden
              className="absolute inset-y-0 left-0 w-11 text-right text-[11px] text-brand-ink-soft"
            >
              {geom.ticks.map((t) => (
                <span
                  key={t}
                  className="absolute right-1 -translate-y-1/2 tabular-nums"
                  style={{ top: pct(yOf(t, geom.max), PLOT_H) }}
                >
                  {fmtAxis(t)}
                </span>
              ))}
            </div>
            {/** biome-ignore lint/a11y/noSvgWithoutTitle: svg markup is existing */}
            <svg
              viewBox={`0 0 ${PLOT_W} ${PLOT_H}`}
              preserveAspectRatio="none"
              role="img"
              aria-labelledby={titleId}
              className="block h-44 w-full overflow-visible sm:h-56"
            >
              <desc>{`Stacked daily values, ${days[0] ?? ''} to ${days[days.length - 1] ?? ''}. The table below lists every value.`}</desc>
              {geom.ticks.map((t) => (
                <line
                  key={t}
                  x1={0}
                  x2={PLOT_W}
                  y1={yOf(t, geom.max)}
                  y2={yOf(t, geom.max)}
                  vectorEffect="non-scaling-stroke"
                  className={t === 0 ? 'stroke-brand-muted' : 'stroke-brand-border'}
                  strokeWidth={1}
                />
              ))}
              {geom.slots.map((slot, i) => (
                <g key={days[i] ?? i}>
                  {slot.rects.map((r) => (
                    <rect
                      key={r.series}
                      x={r.x}
                      y={r.y}
                      width={r.w}
                      height={r.h}
                      fill={colors.get(series[r.series].name)}
                      className="stroke-brand-surface-low"
                      strokeWidth={1}
                      vectorEffect="non-scaling-stroke"
                    >
                      <title>{`${days[i]} · ${series[r.series].name}: ${fmt(r.value)}`}</title>
                    </rect>
                  ))}
                  {/* Hit target for the day total: the full column height. */}
                  <rect x={slot.x} y={0} width={slot.w} height={PLOT_H} fill="transparent">
                    <title>{`${days[i]} total: ${fmt(slot.total)}`}</title>
                  </rect>
                </g>
              ))}
              {geom.refY != null && (
                <line
                  x1={0}
                  x2={PLOT_W}
                  y1={geom.refY}
                  y2={geom.refY}
                  vectorEffect="non-scaling-stroke"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  className="stroke-brand-gold-deep"
                  data-reference
                >
                  {/** biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow */}
                  <title>{reference!.label}</title>
                </line>
              )}
            </svg>
            <div aria-hidden className="relative mt-1 h-4 text-[11px] text-brand-ink-soft">
              {labelSlots(days.length).map((i) => (
                <span
                  key={i}
                  className="absolute -translate-x-1/2 whitespace-nowrap tabular-nums first:translate-x-0 last:-translate-x-full"
                  style={{ left: pct(geom.slots[i].x + geom.slots[i].w / 2, PLOT_W) }}
                >
                  {shortDay(days[i])}
                </span>
              ))}
            </div>
          </div>
          {reference && (
            <p className="text-xs text-brand-ink-soft">
              <span
                aria-hidden
                className="mr-1 inline-block w-4 border-t-2 border-dashed border-brand-gold-deep align-middle"
              />
              {reference.label}
            </p>
          )}
        </>
      )}
    </figure>
  );
}

export interface BulletItem extends BulletRow {
  name: string;
  note?: string;
}

/**
 * Spend against budget, one row per tenant on a shared dollar scale: the solid bar is month to date, the pale
 * extension the projection to month end, the dark tick the budget. Numbers are in the text of each row too.
 */
export function BulletChart({
  id,
  title,
  items,
  legend = true,
}: {
  id: string;
  title: string;
  items: BulletItem[];
  legend?: boolean;
}) {
  const max = bulletMax(items);
  const titleId = `${id}-title`;
  return (
    <figure
      aria-labelledby={titleId}
      data-chart={id}
      className="min-w-0 space-y-3 rounded-xl border border-brand-border bg-brand-surface-low p-3 sm:p-4"
    >
      <figcaption id={titleId} className="font-semibold text-brand-purple">
        {title}
      </figcaption>
      {legend && (
        <ul
          className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-brand-ink-soft"
          aria-label="Legend"
        >
          <li className="flex items-center gap-1.5">
            <span aria-hidden className="inline-block h-2.5 w-4 rounded-sm bg-brand-purple" />
            Month to date
          </li>
          <li className="flex items-center gap-1.5">
            <span aria-hidden className="inline-block h-2.5 w-4 rounded-sm bg-brand-purple/30" />
            Projected to month end
          </li>
          <li className="flex items-center gap-1.5">
            <span aria-hidden className="inline-block h-3 w-0.5 bg-brand-gold-deep" />
            Budget
          </li>
        </ul>
      )}
      {items.length === 0 ? (
        <p className="text-sm text-brand-ink-soft">No tenants.</p>
      ) : (
        <ul className="space-y-3">
          {items.map((it) => {
            const g = bullet(it, max);
            return (
              <li key={it.name} className="min-w-0 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="min-w-0 break-all font-semibold">{it.name}</span>
                  <span className="text-xs text-brand-ink-soft tabular-nums">
                    {formatUsd(it.actual)}
                    {it.projected != null ? ` → ${formatUsd(it.projected)}` : ''}
                    {it.target != null ? ` of ${formatUsd(it.target)}` : ' · no budget'}
                    {g.over ? ' · projected over' : ''}
                    {it.note ? ` · ${it.note}` : ''}
                  </span>
                </div>
                <svg
                  viewBox={`0 0 ${PLOT_W} 20`}
                  preserveAspectRatio="none"
                  aria-hidden
                  className="mt-1 block h-3 w-full rounded-sm bg-brand-surface-mid"
                >
                  <rect x={0} y={0} width={g.actualW} height={20} className="fill-brand-purple" />
                  {g.projectedW > 0 && (
                    <rect
                      x={g.projectedX}
                      y={0}
                      width={g.projectedW}
                      height={20}
                      className="fill-brand-purple"
                      fillOpacity={0.3}
                    />
                  )}
                  {g.targetX != null && (
                    <line
                      x1={g.targetX}
                      x2={g.targetX}
                      y1={-4}
                      y2={24}
                      strokeWidth={3}
                      vectorEffect="non-scaling-stroke"
                      className="stroke-brand-gold-deep"
                      data-target
                    />
                  )}
                </svg>
              </li>
            );
          })}
        </ul>
      )}
    </figure>
  );
}
