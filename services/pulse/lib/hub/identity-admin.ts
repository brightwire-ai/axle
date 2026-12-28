import { isAdmin, type PulseUser } from '@/lib/auth-types';
import type { Env } from '@/lib/modules';
import type { RoleClaims } from '@/lib/website/publish-roles';
import { safeHref } from './queue';

/**
 * Least-privilege Keycloak Admin Console access check for Hub Pulse (#2380).
 *
 * Keycloak's `AdminConsole.whoAmI` for `/admin/hub/console/` returns HTTP 403 unless the signed-in user holds
 * at least one effective client role on the `hub` realm's `realm-management` client. Membership in `hub-admins`
 * alone does NOT grant console access — and `hub-admins` must NEVER receive `realm-management` roles because
 * automated mention-responder service accounts also belong to `hub-admins` (realm-bootstrap `ensure_responder_client`).
 *
 * Pure helpers only (no token storage, no cookies): server callers decode the human's Keycloak token server-side
 * and pass only the derived `IdentityAdminAccess` summary to layouts/views.
 */

/** Read-only `realm-management` client roles sufficient to inspect the hub realm console. */
export const KEYCLOAK_CONSOLE_READ_ROLES = Object.freeze([
  'query-clients',
  'query-groups',
  'query-realms',
  'query-users',
  'view-authorization',
  'view-clients',
  'view-events',
  'view-identity-providers',
  'view-realm',
  'view-users',
] as const);

/** Administrative `realm-management` client roles (named human operators only). */
export const KEYCLOAK_CONSOLE_WRITE_ROLES = Object.freeze([
  'create-client',
  'impersonation',
  'manage-authorization',
  'manage-clients',
  'manage-events',
  'manage-identity-providers',
  'manage-realm',
  'manage-users',
  'realm-admin',
] as const);

/** Standard Keycloak `realm-management` client roles accepted by `AdminConsole.whoAmI`. */
export const KEYCLOAK_CONSOLE_ROLES: ReadonlySet<string> = new Set([
  ...KEYCLOAK_CONSOLE_READ_ROLES,
  ...KEYCLOAK_CONSOLE_WRITE_ROLES,
]);

/**
 * Broad or shared groups that must NEVER be accepted as `PULSE_IDENTITY_ADMIN_GROUP`.
 * `hub-admins` includes automated responder service accounts; the rest are viewer or spoke/pulse groups.
 */
const DISALLOWED_IDENTITY_ADMIN_GROUPS = new Set([
  'hub-admins',
  'hub-viewers',
  'operators',
  'pulse-admins',
  'pulse-viewers',
  'spoke-admins',
  'spoke-users',
]);

const GROUP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function normalizeOperatorGroup(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..' || !GROUP_NAME_RE.test(p))) {
    return null;
  }
  const name = parts[parts.length - 1];
  if (DISALLOWED_IDENTITY_ADMIN_GROUPS.has(name.toLowerCase())) return null;
  return name;
}

/**
 * Optional dedicated human-only Keycloak group name from `PULSE_IDENTITY_ADMIN_GROUP` (defaults off).
 * Fails closed (returns null) if unset, invalid, or set to a broad/shared group such as `hub-admins`.
 */
export function identityAdminGroupFromEnv(env: Env = process.env): string | null {
  return normalizeOperatorGroup(env.PULSE_IDENTITY_ADMIN_GROUP);
}

function isServiceAccountClaims(claims: RoleClaims | null | undefined): boolean {
  const uname = claims?.preferred_username;
  return typeof uname === 'string' && uname.startsWith('service-account-');
}

/**
 * Recognized Keycloak `realm-management` client roles from one decoded JWT's `resource_access`.
 * Service-account tokens always return empty (never treated as human console operators).
 */
export function realmManagementRolesFromClaims(claims: RoleClaims | null | undefined): string[] {
  if (!claims || isServiceAccountClaims(claims)) return [];
  const rawRoles = claims.resource_access?.['realm-management']?.roles;
  if (!Array.isArray(rawRoles)) return [];
  const found = new Set<string>();
  for (const r of rawRoles) {
    if (typeof r === 'string' && KEYCLOAK_CONSOLE_ROLES.has(r)) found.add(r);
  }
  return [...found].sort();
}

export type IdentityAdminAccessReason =
  | 'console-role'
  | 'operator-group'
  | 'missing-console-role'
  | 'not-admin';

export interface IdentityAdminAccess {
  /** True only for a human hub admin with verified Keycloak console access (role or dedicated human-only group). */
  allowed: boolean;
  reason: IdentityAdminAccessReason;
  /** Recognized Keycloak `realm-management` roles seen on the human's current token (sorted, deduped). */
  roles: string[];
  /** Configured dedicated human-only operator group name, if any (never `hub-admins`). */
  operatorGroup: string | null;
}

/**
 * Evaluate whether the signed-in user should see the Keycloak hub admin console link (`/admin/hub/console/`).
 * Viewers, operator sessions, viewerOnly sessions, and service-account tokens always fail closed (`not-admin`).
 * Hub admins without a `realm-management` role or membership in a dedicated human-only operator group return
 * `missing-console-role` so the Admin UI hides the broken 403 link and explains the least-privilege setup.
 */
export function evaluateIdentityAdminAccess(input: {
  user: PulseUser | undefined;
  tokenClaims?: readonly (RoleClaims | null | undefined)[];
  operatorGroup?: string | null;
}): IdentityAdminAccess {
  const operatorGroup = normalizeOperatorGroup(input.operatorGroup);
  if (!isAdmin(input.user)) {
    return { allowed: false, reason: 'not-admin', roles: [], operatorGroup };
  }
  const claimsList = input.tokenClaims ?? [];
  if (claimsList.some((c) => isServiceAccountClaims(c))) {
    return { allowed: false, reason: 'not-admin', roles: [], operatorGroup };
  }
  const roleSet = new Set<string>();
  for (const claims of claimsList) {
    for (const r of realmManagementRolesFromClaims(claims)) roleSet.add(r);
  }
  const roles = [...roleSet].sort();
  if (roles.length > 0) {
    return { allowed: true, reason: 'console-role', roles, operatorGroup };
  }
  if (operatorGroup && (input.user?.groups ?? []).includes(operatorGroup)) {
    return { allowed: true, reason: 'operator-group', roles: [], operatorGroup };
  }
  return { allowed: false, reason: 'missing-console-role', roles: [], operatorGroup };
}

/** Safe `https://` Keycloak console href from `serviceUrls.identity`, or null for missing/unsafe values. */
export function safeIdentityAdminHref(
  serviceUrls: Record<string, string | undefined> | null | undefined,
): string | null {
  return safeHref(serviceUrls?.identity);
}
