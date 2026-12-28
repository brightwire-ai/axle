import { describe, expect, it } from 'vitest';
import {
  clampGrid,
  DEFAULT_COLS,
  findOverlaps,
  minHeightForH,
  panelPlacementStyle,
  ROW_UNIT_PX,
  rectsOverlap,
} from '@/lib/dashboards/layout';

describe('clampGrid', () => {
  it('passes through in-range geometry', () => {
    const { grid, warnings } = clampGrid({ x: 2, y: 1, w: 4, h: 3 }, 12);
    expect(grid).toEqual({ x: 2, y: 1, w: 4, h: 3 });
    expect(warnings).toEqual([]);
  });

  it('clamps negative x/y to 0 with warnings', () => {
    const { grid, warnings } = clampGrid({ x: -3, y: -1, w: 4, h: 2 }, 12);
    expect(grid.x).toBe(0);
    expect(grid.y).toBe(0);
    expect(warnings.some((w) => w.code === 'x_negative')).toBe(true);
    expect(warnings.some((w) => w.code === 'y_negative')).toBe(true);
  });

  it('clamps w > cols and x overflow so panel stays in band', () => {
    const wide = clampGrid({ x: 0, y: 0, w: 20, h: 2 }, 12);
    expect(wide.grid.w).toBe(12);
    expect(wide.grid.x).toBe(0);

    const overflow = clampGrid({ x: 10, y: 0, w: 6, h: 2 }, 12);
    expect(overflow.grid.x + overflow.grid.w).toBeLessThanOrEqual(12);
    expect(overflow.warnings.some((w) => w.code === 'x_overflow')).toBe(true);
  });

  it('clamps h < 1 to 1', () => {
    const { grid, warnings } = clampGrid({ x: 0, y: 0, w: 6, h: 0 }, 12);
    expect(grid.h).toBe(1);
    expect(warnings.some((w) => w.code === 'h_lt_1')).toBe(true);
  });

  it('never drops a panel — missing grid becomes full-width row', () => {
    const { grid } = clampGrid(undefined, 12);
    expect(grid.w).toBe(12);
    expect(grid.h).toBeGreaterThanOrEqual(1);
  });
});

describe('panelPlacementStyle', () => {
  it('emits 1-based column/row CSS vars (x+1 / span w, y+1 / span h)', () => {
    const style = panelPlacementStyle({ x: 3, y: 2, w: 6, h: 4 });
    expect(style['--panel-col-start']).toBe('4');
    expect(style['--panel-col-span']).toBe('6');
    expect(style['--panel-row-start']).toBe('3');
    expect(style['--panel-row-span']).toBe('4');
    expect(style.minHeight).toBe(`${4 * ROW_UNIT_PX}px`);
  });

  it('maps h to min-height via ROW_UNIT_PX', () => {
    expect(minHeightForH(1)).toBe(`${ROW_UNIT_PX}px`);
    expect(minHeightForH(5)).toBe(`${5 * ROW_UNIT_PX}px`);
  });
});

describe('same-y split and holes', () => {
  it('same-y side-by-side panels do not overlap (6|6 on 12)', () => {
    const left = clampGrid({ x: 0, y: 0, w: 6, h: 3 }, DEFAULT_COLS).grid;
    const right = clampGrid({ x: 6, y: 0, w: 6, h: 3 }, DEFAULT_COLS).grid;
    expect(rectsOverlap({ id: 'L', ...left }, { id: 'R', ...right })).toBe(false);
    // placement starts: col 1 and col 7
    expect(panelPlacementStyle(left)['--panel-col-start']).toBe('1');
    expect(panelPlacementStyle(right)['--panel-col-start']).toBe('7');
  });

  it('explicit x hole is preserved (gap between panels)', () => {
    const a = clampGrid({ x: 0, y: 1, w: 4, h: 2 }, 12).grid;
    const b = clampGrid({ x: 8, y: 1, w: 4, h: 2 }, 12).grid;
    expect(a.x + a.w).toBe(4);
    expect(b.x).toBe(8);
    // hole columns 4..7 empty — not an overlap
    expect(
      findOverlaps([
        { id: 'a', grid: a },
        { id: 'b', grid: b },
      ]),
    ).toEqual([]);
  });
});

describe('overlap detection', () => {
  it('detects overlapping panels', () => {
    const hits = findOverlaps([
      { id: 'a', grid: { x: 0, y: 0, w: 8, h: 2 } },
      { id: 'b', grid: { x: 4, y: 0, w: 8, h: 2 } },
    ]);
    expect(hits).toEqual([{ a: 'a', b: 'b' }]);
  });

  it('edge-touching panels are not overlaps', () => {
    const hits = findOverlaps([
      { id: 'a', grid: { x: 0, y: 0, w: 6, h: 2 } },
      { id: 'b', grid: { x: 6, y: 0, w: 6, h: 2 } },
    ]);
    expect(hits).toEqual([]);
  });
});
