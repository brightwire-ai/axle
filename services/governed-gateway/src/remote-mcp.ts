/**
 * Dynamic Remote MCP Server proxy & policy enforcement for governed-gateway (PRD remote-mcp-integrations, U4).
 * Resolves connector metadata + short-TTL credentials from Control API's internal broker route,
 * enforces tenant binding, allowedPersonas, read-only mode, and allowedTools, and filters tools/list.
 */

import net from 'node:net';

export interface RemoteConnectorConfig {
  id: string;
  slug: string;
  name: string;
  url: string;
  host: string;
  authType: 'none' | 'bearer' | 'oauth2' | 'axle-observer';
  mode: 'read-only' | 'read-write';
  allowedTools: string[];
  allowedPersonas: string[];
  status: string;
  bearerToken: string | null;
}

export interface RemoteMcpResolver {
  resolve(tenant: string, connectorId: string): Promise<RemoteConnectorConfig | null>;
  invalidate?(tenant: string, connectorId: string): void;
}

export interface RemoteDecision {
  allow: boolean;
  reason: string;
}

const REMOTE_HANDSHAKE_METHODS = new Set([
  'initialize',
  'ping',
  'tools/list',
  'notifications/initialized',
]);

const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.svc', '.svc.cluster.local'];
const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return true;
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

/** Defense-in-depth URL guard inside governed-gateway before forwarding upstream. */
export function isSafeRemoteUpstreamUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || BLOCKED_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return false;
  }
  const kind = net.isIP(host);
  if (kind === 4) return !isPrivateIpv4(host);
  if (kind === 6) {
    const l = host.toLowerCase();
    if (
      l === '::1' ||
      l === '::' ||
      l.startsWith('fc') ||
      l.startsWith('fd') ||
      /^fe[89ab]/.test(l)
    ) {
      return false;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(l);
    if (mapped?.[1]) return !isPrivateIpv4(mapped[1]);
  }
  return true;
}

/**
 * Policy decision for a single JSON-RPC call targeting `/mcp/remote/:id`.
 * Enforces tenant ownership, active status, persona allowlist, and explicit tool allowlist.
 */
export function decideRemoteToolCall(
  connector: RemoteConnectorConfig,
  tenant: string,
  persona: string | null,
  method: string | null,
  toolName: string | null,
): RemoteDecision {
  if (connector.slug !== tenant) {
    return { allow: false, reason: 'deny:remote-cross-tenant' };
  }
  if (connector.status !== 'active') {
    return { allow: false, reason: `deny:remote-status:${connector.status}` };
  }
  const effectivePersona = persona || 'main';
  if (
    Array.isArray(connector.allowedPersonas) &&
    connector.allowedPersonas.length > 0 &&
    !connector.allowedPersonas.includes(effectivePersona)
  ) {
    return { allow: false, reason: 'deny:remote-persona' };
  }
  if (!method) {
    return { allow: false, reason: 'deny:remote-invalid-rpc' };
  }
  if (REMOTE_HANDSHAKE_METHODS.has(method) || method.startsWith('notifications/')) {
    return { allow: true, reason: 'allow:remote-handshake' };
  }
  if (method === 'tools/call') {
    if (!toolName) {
      return { allow: false, reason: 'deny:remote-missing-tool' };
    }
    const allowed = Array.isArray(connector.allowedTools) ? connector.allowedTools : [];
    if (!allowed.includes(toolName)) {
      return { allow: false, reason: 'deny:remote-tool-not-allowed' };
    }
    return { allow: true, reason: 'allow:remote-tool' };
  }
  if (connector.mode === 'read-only') {
    return { allow: false, reason: 'deny:remote-method-read-only' };
  }
  return { allow: false, reason: 'deny:remote-method' };
}

/** Filter a JSON-RPC `tools/list` response so spokes only see explicitly allowlisted tools. */
export function filterToolsListBody(rawBody: string, allowedTools: readonly string[]): string {
  try {
    const parsed = JSON.parse(rawBody) as {
      result?: { tools?: Array<{ name?: unknown }> };
    };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.result?.tools)) {
      return rawBody;
    }
    const allow = new Set(allowedTools);
    const filtered = parsed.result.tools.filter(
      (t) => typeof t?.name === 'string' && allow.has(t.name),
    );
    return JSON.stringify({
      ...parsed,
      result: { ...parsed.result, tools: filtered },
    });
  } catch {
    return rawBody;
  }
}

/**
 * Short-TTL client for Control API's internal credential broker
 * (`GET /api/internal/remote-mcp/:slug/:id/credentials`).
 */
export class RemoteMcpBrokerClient implements RemoteMcpResolver {
  private readonly cache = new Map<string, { value: RemoteConnectorConfig; exp: number }>();

  constructor(
    private readonly baseUrl: string,
    private readonly opts: {
      bearerToken?: string;
      brokerSecret?: string;
      ttlMs?: number;
      fetchImpl?: typeof fetch;
      now?: () => number;
    } = {},
  ) {}

  invalidate(tenant: string, connectorId: string): void {
    this.cache.delete(`${tenant}:${connectorId}`);
  }

  async resolve(tenant: string, connectorId: string): Promise<RemoteConnectorConfig | null> {
    const now = this.opts.now ?? Date.now;
    const key = `${tenant}:${connectorId}`;
    const hit = this.cache.get(key);
    if (hit && hit.exp > now()) return hit.value;

    const url = `${this.baseUrl.replace(/\/+$/, '')}/api/internal/remote-mcp/${encodeURIComponent(tenant)}/${encodeURIComponent(connectorId)}/credentials`;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.opts.bearerToken) headers.authorization = `Bearer ${this.opts.bearerToken}`;
    if (this.opts.brokerSecret) headers['x-axle-broker-secret'] = this.opts.brokerSecret;

    const fetchFn = this.opts.fetchImpl ?? fetch;
    const res = await fetchFn(url, { method: 'GET', headers });
    if (res.status === 404 || res.status === 409) {
      this.cache.delete(key);
      return null;
    }
    if (!res.ok) {
      throw new Error(`remote-mcp broker returned ${res.status}`);
    }
    const data = (await res.json()) as RemoteConnectorConfig;
    if (!data || data.slug !== tenant || data.id !== connectorId) return null;
    const ttlMs = this.opts.ttlMs ?? 30_000;
    this.cache.set(key, { value: data, exp: now() + ttlMs });
    return data;
  }
}

/** Forward a validated JSON-RPC request to the remote MCP HTTPS endpoint with injected bearer auth. */
export async function proxyRemoteMcpRequest(
  connector: RemoteConnectorConfig,
  body: Buffer,
  incomingHeaders: Record<string, string | string[] | undefined>,
  {
    fetchImpl = fetch,
    timeoutMs = 30_000,
    isToolsList = false,
  }: { fetchImpl?: typeof fetch; timeoutMs?: number; isToolsList?: boolean } = {},
): Promise<{ status: number; contentType: string; sessionId: string | null; body: string }> {
  if (!isSafeRemoteUpstreamUrl(connector.url)) {
    throw new Error('unsafe remote MCP upstream URL');
  }
  const headers: Record<string, string> = {
    'content-type':
      typeof incomingHeaders['content-type'] === 'string'
        ? incomingHeaders['content-type']
        : 'application/json',
    accept:
      typeof incomingHeaders.accept === 'string'
        ? incomingHeaders.accept
        : 'application/json, text/event-stream',
  };
  if (typeof incomingHeaders['mcp-session-id'] === 'string') {
    headers['mcp-session-id'] = incomingHeaders['mcp-session-id'];
  }
  if (connector.bearerToken) {
    headers.authorization = `Bearer ${connector.bearerToken}`;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(connector.url, {
      method: 'POST',
      headers,
      body: new Uint8Array(body),
      redirect: 'error',
      signal: ac.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  const rawText = await res.text();
  const contentType = res.headers.get('content-type') ?? 'application/json';
  const sessionId = res.headers.get('mcp-session-id');
  const outBody =
    isToolsList && res.ok && contentType.includes('application/json')
      ? filterToolsListBody(rawText, connector.allowedTools)
      : rawText;
  return { status: res.status, contentType, sessionId, body: outBody };
}
