/**
 * Tenant object storage (plan unit A3; PRD 22.1: "Pulse writes only to its own tenant's buckets").
 *
 * One narrow bucket interface for every Pulse call site (PageForge documents, decks and brand kits, wiki,
 * dashboards, kiosk bundles, brand, datasets). Two implementations behind it, chosen by the bucket value's
 * object-URL scheme (url.js, byte-identical to tools/objects/node/url.js):
 *   gs://<bucket> or a bare bucket name   gcs.ts: the Google Cloud Storage SDK bucket, which satisfies the
 *                                         interface as it is (GCP behaviour unchanged).
 *   az://<account>/<container>            blob.ts: @azure/storage-blob with a TokenCredential on the A2 identity
 *                                         provider's `objects` token (Entra Workload Identity).
 * Bucket values come from the runtime config (PULSE_{DOCS,DASHBOARDS,DATASETS}_BUCKET), never from a request.
 *
 * Tenant identity mode (PULSE_IDENTITY_MODE, rendered by the chart):
 *   metadata           GKE Workload Identity through the metadata server: the pod's KSA `pulse` is bound to the
 *                      tenant GSA and the pulse NetworkPolicy admits 169.254.169.254:80 for this pod only.
 *   credential-file    external_account configuration in GOOGLE_APPLICATION_CREDENTIALS (projected KSA token ->
 *                      STS -> tenant GSA, the sidecar's pattern).
 *   workload-identity  Azure: the workload-identity webhook's projected token exchanged at Entra (lib/identity.ts).
 *   adc                local development only (PULSE_ALLOW_ADC=true): library discovery.
 *   none               no tenant identity; bucket-backed features answer 503.
 */
import { getConfig } from '../config';
import { cloudProvider, getIdentity } from '../identity';
import { blobBucket } from './blob';
import { gcsAccessToken, gcsBucket } from './gcs';
import { parseObjectUrl } from './url.js';

export type IdentityMode = 'metadata' | 'credential-file' | 'workload-identity' | 'adc' | 'none';

/** Metadata of one object: the fields Pulse reads (GCS FileMetadata names; Blob maps onto them). */
export interface ObjectMetadata {
  name?: string;
  size?: string | number;
  updated?: string;
  timeCreated?: string;
  /** Object version: the GCS generation, or the Blob ETag (quotes stripped). Cache keys use it. */
  generation?: string | number;
  contentType?: string;
}

export interface SaveOptions {
  contentType?: string;
  resumable?: boolean;
  metadata?: { cacheControl?: string; contentType?: string };
  /** Create-only write (GCS ifGenerationMatch=0, Blob If-None-Match: *). */
  ifNoneMatch?: boolean;
  /** Compare-and-set write against this version (GCS generation, Blob ETag). */
  ifMatch?: string;
}

/** True for a lost write precondition: GCS 412, Blob 412 (If-Match) or 409 BlobAlreadyExists (If-None-Match). */
export function isPreconditionFailed(err: unknown): boolean {
  const e = err as { code?: string | number; status?: number; statusCode?: number } | undefined;
  const status =
    typeof e?.statusCode === 'number'
      ? e.statusCode
      : typeof e?.status === 'number'
        ? e.status
        : typeof e?.code === 'number'
          ? e.code
          : undefined;
  const code = typeof e?.code === 'string' ? e.code : '';
  return (
    status === 412 ||
    (status === 409 && (!code || code === 'BlobAlreadyExists')) ||
    code === 'BlobAlreadyExists'
  );
}

/** One object. Results keep the GCS SDK's tuple shape so the SDK File satisfies this as it is. */
export interface ObjectFile {
  readonly name: string;
  metadata?: ObjectMetadata;
  exists(): Promise<[boolean, ...unknown[]]>;
  download(): Promise<[Buffer, ...unknown[]]>;
  save(data: string | Buffer, opts?: SaveOptions): Promise<unknown>;
  delete(opts?: { ignoreNotFound?: boolean }): Promise<unknown>;
  getMetadata(): Promise<[ObjectMetadata, ...unknown[]]>;
  move(destination: string): Promise<unknown>;
}

export interface ObjectBucket {
  readonly name: string;
  file(key: string): ObjectFile;
  /** Every object whose key starts with `prefix`, metadata populated. */
  getFiles(opts: { prefix: string }): Promise<[ObjectFile[], ...unknown[]]>;
}

/**
 * Resolved identity mode. Without an explicit mode the presence of a credential file (or PULSE_ALLOW_ADC=true for
 * local development) decides, and on Azure the webhook-injected AZURE_FEDERATED_TOKEN_FILE. Nothing here touches
 * the network: the Google auth library would otherwise probe the GCE metadata server, which the tenant network
 * baseline drops silently for every pod but the one the chart opens it for. Fail fast instead.
 */
export function identityMode(env: Record<string, string | undefined> = process.env): IdentityMode {
  const mode = (env.PULSE_IDENTITY_MODE ?? '').trim();
  if (
    mode === 'metadata' ||
    mode === 'credential-file' ||
    mode === 'workload-identity' ||
    mode === 'none'
  )
    return mode;
  if ((env.GOOGLE_APPLICATION_CREDENTIALS ?? '').trim()) return 'credential-file';
  if (
    (env.AXLE_CLOUD_PROVIDER ?? '').trim().toLowerCase() === 'azure' &&
    (env.AZURE_FEDERATED_TOKEN_FILE ?? '').trim()
  )
    return 'workload-identity';
  if (env.PULSE_ALLOW_ADC === 'true') return 'adc';
  return 'none';
}

/** True when the pod has a tenant identity source (see identityMode). */
export function hasTenantIdentity(env: Record<string, string | undefined> = process.env): boolean {
  return identityMode(env) !== 'none';
}

export class TenantIdentityError extends Error {
  constructor() {
    super(
      'tenant identity not configured: bucket access needs pulse.identity.enabled (GKE Workload Identity, a projected token -> STS credential file, or Entra Workload Identity on azure)',
    );
    this.name = 'TenantIdentityError';
  }
}

const opened = new Map<string, ObjectBucket>();

/** The bucket behind an object URL (or bare GCS bucket name); one client per URL. */
export function openBucket(value: string): ObjectBucket {
  const hit = opened.get(value);
  if (hit) return hit;
  if (!hasTenantIdentity()) throw new TenantIdentityError();
  const p = parseObjectUrl(value);
  if (p.key)
    throw new Error(
      `bucket ${value}: a bucket value names a bucket or container, not a key prefix`,
    );
  const bucket =
    p.scheme === 'az'
      ? blobBucket(p.account as string, p.container as string)
      : gcsBucket(p.bucket as string);
  opened.set(value, bucket);
  return bucket;
}

/** Test hook: forget opened clients (identity or env changes between cases). */
export function resetBuckets(): void {
  opened.clear();
}

/** PageForge documents, decks and brand kits, and the wiki: the tenant docs bucket. */
export function getBucket(): ObjectBucket {
  const name = getConfig().buckets.docs;
  if (!name)
    throw new Error('PULSE_DOCS_BUCKET is not configured (PageForge needs the tenant docs bucket)');
  return openBucket(name);
}

export function getDashboardsBucket(): ObjectBucket {
  return openBucket(getConfig().buckets.dashboards);
}

export function getDatasetsBucket(): ObjectBucket {
  return openBucket(getConfig().buckets.datasets);
}

/** PageForge 2.0 assets bucket (falls back to docs bucket when PULSE_ASSETS_BUCKET is unset). */
export function getAssetsBucket(): ObjectBucket {
  const cfg = getConfig();
  const name = cfg.buckets.assets || cfg.buckets.docs;
  if (!name) {
    throw new Error('PULSE_ASSETS_BUCKET or PULSE_DOCS_BUCKET is required for PageForge storage');
  }
  return openBucket(name);
}

/**
 * Short-lived access token of the tenant identity for DuckDB's object reads (lib/datasets/duck.ts). On Azure it is
 * the identity provider's `objects` token; on GCP Application Default Credentials mint it.
 */
export async function getAccessToken(): Promise<string> {
  if (cloudProvider() === 'azure') return getIdentity().token('objects');
  return gcsAccessToken();
}

/**
 * Transient errors on either store (dropped TLS during the token exchange, 408/429/5xx). Reads and idempotent
 * writes are safe to retry.
 */
function isTransientObjectError(err: unknown): boolean {
  const e = err as { code?: string | number; statusCode?: number; message?: string } | undefined;
  const code = typeof e?.code === 'string' ? e.code : '';
  const msg = e?.message || '';
  const status =
    typeof e?.code === 'number'
      ? e.code
      : typeof e?.statusCode === 'number'
        ? e.statusCode
        : undefined;
  if (
    [
      'ERR_STREAM_PREMATURE_CLOSE',
      'ECONNRESET',
      'ETIMEDOUT',
      'ECONNREFUSED',
      'EAI_AGAIN',
      'ENOTFOUND',
      'REQUEST_SEND_ERROR',
    ].includes(code)
  ) {
    return true;
  }
  if (
    status !== undefined &&
    (status === 408 || status === 429 || (status >= 500 && status <= 599))
  )
    return true;
  if (
    /Premature close|socket hang up|ECONNRESET|network|token/i.test(msg) &&
    /token|oauth2|sts|fetch|entra/i.test(msg)
  )
    return true;
  return false;
}

/** Run an object-store operation with bounded retry on transient failures. */
export async function withObjectRetry<T>(
  fn: () => Promise<T>,
  opts: { retries?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const retries = opts.retries ?? 4;
  const baseDelayMs = opts.baseDelayMs ?? 200;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === retries || !isTransientObjectError(err)) break;
      const delay = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 100);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

/** Read a small JSON object; null when missing. Throws on malformed JSON. */
export async function readJsonObject<T = unknown>(
  bucketName: string,
  key: string,
): Promise<T | null> {
  const file = openBucket(bucketName).file(key);
  const [exists] = await withObjectRetry(() => file.exists());
  if (!exists) return null;
  const [buf] = await withObjectRetry(() => file.download());
  return JSON.parse(buf.toString('utf8')) as T;
}
