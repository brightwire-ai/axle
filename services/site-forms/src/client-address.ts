/**
 * Client address for the per-client rate bucket.
 *
 * A browser or script can prepend any value to X-Forwarded-For. The trusted
 * edge appends the address it actually observed, and the next hop appends
 * itself, so the client address is the second-to-last entry — never the
 * first. An earlier change flagged the first-entry rule and landed no code; it is
 * evidence only.
 *
 * An untrusted socket peer, an empty trusted-CIDR list, or a single or
 * malformed X-Forwarded-For falls back to the socket peer. Other forwarded
 * headers are never consulted. Falling back does not reject the request.
 */
import { BlockList, isIP } from 'node:net';

export function normalizeIp(raw: string): string | null {
  let s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']') && s.length > 2) s = s.slice(1, -1);
  if (s.toLowerCase().startsWith('::ffff:')) {
    const v4 = s.slice('::ffff:'.length);
    if (isIP(v4) === 4) return v4;
  }
  const kind = isIP(s);
  if (kind === 4) return s;
  if (kind === 6) return s.toLowerCase();
  return null;
}

export function ipInCidrs(ip: string, cidrs: readonly string[]): boolean {
  const norm = normalizeIp(ip);
  if (!norm || cidrs.length === 0) return false;
  const family = isIP(norm) === 6 ? 'ipv6' : 'ipv4';
  const bl = new BlockList();
  let added = false;
  for (const cidr of cidrs) {
    const slash = cidr.lastIndexOf('/');
    if (slash <= 0) continue;
    const base = cidr.slice(0, slash);
    const bits = Number(cidr.slice(slash + 1));
    const baseFamily = isIP(base);
    if ((baseFamily !== 4 && baseFamily !== 6) || !Number.isInteger(bits)) continue;
    const type = baseFamily === 6 ? 'ipv6' : 'ipv4';
    if (type !== family) continue;
    try {
      bl.addSubnet(base, bits, type);
      added = true;
    } catch {
      // skip a CIDR BlockList will not accept
    }
  }
  if (!added) return false;
  try {
    return bl.check(norm, family);
  } catch {
    return false;
  }
}

export interface ClientAddressInput {
  socketPeer: string;
  xForwardedFor: string | undefined;
  trustedCidrs: readonly string[];
}

/**
 * Rate-limit key for this request.
 * Trusted peer + at least two well-formed X-Forwarded-For entries → second-to-last.
 * Every other case → the socket peer (headers ignored).
 */
export function clientAddress(input: ClientAddressInput): string {
  const peer = normalizeIp(input.socketPeer) ?? input.socketPeer.trim();
  const trusted = input.trustedCidrs.length > 0 && ipInCidrs(peer, input.trustedCidrs);
  if (!trusted) return peer;
  const raw = input.xForwardedFor;
  if (raw === undefined || raw.length === 0) return peer;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length < 2) return peer;
  const parsed: string[] = [];
  for (const part of parts) {
    const ip = normalizeIp(part);
    if (ip === null) return peer;
    parsed.push(ip);
  }
  return parsed[parsed.length - 2] ?? peer;
}
