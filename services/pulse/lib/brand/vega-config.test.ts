import { describe, expect, it } from 'vitest';
import { DEFAULT_BRAND, DEFAULT_BRAND_CSS_VARS, type ResolvedBrand } from './types';
import {
  brandVegaConfig,
  categoricalRangeFromBrand,
  darken,
  deepMergeVegaConfig,
  lighten,
  mergeVegaSpecConfig,
} from './vega-config';

function brandWithPrimary(primary: string): ResolvedBrand {
  return {
    ...DEFAULT_BRAND,
    usedDefaults: false,
    cssVars: {
      ...DEFAULT_BRAND_CSS_VARS,
      '--color-brand-purple': primary,
    },
  };
}

describe('brandVegaConfig', () => {
  it('range.category has ≥6 distinct colors', () => {
    const cfg = brandVegaConfig(DEFAULT_BRAND);
    const cat = (cfg.range as { category: string[] }).category;
    expect(cat.length).toBeGreaterThanOrEqual(6);
    expect(new Set(cat.map((c) => c.toLowerCase())).size).toBe(cat.length);
  });

  it('range[0] tracks brand primary', () => {
    const primary = '#00b6f6';
    const cfg = brandVegaConfig(brandWithPrimary(primary));
    const cat = (cfg.range as { category: string[] }).category;
    expect(cat[0].toLowerCase()).toBe(primary);
    expect(categoricalRangeFromBrand(brandWithPrimary(primary))[0]).toBe(primary);
  });

  it('uses cssVars for ink / border and transparent background', () => {
    const cfg = brandVegaConfig(DEFAULT_BRAND);
    expect(cfg.background).toBe('transparent');
    const axis = cfg.axis as { labelColor: string; gridColor: string; titleColor: string };
    expect(axis.labelColor).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-ink-soft']);
    expect(axis.titleColor).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-ink']);
    expect(axis.gridColor).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-border']);
    expect((cfg.mark as { tooltip: boolean }).tooltip).toBe(true);
  });

  it('does not hardcode Brightwire hex literals in module source path (reads cssVars)', () => {
    // Config for a non-default primary must not fall back to default purple as category[0]
    const cfg = brandVegaConfig(brandWithPrimary('#112233'));
    const cat = (cfg.range as { category: string[] }).category;
    expect(cat[0]).toBe('#112233');
    expect(cat[0]).not.toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-purple']);
  });

  it('defaults to DEFAULT_BRAND (loadBrand-equivalent fallback) when brand omitted on server', () => {
    const cfg = brandVegaConfig();
    const cat = (cfg.range as { category: string[] }).category;
    expect(cat.length).toBeGreaterThanOrEqual(6);
    expect(cat[0].toLowerCase()).toBe(DEFAULT_BRAND_CSS_VARS['--color-brand-purple'].toLowerCase());
  });
});

describe('deepMergeVegaConfig / mergeVegaSpecConfig', () => {
  it('spec.config overrides brand (deep, spec last wins)', () => {
    const brand = brandWithPrimary('#00b6f6');
    const brandCfg = brandVegaConfig(brand);
    const merged = deepMergeVegaConfig(brandCfg, {
      range: { category: ['#ff0000', '#00ff00'] },
      axis: { labelColor: '#abcdef' },
      background: 'white',
    });
    expect((merged.range as { category: string[] }).category[0]).toBe('#ff0000');
    expect((merged.axis as unknown as { labelColor: string }).labelColor).toBe('#abcdef');
    // brand axis titleColor preserved when not overridden
    expect((merged.axis as unknown as { titleColor: string }).titleColor).toBe(
      brand.cssVars['--color-brand-ink'],
    );
    expect(merged.background).toBe('white');
  });

  it('mergeVegaSpecConfig: defaults ← brand ← spec.config', () => {
    const brand = brandWithPrimary('#aabbcc');
    const spec = {
      mark: 'bar',
      encoding: {},
      config: {
        bar: { color: '#111111' },
        range: { category: ['#fedcba'] },
      },
    };
    const out = mergeVegaSpecConfig(spec, brand, {
      // only keys brand does not set should survive from defaults
      autosize: 'fit',
      view: { stroke: 'red' },
    });
    const config = out.config as {
      padding: number;
      autosize: string;
      bar: { color: string; tooltip?: boolean };
      range: { category: string[] };
      view: { stroke: string };
      background: string;
    };
    expect(config.autosize).toBe('fit'); // default kept (brand omits)
    expect(config.padding).toBe(4); // brand over empty default
    expect(config.bar.color).toBe('#111111'); // spec wins
    expect(config.range.category[0]).toBe('#fedcba'); // spec wins
    expect(config.range.category[0].toLowerCase()).not.toBe('#aabbcc');
    expect(config.background).toBe('transparent'); // brand
    expect(config.view.stroke).toBe('transparent'); // brand over default red
    // mark tooltip from brand remains unless overridden
    expect(config.bar.tooltip).toBe(true);
  });
});

describe('lighten/darken', () => {
  it('moves toward white / black', () => {
    expect(lighten('#000000', 0.5)).toBe('#808080');
    expect(darken('#ffffff', 0.5)).toBe('#808080');
  });
});
