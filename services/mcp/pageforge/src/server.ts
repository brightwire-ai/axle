import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { z } from 'zod';
import {
  ControlApiClient,
  extractPreviewPngBase64,
  loadControlApiOptions,
  PageforgeConfigError,
  PageforgeHttpError,
  PageforgeValidationError,
  scrubText,
  stripBase64Fields,
} from './control-client.js';
import { DEFAULT_MCP_DRAWIO_URL, DrawioClient } from './drawio-client.js';
import { extractDefectCodes, isRenderFailure, normalizeAssetKey, RenderFixCap } from './fix-cap.js';
import { extractDrawioAuthHeaders, TenantHeader } from './tenant-header.js';

export const TOOL_NAMES = [
  // Read (8)
  'pageforge_list_folders',
  'pageforge_list_assets',
  'pageforge_resolve_url',
  'pageforge_diagram_read',
  'pageforge_mermaid_read',
  'pageforge_drawio_reference',
  'pageforge_drawio_search_shapes',
  'pageforge_drawio_validate',
  // Write (6)
  'pageforge_create_folder',
  'pageforge_move_asset',
  'pageforge_diagram_render',
  'pageforge_diagram_save',
  'pageforge_mermaid_render',
  'pageforge_mermaid_save',
] as const;

export interface AppDeps {
  controlClient?: ControlApiClient;
  drawioClient?: DrawioClient;
  fixCap?: RenderFixCap;
}

type ToolTextResult = {
  isError?: boolean;
  content: Array<
    { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }
  >;
};

function jsonResult(value: unknown, isError = false): ToolTextResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}

function formatError(err: unknown): ToolTextResult {
  if (err instanceof PageforgeHttpError) {
    const payload: Record<string, unknown> = {
      error: err.message,
      status: err.status,
      ...(err.code ? { code: err.code } : {}),
      ...(err.currentRevId ? { currentRevId: err.currentRevId } : {}),
      ...(err.savedRevId ? { savedRevId: err.savedRevId } : {}),
      ...(err.details ? { details: err.details } : {}),
    };
    return jsonResult(payload, true);
  }
  if (err instanceof PageforgeValidationError) {
    return jsonResult({ error: err.message, code: 'validation_error' }, true);
  }
  if (err instanceof PageforgeConfigError) {
    return jsonResult({ error: err.message, code: 'not_configured' }, true);
  }
  const msg = err instanceof Error ? err.message : 'PageForge MCP tool failed';
  return jsonResult({ error: scrubText(msg, 400) }, true);
}

function buildRenderResponse(
  tenant: string,
  assetKey: string,
  reply: unknown,
  fixCap: RenderFixCap,
): ToolTextResult {
  const pngBase64 = extractPreviewPngBase64(reply);
  const stripped = stripBase64Fields(reply);
  const rec =
    stripped && typeof stripped === 'object' && !Array.isArray(stripped)
      ? (stripped as Record<string, unknown>)
      : {};
  const summary = rec.summary ?? null;
  const checks = rec.checks ?? null;
  const failed = isRenderFailure(summary, checks);
  const outcome = failed
    ? fixCap.recordFailure(tenant, assetKey, extractDefectCodes(summary, checks))
    : fixCap.recordPass(tenant, assetKey);

  const textPayload: Record<string, unknown> = {
    ...rec,
    summary,
    checks,
    assetKey,
    iteration: outcome.iteration,
    maxIterations: outcome.maxIterations,
    verdict: outcome.verdict,
    ...(outcome.defectCodes.length > 0 ? { defectCodes: outcome.defectCodes } : {}),
  };

  const content: ToolTextResult['content'] = [{ type: 'text', text: JSON.stringify(textPayload) }];
  if (pngBase64) {
    content.push({ type: 'image', mimeType: 'image/png', data: pngBase64 });
  }
  return { content };
}

function escalationResult(decision: {
  verdict: 'ESCALATE';
  iteration: number;
  maxIterations: number;
  assetKey: string;
  defectCodes: string[];
}): ToolTextResult {
  return jsonResult(
    {
      verdict: decision.verdict,
      iteration: decision.iteration,
      maxIterations: decision.maxIterations,
      assetKey: decision.assetKey,
      defectCodes: decision.defectCodes,
      message: `Render fix cap reached (${decision.maxIterations} consecutive failures); stop retrying and escalate to the user with the last defects.`,
    },
    true,
  );
}

export function createApp(env: NodeJS.ProcessEnv = process.env, deps: AppDeps = {}) {
  const publicKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : env.AXLE_TENANT_PUBLIC_KEY;
  if (!publicKey) throw new Error('AXLE_TENANT_PUBLIC_KEY is required');

  const identity = new TenantHeader({ publicKeyPem: publicKey });
  const control = deps.controlClient ?? new ControlApiClient(loadControlApiOptions(env));
  const drawio =
    deps.drawioClient ??
    new DrawioClient({ url: (env.MCP_DRAWIO_URL ?? DEFAULT_MCP_DRAWIO_URL).trim() });
  const fixCap = deps.fixCap ?? new RenderFixCap();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4mb' }));

  app.get('/healthz', (_req, res) =>
    res.json({
      ok: true,
      service: 'mcp-pageforge',
      controlConfigured: control.configured,
    }),
  );

  app.post('/mcp', async (req, res) => {
    const caller = identity.resolve(req.headers);
    if (!caller) {
      res.status(401).json({ error: 'Invalid gateway identity' });
      return;
    }
    const drawioAuthHeaders = extractDrawioAuthHeaders(req.headers);

    const server = new McpServer({ name: 'mcp-pageforge', version: '0.1.0' });

    // --- Read tools (8) ---

    server.registerTool(
      'pageforge_list_folders',
      {
        description: 'List PageForge folders for the current tenant.',
        inputSchema: {},
      },
      async () => {
        try {
          return jsonResult(await control.listFolders(caller));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_list_assets',
      {
        description: 'List PageForge diagrams and Mermaid assets for the current tenant.',
        inputSchema: {
          folderId: z.string().max(64).optional(),
          kind: z.enum(['diagrams', 'mermaid']).optional(),
          q: z.string().max(120).optional(),
        },
      },
      async (args) => {
        try {
          return jsonResult(await control.listAssets(caller, args));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_resolve_url',
      {
        description: 'Resolve a Pulse /pageforge/<kind>/<id> URL or path to its asset id and kind.',
        inputSchema: {
          url: z.string().min(1).max(1024),
        },
      },
      async ({ url }) => {
        try {
          return jsonResult(await control.resolveUrl(caller, url));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_diagram_read',
      {
        description: 'Read a PageForge draw.io diagram metadata, optimistic-lock version, and XML.',
        inputSchema: {
          id: z.string().min(3).max(64),
        },
      },
      async ({ id }) => {
        try {
          return jsonResult(await control.readDiagram(caller, id));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_mermaid_read',
      {
        description:
          'Read a PageForge Mermaid asset metadata, optimistic-lock version, and source.',
        inputSchema: {
          id: z.string().min(3).max(64),
        },
      },
      async ({ id }) => {
        try {
          return jsonResult(await control.readMermaid(caller, id));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_drawio_reference',
      {
        description:
          'Return bundled offline draw.io XML or Mermaid authoring reference docs via internal zero-egress mcp-drawio.',
        inputSchema: {
          topic: z
            .enum(['xml-essentials', 'xml-reference', 'mermaid-reference'])
            .default('xml-essentials'),
        },
      },
      async ({ topic }) => {
        try {
          const out = await drawio.getReference(topic, drawioAuthHeaders);
          return { isError: out.isError, content: [{ type: 'text', text: out.text }] };
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_drawio_search_shapes',
      {
        description:
          'Search the bundled offline draw.io shape style catalog via internal zero-egress mcp-drawio.',
        inputSchema: {
          query: z.string().max(120).default(''),
          limit: z.number().int().min(1).max(20).default(8),
        },
      },
      async ({ query, limit }) => {
        try {
          const out = await drawio.searchShapes(query, limit, drawioAuthHeaders);
          return { isError: out.isError, content: [{ type: 'text', text: out.text }] };
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_drawio_validate',
      {
        description:
          'Validate and repair draw.io XML offline with N6 hardening via internal zero-egress mcp-drawio.',
        inputSchema: {
          xml: z.string().min(1),
        },
      },
      async ({ xml }) => {
        try {
          const out = await drawio.validateAndRepair(xml, drawioAuthHeaders);
          return { isError: out.isError, content: [{ type: 'text', text: out.text }] };
        } catch (err) {
          return formatError(err);
        }
      },
    );

    // --- Write tools (6) ---

    server.registerTool(
      'pageforge_create_folder',
      {
        description: 'Create a folder in PageForge for the current tenant.',
        inputSchema: {
          name: z.string().min(1).max(120),
          parentId: z.string().max(64).optional(),
        },
      },
      async (args) => {
        try {
          return jsonResult(await control.createFolder(caller, args));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_move_asset',
      {
        description: 'Move a PageForge diagram or Mermaid asset to another folder.',
        inputSchema: {
          kind: z.enum(['diagrams', 'mermaid']),
          id: z.string().min(3).max(64),
          folderId: z.string().min(1).max(64),
          expectedVersion: z.string().max(256).optional(),
        },
      },
      async (args) => {
        try {
          return jsonResult(await control.moveAsset(caller, args));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_diagram_render',
      {
        description:
          'Render draw.io XML via Control API, return compact geometry checks plus a native PNG preview image, and enforce the 3-iteration consecutive-failure cap.',
        inputSchema: {
          xml: z.string().min(1),
          id: z.string().max(64).optional(),
          assetKey: z.string().max(80).optional(),
          format: z.enum(['png', 'svg']).default('png'),
          scale: z.union([z.literal(1), z.literal(2)]).default(2),
          background: z.enum(['white', 'transparent']).optional(),
          pageIndex: z.number().int().min(0).max(19).optional(),
          maxEdge: z.number().int().min(256).max(4096).optional(),
          maxNodes: z.number().int().min(1).max(200).optional(),
        },
      },
      async (args) => {
        const assetKey = normalizeAssetKey('diagrams', args.assetKey ?? args.id);
        const gate = fixCap.check(caller.slug, assetKey);
        if (gate.blocked) return escalationResult(gate);
        try {
          const reply = await control.renderDrawio(caller, {
            xml: args.xml,
            format: args.format,
            scale: args.scale,
            background: args.background,
            pageIndex: args.pageIndex,
            maxEdge: args.maxEdge,
            maxNodes: args.maxNodes,
          });
          return buildRenderResponse(caller.slug, assetKey, reply, fixCap);
        } catch (err) {
          if (err instanceof PageforgeHttpError && err.status === 422) {
            const outcome = fixCap.recordFailure(caller.slug, assetKey, [
              err.code ?? 'render_error',
            ]);
            return jsonResult(
              {
                error: err.message,
                status: err.status,
                code: err.code ?? 'render_error',
                assetKey,
                iteration: outcome.iteration,
                maxIterations: outcome.maxIterations,
                verdict: outcome.verdict,
                defectCodes: outcome.defectCodes,
                ...(err.details ? { details: err.details } : {}),
              },
              true,
            );
          }
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_diagram_save',
      {
        description:
          'Create or atomically update a PageForge draw.io diagram. Supply expectedVersion when updating an existing id; HTTP 409 conflicts return code, currentRevId, and savedRevId.',
        inputSchema: {
          id: z.string().min(3).max(64).optional(),
          xml: z.string().min(1),
          title: z.string().max(120).optional(),
          folderId: z.string().max(64).optional(),
          expectedVersion: z.string().max(256).optional(),
          pngBase64: z.string().optional(),
          note: z.string().max(200).optional(),
          allowUnverifiedDraft: z.boolean().optional(),
        },
      },
      async (args) => {
        try {
          return jsonResult(await control.saveDiagram(caller, args));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_mermaid_render',
      {
        description:
          'Render Mermaid source via Control API, return compact geometry checks plus a native PNG preview image, and enforce the 3-iteration consecutive-failure cap.',
        inputSchema: {
          source: z.string().min(1),
          id: z.string().max(64).optional(),
          assetKey: z.string().max(80).optional(),
          format: z.enum(['png', 'svg']).default('png'),
          scale: z.union([z.literal(1), z.literal(2)]).default(2),
          theme: z.enum(['default', 'neutral', 'brand']).optional(),
        },
      },
      async (args) => {
        const assetKey = normalizeAssetKey('mermaid', args.assetKey ?? args.id);
        const gate = fixCap.check(caller.slug, assetKey);
        if (gate.blocked) return escalationResult(gate);
        try {
          const reply = await control.renderMermaid(caller, {
            source: args.source,
            format: args.format,
            scale: args.scale,
            theme: args.theme,
          });
          return buildRenderResponse(caller.slug, assetKey, reply, fixCap);
        } catch (err) {
          if (err instanceof PageforgeHttpError && err.status === 422) {
            const outcome = fixCap.recordFailure(caller.slug, assetKey, [
              err.code ?? 'render_error',
            ]);
            return jsonResult(
              {
                error: err.message,
                status: err.status,
                code: err.code ?? 'render_error',
                assetKey,
                iteration: outcome.iteration,
                maxIterations: outcome.maxIterations,
                verdict: outcome.verdict,
                defectCodes: outcome.defectCodes,
                ...(err.details ? { details: err.details } : {}),
              },
              true,
            );
          }
          return formatError(err);
        }
      },
    );

    server.registerTool(
      'pageforge_mermaid_save',
      {
        description:
          'Create or atomically update a PageForge Mermaid asset. Supply expectedVersion when updating an existing id; HTTP 409 conflicts return code, currentRevId, and savedRevId.',
        inputSchema: {
          id: z.string().min(3).max(64).optional(),
          source: z.string().min(1),
          title: z.string().max(120).optional(),
          folderId: z.string().max(64).optional(),
          expectedVersion: z.string().max(256).optional(),
          pngBase64: z.string().optional(),
          svg: z.string().optional(),
          note: z.string().max(200).optional(),
          allowUnverifiedDraft: z.boolean().optional(),
        },
      },
      async (args) => {
        try {
          return jsonResult(await control.saveMermaid(caller, args));
        } catch (err) {
          return formatError(err);
        }
      },
    );

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: 'PageForge MCP request failed' });
    }
  });

  app.get('/mcp', (_req, res) => res.sendStatus(405));
  app.delete('/mcp', (_req, res) => res.sendStatus(405));
  return { app };
}

if (process.argv[1]?.endsWith('server.js')) {
  createApp().app.listen(Number(process.env.PORT ?? 8080));
}
