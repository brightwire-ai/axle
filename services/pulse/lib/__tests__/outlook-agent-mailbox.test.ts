import { describe, expect, it } from 'vitest';
import {
  actorLabel,
  allEvidencePassed,
  checkStatusBadge,
  checkStatusLabel,
  EMPTY_ROUND_TRIP_EVIDENCE,
  findForbiddenCredentialField,
  OUTLOOK_AGENT_MAILBOX_ACTIVATE_URL,
  OUTLOOK_AGENT_MAILBOX_DISABLE_URL,
  OUTLOOK_AGENT_MAILBOX_ROUND_TRIP_URL,
  OUTLOOK_AGENT_MAILBOX_URL,
  OUTLOOK_AGENT_MAILBOX_VERIFY_URL,
  overallStatusBadge,
  prereqStatusBadge,
  readOutlookAgentMailboxAnswer,
  scrubOutlookAgentMailboxError,
} from '@/lib/integrations/outlook-agent-mailbox';

function makePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: 'acme',
    configured: true,
    overallStatus: 'ready',
    ready: true,
    activationState: 'enabled',
    mode: 'existing',
    mailbox: {
      address: 'agent@example.com',
      displayName: 'Assistant',
      objectId: '11111111-1111-1111-1111-111111111111',
      verified: true,
    },
    identity: {
      tenantId: '22222222-2222-2222-2222-222222222222',
      appId: '33333333-3333-3333-3333-333333333333',
      servicePrincipalObjectId: '44444444-4444-4444-4444-444444444444',
      appDisplayName: 'Axle Outlook agent email (acme)',
      dedicatedAppPerSpoke: true,
      canaryDeniedMailbox: 'other-mailbox@example.com',
    },
    collision: {
      hasCollision: false,
      kind: 'none',
      detail: null,
    },
    channelAvailability: {
      status: 'ready',
      ready: true,
      activationState: 'enabled',
      summary: 'Outlook agent email channel is ready.',
      separateFromMailboxAccess: true,
    },
    mailboxCapabilities: {
      calendarAccess: 'separate',
      inboxReadAccess: 'separate',
      draftAccess: 'separate',
      note: 'Separate from calendar, Inbox read, and draft access.',
    },
    nextAction: '',
    nextActor: 'none',
    lastVerifiedAt: '2026-12-31T12:00:00.000Z',
    tenantPrerequisites: [
      {
        id: 'entra_tenant',
        label: 'Microsoft Entra tenant identified',
        status: 'passed',
        detail: 'Tenant ID is set.',
        actor: 'microsoft_admin',
      },
    ],
    spokeScope: {
      managementScopeName: 'axle-email-acme',
      readWriteAssignmentName: 'axle-email-acme-readwrite',
      sendAssignmentName: 'axle-email-acme-send',
      inboundRuleName: 'axle-agent-no-external-in-acme',
      outboundRuleName: 'axle-agent-no-external-out-acme',
      multiSpokeNote: 'Scoped per spoke slug.',
    },
    handoff: {
      scriptVersion: '1.0.0',
      requiredRole: 'Exchange Administrator',
      credentialsPolicy: 'No Microsoft admin credentials in Pulse.',
      powerShellScript: 'Connect-ExchangeOnline',
      manualSteps: [
        {
          step: 1,
          scope: 'tenant_prerequisite',
          title: 'Confirm Entra tenant',
          detail: 'Verify tenant ID.',
          actor: 'microsoft_admin',
        },
      ],
    },
    checks: [
      {
        id: 'mailbox_identity',
        label: 'Mailbox identity',
        status: 'passed',
        summary: 'Mailbox verified.',
        detail: null,
        nextAction: null,
        actor: 'none',
        checkedAt: '2026-12-31T12:00:00.000Z',
        subchecks: [{ name: 'org_wide_mail_grants_absent', status: 'passed', detail: 'None' }],
      },
    ],
    liveRoundTrip: {
      status: 'passed',
      checkedAt: '2026-12-31T12:05:00.000Z',
      readyRequirementNotice: 'Ready requires a successful live round trip.',
      evidence: {
        inboundTurnOnIntendedSpoke: true,
        specialistUnderForwarderAuthority: true,
        reviewerApproved: true,
        singleReplyInOriginalThreadAndSentItems: true,
        blockedReviewYieldedNoReply: true,
        duplicateNotificationSuppressed: true,
        crossSpokeIsolationVerified: true,
      },
    },
    updatedAt: '2026-12-31T12:05:00.000Z',
    activatedAt: '2026-12-31T12:06:00.000Z',
    disabledAt: null,
    ...overrides,
  };
}

describe('outlook-agent-mailbox pure helpers', () => {
  it('exports the canonical BFF URL constants', () => {
    expect(OUTLOOK_AGENT_MAILBOX_URL).toBe('/api/admin/integrations/outlook-agent-mailbox');
    expect(OUTLOOK_AGENT_MAILBOX_VERIFY_URL).toBe(
      '/api/admin/integrations/outlook-agent-mailbox/verify',
    );
    expect(OUTLOOK_AGENT_MAILBOX_ROUND_TRIP_URL).toBe(
      '/api/admin/integrations/outlook-agent-mailbox/round-trip',
    );
    expect(OUTLOOK_AGENT_MAILBOX_ACTIVATE_URL).toBe(
      '/api/admin/integrations/outlook-agent-mailbox/activate',
    );
    expect(OUTLOOK_AGENT_MAILBOX_DISABLE_URL).toBe(
      '/api/admin/integrations/outlook-agent-mailbox/disable',
    );
  });

  it('normalizes a valid ready payload and returns null for malformed inputs', () => {
    expect(readOutlookAgentMailboxAnswer(null)).toBeNull();
    expect(readOutlookAgentMailboxAnswer([])).toBeNull();
    expect(readOutlookAgentMailboxAnswer({ slug: '', configured: true })).toBeNull();
    expect(readOutlookAgentMailboxAnswer({ slug: 'acme', configured: 'yes' })).toBeNull();

    const parsed = readOutlookAgentMailboxAnswer(makePayload());
    expect(parsed).not.toBeNull();
    expect(parsed?.ready).toBe(true);
    expect(parsed?.channelAvailability.ready).toBe(true);
    expect(parsed?.handoff.scriptVersion).toBe('1.0.0');
    expect(parsed ? allEvidencePassed(parsed.liveRoundTrip.evidence) : false).toBe(true);
    expect(allEvidencePassed(EMPTY_ROUND_TRIP_EVIDENCE)).toBe(false);
  });

  it('fails closed on ready when any invariant is not met', () => {
    // Missing ready=true
    expect(readOutlookAgentMailboxAnswer(makePayload({ ready: false }))?.ready).toBe(false);
    // overallStatus != ready
    expect(
      readOutlookAgentMailboxAnswer(makePayload({ overallStatus: 'awaiting_round_trip' }))?.ready,
    ).toBe(false);
    // activationState != enabled
    expect(readOutlookAgentMailboxAnswer(makePayload({ activationState: 'inactive' }))?.ready).toBe(
      false,
    );
    // liveRoundTrip != passed
    const notRun = readOutlookAgentMailboxAnswer(
      makePayload({
        liveRoundTrip: {
          status: 'not_run',
          checkedAt: null,
          readyRequirementNotice: 'Need round trip.',
          evidence: EMPTY_ROUND_TRIP_EVIDENCE,
        },
      }),
    );
    expect(notRun?.ready).toBe(false);
    expect(notRun?.channelAvailability.ready).toBe(false);
    // collision present
    const colliding = readOutlookAgentMailboxAnswer(
      makePayload({
        collision: {
          hasCollision: true,
          kind: 'bound_to_other_spoke',
          detail: 'Bound to other spoke.',
        },
      }),
    );
    expect(colliding?.ready).toBe(false);
    expect(colliding?.channelAvailability.ready).toBe(false);
    // Even if hasCollision is omitted, non-none kind sets hasCollision & fails closed
    const kindCollision = readOutlookAgentMailboxAnswer(
      makePayload({
        collision: {
          hasCollision: false,
          kind: 'existing_directory_object',
          detail: 'Exists in Entra.',
        },
      }),
    );
    expect(kindCollision?.collision.hasCollision).toBe(true);
    expect(kindCollision?.ready).toBe(false);
  });

  it('maps actors, check statuses, prerequisite statuses, and overall badges', () => {
    expect(actorLabel('spoke_admin')).toBe('Spoke admin');
    expect(actorLabel('microsoft_admin')).toBe('Microsoft / Exchange admin');
    expect(actorLabel('hub_admin')).toBe('Hub admin');
    expect(actorLabel('none')).toBe('No action needed');

    expect(checkStatusLabel('passed')).toBe('Passed');
    expect(checkStatusLabel('pending_propagation')).toBe('Pending propagation');
    expect(checkStatusLabel('missing_privileges')).toBe('Missing privileges');
    expect(checkStatusLabel('unavailable')).toBe('Unavailable');
    expect(checkStatusLabel('action_required')).toBe('Action required');

    expect(checkStatusBadge('passed').status).toBe('healthy');
    expect(checkStatusBadge('pending_propagation').status).toBe('degraded');
    expect(checkStatusBadge('missing_privileges').status).toBe('down');
    expect(checkStatusBadge('action_required').status).toBe('down');
    expect(checkStatusBadge('unavailable').status).toBe('unknown');

    expect(prereqStatusBadge('passed').status).toBe('healthy');
    expect(prereqStatusBadge('action_required').status).toBe('down');
    expect(prereqStatusBadge('unavailable').status).toBe('unknown');

    expect(overallStatusBadge('ready', true)).toEqual({ status: 'healthy', label: 'Ready' });
    expect(overallStatusBadge('ready', false)).toEqual({
      status: 'degraded',
      label: 'Awaiting round trip',
    });
    expect(overallStatusBadge('disabled', false)).toEqual({
      status: 'unknown',
      label: 'Disabled',
    });
  });

  it('scrubs secrets and detects forbidden credential fields recursively', () => {
    const scrubbed = scrubOutlookAgentMailboxError(
      'Failed Authorization: Bearer supersecret clientSecret="xyz" password=abc eyJhbGciOi.eyJzdWIiOi.signature123',
    );
    expect(scrubbed).not.toContain('supersecret');
    expect(scrubbed).not.toContain('xyz');
    expect(scrubbed).not.toContain('signature123');
    expect(scrubbed).toContain('[redacted]');

    expect(findForbiddenCredentialField({ mode: 'existing' })).toBeNull();
    expect(findForbiddenCredentialField({ clientSecret: 's' })).toBe('clientSecret');
    expect(findForbiddenCredentialField({ nested: [{ refreshToken: 'r' }] })).toBe('refreshToken');
    expect(findForbiddenCredentialField({ password: 'p' })).toBe('password');
  });
});
