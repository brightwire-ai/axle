/**
 * Thin Mercury public REST API client, bound to a single tenant's bearer token.
 *
 * Mercury exposes a read-only REST API at `https://api.mercury.com/api/v1/`
 * authenticated with a static bearer token (`Authorization: Bearer <token>`).
 * No OAuth, no refresh — the token is a long-lived API key generated from the
 * Mercury dashboard (Settings → API Tokens).
 *
 * Endpoints (v1, read-only):
 *   GET /accounts                    — list all accounts
 *   GET /account/:id                 — single account detail (SINGULAR)
 *   GET /account/:id/transactions    — transactions for an account (SINGULAR; {total, transactions[]})
 *   GET /recipients                  — list recipients ({total, recipients[], page})
 *   GET /recipients/:id              — single recipient detail
 *   GET /account/:id/cards           — cards for an account (SINGULAR)
 *   GET /account/:id/statements      — statements with PDF download URLs (SINGULAR)
 *
 * NOTE: account SUB-resources use the SINGULAR /account/:id/... path; the
 * account LIST is the plural /accounts. Verified live 2026-07-07 (the plural
 * /accounts/:id/transactions form 404s). /transactions?accountId=:id also works.
 *
 * All responses are treated as UNTRUSTED data — no validation beyond JSON parse.
 */
import type { TenantCreds } from './tenants.js';

const BASE_URL = 'https://api.mercury.com/api/v1';
const TIMEOUT_MS = 30000;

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

/**
 * The path part of a request target, read before URL parsing: new URL() and fetch both
 * resolve . and .. segments, so the check has to look at the original text.
 */
function rawPathname(target: string): string {
  const m = /^https?:\/\/[^/?#]*([^?#]*)/i.exec(target);
  return m ? (m[1] ?? '') : (target.split(/[?#]/, 1)[0] ?? '');
}

/** fetch resolves . and .. before sending; refuse those segments even after encoding. */
export function assertNoDotSegments(target: string): void {
  if (
    rawPathname(target)
      .split(/[\\/]/)
      .some((seg) => seg !== '' && isDotSegment(seg))
  ) {
    throw new Error('refusing a Mercury path with a . or .. segment; no Mercury call was made');
  }
}

function authHeader(creds: TenantCreds): string {
  return `Bearer ${creds.token}`;
}

async function mercuryFetch(
  creds: TenantCreds,
  path: string,
  init: { method?: string; searchParams?: Record<string, string> } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  assertNoDotSegments(path);
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(init.searchParams ?? {})) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }
  const method = init.method ?? 'GET';

  let attempt = 0;
  const maxAttempts = 3;
  while (true) {
    attempt++;
    try {
      const resp = await fetch(url.toString(), {
        method,
        headers: {
          Authorization: authHeader(creds),
          Accept: 'application/json',
          'User-Agent': 'mcp-mercury/0.1',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });

      if ((resp.status === 429 || resp.status >= 500) && attempt < maxAttempts) {
        const ra = parseInt(resp.headers.get('retry-after') ?? '0', 10);
        const waitMs = ra > 0 ? ra * 1000 : Math.min(4000, 400 * 2 ** (attempt - 1));
        console.warn(
          `[${creds.slug}] Mercury ${resp.status}, backoff ${waitMs}ms (attempt ${attempt})`,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      if (resp.status < 200 || resp.status >= 300) {
        const body = await resp.text().catch(() => '?');
        throw new Error(`Mercury HTTP ${resp.status} (${creds.slug}): ${body.slice(0, 300)}`);
      }

      return await resp.json();
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } catch (e: any) {
      if (attempt < maxAttempts && (e?.name === 'TimeoutError' || e?.name === 'AbortError')) {
        console.warn(`[${creds.slug}] Mercury request timeout, retry ${attempt}`);
        continue;
      }
      throw e;
    }
  }
}

/** Row unwrap: Mercury returns arrays directly or wrapped in `{data:[...]}`. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function rows(data: any): any[] {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.accounts)) return data.accounts;
  if (Array.isArray(data?.transactions)) return data.transactions;
  if (Array.isArray(data?.recipients)) return data.recipients;
  if (Array.isArray(data?.cards)) return data.cards;
  if (Array.isArray(data?.statements)) return data.statements;
  return [];
}

// ── Public helpers ──────────────────────────────────────────────────────────

export async function listAccounts(
  creds: TenantCreds,
  opts: { limit?: number; startAfter?: string; endBefore?: string } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  if (opts.startAfter) sp.start_after = opts.startAfter;
  if (opts.endBefore) sp.end_before = opts.endBefore;
  const data = await mercuryFetch(creds, '/accounts', { searchParams: sp });
  return rows(data);
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getAccount(creds: TenantCreds, id: string): Promise<any> {
  const data = await mercuryFetch(creds, `/account/${encodeURIComponent(id)}`);
  return data?.account ?? data;
}

export async function listTransactions(
  creds: TenantCreds,
  opts: {
    accountId?: string;
    limit?: number;
    startAfter?: string;
    endBefore?: string;
    startDate?: string;
    endDate?: string;
    status?: string;
    search?: string;
  } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  // Default to 90-day window when no explicit date range or cursor given.
  if (!opts.startDate && !opts.endDate && !opts.startAfter && !opts.endBefore) {
    sp.start = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  }
  if (opts.startAfter) sp.start_after = opts.startAfter;
  if (opts.endBefore) sp.end_before = opts.endBefore;
  if (opts.startDate) sp.start = opts.startDate;
  if (opts.endDate) sp.end = opts.endDate;
  if (opts.status) sp.status = opts.status;
  if (opts.search) sp.search = opts.search;

  const path = opts.accountId
    ? `/account/${encodeURIComponent(opts.accountId)}/transactions`
    : '/transactions';
  const data = await mercuryFetch(creds, path, { searchParams: sp });
  return rows(data);
}

/** Raw envelope — returns the full Mercury response (with total) for paging. */
export async function listTransactionsRaw(
  creds: TenantCreds,
  opts: {
    accountId?: string;
    limit?: number;
    startAfter?: string;
    endBefore?: string;
    startDate?: string;
    endDate?: string;
    status?: string;
    search?: string;
  } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<{ total: number; transactions: any[] }> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  if (!opts.startDate && !opts.endDate && !opts.startAfter && !opts.endBefore) {
    sp.start = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  }
  if (opts.startAfter) sp.start_after = opts.startAfter;
  if (opts.endBefore) sp.end_before = opts.endBefore;
  if (opts.startDate) sp.start = opts.startDate;
  if (opts.endDate) sp.end = opts.endDate;
  if (opts.status) sp.status = opts.status;
  if (opts.search) sp.search = opts.search;

  const path = opts.accountId
    ? `/account/${encodeURIComponent(opts.accountId)}/transactions`
    : '/transactions';
  const data = await mercuryFetch(creds, path, { searchParams: sp });
  return { total: data?.total ?? 0, transactions: rows(data) };
}

/** Fetch a single transaction by id. */
export async function getTransaction(
  creds: TenantCreds,
  accountId: string,
  id: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any> {
  const data = await mercuryFetch(
    creds,
    `/account/${encodeURIComponent(accountId)}/transactions/${encodeURIComponent(id)}`,
  );
  return data?.transaction ?? data;
}

export async function listRecipients(
  creds: TenantCreds,
  opts: { limit?: number; startAfter?: string; endBefore?: string } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  if (opts.startAfter) sp.start_after = opts.startAfter;
  if (opts.endBefore) sp.end_before = opts.endBefore;
  const data = await mercuryFetch(creds, '/recipients', { searchParams: sp });
  return rows(data);
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export async function getRecipient(creds: TenantCreds, id: string): Promise<any> {
  const data = await mercuryFetch(creds, `/recipients/${encodeURIComponent(id)}`);
  return data?.recipient ?? data;
}

export async function listCards(
  creds: TenantCreds,
  accountId: string,
  opts: { limit?: number; startAfter?: string; endBefore?: string } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 25) };
  if (opts.startAfter) sp.start_after = opts.startAfter;
  if (opts.endBefore) sp.end_before = opts.endBefore;
  const data = await mercuryFetch(creds, `/account/${encodeURIComponent(accountId)}/cards`, {
    searchParams: sp,
  });
  return rows(data);
}

export async function listStatements(
  creds: TenantCreds,
  accountId: string,
  opts: {
    limit?: number;
    startAfter?: string;
    endBefore?: string;
    startDate?: string;
    endDate?: string;
  } = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<any[]> {
  const sp: Record<string, string> = { limit: String(opts.limit ?? 12) };
  if (opts.startAfter) sp.start_after = opts.startAfter;
  if (opts.endBefore) sp.end_before = opts.endBefore;
  if (opts.startDate) sp.start = opts.startDate;
  if (opts.endDate) sp.end = opts.endDate;
  const data = await mercuryFetch(creds, `/account/${encodeURIComponent(accountId)}/statements`, {
    searchParams: sp,
  });
  return rows(data);
}
