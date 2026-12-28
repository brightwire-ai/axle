import { describe, expect, it } from 'vitest';
import { normalizeDashboardInput } from '@/lib/dashboards/validate';

describe('dashboard default visibility (very clear default = private)', () => {
  it('defaults missing visibility to private, never public', () => {
    expect(normalizeDashboardInput({ id: 'a', section: 's', title: 't' }).visibility).toBe(
      'private',
    );
  });

  it('defaults empty/garbage visibility to private', () => {
    expect(normalizeDashboardInput({ visibility: '' }).visibility).toBe('private');
    expect(normalizeDashboardInput({ visibility: 'PUBLIC' }).visibility).toBe('private');
    expect(normalizeDashboardInput({ visibility: 'world' }).visibility).toBe('private');
  });

  it('preserves explicit valid visibilities', () => {
    expect(normalizeDashboardInput({ visibility: 'shared' }).visibility).toBe('shared');
    expect(normalizeDashboardInput({ visibility: 'private' }).visibility).toBe('private');
    expect(normalizeDashboardInput({ visibility: 'public' }).visibility).toBe('public');
  });
});
