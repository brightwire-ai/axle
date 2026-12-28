import type { ControlApiTenant } from '@/lib/control-api-types';
import { type HubClient, type HubClientOptions, hubClient, SLUG_RE } from './control-api';

/** HP00 row: registry tenant + latest telemetry (the fallback when `fleet:read` is missing). */
export interface FleetRow {
  slug: string;
  name: string;
  profile: string;
  packVersion: string;
  health: string;
  drift: boolean | null;
  reportedAt: string | null;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  telemetryError?: string;
}

export interface FleetArgoApp {
  name: string;
  sync?: string | null;
  health?: string | null;
  error?: string | null;
}

/** `GET /api/fleet/status` (control-api openapi FleetStatus), the fields the page reads. */
export interface FleetStatus {
  generatedAt?: string;
  pins?: { sha?: string | null; chart?: string | null } | null;
  tenants: {
    slug: string;
    profile?: string | null;
    status?: string | null;
    pulseUrl?: string | null;
    pulseEnabled?: boolean | null;
    pack?: {
      name?: string | null;
      version?: string | null;
      desired?: string | null;
      pin?: string | null;
      drift?: boolean | null;
    };
    chart?: { version?: string | null; pin?: string | null; drift?: boolean | null };
    openclawVersion?: string | null;
    observedOpenclawVersion?: string | null;
    chartOpenclawVersion?: string | null;
    openclawVersionSource?: string | null;
    sidecarVersion?: string | null;
    telemetry?: {
      reportedAt?: string | null;
      ageSeconds?: number | null;
      health?: string | null;
      drift?: boolean;
      expectedDrift?: boolean | null;
      driftLayers?: string[];
    } | null;
    argo?: {
      count?: number;
      sync?: string | null;
      health?: string | null;
      error?: string | null;
      applications?: FleetArgoApp[];
    } | null;
  }[];
  hub: {
    component: string;
    argo?: FleetArgoApp | null;
    probe?: { ok?: boolean; ready?: boolean; version?: string | null; at?: string } | null;
  }[];
  unavailable?: Record<string, string>;
}

export type FleetModel =
  | { source: 'status'; status: FleetStatus }
  | { source: 'basic'; rows: FleetRow[]; notice: string }
  | { source: 'none'; notice: string };

/** HP00 path: tenants + telemetry, one read each. Throws: the caller decides how to show the failure. */
export async function getHubFleet(
  opts: HubClientOptions & { client?: HubClient } = {},
): Promise<FleetRow[]> {
  const client = opts.client ?? hubClient(opts);
  if (!client.configured) throw new Error('Hub Control API is not configured');
  const tenants = await client.read<ControlApiTenant[]>('/api/tenants', { scope: 'tenants:read' });
  if (!tenants.ok) throw new Error(tenants.notice);
  if (!Array.isArray(tenants.data)) throw new Error('Control API tenants response is not a list');
  // Limit fan-out and do not trust a remote slug when constructing a URL.
  return Promise.all(
    tenants.data.slice(0, 100).map(async (tenant) => {
      if (typeof tenant.slug !== 'string' || !SLUG_RE.test(tenant.slug)) {
        throw new Error('Control API returned an invalid tenant slug');
      }
      const row: FleetRow = {
        slug: tenant.slug,
        name: tenant.displayName || tenant.slug,
        profile: tenant.profile || '—',
        packVersion: tenant.packVersion || '—',
        health: 'unknown',
        drift: null,
        reportedAt: null,
        ...(tenant.pulseUrl !== undefined ? { pulseUrl: tenant.pulseUrl } : {}),
        ...(tenant.pulseEnabled !== undefined ? { pulseEnabled: tenant.pulseEnabled } : {}),
      };
      const telemetry = await client.read<{
        latest?: {
          health?: string;
          drift?: boolean | null;
          reportedAt?: string;
          packVersion?: string;
        } | null;
      }>(`/api/tenants/${encodeURIComponent(tenant.slug)}/telemetry?history=1`, {
        scope: 'telemetry:read',
      });
      if (!telemetry.ok) {
        row.telemetryError = 'Telemetry unavailable';
      } else if (telemetry.data.latest) {
        const latest = telemetry.data.latest;
        row.health = latest.health || 'unknown';
        row.drift = latest.drift ?? null;
        row.reportedAt = latest.reportedAt || null;
        row.packVersion = latest.packVersion || row.packVersion;
      }
      return row;
    }),
  );
}

/**
 * Fleet page model: `GET /api/fleet/status` (scope `fleet:read`), else the HP00 tenants + telemetry view
 * when the route is refused, missing or unconfigured (403/404/503), so the page keeps working before the token
 * re-mint, and when the call timed out or failed at the network level (status 0), so one slow source behind
 * the status read does not blank the page.
 */
export async function loadFleet(opts: HubClientOptions = {}): Promise<FleetModel> {
  const client = hubClient(opts);
  const status = await client.read<FleetStatus>('/api/fleet/status', { scope: 'fleet:read' });
  if (status.ok && Array.isArray(status.data.tenants)) {
    return {
      source: 'status',
      status: { ...status.data, hub: Array.isArray(status.data.hub) ? status.data.hub : [] },
    };
  }
  const notice = status.ok
    ? 'Not available: the fleet status answer was malformed.'
    : status.notice;
  if (!status.ok && ![0, 403, 404, 503].includes(status.status)) return { source: 'none', notice };
  try {
    return { source: 'basic', rows: await getHubFleet({ client }), notice };
  } catch (e) {
    return {
      source: 'none',
      notice: e instanceof Error ? e.message : 'Fleet data is temporarily unavailable.',
    };
  }
}
