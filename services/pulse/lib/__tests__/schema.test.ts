import { describe, expect, it } from 'vitest';
import { validateDashboard } from '../dashboards/validate';
import { validateManifest } from '../datasets/manifest';
import { validateAgainstSchema } from '../schema';

const dashboard = {
  schema: 'pulse.dashboard.v1',
  id: 'overview',
  section: 'general',
  title: 'Overview',
  visibility: 'shared',
  layout: { cols: 12 },
  panels: [
    { id: 'intro', type: 'markdown', grid: { x: 0, y: 0, w: 12, h: 2 }, content: '# Hello' },
    {
      id: 'kpis',
      type: 'kpi',
      grid: { x: 0, y: 2, w: 12, h: 2 },
      metrics: [{ key: 'users', label: 'Users', value: 42, delta: 3.5, sense: 'up-good' }],
    },
    {
      id: 'k',
      type: 'html-kiosk',
      grid: { x: 0, y: 4, w: 12, h: 6 },
      bundleId: 'finance',
      bundleSha: '0123abc',
      datasets: ['spend'],
    },
  ],
};

describe('published schemas agree with the framework validators', () => {
  it('accepts a valid dashboard in both', () => {
    expect(validateAgainstSchema('pulse-dashboard.v1', dashboard)).toEqual([]);
    expect(validateDashboard(dashboard)).toEqual([]);
  });
  it('rejects inline vega data, unknown panel types and bad ids', () => {
    const bad = {
      ...dashboard,
      panels: [
        {
          id: 'v',
          type: 'vega-lite',
          grid: { x: 0, y: 0, w: 6, h: 4 },
          spec: { data: { values: [1] } },
          dataSource: { ref: 'spend', query: { select: [{ col: 'x' }] } },
        },
        { id: 'p', type: 'plotly', grid: { x: 6, y: 0, w: 6, h: 4 }, builder: 'temp-precip-combo' },
        { id: 'Bad Id', type: 'markdown', grid: { x: 0, y: 4, w: 6, h: 1 }, content: 'x' },
      ],
    };
    expect(validateAgainstSchema('pulse-dashboard.v1', bad).length).toBeGreaterThan(0);
    expect(validateDashboard(bad).length).toBeGreaterThan(0);
  });
  it('requires owner for private and shareToken for public', () => {
    expect(
      validateAgainstSchema('pulse-dashboard.v1', { ...dashboard, visibility: 'private' }),
    ).not.toEqual([]);
    expect(
      validateAgainstSchema('pulse-dashboard.v1', { ...dashboard, visibility: 'public' }),
    ).not.toEqual([]);
    expect(
      validateAgainstSchema('pulse-dashboard.v1', {
        ...dashboard,
        visibility: 'public',
        shareToken: 'abcdefghijklmnopqrstuvwx',
      }),
    ).toEqual([]);
  });
  it('rejects kiosk panels that smuggle remote sources', () => {
    const bad = {
      ...dashboard,
      panels: [
        {
          id: 'k',
          type: 'html-kiosk',
          grid: { x: 0, y: 0, w: 12, h: 6 },
          bundleId: 'finance',
          datasets: ['spend'],
          src: 'https://evil.test',
        },
      ],
    };
    expect(validateAgainstSchema('pulse-dashboard.v1', bad)).not.toEqual([]);
    expect(validateDashboard(bad)).not.toEqual([]);
  });
  it('validates dataset manifests', () => {
    const m = {
      schema: 'pulse.dataset.v1',
      name: 'spend',
      title: 'Spend',
      format: 'parquet',
      latestVersion: '2026-09-21T00-00-00Z',
      columns: [
        { name: 'as_of', type: 'timestamp' },
        { name: 'usd', type: 'double' },
      ],
      publicSafe: false,
    };
    expect(validateAgainstSchema('pulse-dataset.v1', m)).toEqual([]);
    expect(validateManifest(m)).toEqual([]);
    expect(validateAgainstSchema('pulse-dataset.v1', { ...m, format: 'xlsx' })).not.toEqual([]);
    expect(
      validateAgainstSchema('pulse-dataset.v1', {
        ...m,
        columns: [{ name: 'drop table', type: 'varchar' }],
      }),
    ).not.toEqual([]);

    // PL Q8: optional per-dataset audience validation parity.
    const restricted = { ...m, audience: { scope: 'groups', groups: ['managers'] } };
    expect(validateAgainstSchema('pulse-dataset.v1', restricted)).toEqual([]);
    expect(validateManifest(restricted)).toEqual([]);

    const allSignedInPublic = {
      ...m,
      publicSafe: true,
      audience: { scope: 'all_signed_in' },
    };
    expect(validateAgainstSchema('pulse-dataset.v1', allSignedInPublic)).toEqual([]);
    expect(validateManifest(allSignedInPublic)).toEqual([]);

    for (const invalid of [
      { ...m, publicSafe: true, audience: { scope: 'groups', groups: ['managers'] } },
      { ...m, audience: { scope: 'groups', groups: [] } },
      { ...m, audience: { scope: 'groups' } },
      { ...m, audience: { scope: 'unknown', groups: ['managers'] } },
      { ...m, audience: { scope: 'all_signed_in', groups: ['managers'] } },
      { ...m, audience: { scope: 'groups', groups: ['   '] } },
      { ...m, audience: { scope: 'groups', groups: ['/'] } },
    ]) {
      expect(validateAgainstSchema('pulse-dataset.v1', invalid)).not.toEqual([]);
      expect(validateManifest(invalid)).not.toEqual([]);
    }
  });
});
