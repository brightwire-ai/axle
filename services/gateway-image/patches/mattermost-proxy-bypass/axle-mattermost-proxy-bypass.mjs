// Exact-host bypass for the tenant Mattermost service while OpenClaw's managed
// proxy is active. proxy-lifecycle blanks NO_PROXY, and @openclaw/proxyline
// managed mode does not read it. The chart publishes one hostname in
// AXLE_MATTERMOST_DIRECT_HOST (the channels.mattermost.baseUrl host). Nothing
// else — not .svc, not metadata, not a suffix — goes direct.
const DIRECT_HOST_ENV = 'AXLE_MATTERMOST_DIRECT_HOST';
const DIRECT_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);

function normalizeHost(value) {
  if (typeof value !== 'string') return '';
  let host = value.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');
  return host;
}

/** The one hostname allowed to skip the managed proxy, or "" when unset or unsafe. */
export function mattermostDirectHost(env = process.env) {
  const host = normalizeHost(env[DIRECT_HOST_ENV]);
  if (!host || host.length > 253) return '';
  if (
    host.includes('*') ||
    host.startsWith('.') ||
    host.includes(',') ||
    host.includes('/') ||
    /\s/.test(host)
  )
    return '';
  // A single colon is host:port, which is not a hostname. IPv6 has more than one.
  if (host.split(':').length - 1 === 1) return '';
  return host;
}

/**
 * proxyline managed-mode bypassPolicy. True only for HTTP(S) and WS(S) whose
 * hostname is exactly AXLE_MATTERMOST_DIRECT_HOST. Any parse failure is proxied.
 */
export function mattermostManagedProxyBypass(request, env = process.env) {
  try {
    const expected = mattermostDirectHost(env);
    if (!expected) return false;
    const raw = request && typeof request.url === 'string' ? request.url : '';
    const url = new URL(raw);
    if (!DIRECT_PROTOCOLS.has(url.protocol)) return false;
    return normalizeHost(url.hostname) === expected;
  } catch {
    return false;
  }
}
