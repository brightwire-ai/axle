import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DashboardDocument } from '@/components/dashboards/v2/document';
import { convertV1ToV2 } from '@/lib/dashboards/v2/convert';
import {
  collectDataSources,
  dataMapToObject,
  resolveDocumentData,
} from '@/lib/dashboards/v2/resolve';
import { dataSourceKey } from '@/lib/dashboards/v2/resolve-key';
import type { DashboardDocV2 } from '@/lib/dashboards/v2/types';
import { energyGrid } from './fixtures';

const NOW = () => '2026-09-22T00:00:00.000Z';

/** Deterministic synthetic rows for every dataset the fixture binds. */
function demoRows(name: string): Record<string, unknown>[] {
  const t0 = Date.parse('2026-09-21T06:00:00Z');
  const fuels = ['Solar', 'Wind', 'Hydro', 'Storage', 'Natural Gas', 'Coal', 'Nuclear', 'Other'];
  switch (name) {
    case 'site-snapshot':
      return [
        {
          site_load_kw: 412.7,
          renewable_kw: 160.4,
          fossil_kw: 252.3,
          renewables_pct: 38.9,
          gen_mw: 61234,
          zone_a: 31.42,
          zone_b: 29.1,
          spread: 2.32,
          as_of: '2026-09-21T13:05:00Z',
        },
      ];
    case 'site-load':
      return Array.from({ length: 48 }, (_, i) => ({
        ts: new Date(t0 + i * 1800e3).toISOString(),
        load_kw: 300 + 120 * Math.sin(i / 8),
        row_kind: 'day_shape',
      }));
    case 'site-energy-split':
      return [
        { label: 'Renewable kW', value_kw: 160.4, metric: 'stack_renewable' },
        { label: 'Fossil kW', value_kw: 252.3, metric: 'stack_fossil' },
        { label: 'Total', value_kw: 412.7, metric: 'total' },
      ];
    case 'fuel-mix-latest':
      return fuels.map((fuel, i) => ({ fuel, mw: 1000 * (8 - i), mw_plot: 1000 * (8 - i) }));
    case 'fuel-day-stats':
      return fuels.map((fuel, i) => ({ fuel, latest_mw: 900 * (8 - i) }));
    case 'fuel-mix-long':
      return fuels.flatMap((fuel, fi) =>
        Array.from({ length: 12 }, (_, i) => ({
          ts: new Date(t0 + i * 3600e3).toISOString(),
          fuel,
          mw: 500 * (8 - fi) + 40 * Math.cos(i / 3 + fi),
        })),
      );
    case 'site-prices':
      return Array.from({ length: 24 }, (_, i) => ({
        ts: new Date(t0 + i * 3600e3).toISOString(),
        zone_a: 25 + 6 * Math.sin(i / 4),
        zone_b: 24 + 5 * Math.sin(i / 4 + 0.4),
        market: 'rt',
      }));
    default:
      return [];
  }
}

async function render(doc: DashboardDocV2, mode: 'light' | 'dark' = 'light') {
  const data = await resolveDocumentData(doc, {
    runner: async (name) => ({ ok: true as const, rows: demoRows(name) }),
  });
  return renderToStaticMarkup(
    <DashboardDocument
      doc={doc}
      data={dataMapToObject(data)}
      options={{ mode, brandPrimary: '#331956' }}
    />,
  );
}

describe('DashboardDocument (server render)', () => {
  const doc = convertV1ToV2(energyGrid(), { now: NOW });

  it('resolves every dataSource once (deduplicated by ref + query)', () => {
    const sources = collectDataSources(doc);
    const keys = new Set(sources.map(dataSourceKey));
    expect(keys.size).toBe(sources.length);
    // 8 KPI tiles hit the same dataset with 8 different selects + 6 chart sources
    expect(sources.filter((s) => s.ref === 'site-snapshot')).toHaveLength(8);
    expect(sources.length).toBe(14);
  });

  it('renders the header, KPI band, sections, charts, table twins and footer as HTML', async () => {
    const html = await render(doc);
    expect(html).toContain('class="dv2-eyebrow">Example Site · electricity, right now<');
    expect(html).toContain('<h1 class="dv2-title">Site and Grid Conditions</h1>');
    expect(html).toContain(
      'class="dv2-kpi-label">Site load (kW)</div><div class="dv2-kpi-value">412.7<',
    );
    expect((html.match(/class="dv2-kpis" style="--dv2-kpi-count:4"/g) ?? []).length).toBe(2);
    expect(html).toContain('class="dv2-kpi-value">$31.42<');
    expect(html).toMatch(/<h2 id="sh-sec-fuel">Fuel Sources<\/h2>/);
    expect(html).toContain('class="dv2-strip"');
    expect(html).toContain('data-dv2-line=""');
    expect((html.match(/<summary>Table view<\/summary>/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(html).toContain('class="dv2-footer"');
    // legend present for >= 2 series (prices), none for the single-series area
    expect(html).toContain(
      '<ul class="dv2-legend" aria-label="Series"><li><span class="dv2-swatch dv2-swatch-line" style="background:#2a78d6"',
    );
    expect(html).toContain('Zone A</li>');
  });

  it('applies the fold + filter transforms and the fixed series order', async () => {
    const html = await render(doc);
    // strip segments follow the author domain order; first slot is blue
    const strip = html.slice(html.indexOf('class="dv2-strip"'));
    expect(strip.indexOf('data-label="Solar"')).toBeLessThan(strip.indexOf('data-label="Wind"'));
    expect(strip).toContain('data-label="Solar"');
    // filterIn removed the "Total" row
    expect(html).not.toContain('data-head="Total"');
  });

  it('never emits markup from content and renders values as text', async () => {
    const hostile = convertV1ToV2(
      {
        ...energyGrid(),
        panels: [
          {
            id: 'x',
            type: 'markdown',
            grid: { x: 0, y: 0, w: 12, h: 2 },
            content:
              'Hello <script>alert(1)</script> **bold** [link](javascript:alert(1)) [ok](https://example.com)',
          },
        ],
      },
      { now: NOW },
    );
    const html = await render(hostile);
    expect(html).not.toContain('<script');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('href="https://example.com"');
  });

  it('degrades per block when a dataset fails and keeps the rest of the page', async () => {
    const data = await resolveDocumentData(doc, {
      runner: async (name) => {
        if (name === 'site-prices') throw new Error('boom');
        if (name === 'fuel-day-stats') return { ok: false as const, notFound: true as const };
        return { ok: true as const, rows: demoRows(name) };
      },
    });
    const html = renderToStaticMarkup(<DashboardDocument doc={doc} data={dataMapToObject(data)} />);
    expect(html).toContain('Data unavailable: boom');
    expect(html).toContain('Data unavailable: dataset &quot;fuel-day-stats&quot; not found');
    expect(html).toContain('<h1 class="dv2-title">');
  });

  it('selects the dark steps when asked', async () => {
    const html = await render(doc, 'dark');
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain('style="background:#3987e5"');
  });

  it('renders a hand-written document with columns, callout, static tiles and a table', () => {
    const authored: DashboardDocV2 = {
      schema: 'pulse.dashboard.v2',
      id: 'weekly',
      section: 'ops',
      title: 'Weekly review',
      visibility: 'shared',
      summary: 'What moved this week.',
      blocks: [
        {
          id: 'k',
          type: 'kpis',
          tiles: [
            {
              id: 'a',
              label: 'Tickets',
              value: 42,
              delta: -12,
              sense: 'up-bad',
              format: 'integer',
              target: 60,
              sparkline: [50, 48, 45, 42],
            },
          ],
        },
        { id: 'c', type: 'callout', tone: 'warning', markdown: 'Two SLAs at risk.' },
        {
          id: 'cols',
          type: 'columns',
          ratio: [2, 1],
          blocks: [
            {
              id: 't',
              type: 'table',
              columns: [
                { field: 'name', label: 'Name' },
                { field: 'n', label: 'Count', format: 'integer' },
              ],
              dataSource: { ref: 'ds', query: { select: [{ col: 'name' }, { col: 'n' }] } },
            },
            { id: 'p', type: 'text', markdown: '## Notes\n\n- one\n- two', tone: 'note' },
          ],
        },
      ],
    };
    const tableDs = { ref: 'ds', query: { select: [{ col: 'name' }, { col: 'n' }] } };
    const html = renderToStaticMarkup(
      <DashboardDocument
        doc={authored}
        data={{ [dataSourceKey(tableDs)]: { rows: [{ name: 'A', n: 3 }] } }}
      />,
    );
    expect(html).toContain('dv2-delta dv2-delta-good">▼ 12%');
    expect(html).toContain('role="meter"');
    expect(html).toContain('dv2-callout dv2-callout-warning');
    expect(html).toContain('--dv2-cols:minmax(0, 2fr) minmax(0, 1fr)');
    expect(html).toContain('<td class="">A</td><td class="dv2-num">3</td>');
    expect(html).toContain('<li>one</li>');
  });
});
