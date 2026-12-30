/**
 * Client-safe Support dashboard types, filters, and formatters (#95).
 * No server or token imports.
 */

export const SUPPORT_TICKETS_LIMIT = 500;

export type SupportQueueState = 'open' | 'in-progress' | 'needs-admin' | 'resolved' | 'escalated';
export type SupportFilter =
  | 'all'
  | 'open'
  | 'in-progress'
  | 'needs-admin'
  | 'resolved'
  | 'escalated';

export const SUPPORT_FILTERS: readonly SupportFilter[] = [
  'all',
  'open',
  'in-progress',
  'needs-admin',
  'resolved',
  'escalated',
];

export interface SupportPendingApproval {
  requestId: string;
  kind: string;
  slug: string;
  summary: string;
  effect: string;
  auditStream: string;
  payloadHash: string;
  updatedAt: string | null;
  requiresConfirmationStep: boolean;
  riskTier: string;
  routingReason: string;
  scope: { slug: string; resource: string; target: string };
}

export interface SupportOverviewTicket {
  id: string;
  slug: string;
  kind: string;
  status: string;
  queueState: SupportQueueState;
  isOpen: boolean;
  category: string;
  severity: string;
  createdAt: string | null;
  updatedAt: string | null;
  firstHubResponseAt: string | null;
  resolvedAt: string | null;
  resolutionSource: 'auto' | 'admin' | 'other' | null;
  escalated: boolean;
  commentCount: number;
  lastCommentAt: string | null;
  lastCommentBy: string | null;
  outcome: string | null;
  closeReason: string | null;
  trackingRef: string | null;
  pendingApproval: SupportPendingApproval | null;
}

export interface DurationKpi {
  median: number | null;
  p90: number | null;
  sample: number;
}

export interface SupportOverviewKpis {
  openCount: number;
  awaitingAdminApproval: number;
  timeToFirstResponseMs: DurationKpi;
  timeToResolutionMs: DurationKpi;
  resolutionVolume: { autoResolved: number; adminApproved: number; other: number };
  escalationRate: { escalated: number; total: number; ratio: number | null };
}

export interface SupportOverviewPayload {
  generatedAt: string;
  truncated: boolean;
  tickets: SupportOverviewTicket[];
  queues: {
    open: number;
    inProgress: number;
    needsAdmin: number;
    resolved: number;
    escalated: number;
  };
  kpis: SupportOverviewKpis;
}

export function parseSupportFilter(raw: string | string[] | null | undefined): SupportFilter {
  const val = Array.isArray(raw) ? raw[0] : raw;
  const norm = typeof val === 'string' ? val.trim().toLowerCase() : '';
  if (norm === 'open') return 'open';
  if (norm === 'in-progress' || norm === 'in_progress') return 'in-progress';
  if (
    norm === 'needs-admin' ||
    norm === 'needs_admin' ||
    norm === 'needs-human' ||
    norm === 'needs_human' ||
    norm === 'human-review'
  ) {
    return 'needs-admin';
  }
  if (norm === 'resolved' || norm === 'closed') return 'resolved';
  if (norm === 'escalated') return 'escalated';
  return 'all';
}

export function filterSupportTickets(
  rows: readonly SupportOverviewTicket[],
  filter: SupportFilter,
): SupportOverviewTicket[] {
  switch (filter) {
    case 'open':
      return rows.filter((r) => r.queueState === 'open');
    case 'in-progress':
      return rows.filter((r) => r.queueState === 'in-progress');
    case 'needs-admin':
      return rows.filter((r) => r.queueState === 'needs-admin' || r.status === 'needs-human');
    case 'resolved':
      return rows.filter((r) => r.queueState === 'resolved' || !r.isOpen);
    case 'escalated':
      return rows.filter((r) => r.escalated);
    default:
      return [...rows];
  }
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms === 0) return '0 s';
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} m`;
  if (ms < 48 * 3_600_000) {
    const hrs = ms / 3_600_000;
    return `${hrs >= 10 ? Math.round(hrs) : Number(hrs.toFixed(1))} h`;
  }
  const days = ms / 86_400_000;
  return `${days >= 10 ? Math.round(days) : Number(days.toFixed(1))} d`;
}

export function formatEscalationPercent(rate: SupportOverviewKpis['escalationRate']): string {
  if (rate.ratio === null || !Number.isFinite(rate.ratio)) {
    return rate.total > 0 ? `${Math.round((rate.escalated / rate.total) * 1000) / 10}%` : '—';
  }
  return `${Math.round(rate.ratio * 1000) / 10}%`;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function normalizeTicket(raw: unknown): SupportOverviewTicket | null {
  const obj = asRecord(raw);
  if (!obj || typeof obj.id !== 'string' || !obj.id) return null;
  const status = String(obj.status || '');
  const queueRaw = String(obj.queueState || '');
  const queueState: SupportQueueState =
    queueRaw === 'in-progress' ||
    queueRaw === 'needs-admin' ||
    queueRaw === 'resolved' ||
    queueRaw === 'escalated' ||
    queueRaw === 'open'
      ? queueRaw
      : status === 'needs-human' || status === 'needs-admin'
        ? 'needs-admin'
        : 'open';
  const pendingRaw = asRecord(obj.pendingApproval);
  const pendingApproval = pendingRaw
    ? {
        requestId: String(pendingRaw.requestId || obj.id),
        kind: String(pendingRaw.kind || obj.kind || 'support'),
        slug: String(pendingRaw.slug || obj.slug || ''),
        summary: String(pendingRaw.summary || ''),
        effect: String(pendingRaw.effect || ''),
        auditStream: String(pendingRaw.auditStream || pendingRaw.slug || obj.slug || ''),
        payloadHash: String(pendingRaw.payloadHash || ''),
        updatedAt: str(pendingRaw.updatedAt) || str(obj.updatedAt),
        requiresConfirmationStep: pendingRaw.requiresConfirmationStep === true,
        riskTier: String(pendingRaw.riskTier || 'unknown'),
        routingReason: String(pendingRaw.routingReason || ''),
        scope: {
          slug: String(asRecord(pendingRaw.scope)?.slug || obj.slug || ''),
          resource: String(asRecord(pendingRaw.scope)?.resource || `request:${obj.id}`),
          target: String(asRecord(pendingRaw.scope)?.target || ''),
        },
      }
    : null;
  return {
    id: obj.id,
    slug: String(obj.slug || ''),
    kind: String(obj.kind || 'support'),
    status,
    queueState,
    isOpen: obj.isOpen !== false && queueState !== 'resolved',
    category: String(obj.category || '—'),
    severity: String(obj.severity || '—'),
    createdAt: str(obj.createdAt),
    updatedAt: str(obj.updatedAt),
    firstHubResponseAt: str(obj.firstHubResponseAt),
    resolvedAt: str(obj.resolvedAt),
    resolutionSource:
      obj.resolutionSource === 'auto' ||
      obj.resolutionSource === 'admin' ||
      obj.resolutionSource === 'other'
        ? obj.resolutionSource
        : null,
    escalated: obj.escalated === true,
    commentCount: typeof obj.commentCount === 'number' ? obj.commentCount : 0,
    lastCommentAt: str(obj.lastCommentAt),
    lastCommentBy: str(obj.lastCommentBy),
    outcome: str(obj.outcome),
    closeReason: str(obj.closeReason),
    trackingRef: str(obj.trackingRef),
    pendingApproval,
  };
}

function durationOf(raw: unknown): DurationKpi {
  const obj = asRecord(raw) || {};
  return {
    median: num(obj.median),
    p90: num(obj.p90),
    sample: typeof obj.sample === 'number' ? obj.sample : 0,
  };
}

export function normalizeSupportOverview(raw: unknown): SupportOverviewPayload | null {
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.tickets)) return null;
  const tickets = obj.tickets.map(normalizeTicket).filter((t): t is SupportOverviewTicket => !!t);
  const kpisRaw = asRecord(obj.kpis) || {};
  const vol = asRecord(kpisRaw.resolutionVolume) || {};
  const esc = asRecord(kpisRaw.escalationRate) || {};
  const queues = asRecord(obj.queues) || {};
  return {
    generatedAt: str(obj.generatedAt) || new Date().toISOString(),
    truncated: obj.truncated === true,
    tickets,
    queues: {
      open:
        typeof queues.open === 'number'
          ? queues.open
          : tickets.filter((t) => t.queueState === 'open').length,
      inProgress:
        typeof queues.inProgress === 'number'
          ? queues.inProgress
          : tickets.filter((t) => t.queueState === 'in-progress').length,
      needsAdmin:
        typeof queues.needsAdmin === 'number'
          ? queues.needsAdmin
          : tickets.filter((t) => t.queueState === 'needs-admin').length,
      resolved:
        typeof queues.resolved === 'number'
          ? queues.resolved
          : tickets.filter((t) => t.queueState === 'resolved').length,
      escalated:
        typeof queues.escalated === 'number'
          ? queues.escalated
          : tickets.filter((t) => t.escalated).length,
    },
    kpis: {
      openCount: typeof kpisRaw.openCount === 'number' ? kpisRaw.openCount : 0,
      awaitingAdminApproval:
        typeof kpisRaw.awaitingAdminApproval === 'number' ? kpisRaw.awaitingAdminApproval : 0,
      timeToFirstResponseMs: durationOf(kpisRaw.timeToFirstResponseMs),
      timeToResolutionMs: durationOf(kpisRaw.timeToResolutionMs),
      resolutionVolume: {
        autoResolved: typeof vol.autoResolved === 'number' ? vol.autoResolved : 0,
        adminApproved: typeof vol.adminApproved === 'number' ? vol.adminApproved : 0,
        other: typeof vol.other === 'number' ? vol.other : 0,
      },
      escalationRate: {
        escalated: typeof esc.escalated === 'number' ? esc.escalated : 0,
        total: typeof esc.total === 'number' ? esc.total : tickets.length,
        ratio: typeof esc.ratio === 'number' ? esc.ratio : null,
      },
    },
  };
}
