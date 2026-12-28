import { createHash } from 'node:crypto';

/**
 * The signed-in person's Keycloak tokens, kept only in the encrypted Auth.js JWT session (never in the `session`
 * callback output, never in client props). Pure functions so lib/auth.ts and the server-only accessors
 * (lib/human/token.ts, lib/hub/human-token.ts) share one refresh path and tests can drive the clock and the token
 * endpoint.
 *
 * Who gets a token set (capturesHumanToken):
 *   hub mode (HP02)              every Keycloak sign-in; only hub admins use it (lib/hub/human-token.ts hubCaller)
 *   spoke mode (secret entry,    Pulse admins, spoke admins and tenant-realm hub admins (groups
 *   2026-10-09)                  `pulse-admins` / `spoke-admins` / `hub-admins`); viewers and operator sessions keep none
 *
 * The set lives on the session JWT under `hub` (HUMAN_TOKEN_CLAIM; the name predates spoke capture and is kept so
 * hub sessions signed in before this change stay valid):
 *   accessToken / expiresAt (ms) / refreshToken   while usable, and kept unchanged through a transient refresh
 *                                                 failure (network, timeout, Keycloak 5xx or other non-400/401):
 *                                                 the expired access token is not handed out for that request
 *                                                 (state `retry`: human reads fall back, decisions say try again),
 *                                                 and the next request retries after TRANSIENT_RETRY_MS
 *   error: "refresh-failed"                       Keycloak refused the refresh token (400 invalid_grant, 401) or
 *                                                 answered 200 without a usable token, or there is no refresh token
 *                                                 left: human calls fail closed and the UI asks for a new sign-in
 */

/** Session JWT field holding the token set (historical name, used in hub and spoke mode alike). */
export const HUMAN_TOKEN_CLAIM = 'hub';

/**
 * Spoke-mode roles whose sign-in keeps a token set (rolesFromClaims names: pulse-admins -> pulse-admin,
 * spoke-admins -> spoke-admin, hub-admins -> hub-admin). A tenant-realm hub-admin approves a production publish
 * of this spoke (sitepublish.js decides them as hub-admin), so their session keeps the token the approval
 * forwards (2026-10-29: approve without a second Keycloak login).
 */
export const SPOKE_TOKEN_ROLES = Object.freeze(['pulse-admin', 'spoke-admin', 'hub-admin']);

/**
 * Whether a sign-in keeps the person's Keycloak tokens. Hub: always (unchanged from HP02). Spoke: only a Pulse admin
 * or a spoke admin; a viewer's tokens are never stored, so a spoke viewer session holds nothing a Control API accepts.
 */
export function capturesHumanToken(
  mode: 'hub' | 'spoke',
  roles: readonly string[] | null | undefined,
): boolean {
  if (mode === 'hub') return true;
  return Boolean(roles?.some((r) => SPOKE_TOKEN_ROLES.includes(r)));
}

export interface HubHumanToken {
  accessToken?: string;
  /** Access token expiry, epoch ms. */
  expiresAt?: number;
  refreshToken?: string;
  error?: 'refresh-failed';
}

/** Mode-neutral name for the token set. */
export type HumanToken = HubHumanToken;

/** Refresh when the access token has this little life left (task: "within 60 s of expiry"). */
export const REFRESH_WINDOW_MS = 60_000;
/** Below this, a token is not handed to a Control API call even if a refresh failed only transiently. */
export const MIN_USABLE_MS = 5_000;

/** A transient refresh failure is retried after this long (shared by concurrent callers meanwhile). */
export const TRANSIENT_RETRY_MS = 5_000;

/**
 * Session-visible state; carries no token material. `retry`: the access token ran out and the last refresh failed
 * transiently; the refresh token is kept, so the next request may recover without a new sign-in.
 */
export type HumanPrincipalState = 'active' | 'retry' | 'reauth' | 'none';

export interface RefreshDeps {
  /** `<issuer>/protocol/openid-connect/token`. */
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function jwtExpMs(jwt: string): number | undefined {
  try {
    const exp = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString()).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** The token set from the OIDC sign-in (`account`), or null when the provider returned no access token. */
export function captureHumanToken(
  account:
    | { access_token?: string; refresh_token?: string; expires_at?: number }
    | null
    | undefined,
): HubHumanToken | null {
  if (!account?.access_token) return null;
  const expiresAt =
    typeof account.expires_at === 'number'
      ? account.expires_at * 1000
      : jwtExpMs(account.access_token);
  if (!expiresAt) return null;
  return {
    accessToken: account.access_token,
    expiresAt,
    ...(account.refresh_token ? { refreshToken: account.refresh_token } : {}),
  };
}

export function humanState(
  t: HubHumanToken | null | undefined,
  now = Date.now(),
): HumanPrincipalState {
  if (!t) return 'none';
  if (t.error || !t.accessToken) return 'reauth';
  if ((t.expiresAt ?? 0) - now > MIN_USABLE_MS) return 'active';
  // Expired with no refresh token left is the same as a failed refresh; with one, the refresh is retried.
  return t.refreshToken ? 'retry' : 'reauth';
}

const FAILED: HubHumanToken = Object.freeze({ error: 'refresh-failed' }) as HubHumanToken;

/**
 * One refresh per refresh token: a page render (server component, cookie not writable) and the Auth.js jwt
 * callback can both see the same old token; they share the result instead of spending the refresh token twice.
 * Keyed by a hash, never the token itself. A permanent failure is kept 30 s and a transient one TRANSIENT_RETRY_MS,
 * so a broken session or a Keycloak outage does not hammer Keycloak.
 */
const inflight = new Map<string, { until: number; result: Promise<HubHumanToken> }>();
const MAX_ENTRIES = 500;

export function resetRefreshCache() {
  inflight.clear();
}

async function callTokenEndpoint(
  refreshToken: string,
  deps: RefreshDeps,
  now: number,
): Promise<{ token: HubHumanToken; permanent: boolean }> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: deps.clientId,
    client_secret: deps.clientSecret,
  });
  let res: Response;
  try {
    res = await (deps.fetchImpl ?? fetch)(deps.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { token: FAILED, permanent: false };
  }
  // 400 invalid_grant (session ended, token revoked or reused) and 401 (client) do not get better on retry.
  if (!res.ok) return { token: FAILED, permanent: res.status === 400 || res.status === 401 };
  const json = (await res.json().catch(() => null)) as {
    access_token?: unknown;
    expires_in?: unknown;
    refresh_token?: unknown;
  } | null;
  if (typeof json?.access_token !== 'string' || !json.access_token)
    return { token: FAILED, permanent: true };
  const expiresAt =
    typeof json.expires_in === 'number'
      ? now + json.expires_in * 1000
      : jwtExpMs(json.access_token);
  if (!expiresAt) return { token: FAILED, permanent: true };
  return {
    token: {
      accessToken: json.access_token,
      expiresAt,
      refreshToken:
        typeof json.refresh_token === 'string' && json.refresh_token
          ? json.refresh_token
          : refreshToken,
    },
    permanent: false,
  };
}

/**
 * The token set to keep, refreshed when it is within REFRESH_WINDOW_MS of expiry. A permanent failure (400/401, a
 * malformed 200, no refresh token once the access token runs out) yields `{ error: "refresh-failed" }` with no
 * tokens, which the jwt callback persists. A transient failure returns the current token set unchanged, refresh
 * token included, so nothing sticky is persisted: usableAccessToken() still refuses an expired access token for
 * this request (fail closed), and a later request retries.
 */
export async function ensureFreshHumanToken(
  t: HubHumanToken | null | undefined,
  deps: RefreshDeps,
): Promise<HubHumanToken | null> {
  if (!t) return null;
  if (t.error || !t.accessToken) return FAILED;
  const now = (deps.now ?? Date.now)();
  const left = (t.expiresAt ?? 0) - now;
  if (left > REFRESH_WINDOW_MS) return t;
  if (!t.refreshToken) return left > MIN_USABLE_MS ? t : FAILED;
  const key = createHash('sha256').update(t.refreshToken).digest('hex');
  const hit = inflight.get(key);
  let result: Promise<HubHumanToken>;
  if (hit && hit.until > now) {
    result = hit.result;
  } else {
    result = callTokenEndpoint(t.refreshToken, deps, now).then(({ token, permanent }) => {
      if (token.error && !permanent) {
        // Still usable: retry on the next call. Not usable: share the result for TRANSIENT_RETRY_MS, then retry.
        if (left > MIN_USABLE_MS) inflight.delete(key);
        else {
          const entry = inflight.get(key);
          if (entry) entry.until = now + TRANSIENT_RETRY_MS;
        }
        return t;
      }
      return token;
    });
    if (inflight.size >= MAX_ENTRIES) {
      for (const [k, v] of inflight) if (v.until <= now) inflight.delete(k);
      if (inflight.size >= MAX_ENTRIES) inflight.clear();
    }
    inflight.set(key, { until: now + 30_000, result });
    result
      .then((r) => {
        const entry = inflight.get(key);
        if (entry && r !== t && r.expiresAt)
          entry.until = Math.max(now + 30_000, r.expiresAt - REFRESH_WINDOW_MS);
      })
      .catch(() => inflight.delete(key));
  }
  return result;
}

/** A Bearer token for a Control API call, or null (fail closed). */
export function usableAccessToken(
  t: HubHumanToken | null | undefined,
  now = Date.now(),
): string | null {
  if (!t || t.error || !t.accessToken) return null;
  return (t.expiresAt ?? 0) - now > MIN_USABLE_MS ? t.accessToken : null;
}
