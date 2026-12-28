import { describe, expect, it } from 'vitest';
import { NOT_CONFIGURED } from '../control-api';
import type { FleetStatus } from '../fleet';
import type { FleetSpend } from '../spend';
import { SPEND_ROWS_PATH } from '../spend-trends';
import {
  fleetTile,
  loadToday,
  plainNotice,
  projectsTile,
  STALE_HOURS,
  spendTile,
  todaySubtitle,
} from '../today';
import {
  FLEET_PROJECTS,
  FLEET_SPEND,
  FLEET_STATUS,
  json,
  LLM_KEYS,
  NOW,
  REQUESTS,
  spendRows30d,
  stubFetch,
} from './fixtures';

const ALL = (): [string, () => Response][] => [
  ['/api/fleet/status', () => json(FLEET_STATUS)],
  ['/api/fleet/spend', () => json(FLEET_SPEND)],
  ['/api/llm/keys', () => json(LLM_KEYS)],
  ['/api/fleet/projects', () => json(FLEET_PROJECTS)],
  ['/api/requests?status=needs-human', () => json(REQUESTS)],
  ['/api/requests?kind=support', () => json(REQUESTS)],
  ['/api/reviews', () => json([])],
  ['/api/runners', () => json([])],
  [
    '/api/tenants/example/breakglass',
    () => json([{ id: 'bg1', slug: 'brightwire', status: 'active' }]),
  ],
  ['/api/tenants', () => json([{ slug: 'example' }])],
];

describe('loadToday (full)', () => {
  it('reads every loader in parallel and summarises each tile', async () => {
    const { opts, calls } = stubFetch(ALL());
    const m = await loadToday({ ...opts, now: NOW, admin: true });
    expect(m.now).toBe(NOW);
    expect(m.waiting.needsHuman).toEqual({
      ok: true,
      data: {
        count: 2,
        oldestHours: 48,
        top: [
          { id: 'req-old-0002', slug: 'tenant-a-energy', kind: 'site-publish', ageHours: 48 },
          { id: 'req-new-0001', slug: 'brightwire', kind: 'budget', ageHours: 2 },
        ],
      },
    });
    expect(m.waiting.breakglass).toEqual({ ok: true, data: { open: 1 } });
    expect(m.waiting.tickets).toEqual({ ok: true, data: { open: 1, oldestOpenHours: 72 } });
    expect(m.fleet.ok && m.fleet.data).toMatchObject({
      total: 1,
      healthy: 0,
      problems: [
        {
          slug: 'tenant-a-energy',
          reasons: ['drifted (skills)', 'Argo degraded', 'Argo out of sync'],
        },
      ],
      hubProblems: [{ component: 'llm-proxy', reasons: ['probe failing'] }],
      partial: null,
    });
    expect(m.spend).toEqual({
      ok: true,
      data: {
        spend24h: 46.5,
        spend7d: null,
        mtd: null,
        projectedMonthEnd: null,
        monthNote: null,
        hardStop: ['tenant-a-energy'],
        softAlert: ['brightwire'],
        unknown: [],
        partial: null,
      },
    });
    expect(m.projects).toEqual({
      ok: true,
      data: { stalled: 1, waitingOnHuman: 2, overCap: 0, boards: 1, tenantsUnavailable: 1 },
    });
    expect(calls.filter((c) => c.startsWith('/api/fleet/spend'))).toEqual([
      '/api/fleet/spend?since=24h',
    ]);
  });
});

describe('loadToday (empty)', () => {
  it('has nothing waiting and an all-healthy fleet', async () => {
    const healthy = {
      ...FLEET_STATUS,
      tenants: [
        {
          slug: 'brightwire',
          status: 'active',
          pack: { drift: false },
          chart: { drift: false },
          telemetry: { ageSeconds: 60, health: 'healthy', drift: false, expectedDrift: false },
          argo: { sync: 'Synced', health: 'Healthy' },
        },
        { slug: 'old-one', status: 'retired', telemetry: null },
      ],
      hub: [
        {
          component: 'control-api',
          argo: { name: 'axle-control-api', sync: 'Synced', health: 'Healthy' },
          probe: { ok: true },
        },
      ],
    };
    const { opts } = stubFetch([
      ['/api/fleet/status', () => json(healthy)],
      ['/api/fleet/spend', () => json({ tenants: [] })],
      ['/api/llm/keys', () => json({ keys: [] })],
      ['/api/fleet/projects', () => json({ tenants: [] })],
      ['/api/requests', () => json([])],
      ['/api/reviews', () => json([])],
      ['/api/runners', () => json([])],
      ['/api/tenants', () => json([])],
    ]);
    const m = await loadToday({ ...opts, now: NOW });
    expect(m.waiting.needsHuman).toEqual({
      ok: true,
      data: { count: 0, oldestHours: null, top: [] },
    });
    expect(m.waiting.breakglass).toEqual({ ok: true, data: { open: 0 } });
    expect(m.waiting.tickets).toEqual({ ok: true, data: { open: 0, oldestOpenHours: null } });
    expect(m.fleet).toEqual({
      ok: true,
      data: { total: 1, healthy: 1, problems: [], hubProblems: [], partial: null },
    });
    expect(m.spend).toEqual({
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
    });
    expect(m.projects).toEqual({
      ok: true,
      data: { stalled: 0, waitingOnHuman: 0, overCap: 0, boards: 0, tenantsUnavailable: 0 },
    });
  });
});

describe('loadToday (unavailable)', () => {
  it('gives every tile a plain-language notice, never a scope name', async () => {
    const { opts } = stubFetch([['/api', () => json({ error: 'scope fleet:read required' }, 403)]]);
    const m = await loadToday({ ...opts, now: NOW, admin: false });
    const notices = [
      m.waiting.needsHuman,
      m.waiting.breakglass,
      m.waiting.tickets,
      m.fleet,
      m.spend,
      m.projects,
    ].map((t) => (t.ok ? 'OK' : t.notice));
    expect(notices).toEqual([
      'Requests unavailable — sign in as a hub admin.',
      'Break-glass windows unavailable — sign in as a hub admin.',
      'Support tickets unavailable — sign in as a hub admin.',
      'Fleet health unavailable — sign in as a hub admin, or check the Control API.',
      'Spend unavailable — sign in as a hub admin.',
      'Projects unavailable — sign in as a hub admin.',
    ]);
    for (const n of notices) expect(n).not.toMatch(/:read|`/);
  });

  it("says 'not configured' without a Control API", async () => {
    const m = await loadToday({ baseUrl: '', token: '', now: NOW });
    expect(!m.spend.ok && m.spend.notice).toBe(
      'Spend unavailable — the hub Control API is not configured for Pulse.',
    );
  });
});

describe('tile rules', () => {
  it('plainNotice words each failure for the caller', () => {
    expect(plainNotice('Spend', { status: 403, notice: 'x' }, true)).toBe(
      'Spend unavailable — your hub sign-in was not accepted. Sign in again.',
    );
    expect(plainNotice('Spend', { status: 0, notice: NOT_CONFIGURED }, false)).toMatch(
      /not configured/,
    );
    expect(
      plainNotice(
        'Spend',
        { status: 0, notice: 'Not available: the Control API did not answer.' },
        false,
      ),
    ).toBe('Spend unavailable — the Control API did not answer.');
    expect(plainNotice('Spend', { status: 404, notice: 'x' }, false)).toMatch(
      /does not offer this yet/,
    );
    expect(plainNotice('Spend', { status: 503, notice: 'x' }, false)).toBe(
      'Spend unavailable right now (the Control API answered 503).',
    );
  });

  it('flags down, stale and never-reported tenants', () => {
    const status: FleetStatus = {
      tenants: [
        { slug: 'down-one', telemetry: { ageSeconds: 60, health: 'down' } },
        {
          slug: 'stale-one',
          telemetry: { ageSeconds: (STALE_HOURS + 1) * 3600, health: 'healthy' },
        },
        { slug: 'silent-one', telemetry: null },
      ],
      hub: [],
    };
    const t = fleetTile({ source: 'status', status }, true, NOW);
    expect(t.ok && t.data.problems).toEqual([
      { slug: 'down-one', reasons: ['down'] },
      { slug: 'stale-one', reasons: ['telemetry stale'] },
      { slug: 'silent-one', reasons: ['never reported'] },
    ]);
    expect(t.ok && t.data.healthy).toBe(0);
  });

  it('uses the basic fleet view when the full status is refused, and says what is missing', () => {
    const t = fleetTile(
      {
        source: 'basic',
        notice: 'x',
        rows: [
          {
            slug: 'ok-one',
            name: 'OK',
            profile: 's',
            packVersion: '1',
            health: 'healthy',
            drift: false,
            reportedAt: new Date(NOW - 600_000).toISOString(),
          },
          {
            slug: 'bad-one',
            name: 'Bad',
            profile: 's',
            packVersion: '1',
            health: 'unknown',
            drift: null,
            reportedAt: null,
            telemetryError: 'Telemetry unavailable',
          },
        ],
      },
      false,
      NOW,
    );
    expect(t.ok && t.data).toMatchObject({
      total: 2,
      healthy: 1,
      problems: [{ slug: 'bad-one', reasons: ['telemetry unavailable'] }],
    });
    expect(t.ok && t.data.partial).toMatch(/Argo, pins and hub components are not shown/);
  });

  it("spend: keeps the 24 h total when 7 d fails, lists 'unknown' budget states when the loader reports them", () => {
    const ok = (data: unknown) => ({
      window: '24h' as const,
      spend: { ok: true as const, data: data as FleetSpend },
      hubKeys: { ok: true as const, data: [] },
    });
    const refused = {
      window: '7d' as const,
      spend: { ok: false as const, status: 503, notice: 'x' },
      hubKeys: { ok: true as const, data: [] },
    };
    const t = spendTile(ok(FLEET_SPEND), refused, true);
    expect(t.ok && t.data).toMatchObject({
      spend24h: 46.5,
      spend7d: null,
      partial: 'The 7 d total is unavailable.',
    });
    // A tenant whose budget the Control API reports with no flags at all stays out of the alert lists.
    const unknownish = { tenants: [{ slug: 'x-tenant', spendUsd: 1, budget: null }] };
    const u = spendTile(ok(unknownish), ok(unknownish), true);
    expect(u.ok && u.data).toMatchObject({ hardStop: [], softAlert: [], spend7d: 1 });
  });

  it('projects: sums stalled, waiting and over-cap boards', () => {
    const t = projectsTile(
      {
        ok: true,
        data: {
          tenants: [
            {
              slug: 'a-tenant',
              boards: [
                { boardId: '1', stalled: 2, waitingOnHuman: 1, overCap: true },
                { boardId: '2', stalled: 1, overCap: true },
              ],
            },
          ],
        },
      },
      true,
    );
    expect(t).toEqual({
      ok: true,
      data: { stalled: 3, waitingOnHuman: 1, overCap: 2, boards: 2, tenantsUnavailable: 0 },
    });
  });
});

describe('loadToday month to date (HP19)', () => {
  const routes = (spend: unknown, rows: () => Response): [string, () => Response][] => [
    [SPEND_ROWS_PATH, rows],
    ['/api/fleet/spend?since=24h', () => json(spend)],
    ...ALL().filter(([p]) => p !== '/api/fleet/spend'),
  ];

  it('adds month to date and the projection from one 30 d rows read when the 24 h answer is from the daily aggregates', async () => {
    const { opts, calls } = stubFetch(
      routes({ ...FLEET_SPEND, source: 'aggregate' }, () => json(spendRows30d())),
    );
    const m = await loadToday({ ...opts, now: NOW, admin: true });
    expect(m.spend.ok && m.spend.data).toMatchObject({
      spend24h: 46.5,
      mtd: 306,
      projectedMonthEnd: 1606.5,
      monthNote: null,
    });
    expect(calls.filter((c) => c.startsWith('/api/fleet/spend'))).toEqual([
      '/api/fleet/spend?since=24h',
      SPEND_ROWS_PATH,
    ]);
  });

  it('skips the 30 d read on the spend-log fallback (a 30-day log walk), with a note', async () => {
    const { opts, calls } = stubFetch(
      routes({ ...FLEET_SPEND, source: 'spend-logs' }, () => json(spendRows30d())),
    );
    const m = await loadToday({ ...opts, now: NOW, admin: true });
    expect(m.spend.ok && m.spend.data).toMatchObject({
      mtd: null,
      projectedMonthEnd: null,
      monthNote: 'Month to date is skipped while LiteLLM daily aggregates are unavailable.',
    });
    expect(calls).not.toContain(SPEND_ROWS_PATH);
  });

  it('a failed or malformed rows read keeps the 24 h tile and says month to date is unavailable', async () => {
    for (const rows of [() => json({ error: 'boom' }, 503), () => json({ tenants: [] })]) {
      const { opts } = stubFetch(routes({ ...FLEET_SPEND, source: 'aggregate' }, rows));
      const m = await loadToday({ ...opts, now: NOW, admin: true });
      expect(m.spend.ok && m.spend.data).toMatchObject({
        spend24h: 46.5,
        mtd: null,
        monthNote: 'Month to date is unavailable right now.',
      });
    }
  });

  it('on the 31st of a long month, month to date says where it counts from', async () => {
    const { opts } = stubFetch(
      routes({ ...FLEET_SPEND, source: 'aggregate' }, () => json(spendRows30d())),
    );
    const m = await loadToday({ ...opts, now: Date.parse('2026-10-31T12:00:00Z'), admin: true });
    expect(m.spend.ok && m.spend.data.monthNote).toBe('Month to date counts from 2026-10-02.');
  });
});

describe('loadToday (module-aware)', () => {
  it('fetches only fleet and spend when queue and projects are disabled', async () => {
    const { opts, calls } = stubFetch(ALL());
    const m = await loadToday({
      ...opts,
      now: NOW,
      admin: true,
      enabledModules: ['fleet', 'spend', 'hub-admin'],
    });
    expect(m.enabledModules).toEqual(['fleet', 'spend', 'hub-admin']);
    expect(m.fleet.ok).toBe(true);
    expect(m.spend.ok).toBe(true);
    expect(calls.some((c) => c.startsWith('/api/fleet/status'))).toBe(true);
    expect(calls.some((c) => c.startsWith('/api/fleet/spend'))).toBe(true);
    expect(calls.some((c) => c.startsWith('/api/requests'))).toBe(false);
    expect(calls.some((c) => c.startsWith('/api/reviews'))).toBe(false);
    expect(calls.some((c) => c.startsWith('/api/runners'))).toBe(false);
    expect(calls.some((c) => c.startsWith('/api/tenants'))).toBe(false);
    expect(calls.some((c) => c.startsWith('/api/fleet/projects'))).toBe(false);
  });

  it('fetches only queue and projects when fleet and spend are disabled', async () => {
    const { opts, calls } = stubFetch(ALL());
    const m = await loadToday({
      ...opts,
      now: NOW,
      admin: true,
      enabledModules: ['queue', 'projects'],
    });
    expect(m.waiting.needsHuman.ok).toBe(true);
    expect(m.projects.ok).toBe(true);
    expect(calls.some((c) => c.startsWith('/api/requests'))).toBe(true);
    expect(calls.some((c) => c.startsWith('/api/fleet/projects'))).toBe(true);
    expect(calls.some((c) => c.startsWith('/api/fleet/status'))).toBe(false);
    expect(calls.some((c) => c.startsWith('/api/fleet/spend'))).toBe(false);
  });

  it('fetches nothing when enabledModules is empty', async () => {
    const { opts, calls } = stubFetch(ALL());
    const m = await loadToday({ ...opts, now: NOW, admin: true, enabledModules: [] });
    expect(m.enabledModules).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('builds generic subtitles matching the enabled modules', () => {
    expect(todaySubtitle()).toBe('What is waiting on you, fleet health and cost at a glance.');
    expect(todaySubtitle(['fleet', 'spend', 'hub-admin'])).toBe(
      'Fleet health and cost at a glance.',
    );
    expect(todaySubtitle(['fleet'])).toBe('Fleet health at a glance.');
    expect(todaySubtitle(['queue', 'fleet', 'spend', 'projects'])).toBe(
      'What is waiting on you, fleet health and cost at a glance.',
    );
    expect(todaySubtitle(['hub-admin'])).toBe('Hub operations at a glance.');
  });
});
