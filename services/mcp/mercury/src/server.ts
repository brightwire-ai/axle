/**
 * mcp-mercury: Axle MCP server package for Mercury, per tenant.
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the tenant token, enforces
 * tool policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed); this server maps
 * that slug to the tenant's credentials (credsFor) and nothing else. Ported from the
 * legacy hub mcp-mercury: bearer/SPOKE_TOKENS resolution replaced by the gateway header,
 * MERCURY__<SLUG>__* env replaced by int--mercury--<slug>--<KEY> read at request time;
 * tools and client unchanged. Every tool is a read (the legacy server was read-only too).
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
import { publishCompatToolSchemas } from './compat-json-schema.js';
import {
  getAccount,
  // biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
  getRecipient,
  getTransaction,
  listAccounts,
  listCards,
  listRecipients,
  listStatements,
  listTransactions,
  listTransactionsRaw,
} from './mercury.js';
import { TenantHeader } from './tenant-header.js';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { credSourceFromEnv, NotConfiguredError, TenantResolver } from './tenants.js';

export const VERSION = '0.3.0';
export const TOOL_NAMES = [
  'mercury_status',
  'mercury_list_accounts',
  'mercury_get_account',
  'mercury_list_transactions',
  'mercury_get_transaction',
  'mercury_list_recipients',
  'mercury_list_cards',
  'mercury_get_statement',
] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function money(amount: any, currency?: string): string {
  if (amount == null) return '';
  const n = typeof amount === 'number' ? amount : Number(amount);
  if (Number.isNaN(n)) return String(amount);
  return `${
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    currency ? currency + ' ' : ''
  }$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function fmtAccount(a: any): string {
  const name = a?.name ?? a?.nickname ?? `Account ${a?.id ?? '?'}`;
  const num = a?.accountNumber ? ` (…${String(a.accountNumber).slice(-4)})` : '';
  const avail = money(a?.availableBalance, a?.currency ?? 'USD');
  const current = money(a?.currentBalance, a?.currency ?? 'USD');
  const status = a?.status ?? '';
  const kind = a?.kind ?? '';
  return `• ${name}${num}${kind ? ` [${kind}]` : ''} — available ${avail} (current ${current})${status ? ` ${status}` : ''}`;
}

export function buildMcpServer(slug: string, resolver: TenantResolver): McpServer {
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const WRITES_ENABLED = false;
  const mcp = new McpServer({ name: 'mcp-mercury', version: VERSION });
  publishCompatToolSchemas(mcp);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;

  server.registerTool(
    'mercury_status',
    {
      description:
        "Report whether THIS tenant's Mercury is configured on the hub (tenant slug, configured flag). Never returns secrets. Read-only; makes no upstream call.",
      inputSchema: {},
    },
    async () =>
      ok(
        JSON.stringify({
          tenant: slug,
          configured: resolver.hasCreds(slug),
          server: 'mercury',
          version: VERSION,
        }),
      ),
  );

  server.registerTool(
    'mercury_list_accounts',
    {
      description:
        "List all bank accounts in THIS spoke's Mercury account with balances, numbers, and status. Read-only.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const accts = await listAccounts(creds, { limit: a.limit ?? 25 });
        if (accts.length === 0) return ok('(no Mercury accounts found)');
        return ok(accts.map(fmtAccount).join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'mercury_get_account',
    {
      description:
        "Get a single Mercury account's full details by account id. Returns balances, numbers, status, kind, routing info, and a dashboard link. Read-only.",
      inputSchema: {
        id: z.string().describe('The Mercury account UUID'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const acct = await getAccount(creds, a.id);
        // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
        if (!acct || !acct.id) return ok('(account not found)');
        const lines = [
          fmtAccount(acct),
          ...(acct.routingNumber ? [`   routing: ${acct.routingNumber}`] : []),
          ...(acct.accountNumber ? [`   account number: ${acct.accountNumber}`] : []),
          ...(acct.legalBusinessName ? [`   business: ${acct.legalBusinessName}`] : []),
          ...(acct.dashboardLink ? [`   dashboard: ${acct.dashboardLink}`] : []),
        ];
        return ok(lines.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'mercury_list_transactions',
    {
      description:
        "List banking transactions from THIS spoke's Mercury account. Filter by account, date range, status, or free-text search. Returns date, amount, counterparty, category, and status. Read-only.",
      inputSchema: {
        account_id: z.string().optional().describe('Filter to a specific account UUID'),
        limit: z.number().int().min(1).max(100).optional().describe('Max results (default 25)'),
        start: z.string().optional().describe('Start date YYYY-MM-DD (default 90 days ago)'),
        end: z.string().optional().describe('End date YYYY-MM-DD'),
        start_after: z
          .string()
          .optional()
          .describe('Cursor: return results after this transaction id'),
        end_before: z
          .string()
          .optional()
          .describe('Cursor: return results before this transaction id'),
        status: z.string().optional().describe('Transaction status (e.g. pending, sent)'),
        search: z
          .string()
          .optional()
          .describe('Free-text search across counterparties, notes, etc.'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const limit = a.limit ?? 25;
        const { total, transactions: txns } = await listTransactionsRaw(creds, {
          accountId: a.account_id,
          limit,
          startDate: a.start,
          endDate: a.end,
          startAfter: a.start_after,
          endBefore: a.end_before,
          status: a.status,
          search: a.search,
        });
        if (txns.length === 0) return ok('(no matching transactions)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = txns.map((t: any) => {
          const date = t?.createdAt
            ? String(t.createdAt).slice(0, 10)
            : t?.postedAt
              ? String(t.postedAt).slice(0, 10)
              : '';
          const amt = money(t?.amount, t?.currency);
          const who = t?.counterpartyName ?? t?.recipientName ?? t?.bankDescription ?? '';
          const cat = t?.category ?? '';
          const st = t?.status ?? '';
          return `• ${date} ${amt}${who ? ` — ${who}` : ''}${cat ? ` [${cat}]` : ''}${st ? ` ${st}` : ''}${t?.id ? ` id:${t.id}` : ''}`;
        });
        if (txns.length === limit && total > txns.length) {
          const lastId = txns[txns.length - 1]?.id ?? '';
          out.push(`(showing ${txns.length} of ${total}; use start_after=${lastId} to page)`);
        }
        return ok(out.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'mercury_get_transaction',
    {
      description:
        "Get a single transaction by id from THIS spoke's Mercury account. Returns full transaction details including id, amount, status, counterparty, kind, postedAt, note, and attachments. Read-only.",
      inputSchema: {
        account_id: z.string().describe('The Mercury account UUID'),
        transaction_id: z.string().describe('The transaction id'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const txn = await getTransaction(creds, a.account_id, a.transaction_id);
        if (!txn) return err(`Transaction ${a.transaction_id} not found`);
        const fields = [
          `id: ${txn?.id ?? '?'}`,
          `amount: ${money(txn?.amount, txn?.currency)}`,
          `status: ${txn?.status ?? '?'}`,
          `kind: ${txn?.kind ?? '?'}`,
          `postedAt: ${txn?.postedAt ?? '?'}`,
        ];
        if (txn?.counterpartyName) fields.push(`counterparty: ${txn.counterpartyName}`);
        if (txn?.note) fields.push(`note: ${txn.note}`);
        if (txn?.externalMemo) fields.push(`externalMemo: ${txn.externalMemo}`);
        const attCount = txn?.attachments?.length ?? 0;
        if (attCount > 0) fields.push(`attachments: ${attCount}`);
        const summary = fields.join('\n');
        const full = JSON.stringify(txn, null, 2).slice(0, 2048);
        return ok(`${summary}\n\n--- full ---\n${full}`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'mercury_list_recipients',
    {
      description:
        "List payment recipients (counterparties) for wires and ACH transfers from THIS spoke's Mercury account. Read-only.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const recips = await listRecipients(creds, { limit: a.limit ?? 25 });
        if (recips.length === 0) return ok('(no recipients)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = recips.map((r: any) => {
          const name = r?.name ?? '(no name)';
          const email = r?.email ?? '';
          const type = r?.type ?? r?.recipientType ?? '';
          return `• ${name}${email ? ` <${email}>` : ''}${type ? ` type:${type}` : ''}`;
        });
        return ok(out.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'mercury_list_cards',
    {
      description:
        'List debit and credit cards for a Mercury account, including last-4, brand, status, and spending limits. Read-only.',
      inputSchema: {
        account_id: z.string().describe('The Mercury account UUID'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 25)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const cards = await listCards(creds, a.account_id, { limit: a.limit ?? 25 });
        if (cards.length === 0) return ok('(no cards for this account)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = cards.map((c: any) => {
          const last4 =
            (c?.last4 ?? c?.cardNumber) ? `…${String(c.cardNumber ?? c.last4).slice(-4)}` : '';
          const brand = c?.brand ?? c?.type ?? '';
          const name = c?.cardholderName ?? c?.name ?? '';
          const status = c?.status ?? '';
          const limit = c?.spendingLimit ? money(c.spendingLimit, 'USD') : '';
          return `• ${
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
            brand ? brand + ' ' : ''
          }${last4}${name ? ` — ${name}` : ''}${limit ? ` limit:${limit}` : ''}${status ? ` [${status}]` : ''}`;
        });
        return ok(out.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'mercury_get_statement',
    {
      description:
        'Get monthly account statements (PDF download URLs and metadata) for a Mercury account. Returns statement date, period, and a download link. Read-only.',
      inputSchema: {
        account_id: z.string().describe('The Mercury account UUID'),
        limit: z.number().int().min(1).max(24).optional().describe('Max results (default 12)'),
        start_date: z.string().optional().describe('Start date YYYY-MM-DD'),
        end_date: z.string().optional().describe('End date YYYY-MM-DD (max 3-month range)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const stmts = await listStatements(creds, a.account_id, {
          limit: a.limit ?? 12,
          startDate: a.start_date,
          endDate: a.end_date,
        });
        if (stmts.length === 0) return ok('(no statements found)');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = stmts.map((s: any) => {
          const period = s?.period ?? s?.statementPeriod ?? '';
          const date = s?.statementDate ?? s?.date ?? '';
          const url = s?.downloadUrl ?? s?.pdfUrl ?? s?.url ?? '';
          return `• ${date}${period ? ` period:${period}` : ''}${url ? `\n     download: ${url}` : ''}`;
        });
        return ok(out.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const resolver = new TenantResolver(credSourceFromEnv(env));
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
      service: 'mcp-mercury',
      version: VERSION,
      credentials: resolver.sourceDescription,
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
      const server = buildMcpServer(slug, resolver);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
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
          server: 'mercury',
          tenant: slug,
          msg: String(e?.message ?? e)
            .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
            .slice(0, 300),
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
  return { app, resolver, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, resolver, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'mercury',
        version: VERSION,
        port: PORT,
        credentials: resolver.sourceDescription,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
