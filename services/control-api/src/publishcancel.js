// Who may cancel a site-publish request. Distinct from reject and from the
// publisher withdraw (which stays `rejected` with decision `withdrawn`).
//
// The tenant is the request row's slug, or the realm binding on the caller's
// token. A slug in the body is never consulted.
//
// Two agent identities, and two human admin accounts. No agent is an admin.
//   hub agent    kind `hub-agent`, scope `requests:cancel` (every hub-agent role)
//   spoke agent  kind `tenant` with a persona; always 403
//   hub admin    human, Keycloak group `hub-admins`, any tenant
//   spoke admin  human, Keycloak group `spoke-admins` on realm `client-<slug>`, that tenant only
// Group names and claim parsing live in site-roles.js, shared with publish approval.
// `requests:approve` does not grant cancel.

import { actorOf, hasScope } from './auth.js';
import { HttpError } from './http.js';
import {
  HUB_ADMIN_GROUP,
  isServiceAccountClaims,
  SPOKE_ADMIN_GROUP,
  spokeClaimMismatch,
  tokenGroupNames,
} from './site-roles.js';

export { HUB_ADMIN_GROUP, isServiceAccountClaims, SPOKE_ADMIN_GROUP, tokenGroupNames };

/** Statuses that have not published. `applied` (and a release tag) cannot be cancelled. */
export const CANCELLABLE_STATUSES = Object.freeze(['open', 'needs-human', 'approved']);

/**
 * Pulse may also cancel for a listed publisher or the original requester email.
 * Hub admin and spoke admin do not use this. Set it to false to drop that path
 * (the only call site is `legacyPublisherOrRequester` below).
 */
export const PULSE_LEGACY_PUBLISHER_CANCEL = true;

/** Required reason, stored as the decision note and the audit reason. No body is accepted. */
export function normalizeCancelReason(reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (text.length < 1 || text.length > 1000)
    throw new HttpError(400, 'cancel needs a reason (1-1000 chars)');
  return text;
}

/**
 * Direct Control API callers (no Pulse ID token). Returns `{actor, via}`.
 * Tenant comes from `request.slug`.
 */
export function authorizeDirectCancel(principal, request) {
  if (!request) throw new HttpError(404, 'unknown request');
  const tenant = request.slug;
  if (principal?.kind === 'hub') return { actor: 'hub', via: 'hub' };
  if (
    principal?.kind === 'human' &&
    principal.role === 'hub-admin' &&
    principal.binding === 'hub'
  ) {
    return { actor: actorOf(principal), via: 'hub-admin' };
  }
  if (principal?.kind === 'hub-agent') {
    if (!hasScope(principal, 'requests:cancel'))
      throw new HttpError(403, 'scope requests:cancel required');
    return { actor: actorOf(principal), via: 'hub-agent' };
  }
  if (principal?.kind === 'human' && principal.role === 'spoke-admin') {
    if (principal.binding !== `tenant:${tenant}`)
      throw new HttpError(403, 'spoke admin can cancel only their own tenant');
    return { actor: actorOf(principal), via: 'spoke-admin' };
  }
  if (principal?.kind === 'tenant') {
    if (principal.slug !== tenant) throw new HttpError(403, 'token is not scoped to this tenant');
    if (principal.persona)
      throw new HttpError(403, 'a spoke agent cannot cancel a publish request');
    throw new HttpError(403, 'a tenant workload cannot cancel a publish request');
  }
  throw new HttpError(403, 'not allowed to cancel this publish request');
}

function matchPublisher(publishers, { email, sub }) {
  return (
    (publishers || []).find((p) =>
      p.keycloakSub ? p.keycloakSub === sub : String(p.identity || '').toLowerCase() === email,
    ) || null
  );
}

/** The only publisher/requester check. Delete this function when the legacy path goes. */
function legacyPublisherOrRequester({ email, sub, publishers, requestedBy, enabled }) {
  if (!enabled) return null;
  const publisher = matchPublisher(publishers, { email, sub });
  if (publisher) return { ok: true, via: 'publisher', identity: publisher.identity };
  const requester = typeof requestedBy === 'string' ? requestedBy.trim().toLowerCase() : '';
  if (requester && requester === email) return { ok: true, via: 'requester', identity: email };
  return null;
}

/**
 * Pulse step-up ID token. `slug` is the request row's tenant. `tenantIssuer` is
 * that tenant's Pulse realm (`client-<slug>`), never a caller-supplied slug.
 * Returns `{ok:true, via, identity}` or `{ok:false, status, reason}`.
 */
export function authorizeIdTokenCancel({
  slug,
  email,
  sub,
  groups,
  spoke,
  issuer,
  tenantIssuer,
  hubIssuer,
  publishers,
  requestedBy,
  serviceAccount,
  legacyPublisherCancel = PULSE_LEGACY_PUBLISHER_CANCEL,
}) {
  if (serviceAccount)
    return { ok: false, status: 403, reason: 'a service identity cannot cancel a publish request' };
  const names = new Set(tokenGroupNames(groups));
  const fromHub = Boolean(hubIssuer) && issuer === hubIssuer;
  if (fromHub) {
    if (names.has(HUB_ADMIN_GROUP)) {
      return { ok: true, via: 'hub-admin', identity: email };
    }
    return {
      ok: false,
      status: 403,
      reason: 'a hub-realm token can cancel a publish request only as hub-admin',
    };
  }
  if (issuer !== tenantIssuer)
    return { ok: false, status: 403, reason: 'token is not bound to this tenant' };
  const spokeMismatch = spokeClaimMismatch(spoke, slug);
  if (spokeMismatch) return { ok: false, status: 403, reason: spokeMismatch };
  // Pulse step-up issues a tenant-realm ID token. hub-admins on that token is a hub admin of this tenant.
  if (names.has(HUB_ADMIN_GROUP)) return { ok: true, via: 'hub-admin', identity: email };
  if (names.has(SPOKE_ADMIN_GROUP)) return { ok: true, via: 'spoke-admin', identity: email };
  const legacy = legacyPublisherOrRequester({
    email,
    sub,
    publishers,
    requestedBy,
    enabled: legacyPublisherCancel,
  });
  if (legacy) return legacy;
  return {
    ok: false,
    status: 403,
    reason: `${email} cannot cancel a publish request for tenant ${slug}`,
  };
}
