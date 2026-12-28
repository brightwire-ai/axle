/**
 * Session roles for production publish and cancel. Hub admin and spoke admin
 * are Keycloak accounts, never agents. spoke-user may request and never approve.
 * Group names: `spoke-admins` / `spoke-users` on the tenant realm, `hub-admins`
 * on the hub realm (legacy alias `operators`). pulse-admin does not imply either.
 *
 * Role claims are read from every source a Keycloak token carries (2026-11-01):
 *   groups                   array of names or /paths, or a single string — the Control API's
 *                            tokenGroupNames semantics, so a string claim is one group, never
 *                            iterated as characters
 *   realm_access.roles       exact role names
 *   resource_access.<client>.roles   exact role names, every client entry
 * The groups claim comes from the realm's `groups` client scope
 * (oidc-group-membership-mapper, full.path false: bare names), a default scope
 * of the pulse client, on the ID token, the access token and userinfo. The
 * session's role list is a sign-in snapshot, so the confirm decision also
 * reads the current tokens (confirmPublishRoles).
 */

const PUBLISH_ROLE_BY_GROUP: Record<string, string> = {
  'spoke-admins': 'spoke-admin',
  'spoke-admin': 'spoke-admin',
  'spoke-users': 'spoke-user',
  'spoke-user': 'spoke-user',
  'hub-admins': 'hub-admin',
  operators: 'hub-admin',
};

/** Exact role names a session or token may carry. */
const SESSION_ROLE_NAMES = new Set([
  'pulse-admin',
  'pulse-viewer',
  'spoke-admin',
  'spoke-user',
  'hub-admin',
]);

/** Claims that carry roles, from any token (profile, ID token or access token). */
export interface RoleClaims {
  realm_access?: { roles?: unknown };
  groups?: unknown;
  resource_access?: Record<string, { roles?: unknown } | null | undefined>;
  [claim: string]: unknown;
}

/**
 * Group names a `groups` claim carries: an array of names or paths, or a single string. The name is the
 * last path segment, so `spoke-admins`, `/spoke-admins` and `/spokes/ec/spoke-admins` all match.
 */
export function claimGroupNames(groups: unknown): string[] {
  const list = Array.isArray(groups)
    ? groups
    : typeof groups === 'string' && groups
      ? [groups]
      : [];
  const names: string[] = [];
  for (const g of list) {
    if (typeof g !== 'string' || !g) continue;
    const parts = g.split('/').filter(Boolean);
    const name = parts.length ? parts[parts.length - 1] : '';
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** Exact role names from `realm_access.roles` and every `resource_access.<client>.roles`. */
function claimRoleNames(claims: RoleClaims | null | undefined): string[] {
  const out: string[] = [];
  const push = (roles: unknown) => {
    if (!Array.isArray(roles)) return;
    for (const r of roles)
      if (typeof r === 'string' && SESSION_ROLE_NAMES.has(r) && !out.includes(r)) out.push(r);
  };
  push(claims?.realm_access?.roles);
  const ra = claims?.resource_access;
  if (ra && typeof ra === 'object')
    for (const entry of Object.values(ra)) push((entry as { roles?: unknown } | undefined)?.roles);
  return out;
}

export function rolesFromClaims(
  claims: RoleClaims | null | undefined,
  groups: { admin: string; viewer: string },
): string[] {
  const out = new Set<string>();
  for (const r of claimRoleNames(claims)) out.add(r);
  for (const name of claimGroupNames(claims?.groups)) {
    if (name === groups.admin) out.add('pulse-admin');
    if (name === groups.viewer) out.add('pulse-viewer');
    const publish = PUBLISH_ROLE_BY_GROUP[name];
    if (publish) out.add(publish);
  }
  if (out.has('pulse-admin')) out.add('pulse-viewer');
  return [...out];
}

/**
 * Publish roles (spoke-admin, hub-admin, spoke-user) one token's claims carry, from every source:
 * group names (`spoke-admins`, `hub-admins`, `operators`, `spoke-users`) and exact role names
 * (`spoke-admin`, `hub-admin`). For the confirm decision, whose outcome does not depend on the
 * tenant's pulse-admin / pulse-viewer group names.
 */
export function publishRolesFromClaims(claims: RoleClaims | null | undefined): string[] {
  const out = new Set<string>();
  for (const r of claimRoleNames(claims))
    if (r === 'spoke-admin' || r === 'hub-admin' || r === 'spoke-user') out.add(r);
  for (const name of claimGroupNames(claims?.groups)) {
    const publish = PUBLISH_ROLE_BY_GROUP[name];
    if (publish) out.add(publish);
  }
  return [...out];
}

/**
 * Which claim sources of one token were checked for roles — names and types only, never values, so a
 * log line can say what was looked at without leaking claim contents (no group names, no email).
 */
export function roleClaimSources(claims: RoleClaims | null | undefined): string[] {
  if (!claims) return [];
  const out: string[] = [];
  if ('groups' in claims)
    out.push(
      `groups=${Array.isArray(claims.groups) ? 'array' : typeof claims.groups === 'string' ? 'string' : 'other'}`,
    );
  if (Array.isArray(claims.realm_access?.roles)) out.push('realm_access.roles=array');
  const ra = claims.resource_access;
  if (ra && typeof ra === 'object') {
    for (const [client, entry] of Object.entries(ra)) {
      if (entry && typeof entry === 'object' && Array.isArray((entry as { roles?: unknown }).roles))
        out.push(`resource_access.${client}.roles=array`);
    }
  }
  return out;
}

/** Decoded JWT claims, or null for anything that is not a decodable JWT. Values stay server-side. */
export function decodeTokenClaims(jwt: string | null | undefined): RoleClaims | null {
  if (typeof jwt !== 'string' || !jwt) return null;
  try {
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString());
    return claims && typeof claims === 'object' && !Array.isArray(claims)
      ? (claims as RoleClaims)
      : null;
  } catch {
    return null;
  }
}

export interface ConfirmRoles {
  /** Every role the session or its current tokens carry, for the confirm decision. */
  roles: string[];
  /** The claim sources checked, names and types only (for the log line; no values, no email). */
  sources: string[];
  /**
   * Whether a current token was among them: a decodable access token, the step-up ID token, or a sign-in
   * ID token issued within ROLE_EVIDENCE_FRESH_MS. False means only sign-in-time evidence was checked, so
   * a missing role may be a grant made since (confirmRoute sends that to a re-sign-in, not a refusal).
   */
  current: boolean;
}

/**
 * How recent a sign-in ID token must be to count as current role evidence. Confirmations last five
 * minutes, so a re-sign-in made from the confirm page always falls inside it: after one ordinary
 * re-sign-in a session without the role is refused, never sent round again.
 */
export const ROLE_EVIDENCE_FRESH_MS = 5 * 60_000;

/**
 * Publish roles for a confirm decision (2026-11-01): the session's role list — snapshotted at sign-in
 * and recomputed only when the access token is refreshed (lib/auth.ts) — plus everything the current
 * ID token and access token carry. A 14-day session can predate a group grant, and the tokens refreshed
 * since re-carried the realm's claims, so the decision reads both. `sources` names what was checked;
 * token claims never leave the server.
 */
export function confirmPublishRoles(
  sessionRoles: readonly string[] | undefined,
  tokens: {
    idToken: RoleClaims | null;
    accessToken: RoleClaims | null;
    stepupIdToken?: RoleClaims | null;
  },
  now: number = Date.now(),
): ConfirmRoles {
  const roles = new Set<string>(sessionRoles ?? []);
  const sources: string[] = [sessionRoles?.length ? 'session-roles' : 'session-roles:empty'];
  for (const [name, claims] of [
    ['id-token', tokens.idToken],
    ['access-token', tokens.accessToken],
    ['stepup-id-token', tokens.stepupIdToken ?? null],
  ] as const) {
    if (!claims) continue;
    const found = roleClaimSources(claims);
    sources.push(`${name}:${found.length ? found.join('+') : 'no-role-claims'}`);
    for (const r of publishRolesFromClaims(claims)) roles.add(r);
  }
  const iat = tokens.idToken?.iat;
  const idFresh = typeof iat === 'number' && now - iat * 1000 < ROLE_EVIDENCE_FRESH_MS;
  const current = Boolean(tokens.accessToken || tokens.stepupIdToken || idFresh);
  return { roles: [...roles], sources, current };
}

/** Pulse Cancel is for the spoke admin of this tenant and a hub admin. */
export function canCancelPublishRole(roles: readonly string[] | undefined): boolean {
  return Boolean(roles?.includes('spoke-admin') || roles?.includes('hub-admin'));
}

/**
 * How this session confirms a publisher decision (2026-10-29, fixed 2026-10-30 and 2026-11-01):
 *   session  the session (or its current tokens) carries a publish role and a usable Control API token —
 *            confirm directly
 *   resign   the role but no usable token (none kept, refresh refused, or a transient refresh failure) —
 *            an ordinary Pulse re-sign-in that returns here, never the step-up
 *   resign   also: no publish role found, but only sign-in-time evidence was checked (no usable access
 *            token, sign-in ID token older than ROLE_EVIDENCE_FRESH_MS) — the grant may be newer than the
 *            sign-in, and a session without the role keeps no token to recheck, so one ordinary re-sign-in
 *            fetches current claims (reason role-stale). Afterwards the ID token is fresh, so no loop.
 *   refuse   no publish role in any checked source (session roles, ID token, access token) and current
 *            evidence among them — a readable refusal. Never the Keycloak step-up: its prompt=login / max_age=0 cannot complete for an
 *            identity-provider-brokered user (the provider returns without re-authenticating and Keycloak
 *            asks again), so a non-admin must not be sent there to loop.
 */
export type ConfirmRoute = 'session' | 'resign' | 'refuse';

/** Why a resign route was chosen; carries no token material, so it is safe to log. */
export type ResignReason = 'token-none' | 'token-reauth' | 'token-retry' | 'role-stale';

/** The chosen path and why; `reason` narrows with `route`, and neither carries token material. */
export type ConfirmDecision =
  | { route: 'session'; reason: 'ok' }
  | { route: 'resign'; reason: ResignReason }
  | { route: 'refuse'; reason: 'role-missing' };

/**
 * Which confirmation path this session takes. `roles` is confirmPublishRoles(session roles, current
 * tokens), not the frozen session list alone. `access` is humanAccessFor("spoke"): a null token with
 * state `reauth` (refresh refused), `retry` (transient refresh failure) or `none` (no token kept — a
 * session signed in before Pulse began storing one) still holds the role, so it goes to an ordinary
 * re-sign-in. A session without the role anywhere is refused readably when `rolesCurrent` (confirmPublishRoles
 * `current`) or a usable token says the evidence is current, and otherwise asked for one ordinary re-sign-in.
 */
export function confirmRoute(
  action: 'approve' | 'reject' | 'withdraw' | 'cancel',
  roles: readonly string[] | undefined,
  access: { token: string | null; state: 'active' | 'retry' | 'reauth' | 'none' },
  rolesCurrent = true,
): ConfirmDecision {
  const roleOk =
    action === 'cancel'
      ? canCancelPublishRole(roles)
      : Boolean(roles?.includes('spoke-admin') || roles?.includes('hub-admin'));
  if (!roleOk)
    return access.token || rolesCurrent
      ? { route: 'refuse', reason: 'role-missing' }
      : { route: 'resign', reason: 'role-stale' };
  if (access.token) return { route: 'session', reason: 'ok' };
  return {
    route: 'resign',
    reason:
      access.state === 'reauth'
        ? 'token-reauth'
        : access.state === 'retry'
          ? 'token-retry'
          : 'token-none',
  };
}
