// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MicrosoftPermissionsTileView } from '@/components/microsoft-permissions-tile';
import type { MicrosoftPermissionsView } from '@/lib/integrations/microsoft-permissions';

const SAMPLE: MicrosoftPermissionsView = {
  configured: true,
  reason: null,
  scope: 'hub',
  sourcePath: 'hub/graph-permissions.yaml',
  sourceSha: '1234567890abcdef',
  liveStatus: 'checked',
  liveNotice: null,
  checkedAt: '2026-12-08T12:00:00.000Z',
  tenantId: '11111111-1111-1111-1111-111111111111',
  adminConsentEnabled: false,
  requiredOperatorRole: 'Privileged Role Administrator or Global Administrator',
  terraformOwnershipNotice:
    'entra_admin_consent_enabled is false in Terraform, so Cloud Shell grants do not collide with Terraform plans.',
  totals: { apps: 2, declared: 2, granted: 1, missing: 1, extra: 1, followUps: 1 },
  apps: [
    {
      key: 'hub-bot',
      tenant: null,
      displayName: 'Axle hub bot',
      appId: '33333333-3333-3333-3333-333333333333',
      servicePrincipalObjectId: '44444444-4444-4444-4444-444444444444',
      status: 'missing',
      counts: { declared: 2, granted: 1, missing: 1, extra: 1, followUps: 0 },
      applicationRoles: [
        {
          name: 'Team.ReadBasic.All',
          id: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e',
          type: 'application',
          purpose: 'List hub team.',
          scope: 'tenant',
          operatorRole: 'Privileged Role Administrator',
          status: 'granted',
        },
        {
          name: 'ChannelMessage.Read.All',
          id: '7b2449af-6ccd-4f4d-9f78-e550c193f0d1',
          type: 'application',
          purpose: 'Read hub channel messages.',
          scope: 'tenant',
          operatorRole: 'Privileged Role Administrator',
          status: 'missing',
        },
      ],
      delegatedScopes: [],
      extra: [
        {
          type: 'application',
          name: 'Chat.Read.All',
          reason: 'Granted on Microsoft Graph but not declared in this release manifest.',
        },
      ],
      followUps: [],
      cloudShellScript:
        "#!/usr/bin/env bash\nEXPECTED_TENANT_ID='11111111-1111-1111-1111-111111111111'\n",
    },
    {
      key: 'acme/mail',
      tenant: 'acme',
      displayName: 'Axle site forms mail (acme)',
      appId: '77777777-7777-7777-7777-777777777777',
      servicePrincipalObjectId: '88888888-8888-8888-8888-888888888888',
      status: 'follow_up_only',
      counts: { declared: 0, granted: 0, missing: 0, extra: 0, followUps: 1 },
      applicationRoles: [],
      delegatedScopes: [],
      extra: [],
      followUps: [
        {
          kind: 'exchange-rbac',
          name: 'Mail.Send',
          purpose: 'Scoped via Exchange RBAC.',
          operatorRole: 'Exchange Administrator',
          scope: 'named-mailboxes',
          action: 'Run m365-post-consent.ps1',
        },
      ],
      cloudShellScript: '',
    },
  ],
  cloudShellScript:
    "#!/usr/bin/env bash\nEXPECTED_TENANT_ID='11111111-1111-1111-1111-111111111111'\n",
};

describe('MicrosoftPermissionsTileView', () => {
  it('renders declared permissions, extra grants, follow-ups, and Cloud Shell copy controls for admins', () => {
    const html = renderToStaticMarkup(
      createElement(MicrosoftPermissionsTileView, {
        data: SAMPLE,
        error: null,
        loading: false,
        isAdmin: true,
        onRefresh: () => {},
        onCopy: () => {},
      }),
    );
    expect(html).toContain('Microsoft permissions');
    expect(html).toContain('missing grants');
    expect(html).toContain('11111111-1111-1111-1111-111111111111');
    expect(html).toContain('Team.ReadBasic.All');
    expect(html).toContain('ChannelMessage.Read.All');
    expect(html).toContain('Chat.Read.All');
    expect(html).toContain('Unexpected grants detected');
    expect(html).toContain('Mail.Send');
    expect(html).toContain('m365-post-consent.ps1');
    expect(html).toContain('Copy all for Cloud Shell');
    expect(html).toContain('Copy for Cloud Shell');
    expect(html).toContain('Re-check');
  });

  it('hides action buttons and script blocks for non-admin viewers', () => {
    const html = renderToStaticMarkup(
      createElement(MicrosoftPermissionsTileView, {
        data: SAMPLE,
        error: null,
        loading: false,
        isAdmin: false,
        onRefresh: () => {},
        onCopy: () => {},
      }),
    );
    expect(html).toContain('Team.ReadBasic.All');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('Copy for Cloud Shell');
  });
});
