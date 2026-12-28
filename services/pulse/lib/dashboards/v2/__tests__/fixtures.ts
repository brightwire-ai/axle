import type { DashboardSpec, Panel } from '@/lib/dashboards/types';

/**
 * Synthetic v1 grids that reproduce the *shapes* found in the legacy tenant
 * dashboards (single-row Vega text marks used as KPI tiles, heading-only
 * markdown section panels, facet-of-lines small multiples, fold + calculate
 * transforms, a normalized single-bar strip, tables, kiosk embeds) without
 * carrying any tenant content into the framework repository.
 */

const VL = 'https://vega.github.io/schema/vega-lite/v6.json';

function textTile(
  id: string,
  title: string,
  field: string,
  x: number,
  y: number,
  format?: string,
): Panel {
  return {
    id,
    type: 'vega-lite',
    title,
    grid: { x, y, w: 3, h: 3 },
    dataSource: {
      ref: 'site-snapshot',
      query: { select: [{ col: field }, { col: 'as_of' }], limit: 1 },
    },
    spec: {
      $schema: VL,
      width: 'container',
      height: 70,
      mark: { type: 'text', fontSize: 30, fontWeight: 'bold' },
      encoding: {
        text: { field, type: 'quantitative', ...(format ? { format } : {}) },
        tooltip: [{ field, type: 'quantitative' }],
      },
    },
  };
}

/** An "energy kiosk"-shaped grid: lede, two KPI rows, a 7/5 split, two sections, footer. */
export function energyGrid(): DashboardSpec {
  return {
    schema: 'pulse.dashboard.v1',
    id: 'site-energy',
    section: 'operations',
    title: 'Site and Grid Conditions',
    visibility: 'shared',
    layout: { cols: 12 },
    updatedAt: '2026-09-21T12:00:00.000Z',
    panels: [
      {
        id: 'takeaway',
        type: 'markdown',
        title: 'Takeaway',
        grid: { x: 0, y: 0, w: 12, h: 3 },
        content:
          '### Example Site · electricity, right now\n\n**Site load is split into renewable vs fossil using the live grid fuel mix.**\n\nSite kW = meter replay · fuel mix and prices = live grid operator data',
      },
      textTile('hero-load', 'Site load (kW)', 'site_load_kw', 0, 3),
      textTile('hero-ren', 'Renewable portion (kW)', 'renewable_kw', 3, 3),
      textTile('hero-fos', 'Fossil portion (kW)', 'fossil_kw', 6, 3),
      textTile('hero-pct', 'Grid renewable %', 'renewables_pct', 9, 3),
      textTile('sum-gen', 'Generation (MW)', 'gen_mw', 0, 6),
      textTile('price-a', 'Zone A ($/MWh)', 'zone_a', 3, 6, '$,.2f'),
      textTile('price-b', 'Zone B ($/MWh)', 'zone_b', 6, 6, '$,.2f'),
      textTile('price-spread', 'Spread ($/MWh)', 'spread', 9, 6, '$,.2f'),
      {
        id: 'day-shape',
        type: 'vega-lite',
        title: 'Site load · today',
        grid: { x: 0, y: 9, w: 7, h: 6 },
        dataSource: {
          ref: 'site-load',
          query: {
            select: [{ col: 'ts' }, { col: 'load_kw' }],
            where: [{ col: 'row_kind', op: '=', value: 'day_shape' }],
            orderBy: [{ col: 'ts', dir: 'asc' }],
            limit: 400,
          },
        },
        spec: {
          $schema: VL,
          width: 'container',
          height: 240,
          mark: { type: 'area', opacity: 0.2 },
          encoding: {
            x: { field: 'ts', type: 'temporal' },
            y: { field: 'load_kw', type: 'quantitative' },
          },
        },
      },
      {
        id: 'split-hbar',
        type: 'vega-lite',
        title: 'Site · renewable vs fossil',
        grid: { x: 7, y: 9, w: 5, h: 6 },
        dataSource: {
          ref: 'site-energy-split',
          query: { select: [{ col: 'label' }, { col: 'value_kw' }, { col: 'metric' }], limit: 20 },
        },
        spec: {
          $schema: VL,
          transform: [
            { filter: "datum.metric === 'stack_renewable' || datum.metric === 'stack_fossil'" },
          ],
          mark: { type: 'bar' },
          encoding: {
            y: { field: 'label', type: 'nominal', sort: ['Renewable kW', 'Fossil kW'] },
            x: { field: 'value_kw', type: 'quantitative' },
            color: { field: 'label', type: 'nominal', legend: null },
          },
        },
      },
      {
        id: 'sec-fuel',
        type: 'markdown',
        title: 'Fuel Sources',
        grid: { x: 0, y: 15, w: 12, h: 2 },
        content: '### Fuel Sources\nLive grid mix — proportional strip plus each fuel now',
      },
      {
        id: 'fuel-mix-strip',
        type: 'vega-lite',
        title: 'Grid mix · now (share)',
        grid: { x: 0, y: 17, w: 12, h: 4 },
        dataSource: {
          ref: 'fuel-mix-latest',
          query: { select: [{ col: 'fuel' }, { col: 'mw' }, { col: 'mw_plot' }], limit: 20 },
        },
        spec: {
          $schema: VL,
          mark: { type: 'bar', size: 44 },
          encoding: {
            x: { field: 'mw_plot', type: 'quantitative', stack: 'normalize' },
            color: {
              field: 'fuel',
              type: 'nominal',
              scale: {
                domain: [
                  'Solar',
                  'Wind',
                  'Hydro',
                  'Storage',
                  'Natural Gas',
                  'Coal',
                  'Nuclear',
                  'Other',
                ],
              },
            },
          },
        },
      },
      {
        id: 'fuel-latest-hbars',
        type: 'vega-lite',
        title: 'Each fuel · latest MW',
        grid: { x: 0, y: 21, w: 6, h: 7 },
        dataSource: {
          ref: 'fuel-day-stats',
          query: { select: [{ col: 'fuel' }, { col: 'latest_mw' }], limit: 20 },
        },
        spec: {
          $schema: VL,
          mark: { type: 'bar' },
          encoding: {
            y: { field: 'fuel', type: 'nominal' },
            x: { field: 'latest_mw', type: 'quantitative' },
            color: { field: 'fuel', type: 'nominal' },
          },
        },
      },
      {
        id: 'fuel-sparklines',
        type: 'vega-lite',
        title: 'Each fuel · today path',
        grid: { x: 6, y: 21, w: 6, h: 7 },
        dataSource: {
          ref: 'fuel-mix-long',
          query: {
            select: [{ col: 'ts' }, { col: 'fuel' }, { col: 'mw' }],
            orderBy: [{ col: 'ts', dir: 'asc' }],
            limit: 800,
          },
        },
        spec: {
          $schema: VL,
          facet: { field: 'fuel', type: 'nominal', sort: ['Solar', 'Wind'] },
          columns: 4,
          spec: {
            mark: 'line',
            encoding: {
              x: { field: 'ts', type: 'temporal' },
              y: { field: 'mw', type: 'quantitative' },
            },
          },
        },
      },
      {
        id: 'sec-prices',
        type: 'markdown',
        title: 'Prices',
        grid: { x: 0, y: 28, w: 12, h: 2 },
        content: '### Prices\nReal-time settlement point prices — Zone A vs Zone B',
      },
      {
        id: 'prices',
        type: 'vega-lite',
        title: 'Prices · real-time ($/MWh)',
        grid: { x: 0, y: 30, w: 12, h: 7 },
        dataSource: {
          ref: 'site-prices',
          query: {
            select: [{ col: 'ts' }, { col: 'zone_a' }, { col: 'zone_b' }, { col: 'market' }],
            where: [{ col: 'market', op: '=', value: 'rt' }],
            orderBy: [{ col: 'ts', dir: 'asc' }],
            limit: 500,
          },
        },
        spec: {
          $schema: VL,
          transform: [
            { fold: ['zone_a', 'zone_b'], as: ['series', 'price'] },
            { calculate: "datum.series === 'zone_a' ? 'Zone A' : 'Zone B'", as: 'series_label' },
          ],
          mark: { type: 'line' },
          encoding: {
            x: { field: 'ts', type: 'temporal' },
            y: { field: 'price', type: 'quantitative' },
            color: { field: 'series_label', type: 'nominal' },
          },
        },
      },
      {
        id: 'source-footer',
        type: 'markdown',
        title: 'Source',
        grid: { x: 0, y: 37, w: 12, h: 2 },
        content:
          '**Source:** grid operator · fuel mix ~5 min · prices ~15 min · site = meter replay',
      },
    ],
  };
}

/** A "finance overview"-shaped grid: refresh stamp, KPI row, bars beside tables, notes. */
export function financeGrid(): DashboardSpec {
  const kpi = (id: string, title: string, field: string, x: number, y: number): Panel => ({
    id,
    type: 'vega-lite',
    title,
    grid: { x, y, w: 3, h: 3 },
    dataSource: {
      ref: 'ledger-snapshot',
      query: {
        select: [{ col: field }, { col: 'as_of' }],
        where: [{ col: 'row_type', op: '=', value: 'kpi_wide' }],
        limit: 1,
      },
    },
    spec: {
      $schema: VL,
      mark: { type: 'text', fontSize: 28 },
      encoding: { text: { field, type: 'quantitative', format: '$,.0f' } },
    },
  });
  return {
    schema: 'pulse.dashboard.v1',
    id: 'ledger-overview',
    section: 'finance',
    title: 'Ledger Overview',
    visibility: 'shared',
    description:
      'Finance surface. System of record = the ledger via dataset ledger-snapshot. Not a ledger itself.',
    layout: { cols: 12 },
    panels: [
      {
        id: 'refresh-as-of',
        type: 'vega-lite',
        title: 'Data refreshed',
        grid: { x: 0, y: 0, w: 12, h: 2 },
        dataSource: {
          ref: 'ledger-snapshot',
          query: {
            select: [{ col: 'as_of' }, { col: 'as_of_ts' }],
            where: [{ col: 'row_type', op: '=', value: 'kpi_wide' }],
            limit: 1,
          },
        },
        spec: {
          $schema: VL,
          transform: [{ calculate: "'Last refreshed: ' + datum.as_of_ts", as: 'refresh_label' }],
          mark: { type: 'text' },
          encoding: { text: { field: 'refresh_label', type: 'nominal' } },
        },
      },
      kpi('kpi-cash', 'Cash on hand', 'cash_total', 0, 2),
      kpi('kpi-burn', 'Net burn 30d', 'burn_30d', 3, 2),
      kpi('kpi-runway', 'Runway months', 'runway_months', 6, 2),
      kpi('kpi-scheduled', 'Scheduled net 30d', 'scheduled_net_30d', 9, 2),
      {
        id: 'ar-aging',
        type: 'vega-lite',
        title: 'AR aging (open invoices)',
        grid: { x: 0, y: 5, w: 6, h: 5 },
        dataSource: {
          ref: 'ledger-snapshot',
          query: {
            select: [{ col: 'aging_bucket' }, { col: 'amount' }],
            where: [{ col: 'row_type', op: '=', value: 'ar_aging_bucket' }],
            limit: 10,
          },
        },
        spec: {
          $schema: VL,
          mark: { type: 'bar', cornerRadiusEnd: 3 },
          encoding: {
            x: { field: 'aging_bucket', type: 'nominal', sort: ['0-30', '31-60', '61-90', '90+'] },
            y: { field: 'amount', type: 'quantitative', axis: { format: '$,.0f' } },
          },
        },
      },
      {
        id: 'open-ar-table',
        type: 'table',
        title: 'Open / overdue AR',
        grid: { x: 6, y: 5, w: 6, h: 5 },
        columns: [
          { field: 'document_number', label: 'Invoice', format: 'mono' },
          { field: 'customer_name', label: 'Customer' },
          { field: 'amount', label: 'Amount', format: 'usd' },
          { field: 'days_overdue', label: 'Days', format: 'number' },
        ],
        dataSource: {
          ref: 'ledger-snapshot',
          query: {
            select: [
              { col: 'document_number' },
              { col: 'customer_name' },
              { col: 'amount' },
              { col: 'days_overdue' },
            ],
            where: [{ col: 'row_type', op: '=', value: 'ar_open' }],
            limit: 50,
          },
        },
      },
      {
        id: 'notes',
        type: 'markdown',
        title: 'Notes',
        grid: { x: 0, y: 10, w: 12, h: 3 },
        content: '### Read me\n\n- **System of record:** the ledger.\n- Figures refresh nightly.',
      },
    ],
  };
}
