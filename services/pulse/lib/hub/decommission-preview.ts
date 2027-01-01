import { type HubClientOptions, type HubResult, hubClient, SLUG_RE } from './control-api';

/** Read-only spoke decommission preview from the Control API. */

export interface DecommissionPreviewItem {
  id: string;
  name: string;
  kind?: string | null;
  namespace?: string | null;
  hub?: string | null;
  protected?: boolean;
  reason?: string;
  dedicated?: boolean;
  bytes?: number;
}

export interface DecommissionPreview {
  dryRun: true;
  writes: unknown[];
  sourceHub: string;
  spoke: { slug: string; status: string | null; namespace: string | null };
  destinationHub: { slug: string; protected: true } | null;
  inventory: {
    workloads: DecommissionPreviewItem[];
    schedules: DecommissionPreviewItem[];
    reconcilers: DecommissionPreviewItem[];
    storage: DecommissionPreviewItem[];
    dedicatedCloud: DecommissionPreviewItem[];
  };
  protected: DecommissionPreviewItem[];
  unobserved: string[];
  backup: {
    scopes: { id: string; label: string }[];
    retentionDays: number[];
    selectedScope: string;
    selectedRetentionDays: number;
    estimatedRetentionCostUsd: number;
    recoverability: string;
  };
  execution: { available: false; reason: string };
}

export function decommissionPreviewPath(
  slug: string,
  query: { destinationHub?: string; backupScope?: string; retentionDays?: string } = {},
): string | null {
  if (!SLUG_RE.test(slug)) return null;
  const params = new URLSearchParams();
  if (query.destinationHub) params.set('destinationHub', query.destinationHub);
  if (query.backupScope) params.set('backupScope', query.backupScope);
  if (query.retentionDays) params.set('retentionDays', query.retentionDays);
  const q = params.toString();
  return `/api/tenants/${slug}/decommission-preview${q ? `?${q}` : ''}`;
}

export async function loadDecommissionPreview(
  slug: string,
  opts: HubClientOptions = {},
  query: { destinationHub?: string; backupScope?: string; retentionDays?: string } = {},
): Promise<HubResult<DecommissionPreview>> {
  const path = decommissionPreviewPath(slug, query);
  if (!path) return { ok: false, status: 400, notice: 'Unknown spoke.' };
  return hubClient(opts).read<DecommissionPreview>(path);
}
