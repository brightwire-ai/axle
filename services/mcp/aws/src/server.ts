/**
 * mcp-aws: Axle MCP server package for AWS, per tenant.
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the tenant token, enforces
 * tool policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed); this server maps
 * that slug to the tenant's credentials (credsFor) and nothing else. Ported from the
 * legacy hub mcp-aws: bearer/SPOKE_TOKENS resolution replaced by the gateway header,
 * AWS__<SLUG>__* env replaced by int--aws--<slug>--<KEY> read at request time;
 * tools and client unchanged. Route53 safety rules (never NS/SOA, MX and mail-authentication records need force, zone pin) unchanged; aws_route53_delete_record is destructive.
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
import { stsGetCallerIdentity } from './aws.js';
import {
  deleteRecord,
  getRecord,
  listHostedZones,
  listResourceRecordSets,
  Route53SafetyError,
  upsertRecord,
} from './route53.js';
import { TenantHeader } from './tenant-header.js';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { credSourceFromEnv, NotConfiguredError, TenantResolver } from './tenants.js';

export const VERSION = '0.2.0';
export const TOOL_NAMES = [
  'aws_status',
  'aws_sts_whoami',
  'aws_route53_list_zones',
  'aws_route53_list_records',
  'aws_route53_get_record',
  'aws_route53_upsert_record',
  'aws_route53_delete_record',
] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

function fmtRecord(r: {
  Name?: string;
  Type?: string;
  TTL?: number;
  ResourceRecords?: { Value?: string }[];
  AliasTarget?: { DNSName?: string; HostedZoneId?: string };
}): string {
  const name = r.Name ?? '?';
  const type = r.Type ?? '?';
  if (r.AliasTarget?.DNSName) {
    return `• ${name} ${type} ALIAS → ${r.AliasTarget.DNSName} (zone ${r.AliasTarget.HostedZoneId ?? '?'})`;
  }
  const vals = (r.ResourceRecords ?? []).map((x) => x.Value ?? '').filter(Boolean);
  const ttl = r.TTL != null ? ` ttl=${r.TTL}` : '';
  return `• ${name} ${type}${ttl} [${vals.join(' | ') || '(no values)'}]`;
}

export function buildMcpServer(
  slug: string,
  resolver: TenantResolver,
  allowWrites: boolean,
): McpServer {
  const WRITES_ENABLED = allowWrites;
  const mcp = new McpServer({ name: 'mcp-aws', version: VERSION });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;

  server.registerTool(
    'aws_status',
    {
      description:
        "Report whether THIS tenant's AWS is configured on the hub (tenant slug, configured flag, writes flag, zone pin). Never returns secrets. Read-only; makes no upstream call.",
      inputSchema: {},
    },
    async () =>
      ok(
        JSON.stringify({
          tenant: slug,
          configured: resolver.hasCreds(slug),
          writesEnabled: allowWrites,
          zonePin: resolver.hasCreds(slug)
            ? (resolver.credsFor(slug).route53HostedZoneId ?? null)
            : null,
          server: 'aws',
          version: VERSION,
        }),
      ),
  );

  server.registerTool(
    'aws_sts_whoami',
    {
      description:
        "WHAT: Call AWS STS GetCallerIdentity for THIS spoke's tenant AWS credentials and return account id, ARN, and user id only. " +
        'WHEN to use: To verify which AWS principal the hub is using for this tenant, debug auth, or confirm account before DNS changes. ' +
        'WHEN NOT: Do not use to retrieve secrets, access keys, or session tokens — those are never returned. Not a general IAM inventory tool.',
      inputSchema: {},
    },
    async () => {
      try {
        const creds = resolver.credsFor(slug);
        const id = await stsGetCallerIdentity(creds);
        const lines = [
          `tenant: ${slug}`,
          `account: ${id.account ?? '?'}`,
          `arn: ${id.arn ?? '?'}`,
          `userId: ${id.userId ?? '?'}`,
          `region: ${creds.region}`,
        ];
        if (creds.route53HostedZoneId) {
          lines.push(`route53HostedZoneId (pin): ${creds.route53HostedZoneId}`);
        }
        return ok(lines.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'aws_route53_list_zones',
    {
      description:
        "WHAT: List Route 53 hosted zones visible to THIS spoke's AWS credentials (id, name, private/public, record count). " +
        'WHEN to use: Discover zone ids before listing or changing records; confirm the tenant can see the expected domain. ' +
        'WHEN NOT: Do not use for record-level inventory (use aws_route53_list_records). Does not mutate DNS. ' +
        'If a zone pin is configured, prefer that zone id for subsequent tools.',
      inputSchema: {},
    },
    async () => {
      try {
        const creds = resolver.credsFor(slug);
        const zones = await listHostedZones(creds);
        if (zones.length === 0) return ok('(no hosted zones)');
        const pin = creds.route53HostedZoneId;
        const out = zones.map((z) => {
          const id = (z.Id ?? '').replace(/^\/hostedzone\//, '');
          const name = z.Name ?? '?';
          const priv = z.Config?.PrivateZone ? 'private' : 'public';
          const count =
            z.ResourceRecordSetCount != null ? ` rrsets=${z.ResourceRecordSetCount}` : '';
          const pinned = pin && id === pin.replace(/^\/hostedzone\//, '') ? ' [PIN]' : '';
          return `• ${name} id=${id} ${priv}${count}${pinned}`;
        });
        return ok(out.join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'aws_route53_list_records',
    {
      description:
        'WHAT: List resource record sets in a Route 53 hosted zone for THIS spoke (name, type, TTL, values or alias). ' +
        'WHEN to use: Inventory DNS before Ghost BYO cutover, audit apex/www/TXT, or find a record to upsert/delete. ' +
        'WHEN NOT: Do not use to change DNS (use upsert/delete). Prefer aws_route53_get_record when you know name+type. ' +
        'hosted_zone_id is optional if the tenant has ROUTE53_HOSTED_ZONE_ID pin; other zone ids are rejected when pinned.',
      inputSchema: {
        hosted_zone_id: z
          .string()
          .optional()
          .describe('Hosted zone id (Z…). Optional if tenant zone pin is set.'),
        start_record_name: z.string().optional().describe('Optional start name for pagination'),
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
        const creds = resolver.credsFor(slug);
        const { hostedZoneId, records } = await listResourceRecordSets(creds, a.hosted_zone_id, {
          startRecordName: a.start_record_name,
          maxItems: a.max_items ?? 100,
        });
        if (records.length === 0) return ok(`(no records in ${hostedZoneId})`);
        const header = `zone=${hostedZoneId} count=${records.length}`;
        return ok([header, ...records.map(fmtRecord)].join('\n'));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'aws_route53_get_record',
    {
      description:
        "WHAT: Fetch a single Route 53 record set by exact name and type within THIS spoke's zone. " +
        'WHEN to use: Check current A/AAAA/CNAME/TXT value before upsert, verify a change, or confirm absence. ' +
        'WHEN NOT: Do not use for bulk inventory (list_records) or mutations. ' +
        'hosted_zone_id optional when zone pin is configured.',
      inputSchema: {
        name: z.string().describe('DNS name (e.g. www.example.com or www.example.com.)'),
        type: z.string().describe('Record type (A, AAAA, CNAME, TXT, MX, …)'),
        hosted_zone_id: z
          .string()
          .optional()
          .describe('Hosted zone id (Z…). Optional if tenant zone pin is set.'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = resolver.credsFor(slug);
        const { hostedZoneId, record } = await getRecord(creds, {
          hostedZoneId: a.hosted_zone_id,
          name: a.name,
          type: a.type,
        });
        if (!record) {
          return ok(`(no ${String(a.type).toUpperCase()} record for ${a.name} in ${hostedZoneId})`);
        }
        return ok(`zone=${hostedZoneId}\n${fmtRecord(record)}`);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'aws_route53_upsert_record',
    {
      description:
        "WHAT: UPSERT a Route 53 resource record set (create or replace) for THIS spoke's AWS account. " +
        'WHEN to use: Point A/AAAA/CNAME/TXT at a new target after hub cert/ingress readiness (e.g. Ghost BYO DNS). ' +
        'WHEN NOT: Never for NS/SOA. Do not touch MX or mail-authentication records unless force=true. ' +
        'Replacing a multi-value TXT set requires expected_values matching the current values; fetch with aws_route53_get_record first. ' +
        'Requires AWS_WRITES_ENABLED=true on the server. Default types only: A, AAAA, CNAME, TXT. ' +
        'Refuse if writes disabled or safety checks fail — no partial AWS call.',
      inputSchema: {
        name: z.string().describe('DNS name to upsert'),
        type: z
          .string()
          .describe(
            'Record type (A/AAAA/CNAME/TXT; MX and mail-authentication records only with force=true)',
          ),
        values: z
          .array(z.string())
          .min(1)
          .describe('Record values (e.g. IP, hostname, TXT string)'),
        expected_values: z
          .array(z.string())
          .optional()
          .describe(
            'Current TXT values (order-insensitive). Required when replacing a multi-value TXT set.',
          ),
        ttl: z.number().int().min(0).max(86400).optional().describe('TTL seconds (default 300)'),
        hosted_zone_id: z.string().optional().describe('Hosted zone id; optional if pin set'),
        force: z
          .boolean()
          .optional()
          .describe('Required true to mutate MX or mail-authentication records'),
        comment: z.string().optional().describe('Optional change batch comment'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        if (!WRITES_ENABLED) {
          return err(
            'AWS writes disabled (AWS_WRITES_ENABLED!=true); refusing upsert without calling AWS',
          );
        }
        const creds = resolver.credsFor(slug);
        const result = await upsertRecord(creds, {
          hostedZoneId: a.hosted_zone_id,
          name: a.name,
          type: a.type,
          values: a.values,
          expected_values: a.expected_values,
          ttl: a.ttl,
          force: a.force,
          comment: a.comment,
        });
        const changeId = result.change?.Id ?? '(no change id)';
        const status = result.change?.Status ?? '?';
        return ok(
          [
            `upserted zone=${result.hostedZoneId}`,
            fmtRecord(result.record),
            `changeId=${changeId} status=${status}`,
          ].join('\n'),
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        if (e instanceof Route53SafetyError) return err(e.message);
        return err(e?.message ?? String(e));
      }
    },
  );

  server.registerTool(
    'aws_route53_delete_record',
    {
      description:
        'WHAT: DELETE a Route 53 resource record set for THIS spoke. Requires exact name, type, and values matching the existing set. ' +
        'WHEN to use: Remove a probe TXT, old CNAME, or superseded A record after cutover verification. ' +
        'WHEN NOT: Never for NS/SOA. Do not delete MX or mail-authentication records unless force=true. Do not guess values — fetch with get_record first. ' +
        'Requires AWS_WRITES_ENABLED=true. Fails closed if writes disabled (no AWS call).',
      inputSchema: {
        name: z.string().describe('DNS name to delete'),
        type: z
          .string()
          .describe(
            'Record type (A/AAAA/CNAME/TXT; MX and mail-authentication records only with force=true)',
          ),
        values: z
          .array(z.string())
          .min(1)
          .describe('Exact values of the existing record set (required by Route 53 DELETE)'),
        ttl: z
          .number()
          .int()
          .min(0)
          .max(86400)
          .optional()
          .describe('TTL of the existing set (default 300; must match for DELETE)'),
        hosted_zone_id: z.string().optional().describe('Hosted zone id; optional if pin set'),
        force: z
          .boolean()
          .optional()
          .describe('Required true to mutate MX or mail-authentication records'),
        comment: z.string().optional().describe('Optional change batch comment'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        if (!WRITES_ENABLED) {
          return err(
            'AWS writes disabled (AWS_WRITES_ENABLED!=true); refusing delete without calling AWS',
          );
        }
        const creds = resolver.credsFor(slug);
        const result = await deleteRecord(creds, {
          hostedZoneId: a.hosted_zone_id,
          name: a.name,
          type: a.type,
          values: a.values,
          ttl: a.ttl,
          force: a.force,
          comment: a.comment,
        });
        const changeId = result.change?.Id ?? '(no change id)';
        const status = result.change?.Status ?? '?';
        return ok(
          [
            `deleted zone=${result.hostedZoneId}`,
            fmtRecord(result.record),
            `changeId=${changeId} status=${status}`,
          ].join('\n'),
        );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      } catch (e: any) {
        if (e instanceof Route53SafetyError) return err(e.message);
        return err(e?.message ?? String(e));
      }
    },
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const allowWrites = env.AWS_WRITES_ENABLED === 'true';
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
      service: 'mcp-aws',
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
          server: 'aws',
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
  return { app, resolver, tenantHeader, allowWrites };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, resolver, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'aws',
        version: VERSION,
        port: PORT,
        credentials: resolver.sourceDescription,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
