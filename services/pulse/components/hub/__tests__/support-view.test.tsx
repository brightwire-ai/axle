import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HubAssistantSettings } from '@/lib/hub/assistant-settings';
import type { SupportOverviewModel, SupportTicketRow } from '@/lib/hub/support';
import { SUPPORT_COLUMNS, SupportView } from '../support-view';

function columnsOf(html: string, caption: string): string[] {
  const table = html
    .split('<table')
    .find((t) => t.includes('<caption') && t.includes(`>${caption}</caption>`));
  if (!table) throw new Error(`no table captioned ${caption}`);
  const head = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  return [...head.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
}

const ROWS: SupportTicketRow[] = [
  {
    id: 'tkt-needs-admin-11111111',
    slug: 'acme',
    status: 'needs-human',
    queueState: 'needs-admin',
    legacyListName: 'Needs Human',
    isOpen: true,
    category: 'platform-bug',
    severity: 'critical',
    createdAt: '2026-10-02T12:00:00Z',
    updatedAt: '2026-10-06T10:00:00Z',
    firstHubResponseAt: '2026-10-02T12:07:00Z',
    resolvedAt: null,
    resolutionSource: null,
    escalated: true,
    escalationReason: 'open_github_issue',
    ageHours: 96,
    commentCount: 2,
    lastCommentAt: '2026-10-06T10:00:00Z',
    lastCommentAgeHours: 2,
    lastCommentBy: 'hub-agent:main',
    responseState: 'hub-agent',
    outcome: 'Waiting on a hub admin decision.',
    closeReason: null,
    trackingRef: 'https://github.com/example-org/axle/issues/2332',
    linkedIssue: {
      kind: 'issue',
      repo: 'example-org/axle',
      number: 2332,
      url: 'https://github.com/example-org/axle/issues/2332',
      label: '#2332',
      state: 'open',
      title: 'Dedicated Support page',
    },
    displayRef: null,
    cardRef: {
      boardId: 'b1',
      cardId: 'c1',
      listName: 'Needs Admin',
      url: 'https://boards.example.test/cards/c1',
    },
    pendingApproval: {
      approvalId: 'req:tkt-needs-admin-11111111',
      targetKind: 'request',
      targetId: 'tkt-needs-admin-11111111',
      requestId: 'tkt-needs-admin-11111111',
      planId: null,
      turnId: null,
      cardId: 'c1',
      action: 'support.resolve',
      riskTier: 'low',
      tierCode: 'T1',
      requiresConfirmationStep: false,
      scope: { tenant: 'acme', resource: 'request:tkt-needs-admin-11111111', target: 'support' },
      summary: 'Approve routine support resolution for acme',
      payloadHash: 'sha256:abcdef0123456789',
      expiresAt: '2099-10-06T12:00:00Z',
      surfaceOrigin: 'control-api',
      status: 'pending',
    },
  },
  {
    id: 'tkt-in-progress-22222222',
    slug: 'tenant-a',
    status: 'in-progress',
    queueState: 'in-progress',
    legacyListName: null,
    isOpen: true,
    category: 'access',
    severity: 'warning',
    createdAt: '2026-10-05T12:00:00Z',
    updatedAt: '2026-10-06T08:00:00Z',
    firstHubResponseAt: '2026-10-05T12:10:00Z',
    resolvedAt: null,
    resolutionSource: null,
    escalated: false,
    escalationReason: null,
    ageHours: 24,
    commentCount: 1,
    lastCommentAt: '2026-10-06T08:00:00Z',
    lastCommentAgeHours: 4,
    lastCommentBy: 'hub-agent:support',
    responseState: 'hub-agent',
    outcome: 'Investigating diagnostics.',
    closeReason: null,
    trackingRef: null,
    linkedIssue: null,
    displayRef: null,
    cardRef: null,
    pendingApproval: null,
  },
  {
    id: 'tkt-resolved-33333333',
    slug: 'tenant-b',
    status: 'closed',
    queueState: 'resolved',
    legacyListName: null,
    isOpen: false,
    category: 'ops',
    severity: 'info',
    createdAt: '2026-09-20T12:00:00Z',
    updatedAt: '2026-09-21T12:00:00Z',
    firstHubResponseAt: '2026-09-20T12:05:00Z',
    resolvedAt: '2026-09-21T12:00:00Z',
    resolutionSource: 'auto',
    escalated: false,
    escalationReason: null,
    ageHours: 384,
    commentCount: 1,
    lastCommentAt: '2026-09-21T12:00:00Z',
    lastCommentAgeHours: 360,
    lastCommentBy: 'hub-admin:ops@example.test',
    responseState: 'hub-admin',
    outcome: 'Resolved cleanly.',
    closeReason: 'tracked_elsewhere',
    trackingRef: 'https://github.com/example-org/axle/issues/1999',
    linkedIssue: {
      kind: 'issue',
      repo: 'example-org/axle',
      number: 1999,
      url: 'https://github.com/example-org/axle/issues/1999',
      label: '#1999',
      state: 'closed',
      title: 'Resolved issue',
    },
    displayRef: null,
    cardRef: null,
    pendingApproval: null,
  },
];

const MODEL: SupportOverviewModel = {
  now: Date.parse('2026-10-06T12:00:00Z'),
  generatedAt: '2026-10-06T12:00:00Z',
  overview: {
    ok: true,
    data: {
      rows: ROWS,
      kpis: {
        openCount: 2,
        awaitingAdminApproval: 1,
        inProgressCount: 1,
        resolvedCount: 1,
        escalatedCount: 1,
        timeToFirstResponseMs: { median: 420_000, p95: 1_800_000, sample: 3 },
        timeToResolutionMs: { median: 5_400_000, p95: 28_800_000, sample: 1 },
        resolutionVolume: { autoResolved: 1, adminApproved: 0, other: 0 },
        escalationRate: { escalated: 1, total: 3, ratio: 0.3333 },
      },
    },
  },
  platformRepo: 'example-org/axle',
  issueLookupNotice: null,
  truncated: false,
};

const SETTINGS: HubAssistantSettings = {
  deploymentId: 'hub',
  needsAdminAutoMode: false,
  effectiveMode: 'off',
  configured: false,
  source: 'default',
  defaultMode: 'off',
  updatedBy: null,
  updatedAt: null,
  behavior: {
    off: 'Wait for admin approval.',
    on: 'Resolve routine tickets.',
    permissionsNote: 'High-risk gates remain enforced server-side.',
  },
};

describe('SupportView (#95)', () => {
  it('renders all 6 live KPI cards, 5 queue tabs + All, Auto mode panel, live refresh toggle, and one-click Approve card on Needs Admin rows', () => {
    const html = renderToStaticMarkup(
      <SupportView
        model={MODEL}
        initialSettings={{ ok: true, data: SETTINGS }}
        filter="all"
        sessionState="active"
        approverLabel="admin@example.test"
      />,
    );
    for (const kpi of [
      'Open',
      'Awaiting admin approval',
      'Time to first response',
      'Time to resolution',
      'Resolution volume',
      'Escalation rate',
    ]) {
      expect(html).toContain(`>${kpi}<`);
    }
    expect(html).toContain('7 m');
    expect(html).toContain('1.5 h');
    expect(html).toContain('1 auto / 0 admin');
    expect(html).toContain('33.3%');

    // Queue tabs (5 queues + All)
    expect(html).toContain('href="/support?filter=open"');
    expect(html).toContain('href="/support?filter=in-progress"');
    expect(html).toContain('href="/support?filter=needs-admin"');
    expect(html).toContain('href="/support?filter=resolved"');
    expect(html).toContain('href="/support?filter=escalated"');
    expect(html).toContain('>Needs Admin (1)<');
    expect(html).not.toContain('>needs-human<');

    // Auto mode panel + live refresh bar
    expect(html).toContain('Auto mode: Off (default)');
    expect(html).toContain('High-risk &amp; human-only approvals remain enforced');
    expect(html).toContain('Live refresh (30s)');

    // Table columns & approval action card
    expect(columnsOf(html, 'Support tickets (spoke to hub), oldest open first')).toEqual(
      SUPPORT_COLUMNS,
    );
    expect(html).toContain('data-testid="approval-card-req:tkt-needs-admin-11111111"');
    expect(html).toContain('>Approve</button>');
    expect(html).toContain('>Reject</button>');
    expect(html).toContain('href="https://boards.example.test/cards/c1"');
    expect(html).toContain('href="https://github.com/example-org/axle/issues/2332"');
    expect(html).toContain('href="/api/hub/export/tickets"');

    // Mobile stacked card labels match columns.
    const row = html.split('<tr').find((r) => r.includes('tkt-needs-admin')) ?? '';
    expect([...row.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1])).toEqual(SUPPORT_COLUMNS);
  });

  it('filters by queue tab and marks aria-current on the active filter', () => {
    const html = renderToStaticMarkup(
      <SupportView
        model={MODEL}
        initialSettings={{ ok: true, data: SETTINGS }}
        filter="in-progress"
        sessionState="active"
      />,
    );
    expect(html).toContain('href="/support?filter=in-progress" aria-current="page"');
    expect(html).toContain('data-ticket="tkt-in-progress-22222222"');
    expect(html).not.toContain('data-ticket="tkt-needs-admin-11111111"');
    expect(html).not.toContain('data-ticket="tkt-resolved-33333333"');
  });

  it('renders plain text without href for opaque refs and never leaks javascript: hrefs', () => {
    const safeRows: SupportTicketRow[] = [
      {
        ...ROWS[1],
        id: 'tkt-opaque-44444444',
        trackingRef: 'request:abc12345',
        linkedIssue: null,
        displayRef: 'request:abc12345',
      },
      {
        ...ROWS[1],
        id: 'tkt-short-55555555',
        trackingRef: '#555',
        linkedIssue: {
          kind: 'issue',
          repo: null,
          number: 555,
          url: null,
          label: '#555',
          state: null,
          title: null,
        },
        displayRef: null,
      },
    ];
    const html = renderToStaticMarkup(
      <SupportView
        model={{
          ...MODEL,
          overview: {
            ok: true,
            data: {
              kpis: MODEL.overview.ok ? MODEL.overview.data.kpis : ({} as never),
              rows: safeRows,
            },
          },
        }}
        filter="all"
        sessionState="active"
      />,
    );
    expect(html).toContain('<code class="text-xs">request:abc12345</code>');
    expect(html).toContain('<code>#555</code>');
    expect(html).not.toContain('href="#555"');
    expect(html).not.toContain('javascript:');
  });

  it('renders empty state cleanly when no tickets exist', () => {
    const html = renderToStaticMarkup(
      <SupportView
        model={{
          ...MODEL,
          overview: {
            ok: true,
            data: {
              rows: [],
              kpis: {
                openCount: 0,
                awaitingAdminApproval: 0,
                inProgressCount: 0,
                resolvedCount: 0,
                escalatedCount: 0,
                timeToFirstResponseMs: { median: null, p95: null, sample: 0 },
                timeToResolutionMs: { median: null, p95: null, sample: 0 },
                resolutionVolume: { autoResolved: 0, adminApproved: 0, other: 0 },
                escalationRate: { escalated: 0, total: 0, ratio: null },
              },
            },
          },
        }}
        filter="all"
        sessionState="active"
      />,
    );
    expect(html).toContain('No support tickets.');
  });

  it('renders an inline error notice without a table when overview fails to load', () => {
    const html = renderToStaticMarkup(
      <SupportView
        model={{
          ...MODEL,
          overview: {
            ok: false,
            status: 403,
            notice: 'The Control API refused this for your account (403).',
          },
        }}
        filter="all"
        sessionState="active"
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).not.toContain('<table');
  });

  it('shows reauth sign-in notice and disables controls when session expired', () => {
    const html = renderToStaticMarkup(
      <SupportView model={null} initialSettings={null} filter="all" sessionState="reauth" />,
    );
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
    expect(html).toContain('no service-token fallback');
    expect(html).toContain('disabled=""');
  });
});
