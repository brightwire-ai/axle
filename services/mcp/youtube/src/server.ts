/**
 * mcp-youtube: Axle MCP server package for public YouTube captions.
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the caller, enforces tool
 * policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed). This server has no
 * tenant secret: captions are public. The one tool is a read (tools.yaml).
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
import { TenantHeader } from './tenant-header.js';
import { type Fetch, fetchTranscript, formatTranscript, TranscriptError } from './youtube.js';

export const VERSION = '0.1.0';
export const TOOL_NAMES = ['youtube_transcript'] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
function safeErr(e: unknown): string {
  if (e instanceof TranscriptError) return e.message.slice(0, 400);
  return 'YouTube transcript request failed';
}

export function buildMcpServer(slug: string, fetchImpl: Fetch = fetch): McpServer {
  const mcp = new McpServer({ name: 'mcp-youtube', version: VERSION });
  publishCompatToolSchemas(mcp);
  mcp.registerTool(
    'youtube_transcript',
    {
      description:
        'Read the public caption text for one YouTube video. Pass a youtube.com/watch URL, a youtu.be URL, a youtube.com/shorts URL, or an 11-character video id. Optional language is a code such as en or en-US; when omitted, English is preferred and a human-written track is preferred over an auto-generated one. Optional timestamps (default false) prefixes each caption cue with its [MM:SS] or [H:MM:SS] start time. Returns the caption text, the language, and whether the track was auto-generated. Read-only: public caption tracks over HTTPS only, no video or audio download, no API key. If the video has no public captions, this returns an error.',
      inputSchema: {
        url: z
          .string()
          .min(1)
          .max(2000)
          .describe('YouTube watch, youtu.be, or shorts URL, or an 11-character video id'),
        language: z
          .string()
          .min(2)
          .max(16)
          .optional()
          .describe("Caption language code, for example 'en' or 'en-US'"),
        timestamps: z
          .boolean()
          .optional()
          .describe(
            'When true, prefix each caption cue with its [MM:SS] (or [H:MM:SS]) start timestamp. Defaults to false.',
          ),
      },
    },
    async (args) => {
      try {
        const transcript = await fetchTranscript(
          { url: args.url, language: args.language, timestamps: args.timestamps },
          fetchImpl,
        );
        return ok(formatTranscript(transcript));
      } catch (e) {
        if (!(e instanceof TranscriptError)) {
          console.error(
            JSON.stringify({
              type: 'mcp.error',
              server: 'youtube',
              tenant: slug,
              msg: 'tool failed',
            }),
          );
        }
        return err(safeErr(e));
      }
    },
  );
  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env, fetchImpl: Fetch = fetch) {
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
      service: 'mcp-youtube',
      version: VERSION,
      credentials: 'none',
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
      const server = buildMcpServer(slug, fetchImpl);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      console.error(
        JSON.stringify({
          type: 'mcp.error',
          server: 'youtube',
          tenant: slug,
          msg: message.replace(/https?:\/\/\S+/g, '[url]').slice(0, 300),
        }),
      );
      if (!res.headersSent) {
        res
          .status(500)
          .json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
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
  return { app, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = Number.parseInt(process.env.PORT ?? '8080', 10);
  const { app, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'youtube',
        version: VERSION,
        port: PORT,
        credentials: 'none',
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
