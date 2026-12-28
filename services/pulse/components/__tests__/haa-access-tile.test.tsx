// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HaaAccessTileView } from '@/components/haa-access-tile';
import type { HaaAccessView } from '@/lib/integrations/haa-access';

const SECRET = 'secret-token-fixture-SHOULD-NOT-SHOW-99';

const SAMPLE: HaaAccessView = {
  configured: true,
  reason: null,
  templatePath: 'kit/hub-admin-assistant/access-template.yaml',
  templateVersion: 1,
  cloud: 'azure',
  project: '',
  subscriptionId: '22222222-2222-4222-8222-222222222222',
  tenantId: '11111111-1111-4111-8111-111111111111',
  principal: '33333333-3333-4333-8333-333333333333',
  principalKind: 'service-principal',
  enabledTiers: ['least'],
  liveStatus: 'checked',
  liveNotice: 'Live IAM was read.',
  checkedAt: '2026-12-14T00:00:00.000Z',
  counts: {
    declared: 1,
    granted: 0,
    missing: 1,
    unknown: 0,
    extra: 1,
    checklist: 1,
    needsScope: 0,
  },
  grants: [
    {
      id: 'azure.reader',
      tier: 'least',
      kind: 'azure-rbac',
      role: 'Reader',
      scope: 'subscription',
      scopeResource: '/subscriptions/22222222-2222-4222-8222-222222222222',
      reason: 'List resources in the subscription.',
      status: 'missing',
    },
  ],
  extra: [
    {
      role: 'Owner',
      scope: '/subscriptions/22222222-2222-4222-8222-222222222222',
      conditional: false,
      reason:
        'Granted to the assistant and not in the enabled tiers. The script does not remove it.',
    },
  ],
  checklist: [
    {
      id: 'argocd.applications.read',
      tier: 'least',
      surface: 'argocd',
      name: 'applications',
      level: 'read',
      reason: 'Read Argo CD Application status.',
      steps: ['Grant read-only access to Applications.'],
    },
  ],
  off: [
    {
      id: 'azure.workloads',
      tier: 'deploy',
      kind: 'azure-rbac',
      role: 'Azure Kubernetes Service RBAC Writer',
      level: '',
      reason: 'Off until deploy is enabled.',
    },
  ],
  scriptKind: 'az',
  cloudShellScript: '#!/usr/bin/env bash\necho verified\n',
};

describe('HaaAccessTileView', () => {
  it('shows granted state, extra roles, the checklist, and a Cloud Shell copy control', () => {
    const html = renderToStaticMarkup(
      createElement(HaaAccessTileView, {
        data: SAMPLE,
        error: null,
        loading: false,
        isAdmin: true,
        onCopy: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    expect(html).toContain('Hub Admin Assistant access');
    expect(html).toContain('Reader');
    expect(html).toContain('List resources in the subscription.');
    expect(html).toContain('missing');
    expect(html).toContain('Extra (not removed)');
    expect(html).toContain('Console checklist');
    expect(html).toContain('argocd applications:read');
    expect(html).toContain('Copy for Cloud Shell');
    expect(html).toContain('Opt-in tiers that are off');
    expect(html).not.toContain(SECRET);
    expect(html).not.toContain('role assignment delete');
  });

  it('hides the script from a viewer', () => {
    const html = renderToStaticMarkup(
      createElement(HaaAccessTileView, {
        data: SAMPLE,
        error: null,
        loading: false,
        isAdmin: false,
      }),
    );
    expect(html).not.toContain('Copy for Cloud Shell');
    expect(html).not.toContain('echo verified');
  });
});
