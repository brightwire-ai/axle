/**
 * Brand kit from the tenant bucket (PRD 22.1 "Brand kit" layer).
 *
 * The tenant content repo publishes brand/brand.json plus logo files
 * (brand-icon.svg|png, logo-light.svg, logo-dark.svg) to
 * gs://<tenant>-dashboards/brand/. This loader fetches them, caches for a few
 * minutes, and resolves through the same pure mapping the file loader uses so
 * layout, metadata and the PWA manifest all see one ResolvedBrand. A missing or
 * invalid kit falls back to the product defaults (never throws).
 */
import { getDashboardsBucket, hasTenantIdentity, withObjectRetry } from '@/lib/objects';
import { loadBrand } from './load-brand';
import { mapBrandColorsToCssVars } from './map-tokens';
import { type BrandJson, DEFAULT_BRAND, PRODUCT_LOGO_FALLBACK, type ResolvedBrand } from './types';

export const BRAND_PREFIX = 'brand/';
const LOGO_CANDIDATES: { file: string; mime: string; source: ResolvedBrand['logoSource'] }[] = [
  { file: 'brand-icon.svg', mime: 'image/svg+xml', source: 'brand.json' },
  { file: 'brand-icon.png', mime: 'image/png', source: 'brand.json' },
  { file: 'logo-light.svg', mime: 'image/svg+xml', source: 'logo-light.svg' },
  { file: 'logo-dark.svg', mime: 'image/svg+xml', source: 'logo-dark.svg' },
];
const TTL_MS = 5 * 60_000;
const MAX_LOGO_BYTES = 512 * 1024;
/** A slow bucket must never block a page render; past this the local/default kit is used. */
const FETCH_TIMEOUT_MS = 4_000;

let cache: { brand: ResolvedBrand; exp: number } | null = null;

export function resetBrandCacheForTests(): void {
  cache = null;
}

/** Pure: brand.json + optional logo bytes -> ResolvedBrand. */
export function resolveRemoteBrand(
  raw: BrandJson | null,
  logo: { mime: string; bytes: Buffer; source: ResolvedBrand['logoSource'] } | null,
  fallbackName: string,
): ResolvedBrand {
  if (!raw) {
    return {
      ...DEFAULT_BRAND,
      displayName: fallbackName,
      notes: ['brand kit missing in tenant bucket; using defaults'],
    };
  }
  const mapped = mapBrandColorsToCssVars(raw.colors);
  const logoField =
    (typeof raw.logo === 'string' && raw.logo.trim()) ||
    (typeof raw.logoUrl === 'string' && raw.logoUrl.trim()) ||
    '';
  let logoSrc = PRODUCT_LOGO_FALLBACK;
  let logoIsFallback = true;
  let logoSource: ResolvedBrand['logoSource'] = 'fallback';
  if (/^https:\/\//i.test(logoField) || logoField.startsWith('data:image/')) {
    logoSrc = logoField;
    logoIsFallback = false;
    logoSource = 'brand.json';
  } else if (logo) {
    logoSrc = `data:${logo.mime};base64,${logo.bytes.toString('base64')}`;
    logoIsFallback = false;
    logoSource = logo.source;
  }
  const displayName =
    (typeof raw.displayName === 'string' && raw.displayName.trim()) ||
    (typeof raw.title === 'string' && raw.title.trim()) ||
    fallbackName;
  return {
    slug: (typeof raw.slug === 'string' && raw.slug.trim()) || 'spoke',
    displayName,
    cssVars: mapped.cssVars,
    logoSrc,
    logoIsFallback,
    logoSource,
    usedDefaults: false,
    notes: mapped.notes,
  };
}

async function fetchBrandFromBucket(fallbackName: string): Promise<ResolvedBrand> {
  const bucket = getDashboardsBucket();
  const jsonFile = bucket.file(`${BRAND_PREFIX}brand.json`);
  const [exists] = await withObjectRetry(() => jsonFile.exists());
  if (!exists) return resolveRemoteBrand(null, null, fallbackName);
  const [buf] = await withObjectRetry(() => jsonFile.download());
  let raw: BrandJson | null = null;
  try {
    const parsed: unknown = JSON.parse(buf.toString('utf8'));
    raw =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BrandJson) : null;
  } catch {
    raw = null;
  }
  if (!raw) {
    return {
      ...DEFAULT_BRAND,
      displayName: fallbackName,
      notes: ['brand/brand.json invalid; using defaults'],
    };
  }
  let logo: { mime: string; bytes: Buffer; source: ResolvedBrand['logoSource'] } | null = null;
  for (const c of LOGO_CANDIDATES) {
    const f = bucket.file(`${BRAND_PREFIX}${c.file}`);
    const [ok] = await withObjectRetry(() => f.exists());
    if (!ok) continue;
    const [bytes] = await withObjectRetry(() => f.download());
    if (bytes.length > MAX_LOGO_BYTES) continue;
    logo = { mime: c.mime, bytes, source: c.source };
    break;
  }
  return resolveRemoteBrand(raw, logo, fallbackName);
}

/**
 * Brand for the current tenant: bucket kit when the dashboards bucket is
 * configured and reachable, else the local/default loader. Cached per pod.
 */
export async function loadBrandAsync(env: NodeJS.ProcessEnv = process.env): Promise<ResolvedBrand> {
  if (cache && cache.exp > Date.now()) return cache.brand;
  const fallbackName = (env.PULSE_CLIENT_NAME || '').trim() || DEFAULT_BRAND.displayName;
  let brand: ResolvedBrand;
  if (env.PULSE_DASHBOARDS_BUCKET && hasTenantIdentity(env)) {
    try {
      brand = await Promise.race([
        fetchBrandFromBucket(fallbackName),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`timeout after ${FETCH_TIMEOUT_MS}ms`)),
            FETCH_TIMEOUT_MS,
          ),
        ),
      ]);
    } catch (e) {
      const local = loadBrand({ env });
      brand = {
        ...local,
        displayName: local.usedDefaults ? fallbackName : local.displayName,
        notes: [
          ...local.notes,
          `brand bucket read failed: ${e instanceof Error ? e.message : String(e)}`,
        ],
      };
    }
  } else {
    const local = loadBrand({ env });
    brand = env.PULSE_DASHBOARDS_BUCKET
      ? {
          ...local,
          displayName: local.usedDefaults ? fallbackName : local.displayName,
          notes: [
            ...local.notes,
            'tenant identity not configured; brand kit in the bucket not read',
          ],
        }
      : local;
  }
  cache = { brand, exp: Date.now() + (brand.usedDefaults ? TTL_MS / 5 : TTL_MS) };
  return brand;
}
