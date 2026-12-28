/**
 * Pure chart geometry for the server-rendered SVG layer: scales, ticks, paths
 * and series shaping. No DOM, no React — the components in
 * components/dashboards/v2 turn these numbers into markup.
 *
 * Mark specs follow the dataviz method: bars <= 24px thick with a 4px rounded
 * data end, 2px lines, >= 8px markers, a 2px surface gap between touching
 * fills, hairline solid grid.
 */

import { toNumber } from './format';
import type { BarChart, ChartTransform, LineChart, SparklinesChart, StripChart } from './types';

export type Row = Record<string, unknown>;

export const BAR_MAX_THICKNESS = 24;
export const BAR_GAP = 2;
export const LINE_WIDTH = 2;
export const MARKER_R = 4;

// ---- transforms --------------------------------------------------------------

export function applyTransform(rows: Row[], t?: ChartTransform): Row[] {
  let out = rows;
  if (t?.filterIn) {
    const { col, values } = t.filterIn;
    const set = new Set(values.map((v) => String(v)));
    out = out.filter((r) => set.has(String(r[col])));
  }
  if (t?.fold) {
    const { columns, as, labels } = t.fold;
    const [seriesKey, valueKey] = as;
    const folded: Row[] = [];
    for (const r of out) {
      for (const c of columns) {
        const rest: Row = {};
        for (const [k, v] of Object.entries(r)) if (!columns.includes(k)) rest[k] = v;
        folded.push({ ...rest, [seriesKey]: labels?.[c] ?? c, [valueKey]: r[c] });
      }
    }
    out = folded;
  }
  return out;
}

// ---- scales & ticks ------------------------------------------------------------

export interface LinearScale {
  domain: [number, number];
  range: [number, number];
  map: (v: number) => number;
  ticks: number[];
}

/** "Nice" tick step for a span and a desired count (1/2/5 × 10^k). */
export function niceStep(span: number, count: number): number {
  if (!(span > 0) || !(count > 0)) return 1;
  const raw = span / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const frac = raw / pow;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * pow;
}

/**
 * Linear scale anchored at zero for magnitudes (bars always grow from a
 * baseline). Negative data extends the domain below zero.
 */
export function linearScale(
  values: number[],
  range: [number, number],
  opts: { zero?: boolean; tickCount?: number } = {},
): LinearScale {
  const finite = values.filter((v) => Number.isFinite(v));
  let lo = finite.length ? Math.min(...finite) : 0;
  let hi = finite.length ? Math.max(...finite) : 1;
  if (opts.zero !== false) {
    lo = Math.min(0, lo);
    hi = Math.max(0, hi);
  }
  if (hi === lo) hi = lo + (lo === 0 ? 1 : Math.abs(lo) * 0.1);
  const step = niceStep(hi - lo, opts.tickCount ?? 4);
  const dlo = Math.floor(lo / step) * step;
  const dhi = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let t = dlo; t <= dhi + step / 1e6; t += step)
    ticks.push(Math.abs(t) < step / 1e6 ? 0 : Number(t.toFixed(10)));
  const [r0, r1] = range;
  const map = (v: number) => r0 + ((v - dlo) / (dhi - dlo || 1)) * (r1 - r0);
  return { domain: [dlo, dhi], range, map, ticks };
}

export interface BandScale {
  categories: string[];
  bandWidth: number;
  /** left edge of a band */
  start: (cat: string) => number;
  center: (cat: string) => number;
}

export function bandScale(
  categories: string[],
  range: [number, number],
  paddingRatio = 0.25,
): BandScale {
  const n = Math.max(1, categories.length);
  const total = range[1] - range[0];
  const step = total / n;
  const bandWidth = step * (1 - paddingRatio);
  const pad = (step - bandWidth) / 2;
  const index = new Map(categories.map((c, i) => [c, i]));
  const start = (c: string) => range[0] + (index.get(c) ?? 0) * step + pad;
  return { categories, bandWidth, start, center: (c) => start(c) + bandWidth / 2 };
}

export function timeScale(
  times: number[],
  range: [number, number],
): { map: (t: number) => number; ticks: number[]; domain: [number, number] } {
  const finite = times.filter((t) => Number.isFinite(t));
  const lo = finite.length ? Math.min(...finite) : 0;
  let hi = finite.length ? Math.max(...finite) : 1;
  if (hi === lo) hi = lo + 3600e3;
  const span = hi - lo;
  const candidates = [
    60e3,
    5 * 60e3,
    15 * 60e3,
    30 * 60e3,
    3600e3,
    3 * 3600e3,
    6 * 3600e3,
    12 * 3600e3,
    86400e3,
    2 * 86400e3,
    7 * 86400e3,
    14 * 86400e3,
    30 * 86400e3,
    90 * 86400e3,
    365 * 86400e3,
  ];
  const step = candidates.find((c) => span / c <= 6) ?? candidates[candidates.length - 1];
  const ticks: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t);
  const map = (t: number) => range[0] + ((t - lo) / (hi - lo)) * (range[1] - range[0]);
  return { map, ticks, domain: [lo, hi] };
}

export function parseTime(v: unknown): number | null {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v > 1e12 ? v : v > 1e9 ? v * 1000 : null;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** Tick label for a time axis, coarse enough for the span. */
export function formatTimeTick(t: number, spanMs: number): string {
  const d = new Date(t);
  if (spanMs <= 2 * 86400e3)
    return d.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'UTC',
    });
  if (spanMs <= 400 * 86400e3)
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// ---- series shaping --------------------------------------------------------------

export interface Series {
  name: string;
  points: { x: string; xt: number | null; y: number | null; row: Row }[];
}

/** Order categories/series: explicit `sort` first (in that order), then first appearance. */
export function orderedKeys(rows: Row[], field: string, sort?: string[]): string[] {
  const seen: string[] = [];
  const set = new Set<string>();
  for (const s of sort ?? [])
    if (!set.has(s)) {
      set.add(s);
      seen.push(s);
    }
  for (const r of rows) {
    const k = String(r[field] ?? '');
    if (!set.has(k)) {
      set.add(k);
      seen.push(k);
    }
  }
  return seen.filter((k) => rows.some((r) => String(r[field] ?? '') === k));
}

export function shapeSeries(
  rows: Row[],
  spec: { x: string; y: string; series?: string; seriesOrder?: string[]; sort?: string[] },
): Series[] {
  const names = spec.series ? orderedKeys(rows, spec.series, spec.seriesOrder) : ['__single'];
  const cats = orderedKeys(rows, spec.x, spec.sort);
  return names.map((name) => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const own = spec.series ? rows.filter((r) => String(r[spec.series!] ?? '') === name) : rows;
    const byX = new Map(own.map((r) => [String(r[spec.x] ?? ''), r]));
    const points = cats.map((x) => {
      const row = byX.get(x);
      return {
        x,
        xt: parseTime(row?.[spec.x] ?? x),
        y: row ? toNumber(row[spec.y]) : null,
        row: row ?? {},
      };
    });
    return { name, points };
  });
}

// ---- paths -------------------------------------------------------------------------

export function linePath(pts: { x: number; y: number }[]): string {
  if (!pts.length) return '';
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join('');
}

export function areaPath(pts: { x: number; y: number }[], baselineY: number): string {
  if (!pts.length) return '';
  const top = linePath(pts);
  const last = pts[pts.length - 1];
  return `${top}L${last.x.toFixed(2)},${baselineY.toFixed(2)}L${pts[0].x.toFixed(2)},${baselineY.toFixed(2)}Z`;
}

/** Bar with a 4px rounded data end and a square baseline edge. */
export function barPath(
  x: number,
  y: number,
  w: number,
  h: number,
  orient: 'vertical' | 'horizontal',
  r = 4,
): string {
  const rr = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  if (h <= 0 || w <= 0) return '';
  if (orient === 'vertical') {
    // rounded top corners, flat bottom
    return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
  }
  // rounded right corners, flat left
  return `M${x},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h - rr}Q${x + w},${y + h} ${x + w - rr},${y + h}H${x}Z`;
}

/** Sparkline polyline in a small box; returns path and the last point. */
export function sparklinePath(
  values: number[],
  w: number,
  h: number,
  pad = 2,
): { d: string; last: { x: number; y: number } | null } {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length < 2) return { d: '', last: null };
  const lo = Math.min(...finite),
    hi = Math.max(...finite);
  const span = hi - lo || 1;
  const pts = values.map((v, i) => ({
    x: pad + (i / (values.length - 1)) * (w - 2 * pad),
    y: pad + (1 - (v - lo) / span) * (h - 2 * pad),
  }));
  return { d: linePath(pts), last: pts[pts.length - 1] };
}

// ---- layouts -----------------------------------------------------------------------

export interface BarLayoutItem {
  category: string;
  series: string;
  seriesIndex: number;
  value: number;
  /** stacked start/end in data units */
  v0: number;
  v1: number;
  x: number;
  y: number;
  w: number;
  h: number;
  row: Row;
}

export interface BarLayout {
  items: BarLayoutItem[];
  categories: string[];
  seriesNames: string[];
  value: LinearScale;
  band: BandScale;
  plot: { x: number; y: number; w: number; h: number };
  orient: 'vertical' | 'horizontal';
}

export const PLOT_MARGIN = { top: 8, right: 12, bottom: 28, left: 48 };

export function layoutBars(rows: Row[], spec: BarChart, width: number, height: number): BarLayout {
  const orient = spec.orient ?? 'vertical';
  const series = shapeSeries(rows, spec);
  const seriesNames = series.map((s) => s.name);
  const categories = series[0]?.points.map((p) => p.x) ?? [];
  const stacked = !!spec.stack && seriesNames.length > 1;
  const normalize = spec.stack === 'normalize';

  const m = orient === 'vertical' ? PLOT_MARGIN : { top: 8, right: 40, bottom: 24, left: 8 };
  const plot = {
    x: m.left,
    y: m.top,
    w: Math.max(10, width - m.left - m.right),
    h: Math.max(10, height - m.top - m.bottom),
  };

  // value extent
  const totals = new Map<string, { pos: number; neg: number }>();
  const all: number[] = [];
  for (const s of series)
    for (const p of s.points) {
      if (p.y === null) continue;
      const t = totals.get(p.x) ?? { pos: 0, neg: 0 };
      if (p.y >= 0) t.pos += p.y;
      else t.neg += p.y;
      totals.set(p.x, t);
      all.push(p.y);
    }
  let extent: number[] = all;
  if (stacked) extent = [...totals.values()].flatMap((t) => [t.pos, t.neg]);
  if (normalize) extent = [0, 1];

  const valueRange: [number, number] =
    orient === 'vertical' ? [plot.y + plot.h, plot.y] : [plot.x, plot.x + plot.w];
  const value = linearScale(extent, valueRange, { tickCount: orient === 'vertical' ? 4 : 3 });
  const bandRange: [number, number] =
    orient === 'vertical' ? [plot.x, plot.x + plot.w] : [plot.y, plot.y + plot.h];
  const band = bandScale(categories, bandRange, 0.3);

  const groups = stacked ? 1 : seriesNames.length;
  const slot = band.bandWidth / groups;
  const thick = Math.min(BAR_MAX_THICKNESS, Math.max(2, slot - (groups > 1 ? BAR_GAP : 0)));

  const items: BarLayoutItem[] = [];
  const running = new Map<string, { pos: number; neg: number }>();
  series.forEach((s, si) => {
    s.points.forEach((p) => {
      if (p.y === null) return;
      let v0 = 0,
        v1 = p.y;
      if (stacked) {
        const r = running.get(p.x) ?? { pos: 0, neg: 0 };
        if (p.y >= 0) {
          v0 = r.pos;
          v1 = r.pos + p.y;
          r.pos = v1;
        } else {
          v0 = r.neg;
          v1 = r.neg + p.y;
          r.neg = v1;
        }
        running.set(p.x, r);
        if (normalize) {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const t = totals.get(p.x)!;
          const denom = t.pos - t.neg || 1;
          v0 /= denom;
          v1 /= denom;
        }
      }
      const a = value.map(v0),
        b = value.map(v1);
      const bandStart =
        band.start(p.x) + (stacked ? (band.bandWidth - thick) / 2 : si * slot + (slot - thick) / 2);
      // 2px surface gap between stacked segments (subtract from the far end)
      const gap = stacked && si > 0 ? BAR_GAP : 0;
      if (orient === 'vertical') {
        const top = Math.min(a, b),
          bottom = Math.max(a, b);
        items.push({
          category: p.x,
          series: s.name,
          seriesIndex: si,
          value: p.y,
          v0,
          v1,
          x: bandStart,
          y: top,
          w: thick,
          h: Math.max(0, bottom - top - gap),
          row: p.row,
        });
      } else {
        const left = Math.min(a, b),
          right = Math.max(a, b);
        items.push({
          category: p.x,
          series: s.name,
          seriesIndex: si,
          value: p.y,
          v0,
          v1,
          x: left + gap,
          y: bandStart,
          w: Math.max(0, right - left - gap),
          h: thick,
          row: p.row,
        });
      }
    });
  });
  return { items, categories, seriesNames, value, band, plot, orient };
}

export interface LineLayout {
  series: {
    name: string;
    index: number;
    pts: { x: number; y: number; xv: string; xt: number | null; yv: number; row: Row }[];
  }[];
  value: LinearScale;
  xTicks: { x: number; label: string }[];
  plot: { x: number; y: number; w: number; h: number };
  xs: number[];
}

export function layoutLines(
  rows: Row[],
  spec: LineChart,
  width: number,
  height: number,
): LineLayout {
  const shaped = shapeSeries(rows, spec);
  const m = PLOT_MARGIN;
  const plot = {
    x: m.left,
    y: m.top,
    w: Math.max(10, width - m.left - m.right),
    h: Math.max(10, height - m.top - m.bottom),
  };
  const ys = shaped.flatMap((s) => s.points.map((p) => p.y).filter((y): y is number => y !== null));
  const value = linearScale(ys, [plot.y + plot.h, plot.y], { zero: !!spec.area, tickCount: 4 });
  const isTime = (spec.xType ?? 'time') === 'time' && shaped[0]?.points.every((p) => p.xt !== null);
  let xOf: (p: { x: string; xt: number | null }) => number;
  let xTicks: { x: number; label: string }[];
  if (isTime) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const ts = shaped.flatMap((s) => s.points.map((p) => p.xt!));
    const t = timeScale(ts, [plot.x, plot.x + plot.w]);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    xOf = (p) => t.map(p.xt!);
    const span = t.domain[1] - t.domain[0];
    xTicks = t.ticks.map((tk) => ({ x: t.map(tk), label: formatTimeTick(tk, span) }));
  } else {
    const cats = shaped[0]?.points.map((p) => p.x) ?? [];
    const band = bandScale(cats, [plot.x, plot.x + plot.w], 0);
    xOf = (p) => band.center(p.x);
    const every = Math.max(1, Math.ceil(cats.length / 6));
    xTicks = cats.filter((_, i) => i % every === 0).map((c) => ({ x: band.center(c), label: c }));
  }
  const xsSet = new Set<number>();
  const series = shaped.map((s, index) => ({
    name: s.name,
    index,
    pts: s.points
      .filter((p) => p.y !== null)
      .map((p) => {
        const x = xOf(p);
        xsSet.add(x);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        return { x, y: value.map(p.y!), xv: p.x, xt: p.xt, yv: p.y!, row: p.row };
      }),
  }));
  return { series, value, xTicks, plot, xs: [...xsSet].sort((a, b) => a - b) };
}

export interface StripSegment {
  category: string;
  index: number;
  value: number;
  share: number;
  x0: number;
  x1: number;
}

export function layoutStrip(rows: Row[], spec: StripChart): StripSegment[] {
  const cats = orderedKeys(rows, spec.category, spec.sort);
  const vals = cats.map((c) => {
    const v = rows
      .filter((r) => String(r[spec.category] ?? '') === c)
      .reduce((acc, r) => acc + (toNumber(r[spec.value]) ?? 0), 0);
    return Math.max(0, v);
  });
  const total = vals.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  return cats.map((category, index) => {
    const share = vals[index] / total;
    const seg = { category, index, value: vals[index], share, x0: acc, x1: acc + share };
    acc += share;
    return seg;
  });
}

export function layoutSparklines(
  rows: Row[],
  spec: SparklinesChart,
): { name: string; index: number; values: number[]; last: number | null }[] {
  const shaped = shapeSeries(rows, {
    x: spec.x,
    y: spec.y,
    series: spec.series,
    seriesOrder: spec.seriesOrder,
  });
  return shaped.map((s, index) => {
    const values = s.points.map((p) => p.y).filter((y): y is number => y !== null);
    return { name: s.name, index, values, last: values.length ? values[values.length - 1] : null };
  });
}
