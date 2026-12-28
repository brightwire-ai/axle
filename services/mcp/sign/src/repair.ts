/** Tenant-local, opt-in draft source endpoint. No distribution or deletion operations. */

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import express from 'express';
import { PDFDocument } from 'pdf-lib';
import pg from 'pg';
import { TenantHeader } from './tenant-header.js';

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export class IntegrityError extends Error {}
export interface ObjectStore {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
}

/** Keep old objects for rollback; never change recipients, fields, title or status. */
export async function replaceDraft(
  pool: Pick<pg.Pool, 'connect'>,
  store: ObjectStore,
  documentId: number,
  bytes: Buffer,
  expectedHash: string,
  authorize: () => Promise<void>,
  storage: 's3' | 'database' = 's3',
) {
  if (bytes.length > 10_000_000 || !bytes.subarray(0, 5).equals(Buffer.from('%PDF-')))
    throw new IntegrityError('Invalid PDF');
  const sourceSha256 = sha256(bytes);
  if (sourceSha256 !== expectedHash)
    throw new IntegrityError('SOURCE_HASH_MISMATCH: no document changed');
  const pdf = await PDFDocument.load(bytes);
  const pages = pdf.getPageCount();
  // Prove this API token can read this exact document before touching its row.
  await authorize();
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const { rows } = await tx.query(
      `SELECT id, status FROM "Envelope" WHERE "secondaryId" = $1 AND type = 'DOCUMENT' AND "deletedAt" IS NULL FOR UPDATE`,
      [`document_${documentId}`],
    );
    const envelope = rows[0];
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!envelope || envelope.status !== 'DRAFT')
      throw new IntegrityError('Only an existing DRAFT may have its PDF replaced');
    const items = await tx.query(
      `SELECT id, title, "documentDataId" FROM "EnvelopeItem" WHERE "envelopeId" = $1`,
      [envelope.id],
    );
    if (items.rows.length !== 1) throw new IntegrityError('Exactly one PDF is required');
    const item = items.rows[0];
    const fields = await tx.query(
      `SELECT id FROM "Field" WHERE "envelopeId" = $1 AND (page > $2 OR inserted = true)`,
      [envelope.id, pages],
    );
    if (fields.rows.length)
      throw new IntegrityError('Replacement would invalidate existing fields');
    let uploadedSha256: string;
    let newDocumentDataId = item.documentDataId;
    if (storage === 'database') {
      // Documenso's native BYTES_64 mode: no UTF-8 decoding of PDF content.
      const encoded = bytes.toString('base64');
      newDocumentDataId = randomUUID();
      await tx.query(
        `INSERT INTO "DocumentData" (id, type, data, "initialData") VALUES ($1,'BYTES_64',$2,$2)`,
        [newDocumentDataId, encoded],
      );
      const stored = await tx.query(
        `SELECT type, data, "initialData" FROM "DocumentData" WHERE id = $1`,
        [newDocumentDataId],
      );
      const row = stored.rows[0];
      if (
        row?.type !== 'BYTES_64' ||
        typeof row.initialData !== 'string' ||
        row.data !== row.initialData
      )
        throw new IntegrityError(
          'UPLOAD_HASH_MISMATCH: draft unchanged; inspect database before retrying',
        );
      uploadedSha256 = sha256(Buffer.from(row.initialData, 'base64'));
    } else {
      const key = `axle-draft-source/${randomUUID()}.pdf`;
      await store.put(key, bytes);
      uploadedSha256 = sha256(await store.get(key));
      if (sourceSha256 !== uploadedSha256)
        throw new IntegrityError(
          'UPLOAD_HASH_MISMATCH: draft unchanged; inspect storage before retrying',
        );
      await tx.query(
        `UPDATE "DocumentData" SET type = 'S3_PATH', data = $1, "initialData" = $1 WHERE id = $2`,
        [key, item.documentDataId],
      );
    }
    if (sourceSha256 !== uploadedSha256)
      throw new IntegrityError(
        'UPLOAD_HASH_MISMATCH: database transaction rolled back; do not distribute',
      );
    if (storage === 'database')
      await tx.query(
        `UPDATE "EnvelopeItem" SET "documentDataId" = $1 WHERE id = $2 AND "envelopeId" = $3`,
        [newDocumentDataId, item.id, envelope.id],
      );
    await tx.query(`UPDATE "Envelope" SET "updatedAt" = now() WHERE id = $1 AND status = 'DRAFT'`, [
      envelope.id,
    ]);
    await tx.query(
      `INSERT INTO "DocumentAuditLog" (id, "envelopeId", type, data) VALUES ($1,$2,$3,$4::jsonb)`,
      [
        randomUUID(),
        envelope.id,
        'ENVELOPE_ITEM_PDF_REPLACED',
        JSON.stringify({
          envelopeItemId: item.id,
          envelopeItemTitle: item.title,
          previousDocumentDataId: item.documentDataId,
          documentDataId: newDocumentDataId,
          sourceSha256,
          uploadedSha256,
          bytes: bytes.length,
          caller: 'axle-sign',
          storage,
        }),
      ],
    );
    await tx.query('COMMIT');
    return {
      documentId,
      status: 'DRAFT',
      sourceSha256,
      uploadedSha256,
      hashMatch: true,
      bytes: bytes.length,
      pages,
    };
  } catch (e) {
    await tx.query('ROLLBACK');
    throw e;
  } finally {
    tx.release();
  }
}

export function repairApp(
  env: NodeJS.ProcessEnv,
  pool: Pick<pg.Pool, 'connect'>,
  store: ObjectStore,
  request: typeof fetch = fetch,
) {
  const pem = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : env.AXLE_TENANT_PUBLIC_KEY;
  if (!['s3', 'database'].includes(env.SIGN_REPAIR_STORAGE || 's3'))
    throw new Error('Unsupported draft PDF storage mode');
  if (!pem || !env.SIGN_REPAIR_TENANT)
    throw new Error('Draft source endpoint requires a tenant and gateway verification key');
  const identity = new TenantHeader({ publicKeyPem: pem });
  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.post(
    '/draft/:id/pdf',
    express.raw({ type: 'application/pdf', limit: '10mb' }),
    async (req, res) => {
      if (identity.resolve(req.headers)?.slug !== env.SIGN_REPAIR_TENANT) {
        res.sendStatus(401);
        return;
      }
      const id = Number(req.params.id);
      const hash = req.get('x-source-sha256') || '';
      if (
        !Number.isSafeInteger(id) ||
        id <= 0 ||
        !/^[a-f0-9]{64}$/.test(hash) ||
        !Buffer.isBuffer(req.body)
      ) {
        res.sendStatus(400);
        return;
      }
      try {
        const out = await replaceDraft(
          pool,
          store,
          id,
          req.body,
          hash,
          async () => {
            const check = await request(
              `http://127.0.0.1:${env.DOCUMENSO_PORT || '3000'}/api/v2/document/${id}`,
              {
                headers: { Authorization: req.get('authorization') || '' },
                redirect: 'error',
                signal: AbortSignal.timeout(30_000),
              },
            );
            if (!check.ok) throw new IntegrityError('Document access refused');
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            const doc = (await check.json()) as any;
            if (doc.id !== id || doc.status !== 'DRAFT')
              throw new IntegrityError('Document access or draft state refused');
          },
          env.SIGN_REPAIR_STORAGE === 'database' ? 'database' : 's3',
        );
        res.json(out);
      } catch (e) {
        res.status(e instanceof IntegrityError ? 409 : 500).json({
          error:
            e instanceof IntegrityError
              ? e.message
              : 'Draft source replacement failed; inspect document before retrying',
        });
      }
    },
  );
  app.use(
    (_e: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(400).json({ error: 'Invalid draft source request' });
    },
  );
  return app;
}
if (process.argv[1]?.endsWith('/repair.js')) {
  const env = process.env;
  const ssl = env.PGSSLROOTCERT
    ? { rejectUnauthorized: true, ca: readFileSync(env.PGSSLROOTCERT, 'utf8') }
    : { rejectUnauthorized: false };
  const pool = new pg.Pool({
    host: env.PGHOST,
    port: Number(env.PGPORT || 5432),
    database: env.PGDATABASE,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    ssl,
    max: 2,
  });
  const s3 = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION || 'auto',
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! },
  });
  const store: ObjectStore = {
    async put(key, bytes) {
      await s3.send(
        new PutObjectCommand({
          Bucket: env.S3_BUCKET,
          Key: key,
          Body: bytes,
          ContentType: 'application/pdf',
        }),
      );
    },
    async get(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      return Buffer.from(await r.Body!.transformToByteArray());
    },
  };
  repairApp(env, pool, store).listen(Number(env.PORT || 8081));
}
