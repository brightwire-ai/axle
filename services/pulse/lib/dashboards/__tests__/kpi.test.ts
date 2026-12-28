import { describe, expect, it } from 'vitest';
import {
  extractKpiScalar,
  kpiDeltaTone,
  kpiTargetProgress,
  resolveKpiValue,
} from '@/lib/dashboards/kpi';

describe('KPI v2 helpers', () => {
  it('extracts the aggregate scalar from row[0], preferring value', () => {
    expect(extractKpiScalar([{ label: 'total', value: 42, other: 9 }])).toBe(42);
    expect(extractKpiScalar([{ total: 7 }])).toBe(7);
    expect(extractKpiScalar([{ value: '3.5' }])).toBe(3.5);
    expect(extractKpiScalar([{ value: 1 }, { value: 99 }])).toBe(1);
    expect(extractKpiScalar([])).toBeNull();
  });

  it('resolves static v2 and preserves legacy payload lookup', () => {
    expect(resolveKpiValue({ key: 'x', label: 'X', value: 10 })).toBe(10);
    expect(resolveKpiValue({ key: 'x', label: 'X', value: null })).toBeNull();
    expect(
      resolveKpiValue(
        { key: 'x', label: 'X' },
        {
          data: { kpis: { x: 8 } } as never,
        },
      ),
    ).toBe(8);
  });

  it('maps delta sense to semantic good/bad status tones', () => {
    expect(kpiDeltaTone(2, 'up-good')).toBe('good');
    expect(kpiDeltaTone(-2, 'up-good')).toBe('bad');
    expect(kpiDeltaTone(2, 'up-bad')).toBe('bad');
    expect(kpiDeltaTone(-2, 'up-bad')).toBe('good');
    expect(kpiDeltaTone(0, 'up-good')).toBe('neutral');
  });

  it('clamps target progress and hides invalid targets', () => {
    expect(kpiTargetProgress(25, 100)).toBe(0.25);
    expect(kpiTargetProgress(125, 100)).toBe(1);
    expect(kpiTargetProgress(null, 100)).toBeNull();
    expect(kpiTargetProgress(2, 0)).toBeNull();
  });
});
