/**
 * Publisher step-up sign-in (docs/plan/pulse-website-review-plan.md 2.3, 2.4; WR09).
 *
 * A small Pulse-owned OIDC authorization-code flow, separate from next-auth:
 * @auth/core validates the ID token nonce against its own nonce cookie, so an
 * ID token carrying the Control API's confirmation nonce would be refused
 * there (WR01(b) finding). Flow:
 *
 *   prepare   Control API confirmation {confirmationId, nonce}; the nonce and
 *             the summary go into a sealed cookie, never to the browser
 *   start     adds state + PKCE verifier, redirects to the realm with
 *             prompt=login, max_age=0, nonce=<confirmation nonce>
 *   callback  checks state, exchanges the code (client secret + verifier),
 *             validates the ID token with expectedNonce = confirmation nonce,
 *             keeps it in the sealed cookie for the one approve call
 *   approve   forwards {confirmationId, idToken} and deletes the cookie
 *
 * The cookie is AES-256-GCM sealed with a key derived from PULSE_AUTH_SECRET,
 * httpOnly, SameSite=Lax, five minutes at most (the confirmation TTL). The ID
 * token lives only there, only until the approve or reject call.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import * as o from 'oauth4webapi';
import type { SiteChangedRoute } from '../control-api-types';

export const STEPUP_COOKIE = 'pulse_website_stepup';
export const STEPUP_TTL_MS = 5 * 60 * 1000;
/** Publisher sign-in must be at most this old when approving (UX; SITE_PUBLISH maxAuthAgeMinutes is authoritative). */
export const STEPUP_MAX_AUTH_AGE_S = 600;
export const STEPUP_CALLBACK_PATH = '/api/website/stepup/callback';
/** Changed routes kept in the cookie for the confirmation screen (cookie size bound). */
export const SUMMARY_ROUTE_LIMIT = 25;

export interface StepupSummary {
  host: string | null;
  sha: string | null;
  builtAt: string | null;
  changedRoutes: SiteChangedRoute[];
  /** Full count when changedRoutes was cut to SUMMARY_ROUTE_LIMIT. */
  changedRoutesTotal: number;
}

/**
 * What the fresh sign-in is for: a publisher decision (the default; the nonce
 * is the Control API confirmation nonce) or website setup (WR17: the ID token
 * is the requester evidence of a module-optin site request; Pulse's own nonce).
 */
export type StepupPurpose = 'publish' | 'site-setup';

export interface StepupCookie {
  v: 1;
  /** Absent on cookies sealed before WR17: publish. */
  purpose?: StepupPurpose;
  confirmationId: string;
  requestId: string;
  nonce: string;
  action: 'approve' | 'reject' | 'withdraw' | 'cancel';
  note: string | null;
  /** Pulse session user (Keycloak sub) that prepared it; approve refuses another user. */
  userId: string;
  summary: StepupSummary;
  /** Epoch ms after which the cookie is void. */
  exp: number;
  state?: string;
  codeVerifier?: string;
  idToken?: string;
}

function key(secret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, 'pulse-website-stepup', 'v1 aes-256-gcm', 32));
}

export function sealStepup(payload: StepupCookie, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url');
}

export function unsealStepup(
  value: string | undefined | null,
  secret: string,
  now = Date.now(),
): StepupCookie | null {
  if (!value) return null;
  try {
    const raw = Buffer.from(value, 'base64url');
    if (raw.length < 29) return null;
    const decipher = createDecipheriv('aes-256-gcm', key(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString(
      'utf8',
    );
    const c = JSON.parse(json) as StepupCookie;
    if (c.v !== 1 || typeof c.exp !== 'number' || now > c.exp) return null;
    if (
      typeof c.confirmationId !== 'string' ||
      typeof c.requestId !== 'string' ||
      typeof c.nonce !== 'string'
    )
      return null;
    if (c.purpose !== undefined && c.purpose !== 'publish' && c.purpose !== 'site-setup')
      return null;
    return c;
  } catch {
    return null;
  }
}

/** Cookie attributes; Secure whenever Pulse is served over https. */
export function stepupCookieOptions(publicUrl: string | null | undefined, maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: Boolean(publicUrl?.startsWith('https://')),
    path: '/',
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}

export function buildAuthorizeUrl(
  authorizationEndpoint: string,
  p: { clientId: string; redirectUri: string; nonce: string; state: string; codeChallenge: string },
): string {
  const u = new URL(authorizationEndpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', p.clientId);
  u.searchParams.set('redirect_uri', p.redirectUri);
  u.searchParams.set('scope', 'openid email profile groups');
  u.searchParams.set('prompt', 'login');
  u.searchParams.set('max_age', '0');
  u.searchParams.set('nonce', p.nonce);
  u.searchParams.set('state', p.state);
  u.searchParams.set('code_challenge', p.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

/** Unverified claims for display only (the Control API verifies the signature). */
export function idTokenClaims(idToken: string | null | undefined): {
  email: string | null;
  authTime: number | null;
  nonce: string | null;
  sub: string | null;
} {
  try {
    const part = String(idToken ?? '').split('.')[1];
    if (!part) throw new Error('no payload');
    const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    return {
      email: typeof c.email === 'string' ? c.email.toLowerCase() : null,
      authTime: typeof c.auth_time === 'number' ? c.auth_time : null,
      nonce: typeof c.nonce === 'string' ? c.nonce : null,
      sub: typeof c.sub === 'string' ? c.sub : null,
    };
  } catch {
    return { email: null, authTime: null, nonce: null, sub: null };
  }
}

export function authFreshness(
  authTime: number | null,
  now = Date.now(),
  maxAgeSeconds = STEPUP_MAX_AUTH_AGE_S,
): { fresh: boolean; ageSeconds: number | null } {
  if (authTime === null) return { fresh: false, ageSeconds: null };
  const ageSeconds = Math.max(0, Math.round(now / 1000 - authTime));
  return { fresh: ageSeconds <= maxAgeSeconds, ageSeconds };
}

// ---- network half (oauth4webapi) ----

let discovered: { issuer: string; as: o.AuthorizationServer; at: number } | null = null;

/** Realm metadata, cached 1 h. RFC 9207 `iss` enforcement off, as in /api/auth/discovery. */
export async function discover(issuer: string): Promise<o.AuthorizationServer> {
  if (discovered && discovered.issuer === issuer && Date.now() - discovered.at < 3_600_000)
    return discovered.as;
  const url = new URL(issuer);
  const as = await o.processDiscoveryResponse(
    url,
    await o.discoveryRequest(url, { algorithm: 'oidc' }),
  );
  const copy = {
    ...as,
    authorization_response_iss_parameter_supported: false,
  } as o.AuthorizationServer;
  discovered = { issuer, as: copy, at: Date.now() };
  return copy;
}

export function newPkce(): { state: string; codeVerifier: string } {
  return { state: o.generateRandomState(), codeVerifier: o.generateRandomCodeVerifier() };
}

export function pkceChallenge(codeVerifier: string): Promise<string> {
  return o.calculatePKCECodeChallenge(codeVerifier);
}

/**
 * Callback half: validate state, exchange the code, validate the ID token
 * (issuer, audience, expiry, nonce = confirmation nonce, auth_time present and
 * fresh). Returns the raw ID token.
 */
export async function exchangeStepupCode(input: {
  as: o.AuthorizationServer;
  clientId: string;
  clientSecret: string;
  callbackUrl: URL;
  redirectUri: string;
  expectedState: string;
  codeVerifier: string;
  expectedNonce: string;
}): Promise<string> {
  const client: o.Client = { client_id: input.clientId };
  const params = o.validateAuthResponse(input.as, client, input.callbackUrl, input.expectedState);
  const res = await o.authorizationCodeGrantRequest(
    input.as,
    client,
    o.ClientSecretPost(input.clientSecret),
    params,
    input.redirectUri,
    input.codeVerifier,
  );
  const tokens = await o.processAuthorizationCodeResponse(input.as, client, res, {
    expectedNonce: input.expectedNonce,
    maxAge: STEPUP_MAX_AUTH_AGE_S,
    requireIdToken: true,
  });
  if (!tokens.id_token) throw new Error('no id_token in the token response');
  return tokens.id_token;
}
