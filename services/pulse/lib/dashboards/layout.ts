/**
 * Dashboard grid packing helpers (pulse.dashboard.v1).
 *
 * Placement model (md+):
 *   grid-column: (x + 1) / span w
 *   grid-row:    (y + 1) / span h
 *   min-height:  h * ROW_UNIT_PX
 *
 * Narrow breakpoint (< md / 768px): panels stack full-width in document order;
 * explicit x/y placement is ignored so mobile never horizontal-scrolls.
 *
 * Out-of-range policy: **clamp-with-warnings** (see validate.ts).
 * Overlap policy: allow at render time; validate emits warnings (no auto-reflow).
 */

import type { GridPos } from './types';

/** Default column count when layout.cols is missing. */
export const DEFAULT_COLS = 12;

/**
 * Row unit → CSS min-height. Keep simple: each grid.h unit is this many px.
 * h=1 ≈ compact KPI strip; h=4 ≈ chart panel.
 */
export const ROW_UNIT_PX = 72;

export type ClampWarning = {
  code:
    | 'x_negative'
    | 'y_negative'
    | 'w_lt_1'
    | 'h_lt_1'
    | 'w_gt_cols'
    | 'x_overflow'
    | 'y_non_finite'
    | 'x_non_finite'
    | 'w_non_finite'
    | 'h_non_finite';
  message: string;
};

function finiteNumber(n: unknown, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

/**
 * Clamp a panel grid into a valid [0, cols) packing box.
 * Never drops the panel — always returns a placeable GridPos.
 */
export function clampGrid(
  grid: Partial<GridPos> | null | undefined,
  cols: number = DEFAULT_COLS,
): { grid: GridPos; warnings: ClampWarning[] } {
  const safeCols =
    typeof cols === 'number' && Number.isFinite(cols) && cols >= 1
      ? Math.floor(cols)
      : DEFAULT_COLS;

  const warnings: ClampWarning[] = [];
  const raw = grid ?? {};

  let x = finiteNumber(raw.x, 0);
  let y = finiteNumber(raw.y, 0);
  let w = finiteNumber(raw.w, safeCols);
  let h = finiteNumber(raw.h, 1);

  if (typeof raw.x !== 'number' || !Number.isFinite(raw.x)) {
    warnings.push({
      code: 'x_non_finite',
      message: `grid.x non-finite; clamped to ${x}`,
    });
  }
  if (typeof raw.y !== 'number' || !Number.isFinite(raw.y)) {
    warnings.push({
      code: 'y_non_finite',
      message: `grid.y non-finite; clamped to ${y}`,
    });
  }
  if (typeof raw.w !== 'number' || !Number.isFinite(raw.w)) {
    warnings.push({
      code: 'w_non_finite',
      message: `grid.w non-finite; clamped to ${w}`,
    });
  }
  if (typeof raw.h !== 'number' || !Number.isFinite(raw.h)) {
    warnings.push({
      code: 'h_non_finite',
      message: `grid.h non-finite; clamped to ${h}`,
    });
  }

  if (x < 0) {
    warnings.push({ code: 'x_negative', message: `grid.x ${x} < 0; clamped to 0` });
    x = 0;
  }
  if (y < 0) {
    warnings.push({ code: 'y_negative', message: `grid.y ${y} < 0; clamped to 0` });
    y = 0;
  }
  if (w < 1) {
    warnings.push({ code: 'w_lt_1', message: `grid.w ${w} < 1; clamped to 1` });
    w = 1;
  }
  if (h < 1) {
    warnings.push({ code: 'h_lt_1', message: `grid.h ${h} < 1; clamped to 1` });
    h = 1;
  }

  // Integer packing
  x = Math.floor(x);
  y = Math.floor(y);
  w = Math.floor(w);
  h = Math.floor(h);

  if (w > safeCols) {
    warnings.push({
      code: 'w_gt_cols',
      message: `grid.w ${w} > cols ${safeCols}; clamped to ${safeCols}`,
    });
    w = safeCols;
  }

  if (x + w > safeCols) {
    const nextX = Math.max(0, safeCols - w);
    warnings.push({
      code: 'x_overflow',
      message: `grid.x+w (${x}+${w}) exceeds cols ${safeCols}; x clamped to ${nextX}`,
    });
    x = nextX;
  }

  return { grid: { x, y, w, h }, warnings };
}

/** CSS min-height for a clamped h. */
export function minHeightForH(h: number): string {
  const units = Math.max(1, Math.floor(finiteNumber(h, 1)));
  return `${units * ROW_UNIT_PX}px`;
}

// Avoid importing React types into a pure lib — structural match is enough.
export type PanelPlacementStyle = Record<string, string | number>;

/**
 * Inline style for md+ explicit placement. Pair with `.dashboard-grid` /
 * `.dashboard-panel` classes so <md stacks full-width.
 */
export function panelPlacementStyle(grid: GridPos): PanelPlacementStyle {
  const { x, y, w, h } = grid;
  return {
    // Custom props consumed by globals.css at md+
    '--panel-col-start': String(x + 1),
    '--panel-col-span': String(w),
    '--panel-row-start': String(y + 1),
    '--panel-row-span': String(h),
    minHeight: minHeightForH(h),
  };
}

export type Rect = { id: string; x: number; y: number; w: number; h: number };

/** Axis-aligned overlap (exclusive edges). Touching edges do not count. */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Pairwise overlap warnings using clamped geometry. */
export function findOverlaps(panels: { id: string; grid: GridPos }[]): { a: string; b: string }[] {
  const hits: { a: string; b: string }[] = [];
  for (let i = 0; i < panels.length; i++) {
    for (let j = i + 1; j < panels.length; j++) {
      const A = { id: panels[i].id, ...panels[i].grid };
      const B = { id: panels[j].id, ...panels[j].grid };
      if (rectsOverlap(A, B)) hits.push({ a: A.id, b: B.id });
    }
  }
  return hits;
}
