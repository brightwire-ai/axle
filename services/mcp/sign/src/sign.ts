import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { TenantCreds } from './tenants.js';

const id = z.number().int().positive();
const confirmed = z
  .literal(true)
  .describe(
    'The human explicitly confirmed this one document and exact recipients in this conversation',
  );
const recipient = z
  .object({
    email: z.string().email().max(254),
    name: z.string().min(1).max(255),
    role: z.enum(['SIGNER', 'APPROVER', 'VIEWER', 'CC', 'ASSISTANT']),
  })
  .strict();
const pct = z.number().min(0).max(100);
const fieldTypes = ['SIGNATURE', 'NAME', 'TEXT', 'DATE'] as const;
// Documenso v2.16 ZFieldAndMetaSchema: field.type is the Prisma enum and fieldMeta.type is its lowercase literal. No prefilled values.
const fieldMetaType = {
  SIGNATURE: 'signature',
  NAME: 'name',
  TEXT: 'text',
  DATE: 'date',
} as const satisfies Record<(typeof fieldTypes)[number], string>;
const field = z
  .object({
    recipientId: id,
    type: z.enum(fieldTypes).default('SIGNATURE'),
    pageNumber: id,
    pageX: pct,
    pageY: pct,
    width: z.number().positive().max(100),
    height: z.number().positive().max(100),
  })
  .strict()
  .refine(
    (f) => f.pageX + f.width <= 100 && f.pageY + f.height <= 100,
    'Field must fit on the page',
  );
export class TransferError extends Error {}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const source = {
  pdfBase64: z.string().min(1).max(14_000_000).optional(),
  driveFileId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{6,200}$/)
    .optional(),
  sourceSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
};
export const schemas = {
  sign_list_documents: z.object({ page: id.default(1), perPage: id.max(100).default(20) }).strict(),
  sign_get_document: z.object({ documentId: id }).strict(),
  sign_get_status: z.object({ documentId: id }).strict(),
  sign_create_document: z
    .object({
      title: z.string().trim().min(1).max(255),
      ...source,
      confirmed,
      recipients: z.array(recipient).min(1).max(50),
    })
    .strict(),
  sign_replace_pdf: z.object({ documentId: id, ...source, confirmed }).strict(),
  sign_add_recipient: z.object({ documentId: id, recipient, confirmed }).strict(),
  sign_add_field: z.object({ documentId: id, field, confirmed }).strict(),
  sign_distribute: z
    .object({
      documentId: id,
      distributionMethod: z.enum(['NONE', 'EMAIL']).default('NONE'),
      confirmed,
      emailRequested: z.boolean().default(false),
    })
    .strict(),
};
export type ToolName = keyof typeof schemas;

// Positive projections only: never relay arbitrary API response objects, metadata or errors.
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function pick(raw: any, keys: string[]) {
  return Object.fromEntries(
    keys
      .filter((k) => ['string', 'number', 'boolean'].includes(typeof raw?.[k]) || raw?.[k] === null)
      .map((k) => [k, raw[k]]),
  );
}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
const recipientView = (r: any) =>
  pick(r, ['id', 'name', 'email', 'role', 'signingStatus', 'signedAt']);
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
const fieldView = (f: any) => ({
  ...pick(f, ['id', 'recipientId', 'type', 'width', 'height']),
  ...pick(
    {
      pageNumber: f.page ?? f.pageNumber,
      pageX: f.positionX ?? f.pageX,
      pageY: f.positionY ?? f.pageY,
    },
    ['pageNumber', 'pageX', 'pageY'],
  ),
});
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function documentView(d: any) {
  return {
    ...pick(d, ['id', 'title', 'status', 'completedAt']),
    ...(Array.isArray(d?.recipients) ? { recipients: d.recipients.map(recipientView) } : {}),
    ...(Array.isArray(d?.fields) ? { fields: d.fields.map(fieldView) } : {}),
  };
}
export class SignClient {
  private origin: string;
  constructor(
    private creds: TenantCreds,
    template = 'http://documenso.spoke-{slug}.svc.cluster.local:3000',
    private request: typeof fetch = fetch,
    private transfer?: {
      driveUrl: string;
      repairTemplate: string;
      headers: Record<string, string>;
    },
  ) {
    this.origin = template.replaceAll('{slug}', creds.slug).replace(/\/$/, '');
    const u = new URL(this.origin);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw new Error('Invalid Sign origin configuration');
  }
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private async api(path: string, body?: object | FormData): Promise<any> {
    const multipart = body instanceof FormData;
    const res = await this.request(`${this.origin}/api/v2${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: this.creds.token,
        ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? (multipart ? body : JSON.stringify(body)) : undefined,
    });
    if (!res.ok)
      throw new Error(
        `Sign upstream HTTP ${res.status}; inspect the existing document before retrying a write`,
      );
    return res.json();
  }
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private async source(a: any): Promise<{ pdf: Buffer; sourceSha256: string }> {
    if (Boolean(a.pdfBase64) === Boolean(a.driveFileId))
      throw new TransferError('Provide exactly one PDF source: driveFileId or pdfBase64');
    let pdf: Buffer;
    let expected = a.sourceSha256;
    if (a.driveFileId) {
      if (!this.transfer) throw new TransferError('Drive transfer is not configured');
      const res = await this.request(
        `${this.transfer.driveUrl}/internal/pdf/${encodeURIComponent(a.driveFileId)}`,
        { headers: this.transfer.headers, redirect: 'error', signal: AbortSignal.timeout(30_000) },
      );
      if (!res.ok) throw new TransferError('Drive PDF unavailable; no Sign write performed');
      const driveHash = res.headers.get('x-source-sha256');
      if (!driveHash || !/^[a-f0-9]{64}$/.test(driveHash))
        throw new TransferError('Drive did not supply a source hash; no Sign write performed');
      if (expected && expected !== driveHash)
        throw new TransferError(
          'SOURCE_HASH_MISMATCH: Drive source changed; no Sign write performed',
        );
      expected = driveHash;
      pdf = Buffer.from(await res.arrayBuffer());
    } else {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(a.pdfBase64))
        throw new TransferError('Invalid PDF base64');
      if (!expected)
        throw new TransferError('Inline PDF requires sourceSha256 from the original bytes');
      pdf = Buffer.from(a.pdfBase64, 'base64');
    }
    if (pdf.length > 10_000_000 || !pdf.subarray(0, 5).equals(Buffer.from('%PDF-')))
      throw new TransferError('One PDF of at most 10 MB is required');
    const sourceSha256 = hash(pdf);
    if (sourceSha256 !== expected)
      throw new TransferError('SOURCE_HASH_MISMATCH: no Sign write performed');
    return { pdf, sourceSha256 };
  }
  private async replace(documentId: number, pdf: Buffer, sourceSha256: string) {
    if (!this.transfer) throw new TransferError('Draft source endpoint is not configured');
    const url = this.transfer.repairTemplate.replaceAll('{slug}', this.creds.slug);
    const res = await this.request(`${url}/draft/${documentId}/pdf`, {
      method: 'POST',
      headers: {
        ...this.transfer.headers,
        Authorization: this.creds.token,
        'Content-Type': 'application/pdf',
        'X-Source-Sha256': sourceSha256,
      },
      body: new Uint8Array(pdf),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok)
      throw new TransferError(
        `Draft PDF replacement failed for document ${documentId} (HTTP ${res.status}); inspect this draft before retrying; do not distribute`,
      );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const r: any = await res.json();
    if (
      r.documentId !== documentId ||
      r.status !== 'DRAFT' ||
      r.sourceSha256 !== sourceSha256 ||
      r.uploadedSha256 !== sourceSha256 ||
      r.hashMatch !== true ||
      r.bytes !== pdf.length
    )
      throw new TransferError(`UPLOAD_HASH_MISMATCH for draft ${documentId}; do not distribute`);
    return {
      ...pick(r, [
        'documentId',
        'status',
        'sourceSha256',
        'uploadedSha256',
        'hashMatch',
        'bytes',
        'pages',
      ]),
    };
  }
  async call(name: ToolName, input: unknown): Promise<unknown> {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const a: any = schemas[name].parse(input);
    let result: unknown;
    if (name === 'sign_list_documents') {
      const r = await this.api(`/document?page=${a.page}&perPage=${a.perPage}`);
      result = {
        ...pick(r, ['page', 'perPage', 'totalPages', 'count']),
        data: (r.data ?? []).map(documentView),
      };
    } else if (name === 'sign_get_document' || name === 'sign_get_status') {
      const d = await this.api(`/document/${a.documentId}`);
      result = name === 'sign_get_status' ? pick(d, ['id', 'status']) : documentView(d);
    } else if (name === 'sign_create_document') {
      if (!this.transfer)
        throw new TransferError('Draft source verification must be configured before create');
      const { pdf, sourceSha256 } = await this.source(a);
      const form = new FormData();
      form.append(
        'payload',
        JSON.stringify({
          title: a.title,
          recipients: a.recipients,
          meta: { distributionMethod: 'NONE' },
        }),
      );
      form.append(
        'file',
        new Blob([new Uint8Array(pdf)], { type: 'application/pdf' }),
        'document.pdf',
      );
      const created = await this.api('/document/create', form);
      if (!Number.isSafeInteger(created.id) || created.id <= 0)
        throw new TransferError(
          'Create returned no document id; inspect existing drafts before retrying',
        );
      // Documenso normalizes uploads. Persist the exact confirmed source through the
      // tenant-local draft endpoint and independently GET the stored object before commit.
      result = { id: created.id, ...(await this.replace(created.id, pdf, sourceSha256)) };
    } else if (name === 'sign_replace_pdf') {
      const { pdf, sourceSha256 } = await this.source(a);
      const d = await this.api(`/document/${a.documentId}`);
      if (d.status !== 'DRAFT') throw new TransferError('Only a DRAFT may have its PDF replaced');
      result = await this.replace(a.documentId, pdf, sourceSha256);
    } else if (name === 'sign_add_recipient') {
      result = recipientView(
        await this.api('/document/recipient/create', {
          documentId: a.documentId,
          recipient: a.recipient,
        }),
      );
    } else if (name === 'sign_add_field') {
      const metaType = fieldMetaType[a.field.type as keyof typeof fieldMetaType];
      result = fieldView(
        await this.api('/document/field/create', {
          documentId: a.documentId,
          field: { ...a.field, fieldMeta: { type: metaType } },
        }),
      );
    } else {
      if (a.distributionMethod === 'EMAIL' && !a.emailRequested)
        throw new Error('EMAIL requires an explicit human request for email');
      const d = await this.api(`/document/${a.documentId}`);
      if (d.status !== 'DRAFT')
        throw new Error('Only a DRAFT may be distributed; inspect status before retrying');
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const signers = (d.recipients ?? []).filter((r: any) => r.role === 'SIGNER');
      if (
        !signers.length ||
        signers.some(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (r: any) =>
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            !(d.fields ?? []).some((f: any) => f.recipientId === r.id && f.type === 'SIGNATURE'),
        )
      )
        throw new Error('Every SIGNER needs a SIGNATURE field before distribution');
      result = pick(
        await this.api('/document/distribute', {
          documentId: a.documentId,
          meta: { distributionMethod: a.distributionMethod },
        }),
        ['id', 'status'],
      );
    }
    // Also suppress URLs and the API token if an upstream free-text title/name happens to contain them.
    return JSON.parse(
      JSON.stringify(result, (_k, v) =>
        typeof v === 'string'
          ? v
              .split(this.creds.token)
              .join('[REDACTED]')
              .replace(/https?:\/\/[^\s<>"']+/gi, '[URL REDACTED]')
          : v,
      ),
    );
  }
}
