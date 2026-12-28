/**
 * Attachment handling: denylist by extension, size cap, optional upload to the
 * tenant docs bucket through the objects interface (objects/objects.js, byte-identical
 * to tools/objects/node, plan unit A3: Cloud Storage for gs://, Blob REST for az://)
 * with the pod identity's `objects` token (identity.ts: the GCE metadata server on GCP,
 * Entra Workload Identity on Azure). The bucket template is an object-URL prefix
 * (az://<account>/{slug}-docs) or a bare GCS bucket name. Upload failures never fail
 * the message.
 */
import { createHash } from 'node:crypto';
import { type Identity, identityFromEnv } from './identity.js';
import { createObjects } from './objects/objects.js';
import { fillObjectUrl, joinObjectUrl } from './objects/url.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface IncomingFile {
  filename: string;
  contentType: string;
  buffer: Buffer;
}

export interface AttachmentRecord {
  filename: string;
  contentType: string;
  size: number;
  uri?: string;
  uploadError?: true;
  skipped?: 'denylisted-extension' | 'too-large';
}

export const DENYLIST_EXTENSIONS = new Set([
  'exe',
  'js',
  'html',
  'htm',
  'svg',
  'zip',
  'bat',
  'cmd',
  'sh',
  'ps1',
  'jar',
]);

export function extensionOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

export function isDenylisted(filename: string): boolean {
  return DENYLIST_EXTENSIONS.has(extensionOf(filename));
}

/** Path-safe filename: basename only, unsafe characters replaced, bounded length. */
export function sanitizeFilename(filename: string): string {
  const base = (filename.split(/[\\/]/).pop() ?? '').trim();
  let s = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  if (!s) s = 'attachment';
  if (s.length > 120) {
    const ext = extensionOf(s);
    s = ext ? `${s.slice(0, 120 - ext.length - 1)}.${ext}` : s.slice(0, 120);
  }
  return s;
}

export function messageIdHash(messageId: string, recipient: string): string {
  return createHash('sha256').update(`${messageId}|${recipient}`).digest('hex');
}

export interface UploaderOptions {
  bucketTemplate: string;
  prefix: string;
  maxBytes: number;
  /** gcp token endpoint (GCE_METADATA_URL); ignored when `identity` is given. */
  metadataUrl: string;
  fetch?: FetchLike;
  nowMs?: () => number;
  /** Explicit provider; defaults to one built from `env` (AXLE_CLOUD_PROVIDER, AZURE_*) and metadataUrl. */
  identity?: Identity;
  env?: Record<string, string | undefined>;
  /** Blob endpoint template with {account} (AZURE_BLOB_ENDPOINT; tests, sovereign clouds). */
  blobEndpoint?: string;
}

export class AttachmentStore {
  private readonly fetchImpl: FetchLike;
  private readonly nowMs: () => number;
  private readonly identity: Identity;
  private readonly objects: ReturnType<typeof createObjects>;

  constructor(private readonly opts: UploaderOptions) {
    this.fetchImpl = opts.fetch ?? ((i, init) => fetch(i, init));
    this.nowMs = opts.nowMs ?? Date.now;
    this.identity =
      opts.identity ??
      identityFromEnv(opts.env ?? process.env, {
        metadataUrl: opts.metadataUrl,
        fetch: this.fetchImpl,
        nowMs: this.nowMs,
      });
    const blobEndpoint = opts.blobEndpoint ?? (opts.env ?? process.env).AZURE_BLOB_ENDPOINT;
    this.objects = createObjects({
      token: (scope: string) => this.identity.token(scope),
      fetchImpl: this.fetchImpl,
      ...(blobEndpoint ? { blobEndpoint } : {}),
    });
  }

  get uploadsEnabled(): boolean {
    return this.opts.bucketTemplate.length > 0;
  }

  /** The tenant's object-URL prefix (gs://<bucket> or az://<account>/<container>). */
  bucketFor(slug: string): string {
    return fillObjectUrl(this.opts.bucketTemplate, { slug });
  }

  /** Process all files for one message: denylist/size checks, then upload (if enabled). */
  async process(slug: string, msgHash: string, files: IncomingFile[]): Promise<AttachmentRecord[]> {
    const out: AttachmentRecord[] = [];
    const usedNames = new Set<string>();
    for (const f of files) {
      const rec: AttachmentRecord = {
        filename: f.filename,
        contentType: f.contentType || 'application/octet-stream',
        size: f.buffer.length,
      };
      if (isDenylisted(f.filename)) {
        rec.skipped = 'denylisted-extension';
        out.push(rec);
        continue;
      }
      if (f.buffer.length > this.opts.maxBytes) {
        rec.skipped = 'too-large';
        out.push(rec);
        continue;
      }
      if (!this.uploadsEnabled) {
        out.push(rec);
        continue;
      }
      let name = sanitizeFilename(f.filename);
      if (usedNames.has(name)) name = `${usedNames.size}_${name}`;
      usedNames.add(name);
      const object = `${this.opts.prefix}${msgHash}/${name}`;
      try {
        const put = await this.objects.put(joinObjectUrl(this.bucketFor(slug), object), f.buffer, {
          contentType: rec.contentType,
        });
        rec.uri = put.url;
      } catch {
        // A rejected token must not be reused: the next attachment exchanges a fresh one.
        this.identity.invalidate('objects');
        rec.uploadError = true;
      }
      out.push(rec);
    }
    return out;
  }
}
