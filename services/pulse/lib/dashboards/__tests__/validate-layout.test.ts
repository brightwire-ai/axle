import { describe, expect, it } from 'vitest';
import type { DashboardSpec, Panel } from '@/lib/dashboards/types';
import { validateDashboard, validateDashboardDetailed } from '@/lib/dashboards/validate';

function base(panels: Panel[], cols = 12): DashboardSpec {
  return {
    schema: 'pulse.dashboard.v1',
    id: 'layout-demo',
    section: 'ops',
    title: 'Layout Demo',
    visibility: 'shared',
    layout: { cols },
    panels,
  };
}

const md = (id: string, grid: { x: number; y: number; w: number; h: number }): Panel => ({
  id,
  type: 'markdown',
  grid,
  content: id,
});

describe('validateDashboard — layout packing policy', () => {
  it('accepts same-y split (side-by-side) with no errors/warnings', () => {
    const result = validateDashboardDetailed(
      base([md('left', { x: 0, y: 0, w: 6, h: 3 }), md('right', { x: 6, y: 0, w: 6, h: 3 })]),
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('accepts explicit x hole (gap) without overlap warning', () => {
    const result = validateDashboardDetailed(
      base([md('a', { x: 0, y: 2, w: 3, h: 2 }), md('b', { x: 9, y: 2, w: 3, h: 2 })]),
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings.filter((w) => /overlap/i.test(w))).toEqual([]);
  });

  it('clamp-with-warnings: x overflow does not hard-error (legacy boards)', () => {
    const detailed = validateDashboardDetailed(base([md('wide', { x: 10, y: 0, w: 6, h: 2 })]));
    // Store gate stays green
    expect(detailed.errors).toEqual([]);
    expect(validateDashboard(base([md('wide', { x: 10, y: 0, w: 6, h: 2 })]))).toEqual([]);
    expect(detailed.warnings.some((w) => /clamped|exceeds/i.test(w))).toBe(true);
  });

  it('clamp-with-warnings: w > cols warns but does not reject', () => {
    const detailed = validateDashboardDetailed(base([md('fullish', { x: 0, y: 0, w: 20, h: 2 })]));
    expect(detailed.errors).toEqual([]);
    expect(detailed.warnings.some((w) => /grid\.w/i.test(w))).toBe(true);
  });

  it('overlap policy: warn only, do not reject', () => {
    const detailed = validateDashboardDetailed(
      base([md('a', { x: 0, y: 0, w: 8, h: 3 }), md('b', { x: 4, y: 1, w: 8, h: 3 })]),
    );
    expect(detailed.errors).toEqual([]);
    expect(detailed.warnings.some((w) => /overlap/i.test(w))).toBe(true);
  });

  it('still hard-errors on non-numeric grid fields', () => {
    const bad = base([
      {
        id: 'bad',
        type: 'markdown',
        // @ts-expect-error intentional
        grid: { x: 'nope', y: 0, w: 6, h: 2 },
        content: 'x',
      },
    ]);
    const errors = validateDashboard(bad);
    expect(errors.some((e) => /grid\.x must be a number/.test(e))).toBe(true);
  });

  it('respects layout.cols when clamping', () => {
    const detailed = validateDashboardDetailed(base([md('p', { x: 4, y: 0, w: 4, h: 1 })], 6));
    // x=4 w=4 on 6-col → overflow clamp warning
    expect(detailed.errors).toEqual([]);
    expect(detailed.warnings.length).toBeGreaterThan(0);
  });
});
