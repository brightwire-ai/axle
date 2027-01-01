/**
 * Thin Cloudflare API v4 helpers bound to a single tenant's API token.
 *
 * Token always comes from TenantCreds (resolved slug). Callers never supply
 * the secret. Secrets are never logged or returned.
 */
import type { TenantCreds } from './tenants.js';

const CF_API = 'https://api.cloudflare.com/client/v4';

/** A path segment the WHATWG URL parser treats as . or .. (also %2e forms). */
function isDotSegment(seg: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(seg);
  } catch {
    decoded = seg;
  }
  return decoded === '.' || decoded === '..';
}

function encodePathId(id: string): string {
  return encodeURIComponent(id.trim());
}

function cloudflarePathname(path: string): string {
  if (path.startsWith('http://') || path.startsWith('https://')) {
    return new URL(path).pathname;
  }
  return path.split(/[?#]/, 1)[0] ?? '';
}

/** fetch resolves . and .. before sending; refuse those segments even after encoding. */
export function assertSafeCloudflarePath(path: string): void {
  const pathname = cloudflarePathname(path);
  if (pathname.split(/[\\/]/).some((seg) => seg !== '' && isDotSegment(seg))) {
    throw new CloudflareApiError(
      'refusing a Cloudflare path with a . or .. segment; no Cloudflare call was made',
      400,
      null,
    );
  }
}

export type CfZone = {
  id: string;
  name: string;
  status?: string;
  account?: { id?: string; name?: string };
};

export type CfDnsRecord = {
  id: string;
  zone_id?: string;
  type: string;
  name: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
  proxiable?: boolean;
  comment?: string | null;
};

export type CfApiResult<T> = {
  success: boolean;
  errors?: { code?: number; message?: string }[];
  messages?: unknown[];
  result?: T;
  result_info?: { page?: number; per_page?: number; total_count?: number; count?: number };
};

export class CloudflareApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'CloudflareApiError';
    this.status = status;
    this.body = body;
  }
}

async function cfFetch<T>(
  creds: TenantCreds,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  assertSafeCloudflarePath(path);
  const url = path.startsWith('http') ? path : `${CF_API}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.apiToken}`,
    Accept: 'application/json',
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();
  let parsed: CfApiResult<T> | null = null;
  try {
    parsed = text ? (JSON.parse(text) as CfApiResult<T>) : null;
  } catch {
    throw new CloudflareApiError(
      `Cloudflare non-JSON response (${res.status})`,
      res.status,
      text.slice(0, 500),
    );
  }

  if (!res.ok || !parsed?.success) {
    const errMsg =
      parsed?.errors
        ?.map((e) => e.message ?? String(e.code))
        .filter(Boolean)
        .join('; ') || `HTTP ${res.status}`;
    throw new CloudflareApiError(errMsg, res.status, parsed);
  }
  return parsed.result as T;
}

/** Token verify — status only; never returns the secret. */
export async function cfVerifyToken(
  creds: TenantCreds,
): Promise<{ status?: string; id?: string; expires_on?: string | null }> {
  // Prefer /user/tokens/verify; some scoped tokens only work for zones — callers handle errors.
  return cfFetch(creds, 'GET', '/user/tokens/verify');
}

export async function cfListZones(
  creds: TenantCreds,
  opts: { name?: string; page?: number; perPage?: number } = {},
): Promise<CfZone[]> {
  const params = new URLSearchParams();
  params.set('per_page', String(opts.perPage ?? 50));
  if (opts.page) params.set('page', String(opts.page));
  if (opts.name) params.set('name', opts.name);
  if (creds.accountId) params.set('account.id', creds.accountId);

  const zones: CfZone[] = [];
  let page = opts.page ?? 1;
  // Simple pagination until empty or single-page request
  for (;;) {
    params.set('page', String(page));
    const batch = await cfFetch<CfZone[]>(creds, 'GET', `/zones?${params.toString()}`);
    if (!batch?.length) break;
    zones.push(...batch);
    if (batch.length < (opts.perPage ?? 50)) break;
    if (opts.page) break; // single page requested
    page += 1;
    if (page > 20) break;
  }
  return zones;
}

export async function cfListDnsRecords(
  creds: TenantCreds,
  zoneId: string,
  opts: { name?: string; type?: string; page?: number; perPage?: number } = {},
): Promise<CfDnsRecord[]> {
  const params = new URLSearchParams();
  params.set('per_page', String(opts.perPage ?? 100));
  if (opts.page) params.set('page', String(opts.page));
  if (opts.name) params.set('name', opts.name);
  if (opts.type) params.set('type', opts.type.toUpperCase());

  const records: CfDnsRecord[] = [];
  let page = opts.page ?? 1;
  for (;;) {
    params.set('page', String(page));
    const batch = await cfFetch<CfDnsRecord[]>(
      creds,
      'GET',
      `/zones/${encodePathId(zoneId)}/dns_records?${params.toString()}`,
    );
    if (!batch?.length) break;
    records.push(...batch);
    if (batch.length < (opts.perPage ?? 100)) break;
    if (opts.page) break;
    page += 1;
    if (page > 50) break;
  }
  return records;
}

export async function cfGetDnsRecord(
  creds: TenantCreds,
  zoneId: string,
  recordId: string,
): Promise<CfDnsRecord> {
  return cfFetch(
    creds,
    'GET',
    `/zones/${encodePathId(zoneId)}/dns_records/${encodePathId(recordId)}`,
  );
}

export async function cfCreateDnsRecord(
  creds: TenantCreds,
  zoneId: string,
  body: {
    type: string;
    name: string;
    content: string;
    ttl?: number;
    proxied?: boolean;
    comment?: string;
  },
): Promise<CfDnsRecord> {
  return cfFetch(creds, 'POST', `/zones/${encodePathId(zoneId)}/dns_records`, body);
}

export async function cfUpdateDnsRecord(
  creds: TenantCreds,
  zoneId: string,
  recordId: string,
  body: {
    type?: string;
    name?: string;
    content?: string;
    ttl?: number;
    proxied?: boolean;
    comment?: string;
  },
): Promise<CfDnsRecord> {
  return cfFetch(
    creds,
    'PATCH',
    `/zones/${encodePathId(zoneId)}/dns_records/${encodePathId(recordId)}`,
    body,
  );
}

export async function cfDeleteDnsRecord(
  creds: TenantCreds,
  zoneId: string,
  recordId: string,
): Promise<{ id?: string }> {
  return cfFetch(
    creds,
    'DELETE',
    `/zones/${encodePathId(zoneId)}/dns_records/${encodePathId(recordId)}`,
  );
}
