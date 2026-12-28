import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CATEGORICAL_LIGHT, OTHER as OTHER_GRAY } from '@/lib/dashboards/v2/palette';
import { FLEET_SPEND_30D, NOW, spendRows30d } from '@/lib/hub/__tests__/fixtures';
import type { FleetSpend } from '@/lib/hub/spend';
import { buildTrends, FORMULA_HELP, OTHER, parseSpendRows } from '@/lib/hub/spend-trends';
import { asOfStamp, SpendSectionTabs, SpendTrendsView } from '../spend-trends-view';
import { BulletChart, StackedBarChart, seriesColors } from '../svg-charts';

const model = (persona?: string) => ({
  trends: {
    ok: true as const,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    data: buildTrends(FLEET_SPEND_30D as FleetSpend, parseSpendRows(spendRows30d(persona))!, NOW),
  },
});
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;

describe('StackedBarChart', () => {
  const days = ['2026-10-01', '2026-10-02'];
  it('draws one rect per non-zero segment plus a day hit target, a hover title on each', () => {
    const html = renderToStaticMarkup(
      <StackedBarChart
        id="c"
        title="T · As of x"
        days={days}
        series={[
          { name: 'a', values: [1, 2] },
          { name: 'b', values: [0, 3] },
        ]}
      />,
    );
    expect(count(html, /<rect /g)).toBe(3 + 2);
    expect(html).toContain('<title>2026-10-02 · b: $3.00</title>');
    expect(html).toContain('<title>2026-10-02 total: $5.00</title>');
    expect(html).toContain('aria-label="Legend"');
    expect(html).toContain('role="img"');
    expect(html).toContain('preserveAspectRatio="none"');
  });
  it('a single series has no legend box (the title names it)', () => {
    const html = renderToStaticMarkup(
      <StackedBarChart
        id="c"
        title="T"
        days={['2026-10-01']}
        series={[{ name: 'a', values: [4] }]}
      />,
    );
    expect(html).not.toContain('aria-label="Legend"');
    expect(count(html, /<rect /g)).toBe(2);
  });
  it('empty data shows the empty line instead of a plot', () => {
    const html = renderToStaticMarkup(
      <StackedBarChart id="c" title="T" days={days} series={[]} empty="Nothing spent." />,
    );
    expect(html).toContain('Nothing spent.');
    expect(html).not.toContain('<svg');
  });
  it('draws the reference line with its label in text', () => {
    const html = renderToStaticMarkup(
      <StackedBarChart
        id="c"
        title="T"
        days={days}
        series={[{ name: 'a', values: [1, 1] }]}
        reference={{ value: 10, label: 'Daily budget $10.00' }}
      />,
    );
    expect(html).toContain('data-reference');
    expect(html).toContain('Daily budget $10.00');
  });
});

describe('seriesColors', () => {
  it('assigns hues by name (entity), not rank; Other is gray', () => {
    const c = seriesColors(['zeta', 'alpha', OTHER]);
    expect(c.get('alpha')).toBe(CATEGORICAL_LIGHT[0]);
    expect(c.get('zeta')).toBe(CATEGORICAL_LIGHT[1]);
    expect(c.get(OTHER)).toBe(OTHER_GRAY.light);
    expect(seriesColors(['alpha', 'zeta']).get('zeta')).toBe(CATEGORICAL_LIGHT[1]);
  });
});

describe('BulletChart', () => {
  it('states MTD, projection and budget in text and marks the budget', () => {
    const html = renderToStaticMarkup(
      <BulletChart
        id="b"
        title="T"
        items={[
          { name: 'tenant-a-energy', actual: 30, projected: 157.5, target: 100 },
          { name: 'tenant-b', actual: 0, projected: 0, target: null },
        ]}
      />,
    );
    expect(html).toContain('$30.00 → $157.50 of $100.00 · projected over');
    expect(html).toContain('· no budget');
    expect(count(html, /data-target/g)).toBe(1);
  });
  it('no rows', () => {
    expect(renderToStaticMarkup(<BulletChart id="b" title="T" items={[]} />)).toContain(
      'No tenants.',
    );
  });
});

describe('SpendTrendsView', () => {
  const html = renderToStaticMarkup(<SpendTrendsView model={model()} />);

  it('titles carry the As of stamp and the formulas are on the page', () => {
    expect(asOfStamp(NOW)).toBe('As of 2026-10-06 12:00 UTC');
    expect(html).toContain(
      'Daily spend by tenant, 2026-09-07 to 2026-10-06 · As of 2026-10-06 12:00 UTC',
    );
    expect(html).toContain('Month to date vs budget, October 2026 · As of 2026-10-06 12:00 UTC');
    expect(html).toContain(FORMULA_HELP.slice(0, 40));
  });
  it('every chart has a table twin', () => {
    expect(count(html, /data-chart="/g)).toBe(3);
    expect(html).toContain('Data table: Daily spend by tenant');
    expect(html).toContain('Data table: Daily hub-agents spend by model');
    expect(html).toContain('Burn rate and projection, October 2026');
  });
  it('projection table: cap dates and the fleet total row', () => {
    expect(html).toMatch(/data-cap-date="projected"[^>]*>2026-10-20</);
    expect(html).toContain('Over since 2026-10-04');
    expect(html).toContain('Not this month (resets 2026-11-01)');
    expect(html).toContain('LiteLLM team cap');
    expect(html).toMatch(
      /data-fleet-total[^>]*>.*Fleet total.*\$306\.00.*\$51\.00.*\$1606\.50.*\$3150\.00/,
    );
  });
  it('hub costs: model shares with the fallback caveat, the daily key budget, and a persona note', () => {
    expect(html).toContain('60.0%');
    expect(html).toContain('Fallback share is approximate.');
    expect(html).toContain('Daily share of the key budget: $10.00 ($300.00 per 30d)');
    expect(html).toContain('$280.00 of $300.00');
    expect(html).toContain('Spend by persona is not available');
  });
  it('shows the persona table when the data carries personas', () => {
    const p = renderToStaticMarkup(<SpendTrendsView model={model('francisco_finance')} />);
    expect(p).toContain('hub-agents spend by persona');
    expect(p).toContain('francisco_finance');
    expect(p).not.toContain('Spend by persona is not available');
  });
  it('no secrets or raw budget field names in the output', () => {
    for (const bad of ['axh_', 'Bearer', 'LITELLM', 'monthlyUsd', 'api_key'])
      expect(html).not.toContain(bad);
  });
  it('a refused read is a plain notice', () => {
    const r = renderToStaticMarkup(
      <SpendTrendsView
        model={{
          trends: {
            ok: false,
            status: 403,
            notice: 'Not available: the Pulse token lacks `fleet:read`.',
          },
        }}
      />,
    );
    expect(r).toContain('role="status"');
    expect(r).not.toContain('<svg');
  });
  it('spend-log fallback and partial sources are named', () => {
    const t = buildTrends(
      {
        ...(FLEET_SPEND_30D as FleetSpend),
        source: 'spend-logs',
        truncated: true,
        unavailable: { aggregate: 'llm proxy daily activity timed out' },
      },
      [],
      NOW,
    );
    const r = renderToStaticMarkup(<SpendTrendsView model={{ trends: { ok: true, data: t } }} />);
    expect(r).toContain('these trends come from the spend logs, which were truncated');
    expect(r).toContain('Partly available: aggregate: llm proxy daily activity timed out.');
  });
});

describe('SpendSectionTabs', () => {
  it('links the Model usage pages and marks the current one', () => {
    const html = renderToStaticMarkup(<SpendSectionTabs current="trends" />);
    expect(html).toContain('href="/model-usage"');
    expect(html).toContain('href="/model-usage/budgets"');
    expect(html).toMatch(/href="\/model-usage\/trends" aria-current="page"/);
  });
});
