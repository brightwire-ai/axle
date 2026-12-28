/**
 * Header lookup and address parsing for the Mailgun parsed-message format.
 *
 * Mailgun posts `message-headers` (a JSON array of [name, value] pairs) and
 * also each MIME header as its own form field (`Message-Id`, `In-Reply-To`,
 * `X-Mailgun-Sflag`, ...). Lookups are case-insensitive and prefer the JSON
 * array, falling back to the individual fields.
 */

export type FormFields = Record<string, unknown>;

export function fieldString(fields: FormFields, name: string): string | undefined {
  const v = fields[name];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return undefined;
}

export class HeaderMap {
  private readonly byName = new Map<string, string[]>();

  static fromFields(fields: FormFields): HeaderMap {
    const hm = new HeaderMap();
    const raw = fieldString(fields, 'message-headers');
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const pair of parsed) {
            if (
              Array.isArray(pair) &&
              typeof pair[0] === 'string' &&
              pair[1] !== undefined &&
              pair[1] !== null
            ) {
              hm.add(pair[0], String(pair[1]));
            }
          }
        }
      } catch {
        // malformed message-headers: fall back to the individual fields only
      }
    }
    // Individual header fields: Mailgun sends each MIME header capitalized
    // (`Message-Id`); only add ones we have not already seen from the JSON.
    for (const [k, v] of Object.entries(fields)) {
      if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(k)) continue;
      if (hm.has(k)) continue;
      const s =
        typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
      if (s !== undefined) hm.add(k, s);
    }
    return hm;
  }

  add(name: string, value: string): void {
    const k = name.toLowerCase();
    const arr = this.byName.get(k) ?? [];
    arr.push(value);
    this.byName.set(k, arr);
  }

  has(name: string): boolean {
    return this.byName.has(name.toLowerCase());
  }

  get(name: string): string | undefined {
    return this.byName.get(name.toLowerCase())?.[0];
  }

  all(name: string): string[] {
    return this.byName.get(name.toLowerCase()) ?? [];
  }
}

export interface Address {
  address: string;
  name: string;
}

/** Parses `Name <addr>`, `"Name" <addr>` or a bare address. Address is lowercased. Null if no address. */
export function parseAddress(raw: string | undefined): Address | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const m = /^(.*?)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/.exec(s);
  if (m) {
    const name = (m[1] ?? '')
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .trim();
    return { address: (m[2] ?? '').toLowerCase(), name };
  }
  const bare = /([^\s<>,;"]+@[^\s<>,;"]+)/.exec(s);
  if (bare) return { address: (bare[1] ?? '').toLowerCase(), name: '' };
  return null;
}

/** Splits a To/Cc header on commas outside quotes and angle brackets; returns lowercased addresses. */
export function parseAddressList(raw: string | undefined): string[] {
  if (!raw) return [];
  const parts: string[] = [];
  let cur = '';
  let inQuote = false;
  let inAngle = false;
  for (const ch of raw) {
    if (ch === '"' && !inAngle) inQuote = !inQuote;
    else if (ch === '<' && !inQuote) inAngle = true;
    else if (ch === '>' && !inQuote) inAngle = false;
    if (ch === ',' && !inQuote && !inAngle) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  const out: string[] = [];
  for (const p of parts) {
    const a = parseAddress(p);
    if (a) out.push(a.address);
  }
  return out;
}

/** `<a@b>` -> `a@b`, lowercased and trimmed. */
export function normalizeRecipient(raw: string | undefined): string {
  if (!raw) return '';
  const a = parseAddress(raw);
  return a ? a.address : raw.trim().toLowerCase();
}

export function domainOf(address: string): string {
  const i = address.lastIndexOf('@');
  return i >= 0 ? address.slice(i + 1).toLowerCase() : '';
}

export function localPartOf(address: string): string {
  const i = address.lastIndexOf('@');
  return i >= 0 ? address.slice(0, i).toLowerCase() : address.toLowerCase();
}
