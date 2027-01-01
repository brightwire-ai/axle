// @vitest-environment jsdom
/**
 * Spoke mobile layout check (#2299): renders spoke Pulse screens (Admin tabs, Dashboards, Website,
 * Specialists) with the compiled app/globals.css and the Material Symbols icon font CSS the app
 * loads, opens them in real Chromium at 375x812 and 768x1024,
 * and asserts zero horizontal overflow, stacked cards with visible data-label headings below md,
 * and >= 44x44 px touch targets on interactive controls below md.
 *
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core [SPOKE_MOBILE_OUT=/tmp/spoke-mobile] \
 *     npm run test:mobile -- e2e/spoke-mobile.e2e.tsx
 *
 * Without PLAYWRIGHT_CORE the suite is skipped.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
  usePathname: () => '/admin',
}));

import { AdminPanel } from '@/app/admin/admin-panel';
import { InventoryView } from '@/app/website/inventory';
import { PreviewFrameView } from '@/app/website/preview-frame';
import { TimelineView } from '@/app/website/timeline';
import { WebsiteReview } from '@/app/website/website-review';
import { WebsiteSetup } from '@/app/website/website-setup';
import { WikiView } from '@/app/wiki/wiki-view';
import { DashboardHeader } from '@/components/dashboards/dashboard-header';
import { DashboardManager } from '@/components/dashboards/manager';
import { DocumentsPanel } from '@/components/documents-panel';
import { GithubGovernanceView } from '@/components/github/github-governance-view';
import { IntegrationCredentials } from '@/components/integration-credentials';
import { TeamsTile } from '@/components/integrations-panel';
import { MercuryTileView } from '@/components/mercury-tile';
import { MicrosoftPermissionsTileView } from '@/components/microsoft-permissions-tile';
import { MeteredSpendSection, SubscriptionSection } from '@/components/model-usage-view';
import { PageForgeFolderBrowser } from '@/components/pageforge/folder-browser';
import { RemoteMcpTileView } from '@/components/remote-mcp-tile';
import { SpecialistDecision } from '@/components/specialists/decision-buttons';
import { SpokeTodayView } from '@/components/spoke/today-view';
import { TelemetryOptInCard } from '@/components/telemetry-opt-in-card';
import { STATUS_FIXTURE } from '@/lib/__tests__/fixtures/site-review';
import { BrandStyle } from '@/lib/brand';
import { DEFAULT_BRAND } from '@/lib/brand/types';
import { normalizeSiteReviewStatus } from '@/lib/control-api-types';
import { tenantCredentialServer } from '@/lib/integrations/credential-catalog';

const LONG_UNBROKEN = 'commerciallitigationdocumentidentifier'.repeat(2);

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

async function renderAdminTabs(): Promise<Record<string, string>> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    const j = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (u.startsWith('/api/admin/tenant'))
      return j({ tenant: { slug: 'acme', status: 'active', packVersion: '0.4.1' } });
    if (u.startsWith('/api/admin/requests'))
      return j({
        requests: [
          {
            id: 'req-1',
            slug: 'acme',
            kind: 'support',
            summary: `Need quota update for https://docs.acme.example/reports/${LONG_UNBROKEN}`,
            status: 'open',
            createdAt: '2026-10-08T10:00:00Z',
          },
          {
            id: 'req-2',
            slug: 'acme',
            kind: 'integration',
            summary: 'Enable SharePoint document sync',
            status: 'applied',
            createdAt: '2026-10-07T09:00:00Z',
          },
        ],
      });
    if (u.startsWith('/api/admin/audit'))
      return j({
        events: [
          {
            id: 'evt-1',
            at: '2026-10-08T12:00:00Z',
            event: 'request.created',
            actor: 'operations.admin.with.long.email@acme.example',
            subject: `request:${LONG_UNBROKEN}`,
          },
        ],
      });
    if (u.startsWith('/api/admin/documents'))
      return j({
        documents: {
          collections: {
            handbook: {
              documents: 42,
              embedded_chunks: 480,
              unembedded_documents: 0,
              stale_profile_documents: 0,
              last_updated: '2026-10-08T10:00:00Z',
            },
          },
          sources: {},
          eval: {
            questions: 25,
            last_runs: [
              {
                mode: 'hybrid',
                rerank: true,
                n: 25,
                recall_at_5: 0.92,
                recall_at_10: 0.96,
                mrr: 0.88,
                p95_ms: 115,
                ran_at: '2026-10-08T06:00:00Z',
              },
            ],
          },
        },
      });
    if (u.startsWith('/api/admin/telemetry-opt-in'))
      return j({ slug: 'acme', telemetryOptIn: 'off', updatedAt: null, updatedBy: '' });
    return j({});
  }) as unknown as typeof fetch;

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const out: Record<string, string> = {};
  try {
    await act(async () => {
      root.render(
        createElement(AdminPanel, {
          isAdmin: true,
          tenant: { slug: 'acme', displayName: 'Acme Corp', profile: 'standard' },
          modules: ['docs', 'planka', 'rag-api', 'twenty'],
          features: { dashboards: true, integrations: false },
          controlApiConfigured: true,
          accountUrl: 'https://auth.example.test/realms/client-acme/account/',
        }),
      );
    });
    await flush();
    out['admin-status'] = host.innerHTML;

    for (const [key, label] of [
      ['admin-documents', 'Documents'],
      ['admin-requests', 'Requests'],
      ['admin-audit', 'Audit'],
      ['admin-actions', 'Actions'],
    ] as const) {
      const tab = [...host.querySelectorAll('[role="tab"]')].find(
        (el) => el.textContent?.trim() === label,
      );
      if (!tab) throw new Error(`missing tab ${label}`);
      await act(async () => {
        tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        tab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await flush();
      out[key] = host.innerHTML;
    }
  } finally {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = prevFetch;
  }
  return out;
}

async function renderPublicDashboardsTab(): Promise<string> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    const j = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (u.startsWith('/api/dashboards/public/list')) {
      return j({
        items: [
          {
            token: `tok_${LONG_UNBROKEN}`,
            section: 'operations',
            id: 'ops-overview',
            title: 'Operations Overview Public Board',
            mintedAt: '2026-10-08T10:00:00Z',
          },
        ],
      });
    }
    return j({ items: [], sections: [] });
  }) as unknown as typeof fetch;

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(DashboardManager, {
          isAdmin: true,
          initialData: { items: [], sections: [] },
        }),
      );
    });
    await flush();
    const publicBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.startsWith('Public'),
    );
    if (!publicBtn) throw new Error('missing Public tab button');
    await act(async () => {
      publicBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    return host.innerHTML;
  } finally {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = prevFetch;
  }
}

async function renderWebsiteReview(): Promise<string> {
  const prevFetch = globalThis.fetch;
  const normalized = normalizeSiteReviewStatus({
    ...STATUS_FIXTURE,
    candidate: {
      ...STATUS_FIXTURE.candidate,
      changedRoutes: [
        { route: '/', path: 'site/pages/index.mdx', kind: 'page' },
        {
          route: `/services/${LONG_UNBROKEN}/`,
          path: `site/pages/${LONG_UNBROKEN}.mdx`,
          kind: 'page',
        },
        { path: `site/media/${LONG_UNBROKEN}.png`, kind: 'asset' },
      ],
    },
  });
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    const j = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (u.startsWith('/api/website/status')) {
      return j({
        status: normalized,
        viewer: { email: 'casey@example.test', isAdmin: true, canPublish: true },
      });
    }
    return j({});
  }) as unknown as typeof fetch;

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        createElement(WebsiteReview, {
          tenant: { slug: 'acme', displayName: 'Acme Corp' },
          pulseUrl: 'https://pulse.acme.example',
          pageGroups: [],
          controlApiConfigured: true,
        }),
      );
    });
    await flush();
    return host.innerHTML;
  } finally {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = prevFetch;
  }
}

async function renderPageForge(): Promise<string> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    const j = (b: unknown) =>
      new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    if (u.startsWith('/api/pageforge/folders')) {
      return j({
        folders: [{ id: 'arch', name: 'Architecture & Diagrams', parentId: 'root' }],
      });
    }
    if (u.startsWith('/api/pageforge/assets')) {
      return j({
        assets: [
          {
            id: 'diag-1',
            kind: 'diagrams',
            title: `System Architecture ${LONG_UNBROKEN}`,
            folderId: 'arch',
            currentRevId: 'rev-1',
            updatedAt: '2026-10-08T12:00:00Z',
            updatedBy: 'editor@acme.example',
            url: '/pageforge/diagrams/diag-1',
          },
          {
            id: 'mmd-1',
            kind: 'mermaid',
            title: 'Request Flow Overview',
            folderId: 'root',
            currentRevId: 'rev-2',
            updatedAt: '2026-10-08T11:00:00Z',
            updatedBy: 'editor@acme.example',
            url: '/pageforge/mermaid/mmd-1',
          },
        ],
      });
    }
    return j({});
  }) as unknown as typeof fetch;

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(PageForgeFolderBrowser, { canWrite: true, spoke: true }));
    });
    await flush();
    return host.innerHTML;
  } finally {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = prevFetch;
  }
}

async function renderSpokeCredentialsAndTelemetry(): Promise<string> {
  const server = tenantCredentialServer('outlook');
  if (!server) throw new Error('missing outlook credential server');
  const prevFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    if (u.endsWith('-err')) {
      return new Response(JSON.stringify({ error: 'Unexpected response (HTTP 502)' }), {
        status: 502,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(
      JSON.stringify({ slug: 'acme', telemetryOptIn: 'off', updatedAt: null, updatedBy: '' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <div className="space-y-4">
          <IntegrationCredentials gate={{ enabled: true }} servers={[server]} spoke />
          <IntegrationCredentials
            gate={{ enabled: false, reason: 'Admins only.', signIn: '/auth/signin' }}
            spoke
          />
          <TelemetryOptInCard apiUrl="/api/admin/telemetry-opt-in" canEdit spoke />
          <TelemetryOptInCard apiUrl="/api/admin/telemetry-opt-in-err" canEdit spoke />
        </div>,
      );
    });
    await flush();
    return host.innerHTML;
  } finally {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = prevFetch;
  }
}

async function views(): Promise<Record<string, string>> {
  const adminTabs = await renderAdminTabs();
  const dashboardsPublic = await renderPublicDashboardsTab();
  const websiteReview = await renderWebsiteReview();
  const pageforge = await renderPageForge();
  const spokeCredentialsAndTelemetry = await renderSpokeCredentialsAndTelemetry();
  const status = normalizeSiteReviewStatus(STATUS_FIXTURE);
  const wikiPages = [
    { path: 'index.md', title: 'Overview', folder: '', href: '/wiki' },
    {
      path: 'operations/runbook.md',
      title: 'Operations Runbook',
      folder: 'operations',
      href: '/wiki/operations/runbook',
    },
  ];
  return {
    ...adminTabs,
    'admin-integrations': renderToStaticMarkup(
      <div className="space-y-4">
        <MercuryTileView status="healthy" isAdmin canConnect />
        <TeamsTile
          pkg={{
            configured: true,
            appName: 'Acme Assistant',
            appId: '11111111-1111-1111-1111-111111111111',
            version: '1.2.0',
            sourceSha: 'abcdef1234567890',
            sha256: '0'.repeat(64),
            size: 12345,
            filename: 'acme-teams.zip',
            channelReady: true,
          }}
          error={null}
          loading={false}
          isAdmin
          spoke
        />
        <MicrosoftPermissionsTileView
          data={{
            configured: true,
            reason: null,
            scope: 'spoke',
            sourcePath: 'spokes/acme/graph-permissions.yaml',
            sourceSha: 'abcdef1234567890',
            liveStatus: 'checked',
            liveNotice: null,
            checkedAt: '2026-10-08T12:00:00Z',
            tenantId: '11111111-1111-1111-1111-111111111111',
            adminConsentEnabled: false,
            requiredOperatorRole: 'Privileged Role Administrator',
            terraformOwnershipNotice: null,
            totals: { apps: 1, declared: 1, granted: 1, missing: 0, extra: 0, followUps: 0 },
            apps: [
              {
                key: 'acme-bot',
                tenant: 'acme',
                displayName: 'Acme Bot',
                appId: '22222222-2222-2222-2222-222222222222',
                servicePrincipalObjectId: '33333333-3333-3333-3333-333333333333',
                status: 'ok',
                counts: { declared: 1, granted: 1, missing: 0, extra: 0, followUps: 0 },
                applicationRoles: [
                  {
                    name: 'ChannelMessage.Read.All',
                    id: '7b2449af-6ccd-4f4d-9f78-e550c193f0d1',
                    type: 'application',
                    purpose: 'Read team channel messages.',
                    scope: 'tenant',
                    operatorRole: 'Privileged Role Administrator',
                    status: 'granted',
                  },
                ],
                delegatedScopes: [],
                extra: [],
                followUps: [],
                cloudShellScript: '#!/usr/bin/env bash\necho ok\n',
              },
            ],
            cloudShellScript: '#!/usr/bin/env bash\necho ok\n',
          }}
          error={null}
          loading={false}
          isAdmin
          onRefresh={() => {}}
          spoke
        />
        <RemoteMcpTileView
          enabled
          loading={false}
          isAdmin
          adding
          draftName="linear-ro"
          draftUrl={`https://mcp.acme.example/${LONG_UNBROKEN}`}
          draftAuthType="bearer"
          discoverResult={{
            url: `https://mcp.acme.example/${LONG_UNBROKEN}`,
            host: 'mcp.acme.example',
            hostAllowed: false,
            requiresAuth: false,
            authHint: { type: 'bearer', axleObserverConsentUrl: null, oauthResource: null },
            tools: [
              { name: 'list_issues', description: 'List issues in workspace', readOnly: true },
              { name: 'delete_issue', description: 'Delete an issue', readOnly: false },
            ],
            readOnlyCount: 1,
            writeCount: 1,
          }}
          selectedTools={['list_issues']}
          editingConnectorId="rmcp_1"
          editingTools={['list_issues']}
          connectors={[
            {
              id: 'rmcp_1',
              slug: 'acme',
              name: 'linear-ro',
              url: `https://mcp.acme.example/servers/${LONG_UNBROKEN}`,
              host: 'mcp.acme.example',
              authType: 'bearer',
              hasSecret: true,
              mode: 'read-only',
              allowedTools: ['list_issues'],
              allowedPersonas: ['main'],
              discoveredTools: [
                { name: 'list_issues', description: 'List issues', readOnly: true },
                { name: 'delete_issue', description: 'Delete an issue', readOnly: false },
              ],
              status: 'needs_reauth',
              lastError: 'Unexpected response (HTTP 502)',
            },
          ]}
        />
      </div>,
    ),
    dashboards: renderToStaticMarkup(
      <div className="space-y-6">
        <DashboardManager
          isAdmin
          initialData={{
            items: [
              {
                id: 'ops-overview',
                section: 'operations',
                title: 'Operations Overview',
                visibility: 'shared',
                schema: 'pulse.dashboard.v2',
                updatedAt: '2026-10-08T10:00:00Z',
              },
            ],
            sections: ['operations'],
          }}
        />
        <DashboardHeader
          section="operations"
          id="ops-overview"
          title="Operations Overview"
          visibility="shared"
          viewerOnly
        />
      </div>,
    ),
    'dashboards-public': dashboardsPublic,
    'dashboards-error': renderToStaticMarkup(
      <DashboardManager isAdmin={false} initialError="Could not load dashboards (HTTP 502)." />,
    ),
    'website-review': websiteReview,
    'website-inventory': renderToStaticMarkup(
      <div className="space-y-4">
        <InventoryView
          inventory={{
            collections: ['pages'],
            rows: [
              {
                path: `site/pages/${LONG_UNBROKEN}.mdx`,
                route: `/services/${LONG_UNBROKEN}/`,
                title: 'Commercial Litigation Practice',
                collection: 'pages',
                type: 'page',
                states: ['dev', 'live'],
                titleSource: 'frontmatter',
                building: false,
                author: 'editor@acme.example',
                pr: null,
                prs: [],
                groups: [],
                pubDate: null,
              },
            ],
          }}
          status={status}
          pageGroups={[]}
        />
        <PreviewFrameView
          devUrl="https://dev.acme.example"
          pulseUrl="https://pulse.acme.example"
          path="/"
          mode="mobile"
          state="needs-sign-in"
          manifest={null}
          copied={false}
          routes={[{ route: '/', path: 'site/pages/index.mdx', kind: 'page' }]}
          onPathChange={() => {}}
          onMode={() => {}}
          onRetry={() => {}}
          onCopy={() => {}}
          onFrameLoad={() => {}}
        />
        <TimelineView entries={[]} selected={[]} onSelect={() => {}} compare={null} />
        <WebsiteSetup tenantName="Acme" canRequest setup={null} trackRequestId={null} />
      </div>,
    ),
    'documents-and-specialists': renderToStaticMarkup(
      <div className="space-y-6">
        <DocumentsPanel documents={null} />
        <SpecialistDecision action="/api/specialists/ops/decision" id="ops" touchTarget />
      </div>,
    ),
    'spoke-today': renderToStaticMarkup(
      <SpokeTodayView
        model={{
          now: Date.parse('2026-10-08T12:34:00Z'),
          tenantName: 'Acme Corp',
          features: { dashboards: true, website: true },
          waiting: {
            requests: {
              ok: true,
              data: {
                open: 1,
                needsAdmin: 1,
                oldestHours: 36,
                top: [
                  {
                    id: 'req-long-0001',
                    kind: 'support',
                    status: 'needs-human',
                    ageHours: 36,
                  },
                ],
              },
            },
            specialists: {
              ok: true,
              data: {
                pendingProposals: 1,
              },
            },
          },
          workspace: {
            ok: true,
            data: { status: 'active', profile: 'standard', packVersion: '0.4.1', moduleCount: 4 },
          },
          modelUsage: {
            spend: {
              ok: true,
              data: { spend24h: 12.5, requests: 42, truncated: false },
            },
            subscriptions: {
              ok: true,
              data: {
                stale: false,
                warnings: [],
                providers: [{ key: 'openai|0', label: 'ChatGPT (OpenAI)', state: 'ok' }],
              },
            },
          },
          dashboards: {
            ok: true,
            data: {
              shared: 2,
              privateCount: 1,
              recent: [
                {
                  id: `overview-${LONG_UNBROKEN}`,
                  section: 'operations',
                  title: 'Operations Overview',
                  visibility: 'shared',
                },
              ],
            },
          },
          website: {
            ok: false,
            notice: 'Website: Not available right now.',
            detail: 'Unexpected response (HTTP 502)',
          },
        }}
        cards={[
          {
            title: 'Dashboards',
            description: 'Data dashboards authored by your team and agents.',
            icon: 'monitoring',
            href: '/dashboards',
            action: 'Open Dashboards',
          },
          {
            title: 'Admin',
            description: 'Tenant status, audit stream and change requests.',
            icon: 'admin_panel_settings',
            href: '/admin',
            action: 'Open Admin',
          },
        ]}
      />,
    ),
    'model-usage': renderToStaticMarkup(
      <div className="space-y-6">
        <MeteredSpendSection
          spend={{
            since: '2026-10-08T00:00:00Z',
            until: '2026-10-08T12:00:00Z',
            windowSpendUsd: 12.5,
            byAgent: [{ name: 'main', spendUsd: 12.5, requests: 10 }],
            byModel: [{ name: 'default', spendUsd: 12.5, requests: 10 }],
            truncated: false,
          }}
          notice={null}
        />
        <SubscriptionSection
          accounts={[
            {
              key: 'openai',
              provider: 'openai',
              label: 'ChatGPT (OpenAI)',
              plan: 'plus',
              email: null,
              windows: [{ label: '5h', usedPercent: 45, resetAt: null }],
              fallbacks: 1,
              exhausted: false,
              warn: false,
              tokensByAgent: [{ agentId: 'main', prompt: 100, completion: 50, total: 150 }],
            },
          ]}
          warnings={[]}
          stale={false}
          notice={null}
        />
      </div>,
    ),
    'github-governance': renderToStaticMarkup(
      <div className="space-y-6">
        <GithubGovernanceView
          spoke
          dashboard={{
            enabled: true,
            trackedRepos: [`example-org/${LONG_UNBROKEN}`],
            canMutatePolicy: false,
            unavailable: { velocity: 'timeout' },
            repos: [
              {
                repo: `example-org/${LONG_UNBROKEN}`,
                openIssues: {
                  total: 5,
                  byLabel: { 'needs-triage': 2, accepted: 2, 'agent:running': 1 },
                },
                openPulls: { total: 3, byLabel: { 'tier:green': 2, 'tier:yellow': 1 } },
                ciHealth: {
                  defaultBranch: 'passing',
                  failingCheckPrs: 0,
                  stalledAgentClaims: 1,
                  blockedOnOwnerReview: 0,
                },
                velocity: {
                  prsMerged24h: 1,
                  prsMerged7d: 7,
                  prsMergedPerDay: 1,
                  medianTimeToMergeHours: 4,
                  issuesOpened7d: 3,
                  issuesClosed7d: 2,
                  mergeQueueThroughput7d: 7,
                },
                recentMerges: [],
              },
            ],
            rollup: {
              repoCount: 1,
              openIssues: {
                total: 5,
                byLabel: { 'needs-triage': 2, accepted: 2, 'agent:running': 1 },
              },
              openPulls: { total: 3, byLabel: { 'tier:green': 2, 'tier:yellow': 1 } },
              ciHealth: { failingCheckPrs: 0, stalledAgentClaims: 1, blockedOnOwnerReview: 0 },
              velocity: {
                prsMerged24h: 1,
                prsMerged7d: 7,
                prsMergedPerDay: 1,
                medianTimeToMergeHours: 4,
                issuesOpened7d: 3,
                issuesClosed7d: 2,
                mergeQueueThroughput7d: 7,
              },
              recentMerges: [
                {
                  repo: 'example-org/example-repo',
                  number: 123,
                  title: `Update documentation for ${LONG_UNBROKEN}`,
                  url: 'https://github.com/example-org/example-repo/pull/123',
                  author: 'bot',
                  sourceLabel: 'src:example',
                  mergedAt: '2026-10-08T12:00:00Z',
                },
              ],
            },
            policy: null,
            presets: [],
          }}
        />
        <GithubGovernanceView spoke dashboard={null} errorNotice="Unexpected response (HTTP 502)" />
      </div>,
    ),
    wiki: renderToStaticMarkup(
      <div className="space-y-8">
        <WikiView
          state={{
            status: 'ok',
            pages: wikiPages,
            page: {
              ...wikiPages[1],
              html: `<h1>Operations Runbook</h1><p>Reference id: ${LONG_UNBROKEN}</p><table><thead><tr><th>Step</th><th>Owner</th></tr></thead><tbody><tr><td>Verify deployment health</td><td>platform-team</td></tr></tbody></table>`,
              updated: '2026-10-08T10:00:00Z',
            },
          }}
        />
        <WikiView state={{ status: 'not-found', pages: wikiPages, path: 'missing.md' }} />
        <WikiView state={{ status: 'error', message: 'Unexpected response (HTTP 502)' }} />
      </div>,
    ),
    pageforge,
    'spoke-credentials-and-telemetry': spokeCredentialsAndTelemetry,
  };
}

const OUT = process.env.SPOKE_MOBILE_OUT || join(tmpdir(), 'spoke-mobile');
const PW = process.env.PLAYWRIGHT_CORE;
const SIZES = [
  { w: 375, h: 812 },
  { w: 768, h: 1024 },
];

/** Same package CSS `app/layout.tsx` imports; rewrite font urls so file:// pages can load them. */
function materialSymbolsCss() {
  const cssPath = createRequire(import.meta.url).resolve('material-symbols/outlined.css');
  const dir = dirname(cssPath);
  return readFileSync(cssPath, 'utf8').replace(
    /url\((['"]?)(\.\/[^'")]+)\1\)/g,
    (_m, quote: string, rel: string) => `url(${quote}file://${join(dir, rel)}${quote})`,
  );
}

function documentHtml(css: string, body: string) {
  return `<!doctype html><html lang="en" class="h-full antialiased"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${renderToStaticMarkup(<BrandStyle brand={DEFAULT_BRAND} />)}<style>${css}</style></head>
<body class="h-full bg-brand-surface text-brand-ink"><div class="flex h-full min-h-0 flex-col overflow-x-hidden">
<main class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-8 pb-8 lg:px-8">${body}</main></div></body></html>`;
}

interface Report {
  overflow: number;
  clipped: string[];
  stacked: boolean | null;
  unlabeled: string[];
  small: string[];
}

function inspect(): Report {
  const vw = window.innerWidth;
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const scrollParent = (el: Element) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if ((o === 'auto' || o === 'scroll') && p.tagName !== 'MAIN') return p;
    }
    return null;
  };
  const desc = (el: Element) =>
    `${el.tagName.toLowerCase()}${el.getAttribute('data-label') ? `[${el.getAttribute('data-label')}]` : ''} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
  const clipped: string[] = [];
  for (const el of Array.from(document.querySelectorAll('main *'))) {
    if (!visible(el) || scrollParent(el) || el.closest('thead')) continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 0.5 || r.left < -0.5)
      clipped.push(`${desc(el)} ${Math.round(r.left)}..${Math.round(r.right)}`);
  }
  const rows = Array.from(document.querySelectorAll('table.hub-stack > tbody > tr'));
  const stacked = rows.length ? rows.every((tr) => getComputedStyle(tr).display === 'block') : null;
  const unlabeled = Array.from(
    document.querySelectorAll('table.hub-stack > tbody > tr > :is(td, th)'),
  )
    .filter((c) => {
      // biome-ignore lint/style/noNonNullAssertion: tr parent exists for table cell
      if (getComputedStyle(c.closest('tr')!).display !== 'block' || c.hasAttribute('colspan'))
        return false;
      if (!c.hasAttribute('data-label')) return true;
      const before = getComputedStyle(c, '::before');
      return (
        before.display === 'none' ||
        before.content !== `"${c.getAttribute('data-label')}"` ||
        !visible(c)
      );
    })
    .map(desc);
  const small = Array.from(
    document.querySelectorAll(
      'main :is(a[href], button, summary, select, label:has(input[type="radio"], input[type="checkbox"]))',
    ),
  )
    .filter(visible)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return r.height < 44 || r.width < 44
        ? `${desc(el)} ${Math.round(r.width)}x${Math.round(r.height)}`
        : null;
    })
    .filter((x): x is string => x !== null);
  return {
    overflow: document.documentElement.scrollWidth - vw,
    clipped,
    stacked,
    unlabeled,
    small,
  };
}

type Browser = {
  newContext(o: object): Promise<{
    newPage(): Promise<{
      goto(u: string, o?: object): Promise<unknown>;
      evaluate<T>(f: () => T): Promise<T>;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
};

describe.skipIf(!PW)('spoke mobile layout (#2299)', () => {
  let browser: Browser;
  const files: Record<string, string> = {};

  beforeAll(async () => {
    mkdirSync(OUT, { recursive: true });
    const from = join(process.cwd(), 'app/globals.css');
    const websiteCss = readFileSync(join(process.cwd(), 'app/website/website.css'), 'utf8');
    const wikiCss = readFileSync(join(process.cwd(), 'app/wiki/wiki.css'), 'utf8');
    const iconCss = materialSymbolsCss();
    const css = `${
      (
        await postcss([tailwind({ base: process.cwd() })]).process(readFileSync(from, 'utf8'), {
          from,
        })
      ).css
    }\n${iconCss}\n${websiteCss}\n${wikiCss}`;
    for (const [name, html] of Object.entries(await views())) {
      files[name] = join(OUT, `${name}.html`);
      writeFileSync(files[name], documentHtml(css, html));
    }
    // biome-ignore lint/style/noNonNullAssertion: guarded by describe.skipIf(!PW)
    const { chromium } = createRequire(import.meta.url)(PW!) as {
      chromium: { launch(o?: object): Promise<Browser> };
    };
    browser = await chromium.launch();
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
  });

  const cases = [
    'admin-status',
    'admin-documents',
    'admin-requests',
    'admin-audit',
    'admin-actions',
    'admin-integrations',
    'dashboards',
    'dashboards-public',
    'dashboards-error',
    'website-review',
    'website-inventory',
    'documents-and-specialists',
    'spoke-today',
    'model-usage',
    'github-governance',
    'wiki',
    'pageforge',
    'spoke-credentials-and-telemetry',
  ].flatMap((v) => SIZES.map((s) => [v, s] as const));

  it.each(cases)(
    '%s at %o',
    async (view, { w, h }) => {
      const ctx = await browser.newContext({
        viewport: { width: w, height: h },
        colorScheme: 'light',
      });
      const p = await ctx.newPage();
      await p.goto(`file://${files[view]}`, { waitUntil: 'load' });
      const r = await p.evaluate(inspect);
      await ctx.close();
      expect.soft(r.overflow, 'horizontal page overflow').toBeLessThanOrEqual(0);
      expect.soft(r.clipped, 'content past the viewport edge').toEqual([]);
      if (r.stacked !== null)
        expect.soft(r.stacked, 'stacked cards below md, table at md+').toBe(w < 768);
      expect.soft(r.unlabeled, 'stacked cells without a visible label').toEqual([]);
      if (w < 768) expect.soft(r.small, 'touch targets under 44x44 px').toEqual([]);
    },
    60_000,
  );
});
