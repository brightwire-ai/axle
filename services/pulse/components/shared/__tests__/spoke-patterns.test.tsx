// @vitest-environment jsdom
/**
 * Issue #2299 Phase 1 repro tests:
 * - Shared UI primitives (Notice, StackTable, ExportLink) promoted from Hub Pulse with Hub re-exports intact.
 * - Spoke /admin: stacking cards at 375 px, CSV export links on Audit & Requests, touch-target utility on all tabs,
 *   shared plain notices on empty / error / forbidden states.
 * - Spoke /dashboards, /website, /specialists: touch-target utility, stacking cards, shared plain notices.
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import * as hubUi from '@/components/hub/hub-ui';
import { CredentialForm } from '@/components/integration-credentials';
import { TeamsTile } from '@/components/integrations-panel';
import { MeteredSpendSection, SubscriptionSection } from '@/components/model-usage-view';
import { PageForgeFolderBrowser } from '@/components/pageforge/folder-browser';
import { RemoteMcpTileView } from '@/components/remote-mcp-tile';
import { ExportLink, Notice, StackTable } from '@/components/shared/pulse-ui';
import { SpecialistActorAudit } from '@/components/specialists/actor-audit';
import { SpecialistDecision } from '@/components/specialists/decision-buttons';
import { TelemetryOptInCard } from '@/components/telemetry-opt-in-card';
import { STATUS_FIXTURE } from '@/lib/__tests__/fixtures/site-review';
import { normalizeSiteReviewStatus } from '@/lib/control-api-types';
import { tenantCredentialServer } from '@/lib/integrations/credential-catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboards',
}));

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('shared UI primitives and hub re-exports (#2299)', () => {
  it('re-exports Notice, StackTable, and ExportLink from components/hub/hub-ui.tsx unchanged', () => {
    expect(hubUi.HubNotice).toBe(Notice);
    expect(hubUi.HubTable).toBe(StackTable);
    expect(hubUi.ExportLink).toBe(ExportLink);
  });

  it('renders Notice with Details disclosure for technical messages and role="alert" for errors', () => {
    const html = renderToStaticMarkup(
      createElement(Notice, {
        role: 'alert',
        tone: 'error',
        notice: 'Unexpected response (HTTP 502)',
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Pulse received an unexpected response');
    expect(html).toContain('<summary class="touch-target cursor-pointer">Details</summary>');
    expect(html).toContain('Unexpected response (HTTP 502)');
  });
});

describe('Spoke /admin: stacking tables, CSV export, touch targets, plain notices (#2299)', () => {
  const BASE_PROPS = {
    isAdmin: true,
    tenant: { slug: 'acme', displayName: 'Acme Corp', profile: 'standard' },
    modules: ['planka', 'rag-api'],
    features: { dashboards: true, integrations: false },
    controlApiConfigured: true,
    accountUrl: 'https://auth.example.test/realms/client-acme/account/',
  };

  function stubAdminFetch(overrides: Record<string, () => Response> = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        for (const [k, fn] of Object.entries(overrides)) {
          if (u.startsWith(k)) return fn();
        }
        if (u.startsWith('/api/admin/tenant')) {
          return new Response(JSON.stringify({ tenant: { slug: 'acme', status: 'active' } }), {
            status: 200,
          });
        }
        if (u.startsWith('/api/admin/requests')) {
          return new Response(
            JSON.stringify({
              requests: [
                {
                  id: 'req-1',
                  slug: 'acme',
                  kind: 'support',
                  summary: 'Check quota',
                  status: 'open',
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.startsWith('/api/admin/audit')) {
          return new Response(
            JSON.stringify({
              events: [
                {
                  id: 'evt-1',
                  at: '2026-10-08T12:00:00Z',
                  event: 'request.created',
                  actor: 'admin@example.test',
                  subject: 'req-1',
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.startsWith('/api/admin/documents')) {
          return new Response(JSON.stringify({ documents: null }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
  }

  async function clickTab(label: string) {
    const tab = [...container.querySelectorAll('[role="tab"]')].find(
      (el) => el.textContent?.trim() === label,
    );
    expect(tab, `tab ${label}`).toBeTruthy();
    await act(async () => {
      tab?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      tab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
  }

  it('applies touch-target to header links, wrapping tablist, and tab triggers', async () => {
    stubAdminFetch();
    await act(async () => {
      root.render(createElement(AdminPanel, BASE_PROPS));
    });
    await flush();

    const accountLink = container.querySelector('a[href*="account"]');
    expect(accountLink?.className).toContain('touch-target');

    const tabList = container.querySelector('[role="tablist"]');
    expect(tabList?.className).toContain('flex-wrap');
    expect(tabList?.className).toContain('max-w-full');

    const tabs = [...container.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBeGreaterThanOrEqual(5);
    for (const tab of tabs) {
      expect(tab.className).toContain('touch-target');
    }
  });

  it('stacks Requests table into labelled mobile cards and wires Export CSV link', async () => {
    stubAdminFetch();
    await act(async () => {
      root.render(createElement(AdminPanel, BASE_PROPS));
    });
    await flush();
    await clickTab('Requests');

    const wrap = container.querySelector('.hub-stack-wrap');
    const table = container.querySelector('table.hub-stack');
    expect(wrap).toBeTruthy();
    expect(table).toBeTruthy();
    const row = table?.querySelector('tbody tr');
    expect(
      [...(row?.querySelectorAll('th, td') ?? [])].map((c) => c.getAttribute('data-label')),
    ).toEqual(['Kind', 'Summary', 'Status']);

    const exportLink = container.querySelector('a[href="/api/admin/export/requests"]');
    expect(exportLink).toBeTruthy();
    expect(exportLink?.hasAttribute('download')).toBe(true);
    expect(exportLink?.className).toContain('touch-target');

    const submitBtn = [...container.querySelectorAll('button[type="submit"]')].find((b) =>
      b.textContent?.includes('Submit'),
    );
    expect(submitBtn?.className).toContain('touch-target');
  });

  it('stacks Audit stream into labelled mobile cards and wires Export CSV link for admins', async () => {
    stubAdminFetch();
    await act(async () => {
      root.render(createElement(AdminPanel, BASE_PROPS));
    });
    await flush();
    await clickTab('Audit');

    const table = container.querySelector('table.hub-stack');
    expect(table).toBeTruthy();
    const row = table?.querySelector('tbody tr');
    expect(
      [...(row?.querySelectorAll('th, td') ?? [])].map((c) => c.getAttribute('data-label')),
    ).toEqual(['Time', 'Event', 'Actor', 'Subject']);

    const exportLink = container.querySelector('a[href="/api/admin/export/audit"]');
    expect(exportLink).toBeTruthy();
    expect(exportLink?.hasAttribute('download')).toBe(true);
    expect(exportLink?.className).toContain('touch-target');
  });

  it('uses shared plain Notice on unconfigured Control API, 403 forbidden, and technical 502 errors', async () => {
    stubAdminFetch({
      '/api/admin/tenant': () => new Response('<html>Bad Gateway</html>', { status: 502 }),
      '/api/admin/audit': () =>
        new Response(JSON.stringify({ error: 'Forbidden: pulse-admin role required' }), {
          status: 403,
        }),
    });
    await act(async () => {
      root.render(createElement(AdminPanel, { ...BASE_PROPS, isAdmin: false }));
    });
    await flush();

    // Status tab Tenant 502 -> plain wording + Details disclosure hiding raw HTTP 502
    const tenantAlert = container.querySelector('[role="alert"]');
    expect(tenantAlert?.textContent).toContain('Pulse received an unexpected response');
    expect(tenantAlert?.querySelector('summary')?.textContent).toBe('Details');
    expect(tenantAlert?.textContent).toContain('HTTP 502');

    // Audit tab 403 -> shared plain Notice (role="alert"), no Export CSV link
    await clickTab('Audit');
    const auditAlert = container.querySelector('[role="alert"]');
    expect(auditAlert?.textContent).toContain('Forbidden: pulse-admin role required');
    expect(container.querySelector('a[href="/api/admin/export/audit"]')).toBeNull();

    // Unconfigured Control API -> plain Notice hides CONTROL_API_TOKEN inside Details disclosure
    await act(async () => {
      root.render(createElement(AdminPanel, { ...BASE_PROPS, controlApiConfigured: false }));
    });
    await flush();
    const statusNotice = container.querySelector('[role="status"]');
    expect(statusNotice?.querySelector('p')?.textContent).not.toContain('CONTROL_API_TOKEN');
    expect(statusNotice?.querySelector('summary')?.textContent).toBe('Details');
  });

  it('stacks DocumentsPanel Collections and Retrieval eval tables into mobile cards', () => {
    const html = renderToStaticMarkup(
      createElement(DocumentsPanel, {
        documents: {
          collections: {
            handbook: {
              documents: 12,
              embedded_chunks: 140,
              unembedded_documents: 0,
              stale_profile_documents: 0,
              last_updated: '2026-10-08T10:00:00Z',
            },
          },
          sources: {},
          eval: {
            questions: 20,
            last_runs: [
              {
                mode: 'hybrid',
                rerank: true,
                n: 20,
                recall_at_5: 0.9,
                recall_at_10: 0.95,
                mrr: 0.85,
                p95_ms: 120,
                ran_at: '2026-10-08T06:00:00Z',
              },
            ],
          },
        },
      }),
    );
    expect(html.match(/class="w-full text-left text-sm hub-stack"/g)).toHaveLength(2);
    expect(html).toContain('data-label="Collection"');
    expect(html).toContain('data-label="Recall@5"');
    // Empty sources uses shared plain Notice
    expect(html).toContain('role="status"');
  });
});

describe('Spoke /dashboards: touch targets and shared plain notices (#2299)', () => {
  it('applies touch-target to filter tabs and header controls, and uses shared Notice for empty & error states', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Bad Gateway</html>', { status: 502 })),
    );
    await act(async () => {
      root.render(createElement(DashboardManager, { isAdmin: true }));
    });
    await flush();

    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.length).toBeGreaterThanOrEqual(3);
    for (const b of buttons) {
      expect(b.className).toContain('touch-target');
    }
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Could not load dashboards right now');
    expect(alert?.querySelector('summary')?.textContent).toBe('Details');

    const emptyHtml = renderToStaticMarkup(
      createElement(DashboardManager, {
        isAdmin: false,
        initialData: { items: [], sections: [] },
      }),
    );
    expect(emptyHtml).toContain('data-testid="dashboards-empty-state"');
    expect(emptyHtml).toContain('role="status"');

    const headerHtml = renderToStaticMarkup(
      createElement(DashboardHeader, {
        section: 'ops',
        id: 'health',
        title: 'Health',
        visibility: 'shared',
      }),
    );
    expect(headerHtml).toContain('touch-target');
  });
});

describe('Spoke /website: touch targets, stacking inventory table, and shared notices (#2299)', () => {
  it('applies touch-target across WebsiteReview, PreviewFrameView, InventoryView, TimelineView, and WebsiteSetup', async () => {
    const status = normalizeSiteReviewStatus(STATUS_FIXTURE);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Error</html>', { status: 502 })),
    );
    await act(async () => {
      root.render(
        createElement(WebsiteReview, {
          tenant: { slug: 'acme', displayName: 'Acme Corp' },
          pulseUrl: 'https://pulse.example.test',
          pageGroups: [],
          controlApiConfigured: true,
        }),
      );
    });
    await flush();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Pulse received an unexpected response');
    expect(alert?.querySelector('summary')?.textContent).toBe('Details');

    const invHtml = renderToStaticMarkup(
      createElement(InventoryView, {
        inventory: {
          collections: ['pages'],
          rows: [
            {
              path: 'site/pages/about.mdx',
              route: '/about/',
              title: 'About',
              collection: 'pages',
              type: 'page',
              states: ['live'],
              titleSource: 'frontmatter',
              building: false,
              author: 'editor',
              pr: null,
              prs: [],
              groups: [],
              pubDate: null,
            },
          ],
        },
        status,
        pageGroups: [],
      }),
    );
    expect(invHtml).toContain('table class="w-full text-left text-sm hub-stack"');
    expect(invHtml).toContain('data-label="Route"');
    expect(invHtml).toContain('touch-target');

    const previewHtml = renderToStaticMarkup(
      createElement(PreviewFrameView, {
        devUrl: 'https://dev.example.test',
        pulseUrl: 'https://pulse.example.test',
        path: '/',
        mode: 'desktop',
        state: 'signed-in',
        manifest: null,
        copied: false,
        routes: [{ route: '/', path: 'site/pages/index.mdx', kind: 'page' }],
        onPathChange: () => {},
        onMode: () => {},
        onRetry: () => {},
        onCopy: () => {},
        onFrameLoad: () => {},
      }),
    );
    expect(previewHtml).toContain('touch-target');

    const timelineEmpty = renderToStaticMarkup(
      createElement(TimelineView, {
        entries: [],
        selected: [],
        onSelect: () => {},
        compare: null,
      }),
    );
    expect(timelineEmpty).toContain('role="status"');
    expect(timelineEmpty).toContain('No history entries match.');

    const setupHtml = renderToStaticMarkup(
      createElement(WebsiteSetup, {
        tenantName: 'Acme',
        canRequest: true,
        setup: null,
        trackRequestId: null,
      }),
    );
    expect(setupHtml).toContain('touch-target');
  });
});

describe('Spoke /specialists: stacking tables, touch targets, and shared notices (#2299)', () => {
  it('stacks SpecialistActorAudit into mobile cards and uses shared plain notices', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ingestConfigured: true,
              events: [
                {
                  id: 'evt-1',
                  ts: '2026-10-08T12:00:00Z',
                  tenant: 'acme',
                  persona: 'ops',
                  specialist: 'ops',
                  actor: 'actor-1',
                  actorState: 'passed',
                  via: 'delegated',
                  turn: 't-1',
                  sourceMessage: 'm-1',
                  decision: 'allow',
                  status: 200,
                  sourceReadAttempts: 1,
                },
              ],
            }),
          ),
      ),
    );
    await act(async () => {
      root.render(createElement(SpecialistActorAudit));
    });
    await flush();
    expect(container.querySelector('table.hub-stack')).toBeTruthy();
    expect(container.querySelector('th[data-label="Time"], td[data-label="Time"]')).toBeTruthy();

    const decisionHtml = renderToStaticMarkup(
      createElement(SpecialistDecision, {
        action: '/api/specialists/ops/decision',
        id: 'ops',
        touchTarget: true,
      }),
    );
    expect(decisionHtml).toContain('touch-target');
  });
});

describe('Mobile touch-target & overflow regressions (#2299 review)', () => {
  it('WebsiteReview route button keeps touch-target min-width without bare min-w-0/truncate on button', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith('/api/website/status')) {
          const normalized = normalizeSiteReviewStatus({
            ...STATUS_FIXTURE,
            candidate: {
              ...STATUS_FIXTURE.candidate,
              changedRoutes: [
                { route: '/', path: 'site/pages/index.mdx', kind: 'page' },
                {
                  route: '/services/very-long-unbroken-segment-example/',
                  path: 'site/pages/services.mdx',
                  kind: 'page',
                },
              ],
            },
          });
          return new Response(
            JSON.stringify({
              status: normalized,
              viewer: { email: 'casey@example.test', isAdmin: true, canPublish: true },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    await act(async () => {
      root.render(
        createElement(WebsiteReview, {
          tenant: { slug: 'acme', displayName: 'Acme Corp' },
          pulseUrl: 'https://pulse.example.test',
          pageGroups: [],
          controlApiConfigured: true,
        }),
      );
    });
    await flush();

    const routeButtons = [
      ...container.querySelectorAll(
        '#changed-routes ~ ul button, section[aria-labelledby="changed-routes-title"] button',
      ),
    ];
    expect(routeButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of routeButtons) {
      const tokens = btn.className.split(/\s+/);
      expect(tokens).toContain('touch-target');
      expect(tokens).not.toContain('min-w-0');
      expect(tokens).not.toContain('truncate');
      const inner = btn.querySelector('span');
      expect(inner?.className).toContain('truncate');
    }
  });

  it('DashboardManager PublicTab puts min-w-0 on card and inner span truncate inside touch-target link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.startsWith('/api/dashboards/public/list')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  token: `tok_${'a'.repeat(48)}`,
                  section: 'operations',
                  id: 'ops-overview',
                  title: 'Operations Overview',
                  mintedAt: '2026-10-08T10:00:00Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ items: [], sections: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    await act(async () => {
      root.render(
        createElement(DashboardManager, {
          isAdmin: true,
          initialData: { items: [], sections: [] },
        }),
      );
    });
    await flush();

    const publicTabBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.startsWith('Public'),
    );
    expect(publicTabBtn).toBeTruthy();
    await act(async () => {
      publicTabBtn?.click();
    });
    await flush();

    const publicLink = container.querySelector('a[href*="/public/d/"]');
    expect(publicLink).toBeTruthy();
    const linkTokens = (publicLink?.className ?? '').split(/\s+/);
    expect(linkTokens).toContain('touch-target');
    expect(linkTokens).not.toContain('min-w-0');
    expect(linkTokens).not.toContain('truncate');
    expect(publicLink?.querySelector('span')?.className).toContain('truncate');
    const card = publicLink?.closest('div.rounded-\\[var\\(--radius-card\\)\\]');
    expect(card?.className).toContain('min-w-0');
  });

  it('RemoteMcpTileView applies break-all on URL, shared Notice for lastError, and touch-target on radios & checkboxes', () => {
    const html = renderToStaticMarkup(
      createElement(RemoteMcpTileView, {
        enabled: true,
        loading: false,
        isAdmin: true,
        adding: true,
        draftName: 'linear-ro',
        draftUrl: 'https://mcp.example.test/very/long/path',
        draftAuthType: 'bearer',
        discoverResult: {
          url: 'https://mcp.example.test/mcp',
          host: 'mcp.example.test',
          hostAllowed: true,
          requiresAuth: false,
          authHint: { type: 'bearer', axleObserverConsentUrl: null, oauthResource: null },
          tools: [{ name: 'list_issues', description: 'List issues', readOnly: true }],
          readOnlyCount: 1,
          writeCount: 0,
        },
        selectedTools: ['list_issues'],
        editingConnectorId: 'rmcp_1',
        editingTools: ['list_issues'],
        connectors: [
          {
            id: 'rmcp_1',
            slug: 'acme',
            name: 'linear-ro',
            url: `https://mcp.example.test/${'segment'.repeat(12)}`,
            host: 'mcp.example.test',
            authType: 'bearer',
            hasSecret: true,
            mode: 'read-only',
            allowedTools: ['list_issues'],
            allowedPersonas: ['main'],
            discoveredTools: [{ name: 'list_issues', description: 'List issues', readOnly: true }],
            status: 'needs_reauth',
            lastError: 'Unexpected response (HTTP 502)',
          },
        ],
      }),
    );

    const host = document.createElement('div');
    host.innerHTML = html;

    const urlP = [...host.querySelectorAll('p')].find((p) =>
      p.textContent?.includes('https://mcp.example.test/segment'),
    );
    expect(urlP?.className).toContain('break-all');

    const lastErrorAlert = host.querySelector('[role="alert"]');
    expect(lastErrorAlert?.textContent).toContain('Pulse received an unexpected response');
    expect(lastErrorAlert?.querySelector('summary')?.textContent).toBe('Details');

    const radioLabels = [...host.querySelectorAll('input[type="radio"]')].map((el) =>
      el.closest('label'),
    );
    expect(radioLabels.length).toBe(3);
    for (const lbl of radioLabels) {
      expect(lbl?.className).toContain('touch-target');
    }

    const checkboxLabels = [...host.querySelectorAll('input[type="checkbox"]')].map((el) =>
      el.closest('label'),
    );
    expect(checkboxLabels.length).toBe(2);
    for (const lbl of checkboxLabels) {
      expect(lbl?.className).toContain('touch-target');
    }
  });
});

describe('Spoke conformance across remaining spoke surfaces', () => {
  it('TelemetryOptInCard with spoke applies touch-target to radio labels', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ slug: 'acme', telemetryOptIn: 'off', updatedAt: null, updatedBy: '' }),
            { status: 200 },
          ),
      ),
    );
    await act(async () => {
      root.render(
        createElement(TelemetryOptInCard, {
          apiUrl: '/api/admin/telemetry-opt-in',
          canEdit: true,
          spoke: true,
        }),
      );
    });
    await flush();
    const labels = [...container.querySelectorAll('input[type="radio"]')].map((el) =>
      el.closest('label'),
    );
    expect(labels.length).toBe(4);
    for (const lbl of labels) {
      expect(lbl?.className).toContain('touch-target');
    }
  });

  it('TeamsTile with spoke renders download errors with shared Notice and Details disclosure', () => {
    const html = renderToStaticMarkup(
      createElement(TeamsTile, {
        pkg: {
          configured: true,
          version: '1.0.0',
          filename: 'acme-teams.zip',
          sourceSha: '0123456789abcdef',
          sha256: 'a'.repeat(64),
          size: 1200,
          appName: 'Acme Assistant',
          appId: '11111111-2222-3333-4444-555555555555',
          channelReady: true,
        },
        error: null,
        loading: false,
        isAdmin: true,
        downloadMsg: 'HTTP 502',
        downloadError: true,
        spoke: true,
      }),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Not available right now. Reload in a moment.');
    expect(html).toContain('<summary class="touch-target cursor-pointer">Details</summary>');
  });

  it('CredentialForm with spoke renders errors with shared Notice and Details disclosure', async () => {
    const server = tenantCredentialServer('outlook');
    if (!server) throw new Error('missing outlook credential server');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'HTTP 502' }), { status: 502 })),
    );
    await act(async () => {
      root.render(createElement(CredentialForm, { server, spoke: true }));
    });
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Enter credentials')
        ?.click();
    });
    await flush();
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Not available right now. Reload in a moment.');
    expect(alert?.querySelector('summary')?.textContent).toBe('Details');
  });

  it('AdminPanel renders needs-human requests as Needs Admin via requestStatusLabel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).startsWith('/api/admin/requests')) {
          return new Response(
            JSON.stringify({
              requests: [
                {
                  id: 'req-nh-1',
                  slug: 'acme',
                  kind: 'budget',
                  summary: 'Raise limit',
                  status: 'needs-human',
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    await act(async () => {
      root.render(
        createElement(AdminPanel, {
          isAdmin: true,
          tenant: { slug: 'acme', displayName: 'Acme Corp', profile: 'standard' },
          modules: [],
          features: { dashboards: true, integrations: false },
          controlApiConfigured: true,
          accountUrl: 'https://auth.example.test/realms/client-acme/account/',
        }),
      );
    });
    await flush();
    const reqTab = [...container.querySelectorAll('[role="tab"]')].find(
      (el) => el.textContent?.trim() === 'Requests',
    );
    await act(async () => {
      reqTab?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      reqTab?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.querySelector('table.hub-stack')?.textContent).toContain('Needs Admin');
    expect(container.querySelector('table.hub-stack')?.textContent).not.toContain('needs-human');
  });

  it('Model usage sections use shared Notices and StackTable for tokensByAgent', () => {
    const errHtml = renderToStaticMarkup(
      createElement(MeteredSpendSection, { spend: null, notice: 'HTTP 503' }),
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('border-red-200');
    expect(errHtml).toContain('Not available right now. Reload in a moment.');
    expect(errHtml).toContain('<summary class="touch-target cursor-pointer">Details</summary>');

    const benignSpendHtml = renderToStaticMarkup(
      createElement(MeteredSpendSection, {
        spend: null,
        notice: 'CONTROL_API_TOKEN not configured',
      }),
    );
    expect(benignSpendHtml).toContain('role="status"');
    expect(benignSpendHtml).toContain('border-brand-border');
    expect(benignSpendHtml).not.toContain('role="alert"');
    expect(benignSpendHtml).not.toContain('border-red-200');

    const benignSubHtml = renderToStaticMarkup(
      createElement(SubscriptionSection, {
        accounts: [],
        warnings: [],
        stale: false,
        notice: 'Not configured yet.',
      }),
    );
    expect(benignSubHtml).toContain('role="status"');
    expect(benignSubHtml).toContain('border-brand-border');
    expect(benignSubHtml).not.toContain('role="alert"');
    expect(benignSubHtml).not.toContain('border-red-200');

    const emptyHtml = renderToStaticMarkup(
      createElement(MeteredSpendSection, {
        spend: {
          since: null,
          until: null,
          windowSpendUsd: 0,
          byAgent: [],
          byModel: [],
          truncated: false,
        },
        notice: null,
      }),
    );
    expect(emptyHtml).toContain('role="status"');
    expect(emptyHtml).toContain('No LiteLLM spend in this window.');

    const spendChartsHtml = renderToStaticMarkup(
      createElement(MeteredSpendSection, {
        spend: {
          since: null,
          until: null,
          windowSpendUsd: 12.5,
          byAgent: [{ name: 'main', spendUsd: 12.5, requests: 10 }],
          byModel: [{ name: 'default', spendUsd: 12.5, requests: 10 }],
          truncated: false,
        },
        notice: null,
      }),
    );
    expect(spendChartsHtml).toContain('<summary class="touch-target">Table view</summary>');

    const subsHtml = renderToStaticMarkup(
      createElement(SubscriptionSection, {
        accounts: [
          {
            key: 'openai',
            provider: 'openai',
            label: 'ChatGPT (OpenAI)',
            plan: 'plus',
            email: null,
            windows: [{ label: '5h', usedPercent: 85, resetAt: null }],
            fallbacks: 0,
            exhausted: false,
            warn: true,
            tokensByAgent: [{ agentId: 'main', prompt: 10, completion: 5, total: 15 }],
          },
        ],
        warnings: ['ChatGPT (OpenAI) is at 5h 85%.'],
        stale: true,
        notice: null,
      }),
    );
    expect(subsHtml).toContain('class="w-full text-left text-sm hub-stack"');
    expect(subsHtml).toContain('data-label="Agent"');
    expect(subsHtml).toContain('data-label="Total"');
    expect(subsHtml).toContain('role="status"');
  });

  it('GithubGovernanceView with spoke uses StackTable and shared Notices', () => {
    const errHtml = renderToStaticMarkup(
      createElement(GithubGovernanceView, {
        dashboard: null,
        errorNotice: 'Unexpected response (HTTP 502)',
        spoke: true,
      }),
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('Pulse received an unexpected response');

    const disabledHtml = renderToStaticMarkup(
      createElement(GithubGovernanceView, {
        dashboard: {
          enabled: false,
          trackedRepos: [],
          canMutatePolicy: false,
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
        },
        spoke: true,
      }),
    );
    expect(disabledHtml).toContain('role="status"');
    expect(disabledHtml).toContain('GITHUB_GOVERNANCE_ENABLED=true');

    const tableHtml = renderToStaticMarkup(
      createElement(GithubGovernanceView, {
        dashboard: {
          enabled: true,
          trackedRepos: ['example-org/example-repo'],
          canMutatePolicy: false,
          repos: [
            {
              repo: 'example-org/example-repo',
              openIssues: { total: 1, byLabel: {} },
              openPulls: { total: 0, byLabel: {} },
              ciHealth: {
                defaultBranch: 'passing',
                failingCheckPrs: 0,
                stalledAgentClaims: 0,
                blockedOnOwnerReview: 0,
              },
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
          ],
          rollup: {
            repoCount: 1,
            openIssues: { total: 1, byLabel: {} },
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
            recentMerges: [
              {
                repo: 'example-org/example-repo',
                number: 1,
                title: 'feat: sample',
                url: 'https://github.com/example-org/example-repo/pull/1',
                author: 'bot',
                sourceLabel: 'src:example',
                mergedAt: '2026-10-08T12:00:00Z',
              },
            ],
          },
          policy: null,
          presets: [],
        },
        spoke: true,
      }),
    );
    expect(tableHtml.match(/class="w-full text-left text-sm hub-stack"/g)).toHaveLength(2);
    expect(tableHtml).toContain('data-label="Repository"');
    expect(tableHtml).toContain('data-label="PR"');
    expect(tableHtml).toContain('touch-target');
  });

  it('AdminPanel honors initialTab="requests" by activating the Requests tab', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
    await act(async () => {
      root.render(
        createElement(AdminPanel, {
          isAdmin: true,
          tenant: { slug: 'acme', displayName: 'Acme Corp', profile: 'standard' },
          modules: [],
          features: { dashboards: true, integrations: false },
          controlApiConfigured: true,
          accountUrl: 'https://auth.example.test/realms/client-acme/account/',
          initialTab: 'requests',
        }),
      );
    });
    await flush();
    const reqTab = [...container.querySelectorAll('[role="tab"]')].find(
      (el) => el.textContent?.trim() === 'Requests',
    );
    expect(reqTab?.getAttribute('aria-selected')).toBe('true');
  });

  it('WikiView and PageForgeFolderBrowser use shared Notices and touch-target', async () => {
    const wikiErr = renderToStaticMarkup(
      createElement(WikiView, { state: { status: 'error', message: 'HTTP 403 Forbidden' } }),
    );
    expect(wikiErr).toContain('role="alert"');
    expect(wikiErr).toContain('<summary class="touch-target cursor-pointer">Details</summary>');

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).startsWith('/api/pageforge/folders')) {
          return new Response(JSON.stringify({ folders: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ assets: [] }), { status: 200 });
      }),
    );
    await act(async () => {
      root.render(createElement(PageForgeFolderBrowser, { canWrite: true, spoke: true }));
    });
    await flush();
    expect(
      container.querySelector('[data-testid="pageforge-empty-state"]')?.getAttribute('role'),
    ).toBe('status');
    for (const btn of container.querySelectorAll('button')) {
      expect(btn.className).toContain('touch-target');
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).startsWith('/api/pageforge/folders')) {
          return new Response(JSON.stringify({ folders: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            assets: [
              {
                id: 'diag-1',
                kind: 'diagrams',
                title: 'A very long architecture diagram title that truncates cleanly on desktop',
                folderId: 'root',
                currentRevId: 'rev-1',
                updatedAt: '2026-10-08T12:00:00Z',
                updatedBy: 'editor@example.test',
                url: '/pageforge/diagrams/diag-1',
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(PageForgeFolderBrowser, { canWrite: true, spoke: true }));
    });
    await flush();
    const titleLink = [...container.querySelectorAll('a[href="/pageforge/diagrams/diag-1"]')].find(
      (a) => a.textContent?.includes('very long architecture diagram title'),
    );
    expect(titleLink).toBeTruthy();
    expect(titleLink?.className).toContain('touch-target');
    expect(titleLink?.className).toContain('overflow-hidden');
    expect(titleLink?.className).toContain('md:min-w-0');
    const titleSpan = titleLink?.querySelector('span');
    expect(titleSpan?.className).toContain('block');
    expect(titleSpan?.className).toContain('min-w-0');
    expect(titleSpan?.className).toContain('truncate');
    const assetCard = titleLink?.closest('div.flex.flex-wrap');
    expect(assetCard?.className).toContain('min-w-0');
    expect(assetCard?.className).toContain('max-w-full');
  });
});
