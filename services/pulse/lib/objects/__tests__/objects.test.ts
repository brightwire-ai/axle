/**
 * Pulse object storage (plan unit A3): the Blob implementation against the fake Blob endpoint (fake-storage.js, a
 * byte-identical copy of tools/objects/node/fake-storage.js), bucket selection by object-URL scheme, the identity
 * modes and the DuckDB source/secret for az:// datasets.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { secretStatements } from '@/lib/datasets/duck';
import { assertManagedDatasetUrl, datasetObjectUrl } from '@/lib/datasets/resolve';
import { BlobBucket, blobEndpoint, identityCredential } from '../blob';
import {
  hasTenantIdentity,
  identityMode,
  openBucket,
  resetBuckets,
  TenantIdentityError,
} from '../index';
import { fakeStorage as untypedFakeStorage } from './fake-storage.js';
import { selfSigned } from './self-signed';

type Fake = {
  blobEndpoint: string;
  requests: { method: string; path: string; headers: Record<string, string> }[];
  objects: Map<string, { data: Buffer; contentType: string; cacheControl?: string }>;
  close(): Promise<void>;
};

/**
 * fake-storage.js is plain JS (types inferred from its defaults); this is the shape the test uses. The SDK sends
 * bearer tokens over https only, so the fake serves TLS with a throwaway certificate (self-signed.ts).
 */
const fakeStorage = untypedFakeStorage as unknown as (o: {
  tls: { key: string; cert: string };
}) => Promise<Fake>;
let fake: Fake;
const scopes: string[] = [];
const credential = identityCredential({
  token: async (scope?: string) => {
    scopes.push(String(scope));
    return 'test-token';
  },
});
const bucket = () =>
  new BlobBucket('stax1prod', 'acme-docs', credential, { AZURE_BLOB_ENDPOINT: fake.blobEndpoint });
const savedTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

beforeAll(async () => {
  fake = await fakeStorage({ tls: selfSigned() });
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
});
afterAll(async () => {
  await fake.close();
  if (savedTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  else process.env.NODE_TLS_REJECT_UNAUTHORIZED = savedTls;
});

describe('BlobBucket (Entra token, no shared key)', () => {
  it('saves, reads, lists, moves and deletes with the identity objects token', async () => {
    const b = bucket();
    await b
      .file('documents/q3.html')
      .save('<h1>Q3</h1>', { contentType: 'text/html; charset=utf-8', resumable: false });
    await b.file('documents/.cache/q3.1.pdf').save(Buffer.from('%PDF'), {
      contentType: 'application/pdf',
      metadata: { cacheControl: 'private, max-age=0' },
    });
    const stored = fake.objects.get('stax1prod/acme-docs/documents/q3.html');
    expect(stored?.contentType).toBe('text/html; charset=utf-8');
    expect(fake.objects.get('stax1prod/acme-docs/documents/.cache/q3.1.pdf')?.cacheControl).toBe(
      'private, max-age=0',
    );
    expect(await b.file('documents/q3.html').exists()).toEqual([true]);
    expect(await b.file('documents/missing.html').exists()).toEqual([false]);
    const [buf] = await b.file('documents/q3.html').download();
    expect(buf.toString()).toBe('<h1>Q3</h1>');
    const [meta] = await b.file('documents/q3.html').getMetadata();
    expect(meta).toMatchObject({
      name: 'documents/q3.html',
      size: 11,
      generation: '0x1',
      contentType: 'text/html; charset=utf-8',
    });
    expect(Date.parse(String(meta.updated))).toBeGreaterThan(Date.parse('2026-01-01T00:00:00Z'));
    const [files] = await b.getFiles({ prefix: 'documents/' });
    expect(files.map((f) => f.name)).toEqual(['documents/.cache/q3.1.pdf', 'documents/q3.html']);
    expect(files[1].metadata).toMatchObject({ size: 11 });
    await b.file('documents/q3.html').move('documents/archive/q3.html');
    expect(await b.file('documents/q3.html').exists()).toEqual([false]);
    expect((await b.file('documents/archive/q3.html').download())[0].toString()).toBe(
      '<h1>Q3</h1>',
    );
    expect(fake.objects.get('stax1prod/acme-docs/documents/archive/q3.html')?.contentType).toBe(
      'text/html; charset=utf-8',
    );
    await b.file('documents/archive/q3.html').delete();
    await b.file('documents/archive/q3.html').delete({ ignoreNotFound: true });
    await expect(b.file('documents/archive/q3.html').delete()).rejects.toMatchObject({
      statusCode: 404,
    });
    const blobCalls = fake.requests.filter((r) => r.path.startsWith('/blob/'));
    expect(blobCalls.length).toBeGreaterThan(0);
    expect(blobCalls.every((r) => r.headers.authorization === 'Bearer test-token')).toBe(true);
    expect(scopes.every((s) => s === 'objects')).toBe(true);
  });

  it('endpoint template takes {account} (AZURE_BLOB_ENDPOINT) and defaults to the public cloud', () => {
    expect(blobEndpoint('stax1prod', {})).toBe('https://stax1prod.blob.core.windows.net');
    expect(
      blobEndpoint('stax1prod', {
        AZURE_BLOB_ENDPOINT: 'https://{account}.blob.core.usgovcloudapi.net/',
      }),
    ).toBe('https://stax1prod.blob.core.usgovcloudapi.net');
  });
});

describe('openBucket and identity modes', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    resetBuckets();
  });

  it('azure workload identity is a tenant identity; none stays none', () => {
    expect(identityMode({ PULSE_IDENTITY_MODE: 'workload-identity' })).toBe('workload-identity');
    expect(
      identityMode({
        AXLE_CLOUD_PROVIDER: 'azure',
        AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/azure/tokens/azure-identity-token',
      }),
    ).toBe('workload-identity');
    expect(hasTenantIdentity({ AXLE_CLOUD_PROVIDER: 'azure' })).toBe(false);
    expect(
      hasTenantIdentity({
        PULSE_IDENTITY_MODE: 'none',
        AXLE_CLOUD_PROVIDER: 'azure',
        AZURE_FEDERATED_TOKEN_FILE: '/f',
      }),
    ).toBe(false);
  });

  it('picks Blob for az:// and the Storage SDK for gs:// or a bare name; refuses key prefixes and missing identity', () => {
    process.env.PULSE_IDENTITY_MODE = 'none';
    expect(() => openBucket('az://stax1prod/acme-docs')).toThrow(TenantIdentityError);
    process.env.PULSE_IDENTITY_MODE = 'workload-identity';
    process.env.AXLE_CLOUD_PROVIDER = 'azure';
    process.env.AZURE_TENANT_ID = 't';
    process.env.AZURE_CLIENT_ID = 'c';
    process.env.AZURE_FEDERATED_TOKEN_FILE = '/f';
    const az = openBucket('az://stax1prod/acme-docs');
    expect(az).toBeInstanceOf(BlobBucket);
    expect(az.name).toBe('acme-docs');
    expect(openBucket('az://stax1prod/acme-docs')).toBe(az);
    process.env.PULSE_IDENTITY_MODE = 'metadata';
    expect(openBucket('example-acme-docs').name).toBe('example-acme-docs');
    expect(openBucket('gs://example-acme-docs').constructor.name).toBe('Bucket');
    expect(() => openBucket('az://stax1prod/acme-docs/pulse')).toThrow(/not a key prefix/);
  });
});

describe('datasets on azure', () => {
  const OLD = process.env.PULSE_DATASETS_BUCKET;
  afterEach(() => {
    if (OLD === undefined) delete process.env.PULSE_DATASETS_BUCKET;
    else process.env.PULSE_DATASETS_BUCKET = OLD;
  });

  it('builds fully qualified az:// DuckDB URLs and guards them like gs://', () => {
    expect(datasetObjectUrl('az://stax1prod/acme-datasets', 'datasets/x/v1.csv')).toBe(
      'az://stax1prod.blob.core.windows.net/acme-datasets/datasets/x/v1.csv',
    );
    expect(datasetObjectUrl('example-acme-datasets', 'datasets/x/v1.csv')).toBe(
      'gs://example-acme-datasets/datasets/x/v1.csv',
    );
    process.env.PULSE_DATASETS_BUCKET = 'az://stax1prod/acme-datasets';
    expect(() =>
      assertManagedDatasetUrl(
        'az://stax1prod.blob.core.windows.net/acme-datasets/datasets/x/v1.csv',
      ),
    ).not.toThrow();
    expect(() =>
      assertManagedDatasetUrl('az://stax1prod.blob.core.windows.net/other/datasets/x/v1.csv'),
    ).toThrow(/refused/);
    expect(() =>
      assertManagedDatasetUrl('az://evil.blob.core.windows.net/acme-datasets/datasets/x/v1.csv'),
    ).toThrow(/refused/);
    expect(() => assertManagedDatasetUrl('gs://acme-datasets/datasets/x/v1.csv')).toThrow(
      /refused/,
    );
  });

  it('authenticates az:// reads with an azure access_token secret and gs:// with a GCS bearer; nothing without a token', () => {
    expect(
      secretStatements(
        'az://stax1prod.blob.core.windows.net/acme-datasets/datasets/x/v1.csv',
        "t'ok",
      ),
    ).toEqual([
      { sql: 'LOAD azure;' },
      {
        sql: "CREATE OR REPLACE SECRET az_wi (TYPE azure, PROVIDER access_token, ACCESS_TOKEN 't''ok', ACCOUNT_NAME 'stax1prod')",
      },
    ]);
    expect(secretStatements('gs://b/datasets/x/v1.csv', 'tok')[0].sql).toBe(
      "CREATE OR REPLACE SECRET gcs_wi (TYPE GCS, BEARER_TOKEN 'tok')",
    );
    expect(secretStatements('az://stax1prod.blob.core.windows.net/c/k', '')).toEqual([]);
    expect(secretStatements('/tmp/x.csv', 'tok')).toEqual([]);
  });
});
