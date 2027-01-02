import 'server-only';
import { auth } from '@/lib/auth';
import { isAdmin, isViewer, type PulseUser } from '@/lib/auth-types';
import type { HumanPrincipalState } from '@/lib/human/session';
import { humanAccessFor, sessionIdTokenClaims } from '@/lib/human/token';
import { pulseMode } from '@/lib/modules';
import { decodeTokenClaims } from '@/lib/website/publish-roles';
import {
  evaluateIdentityAdminAccess,
  type IdentityAdminAccess,
  identityAdminGroupFromEnv,
} from './identity-admin';

/**
 * Server-only access to the signed-in hub admin's Control API token (HP02), over the mode-neutral accessor in
 * lib/human/token.ts (hub mode only here). `import "server-only"` makes a client
 * bundle that reaches this module fail the build. Route handlers and server components only.
 */

/**
 * A valid Control API access token for the signed-in hub admin, or null: not hub mode, no session, no token kept at
 * sign-in, or a refresh that failed (fail closed). Refreshes within 60 s of expiry, sharing the refresh with the
 * Auth.js jwt callback (lib/human/session.ts).
 */
export async function getHumanAccessToken(): Promise<string | null> {
  return (await getHumanAccess()).token;
}

/** The token (or null) and the state behind it, so a caller can tell "try again" (`retry`) from "sign in again". */
export async function getHumanAccess(): Promise<{
  token: string | null;
  state: HumanPrincipalState;
}> {
  return humanAccessFor('hub');
}

export interface HubCaller {
  viewer: boolean;
  admin: boolean;
  /**
   * active: decisions possible; retry: the hub sign-in could not be refreshed just now (Keycloak unreachable), try
   * again; reauth: the sign-in expired or was refused; none: signed in before HP02 or not hub mode.
   */
  humanState: HumanPrincipalState;
  /** The admin's token for reads and writes; null for viewers (the Control API maps only `hub-admins`). */
  humanToken: string | null;
}

/**
 * Who is calling and with which token. Only a Pulse admin (hub realm group `hub-admins`) gets a human token: the
 * Control API refuses a `hub-viewers` token (no hub-admin group), so viewers read with the service token.
 */
export async function hubCaller(): Promise<HubCaller> {
  const user = (await auth())?.user as PulseUser | undefined;
  const admin = isAdmin(user);
  const viewer = admin || isViewer(user);
  if (!admin || pulseMode() !== 'hub')
    return { viewer, admin, humanState: 'none', humanToken: null };
  // `retry` keeps the refresh token in the session (lib/hub/human-session.ts): reads fall back to the service
  // token for this request, decisions are disabled with "try again", and the next request refreshes again.
  const { token: humanToken, state } = await getHumanAccess();
  return { viewer, admin, humanState: state, humanToken };
}

/**
 * Options for the read models: the admin's token when there is one, never falling back to the
 * service token for an expired (`reauth`) or unauthenticated session. Viewers and transient
 * `retry` blips keep the service-token read path.
 */
export function hubReadOptionsFor(caller: HubCaller): {
  humanToken?: string;
  allowServiceFallback?: boolean;
} {
  if (caller.humanToken) return { humanToken: caller.humanToken };
  if (!caller.viewer || (caller.admin && caller.humanState === 'reauth')) {
    return { allowServiceFallback: false };
  }
  return {};
}

export async function hubReadOptions(): Promise<{
  humanToken?: string;
  allowServiceFallback?: boolean;
}> {
  return hubReadOptionsFor(await hubCaller());
}

/**
 * Server-only Keycloak console access check for Hub Pulse (#2380).
 * Reads `resource_access['realm-management'].roles` from the signed-in human hub admin's Keycloak tokens
 * (access token + sign-in ID token) without leaking token material, plus an optional dedicated human-only
 * `PULSE_IDENTITY_ADMIN_GROUP` (never `hub-admins`). Viewers and non-hub sessions fail closed immediately.
 */
export async function hubIdentityAdminAccess(
  user?: PulseUser,
  humanToken?: string | null,
): Promise<IdentityAdminAccess> {
  const operatorGroup = identityAdminGroupFromEnv();
  if (pulseMode() !== 'hub') {
    return { allowed: false, reason: 'not-admin', roles: [], operatorGroup };
  }
  const resolvedUser = user ?? ((await auth())?.user as PulseUser | undefined);
  if (!isAdmin(resolvedUser)) {
    return { allowed: false, reason: 'not-admin', roles: [], operatorGroup };
  }
  const accessToken = humanToken !== undefined ? humanToken : (await getHumanAccess()).token;
  const idClaims = await sessionIdTokenClaims();
  return evaluateIdentityAdminAccess({
    user: resolvedUser,
    tokenClaims: [decodeTokenClaims(accessToken), idClaims],
    operatorGroup,
  });
}
