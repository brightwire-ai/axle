import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildQuery, runStructuredQuery, type StructuredQuery } from '@/lib/datasets/duck';

let dir: string;
let csv: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'duck-'));
  csv = join(dir, 'data.csv');
  writeFileSync(
    csv,
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    [
      'ts,zone,temp',
      '2026-01-01,north,70',
      '2026-01-01,south,80',
      '2026-01-02,north,60',
      '2026-01-02,south,90',
    ].join('\n') + '\n',
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('buildQuery (structured -> SQL)', () => {
  it('builds a grouped aggregate query with params', () => {
    const q: StructuredQuery = {
      select: [{ col: 'zone' }, { agg: 'avg', col: 'temp', as: 'avg_temp' }],
      groupBy: ['zone'],
      orderBy: [{ col: 'zone', dir: 'asc' }],
      limit: 100,
    };
    const { sql } = buildQuery('SRC', q);
    expect(sql).toContain('avg("temp")');
    expect(sql).toContain('group by "zone"');
    expect(sql).toContain('order by "zone" asc');
    expect(sql).toContain('limit 100');
  });

  it('rejects identifiers that are not simple column names (injection guard)', () => {
    expect(() => buildQuery('SRC', { select: [{ col: 'temp; drop table x' }] })).toThrow();
  });

  it('caps limit at the max', () => {
    const { sql } = buildQuery('SRC', { select: [{ col: 'temp' }], limit: 999999 });
    expect(sql).toMatch(/limit \d+/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const lim = Number(sql.match(/limit (\d+)/)![1]);
    expect(lim).toBeLessThanOrEqual(50000);
  });
});

describe('runStructuredQuery (DuckDB over a local file)', () => {
  it('returns grouped aggregates', async () => {
    const rows = await runStructuredQuery(csv, 'csv', {
      select: [{ col: 'zone' }, { agg: 'avg', col: 'temp', as: 'avg_temp' }],
      groupBy: ['zone'],
      orderBy: [{ col: 'zone', dir: 'asc' }],
    });
    expect(rows).toEqual([
      { zone: 'north', avg_temp: 65 },
      { zone: 'south', avg_temp: 85 },
    ]);
  });

  it('supports a simple where filter', async () => {
    const rows = await runStructuredQuery(csv, 'csv', {
      select: [{ col: 'ts' }, { col: 'temp' }],
      where: [{ col: 'zone', op: '=', value: 'north' }],
      orderBy: [{ col: 'temp', dir: 'asc' }],
    });
    expect(rows.map((r) => r.temp)).toEqual([60, 70]);
  });
});

describe('duckdbInstanceOptions', () => {
  it('disables extension autoinstall/autoload and uses the baked directory', async () => {
    const { duckdbInstanceOptions } = await import('@/lib/datasets/duck');
    expect(duckdbInstanceOptions({})).toEqual({
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
    });
    expect(duckdbInstanceOptions({ PULSE_DUCKDB_EXTENSION_DIR: '/x' }).extension_directory).toBe(
      '/x',
    );
  });
});
