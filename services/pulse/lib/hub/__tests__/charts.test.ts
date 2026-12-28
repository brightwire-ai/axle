import { describe, expect, it } from 'vitest';
import {
  bullet,
  bulletMax,
  labelSlots,
  niceScale,
  PLOT_H,
  PLOT_W,
  pct,
  stackedBars,
  yOf,
} from '../charts';

describe('niceScale', () => {
  it('rounds the maximum up to 1, 2, 2.5 or 5 x 10^k with even ticks from zero', () => {
    expect(niceScale(7.3)).toEqual({ max: 8, ticks: [0, 2, 4, 6, 8] });
    expect(niceScale(1227)).toEqual({ max: 1500, ticks: [0, 500, 1000, 1500] });
    expect(niceScale(100)).toEqual({ max: 100, ticks: [0, 25, 50, 75, 100] });
    expect(niceScale(0.03)).toMatchObject({ max: 0.03 });
  });
  it('empty, zero, negative or non-finite data still gives a drawable 0..1 axis', () => {
    for (const v of [0, -4, Number.NaN, Number.POSITIVE_INFINITY])
      expect(niceScale(v)).toEqual({ max: 1, ticks: [0, 1] });
  });
});

describe('yOf / pct', () => {
  it('maps 0 to the baseline and max to the top; clamps negatives', () => {
    expect(yOf(0, 10)).toBe(PLOT_H);
    expect(yOf(10, 10)).toBe(0);
    expect(yOf(5, 10)).toBe(PLOT_H / 2);
    expect(yOf(-3, 10)).toBe(PLOT_H);
    expect(yOf(3, 0)).toBe(PLOT_H);
  });
  it('percent strings for HTML placement', () => {
    expect(pct(250, 1000)).toBe('25%');
    expect(pct(1, 3)).toBe('33.33%');
    expect(pct(1, 0)).toBe('0%');
  });
});

describe('stackedBars', () => {
  it('stacks series bottom-up per slot on a shared nice scale', () => {
    const g = stackedBars(
      [
        [1, 2],
        [3, 6],
      ],
      2,
      { gap: 0 },
    );
    expect(g.max).toBe(8);
    expect(g.slots.map((s) => s.total)).toEqual([4, 8]);
    const [a, b] = g.slots[1].rects;
    expect(a).toMatchObject({ series: 0, value: 2, x: 500, w: 500, h: 75, y: 225 });
    expect(b).toMatchObject({ series: 1, value: 6, h: 225, y: 0 });
    expect(g.refY).toBeNull();
  });
  it('a single point fills one centred column', () => {
    const g = stackedBars([[8]], 1, { gap: 0.5 });
    expect(g.slots).toHaveLength(1);
    expect(g.slots[0]).toMatchObject({ x: 250, w: 500, total: 8 });
    expect(g.slots[0].rects[0]).toMatchObject({ y: 0, h: PLOT_H });
  });
  it('empty data: no rects, a 0..1 axis', () => {
    const g = stackedBars([], 3);
    expect(g.max).toBe(1);
    expect(g.slots.every((s) => s.rects.length === 0 && s.total === 0)).toBe(true);
    expect(stackedBars([], 0).slots).toEqual([]);
  });
  it('leaves out zero and negative segments', () => {
    expect(stackedBars([[0], [-2], [4]], 1).slots[0].rects.map((r) => r.series)).toEqual([2]);
  });
  it('the reference line raises the scale when it is above every bar', () => {
    const g = stackedBars([[2, 3]], 2, { ref: 10 });
    expect(g.max).toBe(10);
    expect(g.refY).toBe(0);
    expect(stackedBars([[2]], 1, { ref: 0 }).refY).toBeNull();
  });
  it('keeps every mark inside the plot box', () => {
    const g = stackedBars(
      [
        [3, 9, 1],
        [4, 0, 2],
      ],
      3,
    );
    for (const r of g.slots.flatMap((s) => s.rects)) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(PLOT_W);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.y + r.h).toBeLessThanOrEqual(PLOT_H + 1e-9);
    }
  });
});

describe('labelSlots', () => {
  it('first, last and about weekly in between', () => {
    expect(labelSlots(30)).toEqual([0, 7, 14, 21, 29]);
    expect(labelSlots(1)).toEqual([0]);
    expect(labelSlots(0)).toEqual([]);
    expect(labelSlots(8)).toEqual([0, 7]);
  });
});

describe('bullet', () => {
  it('actual, projected extension and target on a shared scale', () => {
    const max = bulletMax([
      { actual: 30, projected: 157.5, target: 100 },
      { actual: 120, projected: 630, target: 1000 },
    ]);
    expect(max).toBe(1000);
    expect(bullet({ actual: 30, projected: 157.5, target: 100 }, max)).toEqual({
      actualW: 30,
      projectedX: 30,
      projectedW: 127.5,
      targetX: 100,
      over: true,
    });
  });
  it('no budget and no projection', () => {
    expect(bullet({ actual: 5, projected: null, target: null }, 10)).toEqual({
      actualW: 500,
      projectedX: 500,
      projectedW: 0,
      targetX: null,
      over: false,
    });
  });
  it('clamps to the box and handles an all-zero scale', () => {
    expect(bullet({ actual: 50, projected: 80, target: 20 }, 40).actualW).toBe(PLOT_W);
    expect(bullet({ actual: 0, projected: 0, target: null }, 0)).toMatchObject({
      actualW: 0,
      projectedW: 0,
    });
    expect(bulletMax([])).toBe(1);
  });
});
