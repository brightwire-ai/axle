/**
 * loadBrand() — runtime spoke brand loader.
 * Reads brand.json from PULSE_BRAND_PATH (default /etc/pulse/brand/brand.json).
 * Missing/invalid → DEFAULT_BRAND (never throw).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { mapBrandColorsToCssVars } from './map-tokens';
import {
  type BrandJson,
  DEFAULT_BRAND,
  DEFAULT_BRAND_PATH,
  PRODUCT_LOGO_FALLBACK,
  type ResolvedBrand,
} from './types';

export interface LoadBrandOptions {
  /** Override path (tests). Default: env PULSE_BRAND_PATH or DEFAULT_BRAND_PATH. */
  brandPath?: string;
  /** Override logo path env (tests). */
  logoPathEnv?: string;
  /** fs read inject for tests. */
  readFile?: (path: string, enc: 'utf8') => string;
  exists?: (path: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

function safeReadJson(
  path: string,
  readFile: (p: string, enc: 'utf8') => string,
): BrandJson | null {
  try {
    const raw = readFile(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as BrandJson;
  } catch {
    return null;
  }
}

/**
 * Logo resolution order (sidebar chrome is a ~40×40 square):
 * 1. brand.json.logo / logoUrl (http(s), absolute file, or site path)
 * 2. PULSE_BRAND_LOGO_PATH env
 * 3. brand-icon.svg / brand-icon.png beside brand.json (preferred square mark)
 * 4. logo-light.svg / logo-dark.svg beside brand.json
 * 5. product mark /brand-icon.png (Brightwire purple + gold bulb default)
 *
 * Local SVG/PNG/JPEG/WebP/ICO files are embedded as data URIs so the browser
 * can render without a static file server mount (ConfigMap path is not public HTTP).
 * Prefer square glyphs (favicon / apple-touch / cropped mark). Wide wordmarks
 * crush illegibly in the header tile.
 */
export function resolveLogo(opts: {
  brand: BrandJson | null;
  brandDir: string | null;
  logoPathEnv?: string;
  exists: (path: string) => boolean;
  readFile: (path: string, enc: 'utf8') => string;
  /** Optional binary read for raster logos (tests inject). */
  readFileBinary?: (path: string) => Buffer;
}): Pick<ResolvedBrand, 'logoSrc' | 'logoIsFallback' | 'logoSource'> {
  const { brand, brandDir, logoPathEnv, exists, readFile } = opts;
  const readFileBinary =
    opts.readFileBinary ??
    ((p: string) => {
      // Lazy require keeps unit tests that only mock utf8 reads working.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('node:fs') as typeof import('node:fs');
      return fs.readFileSync(p);
    });

  const tryFile = (
    filePath: string,
    source: ResolvedBrand['logoSource'],
  ): Pick<ResolvedBrand, 'logoSrc' | 'logoIsFallback' | 'logoSource'> | null => {
    if (!exists(filePath)) return null;
    try {
      const lower = filePath.toLowerCase();
      if (lower.endsWith('.svg')) {
        const svg = readFile(filePath, 'utf8');
        const b64 = Buffer.from(svg, 'utf8').toString('base64');
        return {
          logoSrc: `data:image/svg+xml;base64,${b64}`,
          logoIsFallback: false,
          logoSource: source,
        };
      }
      const mime = lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.jpg') || lower.endsWith('.jpeg')
          ? 'image/jpeg'
          : lower.endsWith('.webp')
            ? 'image/webp'
            : lower.endsWith('.gif')
              ? 'image/gif'
              : lower.endsWith('.ico')
                ? 'image/x-icon'
                : null;
      if (mime) {
        const buf = readFileBinary(filePath);
        return {
          logoSrc: `data:${mime};base64,${buf.toString('base64')}`,
          logoIsFallback: false,
          logoSource: source,
        };
      }
      return null;
    } catch {
      return null;
    }
  };

  const logoField =
    (typeof brand?.logo === 'string' && brand.logo.trim()) ||
    (typeof brand?.logoUrl === 'string' && brand.logoUrl.trim()) ||
    '';

  if (logoField) {
    if (/^https?:\/\//i.test(logoField) || logoField.startsWith('data:')) {
      return {
        logoSrc: logoField,
        logoIsFallback: false,
        logoSource: 'brand.json',
      };
    }
    if (logoField.startsWith('/') && !logoField.startsWith('//')) {
      // Site-relative public path (e.g. /brand/logo.svg) or absolute fs path
      if (exists(logoField)) {
        const embedded = tryFile(logoField, 'brand.json');
        if (embedded) return embedded;
      }
      // Treat as public URL path (served by Next/public or ingress)
      if (!logoField.startsWith('/etc/') && !logoField.startsWith('/var/')) {
        return {
          logoSrc: logoField,
          logoIsFallback: false,
          logoSource: 'brand.json',
        };
      }
      const embedded = tryFile(logoField, 'brand.json');
      if (embedded) return embedded;
    }
    if (isAbsolute(logoField)) {
      const embedded = tryFile(logoField, 'brand.json');
      if (embedded) return embedded;
    }
    if (brandDir) {
      const embedded = tryFile(join(brandDir, logoField), 'brand.json');
      if (embedded) return embedded;
    }
  }

  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (logoPathEnv && logoPathEnv.trim()) {
    const p = logoPathEnv.trim();
    if (/^https?:\/\//i.test(p) || p.startsWith('data:')) {
      return { logoSrc: p, logoIsFallback: false, logoSource: 'env' };
    }
    const embedded = tryFile(p, 'env');
    if (embedded) return embedded;
    if (p.startsWith('/') && !p.startsWith('/etc/') && !p.startsWith('/var/')) {
      return { logoSrc: p, logoIsFallback: false, logoSource: 'env' };
    }
  }

  if (brandDir) {
    // Square chrome mark first — wide wordmarks look crushed at 40×40.
    const iconSvg = tryFile(join(brandDir, 'brand-icon.svg'), 'brand.json');
    if (iconSvg) return iconSvg;
    const iconPng = tryFile(join(brandDir, 'brand-icon.png'), 'brand.json');
    if (iconPng) return iconPng;
    const light = tryFile(join(brandDir, 'logo-light.svg'), 'logo-light.svg');
    if (light) return light;
    const dark = tryFile(join(brandDir, 'logo-dark.svg'), 'logo-dark.svg');
    if (dark) return dark;
  }

  return {
    logoSrc: PRODUCT_LOGO_FALLBACK,
    logoIsFallback: true,
    logoSource: 'fallback',
  };
}

/**
 * Load and resolve brand for the current spoke.
 * Never throws — always returns a usable ResolvedBrand.
 */
export function loadBrand(options: LoadBrandOptions = {}): ResolvedBrand {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? ((p, enc) => readFileSync(p, enc));
  const exists = options.exists ?? ((p) => existsSync(p));
  const brandPath = options.brandPath ?? env.PULSE_BRAND_PATH ?? DEFAULT_BRAND_PATH;
  const logoPathEnv = options.logoPathEnv ?? env.PULSE_BRAND_LOGO_PATH ?? undefined;

  const clientName =
    (env.PULSE_CLIENT_NAME || env.NEXT_PUBLIC_PULSE_CLIENT_NAME || '').trim() ||
    DEFAULT_BRAND.displayName;

  if (!exists(brandPath)) {
    return {
      ...DEFAULT_BRAND,
      displayName: clientName,
      notes: [`brand file missing: ${brandPath}; using defaults`],
    };
  }

  const raw = safeReadJson(brandPath, readFile);
  if (!raw) {
    return {
      ...DEFAULT_BRAND,
      displayName: clientName,
      notes: [`brand file invalid/unreadable: ${brandPath}; using defaults`],
    };
  }

  const brandDir = dirname(brandPath);
  const mapped = mapBrandColorsToCssVars(raw.colors);
  const logo = resolveLogo({
    brand: raw,
    brandDir,
    logoPathEnv,
    exists,
    readFile,
  });

  const displayName =
    (typeof raw.displayName === 'string' && raw.displayName.trim()) ||
    (typeof raw.title === 'string' && raw.title.trim()) ||
    clientName;

  const slug =
    (typeof raw.slug === 'string' && raw.slug.trim()) ||
    (env.PULSE_CLIENT_SLUG || '').trim() ||
    'spoke';

  return {
    slug,
    displayName,
    cssVars: mapped.cssVars,
    logoSrc: logo.logoSrc,
    logoIsFallback: logo.logoIsFallback,
    logoSource: logo.logoSource,
    usedDefaults: false,
    notes: mapped.notes,
  };
}

/** Build :root CSS text for injection after globals.css. */
export function brandCssVarsToStyleText(brand: ResolvedBrand, pageBackground?: string): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(brand.cssVars)) {
    lines.push(`${k}: ${v};`);
  }
  if (pageBackground) {
    lines.push(`--background: ${pageBackground};`);
  }
  return `:root {\n  ${lines.join('\n  ')}\n}`;
}
