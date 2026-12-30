import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SupportOverviewModel } from '@/lib/hub/support';
import type { SupportOverviewTicket } from '@/lib/hub/support-model';
import { SUPPORT_COLUMNS, SupportView } from '../support-view';

function columnsOf(html: string, caption: string): string[] {
  const table = html
    .split('<table')
    .find((t) => t.includes('<caption') && t.includes(`>${caption}</caption>`));
  if (!table) throw new Error(`no table captioned ${caption}`);
  const head = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  return [...head.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
}

const TICKETS: SupportOverviewTicket[] = [
  {
    id: 'tkt-open-11111111',
    slug: 'acme',
    kind: 'support',
    status: 'needs-human',
    queueState: 'needs-admin',
    isOpen: true,
    category: 'platform-bug',
    severity: 'critical',
    createdAt: '2026-10-02T12:00:00Z',
    updatedAt: '2026-10-06T10:00:00Z',
    firstHubResponseAt: '2026-10-06T10:00:00Z',
    resolvedAt: null,
    resolutionSource: null,
    escalated: true,
    commentCount: 2,
    lastCommentAt: '2026-10-06T10:00:00Z',
    lastCommentBy: 'hub-agent:main',
    outcome: 'Waiting on a human. Not a refusal.',
    closeReason: null,
    trackingRef: null,
    pendingApproval: {
      requestId: 'tkt-open-11111111',
      kind: 'support',
      slug: 'acme',
      summary: 'support request tkt-open',
      effect: 'Marks the support ticket applied after the hub admin records that the work is done.',
      auditStream: 'acme',
      payloadHash: 'a'.repeat(64),
      updatedAt: '2026-10-06T10:00:00Z',
      requiresConfirmationStep: false,
      riskTier: 'routine',
      routingReason: 'routine',
      scope: { slug: 'acme', resource: 'request:tkt-open-11111111', target: 'acme:support' },
    },
  },
  {
    id: 'tkt-open-22222222',
    slug: 'acme',
    kind: 'support',
    status: 'open',
    queueState: 'in-progress',
    isOpen: true,
    category: 'access',
    severity: 'warning',
    createdAt: '2026-10-05T12:00:00Z',
    updatedAt: '2026-10-06T08:00:00Z',
    firstHubResponseAt: '2026-10-06T08:00:00Z',
    resolvedAt: null,
    resolutionSource: null,
    escalated: false,
    commentCount: 1,
    lastCommentAt: '2026-10-06T08:00:00Z',
    lastCommentBy: 'hub-agent:main',
    outcome: 'Open. The hub has not decided this request.',
    closeReason: null,
    trackingRef: null,
    pendingApproval: null,
  },
  {
    id: 'tkt-closed-33333333',
    slug: 'acme',
    kind: 'support',
    status: 'closed',
    queueState: 'resolved',
    isOpen: false,
    category: 'ops',
    severity: 'info',
    createdAt: '2026-09-20T12:00:00Z',
    updatedAt: '2026-09-21T12:00:00Z',
    firstHubResponseAt: '2026-09-21T12:00:00Z',
    resolvedAt: '2026-09-21T12:00:00Z',
    resolutionSource: 'auto',
    escalated: false,
    commentCount: 1,
    lastCommentAt: '2026-09-21T12:00:00Z',
    lastCommentBy: 'hub-agent:main',
    outcome: 'Closed.',
    closeReason: 'already_resolved',
    trackingRef: null,
    pendingApproval: null,
  },
];

const MODEL: SupportOverviewModel = {
  now: Date.parse('2026-10-06T12:00:00Z'),
  overview: {
    ok: true,
    data: {
      generatedAt: '2026-10-06T12:00:00Z',
      truncated: false,
      tickets: TICKETS,
      queues: { open: 0, inProgress: 1, needsAdmin: 1, resolved: 1, escalated: 1 },
      kpis: {
        openCount: 2,
        awaitingAdminApproval: 1,
        timeToFirstResponseMs: { median: 120000, p90: 180000, sample: 2 },
        timeToResolutionMs: { median: 86400000, p90: 86400000, sample: 1 },
        resolutionVolume: { autoResolved: 1, adminApproved: 0, other: 0 },
        escalationRate: { escalated: 1, total: 3, ratio: 1 / 3 },
      },
    },
  },
};

describe('SupportView (#95)', () => {
  it('renders the six KPIs and five queues', () => {
    const html = renderToStaticMarkup(<SupportView model={MODEL} filter="all" />);
    for (const kpi of [
      'Open',
      'Awaiting admin approval',
      'Time to first response',
      'Time to resolution',
      'Auto vs admin resolved',
      'Escalation rate',
    ]) {
      expect(html).toContain(`>${kpi}<`);
    }
    expect(html).toContain('href="/support?filter=needs-human"');
    expect(html).toContain('Needs Admin (1)');
    expect(html).toContain('In Progress (1)');
    expect(html).toContain('Resolved (1)');
    expect(html).toContain('Escalated (1)');
    expect(html).toContain('>Resolve</button>');
    expect(html).toContain('Effect:');
    expect(html).toContain('Audit stream: acme');
    expect(html).toContain('Auto mode');
    expect(html).toContain('Turn Auto mode on');
    expect(columnsOf(html, 'Support tickets (spoke to hub)')).toEqual(SUPPORT_COLUMNS);
    expect(html).not.toContain('SECRET');
  });

  it('filters Needs Admin via the needs-human alias', () => {
    const html = renderToStaticMarkup(<SupportView model={MODEL} filter="needs-admin" />);
    expect(html).toContain('data-ticket="tkt-open-11111111"');
    expect(html).not.toContain('data-ticket="tkt-open-22222222"');
  });

  it('shows the re-auth notice and loads no ticket table when the token expired', () => {
    const html = renderToStaticMarkup(<SupportView model={null} filter="all" reauth />);
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
    expect(html).not.toContain('<table');
  });
});
