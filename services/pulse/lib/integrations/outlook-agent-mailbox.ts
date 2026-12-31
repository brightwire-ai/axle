/**
 * Pure client-safe contract types, normalizers, badge/actor mappers, and error scrubbing for
 * Spoke Pulse Integrations > Outlook agent email (brightwire-ai/axle#345).
 *
 * ZERO server imports. Never accepts, stores, or renders Microsoft admin credentials or tokens.
 */

import type { PodStatus } from '@/components/status-badge';

export const OUTLOOK_AGENT_MAILBOX_URL = '/api/admin/integrations/outlook-agent-mailbox';
export const OUTLOOK_AGENT_MAILBOX_VERIFY_URL =
  '/api/admin/integrations/outlook-agent-mailbox/verify';
export const OUTLOOK_AGENT_MAILBOX_ROUND_TRIP_URL =
  '/api/admin/integrations/outlook-agent-mailbox/round-trip';
export const OUTLOOK_AGENT_MAILBOX_ACTIVATE_URL =
  '/api/admin/integrations/outlook-agent-mailbox/activate';
export const OUTLOOK_AGENT_MAILBOX_DISABLE_URL =
  '/api/admin/integrations/outlook-agent-mailbox/disable';

export const FORBIDDEN_CREDENTIAL_FIELDS = [
  'clientSecret',
  'password',
  'token',
  'bearer',
  'cookie',
  'accessToken',
  'refreshToken',
] as const;

export const ALLOWED_OUTLOOK_PUT_FIELDS = [
  'mode',
  'mailboxAddress',
  'mailboxDisplayName',
  'mailboxObjectId',
  'tenantId',
  'appId',
  'servicePrincipalObjectId',
  'canaryDeniedMailbox',
] as const;

export const OUTLOOK_ROUND_TRIP_EVIDENCE_KEYS = [
  'inboundTurnOnIntendedSpoke',
  'specialistUnderForwarderAuthority',
  'reviewerApproved',
  'singleReplyInOriginalThreadAndSentItems',
  'blockedReviewYieldedNoReply',
  'duplicateNotificationSuppressed',
  'crossSpokeIsolationVerified',
] as const;

export type OutlookAgentMailboxOverallStatus =
  | 'not_configured'
  | 'draft'
  | 'awaiting_admin_handoff'
  | 'pending_propagation'
  | 'verified_inactive'
  | 'awaiting_round_trip'
  | 'ready'
  | 'action_required'
  | 'disabled';

export type OutlookAgentMailboxActivationState = 'inactive' | 'enabled' | 'disabled';
export type OutlookAgentMailboxMode = 'existing' | 'new';
export type OutlookAgentMailboxActor = 'spoke_admin' | 'microsoft_admin' | 'hub_admin' | 'none';
export type OutlookAgentMailboxCollisionKind =
  | 'none'
  | 'bound_to_other_spoke'
  | 'existing_directory_object';
export type OutlookAgentMailboxPrereqStatus = 'passed' | 'action_required' | 'unavailable';
export type OutlookAgentMailboxManualStepScope = 'tenant_prerequisite' | 'per_spoke';
export type OutlookAgentMailboxCheckId =
  | 'mailbox_identity'
  | 'access_boundaries'
  | 'mail_flow_rules'
  | 'inbound_subscription'
  | 'governed_reply_path';
export type OutlookAgentMailboxCheckStatus =
  | 'passed'
  | 'pending_propagation'
  | 'missing_privileges'
  | 'unavailable'
  | 'action_required';
export type OutlookAgentMailboxRoundTripStatus = 'not_run' | 'passed' | 'failed';
export type OutlookAgentMailboxEvidenceKey = (typeof OUTLOOK_ROUND_TRIP_EVIDENCE_KEYS)[number];

export interface OutlookAgentMailboxDetails {
  address: string;
  displayName: string;
  objectId: string | null;
  verified: boolean;
}

export interface OutlookAgentMailboxIdentity {
  tenantId: string;
  appId: string;
  servicePrincipalObjectId: string;
  appDisplayName: string;
  dedicatedAppPerSpoke: boolean;
  canaryDeniedMailbox: string | null;
}

export interface OutlookAgentMailboxCollision {
  hasCollision: boolean;
  kind: OutlookAgentMailboxCollisionKind;
  detail: string | null;
}

export interface OutlookAgentMailboxChannelAvailability {
  status: OutlookAgentMailboxOverallStatus;
  ready: boolean;
  activationState: OutlookAgentMailboxActivationState;
  summary: string;
  separateFromMailboxAccess: boolean;
}

export interface OutlookAgentMailboxCapabilities {
  calendarAccess: string;
  inboxReadAccess: string;
  draftAccess: string;
  note: string;
}

export interface OutlookAgentMailboxTenantPrerequisite {
  id: string;
  label: string;
  status: OutlookAgentMailboxPrereqStatus;
  detail: string;
  actor: OutlookAgentMailboxActor;
}

export interface OutlookAgentMailboxSpokeScope {
  managementScopeName: string;
  readWriteAssignmentName: string;
  sendAssignmentName: string;
  inboundRuleName: string;
  outboundRuleName: string;
  multiSpokeNote: string;
}

export interface OutlookAgentMailboxManualStep {
  step: number;
  scope: OutlookAgentMailboxManualStepScope;
  title: string;
  detail: string;
  actor: OutlookAgentMailboxActor;
}

export interface OutlookAgentMailboxHandoff {
  scriptVersion: string;
  requiredRole: string;
  credentialsPolicy: string;
  powerShellScript: string;
  manualSteps: OutlookAgentMailboxManualStep[];
}

export interface OutlookAgentMailboxSubcheck {
  name: string;
  status: OutlookAgentMailboxCheckStatus;
  detail: string;
}

export interface OutlookAgentMailboxCheck {
  id: OutlookAgentMailboxCheckId;
  label: string;
  status: OutlookAgentMailboxCheckStatus;
  summary: string;
  detail: string | null;
  nextAction: string | null;
  actor: OutlookAgentMailboxActor;
  checkedAt: string | null;
  subchecks: OutlookAgentMailboxSubcheck[];
}

export type OutlookAgentMailboxEvidence = Record<OutlookAgentMailboxEvidenceKey, boolean>;

export interface OutlookAgentMailboxLiveRoundTrip {
  status: OutlookAgentMailboxRoundTripStatus;
  checkedAt: string | null;
  readyRequirementNotice: string;
  evidence: OutlookAgentMailboxEvidence;
}

export interface OutlookAgentMailboxAnswer {
  slug: string;
  configured: boolean;
  overallStatus: OutlookAgentMailboxOverallStatus;
  ready: boolean;
  activationState: OutlookAgentMailboxActivationState;
  mode: OutlookAgentMailboxMode;
  mailbox: OutlookAgentMailboxDetails;
  identity: OutlookAgentMailboxIdentity;
  collision: OutlookAgentMailboxCollision;
  channelAvailability: OutlookAgentMailboxChannelAvailability;
  mailboxCapabilities: OutlookAgentMailboxCapabilities;
  nextAction: string;
  nextActor: OutlookAgentMailboxActor;
  lastVerifiedAt: string | null;
  tenantPrerequisites: OutlookAgentMailboxTenantPrerequisite[];
  spokeScope: OutlookAgentMailboxSpokeScope;
  handoff: OutlookAgentMailboxHandoff;
  checks: OutlookAgentMailboxCheck[];
  liveRoundTrip: OutlookAgentMailboxLiveRoundTrip;
  updatedAt: string | null;
  activatedAt: string | null;
  disabledAt: string | null;
}

export interface OutlookAgentMailboxFormInput {
  mode: OutlookAgentMailboxMode;
  mailboxAddress: string;
  mailboxDisplayName: string;
  mailboxObjectId?: string;
  tenantId: string;
  appId: string;
  servicePrincipalObjectId: string;
  canaryDeniedMailbox?: string;
}

export const EMPTY_ROUND_TRIP_EVIDENCE: Readonly<OutlookAgentMailboxEvidence> = Object.freeze({
  inboundTurnOnIntendedSpoke: false,
  specialistUnderForwarderAuthority: false,
  reviewerApproved: false,
  singleReplyInOriginalThreadAndSentItems: false,
  blockedReviewYieldedNoReply: false,
  duplicateNotificationSuppressed: false,
  crossSpokeIsolationVerified: false,
});

export const OUTLOOK_ROUND_TRIP_CHECKLIST: readonly {
  key: OutlookAgentMailboxEvidenceKey;
  label: string;
}[] = Object.freeze([
  {
    key: 'inboundTurnOnIntendedSpoke',
    label: 'Inbound email triggered a turn on the intended spoke only',
  },
  {
    key: 'specialistUnderForwarderAuthority',
    label: 'Specialist ran under the forwarder authority with scoped context',
  },
  {
    key: 'reviewerApproved',
    label: 'Reviewer explicitly approved the outbound reply before send',
  },
  {
    key: 'singleReplyInOriginalThreadAndSentItems',
    label: 'Single reply landed in the original thread and Sent Items',
  },
  {
    key: 'blockedReviewYieldedNoReply',
    label: 'Blocked review yielded zero outbound email',
  },
  {
    key: 'duplicateNotificationSuppressed',
    label: 'Duplicate webhook notification was suppressed',
  },
  {
    key: 'crossSpokeIsolationVerified',
    label: 'Cross-spoke isolation verified (other spokes unaffected)',
  },
]);

export const DEFAULT_CREDENTIALS_POLICY =
  'No Microsoft admin credentials in Pulse. Never paste tenant admin passwords, client secrets, bearer tokens, or cookies into Pulse.';

export const DEFAULT_READY_REQUIREMENT_NOTICE =
  'Ready requires a successful live round trip. Microsoft sign-in, copying the PowerShell script, or saving a draft is not enough.';

export const DEFAULT_MAILBOX_CAPABILITIES_NOTE =
  'Outlook agent email channel uses its own dedicated per-spoke app identity and shared mailbox, separate from calendar, Inbox read, and draft access.';

const OVERALL_STATUSES: readonly OutlookAgentMailboxOverallStatus[] = [
  'not_configured',
  'draft',
  'awaiting_admin_handoff',
  'pending_propagation',
  'verified_inactive',
  'awaiting_round_trip',
  'ready',
  'action_required',
  'disabled',
];

const ACTIVATION_STATES: readonly OutlookAgentMailboxActivationState[] = [
  'inactive',
  'enabled',
  'disabled',
];

const ACTORS: readonly OutlookAgentMailboxActor[] = [
  'spoke_admin',
  'microsoft_admin',
  'hub_admin',
  'none',
];

const COLLISION_KINDS: readonly OutlookAgentMailboxCollisionKind[] = [
  'none',
  'bound_to_other_spoke',
  'existing_directory_object',
];

const PREREQ_STATUSES: readonly OutlookAgentMailboxPrereqStatus[] = [
  'passed',
  'action_required',
  'unavailable',
];

const CHECK_IDS: readonly OutlookAgentMailboxCheckId[] = [
  'mailbox_identity',
  'access_boundaries',
  'mail_flow_rules',
  'inbound_subscription',
  'governed_reply_path',
];

const CHECK_STATUSES: readonly OutlookAgentMailboxCheckStatus[] = [
  'passed',
  'pending_propagation',
  'missing_privileges',
  'unavailable',
  'action_required',
];

const ROUND_TRIP_STATUSES: readonly OutlookAgentMailboxRoundTripStatus[] = [
  'not_run',
  'passed',
  'failed',
];

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const nullableStr = (v: unknown): string | null => {
  const s = str(v);
  return s ? s : null;
};
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const pickEnum = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;

function readEvidence(raw: unknown): OutlookAgentMailboxEvidence {
  const r = isPlainObject(raw) ? raw : {};
  return {
    inboundTurnOnIntendedSpoke: r.inboundTurnOnIntendedSpoke === true,
    specialistUnderForwarderAuthority: r.specialistUnderForwarderAuthority === true,
    reviewerApproved: r.reviewerApproved === true,
    singleReplyInOriginalThreadAndSentItems: r.singleReplyInOriginalThreadAndSentItems === true,
    blockedReviewYieldedNoReply: r.blockedReviewYieldedNoReply === true,
    duplicateNotificationSuppressed: r.duplicateNotificationSuppressed === true,
    crossSpokeIsolationVerified: r.crossSpokeIsolationVerified === true,
  };
}

function readSubcheck(raw: unknown): OutlookAgentMailboxSubcheck | null {
  if (!isPlainObject(raw)) return null;
  const name = str(raw.name);
  if (!name) return null;
  return {
    name,
    status: pickEnum(raw.status, CHECK_STATUSES, 'unavailable'),
    detail: scrubOutlookAgentMailboxError(str(raw.detail)),
  };
}

function readCheck(raw: unknown): OutlookAgentMailboxCheck | null {
  if (!isPlainObject(raw)) return null;
  const id = pickEnum(raw.id, CHECK_IDS, '' as OutlookAgentMailboxCheckId);
  if (!CHECK_IDS.includes(id)) return null;
  const subchecks = (Array.isArray(raw.subchecks) ? raw.subchecks : [])
    .map(readSubcheck)
    .filter((s): s is OutlookAgentMailboxSubcheck => s !== null);
  return {
    id,
    label: str(raw.label) || id,
    status: pickEnum(raw.status, CHECK_STATUSES, 'unavailable'),
    summary: scrubOutlookAgentMailboxError(str(raw.summary)),
    detail: nullableStr(raw.detail) ? scrubOutlookAgentMailboxError(str(raw.detail)) : null,
    nextAction: nullableStr(raw.nextAction)
      ? scrubOutlookAgentMailboxError(str(raw.nextAction))
      : null,
    actor: pickEnum(raw.actor, ACTORS, 'none'),
    checkedAt: nullableStr(raw.checkedAt),
    subchecks,
  };
}

function readPrerequisite(raw: unknown): OutlookAgentMailboxTenantPrerequisite | null {
  if (!isPlainObject(raw)) return null;
  const id = str(raw.id);
  const label = str(raw.label);
  if (!id || !label) return null;
  return {
    id,
    label,
    status: pickEnum(raw.status, PREREQ_STATUSES, 'unavailable'),
    detail: str(raw.detail),
    actor: pickEnum(raw.actor, ACTORS, 'none'),
  };
}

function readManualStep(raw: unknown, idx: number): OutlookAgentMailboxManualStep | null {
  if (!isPlainObject(raw)) return null;
  const title = str(raw.title);
  if (!title) return null;
  const step = typeof raw.step === 'number' && Number.isFinite(raw.step) ? raw.step : idx + 1;
  return {
    step,
    scope: raw.scope === 'tenant_prerequisite' ? 'tenant_prerequisite' : 'per_spoke',
    title,
    detail: str(raw.detail),
    actor: pickEnum(raw.actor, ACTORS, 'microsoft_admin'),
  };
}

/**
 * Strictly normalize a Control API Outlook agent mailbox payload.
 * Fails closed on `ready`: only true when all five invariants hold simultaneously.
 */
export function readOutlookAgentMailboxAnswer(raw: unknown): OutlookAgentMailboxAnswer | null {
  if (!isPlainObject(raw)) return null;
  const slug = str(raw.slug);
  if (!slug || typeof raw.configured !== 'boolean') return null;

  const overallStatus = pickEnum(raw.overallStatus, OVERALL_STATUSES, 'not_configured');
  const activationState = pickEnum(raw.activationState, ACTIVATION_STATES, 'inactive');
  const mode: OutlookAgentMailboxMode = raw.mode === 'new' ? 'new' : 'existing';

  const mb = isPlainObject(raw.mailbox) ? raw.mailbox : {};
  const id = isPlainObject(raw.identity) ? raw.identity : {};
  const col = isPlainObject(raw.collision) ? raw.collision : {};
  const avail = isPlainObject(raw.channelAvailability) ? raw.channelAvailability : {};
  const caps = isPlainObject(raw.mailboxCapabilities) ? raw.mailboxCapabilities : {};
  const scope = isPlainObject(raw.spokeScope) ? raw.spokeScope : {};
  const handoff = isPlainObject(raw.handoff) ? raw.handoff : {};
  const rt = isPlainObject(raw.liveRoundTrip) ? raw.liveRoundTrip : {};

  const collisionKind = pickEnum(col.kind, COLLISION_KINDS, 'none');
  const collision: OutlookAgentMailboxCollision = {
    hasCollision: col.hasCollision === true || collisionKind !== 'none',
    kind: collisionKind,
    detail: nullableStr(col.detail) ? scrubOutlookAgentMailboxError(str(col.detail)) : null,
  };

  const liveRoundTrip: OutlookAgentMailboxLiveRoundTrip = {
    status: pickEnum(rt.status, ROUND_TRIP_STATUSES, 'not_run'),
    checkedAt: nullableStr(rt.checkedAt),
    readyRequirementNotice: str(rt.readyRequirementNotice) || DEFAULT_READY_REQUIREMENT_NOTICE,
    evidence: readEvidence(rt.evidence),
  };

  const ready =
    raw.ready === true &&
    overallStatus === 'ready' &&
    activationState === 'enabled' &&
    liveRoundTrip.status === 'passed' &&
    !collision.hasCollision;

  const tenantPrerequisites = (
    Array.isArray(raw.tenantPrerequisites) ? raw.tenantPrerequisites : []
  )
    .map(readPrerequisite)
    .filter((p): p is OutlookAgentMailboxTenantPrerequisite => p !== null);

  const manualSteps = (Array.isArray(handoff.manualSteps) ? handoff.manualSteps : [])
    .map((step, idx) => readManualStep(step, idx))
    .filter((s): s is OutlookAgentMailboxManualStep => s !== null);

  const checks = (Array.isArray(raw.checks) ? raw.checks : [])
    .map(readCheck)
    .filter((c): c is OutlookAgentMailboxCheck => c !== null);

  const availStatus = pickEnum(avail.status, OVERALL_STATUSES, overallStatus);

  return {
    slug,
    configured: raw.configured,
    overallStatus,
    ready,
    activationState,
    mode,
    mailbox: {
      address: str(mb.address),
      displayName: str(mb.displayName),
      objectId: nullableStr(mb.objectId),
      verified: mb.verified === true,
    },
    identity: {
      tenantId: str(id.tenantId),
      appId: str(id.appId),
      servicePrincipalObjectId: str(id.servicePrincipalObjectId),
      appDisplayName: str(id.appDisplayName),
      dedicatedAppPerSpoke: id.dedicatedAppPerSpoke !== false,
      canaryDeniedMailbox: nullableStr(id.canaryDeniedMailbox),
    },
    collision,
    channelAvailability: {
      status: availStatus,
      ready: avail.ready === true && ready,
      activationState: pickEnum(avail.activationState, ACTIVATION_STATES, activationState),
      summary: str(avail.summary) || 'Outlook agent email channel is not ready yet.',
      separateFromMailboxAccess: avail.separateFromMailboxAccess !== false,
    },
    mailboxCapabilities: {
      calendarAccess: str(caps.calendarAccess) || 'separate',
      inboxReadAccess: str(caps.inboxReadAccess) || 'separate',
      draftAccess: str(caps.draftAccess) || 'separate',
      note: str(caps.note) || DEFAULT_MAILBOX_CAPABILITIES_NOTE,
    },
    nextAction: str(raw.nextAction),
    nextActor: pickEnum(raw.nextActor, ACTORS, 'none'),
    lastVerifiedAt: nullableStr(raw.lastVerifiedAt),
    tenantPrerequisites,
    spokeScope: {
      managementScopeName: str(scope.managementScopeName),
      readWriteAssignmentName: str(scope.readWriteAssignmentName),
      sendAssignmentName: str(scope.sendAssignmentName),
      inboundRuleName: str(scope.inboundRuleName),
      outboundRuleName: str(scope.outboundRuleName),
      multiSpokeNote:
        str(scope.multiSpokeNote) ||
        'Resources are scoped per spoke slug so adding or disabling another spoke in the same Microsoft organization does not replace this binding.',
    },
    handoff: {
      scriptVersion: str(handoff.scriptVersion) || '1.0.0',
      requiredRole: str(handoff.requiredRole) || 'Exchange Administrator',
      credentialsPolicy: str(handoff.credentialsPolicy) || DEFAULT_CREDENTIALS_POLICY,
      powerShellScript:
        typeof handoff.powerShellScript === 'string' ? handoff.powerShellScript : '',
      manualSteps,
    },
    checks,
    liveRoundTrip,
    updatedAt: nullableStr(raw.updatedAt),
    activatedAt: nullableStr(raw.activatedAt),
    disabledAt: nullableStr(raw.disabledAt),
  };
}

export function actorLabel(actor: OutlookAgentMailboxActor): string {
  switch (actor) {
    case 'spoke_admin':
      return 'Spoke admin';
    case 'microsoft_admin':
      return 'Microsoft / Exchange admin';
    case 'hub_admin':
      return 'Hub admin';
    case 'none':
      return 'No action needed';
  }
}

export function checkStatusLabel(status: OutlookAgentMailboxCheckStatus): string {
  switch (status) {
    case 'passed':
      return 'Passed';
    case 'pending_propagation':
      return 'Pending propagation';
    case 'missing_privileges':
      return 'Missing privileges';
    case 'unavailable':
      return 'Unavailable';
    case 'action_required':
      return 'Action required';
  }
}

export function checkStatusBadge(status: OutlookAgentMailboxCheckStatus): {
  status: PodStatus;
  label: string;
} {
  const label = checkStatusLabel(status);
  switch (status) {
    case 'passed':
      return { status: 'healthy', label };
    case 'pending_propagation':
      return { status: 'degraded', label };
    case 'missing_privileges':
    case 'action_required':
      return { status: 'down', label };
    case 'unavailable':
      return { status: 'unknown', label };
  }
}

export function prereqStatusBadge(status: OutlookAgentMailboxPrereqStatus): {
  status: PodStatus;
  label: string;
} {
  switch (status) {
    case 'passed':
      return { status: 'healthy', label: 'Passed' };
    case 'action_required':
      return { status: 'down', label: 'Action required' };
    case 'unavailable':
      return { status: 'unknown', label: 'Unavailable' };
  }
}

export function overallStatusBadge(
  status: OutlookAgentMailboxOverallStatus,
  ready: boolean,
): { status: PodStatus; label: string } {
  if (ready && status === 'ready') {
    return { status: 'healthy', label: 'Ready' };
  }
  switch (status) {
    case 'ready':
      // Fail closed: never show green Ready if the normalized ready flag is false.
      return { status: 'degraded', label: 'Awaiting round trip' };
    case 'verified_inactive':
      return { status: 'degraded', label: 'Verified (inactive)' };
    case 'awaiting_round_trip':
      return { status: 'degraded', label: 'Awaiting round trip' };
    case 'pending_propagation':
      return { status: 'degraded', label: 'Pending propagation' };
    case 'awaiting_admin_handoff':
      return { status: 'degraded', label: 'Awaiting admin handoff' };
    case 'action_required':
      return { status: 'down', label: 'Action required' };
    case 'draft':
      return { status: 'unknown', label: 'Draft' };
    case 'disabled':
      return { status: 'unknown', label: 'Disabled' };
    case 'not_configured':
      return { status: 'unknown', label: 'Not configured' };
  }
}

export function allEvidencePassed(evidence: OutlookAgentMailboxEvidence): boolean {
  return OUTLOOK_ROUND_TRIP_EVIDENCE_KEYS.every((k) => evidence[k] === true);
}

/**
 * Scrub bearer tokens, cookies, passwords, client secrets, and JWT-like strings from upstream
 * errors or check details before surfacing them to browsers or responses.
 */
export function scrubOutlookAgentMailboxError(raw: string): string {
  return raw
    .replace(/\bauthorization\s*[:=]\s*Bearer\s+\S+/gi, 'Authorization: Bearer [redacted]')
    .replace(/Bearer\s+(?!\[redacted\])\S+/gi, 'Bearer [redacted]')
    .replace(
      /\b(client_?secret|password|access_?token|refresh_?token|cookie|authorization|token)\s*[:=]\s*(?!Bearer\s+\[redacted\])("[^"]*"|'[^']*'|\S+)/gi,
      '$1=[redacted]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, '[redacted-jwt]')
    .slice(0, 240);
}

export function formatMailboxTimestamp(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

const FORBIDDEN_KEY_LOWER = new Set([
  'clientsecret',
  'client_secret',
  'password',
  'token',
  'bearer',
  'cookie',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
]);

/** Return the first forbidden credential-like key found anywhere in a JSON payload, or null. */
export function findForbiddenCredentialField(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenCredentialField(item);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY_LOWER.has(key.toLowerCase())) return key;
    const hit = findForbiddenCredentialField(nested);
    if (hit) return hit;
  }
  return null;
}
