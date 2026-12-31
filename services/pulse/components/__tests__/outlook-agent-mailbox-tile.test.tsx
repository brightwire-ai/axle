// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { IntegrationsPanel } from '@/components/integrations-panel';
import { OutlookAgentMailboxTileView } from '@/components/outlook-agent-mailbox-tile';
import {
  EMPTY_ROUND_TRIP_EVIDENCE,
  type OutlookAgentMailboxAnswer,
  type OutlookAgentMailboxCheckStatus,
} from '@/lib/integrations/outlook-agent-mailbox';

function makeData(overrides: Partial<OutlookAgentMailboxAnswer> = {}): OutlookAgentMailboxAnswer {
  return {
    slug: 'acme',
    configured: true,
    overallStatus: 'awaiting_admin_handoff',
    ready: false,
    activationState: 'inactive',
    mode: 'existing',
    mailbox: {
      address: 'agent@example.com',
      displayName: 'Assistant',
      objectId: '11111111-1111-1111-1111-111111111111',
      verified: false,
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
      status: 'awaiting_admin_handoff',
      ready: false,
      activationState: 'inactive',
      summary: 'Outlook agent email channel is not ready yet.',
      separateFromMailboxAccess: true,
    },
    mailboxCapabilities: {
      calendarAccess: 'separate',
      inboxReadAccess: 'separate',
      draftAccess: 'separate',
      note: 'Outlook agent email channel uses its own dedicated per-spoke app identity and shared mailbox, separate from calendar, Inbox read, and draft access.',
    },
    nextAction: 'Run the Exchange Online PowerShell handoff script.',
    nextActor: 'microsoft_admin',
    lastVerifiedAt: '2026-12-31T12:00:00.000Z',
    tenantPrerequisites: [
      {
        id: 'entra_tenant',
        label: 'Microsoft Entra tenant identified',
        status: 'passed',
        detail: 'Tenant ID is registered for this organization.',
        actor: 'microsoft_admin',
      },
    ],
    spokeScope: {
      managementScopeName: 'axle-email-acme',
      readWriteAssignmentName: 'axle-email-acme-readwrite',
      sendAssignmentName: 'axle-email-acme-send',
      inboundRuleName: 'axle-agent-no-external-in-acme',
      outboundRuleName: 'axle-agent-no-external-out-acme',
      multiSpokeNote:
        'Resources are scoped per spoke slug so adding or disabling another spoke in the same Microsoft organization does not replace this binding.',
    },
    handoff: {
      scriptVersion: '1.0.0',
      requiredRole: 'Exchange Administrator',
      credentialsPolicy: 'No Microsoft admin credentials in Pulse.',
      powerShellScript: 'Connect-ExchangeOnline\nNew-ManagementScope -Name axle-email-acme',
      manualSteps: [
        {
          step: 1,
          scope: 'tenant_prerequisite',
          title: 'Confirm tenant ID',
          detail: 'Verify the Microsoft Entra tenant ID.',
          actor: 'microsoft_admin',
        },
        {
          step: 2,
          scope: 'per_spoke',
          title: 'Create scoped RBAC assignments',
          detail: 'Bind only agent@example.com to axle-email-acme.',
          actor: 'microsoft_admin',
        },
      ],
    },
    checks: [
      {
        id: 'mailbox_identity',
        label: 'Mailbox identity',
        status: 'passed',
        summary: 'Shared mailbox resolved.',
        detail: null,
        nextAction: null,
        actor: 'none',
        checkedAt: '2026-12-31T12:00:00.000Z',
        subchecks: [],
      },
      {
        id: 'access_boundaries',
        label: 'Access boundaries',
        status: 'pending_propagation',
        summary: 'RBAC propagation still in flight.',
        detail: null,
        nextAction: 'Wait 15-30 minutes and re-run Verify setup.',
        actor: 'spoke_admin',
        checkedAt: '2026-12-31T12:00:00.000Z',
        subchecks: [
          {
            name: 'org_wide_mail_grants_absent',
            status: 'passed',
            detail: 'No org-wide Mail.ReadWrite grant present.',
          },
          {
            name: 'denied_mailbox_probe',
            status: 'pending_propagation',
            detail: 'other-mailbox@example.com still being evaluated.',
          },
        ],
      },
      {
        id: 'mail_flow_rules',
        label: 'Mail-flow rules',
        status: 'missing_privileges',
        summary: 'Exchange transport rule API returned 403.',
        detail: null,
        nextAction: 'Have an Exchange Administrator confirm transport rules.',
        actor: 'microsoft_admin',
        checkedAt: '2026-12-31T12:00:00.000Z',
        subchecks: [],
      },
      {
        id: 'inbound_subscription',
        label: 'Inbound subscription',
        status: 'unavailable',
        summary: 'Webhook endpoint unavailable.',
        detail: null,
        nextAction: 'Ask Hub admin to inspect webhook ingress.',
        actor: 'hub_admin',
        checkedAt: '2026-12-31T12:00:00.000Z',
        subchecks: [],
      },
      {
        id: 'governed_reply_path',
        label: 'Governed reply path',
        status: 'action_required',
        summary: 'Live round trip has not passed.',
        detail: null,
        nextAction: 'Complete demo acceptance checklist.',
        actor: 'spoke_admin',
        checkedAt: '2026-12-31T12:00:00.000Z',
        subchecks: [],
      },
    ],
    liveRoundTrip: {
      status: 'not_run',
      checkedAt: null,
      readyRequirementNotice:
        'Ready requires a successful live round trip. Microsoft sign-in, copying the script, or saving a draft is not enough.',
      evidence: { ...EMPTY_ROUND_TRIP_EVIDENCE },
    },
    updatedAt: '2026-12-31T12:00:00.000Z',
    activatedAt: null,
    disabledAt: null,
    ...overrides,
  };
}

function render(props: Partial<Parameters<typeof OutlookAgentMailboxTileView>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(OutlookAgentMailboxTileView, {
      data: makeData(),
      loading: false,
      error: null,
      isAdmin: true,
      spoke: true,
      ...props,
    }),
  );
}

describe('OutlookAgentMailboxTileView SSR', () => {
  it('renders separate channel availability, no-credentials policy, tenant vs per-spoke sections, script version, and manual steps', () => {
    const html = render();
    expect(html).toContain('Outlook agent email');
    expect(html).toContain('Outlook agent email channel');
    expect(html).toContain('Calendar, Inbox read &amp; draft access');
    expect(html).toContain('Separate');
    expect(html).toContain('No Microsoft admin credentials in Pulse.');
    expect(html).toContain('Tenant-wide prerequisites');
    expect(html).toContain('Per-spoke setup');
    expect(html).toContain('axle-email-acme');
    expect(html).toContain('v1.0.0');
    expect(html).toContain('Copy PowerShell script');
    expect(html).toContain('Equivalent manual instructions');
    expect(html).toContain('org_wide_mail_grants_absent');
    expect(html).toContain('denied_mailbox_probe');
    expect(html).toContain('Other spokes in the same Microsoft organization stay unaffected.');
    expect(html).toContain('Ready requires a successful live round trip');
  });

  it('renders all 5 distinct check status badges and actor labels', () => {
    const html = render();
    expect(html).toContain('Passed');
    expect(html).toContain('Pending propagation');
    expect(html).toContain('Missing privileges');
    expect(html).toContain('Unavailable');
    expect(html).toContain('Action required');
    expect(html).toContain('Microsoft / Exchange admin');
    expect(html).toContain('Spoke admin');
    expect(html).toContain('Hub admin');
  });

  it('renders not_configured, collision, awaiting_round_trip, ready, and disabled states', () => {
    const notCfg = render({
      data: makeData({ configured: false, overallStatus: 'not_configured', ready: false }),
    });
    expect(notCfg).toContain('Not configured');

    const collision = render({
      data: makeData({
        collision: {
          hasCollision: true,
          kind: 'bound_to_other_spoke',
          detail: 'Already bound to another spoke.',
        },
      }),
    });
    expect(collision).toContain('Mailbox collision detected');
    expect(collision).toContain('Already bound to another spoke.');

    const awaitingRt = render({
      data: makeData({ overallStatus: 'awaiting_round_trip', ready: false }),
    });
    expect(awaitingRt).toContain('Awaiting round trip');

    const ready = render({
      data: makeData({
        overallStatus: 'ready',
        ready: true,
        activationState: 'enabled',
        channelAvailability: {
          status: 'ready',
          ready: true,
          activationState: 'enabled',
          summary: 'Ready for production.',
          separateFromMailboxAccess: true,
        },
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
      }),
    });
    expect(ready).toContain('>Ready<');

    const disabled = render({
      data: makeData({ overallStatus: 'disabled', ready: false, activationState: 'disabled' }),
    });
    expect(disabled).toContain('Disabled');
  });

  it('enables Activate when all 5 checks passed even before round trip, and disables when checks are incomplete', () => {
    const allPassedChecks = [
      'mailbox_identity',
      'access_boundaries',
      'mail_flow_rules',
      'inbound_subscription',
      'governed_reply_path',
    ].map((id) => ({
      id: id as 'mailbox_identity',
      label: id,
      status: 'passed' as const,
      summary: 'ok',
      detail: null,
      nextAction: null,
      actor: 'none' as const,
      checkedAt: '2026-12-31T12:00:00.000Z',
      subchecks: [],
    }));
    const verifiedInactive = render({
      data: makeData({
        overallStatus: 'verified_inactive',
        activationState: 'inactive',
        checks: allPassedChecks,
      }),
    });
    expect(verifiedInactive).toMatch(/<button[^>]*>Activate for production<\/button>/);

    const incompleteChecks = render({
      data: makeData({
        overallStatus: 'action_required',
        activationState: 'inactive',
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
      }),
    });
    expect(incompleteChecks).toMatch(
      /<button[^>]*disabled=""[^>]*>Activate for production<\/button>/,
    );
    // Round-trip checklist is read-only server-verified (no self-attestation checkboxes)
    expect(incompleteChecks).not.toContain('type="checkbox"');
    expect(incompleteChecks).toContain('cannot be self-attested from Pulse');
    expect(incompleteChecks).toMatch(
      /<button[^>]*disabled=""[^>]*>Run live round-trip check<\/button>/,
    );
  });

  it('renders individual single-status check tables cleanly for every status', () => {
    const statuses: [OutlookAgentMailboxCheckStatus, string][] = [
      ['pending_propagation', 'Pending propagation'],
      ['missing_privileges', 'Missing privileges'],
      ['unavailable', 'Unavailable'],
      ['action_required', 'Action required'],
    ];
    for (const [status, label] of statuses) {
      const html = render({
        data: makeData({
          checks: [
            {
              id: 'access_boundaries',
              label: 'Access boundaries',
              status,
              summary: `State is ${status}.`,
              detail: null,
              nextAction: 'Follow up.',
              actor: 'microsoft_admin',
              checkedAt: '2026-12-31T12:00:00.000Z',
              subchecks: [],
            },
          ],
        }),
      });
      expect(html).toContain(label);
    }
  });

  it('renders viewer mode strictly read-only with zero buttons or script copy actions', () => {
    const html = render({ isAdmin: false });
    expect(html).toContain('agent@example.com');
    expect(html).toContain('Access boundaries');
    expect(html).toContain('Calendar, Inbox read &amp; draft access');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('Copy PowerShell script');
    expect(html).not.toContain('Preview PowerShell script');
  });

  it('mounts OutlookAgentMailboxTile in IntegrationsPanel for spoke mode only', () => {
    const spokeHtml = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: true,
        controlApiConfigured: false,
        showMercury: true,
        spoke: true,
      }),
    );
    expect(spokeHtml).toContain('data-integration="outlook-agent-mailbox"');

    const hubHtml = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: true,
        controlApiConfigured: false,
        showMercury: false,
      }),
    );
    expect(hubHtml).not.toContain('data-integration="outlook-agent-mailbox"');
  });
});
