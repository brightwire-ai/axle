/**
 * Azure Blob Storage behind the objects interface (lib/objects/index.ts): @azure/storage-blob with a TokenCredential
 * on the A2 identity provider (lib/identity.ts `token('objects')`, Entra Workload Identity). No shared keys and no
 * SAS: the storage account has shared-key access disabled (Terraform storage module).
 *
 * The endpoint is https://<account>.blob.core.windows.net unless AZURE_BLOB_ENDPOINT gives a template with
 * {account} (sovereign clouds, private DNS, tests). move() is copy-through-memory then delete: Pulse moves small
 * HTML documents and folder markers, and a server-side copy would need a second authorization of the source.
 */
import { type BlobItem, ContainerClient } from '@azure/storage-blob';
import { EXPIRY_MARGIN_MS, getIdentity, type Identity } from '../identity';
import type { ObjectBucket, ObjectFile, ObjectMetadata, SaveOptions } from './index';

export const BLOB_ENDPOINT_TEMPLATE = 'https://{account}.blob.core.windows.net';

/** The @azure/core-auth TokenCredential shape (structural, so core-auth stays a transitive dependency). */
export interface TokenCredential {
  getToken(
    scopes: string | string[],
  ): Promise<{ token: string; expiresOnTimestamp: number } | null>;
}

/** TokenCredential over the identity provider; the provider caches and refreshes the token itself. */
export function identityCredential(
  identity: Pick<Identity, 'token'> = getIdentity(),
  nowMs: () => number = Date.now,
): TokenCredential {
  return {
    async getToken(): Promise<{ token: string; expiresOnTimestamp: number }> {
      // The SDK refreshes inside its own window; the identity hands back its cached token until five minutes
      // before expiry, so a short declared lifetime costs nothing but a cache lookup.
      return {
        token: await identity.token('objects'),
        expiresOnTimestamp: nowMs() + EXPIRY_MARGIN_MS,
      };
    },
  };
}

export function blobEndpoint(
  account: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const t = (env.AZURE_BLOB_ENDPOINT || BLOB_ENDPOINT_TEMPLATE).replace(/\/+$/, '');
  return t.includes('{account}') ? t.replaceAll('{account}', account) : `${t}/${account}`;
}

const unquote = (etag: string | undefined) => (etag ? etag.replace(/^"|"$/g, '') : undefined);

function metadataOf(
  name: string,
  p: {
    contentLength?: number;
    lastModified?: Date;
    createdOn?: Date;
    etag?: string;
    contentType?: string;
  },
): ObjectMetadata {
  return {
    name,
    size: p.contentLength ?? 0,
    updated: p.lastModified?.toISOString(),
    timeCreated: p.createdOn?.toISOString(),
    generation: unquote(p.etag),
    contentType: p.contentType,
  };
}

class BlobFile implements ObjectFile {
  constructor(
    private readonly container: ContainerClient,
    readonly name: string,
    public metadata?: ObjectMetadata,
  ) {}

  private get client() {
    return this.container.getBlockBlobClient(this.name);
  }

  async exists(): Promise<[boolean]> {
    return [await this.client.exists()];
  }

  async download(): Promise<[Buffer]> {
    return [await this.client.downloadToBuffer()];
  }

  async save(data: string | Buffer, opts: SaveOptions = {}): Promise<{ version?: string }> {
    const buf = typeof data === 'string' ? Buffer.from(data) : data;
    const conditions = opts.ifNoneMatch
      ? { ifNoneMatch: '*' }
      : opts.ifMatch
        ? { ifMatch: opts.ifMatch.startsWith('"') ? opts.ifMatch : `"${opts.ifMatch}"` }
        : undefined;
    const res = await this.client.upload(buf, buf.length, {
      blobHTTPHeaders: {
        blobContentType: opts.metadata?.contentType ?? opts.contentType,
        blobCacheControl: opts.metadata?.cacheControl,
      },
      ...(conditions ? { conditions } : {}),
    });
    const version = unquote(res.etag);
    this.metadata = { ...(this.metadata ?? {}), name: this.name, generation: version };
    return { version };
  }

  async delete(opts: { ignoreNotFound?: boolean } = {}): Promise<void> {
    if (opts.ignoreNotFound) await this.client.deleteIfExists();
    else await this.client.delete();
  }

  async getMetadata(): Promise<[ObjectMetadata]> {
    const p = await this.client.getProperties();
    this.metadata = metadataOf(this.name, p);
    return [this.metadata];
  }

  async move(destination: string): Promise<void> {
    const p = await this.client.getProperties();
    const buf = await this.client.downloadToBuffer();
    await this.container.getBlockBlobClient(destination).upload(buf, buf.length, {
      blobHTTPHeaders: { blobContentType: p.contentType, blobCacheControl: p.cacheControl },
    });
    await this.client.delete();
  }
}

export class BlobBucket implements ObjectBucket {
  readonly name: string;
  private readonly container: ContainerClient;

  constructor(
    account: string,
    containerName: string,
    credential: TokenCredential = identityCredential(),
    env: Record<string, string | undefined> = process.env,
  ) {
    this.name = containerName;
    this.container = new ContainerClient(
      `${blobEndpoint(account, env)}/${containerName}`,
      credential,
    );
  }

  file(key: string): ObjectFile {
    return new BlobFile(this.container, key);
  }

  async getFiles({ prefix }: { prefix: string }): Promise<[ObjectFile[]]> {
    const out: ObjectFile[] = [];
    for await (const item of this.container.listBlobsFlat({ prefix }) as AsyncIterable<BlobItem>) {
      out.push(new BlobFile(this.container, item.name, metadataOf(item.name, item.properties)));
    }
    return [out];
  }
}

export function blobBucket(account: string, container: string): ObjectBucket {
  return new BlobBucket(account, container);
}
