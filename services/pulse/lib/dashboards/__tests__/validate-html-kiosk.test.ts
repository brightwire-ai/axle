import { describe, expect, it } from 'vitest';
import type { DashboardSpec } from '@/lib/dashboards/types';
import { validateDashboard } from '@/lib/dashboards/validate';

function base(panels: DashboardSpec['panels']): DashboardSpec {
  return {
    schema: 'pulse.dashboard.v1',
    id: 'tenant-b-energy-kiosk',
    section: 'operations',
    title: 'Museum and Grid Conditions',
    visibility: 'public',
    shareToken: 'abcdefghijklmnopqrst',
    layout: { cols: 12 },
    panels,
  };
}

describe('html-kiosk panel validation', () => {
  it('accepts a valid kiosk panel', () => {
    const errors = validateDashboard(
      base([
        {
          id: 'kiosk',
          type: 'html-kiosk',
          grid: { x: 0, y: 0, w: 12, h: 18 },
          bundleId: 'tenant-b-energy',
          datasets: ['tenant-b-energy-snapshot', 'ercot-fuel-mix-latest'],
          refreshMs: 30000,
        },
      ]),
    );
    expect(errors).toEqual([]);
  });

  it('rejects bad bundleId', () => {
    const errors = validateDashboard(
      base([
        {
          id: 'kiosk',
          type: 'html-kiosk',
          grid: { x: 0, y: 0, w: 12, h: 18 },
          bundleId: '../evil',
          datasets: ['tenant-b-energy-snapshot'],
        },
      ]),
    );
    expect(errors.some((e) => e.includes('bundleId'))).toBe(true);
  });

  it('requires datasets', () => {
    const errors = validateDashboard(
      base([
        {
          id: 'kiosk',
          type: 'html-kiosk',
          grid: { x: 0, y: 0, w: 12, h: 18 },
          bundleId: 'tenant-b-energy',
          datasets: [],
        },
      ]),
    );
    expect(errors.some((e) => e.includes('datasets'))).toBe(true);
  });
});
