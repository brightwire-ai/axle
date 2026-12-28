import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the GCS layer before importing the module under test.
const saved: Record<string, string> = {};
const fileMock = vi.fn((name: string) => ({
  save: vi.fn(async (data: string) => {
    saved[name] = data;
  }),
  exists: vi.fn(async () => [Object.hasOwn(saved, name)]),
  download: vi.fn(async () => [Buffer.from(saved[name] ?? '')]),
}));

vi.mock('@/lib/objects', () => ({
  getStorage: () => ({ bucket: () => ({ file: fileMock }) }),
  getDatasetsBucket: () => ({ file: fileMock }),
  withObjectRetry: <T>(fn: () => Promise<T>) => fn(),
}));

import type { DatasetManifest } from '@/lib/datasets/manifest';
import { publishDataset } from '@/lib/datasets/publish';

const baseManifest: Omit<DatasetManifest, 'latestVersion'> = {
  schema: 'pulse.dataset.v1',
  name: 'sa-weather-history',
  title: 'SA Weather History',
  format: 'csv',
  columns: [
    { name: 'ts', type: 'timestamp' },
    { name: 'temp', type: 'double' },
  ],
};

beforeEach(() => {
  for (const k of Object.keys(saved)) delete saved[k];
  fileMock.mockClear();
  process.env.PULSE_DATASETS_BUCKET = 'test-datasets';
});

describe('publishDataset', () => {
  it('writes a versioned data object and a manifest, sets latestVersion', async () => {
    const res = await publishDataset({
      manifest: baseManifest,
      data: 'ts,temp\n2026-01-01,70\n',
    });

    const version = res.version;
    expect(version).toBeTruthy();
    // data object written under datasets/<name>/<version>.csv
    expect(saved[`datasets/sa-weather-history/${version}.csv`]).toContain('temp');
    // manifest written and carries latestVersion = version
    const manifest = JSON.parse(saved['datasets/sa-weather-history/manifest.json']);
    expect(manifest.latestVersion).toBe(version);
    expect(manifest.schema).toBe('pulse.dataset.v1');
  });

  it('rejects an invalid manifest', async () => {
    await expect(
      publishDataset({
        manifest: { ...baseManifest, name: 'Bad Name!' },
        data: 'x',
      }),
    ).rejects.toThrow(/Invalid manifest/);
  });

  it('does not overwrite an existing version (immutable)', async () => {
    const r1 = await publishDataset({
      manifest: baseManifest,
      data: 'a',
      version: 'v1',
    });
    expect(r1.version).toBe('v1');
    await expect(
      publishDataset({ manifest: baseManifest, data: 'b', version: 'v1' }),
    ).rejects.toThrow(/exists/);
  });
});
