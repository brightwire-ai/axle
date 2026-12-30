import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GithubGovernanceView } from '@/components/github/github-governance-view';
import * as hubAutoRefresh from '@/components/hub/auto-refresh';
import * as hubUi from '@/components/hub/hub-ui';
import * as hubTodayView from '@/components/hub/today-view';
import { IntegrationCredentials } from '@/components/integration-credentials';
import { IntegrationsPanel, TeamsTile } from '@/components/integrations-panel';
import { MicrosoftPermissionsTileView } from '@/components/microsoft-permissions-tile';
import * as sharedAutoRefresh from '@/components/shared/auto-refresh';
import * as sharedUi from '@/components/shared/pulse-ui';
import * as sharedTodayUi from '@/components/shared/today-ui';
import { TelemetryOptInCard } from '@/components/telemetry-opt-in-card';
import type { GithubGovernanceDashboard } from '@/lib/github-governance';
import * as hubControlApi from '@/lib/hub/control-api';
import * as hubCsv from '@/lib/hub/csv';
import * as hubNotices from '@/lib/hub/notices';
import * as sharedCsv from '@/lib/shared/csv';
import * as sharedFormat from '@/lib/shared/format';
import * as sharedNotices from '@/lib/shared/notices';

describe('Hub re-export identity and unchanged hub markup', () => {
  it('preserves referential identity for all promoted shared re-exports', () => {
    expect(hubUi.HubNotice).toBe(sharedUi.Notice);
    expect(hubUi.HubTable).toBe(sharedUi.StackTable);
    expect(hubUi.HubHeader).toBe(sharedUi.PageHeader);
    expect(hubUi.ExportLink).toBe(sharedUi.ExportLink);
    expect(hubAutoRefresh.AutoRefresh).toBe(sharedAutoRefresh.AutoRefresh);
    expect(hubAutoRefresh.startAutoRefresh).toBe(sharedAutoRefresh.startAutoRefresh);
    expect(hubAutoRefresh.REFRESH_MS).toBe(sharedAutoRefresh.REFRESH_MS);
    expect(hubTodayView.asOfUtc).toBe(sharedTodayUi.asOfUtc);
    expect(hubControlApi.ageHours).toBe(sharedFormat.ageHours);
    expect(hubControlApi.formatAge).toBe(sharedFormat.formatAge);
    expect(hubControlApi.formatUsd).toBe(sharedFormat.formatUsd);
    expect(hubNotices.plainNotice).toBe(sharedNotices.plainNotice);
    expect(hubCsv.csvCell).toBe(sharedCsv.csvCell);
  });

  it('keeps default hub mode off for spoke opt-in props across shared components', () => {
    const teamsHtml = renderToStaticMarkup(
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
    );
    expect(teamsHtml).toContain('<p role="alert" class="text-xs text-red-700">HTTP 502</p>');
    expect(teamsHtml).not.toContain('Details');

    const credsHtml = renderToStaticMarkup(
      createElement(IntegrationCredentials, { gate: { enabled: false, reason: 'Admins only.' } }),
    );
    expect(credsHtml).toContain('role="note"');
    expect(credsHtml).not.toContain('role="status"');

    const permsHtml = renderToStaticMarkup(
      createElement(MicrosoftPermissionsTileView, {
        data: null,
        error: null,
        loading: false,
        isAdmin: true,
      }),
    );
    expect(permsHtml).not.toContain('role="status"');

    const optInHtml = renderToStaticMarkup(
      createElement(TelemetryOptInCard, {
        apiUrl: '/api/hub/tenants/acme/telemetry-opt-in',
        canEdit: true,
      }),
    );
    expect(optInHtml).not.toContain('touch-target');

    const dash: GithubGovernanceDashboard = {
      enabled: true,
      trackedRepos: ['example-org/example-repo'],
      canMutatePolicy: true,
      repos: [],
      rollup: {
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
      },
      policy: null,
      presets: [],
    };
    const ghHtml = renderToStaticMarkup(createElement(GithubGovernanceView, { dashboard: dash }));
    expect(ghHtml).not.toContain('hub-stack');

    const intHtml = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: true,
        controlApiConfigured: false,
        teamsTargets: [{ slug: 'hub', label: 'Hub', kind: 'hub', packageUrl: '/api/hub/teams' }],
      }),
    );
    expect(intHtml).toContain('data-teams-slug="hub"');
  });
});
