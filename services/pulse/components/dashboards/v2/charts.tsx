import {
  applyTransform,
  areaPath,
  BAR_GAP,
  barPath,
  LINE_WIDTH,
  layoutBars,
  layoutLines,
  layoutSparklines,
  layoutStrip,
  linePath,
  MARKER_R,
  type Row,
  sparklinePath,
} from '@/lib/dashboards/v2/charts';
import { formatTick, formatValue, humanize } from '@/lib/dashboards/v2/format';
import { type Mode, seriesColor, snapAccent } from '@/lib/dashboards/v2/palette';
import type { ChartBlock, ChartSpec, ValueFormat } from '@/lib/dashboards/v2/types';

/**
 * Server-rendered charts. Each chart is a <figure> with a title, the plot
 * (SVG for lines/columns, HTML for horizontal bars and strips), a legend for
 * >= 2 series, and a <details> table twin so every value is reachable without
 * hover or color. Hover/crosshair is added client-side by ChartHoverLayer from
 * data attributes written here.
 */

export interface ChartTheme {
  mode: Mode;
  /** Brand primary hex, snapped into the lightness band; used for single-series charts. */
  accent: string;
}

export function themeFromBrand(primaryHex: string | undefined, mode: Mode): ChartTheme {
  return { mode, accent: snapAccent(primaryHex ?? '#331956', mode) };
}

function colorFor(index: number, count: number, theme: ChartTheme): string {
  return count <= 1 ? theme.accent : seriesColor(index, theme.mode);
}

/** Default nominal width; the document passes the block's real share of the page. */
const W = 1200;

export function Legend({
  items,
}: {
  items: { name: string; color: string; kind?: 'rect' | 'line' }[];
}) {
  if (items.length < 2) return null;
  return (
    <ul className="dv2-legend" aria-label="Series">
      {items.map((it) => (
        <li key={it.name}>
          <span
            className={it.kind === 'line' ? 'dv2-swatch dv2-swatch-line' : 'dv2-swatch'}
            style={{ background: it.color }}
            aria-hidden="true"
          />
          {it.name}
        </li>
      ))}
    </ul>
  );
}

export function TableTwin({
  columns,
  rows,
  format,
  spoke = false,
}: {
  columns: { key: string; label: string; format?: ValueFormat }[];
  rows: Row[];
  format?: ValueFormat;
  spoke?: boolean;
}) {
  if (!rows.length) return null;
  return (
    <details className="dv2-twin">
      <summary className={spoke ? 'touch-target' : undefined}>Table view</summary>
      <div className="dv2-table-wrap">
        <table className="dv2-table">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 200).map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              <tr key={i}>
                {columns.map((c, j) => (
                  <td key={c.key} className={j === 0 ? '' : 'dv2-num'}>
                    {formatValue(r[c.key], j === 0 ? 'text' : (c.format ?? format))}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length > 200 ? (
          <p className="dv2-note">Showing the first 200 of {rows.length} rows.</p>
        ) : null}
      </div>
    </details>
  );
}

export function BarChartView({
  rows,
  spec,
  theme,
  height,
  width = W,
  spoke = false,
}: {
  rows: Row[];
  spec: Extract<ChartSpec, { kind: 'bar' }>;
  theme: ChartTheme;
  height?: number;
  width?: number;
  spoke?: boolean;
}) {
  const orient = spec.orient ?? 'vertical';
  if (orient === 'horizontal') return <HBars rows={rows} spec={spec} theme={theme} spoke={spoke} />;
  const H = height ?? 260;
  const L = layoutBars(rows, spec, width, H);
  const count = L.seriesNames.length;
  const labelAll =
    spec.labels === 'all' || (spec.labels !== 'none' && count === 1 && L.categories.length <= 12);
  const zeroY = L.value.map(0);
  return (
    <div className="dv2-plot">
      <svg
        viewBox={`0 0 ${width} ${H}`}
        className="dv2-svg"
        role="img"
        aria-label={`${humanize(spec.y)} by ${humanize(spec.x)}`}
      >
        {L.value.ticks.map((t) => (
          <g key={t}>
            <line
              className="dv2-grid"
              x1={L.plot.x}
              x2={L.plot.x + L.plot.w}
              y1={L.value.map(t)}
              y2={L.value.map(t)}
            />
            <text
              className="dv2-tick"
              x={L.plot.x - 6}
              y={L.value.map(t)}
              textAnchor="end"
              dominantBaseline="middle"
            >
              {formatTick(t, spec.format)}
            </text>
          </g>
        ))}
        <line
          className="dv2-baseline"
          x1={L.plot.x}
          x2={L.plot.x + L.plot.w}
          y1={zeroY}
          y2={zeroY}
        />
        {L.items.map((it, i) => {
          const color = colorFor(it.seriesIndex, count, theme);
          const label = formatValue(it.value, spec.format);
          return (
            <path
              // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
              key={i}
              d={barPath(it.x, it.y, it.w, it.h, 'vertical')}
              fill={color}
              className="dv2-bar"
              tabIndex={0}
              data-dv2-mark=""
              data-swatch={color}
              data-head={it.category}
              data-label={count > 1 ? it.series : humanize(spec.y)}
              data-value={label}
            >
              <title>{`${it.category}${count > 1 ? ` · ${it.series}` : ''}: ${label}`}</title>
            </path>
          );
        })}
        {labelAll
          ? L.items.map((it, i) => (
              <text
                key={`l${
                  // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                  i
                }`}
                className="dv2-label"
                x={it.x + it.w / 2}
                y={it.y - 4}
                textAnchor="middle"
              >
                {formatValue(it.value, spec.format)}
              </text>
            ))
          : null}
        {L.categories.map((c, i) => {
          const every = Math.max(1, Math.ceil(L.categories.length / 10));
          if (i % every) return null;
          const cx = L.band.center(c);
          const text = c.length > 14 ? `${c.slice(0, 13)}…` : c;
          return (
            <text
              key={c}
              className="dv2-tick"
              x={cx}
              y={L.plot.y + L.plot.h + 16}
              textAnchor="middle"
            >
              {text}
            </text>
          );
        })}
      </svg>
      <Legend
        items={L.seriesNames.map((n, i) => ({ name: n, color: colorFor(i, count, theme) }))}
      />
      <TableTwin
        columns={[
          { key: spec.x, label: humanize(spec.x) },
          ...(spec.series
            ? [{ key: spec.series, label: humanize(spec.series), format: 'text' as const }]
            : []),
          { key: spec.y, label: humanize(spec.y), format: spec.format },
        ]}
        rows={rows}
        spoke={spoke}
      />
    </div>
  );
}

/** Horizontal bars in HTML: label column + track, naturally responsive. */
function HBars({
  rows,
  spec,
  theme,
  spoke = false,
}: {
  rows: Row[];
  spec: Extract<ChartSpec, { kind: 'bar' }>;
  theme: ChartTheme;
  spoke?: boolean;
}) {
  const L = layoutBars(rows, spec, 1000, 100); // width in permille
  const count = L.seriesNames.length;
  const max = L.value.domain[1] || 1;
  const min = Math.min(0, L.value.domain[0]);
  const span = max - min || 1;
  const byCat = new Map<string, typeof L.items>();
  for (const it of L.items) byCat.set(it.category, [...(byCat.get(it.category) ?? []), it]);
  return (
    <div className="dv2-plot">
      <div
        className="dv2-hbars"
        role="img"
        aria-label={`${humanize(spec.y)} by ${humanize(spec.x)}`}
      >
        {L.categories.map((cat) => {
          const items = byCat.get(cat) ?? [];
          const stacked = !!spec.stack && count > 1;
          return (
            <div className="dv2-hbar-row" key={cat}>
              <div className="dv2-hbar-label" title={cat}>
                {cat}
              </div>
              <div className={stacked ? 'dv2-hbar-track dv2-hbar-stack' : 'dv2-hbar-track'}>
                {items.map((it, i) => {
                  const color = colorFor(it.seriesIndex, count, theme);
                  const left = ((Math.min(it.v0, it.v1) - min) / span) * 100;
                  const width = (Math.abs(it.v1 - it.v0) / span) * 100;
                  const label = formatValue(it.value, spec.format);
                  return (
                    <div
                      // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                      key={i}
                      className="dv2-hbar"
                      // biome-ignore lint/a11y/noNoninteractiveTabindex: tab index is existing behavior
                      tabIndex={0}
                      style={{
                        left: `${left}%`,
                        width: `calc(${width}% - ${stacked && i > 0 ? BAR_GAP : 0}px)`,
                        background: color,
                        top: stacked ? 0 : `${(i / Math.max(1, count)) * 100}%`,
                        height: stacked ? '100%' : `${100 / Math.max(1, count)}%`,
                      }}
                      data-dv2-mark=""
                      data-swatch={color}
                      data-head={cat}
                      data-label={count > 1 ? it.series : humanize(spec.y)}
                      data-value={label}
                    >
                      <span className="dv2-sr">{`${cat}${count > 1 ? ` · ${it.series}` : ''}: ${label}`}</span>
                    </div>
                  );
                })}
              </div>
              <div className="dv2-hbar-value dv2-num">
                {items.length === 1
                  ? formatValue(items[0].value, spec.format)
                  : formatValue(
                      items.reduce((a, it) => a + it.value, 0),
                      spec.format,
                    )}
              </div>
            </div>
          );
        })}
      </div>
      <Legend
        items={L.seriesNames.map((n, i) => ({ name: n, color: colorFor(i, count, theme) }))}
      />
      <TableTwin
        columns={[
          { key: spec.x, label: humanize(spec.x) },
          ...(spec.series
            ? [{ key: spec.series, label: humanize(spec.series), format: 'text' as const }]
            : []),
          { key: spec.y, label: humanize(spec.y), format: spec.format },
        ]}
        rows={rows}
        spoke={spoke}
      />
    </div>
  );
}

export function LineChartView({
  rows,
  spec,
  theme,
  height,
  width = W,
}: {
  rows: Row[];
  spec: Extract<ChartSpec, { kind: 'line' }>;
  theme: ChartTheme;
  height?: number;
  width?: number;
}) {
  const H = height ?? Math.round(Math.max(200, Math.min(320, width * 0.28)));
  const L = layoutLines(rows, spec, width, H);
  const count = L.series.length;
  const baseline = L.value.map(Math.max(0, L.value.domain[0]));
  const xLabels = L.xs.map((x) => {
    for (const s of L.series) {
      const p = s.pts.find((q) => Math.abs(q.x - x) < 0.01);
      if (p)
        return p.xt !== null
          ? new Date(p.xt).toLocaleString('en-US', {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
              timeZone: 'UTC',
            })
          : p.xv;
    }
    return '';
  });
  const seriesData = L.series.map((s, i) => ({
    name: s.name === '__single' ? humanize(spec.y) : s.name,
    color: colorFor(i, count, theme),
    values: L.xs.map((x) => {
      const p = s.pts.find((q) => Math.abs(q.x - x) < 0.01);
      return p ? formatValue(p.yv, spec.format) : null;
    }),
  }));
  return (
    <div className="dv2-plot">
      <svg
        viewBox={`0 0 ${width} ${H}`}
        className="dv2-svg"
        role="img"
        aria-label={`${humanize(spec.y)} over ${humanize(spec.x)}`}
        data-dv2-line=""
        data-xs={JSON.stringify(L.xs.map((x) => Number(x.toFixed(1))))}
        data-xlabels={JSON.stringify(xLabels)}
        data-series={JSON.stringify(seriesData)}
      >
        {L.value.ticks.map((t) => (
          <g key={t}>
            <line
              className="dv2-grid"
              x1={L.plot.x}
              x2={L.plot.x + L.plot.w}
              y1={L.value.map(t)}
              y2={L.value.map(t)}
            />
            <text
              className="dv2-tick"
              x={L.plot.x - 6}
              y={L.value.map(t)}
              textAnchor="end"
              dominantBaseline="middle"
            >
              {formatTick(t, spec.format)}
            </text>
          </g>
        ))}
        {L.xTicks.map((t, i) => (
          <text
            // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
            key={i}
            className="dv2-tick"
            x={t.x}
            y={L.plot.y + L.plot.h + 16}
            textAnchor="middle"
          >
            {t.label}
          </text>
        ))}
        {L.series.map((s, i) => {
          const color = colorFor(i, count, theme);
          const pts = s.pts.map((p) => ({ x: p.x, y: p.y }));
          const last = pts[pts.length - 1];
          return (
            <g key={s.name}>
              {spec.area ? <path d={areaPath(pts, baseline)} fill={color} opacity={0.12} /> : null}
              <path
                d={linePath(pts)}
                fill="none"
                stroke={color}
                strokeWidth={LINE_WIDTH}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {last ? (
                <circle cx={last.x} cy={last.y} r={MARKER_R} fill={color} className="dv2-marker" />
              ) : null}
              {last && count <= 4 ? (
                <text className="dv2-label" x={last.x + 8} y={last.y} dominantBaseline="middle">
                  {formatValue(s.pts[s.pts.length - 1].yv, spec.format)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <Legend
        items={seriesData.map((s) => ({ name: s.name, color: s.color, kind: 'line' as const }))}
      />
      <TableTwin
        columns={[
          { key: spec.x, label: humanize(spec.x), format: 'text' },
          ...(spec.series
            ? [{ key: spec.series, label: humanize(spec.series), format: 'text' as const }]
            : []),
          { key: spec.y, label: humanize(spec.y), format: spec.format },
        ]}
        rows={rows}
      />
    </div>
  );
}

export function StripView({
  rows,
  spec,
  theme,
}: {
  rows: Row[];
  spec: Extract<ChartSpec, { kind: 'strip' }>;
  theme: ChartTheme;
}) {
  const segs = layoutStrip(rows, spec);
  return (
    <div className="dv2-plot">
      <div
        className="dv2-strip"
        role="img"
        aria-label={`Share of ${humanize(spec.value)} by ${humanize(spec.category)}`}
      >
        {segs.map((s) => {
          const color = seriesColor(s.index, theme.mode);
          const label = `${formatValue(s.share, 'ratio')} · ${formatValue(s.value, spec.format)}`;
          return (
            <div
              key={s.category}
              className="dv2-strip-seg"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: tab index is existing behavior
              tabIndex={0}
              style={{ width: `${s.share * 100}%`, background: color }}
              data-dv2-mark=""
              data-swatch={color}
              data-label={s.category}
              data-value={label}
            >
              {s.share >= 0.09 ? (
                <span className="dv2-strip-label">
                  {s.category} {formatValue(s.share, 'ratio')}
                </span>
              ) : (
                <span className="dv2-sr">{`${s.category}: ${label}`}</span>
              )}
            </div>
          );
        })}
      </div>
      <Legend
        items={segs.map((s) => ({ name: s.category, color: seriesColor(s.index, theme.mode) }))}
      />
      <TableTwin
        columns={[
          { key: spec.category, label: humanize(spec.category) },
          { key: spec.value, label: humanize(spec.value), format: spec.format },
        ]}
        rows={segs.map((s) => ({ [spec.category]: s.category, [spec.value]: s.value }))}
      />
    </div>
  );
}

export function SparklinesView({
  rows,
  spec,
  theme,
}: {
  rows: Row[];
  spec: Extract<ChartSpec, { kind: 'sparklines' }>;
  theme: ChartTheme;
}) {
  const list = layoutSparklines(rows, spec);
  return (
    <div className="dv2-plot">
      <div className="dv2-sparks">
        {list.map((s) => {
          const color = seriesColor(s.index, theme.mode);
          const { d, last } = sparklinePath(s.values, 160, 40);
          return (
            <div key={s.name} className="dv2-spark">
              <div className="dv2-spark-head">
                <span
                  className="dv2-swatch dv2-swatch-line"
                  style={{ background: color }}
                  aria-hidden="true"
                />
                {s.name}
              </div>
              <svg
                viewBox="0 0 160 40"
                className="dv2-spark-svg"
                role="img"
                aria-label={`${s.name} trend`}
              >
                <path
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={LINE_WIDTH}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
                {last ? (
                  <circle cx={last.x} cy={last.y} r={3.5} fill={color} className="dv2-marker" />
                ) : null}
              </svg>
              <div className="dv2-spark-value dv2-num">{formatValue(s.last, spec.format)}</div>
            </div>
          );
        })}
      </div>
      <TableTwin
        columns={[
          { key: spec.series, label: humanize(spec.series) },
          { key: spec.x, label: humanize(spec.x), format: 'text' },
          { key: spec.y, label: humanize(spec.y), format: spec.format },
        ]}
        rows={rows}
      />
    </div>
  );
}

export function ChartView({
  block,
  rows,
  theme,
  width = W,
}: {
  block: ChartBlock;
  rows: Row[];
  theme: ChartTheme;
  width?: number;
}) {
  const data = applyTransform(rows, block.transform);
  if (!data.length) return <p className="dv2-empty">No data.</p>;
  // the figure has ~2rem of padding inside its share of the page
  const plotWidth = Math.max(320, width - 34);
  switch (block.chart.kind) {
    case 'bar':
      return (
        <BarChartView
          rows={data}
          spec={block.chart}
          theme={theme}
          height={block.height}
          width={plotWidth}
        />
      );
    case 'line':
      return (
        <LineChartView
          rows={data}
          spec={block.chart}
          theme={theme}
          height={block.height}
          width={plotWidth}
        />
      );
    case 'strip':
      return <StripView rows={data} spec={block.chart} theme={theme} />;
    case 'sparklines':
      return <SparklinesView rows={data} spec={block.chart} theme={theme} />;
  }
}
