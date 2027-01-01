import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { z } from 'zod';
import { publishCompatToolSchemas } from './compat-json-schema.js';
import {
  getOfflineReference,
  searchOfflineShapes,
  validateAndRepairDrawioXml,
} from './hardening.js';
import { TenantHeader } from './tenant-header.js';

export const TOOL_NAMES = [
  'drawio_get_reference',
  'drawio_search_shapes',
  'drawio_validate_and_repair',
];

export const searchShapesSchema = z.object({
  query: z.string().max(120).default(''),
  limit: z.number().int().min(1).max(20).default(8),
});

export function buildMcpServer(): McpServer {
  const server = new McpServer({ name: 'mcp-drawio', version: '0.1.0' });
  publishCompatToolSchemas(server);
  server.registerTool(
    'drawio_get_reference',
    {
      description:
        'Return bundled offline draw.io XML or Mermaid authoring reference docs (Apache-2.0 @drawio/mcp). Zero network egress.',
      inputSchema: {
        topic: z
          .enum(['xml-essentials', 'xml-reference', 'mermaid-reference'])
          .default('xml-essentials'),
      },
    },
    async ({ topic }) => ({
      content: [{ type: 'text', text: getOfflineReference(topic) }],
    }),
  );

  server.registerTool(
    'drawio_search_shapes',
    {
      description: 'Search the bundled offline draw.io shape style catalog. Zero network egress.',
      inputSchema: searchShapesSchema.shape,
    },
    async ({ query, limit }) => ({
      content: [{ type: 'text', text: JSON.stringify(searchOfflineShapes(query, limit)) }],
    }),
  );

  server.registerTool(
    'drawio_validate_and_repair',
    {
      description:
        'Validate and repair draw.io mxfile/mxGraphModel XML offline with N6 hardening (refuses DTD/XXE, active HTML, external URLs, depth > 32, > 1 MiB, compression bombs).',
      inputSchema: {
        xml: z.string().min(1),
      },
    },
    async ({ xml }) => {
      try {
        const result = validateAndRepairDrawioXml(xml);
        return {
          isError: !result.ok,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : 'draw.io XML validation failed',
            },
          ],
        };
      }
    },
  );
  return server;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const publicKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : env.AXLE_TENANT_PUBLIC_KEY;
  if (!publicKey) throw new Error('AXLE_TENANT_PUBLIC_KEY is required');
  const identity = new TenantHeader({ publicKeyPem: publicKey });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  app.get('/healthz', (_req, res) =>
    res.json({
      ok: true,
      service: 'mcp-drawio',
      offline: env.DRAWIO_ICON_SERVICE_URL === 'off',
    }),
  );

  app.post('/mcp', async (req, res) => {
    const caller = identity.resolve(req.headers);
    if (!caller) {
      res.status(401).json({ error: 'Invalid gateway identity' });
      return;
    }

    const server = buildMcpServer();

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ error: 'draw.io MCP request failed' });
    }
  });

  app.get('/mcp', (_req, res) => res.sendStatus(405));
  app.delete('/mcp', (_req, res) => res.sendStatus(405));
  return { app };
}

if (process.argv[1]?.endsWith('server.js')) {
  createApp().app.listen(Number(process.env.PORT ?? 8080));
}
