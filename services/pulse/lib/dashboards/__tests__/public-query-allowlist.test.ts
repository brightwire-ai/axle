import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isDatasetAllowed } from '@/lib/dashboards/public-allowlist';
import type { DashboardSpec } from '@/lib/dashboards/types';

/**
 * Unit-level allowlist gate used by POST /api/public/datasets/[name]/query.
 * Route structure exports isDatasetAllowed so this check is unit-testable
 * without spinning up Next request plumbing + GCS.
 */

const TOKEN = 'abcdefghijklmnopqrstuvwx';

function publicSpec(ref: string): DashboardSpec {
  return {
    schema: 'pulse.dashboard.v1',
    id: 'tenant-b-demo',
    section: 'public',
    title: 'TENANT_B Demo',
    visibility: 'public',
    shareToken: TOKEN,
    layout: { cols: 12 },
    panels: [
      {
        id: 'chart',
        type: 'vega-lite',
        grid: { x: 0, y: 0, w: 12, h: 6 },
        spec: { mark: 'line' },
        dataSource: {
          ref,
          query: { select: [{ col: 'day' }], limit: 14 },
        },
      },
    ],
  };
}

describe('public query allowlist (route helper)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows querying dataset ref "a" when dashboard binds "a"', () => {
    const spec = publicSpec('a');
    expect(isDatasetAllowed(spec, 'a')).toBe(true);
  });

  it('denies querying dataset "b" when dashboard only binds "a" → 403 path', () => {
    const spec = publicSpec('a');
    // Route returns 403 when this is false.
    expect(isDatasetAllowed(spec, 'b')).toBe(false);
  });
});
