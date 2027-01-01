import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HubReleasesModel } from '@/lib/hub/releases';
import { ReleasesView } from '../releases-view';

const D = (c: string) => `sha256:${c.repeat(64)}`;

function baseModel(): HubReleasesModel {
  return {
    now: Date.parse('2026-12-11T12:00:00Z'),
    hubContext: {
      ok: true,
      data: {
        fleetRepo: 'example-org/example-fleet',
        fleetUrl: 'https://github.com/example-org/example-fleet',
        platformRepo: 'example-org/axle',
        platformUrl: 'https://github.com/example-org/axle',
        issueFrom: 'hub',
        adoptWorkflow: {
          configured: true,
          repo: 'example-org/example-fleet',
          workflow: 'adopt-release.yml',
          ref: 'main',
          allowedInputs: ['version', 'digest', 'downgrade'],
        },
      },
    },
    manifests: {
      ok: true,
      data: [
        {
          id: 'm1',
          version: 'v1.4.0',
          manifestDigest: D('9'),
          commit: 'c'.repeat(40),
          registry: 'ghcr.io/example-org/axle',
          repo: 'example-org/axle',
          ref: 'refs/tags/v1.4.0',
          workflow: 'release.yml',
          runId: '42',
          runUrl: 'https://github.com/example-org/axle/actions/runs/42',
          provenance: 'workflow-tag',
          source: 'github-actions',
          recordedBy: 'github-actions:example-org/axle',
          imagesCount: 5,
          chartsCount: 2,
          packsCount: 1,
          charts: [{ name: 'axle-hub', version: '1.4.0', digest: D('8') }],
          manifestCreatedAt: '2026-12-11T10:00:00Z',
          createdAt: '2026-12-11T10:05:00Z',
        },
      ],
    },
    releases: { ok: true, data: [] },
    argo: { ok: true, data: [] },
    deployedApps: [
      {
        name: 'hub',
        namespace: 'platform',
        chart: 'axle-hub',
        deployedVersion: '1.3.0',
        availableVersion: '1.4.0',
        delta: 'update-available',
        syncStatus: 'Synced',
        healthStatus: 'Healthy',
        isHubWorkload: true,
      },
    ],
    deployedImages: [
      {
        name: 'control-api',
        kind: 'image',
        deployedDigest: D('1'),
        availableDigest: D('2'),
        availableVersion: 'dev-2222222',
        availableGitSha: '2'.repeat(40),
        delta: 'update-available',
        apps: ['hub'],
      },
    ],
    updatesAvailableCount: 2,
    fleetPulls: {
      ok: true,
      data: [
        {
          repo: 'example-org/example-fleet',
          number: 15,
          title: 'Adopt Axle release v1.4.0',
          author: 'github-actions[bot]',
          url: 'https://github.com/example-org/example-fleet/pull/15',
          draft: false,
          headRef: 'release/v1.4.0',
          headSha: 'e'.repeat(40),
          baseRef: 'main',
          labels: ['release'],
          mergeClass: 'class_b',
          checksState: 'success',
          stale: false,
          isAdoptPr: true,
          createdAt: '2026-12-11T10:10:00Z',
          updatedAt: '2026-12-11T10:12:00Z',
        },
      ],
    },
    hubIssues: {
      ok: true,
      data: [
        {
          number: 99,
          title: 'Hub bug report',
          state: 'open',
          url: 'https://github.com/example-org/axle/issues/99',
          labels: ['bug', 'from:hub'],
          author: 'axle-bot',
          createdAt: '2026-12-10T10:00:00Z',
          updatedAt: '2026-12-11T09:00:00Z',
        },
      ],
    },
    adoptRuns: {
      ok: true,
      data: [
        {
          id: 501,
          runNumber: 7,
          status: 'completed',
          conclusion: 'success',
          event: 'workflow_dispatch',
          headBranch: 'main',
          headSha: 'd'.repeat(40),
          createdAt: '2026-12-11T10:06:00Z',
          updatedAt: '2026-12-11T10:09:00Z',
          url: 'https://github.com/example-org/example-fleet/actions/runs/501',
        },
      ],
    },
    autoUpdate: {
      ok: true,
      data: {
        mode: 'off',
        autoMerge: false,
        deploymentTier: 'production',
        allowedModes: ['off', 'tagged'],
        configured: false,
        updatedBy: '',
        updatedAt: null,
        lastCheckedAt: null,
        lastCheckOutcome: '',
        lastAdoptedVersion: null,
        lastAdoptedAt: null,
        lastAdoptRunUrl: null,
        lastAdoptPrNumber: null,
        lastAdoptPrUrl: null,
        lastError: '',
        dispatchPermitVersion: '',
        dispatchPermittedAtSave: false,
        needsReconfirm: false,
      },
    },
  };
}

describe('ReleasesView', () => {
  it('renders live vs available versions, GitHub links, adopt PRs, workflow runs, and hub-filed issues', () => {
    const html = renderToStaticMarkup(<ReleasesView model={baseModel()} />);
    expect(html).toContain('2 updates available');
    expect(html).toContain('example-org/example-fleet');
    expect(html).toContain('example-org/axle');
    expect(html).toContain('from:hub');
    expect(html).toContain('axle-hub');
    expect(html).toContain('1.3.0');
    expect(html).toContain('1.4.0');
    expect(html).toContain('Update available');
    expect(html).toContain('control-api');
    expect(html).toContain('v1.4.0');
    expect(html).toContain('Adopt v1.4.0');
    expect(html).toContain('Merge &amp; Roll Out');
    expect(html).toContain('Adopt Axle release v1.4.0');
    expect(html).toContain('Release adopt');
    expect(html).toContain('Hub bug report');
    expect(html).toContain('#7');
    expect(html).toContain('Auto-update (opt-in automatic adoption)');
    expect(html).toContain('Off (manual 1-click)');
    expect(html).toContain('Disabled on production hubs');
    expect(html).not.toContain('Pause / Disable Auto-update');
    expect(html).not.toContain('REPOS_WORKFLOW_ALLOWLIST');
  });

  it('shows the adoption warning only when adopt-release dispatch is unavailable', () => {
    const m = baseModel();
    m.hubContext = {
      ok: true,
      data: {
        fleetRepo: null,
        fleetUrl: null,
        platformRepo: 'example-org/axle',
        platformUrl: 'https://github.com/example-org/axle',
        issueFrom: 'hub',
        adoptWorkflow: {
          configured: false,
          repo: null,
          workflow: 'adopt-release.yml',
          ref: 'main',
          allowedInputs: [],
          unavailableReason: 'no-fleet',
        },
      },
    };
    const html = renderToStaticMarkup(<ReleasesView model={m} />);
    expect(html).toContain('no fleet repository or GitHub App');
    expect(html).toContain('adopt-release dispatch unavailable');
    expect(html).not.toContain('Adopt v1.4.0');
  });

  it('asks a hub admin to re-confirm a saved auto-update policy that predates dispatch consent', () => {
    const m = baseModel();
    m.autoUpdate = {
      ok: true,
      data: {
        mode: 'tagged',
        autoMerge: false,
        deploymentTier: 'production',
        allowedModes: ['off', 'tagged'],
        configured: true,
        updatedBy: 'human:admin@example.test',
        updatedAt: '2026-12-01T00:00:00Z',
        lastCheckedAt: null,
        lastCheckOutcome: '',
        lastAdoptedVersion: null,
        lastAdoptedAt: null,
        lastAdoptRunUrl: null,
        lastAdoptPrNumber: null,
        lastAdoptPrUrl: null,
        lastError: '',
        needsReconfirm: true,
        dispatchPermitVersion: '',
        dispatchPermittedAtSave: false,
      },
    };
    const html = renderToStaticMarkup(<ReleasesView model={m} />);
    expect(html).toContain('Re-confirm Auto-update');
    expect(html).toContain('stay idle until a hub admin');
  });

  it('shows active auto-update status, pause button, last adoption metadata, and blocked PR warning', () => {
    const m = baseModel();
    m.autoUpdate = {
      ok: true,
      data: {
        mode: 'tagged',
        autoMerge: true,
        deploymentTier: 'production',
        allowedModes: ['off', 'tagged'],
        configured: true,
        updatedBy: 'human:admin@example.test',
        updatedAt: '2026-12-11T09:00:00Z',
        lastCheckedAt: '2026-12-11T11:55:00Z',
        lastCheckOutcome: 'blocked',
        lastAdoptedVersion: 'v1.4.0',
        lastAdoptedAt: '2026-12-11T10:06:00Z',
        lastAdoptRunUrl: 'https://github.com/example-org/example-fleet/actions/runs/501',
        lastAdoptPrNumber: 15,
        lastAdoptPrUrl: 'https://github.com/example-org/example-fleet/pull/15',
        lastError: 'core class requires owner approval',
        dispatchPermitVersion: '1',
        dispatchPermittedAtSave: true,
        needsReconfirm: false,
      },
    };
    const html = renderToStaticMarkup(<ReleasesView model={m} />);
    expect(html).toContain('Signed releases (v* tags)');
    expect(html).toContain('Auto-merge green CI');
    expect(html).toContain('Pause / Disable Auto-update');
    expect(html).toContain('core class requires owner approval');
    expect(html).toContain('Inspect PR #15');
    expect(html).toContain('human:admin@example.test');
  });

  it('shows reauth banner and degrades failed sections independently', () => {
    const m = baseModel();
    m.manifests = { ok: false, status: 503, notice: 'Not available: release catalog off (503).' };
    m.hubIssues = { ok: false, status: 403, notice: 'Not available: forbidden (403).' };
    const html = renderToStaticMarkup(<ReleasesView model={m} reauth />);
    expect(html).toContain('Your hub sign-in has expired');
    expect(html).toContain('/auth/signin?callbackUrl=%2Fadmin%2Freleases');
    expect(html).toContain('Adopt Axle release v1.4.0');
  });
});
