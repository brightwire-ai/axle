import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { type Config, generate, type Headers, ImageError, input } from './generate.js';
import { TenantHeader } from './tenant-header.js';

export const TOOL_NAMES = ['image_generate'];
export const DEFAULT_MAX_PER_TENANT_PER_DAY = 50;
export const DAILY_LIMIT_MESSAGE = 'daily image limit reached for this tenant';

export function parseMaxPerTenantPerDay(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_MAX_PER_TENANT_PER_DAY;
  if (!/^(0|[1-9]\d*)$/.test(raw))
    throw new Error('IMAGE_GEN_MAX_PER_TENANT_PER_DAY must be a non-negative integer');
  return Number(raw);
}

/** Best-effort in-memory count of successful plus in-flight generations per tenant per UTC day. */
export class DailyTenantCap {
  private readonly counts = new Map<string, { day: string; used: number }>();
  constructor(
    private readonly max: number,
    private readonly now: () => number = Date.now,
  ) {}
  private utcDay(): string {
    return new Date(this.now()).toISOString().slice(0, 10);
  }
  tryAcquire(slug: string): string | null {
    const day = this.utcDay();
    const cur = this.counts.get(slug);
    const slot = !cur || cur.day !== day ? { day, used: 0 } : cur;
    if (slot.used >= this.max) {
      this.counts.set(slug, slot);
      return null;
    }
    slot.used += 1;
    this.counts.set(slug, slot);
    return day;
  }
  release(slug: string, day: string): void {
    const cur = this.counts.get(slug);
    if (cur && cur.day === day && cur.used > 0) cur.used -= 1;
  }
}

export function createApp(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
) {
  const publicKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : env.AXLE_TENANT_PUBLIC_KEY;
  // This server hands a signed identity to a spoke; unsigned mode is never safe.
  if (!publicKey) throw new Error('AXLE_TENANT_PUBLIC_KEY is required');
  const identity = new TenantHeader({ publicKeyPem: publicKey });
  const cfg: Config = {
    proxyUrl: env.LLM_PROXY_URL ?? 'http://llm-proxy.platform.svc.cluster.local:4000',
    key: env.LLM_PROXY_KEY ?? '',
    handoffs: JSON.parse(env.IMAGE_GEN_HANDOFFS ?? '{}'),
  };
  for (const value of Object.values(cfg.handoffs)) {
    if (!/^http:\/\/gateway\.spoke-[a-z][a-z0-9-]*\.svc\.cluster\.local:\d+$/.test(value))
      throw new Error('Invalid configured handoff endpoint');
  }
  const busy = new Set<string>();
  const dailyCap = new DailyTenantCap(
    parseMaxPerTenantPerDay(env.IMAGE_GEN_MAX_PER_TENANT_PER_DAY),
    now,
  );
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));
  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'mcp-image-gen' }));
  app.post('/mcp', async (req, res) => {
    const caller = identity.resolve(req.headers);
    if (!caller) {
      res.status(401).json({ error: 'Invalid gateway identity' });
      return;
    }
    const headers: Headers = {};
    for (const name of [
      'x-axle-tenant',
      'x-axle-persona',
      'x-axle-request-id',
      'x-axle-tenant-signature',
    ]) {
      if (typeof req.headers[name] === 'string') headers[name] = req.headers[name] as string;
    }
    const server = new McpServer({ name: 'mcp-image-gen', version: '0.1.0' });
    server.registerTool(
      'image_generate',
      {
        description:
          'Generate one still image and save a unique PNG/JPEG under site/media/ in YOUR persona workspace. Required prompt; optional format png|jpeg (default png), aspect 16:9|1:1|9:16 (default 16:9), size 1536x864|1024x1024|864x1536. Returns path, workspace, byte size, dimensions and SHA-256, never image bytes. Uses hub LiteLLM alias image. Does not publish or replace an existing image.',
        inputSchema: input.shape,
      },
      async (args) => {
        const key = caller.slug;
        if (busy.has(key))
          return {
            isError: true,
            content: [
              { type: 'text', text: 'An image generation is already running for this tenant' },
            ],
          };
        const acquiredDay = dailyCap.tryAcquire(key);
        if (!acquiredDay)
          return {
            isError: true,
            content: [{ type: 'text', text: DAILY_LIMIT_MESSAGE }],
          };
        busy.add(key);
        try {
          const result = await generate(args, caller, headers, cfg, fetchImpl);
          return { content: [{ type: 'text', text: JSON.stringify(result) }] };
        } catch (e) {
          dailyCap.release(key, acquiredDay);
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  e instanceof ImageError
                    ? e.message
                    : 'Image generation failed; no file was confirmed',
              },
            ],
          };
        } finally {
          busy.delete(key);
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
      if (!res.headersSent) res.status(500).json({ error: 'Image MCP request failed' });
    }
  });
  app.get('/mcp', (_req, res) => res.sendStatus(405));
  app.delete('/mcp', (_req, res) => res.sendStatus(405));
  return { app };
}
if (process.argv[1]?.endsWith('server.js'))
  createApp().app.listen(Number(process.env.PORT ?? 8080));
