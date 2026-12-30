/**
 * mcp-serpapi: Axle MCP server package for SerpApi search (per tenant key).
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is the
 * only pod allowed to reach it. The gateway authenticates the tenant token, enforces
 * tool policy and risk tiers, and sets X-Axle-Tenant (Ed25519-signed); this server maps
 * that slug to the tenant's SerpApi key (credsFor) and nothing else. Ported from the
 * legacy hub mcp-serpapi 0.2.0: bearer/SPOKE_TOKENS resolution replaced by the gateway
 * header, the fleet-wide shared key replaced by int--serpapi--<slug>--SERPAPI_API_KEY,
 * tool names and result shapes unchanged. Every tool is a read (tools.yaml).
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
  type Fetch,
  fmtAiMode,
  fmtImages,
  fmtLinks,
  fmtLocal,
  fmtMaps,
  fmtNews,
  fmtScholar,
  fmtShopping,
  scrub,
  serpapi,
  TBS,
} from './serpapi.js';
import { TenantHeader } from './tenant-header.js';
import { credSourceFromEnv, NotConfiguredError, TenantResolver } from './tenants.js';

export const VERSION = '0.3.0';
export const TOOL_NAMES = [
  'serpapi_status',
  'web_search',
  'shopping_search',
  'maps_search',
  'scholar_search',
  'news_search',
  'local_search',
  'images_search',
] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
function safeErr(e: unknown): string {
  if (e instanceof NotConfiguredError) return e.message;
  const msg = e instanceof Error ? e.message : String(e);
  return scrub(msg).slice(0, 400);
}

export function buildMcpServer(
  slug: string,
  resolver: TenantResolver,
  fetchImpl: Fetch = fetch,
): McpServer {
  const mcp = new McpServer({ name: 'mcp-serpapi', version: VERSION });
  publishCompatToolSchemas(mcp);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;
  const call = async (params: Record<string, string | undefined>) =>
    serpapi(resolver.credsFor(slug), params, fetchImpl);

  server.registerTool(
    'serpapi_status',
    {
      description:
        "Report whether THIS tenant's SerpApi key is configured on the hub (tenant slug, configured flag). Never returns the key. Read-only; makes no upstream call.",
      inputSchema: {},
    },
    async () =>
      ok(
        JSON.stringify({
          tenant: slug,
          configured: resolver.hasCreds(slug),
          server: 'serpapi',
          version: VERSION,
        }),
      ),
  );

  server.registerTool(
    'web_search',
    {
      description:
        'Search the web via SerpApi for current, external, or factual information you do not already know. Use ONLY when the answer requires up-to-date or external data; if you can answer from your own knowledge, or the request is pure code/arithmetic/summarization of provided text, do NOT call this tool. mode=ai (default) returns a synthesized sourced answer (Google AI Mode) — use for factual/explanatory questions. mode=links returns organic result links/snippets (Google Search) — use when the user wants a list of links, news, or recent articles; supports news and time/freshness filters. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Search query'),
        mode: z
          .enum(['ai', 'links'])
          .default('ai')
          .describe('ai = synthesized answer; links = result list'),
        num: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('links mode: number of results (default 8)'),
        news: z.boolean().optional().describe('links mode: news search (tbm=nws)'),
        freshness: z
          .enum(['day', 'week', 'month', 'year'])
          .optional()
          .describe('links mode: time filter'),
        location: z
          .string()
          .max(120)
          .optional()
          .describe("Geographic location, e.g. 'Austin, Texas'"),
        gl: z.string().max(5).optional().describe("Country code, e.g. 'us'"),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        if (a.mode === 'ai')
          return ok(
            fmtAiMode(
              await call({ engine: 'google_ai_mode', q: a.query, location: a.location, gl: a.gl }),
            ),
          );
        const num = a.num ?? 8;
        const d = await call({
          engine: 'google',
          q: a.query,
          num: String(num),
          tbm: a.news ? 'nws' : undefined,
          tbs: a.freshness ? TBS[a.freshness] : undefined,
          location: a.location,
          gl: a.gl,
        });
        return ok(fmtLinks(d, num));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'shopping_search',
    {
      description:
        'Search Google Shopping via SerpApi for product pricing, cost, where-to-buy, or price comparison across retailers. Returns product listings with prices, retailers, and ratings. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Product query'),
        num: z.number().int().min(1).max(20).optional().describe('Number of results (default 8)'),
        gl: z.string().max(5).optional().describe("Country code, e.g. 'us'"),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const num = a.num ?? 8;
        return ok(
          fmtShopping(
            await call({ engine: 'google_shopping', q: a.query, num: String(num), gl: a.gl }),
            num,
          ),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'maps_search',
    {
      description:
        'Search Google Maps via SerpApi for places, businesses, or addresses. Returns local results with name, address, rating, reviews, phone, hours, and GPS coordinates. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Place or address to search for'),
        location: z
          .string()
          .max(120)
          .optional()
          .describe("Location context, e.g. 'San Francisco, CA'"),
        gl: z.string().max(5).optional().describe("Country code, e.g. 'us'"),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        return ok(
          fmtMaps(
            await call({ engine: 'google_maps', q: a.query, location: a.location, gl: a.gl }),
          ),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'scholar_search',
    {
      description:
        'Search Google Scholar via SerpApi for academic papers, articles, and citations. Returns paper titles, publication summaries, snippets, and citation counts. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Search query'),
        num: z.number().int().min(1).max(20).optional().describe('Number of results (default 8)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const num = a.num ?? 8;
        return ok(
          fmtScholar(await call({ engine: 'google_scholar', q: a.query, num: String(num) }), num),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'news_search',
    {
      description:
        'Search Google News via SerpApi for current news articles, headlines, and breaking stories. Returns article titles, source names, dates, links, and snippets. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Search query'),
        num: z.number().int().min(1).max(20).optional().describe('Number of results (default 8)'),
        gl: z.string().max(5).optional().describe("Country code, e.g. 'us'"),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const num = a.num ?? 8;
        return ok(
          fmtNews(
            await call({ engine: 'google_news', q: a.query, num: String(num), gl: a.gl }),
            num,
          ),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'local_search',
    {
      description:
        'Search Google Local (Google Maps business listings) via SerpApi for nearby businesses, services, or points of interest. Returns business names, addresses, ratings, reviews, types, and phone numbers. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe("Business or place query, e.g. 'coffee shops'"),
        location: z.string().max(120).optional().describe("Location context, e.g. 'Denver, CO'"),
        gl: z.string().max(5).optional().describe("Country code, e.g. 'us'"),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        return ok(
          fmtLocal(
            await call({ engine: 'google_local', q: a.query, location: a.location, gl: a.gl }),
          ),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'images_search',
    {
      description:
        'Search Google Images via SerpApi for images, photos, graphics, or illustrations. Returns image titles, source pages, and thumbnails. Read-only.',
      inputSchema: {
        query: z.string().min(1).max(500).describe('Search query'),
        num: z.number().int().min(1).max(20).optional().describe('Number of results (default 8)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const num = a.num ?? 8;
        return ok(
          fmtImages(await call({ engine: 'google_images', q: a.query, num: String(num) }), num),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env, fetchImpl: Fetch = fetch) {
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
      service: 'mcp-serpapi',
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
      const server = buildMcpServer(slug, resolver, fetchImpl);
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
          server: 'serpapi',
          tenant: slug,
          msg: scrub(String(e?.message ?? e)).slice(0, 300),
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
        server: 'serpapi',
        version: VERSION,
        port: PORT,
        credentials: resolver.sourceDescription,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
