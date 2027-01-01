/**
 * Dynamic Remote MCP Server proxy & policy enforcement for governed-gateway (PRD remote-mcp-integrations, U4).
 * Resolves connector metadata + short-TTL credentials from Control API's internal broker route,
 * enforces tenant binding, allowedPersonas, read-only mode, and allowedTools, and filters tools/list.
 */

import { BlockList, isIP } from 'node:net';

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

const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
  ['2001:db8::', 32],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv6');
}

function stripIpHost(host: string): string {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']') && h.length > 2) return h.slice(1, -1);
  return h;
}

function expandIpv6(ip: string): number[] | null {
  const bare = (ip.split('%')[0] ?? ip).toLowerCase();
  if (isIP(bare) !== 6) return null;
  const [leftRaw, rightRaw] = bare.split('::');
  const left = leftRaw ? leftRaw.split(':') : [];
  const right = rightRaw ? rightRaw.split(':') : [];
  const mappedTail = (parts: string[]): string[] => {
    if (parts.length === 0) return parts;
    const last = parts[parts.length - 1] ?? '';
    if (!last.includes('.')) return parts;
    const v4 = last.split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return parts;
    const hi = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
    const lo = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
    return [...parts.slice(0, -1), hi.toString(16), lo.toString(16)];
  };
  const l = mappedTail(left);
  const r = mappedTail(right);
  let parts: string[];
  if (bare.includes('::')) {
    const missing = 8 - (l.length + r.length);
    if (missing < 1) return null;
    parts = [...l, ...Array(missing).fill('0'), ...r];
  } else {
    parts = l;
  }
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/i.test(p))) return null;
  return parts.map((p) => Number.parseInt(p, 16));
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function embeddedIpv4(ip: string): string | null {
  const h = expandIpv6(ip);
  if (!h) return null;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return hextetsToIpv4(h[6] ?? 0, h[7] ?? 0);
  }
  // Deprecated IPv4-compatible form ::a.b.c.d (::/96), excluding :: and ::1.
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    !((h[6] ?? 0) === 0 && ((h[7] ?? 0) === 0 || (h[7] ?? 0) === 1))
  ) {
    return hextetsToIpv4(h[6] ?? 0, h[7] ?? 0);
  }
  // IPv4-translated form ::ffff:0:a.b.c.d.
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return hextetsToIpv4(h[6] ?? 0, h[7] ?? 0);
  }
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return hextetsToIpv4(h[6] ?? 0, h[7] ?? 0);
  }
  if (h[0] === 0x2002) {
    return hextetsToIpv4(h[1] ?? 0, h[2] ?? 0);
  }
  return null;
}

function isBlockedAddress(raw: string): boolean {
  const ip = stripIpHost(raw);
  const mapped = embeddedIpv4(ip);
  if (mapped) return isBlockedAddress(mapped);
  const kind = isIP(ip);
  if (kind === 4) return PRIVATE.check(ip, 'ipv4');
  if (kind === 6) return PRIVATE.check(ip, 'ipv6');
  return true;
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
  const host = stripIpHost(u.hostname);
  if (!host || BLOCKED_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return false;
  }
  const kind = isIP(host);
  if (kind === 4 || kind === 6) return !isBlockedAddress(host);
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
