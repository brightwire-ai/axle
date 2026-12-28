/**
 * Per-dataset audience enforcement (PL Q8).
 *
 * Semantics (fail closed):
 * - Omitted `audience` or `{ scope: "all_signed_in" }`: any signed-in tenant user may query
 *   the dataset (full backward compatibility with pre-Q8 manifests).
 * - Restricted `{ scope: "groups", groups?: string[], roles?: string[] }`:
 *   - Caller must be a signed-in tenant user matching at least one normalized group in `groups`
 *     OR at least one normalized role in `roles`.
 *   - No implicit admin superuser bypass: consistent with Pulse's explicit role model (where
 *     `pulse-admin` does not imply `spoke-admin`, `hub-admin`, or private dashboard ownership),
 *     admins must be listed in `roles` (e.g. `["pulse-admin"]`) or `groups` to read a restricted
 *     dataset.
 *   - Operator (`operator: true`) and single-path dashboard preview (`viewerOnly: true`) sessions
 *     are unconditionally refused on restricted datasets so headless renders and hub operator
 *     views never read group-scoped tenant data.
 *   - Public/kiosk routes (`isDatasetPubliclyReadable`) unconditionally refuse restricted
 *     datasets, even if manifest validation was bypassed and `publicSafe: true` was written.
 *   - Unknown or malformed `audience` shapes fail closed.
 */

import type { PulseUser } from '@/lib/auth-types';
import type { DatasetManifest } from './manifest';

export const DATASET_AUDIENCE_FORBIDDEN_CODE = 'dataset_audience_forbidden';

export type AudienceDenyReason =
  | 'unauthenticated'
  | 'invalid_audience'
  | 'unknown_scope'
  | 'restricted_session'
  | 'empty_audience'
  | 'audience_mismatch';

export type AudienceCheckResult =
  | { allowed: true }
  | { allowed: false; code: typeof DATASET_AUDIENCE_FORBIDDEN_CODE; reason: AudienceDenyReason };

/**
 * Normalize a Keycloak/OIDC group name or path to its bare, trimmed, lowercase segment.
 * Matches `claimGroupNames` path-segment semantics (`/spokes/acme/Managers` -> `managers`).
 */
export function normalizeGroupName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const segments = raw
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  const last = segments.length > 0 ? segments[segments.length - 1] : '';
  const normalized = last.toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/** Normalize a role name (trimmed, lowercase). */
export function normalizeRoleName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * True whenever the dataset's `audience` restricts access beyond `all_signed_in`.
 * Fails closed: any non-undefined value other than `{ scope: "all_signed_in" }` is treated as restricted.
 */
export function isAudienceRestricted(audience: unknown): boolean {
  if (audience === undefined) return false;
  if (typeof audience !== 'object' || audience === null || Array.isArray(audience)) return true;
  return (audience as { scope?: unknown }).scope !== 'all_signed_in';
}

/**
 * Defense-in-depth gate for public dashboard share tokens, standalone kiosk bridges, and
 * public dashboard minting: a dataset is publicly readable ONLY when `publicSafe === true`
 * AND `audience` is NOT restricted.
 */
export function isDatasetPubliclyReadable(
  manifest: Pick<DatasetManifest, 'publicSafe' | 'audience'> | null | undefined,
): boolean {
  if (!manifest) return false;
  if (manifest.publicSafe !== true) return false;
  return !isAudienceRestricted(manifest.audience);
}

/**
 * Evaluate whether a signed-in `PulseUser` may query `manifest`.
 * Never throws; always returns a structured allow/deny decision without leaking group/role values.
 */
export function checkDatasetAudience(
  manifest: Pick<DatasetManifest, 'audience'>,
  user: PulseUser | null | undefined,
): AudienceCheckResult {
  if (!user) {
    return { allowed: false, code: DATASET_AUDIENCE_FORBIDDEN_CODE, reason: 'unauthenticated' };
  }

  const audience = manifest.audience as unknown;
  if (audience === undefined) {
    return { allowed: true };
  }
  if (typeof audience !== 'object' || audience === null || Array.isArray(audience)) {
    return { allowed: false, code: DATASET_AUDIENCE_FORBIDDEN_CODE, reason: 'invalid_audience' };
  }

  const obj = audience as { scope?: unknown; groups?: unknown; roles?: unknown };
  if (obj.scope === 'all_signed_in') {
    return { allowed: true };
  }
  if (obj.scope !== 'groups') {
    return { allowed: false, code: DATASET_AUDIENCE_FORBIDDEN_CODE, reason: 'unknown_scope' };
  }

  // Operator and viewerOnly sessions never carry tenant group authority and must not read
  // group-scoped datasets (e.g. headless PR dashboard preview renders or hub operator views).
  if (user.operator === true || user.viewerOnly === true) {
    return { allowed: false, code: DATASET_AUDIENCE_FORBIDDEN_CODE, reason: 'restricted_session' };
  }

  const allowedGroups = new Set<string>();
  if (Array.isArray(obj.groups)) {
    for (const g of obj.groups) {
      const norm = normalizeGroupName(g);
      if (norm) allowedGroups.add(norm);
    }
  }

  const allowedRoles = new Set<string>();
  if (Array.isArray(obj.roles)) {
    for (const r of obj.roles) {
      const norm = normalizeRoleName(r);
      if (norm) allowedRoles.add(norm);
    }
  }

  if (allowedGroups.size === 0 && allowedRoles.size === 0) {
    return { allowed: false, code: DATASET_AUDIENCE_FORBIDDEN_CODE, reason: 'empty_audience' };
  }

  if (allowedGroups.size > 0 && Array.isArray(user.groups)) {
    for (const g of user.groups) {
      const norm = normalizeGroupName(g);
      if (norm && allowedGroups.has(norm)) {
        return { allowed: true };
      }
    }
  }

  if (allowedRoles.size > 0 && Array.isArray(user.roles)) {
    for (const r of user.roles) {
      const norm = normalizeRoleName(r);
      if (norm && allowedRoles.has(norm)) {
        return { allowed: true };
      }
    }
  }

  return { allowed: false, code: DATASET_AUDIENCE_FORBIDDEN_CODE, reason: 'audience_mismatch' };
}
