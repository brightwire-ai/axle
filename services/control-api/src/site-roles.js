// Keycloak groups for production publish, rollback, and cancel. One parser:
// approve (sitepublish.js) and cancel (publishcancel.js) must not drift.
//
// hub-admins     hub realm. Any spoke. (The legacy `operators` alias was retired 2026-10-08.)
// spoke-admins   tenant realm client-<slug>. That spoke only.
// spoke-users    tenant realm client-<slug>. May request a publish, never approve.
// Agents are hub-agent or tenant (spoke) identities. They never hold these groups.
// A service-account token is not a person, even if a group was attached to the client.

export const HUB_ADMIN_GROUP = 'hub-admins';
export const SPOKE_ADMIN_GROUP = 'spoke-admins';
export const SPOKE_USER_GROUP = 'spoke-users';

/** Last path segment (`spoke-admins`, `/spoke-admins`, or `/spokes/ec/spoke-admins`). */
export function tokenGroupNames(groups) {
  const list = Array.isArray(groups)
    ? groups
    : typeof groups === 'string' && groups
      ? [groups]
      : [];
  const names = [];
  for (const g of list) {
    if (typeof g !== 'string' || !g) continue;
    const parts = g.split('/').filter(Boolean);
    const name = parts.length ? parts[parts.length - 1] : '';
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** Keycloak service-account tokens are not human roles. */
export function isServiceAccountClaims(claims) {
  const user = typeof claims?.preferred_username === 'string' ? claims.preferred_username : '';
  if (user.startsWith('service-account-')) return true;
  const sub = typeof claims?.sub === 'string' ? claims.sub : '';
  return sub.startsWith('service-account');
}

const SERVICE_ACCOUNT_CLIENT = /^service-account-([a-z0-9](?:[-a-z0-9]*[a-z0-9])?)$/;

/**
 * Client id of a Keycloak service-account user (`service-account-<clientId>`).
 * Empty when the username is missing or not a client id. The exchanged token's
 * `azp` is the exchange client (`mcp-axle`), so the username is the caller.
 */
export function serviceAccountClientId(claims) {
  const user = typeof claims?.preferred_username === 'string' ? claims.preferred_username : '';
  const match = SERVICE_ACCOUNT_CLIENT.exec(user);
  if (!match || match[1].length > 63) return '';
  return match[1];
}

/**
 * When a `spoke` claim is present it must equal `slug`. An absent claim is not a failure
 * (older tokens). Returns a reason string, or null when the claim is acceptable.
 */
export function spokeClaimMismatch(spoke, slug) {
  if (spoke === undefined || spoke === null || spoke === '') return null;
  if (typeof spoke === 'string' && spoke === slug) return null;
  return `token is bound to spoke ${typeof spoke === 'string' ? spoke : '(invalid)'}, not ${slug}`;
}
