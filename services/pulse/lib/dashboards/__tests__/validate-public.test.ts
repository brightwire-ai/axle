import { describe, expect, it } from 'vitest';
import type { DashboardSpec } from '@/lib/dashboards/types';
import { validateDashboard } from '@/lib/dashboards/validate';

const VALID_TOKEN = 'abcdefghijklmnopqrst'; // 20 chars

function basePublic(overrides: Partial<DashboardSpec> = {}): DashboardSpec {
  return {
    schema: 'pulse.dashboard.v1',
    id: 'demo-public',
    section: 'public',
    title: 'Public Demo',
    visibility: 'public',
    shareToken: VALID_TOKEN,
    layout: { cols: 12 },
    panels: [
      {
        id: 'md1',
        type: 'markdown',
        grid: { x: 0, y: 0, w: 12, h: 2 },
        content: 'Hello',
      },
    ],
    ...overrides,
  };
}

describe('validateDashboard — public visibility', () => {
  it('accepts public + valid shareToken (no owner required)', () => {
    const errors = validateDashboard(basePublic());
    expect(errors).toEqual([]);
  });

  it('rejects public without shareToken', () => {
    const spec = basePublic();
    delete spec.shareToken;
    const errors = validateDashboard(spec);
    expect(errors.some((e) => /shareToken/i.test(e))).toBe(true);
  });

  it('rejects public with empty shareToken', () => {
    const errors = validateDashboard(basePublic({ shareToken: '' }));
    expect(errors.some((e) => /shareToken/i.test(e))).toBe(true);
  });

  it('rejects public with shareToken too short', () => {
    const errors = validateDashboard(basePublic({ shareToken: 'short-token' }));
    expect(errors.some((e) => /shareToken/i.test(e))).toBe(true);
  });

  it('rejects public with invalid shareToken charset', () => {
    const errors = validateDashboard(basePublic({ shareToken: 'bad token with spaces!!!!' }));
    expect(errors.some((e) => /shareToken/i.test(e))).toBe(true);
  });

  it('still accepts shared and private as before', () => {
    expect(
      validateDashboard({
        ...basePublic(),
        visibility: 'shared',
        shareToken: undefined,
      }),
    ).toEqual([]);
    expect(
      validateDashboard({
        ...basePublic(),
        visibility: 'private',
        owner: 'user-sub',
        shareToken: undefined,
      }),
    ).toEqual([]);
  });
});
