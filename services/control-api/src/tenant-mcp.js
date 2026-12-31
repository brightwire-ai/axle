// Tenant-built MCP server registration (issue 75).
// A spoke lists servers in tenantMcpServers. Registration is refused unless the
// manifest carries a risk tier per tool, declared egress, a status smoke tool,
// a digest-pinned image, and a signature reference bound to that digest.
// Declared egress hosts must already be on the spoke allowlist. The spoke never
// stores a delegated user token; that mode uses the existing credential path only.
// A remote URL, when present, must satisfy the same address rules as the remote
// MCP URL guard.

import net from 'node:net';
import { isPrivateIp } from './remote-mcp.js';

export const TENANT_MCP_NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
export const TENANT_MCP_TIERS = Object.freeze(['read', 'write', 'destructive']);
export const TENANT_MCP_IDENTITY = Object.freeze(['service', 'delegated-user']);
/** Built-in MCP and spoke client names a tenant registration must not reuse. */
export const BUILTIN_MCP_SERVER_NAMES = Object.freeze([
  'akaunting',
  'aws',
  'cloudflare',
  'crm',
  'drawio',
  'fireflies',
  'gdrive',
  'github',
  'gmail',
  'image-gen',
  'mail',
  'mattermost',
  'mempalace',
  'mempalace-legacy',
  'mercury',
  'ms-teams',
  'outlook',
  'pageforge',
  'planka',
  'rag',
  'rag-api',
  'serpapi',
  'sharepoint',
  'sign',
  'youtube',
]);
const DIGEST_IMAGE_RE = /^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$/;
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const ALLOWED_KEYS = new Set([
  'name',
  'image',
  'signatureRef',
  'identityMode',
  'url',
  'egress',
  'tools',
]);
const TOKEN_KEYS = Object.freeze([
  'userToken',
  'accessToken',
  'refreshToken',
  'bearerToken',
  'token',
  'clientSecret',
  'password',
  'credential',
  'credentials',
]);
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

export function isBuiltinMcpServerName(name) {
  const n = String(name || '');
  return BUILTIN_MCP_SERVER_NAMES.some((builtin) => n === builtin || n.startsWith(`${builtin}-`));
}

export function egressHostsFromAllowlist(allowlist) {
  const hosts = [];
  if (!Array.isArray(allowlist)) return hosts;
  for (const entry of allowlist) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hosts)) continue;
    for (const host of entry.hosts) {
      if (typeof host === 'string' && host.trim()) hosts.push(host.trim().toLowerCase());
    }
  }
  return hosts;
}

function hostAllowed(host, allowedHosts) {
  const h = String(host || '')
    .trim()
    .toLowerCase();
  if (!h) return false;
  for (const raw of allowedHosts) {
    const pattern = String(raw || '')
      .trim()
      .toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith('.')) {
      const base = pattern.slice(1);
      if (h === base || h.endsWith(pattern)) return true;
    } else if (h === pattern) {
      return true;
    }
  }
  return false;
}

function normalizeUrlHost(hostname) {
  return String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** IPv4 embedded in an IPv4-mapped IPv6 literal, dotted or hex form. */
function mappedIpv4(host) {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (!hex) return '';
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function blockedAddress(host) {
  if (net.isIP(host) && isPrivateIp(host)) return true;
  const mapped = mappedIpv4(host);
  return Boolean(mapped && isPrivateIp(mapped));
}

/** Static subset of the remote MCP URL guard. DNS is checked by assertSafeRemoteMcpUrl. */
export function assertStaticRemoteMcpUrl(rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input || input.length > 2048) {
    return 'url must be a valid HTTPS URL (max 2048 chars)';
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return 'url is not a valid URL';
  }
  if (parsed.protocol !== 'https:') return 'remote MCP servers must use https://';
  if (parsed.username || parsed.password) return 'url must not include embedded credentials';
  const host = normalizeUrlHost(parsed.hostname);
  if (!host) return 'url hostname is required';
  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return 'remote MCP host is blocked (internal or loopback address)';
  }
  if (blockedAddress(host)) {
    return 'remote MCP IP address is private or reserved';
  }
  return '';
}

function tokenFieldPresent(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return TOKEN_KEYS.some((key) => entry[key] != null && entry[key] !== '');
}

function imageDigest(image) {
  const m = /@sha256:([a-f0-9]{64})$/.exec(String(image || ''));
  return m ? m[1] : '';
}

/**
 * Validate one tenant MCP registration. Returns { ok, reasons, server }.
 * `server` is a copy without credential values.
 * `options.allowedHosts` is the spoke egress allowlist. A declared host that is
 * not already on that list is refused.
 */
export function validateTenantMcpServer(entry, options = {}) {
  const reasons = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, reasons: ['tenant MCP registration must be a mapping'], server: null };
  }
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_KEYS.has(key)) reasons.push(`unknown field ${key}`);
  }
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!TENANT_MCP_NAME_RE.test(name)) {
    reasons.push('name must be a lowercase slug');
  } else if (isBuiltinMcpServerName(name)) {
    reasons.push(`name ${name} collides with a built-in MCP server`);
  }
  const image = typeof entry.image === 'string' ? entry.image.trim() : '';
  if (!DIGEST_IMAGE_RE.test(image)) {
    reasons.push('image must be pinned by sha256 digest');
  }
  const signatureRef = typeof entry.signatureRef === 'string' ? entry.signatureRef.trim() : '';
  if (!signatureRef) {
    reasons.push('signature reference is required');
  } else {
    const digest = imageDigest(image);
    if (!digest || !signatureRef.toLowerCase().includes(digest)) {
      reasons.push('signature reference must name the image digest');
    }
  }
  const identityMode = entry.identityMode || 'service';
  if (!TENANT_MCP_IDENTITY.includes(identityMode)) {
    reasons.push('identityMode must be service or delegated-user');
  }
  if (tokenFieldPresent(entry)) {
    reasons.push('registration must not store a user token or credential value');
  }
  const allowedHosts = Array.isArray(options.allowedHosts) ? options.allowedHosts : [];
  if (!Array.isArray(entry.egress)) {
    reasons.push('declared egress is required');
  } else {
    for (const rule of entry.egress) {
      if (!rule || typeof rule !== 'object' || !Array.isArray(rule.hosts)) {
        reasons.push('each egress entry must declare hosts');
        break;
      }
      for (const host of rule.hosts) {
        if (typeof host !== 'string' || !HOST_RE.test(host.trim().toLowerCase())) {
          reasons.push('egress host must be a DNS hostname');
          break;
        }
        if (!hostAllowed(host, allowedHosts)) {
          reasons.push(`egress host ${host} is not on the spoke allowlist`);
        }
      }
    }
  }
  if (!Array.isArray(entry.tools) || entry.tools.length === 0) {
    reasons.push('tools with a risk tier are required');
  } else {
    let smoke = false;
    for (const tool of entry.tools) {
      if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name) {
        reasons.push('each tool must have a name');
        continue;
      }
      if (!TENANT_MCP_TIERS.includes(tool.tier)) {
        reasons.push(`tool ${tool.name} has no risk tier`);
      }
      if (tool.name === `${name}_status` && tool.tier === 'read') smoke = true;
    }
    if (!smoke) reasons.push(`status smoke tool ${name}_status (tier read) is required`);
  }
  if (entry.url != null && entry.url !== '') {
    const urlProblem = assertStaticRemoteMcpUrl(entry.url);
    if (urlProblem) reasons.push(urlProblem);
  }
  if (reasons.length) return { ok: false, reasons, server: null };
  const server = {
    name,
    image,
    signatureRef,
    identityMode,
    egress: entry.egress,
    tools: entry.tools.map((t) => ({ name: t.name, tier: t.tier })),
  };
  if (entry.url) server.url = String(entry.url).trim();
  return { ok: true, reasons: [], server };
}

/** Names of tenant MCP servers whose manifests pass validation. Invalid entries are omitted. */
export function registeredTenantMcpServers(list, options = {}) {
  if (!Array.isArray(list)) return [];
  const names = [];
  for (const entry of list) {
    const result = validateTenantMcpServer(entry, options);
    if (result.ok && !names.includes(result.server.name)) names.push(result.server.name);
  }
  return names;
}

/** Remote URLs of validated registrations, for the async DNS guard. */
export function registeredTenantMcpUrls(list, options = {}) {
  if (!Array.isArray(list)) return [];
  const urls = [];
  for (const entry of list) {
    const result = validateTenantMcpServer(entry, options);
    if (result.ok && result.server.url) urls.push(result.server.url);
  }
  return urls;
}
