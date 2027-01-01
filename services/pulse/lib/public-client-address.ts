/**
 * Client address used as the public rate-limit key.
 *
 * The leftmost X-Forwarded-For entry is caller-controlled. The trusted proxy
 * hop is the rightmost untrusted entry, or the entry selected by a configured
 * trusted-hop count (default 1 = rightmost). x-real-ip is used only when
 * X-Forwarded-For is absent.
 */

const DEFAULT_TRUSTED_HOPS = 1;

export interface PublicClientAddressOptions {
  trustedHops?: number;
  trustedCidrs?: readonly string[];
}

function parseHopCount(raw: string | undefined): number {
  if (raw == null || raw.trim() === '') return DEFAULT_TRUSTED_HOPS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_TRUSTED_HOPS;
  return n;
}

function parseCidrs(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = (n << 8) + v;
  }
  return n >>> 0;
}

function ipInCidr(ip: string, cidr: string): boolean {
  const slash = cidr.lastIndexOf('/');
  const base = slash === -1 ? cidr : cidr.slice(0, slash);
  const bits = slash === -1 ? 32 : Number(cidr.slice(slash + 1));
  const addr = ipv4ToInt(ip);
  const net = ipv4ToInt(base);
  if (addr == null || net == null || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    return ip === cidr;
  }
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (addr & mask) === (net & mask);
}

function isTrusted(ip: string, cidrs: readonly string[]): boolean {
  return cidrs.some((cidr) => ipInCidr(ip, cidr));
}

function forwardedParts(header: string | null): string[] {
  if (!header) return [];
  return header
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Derive the rate-limit client address from request headers. */
export function publicClientAddress(
  headers: { get(name: string): string | null },
  opts: PublicClientAddressOptions = {},
): string {
  const hops = opts.trustedHops ?? parseHopCount(process.env.PULSE_TRUSTED_PROXY_HOPS);
  const cidrs = opts.trustedCidrs ?? parseCidrs(process.env.PULSE_TRUSTED_PROXY_CIDRS);
  const parts = forwardedParts(headers.get('x-forwarded-for'));

  if (parts.length > 0) {
    if (cidrs.length > 0) {
      for (let i = parts.length - 1; i >= 0; i -= 1) {
        const entry = parts[i] ?? '';
        if (!isTrusted(entry, cidrs)) return entry;
      }
      // Every forwarded hop is trusted, so the leftmost value is still
      // caller-controlled. Use the closest hop instead.
      return parts[parts.length - 1] ?? 'unknown';
    }
    const idx = Math.max(0, parts.length - hops);
    return parts[idx] || 'unknown';
  }

  return headers.get('x-real-ip')?.trim() || 'unknown';
}
