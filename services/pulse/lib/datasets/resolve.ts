import { getConfig } from '@/lib/config';
import { getAccessToken, withObjectRetry } from '@/lib/objects';
import { blobEndpoint } from '@/lib/objects/blob';
import { parseObjectUrl } from '@/lib/objects/url.js';
import { ContentValidationError, validateAgainstSchema } from '@/lib/schema';
import { type DatasetManifest, validateManifest } from './manifest';
import { getDatasetsBucket } from './publish';

/**
 * Dataset resolution helpers used by the query API.
 *
 * Read path auth (DECISION 2026-06-20): DuckDB reads the datasets bucket directly
 * using the Pulse pod's tenant identity ACCESS TOKEN (httpfs GCS bearer on gcp; the
 * azure extension's access_token secret on azure, plan unit A3), NOT a V4 signed
 * URL or a SAS. Signing would require granting the pulse GSA iam.serviceAccounts.signBlob
 * (serviceAccountTokenCreator on itself) — an extra privilege. The pod already
 * has bucket read via WI, so passing a short-lived access token to httpfs is
 * both simpler and lower-privilege (no signing, no new IAM). The token never
 * leaves the server; DuckDB runs in-process.
 */

export async function getDatasetManifest(name: string): Promise<DatasetManifest | null> {
  const bucket = getDatasetsBucket();
  const file = bucket.file(`datasets/${name}/manifest.json`);
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return null;
  const [buf] = await withObjectRetry(() => file.download());
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf-8'));
  } catch {
    throw new ContentValidationError('pulse-dataset.v1', ['not valid JSON'], file.name);
  }
  // Content validation at load (PRD 22.1): schema first, then the authoring rules.
  const schemaErrors = validateAgainstSchema('pulse-dataset.v1', parsed);
  const errors = schemaErrors.length ? schemaErrors : validateManifest(parsed);
  if (errors.length) throw new ContentValidationError('pulse-dataset.v1', errors, file.name);
  const manifest = parsed as DatasetManifest;
  if (manifest.name !== name) {
    throw new ContentValidationError(
      'pulse-dataset.v1',
      [`manifest name "${manifest.name}" does not match object path "${name}"`],
      file.name,
    );
  }
  return manifest;
}

const EXT: Record<string, string> = {
  parquet: 'parquet',
  csv: 'csv',
  json: 'json',
};

export interface DatasetSource {
  /**
   * DuckDB URL of the latest version object: gs://<bucket>/<key> on gcp, the fully qualified
   * az://<account>.blob.core.windows.net/<container>/<key> on azure (host from AZURE_BLOB_ENDPOINT when set).
   */
  sourceUrl: string;
  /** Access token of the tenant identity with read scope on the bucket (GCS bearer or Entra objects token) */
  accessToken: string;
}

/** DuckDB URL of an object in the datasets bucket (bucket value: gs://, az:// or a bare GCS bucket name). */
export function datasetObjectUrl(bucketValue: string, key: string): string {
  const p = parseObjectUrl(bucketValue);
  const base =
    p.scheme === 'az'
      ? `az://${new URL(blobEndpoint(p.account as string)).host}/${p.container}`
      : `gs://${p.bucket}`;
  return `${base}/${key}`;
}

/**
 * Assert a resolved dataset source is a managed spoke-bucket object (gs:// or az://).
 * Public (and authed) query paths must never pass local/http/foreign-bucket URLs to DuckDB.
 */
export function assertManagedDatasetUrl(sourceUrl: string): void {
  const bucketName = process.env.PULSE_DATASETS_BUCKET || getConfig().buckets.datasets;
  if (!bucketName) {
    throw new Error('PULSE_DATASETS_BUCKET env var not set');
  }
  const prefix = datasetObjectUrl(bucketName, 'datasets/');
  if (typeof sourceUrl !== 'string' || !sourceUrl.startsWith(prefix)) {
    throw new Error('dataset source refused: not a managed spoke datasets bucket object');
  }
  // No path tricks once under the bucket prefix.
  if (sourceUrl.includes('..') || sourceUrl.includes('\0')) {
    throw new Error('dataset source refused: invalid path');
  }
}

/** Resolve the latest data object as a DuckDB URL + a tenant access token for the read. */
export async function getDatasetSource(manifest: DatasetManifest): Promise<DatasetSource> {
  const bucketName = getConfig().buckets.datasets;
  // Always server-built from managed layout — ignore any client/manifest `source` URL.
  const key = `datasets/${manifest.name}/${manifest.latestVersion}.${EXT[manifest.format]}`;
  const sourceUrl = datasetObjectUrl(bucketName, key);
  assertManagedDatasetUrl(sourceUrl);

  const accessToken = await getAccessToken();
  return { sourceUrl, accessToken };
}
