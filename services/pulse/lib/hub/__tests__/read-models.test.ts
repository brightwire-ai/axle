import { describe, expect, it } from 'vitest';
import type { ControlApiRequest } from '@/lib/control-api-types';
import { hubClient, NOT_CONFIGURED, NOT_ROUTED } from '../control-api';
import { loadFleet } from '../fleet';
import { loadProjects } from '../projects';
import { loadQueue, ticketRows } from '../queue';
import { hubKeyRows, loadSpend, parseSpendWindow, spendState } from '../spend';
import {
  FLEET_PROJECTS,
  FLEET_SPEND,
  FLEET_STATUS,
  json,
  LLM_KEYS,
  NOW,
  REQUESTS,
  REVIEWS,
  RUNNERS,
  stubFetch,
} from './fixtures';

const refused = (scope: string) => () => json({ error: `scope ${scope} required` }, 403);

describe('hub Control API client', () => {
  it('turns every failure into a notice instead of throwing', async () => {
    const { opts } = stubFetch([
      ['/api/tenants', () => json({ error: 'bad token' }, 401)],
      ['/api/fleet/status', refused('fleet:read')],
      [
        '/api/fleet/spend',
        () => json({ error: 'fleet spend unavailable', reason: 'LITELLM_SPEND_KEY not set' }, 503),
      ],
      ['/api/fleet/projects', () => new Response('<html>', { status: 500 })],
    ]);
    const c = hubClient(opts);
    expect(await c.read('/api/tenants')).toMatchObject({
      ok: false,
      status: 401,
      notice: expect.stringMatching(/rejected the Pulse token/),
    });
    expect(await c.read('/api/fleet/status', { scope: 'fleet:read' })).toMatchObject({
      ok: false,
      status: 403,
      notice: 'Not available: the Pulse token lacks `fleet:read`.',
    });
    expect(await c.read('/api/fleet/spend?since=24h')).toMatchObject({
      ok: false,
      status: 503,
      notice: 'Not available: LITELLM_SPEND_KEY not set (503).',
    });
    expect(await c.read('/api/fleet/projects')).toMatchObject({ ok: false, status: 500 });
    expect(await c.read('/api/llm/keys')).toMatchObject({ ok: false, status: 404 });
    expect(await c.read('/api/not-routed')).toEqual({ ok: false, status: 0, notice: NOT_ROUTED });
    expect(await hubClient({ baseUrl: 'http://x', token: '' }).read('/api/tenants')).toEqual({
      ok: false,
      status: 0,
      notice: NOT_CONFIGURED,
    });
    const down = hubClient({
      ...opts,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(await down.read('/api/tenants')).toMatchObject({
      ok: false,
      status: 0,
      notice: expect.stringMatching(/did not answer/),
    });
  });
});

describe('fleet model', () => {
  it('prefers GET /api/fleet/status', async () => {
    const { opts, calls } = stubFetch([['/api/fleet/status', () => json(FLEET_STATUS)]]);
    const model = await loadFleet(opts);
    expect(model.source).toBe('status');
    expect(calls).toEqual(['/api/fleet/status']);
  });
  it('falls back to tenants + telemetry when the token lacks fleet:read', async () => {
    const { opts } = stubFetch([
      ['/api/fleet/status', refused('fleet:read')],
      [
        '/api/tenants/canary/telemetry',
        () => json({ latest: { health: 'ok', drift: false, reportedAt: '2026-10-06T11:00:00Z' } }),
      ],
      [
        '/api/tenants',
        () => json([{ slug: 'canary', displayName: 'Canary', profile: 'standard' }]),
      ],
    ]);
    const model = await loadFleet(opts);
    expect(model).toMatchObject({
      source: 'basic',
      notice: 'Not available: the Pulse token lacks `fleet:read`.',
      rows: [{ slug: 'canary', health: 'ok' }],
    });
  });
  it('reports instead of falling back on a rejected token', async () => {
    const { opts } = stubFetch([['/api/fleet/status', () => json({ error: 'x' }, 401)]]);
    expect(await loadFleet(opts)).toMatchObject({ source: 'none' });
  });
});

describe('spend model', () => {
  it('reads the window and folds runner keys into one hub row; tenant keys are not hub keys', async () => {
    const { opts, calls } = stubFetch([
      ['/api/fleet/spend', () => json(FLEET_SPEND)],
      ['/api/llm/keys', () => json(LLM_KEYS)],
    ]);
    const model = await loadSpend('7d', opts);
    expect(calls).toContain('/api/fleet/spend?since=7d');
    expect(model.spend.ok).toBe(true);
    expect(model.hubKeys).toEqual({
      ok: true,
      data: [
        expect.objectContaining({ alias: 'hub-agents', maxBudget: 2000 }),
        expect.objectContaining({ alias: 'reviewer' }),
        expect.objectContaining({ alias: 'runner-* (per-run keys)', count: 2, spend: 2 }),
      ],
    });
    expect(hubKeyRows(LLM_KEYS.keys).some((k) => k.alias.startsWith('tenant-'))).toBe(false);
  });
  it('loads the day series only when asked, after the summary', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname + new URL(url).search;
      calls.push(path);
      if (path.includes('shape=rows'))
        return json([
          {
            tenant: 'brightwire',
            day: '2026-10-05',
            key_alias: 'tenant-example',
            model: 'default',
            persona: 'unattributed',
            spend_usd: 1.25,
            requests: 2,
          },
        ]);
      if (path.startsWith('/api/fleet/spend')) return json(FLEET_SPEND);
      if (path.startsWith('/api/llm/keys')) return json(LLM_KEYS);
      return json({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;
    const opts = { baseUrl: 'http://control-api:8080', token: 'axh_pulse_test', fetchImpl };
    const withSeries = await loadSpend('30d', opts, { series: true });
    expect(calls).toEqual([
      '/api/llm/keys',
      '/api/fleet/spend?since=30d',
      '/api/fleet/spend?since=30d&shape=rows',
    ]);
    expect(withSeries.series).toEqual({
      ok: true,
      data: [expect.objectContaining({ tenant: 'brightwire', model: 'default', spendUsd: 1.25 })],
    });
    calls.length = 0;
    const summary = await loadSpend('24h', opts);
    expect(summary.series).toBeUndefined();
    expect(calls.some((c) => c.includes('shape=rows'))).toBe(false);
    const malformed = await loadSpend(
      '7d',
      {
        ...opts,
        fetchImpl: (async (url: string) => {
          const path = new URL(url).pathname + new URL(url).search;
          if (path.includes('shape=rows')) return json({ tenants: [] });
          if (path.startsWith('/api/fleet/spend')) return json(FLEET_SPEND);
          return json(LLM_KEYS);
        }) as unknown as typeof fetch,
      },
      { series: true },
    );
    expect(malformed.series).toMatchObject({
      ok: false,
      status: 502,
      notice: expect.stringMatching(/malformed/),
    });
  });
  it('budget state follows the Control API flags; unknown windows fall back to 24h', () => {
    expect(spendState(FLEET_SPEND.tenants[0].budget)).toBe('soft-alert');
    expect(spendState(FLEET_SPEND.tenants[1].budget)).toBe('hard-stop');
    expect(spendState(null)).toBe('no-budget');
    expect(parseSpendWindow('30d')).toBe('30d');
    expect(parseSpendWindow('1y')).toBe('24h');
  });
});

describe('queue model', () => {
  const routes = (): [string, () => Response][] => [
    [
      '/api/requests?status=needs-human',
      () => json(REQUESTS.filter((r) => r.status === 'needs-human')),
    ],
    ['/api/requests', () => json(REQUESTS)],
    ['/api/reviews', () => json(REVIEWS)],
    ['/api/runners', () => json(RUNNERS)],
    [
      '/api/tenants/example/breakglass',
      () => json({ error: 'token is not scoped to this tenant' }, 403),
    ],
    ['/api/tenants', () => json([{ slug: 'example' }, { slug: 'tenant-a-energy' }])],
  ];
  it('sorts needs-human oldest first and keeps in-flight and recently failed runners', async () => {
    const { opts } = stubFetch(routes());
    const q = await loadQueue({ ...opts, now: NOW });
    expect(q.needsHuman.ok && q.needsHuman.data.map((r) => r.id)).toEqual([
      'req-old-0002',
      'req-new-0001',
    ]);
    expect(q.runners.ok && q.runners.data.map((r) => r.id)).toEqual([
      'run-failed-2',
      'run-running-1',
    ]);
    expect(q.reviews.ok && q.reviews.data).toHaveLength(1);
  });
  it('derives support tickets and 7-day metrics without the ticket body', async () => {
    const { opts } = stubFetch(routes());
    const q = await loadQueue({ ...opts, now: NOW });
    if (!q.tickets.ok) throw new Error(q.tickets.notice);
    expect(q.tickets.data.metrics).toEqual({
      open: 1,
      oldestOpenHours: 72,
      opened7d: 2,
      closed7d: 1,
      sample: 5,
    });
    expect(q.tickets.data.rows.map((t) => [t.id, t.category])).toEqual([
      ['tkt-old-0005', 'health'],
      ['tkt-done-0004', 'skill-bug'],
      ['tkt-open-0003', 'access'],
    ]);
    expect(JSON.stringify(q.tickets.data)).not.toContain('SECRET TICKET BODY');
  });
  it('counts a closed support request as finished, not still open', () => {
    const metrics = ticketRows(
      [
        {
          id: 't-closed',
          slug: 'tenant-d',
          kind: 'support',
          summary: 'duplicate',
          status: 'closed',
          createdAt: '2026-10-06T10:00:00Z',
          updatedAt: '2026-10-06T11:00:00Z',
        },
        {
          id: 't-open',
          slug: 'tenant-d',
          kind: 'support',
          summary: 'still waiting',
          status: 'open',
          createdAt: '2026-10-06T09:00:00Z',
        },
      ] as ControlApiRequest[],
      NOW,
    );
    expect(metrics.metrics.open).toBe(1);
    expect(metrics.rows.map((row) => row.id)).toEqual(['t-open', 't-closed']);
  });
  it('probes break-glass once when the token is refused', async () => {
    const { opts, calls } = stubFetch(routes());
    const q = await loadQueue({ ...opts, now: NOW });
    expect(q.breakglass).toMatchObject({
      ok: false,
      status: 403,
      notice: expect.stringMatching(/break-glass/),
    });
    expect(calls.filter((c) => c.includes('/breakglass'))).toHaveLength(1);
  });
  it('shows the scope notice per section when requests and runners are refused', async () => {
    const { opts } = stubFetch([
      ['/api/requests', refused('requests:read')],
      ['/api/runners', refused('runners:read')],
      ['/api/reviews', refused('runners:read')],
      ['/api/tenants', refused('tenants:read')],
    ]);
    const q = await loadQueue(opts);
    expect(q.needsHuman).toMatchObject({
      ok: false,
      notice: 'Not available: the Pulse token lacks `requests:read`.',
    });
    expect(q.tickets).toMatchObject({
      ok: false,
      notice: 'Not available: the Pulse token lacks `requests:read`.',
    });
    expect(q.runners).toMatchObject({
      ok: false,
      notice: 'Not available: the Pulse token lacks `runners:read`.',
    });
    expect(q.breakglass).toMatchObject({
      ok: false,
      notice: 'Not available: the Pulse token lacks `tenants:read`.',
    });
  });
});

describe('projects model', () => {
  it('passes the metrics-only read model through and names a refusal', async () => {
    const { opts } = stubFetch([['/api/fleet/projects', () => json(FLEET_PROJECTS)]]);
    const ok = await loadProjects(opts);
    expect(ok.ok && ok.data.tenants[0].boards[0].boardId).toBe('1874');
    const { opts: denied } = stubFetch([['/api/fleet/projects', refused('fleet:read')]]);
    expect(await loadProjects(denied)).toMatchObject({
      ok: false,
      status: 403,
      notice: 'Not available: the Pulse token lacks `fleet:read`.',
    });
  });
});
