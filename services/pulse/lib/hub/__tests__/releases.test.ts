import { describe, expect, it } from 'vitest';
import {
  buildDeployedAppComparisons,
  buildDeployedImageComparisons,
  compareReleaseVersions,
  loadHubReleases,
  parseDeployedImageRef,
} from '../releases';
import { json } from './fixtures';

const D = (c: string) => `sha256:${c.repeat(64)}`;

describe('compareReleaseVersions', () => {
  it('orders dev timestamp versions and semver releases accurately', () => {
    expect(compareReleaseVersions('0.0.0-dev.20261130161619', '0.0.0-dev.20261210032119')).toBe(-1);
    expect(compareReleaseVersions('0.0.0-dev.20261210032119', '0.0.0-dev.20261210032119')).toBe(0);
    expect(compareReleaseVersions('0.0.0-dev.20261211000000', '0.0.0-dev.20261210032119')).toBe(1);
    expect(compareReleaseVersions('v1.2.0-rc.1', 'v1.2.0')).toBe(-1);
    expect(compareReleaseVersions('v1.2.0', 'v1.1.9')).toBe(1);
    expect(compareReleaseVersions('main', 'v1.0.0')).toBeNull();
  });
});

describe('parseDeployedImageRef', () => {
  it('parses Artifact Registry and ACR/GHCR image and pack refs', () => {
    expect(
      parseDeployedImageRef(
        `us-central1-docker.pkg.dev/example-proj/axle-images/control-api@${D('1')}`,
      ),
    ).toEqual({ kind: 'image', name: 'control-api', digest: D('1') });
    expect(
      parseDeployedImageRef(
        `us-central1-docker.pkg.dev/example-proj/axle-images/packs/tenants/acme@${D('2')}`,
      ),
    ).toEqual({ kind: 'pack', name: 'tenants/acme', digest: D('2') });
    expect(parseDeployedImageRef(`acrcustomer.azurecr.io/axle/pulse@${D('3')}`)).toEqual({
      kind: 'image',
      name: 'pulse',
      digest: D('3'),
    });
    expect(parseDeployedImageRef('nginx:latest')).toBeNull();
  });
});

describe('buildDeployedAppComparisons and buildDeployedImageComparisons', () => {
  it('highlights newer charts and mismatched image digests with hub workloads sorted first', () => {
    const apps = [
      {
        name: 'spoke-acme',
        destination: { namespace: 'spoke-acme' },
        sources: [
          {
            repoURL: 'us-central1-docker.pkg.dev/example-proj/axle-charts',
            chart: 'axle-spoke',
            targetRevision: '0.0.0-dev.20261130161619',
            syncRevision: '0.0.0-dev.20261130161619',
          },
        ],
        images: [`us-central1-docker.pkg.dev/example-proj/axle-images/sidecar@${D('1')}`],
        sync: { status: 'Synced' },
        health: { status: 'Healthy' },
      },
      {
        name: 'hub',
        destination: { namespace: 'platform' },
        sources: [
          {
            repoURL: 'us-central1-docker.pkg.dev/example-proj/axle-charts',
            chart: 'axle-hub',
            targetRevision: '0.0.0-dev.20261210032119',
            syncRevision: '0.0.0-dev.20261210032119',
          },
        ],
        images: [`us-central1-docker.pkg.dev/example-proj/axle-images/control-api@${D('a')}`],
        sync: { status: 'Synced' },
        health: { status: 'Healthy' },
      },
    ];
    const releases = [
      { id: 'r1', kind: 'chart', name: 'axle-spoke', version: '0.0.0-dev.20261210032119' },
      { id: 'r2', kind: 'chart', name: 'axle-hub', version: '0.0.0-dev.20261210032119' },
      {
        id: 'r3',
        kind: 'image',
        name: 'control-api',
        version: 'dev-bbbbbbb',
        digest: D('b'),
        gitSha: 'b'.repeat(40),
      },
      {
        id: 'r4',
        kind: 'image',
        name: 'sidecar',
        version: 'dev-1111111',
        digest: D('1'),
        gitSha: '1'.repeat(40),
      },
    ];
    const appRows = buildDeployedAppComparisons(apps, releases, []);
    expect(appRows.map((a) => [a.name, a.delta])).toEqual([
      ['hub', 'up-to-date'],
      ['spoke-acme', 'update-available'],
    ]);
    const imageRows = buildDeployedImageComparisons(apps, [], releases);
    expect(imageRows.map((i) => [i.name, i.delta])).toEqual([
      ['control-api', 'update-available'],
      ['sidecar', 'up-to-date'],
    ]);
  });
});

describe('loadHubReleases', () => {
  it('loads versions, manifests, fleet PRs, hub issues, and adopt runs and degrades cleanly on partial errors', async () => {
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/repos') {
        return json({
          org: 'example-org',
          count: 1,
          repos: [{ repo: 'example-org/example-fleet', name: 'example-fleet' }],
          hubContext: {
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
        });
      }
      if (u.pathname === '/api/releases/manifests') {
        return json([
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
            manifestCreatedAt: '2026-12-10T00:00:00Z',
            createdAt: '2026-12-10T00:01:00Z',
          },
        ]);
      }
      if (u.pathname === '/api/releases') return json([]);
      if (u.pathname === '/api/diagnostics/argocd/applications') {
        return json({
          applications: [
            {
              name: 'hub',
              destination: { namespace: 'platform' },
              sources: [
                {
                  repoURL: 'acrcustomer.azurecr.io/axle/charts',
                  chart: 'axle-hub',
                  targetRevision: '1.3.0',
                  syncRevision: '1.3.0',
                },
              ],
              images: [],
              sync: { status: 'Synced' },
              health: { status: 'Healthy' },
            },
          ],
        });
      }
      if (u.pathname.endsWith('/pods')) return json({ pods: [] });
      if (u.pathname === '/api/repos/pulls-overview') {
        return json({
          pulls: [
            {
              repo: 'example-org/example-fleet',
              number: 12,
              title: 'chore: tweak values',
              headRef: 'chore/values',
              baseRef: 'main',
              draft: false,
              labels: [],
              updatedAt: '2026-12-10T10:00:00Z',
            },
            {
              repo: 'example-org/example-fleet',
              number: 15,
              title: 'Adopt Axle release v1.4.0',
              headRef: 'release/v1.4.0',
              baseRef: 'main',
              draft: false,
              labels: ['release'],
              mergeClass: 'class_b',
              checks: { state: 'success' },
              updatedAt: '2026-12-10T09:00:00Z',
            },
          ],
        });
      }
      if (u.pathname.includes('/issues')) {
        return json({
          issues: [
            {
              number: 99,
              title: 'Hub bug report',
              state: 'open',
              url: 'https://github.com/example-org/axle/issues/99',
              labels: ['bug', 'from:hub'],
              updatedAt: '2026-12-10T08:00:00Z',
            },
          ],
        });
      }
      if (u.pathname === '/api/hub/releases/adopt-runs') {
        return json({
          runs: [
            {
              id: 501,
              runNumber: 7,
              status: 'completed',
              conclusion: 'success',
              event: 'workflow_dispatch',
              headBranch: 'main',
              headSha: 'd'.repeat(40),
              createdAt: '2026-12-10T08:30:00Z',
              updatedAt: '2026-12-10T08:35:00Z',
              url: 'https://github.com/example-org/example-fleet/actions/runs/501',
            },
          ],
        });
      }
      if (u.pathname === '/api/hub/releases/auto-update') {
        return json({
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
        });
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadHubReleases({
      baseUrl: 'https://control.example.test',
      token: 'axh_pulse_test',
      humanToken: 'eyJ.human.sig',
      fetchImpl,
    });
    expect(model.hubContext.ok).toBe(true);
    expect(model.updatesAvailableCount).toBe(1);
    expect(model.deployedApps[0]).toMatchObject({
      name: 'hub',
      deployedVersion: '1.3.0',
      availableVersion: '1.4.0',
      delta: 'update-available',
    });
    expect(model.fleetPulls?.ok && model.fleetPulls.data.map((p) => p.number)).toEqual([15, 12]);
    expect(model.hubIssues?.ok && model.hubIssues.data[0].number).toBe(99);
    expect(model.adoptRuns?.ok && model.adoptRuns.data[0].id).toBe(501);
    expect(model.autoUpdate?.ok && model.autoUpdate.data.mode).toBe('off');
  });
});
