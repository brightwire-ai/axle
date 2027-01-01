/**
 * Bounded request-body parsing for the inbound webhook. The overall byte cap
 * is enforced from Content-Length and while streaming. Multipart signature
 * fields are verified as soon as they are complete; attachment bytes are
 * written to a per-request temp directory only after that check succeeds, or
 * spilled there under the same cap when a file part arrives first.
 */

import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import busboy from 'busboy';
import type { IncomingFile } from './attachments.js';
import type { FormFields } from './headers.js';
import { type SignatureFailure, type SignatureFields, verifySignature } from './signature.js';

export interface ParseLimits {
  maxBodyBytes: number;
  maxFileBytes: number;
  maxFiles: number;
  maxFields: number;
  maxFieldBytes: number;
  tmpDir?: string;
}

export interface ParseVerify {
  key: string;
  skewSeconds: number;
  nowMs?: () => number;
}

export type ParseSuccess = {
  ok: true;
  fields: FormFields;
  files: IncomingFile[];
  fileBytesStored: number;
};

export type ParseFailure = {
  ok: false;
  status: 400 | 401 | 413 | 415;
  error: string;
  reason?: SignatureFailure;
  fields: FormFields;
  fileBytesStored: number;
};

export type ParseResult = ParseSuccess | ParseFailure;

class BodyTooLarge extends Error {
  readonly code = 'LIMIT_BODY';
  constructor() {
    super('too large');
  }
}

class ByteLimit extends Transform {
  seen = 0;
  constructor(private readonly max: number) {
    super();
  }
  override _transform(
    chunk: Buffer,
    _enc: BufferEncoding,
    cb: (err?: Error | null, data?: Buffer) => void,
  ): void {
    this.seen += chunk.length;
    if (this.seen > this.max) {
      cb(new BodyTooLarge());
      return;
    }
    cb(null, chunk);
  }
}

export function contentLengthExceeds(req: IncomingMessage, maxBodyBytes: number): boolean {
  const raw = req.headers['content-length'];
  if (raw === undefined) return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > maxBodyBytes;
}

function addField(fields: FormFields, name: string, value: string): void {
  const prev = fields[name];
  if (prev === undefined) fields[name] = value;
  else if (Array.isArray(prev)) prev.push(value);
  else fields[name] = [prev as string, value];
}

function drain(req: IncomingMessage): void {
  req.resume();
}

function readUrlencoded(req: IncomingMessage, maxBodyBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let seen = 0;
    const onData = (chunk: Buffer) => {
      seen += chunk.length;
      if (seen > maxBodyBytes) {
        cleanup();
        drain(req);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onErr);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onErr);
  });
}

function fieldsFromUrlencoded(buf: Buffer): FormFields {
  const fields: FormFields = {};
  const params = new URLSearchParams(buf.toString('utf8'));
  for (const [k, v] of params) addField(fields, k, v);
  return fields;
}

interface SpooledFile {
  fieldname: string;
  filename: string;
  contentType: string;
  path: string;
}

export async function parseInboundBody(
  req: IncomingMessage,
  limits: ParseLimits,
  verify: ParseVerify,
): Promise<ParseResult> {
  const empty: FormFields = {};
  if (contentLengthExceeds(req, limits.maxBodyBytes)) {
    drain(req);
    return { ok: false, status: 413, error: 'too large', fields: empty, fileBytesStored: 0 };
  }

  const ct = String(req.headers['content-type'] ?? '').toLowerCase();
  if (ct.startsWith('application/x-www-form-urlencoded')) {
    try {
      const buf = await readUrlencoded(req, limits.maxBodyBytes);
      const fields = fieldsFromUrlencoded(buf);
      const sig = verifySignature(fields as SignatureFields, verify);
      if (!sig.ok)
        return {
          ok: false,
          status: 401,
          error: 'signature',
          reason: sig.reason,
          fields,
          fileBytesStored: 0,
        };
      return { ok: true, fields, files: [], fileBytesStored: 0 };
    } catch (err) {
      if (err instanceof BodyTooLarge)
        return { ok: false, status: 413, error: 'too large', fields: empty, fileBytesStored: 0 };
      return { ok: false, status: 400, error: 'bad form', fields: empty, fileBytesStored: 0 };
    }
  }

  if (!ct.startsWith('multipart/form-data')) {
    drain(req);
    return {
      ok: false,
      status: 415,
      error: 'unsupported media type',
      fields: empty,
      fileBytesStored: 0,
    };
  }

  return parseMultipart(req, limits, verify);
}

function parseMultipart(
  req: IncomingMessage,
  limits: ParseLimits,
  verify: ParseVerify,
): Promise<ParseResult> {
  return new Promise((resolve) => {
    const fields: FormFields = {};
    const spooled: SpooledFile[] = [];
    let fileBytesStored = 0;
    let workDir: string | null = null;
    let settled = false;
    let signature: { ok: true } | { ok: false; reason: SignatureFailure } | null = null;
    let limitHit: 413 | null = null;
    let parseError: string | null = null;
    let pendingFiles = 0;
    let parserClosed = false;
    let fileSeq = 0;

    const cleanupDir = () => {
      if (workDir) {
        rmSync(workDir, { recursive: true, force: true });
        workDir = null;
      }
    };

    const finish = (result: ParseResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const fail = (
      status: ParseFailure['status'],
      error: string,
      reason?: SignatureFailure,
    ): void => {
      cleanupDir();
      finish({ ok: false, status, error, reason, fields, fileBytesStored });
    };

    const maybeFinish = () => {
      if (settled || !parserClosed || pendingFiles > 0) return;
      if (limitHit) {
        fail(413, 'too large');
        return;
      }
      if (parseError) {
        fail(400, parseError);
        return;
      }
      if (!signature) {
        signature = verifySignature(fields as SignatureFields, verify);
      }
      if (!signature.ok) {
        fileBytesStored = 0;
        fail(401, 'signature', signature.reason);
        return;
      }
      try {
        const files: IncomingFile[] = spooled
          .filter((f) => /^attachment-\d+$/.test(f.fieldname))
          .map((f) => ({
            filename: f.filename || f.fieldname,
            contentType: f.contentType,
            buffer: readFileSync(f.path),
          }));
        cleanupDir();
        finish({ ok: true, fields, files, fileBytesStored });
      } catch {
        fail(400, 'bad multipart');
      }
    };

    const tryVerify = () => {
      if (signature) return;
      if (
        fields.timestamp === undefined ||
        fields.token === undefined ||
        fields.signature === undefined
      )
        return;
      signature = verifySignature(fields as SignatureFields, verify);
      if (!signature.ok) {
        cleanupDir();
        spooled.length = 0;
        fileBytesStored = 0;
      }
    };

    let bb: ReturnType<typeof busboy>;
    try {
      bb = busboy({
        headers: req.headers,
        limits: {
          files: limits.maxFiles,
          fileSize: limits.maxFileBytes,
          fields: limits.maxFields,
          fieldSize: limits.maxFieldBytes,
          parts: limits.maxFiles + limits.maxFields,
        },
      });
    } catch {
      drain(req);
      finish({
        ok: false,
        status: 400,
        error: 'bad multipart',
        fields,
        fileBytesStored: 0,
      });
      return;
    }

    bb.on('field', (name, value, info) => {
      if (info.valueTruncated || info.nameTruncated) {
        limitHit = 413;
        return;
      }
      addField(fields, name, value);
      tryVerify();
    });

    bb.on('file', (fieldname, stream, info) => {
      pendingFiles++;
      const file = stream as typeof stream & { truncated?: boolean };
      const rejectFile = () => {
        file.resume();
        file.on('end', () => {
          pendingFiles--;
          maybeFinish();
        });
      };

      if (signature && !signature.ok) {
        rejectFile();
        return;
      }
      if (!/^attachment-\d+$/.test(fieldname)) {
        rejectFile();
        return;
      }

      if (!workDir) workDir = mkdtempSync(join(limits.tmpDir ?? tmpdir(), 'mail-inbound-'));
      const path = join(workDir, `part-${fileSeq++}`);
      const out = createWriteStream(path);
      file.on('data', (chunk: Buffer) => {
        fileBytesStored += chunk.length;
      });
      file.pipe(out);
      file.on('limit', () => {
        limitHit = 413;
      });
      out.on('error', () => {
        parseError = 'bad multipart';
      });
      out.on('close', () => {
        pendingFiles--;
        if (file.truncated) limitHit = 413;
        if (signature && !signature.ok) {
          maybeFinish();
          return;
        }
        spooled.push({
          fieldname,
          filename: info.filename || fieldname,
          contentType: info.mimeType || 'application/octet-stream',
          path,
        });
        maybeFinish();
      });
    });

    bb.on('filesLimit', () => {
      limitHit = 413;
    });
    bb.on('fieldsLimit', () => {
      limitHit = 413;
    });
    bb.on('partsLimit', () => {
      limitHit = 413;
    });
    bb.on('error', () => {
      parseError = 'bad multipart';
    });
    bb.on('close', () => {
      parserClosed = true;
      tryVerify();
      maybeFinish();
    });

    const limiter = new ByteLimit(limits.maxBodyBytes);
    limiter.on('error', () => {
      limitHit = 413;
      drain(req);
      bb.destroy();
      parserClosed = true;
      pendingFiles = 0;
      maybeFinish();
    });
    req.pipe(limiter).pipe(bb);
  });
}
