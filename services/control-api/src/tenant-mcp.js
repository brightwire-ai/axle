// Tenant-built MCP server registration (issue 75).
// A spoke lists servers in tenantMcpServers. Registration is refused unless the
// manifest carries a risk tier per tool, declared egress, a status smoke tool,
// a digest-pinned image, and a signature reference. The spoke never stores a
// delegated user token; that mode uses the existing credential path only.
// A remote URL, when present, must satisfy the same static rules as
// assertSafeRemoteMcpUrl (HTTPS, no embedded credentials, no private hosts).

import net from 'node:net';

export const TENANT_MCP_NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
export const TENANT_MCP_TIERS = Object.freeze(['read', 'write', 'destructive']);
export const TENANT_MCP_IDENTITY = Object.freeze(['service', 'delegated-user']);
const DIGEST_IMAGE_RE = /^[a-z0-9.-]+(?::[0-9]+)?(?:\/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$/;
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

function isPrivateIpv4(ip) {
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

function isPrivateIp(host) {
  const kind = net.isIP(host);
  if (kind === 4) return isPrivateIpv4(host);
  if (kind === 6) {
    const h = host.toLowerCase();
    return (
      h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')
    );
  }
  return false;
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
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return 'url hostname is required';
  if (BLOCKED_EXACT_HOSTS.has(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return 'remote MCP host is blocked (internal or loopback address)';
  }
  if (net.isIP(host) && isPrivateIp(host)) {
    return 'remote MCP IP address is private or reserved';
  }
  return '';
}

function tokenFieldPresent(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return TOKEN_KEYS.some((key) => entry[key] != null && entry[key] !== '');
}

/**
 * Validate one tenant MCP registration. Returns { ok, reasons, server }.
 * `server` is a copy without credential values.
 */
export function validateTenantMcpServer(entry) {
  const reasons = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, reasons: ['tenant MCP registration must be a mapping'], server: null };
  }
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (!TENANT_MCP_NAME_RE.test(name)) {
    reasons.push('name must be a lowercase slug');
  }
  const image = typeof entry.image === 'string' ? entry.image.trim() : '';
  if (!DIGEST_IMAGE_RE.test(image)) {
    reasons.push('image must be pinned by sha256 digest');
  }
  const signatureRef = typeof entry.signatureRef === 'string' ? entry.signatureRef.trim() : '';
  if (!signatureRef) {
    reasons.push('signature reference is required');
  }
  const identityMode = entry.identityMode || 'service';
  if (!TENANT_MCP_IDENTITY.includes(identityMode)) {
    reasons.push('identityMode must be service or delegated-user');
  }
  if (tokenFieldPresent(entry)) {
    reasons.push('registration must not store a user token or credential value');
  }
  if (!Array.isArray(entry.egress)) {
    reasons.push('declared egress is required');
  } else {
    for (const rule of entry.egress) {
      if (!rule || typeof rule !== 'object' || !Array.isArray(rule.hosts)) {
        reasons.push('each egress entry must declare hosts');
        break;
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
export function registeredTenantMcpServers(list) {
  if (!Array.isArray(list)) return [];
  const names = [];
  for (const entry of list) {
    const result = validateTenantMcpServer(entry);
    if (result.ok && !names.includes(result.server.name)) names.push(result.server.name);
  }
  return names;
}

/** Remote URLs of validated registrations, for the async DNS guard. */
export function registeredTenantMcpUrls(list) {
  if (!Array.isArray(list)) return [];
  const urls = [];
  for (const entry of list) {
    const result = validateTenantMcpServer(entry);
    if (result.ok && result.server.url) urls.push(result.server.url);
  }
  return urls;
}
