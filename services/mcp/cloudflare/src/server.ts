/**
 * mcp-cloudflare: Axle MCP server package for Cloudflare DNS (per tenant API token).
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the tenant token, enforces
 * tool policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed); this server maps
 * that slug to the tenant's Cloudflare token (credsFor) and nothing else. Ported from
 * the legacy hub mcp-cloudflare 0.1.0: bearer/SPOKE_TOKENS resolution replaced by the
 * gateway header, credentials from int--cloudflare--<slug>--CLOUDFLARE_{API_TOKEN,
 * ACCOUNT_ID,ZONE_ID}; tools, DNS safety rules (never NS/SOA, MX needs force, zone pin;
 * rules apply to the record being changed) and the Cloudflare client unchanged.
 *
 * Tools and tiers: tools.yaml (package contract, PRD 14): reads, cf_upsert_record
 * (write), cf_delete_record (destructive: the gateway requires an approval). Writes are
 * also gated by CF_WRITES_ENABLED=true (coarse kill switch; default off).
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
import { cfVerifyToken } from './cloudflare.js';
import {
  DnsSafetyError,
  deleteRecord,
  getRecord,
  listRecords,
  listZones,
  upsertRecord,
} from './dns.js';
import { TenantHeader } from './tenant-header.js';
import { credSourceFromEnv, NotConfiguredError, TenantResolver } from './tenants.js';

export const VERSION = '0.2.0';
export const TOOL_NAMES = [
  'cf_status',
  'cf_verify_token',
  'cf_list_zones',
  'cf_list_records',
  'cf_get_record',
  'cf_upsert_record',
  'cf_delete_record',
] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
function safeErr(e: unknown): string {
  if (e instanceof NotConfiguredError || e instanceof DnsSafetyError) return e.message;
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').slice(0, 400);
}

/** One JSON line per mutation: who/what/which record, never contents. */
function audit(
  slug: string,
  tool: string,
  zoneId: string,
  recordId: string | null,
  fields: string[],
) {
  console.log(
    JSON.stringify({
      type: 'mcp.mutation',
      server: 'cloudflare',
      ts: new Date().toISOString(),
      tenant: slug,
      tool,
      zoneId,
      id: recordId ?? undefined,
      fields: fields.length ? fields : undefined,
    }),
  );
}

function fmtRecord(r: {
  id?: string;
  name?: string;
  type?: string;
  content?: string;
  ttl?: number;
  proxied?: boolean;
}): string {
  const ttl = r.ttl != null ? ` ttl=${r.ttl}` : '';
  const proxied = r.proxied === true ? ' proxied' : ' dns-only';
  return `• ${r.name ?? '?'} ${r.type ?? '?'}${ttl}${proxied} [${r.content ?? ''}] id=${r.id ?? '?'}`;
}

export function buildMcpServer(
  slug: string,
  resolver: TenantResolver,
  allowWrites: boolean,
): McpServer {
  const mcp = new McpServer({ name: 'mcp-cloudflare', version: VERSION });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;
  const denyWrites = (action: string) =>
    err(
      `Denied: '${action}' is a write action and this server is read-only (CF_WRITES_ENABLED is not 'true'). No Cloudflare call was made.`,
    );

  server.registerTool(
    'cf_status',
    {
      description:
        "Report whether THIS tenant's Cloudflare token is configured on the hub (tenant slug, configured flag, zone pin and account filter if set, writes flag). Never returns the token. Read-only; makes no upstream call.",
      inputSchema: {},
    },
    async () => {
      const configured = resolver.hasCreds(slug);
      const c = configured ? resolver.credsFor(slug) : null;
      return ok(
        JSON.stringify({
          tenant: slug,
          configured,
          writesEnabled: allowWrites,
          zonePin: c?.zoneId ?? null,
          accountFilter: c?.accountId ?? null,
        }),
      );
    },
  );

  server.registerTool(
    'cf_verify_token',
    {
      description:
        "WHAT: Verify THIS tenant's Cloudflare API token status (active/expired metadata only). Never returns the secret. " +
        'WHEN to use: Confirm the hub holds a working token for this tenant before DNS work. If the verify endpoint is out of token scope, falls back to a zone-list smoke. Read-only.',
      inputSchema: {},
    },
    async () => {
      try {
        const creds = resolver.credsFor(slug);
        const lines = [`tenant: ${slug}`];
        try {
          const v = await cfVerifyToken(creds);
          lines.push(
            `tokenStatus: ${v.status ?? '?'}`,
            `tokenId: ${v.id ?? '?'}`,
            `expires_on: ${v.expires_on ?? '(none)'}`,
          );
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        } catch (e: any) {
          const zones = await listZones(creds);
          lines.push(
            `tokenStatus: ok-via-zones (verify endpoint unavailable: ${safeErr(e)})`,
            `zonesVisible: ${zones.length}`,
          );
          if (zones[0]) lines.push(`firstZone: ${zones[0].name} (${zones[0].id})`);
        }
        if (creds.accountId) lines.push(`accountId (config): ${creds.accountId}`);
        if (creds.zoneId) lines.push(`zoneId (pin): ${creds.zoneId}`);
        return ok(lines.join('\n'));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'cf_list_zones',
    {
      description:
        "WHAT: List Cloudflare zones visible to THIS tenant's API token (id, name, status). WHEN: discover zone ids before listing or changing DNS records. If a zone pin is configured, prefer that zone id. Read-only.",
      inputSchema: {},
    },
    async () => {
      try {
        const creds = resolver.credsFor(slug);
        const zones = await listZones(creds);
        if (zones.length === 0) return ok('(no zones)');
        return ok(
          zones
            .map(
              (z) =>
                `• ${z.name} id=${z.id} status=${z.status ?? '?'}${creds.zoneId && z.id === creds.zoneId ? ' [PIN]' : ''}`,
            )
            .join('\n'),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'cf_list_records',
    {
      description:
        'WHAT: List DNS records in a Cloudflare zone for THIS tenant (name, type, content, ttl, proxied, id). zone_id is a 32-character hex id and is optional if the tenant has a zone pin; other zone ids are rejected when pinned. Read-only.',
      inputSchema: {
        zone_id: z
          .string()
          .optional()
          .describe('Cloudflare zone id (32-character hex). Optional if tenant zone pin is set.'),
        name: z.string().optional().describe('Optional filter by DNS name'),
        type: z.string().optional().describe('Optional filter by record type'),
        max_items: z
          .number()
          .int()
          .min(1)
          .max(300)
          .optional()
          .describe('Max records to return (default 100)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const { zoneId, records } = await listRecords(resolver.credsFor(slug), a.zone_id, {
          name: a.name,
          type: a.type,
          maxItems: a.max_items ?? 100,
        });
        if (records.length === 0) return ok(`(no records in ${zoneId})`);
        return ok([`zone=${zoneId} count=${records.length}`, ...records.map(fmtRecord)].join('\n'));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'cf_get_record',
    {
      description:
        "WHAT: Fetch a single Cloudflare DNS record by record_id OR exact name+type within THIS tenant's zone. record_id and zone_id must be 32-character hex ids. zone_id optional when a zone pin is configured. Read-only.",
      inputSchema: {
        record_id: z.string().optional().describe('Cloudflare DNS record id (32-character hex)'),
        name: z.string().optional().describe('DNS name (e.g. www.example.com)'),
        type: z.string().optional().describe('Record type (A, AAAA, CNAME, TXT, MX, ...)'),
        zone_id: z.string().optional().describe('Zone id (32-character hex); optional if pin set'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const { zoneId, record } = await getRecord(resolver.credsFor(slug), {
          zoneId: a.zone_id,
          recordId: a.record_id,
          name: a.name,
          type: a.type,
        });
        return ok(
          record ? `zone=${zoneId}\n${fmtRecord(record)}` : `(no record found in ${zoneId})`,
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'cf_upsert_record',
    {
      description:
        'WHAT: Create or update a Cloudflare DNS record for THIS tenant. If record_id is set, PATCH; else match name+type (single hit -> update, none -> create). ' +
        'Never for NS/SOA; MX only with force=true; default types A, AAAA, CNAME, TXT; default proxied=false (DNS-only). Safety rules apply to the record being changed, not only the type in the request. zone_id and record_id must be 32-character hex ids. Write tier; refuses without calling Cloudflare when writes are disabled or a safety check fails.',
      inputSchema: {
        name: z.string().describe('DNS name to upsert'),
        type: z.string().describe('Record type (A/AAAA/CNAME/TXT; MX only with force=true)'),
        content: z.string().describe('Record content (IP, hostname, TXT string)'),
        ttl: z
          .number()
          .int()
          .min(1)
          .max(86400)
          .optional()
          .describe('TTL seconds (default 300; 1=auto on CF)'),
        proxied: z.boolean().optional().describe('Orange-cloud proxy (default false / DNS-only)'),
        zone_id: z.string().optional().describe('Zone id (32-character hex); optional if pin set'),
        record_id: z
          .string()
          .optional()
          .describe('Existing record id (32-character hex) to force update'),
        force: z.boolean().optional().describe('Required true to mutate protected types like MX'),
        comment: z.string().optional().describe('Optional CF record comment'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('cf_upsert_record');
      try {
        const result = await upsertRecord(resolver.credsFor(slug), {
          zoneId: a.zone_id,
          recordId: a.record_id,
          name: a.name,
          type: a.type,
          content: a.content,
          ttl: a.ttl,
          proxied: a.proxied,
          force: a.force,
          comment: a.comment,
        });
        audit(slug, 'cf_upsert_record', result.zoneId, result.record?.id ?? null, [
          'name',
          'type',
          'content',
          ...(a.ttl != null ? ['ttl'] : []),
          ...(a.proxied != null ? ['proxied'] : []),
        ]);
        return ok([`${result.action} zone=${result.zoneId}`, fmtRecord(result.record)].join('\n'));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'cf_delete_record',
    {
      description:
        'WHAT: Delete a Cloudflare DNS record for THIS tenant by record_id (preferred) or name+type[+content]. Never for NS/SOA; MX only with force=true. Safety rules apply to the record being changed; a caller-supplied type does not override the existing record type. zone_id and record_id must be 32-character hex ids. ' +
        'Destructive tier: the governed gateway requires an approval record before this call is forwarded. Fails closed without a Cloudflare call when writes are disabled.',
      inputSchema: {
        record_id: z
          .string()
          .optional()
          .describe('Cloudflare DNS record id (32-character hex, preferred)'),
        name: z.string().optional().describe('DNS name if resolving without id'),
        type: z.string().optional().describe('Record type if resolving without id'),
        content: z.string().optional().describe('Exact content to disambiguate multiple matches'),
        zone_id: z.string().optional().describe('Zone id (32-character hex); optional if pin set'),
        force: z.boolean().optional().describe('Required true to mutate protected types like MX'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('cf_delete_record');
      try {
        const result = await deleteRecord(resolver.credsFor(slug), {
          zoneId: a.zone_id,
          recordId: a.record_id,
          name: a.name,
          type: a.type,
          content: a.content,
          force: a.force,
        });
        audit(slug, 'cf_delete_record', result.zoneId, result.recordId, []);
        return ok(
          [
            `deleted zone=${result.zoneId} id=${result.recordId}`,
            result.record ? fmtRecord(result.record) : '(no snapshot)',
          ].join('\n'),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const allowWrites = env.CF_WRITES_ENABLED === 'true';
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
      service: 'mcp-cloudflare',
      version: VERSION,
      credentials: resolver.sourceDescription,
      writes: allowWrites,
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
      const server = buildMcpServer(slug, resolver, allowWrites);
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
          server: 'cloudflare',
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
  return { app, resolver, allowWrites, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, resolver, allowWrites, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'cloudflare',
        version: VERSION,
        port: PORT,
        credentials: resolver.sourceDescription,
        writes: allowWrites,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
