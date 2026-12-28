import { describe, expect, it } from 'vitest';
import {
  applyTransform,
  bandScale,
  barPath,
  layoutBars,
  layoutLines,
  layoutStrip,
  linearScale,
  niceStep,
  orderedKeys,
  sparklinePath,
  timeScale,
} from '@/lib/dashboards/v2/charts';
import {
  formatCompact,
  formatDelta,
  formatTick,
  formatValue,
  humanize,
} from '@/lib/dashboards/v2/format';
import {
  CATEGORICAL_DARK,
  CATEGORICAL_LIGHT,
  contrast,
  oklab,
  seriesColor,
  snapAccent,
} from '@/lib/dashboards/v2/palette';

describe('scales', () => {
  it('niceStep picks 1/2/5 steps', () => {
    expect(niceStep(100, 4)).toBe(50);
    expect(niceStep(7, 4)).toBe(2);
    expect(niceStep(0.9, 4)).toBe(0.5);
  });
  it('linearScale anchors at zero and produces clean ticks', () => {
    const s = linearScale([12, 87, 40], [200, 0]);
    expect(s.domain[0]).toBe(0);
    expect(s.ticks[0]).toBe(0);
    expect(s.ticks[s.ticks.length - 1]).toBeGreaterThanOrEqual(87);
    expect(s.map(0)).toBe(200);
  });
  it('linearScale extends below zero for negatives', () => {
    const s = linearScale([-30, 10], [0, 100]);
    expect(s.domain[0]).toBeLessThanOrEqual(-30);
  });
  it('bandScale spaces categories evenly', () => {
    const b = bandScale(['a', 'b', 'c', 'd'], [0, 400], 0.5);
    expect(b.bandWidth).toBe(50);
    expect(b.center('a')).toBe(50);
    expect(b.center('d')).toBe(350);
  });
  it('timeScale picks at most ~6 ticks', () => {
    const t0 = Date.parse('2026-09-21T00:00:00Z');
    const t = timeScale([t0, t0 + 86400e3], [0, 100]);
    expect(t.ticks.length).toBeLessThanOrEqual(7);
    expect(t.map(t0)).toBe(0);
  });
});

describe('layouts', () => {
  const rows = [
    { bucket: '0-30', amount: 100, kind: 'AR' },
    { bucket: '31-60', amount: 50, kind: 'AR' },
    { bucket: '61+', amount: 25, kind: 'AR' },
    { bucket: '0-30', amount: 20, kind: 'AP' },
    { bucket: '31-60', amount: 60, kind: 'AP' },
    { bucket: '61+', amount: 5, kind: 'AP' },
  ];
  it('orderedKeys honours an explicit order then appearance', () => {
    expect(orderedKeys(rows, 'bucket', ['61+'])).toEqual(['61+', '0-30', '31-60']);
  });
  it('layoutBars caps thickness at 24px and grows from the baseline', () => {
    const L = layoutBars(rows, { kind: 'bar', x: 'bucket', y: 'amount', series: 'kind' }, 720, 260);
    expect(L.items).toHaveLength(6);
    for (const it of L.items) expect(it.w).toBeLessThanOrEqual(24);
    const tallest = L.items.reduce((a, b) => (b.h > a.h ? b : a));
    expect(tallest.value).toBe(100);
    expect(Math.round(tallest.y + tallest.h)).toBe(Math.round(L.value.map(0)));
  });
  it('layoutBars stacks with a 2px surface gap and normalizes to 1', () => {
    const L = layoutBars(
      rows,
      { kind: 'bar', x: 'bucket', y: 'amount', series: 'kind', stack: 'normalize' },
      720,
      260,
    );
    expect(L.value.domain).toEqual([0, 1]);
    const ap = L.items.filter((i) => i.series === 'AP');
    for (const it of ap) expect(it.v1).toBeCloseTo(1, 6);
    expect(ap[0].h).toBeLessThan(L.value.map(ap[0].v0) - L.value.map(ap[0].v1));
  });
  it('layoutLines uses a time axis when x parses as dates', () => {
    const t0 = Date.parse('2026-09-21T00:00:00Z');
    const series = [0, 1, 2, 3].flatMap((i) => [
      { ts: new Date(t0 + i * 3600e3).toISOString(), price: 20 + i, s: 'LZ' },
      { ts: new Date(t0 + i * 3600e3).toISOString(), price: 18 + i, s: 'HB' },
    ]);
    const L = layoutLines(series, { kind: 'line', x: 'ts', y: 'price', series: 's' }, 720, 240);
    expect(L.series.map((s) => s.name)).toEqual(['LZ', 'HB']);
    expect(L.series[0].pts).toHaveLength(4);
    expect(L.xs).toHaveLength(4);
    expect(L.xTicks.length).toBeGreaterThan(0);
  });
  it('layoutStrip sums to one and keeps the sort order', () => {
    const segs = layoutStrip(
      [
        { fuel: 'Wind', mw: 30 },
        { fuel: 'Solar', mw: 10 },
        { fuel: 'Gas', mw: 60 },
      ],
      { kind: 'strip', category: 'fuel', value: 'mw', sort: ['Solar', 'Wind'] },
    );
    expect(segs.map((s) => s.category)).toEqual(['Solar', 'Wind', 'Gas']);
    expect(segs[segs.length - 1].x1).toBeCloseTo(1, 9);
    expect(segs[2].share).toBeCloseTo(0.6, 9);
  });
  it('applyTransform filters then folds with labels', () => {
    const out = applyTransform(
      [
        { ts: 't', lz: 1, hb: 2, market: 'rt' },
        { ts: 'u', lz: 3, hb: 4, market: 'da' },
      ],
      {
        filterIn: { col: 'market', values: ['rt'] },
        fold: { columns: ['lz', 'hb'], as: ['series', 'price'], labels: { lz: 'Load Zone' } },
      },
    );
    expect(out).toEqual([
      { ts: 't', market: 'rt', series: 'Load Zone', price: 1 },
      { ts: 't', market: 'rt', series: 'hb', price: 2 },
    ]);
  });
  it('paths are well formed', () => {
    expect(barPath(10, 20, 20, 50, 'vertical')).toMatch(/^M10,70V24Q/);
    expect(barPath(0, 0, 0, 10, 'vertical')).toBe('');
    const sp = sparklinePath([1, 3, 2], 96, 28);
    expect(sp.d.startsWith('M')).toBe(true);
    expect(sp.last?.x).toBe(94);
  });
});

describe('format', () => {
  it('compact figures', () => {
    expect(formatCompact(1284)).toBe('1,284');
    expect(formatCompact(12900)).toBe('12.9K');
    expect(formatCompact(4200000, { prefix: '$' })).toBe('$4.2M');
    expect(formatCompact(-1500000)).toBe('−1.5M');
  });
  it('formatValue by role', () => {
    expect(formatValue(null, 'usd')).toBe('—');
    expect(formatValue(42.123, 'number')).toBe('42.1');
    expect(formatValue(0.125, 'ratio')).toBe('12.5%');
    expect(formatValue(12.5, 'percent')).toBe('12.5%');
    expect(formatValue(1234.5, 'usd')).toBe('$1,234.50');
    expect(formatValue(1234567, 'usd')).toBe('$1.2M');
    expect(formatValue(412.7, 'number')).toBe('412.7');
    expect(formatValue(61234, 'number')).toBe('61,234');
    expect(formatValue('2026-09-21T13:00:59.000Z', 'datetime')).toBe('Sep 21, 2026, 13:00 UTC');
    expect(formatValue(7, 'integer', 'kW')).toBe('7 kW');
    expect(formatValue('hello', 'number')).toBe('hello');
  });
  it('ticks, deltas and names', () => {
    expect(formatTick(2500, 'usd')).toBe('$2.5K');
    expect(formatTick(0.5, 'ratio')).toBe('50%');
    expect(formatDelta(12.5)).toBe('▲ 12.5%');
    expect(formatDelta(-3)).toBe('▼ 3%');
    expect(humanize('lz_houston')).toBe('Lz Houston');
    expect(humanize('renewablesPct')).toBe('Renewables Pct');
  });
});

describe('palette', () => {
  it('assigns categorical hues in fixed order and folds past eight into Other', () => {
    expect(seriesColor(0)).toBe(CATEGORICAL_LIGHT[0]);
    expect(seriesColor(7, 'dark')).toBe(CATEGORICAL_DARK[7]);
    expect(seriesColor(8)).toBe('#a3a29b');
  });
  it('every categorical slot clears the 3:1 mark contrast on the dark surface', () => {
    for (const c of CATEGORICAL_DARK) expect(contrast(c, '#1a1a19')).toBeGreaterThanOrEqual(3);
  });
  it('snapAccent lifts Brightwire purple into the lightness band and keeps in-band colors', () => {
    const snapped = snapAccent('#331956', 'light');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const L = oklab(snapped)![0];
    expect(L).toBeGreaterThanOrEqual(0.43);
    expect(L).toBeLessThanOrEqual(0.77);
    expect(contrast(snapped, '#fef7fe')).toBeGreaterThanOrEqual(3);
    expect(snapAccent('#2a78d6', 'light')).toBe('#2a78d6');
  });
});
