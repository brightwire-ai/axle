/**
 * Safe brand.json colors → Pulse CSS var map.
 * NEVER maps status reds/greens to brand. Rejects unusable surface tokens.
 */

import {
  contrastRatio,
  deriveOnPrimaryText,
  hexToRgb,
  isUnusableSurfaceVsPrimary,
  isValidHex,
  normalizeHex,
  relativeLuminance,
} from './color';
import {
  type BrandCssVars,
  type BrandJson,
  type BrandJsonColors,
  DEFAULT_BRAND_CSS_VARS,
  type HexColor,
  WCAG_AA_CONTRAST,
} from './types';

export interface MapTokensResult {
  cssVars: BrandCssVars;
  notes: string[];
  /** Derived on-primary text (dark on light primary, light on dark primary). */
  onPrimary: HexColor;
}

function pickHex(colors: BrandJsonColors | undefined, key: string): HexColor | null {
  if (!colors) return null;
  return normalizeHex(colors[key]);
}

function rgbToHex(r: number, g: number, b: number): HexColor {
  const c = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** Darken hex toward black by factor 0..1 (0=unchanged, 1=black). */
function darken(hex: HexColor, factor: number): HexColor {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const t = Math.max(0, Math.min(1, factor));
  return rgbToHex(rgb.r * (1 - t), rgb.g * (1 - t), rgb.b * (1 - t));
}

/**
 * Pick a fill/title color that reaches WCAG AA against a light surface.
 * Tries candidates in order, then progressive darken of first candidate.
 */
function ensureFillContrast(
  candidates: HexColor[],
  surface: HexColor,
  fallback: HexColor,
): { fill: HexColor; note?: string } {
  for (const c of candidates) {
    if (contrastRatio(c, surface) >= WCAG_AA_CONTRAST) {
      return { fill: c };
    }
  }
  const base = candidates[0] ?? fallback;
  for (let f = 0.15; f <= 0.85; f += 0.1) {
    const d = darken(base, f);
    if (contrastRatio(d, surface) >= WCAG_AA_CONTRAST) {
      return {
        fill: d,
        note: `darkened ${base} → ${d} for ≥4.5:1 on surface ${surface}`,
      };
    }
  }
  // Last resort: near-black ink
  if (contrastRatio(fallback, surface) >= WCAG_AA_CONTRAST) {
    return {
      fill: fallback,
      note: `using ink fallback ${fallback} for fill contrast on ${surface}`,
    };
  }
  return { fill: '#000000', note: 'using #000000 for fill contrast' };
}

/**
 * Map spoke brand colors onto existing Tailwind brand tokens.
 * Per-token validation: invalid hex → keep default for that token only.
 */
export function mapBrandColorsToCssVars(
  colors: BrandJsonColors | undefined,
  defaults: BrandCssVars = DEFAULT_BRAND_CSS_VARS,
): MapTokensResult {
  const notes: string[] = [];
  const cssVars: BrandCssVars = { ...defaults };

  const primary = pickHex(colors, 'primary');
  const primaryDark = pickHex(colors, 'primaryDark');
  const primaryLight = pickHex(colors, 'primaryLight');
  const secondary = pickHex(colors, 'secondary');
  const accent = pickHex(colors, 'accent');
  const muted = pickHex(colors, 'muted');
  const border = pickHex(colors, 'border');
  const bgLight = pickHex(colors, 'bgLight');
  const light = pickHex(colors, 'light');

  if (colors) {
    for (const [k, v] of Object.entries(colors)) {
      if (v != null && v !== '' && !isValidHex(v)) {
        notes.push(`rejected invalid hex colors.${k}=${JSON.stringify(v)}`);
      }
    }
  }

  // accent → gold
  if (accent) {
    cssVars['--color-brand-gold'] = accent;
  }

  // secondary → gold-deep
  if (secondary) {
    cssVars['--color-brand-gold-deep'] = secondary;
  } else if (accent) {
    notes.push('colors.secondary missing; keeping default --color-brand-gold-deep');
  }

  if (muted) {
    cssVars['--color-brand-muted'] = muted;
  }
  if (border) {
    cssVars['--color-brand-border'] = border;
  }

  // Surfaces first (needed for contrast decisions). Never use unusable ≈primary.
  const primaryForGuard = primary ?? defaults['--color-brand-purple'];
  let surfaceLow: HexColor | null = null;
  for (const [label, candidate] of [
    ['bgLight', bgLight],
    ['light', light],
    ['primaryLight', primaryLight],
  ] as const) {
    if (!candidate) continue;
    if (isUnusableSurfaceVsPrimary(candidate, primaryForGuard)) {
      notes.push(
        `rejected colors.${label}=${candidate} (luminance≈primary); using neutral surface`,
      );
      continue;
    }
    if (!surfaceLow) surfaceLow = candidate;
  }

  if (surfaceLow) {
    cssVars['--color-brand-surface-low'] = surfaceLow;
  }

  if (primaryLight && !isUnusableSurfaceVsPrimary(primaryLight, primaryForGuard)) {
    cssVars['--color-brand-surface-mid'] = primaryLight;
    if (relativeLuminance(primaryLight) > 0.9) {
      cssVars['--color-brand-surface'] = primaryLight;
    }
  }

  // Page paper stays light — never borrow surface for on-primary text.
  const pageSurface =
    relativeLuminance(cssVars['--color-brand-surface']) >= 0.7
      ? cssVars['--color-brand-surface']
      : defaults['--color-brand-surface'];
  cssVars['--color-brand-surface'] = pageSurface;

  // Chrome fill + title color: must AA against page surface AND surface-low.
  // Prefer primaryDark for light primaries so text-brand-surface (light) works on fills.
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const ink = cssVars['--color-brand-ink'];
  // Brand-native candidates ONLY — never let the default product purple in as a
  // direct candidate, or it short-circuits the darken loop and the customer's
  // chrome falls back to OUR color instead of a darkened tone of THEIRS.
  const brandCandidates: HexColor[] = [];
  if (primary && relativeLuminance(primary) < 0.45) brandCandidates.push(primary);
  if (primaryDark) brandCandidates.push(primaryDark);
  if (primary) brandCandidates.push(primary); // even if light — darken handles it

  // Ensure AA on BOTH surfaces with a brand-native tone before any product fallback.
  // ensureFillContrast darkens candidates[0]; we want that base to be the customer's
  // primary, so put a guaranteed-brand tone first.
  const brandBase: HexColor = primary ?? primaryDark ?? defaults['--color-brand-purple'];
  const brandFirst: HexColor[] = [brandBase, ...brandCandidates.filter((c) => c !== brandBase)];

  const againstPage = ensureFillContrast(brandFirst, pageSurface, defaults['--color-brand-purple']);
  // Also must work as title text on surface-low; seed with the page-passing tone.
  const againstLow = ensureFillContrast(
    [againstPage.fill, ...brandFirst],
    cssVars['--color-brand-surface-low'],
    defaults['--color-brand-purple'],
  );

  cssVars['--color-brand-purple'] = againstLow.fill;
  if (primaryDark) {
    cssVars['--color-brand-purple-mid'] = primaryDark;
  } else if (primary) {
    cssVars['--color-brand-purple-mid'] = againstLow.fill;
    notes.push('colors.primaryDark missing; purple-mid mirrors contrast-safe purple');
  }

  if (primary && againstLow.fill !== primary) {
    notes.push(
      `chrome/title fill ${againstLow.fill} (raw primary ${primary}) for WCAG AA on light surfaces`,
    );
  }
  if (againstPage.note) notes.push(againstPage.note);
  if (againstLow.note && againstLow.note !== againstPage.note) {
    notes.push(againstLow.note);
  }

  // Status colors intentionally NOT mapped from brand.
  notes.push('status colors kept semantic (not mapped from brand)');

  return {
    cssVars,
    notes,
    onPrimary: deriveOnPrimaryText(cssVars['--color-brand-purple']),
  };
}

/** Map full brand.json (colors only for CSS). */
export function mapBrandJsonToCssVars(brand: BrandJson | null | undefined): MapTokensResult {
  return mapBrandColorsToCssVars(brand?.colors);
}

/** Light page paper for --background injection. */
export function resolvePageBackground(cssVars: BrandCssVars): HexColor {
  const surface = cssVars['--color-brand-surface'];
  if (relativeLuminance(surface) >= 0.7) return surface;
  return DEFAULT_BRAND_CSS_VARS['--color-brand-surface'];
}
