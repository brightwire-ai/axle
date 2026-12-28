import { describe, expect, it } from 'vitest';
import { overallHaaStatus, readHaaAccessAnswer } from '../integrations/haa-access';

const SECRET = `ya29.${'b'.repeat(24)}`;

describe('haa access normalization', () => {
  it('keeps granted, missing, extra, and the add-only script', () => {
    const view = readHaaAccessAnswer({
      configured: true,
      templatePath: 'kit/hub-admin-assistant/access-template.yaml',
      templateVersion: 1,
      cloud: 'gcp',
      project: 'example-hub-project',
      principal: 'serviceAccount:assistant@example-hub-project.iam.gserviceaccount.com',
      enabledTiers: ['least'],
      liveStatus: 'checked',
      liveNotice: 'Live IAM was read.',
      checkedAt: '2026-12-14T00:00:00.000Z',
      counts: {
        declared: 2,
        granted: 1,
        missing: 1,
        unknown: 0,
        extra: 1,
        checklist: 1,
        needsScope: 0,
      },
      grants: [
        {
          id: 'gcp.browser',
          tier: 'least',
          kind: 'gcp-iam',
          role: 'roles/browser',
          scope: 'project',
          scopeResource: 'projects/example-hub-project',
          reason: 'Confirm the project.',
          status: 'granted',
        },
        {
          id: 'gcp.cluster-viewer',
          tier: 'least',
          kind: 'gcp-iam',
          role: 'roles/container.clusterViewer',
          scope: 'project',
          scopeResource: 'projects/example-hub-project',
          reason: 'List workloads.',
          status: 'missing',
        },
      ],
      extra: [
        {
          role: 'roles/owner',
          scope: 'projects/example-hub-project',
          conditional: false,
          reason: 'Not in the template.',
        },
      ],
      checklist: [
        {
          id: 'github.checks.read',
          tier: 'least',
          surface: 'github-app',
          name: 'checks',
          level: 'read',
          reason: 'Read check runs.',
          steps: ['Set checks to read.'],
        },
      ],
      off: [
        {
          id: 'gcp.workloads',
          tier: 'deploy',
          kind: 'gcp-iam',
          role: 'roles/container.developer',
          level: '',
          reason: 'Off.',
        },
      ],
      scriptKind: 'gcloud',
      cloudShellScript: '#!/usr/bin/env bash\necho verified\n',
    });
    expect(view?.counts.missing).toBe(1);
    expect(view?.extra[0]?.role).toBe('roles/owner');
    expect(view?.cloudShellScript).toContain('verified');
    expect(overallHaaStatus(view)).toBe('missing grants');
  });

  it('rejects a response that carries a secret', () => {
    expect(
      readHaaAccessAnswer({
        configured: true,
        cloud: 'gcp',
        liveStatus: 'checked',
        counts: {},
        grants: [],
        cloudShellScript: `echo ${SECRET}`,
      }),
    ).toBeNull();
  });
});
