/**
 * Runtime spoke brand types for Pulse.
 * brand.json is machine source of truth; BRAND.md is agent reference only.
 */

export type HexColor = string;

/** Themeable CSS custom properties (Tailwind v4 @theme tokens). */
export const THEMEABLE_CSS_VARS = [
  '--color-brand-purple',
  '--color-brand-purple-mid',
  '--color-brand-gold',
  '--color-brand-gold-deep',
  '--color-brand-surface',
  '--color-brand-surface-low',
  '--color-brand-surface-mid',
  '--color-brand-forest',
  '--color-brand-border',
  '--color-brand-ink',
  '--color-brand-ink-soft',
  '--color-brand-muted',
] as const;

export type ThemeableCssVar = (typeof THEMEABLE_CSS_VARS)[number];

export type BrandCssVars = Record<ThemeableCssVar, HexColor>;

/** Optional raw colors block from brand.json (spoke kits). */
export interface BrandJsonColors {
  primary?: string;
  primaryDark?: string;
  primaryLight?: string;
  secondary?: string;
  accent?: string;
  muted?: string;
  border?: string;
  bgLight?: string;
  light?: string;
  /** Allow extra keys; ignored at map time. */
  [key: string]: string | undefined;
}

/** Raw brand.json shape (partial OK). */
export interface BrandJson {
  slug?: string;
  displayName?: string;
  title?: string;
  description?: string;
  colors?: BrandJsonColors;
  fonts?: Record<string, string>;
  /** URL, absolute path, or null. */
  logo?: string | null;
  logoUrl?: string | null;
  wordmark?: string;
  tagline?: string;
  [key: string]: unknown;
}

/** Resolved runtime brand used by layout / chrome. */
export interface ResolvedBrand {
  slug: string;
  displayName: string;
  cssVars: BrandCssVars;
  /** Resolved logo src for <img> (URL, data URI, or product fallback path). */
  logoSrc: string;
  /** True when logo is the baked product mark. */
  logoIsFallback: boolean;
  /** Source used for logo resolution. */
  logoSource: 'brand.json' | 'logo-light.svg' | 'logo-dark.svg' | 'env' | 'fallback';
  /** True when load fell back entirely to defaults (missing/invalid file). */
  usedDefaults: boolean;
  /** Per-token notes (rejected surface, contrast adjust, etc.). */
  notes: string[];
}

/** Product default palette (globals.css @theme); the tenant brand kit overrides it at runtime. */
export const DEFAULT_BRAND_CSS_VARS: BrandCssVars = {
  '--color-brand-purple': '#331956',
  '--color-brand-purple-mid': '#4a306d',
  '--color-brand-gold': '#fdc65c',
  '--color-brand-gold-deep': '#7c5800',
  '--color-brand-surface': '#fef7fe',
  '--color-brand-surface-low': '#f8f2f8',
  '--color-brand-surface-mid': '#efe5ef',
  '--color-brand-forest': '#0d2d20',
  '--color-brand-border': '#e8dce8',
  '--color-brand-ink': '#1a0d2b',
  '--color-brand-ink-soft': '#4a3a5c',
  '--color-brand-muted': '#7a6a8a',
};

export const DEFAULT_BRAND: ResolvedBrand = {
  slug: 'default',
  displayName: 'Client',
  cssVars: { ...DEFAULT_BRAND_CSS_VARS },
  logoSrc: '/brand-icon.png',
  logoIsFallback: true,
  logoSource: 'fallback',
  usedDefaults: true,
  notes: [],
};

export const DEFAULT_BRAND_PATH = '/etc/pulse/brand/brand.json';
export const PRODUCT_LOGO_FALLBACK = '/brand-icon.png';

/** WCAG AA normal text. */
export const WCAG_AA_CONTRAST = 4.5;

/** If |Δ relative luminance| between surface candidate and primary is below this, reject surface. */
export const SURFACE_PRIMARY_LUMINANCE_EPSILON = 0.08;
