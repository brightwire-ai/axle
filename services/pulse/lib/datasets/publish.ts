import { getDatasetsBucket as bucketFromConfig, withObjectRetry } from '@/lib/objects';
import { type DatasetFormat, type DatasetManifest, validateManifest } from './manifest';

/**
 * The ONLY sanctioned write path for datasets. Pipelines (agent cron jobs)
 * fetch -> normalize -> publish here. Validates the manifest, writes an
 * immutable versioned data object, and updates manifest.latestVersion.
 *
 * Storage layout (bucket = PULSE_DATASETS_BUCKET):
 *   datasets/<name>/<version>.<ext>     # immutable data
 *   datasets/<name>/manifest.json       # uniform metadata, points at latest
 */

export function getDatasetsBucket() {
  return bucketFromConfig();
}

const EXT: Record<DatasetFormat, string> = {
  parquet: 'parquet',
  csv: 'csv',
  json: 'json',
};

export interface PublishArgs {
  manifest: Omit<DatasetManifest, 'latestVersion'> &
    Partial<Pick<DatasetManifest, 'latestVersion'>>;
  data: string | Buffer;
  /** override the generated version id (mainly for tests / idempotent re-publish) */
  version?: string;
}

export interface PublishResult {
  name: string;
  version: string;
  dataKey: string;
  manifestKey: string;
}

function makeVersion(): string {
  // ISO-ish, filesystem/object-safe
  return new Date().toISOString().replace(/[:.]/g, '-').replace('Z', 'Z');
}

export async function publishDataset(args: PublishArgs): Promise<PublishResult> {
  const version = args.version || makeVersion();
  const full: DatasetManifest = {
    ...(args.manifest as DatasetManifest),
    latestVersion: version,
  };

  const errors = validateManifest(full);
  if (errors.length) {
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('Invalid manifest: ' + errors.join('; '));
  }

  const bucket = getDatasetsBucket();
  const ext = EXT[full.format];
  const dataKey = `datasets/${full.name}/${version}.${ext}`;
  const manifestKey = `datasets/${full.name}/manifest.json`;

  // Immutable versions: refuse to overwrite an existing version object.
  const dataFile = bucket.file(dataKey);
  const [exists] = await withObjectRetry(() => dataFile.exists());
  if (exists) {
    throw new Error(`dataset version already exists: ${dataKey}`);
  }

  const now = new Date().toISOString();
  await withObjectRetry(() =>
    dataFile.save(args.data, {
      resumable: false,
      contentType:
        full.format === 'json'
          ? 'application/json'
          : full.format === 'csv'
            ? 'text/csv'
            : 'application/octet-stream',
    }),
  );

  const manifestOut: DatasetManifest = {
    ...full,
    createdAt: full.createdAt || now,
    updatedAt: now,
  };
  await withObjectRetry(() =>
    bucket.file(manifestKey).save(JSON.stringify(manifestOut, null, 2), {
      resumable: false,
      contentType: 'application/json',
    }),
  );

  return { name: full.name, version, dataKey, manifestKey };
}
