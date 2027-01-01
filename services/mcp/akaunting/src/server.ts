/**
 * mcp-akaunting: Axle MCP server package for Akaunting books (per tenant).
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the tenant token, enforces
 * tool policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed); this server maps
 * that slug to the tenant's Akaunting API user (credsFor) and nothing else. Ported from
 * the legacy hub mcp-akaunting 0.3.1: bearer/SPOKE_TOKENS resolution replaced by the
 * gateway header, credentials from int--akaunting--<slug>--{EMAIL,PASS,COMPANY}, tools
 * and their Akaunting client unchanged.
 *
 * Tools and tiers: tools.yaml (package contract, PRD 14). Coarse kill switches on top
 * of the gateway policy: MCP_AKAUNTING_ALLOW_WRITES (documents, contacts, accounts,
 * categories), MCP_AKAUNTING_ALLOW_LEDGER_WRITES (transactions, payments, account
 * opening balances, status, line-item, or currency changes on a paid document,
 * marking a paid invoice sent, and deleting a document that still has linked payments),
 * MCP_AKAUNTING_ALLOW_SETTINGS (company/invoice settings). All default off.
 *
 * Endpoints:
 *   GET  /healthz   -> 200 (no tenant)
 *   POST /mcp       -> Streamable HTTP MCP (X-Axle-Tenant required)
 */

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import {
  createAccount,
  createBill,
  createCategory,
  createContact,
  createDocument,
  createTransaction,
  deleteAccount,
  deleteCategory,
  deleteContact,
  deleteDocument,
  deletePayment,
  deleteTransaction,
  documentLineItems,
  firstExpenseCategoryId,
  firstIncomeCategoryId,
  getAccount,
  getCategory,
  getContact,
  getDocument,
  getReport,
  getSettings,
  getTransaction,
  listAccounts,
  listCategories,
  listContacts,
  listDocuments,
  listReports,
  listTransactions,
  markDocumentSent,
  recordDocumentTransaction,
  updateAccount,
  updateCategory,
  updateContact,
  updateDocument,
  updateSetting,
  updateTransaction,
} from './akaunting.js';
import { TenantHeader } from './tenant-header.js';
import { loadTenantCreds, loadTenantCredsFromDir, TenantResolver } from './tenants.js';

export const VERSION = '0.4.4';
export interface Gates {
  writes: boolean;
  ledgerWrites: boolean;
  settings: boolean;
}
export const TOOL_NAMES = [
  'akaunting_list_invoices',
  'akaunting_list_bills',
  'akaunting_list_contacts',
  'akaunting_list_transactions',
  'akaunting_list_accounts',
  'akaunting_get_document',
  'akaunting_get_contact',
  'akaunting_get_account',
  'akaunting_get_category',
  'akaunting_get_transaction',
  'akaunting_get_payment',
  'akaunting_create_contact',
  'akaunting_mark_invoice_sent',
  'akaunting_create_invoice',
  'akaunting_list_categories',
  'akaunting_get_report',
  'akaunting_create_account',
  'akaunting_create_bill',
  'akaunting_create_transaction',
  'akaunting_record_payment',
  'akaunting_update_invoice',
  'akaunting_delete_invoice',
  'akaunting_update_bill',
  'akaunting_delete_bill',
  'akaunting_update_contact',
  'akaunting_delete_contact',
  'akaunting_update_account',
  'akaunting_delete_account',
  'akaunting_create_category',
  'akaunting_update_category',
  'akaunting_delete_category',
  'akaunting_update_transaction',
  'akaunting_delete_transaction',
  'akaunting_delete_payment',
  'akaunting_get_settings',
  'akaunting_update_setting',
  'akaunting_status',
] as const;

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function money(amount: any, currency?: string): string {
  if (amount == null) return '';
  const n = typeof amount === 'number' ? amount : Number(amount);
  if (Number.isNaN(n)) return String(amount);
  return `${
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    currency ? currency + ' ' : ''
  }${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function fmtDocument(d: any): string {
  const id = d?.id != null ? `id:${d.id}` : 'id:?';
  const num = d?.document_number ?? d?.number ?? `#${d?.id ?? '?'}`;
  const contact = d?.contact_name ?? d?.contact?.name ?? '';
  const amt = money(d?.amount, d?.currency_code);
  const status = d?.status ?? '';
  const due = d?.due_at ? String(d.due_at).slice(0, 10) : '';
  return `• ${id} ${num}${contact ? ` — ${contact}` : ''}${amt ? ` — ${amt}` : ''}${status ? ` [${status}]` : ''}${due ? ` due:${due}` : ''}`;
}

/** Sum line-item totals (Akaunting may wrap items as {data:[...]}). */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function sumItemTotals(docOrItems: any): number {
  const raw = Array.isArray(docOrItems)
    ? docOrItems
    : Array.isArray(docOrItems?.items?.data)
      ? docOrItems.items.data
      : Array.isArray(docOrItems?.items)
        ? docOrItems.items
        : [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const s = raw.reduce((acc: number, it: any) => {
    const t =
      it?.total != null ? Number(it.total) : Number(it?.quantity ?? 0) * Number(it?.price ?? 0);
    return acc + (Number.isFinite(t) ? t : 0);
  }, 0);
  return Math.round(s * 100) / 100;
}

/** After write: flag double-total / amount drift. Never rewrites a document itself. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function amountAudit(doc: any): string {
  if (!doc || doc.id == null) return '';
  const amount = Number(doc.amount ?? NaN);
  const sum = sumItemTotals(doc);
  if (!Number.isFinite(amount) || !Number.isFinite(sum)) return '';
  const delta = Math.round((amount - sum) * 100) / 100;
  if (Math.abs(delta) <= 0.01) {
    return ` amount_ok amount=${amount} sum_items=${sum}`;
  }
  const ratio = sum !== 0 ? amount / sum : null;
  const hint =
    ratio != null && Math.abs(ratio - 2) < 0.02
      ? ' DOUBLE_TOTAL_SUSPECTED (amount≈2×sum_items) — the fixed module sends amount 0 so Akaunting stores the line sum and does not double a new invoice. An existing doubled row needs a re-save through the fixed module path (update or mark-sent), which is a separate human-approved data step. This code does not rewrite existing rows.'
      : ' AMOUNT_MISMATCH — verify in UI; do not blindly update_invoice to correct totals';
  return ` amount=${amount} sum_items=${sum} delta=${delta}${hint}`;
}

const LEDGER_WRITES_DISABLED =
  'Akaunting ledger writes (transactions/payments) are disabled on this server (MCP_AKAUNTING_ALLOW_LEDGER_WRITES not set). These post money-adjacent ledger entries and require explicit human enablement.';

const invoiceUpdateStatus = z.enum(['draft', 'sent', 'cancelled']);
const billUpdateStatus = z.enum(['draft', 'received', 'cancelled']);

function collectionRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray((value as { data?: unknown }).data)) {
    return (value as { data: unknown[] }).data;
  }
  return [];
}

/** True when the stored document is paid/partial or still has linked payments. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function documentHasLinkedPayments(doc: any): boolean {
  const status = String(doc?.status ?? '').toLowerCase();
  if (status === 'paid' || status === 'partial') return true;
  return collectionRows(doc?.transactions).length > 0 || collectionRows(doc?.payments).length > 0;
}

/** Paid/partial or payment-linked documents keep money fields behind the ledger gate. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function refusePaidDocumentMoneyChange(doc: any, changes: Record<string, unknown>): string | null {
  if (!documentHasLinkedPayments(doc)) return null;
  if (changes.status != null && String(changes.status) !== String(doc.status ?? '')) {
    return LEDGER_WRITES_DISABLED;
  }
  if (changes.items != null) return LEDGER_WRITES_DISABLED;
  if (
    changes.currency_code != null &&
    String(changes.currency_code) !== String(doc.currency_code ?? '')
  ) {
    return LEDGER_WRITES_DISABLED;
  }
  if (changes.currency_rate != null) return LEDGER_WRITES_DISABLED;
  return null;
}

const lineItemSchema = z.object({
  name: z.string(),
  description: z
    .string()
    .optional()
    .describe('Line-item description (preserved on create/update; omit = empty)'),
  quantity: z.number(),
  price: z.number(),
});

/**
 * Create-document payload (invoice or bill).
 *
 * Akaunting 3.1.21 (modules/akaunting/image/Dockerfile) requires `amount`
 * (`app/Http/Requests/Document/Document.php` line 55) but does not treat 0 as
 * missing. `CreateDocument` (`app/Jobs/Document/CreateDocument.php` lines 24-26)
 * sets `empty(amount)` — including 0 — to 0. `CreateDocumentItemsAndTotals`
 * (`app/Jobs/Document/CreateDocumentItemsAndTotals.php` line 50) then does
 * `$this->request['amount'] += $actual_total`, where `$actual_total` is the sum
 * of the item totals it just computed (lines 216-230). The `total` row is that
 * mutated amount (lines 144-153). `CreateDocument` line 49 writes it back onto
 * the document. A pre-summed amount therefore stores 2× the line sum; 0 stores
 * the line sum. Omitting `amount` fails validation. Item totals are
 * quantity × price rounded to cents. Description defaults to "" because
 * `CreateDocumentItemsAndTotals` line 195 reads it unconditionally.
 */
export function buildCreateDocumentPayload(
  type: 'invoice' | 'bill',
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  a: any,
  resolved: {
    documentNumber: string;
    contactName: string;
    categoryId: number;
    color?: string;
    template?: string;
  },
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    type,
    document_number: resolved.documentNumber,
    status: 'draft',
    issued_at: a.issued_at,
    due_at: a.due_at,
    amount: 0,
    currency_code: a.currency_code,
    currency_rate: 1,
    contact_id: a.contact_id,
    contact_name: resolved.contactName,
    category_id: resolved.categoryId,
    items: documentLineItems(type, a.items),
    notes: a.notes,
  };
  if (resolved.color) payload.color = resolved.color;
  if (resolved.template) payload.template = resolved.template;
  return payload;
}

export function buildMcpServer(
  slug: string,
  resolver: TenantResolver,
  gates: Gates,
  requestId: string = 'none',
): McpServer {
  const ok = (text: string) => ({
    content: [{ type: 'text' as const, text: `${text}\nreceipt: requestId=${requestId}` }],
  });
  const err = (text: string) => ({ ...ok(text), isError: true });
  const {
    writes: ALLOW_WRITES,
    ledgerWrites: ALLOW_LEDGER_WRITES,
    settings: ALLOW_SETTINGS,
  } = gates;
  const mcp = new McpServer({ name: 'mcp-akaunting', version: VERSION });
  // Cast for registration: SDK zod-shape generic inference hits TS2589.
  // Runtime zod validation unaffected.
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;

  server.registerTool(
    'akaunting_list_invoices',
    {
      description:
        "List sales invoices in THIS spoke's Akaunting books. Returns number, customer, amount, status, due date. Read-only.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Free-text search across invoices (e.g. a customer name)'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const docs = await listDocuments(creds, 'invoice', {
          search: a.query,
          limit: a.limit ?? 10,
        });
        return ok(docs.map(fmtDocument).join('\n') || '(no matching invoices)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_list_bills',
    {
      description:
        "List purchase bills (vendor bills) in THIS spoke's Akaunting books. Returns number, vendor, amount, status, due date. Read-only.",
      inputSchema: {
        query: z.string().optional().describe('Free-text search across bills (e.g. a vendor name)'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const docs = await listDocuments(creds, 'bill', { search: a.query, limit: a.limit ?? 10 });
        return ok(docs.map(fmtDocument).join('\n') || '(no matching bills)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_list_contacts',
    {
      description:
        "List contacts (customers or vendors) in THIS spoke's Akaunting books. Returns [id] (the contact_id other tools take), name, email, phone. Read-only.",
      inputSchema: {
        type: z.enum(['customer', 'vendor']).describe('Contact type to list'),
        query: z.string().optional().describe('Free-text search across contacts'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const cs = await listContacts(creds, a.type, { search: a.query, limit: a.limit ?? 10 });
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = cs.map((c: any) => {
          const email = c?.email ?? '';
          const phone = c?.phone ?? '';
          return `• [${c?.id ?? '?'}] ${c?.name ?? '(no name)'}${email ? ` <${email}>` : ''}${phone ? ` ${phone}` : ''}`;
        });
        return ok(out.join('\n') || `(no matching ${a.type}s)`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_list_transactions',
    {
      description:
        "List banking transactions (income and expenses) in THIS spoke's Akaunting books, one page at a time (page, limit). Returns id, number (the transaction number; use it as the dedupe key for imported bank feeds), account id, reference, date, type, amount, contact, category. Read-only.",
      inputSchema: {
        query: z.string().optional().describe('Free-text search across transactions'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Max results per page (default 10)'),
        page: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Page number (default 1); the last line says which page of how many'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const res = await listTransactions(creds, {
          search: a.query,
          limit: a.limit ?? 10,
          page: a.page,
        });
        const txns = res.rows;
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = txns.map((t: any) => {
          const date = t?.paid_at ? String(t.paid_at).slice(0, 10) : '';
          const amt = money(t?.amount, t?.currency_code);
          const cat = t?.category_name ?? t?.category?.name ?? '';
          const who = t?.contact_name ?? t?.contact?.name ?? '';
          // id, number and account_id let a caller dedupe against an external feed (number is the
          // import key) and target update/delete; reference is the free-text bank reference.
          const ids = [
            `id:${t?.id ?? '?'}`,
            t?.number ? `number:${t.number}` : '',
            t?.account_id != null ? `account:${t.account_id}` : '',
            t?.reference ? `ref:${t.reference}` : '',
          ]
            .filter(Boolean)
            .join(' ');
          return `• ${ids} ${date} ${t?.type ?? ''} ${amt}${who ? ` — ${who}` : ''}${cat ? ` (${cat})` : ''}`;
        });
        // Footer so a caller can page through a long window (dedupe needs every Books row in it).
        const footer =
          res.lastPage != null
            ? `\n(page ${res.page ?? a.page ?? 1} of ${res.lastPage}${res.total != null ? `, ${res.total} transactions` : ''})`
            : '';
        return ok((out.join('\n') || '(no matching transactions)') + footer);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_list_accounts',
    {
      description:
        "List bank/cash accounts with current balances in THIS spoke's Akaunting books. Returns [id] (the account_id create_transaction takes), name, account number, balance. Read-only.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const accts = await listAccounts(creds, { limit: a.limit ?? 25 });
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = accts.map((ac: any) => {
          const bal = money(ac?.balance ?? ac?.current_balance, ac?.currency_code);
          const num = ac?.number ? ` (${ac.number})` : '';
          return `• [${ac?.id ?? '?'}] ${ac?.name ?? '(no name)'}${num}${bal ? ` — balance ${bal}` : ''}${ac?.enabled === false ? ' [disabled]' : ''}`;
        });
        return ok(out.join('\n') || '(no accounts)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_get_document',
    {
      description:
        "Get a single invoice or bill by its numeric id from THIS spoke's Akaunting books, including the formatted summary, line items, totals and amount audit, followed by every field as pretty JSON for recovery. Read-only. Pass type=bill to fetch purchase bills.",
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric document id'),
        type: z
          .enum(['invoice', 'bill'])
          .optional()
          .default('invoice')
          .describe('Document type (invoice or bill); defaults to invoice'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const d = await getDocument(creds, a.id, a.type ?? 'invoice');
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!d || !d.id) return ok('(document not found)');
        // Akaunting wraps line items as { items: { data: [...] } }.
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const itemRows: any[] = Array.isArray(d.items?.data)
          ? d.items.data
          : Array.isArray(d.items)
            ? d.items
            : [];
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const lines = itemRows.map((it: any) => {
          const desc = it?.description ? ` — ${it.description}` : '';
          return `   - ${it?.name ?? 'item'}${desc} x${it?.quantity ?? 1} @ ${money(it?.price, d?.currency_code)} = ${money(it?.total, d?.currency_code)}`;
        });
        const head = fmtDocument(d);
        const sumItems = sumItemTotals(d);
        const totals = `   total: ${money(d?.amount, d?.currency_code)} | sum_items: ${money(sumItems, d?.currency_code)} | id: ${d?.id}${amountAudit(d)}`;
        return ok(
          [head, ...lines, totals, '', 'record (json):', JSON.stringify(d, null, 2)].join('\n'),
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_get_contact',
    {
      description:
        "Get a full contact by numeric id from THIS spoke's Akaunting books as pretty JSON for recovery. Read-only.",
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric contact id'),
        type: z
          .enum(['customer', 'vendor'])
          .optional()
          .default('customer')
          .describe('Contact type; defaults to customer'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const record = await getContact(creds, a.id, a.type ?? 'customer');
        return ok(JSON.stringify(record, null, 2));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_get_account',
    {
      description:
        "Get a full account by numeric id from THIS spoke's Akaunting books as pretty JSON for recovery. Read-only.",
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric account id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const record = await getAccount(creds, a.id);
        return ok(JSON.stringify(record, null, 2));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_get_category',
    {
      description:
        "Get a full category by numeric id from THIS spoke's Akaunting books as pretty JSON for recovery. Read-only.",
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric category id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const record = await getCategory(creds, a.id);
        return ok(JSON.stringify(record, null, 2));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_get_transaction',
    {
      description:
        "Get a full transaction by numeric id from THIS spoke's Akaunting books as pretty JSON for recovery. Read-only.",
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric transaction id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const record = await getTransaction(creds, a.id);
        return ok(JSON.stringify(record, null, 2));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_get_payment',
    {
      description:
        'Get a full payment as the top-level transaction (including document_id), the same object akaunting_delete_payment deletes, as pretty JSON for recovery. Read-only.',
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric payment id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const record = await getTransaction(creds, a.id);
        return ok(JSON.stringify(record, null, 2));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_create_contact',
    {
      description:
        "Create a customer or vendor contact in THIS spoke's Akaunting books. Disabled unless the server is started with writes enabled. Write action.",
      inputSchema: {
        name: z.string().describe('Contact display name'),
        type: z.enum(['customer', 'vendor']).default('customer').describe('Contact type'),
        email: z
          .string()
          .optional()
          .describe('Email address (validated strictly by Akaunting; invalid addresses 422)'),
        currency_code: z.string().default('USD').describe('Default currency code'),
        phone: z.string().optional().describe('Phone number'),
        tax_number: z.string().optional().describe('Tax identifier'),
        address: z.string().optional().describe('Physical address'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = {
          type: a.type,
          name: a.name,
          currency_code: a.currency_code,
          enabled: 1,
        };
        // Only include optional fields that are present and non-empty
        for (const opt of ['email', 'phone', 'tax_number', 'address']) {
          if (a[opt] != null && String(a[opt]).trim() !== '') {
            payload[opt] = String(a[opt]).trim();
          }
        }
        const created = await createContact(creds, payload);
        return ok(
          `Created ${a.type} (id: ${created?.id}, name: ${created?.name ?? a.name}) in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_mark_invoice_sent',
    {
      description:
        "Marks a draft invoice as sent in THIS spoke's Akaunting books (status change only; does not email the customer). A paid or partial invoice, or one that still has linked payments, also needs MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Disabled unless the server is started with writes enabled. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('The numeric invoice document id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const doc = await getDocument(creds, a.id, 'invoice');
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!doc || !doc.id) return err(`Invoice ${a.id} not found`);
        if (documentHasLinkedPayments(doc) && !ALLOW_LEDGER_WRITES)
          return err(LEDGER_WRITES_DISABLED);
        const updated = await markDocumentSent(creds, a.id);
        return ok(
          `Invoice ${updated?.document_number ?? '?'} (id: ${updated?.id ?? a.id}) marked sent in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_create_invoice',
    {
      description:
        "Create a sales invoice in THIS spoke's Akaunting books. Disabled unless the server is started with writes enabled. Write action.",
      inputSchema: {
        contact_id: z.number().int().min(1).describe('Customer (contact) id to bill'),
        currency_code: z.string().describe('Currency code, e.g. USD'),
        issued_at: z.string().describe('Issue date, YYYY-MM-DD'),
        due_at: z.string().describe('Due date, YYYY-MM-DD'),
        items: z
          .array(lineItemSchema)
          .min(1)
          .describe('Line items (include description to avoid silent data loss)'),
        notes: z.string().optional().describe('Optional invoice notes'),
        category_id: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Income category id (optional; defaults to the first income category)'),
        document_number: z
          .string()
          .optional()
          .describe('Invoice number (optional; auto-generated INV-<ts> if omitted)'),
        color: z
          .string()
          .optional()
          .describe(
            'Document PDF color hex (e.g. #331956). Prefer brand hex; never Tailwind names like green.',
          ),
        template: z
          .string()
          .optional()
          .describe(
            'Document PDF template (e.g. modern). Pair with company invoice.template + invoice._template.',
          ),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        // Akaunting's REST API (unlike the UI) does NOT auto-fill document_number,
        // status, or contact_name. It hard-validates them. Build a fully-formed
        // invoice document here (amount 0; see buildCreateDocumentPayload).
        const contact = await getContact(creds, a.contact_id);
        const docNumber = a.document_number ?? `INV-${Date.now()}`;
        // NOTE: do NOT send contact_email / contact_* provisioning fields — a
        // populated contact_email makes Akaunting try to create a portal user
        // for the customer and 500s ("Not able to create a new user"). The
        // resolved contact_id + contact_name are sufficient. category_id is
        // REQUIRED and must be a valid income category; default to the first.
        const categoryId = a.category_id ?? (await firstIncomeCategoryId(creds));
        // Default document color from company invoice.color when caller omits it
        // so new invoices don't fall through to PDF default / wrong Advanced color.
        let color = a.color as string | undefined;
        let template = a.template as string | undefined;
        if (!color || !template) {
          try {
            const settings = await getSettings(creds);
            const map = Array.isArray(settings)
              ? // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
                Object.fromEntries(settings.map((s: any) => [s.key, s.value]))
              : (settings ?? {});
            if (!color && map['invoice.color']) color = String(map['invoice.color']);
            if (!template && (map['invoice.template'] || map['invoice._template'])) {
              template = String(map['invoice.template'] || map['invoice._template']);
            }
          } catch {
            /* settings optional */
          }
        }
        const payload = buildCreateDocumentPayload('invoice', a, {
          documentNumber: docNumber,
          contactName: contact?.name ?? `Contact ${a.contact_id}`,
          categoryId,
          color,
          template,
        });
        const created = await createDocument(creds, payload);
        // Re-fetch for amount audit (Akaunting may rewrite amount server-side).
        let auditDoc = created;
        try {
          if (created?.id) auditDoc = await getDocument(creds, Number(created.id), 'invoice');
        } catch {
          /* keep created */
        }
        const audit = amountAudit(auditDoc);
        const warn = audit.includes('DOUBLE_TOTAL') || audit.includes('AMOUNT_MISMATCH');
        const msg = `Created invoice (id: ${auditDoc?.id ?? created?.id ?? '?'}, number: ${auditDoc?.document_number ?? created?.document_number ?? '?'}) in ${slug} books.${audit}`;
        return warn ? err(msg) : ok(msg);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Categories (READ) ────────────────────────────────────────────────────
  server.registerTool(
    'akaunting_list_categories',
    {
      description:
        "List income, expense, or item categories in THIS spoke's Akaunting books. Filter by type. Read-only.",
      inputSchema: {
        type: z
          .enum(['income', 'expense', 'item'])
          .optional()
          .describe('Filter to one category type'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const cats = await listCategories(creds, { type: a.type, limit: a.limit ?? 25 });
        if (cats.length === 0) return ok('(no categories)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = cats.map((c: any) => {
          const type = c?.type ?? '';
          const name = c?.name ?? '';
          return `\u2022 [${c?.id ?? '?'}] ${name} (${type})`;
        });
        return ok(out.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Reports (READ) ────────────────────────────────────────────────────────
  server.registerTool(
    'akaunting_get_report',
    {
      description:
        "List available reports or fetch a specific report from THIS spoke's Akaunting books. If no id given, lists available reports; if id given, fetches and dumps the report JSON summary. Read-only.",
      inputSchema: {
        id: z.number().int().min(1).optional().describe('Report id to fetch (omit to list all)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        if (!a.id) {
          const reps = await listReports(creds);
          if (reps.length === 0) return ok('(no reports available)');
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          const out = reps.map((r: any) => `\u2022 [${r?.id ?? '?'}] ${r?.name ?? '(no name)'}`);
          return ok(out.join('\n'));
        }
        const rep = await getReport(creds, a.id);
        const summary = JSON.stringify(rep?.data ?? rep, null, 2).slice(0, 2048);
        return ok(`Report ${a.id} (${rep?.name ?? '?'}):\n${summary}`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Create Account (WRITE) ────────────────────────────────────────────────
  server.registerTool(
    'akaunting_create_account',
    {
      description:
        "Create a bank/cash account in THIS spoke's Akaunting books. Akaunting requires type (bank|cash). A zero opening_balance needs MCP_AKAUNTING_ALLOW_WRITES; a non-zero opening_balance also needs MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Write action.",
      inputSchema: {
        name: z.string().min(1).describe('Account name'),
        number: z.string().min(1).describe('Bank account number (arbitrary string ok)'),
        // Akaunting 3.x validates type as required (422 without it).
        type: z
          .enum(['bank', 'cash'])
          .default('bank')
          .describe('Account type: bank or cash (required by Akaunting)'),
        currency_code: z.string().default('USD').describe('Currency code, e.g. USD'),
        opening_balance: z
          .number()
          .default(0)
          .describe('Opening balance. Non-zero values require ledger writes.'),
        bank_name: z.string().optional().describe('Optional bank name'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      if (Number(a.opening_balance ?? 0) !== 0 && !ALLOW_LEDGER_WRITES)
        return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = {
          name: a.name,
          number: a.number,
          type: a.type ?? 'bank',
          currency_code: a.currency_code ?? 'USD',
          opening_balance: a.opening_balance ?? 0,
          enabled: 1,
        };
        if (a.bank_name) payload.bank_name = a.bank_name;
        const created = await createAccount(creds, payload);
        return ok(
          `Created account (id: ${created?.id ?? '?'}, name: ${created?.name ?? '?'}) in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Create Bill (WRITE) ────────────────────────────────────────────────────
  server.registerTool(
    'akaunting_create_bill',
    {
      description:
        "Create a purchase bill (vendor bill) in THIS spoke's Akaunting books. Contact must be a vendor. Disabled unless writes enabled. Write action.",
      inputSchema: {
        contact_id: z.number().int().min(1).describe('Vendor (contact) id'),
        currency_code: z.string().describe('Currency code, e.g. USD'),
        issued_at: z.string().describe('Issue date, YYYY-MM-DD'),
        due_at: z.string().describe('Due date, YYYY-MM-DD'),
        items: z
          .array(lineItemSchema)
          .min(1)
          .describe('Line items (include description to avoid silent data loss)'),
        notes: z.string().optional().describe('Optional bill notes'),
        category_id: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Expense category id (optional; defaults to first expense category)'),
        document_number: z
          .string()
          .optional()
          .describe('Bill number (optional; auto-generated BILL-<ts> if omitted)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const contact = await getContact(creds, a.contact_id, 'vendor');
        const docNumber = a.document_number ?? `BILL-${Date.now()}`;
        const categoryId = a.category_id ?? (await firstExpenseCategoryId(creds));
        const payload = buildCreateDocumentPayload('bill', a, {
          documentNumber: docNumber,
          contactName: contact?.name ?? `Contact ${a.contact_id}`,
          categoryId,
        });
        const created = await createBill(creds, payload);
        return ok(
          `Created bill (id: ${created?.id ?? '?'}, number: ${created?.document_number ?? '?'}) in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Create Transaction (WRITE, LEDGER GATE) ───────────────────────────────
  server.registerTool(
    'akaunting_create_transaction',
    {
      description:
        "Record a real ledger money movement (income or expense transaction) in THIS spoke's Akaunting books. Requires explicit human enablement via MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Write action.",
      inputSchema: {
        type: z.enum(['income', 'expense']).describe('Transaction type'),
        account_id: z.number().int().min(1).describe('Bank/cash account id'),
        amount: z.number().describe('Transaction amount'),
        paid_at: z.string().describe('Payment date, YYYY-MM-DD'),
        currency_code: z.string().default('USD').describe('Currency code'),
        category_id: z.number().int().min(1).describe('Category id'),
        contact_id: z.number().int().min(1).optional().describe('Optional contact id'),
        payment_method: z.string().default('offline-payments.cash.1').describe('Payment method'),
        number: z
          .string()
          .optional()
          .describe('Optional transaction number (auto TXN-<ts> if omitted)'),
        description: z.string().optional().describe('Optional description'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_LEDGER_WRITES) return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = {
          type: a.type,
          account_id: a.account_id,
          amount: a.amount,
          paid_at: a.paid_at,
          currency_code: a.currency_code ?? 'USD',
          currency_rate: 1,
          category_id: a.category_id,
          payment_method: a.payment_method ?? 'offline-payments.cash.1',
          number: a.number ?? `TXN-${Date.now()}`,
        };
        if (a.contact_id != null) payload.contact_id = a.contact_id;
        if (a.description) payload.description = a.description;
        const created = await createTransaction(creds, payload);
        return ok(
          `Created ${a.type} transaction (id: ${created?.id ?? '?'}, amount: ${money(a.amount, a.currency_code)}) in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Record Payment (WRITE, LEDGER GATE) ───────────────────────────────────
  server.registerTool(
    'akaunting_record_payment',
    {
      description:
        "Record a payment against a document (invoice or bill) in THIS spoke's Akaunting books. Automatically resolves document type, currency, and outstanding amount. Requires explicit human enablement via MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Write action.",
      inputSchema: {
        document_id: z
          .number()
          .int()
          .min(1)
          .describe('Document id (invoice or bill) to record payment against'),
        account_id: z
          .number()
          .int()
          .min(1)
          .describe('Bank/cash account id the payment comes from/goes to'),
        amount: z.number().optional().describe('Payment amount (defaults to document amount)'),
        paid_at: z.string().describe('Payment date, YYYY-MM-DD'),
        payment_method: z
          .string()
          .default('offline-payments.bank_transfer.1')
          .describe('Payment method'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_LEDGER_WRITES) return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        // Try invoice first, then bill
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        let doc: any;
        // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
        let docType = 'invoice';
        let paymentType: 'income' | 'expense' = 'income';
        try {
          doc = await getDocument(creds, a.document_id, 'invoice');
        } catch {
          // not an invoice — try bill
        }
        if (!doc?.id) {
          doc = await getDocument(creds, a.document_id, 'bill');
          docType = 'bill';
          paymentType = 'expense';
        }
        if (!doc?.id) throw new Error(`Document ${a.document_id} not found as invoice or bill`);

        const amt = a.amount ?? doc.amount ?? 0;
        const payload: Record<string, unknown> = {
          type: paymentType,
          account_id: a.account_id,
          amount: amt,
          paid_at: a.paid_at,
          currency_code: doc.currency_code ?? 'USD',
          currency_rate: 1,
          payment_method: a.payment_method ?? 'offline-payments.bank_transfer.1',
        };
        // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
        const result = await recordDocumentTransaction(creds, a.document_id, payload);
        return ok(
          `Recorded ${money(amt, doc.currency_code)} payment on ${doc.document_number ?? `#${a.document_id}`} in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Tier A: Full CRUD bookkeeping (gated by ALLOW_WRITES) ──────────────────
  server.registerTool(
    'akaunting_update_invoice',
    {
      description:
        "Update an existing sales invoice (full document PUT) in THIS spoke's Akaunting books. Reconstructs the full document (see mark_sent) and sends amount 0 so Akaunting stores the line sum. Pass items[].description to preserve line text. Optional color/template for PDF branding. The fixed payload does not double a new or re-saved invoice. Correcting an existing doubled row is a re-save through this path and is a separate human-approved data step, not a database patch. This tool does not rewrite rows unless it is called. status, when set, must be draft, sent, or cancelled; omitted status keeps the stored one. Paid and partial are not accepted here. Changing status, items, or currency on a paid or partial invoice, or one that still has linked payments, needs MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Notes, dates, contact and branding stay on the writes gate and keep the stored status. Disabled unless writes enabled. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('Invoice id'),
        document_number: z.string().optional(),
        status: invoiceUpdateStatus
          .optional()
          .describe('draft, sent, or cancelled. Omit to keep the stored status.'),
        issued_at: z.string().optional().describe('YYYY-MM-DD'),
        due_at: z.string().optional().describe('YYYY-MM-DD'),
        currency_code: z.string().optional(),
        contact_id: z.number().int().optional(),
        contact_name: z.string().optional(),
        category_id: z.number().int().optional(),
        notes: z.string().optional(),
        color: z.string().optional().describe('Document PDF color hex (e.g. #331956)'),
        template: z.string().optional().describe('Document PDF template (e.g. modern)'),
        items: z.array(lineItemSchema).optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const stored = await getDocument(creds, a.id, 'invoice');
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!stored || !stored.id) return err(`Invoice ${a.id} not found`);
        if (!ALLOW_LEDGER_WRITES) {
          const blocked = refusePaidDocumentMoneyChange(stored, a);
          if (blocked) return err(blocked);
        }
        const updated = await updateDocument(creds, a.id, a, 'invoice');
        let auditDoc = updated;
        try {
          auditDoc = await getDocument(creds, a.id, 'invoice');
        } catch {
          /* keep updated */
        }
        const audit = amountAudit(auditDoc);
        const warn = audit.includes('DOUBLE_TOTAL') || audit.includes('AMOUNT_MISMATCH');
        const msg = `Updated invoice (id: ${auditDoc?.id ?? updated?.id ?? a.id}, number: ${auditDoc?.document_number ?? updated?.document_number ?? '?'}) in ${slug} books.${audit}`;
        return warn ? err(msg) : ok(msg);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_invoice',
    {
      description:
        "PERMANENTLY delete a sales invoice from THIS spoke's Akaunting books. Fetches the document first. If it is paid or partial, or still has linked payments, MCP_AKAUNTING_ALLOW_LEDGER_WRITES is required because deleting the document also removes its linked payments. Disabled unless writes enabled. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Invoice id to delete'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const doc = await getDocument(creds, a.id, 'invoice');
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!doc || !doc.id) return err(`Invoice ${a.id} not found`);
        if (documentHasLinkedPayments(doc) && !ALLOW_LEDGER_WRITES)
          return err(
            `${LEDGER_WRITES_DISABLED} Deleting a document also removes its linked payments.`,
          );
        await deleteDocument(creds, a.id, 'invoice');
        return ok(`Deleted invoice id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_update_bill',
    {
      description:
        "Update an existing purchase bill (full document PUT) in THIS spoke's Akaunting books. Reconstructs full document. status, when set, must be draft, received, or cancelled; omitted status keeps the stored one. Paid and partial are not accepted here. Changing status, items, or currency on a paid or partial bill, or one that still has linked payments, needs MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Notes, dates, contact and branding stay on the writes gate and keep the stored status. Disabled unless writes enabled. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('Bill id'),
        document_number: z.string().optional(),
        status: billUpdateStatus
          .optional()
          .describe('draft, received, or cancelled. Omit to keep the stored status.'),
        issued_at: z.string().optional().describe('YYYY-MM-DD'),
        due_at: z.string().optional().describe('YYYY-MM-DD'),
        currency_code: z.string().optional(),
        contact_id: z.number().int().optional(),
        contact_name: z.string().optional(),
        category_id: z.number().int().optional(),
        notes: z.string().optional(),
        items: z.array(lineItemSchema).optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const stored = await getDocument(creds, a.id, 'bill');
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!stored || !stored.id) return err(`Bill ${a.id} not found`);
        if (!ALLOW_LEDGER_WRITES) {
          const blocked = refusePaidDocumentMoneyChange(stored, a);
          if (blocked) return err(blocked);
        }
        const updated = await updateDocument(creds, a.id, a, 'bill');
        return ok(
          `Updated bill (id: ${updated?.id ?? a.id}, number: ${updated?.document_number ?? '?'}) in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_bill',
    {
      description:
        "PERMANENTLY delete a purchase bill from THIS spoke's Akaunting books. Fetches the document first. If it is paid or partial, or still has linked payments, MCP_AKAUNTING_ALLOW_LEDGER_WRITES is required because deleting the document also removes its linked payments. Disabled unless writes enabled. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Bill id to delete'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const doc = await getDocument(creds, a.id, 'bill');
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!doc || !doc.id) return err(`Bill ${a.id} not found`);
        if (documentHasLinkedPayments(doc) && !ALLOW_LEDGER_WRITES)
          return err(
            `${LEDGER_WRITES_DISABLED} Deleting a document also removes its linked payments.`,
          );
        await deleteDocument(creds, a.id, 'bill');
        return ok(`Deleted bill id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_update_contact',
    {
      description:
        "Update a customer or vendor contact in THIS spoke's Akaunting books. Disabled unless writes enabled. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('Contact id'),
        type: z.enum(['customer', 'vendor']).default('customer'),
        name: z.string().optional(),
        email: z.string().optional(),
        currency_code: z.string().optional(),
        phone: z.string().optional(),
        tax_number: z.string().optional(),
        address: z.string().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = { type: a.type };
        for (const k of ['name', 'email', 'currency_code', 'phone', 'tax_number', 'address']) {
          if (a[k] != null && String(a[k]).trim() !== '') payload[k] = String(a[k]).trim();
        }
        const updated = await updateContact(creds, a.id, payload);
        return ok(`Updated ${a.type} (id: ${updated?.id ?? a.id}) in ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_contact',
    {
      description:
        "PERMANENTLY delete a customer or vendor contact from THIS spoke's Akaunting books. Disabled unless writes enabled. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Contact id'),
        type: z.enum(['customer', 'vendor']).default('customer'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        await deleteContact(creds, a.id, a.type ?? 'customer');
        return ok(`Deleted contact id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_update_account',
    {
      description:
        "Update a bank/cash account in THIS spoke's Akaunting books. Supplying opening_balance requires MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Other fields need MCP_AKAUNTING_ALLOW_WRITES. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('Account id'),
        name: z.string().optional(),
        number: z.string().optional(),
        currency_code: z.string().optional(),
        opening_balance: z
          .number()
          .optional()
          .describe('Opening balance. Supplying this field requires ledger writes.'),
        bank_name: z.string().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      if (a.opening_balance != null && !ALLOW_LEDGER_WRITES) return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = {};
        for (const k of ['name', 'number', 'currency_code', 'opening_balance', 'bank_name'])
          if (a[k] != null) payload[k] = a[k];
        const updated = await updateAccount(creds, a.id, payload);
        return ok(`Updated account (id: ${updated?.id ?? a.id}) in ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_account',
    {
      description:
        "PERMANENTLY delete a bank/cash account from THIS spoke's Akaunting books. Disabled unless writes enabled. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Account id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        await deleteAccount(creds, a.id);
        return ok(`Deleted account id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_create_category',
    {
      description:
        "Create an income/expense/item category in THIS spoke's Akaunting books. Akaunting requires color. Disabled unless writes enabled. Write action.",
      inputSchema: {
        name: z.string().describe('Category name'),
        type: z.enum(['income', 'expense', 'item']).describe('Category type'),
        // Akaunting 3.x validates color as required (422 without it).
        color: z
          .string()
          .default('#555555')
          .describe('Hex color e.g. #555555 (required by Akaunting)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const created = await createCategory(creds, {
          name: a.name,
          type: a.type,
          color: a.color ?? '#555555',
        });
        return ok(
          `Created ${a.type} category (id: ${created?.id ?? '?'}, name: ${created?.name ?? a.name}) in ${slug} books.`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_update_category',
    {
      description:
        "Update a category in THIS spoke's Akaunting books. Disabled unless writes enabled. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('Category id'),
        name: z.string().optional(),
        type: z.enum(['income', 'expense', 'item']).optional(),
        color: z.string().optional().describe('Hex color e.g. #555555'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = {};
        if (a.name) payload.name = a.name;
        if (a.type) payload.type = a.type;
        if (a.color) payload.color = a.color;
        const updated = await updateCategory(creds, a.id, payload);
        return ok(`Updated category (id: ${updated?.id ?? a.id}) in ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_category',
    {
      description:
        "PERMANENTLY delete a category from THIS spoke's Akaunting books. Disabled unless writes enabled. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Category id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_WRITES)
        return err(
          'Akaunting writes are disabled on this server (MCP_AKAUNTING_ALLOW_WRITES not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        await deleteCategory(creds, a.id);
        return ok(`Deleted category id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Tier B: Ledger CRUD (gated by ALLOW_LEDGER_WRITES) ─────────────────────
  server.registerTool(
    'akaunting_update_transaction',
    {
      description:
        "Update a ledger transaction in THIS spoke's Akaunting books. Requires explicit human enablement via MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Write action.",
      inputSchema: {
        id: z.number().int().min(1).describe('Transaction id'),
        type: z.enum(['income', 'expense']).optional(),
        account_id: z.number().int().optional(),
        amount: z.number().optional(),
        paid_at: z.string().optional(),
        currency_code: z.string().optional(),
        category_id: z.number().int().optional(),
        contact_id: z.number().int().optional(),
        payment_method: z.string().optional(),
        description: z.string().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_LEDGER_WRITES) return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = {};
        for (const k of [
          'type',
          'account_id',
          'amount',
          'paid_at',
          'currency_code',
          'category_id',
          'contact_id',
          'payment_method',
          'description',
        ])
          if (a[k] != null) payload[k] = a[k];
        const updated = await updateTransaction(creds, a.id, payload);
        return ok(`Updated transaction (id: ${updated?.id ?? a.id}) in ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_transaction',
    {
      description:
        "PERMANENTLY delete a ledger transaction from THIS spoke's Akaunting books. Requires explicit human enablement via MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Transaction id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_LEDGER_WRITES) return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        await deleteTransaction(creds, a.id);
        return ok(`Deleted transaction id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_delete_payment',
    {
      description:
        "PERMANENTLY delete a payment (transaction) from THIS spoke's Akaunting books. Uses top-level transactions delete (see code comment for route assumption). Requires explicit human enablement via MCP_AKAUNTING_ALLOW_LEDGER_WRITES. Write action (destructive).",
      inputSchema: {
        id: z.number().int().min(1).describe('Transaction/payment id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_LEDGER_WRITES) return err(LEDGER_WRITES_DISABLED);
      try {
        const creds = resolver.credsFor(slug);
        await deletePayment(creds, a.id);
        return ok(`Deleted payment/transaction id ${a.id} from ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  // ── Tier C: Settings + branding (gated by NEW ALLOW_SETTINGS) ──────────────
  // Settings keys are allowlisted to safe prefixes only. Hard exclusion of users/roles/permissions/modules/apps/api per Casey 2026-07-10 directive.
  server.registerTool(
    'akaunting_get_settings',
    {
      description:
        "Get company/invoice/branding settings for THIS spoke's Akaunting books. Gated (can expose config). Requires MCP_AKAUNTING_ALLOW_SETTINGS=true.",
      inputSchema: {},
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (_a: any) => {
      if (!ALLOW_SETTINGS)
        return err(
          'Akaunting settings management is disabled on this server (MCP_AKAUNTING_ALLOW_SETTINGS not set).',
        );
      try {
        const creds = resolver.credsFor(slug);
        const settings = await getSettings(creds);
        return ok(JSON.stringify(settings, null, 2).slice(0, 4096));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_update_setting',
    {
      description:
        "Update a safe setting key (company.*, invoice.*, default.currency, localisation.*) in THIS spoke's Akaunting books. Gated. Write action. Hard-excludes users/roles/modules/api keys.",
      inputSchema: {
        key: z.string().describe('Setting key, e.g. company.name, invoice.template, company.logo'),
        value: z.string().describe('Value (string; Akaunting stores settings as key/value)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!ALLOW_SETTINGS)
        return err(
          'Akaunting settings management is disabled on this server (MCP_AKAUNTING_ALLOW_SETTINGS not set).',
        );
      const k = String(a.key || '');
      const excluded = ['users', 'roles', 'permissions', 'modules', 'apps', 'api'];
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      if (excluded.some((p) => k.startsWith(p + '.') || k === p)) {
        return err(
          `setting key '${k}' is out of scope for MCP management (users/roles/modules/api excluded per policy).`,
        );
      }
      const allowedPrefixes = ['company.', 'invoice.', 'default.currency', 'localisation.'];
      if (!allowedPrefixes.some((p) => k.startsWith(p))) {
        return err(
          `setting key '${k}' not in allowlist (company., invoice., default.currency, localisation.).`,
        );
      }
      try {
        const creds = resolver.credsFor(slug);
        // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
        const res = await updateSetting(creds, k, a.value);
        return ok(`Updated setting '${k}' in ${slug} books.`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'akaunting_status',
    {
      description:
        "Report whether THIS tenant's Akaunting is configured on the hub (tenant slug, configured flag, write gates). Never returns credentials. Read-only; makes no upstream call.",
      inputSchema: {},
    },
    async () =>
      ok(
        JSON.stringify({
          tenant: slug,
          configured: resolver.hasCreds(slug),
          writesEnabled: ALLOW_WRITES,
          ledgerWritesEnabled: ALLOW_LEDGER_WRITES,
          settingsEnabled: ALLOW_SETTINGS,
          apiUrl: resolver.hasCreds(slug) ? resolver.credsFor(slug).apiUrl : null,
        }),
      ),
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const gates: Gates = {
    writes: env.MCP_AKAUNTING_ALLOW_WRITES === 'true',
    ledgerWrites: env.MCP_AKAUNTING_ALLOW_LEDGER_WRITES === 'true',
    settings: env.MCP_AKAUNTING_ALLOW_SETTINGS === 'true',
  };
  const credsDir = env.MCP_TENANT_CREDS_DIR ?? '';
  const credsBySlug = credsDir
    ? loadTenantCredsFromDir(credsDir, env)
    : loadTenantCreds(
        env,
        (env.MCP_TENANT_SLUGS ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
  const resolver = new TenantResolver(credsBySlug);
  const pubKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : (env.AXLE_TENANT_PUBLIC_KEY ?? null);
  const tenantHeader = new TenantHeader({ publicKeyPem: pubKey || null });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req, res) =>
    res.status(200).json({
      ok: true,
      service: 'mcp-akaunting',
      version: VERSION,
      tenantsConfigured: resolver.tenantCount,
      writes: gates.writes,
      ledgerWrites: gates.ledgerWrites,
      settings: gates.settings,
      verifyingGatewaySignature: tenantHeader.verifying,
    }),
  );

  const mcpHandler = async (req: Request, res: Response) => {
    const slug = tenantHeader.resolve(req.headers);
    if (!slug) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: no valid tenant identity from the governed gateway',
        },
        id: null,
      });
      return;
    }
    try {
      const requestId = req.get('x-axle-request-id') ?? 'none';
      const server = buildMcpServer(slug, resolver, gates, requestId);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      // SDK validation errors are tool results too; they bypass our ok()/err().
      const send = transport.send.bind(transport);
      transport.send = async (message, options) => {
        if ('result' in message && Array.isArray(message.result.content)) {
          const content = message.result.content;
          const last = content[content.length - 1];
          if (
            last?.type === 'text' &&
            typeof last.text === 'string' &&
            !last.text.endsWith(`\nreceipt: requestId=${requestId}`)
          ) {
            last.text += `\nreceipt: requestId=${requestId}`;
          }
        }
        return send(message, options);
      };
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } catch (e: any) {
      console.error(
        JSON.stringify({
          type: 'mcp.error',
          server: 'akaunting',
          tenant: slug,
          msg: String(e?.message ?? e).slice(0, 300),
        }),
      );
      if (!res.headersSent)
        res
          .status(500)
          .json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  };
  app.post('/mcp', mcpHandler);
  app.get('/mcp', (_req, res) =>
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server)' },
      id: null,
    }),
  );
  app.delete('/mcp', (_req, res) =>
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server)' },
      id: null,
    }),
  );
  return { app, resolver, gates, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, resolver, gates, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'akaunting',
        version: VERSION,
        port: PORT,
        tenantsConfigured: resolver.tenantCount,
        gates,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
