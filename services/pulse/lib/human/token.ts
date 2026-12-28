import 'server-only';
import { headers } from 'next/headers';
import { getToken } from 'next-auth/jwt';
import { auth, authSecret, refreshDeps } from '@/lib/auth';
import type { PulseUser } from '@/lib/auth-types';
import { pulseMode } from '@/lib/modules';
import { decodeTokenClaims, type RoleClaims } from '@/lib/website/publish-roles';
import {
  capturesHumanToken,
  ensureFreshHumanToken,
  HUMAN_TOKEN_CLAIM,
  type HumanPrincipalState,
  type HumanToken,
  humanState,
  usableAccessToken,
} from './session';

/**
 * Server-only access to the signed-in person's Keycloak access token, for Control API calls made as that person.
 * `import "server-only"` makes a client bundle that reaches this module fail the build. Route handlers and server
 * components only. Hub callers go through lib/hub/human-token.ts (hub mode only); spoke callers through
 * humanAccessFor("spoke") (Pulse admins and spoke admins only, the same rule as the capture in lib/auth.ts).
 */

/** The decoded Auth.js session JWT from this request's encrypted cookie (the same two names the middleware reads). */
async function sessionJwt(): Promise<Record<string, unknown> | null> {
  const secret = authSecret();
  if (!secret) return null;
  const req = { headers: await headers() } as unknown as Parameters<typeof getToken>[0]['req'];
  const jwt =
    (await getToken({
      req,
      secret,
      secureCookie: true,
      cookieName: '__Secure-authjs.session-token',
    })) ??
    (await getToken({ req, secret, secureCookie: false, cookieName: 'authjs.session-token' }));
  return jwt as Record<string, unknown> | null;
}

/** The token set from this request's encrypted session cookie (the same two names the middleware reads). */
async function sessionHumanToken(): Promise<HumanToken | null> {
  const t = (await sessionJwt())?.[HUMAN_TOKEN_CLAIM];
  return t && typeof t === 'object' ? (t as HumanToken) : null;
}

export type HumanAccess = { token: string | null; state: HumanPrincipalState };
const NONE: HumanAccess = Object.freeze({ token: null, state: 'none' }) as HumanAccess;

/**
 * A valid Control API access token for the signed-in person when Pulse runs in `mode`, with the state behind it so a
 * caller can tell "try again" (`retry`) from "sign in again" (`reauth`). Null token (fail closed): another mode, no
 * session, no token kept at sign-in, a refresh that failed, or (spoke) a session that is neither a Pulse admin nor a
 * spoke admin, or an operator session. Refreshes within 60 s of expiry, sharing the refresh with the Auth.js jwt
 * callback (lib/human/session.ts).
 */
export async function humanAccessFor(mode: 'hub' | 'spoke'): Promise<HumanAccess> {
  if (pulseMode() !== mode) return NONE;
  if (mode === 'spoke') {
    const user = (await auth())?.user as PulseUser | undefined;
    if (!user || user.operator === true || !capturesHumanToken('spoke', user.roles)) return NONE;
  }
  const fresh = await ensureFreshHumanToken(await sessionHumanToken(), refreshDeps());
  const token = usableAccessToken(fresh);
  return {
    token,
    state: token ? 'active' : fresh ? (humanState(fresh) === 'retry' ? 'retry' : 'reauth') : 'none',
  };
}

/**
 * The identity provider alias of the session's Keycloak sign-in — the `idp` claim on the ID token kept at
 * sign-in — or null for a realm (password) login, a token without the claim, or no session. A brokered user
 * cannot complete the website step-up re-authentication (prompt=login, max_age=0): the provider returns
 * without re-authenticating and Keycloak asks again, so callers refuse readably instead of starting it.
 * Returns the alias only; no token material.
 */
export async function sessionIdentityProvider(): Promise<string | null> {
  const idp = (await sessionIdTokenClaims())?.idp;
  return typeof idp === 'string' && idp ? idp : null;
}

/**
 * The decoded claims of the sign-in ID token kept in the encrypted session, or null (no session, no token
 * kept, undecodable). For recomputing publish roles at confirm time: the session's role list is a sign-in
 * snapshot, the ID token is what was actually granted then. Server-side only — callers may log claim names
 * and types (lib/website/publish-roles.ts roleClaimSources), never the values.
 */
export async function sessionIdTokenClaims(): Promise<RoleClaims | null> {
  const idToken = (await sessionJwt())?.idToken;
  return decodeTokenClaims(typeof idToken === 'string' ? idToken : null);
}
