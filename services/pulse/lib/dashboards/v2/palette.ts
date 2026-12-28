/**
 * Chart color roles for the document renderer.
 *
 * Categorical hues are the validated reference palette (dataviz method: fixed
 * order, adjacent-pair CVD ΔE >= 8, normal-vision ΔE >= 15, both modes; checked
 * with the validator against the Pulse light surface #fef7fe and the dark
 * surface #1a1a19 on 2026-09-22). Three light slots sit below 3:1 contrast, so
 * every chart ships direct labels and a table twin (the relief rule).
 *
 * The tenant brand does NOT repaint series: brand tokens style the chrome
 * (eyebrow, section rules, tiles) and supply the single-series/emphasis hue,
 * snapped into the lightness band so it stays legible on both surfaces.
 * Status colors are fixed and never reused for series.
 */

export const CATEGORICAL_LIGHT = [
  '#2a78d6',
  '#eb6834',
  '#1baf7a',
  '#eda100',
  '#e87ba4',
  '#008300',
  '#4a3aa7',
  '#e34948',
] as const;
export const CATEGORICAL_DARK = [
  '#3987e5',
  '#d95926',
  '#199e70',
  '#c98500',
  '#d55181',
  '#008300',
  '#9085e9',
  '#e66767',
] as const;

export const SEQUENTIAL_BLUE = [
  '#cde2fb',
  '#b7d3f6',
  '#9ec5f4',
  '#86b6ef',
  '#6da7ec',
  '#5598e7',
  '#3987e5',
  '#2a78d6',
  '#256abf',
  '#1c5cab',
  '#184f95',
  '#104281',
  '#0d366b',
] as const;

export const STATUS = {
  good: '#0ca30c',
  warning: '#fab219',
  serious: '#ec835a',
  critical: '#d03b3b',
} as const;

/** De-emphasis / "Other" gray, per mode. */
export const OTHER = { light: '#a3a29b', dark: '#6b6a64' } as const;

export const CHROME = {
  light: {
    surface: '#fcfcfb',
    ink: '#0b0b0b',
    ink2: '#52514e',
    muted: '#898781',
    grid: '#e1e0d9',
    axis: '#c3c2b7',
  },
  dark: {
    surface: '#1a1a19',
    ink: '#ffffff',
    ink2: '#c3c2b7',
    muted: '#898781',
    grid: '#2c2c2a',
    axis: '#383835',
  },
} as const;

export type Mode = 'light' | 'dark';

/** Assign categorical hues to series in fixed order; past 8 everything folds into "Other". */
export function seriesColor(index: number, mode: Mode = 'light'): string {
  const list = mode === 'dark' ? CATEGORICAL_DARK : CATEGORICAL_LIGHT;
  return index >= 0 && index < list.length ? list[index] : OTHER[mode];
}

export const MAX_SERIES = 8;

// ---- OKLab helpers (brand accent snapping) ----------------------------------

function hexToLin(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const s2lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const h = m[1];
  return [0, 2, 4].map((i) => s2lin(parseInt(h.slice(i, i + 2), 16) / 255)) as [
    number,
    number,
    number,
  ];
}
function linToHex([r, g, b]: [number, number, number]): string {
  const lin2s = (c: number) => {
    c = Math.max(0, Math.min(1, c));
    return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  };
  return (
    '#' +
    [r, g, b]
      .map((c) =>
        Math.round(lin2s(c) * 255)
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}
export function oklab(hex: string): [number, number, number] | null {
  const lin = hexToLin(hex);
  if (!lin) return null;
  const [r, g, b] = lin;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
function oklabToHex(L: number, a: number, b: number): string {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3,
    m = m_ ** 3,
    s = s_ ** 3;
  return linToHex([
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]);
}

/** Relative luminance and WCAG contrast ratio. */
export function relLum(hex: string): number {
  const lin = hexToLin(hex);
  if (!lin) return 0;
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}
export function contrast(a: string, b: string): number {
  const la = relLum(a),
    lb = relLum(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Snap a brand hex into the categorical lightness band for the mode
 * (light L 0.43–0.77, dark 0.48–0.67) holding hue, lifting chroma to >= 0.10
 * when possible. Brightwire purple #331956 (L≈0.26) becomes a mid violet;
 * a brand that is already in band is returned unchanged.
 */
export function snapAccent(hex: string, mode: Mode = 'light'): string {
  const lab = oklab(hex);
  if (!lab) return mode === 'dark' ? CATEGORICAL_DARK[0] : CATEGORICAL_LIGHT[0];
  const [L, a, b] = lab;
  const [lo, hi] = mode === 'dark' ? [0.48, 0.67] : [0.43, 0.77];
  const target = mode === 'dark' ? 0.6 : 0.52;
  let C = Math.hypot(a, b);
  const hue = Math.atan2(b, a);
  if (C < 0.1) C = 0.12;
  const Ls = L < lo || L > hi ? target : L;
  if (Ls === L && Math.hypot(a, b) >= 0.1) return hex.toLowerCase();
  return oklabToHex(Ls, C * Math.cos(hue), C * Math.sin(hue));
}
