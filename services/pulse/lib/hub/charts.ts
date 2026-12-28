/**
 * Geometry for the hub's server-rendered SVG charts (card HP19): pure functions, no DOM, no chart library. The marks
 * live in a fixed unit box (PLOT_W x PLOT_H) drawn with preserveAspectRatio="none", so they fill any width; text
 * (ticks, dates, labels) is HTML placed by percentage beside the plot, so it stays legible on a phone instead of
 * shrinking with the SVG.
 */

export const PLOT_W = 1000;
export const PLOT_H = 300;

/** A "nice" axis maximum (1, 2, 2.5, 5 x 10^k) at or above `max`, and evenly spaced ticks from 0 to it. */
export function niceScale(max: number, tickCount = 4): { max: number; ticks: number[] } {
  if (!Number.isFinite(max) || max <= 0) return { max: 1, ticks: [0, 1] };
  const raw = max / tickCount;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw - 1e-12) ?? 10 * mag;
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
  return { max: top, ticks };
}

/** Linear value -> y in the plot box (0 at the bottom). */
export const yOf = (v: number, max: number, h = PLOT_H) =>
  max > 0 ? h - (Math.max(0, v) / max) * h : h;

export interface BarRect {
  x: number;
  y: number;
  w: number;
  h: number;
  value: number;
  series: number;
  slot: number;
}

export interface StackedBars {
  max: number;
  ticks: number[];
  /** One entry per slot (day), bottom segment first; zero-height segments are left out. */
  slots: { x: number; w: number; total: number; rects: BarRect[] }[];
  /** y of the reference line, when one is given and positive. */
  refY: number | null;
}

/**
 * Stacked columns: `series[s][i]` is series s on slot i. Slots share the width evenly; `gap` is the share of a slot
 * left empty between columns. The scale covers the tallest stack and the reference value.
 */
export function stackedBars(
  series: number[][],
  slotCount: number,
  opts: { ref?: number | null; gap?: number; w?: number; h?: number } = {},
): StackedBars {
  const w = opts.w ?? PLOT_W;
  const h = opts.h ?? PLOT_H;
  const gap = opts.gap ?? 0.25;
  const totals = Array.from({ length: slotCount }, (_, i) =>
    series.reduce((s, v) => s + Math.max(0, v[i] ?? 0), 0),
  );
  const ref = opts.ref != null && Number.isFinite(opts.ref) && opts.ref > 0 ? opts.ref : null;
  const { max, ticks } = niceScale(Math.max(0, ...totals, ref ?? 0));
  const slotW = slotCount > 0 ? w / slotCount : w;
  const barW = slotW * (1 - gap);
  const slots = totals.map((total, i) => {
    const x = i * slotW + (slotW - barW) / 2;
    let base = 0;
    const rects: BarRect[] = [];
    series.forEach((v, s) => {
      const value = Math.max(0, v[i] ?? 0);
      if (value <= 0) return;
      const y0 = yOf(base, max, h);
      const y1 = yOf(base + value, max, h);
      rects.push({ x, y: y1, w: barW, h: y0 - y1, value, series: s, slot: i });
      base += value;
    });
    return { x, w: barW, total, rects };
  });
  return { max, ticks, slots, refY: ref != null ? yOf(ref, max, h) : null };
}

/** Indices of the slots that get a date label: first, last and about every `every` in between. */
export function labelSlots(count: number, every = 7): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const out = new Set<number>([0, count - 1]);
  for (let i = every; i < count - Math.ceil(every / 2); i += every) out.add(i);
  return [...out].sort((a, b) => a - b);
}

export interface BulletRow {
  actual: number;
  projected: number | null;
  target: number | null;
}
export interface BulletGeom {
  actualW: number;
  projectedX: number;
  projectedW: number;
  targetX: number | null;
  over: boolean;
}

/** Shared maximum of bullet rows (actual, projection and target), as a nice scale. */
export function bulletMax(rows: BulletRow[]): number {
  const m = Math.max(0, ...rows.flatMap((r) => [r.actual, r.projected ?? 0, r.target ?? 0]));
  return niceScale(m).max;
}

/** One bullet row in a 0..w box: the actual bar, the projected extension past it, the target tick. */
export function bullet(row: BulletRow, max: number, w = PLOT_W): BulletGeom {
  const x = (v: number) => (max > 0 ? (Math.max(0, Math.min(v, max)) / max) * w : 0);
  const actualW = x(row.actual);
  const projEnd = row.projected != null ? x(row.projected) : actualW;
  return {
    actualW,
    projectedX: actualW,
    projectedW: Math.max(0, projEnd - actualW),
    targetX: row.target != null && row.target > 0 ? x(row.target) : null,
    over: row.target != null && row.target > 0 && (row.projected ?? row.actual) > row.target,
  };
}

/** Percent string for CSS placement. */
export const pct = (v: number, of: number) => `${of > 0 ? Math.round((v / of) * 10000) / 100 : 0}%`;
