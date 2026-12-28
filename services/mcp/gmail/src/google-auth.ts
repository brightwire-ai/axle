/**
 * Keyless domain-wide-delegation auth for mcp-gmail (port of the legacy gmail.py token()).
 *
 * No service-account key exists anywhere. Per (tenant, mailbox):
 *   1. GET  {GCE_METADATA_URL} (Metadata-Flavor: Google)          -> pod Workload Identity access token
 *   2. POST {IAMCREDENTIALS}/projects/-/serviceAccounts/{DWD_GSA}:signJwt  (Bearer = 1)
 *        payload = {iss: DWD_GSA, sub: mailbox, scope, aud: token URL, iat, exp: iat+3600}
 *   3. POST {OAUTH_TOKEN_URL} grant_type=jwt-bearer&assertion=<signedJwt>  -> Gmail access token
 *
 * Tokens are cached per (slug, mailbox) until exp-60s. Errors carry the HTTP status and a
 * scrubbed message (never tokens); a 401/403 from steps 2 or 3 gets the delegation hint.
 * The mailbox must already have passed the tenant allowlist (TenantResolver.mailboxFor).
 */
import { getFetch } from './http.js';
import { type GmailPolicy, scrubText } from './policy.js';
import type { TenantCreds } from './tenants.js';

const TOKEN_SKEW_MS = 60_000;
const JWT_LIFETIME_S = 3600;

/** The delegation hint for a token request, naming the scopes the Workspace admin must have granted. */
export function dwdHint(scopes: string[]): string {
  const names = scopes.map((s) => s.replace('https://www.googleapis.com/auth/', '')).join(', ');
  return `the platform identity lacks iam.serviceAccounts.signJwt on the tenant's DWD service account, or domain-wide delegation is not authorized for its client id (scope ${names})`;
}
export const DWD_HINT = dwdHint(['https://www.googleapis.com/auth/gmail.readonly']);

export class GoogleApiError extends Error {
  constructor(
    readonly step: string,
    readonly status: number,
    detail: string,
    readonly hint?: string,
  ) {
    super(
      `Google ${step} failed HTTP ${status}${detail ? `: ${detail}` : ''}${hint ? ` (hint: ${hint})` : ''}`,
    );
    this.name = 'GoogleApiError';
  }
}

type CachedToken = { accessToken: string; expiresAtMs: number };
const tokenCache = new Map<string, CachedToken>();
let metadataCache: CachedToken | null = null;

/** Clear caches (tests). */
export function clearTokenCache(): void {
  tokenCache.clear();
  metadataCache = null;
}

export type AuthOptions = Pick<
  GmailPolicy,
  'scopes' | 'metadataUrl' | 'iamCredentialsBase' | 'oauthTokenUrl'
> & {
  /** Clock (tests). */
  now?: () => number;
};

async function readErrorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return scrubText(text.replace(/\s+/g, ' ').trim(), 300);
}

function expiresAt(nowMs: number, expiresIn: unknown): number {
  const sec = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : JWT_LIFETIME_S;
  return nowMs + sec * 1000;
}

/** Step 1: the pod's Workload Identity access token (cached until exp-60s). */
export async function metadataToken(opts: AuthOptions): Promise<string> {
  const nowMs = (opts.now ?? Date.now)();
  if (metadataCache && metadataCache.expiresAtMs - TOKEN_SKEW_MS > nowMs)
    return metadataCache.accessToken;
  const res = await getFetch()(opts.metadataUrl, {
    method: 'GET',
    headers: { 'Metadata-Flavor': 'Google' },
  });
  if (!res.ok) throw new GoogleApiError('metadata token', res.status, await readErrorDetail(res));
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!json.access_token)
    throw new GoogleApiError('metadata token', res.status, 'response missing access_token');
  metadataCache = {
    accessToken: json.access_token,
    expiresAtMs: expiresAt(nowMs, json.expires_in),
  };
  return json.access_token;
}

/** Claims for the DWD assertion (exported for tests; contains no secret). */
export function dwdClaims(
  creds: TenantCreds,
  mailbox: string,
  opts: AuthOptions,
): Record<string, string | number> {
  const iat = Math.floor((opts.now ?? Date.now)() / 1000);
  return {
    iss: creds.dwdGsaEmail,
    sub: mailbox,
    scope: opts.scopes.join(' '),
    aud: opts.oauthTokenUrl,
    iat,
    exp: iat + JWT_LIFETIME_S,
  };
}

/** Step 2: have IAM Credentials sign the assertion as the tenant's DWD service account. */
export async function signJwt(
  creds: TenantCreds,
  mailbox: string,
  opts: AuthOptions,
): Promise<string> {
  const bearer = await metadataToken(opts);
  const url = `${opts.iamCredentialsBase}/projects/-/serviceAccounts/${encodeURIComponent(creds.dwdGsaEmail)}:signJwt`;
  const res = await getFetch()(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: JSON.stringify(dwdClaims(creds, mailbox, opts)) }),
  });
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw new GoogleApiError(
      'signJwt',
      res.status,
      detail,
      res.status === 401 || res.status === 403 ? dwdHint(opts.scopes) : undefined,
    );
  }
  const json = (await res.json().catch(() => ({}))) as { signedJwt?: string };
  if (!json.signedJwt)
    throw new GoogleApiError('signJwt', res.status, 'response missing signedJwt');
  return json.signedJwt;
}

/** Step 3: exchange the signed assertion for a Gmail access token. */
export async function exchangeJwt(
  signedJwt: string,
  opts: AuthOptions,
): Promise<{ accessToken: string; expiresIn: number }> {
  const res = await getFetch()(opts.oauthTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: signedJwt,
    }),
  });
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    const delegation =
      res.status === 401 || res.status === 403 || /unauthorized_client/i.test(detail);
    throw new GoogleApiError(
      'token exchange',
      res.status,
      detail,
      delegation ? dwdHint(opts.scopes) : undefined,
    );
  }
  const json = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!json.access_token)
    throw new GoogleApiError('token exchange', res.status, 'response missing access_token');
  return {
    accessToken: json.access_token,
    expiresIn:
      typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : JWT_LIFETIME_S,
  };
}

/** Access token for (tenant, mailbox, scopes), cached until exp-60s. Gmail and Calendar tokens are separate. */
export async function mailboxToken(
  creds: TenantCreds,
  mailbox: string,
  opts: AuthOptions,
): Promise<string> {
  const key = `${creds.slug}::${mailbox}::${opts.scopes.join(' ')}`;
  const nowMs = (opts.now ?? Date.now)();
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAtMs - TOKEN_SKEW_MS > nowMs) return hit.accessToken;
  const jwt = await signJwt(creds, mailbox, opts);
  const { accessToken, expiresIn } = await exchangeJwt(jwt, opts);
  tokenCache.set(key, { accessToken, expiresAtMs: nowMs + expiresIn * 1000 });
  return accessToken;
}
