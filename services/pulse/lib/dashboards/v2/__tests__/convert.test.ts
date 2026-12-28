import { describe, expect, it } from 'vitest';
import type { VegaLitePanel } from '@/lib/dashboards/types';
import {
  convertV1ToV2,
  formatFromD3,
  vegaTextTile,
  vegaToChart,
} from '@/lib/dashboards/v2/convert';
import { walkBlocks } from '@/lib/dashboards/v2/types';
import { validateDashboardV2 } from '@/lib/dashboards/v2/validate';
import { validateAgainstSchema } from '@/lib/schema';
import { energyGrid, financeGrid } from './fixtures';

const NOW = () => '2026-09-22T00:00:00.000Z';

describe('convertV1ToV2 — energy-kiosk-shaped grid', () => {
  const doc = convertV1ToV2(energyGrid(), { now: NOW });

  it('produces a valid pulse.dashboard.v2 document (schema + rules)', () => {
    expect(validateAgainstSchema('pulse-dashboard.v2', doc)).toEqual([]);
    expect(validateDashboardV2(doc)).toEqual([]);
    expect(doc.migratedFrom).toEqual({
      schema: 'pulse.dashboard.v1',
      id: 'site-energy',
      section: 'operations',
      convertedAt: NOW(),
    });
  });

  it('turns the leading markdown into eyebrow + summary and the trailing Source into the footer', () => {
    expect(doc.eyebrow).toBe('Example Site · electricity, right now');
    expect(doc.summary).toMatch(/^\*\*Site load is split/);
    expect(doc.footer).toMatch(/^\*\*Source:\*\* grid operator/);
    expect(doc.footer).not.toContain('\n\n\n');
  });

  it('merges the eight Vega text marks into two KPI bands of four tiles', () => {
    const kpis = [...walkBlocks(doc.blocks)].filter((b) => b.type === 'kpis');
    expect(kpis.map((k) => k.type === 'kpis' && k.tiles.length)).toEqual([4, 4]);
    const first = kpis[0];
    if (first.type !== 'kpis') throw new Error('unreachable');
    expect(first.tiles[0]).toMatchObject({
      id: 'hero-load',
      label: 'Site load (kW)',
      field: 'site_load_kw',
      format: 'number',
    });
    expect(first.tiles[0].dataSource?.ref).toBe('site-snapshot');
    const second = kpis[1];
    if (second.type !== 'kpis') throw new Error('unreachable');
    expect(second.tiles.map((t) => t.format)).toEqual(['number', 'usd', 'usd', 'usd']);
  });

  it('makes section headers out of heading-only markdown panels and nests what follows', () => {
    const sections = doc.blocks.filter((b) => b.type === 'section');
    expect(sections.map((s) => s.type === 'section' && s.title)).toEqual([
      'Fuel Sources',
      'Prices',
    ]);
    const fuel = sections[0];
    if (fuel.type !== 'section') throw new Error('unreachable');
    expect(fuel.subtitle).toMatch(/^Live grid mix/);
    expect(fuel.blocks.map((b) => b.type)).toEqual(['chart', 'columns']);
  });

  it('maps a normalized single-bar Vega spec to a strip and a facet of lines to sparklines', () => {
    const all = [...walkBlocks(doc.blocks)];
    const strip = all.find((b) => b.id === 'fuel-mix-strip');
    expect(strip?.type === 'chart' && strip.chart).toMatchObject({
      kind: 'strip',
      category: 'fuel',
      value: 'mw_plot',
      sort: ['Solar', 'Wind', 'Hydro', 'Storage', 'Natural Gas', 'Coal', 'Nuclear', 'Other'],
    });
    const sparks = all.find((b) => b.id === 'fuel-sparklines');
    expect(sparks?.type === 'chart' && sparks.chart).toMatchObject({
      kind: 'sparklines',
      x: 'ts',
      y: 'mw',
      series: 'fuel',
      seriesOrder: ['Solar', 'Wind'],
    });
  });

  it('keeps the filter and the fold/calculate transforms the chart layer supports', () => {
    const all = [...walkBlocks(doc.blocks)];
    const split = all.find((b) => b.id === 'split-hbar');
    expect(split?.type).toBe('chart');
    if (split?.type !== 'chart') return;
    expect(split.chart).toMatchObject({
      kind: 'bar',
      orient: 'horizontal',
      x: 'label',
      y: 'value_kw',
    });
    expect(split.transform?.filterIn).toEqual({
      col: 'metric',
      values: ['stack_renewable', 'stack_fossil'],
    });
    const prices = all.find((b) => b.id === 'prices');
    if (prices?.type !== 'chart') throw new Error('prices should be a native line chart');
    expect(prices.chart).toMatchObject({
      kind: 'line',
      x: 'ts',
      y: 'price',
      series: 'series',
      xType: 'time',
    });
    expect(prices.transform?.fold).toEqual({
      columns: ['zone_a', 'zone_b'],
      as: ['series', 'price'],
      labels: { zone_a: 'Zone A', zone_b: 'Zone B' },
    });
  });

  it('keeps side-by-side panels side by side with the v1 widths as the ratio', () => {
    const cols = doc.blocks.find((b) => b.type === 'columns');
    if (cols?.type !== 'columns') throw new Error('expected a columns block');
    expect(cols.ratio).toEqual([7, 5]);
    expect(cols.blocks.map((b) => b.id)).toEqual(['day-shape', 'split-hbar']);
    const area = cols.blocks[0];
    expect(area.type === 'chart' && area.chart).toMatchObject({
      kind: 'line',
      area: true,
      x: 'ts',
      y: 'load_kw',
    });
  });

  it('is deterministic', () => {
    expect(convertV1ToV2(energyGrid(), { now: NOW })).toEqual(doc);
  });
});

describe('convertV1ToV2 — finance-overview-shaped grid', () => {
  const doc = convertV1ToV2(financeGrid(), { now: NOW });

  it('is valid and keeps the description as the summary', () => {
    expect(validateAgainstSchema('pulse-dashboard.v2', doc)).toEqual([]);
    expect(validateDashboardV2(doc)).toEqual([]);
    expect(doc.summary).toMatch(/^Finance surface/);
  });

  it('lifts the "Data refreshed" text mark into the document as-of stamp', () => {
    expect(doc.asOf).toMatchObject({ field: 'as_of_ts', label: 'Data refreshed' });
    expect(doc.asOf?.dataSource.ref).toBe('ledger-snapshot');
    expect([...walkBlocks(doc.blocks)].some((b) => b.id === 'refresh-as-of')).toBe(false);
  });

  it('keeps tables as tables and bars as native bar charts with the author category order', () => {
    const all = [...walkBlocks(doc.blocks)];
    const table = all.find((b) => b.id === 'open-ar-table');
    expect(table?.type).toBe('table');
    if (table?.type === 'table')
      expect(table.columns.find((c) => c.field === 'amount')).toMatchObject({
        format: 'usd',
        align: 'right',
      });
    const aging = all.find((b) => b.id === 'ar-aging');
    expect(aging?.type === 'chart' && aging.chart).toMatchObject({
      kind: 'bar',
      x: 'aging_bucket',
      y: 'amount',
      orient: 'vertical',
      format: 'usd',
      sort: ['0-30', '31-60', '61-90', '90+'],
    });
    const kpis = all.filter((b) => b.type === 'kpis');
    expect(kpis).toHaveLength(1);
    expect(kpis[0].type === 'kpis' && kpis[0].tiles.map((t) => t.id)).toEqual([
      'kpi-cash',
      'kpi-burn',
      'kpi-runway',
      'kpi-scheduled',
    ]);
    expect(all.filter((b) => b.type === 'vega')).toHaveLength(0);
    // bars and the table stay side by side (6/6), notes become a text block
    const cols = doc.blocks.find((b) => b.type === 'columns');
    expect(cols?.type === 'columns' && cols.ratio).toEqual([6, 6]);
    // a trailing "Notes" panel becomes the document footer
    expect(doc.footer).toMatch(/Read me/);
  });
});

describe('vega helpers', () => {
  it('formatFromD3 maps d3 format strings', () => {
    expect(formatFromD3('$,.0f')).toBe('usd');
    expect(formatFromD3('.1%')).toBe('ratio');
    expect(formatFromD3(',.1f')).toBe('number');
    expect(formatFromD3('.0f')).toBe('integer');
    expect(formatFromD3(undefined, 'compact')).toBe('compact');
  });

  const text = (extra: Record<string, unknown> = {}): VegaLitePanel => ({
    id: 't',
    type: 'vega-lite',
    title: 'Cash',
    grid: { x: 0, y: 0, w: 3, h: 3 },
    dataSource: { ref: 'ds', query: { select: [{ col: 'cash' }], limit: 1 } },
    spec: {
      mark: { type: 'text' },
      encoding: { text: { field: 'cash', type: 'quantitative', format: '$,.0f' } },
      ...extra,
    },
  });

  it('vegaTextTile recognises a single-row text mark and refuses a labelled one', () => {
    expect(vegaTextTile(text())).toMatchObject({
      id: 't',
      label: 'Cash',
      field: 'cash',
      format: 'usd',
    });
    const labelled = text();
    (labelled.spec.encoding as { text: { type: string } }).text.type = 'nominal';
    expect(vegaTextTile(labelled)).toBeNull();
  });

  it('vegaToChart falls back to null for layered specs (kept as vega blocks)', () => {
    const layered: VegaLitePanel = { ...text(), spec: { layer: [{ mark: 'bar' }], encoding: {} } };
    expect(vegaToChart(layered)).toBeNull();
    const grid = convertV1ToV2(
      {
        schema: 'pulse.dashboard.v1',
        id: 'x',
        section: 's',
        title: 'T',
        visibility: 'shared',
        layout: { cols: 12 },
        panels: [{ ...layered, grid: { x: 0, y: 0, w: 12, h: 6 } }],
      },
      { now: NOW },
    );
    expect(grid.blocks[0].type).toBe('vega');
  });
});
