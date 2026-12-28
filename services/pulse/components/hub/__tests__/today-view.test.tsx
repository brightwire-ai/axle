import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  FLEET_PROJECTS,
  FLEET_SPEND,
  FLEET_STATUS,
  json,
  LLM_KEYS,
  NOW,
  REQUESTS,
  stubFetch,
} from '@/lib/hub/__tests__/fixtures';
import { loadToday, type TodayModel } from '@/lib/hub/today';
import { asOfUtc, TodayView } from '../today-view';

/** The HTML of one tile (`data-tile`), so assertions cannot leak across tiles. */
function tile(html: string, id: string): string {
  const start = html.indexOf(`data-tile="${id}"`);
  if (start < 0) throw new Error(`no tile ${id}`);
  const end = html.indexOf('</section>', start);
  return html.slice(start, end);
}

async function fullModel(): Promise<TodayModel> {
  const { opts } = stubFetch([
    ['/api/fleet/status', () => json(FLEET_STATUS)],
    ['/api/fleet/spend', () => json(FLEET_SPEND)],
    ['/api/llm/keys', () => json(LLM_KEYS)],
    ['/api/fleet/projects', () => json(FLEET_PROJECTS)],
    ['/api/requests', () => json(REQUESTS)],
    ['/api/reviews', () => json([])],
    ['/api/runners', () => json([])],
    [
      '/api/tenants/example/breakglass',
      () => json([{ id: 'bg1', slug: 'brightwire', status: 'active' }]),
    ],
    ['/api/tenants', () => json([{ slug: 'example' }])],
  ]);
  return loadToday({ ...opts, now: NOW, admin: true });
}

const EMPTY: TodayModel = {
  now: NOW,
  waiting: {
    needsHuman: { ok: true, data: { count: 0, oldestHours: null, top: [] } },
    breakglass: { ok: true, data: { open: 0 } },
    tickets: { ok: true, data: { open: 0, oldestOpenHours: null } },
  },
  fleet: { ok: true, data: { total: 4, healthy: 4, problems: [], hubProblems: [], partial: null } },
  spend: {
    ok: true,
    data: {
      spend24h: 0,
      spend7d: 0,
      mtd: null,
      projectedMonthEnd: null,
      monthNote: null,
      hardStop: [],
      softAlert: [],
      unknown: [],
      partial: null,
    },
  },
  projects: {
    ok: true,
    data: { stalled: 0, waitingOnHuman: 0, overCap: 0, boards: 3, tenantsUnavailable: 0 },
  },
};

const UNAVAILABLE: TodayModel = {
  now: NOW,
  waiting: {
    needsHuman: { ok: false, notice: 'Requests unavailable — sign in as a hub admin.' },
    breakglass: { ok: false, notice: 'Break-glass windows unavailable — sign in as a hub admin.' },
    tickets: { ok: false, notice: 'Support tickets unavailable — sign in as a hub admin.' },
  },
  fleet: {
    ok: false,
    notice: 'Fleet health unavailable — sign in as a hub admin, or check the Control API.',
  },
  spend: { ok: false, notice: 'Spend unavailable — sign in as a hub admin.' },
  projects: { ok: false, notice: 'Projects unavailable — sign in as a hub admin.' },
};

describe('Today view, full', async () => {
  const html = renderToStaticMarkup(<TodayView model={await fullModel()} />);

  it('Waiting on you: count, oldest age, top rows to /queue, break-glass and tickets', () => {
    const t = tile(html, 'waiting');
    expect(t).toContain('2 in Needs Admin');
    expect(t).toContain('Oldest waiting 2 d.');
    expect(t).toMatch(/<a [^>]*href="\/queue"[^>]*><code>req-old-<\/code><\/a>/);
    expect(t).toContain('tenant-a-energy · site-publish · 2 d');
    expect(t).toContain('1 break-glass window open.');
    expect(t).toContain('1 open support ticket, oldest 3 d.');
    expect(t).toContain('href="/queue"');
  });

  it('Fleet health: n of N, problem tenants linked to /fleet/<slug>, unhealthy hub components', () => {
    const t = tile(html, 'fleet');
    expect(t).toContain('0 of 1 healthy');
    expect(t).toContain('href="/fleet/tenant-a-energy"');
    expect(t).toContain('drifted (skills), Argo degraded, Argo out of sync');
    expect(t).toContain('llm-proxy');
    expect(t).toContain('probe failing');
    expect(t).not.toContain('control-api');
  });

  it('Spend: 24 h and 7 d totals, hard-stop and soft-alert tenants, link to /model-usage/budgets; no month-to-date', () => {
    const t = tile(html, 'spend');
    expect(t).toContain('Last 24 h');
    expect(t).toContain('$46.50');
    expect(t).toContain('Hard stop');
    expect(t).toContain('tenant-a-energy');
    expect(t).toContain('Soft alert');
    expect(t).toContain('brightwire');
    expect(t).toContain('href="/model-usage/budgets"');
    expect(t).not.toMatch(/month-to-date|projected/i);
  });

  it('Projects: stalled, waiting and over cap, link to /projects/fleet, no board names', () => {
    const t = tile(html, 'projects');
    expect(t).toMatch(/Stalled<\/dt><dd[^>]*>1</);
    expect(t).toMatch(/Waiting on a human<\/dt><dd[^>]*>2</);
    expect(t).toMatch(/Boards over cap<\/dt><dd[^>]*>0</);
    expect(t).toContain('1 tenant is not swept yet.');
    expect(t).toContain('href="/projects/fleet"');
  });

  it('never renders ticket bodies, request payloads or card titles', () => {
    expect(html).not.toContain('SECRET TICKET BODY');
    expect(html).not.toContain('Hub Pulse implementation');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('monthlyUsd');
  });
});

describe('Today view, empty', () => {
  const html = renderToStaticMarkup(<TodayView model={EMPTY} />);
  it('says Nothing waiting / All healthy', () => {
    expect(tile(html, 'waiting')).toContain('Nothing waiting');
    expect(tile(html, 'waiting')).toContain('No break-glass window is open.');
    expect(tile(html, 'waiting')).toContain('No open support tickets.');
    expect(tile(html, 'fleet')).toContain('All healthy');
    expect(tile(html, 'fleet')).toContain('4 of 4 tenants healthy.');
    expect(tile(html, 'spend')).toContain('All tenants within budget.');
    expect(tile(html, 'projects')).toContain('Nothing waiting');
    expect(html).not.toContain('role="status"');
  });
});

describe('Today view, unavailable', () => {
  const html = renderToStaticMarkup(<TodayView model={UNAVAILABLE} />);
  it("shows each tile's plain notice and keeps the tile and its link", () => {
    expect(tile(html, 'waiting')).toContain('Requests unavailable — sign in as a hub admin.');
    expect(tile(html, 'waiting')).toContain('Break-glass windows unavailable');
    expect(tile(html, 'waiting')).toContain('Support tickets unavailable');
    expect(tile(html, 'fleet')).toContain('Fleet health unavailable');
    expect(tile(html, 'spend')).toContain('Spend unavailable — sign in as a hub admin.');
    expect(tile(html, 'projects')).toContain('Projects unavailable');
    for (const href of ['/queue', '/fleet', '/model-usage/budgets', '/projects/fleet'])
      expect(html).toContain(`href="${href}"`);
    expect(html).not.toMatch(/fleet:read|requests:read/);
  });
});

describe('Today view, month to date (HP19)', () => {
  const withMonth: TodayModel = {
    ...EMPTY,
    spend: {
      ok: true,
      data: {
        spend24h: 46.5,
        spend7d: null,
        mtd: 306,
        projectedMonthEnd: 1606.5,
        monthNote: null,
        hardStop: [],
        softAlert: [],
        unknown: [],
        partial: null,
      },
    },
  };
  it('shows month to date, the projection, how it is computed and a link to the trends', () => {
    const t = tile(renderToStaticMarkup(<TodayView model={withMonth} />), 'spend');
    expect(t).toMatch(/Month to date \(UTC\)<\/dt><dd[^>]*>\$306\.00</);
    expect(t).toMatch(/Projected month end<\/dt><dd[^>]*>\$1606\.50</);
    expect(t).toContain('last 7 days');
    expect(t).toContain('href="/model-usage/trends"');
    expect(t).toContain('href="/spend"');
  });
  it('shows the note when month to date is missing', () => {
    const m: TodayModel = {
      ...EMPTY,
      spend: {
        ok: true,
        data: {
          ...(withMonth.spend.ok ? withMonth.spend.data : ({} as never)),
          mtd: null,
          projectedMonthEnd: null,
          monthNote: 'Month to date is unavailable right now.',
        },
      },
    };
    const t = tile(renderToStaticMarkup(<TodayView model={m} />), 'spend');
    expect(t).toContain('Month to date is unavailable right now.');
    expect(t).not.toContain('Projected month end');
  });
});

describe('Today view, module-aware', () => {
  it('renders only fleet and spend when queue and projects are omitted from enabledModules', () => {
    const html = renderToStaticMarkup(
      <TodayView model={EMPTY} enabledModules={['fleet', 'spend', 'hub-admin']} />,
    );
    expect(tile(html, 'fleet')).toContain('All healthy');
    expect(tile(html, 'spend')).toContain('All tenants within budget.');
    expect(html).not.toContain('data-tile="waiting"');
    expect(html).not.toContain('data-tile="projects"');
    expect(html).not.toContain('href="/queue"');
    expect(html).not.toContain('href="/projects/fleet"');
  });

  it('respects model.enabledModules when enabledModules prop is omitted', () => {
    const html = renderToStaticMarkup(
      <TodayView model={{ ...EMPTY, enabledModules: ['queue', 'projects'] }} />,
    );
    expect(tile(html, 'waiting')).toContain('Nothing waiting');
    expect(tile(html, 'projects')).toContain('Nothing waiting');
    expect(html).not.toContain('data-tile="fleet"');
    expect(html).not.toContain('data-tile="spend"');
  });

  it('renders all four tiles when enabledModules is omitted (backwards-compatible default)', () => {
    const html = renderToStaticMarkup(<TodayView model={EMPTY} />);
    for (const id of ['waiting', 'fleet', 'spend', 'projects']) {
      expect(html).toContain(`data-tile="${id}"`);
    }
  });
});

describe('asOfUtc', () => {
  it('stamps HH:MM UTC', () => {
    expect(asOfUtc(Date.parse('2026-10-06T09:05:59Z'))).toBe('As of 09:05 UTC');
  });
});
