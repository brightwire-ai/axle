/**
 * PWA web app manifest builder.
 * Install name is the tenant display name (brand kit, else PULSE_CLIENT_NAME).
 */

import type { MetadataRoute } from 'next';
import { loadBrand } from '@/lib/brand';

const ICON_ENTRIES: MetadataRoute.Manifest['icons'] = [
  {
    src: '/android-chrome-192x192.png',
    sizes: '192x192',
    type: 'image/png',
    purpose: 'any',
  },
  {
    src: '/android-chrome-512x512.png',
    sizes: '512x512',
    type: 'image/png',
    purpose: 'any',
  },
  {
    src: '/icons/icon-maskable-192.png',
    sizes: '192x192',
    type: 'image/png',
    purpose: 'maskable',
  },
  {
    src: '/icons/icon-maskable-512.png',
    sizes: '512x512',
    type: 'image/png',
    purpose: 'maskable',
  },
  {
    src: '/android-chrome-192x192.png',
    sizes: '192x192',
    type: 'image/png',
    purpose: 'maskable',
  },
  {
    src: '/android-chrome-512x512.png',
    sizes: '512x512',
    type: 'image/png',
    purpose: 'maskable',
  },
];

/** Android short_name soft cap — prefer whole first word when truncating. */
export function shortInstallName(name: string, max = 12): string {
  const trimmed = name.trim();
  if (!trimmed) return 'Pulse';
  if (trimmed.length <= max) return trimmed;
  const first = trimmed.split(/\s+/)[0] || trimmed;
  if (first.length <= max) return first;
  return trimmed.slice(0, max);
}

export function buildPwaManifest(env: NodeJS.ProcessEnv = process.env): MetadataRoute.Manifest {
  const brand = loadBrand({ env });
  const theme =
    brand.cssVars['--color-brand-purple'] || brand.cssVars['--color-brand-purple-mid'] || '#331956';

  const clientName =
    (!brand.usedDefaults && brand.displayName?.trim()) ||
    (env.PULSE_CLIENT_NAME || '').trim() ||
    (env.NEXT_PUBLIC_PULSE_CLIENT_NAME || '').trim() ||
    brand.displayName?.trim() ||
    'Pulse';

  return {
    name: clientName,
    short_name: shortInstallName(clientName),
    description: `${clientName} · Pulse: dashboards, documents and the tenant admin console.`,
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: theme,
    theme_color: theme,
    icons: ICON_ENTRIES,
  };
}
