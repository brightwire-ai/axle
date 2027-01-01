import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { publishCompatToolSchemas } from './compat-json-schema.js';
import { SignClient, schemas, type ToolName, TransferError } from './sign.js';
import { TenantHeader } from './tenant-header.js';
import { credSourceFromEnv, TenantResolver } from './tenants.js';

const descriptions: Record<ToolName, string> = {
  sign_list_documents: "List this tenant's Sign documents. Read-only; no signing URLs or tokens.",
  sign_get_document:
    'Read document id, title, status, recipients and fields. No tokens or signing URLs.',
  sign_get_status: 'Read document id and status only.',
  sign_create_document:
    'Create ONE draft using driveFileId (server-side lossless binary transfer) or pdfBase64 plus original sourceSha256. Stored bytes are verified with SHA-256. Requires human confirmation of PDF, title and exact recipients. Never automatically retry.',
  sign_replace_pdf:
    'Replace the PDF of one confirmed existing DRAFT. Use driveFileId or pdfBase64 plus original sourceSha256; returns source/stored hashes. Preserves document id and recipients; refuses invalidated fields. No distribution. Never automatically retry.',
  sign_add_recipient: 'Add one explicitly human-confirmed recipient to a document.',
  sign_add_field:
    'Add one confirmed field. type is SIGNATURE (default), NAME, TEXT, or DATE. Page numbers start at 1; coordinates and dimensions are percentages.',
  sign_distribute:
    'Distribute one confirmed document after readback and fresh human approval. Defaults NONE (no email). EMAIL additionally requires an explicit email request. Returns id/status only. Never automatically retry.',
};
export function buildMcpServer(client: () => SignClient) {
  const server = new McpServer({ name: 'mcp-sign', version: '0.1.0' });
  publishCompatToolSchemas(server);
  for (const name of Object.keys(schemas) as ToolName[]) {
    server.registerTool(
      name,
      { description: descriptions[name], inputSchema: schemas[name].shape },
      async (a: unknown) => {
        try {
          return {
            content: [
              { type: 'text' as const, text: JSON.stringify(await client().call(name, a)) },
            ],
          };
        } catch (e) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text:
                  e instanceof TransferError
                    ? e.message
                    : 'Sign call failed. Check configuration, input and existing document status before retrying; no upstream details are exposed.',
              },
            ],
          };
        }
      },
    );
  }
  return server;
}
export function createApp(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch) {
  const resolver = new TenantResolver(credSourceFromEnv(env));
  const publicKeyPem = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : env.AXLE_TENANT_PUBLIC_KEY;
  const identity = new TenantHeader({ publicKeyPem });
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '15mb' }));
  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, service: 'mcp-sign' });
  });
  app.post('/mcp', async (req, res) => {
    const tenant = identity.resolve(req.headers);
    if (!tenant) {
      res.status(401).json({ error: 'Valid governed gateway identity required' });
      return;
    }
    const headers = Object.fromEntries(
      ['x-axle-tenant', 'x-axle-persona', 'x-axle-request-id', 'x-axle-tenant-signature'].flatMap(
        (k) => (typeof req.headers[k] === 'string' ? [[k, req.headers[k] as string]] : []),
      ),
    );
    const server = buildMcpServer(
      () =>
        new SignClient(resolver.credsFor(tenant.slug), env.DOCUMENSO_URL_TEMPLATE, request, {
          driveUrl: env.GDRIVE_TRANSFER_URL || 'http://mcp-gdrive:8080',
          repairTemplate:
            env.SIGN_REPAIR_URL_TEMPLATE || 'http://documenso.spoke-{slug}.svc.cluster.local:8081',
          headers,
        }),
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
      if (!res.headersSent) res.status(500).json({ error: 'Sign MCP request failed' });
    }
  });
  app.get('/mcp', (_req, res) => {
    res.sendStatus(405);
  });
  app.delete('/mcp', (_req, res) => {
    res.sendStatus(405);
  });
  // Express parser failures must never echo the incoming PDF or arguments.
  app.use(
    (_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(400).json({ error: 'Invalid Sign MCP request' });
    },
  );
  return app;
}
if (process.argv[1]?.endsWith('/server.js')) createApp().listen(Number(process.env.PORT ?? 8080));
