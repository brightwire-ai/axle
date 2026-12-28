/**
 * Color helpers for brand token validation, luminance, and contrast.
 * No external deps — hex only for brand.json.
 */

import { type HexColor, SURFACE_PRIMARY_LUMINANCE_EPSILON, WCAG_AA_CONTRAST } from './types';

const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Normalize #RGB / #RRGGBB to lowercase #rrggbb. Returns null if invalid. */
export function normalizeHex(input: unknown): HexColor | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!HEX_RE.test(s)) return null;
  if (s.length === 4) {
    const r = s[1];
    const g = s[2];
    const b = s[3];
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return s.toLowerCase();
}

export function isValidHex(input: unknown): input is HexColor {
  return normalizeHex(input) !== null;
}

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function hexToRgb(hex: HexColor): Rgb | null {
  const n = normalizeHex(hex);
  if (!n) return null;
  return {
    r: parseInt(n.slice(1, 3), 16),
    g: parseInt(n.slice(3, 5), 16),
    b: parseInt(n.slice(5, 7), 16),
  };
}

/** Relative luminance per WCAG 2.x (sRGB). */
export function relativeLuminance(hex: HexColor): number {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const R = lin(rgb.r);
  const G = lin(rgb.g);
  const B = lin(rgb.b);
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

/** Contrast ratio between two hex colors (WCAG). Always ≥ 1. */
export function contrastRatio(a: HexColor, b: HexColor): number {
  const L1 = relativeLuminance(a);
  const L2 = relativeLuminance(b);
  const lighter = Math.max(L1, L2);
  const darker = Math.min(L1, L2);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * True when surface candidate is unusable next to primary
 * (e.g. a kit whose bgLight === primary → no visible surface distinction).
 */
export function isUnusableSurfaceVsPrimary(
  surfaceHex: HexColor,
  primaryHex: HexColor,
  epsilon = SURFACE_PRIMARY_LUMINANCE_EPSILON,
): boolean {
  const s = normalizeHex(surfaceHex);
  const p = normalizeHex(primaryHex);
  if (!s || !p) return true;
  if (s === p) return true;
  return Math.abs(relativeLuminance(s) - relativeLuminance(p)) < epsilon;
}

/**
 * Choose on-primary text: dark ink on light primary, light surface on dark primary.
 * Prefers the option that meets WCAG AA (4.5:1); falls back to higher-contrast pick.
 */
export function deriveOnPrimaryText(
  primaryHex: HexColor,
  darkText = '#1a0d2b',
  lightText = '#fef7fe',
): HexColor {
  const p = normalizeHex(primaryHex) ?? primaryHex;
  const dark = normalizeHex(darkText) ?? '#1a0d2b';
  const light = normalizeHex(lightText) ?? '#fef7fe';
  const cDark = contrastRatio(p, dark);
  const cLight = contrastRatio(p, light);
  const darkOk = cDark >= WCAG_AA_CONTRAST;
  const lightOk = cLight >= WCAG_AA_CONTRAST;
  if (darkOk && !lightOk) return dark;
  if (lightOk && !darkOk) return light;
  // both or neither: pick higher contrast
  return cDark >= cLight ? dark : light;
}

/** Ensure primary text pair reaches AA — returns preferred text color. */
export function ensureTextContrast(
  bg: HexColor,
  preferredText: HexColor,
  fallbackText: HexColor,
): { text: HexColor; adjusted: boolean } {
  const bgN = normalizeHex(bg) ?? bg;
  const pref = normalizeHex(preferredText) ?? preferredText;
  const fb = normalizeHex(fallbackText) ?? fallbackText;
  if (contrastRatio(bgN, pref) >= WCAG_AA_CONTRAST) {
    return { text: pref, adjusted: false };
  }
  if (contrastRatio(bgN, fb) >= WCAG_AA_CONTRAST) {
    return { text: fb, adjusted: true };
  }
  // last resort: pure black/white
  const black = '#000000';
  const white = '#ffffff';
  const best = contrastRatio(bgN, black) >= contrastRatio(bgN, white) ? black : white;
  return { text: best, adjusted: true };
}
