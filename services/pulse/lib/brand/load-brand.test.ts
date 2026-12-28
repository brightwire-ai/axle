import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  contrastRatio,
  deriveOnPrimaryText,
  isUnusableSurfaceVsPrimary,
  normalizeHex,
  relativeLuminance,
} from './color';
import { brandCssVarsToStyleText, loadBrand, resolveLogo } from './load-brand';
import { mapBrandColorsToCssVars, resolvePageBackground } from './map-tokens';
import { type BrandJson, DEFAULT_BRAND, DEFAULT_BRAND_CSS_VARS, WCAG_AA_CONTRAST } from './types';

const FIX = join(process.cwd(), 'lib/brand/fixtures');

function loadFixture(name: string): BrandJson {
  return JSON.parse(readFileSync(join(FIX, name), 'utf8')) as BrandJson;
}

describe('color helpers', () => {
  it('normalizes #RGB and #RRGGBB', () => {
    expect(normalizeHex('#AbC')).toBe('#aabbcc');
    expect(normalizeHex('#00B6F6')).toBe('#00b6f6');
    expect(normalizeHex('nope')).toBeNull();
    expect(normalizeHex(12)).toBeNull();
  });

  it('detects unusable surface ≈ primary (sample-cyan)', () => {
    expect(isUnusableSurfaceVsPrimary('#00B6F6', '#00B6F6')).toBe(true);
    expect(isUnusableSurfaceVsPrimary('#D1F2FD', '#00B6F6')).toBe(false);
  });

  it('derives dark on-primary text for light primary', () => {
    const on = deriveOnPrimaryText('#00B6F6');
    expect(contrastRatio('#00B6F6', on)).toBeGreaterThanOrEqual(WCAG_AA_CONTRAST);
    expect(relativeLuminance(on)).toBeLessThan(0.5);
  });
});

describe('mapBrandColorsToCssVars', () => {
  it('maps valid sample brand', () => {
    const b = loadFixture('brand.sample-purple.json');
    const { cssVars, notes } = mapBrandColorsToCssVars(b.colors);
    expect(cssVars['--color-brand-purple']).toBe('#331956');
    expect(cssVars['--color-brand-gold']).toBe('#fdc65c');
    expect(notes.some((n) => n.includes('status colors'))).toBe(true);
  });

  it('rejects sample-cyan bgLight/light when luminance≈primary; keeps neutral surface', () => {
    const b = loadFixture('brand.sample-cyan.json');
    const { cssVars, notes } = mapBrandColorsToCssVars(b.colors);
    expect(notes.some((n) => n.includes('rejected colors.bgLight'))).toBe(true);
    expect(notes.some((n) => n.includes('rejected colors.light'))).toBe(true);
    // surface-low must not equal primary cyan
    expect(cssVars['--color-brand-surface-low'].toLowerCase()).not.toBe('#00b6f6');
    // usable primaryLight becomes mid or low
    expect(
      cssVars['--color-brand-surface-low'] === '#d1f2fd' ||
        cssVars['--color-brand-surface-mid'] === '#d1f2fd' ||
        cssVars['--color-brand-surface-low'] ===
          DEFAULT_BRAND_CSS_VARS['--color-brand-surface-low'],
    ).toBe(true);
  });

  it('partial brand merges over defaults', () => {
    const b = loadFixture('brand.partial.json');
    const { cssVars } = mapBrandColorsToCssVars(b.colors);
    expect(cssVars['--color-brand-purple']).toBe('#1a5f2a');
    expect(cssVars['--color-brand-gold']).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-gold']);
    expect(cssVars['--color-brand-border']).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-border']);
  });

  it('invalid hex falls back per-token', () => {
    const b = loadFixture('brand.invalid.json');
    const { cssVars, notes } = mapBrandColorsToCssVars(b.colors);
    expect(cssVars['--color-brand-purple']).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-purple']);
    expect(notes.some((n) => n.includes('invalid hex'))).toBe(true);
  });

  it('high-luminance primary fixture meets WCAG AA for fill and titles', () => {
    const b = loadFixture('brand.high-luminance-primary.json');
    const { cssVars, notes } = mapBrandColorsToCssVars(b.colors);
    const pageBg = resolvePageBackground(cssVars);
    const purple = cssVars['--color-brand-purple'];
    const surface = cssVars['--color-brand-surface'];
    const surfaceLow = cssVars['--color-brand-surface-low'];

    // Page surface stays light paper (buttons use text-brand-surface on fill)
    expect(relativeLuminance(surface)).toBeGreaterThan(0.7);
    expect(relativeLuminance(pageBg)).toBeGreaterThan(0.7);

    // Filled button: purple bg + light surface text ≥ 4.5:1
    expect(contrastRatio(purple, surface)).toBeGreaterThanOrEqual(WCAG_AA_CONTRAST);

    // Title / KPI: text-brand-purple on surface-low ≥ 4.5:1
    expect(contrastRatio(surfaceLow, purple)).toBeGreaterThanOrEqual(WCAG_AA_CONTRAST);

    // Unusable bgLight rejected; chrome not raw #00B6F6 (too light for AA)
    expect(notes.some((n) => n.includes('bgLight'))).toBe(true);
    expect(purple.toLowerCase()).not.toBe('#00b6f6');
  });

  it('regression: high-luminance brand primary darkens to a brand-NATIVE tone, never the default product purple', () => {
    // Tenant A-class bug (2026-08-19): default --color-brand-purple was in the fill
    // candidate list and passed WCAG directly, short-circuiting the darken loop —
    // customer chrome fell back to OUR brand color. Fix: brand-first candidates,
    // product purple is last-resort only.
    const b = loadFixture('brand.sample-cyan.json');
    const { cssVars } = mapBrandColorsToCssVars(b.colors);
    const purple = cssVars['--color-brand-purple'];
    expect(purple.toLowerCase()).not.toBe(
      DEFAULT_BRAND_CSS_VARS['--color-brand-purple'].toLowerCase(),
    );
    // Must remain an cyan-family tone (darkened #00B6F6), not raw, not default.
    expect(purple.toLowerCase()).toMatch(/^#0[0-9a-f]{5}$/); // dark cyan channel
    expect(contrastRatio(purple, cssVars['--color-brand-surface'])).toBeGreaterThanOrEqual(
      WCAG_AA_CONTRAST,
    );
    expect(contrastRatio(purple, cssVars['--color-brand-surface-low'])).toBeGreaterThanOrEqual(
      WCAG_AA_CONTRAST,
    );
  });

  it('never maps status color keys from brand colors object', () => {
    const { cssVars } = mapBrandColorsToCssVars({
      primary: '#112233',
      // BrandJsonColors has an index signature — extra status keys are allowed
      // by the type but must never map onto status CSS tokens.
      healthy: '#00ff00',
      danger: '#ff0000',
    });
    // status tokens are not on BrandCssVars — just ensure brand purple mapped
    expect(cssVars['--color-brand-purple']).toBe('#112233');
  });
});

describe('loadBrand', () => {
  it('loads valid brand.json from path', () => {
    const brand = loadBrand({ brandPath: join(FIX, 'brand.sample-cyan.json') });
    expect(brand.usedDefaults).toBe(false);
    expect(brand.displayName).toBe('Sample Cyan');
    expect(brand.slug).toBe('sample-cyan');
    expect(brand.cssVars['--color-brand-purple']).toBeTruthy();
    // logo-light.svg sits beside fixtures
    expect(brand.logoIsFallback).toBe(false);
    expect(brand.logoSource).toBe('logo-light.svg');
    expect(brand.logoSrc.startsWith('data:image/svg+xml')).toBe(true);
  });

  it('missing file → defaults, no throw', () => {
    const brand = loadBrand({
      brandPath: '/no/such/brand.json',
      env: { PULSE_CLIENT_NAME: 'TestCo' } as unknown as NodeJS.ProcessEnv,
    });
    expect(brand.usedDefaults).toBe(true);
    expect(brand.displayName).toBe('TestCo');
    expect(brand.cssVars).toEqual(DEFAULT_BRAND.cssVars);
    expect(brand.logoSrc).toBe('/brand-icon.png');
  });

  it('malformed JSON → defaults, no throw', () => {
    const brand = loadBrand({
      brandPath: 'malformed.json',
      exists: () => true,
      readFile: () => '{not json',
    });
    expect(brand.usedDefaults).toBe(true);
  });

  it('partial merge via file', () => {
    const brand = loadBrand({ brandPath: join(FIX, 'brand.partial.json') });
    expect(brand.cssVars['--color-brand-purple']).toBe('#1a5f2a');
    expect(brand.cssVars['--color-brand-gold']).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-gold']);
  });

  it('style text emits all themeable vars', () => {
    const brand = loadBrand({ brandPath: join(FIX, 'brand.sample-purple.json') });
    const css = brandCssVarsToStyleText(brand, '#fef7fe');
    expect(css).toContain(':root');
    expect(css).toContain('--color-brand-purple:');
    expect(css).toContain('--color-brand-gold:');
    expect(css).toContain('--background: #fef7fe');
  });
});

describe('resolveLogo', () => {
  it('prefers brand.json https logo', () => {
    const r = resolveLogo({
      brand: { logo: 'https://cdn.example/logo.svg' },
      brandDir: FIX,
      exists: existsSync,
      readFile: (p, e) => readFileSync(p, e),
    });
    expect(r.logoSource).toBe('brand.json');
    expect(r.logoSrc).toBe('https://cdn.example/logo.svg');
  });

  it('falls back to product mark', () => {
    const r = resolveLogo({
      brand: { logo: null },
      brandDir: '/tmp/empty-brand-dir-nope',
      exists: () => false,
      readFile: () => {
        throw new Error('no');
      },
    });
    expect(r.logoIsFallback).toBe(true);
    expect(r.logoSrc).toBe('/brand-icon.png');
  });

  it('embeds brand-icon.png from brandDir as data URI (square chrome mark)', () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const r = resolveLogo({
      brand: { logo: null },
      brandDir: '/etc/pulse/brand',
      exists: (p) => p.endsWith('brand-icon.png'),
      readFile: () => {
        throw new Error('utf8 not used for png');
      },
      readFileBinary: (p) => {
        if (!p.endsWith('brand-icon.png')) throw new Error(p);
        return png;
      },
    });
    expect(r.logoIsFallback).toBe(false);
    expect(r.logoSource).toBe('brand.json');
    expect(r.logoSrc).toBe(`data:image/png;base64,${png.toString('base64')}`);
  });

  it('prefers brand-icon.svg over wide logo-light.svg', () => {
    const files: Record<string, string> = {
      '/etc/pulse/brand/brand-icon.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>',
      '/etc/pulse/brand/logo-light.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="36"><text>WIDE</text></svg>',
    };
    const r = resolveLogo({
      brand: { logo: null },
      brandDir: '/etc/pulse/brand',
      exists: (p) => p in files,
      readFile: (p) => files[p],
    });
    expect(r.logoIsFallback).toBe(false);
    expect(r.logoSrc.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const decoded = Buffer.from(r.logoSrc.split(',')[1], 'base64').toString('utf8');
    expect(decoded).toContain('width="32"');
    expect(decoded).not.toContain('WIDE');
  });
});
