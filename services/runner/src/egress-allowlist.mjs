// F4 egress allowlist. Off, every host is allowed and the caller connects as today.
// On, a host that is not the source name or a configured package mirror is refused
// before a socket is opened. A leading dot matches that name and its subdomains,
// the same rule Squid's dstdomain uses.

export function normalizeHost(host) {
  return String(host || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
}

/** True when `host` is listed. `.example.com` matches example.com and every subdomain. */
export function hostListed(host, allow) {
  const name = normalizeHost(host);
  if (!name || name.includes('/') || name.includes('@')) return false;
  for (const raw of Array.isArray(allow) ? allow : []) {
    const rule = normalizeHost(raw);
    if (!rule) continue;
    if (rule.startsWith('.')) {
      const base = rule.slice(1);
      if (!base) continue;
      if (name === base || name.endsWith(`.${base}`)) return true;
    } else if (name === rule) {
      return true;
    }
  }
  return false;
}

/**
 * `enabled` false keeps today's behavior: the connection is allowed.
 * `enabled` true allows a listed host and denies any other.
 */
export function egressDecision(host, { enabled = false, allow = [] } = {}) {
  const name = normalizeHost(host);
  if (enabled !== true) return { allow: true, reason: 'flag-off', host: name };
  if (hostListed(name, allow)) return { allow: true, reason: 'listed', host: name };
  return { allow: false, reason: 'unlisted', host: name };
}

/**
 * Policy check in front of a connection. An unlisted host does not call `connect`.
 * Returns `{ ok, denied, host, result }`.
 */
export async function connectAllowed(host, { enabled = false, allow = [], connect } = {}) {
  const decision = egressDecision(host, { enabled, allow });
  if (!decision.allow) return { ok: false, denied: true, host: decision.host };
  const result = typeof connect === 'function' ? await connect(decision.host) : undefined;
  return { ok: true, denied: false, host: decision.host, result };
}
