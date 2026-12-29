import { describe, expect, it } from 'vitest';
import {
  classifyResponse,
  deduplicateSupportTickets,
  filterSupportRows,
  formatDurationMs,
  formatEscalationPercent,
  isNeedsAdminListName,
  loadSupportOverview,
  normalizeOverviewTicket,
  parseSupportFilter,
  parseTrackingRef,
} from '../support';
import { json, NOW } from './fixtures';

const HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.sig';

const OVERVIEW_FIXTURE = {
  generatedAt: '2026-10-06T12:00:00Z',
  truncated: false,
  platformRepo: 'example-org/axle',
  kpis: {
    openCount: 4,
    awaitingAdminApproval: 2,
    inProgressCount: 1,
    resolvedCount: 2,
    escalatedCount: 2,
    timeToFirstResponseMs: { median: 420_000, p95: 1_800_000, sample: 5 },
    timeToResolutionMs: { median: 5_400_000, p95: 28_800_000, sample: 2 },
    resolutionVolume: { autoResolved: 1, adminApproved: 1, other: 0 },
    escalationRate: { escalated: 2, total: 6, ratio: 0.3333 },
  },
  tickets: [
    {
      id: 'tkt-needs-admin-0001',
      slug: 'acme',
      kind: 'support',
      status: 'needs-human',
      queueState: 'needs-admin',
      legacyListName: 'Needs Human',
      category: 'platform-bug',
      severity: 'critical',
      createdAt: '2026-10-02T12:00:00Z',
      updatedAt: '2026-10-06T10:00:00Z',
      firstHubResponseAt: '2026-10-02T12:07:00Z',
      resolvedAt: null,
      resolutionSource: null,
      escalated: true,
      escalationReason: 'open_github_issue',
      commentCount: 2,
      lastCommentAt: '2026-10-06T10:00:00Z',
      lastCommentBy: 'hub-agent:main',
      outcome: 'Waiting on a hub admin decision.',
      closeReason: null,
      trackingRef: 'https://github.com/example-org/axle/issues/2332?tab=readme#top',
      cardRef: {
        boardId: 'b1',
        cardId: 'c1',
        listName: 'Needs Admin',
        url: 'https://boards.example.test/cards/c1',
      },
      summary: 'SECRET CUSTOMER SUMMARY 1',
      evidence: 'SECRET EVIDENCE BODY 1',
      pendingApproval: {
        approvalId: 'req:tkt-needs-admin-0001',
        targetKind: 'request',
        targetId: 'tkt-needs-admin-0001',
        requestId: 'tkt-needs-admin-0001',
        action: 'support.resolve',
        riskTier: 'low',
        tierCode: 'T1',
        requiresConfirmationStep: false,
        scope: { tenant: 'acme', resource: 'request:tkt-needs-admin-0001', target: 'support' },
        summary: 'Approve routine support disposition for acme',
        payloadHash: 'sha256:1111222233334444',
        expiresAt: '2026-10-07T12:00:00Z',
        surfaceOrigin: 'control-api',
      },
    },
    // Duplicate of the same ticket ID appearing via legacy list; must be deduplicated cleanly.
    {
      id: 'tkt-needs-admin-0001',
      slug: 'acme',
      kind: 'support',
      status: 'needs-human',
      queueState: 'needs-admin',
      legacyListName: 'Human Review',
      category: 'platform-bug',
      severity: 'critical',
      createdAt: '2026-10-02T12:00:00Z',
      updatedAt: '2026-10-06T10:00:00Z',
      commentCount: 2,
      lastCommentAt: '2026-10-06T10:00:00Z',
      lastCommentBy: 'hub-agent:main',
      outcome: 'Waiting on a hub admin decision.',
      trackingRef: 'https://github.com/example-org/axle/issues/2332',
      cardRef: {
        boardId: 'b1',
        cardId: 'c1',
        listName: 'Human Review',
        url: 'javascript:alert(1)',
      },
    },
    {
      id: 'tkt-legacy-list-0002',
      slug: 'tenant-a',
      kind: 'support',
      status: 'open',
      legacyListName: 'Needs Human',
      category: 'access',
      severity: 'high',
      createdAt: '2026-10-03T12:00:00Z',
      updatedAt: '2026-10-05T12:00:00Z',
      commentCount: 1,
      lastCommentAt: '2026-10-05T12:00:00Z',
      lastCommentBy: 'spoke:tenant-a:main',
      outcome: 'Pending admin review.',
      cardRef: {
        boardId: 'b1',
        cardId: 'c2',
        listName: 'Human Review',
        url: 'http://insecure.example.test/card',
      },
      pendingApproval: {
        approvalId: 'req:tkt-legacy-list-0002',
        action: 'access.grant',
        riskTier: 'human-only',
        tierCode: 'T3_VERIFIED',
        requiresConfirmationStep: true,
        scope: { tenant: 'tenant-a', resource: 'request:tkt-legacy-list-0002' },
        summary: 'Approve access change',
        payloadHash: 'sha256:aaaa1111bbbb2222',
        expiresAt: '2026-10-07T12:00:00Z',
      },
    },
    {
      id: 'tkt-in-progress-0003',
      slug: 'tenant-b',
      kind: 'support',
      status: 'in-progress',
      queueState: 'in-progress',
      category: 'health',
      severity: 'medium',
      createdAt: '2026-10-04T12:00:00Z',
      updatedAt: '2026-10-06T08:00:00Z',
      firstHubResponseAt: '2026-10-04T12:05:00Z',
      commentCount: 1,
      lastCommentAt: '2026-10-06T08:00:00Z',
      lastCommentBy: 'hub-agent:support',
      outcome: 'Hub agent investigating.',
      trackingRef: 'https://github.com/example-org/axle/issues/2400',
    },
    {
      id: 'tkt-open-new-0004',
      slug: 'tenant-c',
      kind: 'support',
      status: 'open',
      queueState: 'open',
      category: 'ops',
      severity: 'warning',
      createdAt: '2026-10-05T12:00:00Z',
      updatedAt: '2026-10-05T12:00:00Z',
      commentCount: 0,
      outcome: 'Open.',
      summary: 'SECRET PROMPT BODY NEVER RENDER',
    },
    {
      id: 'tkt-resolved-auto-0005',
      slug: 'acme',
      kind: 'support',
      status: 'closed',
      queueState: 'resolved',
      category: 'skill-bug',
      severity: 'info',
      createdAt: '2026-10-01T12:00:00Z',
      updatedAt: '2026-10-01T13:30:00Z',
      resolvedAt: '2026-10-01T13:30:00Z',
      resolutionSource: 'auto',
      escalated: false,
      commentCount: 2,
      lastCommentAt: '2026-10-01T13:30:00Z',
      lastCommentBy: 'hub-agent:support',
      outcome: 'Resolved automatically.',
      trackingRef: 'https://github.com/example-org/axle/issues/1999',
    },
    {
      id: 'tkt-resolved-admin-0006',
      slug: 'tenant-d',
      kind: 'support',
      status: 'applied',
      queueState: 'resolved',
      category: 'access',
      severity: 'low',
      createdAt: '2026-10-01T10:00:00Z',
      updatedAt: '2026-10-01T11:00:00Z',
      resolvedAt: '2026-10-01T11:00:00Z',
      resolutionSource: 'admin',
      escalated: true,
      escalationReason: 'hard_limit:secret',
      commentCount: 1,
      lastCommentAt: '2026-10-01T11:00:00Z',
      lastCommentBy: 'human:admin@example.test',
      outcome: 'Approved by hub admin.',
      trackingRef: 'javascript:alert(1)',
    },
  ],
};

describe('parseSupportFilter and dual-name recognition (#95)', () => {
  it('accepts canonical and legacy filter aliases', () => {
    expect(parseSupportFilter(undefined)).toBe('all');
    expect(parseSupportFilter('bogus')).toBe('all');
    expect(parseSupportFilter('open')).toBe('open');
    expect(parseSupportFilter('in-progress')).toBe('in-progress');
    expect(parseSupportFilter('in_progress')).toBe('in-progress');
    expect(parseSupportFilter('needs-admin')).toBe('needs-admin');
    expect(parseSupportFilter('needs_admin')).toBe('needs-admin');
    expect(parseSupportFilter('needs-human')).toBe('needs-admin');
    expect(parseSupportFilter('needs_human')).toBe('needs-admin');
    expect(parseSupportFilter('human-review')).toBe('needs-admin');
    expect(parseSupportFilter('resolved')).toBe('resolved');
    expect(parseSupportFilter('closed')).toBe('resolved');
    expect(parseSupportFilter('escalated')).toBe('escalated');
  });

  it('dual-recognizes Needs Admin, Needs Human, Human Review, and Admin Review list names', () => {
    for (const name of [
      'Needs Admin',
      'Needs Human',
      'Human Review',
      'Admin Review',
      'needs-human',
    ]) {
      expect(isNeedsAdminListName(name), name).toBe(true);
    }
    expect(isNeedsAdminListName('In Progress')).toBe(false);
    expect(isNeedsAdminListName(null)).toBe(false);
  });
});

describe('formatDurationMs and formatEscalationPercent', () => {
  it('formats durations cleanly across seconds, minutes, hours, and days', () => {
    expect(formatDurationMs(null)).toBe('—');
    expect(formatDurationMs(-5)).toBe('—');
    expect(formatDurationMs(0)).toBe('0 s');
    expect(formatDurationMs(45_000)).toBe('45 s');
    expect(formatDurationMs(420_000)).toBe('7 m');
    expect(formatDurationMs(5_400_000)).toBe('1.5 h');
    expect(formatDurationMs(36_000_000)).toBe('10 h');
    expect(formatDurationMs(3 * 86_400_000)).toBe('3 d');
  });

  it('formats escalation rate percentages cleanly', () => {
    expect(formatEscalationPercent({ escalated: 4, total: 52, ratio: 0.0769 })).toBe('7.7%');
    expect(formatEscalationPercent({ escalated: 0, total: 0, ratio: null })).toBe('—');
  });
});

describe('parseTrackingRef safe GitHub URL validation', () => {
  it('accepts canonical GitHub issue/PR URLs and shorthand while rejecting unsafe protocols', () => {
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
    expect(parseTrackingRef('#42', 'example-org/axle').linkedIssue?.url).toBe(
      'https://github.com/example-org/axle/issues/42',
    );
    expect(parseTrackingRef('#42', null).linkedIssue?.url).toBeNull();
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://github.com/example-org/axle/issues/1',
      'https://evil.example/example-org/axle/issues/1',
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
    expect(classifyResponse(1, 'human:ops@example.test')).toBe('hub-admin');
    expect(classifyResponse(1, 'spoke:acme:main')).toBe('awaiting-hub');
  });
});

describe('loadSupportOverview (#95)', () => {
  it('requires a human token (never falls back to service token)', async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return json(OVERVIEW_FIXTURE);
    }) as unknown as typeof fetch;

    const res = await loadSupportOverview({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_service',
      humanToken: null,
      fetchImpl,
      now: NOW,
    });
    expect(called).toBe(false);
    expect(res.overview).toMatchObject({ ok: false, status: 401 });
  });

  it('deduplicates dual-named tickets, normalizes all 6 KPIs, validates URLs, strips G3-forbidden fields, and enriches GitHub issues', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      calls.push(u.pathname + u.search);
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      expect(auth).toBe(`Bearer ${HUMAN_TOKEN}`);
      if (u.pathname === '/api/hub/support/overview') return json(OVERVIEW_FIXTURE);
      if (u.pathname === '/api/repos') {
        return json({
          repos: [{ repo: 'example-org/axle' }],
          hubContext: { platformRepo: 'example-org/axle', issueFrom: 'hub' },
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues') {
        return json({
          issues: [
            { number: 2332, state: 'open', title: 'Support dashboard' },
            { number: 2400, state: 'open', title: 'Health check issue' },
          ],
        });
      }
      if (u.pathname === '/api/repos/example-org%2Faxle/issues/1999') {
        return json({ number: 1999, state: 'closed', title: 'Old issue' });
      }
      return json({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadSupportOverview({
      baseUrl: 'http://control-api:8080',
      humanToken: HUMAN_TOKEN,
      fetchImpl,
      now: NOW,
    });

    expect(model.overview.ok).toBe(true);
    if (!model.overview.ok) throw new Error(model.overview.notice);

    const { rows, kpis } = model.overview.data;
    // 7 raw rows with 1 duplicate id -> 6 deduplicated rows.
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.id === 'tkt-needs-admin-0001')).toHaveLength(1);

    // G3 strict allowlist: never retain raw summaries, evidence, or prompt text.
    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain('SECRET CUSTOMER SUMMARY');
    expect(serialized).not.toContain('SECRET EVIDENCE BODY');
    expect(serialized).not.toContain('SECRET PROMPT BODY');

    // Card URLs validated https:// only.
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['tkt-needs-admin-0001'].cardRef?.url).toBe('https://boards.example.test/cards/c1');
    expect(byId['tkt-legacy-list-0002'].cardRef?.url).toBeNull();
    expect(byId['tkt-resolved-admin-0006'].linkedIssue).toBeNull();

    // All 5 queue views + All filter cleanly.
    expect(filterSupportRows(rows, 'all')).toHaveLength(6);
    expect(filterSupportRows(rows, 'open')).toHaveLength(4);
    expect(filterSupportRows(rows, 'in-progress').map((r) => r.id)).toEqual([
      'tkt-in-progress-0003',
    ]);
    expect(filterSupportRows(rows, 'needs-admin').map((r) => r.id)).toEqual([
      'tkt-needs-admin-0001',
      'tkt-legacy-list-0002',
    ]);
    expect(filterSupportRows(rows, 'resolved').map((r) => r.id)).toEqual([
      'tkt-resolved-auto-0005',
      'tkt-resolved-admin-0006',
    ]);
    expect(filterSupportRows(rows, 'escalated').map((r) => r.id)).toContain('tkt-needs-admin-0001');
    expect(filterSupportRows(rows, 'escalated').map((r) => r.id)).toContain(
      'tkt-resolved-admin-0006',
    );

    // Live KPIs preserved cleanly.
    expect(kpis).toEqual({
      openCount: 4,
      awaitingAdminApproval: 2,
      inProgressCount: 1,
      resolvedCount: 2,
      escalatedCount: 2,
      timeToFirstResponseMs: { median: 420_000, p95: 1_800_000, sample: 5 },
      timeToResolutionMs: { median: 5_400_000, p95: 28_800_000, sample: 2 },
      resolutionVolume: { autoResolved: 1, adminApproved: 1, other: 0 },
      escalationRate: { escalated: 2, total: 6, ratio: 0.3333 },
    });

    // GitHub issue states resolved cleanly.
    expect(byId['tkt-needs-admin-0001'].linkedIssue?.state).toBe('open');
    expect(byId['tkt-resolved-auto-0005'].linkedIssue?.state).toBe('closed');
    expect(model.issueLookupNotice).toBeNull();
    expect(calls[0]).toBe('/api/hub/support/overview?limit=500');
  });

  it('degrades GitHub issue lookup independently without failing the overview', async () => {
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/hub/support/overview') return json(OVERVIEW_FIXTURE);
      if (u.pathname === '/api/repos') return json({ error: 'GitHub rate limit' }, 503);
      return json({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const model = await loadSupportOverview({
      baseUrl: 'http://control-api:8080',
      humanToken: HUMAN_TOKEN,
      fetchImpl,
      now: NOW,
    });
    expect(model.overview.ok).toBe(true);
    expect(model.issueLookupNotice).toMatch(/GitHub rate limit/);
  });

  it('normalizes and deduplicates mixed legacy/canonical entries safely', () => {
    const a = normalizeOverviewTicket(
      { id: 'dup-1', slug: 'acme', status: 'open', legacyListName: 'Needs Human' },
      null,
      NOW,
    );
    const b = normalizeOverviewTicket(
      { id: 'dup-1', slug: 'acme', status: 'needs-human', queueState: 'needs-admin' },
      null,
      NOW,
    );
    if (!a || !b) throw new Error('expected normalized tickets');
    const merged = deduplicateSupportTickets([a, b]);
    expect(merged).toHaveLength(1);
    expect(merged[0].queueState).toBe('needs-admin');
  });
});
