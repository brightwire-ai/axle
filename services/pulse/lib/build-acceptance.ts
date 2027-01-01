/**
 * Spoke build lane acceptance view helpers and types (PRD spoke-build-lane F9, Q5(c), unit L309).
 *
 * Pure helpers shared by the Pulse API proxy route, server page, client component, and unit tests.
 * The Control API enforces the final authorization check; Pulse uses the same rule to show the
 * Accept control only to the named requester or an authorized tenant approver.
 */

import type { PodStatus } from '@/components/status-badge';
import type { PulseUser } from '@/lib/auth-types';
import { claimGroupNames } from '@/lib/website/publish-roles';

export type AcceptanceLineMark = 'pass' | 'fail' | 'not_run';
export type BuildAcceptanceStatus = 'pending' | 'accepted' | 'voided';
export type BuildAcceptanceRole = 'requester' | 'tenant_approver';

export interface BuildAcceptanceLine {
  id: string;
  text: string;
  status: AcceptanceLineMark;
  evidence?: string | null;
}

export interface BuildAcceptanceRecord {
  slug: string;
  buildId: string;
  commitSha: string | null;
  requester: string | null;
  acceptedBy: string | null;
  verifiedVia: string | null;
  role: BuildAcceptanceRole | null;
  status: BuildAcceptanceStatus;
  accepted: boolean;
  voidedByCommit: string | null;
  target: string;
  acceptanceLines: BuildAcceptanceLine[];
  acceptedAt: string | null;
  updatedAt: string | null;
}

export interface BuildAcceptanceViewer {
  email: string | null;
  id: string | null;
  roles: string[];
  canAccept: boolean;
  role: BuildAcceptanceRole | null;
}

export interface AcceptBuildInput {
  commitSha: string;
  requester?: string;
  target?: string;
  acceptanceLines?: BuildAcceptanceLine[];
  actor?: {
    email?: string | null;
    sub?: string | null;
    roles?: string[];
    verifiedVia?: 'pulse_session' | 'pulse_id_token' | 'oidc_token' | 'verified_user';
  };
  accessToken?: string;
  idToken?: string;
}

const BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

const TENANT_APPROVER_ROLES = new Set([
  'spoke-admin',
  'hub-admin',
  'tenant_approver',
  'spoke-admins',
  'hub-admins',
]);

export function isValidBuildId(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return BUILD_ID_RE.test(trimmed) && !trimmed.includes('..');
}

export function isValidCommitSha(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return COMMIT_SHA_RE.test(value.trim());
}

export function shortCommitSha(sha: string | null | undefined): string {
  if (typeof sha !== 'string' || !sha.trim()) return '—';
  return sha.trim().slice(0, 8).toLowerCase();
}

function normalizeIdentity(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hasTenantApproverRole(roles: readonly string[] | undefined): boolean {
  if (!Array.isArray(roles)) return false;
  for (const r of roles) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const lower = r.trim().toLowerCase();
    if (TENANT_APPROVER_ROLES.has(lower)) return true;
    for (const seg of claimGroupNames(lower)) {
      if (TENANT_APPROVER_ROLES.has(seg.toLowerCase())) return true;
    }
  }
  return false;
}

/**
 * Determine whether the signed-in Pulse user may accept this build (PL F9, Q5(c)).
 * Only the named requester or an authorized tenant approver (`spoke-admin`, `hub-admin`,
 * `tenant_approver`, or listed tenant approver) gets `canAccept: true`.
 * Read-only operator sessions (`user.operator === true`) and all other signed-in users
 * (`spoke-user`, `pulse-viewer`, `pulse-admin`) get `canAccept: false`.
 */
export function decideBuildAcceptanceViewer(
  user: PulseUser | undefined | null,
  requester: string | null | undefined,
  approvers?: readonly string[],
): BuildAcceptanceViewer {
  if (!user) {
    return { email: null, id: null, roles: [], canAccept: false, role: null };
  }
  const email = user.email ?? null;
  const id = user.id ?? null;
  const roles = Array.isArray(user.roles) ? [...user.roles] : [];
  if (user.operator === true) {
    return { email, id, roles, canAccept: false, role: null };
  }

  const normEmail = normalizeIdentity(email);
  const normId = normalizeIdentity(id);
  const normRequester = normalizeIdentity(requester);

  if (
    normRequester &&
    ((normEmail && normEmail === normRequester) || (normId && normId === normRequester))
  ) {
    return { email, id, roles, canAccept: true, role: 'requester' };
  }

  const approverSet = new Set((approvers ?? []).map((a) => normalizeIdentity(a)).filter(Boolean));
  const inApproverList =
    (normEmail && approverSet.has(normEmail)) || (normId && approverSet.has(normId));

  if (hasTenantApproverRole(roles) || inApproverList) {
    return { email, id, roles, canAccept: true, role: 'tenant_approver' };
  }

  return { email, id, roles, canAccept: false, role: null };
}

function normalizeAcceptanceLine(raw: unknown): BuildAcceptanceLine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().toUpperCase() : '';
  const text = typeof r.text === 'string' ? r.text.trim() : '';
  if (!id || !text) return null;
  const rawStatus =
    typeof r.status === 'string' ? r.status.trim().toLowerCase().replace('-', '_') : '';
  const status: AcceptanceLineMark =
    rawStatus === 'pass' || rawStatus === 'fail' ? rawStatus : 'not_run';
  const evidence = typeof r.evidence === 'string' && r.evidence.trim() ? r.evidence.trim() : null;
  return { id, text, status, evidence };
}

/** Normalize a Control API build acceptance response into a strict BuildAcceptanceRecord. */
export function normalizeBuildAcceptanceRecord(
  raw: unknown,
  fallback: { slug?: string; buildId?: string } = {},
): BuildAcceptanceRecord {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawStatus = typeof obj.status === 'string' ? obj.status : 'pending';
  const status: BuildAcceptanceStatus =
    rawStatus === 'accepted' || rawStatus === 'voided' ? rawStatus : 'pending';
  const rawRole = typeof obj.role === 'string' ? obj.role : null;
  const role: BuildAcceptanceRole | null =
    rawRole === 'requester' || rawRole === 'tenant_approver' ? rawRole : null;
  const lines = Array.isArray(obj.acceptanceLines)
    ? obj.acceptanceLines
        .map(normalizeAcceptanceLine)
        .filter((l): l is BuildAcceptanceLine => l !== null)
    : [];

  return {
    slug: typeof obj.slug === 'string' ? obj.slug : (fallback.slug ?? ''),
    buildId: typeof obj.buildId === 'string' ? obj.buildId : (fallback.buildId ?? ''),
    commitSha: typeof obj.commitSha === 'string' && obj.commitSha ? obj.commitSha : null,
    requester: typeof obj.requester === 'string' && obj.requester ? obj.requester : null,
    acceptedBy: typeof obj.acceptedBy === 'string' && obj.acceptedBy ? obj.acceptedBy : null,
    verifiedVia: typeof obj.verifiedVia === 'string' && obj.verifiedVia ? obj.verifiedVia : null,
    role,
    status,
    accepted: status === 'accepted' && obj.accepted !== false,
    voidedByCommit:
      typeof obj.voidedByCommit === 'string' && obj.voidedByCommit ? obj.voidedByCommit : null,
    target: typeof obj.target === 'string' ? obj.target : '',
    acceptanceLines: lines,
    acceptedAt: typeof obj.acceptedAt === 'string' && obj.acceptedAt ? obj.acceptedAt : null,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : null,
  };
}

export function acceptanceStatusBadge(status: BuildAcceptanceStatus): {
  badgeStatus: PodStatus;
  label: string;
} {
  switch (status) {
    case 'accepted':
      return { badgeStatus: 'healthy', label: 'Accepted' };
    case 'voided':
      return { badgeStatus: 'degraded', label: 'Voided by newer commit' };
    default:
      return { badgeStatus: 'unknown', label: 'Awaiting acceptance' };
  }
}

export function lineMarkBadge(status: AcceptanceLineMark): {
  badgeStatus: PodStatus;
  label: string;
} {
  switch (status) {
    case 'pass':
      return { badgeStatus: 'healthy', label: 'Pass' };
    case 'fail':
      return { badgeStatus: 'down', label: 'Fail' };
    default:
      return { badgeStatus: 'unknown', label: 'Not run' };
  }
}
