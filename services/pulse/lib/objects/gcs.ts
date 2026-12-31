/**
 * Cloud Storage behind the objects interface (lib/objects/index.ts): the Google Cloud Storage SDK with Application
 * Default Credentials in the identity mode the chart chose (metadata, credential-file, adc). The SDK Bucket already
 * has the interface's shape, so this is the pre-A3 lib/gcs.ts client unchanged.
 */
import { Storage } from '@google-cloud/storage';
import { GoogleAuth } from 'google-auth-library';
import type { ObjectBucket } from './index';

// Same scopes the Storage SDK requests for Application Default Credentials.
const GCS_SCOPES = [
  'https://www.googleapis.com/auth/iam',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/devstorage.full_control',
];

let _storage: Storage | null = null;
let _auth: GoogleAuth | null = null;

export function getStorage(): Storage {
  if (_storage) return _storage;
  _storage = new Storage({
    retryOptions: {
      autoRetry: true,
      maxRetries: 5,
      retryDelayMultiplier: 2,
      totalTimeout: 30,
      maxRetryDelay: 8,
    },
  });
  return _storage;
}

export function gcsBucket(name: string): ObjectBucket {
  const bucket = getStorage().bucket(name);
  const origFile = bucket.file.bind(bucket);
  // Preserve the SDK Bucket prototype so callers/tests checking constructor.name === 'Bucket' pass.
  bucket.file = ((key: string, options?: Parameters<typeof origFile>[1]) => {
    const f = origFile(key, options);
    const origSave = f.save.bind(f);
    f.save = (async (
      data: string | Buffer,
      opts: {
        contentType?: string;
        resumable?: boolean;
        metadata?: { cacheControl?: string; contentType?: string };
        ifNoneMatch?: boolean;
        ifMatch?: string;
      } = {},
    ) => {
      const { ifNoneMatch, ifMatch, ...rest } = opts;
      const preconditionOpts = ifNoneMatch
        ? { ifGenerationMatch: 0 }
        : ifMatch !== undefined
          ? { ifGenerationMatch: Number(ifMatch) }
          : undefined;
      await origSave(data, {
        ...rest,
        ...(preconditionOpts ? { preconditionOpts } : {}),
      });
      return {
        version: f.metadata?.generation !== undefined ? String(f.metadata.generation) : undefined,
      };
    }) as unknown as typeof f.save;
    return f;
  }) as typeof bucket.file;
  return bucket;
}

function getAuth(): GoogleAuth {
  if (_auth) return _auth;
  _auth = new GoogleAuth({ scopes: GCS_SCOPES });
  return _auth;
}

/** OAuth access token from Application Default Credentials (DuckDB httpfs GCS reads). */
export async function gcsAccessToken(): Promise<string> {
  const client = await getAuth().getClient();
  const res = await client.getAccessToken();
  const token = typeof res === 'string' ? res : res?.token || '';
  if (!token) throw new Error('failed to obtain a tenant access token');
  return token;
}
