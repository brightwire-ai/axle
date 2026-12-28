import { describe, expect, it } from 'vitest';
import type { FleetSpend } from '../spend';
import {
  buildTrends,
  burnRate,
  capDate,
  capDateText,
  dailySeries,
  dailyTotals,
  datesBetween,
  durationDays,
  loadSpendTrends,
  monthClock,
  monthSummary,
  monthToDate,
  OTHER,
  parseSpendRows,
  projectMonthEnd,
  SPEND_ROWS_PATH,
  type SpendDayRow,
} from '../spend-trends';
import { FLEET_SPEND_30D, json, NOW, spendRows30d, stubFetch } from './fixtures';

const row = (day: string, spendUsd: number, extra: Partial<SpendDayRow> = {}): SpendDayRow => ({
  tenant: 't',
  day,
  keyAlias: 'k',
  model: 'm',
  persona: 'unattributed',
  spendUsd,
  requests: 1,
  ...extra,
});

describe('monthClock (calendar months, UTC)', () => {
  it('October at noon on the 6th: 31 days, 5.5 elapsed, 25.5 left', () => {
    expect(monthClock(NOW)).toEqual({
      today: '2026-10-06',
      monthStart: '2026-10-01',
      monthEnd: '2026-10-31',
      daysInMonth: 31,
      elapsedDays: 5.5,
      remainingDays: 25.5,
    });
  });
  it('a leap February and the first instant of a month', () => {
    expect(monthClock(Date.parse('2028-02-10T00:00:00Z'))).toMatchObject({
      monthEnd: '2028-02-29',
      daysInMonth: 29,
      elapsedDays: 9,
    });
    expect(monthClock(Date.parse('2026-11-01T00:00:00Z'))).toMatchObject({
      monthStart: '2026-11-01',
      elapsedDays: 0,
      remainingDays: 30,
    });
  });
  it('is UTC, not local: 23:30 UTC on the 31st is still October', () => {
    expect(monthClock(Date.parse('2026-10-31T23:30:00Z')).monthStart).toBe('2026-10-01');
  });
});

describe('burn rate, month to date, projection', () => {
  const daily = dailyTotals(
    datesBetween('2026-09-20', '2026-10-06').map((d) => row(d, d === '2026-10-06' ? 100 : 10)),
  );

  it("burn rate averages the last 7 complete UTC days (today's partial day left out)", () => {
    expect(burnRate(daily, NOW, null)).toEqual({ perDay: 10, days: 7 });
  });
  it('counts only days the data covers, and is null when it covers none', () => {
    expect(burnRate(daily, NOW, '2026-10-04')).toEqual({ perDay: 10, days: 2 });
    expect(burnRate(new Map([['2026-10-05', 14]]), NOW, '2026-10-05')).toEqual({
      perDay: 14,
      days: 1,
    });
    expect(burnRate(daily, NOW, '2026-10-06')).toEqual({ perDay: null, days: 0 });
  });
  it('missing days in the covered range count as zero spend', () => {
    expect(burnRate(new Map([['2026-10-05', 70]]), NOW, null).perDay).toBe(10);
  });
  it("month to date sums this month's dates, today included", () => {
    expect(monthToDate(daily, monthClock(NOW))).toBe(150);
  });
  it('projected month end = MTD + burn x days left (the rest of today included)', () => {
    expect(projectMonthEnd(150, 10, monthClock(NOW))).toBe(405);
    expect(projectMonthEnd(150, null, monthClock(NOW))).toBeNull();
    expect(projectMonthEnd(0, 0, monthClock(NOW))).toBe(0);
  });
});

describe('capDate', () => {
  const clock = monthClock(NOW);
  const daily = dailyTotals(datesBetween('2026-10-01', '2026-10-06').map((d) => row(d, 15)));
  it('no budget: null, zero or negative cap', () => {
    for (const cap of [null, undefined, 0, -5, Number.NaN])
      expect(capDate({ mtd: 10, perDay: 5, cap, clock, nowMs: NOW })).toEqual({
        kind: 'no-budget',
      });
  });
  it('already over: the first date the running MTD reached the cap', () => {
    expect(capDate({ mtd: 90, perDay: 15, cap: 50, clock, nowMs: NOW, daily })).toEqual({
      kind: 'over',
      since: '2026-10-04',
    });
    expect(capDate({ mtd: 50, perDay: 0, cap: 50, clock, nowMs: NOW, daily: new Map() })).toEqual({
      kind: 'over',
      since: null,
    });
  });
  it('projected inside the month', () => {
    expect(capDate({ mtd: 30, perDay: 5, cap: 100, clock, nowMs: NOW })).toEqual({
      kind: 'projected',
      date: '2026-10-20',
    });
  });
  it('past the month end: the month resets first', () => {
    expect(capDate({ mtd: 120, perDay: 20, cap: 1000, clock, nowMs: NOW })).toEqual({
      kind: 'after-month-end',
    });
  });
  it('nothing burning', () => {
    expect(capDate({ mtd: 1, perDay: 0, cap: 100, clock, nowMs: NOW })).toEqual({
      kind: 'no-burn',
    });
    expect(capDate({ mtd: 1, perDay: null, cap: 100, clock, nowMs: NOW })).toEqual({
      kind: 'no-burn',
    });
  });
  it('words', () => {
    expect(capDateText({ kind: 'after-month-end' }, clock)).toBe(
      'Not this month (resets 2026-11-01)',
    );
    expect(capDateText({ kind: 'over', since: '2026-10-04' }, clock)).toBe('Over since 2026-10-04');
    expect(capDateText({ kind: 'projected', date: '2026-10-20' }, clock)).toBe('2026-10-20');
    expect(capDateText({ kind: 'no-budget' }, clock)).toBe('No budget');
    expect(capDateText({ kind: 'no-burn' }, clock)).toBe('Not at this rate');
  });
});

describe('dailySeries', () => {
  const days = datesBetween('2026-10-01', '2026-10-03');
  it('fills missing days with zero and ignores rows outside the range', () => {
    const s = dailySeries(
      [row('2026-10-02', 5, { tenant: 'a' }), row('2026-09-01', 99, { tenant: 'a' })],
      days,
      (r) => r.tenant,
    );
    expect(s).toEqual({ days, series: [{ name: 'a', values: [0, 5, 0] }], totals: [0, 5, 0] });
  });
  it('keeps the top groups by spend and folds the rest into Other', () => {
    const rows = ['a', 'b', 'c', 'd'].map((t, i) => row('2026-10-01', 10 - i, { tenant: t }));
    const s = dailySeries(rows, days, (r) => r.tenant, 2);
    expect(s.series.map((x) => x.name)).toEqual(['a', 'b', OTHER]);
    expect(s.series[2].values).toEqual([15, 0, 0]);
    expect(s.totals).toEqual([34, 0, 0]);
  });
  it('does not make an Other of one: a single extra group keeps its name', () => {
    const rows = ['a', 'b', 'c'].map((t) => row('2026-10-01', 1, { tenant: t }));
    expect(dailySeries(rows, days, (r) => r.tenant, 2).series.map((x) => x.name)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
  it('empty data: no series, zero totals', () => {
    expect(dailySeries([], days, (r) => r.tenant)).toEqual({ days, series: [], totals: [0, 0, 0] });
  });
});

describe('parseSpendRows / helpers', () => {
  it('null for a non-array answer; drops rows without a UTC date; numbers from strings', () => {
    expect(parseSpendRows({ tenants: [] })).toBeNull();
    expect(
      parseSpendRows([
        { tenant: 'a', day: 'bad' },
        null,
        { tenant: 'a', day: '2026-10-01T00:00:00Z', spend_usd: '1.5', requests: 2 },
      ]),
    ).toEqual([
      {
        tenant: 'a',
        day: '2026-10-01',
        keyAlias: 'unattributed',
        model: 'unattributed',
        persona: 'unattributed',
        spendUsd: 1.5,
        requests: 2,
        tokens: 0,
      },
    ]);
  });
  it('datesBetween is inclusive and empty when reversed', () => {
    expect(datesBetween('2026-09-30', '2026-10-02')).toEqual([
      '2026-09-30',
      '2026-10-01',
      '2026-10-02',
    ]);
    expect(datesBetween('2026-10-02', '2026-10-01')).toEqual([]);
    expect(datesBetween('x', '2026-10-01')).toEqual([]);
  });
  it('durationDays reads LiteLLM budget durations', () => {
    expect(durationDays('30d')).toBe(30);
    expect(durationDays('1mo')).toBe(30);
    expect(durationDays('2w')).toBe(14);
    expect(durationDays('24h')).toBe(1);
    expect(durationDays('0d')).toBeNull();
    expect(durationDays(null)).toBeNull();
    expect(durationDays('monthly')).toBeNull();
  });
});

describe('buildTrends (fixtures)', () => {
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const t = buildTrends(FLEET_SPEND_30D as FleetSpend, parseSpendRows(spendRows30d())!, NOW);
  const bySlug = Object.fromEntries(t.tenants.map((x) => [x.slug, x]));

  it('30 dates from the Control API date range, MTD complete', () => {
    expect(t.days).toHaveLength(30);
    expect([t.days[0], t.days[29]]).toEqual(['2026-09-07', '2026-10-06']);
    expect(t.mtdPartial).toBe(false);
    expect(t.source).toBe('aggregate');
  });
  it('per tenant: MTD, burn, projection, budget and cap date', () => {
    expect(bySlug.brightwire).toMatchObject({
      mtdUsd: 120,
      burnPerDay: 20,
      projectedUsd: 630,
      budgetUsd: 1000,
      budgetSource: 'budget',
      capDate: { kind: 'after-month-end' },
      state: 'within',
    });
    expect(bySlug['tenant-a-energy']).toMatchObject({
      mtdUsd: 30,
      burnPerDay: 5,
      projectedUsd: 157.5,
      budgetUsd: 100,
      capDate: { kind: 'projected', date: '2026-10-20' },
    });
    // No fleet budget: measured against the LiteLLM team cap, already over.
    expect(bySlug['tenant-c']).toMatchObject({
      mtdUsd: 90,
      budgetUsd: 50,
      budgetSource: 'team cap',
      capDate: { kind: 'over', since: '2026-10-04' },
    });
    expect(bySlug['tenant-b']).toMatchObject({
      mtdUsd: 0,
      burnPerDay: 0,
      budgetUsd: null,
      capDate: { kind: 'no-budget' },
      state: 'no-budget',
    });
    expect(t.tenants.map((x) => x.slug)).toEqual([
      'brightwire',
      'tenant-c',
      'hub',
      'tenant-a-energy',
      'tenant-b',
    ]);
  });
  it('fleet total row', () => {
    expect(t.total).toEqual({
      mtdUsd: 306,
      burnPerDay: 51,
      projectedUsd: 1606.5,
      budgetUsd: 3150,
      budgetedTenants: 4,
      tokens30d: 1_530_000,
      spend30d: 1530,
      costPer1M: 1000,
    });
  });
  it('fleet series per tenant, largest first', () => {
    expect(t.fleet.series.map((s) => s.name)).toEqual([
      'brightwire',
      'tenant-c',
      'hub',
      'tenant-a-energy',
    ]);
    expect(t.fleet.totals.every((v) => v === 51)).toBe(true);
  });
  it('hub-agents: by model with shares, key budget per day, no persona', () => {
    expect(t.hub).toMatchObject({
      totalUsd: 300,
      mtdUsd: 60,
      burnPerDay: 10,
      projectedUsd: 315,
      dailyBudgetUsd: 10,
      personas: null,
      key: {
        maxBudget: 300,
        spend: 280,
        budgetDuration: '30d',
        budgetResetAt: '2026-10-20T00:00:00Z',
      },
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(t.hub!.byModel).toEqual([
      { model: 'kimi-k3', spendUsd: 180, requests: 1800, tokens: 180_000, share: 0.6 },
      { model: 'glm-5.3', spendUsd: 120, requests: 1200, tokens: 120_000, share: 0.4 },
    ]);
    // The reviewer key is not hub-agents.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(t.hub!.daily.totals.every((v) => v === 10)).toBe(true);
  });
  it('persona breakdown only when the rows carry one', () => {
    const p = buildTrends(
      FLEET_SPEND_30D as FleetSpend,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      parseSpendRows(spendRows30d('francisco_finance'))!,
      NOW,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(p.hub!.personas).toEqual([
      { persona: 'francisco_finance', spendUsd: 180, requests: 1800, tokens: 180_000 },
    ]);
  });
  it('on the 31st the 30 d window starts on the 2nd: MTD is flagged partial', () => {
    const now = Date.parse('2026-10-31T12:00:00Z');
    const spend = {
      ...FLEET_SPEND_30D,
      dateRange: { start: '2026-10-02', end: '2026-10-31' },
    } as FleetSpend;
    expect(buildTrends(spend, [], now)).toMatchObject({
      mtdPartial: true,
      dataStart: '2026-10-02',
    });
  });
  it('empty data: zeros, no hub section without spend or a hub-agents key', () => {
    const e = buildTrends(
      { tenants: [], dateRange: { start: '2026-09-07', end: '2026-10-06' } },
      [],
      NOW,
    );
    expect(e.total).toEqual({
      mtdUsd: 0,
      burnPerDay: 0,
      projectedUsd: 0,
      budgetUsd: null,
      budgetedTenants: 0,
      tokens30d: 0,
      spend30d: 0,
      costPer1M: null,
    });
    expect(e.fleet.series).toEqual([]);
    expect(e.hub).toBeNull();
  });
  it('a single day of data', () => {
    const one = buildTrends(
      { tenants: [], dateRange: { start: '2026-10-06', end: '2026-10-06' } },
      [row('2026-10-06', 3, { tenant: 'a' })],
      NOW,
    );
    expect(one.days).toEqual(['2026-10-06']);
    expect(one.tenants[0]).toMatchObject({
      slug: 'a',
      mtdUsd: 3,
      burnPerDay: null,
      projectedUsd: null,
      capDate: { kind: 'no-budget' },
    });
  });
});

describe('monthSummary (Today tile)', () => {
  it('MTD and projection from the rows', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(monthSummary(parseSpendRows(spendRows30d())!, NOW, '2026-09-07')).toEqual({
      mtdUsd: 306,
      projectedUsd: 1606.5,
      burnPerDay: 51,
      mtdPartial: false,
    });
  });
});

describe('loadSpendTrends', () => {
  it('reads the default 30 d answer, then its rows (a Control API cache hit), and builds the model', async () => {
    const { opts, calls } = stubFetch([
      [SPEND_ROWS_PATH, () => json(spendRows30d())],
      ['/api/fleet/spend?since=30d', () => json(FLEET_SPEND_30D)],
    ]);
    const m = await loadSpendTrends({ ...opts, now: NOW });
    expect(calls).toEqual(['/api/fleet/spend?since=30d', SPEND_ROWS_PATH]);
    expect(m.trends.ok && m.trends.data.total.mtdUsd).toBe(306);
  });
  it('a refused read is a notice and the rows are not read', async () => {
    const { opts, calls } = stubFetch([
      ['/api', () => json({ error: 'scope fleet:read required' }, 403)],
    ]);
    const m = await loadSpendTrends({ ...opts, now: NOW });
    expect(m.trends.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
  it('malformed rows are a notice, not an empty chart', async () => {
    const { opts } = stubFetch([
      [SPEND_ROWS_PATH, () => json({ tenants: [] })],
      ['/api/fleet/spend?since=30d', () => json(FLEET_SPEND_30D)],
    ]);
    const m = await loadSpendTrends({ ...opts, now: NOW });
    expect(!m.trends.ok && m.trends.notice).toBe(
      'Not available: the daily spend rows were malformed.',
    );
  });
  it('never carries the bearer token into the model', async () => {
    const { opts } = stubFetch([
      [SPEND_ROWS_PATH, () => json(spendRows30d())],
      ['/api/fleet/spend?since=30d', () => json(FLEET_SPEND_30D)],
    ]);
    const m = await loadSpendTrends({ ...opts, now: NOW });
    expect(JSON.stringify(m)).not.toContain(opts.token);
  });
});
