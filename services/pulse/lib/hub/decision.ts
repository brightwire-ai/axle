import type { ControlApiRequest } from '@/lib/control-api-types';
import { HUMAN_REQUIRED, hubClient, hubWrite, SLUG_RE } from './control-api';
import { safeHref } from './queue';

/**
 * Queue decisions as the signed-in hub admin (HP02), through the Control API's human confirmation flow
 * (services/control-api/src/app.js consumeHumanConfirmation, /api/confirmations; src/confirmations.js):
 *
 *   preview  GET  /api/requests/:id                      the state the admin is shown
 *            POST /api/confirmations {action, requestId} one-use, 5 min, bound to the person (sub), the action
 *                                                       (request.approve | request.reject), `request:<id>` and a
 *                                                       hash of the request's id/kind/slug/status/payload
 *   confirm  POST /api/confirmations/:cid/accept         the admin's Confirm click (same person)
 *            POST /api/requests/:id/approve|reject {confirmationId}
 *                                                       consumed: any change to the request since the preview,
 *                                                       another person, or another action is refused (403)
 *            GET  /api/tenants/:slug/audit?event=...      the audit id of the decision, when the stream is readable: the
 *                                                       event on this request whose actor is the decider
 *                                                       (`human:<email> via pulse`, the request's decidedBy)
 *
 * Every call carries the admin's own access token (hubWrite refuses anything else). A body boolean is never a
 * confirmation; Pulse adds nothing the Control API does not check itself.
 */

export type DecisionAction = 'approve' | 'reject';

export const DECISIONS: Record<
  DecisionAction,
  { confirmAction: string; path: string; auditEvent: string; label: string }
> = {
  approve: {
    confirmAction: 'request.approve',
    path: 'approve',
    auditEvent: 'request.approved',
    label: 'Approve',
  },
  reject: {
    confirmAction: 'request.reject',
    path: 'reject',
    auditEvent: 'request.rejected',
    label: 'Reject',
  },
};

/** Control API request ids are UUIDs; any safe path segment is let through and the Control API answers 404. */
export const REQUEST_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
export const CONFIRMATION_ID_RE = /^cnf_[0-9a-f]{32}$/;

export interface DecisionOptions {
  humanToken: string | null | undefined;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export type DecisionResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; notice: string; reauth?: boolean };

export interface DecisionPreview {
  requestId: string;
  action: DecisionAction;
  slug: string;
  kind: string;
  summary: string;
  status: string;
  /** What the Control API does on Confirm. */
  effect: string;
  /** Audit event the decision writes, and the tenant stream it lands on. */
  auditEvent: string;
  auditStream: string;
  pr: { url: string; number: number | null } | null;
  sha: string | null;
  confirmationId: string;
  /** Epoch ms after which the confirmation is refused. */
  expiresAt: number;
}

export interface DecisionOutcome {
  requestId: string;
  action: DecisionAction;
  status: string;
  decidedBy: string | null;
  auditEvent: string;
  auditId: string | null;
  pr: { url: string; number: number | null } | null;
}

function prOf(r: ControlApiRequest): { url: string; number: number | null } | null {
  const pr = (r.application as { pr?: { url?: unknown; number?: unknown } } | null | undefined)?.pr;
  const url = safeHref(pr?.url);
  return url ? { url, number: typeof pr?.number === 'number' ? pr.number : null } : null;
}

const shaOf = (r: ControlApiRequest) =>
  typeof r.payload?.sha === 'string' && /^[0-9a-f]{7,40}$/.test(r.payload.sha)
    ? r.payload.sha
    : null;

const PIN_KINDS = new Set(['pack-pin', 'image-pin']);

/** Plain-language effect of a decision, per kind (services/control-api/src/requests.js `apply`). */
export function decisionEffect(r: ControlApiRequest, action: DecisionAction): string {
  if (action === 'reject')
    return `Marks the ${r.kind} request for ${r.slug} rejected. Nothing is applied, and an open pull request is not merged.`;
  const sha = shaOf(r);
  const kind: string = r.kind;
  if (kind === 'site-publish')
    return `Publishes ${r.slug}'s website to production${sha ? ` at commit ${sha.slice(0, 8)}` : ''} (the Control API tags the release).`;
  if (PIN_KINDS.has(kind))
    return `Approves the ${r.kind} for ${r.slug}; the Control API opens the pin pull request.`;
  if (kind === 'seat-activation')
    return `Approves the seat activation for ${r.slug}; the deployment seat lands the pack and pin pull requests.`;
  if (kind === 'support') return `Approves support ticket ${r.id.slice(0, 8)} for ${r.slug}.`;
  return `Approves the ${r.kind} request for ${r.slug}; the Control API applies it (fleet pull request or directive, by kind). If applying fails it returns to Needs Admin.`;
}

const reauth = (status: number) => status === 401;

/** Step 1: read the request and open a confirmation bound to it, as the admin. */
export async function previewDecision(
  opts: DecisionOptions,
  id: string,
  action: DecisionAction,
): Promise<DecisionResult<DecisionPreview>> {
  if (!REQUEST_ID_RE.test(id)) return { ok: false, status: 400, notice: 'Unknown request id.' };
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const read = await hubClient({
    baseUrl: opts.baseUrl,
    fetchImpl: opts.fetchImpl,
    humanToken: opts.humanToken,
  }).read<ControlApiRequest>(`/api/requests/${encodeURIComponent(id)}`);
  if (!read.ok)
    return {
      ok: false,
      status: read.status,
      notice: read.notice,
      ...(reauth(read.status) ? { reauth: true } : {}),
    };
  const r = read.data;
  if (r.status !== 'needs-human')
    return {
      ok: false,
      status: 409,
      notice: `This request is ${r.status} now, not Needs Admin. Reload the queue.`,
    };
  const d = DECISIONS[action];
  const cnf = await hubWrite<{ id?: unknown; expiresAt?: unknown }>(opts, '/api/confirmations', {
    action: d.confirmAction,
    requestId: r.id,
  });
  if (!cnf.ok)
    return {
      ok: false,
      status: cnf.status,
      notice: cnf.notice,
      ...(reauth(cnf.status) ? { reauth: true } : {}),
    };
  const confirmationId = typeof cnf.data.id === 'string' ? cnf.data.id : '';
  if (!CONFIRMATION_ID_RE.test(confirmationId))
    return {
      ok: false,
      status: 502,
      notice: 'The Control API answered without a confirmation id.',
    };
  return {
    ok: true,
    data: {
      requestId: r.id,
      action,
      slug: r.slug,
      kind: r.kind,
      // Support summaries are ticket bodies: hub surfaces show the id only (plan amendment G3).
      summary: r.kind === 'support' ? '' : String(r.summary ?? '').slice(0, 300),
      status: r.status,
      effect: decisionEffect(r, action),
      auditEvent: d.auditEvent,
      auditStream: r.slug,
      pr: prOf(r),
      sha: shaOf(r),
      confirmationId,
      expiresAt:
        typeof cnf.data.expiresAt === 'number' ? cnf.data.expiresAt : Date.now() + 5 * 60_000,
    },
  };
}

/** Step 2: accept the confirmation and decide, then look up the audit id. */
export async function confirmDecision(
  opts: DecisionOptions,
  id: string,
  action: DecisionAction,
  confirmationId: string,
  note = '',
): Promise<DecisionResult<DecisionOutcome>> {
  if (!REQUEST_ID_RE.test(id)) return { ok: false, status: 400, notice: 'Unknown request id.' };
  if (!CONFIRMATION_ID_RE.test(confirmationId))
    return {
      ok: false,
      status: 400,
      notice: 'The confirmation is missing or malformed. Start again from the queue.',
    };
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED, reauth: true };
  const d = DECISIONS[action];
  const accepted = await hubWrite(opts, `/api/confirmations/${confirmationId}/accept`, {});
  if (!accepted.ok)
    return {
      ok: false,
      status: accepted.status,
      notice: accepted.notice,
      ...(reauth(accepted.status) ? { reauth: true } : {}),
    };
  const body: Record<string, unknown> = { confirmationId };
  const trimmed = note.trim().slice(0, 1000);
  if (trimmed) body.note = trimmed;
  const decided = await hubWrite<ControlApiRequest>(
    opts,
    `/api/requests/${encodeURIComponent(id)}/${d.path}`,
    body,
  );
  if (!decided.ok)
    return {
      ok: false,
      status: decided.status,
      notice: decided.notice,
      ...(reauth(decided.status) ? { reauth: true } : {}),
    };
  const r = decided.data;
  let auditId: string | null = null;
  if (typeof r.slug === 'string' && SLUG_RE.test(r.slug)) {
    const events = await hubClient({
      baseUrl: opts.baseUrl,
      fetchImpl: opts.fetchImpl,
      humanToken: opts.humanToken,
    }).read<{ id?: unknown; subject?: unknown; event?: unknown; actor?: unknown; ts?: unknown }[]>(
      `/api/tenants/${encodeURIComponent(r.slug)}/audit?event=${encodeURIComponent(d.auditEvent)}&limit=50`,
    );
    if (events.ok && Array.isArray(events.data)) {
      // The Control API writes the decision's audit event with actor = decidedBy (`human:<email> via pulse`,
      // auth.js actorOf). Without a decidedBy, any human-via-Pulse actor; never another principal's event.
      const decider = typeof r.decidedBy === 'string' && r.decidedBy ? r.decidedBy : null;
      const byDecider = (actor: unknown) =>
        decider
          ? actor === decider
          : typeof actor === 'string' && /^human:\S+ via pulse$/.test(actor);
      const mine = events.data
        .filter(
          (e) =>
            e.subject === r.id &&
            e.event === d.auditEvent &&
            typeof e.id === 'string' &&
            byDecider(e.actor),
        )
        .sort(
          (a, b) => (Date.parse(String(b.ts ?? '')) || 0) - (Date.parse(String(a.ts ?? '')) || 0),
        );
      auditId = mine.length ? String(mine[0].id) : null;
    }
  }
  return {
    ok: true,
    data: {
      requestId: r.id ?? id,
      action,
      status: String(r.status ?? ''),
      decidedBy: typeof r.decidedBy === 'string' ? r.decidedBy : null,
      auditEvent: d.auditEvent,
      auditId,
      pr: prOf(r),
    },
  };
}
