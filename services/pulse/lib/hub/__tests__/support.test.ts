import { describe, expect, it } from 'vitest';
import type { ControlApiRequest } from '@/lib/control-api-types';
import { ticketRows } from '../queue';
import {
  classifyResponse,
  filterSupportRows,
  loadSupport,
  parseSupportFilter,
  parseTrackingRef,
} from '../support';
import { json, NOW } from './fixtures';

const SUPPORT_REQUESTS: ControlApiRequest[] = [
  {
    id: 'tkt-needs-human-0001',
    slug: 'acme',
    kind: 'support',
    summary: 'SECRET SUMMARY NEVER RENDER 1',
    status: 'needs-human',
    outcome: 'Waiting on a human. Not a refusal.',
    commentCount: 2,
    lastCommentAt: '2026-10-06T10:00:00Z',
    lastCommentBy: 'hub-agent:main',
    trackingRef: 'https://github.com/example-org/axle/issues/2332?tab=readme#top',
    createdAt: '2026-10-02T12:00:00Z',
    updatedAt: '2026-10-06T10:00:00Z',
    payload: {
      category: 'platform-bug',
      severity: 'critical',
      evidence: 'SECRET EVIDENCE BODY 1',
      body: 'SECRET BODY 1',
    },
  },
  {
    id: 'tkt-unanswered-0002',
    slug: 'tenant-a',
    kind: 'support',
    summary: 'SECRET SUMMARY NEVER RENDER 2',
    status: 'open',
    outcome: 'Open. The hub has not decided this request.',
    commentCount: 0,
    lastCommentAt: null,
    lastCommentBy: null,
    trackingRef: null,
    createdAt: '2026-10-04T12:00:00Z',
    updatedAt: '2026-10-04T12:00:00Z',
    payload: {
      category: 'access',
      severity: 'warning',
      evidence: 'SECRET EVIDENCE BODY 2',
    },
  },
  {
    id: 'tkt-awaiting-hub-0003',
    slug: 'tenant-b',
    kind: 'support',
    summary: 'SECRET SUMMARY NEVER RENDER 3',
    status: 'open',
    outcome: 'Open. The hub has not decided this request.',
    commentCount: 1,
    lastCommentAt: '2026-10-06T08:00:00Z',
    lastCommentBy: 'spoke:tenant-b:main',
    trackingRef: null,
    createdAt: '2026-10-05T12:00:00Z',
    updatedAt: '2026-10-06T08:00:00Z',
    payload: {
      category: 'health',
      severity: 'high',
      issueUrl: 'https://github.com/example-org/axle/issues/2400',
    },
  },
  {
    id: 'tkt-closed-tracked-0004',
    slug: 'acme',
    kind: 'support',
    summary: 'SECRET SUMMARY NEVER RENDER 4',
    status: 'closed',
    closeReason: 'tracked_elsewhere',
    outcome:
      'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
    commentCount: 3,
    lastCommentAt: '2026-10-05T14:00:00Z',
    lastCommentBy: 'hub-agent:support',
    trackingRef: 'https://github.com/example-org/axle/issues/2100',
    createdAt: '2026-10-01T12:00:00Z',
    updatedAt: '2026-10-05T14:00:00Z',
    payload: { category: 'skill-bug', severity: 'info' },
  },
  {
    id: 'tkt-closed-resolved-0005',
    slug: 'tenant-c',
    kind: 'support',
    summary: 'SECRET SUMMARY NEVER RENDER 5',
    status: 'closed',
    closeReason: 'tracked_elsewhere',
    outcome:
      'Closed by Hub Admin, not refused. Reason: tracked_elsewhere. Do not re-file; see trackingRef.',
    commentCount: 1,
    lastCommentAt: '2026-09-20T12:00:00Z',
    lastCommentBy: 'hub-admin:ops@example.test',
    trackingRef: 'https://github.com/example-org/axle/issues/1999',
    createdAt: '2026-09-18T12:00:00Z',
    updatedAt: '2026-09-20T12:00:00Z',
    payload: { category: 'ops', severity: 'low' },
  },
  {
    id: 'tkt-hostile-ref-0006',
    slug: 'tenant-d',
    kind: 'support',
    summary: 'SECRET SUMMARY NEVER RENDER 6',
    status: 'applied',
    outcome: 'Applied. The requested work is done.',
    commentCount: 1,
    lastCommentAt: '2026-10-06T09:00:00Z',
    lastCommentBy: 'hub-agent:main',
    trackingRef: 'javascript:alert(1)',
    createdAt: '2026-10-03T12:00:00Z',
    updatedAt: '2026-10-06T09:00:00Z',
    payload: { category: 'access', severity: 'info', issueUrl: 'http://evil.example/issues/1' },
  },
];

describe('ticketRows metadata preservation and G3 compliance (#2332)', () => {
  it('preserves commentCount, lastCommentAt, lastCommentBy, outcome, closeReason and trackingRef without summary or evidence', () => {
    const result = ticketRows(SUPPORT_REQUESTS, NOW);
    const nh = result.rows.find((r) => r.id === 'tkt-needs-human-0001');
    expect(nh).toMatchObject({
      id: 'tkt-needs-human-0001',
      slug: 'acme',
      status: 'needs-human',
      category: 'platform-bug',
      severity: 'critical',
      commentCount: 2,
      lastCommentAt: '2026-10-06T10:00:00Z',
      lastCommentBy: 'hub-agent:main',
      outcome: 'Waiting on a human. Not a refusal.',
      closeReason: null,
      trackingRef: 'https://github.com/example-org/axle/issues/2332?tab=readme#top',
    });
    const closed = result.rows.find((r) => r.id === 'tkt-closed-tracked-0004');
    expect(closed).toMatchObject({
      closeReason: 'tracked_elsewhere',
      trackingRef: 'https://github.com/example-org/axle/issues/2100',
      commentCount: 3,
      lastCommentBy: 'hub-agent:support',
    });
    // Fallback to validated GitHub issue URL on payload when top-level trackingRef is null.
    const fromPayload = result.rows.find((r) => r.id === 'tkt-awaiting-hub-0003');
    expect(fromPayload?.trackingRef).toBe('https://github.com/example-org/axle/issues/2400');
    // Untrusted non-https payload issueUrl is dropped.
    const hostile = result.rows.find((r) => r.id === 'tkt-hostile-ref-0006');
    expect(hostile?.trackingRef).toBe('javascript:alert(1)');
    // G3: never leak summary or evidence/body fields.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SECRET SUMMARY');
    expect(serialized).not.toContain('SECRET EVIDENCE');
    expect(serialized).not.toContain('SECRET BODY');
  });
});

describe('parseTrackingRef safe GitHub URL validation', () => {
  it('accepts canonical GitHub issue and PR URLs and strips extra query/hash', () => {
    expect(
      parseTrackingRef('https://github.com/example-org/axle/issues/2332?foo=1#issuecomment-9'),
    ).toEqual({
      linkedIssue: {
        kind: 'issue',
        repo: 'example-org/axle',
        number: 2332,
        url: 'https://github.com/example-org/axle/issues/2332',
        label: '#2332',
        state: null,
        title: null,
      },
      displayRef: null,
    });
    expect(parseTrackingRef('https://github.com/example-org/axle/pull/99')).toEqual({
      linkedIssue: {
        kind: 'pr',
        repo: 'example-org/axle',
        number: 99,
        url: 'https://github.com/example-org/axle/pull/99',
        label: 'PR #99',
        state: null,
        title: null,
      },
      displayRef: null,
    });
  });

  it('accepts owner/repo#num and #num shorthand safely', () => {
    expect(parseTrackingRef('example-org/axle#42')).toEqual({
      linkedIssue: {
        kind: 'issue',
        repo: 'example-org/axle',
        number: 42,
        url: 'https://github.com/example-org/axle/issues/42',
        label: '#42',
        state: null,
        title: null,
      },
      displayRef: null,
    });
    expect(parseTrackingRef('#42', 'example-org/axle')).toEqual({
      linkedIssue: {
        kind: 'issue',
        repo: 'example-org/axle',
        number: 42,
        url: 'https://github.com/example-org/axle/issues/42',
        label: '#42',
        state: null,
        title: null,
      },
      displayRef: null,
    });
    // Without a known platformRepo, #42 keeps label text but never invents an href.
    expect(parseTrackingRef('#42', null)).toEqual({
      linkedIssue: {
        kind: 'issue',
        repo: null,
        number: 42,
        url: null,
        label: '#42',
        state: null,
        title: null,
      },
      displayRef: null,
    });
  });

  it('rejects javascript:, data:, http:, and non-GitHub URLs while keeping plain opaque ids as non-link text', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'http://github.com/example-org/axle/issues/1',
      'https://evil.example/example-org/axle/issues/1',
      'https://github.com.evil.example/a/b/issues/1',
      '//github.com/example-org/axle/issues/1',
    ]) {
      const parsed = parseTrackingRef(bad, 'example-org/axle');
      expect(parsed.linkedIssue, bad).toBeNull();
      expect(parsed.displayRef, bad).toBeNull();
    }
    expect(parseTrackingRef('request:12345678-aaaa-bbbb-cccc-1234567890ab')).toEqual({
      linkedIssue: null,
      displayRef: 'request:12345678-aaaa-bbbb-cccc-1234567890ab',
    });
  });
});

describe('classifyResponse', () => {
  it('distinguishes hub-agent, hub-admin, awaiting-hub, and none', () => {
    expect(classifyResponse(0, null)).toBe('none');
    expect(classifyResponse(2, 'hub-agent:main')).toBe('hub-agent');
    expect(classifyResponse(1, 'hub-admin:ops@example.test')).toBe('hub-admin');
    expect(classifyResponse(1, 'hub')).toBe('hub-admin');
    expect(classifyResponse(1, 'spoke:acme:main')).toBe('awaiting-hub');
    expect(classifyResponse(1, 'spoke-admin:u@example.test')).toBe('awaiting-hub');
    expect(classifyResponse(1, 'control-api')).toBe('awaiting-hub');
    expect(classifyResponse(1, null)).toBe('awaiting-hub');
  });
});

describe('loadSupport read model', () => {
  it('sorts oldest open first, computes all 7 KPIs, and resolves open/closed GitHub issue states', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      calls.push(u.pathname + u.search);
      if (u.pathname === '/api/requests') return json(SUPPORT_REQUESTS);
      if (u.pathname === '/api/repos') {
        return json({
          org: 'example-org',
          repos: [{ repo: 'example-org/axle', name: 'axle' }],
          hubContext: {
            platformRepo: 'example-org/axle',
            platformUrl: 'https://github.com/example-org/axle',
            fleetRepo: 'example-org/example-fleet',
            fleetUrl: 'https://github.com/example-org/example-fleet',
            issueFrom: 'hub',
          },
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues') {
        return json({
          issues: [
            {
              number: 2332,
              state: 'open',
              title: 'Hub Pulse Support page',
              url: 'https://github.com/example-org/axle/issues/2332',
            },
            {
              number: 2100,
              state: 'open',
              title: 'Skill bug follow-up',
              url: 'https://github.com/example-org/axle/issues/2100',
            },
          ],
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues/2400') {
        return json({
          number: 2400,
          state: 'open',
          title: 'Health probe issue',
          url: 'https://github.com/example-org/axle/issues/2400',
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues/1999') {
        return json({
          number: 1999,
          state: 'closed',
          title: 'Fixed ops issue',
          url: 'https://github.com/example-org/axle/issues/1999',
        });
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadSupport({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_test',
      fetchImpl,
      now: NOW,
    });

    expect(model.tickets.ok).toBe(true);
    if (!model.tickets.ok) throw new Error(model.tickets.notice);

    // Open tickets first (oldest open first), then closed tickets.
    expect(model.tickets.data.rows.slice(0, 3).map((r) => r.id)).toEqual([
      'tkt-needs-human-0001',
      'tkt-unanswered-0002',
      'tkt-awaiting-hub-0003',
    ]);
    expect(model.tickets.data.rows.slice(3).every((r) => !r.isOpen)).toBe(true);

    expect(model.tickets.data.metrics).toEqual({
      open: 3,
      needsHuman: 1,
      unanswered: 2,
      waitingOnOpenIssue: 3,
      linkedIssueCount: 4,
      unresolvedIssueCount: 0,
      oldestOpenHours: 96,
      opened7d: 5,
      closed7d: 2,
      sample: 6,
    });

    const byId = Object.fromEntries(model.tickets.data.rows.map((r) => [r.id, r]));
    expect(byId['tkt-needs-human-0001'].linkedIssue).toMatchObject({
      number: 2332,
      state: 'open',
      url: 'https://github.com/example-org/axle/issues/2332',
    });
    expect(byId['tkt-closed-tracked-0004'].linkedIssue).toMatchObject({
      number: 2100,
      state: 'open',
    });
    expect(byId['tkt-closed-resolved-0005'].linkedIssue).toMatchObject({
      number: 1999,
      state: 'closed',
    });
    expect(byId['tkt-hostile-ref-0006'].linkedIssue).toBeNull();
    expect(byId['tkt-hostile-ref-0006'].displayRef).toBeNull();

    // Batch open-issues read resolved 2332 & 2100 without per-issue calls.
    expect(calls).not.toContain('/api/repos/example-org%2Faxle/issues/2332');
    expect(calls).not.toContain('/api/repos/example-org%2Faxle/issues/2100');
    expect(calls).toContain('/api/repos/example-org%2Faxle/issues/2400');
    expect(calls).toContain('/api/repos/example-org%2Faxle/issues/1999');
    expect(model.issueLookupNotice).toBeNull();
    expect(JSON.stringify(model)).not.toContain('SECRET SUMMARY');
    expect(JSON.stringify(model)).not.toContain('SECRET EVIDENCE');
  });

  it('degrades cleanly when /api/repos is forbidden or unavailable (viewer/offline)', async () => {
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/requests') return json(SUPPORT_REQUESTS);
      if (u.pathname === '/api/repos') return json({ error: 'scope repos:read required' }, 403);
      return json({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadSupport({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_test',
      fetchImpl,
      now: NOW,
    });

    expect(model.tickets.ok).toBe(true);
    if (!model.tickets.ok) throw new Error(model.tickets.notice);
    expect(model.tickets.data.metrics.open).toBe(3);
    expect(model.tickets.data.metrics.linkedIssueCount).toBe(4);
    expect(model.tickets.data.metrics.unresolvedIssueCount).toBe(4);
    expect(model.issueLookupNotice).toMatch(/repos:read/);
  });

  it('does not fan out per-issue reads when the batch platform issues route fails', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      calls.push(u.pathname);
      if (u.pathname === '/api/requests') return json(SUPPORT_REQUESTS);
      if (u.pathname === '/api/repos') {
        return json({
          repos: [{ repo: 'example-org/axle', name: 'axle' }],
          hubContext: { platformRepo: 'example-org/axle', issueFrom: 'hub' },
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues') {
        return json({ error: 'GitHub unavailable', reason: 'rate limit' }, 503);
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadSupport({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_test',
      fetchImpl,
      now: NOW,
    });
    expect(model.tickets.ok).toBe(true);
    expect(model.issueLookupNotice).toMatch(/rate limit/);
    expect(calls.filter((p) => p.includes('/issues/'))).toEqual([]);
  });

  it('returns an error result when /api/requests fails', async () => {
    const fetchImpl = (async () =>
      json({ error: 'scope requests:read required' }, 403)) as unknown as typeof fetch;
    const model = await loadSupport({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_test',
      fetchImpl,
      now: NOW,
    });
    expect(model.tickets).toMatchObject({
      ok: false,
      status: 403,
      notice: 'Not available: the Pulse token lacks `requests:read`.',
    });
  });

  it('filters rows accurately across every filter tab', async () => {
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/requests') return json(SUPPORT_REQUESTS);
      if (u.pathname === '/api/repos') {
        return json({
          repos: [{ repo: 'example-org/axle', name: 'axle' }],
          hubContext: { platformRepo: 'example-org/axle', issueFrom: 'hub' },
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues') {
        return json({
          issues: [
            { number: 2332, state: 'open' },
            { number: 2100, state: 'open' },
            { number: 2400, state: 'open' },
          ],
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues/1999') {
        return json({ number: 1999, state: 'closed' });
      }
      return json({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadSupport({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_test',
      fetchImpl,
      now: NOW,
    });
    if (!model.tickets.ok) throw new Error(model.tickets.notice);
    const rows = model.tickets.data.rows;
    expect(parseSupportFilter(undefined)).toBe('all');
    expect(parseSupportFilter('bogus')).toBe('all');
    expect(parseSupportFilter('unanswered')).toBe('unanswered');
    expect(filterSupportRows(rows, 'all')).toHaveLength(6);
    expect(filterSupportRows(rows, 'open').map((r) => r.id)).toEqual([
      'tkt-needs-human-0001',
      'tkt-unanswered-0002',
      'tkt-awaiting-hub-0003',
    ]);
    expect(filterSupportRows(rows, 'needs-human').map((r) => r.id)).toEqual([
      'tkt-needs-human-0001',
    ]);
    expect(filterSupportRows(rows, 'unanswered').map((r) => r.id)).toEqual([
      'tkt-unanswered-0002',
      'tkt-awaiting-hub-0003',
    ]);
    expect(filterSupportRows(rows, 'escalated').map((r) => r.id)).toEqual([
      'tkt-needs-human-0001',
      'tkt-awaiting-hub-0003',
      'tkt-closed-tracked-0004',
    ]);
    expect(filterSupportRows(rows, 'closed')).toHaveLength(3);
  });
});
