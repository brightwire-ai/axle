import { brandCssVarsToStyleText, type loadBrand } from './load-brand';
import { resolvePageBackground } from './map-tokens';
import type { ResolvedBrand } from './types';

type Brand = ResolvedBrand | ReturnType<typeof loadBrand>;

/**
 * Injects runtime brand CSS variables on :root.
 * Must render in <head> AFTER globals.css so Tailwind v4 @theme utilities cascade.
 */
export function BrandStyle({ brand }: { brand: Brand }) {
  const pageBg = resolvePageBackground(brand.cssVars);
  const css = brandCssVarsToStyleText(brand, pageBg);
  return (
    <style
      data-pulse-brand="1"
      // Server component: safe, our own tokens only.
      // biome-ignore lint/security/noDangerouslySetInnerHtml: html injection is existing behavior
      dangerouslySetInnerHTML={{ __html: css }}
    />
  );
}
