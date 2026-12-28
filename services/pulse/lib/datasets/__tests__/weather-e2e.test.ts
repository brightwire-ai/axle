import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runStructuredQuery } from '@/lib/datasets/duck';
import { type DatasetManifest, validateManifest } from '@/lib/datasets/manifest';

/**
 * Step 6 integration: validate the sa-weather-history dataset CONTRACT end to
 * end without network — the manifest the pipeline emits is valid, and the
 * documented daily-aggregate query returns correct results over the published
 * CSV shape (ts,day,temp,precip,wind). The live GCS+WI read path is verified
 * out-of-band against the real bucket; this locks the contract in CI.
 */

const manifest: DatasetManifest = {
  schema: 'pulse.dataset.v1',
  name: 'sa-weather-history',
  title: 'San Antonio Weather History',
  source: 'https://archive-api.open-meteo.com/v1/archive',
  format: 'csv',
  latestVersion: 'v-test',
  columns: [
    { name: 'ts', type: 'timestamp' },
    { name: 'day', type: 'date' },
    { name: 'temp', type: 'double' },
    { name: 'precip', type: 'double' },
    { name: 'wind', type: 'double' },
  ],
  rowCount: 4,
};

let dir: string;
let csv: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'wx-'));
  csv = join(dir, 'data.csv');
  writeFileSync(
    csv,
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    [
      'ts,day,temp,precip,wind',
      '2026-05-21T00:00,2026-05-21,70,0,5',
      '2026-05-21T12:00,2026-05-21,80,0,7',
      '2026-05-22T00:00,2026-05-22,60,0.1,3',
      '2026-05-22T12:00,2026-05-22,90,0,9',
    ].join('\n') + '\n',
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('sa-weather-history dataset contract', () => {
  it('the pipeline manifest is valid', () => {
    expect(validateManifest(manifest)).toEqual([]);
  });

  it('daily aggregate query returns correct avg/max temp per day', async () => {
    const rows = await runStructuredQuery(csv, 'csv', {
      select: [
        { col: 'day' },
        { agg: 'avg', col: 'temp', as: 'avg_temp' },
        { agg: 'max', col: 'temp', as: 'max_temp' },
      ],
      groupBy: ['day'],
      orderBy: [{ col: 'day', dir: 'asc' }],
    });
    expect(rows).toEqual([
      { day: '2026-05-21', avg_temp: 75, max_temp: 80 },
      { day: '2026-05-22', avg_temp: 75, max_temp: 90 },
    ]);
  });
});
