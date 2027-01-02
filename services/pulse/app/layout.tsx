import type { Metadata, Viewport } from 'next';
import { Manrope } from 'next/font/google';
import { headers } from 'next/headers';
import 'material-symbols/outlined.css';
import './globals.css';
import { OperatorBanner } from '@/components/operator-banner';
import { SessionProvider } from '@/components/session-provider';
import { Sidebar } from '@/components/sidebar';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { BrandStyle } from '@/lib/brand';
import { loadBrandAsync } from '@/lib/brand/remote';
import { hubIdentityAdminAccess } from '@/lib/hub/human-token';
import {
  getEnabledModules,
  getServiceUrls,
  isDashboardsEnabled,
  isPageforgeEnabled,
  isPublicDashboardsEnabled,
  isWikiEnabled,
  pulseMode,
  websiteMode,
} from '@/lib/modules';

// Runtime brand kit (tenant bucket) + env: nothing tenant-specific is baked in.
export const dynamic = 'force-dynamic';

const manrope = Manrope({
  variable: '--font-manrope',
  subsets: ['latin'],
  weight: ['400', '500', '600', '700', '800'],
  display: 'swap',
});

export async function generateMetadata(): Promise<Metadata> {
  await headers();
  let clientName = process.env.PULSE_CLIENT_NAME || 'Pulse';
  try {
    const brand = await loadBrandAsync();
    if (!brand.usedDefaults && brand.displayName) clientName = brand.displayName;
  } catch {
    // brand loading never throws; defensive
  }
  return {
    title: `${clientName} · Pulse`,
    description: `${clientName} Pulse: dashboards, documents and the tenant admin console.`,
    manifest: '/site.webmanifest',
    icons: {
      icon: [
        { url: '/favicon.ico' },
        { url: '/android-chrome-192x192.png', type: 'image/png', sizes: '192x192' },
        { url: '/android-chrome-512x512.png', type: 'image/png', sizes: '512x512' },
        { url: '/icons/icon-maskable-192.png', type: 'image/png', sizes: '192x192' },
        { url: '/icons/icon-maskable-512.png', type: 'image/png', sizes: '512x512' },
      ],
      apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
    },
  };
}

export async function generateViewport(): Promise<Viewport> {
  await headers();
  let themeColor = '#331956';
  try {
    const brand = await loadBrandAsync();
    if (brand.cssVars['--color-brand-purple']) themeColor = brand.cssVars['--color-brand-purple'];
  } catch {
    // brand loading never throws; defensive
  }
  return { themeColor };
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const h = await headers();
  const isPublic = h.get('x-pulse-public') === '1';
  const brand = await loadBrandAsync();
  // Hub-admin operator session (MS11) or scoped dashboard renderer (viewerOnly): read-only banner.
  // The session itself decides, never a request header.
  const mode = pulseMode();
  let operator = false;
  let viewerOnly = false;
  let identityAdminAccess = false;
  let admin = false;
  let hubAdminAccess = false;
  if (!isPublic) {
    try {
      const session = await auth();
      const user = session?.user as PulseUser | undefined;
      operator = (session as { operator?: unknown } | null)?.operator === true;
      viewerOnly = (user as { viewerOnly?: unknown } | undefined)?.viewerOnly === true;
      admin = mode === 'hub' && isAdmin(user);
      if (mode === 'hub' && user && !operator && !viewerOnly) {
        hubAdminAccess = isAdmin(user);
        identityAdminAccess = (await hubIdentityAdminAccess(user)).allowed;
      }
    } catch {
      operator = false;
      viewerOnly = false;
      identityAdminAccess = false;
      admin = false;
      hubAdminAccess = false;
    }
  }

  // Never serialize the Keycloak admin console URL into browser state for viewers or admins without
  // verified Keycloak console access (#2380).
  const rawServiceUrls = getServiceUrls();
  const serviceUrls =
    mode === 'hub' && !identityAdminAccess
      ? Object.fromEntries(Object.entries(rawServiceUrls).filter(([id]) => id !== 'identity'))
      : rawServiceUrls;

  // Client-side navigation reads these; all values are non-secret runtime config.
  const clientState = {
    mode,
    clientName: brand.displayName || process.env.PULSE_CLIENT_NAME || 'Pulse',
    brandLogo: brand.logoSrc,
    brandSlug: brand.slug,
    features: {
      dashboards: isDashboardsEnabled(),
      publicDashboards: isPublicDashboardsEnabled(),
      pageforge: isPageforgeEnabled(),
      // The flag alone: without the site module the page is in setup mode (websiteMode).
      websiteReview: websiteMode() !== 'off',
      // Spoke with a docs bucket: the built-in Wiki page.
      wiki: isWikiEnabled(),
    },
    modules: getEnabledModules(),
    serviceUrls,
    ...(mode === 'hub' ? { identityAdminAccess, admin, hubAdminAccess } : {}),
  };
  const featureScript = `window.__PULSE = ${JSON.stringify(clientState).replace(/</g, '\\u003c')};`;

  return (
    <html lang="en" className={`${manrope.variable} h-full antialiased`}>
      <head>
        <BrandStyle brand={brand} />
        {/** biome-ignore lint/security/noDangerouslySetInnerHtml: html injection is existing behavior */}
        <script dangerouslySetInnerHTML={{ __html: featureScript }} />
      </head>
      <body className="h-full bg-brand-surface text-brand-ink">
        {isPublic ? (
          <main className="public-main flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-8 pb-8 lg:px-8">
            {children}
          </main>
        ) : (
          <SessionProvider>
            <div className="flex h-full min-h-0 flex-col overflow-x-hidden">
              <OperatorBanner show={operator} viewerOnly={viewerOnly} />
              <Sidebar initialState={clientState} viewerOnly={viewerOnly} />
              <main className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-8 pb-0 lg:px-8">
                {children}
              </main>
            </div>
          </SessionProvider>
        )}
      </body>
    </html>
  );
}
