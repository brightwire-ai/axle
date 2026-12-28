import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SupportModel, SupportTicketRow } from '@/lib/hub/support';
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
    id: 'tkt-open-11111111',
    slug: 'acme',
    status: 'needs-human',
    isOpen: true,
    category: 'platform-bug',
    severity: 'critical',
    createdAt: '2026-10-02T12:00:00Z',
    ageHours: 96,
    commentCount: 2,
    lastCommentAt: '2026-10-06T10:00:00Z',
    lastCommentAgeHours: 2,
    lastCommentBy: 'hub-agent:main',
    responseState: 'hub-agent',
    outcome: 'Waiting on a human. Not a refusal.',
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
  },
  {
    id: 'tkt-open-22222222',
    slug: 'tenant-a',
    status: 'open',
    isOpen: true,
    category: 'access',
    severity: 'warning',
    createdAt: '2026-10-05T12:00:00Z',
    ageHours: 24,
    commentCount: 0,
    lastCommentAt: null,
    lastCommentAgeHours: null,
    lastCommentBy: null,
    responseState: 'none',
    outcome: 'Open. The hub has not decided this request.',
    closeReason: null,
    trackingRef: null,
    linkedIssue: null,
    displayRef: null,
  },
  {
    id: 'tkt-closed-33333333',
    slug: 'tenant-b',
    status: 'closed',
    isOpen: false,
    category: 'ops',
    severity: 'info',
    createdAt: '2026-09-20T12:00:00Z',
    ageHours: 384,
    commentCount: 1,
    lastCommentAt: '2026-09-21T12:00:00Z',
    lastCommentAgeHours: 360,
    lastCommentBy: 'hub-admin:ops@example.test',
    responseState: 'hub-admin',
    outcome:
      'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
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
  },
];

const METRICS = {
  open: 2,
  needsHuman: 1,
  unanswered: 1,
  waitingOnOpenIssue: 1,
  linkedIssueCount: 2,
  unresolvedIssueCount: 0,
  oldestOpenHours: 96,
  opened7d: 2,
  closed7d: 0,
  sample: 3,
};

const MODEL: SupportModel = {
  now: Date.parse('2026-10-06T12:00:00Z'),
  tickets: {
    ok: true,
    data: {
      rows: ROWS,
      metrics: METRICS,
    },
  },
  platformRepo: 'example-org/axle',
  issueLookupNotice: null,
  truncated: false,
};

describe('SupportView (#2332)', () => {
  it('renders all 7 KPI tiles, columns, agent response, outcome, and open/closed GitHub issue links', () => {
    const html = renderToStaticMarkup(<SupportView model={MODEL} filter="all" />);
    for (const kpi of [
      'Open',
      'Needs Admin',
      'Unanswered',
      'Open GitHub issue',
      'Oldest open',
      'Opened in 7 d',
      'Closed in 7 d',
    ]) {
      expect(html).toContain(`>${kpi}<`);
    }
    expect(html).toContain('href="/support?filter=needs-human"');
    expect(html).toContain('>Needs Admin (1)<');
    expect(html).not.toContain('>Needs human<');
    expect(html).not.toContain('>needs-human<');
    expect(columnsOf(html, 'Support tickets (spoke to hub), oldest open first')).toEqual(
      SUPPORT_COLUMNS,
    );
    expect(html).toContain('hub-agent:main');
    expect(html).toContain('Responded');
    expect(html).toContain('None');
    expect(html).toContain('Waiting on a human. Not a refusal.');
    expect(html).toContain('href="https://github.com/example-org/axle/issues/2332"');
    expect(html).toContain('>#2332</a>');
    expect(html).toContain('>open<');
    expect(html).toContain('href="https://github.com/example-org/axle/issues/1999"');
    expect(html).toContain('>closed<');
    expect(html).toContain('href="/api/hub/export/tickets"');
    // Read-only: no approve/reject decision controls.
    expect(html).not.toContain('>Approve</button>');
    expect(html).not.toContain('>Reject</button>');
    expect(html).not.toContain('<button');
    // Mobile card labels match columns.
    const row = html.split('<tr').find((r) => r.includes('tkt-open')) ?? '';
    expect([...row.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1])).toEqual(SUPPORT_COLUMNS);
  });

  it('filters by tab and marks aria-current on the active filter', () => {
    const html = renderToStaticMarkup(<SupportView model={MODEL} filter="unanswered" />);
    expect(html).toContain('href="/support?filter=unanswered" aria-current="page"');
    expect(html).toContain('data-ticket="tkt-open-22222222"');
    expect(html).not.toContain('data-ticket="tkt-open-11111111"');
    expect(html).not.toContain('data-ticket="tkt-closed-33333333"');
  });

  it('renders plain text without href for opaque refs and unresolved shorthand issues, and never leaks javascript: hrefs', () => {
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
          tickets: {
            ok: true,
            data: { metrics: METRICS, rows: safeRows },
          },
        }}
        filter="all"
      />,
    );
    expect(html).toContain('<code class="text-xs">request:abc12345</code>');
    expect(html).toContain('<code>#555</code>');
    expect(html).not.toContain('href="#555"');
    expect(html).not.toContain('href="request:abc12345"');
    expect(html).not.toContain('javascript:');
  });

  it('renders empty state cleanly when no tickets exist or match the active filter', () => {
    const emptyModel: SupportModel = {
      ...MODEL,
      tickets: {
        ok: true,
        data: {
          rows: [],
          metrics: {
            open: 0,
            needsHuman: 0,
            unanswered: 0,
            waitingOnOpenIssue: 0,
            linkedIssueCount: 0,
            unresolvedIssueCount: 0,
            oldestOpenHours: null,
            opened7d: 0,
            closed7d: 0,
            sample: 0,
          },
        },
      },
    };
    const html = renderToStaticMarkup(<SupportView model={emptyModel} filter="all" />);
    expect(html).toContain('No support tickets.');
  });

  it('renders an inline error notice without a table when tickets fail to load', () => {
    const errModel: SupportModel = {
      ...MODEL,
      tickets: {
        ok: false,
        status: 403,
        notice: 'Not available: the Pulse token lacks `requests:read`.',
      },
    };
    const html = renderToStaticMarkup(<SupportView model={errModel} filter="all" />);
    expect(html).toContain('role="status"');
    expect(html).toContain('Pulse needs access to requests');
    expect(html).not.toContain('<table');
  });

  it('shows an inline GitHub lookup notice and reauth sign-in link when degraded', () => {
    const degraded: SupportModel = {
      ...MODEL,
      tickets: {
        ok: true,
        data: {
          rows: ROWS.map((r) =>
            r.linkedIssue ? { ...r, linkedIssue: { ...r.linkedIssue, state: null } } : r,
          ),
          metrics: {
            ...METRICS,
            waitingOnOpenIssue: 0,
            unresolvedIssueCount: 2,
          },
        },
      },
      issueLookupNotice: 'Not available: the Pulse token lacks `repos:read`.',
    };
    const html = renderToStaticMarkup(<SupportView model={degraded} filter="all" reauth />);
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
    expect(html).toContain('GitHub issues');
    expect(html).toContain('unknown');
    expect(html).toContain('href="https://github.com/example-org/axle/issues/2332"');
  });
});
