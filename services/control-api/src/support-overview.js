// Hub-admin Support overview (#95): metadata-only queues and KPIs.
// Never returns ticket summaries, evidence bodies, comment bodies, or decision notes (G3).

import { requestPayloadHash } from './confirmations.js';
import { HttpError } from './http.js';
import { requestOutcome, revisionIso } from './requests.js';
import {
  classifyDecisionRouting,
  HUMAN_ONLY_REQUEST_KINDS,
  PROTECTED_REQUEST_KINDS,
} from './ticket-routing.js';

export const SUPPORT_OVERVIEW_LIMIT = 500;

const CLOSED = new Set(['applied', 'rejected', 'cancelled', 'closed']);
const HUMAN_ONLY = new Set([...HUMAN_ONLY_REQUEST_KINDS, 'idp-enable', 'idp-disable']);
const PROTECTED = new Set([...PROTECTED_REQUEST_KINDS, 'integration', 'pack-pin']);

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

export function isPulseHubAdmin(principal) {
  return isAuthorizedHumanHubAdmin(principal) && principal.client === 'pulse';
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

export function routingOptions(requests) {
  return {
    excludeIds: requests?.ticketExcludeIds || [],
    excludeSlugs: requests?.ticketExcludeSlugs || [],
  };
}

const DECISION_SCAN_LIMIT = 32000;

/**
 * Server-only Needs Admin decision text. Never copied onto the overview response (G3).
 * Uses the stored decision note and hub-agent Decision needed comments.
 */

export function supportDecisionParts(request, comments = []) {
  const parts = [];
  const note = String(request?.decisionNote || '').trim();
  if (note) parts.push(note);
  const list = Array.isArray(comments) ? [...comments].reverse() : [];
  for (const c of list) {
    const author = String(c?.author || '');
    const body = String(c?.body || '').trim();
    if (author.startsWith('hub-agent:') && body.includes('Decision needed')) parts.push(body);
  }
  return parts;
}

export function supportDecisionText(request, comments = []) {
  return supportDecisionParts(request, comments).join('\n\n');
}

/** Classify each Needs Admin part on its own. A cut past the scan limit is high risk. */
export function classifySupportDecision(request, opts = {}) {
  const base = classifyDecisionRouting(request, { ...opts, decisionText: '' });
  if (base.gated) return base;
  const parts =
    opts.decisionParts ?? supportDecisionParts(request, opts.comments ?? request?.comments ?? []);
  for (const part of parts) {
    if (part.length > DECISION_SCAN_LIMIT) {
      return {
        target: 'human',
        gated: true,
        reason: 'hard_limit:unclassified',
        gap: { action: 'park', reason: 'unclassified' },
      };
    }
    const routing = classifyDecisionRouting(request, { ...opts, decisionText: part });
    if (routing.gated) return routing;
  }
  return base;
}

export function supportRoutingOpts(requests, request, comments) {
  return {
    ...routingOptions(requests),
    decisionText: supportDecisionText(request, comments ?? request?.comments ?? []),
  };
}

/**
 * Confirmation stays required unless this is a routine support ticket.
 * Human-only kinds (including idp-enable/idp-disable), integration, pack-pin,
 * protected kinds, gated routing, and unknown kinds always confirm.
 * Decision text is classified the same way Auto mode classifies a Needs Admin handoff.
 */
export function requiresSupportConfirmation(request, opts = {}) {
  if (!request || typeof request !== 'object') return true;
  const kind = String(request.kind || '').trim();
  if (kind !== 'support') return true;
  if (HUMAN_ONLY.has(kind) || PROTECTED.has(kind)) return true;
  return classifySupportDecision(request, opts).gated === true;
}

/** Audit surface is never taken from an untrusted body for approvals. */
export function approvalSurfaceFor(principal, { supportRoute = false } = {}) {
  if (!isPulseHubAdmin(principal)) return 'unspecified';
  return supportRoute ? 'pulse-support' : 'pulse-queue';
}

export function settingsSurfaceFor(principal, raw) {
  if (!isPulseHubAdmin(principal)) return 'unspecified';
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (s === 'pulse-support' || s === 'pulse-admin') return s;
  return 'unspecified';
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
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
  if (r.status !== 'applied' && r.status !== 'closed') return 'other';
  const dec = String(r.decidedBy || '').toLowerCase();
  if (r.status === 'applied' && (dec.startsWith('human:') || dec.startsWith('hub-admin:'))) {
    return 'admin';
  }
  if (dec.startsWith('hub-agent:')) return 'auto';
  return 'other';
}

function pendingApprovalFor(r, opts) {
  if (r.status !== 'needs-human' && r.status !== 'needs-admin') return null;
  const routing = classifySupportDecision(r, opts);
  const confirm = requiresSupportConfirmation(r, opts);
  const riskTier = HUMAN_ONLY.has(r.kind)
    ? 'human-only'
    : PROTECTED.has(r.kind)
      ? 'protected'
      : routing.gated
        ? 'hard-limit'
        : confirm
          ? 'confirm'
          : 'routine';
  return {
    requestId: r.id,
    kind: r.kind,
    slug: r.slug,
    summary: `${r.kind} request ${String(r.id).slice(0, 8)}`,
    effect: `Resolves the support ticket by marking it applied. The admin note is recorded as the decision.`,
    auditStream: r.slug,
    payloadHash: requestPayloadHash(r),
    updatedAt: revisionIso(r.updatedAt),
    requiresConfirmationStep: confirm,
    riskTier,
    routingReason: routing.reason,
    scope: {
      slug: r.slug,
      resource: `request:${r.id}`,
      target: `${r.slug}:${r.kind}`,
    },
  };
}

/**
 * Build the Support overview from request rows.
 * `firstHubComments(ids)` returns the first hub comment per request (author + createdAt only).
 */
export async function buildSupportOverview(
  requests,
  {
    firstHubComments,
    decisionComments,
    now = Date.now,
    limit = SUPPORT_OVERVIEW_LIMIT,
    filter = '',
  } = {},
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
  const opts = routingOptions(requests);
  const firstById =
    typeof firstHubComments === 'function'
      ? await firstHubComments(fetched.map((r) => r.id))
      : new Map();
  const decisionById =
    typeof decisionComments === 'function'
      ? await decisionComments(
          fetched
            .filter((r) => r.status === 'needs-human' || r.status === 'needs-admin')
            .map((r) => r.id),
        )
      : new Map();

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
    const firstHub = firstById.get(r.id) || null;
    const firstHubResponseAt = firstHub ? revisionIso(firstHub.createdAt) : null;

    const resolved = CLOSED.has(r.status);
    const resolvedAt = resolved
      ? revisionIso(r.appliedAt || r.application?.appliedAt || r.updatedAt)
      : null;

    let source = null;
    if (resolved) {
      resolvedCount += 1;
      source = resolutionSourceOf(r);
      if (source === 'admin') adminApproved += 1;
      else if (source === 'auto') autoResolved += 1;
      else otherResolved += 1;
    }

    const needsAdmin = r.status === 'needs-human' || r.status === 'needs-admin';
    const ticketOpts = {
      ...opts,
      comments: decisionById.get(r.id) || [],
      decisionParts: supportDecisionParts(r, decisionById.get(r.id) || []),
    };
    const routing = classifySupportDecision(r, ticketOpts);
    const escalated = Boolean(
      r.closeReason === 'tracked_elsewhere' ||
        isGitHubIssueRef(r.trackingRef) ||
        r.approval?.delegation?.allowed === false ||
        routing.gated,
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
      payloadHash: requestPayloadHash(r),
      firstHubResponseAt,
      resolvedAt,
      resolutionSource: source,
      escalated,
      commentCount: Number(r.commentCount || 0),
      lastCommentAt: r.lastCommentAt ? revisionIso(r.lastCommentAt) : null,
      lastCommentBy: r.lastCommentBy || null,
      outcome: r.outcome || requestOutcome(r),
      closeReason: r.closeReason || null,
      trackingRef: r.trackingRef || null,
      pendingApproval: pendingApprovalFor(r, ticketOpts),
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
      escalated: tickets.filter((t) => t.escalated).length,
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
  return buildSupportOverview(requests, {
    firstHubComments: (ids) => requests.firstHubComments(ids),
    decisionComments: (ids) => requests.decisionComments(ids),
    now: () => (typeof requests.now === 'function' ? requests.now() : Date.now()),
    limit: query.limit,
    filter: query.filter,
  });
}
