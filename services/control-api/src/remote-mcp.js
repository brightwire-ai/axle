// Standard Remote MCP Server Integrations (PRD remote-mcp-integrations, U3).
// Provides SSRF-safe MCP discovery, read-only tool classification, tenant-scoped connector CRUD,
// Secret Manager bearer credential storage (tenant--<slug>--REMOTE_MCP_<ID>), and an internal
// short-TTL credential broker for governed-gateway. Off by default (REMOTE_MCP_ENABLED=false).

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { labelSafe, VALUE_MAX_BYTES } from './secrets.js';

export const CONNECTOR_NAME_RE = /^[a-z][a-z0-9-]{1,31}$/;
export const CONNECTOR_ID_RE = /^rmcp_[a-f0-9]{16}$/;
export const AUTH_TYPES = Object.freeze(['none', 'bearer', 'oauth2', 'axle-observer']);
export const CONNECTOR_MODES = Object.freeze(['read-only', 'read-write']);
export const CONNECTOR_STATUSES = Object.freeze([
  'active',
  'pending_approval',
  'needs_reauth',
  'disabled',
  'error',
]);
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
export const TOOL_NAME_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DISCOVER_TIMEOUT_MS = 10_000;
const DISCOVER_MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;

const BLOCKED_HOST_SUFFIXES = Object.freeze([
  '.local',
  '.internal',
  '.localhost',
  '.svc',
  '.svc.cluster.local',
]);
const BLOCKED_EXACT_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

const READ_PREFIXES = [
  'get_',
  'list_',
  'read_',
  'search_',
  'query_',
  'describe_',
  'inspect_',
  'status_',
  'health_',
  'check_',
  'fetch_',
  'find_',
  'view_',
  'show_',
  'count_',
  'lookup_',
  'whoami',
  'ping',
];
const WRITE_PREFIXES = [
  'create_',
  'update_',
  'delete_',
  'remove_',
  'write_',
  'set_',
  'put_',
  'patch_',
  'post_',
  'exec_',
  'run_',
  'deploy_',
  'merge_',
  'approve_',
  'revoke_',
  'send_',
  'trigger_',
  'restart_',
  'mint_',
  'add_',
  'edit_',
  'modify_',
  'submit_',
  'cancel_',
  'close_',
  'open_',
];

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
]) {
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
]) {
  PRIVATE.addSubnet(net, bits, 'ipv6');
}

function stripIpHost(host) {
  const h = String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']') && h.length > 2) return h.slice(1, -1);
  return h;
}

function expandIpv6(ip) {
  const bare = String(ip || '')
    .split('%')[0]
    .toLowerCase();
  if (isIP(bare) !== 6) return null;
  const [leftRaw, rightRaw] = bare.split('::');
  const mappedTail = (parts) => {
    if (!parts.length) return parts;
    const last = parts[parts.length - 1] || '';
    if (!last.includes('.')) return parts;
    const v4 = last.split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return parts;
    const hi = ((v4[0] ?? 0) << 8) | (v4[1] ?? 0);
    const lo = ((v4[2] ?? 0) << 8) | (v4[3] ?? 0);
    return [...parts.slice(0, -1), hi.toString(16), lo.toString(16)];
  };
  const left = mappedTail(leftRaw ? leftRaw.split(':') : []);
  const right = mappedTail(rightRaw ? rightRaw.split(':') : []);
  let parts;
  if (bare.includes('::')) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    parts = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    parts = left;
  }
  if (parts.length !== 8 || parts.some((p) => !/^[0-9a-f]{1,4}$/i.test(p))) return null;
  return parts.map((p) => Number.parseInt(p, 16));
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function embeddedIpv4(ip) {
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

/** True when an IPv4 address is loopback, RFC1918, link-local/metadata, CGNAT, or reserved. */
export function isPrivateIpv4(ip) {
  const addr = stripIpHost(ip);
  if (isIP(addr) !== 4) return true;
  return PRIVATE.check(addr, 'ipv4');
}

/** True when an IPv4 or IPv6 address is non-public (fail closed on unparseable values). */
export function isPrivateIp(raw) {
  const ip = stripIpHost(raw);
  const mapped = embeddedIpv4(ip);
  if (mapped) return isPrivateIp(mapped);
  const kind = isIP(ip);
  if (kind === 4) return PRIVATE.check(ip, 'ipv4');
  if (kind === 6) return PRIVATE.check(ip, 'ipv6');
  return true;
}

function headerObject(headers) {
  if (!headers) return {};
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    const out = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  return { ...headers };
}

/** Connect using a previously validated address so the name is not resolved again. */
export function pinnedLookup(addresses) {
  const pinned = (Array.isArray(addresses) ? addresses : [])
    .map((a) => stripIpHost(a))
    .filter((a) => a && !isPrivateIp(a));
  return (_hostname, options, callback) => {
    const addr = pinned[0];
    if (!addr) {
      callback(Object.assign(new Error('no validated address'), { code: 'ENOTFOUND' }));
      return;
    }
    const family = isIP(addr);
    if (options?.all) callback(null, [{ address: addr, family }]);
    else callback(null, addr, family);
  };
}

function abortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

function responseByteCap(init) {
  const raw = init?.maxBytes ?? process.env.REMOTE_MCP_MAX_RESPONSE_BYTES;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  return DISCOVER_MAX_BYTES;
}

function decoderFor(encoding) {
  const enc = String(encoding || '')
    .trim()
    .toLowerCase();
  if (!enc || enc === 'identity') return null;
  if (enc === 'gzip' || enc === 'x-gzip') return createGunzip();
  if (enc === 'deflate') return createInflate();
  if (enc === 'br') return createBrotliDecompress();
  return undefined;
}

function collectCapped(stream, maxBytes, onOverflow) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        onOverflow();
        reject(new Error('remote MCP response exceeded size limit'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/** HTTPS request pinned to the addresses returned by the URL check. */
export function pinnedFetch(url, init, addresses, opts = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(err);
      return;
    }
    const lib = parsed.protocol === 'http:' ? http : https;
    const hostname = stripIpHost(parsed.hostname);
    const headers = headerObject(init?.headers);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'accept-encoding')) {
      headers['accept-encoding'] = 'identity';
    }
    const maxBytes = responseByteCap(init);
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname,
        servername: hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: init?.method || 'GET',
        headers,
        lookup: opts.lookup || pinnedLookup(addresses),
      },
      (incoming) => {
        const fail = (err) => {
          incoming.destroy();
          req.destroy();
          reject(err);
        };
        incoming.on('error', fail);
        const encoding = incoming.headers['content-encoding'];
        const decoder = decoderFor(encoding);
        if (decoder === undefined) {
          fail(new Error('remote MCP response used an unsupported content encoding'));
          return;
        }
        const source = decoder ? incoming.pipe(decoder) : incoming;
        if (decoder) decoder.on('error', fail);
        collectCapped(source, maxBytes, () => {
          incoming.destroy();
          req.destroy();
        })
          .then((body) => {
            const outHeaders = new Headers();
            for (const [key, value] of Object.entries(incoming.headers)) {
              if (value == null) continue;
              if (
                key.toLowerCase() === 'content-encoding' ||
                key.toLowerCase() === 'content-length'
              )
                continue;
              if (Array.isArray(value)) {
                for (const item of value) outHeaders.append(key, item);
              } else {
                outHeaders.set(key, value);
              }
            }
            resolve(
              new Response(body, {
                status: incoming.statusCode || 0,
                headers: outHeaders,
              }),
            );
          })
          .catch(fail);
      },
    );
    req.on('error', reject);
    const signal = init?.signal;
    if (signal) {
      if (signal.aborted) {
        req.destroy();
        reject(abortError());
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          req.destroy();
          reject(abortError());
        },
        { once: true },
      );
    }
    if (init?.body) req.write(init.body);
    req.end();
  });
}

/** Match a hostname against a hub allowlist (`api.example.com` or `*.example.com`). */
export function isHostAllowed(host, allowedHosts = []) {
  const h = String(host || '')
    .trim()
    .toLowerCase();
  if (!h) return false;
  for (const raw of Array.isArray(allowedHosts) ? allowedHosts : []) {
    const pattern = String(raw || '')
      .trim()
      .toLowerCase();
    if (!pattern) continue;
    if (pattern === h) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // `.example.com`
      if (h.endsWith(suffix) && h.length > suffix.length) return true;
    }
  }
  return false;
}

/**
 * Validate a remote MCP URL against SSRF (HTTPS only, no credentials, no cluster/localhost names,
 * DNS resolution checked against private/link-local/metadata IP ranges).
 */
export async function assertSafeRemoteMcpUrl(rawUrl, { resolveHost } = {}) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input || input.length > 2048) {
    throw new HttpError(400, 'url must be a valid HTTPS URL (max 2048 chars)');
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new HttpError(400, 'url is not a valid URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new HttpError(400, 'remote MCP servers must use https://');
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(400, 'url must not include embedded credentials');
  }
  const host = stripIpHost(parsed.hostname);
  if (!host) throw new HttpError(400, 'url hostname is required');
  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new HttpError(403, 'remote MCP host is blocked (internal or loopback address)');
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) {
      throw new HttpError(403, 'remote MCP IP address is private or reserved');
    }
    return { url: parsed.toString(), host, addresses: [host] };
  }
  const resolver =
    resolveHost ||
    (async (hostname) => {
      const rows = await dnsLookup(hostname, { all: true });
      return rows.map((r) => r.address);
    });
  let addresses;
  try {
    addresses = await resolver(host);
  } catch {
    throw new HttpError(400, `could not resolve remote MCP host ${host}`);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new HttpError(400, `remote MCP host ${host} resolved to no addresses`);
  }
  for (const addr of addresses) {
    if (isPrivateIp(addr)) {
      throw new HttpError(403, 'remote MCP host resolved to a private or reserved IP address');
    }
  }
  return { url: parsed.toString(), host, addresses };
}

/** SSRF-safe fetch with manual redirect validation, timeout, and response size cap. */
export async function safeFetch(
  rawUrl,
  init = {},
  {
    fetchImpl = fetch,
    resolveHost,
    maxRedirects = MAX_REDIRECTS,
    timeoutMs = DISCOVER_TIMEOUT_MS,
  } = {},
) {
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const checked = await assertSafeRemoteMcpUrl(current, { resolveHost });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      const reqInit = {
        ...init,
        redirect: 'manual',
        signal: ac.signal,
      };
      res =
        fetchImpl === fetch
          ? await pinnedFetch(checked.url, reqInit, checked.addresses)
          : await fetchImpl(checked.url, reqInit);
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new HttpError(504, 'remote MCP server timed out');
      }
      throw new HttpError(502, 'remote MCP server could not be reached');
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc) throw new HttpError(502, 'remote MCP server returned redirect without Location');
      if (hop === maxRedirects)
        throw new HttpError(502, 'remote MCP server exceeded redirect limit');
      current = new URL(loc, checked.url).toString();
      continue;
    }
    return { res, checked };
  }
  throw new HttpError(502, 'remote MCP server redirect failed');
}

/** Classify whether an MCP tool is safely read-only from MCP annotations + conservative verb heuristics. */
export function classifyToolReadOnly(tool) {
  const name = typeof tool?.name === 'string' ? tool.name.trim() : '';
  const description = typeof tool?.description === 'string' ? tool.description.slice(0, 300) : '';
  const annotations =
    tool?.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
  const lower = name.toLowerCase();
  if (annotations.destructiveHint === true) {
    return { name, description, readOnly: false, reason: 'destructiveHint' };
  }
  if (annotations.readOnlyHint === true) {
    return { name, description, readOnly: true, reason: 'readOnlyHint' };
  }
  if (annotations.readOnlyHint === false) {
    return { name, description, readOnly: false, reason: 'readOnlyHint=false' };
  }
  if (WRITE_PREFIXES.some((p) => lower.startsWith(p))) {
    return { name, description, readOnly: false, reason: 'write-verb' };
  }
  if (READ_PREFIXES.some((p) => lower.startsWith(p) || lower === p)) {
    return { name, description, readOnly: true, reason: 'read-verb' };
  }
  return { name, description, readOnly: false, reason: 'unclassified' };
}

/** Parse either application/json or Streamable HTTP text/event-stream JSON-RPC responses. */
export async function readMcpJsonRpc(res) {
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > DISCOVER_MAX_BYTES) {
    throw new HttpError(502, 'remote MCP response exceeded size limit');
  }
  const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const lines = text.split(/\r?\n/);
    let last = null;
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const chunk = line.slice(5).trim();
        if (!chunk || chunk === '[DONE]') continue;
        try {
          last = JSON.parse(chunk);
        } catch {
          // ignore non-JSON keepalive frames
        }
      }
    }
    if (!last) throw new HttpError(502, 'remote MCP SSE stream contained no JSON-RPC message');
    return last;
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(502, 'remote MCP server returned non-JSON response');
  }
}

export function secretNameForConnector(slug, connectorId) {
  const key = `REMOTE_MCP_${String(connectorId)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '_')}`;
  return `tenant--${slug}--${key}`;
}

function normalizeStringArray(raw, regex, maxLen, fallback = []) {
  if (raw === undefined) return fallback;
  if (!Array.isArray(raw)) throw new HttpError(400, 'expected an array of strings');
  const out = [];
  for (const item of raw) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s || !regex.test(s))
      throw new HttpError(400, `invalid list entry: ${String(item).slice(0, 40)}`);
    if (!out.includes(s)) out.push(s);
    if (out.length > maxLen) throw new HttpError(400, `too many entries (max ${maxLen})`);
  }
  return out;
}

export function rowToConnector(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    url: row.url,
    host: row.host,
    authType: row.auth_type ?? row.authType,
    hasSecret: Boolean(row.secret_name ?? row.secretName),
    mode: row.mode || 'read-only',
    allowedTools: Array.isArray(row.allowed_tools ?? row.allowedTools)
      ? (row.allowed_tools ?? row.allowedTools)
      : [],
    allowedPersonas: Array.isArray(row.allowed_personas ?? row.allowedPersonas)
      ? (row.allowed_personas ?? row.allowedPersonas)
      : ['main'],
    discoveredTools: Array.isArray(row.discovered_tools ?? row.discoveredTools)
      ? (row.discovered_tools ?? row.discoveredTools)
      : [],
    status: row.status || 'active',
    oauthMetadata:
      (row.oauth_metadata ?? row.oauthMetadata) &&
      typeof (row.oauth_metadata ?? row.oauthMetadata) === 'object'
        ? (row.oauth_metadata ?? row.oauthMetadata)
        : {},
    createdBy: row.created_by ?? row.createdBy ?? '',
    createdAt: row.created_at ?? row.createdAt ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
    lastVerifiedAt: row.last_verified_at ?? row.lastVerifiedAt ?? null,
  };
}

export class RemoteMcp {
  constructor({
    pool,
    gcp = null,
    audit,
    tenants,
    config = {},
    fetchImpl = fetch,
    resolveHost = null,
    hubSlug = 'hub',
    now = Date.now,
    resolveOAuthToken = null,
  }) {
    this.pool = pool;
    this.gcp = gcp;
    this.audit = audit;
    this.tenants = tenants;
    this.config = {
      enabled: false,
      allowedHosts: [],
      allowWriteTools: false,
      brokerSecret: '',
      ...config,
    };
    this.fetch = fetchImpl;
    this.resolveHost = resolveHost;
    this.hubSlug = hubSlug;
    this.now = now;
    this.resolveOAuthToken = resolveOAuthToken;
  }

  get enabled() {
    return Boolean(this.config.enabled);
  }

  assertEnabled() {
    if (!this.enabled)
      throw new HttpError(404, 'remote MCP integrations are not enabled on this hub');
  }

  isHubAdmin(principal) {
    return (
      principal?.kind === 'hub' ||
      (principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
    );
  }

  isSpokeAdmin(principal, slug) {
    return (
      principal?.kind === 'human' &&
      principal.role === 'spoke-admin' &&
      principal.binding === `tenant:${slug}`
    );
  }

  assertCanManage(principal, slug) {
    if (this.isHubAdmin(principal) || this.isSpokeAdmin(principal, slug)) return;
    throw new HttpError(
      403,
      'only a hub admin or this spoke admin may manage remote MCP connectors',
    );
  }

  assertCanRead(principal, slug) {
    if (
      this.isHubAdmin(principal) ||
      this.isSpokeAdmin(principal, slug) ||
      (principal?.kind === 'tenant' && principal.slug === slug)
    ) {
      return;
    }
    throw new HttpError(403, 'not authorized to read remote MCP connectors for this tenant');
  }

  verifyBrokerSecret(provided) {
    const expected = this.config.brokerSecret;
    if (!expected || typeof provided !== 'string' || !provided) return false;
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(provided, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Discover a remote MCP server's auth metadata and tools (SSRF-safe).
   * Transient `bearerToken` is sent only to the validated remote HTTPS endpoint and never logged or stored.
   */
  async discover(slug, body, principal) {
    this.assertEnabled();
    this.assertCanManage(principal, slug);
    await this.tenants.mustExist(slug);
    const { url, host } = await assertSafeRemoteMcpUrl(body?.url, {
      resolveHost: this.resolveHost,
    });
    const hostAllowed = isHostAllowed(host, this.config.allowedHosts);
    const bearerToken = typeof body?.bearerToken === 'string' ? body.bearerToken.trim() : '';

    // Probe RFC 9728 protected resource metadata (best-effort) to detect OAuth2 or Axle Observer Consent.
    let authHint = {
      type: bearerToken ? 'bearer' : 'none',
      axleObserverConsentUrl: null,
      oauthResource: null,
    };
    try {
      const wellKnownUrl = new URL('/.well-known/oauth-protected-resource', url).toString();
      const { res: wkRes } = await safeFetch(
        wellKnownUrl,
        { method: 'GET', headers: { accept: 'application/json' } },
        { fetchImpl: this.fetch, resolveHost: this.resolveHost, timeoutMs: 4000 },
      );
      if (wkRes.ok) {
        const meta = await wkRes.json().catch(() => null);
        if (meta && typeof meta === 'object') {
          if (
            typeof meta.axle_observer_consent_url === 'string' &&
            meta.axle_observer_consent_url.startsWith('https://')
          ) {
            authHint = {
              type: 'axle-observer',
              axleObserverConsentUrl: meta.axle_observer_consent_url,
              oauthResource: meta.resource || url,
            };
          } else if (
            Array.isArray(meta.authorization_servers) &&
            meta.authorization_servers.length > 0
          ) {
            authHint = {
              type: 'oauth2',
              axleObserverConsentUrl: null,
              oauthResource: meta.resource || url,
              authorizationServers: meta.authorization_servers.slice(0, 4),
            };
          }
        }
      }
    } catch {
      // Optional discovery metadata; ignore failures and proceed to MCP tools/list probe.
    }

    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
    };
    const { res: initRes } = await safeFetch(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'axle-control-api', version: '1.0.0' },
          },
        }),
      },
      { fetchImpl: this.fetch, resolveHost: this.resolveHost },
    );
    if (initRes.status === 401 || initRes.status === 403) {
      return {
        url,
        host,
        hostAllowed,
        requiresAuth: true,
        authHint,
        tools: [],
        readOnlyCount: 0,
        writeCount: 0,
      };
    }
    if (!initRes.ok) {
      throw new HttpError(502, `remote MCP initialize failed with HTTP ${initRes.status}`);
    }
    const sessionId = initRes.headers?.get?.('mcp-session-id') || '';
    const { res: listRes } = await safeFetch(
      url,
      {
        method: 'POST',
        headers: { ...headers, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      },
      { fetchImpl: this.fetch, resolveHost: this.resolveHost },
    );
    if (!listRes.ok) {
      throw new HttpError(502, `remote MCP tools/list failed with HTTP ${listRes.status}`);
    }
    const rpc = await readMcpJsonRpc(listRes);
    const rawTools = Array.isArray(rpc?.result?.tools) ? rpc.result.tools : [];
    const tools = rawTools
      .slice(0, 200)
      .map(classifyToolReadOnly)
      .filter((t) => TOOL_NAME_RE.test(t.name));
    return {
      url,
      host,
      hostAllowed,
      requiresAuth: false,
      authHint,
      tools,
      readOnlyCount: tools.filter((t) => t.readOnly).length,
      writeCount: tools.filter((t) => !t.readOnly).length,
    };
  }

  async list(slug, principal) {
    this.assertEnabled();
    this.assertCanRead(principal, slug);
    await this.tenants.mustExist(slug);
    const { rows } = await this.pool.query(
      `SELECT * FROM remote_mcp_connectors WHERE slug = $1 ORDER BY created_at DESC`,
      [slug],
    );
    return rows.map(rowToConnector);
  }

  async get(slug, id, principal) {
    this.assertEnabled();
    this.assertCanRead(principal, slug);
    if (!CONNECTOR_ID_RE.test(String(id || ''))) throw new HttpError(400, 'invalid connector id');
    const { rows } = await this.pool.query(
      `SELECT * FROM remote_mcp_connectors WHERE slug = $1 AND id = $2`,
      [slug, id],
    );
    if (!rows[0]) throw new HttpError(404, 'unknown remote MCP connector');
    return rowToConnector(rows[0]);
  }

  async storeConnectorSecret(slug, secretName, secretValue, principal) {
    if (!this.gcp) throw new HttpError(503, 'secret manager is not configured');
    if (typeof secretValue !== 'string' || !secretValue.trim()) {
      throw new HttpError(400, 'bearerToken is required for bearer connectors');
    }
    if (Buffer.byteLength(secretValue, 'utf8') > VALUE_MAX_BYTES) {
      throw new HttpError(413, `credential exceeds ${VALUE_MAX_BYTES / 1024} KiB`);
    }
    const labels = {
      'axle-managed-by': 'control-api',
      'axle-kind': 'human',
      'axle-prefix': 'tenant',
      'axle-tenant': slug,
      'axle-purpose': 'remote-mcp',
      'axle-entered-by': labelSafe(principal?.email || actorOf(principal)),
    };
    try {
      await this.gcp.createSecret(secretName, labels);
      await this.gcp.addSecretVersion(secretName, secretValue);
    } catch (err) {
      log.error('remote-mcp secret write failed', { secretName, error: err.message });
      throw new HttpError(502, 'secret manager refused to store remote MCP credential');
    }
  }

  async create(slug, body, principal) {
    this.assertEnabled();
    this.assertCanManage(principal, slug);
    await this.tenants.mustExist(slug);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const name = typeof body.name === 'string' ? body.name.trim().toLowerCase() : '';
    if (!CONNECTOR_NAME_RE.test(name)) {
      throw new HttpError(400, 'name must be lowercase alphanumeric/hyphen (2-32 chars)');
    }
    const { url, host } = await assertSafeRemoteMcpUrl(body.url, {
      resolveHost: this.resolveHost,
    });
    const authType = typeof body.authType === 'string' ? body.authType.trim() : 'none';
    if (!AUTH_TYPES.includes(authType)) {
      throw new HttpError(400, `authType must be one of ${AUTH_TYPES.join(', ')}`);
    }
    const mode = typeof body.mode === 'string' ? body.mode.trim() : 'read-only';
    if (!CONNECTOR_MODES.includes(mode)) {
      throw new HttpError(400, `mode must be one of ${CONNECTOR_MODES.join(', ')}`);
    }
    const hubAdmin = this.isHubAdmin(principal);
    if (mode === 'read-write') {
      if (!this.config.allowWriteTools) {
        throw new HttpError(403, 'write-capable remote MCP connectors are disabled on this hub');
      }
      if (!hubAdmin) {
        throw new HttpError(403, 'only a hub admin may enable read-write remote MCP connectors');
      }
    }
    const allowedTools = normalizeStringArray(body.allowedTools, TOOL_NAME_RE, 200, []);
    const allowedPersonas = normalizeStringArray(body.allowedPersonas, PERSONA_RE, 20, ['main']);
    const discoveredTools = Array.isArray(body.discoveredTools)
      ? body.discoveredTools
          .slice(0, 200)
          .map(classifyToolReadOnly)
          .filter((t) => TOOL_NAME_RE.test(t.name))
      : [];

    const hostAllowed = isHostAllowed(host, this.config.allowedHosts);
    const status =
      hubAdmin || (hostAllowed && mode === 'read-only') ? 'active' : 'pending_approval';

    const id = `rmcp_${randomBytes(8).toString('hex')}`;
    let secretName = '';
    if (authType === 'bearer' || authType === 'axle-observer') {
      secretName = secretNameForConnector(slug, id);
      await this.storeConnectorSecret(slug, secretName, body.bearerToken, principal);
    }

    const actor = actorOf(principal);
    const nowIso = new Date(this.now()).toISOString();
    const { rows } = await this.pool.query(
      `INSERT INTO remote_mcp_connectors
        (id, slug, name, url, host, auth_type, secret_name, mode, allowed_tools, allowed_personas,
         discovered_tools, status, oauth_metadata, created_by, created_at, updated_at, last_verified_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16)
       RETURNING *`,
      [
        id,
        slug,
        name,
        url,
        host,
        authType,
        secretName,
        mode,
        JSON.stringify(allowedTools),
        JSON.stringify(allowedPersonas),
        JSON.stringify(discoveredTools),
        status,
        JSON.stringify(
          body.oauthMetadata && typeof body.oauthMetadata === 'object' ? body.oauthMetadata : {},
        ),
        actor,
        nowIso,
        discoveredTools.length ? nowIso : null,
      ],
    );
    await this.audit.append({
      slug,
      event: 'remote_mcp.created',
      actor,
      subject: id,
      data: {
        id,
        name,
        host,
        authType,
        mode,
        status,
        toolCount: allowedTools.length,
        personas: allowedPersonas,
      },
    });
    return rowToConnector(rows[0]);
  }

  async update(slug, id, body, principal) {
    this.assertEnabled();
    this.assertCanManage(principal, slug);
    if (!CONNECTOR_ID_RE.test(String(id || ''))) throw new HttpError(400, 'invalid connector id');
    const { rows: existingRows } = await this.pool.query(
      `SELECT * FROM remote_mcp_connectors WHERE slug = $1 AND id = $2`,
      [slug, id],
    );
    const current = existingRows[0];
    if (!current) throw new HttpError(404, 'unknown remote MCP connector');
    const hubAdmin = this.isHubAdmin(principal);
    const nextAllowedTools =
      body.allowedTools !== undefined
        ? normalizeStringArray(body.allowedTools, TOOL_NAME_RE, 200, [])
        : current.allowed_tools;
    const nextAllowedPersonas =
      body.allowedPersonas !== undefined
        ? normalizeStringArray(body.allowedPersonas, PERSONA_RE, 20, ['main'])
        : current.allowed_personas;
    let nextStatus = current.status;
    if (body.status !== undefined) {
      const s = String(body.status);
      if (!CONNECTOR_STATUSES.includes(s)) throw new HttpError(400, 'invalid status');
      if (current.status === 'pending_approval' && s === 'active' && !hubAdmin) {
        throw new HttpError(403, 'only a hub admin may approve a pending remote MCP connector');
      }
      nextStatus = s;
    }
    if (typeof body.bearerToken === 'string' && body.bearerToken.trim()) {
      const secretName = current.secret_name || secretNameForConnector(slug, id);
      await this.storeConnectorSecret(slug, secretName, body.bearerToken, principal);
    }
    const nowIso = new Date(this.now()).toISOString();
    const { rows } = await this.pool.query(
      `UPDATE remote_mcp_connectors
          SET allowed_tools = $3,
              allowed_personas = $4,
              status = $5,
              updated_at = $6
        WHERE slug = $1 AND id = $2
        RETURNING *`,
      [
        slug,
        id,
        JSON.stringify(nextAllowedTools),
        JSON.stringify(nextAllowedPersonas),
        nextStatus,
        nowIso,
      ],
    );
    await this.audit.append({
      slug,
      event: 'remote_mcp.updated',
      actor: actorOf(principal),
      subject: id,
      data: { id, status: nextStatus, toolCount: nextAllowedTools.length },
    });
    return rowToConnector(rows[0]);
  }

  async remove(slug, id, principal) {
    this.assertEnabled();
    this.assertCanManage(principal, slug);
    if (!CONNECTOR_ID_RE.test(String(id || ''))) throw new HttpError(400, 'invalid connector id');
    const { rows } = await this.pool.query(
      `DELETE FROM remote_mcp_connectors WHERE slug = $1 AND id = $2 RETURNING id, name, host`,
      [slug, id],
    );
    if (!rows[0]) throw new HttpError(404, 'unknown remote MCP connector');
    await this.audit.append({
      slug,
      event: 'remote_mcp.deleted',
      actor: actorOf(principal),
      subject: id,
      data: { id, name: rows[0].name, host: rows[0].host },
    });
    return { id, deleted: true };
  }

  /**
   * Internal short-TTL credential broker for governed-gateway (U4).
   * Strictly hub-token or REMOTE_MCP_BROKER_SECRET authenticated; never reachable by spokes or humans.
   */
  async brokerCredentials(slug, id, { principal, brokerHeader }) {
    this.assertEnabled();
    const authorized = principal?.kind === 'hub' || this.verifyBrokerSecret(brokerHeader);
    if (!authorized) {
      throw new HttpError(
        403,
        'internal remote MCP credential broker requires gateway service auth',
      );
    }
    if (!CONNECTOR_ID_RE.test(String(id || ''))) throw new HttpError(400, 'invalid connector id');
    const { rows } = await this.pool.query(
      `SELECT * FROM remote_mcp_connectors WHERE slug = $1 AND id = $2`,
      [slug, id],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'unknown remote MCP connector');
    if (row.status !== 'active') {
      throw new HttpError(409, `remote MCP connector is ${row.status}`);
    }
    let bearerToken = null;
    if (row.secret_name) {
      if (!this.gcp || typeof this.gcp.accessManagedSecretValue !== 'function') {
        throw new HttpError(503, 'secret manager credential read is not configured');
      }
      const rawSecret = await this.gcp.accessManagedSecretValue(row.secret_name);
      bearerToken =
        this.resolveOAuthToken && row.auth_type === 'oauth2'
          ? await this.resolveOAuthToken(row, rawSecret)
          : rawSecret;
    }
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      url: row.url,
      host: row.host,
      authType: row.auth_type,
      mode: row.mode,
      allowedTools: row.allowed_tools,
      allowedPersonas: row.allowed_personas,
      status: row.status,
      bearerToken,
    };
  }
}
