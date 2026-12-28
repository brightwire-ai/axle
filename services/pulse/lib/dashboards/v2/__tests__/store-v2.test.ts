import { afterEach, describe, expect, it } from 'vitest';
import { extractDatasetRefs } from '@/lib/dashboards/public-allowlist';
import { assertValidDashboardDocument } from '@/lib/dashboards/store';

const v2 = {
  schema: 'pulse.dashboard.v2',
  id: 'doc',
  section: 'ops',
  title: 'Doc',
  visibility: 'shared',
  blocks: [
    {
      id: 't',
      type: 'table',
      columns: [{ field: 'a', label: 'A' }],
      dataSource: { ref: 'ds-one', query: { select: [{ col: 'a' }] } },
    },
  ],
};

describe('store: pulse.dashboard.v2 behind FEATURE_DASHBOARDS_V2', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('refuses v2 documents when the flag is off (skipped in lists with a warning)', () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    delete process.env.FEATURE_DASHBOARDS_V2;
    expect(() => assertValidDashboardDocument(v2, 'dashboards/shared/ops/doc.json')).toThrow(
      /featureFlags\.dashboardsV2/,
    );
  });
  it('accepts a valid v2 document when the flag is on and still validates it', () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    process.env.FEATURE_DASHBOARDS_V2 = 'true';
    expect(assertValidDashboardDocument(v2).schema).toBe('pulse.dashboard.v2');
    expect(() => assertValidDashboardDocument({ ...v2, blocks: [] })).toThrow(
      /pulse-dashboard\.v2 validation failed/,
    );
  });
  it('keeps validating v1 grids exactly as before', () => {
    process.env.FEATURE_DASHBOARDS = 'true';
    process.env.FEATURE_DASHBOARDS_V2 = 'true';
    const v1 = {
      schema: 'pulse.dashboard.v1',
      id: 'g',
      section: 'ops',
      title: 'G',
      visibility: 'shared',
      layout: { cols: 12 },
      panels: [{ id: 'm', type: 'markdown', grid: { x: 0, y: 0, w: 12, h: 1 }, content: 'hi' }],
    };
    expect(assertValidDashboardDocument(v1).schema).toBe('pulse.dashboard.v1');
    expect(() =>
      assertValidDashboardDocument({
        ...v1,
        panels: [{ id: 'm', type: 'nope', grid: { x: 0, y: 0, w: 1, h: 1 } }],
      }),
    ).toThrow(/pulse-dashboard\.v1/);
  });
  it('the public allowlist reads v2 dataset refs', () => {
    expect([...extractDatasetRefs(v2 as never)]).toEqual(['ds-one']);
  });
});
