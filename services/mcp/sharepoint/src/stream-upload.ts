/**
 * Bounded-memory streaming upload and Microsoft Graph upload-session handler for
 * server-side attachment transfers.
 *
 * - Files <= 4 MiB use simple PUT /content.
 * - Files > 4 MiB use Graph createUploadSession with 320 KiB-aligned chunks.
 * - Enforces site allowlist, drive-to-site binding, actorAcl, and destination folder checks.
 * - Pre-authenticated uploadUrl values are SSRF-validated, never receive Authorization
 *   headers, and are scrubbed from every error message, response, and log.
 */

import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  type ConflictBehavior,
  driveOwningSite,
  type GraphDriveItem,
  gateDrive,
  getItem,
  getSite,
  graphFetch,
  loadDrive,
  SafetyError,
} from './graph.js';
import type { TenantCreds } from './tenants.js';
import { defaultContentTypeForName } from './upload.js';

export const SIMPLE_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const GRAPH_CHUNK_GRANULARITY = 320 * 1024;
export const DEFAULT_UPLOAD_CHUNK_BYTES = 10 * GRAPH_CHUNK_GRANULARITY;

const LEDGER_MAX_ENTRIES = 1000;
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;

const TRUSTED_UPLOAD_HOST_RE =
  /(?:^|\.)(?:sharepoint\.com|sharepoint\.us|sharepoint\.cn|sharepoint\.de|sharepoint-mil\.us|onedrive\.com|live\.com|svc\.ms)$/i;

export class StreamUploadHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly actualSize?: number,
  ) {
    super(message);
    this.name = 'StreamUploadHttpError';
  }
}

export interface UploadReceipt {
  id: string;
  name: string;
  size: number;
  webUrl?: string;
  driveId: string;
  parentItemId?: string;
  contentType: string;
  uploadMode: 'simple' | 'upload_session';
  deduplicated?: boolean;
}

export interface StreamUploadMeta {
  siteId: string;
  driveId: string;
  parentItemId?: string | null;
  name: string;
  contentType?: string | null;
  conflict?: ConflictBehavior;
  exactSize?: number | null;
  metaSize?: number | null;
  transferKey: string;
}

export interface StreamUploadOptions {
  chunkBytes?: number;
  retryDelayMs?: number;
  maxChunkRetries?: number;
}

type LedgerEntry = {
  status: 'in_progress' | 'completed' | 'ambiguous';
  sha256?: string;
  expectedSize?: number;
  receipt?: UploadReceipt;
  updatedAt: number;
  siteId: string;
  driveId: string;
  parentItemId?: string | null;
  name: string;
};

/** Bounded per-process ledger for idempotent retries and ambiguous-completion reconciliation. */
export class TransferLedger {
  private readonly entries = new Map<string, LedgerEntry>();

  private key(slug: string, transferKey: string): string {
    return `${slug}::${transferKey}`;
  }

  private prune(now: number): void {
    for (const [k, v] of this.entries) {
      if (now - v.updatedAt > LEDGER_TTL_MS) this.entries.delete(k);
    }
    while (this.entries.size >= LEDGER_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (!oldest) break;
      this.entries.delete(oldest);
    }
  }

  get(slug: string, transferKey: string, now = Date.now()): LedgerEntry | undefined {
    const k = this.key(slug, transferKey);
    const e = this.entries.get(k);
    if (!e) return undefined;
    if (now - e.updatedAt > LEDGER_TTL_MS) {
      this.entries.delete(k);
      return undefined;
    }
    return e;
  }

  set(slug: string, transferKey: string, entry: LedgerEntry): void {
    const now = Date.now();
    this.prune(now);
    this.entries.set(this.key(slug, transferKey), { ...entry, updatedAt: now });
  }

  delete(slug: string, transferKey: string): void {
    this.entries.delete(this.key(slug, transferKey));
  }
}

/** Validate that a pre-authenticated upload session URL points only to trusted Microsoft/SharePoint hosts over HTTPS. */
export function assertSafeUploadSessionUrl(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new StreamUploadHttpError(
      502,
      'invalid_upload_url',
      'Graph returned an invalid upload session URL',
    );
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const trusted = host === 'graph.microsoft.com' || TRUSTED_UPLOAD_HOST_RE.test(host);
  if (u.protocol !== 'https:' || u.username || u.password || u.port !== '' || !trusted) {
    throw new StreamUploadHttpError(
      502,
      'unsafe_upload_url',
      'Graph returned an untrusted upload session URL; refusing upload',
    );
  }
  return u;
}

/** Strip pre-authenticated upload URLs, query parameters, and tokens from any error string. */
export function sanitizeUploadError(text: string): string {
  return String(text ?? '')
    .replace(
      /https?:\/\/[^\s"'<>]*(?:uploadSession|tempauth|sig=)[^\s"'<>]*/gi,
      '[REDACTED_UPLOAD_URL]',
    )
    .replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, '$1?[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(tempauth|sig|client_secret|access_token)=[^&\s"']+/gi, '$1=[REDACTED]')
    .slice(0, 400);
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

function validateFileName(raw: string): string {
  const fileName = (raw ?? '').trim();
  if (!fileName) throw new SafetyError('file name is required');
  if (
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..') ||
    hasControlChar(fileName)
  ) {
    throw new SafetyError(
      'file name must be a single path segment (no / \\ .. or control characters)',
    );
  }
  return fileName;
}

function drivePathForName(
  driveId: string,
  parentItemId: string | null | undefined,
  fileName: string,
  suffix: string,
): string {
  const encName = encodeURIComponent(fileName);
  const encDrive = encodeURIComponent(driveId);
  const base = parentItemId
    ? `/drives/${encDrive}/items/${encodeURIComponent(parentItemId)}:/${encName}`
    : `/drives/${encDrive}/root:/${encName}`;
  return suffix ? `${base}:${suffix}` : base;
}

function receiptFromItem(
  item: GraphDriveItem,
  meta: {
    driveId: string;
    parentItemId?: string | null;
    name: string;
    size: number;
    contentType: string;
    uploadMode: 'simple' | 'upload_session';
    deduplicated?: boolean;
  },
): UploadReceipt {
  const rawUrl = typeof item.webUrl === 'string' ? item.webUrl : undefined;
  const safeUrl = rawUrl && !/uploadSession|tempauth=|sig=/i.test(rawUrl) ? rawUrl : undefined;
  return {
    id: item.id ?? '',
    name: item.name ?? meta.name,
    size: typeof item.size === 'number' ? item.size : meta.size,
    ...(safeUrl ? { webUrl: safeUrl } : {}),
    driveId: item.parentReference?.driveId ?? meta.driveId,
    ...((item.parentReference?.id ?? meta.parentItemId)
      ? { parentItemId: item.parentReference?.id ?? meta.parentItemId ?? undefined }
      : {}),
    contentType: item.file?.mimeType ?? meta.contentType,
    uploadMode: meta.uploadMode,
    ...(meta.deduplicated ? { deduplicated: true } : {}),
  };
}

function graphErrorDetails(
  status: number,
  bodyText: string,
): { code: string; message: string; httpStatus: number } {
  const clean = sanitizeUploadError(bodyText);
  let graphCode = '';
  let graphMsg = '';
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: string; message?: string } };
    graphCode = String(parsed?.error?.code ?? '');
    graphMsg = sanitizeUploadError(String(parsed?.error?.message ?? ''));
  } catch {
    graphMsg = clean;
  }
  if (status === 409) {
    return {
      httpStatus: 409,
      code: graphCode || 'nameAlreadyExists',
      message: `Destination filename conflict (HTTP 409): ${graphMsg || 'a file with this name already exists'}`,
    };
  }
  if (status === 413 || /maxFileSizeExceeded|entityTooLarge/i.test(graphCode)) {
    return {
      httpStatus: 413,
      code: graphCode || 'maxFileSizeExceeded',
      message: `Provider file size limit exceeded (HTTP ${status}): ${graphMsg || 'file exceeds SharePoint upload limit'}`,
    };
  }
  if (status === 507 || /quotaLimitReached|insufficientStorage/i.test(graphCode)) {
    return {
      httpStatus: 507,
      code: graphCode || 'quotaLimitReached',
      message: `SharePoint storage quota limit reached (HTTP ${status}): ${graphMsg || 'insufficient storage'}`,
    };
  }
  if (status === 400 || status === 422) {
    return {
      httpStatus: status,
      code: graphCode || 'invalidRequest',
      message: `SharePoint rejected file or path (HTTP ${status}): ${graphMsg || 'invalid filename, path, or provider limit'}`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      httpStatus: status,
      code: graphCode || 'accessDenied',
      message: `SharePoint destination permission denied (HTTP ${status}): ${graphMsg || 'unauthorized'}`,
    };
  }
  return {
    httpStatus: status >= 500 ? 502 : status,
    code: graphCode || `http_${status}`,
    message: `SharePoint upload failed (HTTP ${status}): ${graphMsg || 'upstream error'}`,
  };
}

/**
 * Verify site allowlist, actorAcl, drive ownership, drive-to-site binding, and destination folder.
 */
export async function verifyDestination(
  creds: TenantCreds,
  opts: { siteId: string; driveId: string; parentItemId?: string | null },
): Promise<void> {
  await gateDrive(creds, opts.siteId, opts.driveId);
  const site = await getSite(creds, opts.siteId);
  const drive = await loadDrive(creds, opts.driveId);
  const owner = driveOwningSite(drive);
  if (site.id && owner?.id && site.id.toLowerCase() !== owner.id.toLowerCase()) {
    throw new SafetyError(
      `Drive ${opts.driveId} does not belong to site ${opts.siteId}; refusing transfer`,
    );
  }
  const parentId = (opts.parentItemId ?? '').trim();
  if (parentId) {
    let parent: GraphDriveItem;
    try {
      parent = await getItem(creds, opts.siteId, opts.driveId, parentId);
    } catch (e: unknown) {
      if (e instanceof Error && /HTTP 404\b/.test(e.message)) {
        throw new StreamUploadHttpError(
          404,
          'parent_not_found',
          `Destination folder '${parentId}' was not found`,
        );
      }
      throw e;
    }
    if (!parent.folder) {
      throw new SafetyError(`Destination parent_item_id '${parentId}' is not a folder`);
    }
  }
}

async function lookupItemByPath(
  creds: TenantCreds,
  driveId: string,
  parentItemId: string | null | undefined,
  fileName: string,
): Promise<GraphDriveItem | null> {
  const path = drivePathForName(driveId, parentItemId, fileName, '');
  const res = await graphFetch(creds, path);
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const d = graphErrorDetails(res.status, text);
    throw new StreamUploadHttpError(d.httpStatus, d.code, d.message);
  }
  return (await res.json()) as GraphDriveItem;
}

async function lookupItemById(
  creds: TenantCreds,
  driveId: string,
  itemId: string,
): Promise<GraphDriveItem | null> {
  const res = await graphFetch(
    creds,
    `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}`,
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const d = graphErrorDetails(res.status, text);
    throw new StreamUploadHttpError(d.httpStatus, d.code, d.message);
  }
  return (await res.json()) as GraphDriveItem;
}

export async function preflightStreamUpload(
  creds: TenantCreds,
  meta: Pick<
    StreamUploadMeta,
    'siteId' | 'driveId' | 'parentItemId' | 'name' | 'conflict' | 'transferKey'
  >,
  ledger: TransferLedger,
): Promise<{ status: 'proceed' | 'already_completed'; receipt?: UploadReceipt }> {
  const fileName = validateFileName(meta.name);
  const conflict: ConflictBehavior = meta.conflict ?? 'fail';
  if (!['fail', 'replace', 'rename'].includes(conflict)) {
    throw new SafetyError(`Invalid conflict behavior '${conflict}' (use fail|replace|rename)`);
  }
  await verifyDestination(creds, {
    siteId: meta.siteId,
    driveId: meta.driveId,
    parentItemId: meta.parentItemId,
  });

  const existing = ledger.get(creds.slug, meta.transferKey);
  if (existing?.status === 'in_progress') {
    throw new StreamUploadHttpError(
      409,
      'transfer_in_progress',
      'An identical attachment transfer is already in progress; retry shortly',
    );
  }
  if (existing?.status === 'completed' && existing.receipt?.id) {
    const live = await lookupItemById(creds, meta.driveId, existing.receipt.id);
    if (live) {
      return {
        status: 'already_completed',
        receipt: { ...existing.receipt, deduplicated: true },
      };
    }
    // Item was deleted since the previous transfer; allow fresh upload.
    ledger.delete(creds.slug, meta.transferKey);
  }
  if (existing?.status === 'ambiguous') {
    const found = await lookupItemByPath(creds, meta.driveId, meta.parentItemId, fileName);
    if (found && (existing.expectedSize === undefined || found.size === existing.expectedSize)) {
      const receipt = receiptFromItem(found, {
        driveId: meta.driveId,
        parentItemId: meta.parentItemId,
        name: fileName,
        size: found.size ?? existing.expectedSize ?? 0,
        contentType: found.file?.mimeType ?? defaultContentTypeForName(fileName),
        uploadMode: (found.size ?? 0) > SIMPLE_UPLOAD_MAX_BYTES ? 'upload_session' : 'simple',
        deduplicated: true,
      });
      ledger.set(creds.slug, meta.transferKey, {
        ...existing,
        status: 'completed',
        receipt,
      });
      return { status: 'already_completed', receipt };
    }
  }
  return { status: 'proceed' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function cancelUploadSession(uploadUrl: URL): Promise<void> {
  try {
    await fetch(uploadUrl.toString(), {
      method: 'DELETE',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Best-effort session cleanup; never mask the primary error or leak uploadUrl.
  }
}

async function readStreamUpTo(
  stream: Readable,
  limitBytes: number,
): Promise<{ chunks: Buffer[]; total: number; exceeded: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of stream) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += buf.byteLength;
    chunks.push(buf);
    if (total > limitBytes) {
      return { chunks, total, exceeded: true };
    }
  }
  return { chunks, total, exceeded: false };
}

/**
 * Pull bounded chunks of exact size `chunkSize` (except final chunk which may be smaller)
 * without buffering the entire stream.
 */
class BoundedChunkPuller {
  private readonly iter: AsyncIterator<unknown>;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private eof = false;

  constructor(stream: Readable) {
    this.iter = stream[Symbol.asyncIterator]();
  }

  async nextChunk(targetSize: number): Promise<Buffer | null> {
    while (!this.eof && this.pendingBytes < targetSize) {
      const step = await this.iter.next();
      if (step.done) {
        this.eof = true;
        break;
      }
      const buf = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value as Uint8Array);
      if (buf.byteLength > 0) {
        this.pending.push(buf);
        this.pendingBytes += buf.byteLength;
      }
    }
    if (this.pendingBytes === 0) return null;
    const take = Math.min(targetSize, this.pendingBytes);
    const out = Buffer.allocUnsafe(take);
    let copied = 0;
    while (copied < take && this.pending.length > 0) {
      // biome-ignore lint/style/noNonNullAssertion: checked length > 0
      const head = this.pending[0]!;
      const need = take - copied;
      if (head.byteLength <= need) {
        head.copy(out, copied);
        copied += head.byteLength;
        this.pending.shift();
      } else {
        head.copy(out, copied, 0, need);
        this.pending[0] = head.subarray(need);
        copied += need;
      }
    }
    this.pendingBytes -= take;
    return out;
  }

  async drainRemainingCount(): Promise<number> {
    let extra = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    while (!this.eof) {
      const step = await this.iter.next();
      if (step.done) {
        this.eof = true;
        break;
      }
      const buf = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value as Uint8Array);
      extra += buf.byteLength;
    }
    return extra;
  }
}

async function putSimpleUpload(
  creds: TenantCreds,
  opts: {
    driveId: string;
    parentItemId?: string | null;
    name: string;
    content: Buffer;
    conflict: ConflictBehavior;
    contentType: string;
    retryDelayMs: number;
  },
): Promise<GraphDriveItem> {
  const path = `${drivePathForName(opts.driveId, opts.parentItemId, opts.name, '/content')}?@microsoft.graph.conflictBehavior=${opts.conflict}`;
  const body = Uint8Array.from(opts.content);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await graphFetch(creds, path, {
        method: 'PUT',
        headers: {
          'Content-Type': opts.contentType,
          'Content-Length': String(body.byteLength),
        },
        body,
      });
      if (res.ok) {
        return (await res.json()) as GraphDriveItem;
      }
      const text = await res.text().catch(() => '');
      if (attempt > 0 && res.status === 409 && opts.conflict === 'fail') {
        // Check whether an earlier attempt actually committed on SharePoint before dropping.
        const existing = await lookupItemByPath(creds, opts.driveId, opts.parentItemId, opts.name);
        if (existing && existing.size === opts.content.byteLength) return existing;
      }
      if (!isTransientStatus(res.status) || attempt === 2) {
        const d = graphErrorDetails(res.status, text);
        throw new StreamUploadHttpError(d.httpStatus, d.code, d.message);
      }
      lastErr = new StreamUploadHttpError(
        502,
        `http_${res.status}`,
        `Transient HTTP ${res.status}`,
      );
    } catch (e: unknown) {
      if (e instanceof StreamUploadHttpError && !isTransientStatus(e.status)) throw e;
      lastErr = e;
      if (attempt === 2) break;
    }
    await sleep(opts.retryDelayMs * (attempt + 1));
  }
  if (lastErr instanceof StreamUploadHttpError) throw lastErr;
  throw new StreamUploadHttpError(
    502,
    'simple_upload_failed',
    `Simple SharePoint upload failed: ${sanitizeUploadError(lastErr instanceof Error ? lastErr.message : String(lastErr))}`,
  );
}

async function querySessionNextOffset(
  uploadUrl: URL,
): Promise<{ status: number; nextStart?: number }> {
  const res = await fetch(uploadUrl.toString(), {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return { status: 404 };
  if (!res.ok) return { status: res.status };
  const json = (await res.json().catch(() => ({}))) as { nextExpectedRanges?: string[] };
  const first = Array.isArray(json.nextExpectedRanges) ? json.nextExpectedRanges[0] : undefined;
  if (typeof first === 'string') {
    const startStr = first.split('-')[0] ?? '';
    const n = Number(startStr);
    if (Number.isInteger(n) && n >= 0) return { status: 200, nextStart: n };
  }
  return { status: 200 };
}

async function uploadSessionChunks(
  creds: TenantCreds,
  opts: {
    driveId: string;
    parentItemId?: string | null;
    name: string;
    conflict: ConflictBehavior;
    totalSize: number;
    exactSizeKnown: boolean;
    stream: Readable;
    chunkBytes: number;
    retryDelayMs: number;
    maxChunkRetries: number;
    initialBuffer?: Buffer;
    hasher: ReturnType<typeof createHash>;
  },
): Promise<{ item: GraphDriveItem; sha256: string }> {
  const sessionPath = drivePathForName(
    opts.driveId,
    opts.parentItemId,
    opts.name,
    '/createUploadSession',
  );
  const res = await graphFetch(creds, sessionPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      item: {
        '@microsoft.graph.conflictBehavior': opts.conflict,
        name: opts.name,
      },
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const d = graphErrorDetails(res.status, text);
    throw new StreamUploadHttpError(d.httpStatus, d.code, d.message);
  }
  const session = (await res.json()) as { uploadUrl?: string };
  if (!session?.uploadUrl) {
    throw new StreamUploadHttpError(
      502,
      'missing_upload_url',
      'Graph createUploadSession returned no uploadUrl',
    );
  }
  const uploadUrl = assertSafeUploadSessionUrl(session.uploadUrl);
  const puller = new BoundedChunkPuller(opts.stream);
  let initConsumed = false;
  let offset = 0;

  try {
    while (offset < opts.totalSize) {
      let chunk: Buffer | null = null;
      if (!initConsumed && opts.initialBuffer && opts.initialBuffer.byteLength > 0) {
        initConsumed = true;
        chunk = opts.initialBuffer;
      } else {
        const remaining = opts.totalSize - offset;
        const target = Math.min(opts.chunkBytes, remaining);
        chunk = await puller.nextChunk(target);
      }

      if (!chunk || chunk.byteLength === 0) {
        // Stream ended before opts.totalSize!
        await cancelUploadSession(uploadUrl);
        if (!opts.exactSizeKnown) {
          throw new StreamUploadHttpError(
            409,
            'size_mismatch',
            `Attachment stream ended at ${offset} bytes (metadata declared ${opts.totalSize})`,
            offset,
          );
        }
        throw new StreamUploadHttpError(
          502,
          'source_interrupted',
          `Attachment stream interrupted at ${offset} of ${opts.totalSize} bytes`,
        );
      }

      if (offset + chunk.byteLength > opts.totalSize) {
        const extra = await puller.drainRemainingCount();
        const actual = offset + chunk.byteLength + extra;
        await cancelUploadSession(uploadUrl);
        throw new StreamUploadHttpError(
          409,
          'size_mismatch',
          `Attachment stream exceeded declared size (${actual} vs ${opts.totalSize})`,
          actual,
        );
      }

      opts.hasher.update(chunk);
      let chunkStart = offset;
      const chunkEnd = offset + chunk.byteLength - 1;
      const isFinalChunk = chunkEnd + 1 === opts.totalSize;

      // Upload this chunk with bounded retry & Graph session offset resume
      let completedItem: GraphDriveItem | null = null;
      for (let attempt = 0; attempt <= opts.maxChunkRetries; attempt++) {
        const slice = chunk.subarray(chunkStart - offset);
        let putRes: Response | null = null;
        let netErr: unknown = null;
        try {
          putRes = await fetch(uploadUrl.toString(), {
            method: 'PUT',
            redirect: 'error',
            headers: {
              'Content-Length': String(slice.byteLength),
              'Content-Range': `bytes ${chunkStart}-${chunkEnd}/${opts.totalSize}`,
            },
            body: Uint8Array.from(slice),
            signal: AbortSignal.timeout(60_000),
          });
        } catch (e: unknown) {
          netErr = e;
        }

        if (putRes && (putRes.status === 200 || putRes.status === 201)) {
          completedItem = (await putRes.json().catch(() => ({}))) as GraphDriveItem;
          break;
        }
        if (putRes && putRes.status === 202) {
          await putRes.body?.cancel();
          break;
        }
        if (putRes && !isTransientStatus(putRes.status)) {
          const text = await putRes.text().catch(() => '');
          await cancelUploadSession(uploadUrl);
          const d = graphErrorDetails(putRes.status, text);
          throw new StreamUploadHttpError(d.httpStatus, d.code, d.message);
        }

        // Transient 429/5xx or network failure: inspect upload session state via GET uploadUrl
        await putRes?.body?.cancel();
        if (attempt === opts.maxChunkRetries) {
          if (isFinalChunk) {
            const state = await querySessionNextOffset(uploadUrl).catch(() => ({ status: 502 }));
            if (state.status === 404) {
              const reconciled = await lookupItemByPath(
                creds,
                opts.driveId,
                opts.parentItemId,
                opts.name,
              );
              if (reconciled && reconciled.size === opts.totalSize) {
                return { item: reconciled, sha256: opts.hasher.digest('hex') };
              }
            }
          }
          await cancelUploadSession(uploadUrl);
          throw new StreamUploadHttpError(
            502,
            'chunk_upload_failed',
            `Upload session chunk failed after retries: ${sanitizeUploadError(netErr instanceof Error ? netErr.message : `HTTP ${putRes?.status ?? 502}`)}`,
          );
        }

        await sleep(opts.retryDelayMs * (attempt + 1));
        const probe = await querySessionNextOffset(uploadUrl).catch(() => ({
          status: 502,
          nextStart: undefined,
        }));
        if (probe.status === 404 && isFinalChunk) {
          const reconciled = await lookupItemByPath(
            creds,
            opts.driveId,
            opts.parentItemId,
            opts.name,
          );
          if (reconciled && reconciled.size === opts.totalSize) {
            return { item: reconciled, sha256: opts.hasher.digest('hex') };
          }
          throw new StreamUploadHttpError(
            502,
            'session_lost',
            'Upload session expired before completion',
          );
        }
        if (probe.status === 404) {
          throw new StreamUploadHttpError(
            502,
            'session_lost',
            'Upload session expired mid-transfer',
          );
        }
        if (probe.nextStart !== undefined) {
          if (probe.nextStart >= chunkEnd + 1) {
            break;
          }
          if (probe.nextStart > chunkStart && probe.nextStart <= chunkEnd) {
            chunkStart = probe.nextStart;
          }
        }
      }

      offset = chunkEnd + 1;
      if (isFinalChunk && completedItem) {
        // Make sure no extra trailing bytes exist beyond declared size!
        const extra = await puller.drainRemainingCount();
        if (extra > 0) {
          // Even though session committed, report discrepancy clearly.
          throw new StreamUploadHttpError(
            502,
            'trailing_bytes',
            `Attachment stream had ${extra} unexpected trailing bytes`,
          );
        }
        return { item: completedItem, sha256: opts.hasher.digest('hex') };
      }
    }

    // Reconcile if loop ended cleanly without completedItem
    const item = await lookupItemByPath(creds, opts.driveId, opts.parentItemId, opts.name);
    if (!item) {
      throw new StreamUploadHttpError(
        502,
        'missing_uploaded_item',
        'Upload session ended without a destination item',
      );
    }
    return { item, sha256: opts.hasher.digest('hex') };
  } catch (e: unknown) {
    if (!(e instanceof StreamUploadHttpError && e.code === 'size_mismatch')) {
      await cancelUploadSession(uploadUrl);
    }
    throw e;
  }
}

export async function executeStreamUpload(
  creds: TenantCreds,
  meta: StreamUploadMeta,
  stream: Readable,
  ledger: TransferLedger,
  opts: StreamUploadOptions = {},
): Promise<UploadReceipt> {
  const fileName = validateFileName(meta.name);
  const conflict: ConflictBehavior = meta.conflict ?? 'fail';
  const pre = await preflightStreamUpload(creds, { ...meta, name: fileName, conflict }, ledger);
  if (pre.status === 'already_completed' && pre.receipt) {
    return pre.receipt;
  }

  const chunkBytes = opts.chunkBytes ?? DEFAULT_UPLOAD_CHUNK_BYTES;
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const maxChunkRetries = opts.maxChunkRetries ?? 3;
  const contentType = (meta.contentType ?? '').trim() || defaultContentTypeForName(fileName);
  const declaredSize = meta.exactSize ?? meta.metaSize ?? null;
  const exactSizeKnown = typeof meta.exactSize === 'number' && meta.exactSize >= 0;

  ledger.set(creds.slug, meta.transferKey, {
    status: 'in_progress',
    expectedSize: declaredSize ?? undefined,
    siteId: meta.siteId,
    driveId: meta.driveId,
    parentItemId: meta.parentItemId,
    name: fileName,
    updatedAt: Date.now(),
  });

  try {
    const hasher = createHash('sha256');
    let item: GraphDriveItem;
    let finalSize: number;
    let uploadMode: 'simple' | 'upload_session';
    let sha256Hex: string;

    if (declaredSize !== null && declaredSize > SIMPLE_UPLOAD_MAX_BYTES) {
      uploadMode = 'upload_session';
      finalSize = declaredSize;
      const res = await uploadSessionChunks(creds, {
        driveId: meta.driveId,
        parentItemId: meta.parentItemId,
        name: fileName,
        conflict,
        totalSize: declaredSize,
        exactSizeKnown,
        stream,
        chunkBytes,
        retryDelayMs,
        maxChunkRetries,
        hasher,
      });
      item = res.item;
      sha256Hex = res.sha256;
    } else {
      // Read up to 4 MiB first. If stream fits <= 4 MiB, use simple PUT; otherwise
      // if size was unknown/under-declared, handle cleanly.
      const read = await readStreamUpTo(stream, SIMPLE_UPLOAD_MAX_BYTES);
      if (!read.exceeded) {
        const buf = Buffer.concat(read.chunks);
        if (exactSizeKnown && buf.byteLength !== meta.exactSize) {
          throw new StreamUploadHttpError(
            502,
            'source_interrupted',
            `Attachment stream interrupted at ${buf.byteLength} of ${meta.exactSize} bytes`,
          );
        }
        hasher.update(buf);
        sha256Hex = hasher.digest('hex');
        finalSize = buf.byteLength;
        uploadMode = 'simple';
        item = await putSimpleUpload(creds, {
          driveId: meta.driveId,
          parentItemId: meta.parentItemId,
          name: fileName,
          content: buf,
          conflict,
          contentType,
          retryDelayMs,
        });
      } else {
        // Stream exceeded 4 MiB when declaredSize was null or <= 4 MiB!
        // Drain rest to measure exact total if exactSize wasn't known, then trigger clean retry.
        const initialBuf = Buffer.concat(read.chunks);
        if (exactSizeKnown && meta.exactSize !== null && meta.exactSize !== undefined) {
          throw new StreamUploadHttpError(
            502,
            'size_mismatch',
            `Attachment stream exceeded exactSize (${meta.exactSize})`,
          );
        }
        let extra = 0;
        for await (const raw of stream) {
          const b = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          extra += b.byteLength;
        }
        throw new StreamUploadHttpError(
          409,
          'size_mismatch',
          `Attachment exceeded simple upload threshold (${initialBuf.byteLength + extra} bytes)`,
          initialBuf.byteLength + extra,
        );
      }
    }

    const receipt = receiptFromItem(item, {
      driveId: meta.driveId,
      parentItemId: meta.parentItemId,
      name: fileName,
      size: finalSize,
      contentType,
      uploadMode,
    });
    ledger.set(creds.slug, meta.transferKey, {
      status: 'completed',
      sha256: sha256Hex,
      expectedSize: finalSize,
      receipt,
      siteId: meta.siteId,
      driveId: meta.driveId,
      parentItemId: meta.parentItemId,
      name: fileName,
      updatedAt: Date.now(),
    });
    return receipt;
  } catch (e: unknown) {
    if (
      e instanceof SafetyError ||
      (e instanceof StreamUploadHttpError &&
        (e.code === 'source_interrupted' ||
          e.code === 'size_mismatch' ||
          e.status === 409 ||
          e.status === 413 ||
          e.status === 507 ||
          e.status === 400 ||
          e.status === 422 ||
          e.status === 403 ||
          e.status === 404))
    ) {
      ledger.delete(creds.slug, meta.transferKey);
    } else {
      ledger.set(creds.slug, meta.transferKey, {
        status: 'ambiguous',
        expectedSize: declaredSize ?? undefined,
        siteId: meta.siteId,
        driveId: meta.driveId,
        parentItemId: meta.parentItemId,
        name: fileName,
        updatedAt: Date.now(),
      });
    }
    throw e;
  }
}
