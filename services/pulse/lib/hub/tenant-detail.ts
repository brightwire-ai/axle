import type { ControlApiRequest } from '@/lib/control-api-types';
import {
  type AuditEvent,
  type AuditRow,
  auditRows,
  type PodSummary,
  type TenantRecord,
} from './admin';
import { ageHours, type HubClientOptions, type HubResult, hubClient, SLUG_RE } from './control-api';
import type { FleetStatus } from './fleet';
import { sectionNotice } from './notices';
import { loadProjects, type ProjectBoard } from './projects';
import { safeHref } from './queue';
import type { FleetSpend } from './spend';

/**
 * Tenant detail (`/fleet/<slug>`, hub mode, viewer role): one tenant's registry record, versions, Argo, requests,
 * audit, spend, project boards and workloads. Routed Control API reads only (HUB_ROUTES); every section degrades on
 * its own. Never rendered: audit `data` blobs, support ticket bodies, card titles, pod logs.
 */

export const REQUEST_LIMIT = 50;
export const AUDIT_LIMIT = 50;
export const WARNING_EVENTS = 20;
/** Events read to find the latest warnings (the Control API returns newest first, all types). */
export const EVENTS_READ = 200;

/** Fleet status row for one tenant. */
export type FleetTenantStatus = FleetStatus['tenants'][number];

/** Argo application cell (control-api fleetstatus.js appCell). */
export interface TenantArgoApp {
  name: string;
  project?: string | null;
  namespace?: string | null;
  sync?: string | null;
  health?: string | null;
  revision?: string | null;
  targetRevision?: string | null;
  operation?: { phase?: string | null; finishedAt?: string | null } | null;
  error?: string | null;
}

export interface TenantHeader {
  slug: string;
  displayName: string | null;
  profile: string | null;
  status: string | null;
  pulseUrl?: string | null;
  pulseEnabled?: boolean | null;
  pack: { name: string | null; version: string | null; pin: string | null; drift: boolean | null };
  chart: { version: string | null; pin: string | null; drift: boolean | null } | null;
  telemetry: {
    reportedAt: string | null;
    ageHours: number | null;
    health: string | null;
    drift: boolean | null;
    driftLayers: string[];
  } | null;
  /** Why telemetry or versions are partial (fleet status refused, telemetry unread). */
  partial: string | null;
  /** The technical text behind `partial` (scope names, statuses), for the notice's details; null when none. */
  partialDetail: string | null;
}

export interface TenantRequestRow {
  id: string;
  kind: string;
  status: string;
  summary: string | null;
  ageHours: number | null;
  links: { label: string; href: string }[];
  queue: boolean;
}

export interface TenantEventRow {
  reason: string;
  object: string;
  message: string;
  count: number;
  lastAt: string | null;
}

export interface TenantSpendRow {
  windowSpendUsd: number;
  requests: number | null;
  budget: FleetSpend['tenants'][number]['budget'];
}

export type TenantBoardRow = Pick<
  ProjectBoard,
  | 'boardId'
  | 'phase'
  | 'status'
  | 'cards'
  | 'waitingOnHuman'
  | 'oldestWaitingHours'
  | 'stalled'
  | 'overCap'
>;

export interface TenantDetailModel {
  slug: string;
  now: number;
  header: HubResult<TenantHeader>;
  argo: HubResult<TenantArgoApp[]>;
  requests: HubResult<TenantRequestRow[]>;
  audit: HubResult<AuditRow[]>;
  spend: HubResult<TenantSpendRow | null>;
  projects: HubResult<{
    boards: TenantBoardRow[];
    sweptAt: string | null;
    unavailable: string | null;
  } | null>;
  pods: HubResult<PodSummary[]>;
  events: HubResult<TenantEventRow[]>;
}

const malformed = (what: string) => ({
  ok: false as const,
  status: 502,
  notice: `Not available: the ${what} answer was malformed.`,
});
const str = (v: unknown, max = 120): string | null =>
  typeof v === 'string' && v ? (v.length > max ? `${v.slice(0, max - 1)}…` : v) : null;

/** Request rows: support requests are tickets and show no summary (plan amendment G3), as on the Queue. */
export function tenantRequestRows(requests: ControlApiRequest[], now: number): TenantRequestRow[] {
  return requests
    .filter((r) => r && typeof r.id === 'string')
    .sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0))
    .slice(0, REQUEST_LIMIT)
    .map((r) => {
      const p = (r.payload ?? {}) as Record<string, unknown>;
      const pr = (r.application as { pr?: { url?: unknown; number?: unknown } } | null | undefined)
        ?.pr;
      const links = [
        {
          label: 'Dev build',
          href: safeHref(p.devUrl ?? p.previewUrl ?? (p.dev as { url?: unknown } | undefined)?.url),
        },
        { label: 'Card', href: safeHref(p.cardUrl) },
        {
          label: typeof pr?.number === 'number' ? `PR #${pr.number}` : 'PR',
          href: safeHref(pr?.url),
        },
      ].filter((l): l is { label: string; href: string } => Boolean(l.href));
      return {
        id: r.id,
        kind: String(r.kind ?? ''),
        status: String(r.status ?? ''),
        summary: r.kind === 'support' ? null : str(r.summary, 160),
        ageHours: ageHours(r.createdAt, now),
        links,
        queue: r.status === 'needs-human',
      };
    });
}

export function warningEvents(events: unknown): TenantEventRow[] {
  if (!Array.isArray(events)) return [];
  return events
    .filter(
      (e): e is Record<string, unknown> =>
        Boolean(e) && typeof e === 'object' && (e as { type?: unknown }).type === 'Warning',
    )
    .sort(
      (a, b) =>
        (Date.parse(String(b.lastAt ?? '')) || 0) - (Date.parse(String(a.lastAt ?? '')) || 0),
    )
    .slice(0, WARNING_EVENTS)
    .map((e) => {
      const obj = (e.object ?? {}) as { kind?: unknown; name?: unknown };
      return {
        reason: str(e.reason, 60) ?? '—',
        object: [str(obj.kind, 40), str(obj.name, 80)].filter(Boolean).join('/') || '—',
        message: str(e.message, 300) ?? '',
        count: typeof e.count === 'number' ? e.count : 1,
        lastAt: str(e.lastAt, 40),
      };
    });
}

/** One partial-data reason: a section name and a read notice (shown in plain words), or a sentence already plain. */
type PartialReason = { what: string; notice: string } | string;

function partialText(partial: PartialReason[]): {
  partial: string | null;
  partialDetail: string | null;
} {
  if (!partial.length) return { partial: null, partialDetail: null };
  const plain = partial.map((p) =>
    typeof p === 'string' ? { text: p, detail: null } : sectionNotice(p.what, p.notice),
  );
  const details = partial.flatMap((p, i) =>
    typeof p !== 'string' && plain[i].detail ? [`${p.what}: ${p.notice}`] : [],
  );
  return {
    partial: plain.map((p) => p.text).join(' '),
    partialDetail: details.length ? details.join(' ') : null,
  };
}

function headerOf(
  slug: string,
  record: TenantRecord | null,
  row: FleetTenantStatus | null,
  now: number,
  partial: PartialReason[],
): TenantHeader {
  const tel = row?.telemetry;
  const pulseEnabled =
    typeof row?.pulseEnabled === 'boolean'
      ? row.pulseEnabled
      : typeof record?.pulseEnabled === 'boolean'
        ? record.pulseEnabled
        : null;
  const pulseUrl =
    row?.pulseUrl !== undefined
      ? row.pulseUrl
      : typeof record?.pulseUrl === 'string' || record?.pulseUrl === null
        ? record.pulseUrl
        : undefined;
  return {
    slug,
    displayName: str(record?.displayName) ?? null,
    profile: str(row?.profile) ?? str(record?.profile) ?? null,
    status: str(row?.status) ?? str(record?.status) ?? null,
    ...(pulseUrl !== undefined ? { pulseUrl } : {}),
    ...(pulseEnabled !== null ? { pulseEnabled } : {}),
    pack: {
      name: str(row?.pack?.name) ?? str(record?.packName) ?? null,
      version: str(row?.pack?.version) ?? str(record?.packVersion) ?? null,
      pin: str(row?.pack?.pin) ?? null,
      drift: row?.pack?.drift ?? null,
    },
    chart: row?.chart
      ? { version: str(row.chart.version), pin: str(row.chart.pin), drift: row.chart.drift ?? null }
      : null,
    telemetry: tel
      ? {
          reportedAt: str(tel.reportedAt),
          ageHours:
            typeof tel.ageSeconds === 'number'
              ? tel.ageSeconds / 3600
              : ageHours(tel.reportedAt, now),
          health: str(tel.health),
          drift: tel.drift || tel.expectedDrift ? true : tel.drift === false ? false : null,
          driftLayers: Array.isArray(tel.driftLayers)
            ? tel.driftLayers.filter((l) => typeof l === 'string').slice(0, 10)
            : [],
        }
      : null,
    ...partialText(partial),
  };
}

/** Basic telemetry (service token) when the fleet status row is unavailable. */
async function basicTelemetry(
  client: ReturnType<typeof hubClient>,
  slug: string,
): Promise<FleetTenantStatus['telemetry'] | null> {
  const t = await client.read<{
    latest?: { health?: string; drift?: boolean | null; reportedAt?: string } | null;
  }>(`/api/tenants/${slug}/telemetry?history=1`, { scope: 'telemetry:read' });
  if (!t.ok || !t.data?.latest) return null;
  const l = t.data.latest;
  return {
    reportedAt: l.reportedAt ?? null,
    health: l.health ?? null,
    drift: l.drift ?? undefined,
  };
}

export type TenantDetailResult = { found: false } | { found: true; model: TenantDetailModel };

/**
 * Load one tenant. `slug` must already match SLUG_RE (the page 404s otherwise); it is checked again here because it
 * goes into Control API paths. `found: false` only when the registry answers 404 and the fleet status does not list
 * the tenant; any other refused or failed read degrades its own section.
 */
export async function loadTenantDetail(
  slug: string,
  opts: HubClientOptions & { now?: number } = {},
): Promise<TenantDetailResult> {
  if (!SLUG_RE.test(slug)) return { found: false };
  const now = opts.now ?? Date.now();
  const client = hubClient(opts);
  const base = `/api/tenants/${slug}`;
  const [record, status, requests, audit, spend, projects, pods, events] = await Promise.all([
    client.read<TenantRecord>(base, { scope: 'tenants:read' }),
    client.read<FleetStatus>('/api/fleet/status', { scope: 'fleet:read' }),
    client.read<ControlApiRequest[]>(`${base}/requests?limit=${REQUEST_LIMIT}`, {
      scope: 'requests:read',
    }),
    client.read<AuditEvent[]>(`${base}/audit?limit=${AUDIT_LIMIT}`, { scope: 'audit:read' }),
    client.read<FleetSpend>('/api/fleet/spend?since=7d', { scope: 'fleet:read' }),
    loadProjects(opts),
    client.read<{ pods?: PodSummary[] }>(`${base}/pods`, { scope: 'diagnostics:read' }),
    client.read<{ events?: unknown[] }>(`${base}/events?limit=${EVENTS_READ}`, {
      scope: 'diagnostics:read',
    }),
  ]);

  const statusOk = status.ok && Array.isArray(status.data?.tenants);
  const row = statusOk ? (status.data.tenants.find((t) => t?.slug === slug) ?? null) : null;
  const recordOk =
    record.ok && record.data && typeof record.data === 'object' && !Array.isArray(record.data);
  // Registry 404 is "unknown tenant" unless the fleet status lists it; a refused or failed read only degrades.
  if (!record.ok && record.status === 404 && !row) return { found: false };

  const partial: PartialReason[] = [];
  let telemetryRow = row;
  if (!row) {
    partial.push(
      status.ok
        ? 'The fleet status does not list this tenant: pins, chart and Argo are not shown.'
        : { what: 'Pins, chart and Argo', notice: status.notice },
    );
    const tel = await basicTelemetry(client, slug);
    if (tel) telemetryRow = { slug, telemetry: tel };
    else partial.push('Telemetry is unavailable.');
  }
  const header: HubResult<TenantHeader> =
    recordOk || row
      ? {
          ok: true,
          data: headerOf(slug, recordOk ? record.data : null, telemetryRow, now, [
            ...(!recordOk && !record.ok
              ? [{ what: 'Registry record', notice: record.notice }]
              : []),
            ...partial,
          ]),
        }
      : !record.ok
        ? record
        : malformed('tenant');

  const argo: HubResult<TenantArgoApp[]> = !status.ok
    ? status
    : !row
      ? {
          ok: false,
          status: 404,
          notice: 'Not available: the fleet status does not list this tenant.',
        }
      : !row.argo
        ? {
            ok: false,
            status: 503,
            notice: `Not available: ${status.data.unavailable?.argo ?? 'Argo state was not read'}.`,
          }
        : {
            ok: true,
            data: (Array.isArray(row.argo.applications)
              ? row.argo.applications
              : []) as TenantArgoApp[],
          };

  const spendRow =
    spend.ok && Array.isArray(spend.data?.tenants)
      ? (spend.data.tenants.find((t) => t?.slug === slug) ?? null)
      : null;
  const projectRow = projects.ok
    ? (projects.data.tenants.find((t) => t.slug === slug) ?? null)
    : null;

  return {
    found: true,
    model: {
      slug,
      now,
      header,
      argo,
      requests: !requests.ok
        ? requests
        : Array.isArray(requests.data)
          ? { ok: true, data: tenantRequestRows(requests.data, now) }
          : malformed('requests'),
      audit: !audit.ok
        ? audit
        : Array.isArray(audit.data)
          ? { ok: true, data: auditRows(audit.data, '').slice(0, AUDIT_LIMIT) }
          : malformed('audit'),
      spend: !spend.ok
        ? spend
        : !Array.isArray(spend.data?.tenants)
          ? malformed('spend')
          : {
              ok: true,
              data: spendRow
                ? {
                    windowSpendUsd: spendRow.spendUsd,
                    requests: spendRow.requests ?? null,
                    budget: spendRow.budget ?? null,
                  }
                : null,
            },
      projects: !projects.ok
        ? projects
        : {
            ok: true,
            data: projectRow
              ? {
                  // Counts only: the board name is a Planka title and is not carried to the page.
                  boards: projectRow.boards.map((b) => ({
                    boardId: String(b.boardId ?? ''),
                    phase: b.phase,
                    status: b.status,
                    cards: b.cards,
                    waitingOnHuman: b.waitingOnHuman,
                    oldestWaitingHours: b.oldestWaitingHours,
                    stalled: b.stalled,
                    overCap: b.overCap,
                  })),
                  sweptAt: str(projectRow.sweptAt),
                  unavailable: str(projectRow.unavailable, 200),
                }
              : null,
          },
      pods: !pods.ok
        ? pods
        : Array.isArray(pods.data?.pods)
          ? { ok: true, data: pods.data.pods }
          : malformed('pods'),
      events: !events.ok
        ? events
        : Array.isArray(events.data?.events)
          ? { ok: true, data: warningEvents(events.data.events) }
          : malformed('events'),
    },
  };
}

/** Argo CD application names as Kubernetes object names; anything else gets no link. */
const ARGO_APP_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/**
 * Deep link to an Argo CD application: `<argo serviceUrl>/applications/argocd/<name>` (Argo CD 2.5+ puts the
 * Application's own namespace in the path; Axle's Applications live in `argocd`). https only, through safeHref.
 */
export function argoAppHref(argoBase: string | null | undefined, name: string): string | null {
  const base = safeHref(argoBase);
  if (!base || !ARGO_APP_RE.test(name)) return null;
  return safeHref(`${base.replace(/\/+$/, '')}/applications/argocd/${name}`);
}
