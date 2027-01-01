// @vitest-environment jsdom
/**
 * Full-markup snapshot guard proving Hub Pulse and default-prop shared views match
 * the pre-change base commit byte-for-byte.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubGovernanceView } from '@/components/github/github-governance-view';
import { AutoRefresh } from '@/components/hub/auto-refresh';
import { TodayView } from '@/components/hub/today-view';
import { IntegrationCredentials } from '@/components/integration-credentials';
import { IntegrationsPanel, TeamsTile } from '@/components/integrations-panel';
import { MicrosoftPermissionsTileView } from '@/components/microsoft-permissions-tile';
import { PageForgeFolderBrowser } from '@/components/pageforge/folder-browser';
import { TelemetryOptInCard } from '@/components/telemetry-opt-in-card';
import type { GithubGovernanceDashboard } from '@/lib/github-governance';
import type { TodayModel } from '@/lib/hub/today';
import { tenantCredentialServer } from '@/lib/integrations/credential-catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  usePathname: () => '/',
}));

const NOW = Date.parse('2026-10-08T12:34:00Z');

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Hub full-markup render snapshots', () => {
  it('matches Hub TodayView (populated model)', () => {
    const model: TodayModel = {
      now: NOW,
      waiting: {
        needsHuman: {
          ok: true,
          data: {
            count: 2,
            oldestHours: 48,
            top: [
              { id: 'req-old-0002', slug: 'tenant-a', kind: 'site-publish', ageHours: 48 },
              { id: 'req-new-0001', slug: 'tenant-b', kind: 'budget', ageHours: 2 },
            ],
          },
        },
        breakglass: { ok: true, data: { open: 1 } },
        tickets: { ok: true, data: { open: 3, oldestOpenHours: 72 } },
      },
      fleet: {
        ok: true,
        data: {
          total: 2,
          healthy: 1,
          problems: [{ slug: 'tenant-a', reasons: ['drifted (skills)', 'Argo degraded'] }],
          hubProblems: [{ component: 'llm-proxy', reasons: ['probe failing'] }],
          partial: 'Argo status is partial.',
        },
      },
      spend: {
        ok: true,
        data: {
          spend24h: 46.5,
          spend7d: 210.25,
          mtd: 306,
          projectedMonthEnd: 1606.5,
          monthNote: 'Month to date counts from 2026-10-01.',
          hardStop: ['tenant-a'],
          softAlert: ['tenant-b'],
          unknown: ['acme'],
          partial: 'One source unavailable.',
        },
      },
      projects: {
        ok: true,
        data: { stalled: 1, waitingOnHuman: 2, overCap: 1, boards: 4, tenantsUnavailable: 1 },
      },
    };
    expect(renderToStaticMarkup(createElement(TodayView, { model }))).toMatchSnapshot();
  });

  it('matches Hub TodayView (healthy empty state and degraded notices)', () => {
    const healthy: TodayModel = {
      now: NOW,
      waiting: {
        needsHuman: { ok: true, data: { count: 0, oldestHours: null, top: [] } },
        breakglass: { ok: true, data: { open: 0 } },
        tickets: { ok: true, data: { open: 0, oldestOpenHours: null } },
      },
      fleet: {
        ok: true,
        data: { total: 2, healthy: 2, problems: [], hubProblems: [], partial: null },
      },
      spend: {
        ok: true,
        data: {
          spend24h: 0,
          spend7d: null,
          mtd: null,
          projectedMonthEnd: null,
          monthNote: null,
          hardStop: [],
          softAlert: [],
          unknown: [],
          partial: null,
        },
      },
      projects: {
        ok: true,
        data: { stalled: 0, waitingOnHuman: 0, overCap: 0, boards: 2, tenantsUnavailable: 0 },
      },
    };
    const degraded: TodayModel = {
      now: NOW,
      waiting: {
        needsHuman: { ok: false, notice: 'Requests unavailable — sign in as a hub admin.' },
        breakglass: { ok: false, notice: 'Break-glass windows unavailable.' },
        tickets: { ok: false, notice: 'Support tickets unavailable.' },
      },
      fleet: { ok: false, notice: 'Fleet health unavailable.' },
      spend: { ok: false, notice: 'Spend unavailable.' },
      projects: { ok: false, notice: 'Projects unavailable.' },
    };
    expect({
      healthy: renderToStaticMarkup(createElement(TodayView, { model: healthy })),
      degraded: renderToStaticMarkup(createElement(TodayView, { model: degraded })),
    }).toMatchSnapshot();
  });

  it('matches Hub AutoRefresh default markup', () => {
    expect(renderToStaticMarkup(createElement(AutoRefresh))).toMatchSnapshot();
  });

  it('matches default-prop GithubGovernanceView across states', () => {
    const emptyRollup: GithubGovernanceDashboard['rollup'] = {
      repoCount: 0,
      openIssues: { total: 0, byLabel: {} },
      openPulls: { total: 0, byLabel: {} },
      ciHealth: { failingCheckPrs: 0, stalledAgentClaims: 0, blockedOnOwnerReview: 0 },
      velocity: {
        prsMerged24h: 0,
        prsMerged7d: 0,
        prsMergedPerDay: 0,
        medianTimeToMergeHours: null,
        issuesOpened7d: 0,
        issuesClosed7d: 0,
        mergeQueueThroughput7d: 0,
      },
      recentMerges: [],
    };
    const populated: GithubGovernanceDashboard = {
      enabled: true,
      trackedRepos: ['example-org/example-repo'],
      canMutatePolicy: false,
      unavailable: { velocity: 'timeout' },
      repos: [
        {
          repo: 'example-org/example-repo',
          openIssues: {
            total: 4,
            byLabel: { 'needs-triage': 1, accepted: 2, 'agent:running': 1 },
          },
          openPulls: { total: 2, byLabel: { 'tier:green': 1, 'tier:yellow': 1 } },
          ciHealth: {
            defaultBranch: 'passing',
            failingCheckPrs: 0,
            stalledAgentClaims: 1,
            blockedOnOwnerReview: 0,
          },
          velocity: {
            prsMerged24h: 1,
            prsMerged7d: 5,
            prsMergedPerDay: 0.7,
            medianTimeToMergeHours: 3.5,
            issuesOpened7d: 2,
            issuesClosed7d: 3,
            mergeQueueThroughput7d: 5,
          },
          recentMerges: [],
        },
      ],
      rollup: {
        ...emptyRollup,
        repoCount: 1,
        openIssues: { total: 4, byLabel: { 'needs-triage': 1, accepted: 2, 'agent:running': 1 } },
        openPulls: { total: 2, byLabel: { 'tier:green': 1, 'tier:yellow': 1 } },
        ciHealth: { failingCheckPrs: 0, stalledAgentClaims: 1, blockedOnOwnerReview: 0 },
        velocity: {
          prsMerged24h: 1,
          prsMerged7d: 5,
          prsMergedPerDay: 0.7,
          medianTimeToMergeHours: 3.5,
          issuesOpened7d: 2,
          issuesClosed7d: 3,
          mergeQueueThroughput7d: 5,
        },
        recentMerges: [
          {
            repo: 'example-org/example-repo',
            number: 42,
            title: 'chore: update documentation',
            url: 'https://github.com/example-org/example-repo/pull/42',
            author: 'bot',
            sourceLabel: 'src:example',
            mergedAt: '2026-10-08T10:00:00Z',
          },
        ],
      },
      policy: null,
      presets: [],
    };
    const empty: GithubGovernanceDashboard = {
      enabled: true,
      trackedRepos: [],
      canMutatePolicy: false,
      repos: [],
      rollup: emptyRollup,
      policy: null,
      presets: [],
    };
    const disabled: GithubGovernanceDashboard = { ...empty, enabled: false };
    expect({
      populated: renderToStaticMarkup(
        createElement(GithubGovernanceView, { dashboard: populated }),
      ),
      empty: renderToStaticMarkup(createElement(GithubGovernanceView, { dashboard: empty })),
      disabled: renderToStaticMarkup(createElement(GithubGovernanceView, { dashboard: disabled })),
      missing: renderToStaticMarkup(createElement(GithubGovernanceView, { dashboard: null })),
      error: renderToStaticMarkup(
        createElement(GithubGovernanceView, {
          dashboard: null,
          errorNotice: 'Unexpected response (HTTP 502)',
        }),
      ),
    }).toMatchSnapshot();
  });

  it('matches default-prop IntegrationsPanel (hub mode)', () => {
    expect(
      renderToStaticMarkup(
        createElement(IntegrationsPanel, {
          isAdmin: true,
          controlApiConfigured: false,
          teamsTargets: [{ slug: 'hub', label: 'Hub', kind: 'hub', packageUrl: '/api/hub/teams' }],
        }),
      ),
    ).toMatchSnapshot();
  });

  it('matches default-prop TeamsTile across states', () => {
    expect({
      configuredDownloadError: renderToStaticMarkup(
        createElement(TeamsTile, {
          pkg: {
            configured: true,
            version: '1.0.0',
            filename: 'hub-teams.zip',
            sourceSha: '0123456789abcdef',
            sha256: 'a'.repeat(64),
            size: 100,
            appName: 'Hub Ops',
            appId: '11111111-2222-3333-4444-555555555555',
            channelReady: true,
          },
          error: null,
          loading: false,
          isAdmin: true,
          downloadMsg: 'HTTP 502',
          downloadError: true,
        }),
      ),
      unconfigured: renderToStaticMarkup(
        createElement(TeamsTile, {
          pkg: { configured: false, reason: 'no_app_id' },
          error: null,
          loading: false,
          isAdmin: true,
        }),
      ),
      error: renderToStaticMarkup(
        createElement(TeamsTile, {
          pkg: null,
          error: 'HTTP 502',
          loading: false,
          isAdmin: true,
        }),
      ),
    }).toMatchSnapshot();
  });

  it('matches default-prop IntegrationCredentials (disabled and enabled)', () => {
    const server = tenantCredentialServer('outlook');
    if (!server) throw new Error('missing outlook credential server');
    expect({
      disabled: renderToStaticMarkup(
        createElement(IntegrationCredentials, {
          gate: { enabled: false, reason: 'Admins only.', signIn: '/auth/signin' },
        }),
      ),
      enabled: renderToStaticMarkup(
        createElement(IntegrationCredentials, {
          gate: { enabled: true },
          servers: [server],
        }),
      ),
    }).toMatchSnapshot();
  });

  it('matches default-prop MicrosoftPermissionsTileView (unconfigured and error)', () => {
    expect({
      unconfigured: renderToStaticMarkup(
        createElement(MicrosoftPermissionsTileView, {
          data: null,
          error: null,
          loading: false,
          isAdmin: true,
        }),
      ),
      error: renderToStaticMarkup(
        createElement(MicrosoftPermissionsTileView, {
          data: null,
          error: 'HTTP 502',
          loading: false,
          isAdmin: true,
        }),
      ),
    }).toMatchSnapshot();
  });

  it('matches default-prop TelemetryOptInCard (SSR loading, loaded, and error)', async () => {
    const ssrLoading = renderToStaticMarkup(
      createElement(TelemetryOptInCard, {
        apiUrl: '/api/hub/tenants/acme/telemetry-opt-in',
        canEdit: true,
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ slug: 'acme', telemetryOptIn: 'off', updatedAt: null, updatedBy: '' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    await act(async () => {
      root.render(
        createElement(TelemetryOptInCard, {
          apiUrl: '/api/hub/tenants/acme/telemetry-opt-in',
          canEdit: true,
        }),
      );
    });
    await flush();
    const loaded = container.innerHTML;

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'HTTP 502' }), {
            status: 502,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    await act(async () => {
      root.render(
        createElement(TelemetryOptInCard, {
          apiUrl: '/api/hub/tenants/acme/telemetry-opt-in-err',
          canEdit: true,
        }),
      );
    });
    await flush();
    const error = container.innerHTML;

    expect({ ssrLoading, loaded, error }).toMatchSnapshot();
  });

  it('matches default-prop PageForgeFolderBrowser (empty, error, and populated)', async () => {
    const origToLocaleString = Date.prototype.toLocaleString;
    Date.prototype.toLocaleString = () => '2026-10-08 12:00:00 UTC';
    try {
      // Empty state
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (String(url).startsWith('/api/pageforge/folders')) {
            return new Response(JSON.stringify({ folders: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ assets: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }),
      );
      await act(async () => {
        root.render(createElement(PageForgeFolderBrowser, { canWrite: true }));
      });
      await flush();
      const empty = container.innerHTML;

      // Error state
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ error: 'Failed to load folders' }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            }),
        ),
      );
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      await act(async () => {
        root.render(createElement(PageForgeFolderBrowser, { canWrite: true }));
      });
      await flush();
      const error = container.innerHTML;

      // Populated state
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (String(url).startsWith('/api/pageforge/folders')) {
            return new Response(
              JSON.stringify({ folders: [{ id: 'arch', name: 'Architecture', parentId: 'root' }] }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({
              assets: [
                {
                  id: 'diag-1',
                  kind: 'diagrams',
                  title: 'System Architecture Diagram',
                  folderId: 'arch',
                  currentRevId: 'rev-1',
                  updatedAt: '2026-10-08T12:00:00Z',
                  updatedBy: 'admin@example.test',
                  url: '/pageforge/diagrams/diag-1',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }),
      );
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      await act(async () => {
        root.render(createElement(PageForgeFolderBrowser, { canWrite: true }));
      });
      await flush();
      const populated = container.innerHTML;

      expect({ empty, error, populated }).toMatchSnapshot();
    } finally {
      Date.prototype.toLocaleString = origToLocaleString;
    }
  });
});
