import { describe, expect, it } from 'vitest';
import { extractDatasetRefs, isDatasetAllowed } from '@/lib/dashboards/public-allowlist';
import type { DashboardSpec } from '@/lib/dashboards/types';

describe('html-kiosk batch allowlist', () => {
  it('allows only panel datasets', () => {
    const spec: DashboardSpec = {
      schema: 'pulse.dashboard.v1',
      id: 'tenant-b-energy-kiosk',
      section: 'operations',
      title: 'Kiosk',
      visibility: 'public',
      shareToken: 'abcdefghijklmnopqrst',
      layout: { cols: 12 },
      panels: [
        {
          id: 'kiosk',
          type: 'html-kiosk',
          grid: { x: 0, y: 0, w: 12, h: 20 },
          bundleId: 'tenant-b-energy',
          datasets: ['tenant-b-energy-snapshot', 'ercot-fuel-mix-latest'],
        },
      ],
    };
    expect([...extractDatasetRefs(spec)].sort()).toEqual([
      'ercot-fuel-mix-latest',
      'tenant-b-energy-snapshot',
    ]);
    expect(isDatasetAllowed(spec, 'tenant-b-energy-snapshot')).toBe(true);
    expect(isDatasetAllowed(spec, 'secret-dataset')).toBe(false);
  });
});
