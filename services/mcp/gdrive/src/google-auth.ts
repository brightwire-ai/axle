/**
 * Access tokens for mcp-gdrive, per tenant, two identity modes (tenants.ts):
 *
 *   service-account-key  assertion = RS256(claims) signed locally with the tenant's key
 *   keyless-dwd          1. GET {GCE_METADATA_URL} (Metadata-Flavor: Google) -> pod Workload Identity token
 *                        2. POST {IAMCREDENTIALS}/projects/-/serviceAccounts/{DWD_GSA_EMAIL}:signJwt (Bearer = 1)
 *   both                 3. POST {OAUTH_TOKEN_URL} grant_type=jwt-bearer&assertion=<jwt> -> Drive access token
 *
 * claims = {iss: service account, sub: DWD_SUBJECT (only when set), scope, aud: token URL, iat, exp: iat+3600}.
 * Tokens are cached per (slug, identity, subject, scope) until exp-60s: the cache key includes
 * creds.subject and claims.scope, so a Meet token (organizer subject, Meet scopes only) is never
 * reused as the tenant Drive token. Errors carry the HTTP status and a scrubbed message (never
 * tokens, assertions or keys); a 401/403 (or unauthorized_client) from signing or exchange gets
 * the delegation hint (DWD_HINT, or AuthOptions.delegationHint for the Meet scopes).
 */
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { getFetch } from './http.js';
import { type GdrivePolicy, scrubText } from './policy.js';
import type { TenantCreds } from './tenants.js';

const TOKEN_SKEW_MS = 60_000;
const JWT_LIFETIME_S = 3600;
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

export const DWD_HINT =
  "the platform identity lacks iam.serviceAccounts.signJwt on the tenant's service account, domain-wide delegation is not authorized for its client id (Drive scope), or the allowlisted folder is not shared with the service account";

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
  GdrivePolicy,
  'scopes' | 'metadataUrl' | 'iamCredentialsBase' | 'oauthTokenUrl'
> & {
  /** Clock (tests). */
  now?: () => number;
  /**
   * Replaces DWD_HINT when signJwt or the token exchange returns 401/403.
   * The Meet path sets this so the hint names the Meet scopes, not the Drive scope.
   */
  delegationHint?: string;
};

function delegationHint(opts: AuthOptions): string {
  return opts.delegationHint ?? DWD_HINT;
}

async function readErrorDetail(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  return scrubText(text.replace(/\s+/g, ' ').trim(), 300);
}

function expiresAt(nowMs: number, expiresIn: unknown): number {
  const sec = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn : JWT_LIFETIME_S;
  return nowMs + sec * 1000;
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/** Claims of the OAuth assertion (exported for tests; contains no secret). */
export function assertionClaims(
  creds: TenantCreds,
  opts: AuthOptions,
): Record<string, string | number> {
  const iat = Math.floor((opts.now ?? Date.now)() / 1000);
  const claims: Record<string, string | number> = { iss: creds.clientEmail };
  if (creds.subject) claims.sub = creds.subject;
  if (
    creds.authProfile === 'shared-drive-reader' &&
    (creds.subject || creds.privateKey || creds.authMode !== 'keyless-dwd')
  ) {
    throw new Error(
      'Shared Drive readers require keyless authentication without user impersonation',
    );
  }
  claims.scope =
    creds.authProfile === 'shared-drive-reader' ? DRIVE_READONLY_SCOPE : opts.scopes.join(' ');
  claims.aud = opts.oauthTokenUrl;
  claims.iat = iat;
  claims.exp = iat + JWT_LIFETIME_S;
  return claims;
}

/** RS256 compact JWT signed with a PEM private key (service-account-key mode). */
export function signLocalRs256(claims: Record<string, unknown>, privateKeyPem: string): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify(claims));
  const key = createPrivateKey(privateKeyPem);
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${b64url(signature)}`;
}

/** Keyless step 1: the pod's Workload Identity access token (cached until exp-60s). */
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

/** Keyless step 2: have IAM Credentials sign the assertion as the tenant's service account. */
export async function signViaIam(
  creds: TenantCreds,
  claims: Record<string, unknown>,
  opts: AuthOptions,
): Promise<string> {
  const bearer = await metadataToken(opts);
  const url = `${opts.iamCredentialsBase}/projects/-/serviceAccounts/${encodeURIComponent(creds.clientEmail)}:signJwt`;
  const res = await getFetch()(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ payload: JSON.stringify(claims) }),
  });
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    throw new GoogleApiError(
      'signJwt',
      res.status,
      detail,
      res.status === 401 || res.status === 403 ? delegationHint(opts) : undefined,
    );
  }
  const json = (await res.json().catch(() => ({}))) as { signedJwt?: string };
  if (!json.signedJwt)
    throw new GoogleApiError('signJwt', res.status, 'response missing signedJwt');
  return json.signedJwt;
}

/** Step 3: exchange the assertion for an access token. */
export async function exchangeJwt(
  assertion: string,
  opts: AuthOptions,
): Promise<{ accessToken: string; expiresIn: number }> {
  const res = await getFetch()(opts.oauthTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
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
      delegation ? delegationHint(opts) : undefined,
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

/** Access token for a tenant's identity (and subject), cached until exp-60s. */
export async function accessToken(creds: TenantCreds, opts: AuthOptions): Promise<string> {
  // Validate the profile before cache lookup. Scope/profile/key rotation must never
  // reuse a token issued with broader permissions or another credential.
  const claims = assertionClaims(creds, opts);
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        creds.slug,
        creds.authMode,
        creds.authProfile,
        creds.clientEmail,
        creds.subject,
        creds.privateKey,
        claims.scope,
        opts.oauthTokenUrl,
        opts.metadataUrl,
        opts.iamCredentialsBase,
      ]),
    )
    .digest('hex');
  const nowMs = (opts.now ?? Date.now)();
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAtMs - TOKEN_SKEW_MS > nowMs) return hit.accessToken;
  const assertion =
    creds.authMode === 'service-account-key' && creds.privateKey
      ? signLocalRs256(claims, creds.privateKey)
      : await signViaIam(creds, claims, opts);
  const { accessToken: token, expiresIn } = await exchangeJwt(assertion, opts);
  tokenCache.set(key, { accessToken: token, expiresAtMs: nowMs + expiresIn * 1000 });
  return token;
}
