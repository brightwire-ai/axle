/**
 * Internal MCP client for zero-egress `mcp-drawio` (`drawio_get_reference`,
 * `drawio_search_shapes`, `drawio_validate_and_repair`).
 *
 * Forwards the exact raw signed gateway headers (`x-axle-tenant`, `x-axle-persona`,
 * `x-axle-request-id`, `x-axle-tenant-signature`) from the incoming request so
 * `mcp-drawio`'s `TenantHeader` verifies the caller identically.
 */
import { scrubText } from './control-client.js';

export const DEFAULT_MCP_DRAWIO_URL = 'http://mcp-drawio.platform.svc.cluster.local:8080/mcp';
export const DEFAULT_DRAWIO_TIMEOUT_MS = 30_000;

export interface DrawioCallResult {
  isError: boolean;
  text: string;
}

export interface DrawioClientOptions {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface JsonRpcResponse {
  result?: {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

function parseJsonOrSse(contentType: string, raw: string): JsonRpcResponse | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    contentType.includes('text/event-stream') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('data:')
  ) {
    const lines = trimmed.split(/\r?\n/);
    let last: JsonRpcResponse | null = null;
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed: unknown = JSON.parse(payload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          last = parsed as JsonRpcResponse;
        }
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
    }
    return last;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as JsonRpcResponse)
      : null;
  } catch {
    return null;
  }
}

export class DrawioClient {
  readonly url: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: DrawioClientOptions = {}) {
    this.url = (opts.url ?? DEFAULT_MCP_DRAWIO_URL).trim();
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_DRAWIO_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async callTool(
    toolName: 'drawio_get_reference' | 'drawio_search_shapes' | 'drawio_validate_and_repair',
    args: Record<string, unknown>,
    gatewayHeaders: Record<string, string>,
  ): Promise<DrawioCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          ...gatewayHeaders,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: args,
          },
        }),
        signal: controller.signal,
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`mcp-drawio unreachable: ${scrubText(msg, 300)}`);
    } finally {
      clearTimeout(timer);
    }

    const rawText = await res.text();
    const contentType = res.headers.get('content-type') ?? '';
    if (!res.ok) {
      return {
        isError: true,
        text: `mcp-drawio HTTP ${res.status}: ${scrubText(rawText || res.statusText, 400)}`,
      };
    }

    const parsed = parseJsonOrSse(contentType, rawText);
    if (!parsed) {
      return {
        isError: true,
        text: 'mcp-drawio returned an unreadable response',
      };
    }
    if (parsed.error) {
      return {
        isError: true,
        text: scrubText(
          parsed.error.message ?? `mcp-drawio RPC error ${parsed.error.code ?? ''}`,
          400,
        ),
      };
    }

    const textParts = (parsed.result?.content ?? [])
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text as string);
    return {
      isError: Boolean(parsed.result?.isError),
      text: textParts.join('\n'),
    };
  }

  getReference(
    topic: 'xml-essentials' | 'xml-reference' | 'mermaid-reference',
    gatewayHeaders: Record<string, string>,
  ): Promise<DrawioCallResult> {
    return this.callTool('drawio_get_reference', { topic }, gatewayHeaders);
  }

  searchShapes(
    query: string,
    limit: number,
    gatewayHeaders: Record<string, string>,
  ): Promise<DrawioCallResult> {
    return this.callTool('drawio_search_shapes', { query, limit }, gatewayHeaders);
  }

  validateAndRepair(
    xml: string,
    gatewayHeaders: Record<string, string>,
  ): Promise<DrawioCallResult> {
    return this.callTool('drawio_validate_and_repair', { xml }, gatewayHeaders);
  }
}
