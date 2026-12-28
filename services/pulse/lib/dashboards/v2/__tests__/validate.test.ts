import { describe, expect, it } from 'vitest';
import type { DashboardDocV2 } from '@/lib/dashboards/v2/types';
import { extractDatasetRefsV2, validateDashboardV2 } from '@/lib/dashboards/v2/validate';
import { validateAgainstSchema } from '@/lib/schema';

const base = (): DashboardDocV2 => ({
  schema: 'pulse.dashboard.v2',
  id: 'ok',
  section: 'ops',
  title: 'OK',
  visibility: 'shared',
  asOf: { dataSource: { ref: 'snap', query: { select: [{ col: 'as_of' }], limit: 1 } } },
  blocks: [
    {
      id: 'k',
      type: 'kpis',
      tiles: [
        {
          id: 'a',
          label: 'A',
          dataSource: { ref: 'snap', query: { select: [{ col: 'v' }], limit: 1 } },
          field: 'v',
        },
      ],
    },
    {
      id: 's',
      type: 'section',
      title: 'S',
      blocks: [
        {
          id: 'c',
          type: 'chart',
          chart: { kind: 'bar', x: 'cat', y: 'val' },
          dataSource: {
            ref: 'agg',
            query: { select: [{ col: 'cat' }, { col: 'val', agg: 'sum' }], groupBy: ['cat'] },
          },
        },
        { id: 'e', type: 'embed', bundleId: 'kiosk-a', datasets: ['live-a', 'live-b'] },
      ],
    },
  ],
});

describe('validateDashboardV2', () => {
  it('accepts a well-formed document (rules and schema agree)', () => {
    expect(validateDashboardV2(base())).toEqual([]);
    expect(validateAgainstSchema('pulse-dashboard.v2', base())).toEqual([]);
  });
  it('rejects duplicate ids, unknown block types and bad identifiers', () => {
    const d = base();
    (d.blocks[1] as { blocks: unknown[] }).blocks.push(
      { id: 'k', type: 'text', markdown: 'dup' },
      { id: 'z', type: 'widget' },
      {
        id: 'q',
        type: 'chart',
        chart: { kind: 'bar', x: 'bad col', y: 'v' },
        dataSource: { ref: 'Bad Ref', query: { select: [{ col: 'v' }] } },
      },
    );
    const errs = validateDashboardV2(d);
    expect(errs.some((e) => e.includes('"k" is duplicated'))).toBe(true);
    expect(errs.some((e) => e.includes('"widget" is not a block type'))).toBe(true);
    expect(errs.some((e) => e.includes('chart.x must be a column name'))).toBe(true);
    expect(errs.some((e) => e.includes('dataSource.ref must be a dataset slug'))).toBe(true);
  });
  it('requires owner for private and a token for public', () => {
    expect(validateDashboardV2({ ...base(), visibility: 'private' })).toContain(
      'private dashboards require an owner',
    );
    expect(validateDashboardV2({ ...base(), visibility: 'public' })[0]).toMatch(/shareToken/);
  });
  it('the schema refuses inline data in vega blocks and unknown properties', () => {
    const d = base();
    d.blocks.push({
      id: 'v',
      type: 'vega',
      spec: { mark: 'bar', data: { values: [] } },
      dataSource: { ref: 'x', query: { select: [{ col: 'a' }] } },
    });
    expect(validateAgainstSchema('pulse-dashboard.v2', d).length).toBeGreaterThan(0);
    expect(
      validateAgainstSchema('pulse-dashboard.v2', { ...base(), panels: [] }).some((e) =>
        e.includes('panels'),
      ),
    ).toBe(true);
  });
  it('extractDatasetRefsV2 collects asOf, tiles, charts and embed datasets', () => {
    expect([...extractDatasetRefsV2(base())].sort()).toEqual(['agg', 'live-a', 'live-b', 'snap']);
  });
});
