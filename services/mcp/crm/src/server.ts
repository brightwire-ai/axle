/**
 * mcp-crm: Axle MCP server package for Twenty CRM (per tenant module-twenty).
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the tenant token, enforces
 * tool policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed); this server maps
 * that slug to the tenant's Twenty API key and in-cluster API URL (credsFor) and nothing
 * else. Ported from the legacy hub mcp-crm 0.2.0 (agent-first generic CRUD): bearer/
 * SPOKE_TOKENS resolution replaced by the gateway header, TWENTY__<SLUG>__{URL,KEY} env
 * replaced by int--crm--<slug>--API_KEY plus CRM_URL_TEMPLATE (the tenant's
 * twenty-api:3000 Service); tools, Twenty client, error reshaping and write-mode policy
 * unchanged.
 *
 * Tools and tiers: tools.yaml (package contract, PRD 14): reads, create/update (write),
 * crm_delete_record (destructive: the gateway requires an approval). On top of the gateway
 * policy, MCP_CRM_WRITE_MODE none|safe|full (per tenant MCP_CRM_WRITE_MODE__<SLUG>) is
 * the coarse kill switch; default none.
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
import { renderCrmError, reshapeCrmError } from './errors.js';
import { findRecentDuplicate, noteKeyFilter, threadKeyFromTitle } from './notedupe.js';
import { formatQueryResponse, projectRecords } from './query.js';
import { type HumanIdentity, type ResolvedIdentity, TenantHeader } from './tenant-header.js';
import { credSourceFromEnv, NotConfiguredError, TenantResolver } from './tenants.js';
import {
  createObject,
  deleteObject,
  getObject,
  listObjectMetadata,
  listObjects,
  listObjectsPage,
  normalizeDepth,
  updateObject,
  validateObjectName,
  validateRecordId,
} from './twenty.js';
import { WriteModePolicy } from './writemode.js';

export const VERSION = '0.3.4';
export const TOOL_NAMES = [
  'crm_status',
  'crm_list_objects',
  'crm_query_records',
  'crm_get_record',
  'crm_create_record',
  'crm_update_record',
  'crm_delete_record',
  'crm_create_note',
  'crm_create_task',
] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
function clip(obj: unknown, max = 12000): string {
  return JSON.stringify(obj, null, 2).slice(0, max);
}
function safeErr(e: unknown): string {
  if (e instanceof NotConfiguredError) return e.message;
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').slice(0, 400);
}

/**
 * Structured error for WRITE handlers: reshape a Twenty error into a compact, field-pointed,
 * self-correctable JSON payload; on 400/422 enrich with the object's field names (best effort).
 */
async function writeErr(
  e: unknown,
  resolver: TenantResolver,
  slug: string,
  object: string | undefined,
) {
  if (e instanceof NotConfiguredError) return err(e.message);
  let knownFields: string[] | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const status = (e as any)?.message?.match?.(/HTTP (\d+)/)?.[1];
  if (object && (status === '400' || status === '422')) {
    try {
      const objs = await listObjectMetadata(resolver.credsFor(slug));
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const match = objs.find((o: any) => o?.namePlural === object || o?.nameSingular === object);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const fields = (match?.fields ?? []).map((f: any) => f?.name).filter(Boolean);
      if (fields.length) knownFields = fields;
    } catch {
      /* enrichment is best-effort */
    }
  }
  return err(renderCrmError(reshapeCrmError(e, { object, knownFields })));
}

type AuditMeta = {
  persona?: string | null;
  actorKind?: 'human' | 'autonomous';
  human?: HumanIdentity | null;
  requestId?: string | null;
};

/** One JSON line per mutation: who/what/which id and field KEYS, never values. */
function audit(
  slug: string,
  tool: string,
  object: string,
  id: string | null,
  dataKeys: string[],
  meta: AuditMeta = {},
) {
  const human = meta.human ?? null;
  console.log(
    JSON.stringify({
      type: 'mcp.mutation',
      server: 'crm',
      ts: new Date().toISOString(),
      tenant: slug,
      persona: meta.persona ?? undefined,
      actorKind: meta.actorKind ?? (human ? 'human' : 'autonomous'),
      humanSubject: human?.subject ?? undefined,
      humanEmail: human?.email ?? undefined,
      turnId: human?.turnId ?? undefined,
      requestId: meta.requestId ?? undefined,
      tool,
      object,
      id: id ?? undefined,
      fields: dataKeys.length ? dataKeys : undefined,
    }),
  );
}

export function buildMcpServer(
  slug: string,
  resolver: TenantResolver,
  writePolicy: WriteModePolicy,
  identity?: Partial<Pick<ResolvedIdentity, 'persona' | 'actorKind' | 'human' | 'requestId'>>,
): McpServer {
  const mcp = new McpServer({ name: 'mcp-crm', version: VERSION });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;
  const persona = identity?.persona ?? null;
  const human = identity?.human ?? null;
  const actorKind: 'human' | 'autonomous' = identity?.actorKind ?? (human ? 'human' : 'autonomous');
  const requestId = identity?.requestId ?? null;
  const auditMeta: AuditMeta = { persona, actorKind, human, requestId };
  const deny = (action: string) => {
    const mode = writePolicy.modeFor(slug);
    return err(
      `Denied: '${action}' requires a higher write mode (this tenant is '${mode}'; MCP_CRM_WRITE_MODE). ` +
        (action === 'delete'
          ? "Delete needs write mode 'full'."
          : "Create/update needs write mode 'safe' or 'full'.") +
        ' No data was modified.',
    );
  };

  server.registerTool(
    'crm_status',
    {
      description:
        "Report whether THIS tenant's CRM is configured on the hub (tenant slug, configured flag, write mode, upstream URL). Never returns the key. Read-only; makes no upstream call.",
      inputSchema: {},
    },
    async () => {
      const configured = resolver.hasCreds(slug);
      return ok(
        JSON.stringify({
          tenant: slug,
          persona,
          actorKind,
          configured,
          writeMode: writePolicy.modeFor(slug),
          apiUrl: configured ? resolver.credsFor(slug).apiUrl : null,
        }),
      );
    },
  );

  server.registerTool(
    'crm_list_objects',
    {
      description:
        "List the object types in THIS tenant's Twenty CRM and their fields (schema introspection, including custom objects/fields). Use this first to discover what objects and fields exist before querying or writing. Read-only.",
      inputSchema: {},
    },
    async () => {
      try {
        const objs = await listObjectMetadata(resolver.credsFor(slug));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const out = objs.map((o: any) => {
          const fields = (o?.fields ?? [])
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            .map((f: any) => `${f?.name}:${f?.type}`)
            .filter(Boolean)
            .join(', ');
          return `• ${o?.namePlural ?? o?.nameSingular ?? '(object)'}${fields ? ` — ${fields}` : ''}`;
        });
        return ok(out.join('\n') || '(no objects)');
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'crm_query_records',
    {
      description:
        "Query/list/filter MULTIPLE records of ANY object in THIS tenant's Twenty CRM (people, companies, opportunities, tasks, notes, custom objects). When you already have a record's UUID use crm_get_record. Read-only. Use crm_list_objects to discover object names and fields. " +
        'Server-side filter syntax (preferred for large collections): `field[op]:value`, e.g. `stage[eq]:NEW`, `name[ilike]:"%Acme%"`, `closeDate[gte]:"2026-01-01T00:00:00Z"`, comma-separated AND (`stage[neq]:LOST,closeDate[lte]:"2026-12-31"`), or `or(...)`. ' +
        'Free-text `search` matches case-insensitively across record values and returns empty results on a miss (never an unrelated record). ' +
        'Use `compact: true` (defaults depth to 0; on opportunities projects id, name, stage, amount, closeDate, owner/assignee/pointOfContact, and dated next-step fields without relation graphs) or `fields: [...]` to keep pages small, and page with `cursor` / `startingAfter` / `endingBefore`. ' +
        'Returns valid JSON `{ records, totalReturned, totalCount, hasMore, incomplete, clipped, nextCursor, pageInfo, depth, compact }` so callers always know when a page is incomplete or clipped.',
      inputSchema: {
        object: z
          .string()
          .min(1)
          .max(80)
          .describe("Object plural name, e.g. 'people', 'companies', 'opportunities'"),
        search: z
          .string()
          .max(500)
          .optional()
          .describe(
            'Case-insensitive free-text filter applied to record values (prefer `filter` for server-side filtering on large collections)',
          ),
        filter: z
          .string()
          .max(1000)
          .optional()
          .describe(
            'Twenty REST filter expression, e.g. `stage[eq]:NEW`, `name[ilike]:"%Acme%"`, `closeDate[gte]:"2026-01-01T00:00:00Z"`, or `stage[neq]:LOST,closeDate[lte]:"2026-12-31"`',
          ),
        orderBy: z
          .string()
          .regex(
            /^[A-Za-z][A-Za-z0-9]{0,63}\[(AscNullsFirst|AscNullsLast|DescNullsFirst|DescNullsLast)\](,[A-Za-z][A-Za-z0-9]{0,63}\[(AscNullsFirst|AscNullsLast|DescNullsFirst|DescNullsLast)\]){0,2}$/,
          )
          .optional()
          .describe(
            "Sort, e.g. 'updatedAt[DescNullsLast]' for the most recently changed first (up to 3 comma-separated fields)",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Max results per page (default 20, max 100)'),
        depth: z
          .number()
          .int()
          .min(0)
          .max(2)
          .optional()
          .describe(
            'Relation depth 0..2 (default 1; defaults to 0 when compact=true and depth is omitted)',
          ),
        compact: z
          .boolean()
          .optional()
          .describe(
            'Strip relation graphs and default depth=0 when depth is omitted; for opportunities returns compact audit fields (id, name, stage, amount, closeDate, owner/pointOfContact, next-step fields)',
          ),
        fields: z
          .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/))
          .min(1)
          .max(50)
          .optional()
          .describe('Optional list of top-level field names to return from each record'),
        cursor: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe(
            'Forward pagination cursor (alias for startingAfter; pass nextCursor from the previous page)',
          ),
        startingAfter: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe('Twenty REST starting_after cursor (fetches records after this cursor)'),
        endingBefore: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe('Twenty REST ending_before cursor (fetches records before this cursor)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const object = validateObjectName(a.object);
        if (a.cursor && a.startingAfter && a.cursor !== a.startingAfter) {
          return err(
            'Invalid pagination: cursor and startingAfter must not have different values.',
          );
        }
        const startingAfter: string | undefined = a.startingAfter ?? a.cursor;
        if (startingAfter && a.endingBefore) {
          return err(
            'Invalid pagination: pass either cursor/startingAfter or endingBefore, not both.',
          );
        }
        const compact = Boolean(a.compact);
        const depth = normalizeDepth(a.depth ?? (compact ? 0 : 1));
        const limit: number = a.limit ?? 20;
        const page = await listObjectsPage(resolver.credsFor(slug), object, {
          search: a.search,
          filter: a.filter,
          orderBy: a.orderBy,
          limit,
          depth,
          startingAfter,
          endingBefore: a.endingBefore,
        });
        const projected = projectRecords(page.records, object, {
          fields: a.fields,
          compact,
        });
        return ok(
          formatQueryResponse({
            records: projected,
            pageInfo: page.pageInfo,
            totalCount: page.totalCount,
            limit,
            depth,
            compact,
            fields: a.fields,
            startingAfter,
            endingBefore: a.endingBefore,
            searchTruncated: page.searchTruncated,
            searchTruncatedReason: page.searchTruncatedReason,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'crm_get_record',
    {
      description:
        "Fetch ONE record by its UUID from any object in THIS tenant's Twenty CRM (with related records). To search by criteria use crm_query_records. Read-only.",
      inputSchema: {
        object: z.string().min(1).max(80).describe("Object plural name, e.g. 'companies'"),
        id: z.string().min(1).max(64).describe('Record UUID'),
        depth: z.number().int().min(0).max(2).optional().describe('Relation depth (default 1)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const object = validateObjectName(a.object);
        const id = validateRecordId(a.id);
        return ok(
          clip(await getObject(resolver.credsFor(slug), object, id, { depth: a.depth ?? 1 })) ||
            '(not found)',
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'crm_create_record',
    {
      description:
        "Create a record in ANY object in THIS tenant's Twenty CRM (for notes/tasks prefer crm_create_note / crm_create_task, which handle bodyV2 markdown and target linking). `data` is the record's fields (crm_list_objects for the schema); currency uses amountMicros. Write tier.",
      inputSchema: {
        object: z.string().min(1).max(80).describe('Object plural name'),
        data: z.record(z.any()).describe('Field map for the new record'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!writePolicy.can(slug, 'create')) return deny('create');
      try {
        const object = validateObjectName(a.object);
        const created = await createObject(resolver.credsFor(slug), object, a.data ?? {});
        audit(
          slug,
          'crm_create_record',
          object,
          created?.id ?? null,
          Object.keys(a.data ?? {}),
          auditMeta,
        );
        return ok(`Created ${object} record (id: ${created?.id ?? '?'}).\n${clip(created, 4000)}`);
      } catch (e) {
        return await writeErr(e, resolver, slug, a.object);
      }
    },
  );

  server.registerTool(
    'crm_update_record',
    {
      description:
        "Update (partial/PATCH) a record by id in ANY object in THIS tenant's Twenty CRM. `data` contains only the fields to change. Write tier.",
      inputSchema: {
        object: z.string().min(1).max(80),
        id: z.string().min(1).max(64).describe('Record UUID'),
        data: z.record(z.any()).describe('Fields to update'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!writePolicy.can(slug, 'update')) return deny('update');
      try {
        const object = validateObjectName(a.object);
        const id = validateRecordId(a.id);
        const updated = await updateObject(resolver.credsFor(slug), object, id, a.data ?? {});
        audit(slug, 'crm_update_record', object, id, Object.keys(a.data ?? {}), auditMeta);
        return ok(`Updated ${object} ${id}.\n${clip(updated, 4000)}`);
      } catch (e) {
        return await writeErr(e, resolver, slug, a.object);
      }
    },
  );

  server.registerTool(
    'crm_delete_record',
    {
      description:
        "Delete a record by id from ANY object in THIS tenant's Twenty CRM. Irreversible. Destructive tier: the governed gateway requires an approval record before this call is forwarded; also needs write mode 'full'.",
      inputSchema: {
        object: z.string().min(1).max(80),
        id: z.string().min(1).max(64).describe('Record UUID to delete'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!writePolicy.can(slug, 'delete')) return deny('delete');
      try {
        const object = validateObjectName(a.object);
        const id = validateRecordId(a.id);
        await deleteObject(resolver.credsFor(slug), object, id);
        audit(slug, 'crm_delete_record', object, id, [], auditMeta);
        return ok(`Deleted ${object} ${id}.`);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  const linked = async (
    creds: ReturnType<TenantResolver['credsFor']>,
    targetObject: string,
    target: Record<string, unknown>,
  ): Promise<string> => {
    try {
      await createObject(creds, targetObject, target);
      return ' (linked)';
    } catch (le) {
      return ` (created, link failed: ${safeErr(le)})`;
    }
  };

  server.registerTool(
    'crm_create_note',
    {
      description:
        "Create a note in THIS tenant's Twenty CRM, optionally linked to a company/person. Handles Twenty's bodyV2 markdown and note-target linking. A title ending in a bracketed thread key (`... [<key>]`) is created at most once per 24 h: if a note with that key exists from the last 24 h, the existing note is returned and nothing is written (allowDuplicate overrides). Write tier.",
      inputSchema: {
        title: z.string().min(1).max(500),
        body: z.string().max(20000).optional().describe('Note body (markdown)'),
        companyId: z.string().max(64).optional(),
        personId: z.string().max(64).optional(),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe(
            'Write even when a note with the same trailing [thread key] exists from the last 24 h',
          ),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!writePolicy.can(slug, 'create')) return deny('create');
      try {
        const creds = resolver.credsFor(slug);
        const key = a.allowDuplicate ? null : threadKeyFromTitle(a.title);
        if (key) {
          const existing = await listObjects(creds, 'notes', {
            filter: noteKeyFilter(key),
            orderBy: 'createdAt[DescNullsLast]',
            limit: 5,
          });
          const dup = findRecentDuplicate(existing, key, Date.now());
          if (dup) {
            return ok(
              `Not created: a note for thread [${key}] already exists from the last 24 h ('${dup.title ?? ''}', id: ${dup.id ?? '?'}). One note per thread per day; pass allowDuplicate to write another.`,
            );
          }
        }
        const payload: Record<string, unknown> = { title: a.title };
        if (a.body) payload.bodyV2 = { markdown: a.body };
        const created = await createObject(creds, 'notes', payload);
        audit(
          slug,
          'crm_create_note',
          'notes',
          created?.id ?? null,
          Object.keys(payload),
          auditMeta,
        );
        let linkMsg = '';
        if (created?.id && (a.companyId || a.personId)) {
          const target: Record<string, unknown> = { noteId: created.id };
          if (a.companyId) target.companyId = a.companyId;
          if (a.personId) target.personId = a.personId;
          linkMsg = await linked(creds, 'noteTargets', target);
        }
        return ok(`Created note '${a.title}' (id: ${created?.id ?? '?'})${linkMsg}.`);
      } catch (e) {
        return await writeErr(e, resolver, slug, 'notes');
      }
    },
  );

  server.registerTool(
    'crm_create_task',
    {
      description:
        "Create a task in THIS tenant's Twenty CRM, optionally linked to a company/person. Write tier.",
      inputSchema: {
        title: z.string().min(1).max(500),
        body: z.string().max(20000).optional().describe('Task body (markdown)'),
        status: z
          .string()
          .max(40)
          .optional()
          .describe('Task status, e.g. TODO / IN_PROGRESS / DONE'),
        dueAt: z.string().max(40).optional().describe('Due date ISO-8601'),
        companyId: z.string().max(64).optional(),
        personId: z.string().max(64).optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!writePolicy.can(slug, 'create')) return deny('create');
      try {
        const creds = resolver.credsFor(slug);
        const payload: Record<string, unknown> = { title: a.title };
        if (a.body) payload.bodyV2 = { markdown: a.body };
        if (a.status) payload.status = a.status;
        if (a.dueAt) payload.dueAt = a.dueAt;
        const created = await createObject(creds, 'tasks', payload);
        audit(
          slug,
          'crm_create_task',
          'tasks',
          created?.id ?? null,
          Object.keys(payload),
          auditMeta,
        );
        let linkMsg = '';
        if (created?.id && (a.companyId || a.personId)) {
          const target: Record<string, unknown> = { taskId: created.id };
          if (a.companyId) target.companyId = a.companyId;
          if (a.personId) target.personId = a.personId;
          linkMsg = await linked(creds, 'taskTargets', target);
        }
        return ok(`Created task '${a.title}' (id: ${created?.id ?? '?'})${linkMsg}.`);
      } catch (e) {
        return await writeErr(e, resolver, slug, 'tasks');
      }
    },
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const resolver = new TenantResolver(credSourceFromEnv(env), env.CRM_URL_TEMPLATE);
  const writePolicy = new WriteModePolicy(env);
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
      service: 'mcp-crm',
      version: VERSION,
      credentials: resolver.sourceDescription,
      writeMode: writePolicy.modeFor('-'),
      verifyingGatewaySignature: tenantHeader.verifying,
    }),
  );

  const mcpHandler = async (req: Request, res: Response) => {
    const identity = tenantHeader.resolveIdentity(req.headers);
    const slug = identity?.slug ?? null;
    if (!identity || !slug) {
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
      const server = buildMcpServer(slug, resolver, writePolicy, identity);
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
          server: 'crm',
          tenant: slug,
          persona: identity.persona ?? undefined,
          actorKind: identity.actorKind,
          humanSubject: identity.human?.subject ?? undefined,
          humanEmail: identity.human?.email ?? undefined,
          turnId: identity.human?.turnId ?? undefined,
          requestId: identity.requestId ?? undefined,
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
  return { app, resolver, writePolicy, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, resolver, writePolicy, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'crm',
        version: VERSION,
        port: PORT,
        credentials: resolver.sourceDescription,
        writeMode: writePolicy.modeFor('-'),
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
