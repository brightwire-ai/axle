/**
 * Brand-driven Vega / Vega-Lite config.
 * Colors come only from ResolvedBrand.cssVars (or loadBrand() / DOM :root).
 */

import { hexToRgb, normalizeHex } from './color';
import {
  type BrandCssVars,
  DEFAULT_BRAND,
  DEFAULT_BRAND_CSS_VARS,
  type HexColor,
  type ResolvedBrand,
  THEMEABLE_CSS_VARS,
  type ThemeableCssVar,
} from './types';

// Intentionally no import of load-brand (node:fs) — this module is client-safe
// for vega-panel. Server callers may pass loadBrand() explicitly.

/** App sans stack (matches globals.css --font-sans / Manrope). */
export const BRAND_VEGA_FONT =
  'Manrope, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export type VegaConfigObject = Record<string, unknown>;

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function rgbToHex(r: number, g: number, b: number): HexColor {
  const h = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** Mix hex toward white (amount 0–1). */
export function lighten(hex: string, amount: number): HexColor {
  const rgb = hexToRgb((normalizeHex(hex) ?? hex) as HexColor);
  if (!rgb) return (normalizeHex(hex) ?? '#888888') as HexColor;
  const t = Math.max(0, Math.min(1, amount));
  return rgbToHex(rgb.r + (255 - rgb.r) * t, rgb.g + (255 - rgb.g) * t, rgb.b + (255 - rgb.b) * t);
}

/** Mix hex toward black (amount 0–1). */
export function darken(hex: string, amount: number): HexColor {
  const rgb = hexToRgb((normalizeHex(hex) ?? hex) as HexColor);
  if (!rgb) return (normalizeHex(hex) ?? '#888888') as HexColor;
  const t = Math.max(0, Math.min(1, amount));
  return rgbToHex(rgb.r * (1 - t), rgb.g * (1 - t), rgb.b * (1 - t));
}

/**
 * Build ≥6 distinct categorical colors from brand primary + accent
 * (and related tokens), using tints/shades — no hardcoded brand hex.
 */
export function categoricalRangeFromBrand(brand: ResolvedBrand): string[] {
  const v = brand.cssVars;
  const primary = v['--color-brand-purple'];
  const primaryMid = v['--color-brand-purple-mid'];
  const accent = v['--color-brand-gold'];
  const accentDeep = v['--color-brand-gold-deep'];
  const forest = v['--color-brand-forest'];
  const muted = v['--color-brand-muted'];

  const candidates = [
    primary,
    accent,
    primaryMid,
    accentDeep,
    lighten(primary, 0.35),
    darken(accent, 0.25),
    forest,
    lighten(accent, 0.2),
    darken(primary, 0.2),
    muted,
  ];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    const n = normalizeHex(c) ?? String(c).toLowerCase();
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(n);
    if (out.length >= 8) break;
  }

  // Guarantee ≥6 even on degenerate palettes.
  let step = 0.15;
  let guard = 0;
  while (out.length < 6 && guard < 24) {
    guard += 1;
    const base = out[out.length % Math.max(out.length, 1)] ?? primary;
    const next = out.length % 2 === 0 ? lighten(base, step) : darken(base, step);
    const n = normalizeHex(next) ?? next;
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
    step += 0.08;
  }

  return out;
}

/** Deep merge plain objects; arrays and non-objects replaced by source. Spec-last wins. */
export function deepMergeVegaConfig<T extends VegaConfigObject>(
  ...parts: Array<T | VegaConfigObject | null | undefined>
): T {
  const isObj = (x: unknown): x is VegaConfigObject =>
    typeof x === 'object' && x !== null && !Array.isArray(x);

  let acc: VegaConfigObject = {};
  for (const part of parts) {
    if (!part || !isObj(part)) continue;
    acc = mergeTwo(acc, part);
  }
  return acc as T;
}

function mergeTwo(a: VegaConfigObject, b: VegaConfigObject): VegaConfigObject {
  const out: VegaConfigObject = { ...a };
  for (const [k, bv] of Object.entries(b)) {
    const av = out[k];
    if (
      typeof av === 'object' &&
      av !== null &&
      !Array.isArray(av) &&
      typeof bv === 'object' &&
      bv !== null &&
      !Array.isArray(bv)
    ) {
      out[k] = mergeTwo(av as VegaConfigObject, bv as VegaConfigObject);
    } else {
      out[k] = bv;
    }
  }
  return out;
}

/**
 * Read runtime brand tokens from :root (BrandStyle / globals cascade).
 * Client-safe — no fs. Falls back to DEFAULT_BRAND cssVars per missing token.
 */
export function brandFromDocument(
  doc: Document | null | undefined = typeof document !== 'undefined' ? document : null,
): ResolvedBrand {
  if (!doc?.documentElement || typeof getComputedStyle === 'undefined') {
    return { ...DEFAULT_BRAND, cssVars: { ...DEFAULT_BRAND_CSS_VARS } };
  }
  const style = getComputedStyle(doc.documentElement);
  const cssVars = { ...DEFAULT_BRAND_CSS_VARS } as BrandCssVars;
  let any = false;
  for (const key of THEMEABLE_CSS_VARS) {
    const raw = style.getPropertyValue(key).trim();
    const hex = normalizeHex(raw);
    if (hex) {
      cssVars[key as ThemeableCssVar] = hex;
      any = true;
    }
  }
  return {
    ...DEFAULT_BRAND,
    cssVars,
    usedDefaults: !any,
    notes: any ? ['brandFromDocument: css vars'] : ['brandFromDocument: defaults'],
  };
}

/**
 * Resolve brand for Vega: explicit arg → document CSS (browser) → DEFAULT_BRAND.
 * Client-safe (no fs). Server kit resolution: pass `loadBrand()` as `brand`.
 * (Matches loadBrand never-throw defaults when kit missing.)
 */
export function resolveBrandForVega(brand?: ResolvedBrand): ResolvedBrand {
  if (brand) return brand;
  if (typeof document !== 'undefined') {
    return brandFromDocument(document);
  }
  return { ...DEFAULT_BRAND, cssVars: { ...DEFAULT_BRAND_CSS_VARS } };
}

/**
 * Vega/Vega-Lite config driven entirely from brand.cssVars.
 * background is transparent so panel cards provide surface.
 */
export function brandVegaConfig(brand?: ResolvedBrand): VegaConfigObject {
  const b = resolveBrandForVega(brand);
  const v = b.cssVars;
  const ink = v['--color-brand-ink'];
  const inkSoft = v['--color-brand-ink-soft'];
  const border = v['--color-brand-border'];
  const category = categoricalRangeFromBrand(b);

  const axis = {
    domainColor: border,
    gridColor: border,
    gridOpacity: 0.85,
    labelColor: inkSoft,
    titleColor: ink,
    tickColor: border,
    domainWidth: 1,
    labelFont: BRAND_VEGA_FONT,
    titleFont: BRAND_VEGA_FONT,
    labelFontSize: 11,
    titleFontSize: 12,
  };

  const legend = {
    labelColor: inkSoft,
    titleColor: ink,
    labelFont: BRAND_VEGA_FONT,
    titleFont: BRAND_VEGA_FONT,
    symbolStrokeColor: border,
  };

  const title = {
    color: ink,
    font: BRAND_VEGA_FONT,
    fontSize: 14,
    fontWeight: 600,
    subtitleColor: inkSoft,
    subtitleFont: BRAND_VEGA_FONT,
  };

  return {
    background: 'transparent',
    padding: 4,
    font: BRAND_VEGA_FONT,
    range: {
      category,
      heatmap: [
        lighten(v['--color-brand-purple'], 0.55),
        v['--color-brand-purple'],
        v['--color-brand-gold'],
      ],
      ramp: [
        lighten(v['--color-brand-purple'], 0.5),
        v['--color-brand-purple-mid'],
        v['--color-brand-purple'],
      ],
    },
    axis,
    axisX: { ...axis },
    axisY: { ...axis },
    legend,
    title,
    style: {
      'guide-label': {
        fill: inkSoft,
        font: BRAND_VEGA_FONT,
      },
      'guide-title': {
        fill: ink,
        font: BRAND_VEGA_FONT,
      },
      'group-title': {
        fill: ink,
        font: BRAND_VEGA_FONT,
      },
    },
    // Tooltip-friendly marks — do not disable interactions / tooltips.
    mark: {
      tooltip: true,
    },
    bar: {
      color: category[0],
      tooltip: true,
    },
    point: {
      color: category[0],
      tooltip: true,
    },
    line: {
      color: category[0],
      tooltip: true,
    },
    area: {
      color: category[0],
      tooltip: true,
    },
    arc: {
      tooltip: true,
    },
    text: {
      fill: ink,
      font: BRAND_VEGA_FONT,
      tooltip: true,
    },
    rule: {
      color: border,
      stroke: border,
      tooltip: true,
    },
    view: {
      stroke: 'transparent',
    },
  };
}

/**
 * Merge order: vega defaults ← brand config ← spec.config (spec last wins).
 */
export function mergeVegaSpecConfig(
  spec: Record<string, unknown>,
  brand?: ResolvedBrand,
  vegaDefaults: VegaConfigObject = {},
): Record<string, unknown> {
  const brandPublic = brandVegaConfig(brand);
  const specConfig =
    spec.config && typeof spec.config === 'object' && !Array.isArray(spec.config)
      ? (spec.config as VegaConfigObject)
      : {};
  const config = deepMergeVegaConfig(vegaDefaults, brandPublic, specConfig);
  return {
    ...spec,
    config,
  };
}
