/**
 * Client-safe helpers for Hub Pulse's Microsoft Teams package tiles (#2505).
 * No server-only or token imports: safe for both Server Components and `'use client'` modules.
 */

export const HUB_TEAMS_PACKAGE_URL = '/api/hub/integrations/teams/package';

const SAFE_SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const MAX_SPOKES = 100;

export interface TeamsPackageTarget {
  /** Tenant slug (`hub` or a spoke slug on the hub's roster). */
  slug: string;
  /** Human-readable label shown on the tile header (e.g. `Hub`, `Operations`). */
  label: string;
  kind: 'hub' | 'spoke';
  /** BFF download URL (`?meta=1` or `&meta=1` is appended for status reads). */
  packageUrl: string;
}

export interface HubRosterTenantLike {
  slug: string;
  displayName?: string | null;
  profile?: string | null;
  status?: string | null;
}

/** Append `meta=1` cleanly whether `packageUrl` already has a query string or not. */
export function teamsMetaUrl(packageUrl: string): string {
  return `${packageUrl}${packageUrl.includes('?') ? '&' : '?'}meta=1`;
}

/**
 * Build the ordered Teams package tiles for hub Pulse Admin -> Integrations:
 * the hub first, then each active spoke on the hub's roster sorted by slug.
 */
export function buildHubTeamsTargets(
  hub: string,
  tenants: readonly HubRosterTenantLike[],
  baseUrl = HUB_TEAMS_PACKAGE_URL,
): TeamsPackageTarget[] {
  const safeHub = SAFE_SLUG_RE.test(hub) ? hub : 'hub';
  const hubRecord = tenants.find((t) => t && t.slug === safeHub);
  const hubDisplay = hubRecord?.displayName?.trim() ?? '';
  const hubLabel = hubDisplay && hubDisplay.toLowerCase() !== 'hub' ? `${hubDisplay} (Hub)` : 'Hub';

  const targets: TeamsPackageTarget[] = [
    {
      slug: safeHub,
      label: hubLabel,
      kind: 'hub',
      packageUrl: baseUrl,
    },
  ];

  const seen = new Set<string>([safeHub]);
  const spokes: HubRosterTenantLike[] = [];
  for (const t of tenants) {
    if (!t || typeof t.slug !== 'string') continue;
    if (!SAFE_SLUG_RE.test(t.slug)) continue;
    if (seen.has(t.slug)) continue;
    if (t.profile === 'hub' || t.status === 'decommissioned') continue;
    seen.add(t.slug);
    spokes.push(t);
  }
  spokes.sort((a, b) => a.slug.localeCompare(b.slug));

  for (const spoke of spokes.slice(0, MAX_SPOKES)) {
    const label = spoke.displayName?.trim() || spoke.slug;
    targets.push({
      slug: spoke.slug,
      label,
      kind: 'spoke',
      packageUrl: `${baseUrl}?slug=${encodeURIComponent(spoke.slug)}`,
    });
  }

  return targets;
}
