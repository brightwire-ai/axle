import {
  ControlApiError,
  type ControlApiRequest,
  type ControlApiTenant,
  controlApi,
  type SiteReviewStatus,
  type SpecialistRow,
  type TenantSpend,
} from '@/lib/control-api';
import { type DashboardListItem, listDashboards } from '@/lib/dashboards/store';
import type { ModelAuthTenant } from '@/lib/model-auth';
import { meteredFromTenantSpend, quotaWarnings, subscriptionAccounts } from '@/lib/model-usage';
import { ageHours } from '@/lib/shared/format';
import { SPOKE_PLAIN, sectionNotice } from '@/lib/shared/notices';

/**
 * Spoke "Today" home (`/` in spoke mode): mirrors lib/hub/today.ts using only
 * spoke-scoped Control API reads and tenant dashboard listings. Every tile
 * degrades independently with a plain-language notice (technical wording in `detail`).
 * Never exposes request payloads, secret values, or subscription account emails.
 */

export const SPOKE_WAITING_TOP = 3;
export const SPOKE_RECENT_DASHBOARDS = 3;

export type SpokeTile<T> =
  | { ok: true; data: T }
  | { ok: false; notice: string; detail?: string | null };

export interface SpokeWaitingRequest {
  id: string;
  kind: string;
  status: string;
  ageHours: number | null;
}

export interface SpokeWaitingTile {
  requests: SpokeTile<{
    open: number;
    needsAdmin: number;
    oldestHours: number | null;
    top: SpokeWaitingRequest[];
  }>;
  specialists: SpokeTile<{
    pendingProposals: number;
  }>;
}

export interface SpokeWorkspaceStatusTile {
  status: string;
  profile: string;
  packVersion: string | null;
  moduleCount: number;
}

export interface SpokeModelUsageTile {
  spend: SpokeTile<{
    spend24h: number | null;
    requests: number | null;
    truncated: boolean;
  }>;
  subscriptions: SpokeTile<{
    stale: boolean;
    warnings: string[];
    providers: { key: string; label: string; state: string }[];
  }>;
}

export interface SpokeDashboardsTile {
  shared: number;
  privateCount: number;
  recent: { id: string; section: string; title: string; visibility: 'shared' | 'private' }[];
}

export interface SpokeWebsiteTile {
  changedCount: number;
  pendingStatus: string | null;
  hasActivePublish: boolean;
}

export interface SpokeTodayModel {
  now: number;
  tenantName: string;
  features: { dashboards: boolean; website: boolean };
  waiting: SpokeWaitingTile;
  workspace: SpokeTile<SpokeWorkspaceStatusTile>;
  modelUsage: SpokeModelUsageTile;
  dashboards: SpokeTile<SpokeDashboardsTile> | null;
  website: SpokeTile<SpokeWebsiteTile> | null;
}

export interface SpokeTodayLoaders {
  getTenant?: () => Promise<ControlApiTenant>;
  listRequests?: () => Promise<ControlApiRequest[]>;
  listSpecialists?: () => Promise<{
    specialists: SpecialistRow[];
    approvalSurface: unknown;
  }>;
  getSpend?: (since: string) => Promise<TenantSpend>;
  getModelAuth?: () => Promise<ModelAuthTenant>;
  listDashboards?: (userId: string) => Promise<{ items: DashboardListItem[]; sections: string[] }>;
  getSiteReviewStatus?: () => Promise<SiteReviewStatus>;
}

export interface LoadSpokeTodayOptions {
  now?: number;
  tenantName: string;
  profile: string;
  moduleCount: number;
  controlApiConfigured: boolean;
  userId?: string;
  userRoles?: readonly string[];
  dashboardsEnabled: boolean;
  websiteEnabled: boolean;
  loaders?: SpokeTodayLoaders;
}

const ACTIVE_REQUEST_STATUSES = new Set(['open', 'needs-human', 'approved']);

/** Subtitle for the Spoke Today header, tailored to enabled workspace features. */
export function spokeTodaySubtitle(
  tenantName: string,
  features: { dashboards: boolean; website: boolean },
): string {
  const parts = ['what is waiting', 'workspace status', 'model usage'];
  if (features.dashboards) parts.push('dashboards');
  if (features.website) parts.push('website');
  const joined = `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `${tenantName} workspace: ${joined} at a glance.`;
}

/** Translate a spoke loader error into a plain-language notice with technical detail tucked away. */
export function spokeTileError(
  what: string,
  err: unknown,
): { ok: false; notice: string; detail: string | null } {
  if (err instanceof ControlApiError && err.status === 0) {
    return {
      ok: false,
      notice: `${what}: ${SPOKE_PLAIN.controlApiNotConfigured.text}`,
      detail: SPOKE_PLAIN.controlApiNotConfigured.detail,
    };
  }
  const raw =
    err instanceof ControlApiError
      ? err.message
      : err instanceof Error && err.message
        ? err.message
        : 'Request failed.';
  const plain = sectionNotice(what, raw);
  return { ok: false, notice: plain.text, detail: plain.detail };
}

function unconfiguredTile(what: string): { ok: false; notice: string; detail: string } {
  return {
    ok: false,
    notice: `${what}: ${SPOKE_PLAIN.controlApiNotConfigured.text}`,
    detail: SPOKE_PLAIN.controlApiNotConfigured.detail,
  };
}

function buildRequestsTile(
  requests: ControlApiRequest[],
  now: number,
): SpokeWaitingTile['requests'] {
  const active = requests
    .filter((r) => ACTIVE_REQUEST_STATUSES.has(String(r.status ?? '').toLowerCase()))
    .sort((a, b) => {
      const ta = a.createdAt ? Date.parse(a.createdAt) : Infinity;
      const tb = b.createdAt ? Date.parse(b.createdAt) : Infinity;
      return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
    });
  const needsAdmin = active.filter((r) => String(r.status ?? '').toLowerCase() === 'needs-human');
  const oldestHours = active.length ? ageHours(active[0].createdAt, now) : null;
  const top: SpokeWaitingRequest[] = active.slice(0, SPOKE_WAITING_TOP).map((r) => ({
    id: String(r.id),
    kind: String(r.kind ?? ''),
    status: String(r.status ?? ''),
    ageHours: ageHours(r.createdAt, now),
  }));
  return {
    ok: true,
    data: {
      open: active.length,
      needsAdmin: needsAdmin.length,
      oldestHours,
      top,
    },
  };
}

function buildSpecialistsTile(body: {
  specialists: SpecialistRow[];
}): SpokeWaitingTile['specialists'] {
  const rows = Array.isArray(body.specialists) ? body.specialists : [];
  const pending = rows.filter((r) => Boolean(r.proposal));
  return {
    ok: true,
    data: {
      pendingProposals: pending.length,
    },
  };
}

function buildWorkspaceTile(
  tenant: ControlApiTenant | null,
  fallbackProfile: string,
  moduleCount: number,
): SpokeTile<SpokeWorkspaceStatusTile> {
  return {
    ok: true,
    data: {
      status: typeof tenant?.status === 'string' && tenant.status ? tenant.status : 'unknown',
      profile:
        typeof tenant?.profile === 'string' && tenant.profile ? tenant.profile : fallbackProfile,
      packVersion: typeof tenant?.packVersion === 'string' ? tenant.packVersion : null,
      moduleCount,
    },
  };
}

function buildDashboardsTile(items: DashboardListItem[]): SpokeTile<SpokeDashboardsTile> {
  const shared = items.filter((d) => d.visibility === 'shared').length;
  const privateCount = items.filter((d) => d.visibility === 'private').length;
  const recent = [...items]
    .sort((a, b) => {
      const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
      return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    })
    .slice(0, SPOKE_RECENT_DASHBOARDS)
    .map((d) => ({
      id: d.id,
      section: d.section,
      title: d.title,
      visibility: (d.visibility === 'private' ? 'private' : 'shared') as 'shared' | 'private',
    }));
  return { ok: true, data: { shared, privateCount, recent } };
}

function buildWebsiteTile(status: SiteReviewStatus): SpokeTile<SpokeWebsiteTile> {
  const changedCount = Array.isArray(status.candidate?.changedRoutes)
    ? status.candidate.changedRoutes.length
    : 0;
  const pendingStatus = status.pending?.status ?? null;
  const hasActivePublish = Boolean(status.activePublish?.id);
  return {
    ok: true,
    data: { changedCount, pendingStatus, hasActivePublish },
  };
}

/**
 * Load all enabled Spoke Today tiles in parallel. When Control API is not configured,
 * zero Control API calls are made and each Control-API-backed tile degrades cleanly
 * while bucket-backed dashboards still load if enabled.
 */
export async function loadSpokeToday(opts: LoadSpokeTodayOptions): Promise<SpokeTodayModel> {
  const now = opts.now ?? Date.now();
  const userRoles = opts.userRoles ?? [];
  const l = opts.loaders ?? {};
  const hasOverrides = Object.keys(l).length > 0;
  const api = hasOverrides ? null : controlApi();
  const getApi = () => {
    if (!api) throw new Error('Control API client unavailable');
    return api;
  };

  const runTile = <T, R>(
    what: string,
    fn: () => Promise<T>,
    map: (raw: T) => SpokeTile<R>,
  ): Promise<SpokeTile<R>> =>
    Promise.resolve()
      .then(fn)
      .then(map)
      .catch((err) => spokeTileError(what, err));

  const requestsP: Promise<SpokeWaitingTile['requests']> = !opts.controlApiConfigured
    ? Promise.resolve(unconfiguredTile('Requests'))
    : runTile(
        'Requests',
        () => (l.listRequests ? l.listRequests() : getApi().listRequests()),
        (rows) => buildRequestsTile(Array.isArray(rows) ? rows : [], now),
      );

  const specialistsP: Promise<SpokeWaitingTile['specialists']> = !opts.controlApiConfigured
    ? Promise.resolve(unconfiguredTile('Specialists'))
    : runTile(
        'Specialists',
        () => (l.listSpecialists ? l.listSpecialists() : getApi().listSpecialists()),
        (body) => buildSpecialistsTile(body),
      );

  const workspaceP: Promise<SpokeTile<SpokeWorkspaceStatusTile>> = !opts.controlApiConfigured
    ? Promise.resolve(unconfiguredTile('Workspace status'))
    : runTile(
        'Workspace status',
        () => (l.getTenant ? l.getTenant() : getApi().getTenant()),
        (tenant) => buildWorkspaceTile(tenant, opts.profile, opts.moduleCount),
      );

  const spendP: Promise<SpokeModelUsageTile['spend']> = !opts.controlApiConfigured
    ? Promise.resolve(unconfiguredTile('LiteLLM spend'))
    : runTile(
        'LiteLLM spend',
        () => (l.getSpend ? l.getSpend('24h') : getApi().getSpend('24h')),
        (raw) => {
          const metered = meteredFromTenantSpend(raw);
          return {
            ok: true as const,
            data: {
              spend24h: metered.windowSpendUsd,
              requests: typeof raw?.requests === 'number' ? raw.requests : null,
              truncated: metered.truncated,
            },
          };
        },
      );

  const subsP: Promise<SpokeModelUsageTile['subscriptions']> = !opts.controlApiConfigured
    ? Promise.resolve(unconfiguredTile('Subscriptions'))
    : runTile(
        'Subscriptions',
        () => (l.getModelAuth ? l.getModelAuth() : getApi().getModelAuth()),
        (tenant) => {
          // Never expose account emails on the Today overview.
          const accounts = subscriptionAccounts(tenant, { includeEmail: false });
          const warnings = quotaWarnings(accounts, [...userRoles], 'spoke');
          const providers = accounts.map((a) => ({
            key: a.key,
            label: a.label,
            state: a.exhausted ? 'exhausted' : a.warn ? 'warning' : 'ok',
          }));
          return {
            ok: true as const,
            data: {
              stale: tenant?.stale === true,
              warnings,
              providers,
            },
          };
        },
      );

  const dashboardsP: Promise<SpokeTile<SpokeDashboardsTile> | null> =
    opts.dashboardsEnabled && opts.userId
      ? runTile(
          'Dashboards',
          () => {
            const uid = opts.userId ?? '';
            return l.listDashboards ? l.listDashboards(uid) : listDashboards(uid);
          },
          (res) => buildDashboardsTile(Array.isArray(res?.items) ? res.items : []),
        )
      : Promise.resolve(null);

  const websiteP: Promise<SpokeTile<SpokeWebsiteTile> | null> = opts.websiteEnabled
    ? !opts.controlApiConfigured
      ? Promise.resolve(unconfiguredTile('Website'))
      : runTile(
          'Website',
          () => (l.getSiteReviewStatus ? l.getSiteReviewStatus() : getApi().getSiteReviewStatus()),
          (status) => buildWebsiteTile(status),
        )
    : Promise.resolve(null);

  const [requests, specialists, workspace, spend, subscriptions, dashboards, website] =
    await Promise.all([requestsP, specialistsP, workspaceP, spendP, subsP, dashboardsP, websiteP]);

  return {
    now,
    tenantName: opts.tenantName,
    features: {
      dashboards: opts.dashboardsEnabled,
      website: opts.websiteEnabled,
    },
    waiting: { requests, specialists },
    workspace,
    modelUsage: { spend, subscriptions },
    dashboards,
    website,
  };
}
