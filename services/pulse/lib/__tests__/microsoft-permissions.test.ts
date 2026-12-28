import { describe, expect, it } from 'vitest';
import {
  overallPermissionStatus,
  readMicrosoftPermissionsAnswer,
} from '../integrations/microsoft-permissions';

describe('microsoft-permissions normalization', () => {
  it('parses configured apps, counts, extra grants, and follow-ups cleanly', () => {
    const parsed = readMicrosoftPermissionsAnswer({
      configured: true,
      reason: null,
      scope: 'hub',
      sourcePath: 'hub/graph-permissions.yaml',
      sourceSha: 'abcdef1234567890',
      liveStatus: 'checked',
      liveNotice: null,
      checkedAt: '2026-12-08T12:00:00.000Z',
      tenantId: '11111111-1111-1111-1111-111111111111',
      adminConsentEnabled: false,
      requiredOperatorRole: 'Privileged Role Administrator or Global Administrator',
      terraformOwnershipNotice: 'entra_admin_consent_enabled is false.',
      totals: { apps: 1, declared: 2, granted: 1, missing: 1, extra: 0, followUps: 1 },
      apps: [
        {
          key: 'hub-bot',
          tenant: null,
          displayName: 'Axle hub bot',
          appId: '33333333-3333-3333-3333-333333333333',
          servicePrincipalObjectId: '44444444-4444-4444-4444-444444444444',
          status: 'missing',
          counts: { declared: 2, granted: 1, missing: 1, extra: 0, followUps: 1 },
          applicationRoles: [
            {
              name: 'Team.ReadBasic.All',
              id: '2280dda6-0bfd-44ee-a2f4-cb867cfc4c1e',
              type: 'application',
              purpose: 'List teams.',
              scope: 'tenant',
              operatorRole: 'Privileged Role Administrator',
              status: 'granted',
            },
            {
              name: 'ChannelMessage.Read.All',
              id: '7b2449af-6ccd-4f4d-9f78-e550c193f0d1',
              type: 'application',
              purpose: 'Read messages.',
              scope: 'tenant',
              operatorRole: 'Privileged Role Administrator',
              status: 'missing',
            },
          ],
          delegatedScopes: [],
          extra: [],
          followUps: [
            {
              kind: 'sharepoint-site-grant',
              name: 'Sites.Selected',
              purpose: 'Per-site grant.',
              operatorRole: 'SharePoint Administrator',
              scope: 'selected-sites',
              action: 'Run m365-post-consent.ps1',
            },
          ],
          cloudShellScript: '#!/usr/bin/env bash\necho ok\n',
        },
      ],
      cloudShellScript: '#!/usr/bin/env bash\necho ok\n',
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.apps).toHaveLength(1);
    expect(overallPermissionStatus(parsed)).toBe('missing grants');
  });

  it('reports all granted, review extra, declared only, and not configured accurately', () => {
    const base = readMicrosoftPermissionsAnswer({
      configured: true,
      liveStatus: 'checked',
      totals: { apps: 1, declared: 1, granted: 1, missing: 0, extra: 0, followUps: 0 },
      apps: [],
    });
    expect(overallPermissionStatus(base)).toBe('all granted');
    expect(
      overallPermissionStatus(base ? { ...base, totals: { ...base.totals, extra: 1 } } : null),
    ).toBe('review extra');
    expect(
      overallPermissionStatus(base ? { ...base, liveStatus: 'insufficient_privileges' } : null),
    ).toBe('declared only');
    expect(overallPermissionStatus(base ? { ...base, configured: false } : null)).toBe(
      'not configured',
    );
    expect(readMicrosoftPermissionsAnswer(null)).toBeNull();
  });
});
