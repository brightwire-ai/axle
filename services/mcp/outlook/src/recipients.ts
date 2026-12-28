/**
 * Strict recipient parsing for the per-tenant allowedRecipientDomains guard.
 *
 * Only used when a tenant policy sets allowedRecipientDomains (no tenant policy =
 * today's behaviour: recipients only need an '@'). In strict mode an address must
 * be ONE plain ASCII `local@domain`: display names ("CEO" <a@b>), route addresses
 * (@relay:a@b), comments (a@b(x)), quoted local parts, IP literals (a@[1.2.3.4]),
 * lists (a@b, c@d), percent/bang routing (a%evil@b, evil!a@b), several '@', and any
 * non-ASCII, whitespace or control character (look-alike / IDN / fullwidth / zero-width
 * forms) are refused. The domain must then equal an allowed domain exactly
 * (case-insensitive): subdomains and suffix look-alikes do not match.
 *
 * Pure helpers with no Graph or policy imports (unit-tested directly).
 */

/** RFC 5322 dot-atom local part without '%' and '!' (legacy routing hacks). */
const LOCAL_RE = /^[A-Za-z0-9#$&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9#$&'*+/=?^_`{|}~-]+)*$/;
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);

/**
 * Lowercased plain ASCII host name (two or more labels, no trailing dot, no IP literal), or null.
 * The chart schema ($defs.outlookTenantPolicy) uses the same rules, so a fleet value that
 * renders is one this server accepts.
 */
export function normalizeDomain(raw: string | undefined): string | null {
  const d = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!d || d.length > 253 || /[^\x21-\x7e]/.test(d)) return null;
  if (!DOMAIN_RE.test(d)) return null;
  // The top label starts with a letter, as every TLD does (xn-- included): 1.2.3.4 is an IPv4 address.
  if (!/^[a-z]/.test(d.slice(d.lastIndexOf('.') + 1))) return null;
  return d;
}

export type ParsedAddress =
  | { ok: true; address: string; domain: string }
  | { ok: false; reason: string };

/** Parse one plain `local@domain` address; see the module comment for what is refused. */
export function parseStrictAddress(raw: string | undefined): ParsedAddress {
  const a = String(raw ?? '').trim();
  if (!a) return { ok: false, reason: 'empty address' };
  if (a.length > 320) return { ok: false, reason: 'address exceeds 320 characters' };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[^\x00-\x7e]/.test(a)) {
    return {
      ok: false,
      reason:
        'non-ASCII characters are refused (look-alike, IDN, fullwidth and zero-width forms do not match; use the plain ASCII address)',
    };
  }
  if (/[<>"(),;:[\]\\]/.test(a)) {
    return {
      ok: false,
      reason:
        'display names, route addresses, comments, quoted or bracketed forms and lists are refused; pass one plain address',
    };
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\x00-\x20]/.test(a))
    return { ok: false, reason: 'whitespace and control characters are refused' };
  const at = a.indexOf('@');
  if (at < 0 || at !== a.lastIndexOf('@'))
    return { ok: false, reason: "an address must contain exactly one '@'" };
  const local = a.slice(0, at);
  if (!local || local.length > 64 || !LOCAL_RE.test(local)) {
    return {
      ok: false,
      reason: "local part is not a plain dot-atom ('%' and '!' routing forms are refused)",
    };
  }
  const domain = normalizeDomain(a.slice(at + 1));
  if (!domain) return { ok: false, reason: 'domain is not a plain ASCII host name' };
  return { ok: true, address: `${local}@${domain}`, domain };
}

/**
 * Why `address` is not allowed under `allowedDomains` (already normalized), or null when it is.
 * Exact domain match only: `sub.example.com` does not match `example.com`.
 */
export function recipientDomainViolation(
  address: string,
  allowedDomains: readonly string[],
): string | null {
  const p = parseStrictAddress(address);
  if (!p.ok) return p.reason;
  if (!allowedDomains.includes(p.domain))
    return `domain '${p.domain}' is not in the tenant's allowed recipient domains`;
  return null;
}
