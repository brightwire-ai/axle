import { describe, expect, it } from 'vitest';
import { extractDatasetRefs, isDatasetAllowed } from '@/lib/dashboards/public-allowlist';
import type { DashboardSpec } from '@/lib/dashboards/types';

const TOKEN = 'abcdefghijklmnopqrst';

function specWithRefs(refs: { vega?: string; table?: string }): DashboardSpec {
  const panels: DashboardSpec['panels'] = [
    {
      id: 'md',
      type: 'markdown',
      grid: { x: 0, y: 0, w: 12, h: 1 },
      content: 'x',
    },
  ];
  if (refs.vega) {
    panels.push({
      id: 'v1',
      type: 'vega-lite',
      grid: { x: 0, y: 1, w: 6, h: 4 },
      spec: { mark: 'bar' },
      dataSource: {
        ref: refs.vega,
        query: { select: [{ col: 'day' }] },
      },
    });
  }
  if (refs.table) {
    panels.push({
      id: 't1',
      type: 'table',
      grid: { x: 6, y: 1, w: 6, h: 4 },
      columns: [{ field: 'day', label: 'Day' }],
      dataSource: {
        ref: refs.table,
        query: { select: [{ col: 'day' }] },
      },
    });
  }
  return {
    schema: 'pulse.dashboard.v1',
    id: 'pub',
    section: 'public',
    title: 'Pub',
    visibility: 'public',
    shareToken: TOKEN,
    layout: { cols: 12 },
    panels,
  };
}

describe('extractDatasetRefs / isDatasetAllowed', () => {
  it('collects refs from vega-lite and table panels', () => {
    const spec = specWithRefs({ vega: 'a', table: 'b' });
    const refs = extractDatasetRefs(spec);
    expect(refs).toEqual(new Set(['a', 'b']));
  });

  it('ignores markdown / panels without dataSource', () => {
    const refs = extractDatasetRefs(specWithRefs({}));
    expect(refs.size).toBe(0);
  });

  it('isDatasetAllowed allows listed and denies others', () => {
    const spec = specWithRefs({ vega: 'a' });
    expect(isDatasetAllowed(spec, 'a')).toBe(true);
    expect(isDatasetAllowed(spec, 'b')).toBe(false);
  });
});

it('collects refs from html-kiosk datasets list', () => {
  const spec: DashboardSpec = {
    schema: 'pulse.dashboard.v1',
    id: 'kiosk',
    section: 'operations',
    title: 'Kiosk',
    visibility: 'public',
    shareToken: TOKEN,
    layout: { cols: 12 },
    panels: [
      {
        id: 'k1',
        type: 'html-kiosk',
        grid: { x: 0, y: 0, w: 12, h: 16 },
        bundleId: 'tenant-b-energy',
        datasets: ['tenant-b-energy-snapshot', 'ercot-fuel-mix-latest'],
      },
    ],
  };
  expect(extractDatasetRefs(spec)).toEqual(
    new Set(['tenant-b-energy-snapshot', 'ercot-fuel-mix-latest']),
  );
  expect(isDatasetAllowed(spec, 'tenant-b-energy-snapshot')).toBe(true);
  expect(isDatasetAllowed(spec, 'other')).toBe(false);
});
