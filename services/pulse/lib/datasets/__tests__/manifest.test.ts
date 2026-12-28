import { describe, expect, it } from 'vitest';
import type { DatasetManifest } from '@/lib/datasets/manifest';
import { validateManifest } from '@/lib/datasets/manifest';

const valid: DatasetManifest = {
  schema: 'pulse.dataset.v1',
  name: 'sa-weather-history',
  title: 'San Antonio Weather History',
  source: 'https://archive-api.open-meteo.com',
  format: 'parquet',
  latestVersion: '2026-06-20T15-00-00Z',
  columns: [
    { name: 'ts', type: 'timestamp' },
    { name: 'temp', type: 'double' },
  ],
  rowCount: 100,
  refresh: { cadence: 'daily', lastUpdated: '2026-06-20T15:00:00Z' },
};

describe('validateManifest', () => {
  it('accepts a valid manifest', () => {
    expect(validateManifest(valid)).toEqual([]);
  });

  it('rejects a wrong schema id', () => {
    expect(validateManifest({ ...valid, schema: 'nope' })).toContain(
      'schema must be "pulse.dataset.v1"',
    );
  });

  it('rejects a non-slug name', () => {
    const errs = validateManifest({ ...valid, name: 'Bad Name!' });
    expect(errs.some((e) => e.includes('name'))).toBe(true);
  });

  it('rejects a bad format', () => {
    const errs = validateManifest({ ...valid, format: 'xlsx' as never });
    expect(errs.some((e) => e.includes('format'))).toBe(true);
  });

  it('requires at least one column', () => {
    const errs = validateManifest({ ...valid, columns: [] });
    expect(errs.some((e) => e.includes('columns'))).toBe(true);
  });

  it('rejects a column with a bad type', () => {
    const errs = validateManifest({
      ...valid,
      columns: [{ name: 'x', type: 'banana' as never }],
    });
    expect(errs.some((e) => e.includes('type'))).toBe(true);
  });

  it('rejects non-object input', () => {
    expect(validateManifest(null).length).toBeGreaterThan(0);
    expect(validateManifest('x').length).toBeGreaterThan(0);
  });

  describe('audience validation (PL Q8)', () => {
    it('accepts omitted audience and explicit all_signed_in (including with publicSafe: true)', () => {
      expect(validateManifest(valid)).toEqual([]);
      expect(validateManifest({ ...valid, audience: { scope: 'all_signed_in' } })).toEqual([]);
      expect(
        validateManifest({
          ...valid,
          publicSafe: true,
          audience: { scope: 'all_signed_in' },
        }),
      ).toEqual([]);
    });

    it('accepts restricted groups and/or roles when publicSafe is omitted or false', () => {
      expect(
        validateManifest({
          ...valid,
          audience: { scope: 'groups', groups: ['managers'] },
        }),
      ).toEqual([]);
      expect(
        validateManifest({
          ...valid,
          publicSafe: false,
          audience: { scope: 'groups', roles: ['spoke-admin'] },
        }),
      ).toEqual([]);
      expect(
        validateManifest({
          ...valid,
          audience: { scope: 'groups', groups: ['Managers', '/finance'], roles: ['pulse-admin'] },
        }),
      ).toEqual([]);
    });

    it('rejects combining publicSafe: true with a restricted audience', () => {
      const errs = validateManifest({
        ...valid,
        publicSafe: true,
        audience: { scope: 'groups', groups: ['managers'] },
      });
      expect(errs.some((e) => /publicSafe/i.test(e) && /audience/i.test(e))).toBe(true);
    });

    it('rejects empty groups/roles lists or missing both on restricted audience', () => {
      expect(validateManifest({ ...valid, audience: { scope: 'groups' } as never })).not.toEqual(
        [],
      );
      expect(validateManifest({ ...valid, audience: { scope: 'groups', groups: [] } })).not.toEqual(
        [],
      );
      expect(validateManifest({ ...valid, audience: { scope: 'groups', roles: [] } })).not.toEqual(
        [],
      );
      expect(
        validateManifest({
          ...valid,
          audience: { scope: 'groups', groups: ['managers'], roles: [] },
        }),
      ).not.toEqual([]);
    });

    it('rejects blank, slash-only, or non-string group/role entries', () => {
      for (const bad of ['', '   ', '/', '///', ' / ', 'bad\nname']) {
        expect(
          validateManifest({ ...valid, audience: { scope: 'groups', groups: [bad] } }),
          `group ${JSON.stringify(bad)}`,
        ).not.toEqual([]);
      }
      for (const bad of ['', '   ', 'bad\nrole']) {
        expect(
          validateManifest({ ...valid, audience: { scope: 'groups', roles: [bad] } }),
          `role ${JSON.stringify(bad)}`,
        ).not.toEqual([]);
      }
    });

    it('fails closed on unknown scope, non-object audience, or extra fields on all_signed_in', () => {
      expect(validateManifest({ ...valid, audience: { scope: 'anyone' } as never })).not.toEqual(
        [],
      );
      expect(validateManifest({ ...valid, audience: null as never })).not.toEqual([]);
      expect(validateManifest({ ...valid, audience: 'managers' as never })).not.toEqual([]);
      expect(
        validateManifest({
          ...valid,
          audience: { scope: 'all_signed_in', groups: ['managers'] } as never,
        }),
      ).not.toEqual([]);
    });
  });
});
