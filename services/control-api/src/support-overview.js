// Hub-admin Support overview (#95): metadata-only queues and KPIs.
// Never returns ticket summaries, evidence bodies, comment bodies, or decision notes (G3).

import { HttpError } from './http.js';
import { REQUEST_KINDS, requestOutcome, revisionIso } from './requests.js';
import { classifySupportGap } from './support-gap.js';
import {
  classifyDecisionRouting,
  HUMAN_ONLY_REQUEST_KINDS,
  PROTECTED_REQUEST_KINDS,
} from './ticket-routing.js';

export const SUPPORT_OVERVIEW_LIMIT = 500;

const CLOSED = new Set(['applied', 'rejected', 'cancelled', 'closed']);
const HUMAN_ONLY = new Set(HUMAN_ONLY_REQUEST_KINDS);
const PROTECTED = new Set(PROTECTED_REQUEST_KINDS);
const KNOWN_KINDS = new Set(REQUEST_KINDS);

const CATEGORY_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const SEVERITY_OK = new Set([
  'low',
  'normal',
  'medium',
  'high',
  'critical',
  'green',
  'yellow',
  'red',
  'warning',
  'info',
]);

export function isAuthorizedHumanHubAdmin(principal) {
  return Boolean(
    principal &&
      principal.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub',
  );
}

export function assertHumanHubAdmin(principal, action = 'read') {
  if (!principal) throw new HttpError(401, 'authentication required');
  if (isAuthorizedHumanHubAdmin(principal)) return;
  throw new HttpError(
    403,
    action === 'write'
      ? 'authorized human hub admin required'
      : 'authorized hub admin required to read Support overview',
  );
}

/** High-risk, human-only, protected, or unknown kinds keep the two-step confirmation. */
export function requiresSupportConfirmation(request) {
  if (!request || typeof request !== 'object') return true;
  const kind = String(request.kind || '').trim();
  if (!kind || !KNOWN_KINDS.has(kind)) return true;
  if (HUMAN_ONLY.has(kind) || PROTECTED.has(kind)) return true;
  const routing = classifyDecisionRouting(request);
  return routing.gated === true;
}

export function normalizeApprovalSurface(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (s === 'pulse-support' || s === 'pulse-admin' || s === 'pulse-queue') return s;
  return null;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function isHubAuthor(author) {
  const a = String(author || '').toLowerCase();
  return (
    a.startsWith('hub-agent:') ||
    a.startsWith('human:') ||
    a.startsWith('hub-admin:') ||
    a === 'control-api' ||
    a === 'hub'
  );
}

function safeCategory(r) {
  const raw =
    typeof r.payload?.category === 'string' ? r.payload.category.trim().toLowerCase() : '';
  return CATEGORY_RE.test(raw) ? raw : String(r.kind || 'support');
}

function safeSeverity(r) {
  const raw = String(r.payload?.severity || r.payload?.urgency || 'normal')
    .trim()
    .toLowerCase();
  return SEVERITY_OK.has(raw) ? raw : 'normal';
}

function isGitHubIssueRef(raw) {
  const s = String(raw || '').trim();
  return (
    /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+/.test(s) ||
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/.test(s) ||
    /^#\d+$/.test(s)
  );
}

function resolutionSourceOf(r) {
  const dec = String(r.decidedBy || '').toLowerCase();
  if (r.approval?.kind === 'human' || dec.startsWith('human:') || dec.startsWith('hub-admin:')) {
    return 'admin';
  }
  if (r.approval?.kind === 'hub-agent' || dec.startsWith('hub-agent:')) return 'auto';
  return 'other';
}

function pendingApprovalFor(r) {
  if (r.status !== 'needs-human' && r.status !== 'needs-admin') return null;
  const confirm = requiresSupportConfirmation(r);
  const routing = classifyDecisionRouting(r);
  return {
    requestId: r.id,
    kind: r.kind,
    slug: r.slug,
    summary: `${r.kind} request for ${r.slug} (${String(r.id).slice(0, 8)})`,
    requiresConfirmationStep: confirm,
    riskTier: confirm ? (routing.gated ? 'human-only' : 'unknown') : 'routine',
    routingReason: routing.reason,
    scope: {
      slug: r.slug,
      resource: `request:${r.id}`,
      target: `${r.slug}:${r.kind}`,
    },
  };
}

/**
 * Build the Support overview from request rows. `commentsFor` returns comment metadata
 * (author + createdAt). Comment bodies are ignored.
 */
export async function buildSupportOverview(
  requests,
  { commentsFor, now = Date.now, limit = SUPPORT_OVERVIEW_LIMIT, filter = '' } = {},
) {
  const cap = Math.max(
    1,
    Math.min(SUPPORT_OVERVIEW_LIMIT, Number(limit) || SUPPORT_OVERVIEW_LIMIT),
  );
  const fetched = await requests.list({
    kind: 'support',
    limit: cap,
    order: 'newest',
    comments: true,
  });
  const truncated = fetched.length >= cap;

  const ttfr = [];
  const ttr = [];
  let openCount = 0;
  let awaitingAdminApproval = 0;
  let inProgressCount = 0;
  let resolvedCount = 0;
  let escalatedCount = 0;
  let autoResolved = 0;
  let adminApproved = 0;
  let otherResolved = 0;

  const tickets = [];
  for (const r of fetched) {
    const createdMs = Date.parse(r.createdAt || '');
    const comments =
      typeof commentsFor === 'function' ? await commentsFor(r.id).catch(() => []) : [];
    const firstHub = (Array.isArray(comments) ? comments : []).find((c) => isHubAuthor(c.author));
    const firstHubResponseAt =
      (firstHub ? revisionIso(firstHub.createdAt) : null) ||
      (r.approval?.at ? revisionIso(r.approval.at) : null) ||
      (r.status !== 'open' ? revisionIso(r.updatedAt) : null);

    const resolved = CLOSED.has(r.status);
    const resolvedAt = resolved
      ? revisionIso(r.appliedAt || r.application?.appliedAt || r.approval?.at || r.updatedAt)
      : null;

    let source = null;
    if (resolved) {
      resolvedCount += 1;
      source = resolutionSourceOf(r);
      if (source === 'admin') adminApproved += 1;
      else if (source === 'auto') autoResolved += 1;
      else otherResolved += 1;
    }

    const gap = classifySupportGap(r);
    const routing = classifyDecisionRouting(r);
    const needsAdmin = r.status === 'needs-human' || r.status === 'needs-admin';
    const escalated = Boolean(
      needsAdmin ||
        r.closeReason === 'tracked_elsewhere' ||
        isGitHubIssueRef(r.trackingRef) ||
        r.approval?.delegation?.allowed === false ||
        routing.gated ||
        gap.action === 'park',
    );
    if (escalated) escalatedCount += 1;

    let queueState;
    if (resolved) {
      queueState = 'resolved';
    } else {
      openCount += 1;
      if (needsAdmin) {
        queueState = 'needs-admin';
        awaitingAdminApproval += 1;
      } else if (r.status === 'approved' || firstHubResponseAt) {
        queueState = 'in-progress';
        inProgressCount += 1;
      } else if (escalated) {
        queueState = 'escalated';
      } else {
        queueState = 'open';
      }
    }

    if (Number.isFinite(createdMs) && firstHubResponseAt) {
      const respMs = Date.parse(firstHubResponseAt);
      if (Number.isFinite(respMs) && respMs >= createdMs) ttfr.push(respMs - createdMs);
    }
    if (Number.isFinite(createdMs) && resolvedAt) {
      const resMs = Date.parse(resolvedAt);
      if (Number.isFinite(resMs) && resMs >= createdMs) ttr.push(resMs - createdMs);
    }

    tickets.push({
      id: r.id,
      slug: r.slug,
      kind: r.kind,
      status: r.status,
      queueState,
      isOpen: !resolved,
      category: safeCategory(r),
      severity: safeSeverity(r),
      createdAt: revisionIso(r.createdAt),
      updatedAt: revisionIso(r.updatedAt),
      firstHubResponseAt,
      resolvedAt,
      resolutionSource: source,
      escalated,
      commentCount: Number(r.commentCount || comments.length || 0),
      lastCommentAt: r.lastCommentAt ? revisionIso(r.lastCommentAt) : null,
      lastCommentBy: r.lastCommentBy || null,
      outcome: r.outcome || requestOutcome(r),
      closeReason: r.closeReason || null,
      trackingRef: r.trackingRef || null,
      pendingApproval: pendingApprovalFor(r),
    });
  }

  ttfr.sort((a, b) => a - b);
  ttr.sort((a, b) => a - b);
  const total = tickets.length;
  const wanted = normalizeOverviewFilter(filter);
  const visible = wanted ? tickets.filter((t) => matchesFilter(t, wanted)) : tickets;

  return {
    generatedAt: new Date(now()).toISOString(),
    truncated,
    tickets: visible,
    queues: {
      open: tickets.filter((t) => t.queueState === 'open').length,
      inProgress: inProgressCount,
      needsAdmin: awaitingAdminApproval,
      resolved: resolvedCount,
      escalated: tickets.filter((t) => t.escalated && t.isOpen).length,
    },
    kpis: {
      openCount,
      awaitingAdminApproval,
      timeToFirstResponseMs: {
        median: percentile(ttfr, 50),
        p90: percentile(ttfr, 90),
        sample: ttfr.length,
      },
      timeToResolutionMs: {
        median: percentile(ttr, 50),
        p90: percentile(ttr, 90),
        sample: ttr.length,
      },
      resolutionVolume: {
        autoResolved,
        adminApproved,
        other: otherResolved,
      },
      escalationRate: {
        escalated: escalatedCount,
        total,
        ratio: total > 0 ? escalatedCount / total : null,
      },
    },
  };
}

export function normalizeOverviewFilter(raw) {
  const norm = String(raw || '')
    .trim()
    .toLowerCase();
  if (!norm || norm === 'all') return '';
  if (norm === 'open') return 'open';
  if (norm === 'in-progress' || norm === 'in_progress') return 'in-progress';
  if (
    norm === 'needs-admin' ||
    norm === 'needs_admin' ||
    norm === 'needs-human' ||
    norm === 'needs_human'
  ) {
    return 'needs-admin';
  }
  if (norm === 'resolved' || norm === 'closed') return 'resolved';
  if (norm === 'escalated') return 'escalated';
  return '';
}

function matchesFilter(ticket, filter) {
  switch (filter) {
    case 'open':
      return ticket.queueState === 'open';
    case 'in-progress':
      return ticket.queueState === 'in-progress';
    case 'needs-admin':
      return ticket.queueState === 'needs-admin' || ticket.status === 'needs-human';
    case 'resolved':
      return ticket.queueState === 'resolved';
    case 'escalated':
      return ticket.escalated;
    default:
      return true;
  }
}

export async function supportOverview(principal, requests, query = {}) {
  assertHumanHubAdmin(principal, 'read');
  if (!requests) throw new HttpError(503, 'requests are not configured');
  const limit = query.limit;
  const filter = query.filter;
  return buildSupportOverview(requests, {
    commentsFor: (id) => requests.commentsFor(id),
    now: () => (typeof requests.now === 'function' ? requests.now() : Date.now()),
    limit,
    filter,
  });
}
