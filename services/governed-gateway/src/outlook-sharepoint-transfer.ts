/**
 * Server-side Outlook-to-SharePoint attachment streaming transfer.
 *
 * Streams attachment bytes from mcp-outlook directly to mcp-sharepoint inside
 * the governed gateway without buffering the file or putting bytes/upload URLs
 * in model context, prompts, or audit logs. Both sides receive independent
 * policy, workspace, rate-limit, and signed identity enforcement.
 */

import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

const MAX_JSON_RESPONSE_BYTES = 64 * 1024;
const ALLOWED_ARG_KEYS = new Set([
  'user',
  'message_id',
  'attachment_id',
  'site_id',
  'drive_id',
  'parent_item_id',
  'name',
  'conflict',
  'idempotency_key',
]);

// biome-ignore lint/suspicious/noExplicitAny: matches existing gateway JSON-RPC parsing
const isRecord = (v: any): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

export class TransferStepError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly actualSize?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'TransferStepError';
  }
}

export interface ValidatedTransferArgs {
  user: string;
  message_id: string;
  attachment_id: string;
  site_id: string;
  drive_id: string;
  parent_item_id?: string;
  name?: string;
  conflict: 'fail' | 'replace' | 'rename';
  idempotency_key?: string;
}

export interface TransferReceipt {
  id: string;
  name: string;
  size: number;
  webUrl?: string;
  driveId: string;
  parentItemId?: string;
  contentType?: string;
  uploadMode: 'simple' | 'upload_session';
  deduplicated?: boolean;
}

/** True when a parsed JSON-RPC payload invokes outlook_save_attachment_to_sharepoint. */
export function isOutlookSharePointTransferCall(parsed: unknown): boolean {
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.some(
    (v) =>
      isRecord(v) &&
      v.method === 'tools/call' &&
      isRecord(v.params) &&
      v.params.name === 'outlook_save_attachment_to_sharepoint',
  );
}

function validateSingleSegmentName(name: string): string {
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character check
    /[\x00-\x1f]/.test(trimmed)
  ) {
    throw new TransferStepError(
      400,
      'invalid_name',
      'name must be a single non-empty filename segment (no / \\ .. or control characters)',
    );
  }
  return trimmed;
}

/** Strictly validate arguments for outlook_save_attachment_to_sharepoint (rejects batches & unknown keys). */
export function validateTransferArgs(parsed: unknown): ValidatedTransferArgs {
  if (
    !isRecord(parsed) ||
    parsed.method !== 'tools/call' ||
    !isRecord(parsed.params) ||
    parsed.params.name !== 'outlook_save_attachment_to_sharepoint'
  ) {
    throw new TransferStepError(
      400,
      'invalid_call',
      'outlook_save_attachment_to_sharepoint requires a single tools/call request',
    );
  }
  const args = parsed.params.arguments;
  if (!isRecord(args)) {
    throw new TransferStepError(400, 'invalid_args', 'arguments must be an object');
  }
  for (const k of Object.keys(args)) {
    if (!ALLOWED_ARG_KEYS.has(k)) {
      throw new TransferStepError(
        400,
        'unknown_arg',
        `unsupported argument '${k}' for outlook_save_attachment_to_sharepoint`,
      );
    }
  }
  const reqStr = (field: string): string => {
    const v = args[field];
    if (typeof v !== 'string' || !v.trim()) {
      throw new TransferStepError(400, 'missing_arg', `${field} is required`);
    }
    return v.trim();
  };
  const optStr = (field: string): string | undefined => {
    const v = args[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') {
      throw new TransferStepError(400, 'invalid_arg', `${field} must be a string`);
    }
    const t = v.trim();
    return t || undefined;
  };
  const rawConflict = args.conflict ?? 'fail';
  if (rawConflict !== 'fail' && rawConflict !== 'replace' && rawConflict !== 'rename') {
    throw new TransferStepError(
      400,
      'invalid_conflict',
      "conflict must be one of 'fail', 'replace', or 'rename'",
    );
  }
  const rawName = optStr('name');
  return {
    user: reqStr('user'),
    message_id: reqStr('message_id'),
    attachment_id: reqStr('attachment_id'),
    site_id: reqStr('site_id'),
    drive_id: reqStr('drive_id'),
    parent_item_id: optStr('parent_item_id'),
    name: rawName ? validateSingleSegmentName(rawName) : undefined,
    conflict: rawConflict,
    idempotency_key: optStr('idempotency_key'),
  };
}

/** Scrub any provider upload URLs, query parameters, or tokens from error messages. */
export function sanitizeTransferError(text: string): string {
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

export function formatTransferReceipt(r: TransferReceipt): string {
  const safeUrl =
    r.webUrl && /^https:\/\//i.test(r.webUrl) && !/uploadSession|tempauth=|sig=/i.test(r.webUrl)
      ? r.webUrl
      : undefined;
  return [
    'saved attachment to SharePoint',
    `name: ${r.name}`,
    `size: ${r.size}`,
    `id: ${r.id}`,
    `driveId: ${r.driveId}`,
    ...(r.parentItemId ? [`parentItemId: ${r.parentItemId}`] : []),
    ...(safeUrl ? [`url: ${safeUrl}`] : []),
    `mode: ${r.uploadMode}`,
    ...(r.deduplicated ? ['deduplicated: true'] : []),
  ].join('\n');
}

function chooseRequestFn(target: URL, customRequest?: typeof http.request): typeof http.request {
  if (customRequest && customRequest !== http.request) return customRequest;
  return target.protocol === 'https:'
    ? (https.request as unknown as typeof http.request)
    : http.request;
}

async function readBoundedJson(res: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of res) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += buf.byteLength;
    if (total > MAX_JSON_RESPONSE_BYTES) {
      res.destroy();
      throw new TransferStepError(
        502,
        'response_too_large',
        'Internal transfer response exceeded limit',
      );
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : { message: text.slice(0, 200) };
  } catch {
    return { message: text.slice(0, 200) };
  }
}

async function postInternalJson(
  targetUrl: URL,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  timeoutMs: number,
  customRequest?: typeof http.request,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const reqFn = chooseRequestFn(targetUrl, customRequest);
  return await new Promise((resolve, reject) => {
    const req = reqFn(
      targetUrl,
      {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': String(raw.byteLength),
        },
        timeout: timeoutMs,
      },
      (res) => {
        readBoundedJson(res)
          .then((body) => resolve({ status: res.statusCode ?? 502, body }))
          .catch(reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', (e) =>
      reject(
        new TransferStepError(
          502,
          'upstream_error',
          `Transfer upstream request failed: ${sanitizeTransferError(e.message)}`,
          undefined,
          true,
        ),
      ),
    );
    req.end(raw);
  });
}

async function streamOnce(opts: {
  outlookStreamUrl: URL;
  outlookHeaders: Record<string, string>;
  outlookPayload: Record<string, unknown>;
  sharepointStreamUrl: URL;
  buildSpHeaders: () => Record<string, string>;
  sharepointMeta: {
    site_id: string;
    drive_id: string;
    parent_item_id?: string;
    name: string;
    conflict: 'fail' | 'replace' | 'rename';
    transfer_key: string;
    override_exact_size?: number;
  };
  timeoutMs: number;
  requestFn?: typeof http.request;
}): Promise<TransferReceipt> {
  const reqFnOut = chooseRequestFn(opts.outlookStreamUrl, opts.requestFn);
  const reqFnSp = chooseRequestFn(opts.sharepointStreamUrl, opts.requestFn);
  const outlookBody = Buffer.from(JSON.stringify(opts.outlookPayload), 'utf8');

  const outlookRes = await new Promise<http.IncomingMessage>((resolve, reject) => {
    const outReq = reqFnOut(
      opts.outlookStreamUrl,
      {
        method: 'POST',
        headers: {
          ...opts.outlookHeaders,
          'content-type': 'application/json',
          'content-length': String(outlookBody.byteLength),
        },
        timeout: opts.timeoutMs,
      },
      (res) => resolve(res),
    );
    outReq.on('timeout', () => outReq.destroy(new Error('Outlook stream timeout')));
    outReq.on('error', (e) =>
      reject(
        new TransferStepError(
          502,
          'source_interrupted',
          `Outlook attachment stream failed: ${sanitizeTransferError(e.message)}`,
          undefined,
          true,
        ),
      ),
    );
    outReq.end(outlookBody);
  });

  if ((outlookRes.statusCode ?? 502) !== 200) {
    const errBody = await readBoundedJson(outlookRes).catch((): Record<string, unknown> => ({}));
    const status = outlookRes.statusCode ?? 502;
    throw new TransferStepError(
      status,
      typeof errBody.code === 'string' ? errBody.code : 'outlook_stream_error',
      sanitizeTransferError(
        String(
          errBody.error ?? errBody.message ?? `Outlook attachment read failed (HTTP ${status})`,
        ),
      ),
      undefined,
      status >= 500 || status === 429,
    );
  }

  const exactHeader = outlookRes.headers['x-axle-attachment-exact-size'];
  const metaHeader = outlookRes.headers['x-axle-attachment-meta-size'];
  const parsedExact =
    typeof exactHeader === 'string' && /^\d+$/.test(exactHeader) ? Number(exactHeader) : undefined;
  const parsedMeta =
    typeof metaHeader === 'string' && /^\d+$/.test(metaHeader) ? Number(metaHeader) : undefined;
  const effectiveExactSize = opts.sharepointMeta.override_exact_size ?? parsedExact;
  const contentTypeHeader =
    typeof outlookRes.headers['x-axle-attachment-content-type'] === 'string'
      ? outlookRes.headers['x-axle-attachment-content-type']
      : 'application/octet-stream';

  const uploadMeta = Buffer.from(
    JSON.stringify({
      site_id: opts.sharepointMeta.site_id,
      drive_id: opts.sharepointMeta.drive_id,
      ...(opts.sharepointMeta.parent_item_id
        ? { parent_item_id: opts.sharepointMeta.parent_item_id }
        : {}),
      name: opts.sharepointMeta.name,
      content_type: contentTypeHeader,
      conflict: opts.sharepointMeta.conflict,
      ...(effectiveExactSize !== undefined ? { exact_size: effectiveExactSize } : {}),
      ...(parsedMeta !== undefined ? { meta_size: parsedMeta } : {}),
      transfer_key: opts.sharepointMeta.transfer_key,
    }),
    'utf8',
  ).toString('base64url');

  const spHeaders: Record<string, string> = {
    ...opts.buildSpHeaders(),
    'content-type': 'application/octet-stream',
    'x-axle-upload-meta': uploadMeta,
  };
  if (effectiveExactSize !== undefined) {
    spHeaders['content-length'] = String(effectiveExactSize);
  }

  let spResPromise: Promise<{ status: number; body: Record<string, unknown> }>;
  const spReq = reqFnSp(opts.sharepointStreamUrl, {
    method: 'POST',
    headers: spHeaders,
    timeout: opts.timeoutMs,
  });
  spResPromise = new Promise((resolve, reject) => {
    spReq.on('response', (spRes) => {
      readBoundedJson(spRes)
        .then((body) => resolve({ status: spRes.statusCode ?? 502, body }))
        .catch(reject);
    });
    spReq.on('timeout', () => spReq.destroy(new Error('SharePoint upload timeout')));
    spReq.on('error', (e) =>
      reject(
        new TransferStepError(
          502,
          'sharepoint_stream_error',
          `SharePoint upload stream error: ${sanitizeTransferError(e.message)}`,
          undefined,
          true,
        ),
      ),
    );
  });

  let pipeErr: unknown = null;
  try {
    await pipeline(outlookRes, spReq);
  } catch (e: unknown) {
    pipeErr = e;
    if (!outlookRes.destroyed) outlookRes.destroy();
    if (!spReq.destroyed) spReq.destroy();
  }

  let spOutcome: { status: number; body: Record<string, unknown> } | null = null;
  try {
    spOutcome = await spResPromise;
  } catch (e: unknown) {
    if (!pipeErr) pipeErr = e;
  }

  if (pipeErr && (!spOutcome || spOutcome.status === 200)) {
    const msg = pipeErr instanceof Error ? pipeErr.message : String(pipeErr);
    throw new TransferStepError(
      502,
      'source_interrupted',
      `Attachment transfer stream interrupted: ${sanitizeTransferError(msg)}`,
      undefined,
      true,
    );
  }

  if (!spOutcome) {
    throw new TransferStepError(
      502,
      'missing_response',
      'No response from SharePoint upload',
      undefined,
      true,
    );
  }
  if (spOutcome.status !== 200) {
    const code =
      typeof spOutcome.body.code === 'string' ? spOutcome.body.code : `http_${spOutcome.status}`;
    const actualSize =
      typeof spOutcome.body.actualSize === 'number' ? spOutcome.body.actualSize : undefined;
    const retryable =
      code === 'size_mismatch' ||
      code === 'source_interrupted' ||
      spOutcome.status >= 500 ||
      spOutcome.status === 429;
    throw new TransferStepError(
      spOutcome.status,
      code,
      sanitizeTransferError(
        String(
          spOutcome.body.error ??
            spOutcome.body.message ??
            `SharePoint upload failed (HTTP ${spOutcome.status})`,
        ),
      ),
      actualSize,
      retryable,
    );
  }

  return spOutcome.body as unknown as TransferReceipt;
}

export interface ExecuteTransferOptions {
  tenant: string;
  args: ValidatedTransferArgs;
  outlookUpstream: string;
  sharepointUpstream: string;
  /** Build fresh signed internal headers for a given server and requestId. */
  buildHeaders: (server: 'outlook' | 'sharepoint', subRequestId: string) => Record<string, string>;
  timeoutMs: number;
  requestFn?: typeof http.request;
}

function internalUrl(upstream: string, suffix: string): URL {
  return new URL(`${upstream.replace(/\/+$/, '')}${suffix}`);
}

export async function executeOutlookToSharePointTransfer(
  opts: ExecuteTransferOptions,
): Promise<TransferReceipt> {
  const metaRes = await postInternalJson(
    internalUrl(opts.outlookUpstream, '/internal/attachments/metadata'),
    opts.buildHeaders('outlook', randomUUID()),
    {
      user: opts.args.user,
      message_id: opts.args.message_id,
      attachment_id: opts.args.attachment_id,
    },
    opts.timeoutMs,
    opts.requestFn,
  );
  if (metaRes.status !== 200) {
    throw new TransferStepError(
      metaRes.status,
      typeof metaRes.body.code === 'string' ? metaRes.body.code : 'metadata_failed',
      sanitizeTransferError(
        String(
          metaRes.body.error ??
            metaRes.body.message ??
            `Outlook attachment metadata refused (HTTP ${metaRes.status})`,
        ),
      ),
    );
  }

  const rawAttName = typeof metaRes.body.name === 'string' ? metaRes.body.name : '';
  const targetName = validateSingleSegmentName(opts.args.name ?? (rawAttName || 'attachment.bin'));
  const transferKey = createHash('sha256')
    .update(
      JSON.stringify([
        opts.tenant,
        opts.args.user.toLowerCase(),
        opts.args.message_id,
        opts.args.attachment_id,
        opts.args.site_id,
        opts.args.drive_id,
        opts.args.parent_item_id ?? '',
        targetName,
        opts.args.idempotency_key ?? '',
      ]),
    )
    .digest('hex');

  const preflightUrl = internalUrl(opts.sharepointUpstream, '/internal/uploads/preflight');
  const runPreflight = async (): Promise<TransferReceipt | null> => {
    const pre = await postInternalJson(
      preflightUrl,
      opts.buildHeaders('sharepoint', randomUUID()),
      {
        site_id: opts.args.site_id,
        drive_id: opts.args.drive_id,
        ...(opts.args.parent_item_id ? { parent_item_id: opts.args.parent_item_id } : {}),
        name: targetName,
        conflict: opts.args.conflict,
        transfer_key: transferKey,
      },
      opts.timeoutMs,
      opts.requestFn,
    );
    if (pre.status !== 200) {
      throw new TransferStepError(
        pre.status,
        typeof pre.body.code === 'string' ? pre.body.code : 'preflight_failed',
        sanitizeTransferError(
          String(
            pre.body.error ??
              pre.body.message ??
              `SharePoint destination preflight refused (HTTP ${pre.status})`,
          ),
        ),
      );
    }
    if (pre.body.status === 'already_completed' && isRecord(pre.body.receipt)) {
      return pre.body.receipt as unknown as TransferReceipt;
    }
    return null;
  };

  const already = await runPreflight();
  if (already) return already;

  const outlookStreamUrl = internalUrl(opts.outlookUpstream, '/internal/attachments/stream');
  const sharepointStreamUrl = internalUrl(opts.sharepointUpstream, '/internal/uploads/stream');
  let overrideExactSize: number | undefined;
  let lastError: unknown;

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      const reconciled = await runPreflight();
      if (reconciled) return reconciled;
    }
    try {
      return await streamOnce({
        outlookStreamUrl,
        outlookHeaders: opts.buildHeaders('outlook', randomUUID()),
        outlookPayload: {
          user: opts.args.user,
          message_id: opts.args.message_id,
          attachment_id: opts.args.attachment_id,
        },
        sharepointStreamUrl,
        buildSpHeaders: () => opts.buildHeaders('sharepoint', randomUUID()),
        sharepointMeta: {
          site_id: opts.args.site_id,
          drive_id: opts.args.drive_id,
          parent_item_id: opts.args.parent_item_id,
          name: targetName,
          conflict: opts.args.conflict,
          transfer_key: transferKey,
          ...(overrideExactSize !== undefined ? { override_exact_size: overrideExactSize } : {}),
        },
        timeoutMs: opts.timeoutMs,
        requestFn: opts.requestFn,
      });
    } catch (e: unknown) {
      lastError = e;
      if (!(e instanceof TransferStepError) || !e.retryable || attempt === 2) {
        throw e;
      }
      if (e.code === 'size_mismatch' && e.actualSize !== undefined) {
        overrideExactSize = e.actualSize;
      }
    }
  }
  throw lastError;
}
