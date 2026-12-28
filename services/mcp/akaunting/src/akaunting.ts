/**
 * Thin Akaunting REST client, bound to a single tenant's creds.
 *
 * Akaunting (3.x, Laravel 10) exposes a REST API at `<apiUrl>/api/<resource>`
 * guarded by the `api` middleware group (`auth.basic.once` + `permission:read-api`
 * + `company.identify`). Auth is HTTP Basic with an Akaunting USER's
 * email:password (a user holding the `read-api` permission + relevant read perms).
 *
 * Three Akaunting-specific gotchas baked in here:
 *   1. TrustHosts: Akaunting rejects any request whose Host header doesn't match
 *      its APP_URL domain (renders 500 "Untrusted Host"). We pin `Host: <host>`.
 *   2. Company scoping: `company.identify` resolves the company from the
 *      `X-Company` header (or `?company_id=`). We always send `X-Company`.
 *   3. Type-scoped permission: for `documents` and `contacts`, Akaunting derives
 *      the required permission from the `type` in `?search=type:<type>`. Without
 *      a type the permission resolves empty -> 403. Always pass a type for those.
 *
 * Every call is bound to ONE tenant's creds (passed in by the resolver) — there
 * is no ambient/default endpoint.
 */

import http from 'node:http';
import https from 'node:https';
import type { TenantCreds } from './tenants.js';

const TIMEOUT_MS = 15000;

function basicAuth(creds: TenantCreds): string {
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  return 'Basic ' + Buffer.from(`${creds.email}:${creds.pass}`).toString('base64');
}

/**
 * Low-level request using node:http(s) so we have FULL control over the Host
 * header. Akaunting's TrustHosts middleware rejects any request whose Host
 * doesn't match its APP_URL domain (500 "Untrusted Host"). We connect to the
 * in-cluster service host:port (from the URL) but present `Host: <creds.host>`
 * (the public books domain). undici/global fetch silently drops a manual Host
 * header, which is why we drop to the core http client here.
 */
function rawRequest(
  creds: TenantCreds,
  method: string,
  url: URL,
  bodyStr: string | undefined,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;
  const headers: Record<string, string> = {
    Authorization: basicAuth(creds),
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Company': creds.company,
    // Akaunting's firewall `agent` middleware blocks requests with an empty or
    // "malicious" User-Agent (and auto-blocks the IP after 5 such hits in a
    // minute for 30 min). node:http sends NO User-Agent by default -> empty ->
    // blocked. A plain non-browser token UA passes all the agent checks.
    'User-Agent': 'axle-mcp-akaunting/0.4',
  };
  // TrustHosts: present the public books domain as Host.
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  if (creds.host) headers['Host'] = creds.host;
  if (bodyStr != null) headers['Content-Length'] = String(Buffer.byteLength(bodyStr));
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method,
        headers,
        timeout: TIMEOUT_MS,
        // For TLS to an in-cluster IP while spoofing Host, match SNI to creds.host.
        ...(isHttps && creds.host ? { servername: creds.host } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Akaunting request timeout (${creds.slug})`)));
    if (bodyStr != null) req.write(bodyStr);
    req.end();
  });
}

async function akFetch(
  creds: TenantCreds,
  path: string,
  init: { method?: string; body?: string; searchParams?: Record<string, string> } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const url = new URL(`${creds.apiUrl}/api${path}`);
  for (const [k, v] of Object.entries(init.searchParams ?? {})) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }
  const method = init.method ?? 'GET';
  let attempt = 0;
  const maxAttempts = 3;
  while (true) {
    attempt++;
    const res = await rawRequest(creds, method, url, init.body);
    if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
      const ra = parseInt(String(res.headers['retry-after'] ?? '0'), 10);
      const waitMs = ra > 0 ? ra * 1000 : Math.min(4000, 400 * 2 ** (attempt - 1));
      console.warn(
        `[${creds.slug}] Akaunting ${res.status}, backoff ${waitMs}ms (attempt ${attempt})`,
      );
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Akaunting HTTP ${res.status} (${creds.slug}): ${res.body.slice(0, 300)}`);
    }
    return res.body ? JSON.parse(res.body) : {};
  }
}

/** Unwrap an Akaunting collection response { data: [...] } to the array. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function rows(data: any): any[] {
  const d = data?.data ?? data;
  return Array.isArray(d) ? d : [];
}

/**
 * List documents of a given type (invoice|bill|estimate|...). Type is REQUIRED:
 * Akaunting keys the permission off `?search=type:<type>`.
 */
export async function listDocuments(
  creds: TenantCreds,
  type: string,
  opts: { limit?: number; search?: string } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const searchParts = [`type:${type}`];
  if (opts.search) searchParts.push(opts.search);
  const sp: Record<string, string> = {
    search: searchParts.join(' '),
    limit: String(opts.limit ?? 10),
  };
  return rows(await akFetch(creds, '/documents', { method: 'GET', searchParams: sp }));
}

/** List contacts of a given type (customer|vendor). Type is REQUIRED (see above). */
export async function listContacts(
  creds: TenantCreds,
  type: string,
  opts: { limit?: number; search?: string } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const searchParts = [`type:${type}`];
  if (opts.search) searchParts.push(opts.search);
  const sp: Record<string, string> = {
    search: searchParts.join(' '),
    limit: String(opts.limit ?? 10),
  };
  return rows(await akFetch(creds, '/contacts', { method: 'GET', searchParams: sp }));
}

/** List banking transactions (income/expense). No type required. */
export async function listTransactions(
  creds: TenantCreds,
  opts: { limit?: number; search?: string; page?: number } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<{ rows: any[]; page: number | null; lastPage: number | null; total: number | null }> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 10) };
  if (opts.search) sp.search = opts.search;
  if (opts.page && opts.page > 1) sp.page = String(opts.page);
  const data = await akFetch(creds, '/transactions', { method: 'GET', searchParams: sp });
  // Laravel's paginated resource: meta.{current_page,last_page,total}. Absent meta = one page.
  const meta = data?.meta ?? {};
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const num = (v: any) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));
  return {
    rows: rows(data),
    page: num(meta.current_page),
    lastPage: num(meta.last_page),
    total: num(meta.total),
  };
}

/** List bank/cash accounts with balances. */
export async function listAccounts(
  creds: TenantCreds,
  opts: { limit?: number } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  return rows(await akFetch(creds, '/accounts', { method: 'GET', searchParams: sp }));
}

/** Fetch a single document (invoice/bill) by id, with line items + totals. */
export async function getDocument(
  creds: TenantCreds,
  id: number,
  type: string = 'invoice',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  // Like the other document/contact endpoints, Akaunting derives the required
  // permission from `?search=type:<type>`; GET /documents/{id} without it -> 403
  // even for read. Defaults to invoice; pass "bill" for purchase bills.
  const data = await akFetch(creds, `/documents/${id}`, {
    method: 'GET',
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

/**
 * Fetch a full contact by id (also used to populate contact_name on invoice
 * create). Like the list endpoints, Akaunting derives the required permission
 * from `?search=type:<type>`; without it GET /contacts/{id} -> 403. Defaults to
 * customer for invoices; pass vendor for bill contacts and recovery reads.
 */
export async function getContact(
  creds: TenantCreds,
  id: number,
  type: string = 'customer',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/contacts/${id}`, {
    method: 'GET',
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

/** Fetch every field of a single account for recovery. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getAccount(creds: TenantCreds, id: number): Promise<any> {
  const data = await akFetch(creds, `/accounts/${id}`, { method: 'GET' });
  return data?.data ?? data;
}

/** Fetch every field of a single category for recovery. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getCategory(creds: TenantCreds, id: number): Promise<any> {
  const data = await akFetch(creds, `/categories/${id}`, { method: 'GET' });
  return data?.data ?? data;
}

/** Fetch every field of a single transaction for recovery. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getTransaction(creds: TenantCreds, id: number): Promise<any> {
  const data = await akFetch(creds, `/transactions/${id}`, { method: 'GET' });
  return data?.data ?? data;
}

/**
 * Resolve a valid income category id for invoice creation. Akaunting requires
 * category_id on document create and rejects ids of the wrong type. Falls back
 * to 1 only if the API returns nothing.
 */
export async function firstIncomeCategoryId(creds: TenantCreds): Promise<number> {
  try {
    const data = await akFetch(creds, '/categories', {
      method: 'GET',
      searchParams: { search: 'type:income', limit: '1' },
    });
    const rows = data?.data ?? data;
    const id = Array.isArray(rows) && rows[0]?.id ? Number(rows[0].id) : 1;
    return id;
  } catch {
    return 1;
  }
}

/** Create a document (e.g. invoice). Write action; gated at the tool layer. */
export async function createDocument(
  creds: TenantCreds,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  // Akaunting derives the required permission (e.g. create-sales-invoices) from
  // the document type in the `?search=type:<type>` query param on the documents
  // controller, NOT from the request body. Without it the permission resolves
  // empty -> 403 "necessary access rights" even when the role holds the perm.
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const type = String((payload as any)?.type ?? 'invoice');
  const data = await akFetch(creds, '/documents', {
    method: 'POST',
    body: JSON.stringify(payload),
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

/**
 * Create a contact (customer or vendor). Write action; gated at the tool layer.
 * Akaunting requires `?search=type:<type>` on the contacts controller for
 * permission resolution, same as documents.
 */
export async function createContact(
  creds: TenantCreds,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const type = String((payload as any)?.type ?? 'customer');
  const data = await akFetch(creds, '/contacts', {
    method: 'POST',
    body: JSON.stringify(payload),
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

/**
 * Map line items to the flat shape document POST/PUT bodies need (name,
 * description — empty string when omitted, quantity, price, total).
 * `total` is always quantity × price rounded to cents. Akaunting's
 * CreateDocumentItem overwrites a client total from price × quantity, and
 * that recomputed line is what the pipeline adds onto `amount`.
 */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function documentLineItems(type: string, items: any[]): any[] {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return (items ?? []).map((it: any) => {
    const quantity = Number(it.quantity ?? 1);
    const price = Number(it.price ?? 0);
    return {
      type,
      name: it.name ?? '',
      description: it.description ?? '',
      quantity,
      price,
      total: Math.round(quantity * price * 100) / 100,
    };
  });
}

/**
 * Build the full-document PUT body Akaunting re-validates end to end.
 *
 * `UpdateDocument` (`app/Jobs/Document/UpdateDocument.php` lines 21-23, 48, 67)
 * runs the same `CreateDocumentItemsAndTotals` addition as create. `amount` is
 * always 0 — not the stored amount and not a freshly summed one. Sending the
 * stored amount when it is already 2× the line stores 3× (2× + line). Sending
 * a freshly summed amount stores 2×. Sending 0 stores the line sum, which is
 * also how a later human-approved re-save corrects an existing doubled row.
 * `changes.amount` is ignored. Status, lines, contact, and category are
 * preserved from the stored document unless overridden via `changes`.
 */
export function buildDocumentPutBody(
  type: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  doc: any,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  items: any[],
  status: string,
  changes: Record<string, unknown> = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type,
    document_number: (changes.document_number as string) ?? doc.document_number,
    status,
    issued_at: (changes.issued_at as string) ?? doc.issued_at,
    due_at: (changes.due_at as string) ?? doc.due_at,
    amount: 0,
    currency_code: (changes.currency_code as string) ?? doc.currency_code,
    currency_rate: 1,
    contact_id: changes.contact_id ?? doc.contact_id,
    contact_name: (changes.contact_name as string) ?? doc.contact_name ?? '',
    category_id: changes.category_id ?? doc.category_id,
    items,
    notes: (changes.notes as string) ?? doc.notes,
    // PDF branding: preserve existing document color/template unless overridden.
    color: (changes.color as string) ?? doc.color ?? undefined,
    template: (changes.template as string) ?? doc.template ?? undefined,
  };
  if (body.color == null || body.color === '') delete body.color;
  if (body.template == null || body.template === '') delete body.template;
  // Never send contact_email (triggers portal user 500).
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  delete (body as any).contact_email;
  return body;
}

/**
 * Mark an invoice document as sent. Akaunting's PUT /documents/{id} re-validates
 * the ENTIRE document — a partial body `{status:"sent"}` 422s with "document_number
 * required" plus ~8 more fields. So we fetch the full document first, reconstruct
 * a valid PUT body from it, then flip status to "sent".
 *
 * Do NOT include contact_email in the body (Akaunting tries to provision a portal
 * user for any populated contact_email → 500 "Not able to create a new user").
 * contact_id + contact_name only.
 */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function markDocumentSent(creds: TenantCreds, id: number): Promise<any> {
  const doc = await getDocument(creds, id);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!doc || !doc.id) throw new Error(`Document ${id} not found`);
  if (doc.type !== 'invoice')
    throw new Error(`Document ${id} is not an invoice (type: ${doc.type ?? '?'})`);

  // Map items from Akaunting's `{data:[...]}` wrapper to the flat array
  // that PUT /documents/{id} expects.
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const rawItems: any[] = Array.isArray(doc.items?.data)
    ? doc.items.data
    : Array.isArray(doc.items)
      ? doc.items
      : [];
  const items = documentLineItems('invoice', rawItems);
  const body = buildDocumentPutBody('invoice', doc, items, 'sent');

  const data = await akFetch(creds, `/documents/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
    searchParams: { search: 'type:invoice' },
  });
  return data?.data ?? data;
}

// ── Categories (new 0.2.0) ──────────────────────────────────────────────────

export async function listCategories(
  creds: TenantCreds,
  opts: { type?: string; limit?: number } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  if (opts.type) sp.search = `type:${opts.type}`;
  return rows(await akFetch(creds, '/categories', { method: 'GET', searchParams: sp }));
}

/** Resolve a valid expense category id for bill creation. Mirrors firstIncomeCategoryId. */
export async function firstExpenseCategoryId(creds: TenantCreds): Promise<number> {
  try {
    const data = await akFetch(creds, '/categories', {
      method: 'GET',
      searchParams: { search: 'type:expense', limit: '1' },
    });
    const rows = data?.data ?? data;
    const id = Array.isArray(rows) && rows[0]?.id ? Number(rows[0].id) : 1;
    return id;
  } catch {
    return 1;
  }
}

// ── Reports (new 0.2.0) ─────────────────────────────────────────────────────

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function listReports(creds: TenantCreds): Promise<any[]> {
  return rows(await akFetch(creds, '/reports', { method: 'GET' }));
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getReport(creds: TenantCreds, id: number): Promise<any> {
  const data = await akFetch(creds, `/reports/${id}`, { method: 'GET' });
  return data?.data ?? data;
}

// ── Accounts (new 0.2.0) ────────────────────────────────────────────────────

export async function createAccount(
  creds: TenantCreds,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, '/accounts', {
    method: 'POST',
    body: JSON.stringify({ ...payload, enabled: 1 }),
  });
  return data?.data ?? data;
}

// ── Bills (new 0.2.0) ───────────────────────────────────────────────────────

/** Create a bill document (vendor purchase bill). Mirrors createDocument with type=bill. */
export async function createBill(
  creds: TenantCreds,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, '/documents', {
    method: 'POST',
    body: JSON.stringify(payload),
    searchParams: { search: 'type:bill' },
  });
  return data?.data ?? data;
}

// ── Transactions (new 0.2.0, gated under ALLOW_LEDGER_WRITES) ───────────────

export async function createTransaction(
  creds: TenantCreds,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, '/transactions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data?.data ?? data;
}

// ── Document payments (new 0.2.0, gated under ALLOW_LEDGER_WRITES) ───────────

/**
 * Record a payment against a document (invoice or bill).
 * Akaunting endpoint: POST /documents/{id}/transactions
 */
export async function recordDocumentTransaction(
  creds: TenantCreds,
  docId: number,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/documents/${docId}/transactions`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data?.data ?? data;
}

/** Liveness check against the tenant's Akaunting (cheap, unauthenticated-ish ping). */
export async function pingTenant(creds: TenantCreds): Promise<boolean> {
  try {
    await akFetch(creds, '/ping', { method: 'GET' });
    return true;
  } catch {
    return false;
  }
}

// ── Full CRUD updates/deletes (0.3.0) ─────────────────────────────────────

/**
 * Update a document (invoice or bill). Re-uses the full-document reconstruction
 * pattern from markDocumentSent because Akaunting PUT /documents/{id} re-validates
 * the ENTIRE document body; partial updates 422. Never include contact_email.
 */
export async function updateDocument(
  creds: TenantCreds,
  id: number,
  changes: Record<string, unknown>,
  type: string = 'invoice',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const doc = await getDocument(creds, id, type);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!doc || !doc.id) throw new Error(`Document ${id} not found`);
  if (doc.type !== type)
    throw new Error(`Document ${id} is not a ${type} (type: ${doc.type ?? '?'})`);

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const rawItems: any[] = Array.isArray(doc.items?.data)
    ? doc.items.data
    : Array.isArray(doc.items)
      ? doc.items
      : [];
  const storedItems = documentLineItems(type, rawItems);
  // Rebuild full body from original + overrides. Merge provided changes.
  // Caller-supplied items carry no `total`; theirs is computed as qty × price.
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const finalItems = changes.items ? documentLineItems(type, changes.items as any[]) : storedItems;
  const body = buildDocumentPutBody(
    type,
    doc,
    finalItems,
    (changes.status as string) ?? doc.status,
    changes,
  );

  const data = await akFetch(creds, `/documents/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

export async function deleteDocument(
  creds: TenantCreds,
  id: number,
  type: string = 'invoice',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/documents/${id}`, {
    method: 'DELETE',
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

// Contacts update/delete (type-scoped)

export async function updateContact(
  creds: TenantCreds,
  id: number,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const type = String((payload as any)?.type ?? 'customer');
  const data = await akFetch(creds, `/contacts/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

export async function deleteContact(
  creds: TenantCreds,
  id: number,
  type: string = 'customer',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/contacts/${id}`, {
    method: 'DELETE',
    searchParams: { search: `type:${type}` },
  });
  return data?.data ?? data;
}

// Accounts update/delete

export async function updateAccount(
  creds: TenantCreds,
  id: number,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/accounts/${id}`, {
    method: 'PUT',
    body: JSON.stringify({ ...payload, enabled: 1 }),
  });
  return data?.data ?? data;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteAccount(creds: TenantCreds, id: number): Promise<any> {
  return akFetch(creds, `/accounts/${id}`, { method: 'DELETE' });
}

// Categories (full CRUD)

export async function createCategory(
  creds: TenantCreds,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, '/categories', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return data?.data ?? data;
}

export async function updateCategory(
  creds: TenantCreds,
  id: number,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/categories/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return data?.data ?? data;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteCategory(creds: TenantCreds, id: number): Promise<any> {
  return akFetch(creds, `/categories/${id}`, { method: 'DELETE' });
}

// Transactions (ledger)

export async function updateTransaction(
  creds: TenantCreds,
  id: number,
  payload: Record<string, unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await akFetch(creds, `/transactions/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return data?.data ?? data;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deleteTransaction(creds: TenantCreds, id: number): Promise<any> {
  return akFetch(creds, `/transactions/${id}`, { method: 'DELETE' });
}

/**
 * Delete a payment (which is a transaction). We use top-level /transactions delete.
 * Akaunting registers sub-resource DELETE /documents/{docId}/transactions/{txnId}
 * (see apiResource documents.transactions), but transaction id is sufficient and
 * exposed via list_transactions. Assumption noted per task.
 */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function deletePayment(creds: TenantCreds, id: number): Promise<any> {
  return deleteTransaction(creds, id);
}

// ── Settings (Tier C, gated) ────────────────────────────────────────────────
/**
 * Settings management exclusion note (Casey directive 2026-07-10):
 * We deliberately do NOT expose users, roles, permissions, modules, apps, or api
 * (API keys) settings via this MCP. These are high-risk security/identity surfaces.
 * Only safe company/invoice/localisation/branding keys are allowlisted in the tool layer.
 * Read is also gated under ALLOW_SETTINGS because settings can leak sensitive config.
 */

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getSettings(creds: TenantCreds): Promise<any> {
  const data = await akFetch(creds, '/settings', { method: 'GET' });
  return data?.data ?? data;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function updateSetting(creds: TenantCreds, key: string, value: unknown): Promise<any> {
  // POST /settings for key/value upsert (apiResource style; Akaunting settings
  // are stored as key/value pairs; invoice.template, company.logo etc are valid keys).
  const data = await akFetch(creds, '/settings', {
    method: 'POST',
    body: JSON.stringify({ key, value }),
  });
  return data?.data ?? data;
}
