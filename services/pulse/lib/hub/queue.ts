import type { ControlApiRequest, ControlApiTenant } from '@/lib/control-api-types';
import { FAN_OUT, mapLimit } from './concurrency';
import { ageHours, type HubClientOptions, type HubResult, hubClient, SLUG_RE } from './control-api';

export interface QueueReview {
  id: string;
  slug: string;
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  routine?: boolean;
  status: string;
  verdict?: string;
  createdAt?: string;
}
export interface QueueRunner {
  id: string;
  slug?: string;
  repo?: string;
  status: string;
  card?: string | null;
  pr?: { url?: string; number?: number } | null;
  createdAt?: string;
  completedAt?: string | null;
  result?: { error?: string | null } | null;
}
export interface QueueBreakglass {
  id: string;
  slug: string;
  status: string;
  requester?: string;
  ticket?: string;
  grantedAt?: string;
  expiresAt?: string;
}

/** A support (spoke -> hub) ticket: metadata only, never the summary or evidence (plan amendment G3). */
export interface TicketRow {
  id: string;
  slug: string;
  status: string;
  category: string;
  severity: string;
  createdAt: string | null;
  ageHours: number | null;
  commentCount: number;
  lastCommentAt: string | null;
  lastCommentBy: string | null;
  outcome: string | null;
  closeReason: string | null;
  trackingRef: string | null;
}
export interface TicketMetrics {
  open: number;
  oldestOpenHours: number | null;
  opened7d: number;
  closed7d: number;
  sample: number;
}

export interface QueueModel {
  /** Read time (ms); ages are relative to it so rendering stays pure. */
  now: number;
  needsHuman: HubResult<ControlApiRequest[]>;
  tickets: HubResult<{ rows: TicketRow[]; metrics: TicketMetrics }>;
  reviews: HubResult<QueueReview[]>;
  runners: HubResult<QueueRunner[]>;
  breakglass: HubResult<QueueBreakglass[]>;
  /** A list came back exactly at its limit: older entries may be missing (the view says so). */
  truncated?: { needsHuman: boolean; runners: boolean };
}

/** Rows asked for per list (the Control API caps both routes at 500; newest first, so the oldest drop off). */
export const NEEDS_HUMAN_LIMIT = 500;
export const RUNNER_LIMIT = 500;
/**
 * Tickets are `support` requests. Control APIs before the kind filter ignore it and return the latest 100 of any kind,
 * which ticketRows still narrows. The Tickets tab and its CSV export (app/api/hub/export/tickets) read this.
 */
export const TICKETS_READ = '/api/requests?kind=support&limit=500';

export const CLOSED_TICKET_STATUSES = new Set(['applied', 'rejected', 'cancelled', 'closed']);
const CLOSED = CLOSED_TICKET_STATUSES;
const RUNNER_SHOWN = new Set(['queued', 'running', 'failed', 'timed-out']);
const WEEK_HOURS = 24 * 7;
const GITHUB_ISSUE_OR_PR_URL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+(?:[/?#]\S*)?$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters from remote strings
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const BREAKGLASS_FORBIDDEN =
  "Not available: break-glass windows are readable with the hub token or a human operator's `audit:read`; the Pulse service token cannot read them yet.";

const byOldest = <T extends { createdAt?: string | null }>(a: T, b: T) =>
  (Date.parse(a.createdAt ?? '') || Infinity) - (Date.parse(b.createdAt ?? '') || Infinity);

/** An https URL from a remote payload, else null: nothing else becomes an href. */
export function safeHref(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 500) return null;
  try {
    return new URL(v).protocol === 'https:' ? v : null;
  } catch {
    return null;
  }
}

function cleanLine(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = v.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function cleanIso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

function fallbackPayloadIssueRef(r: ControlApiRequest): string | null {
  const p = r.payload && typeof r.payload === 'object' ? r.payload : null;
  const app = r.application && typeof r.application === 'object' ? r.application : null;
  const appIssue =
    app?.issue && typeof app.issue === 'object' ? (app.issue as Record<string, unknown>) : null;
  const candidates = [
    p?.trackingRef,
    p?.issueUrl,
    p?.issue_url,
    p?.githubIssueUrl,
    p?.platformIssueUrl,
    app?.issueUrl,
    appIssue?.url,
  ];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (trimmed.length <= 500 && GITHUB_ISSUE_OR_PR_URL_RE.test(trimmed)) return trimmed;
    }
  }
  return null;
}

export function ticketRows(
  requests: ControlApiRequest[],
  now = Date.now(),
): { rows: TicketRow[]; metrics: TicketMetrics } {
  const support = requests.filter((r) => r.kind === 'support');
  const rows = support
    .map((r) => {
      const p = r.payload ?? {};
      const text = (v: unknown) =>
        typeof v === 'string' && /^[a-z0-9 _-]{1,40}$/i.test(v) ? v : '—';
      const commentCount =
        typeof r.commentCount === 'number' &&
        Number.isInteger(r.commentCount) &&
        r.commentCount >= 0
          ? r.commentCount
          : 0;
      const trackingRef = cleanLine(r.trackingRef, 500) ?? fallbackPayloadIssueRef(r);
      return {
        id: r.id,
        slug: r.slug,
        status: r.status,
        category: text(p.category ?? p.kind),
        severity: text(p.severity),
        createdAt: r.createdAt ?? null,
        ageHours: ageHours(r.createdAt, now),
        commentCount,
        lastCommentAt: cleanIso(r.lastCommentAt),
        lastCommentBy: cleanLine(r.lastCommentBy, 120),
        outcome: cleanLine(r.outcome, 240),
        closeReason:
          typeof r.closeReason === 'string' && /^[a-z0-9_-]{1,40}$/i.test(r.closeReason)
            ? r.closeReason
            : null,
        trackingRef,
      };
    })
    .sort(byOldest);
  const open = rows.filter((r) => !CLOSED.has(r.status));
  const closedAt = (r: ControlApiRequest) => ageHours(r.appliedAt ?? r.updatedAt, now);
  return {
    rows,
    metrics: {
      open: open.length,
      oldestOpenHours: open.reduce<number | null>(
        (m, r) => (r.ageHours !== null && (m === null || r.ageHours > m) ? r.ageHours : m),
        null,
      ),
      opened7d: rows.filter((r) => r.ageHours !== null && r.ageHours <= WEEK_HOURS).length,
      closed7d: support.filter(
        (r) => CLOSED.has(r.status) && (closedAt(r) ?? Infinity) <= WEEK_HOURS,
      ).length,
      sample: requests.length,
    },
  };
}

async function readBreakglass(
  client: ReturnType<typeof hubClient>,
): Promise<HubResult<QueueBreakglass[]>> {
  const tenants = await client.read<ControlApiTenant[]>('/api/tenants', { scope: 'tenants:read' });
  if (!tenants.ok) return tenants;
  const slugs = (Array.isArray(tenants.data) ? tenants.data : [])
    .map((t) => t.slug)
    .filter((s) => typeof s === 'string' && SLUG_RE.test(s))
    .slice(0, 100);
  const read = (slug: string) =>
    client.read<QueueBreakglass[]>(
      `/api/tenants/${encodeURIComponent(slug)}/breakglass?status=active`,
      { forbidden: BREAKGLASS_FORBIDDEN },
    );
  if (slugs.length === 0) return { ok: true, data: [] };
  // One probe first: a refused token is refused for every tenant, so do not fan out 403s.
  const first = await read(slugs[0]);
  if (!first.ok) return first;
  const rest = await mapLimit(slugs.slice(1), FAN_OUT, read);
  const failed = rest.find((r) => !r.ok);
  if (failed) return failed;
  return {
    ok: true,
    data: [first, ...rest]
      .flatMap((r) => (r.ok && Array.isArray(r.data) ? r.data : []))
      .filter((g) => g.status === 'active'),
  };
}

/**
 * Queue page model ("what is waiting on me"): needs-human requests and support tickets (`requests:read`),
 * pending reviews and runners in flight or failed in the last 7 days (`runners:read`), open break-glass windows.
 * Read only here; decisions are lib/hub/decision.ts (HP02).
 */
export async function loadQueue(
  opts: HubClientOptions & { now?: number } = {},
): Promise<QueueModel> {
  const client = hubClient(opts);
  const now = opts.now ?? Date.now();
  const [needsHuman, recent, reviews, runners, breakglass] = await Promise.all([
    client.read<ControlApiRequest[]>(
      `/api/requests?status=needs-human&limit=${NEEDS_HUMAN_LIMIT}`,
      { scope: 'requests:read' },
    ),
    client.read<ControlApiRequest[]>(TICKETS_READ, { scope: 'requests:read' }),
    client.read<QueueReview[]>('/api/reviews?status=pending', {
      forbidden: 'Not available: the Pulse token lacks `runners:read` (or `reviews:post`).',
    }),
    client.read<QueueRunner[]>(`/api/runners?limit=${RUNNER_LIMIT}`, { scope: 'runners:read' }),
    readBreakglass(client),
  ]);
  const list = <T>(r: HubResult<T[]>): HubResult<T[]> =>
    r.ok ? { ok: true, data: Array.isArray(r.data) ? r.data : [] } : r;
  const nh = list(needsHuman);
  const rq = list(recent);
  const rv = list(reviews);
  const rn = list(runners);
  return {
    now,
    needsHuman: nh.ok
      ? { ok: true, data: nh.data.filter((r) => r.status === 'needs-human').sort(byOldest) }
      : nh,
    tickets: rq.ok ? { ok: true, data: ticketRows(rq.data, now) } : rq,
    reviews: rv.ok
      ? { ok: true, data: rv.data.filter((r) => r.status === 'pending').sort(byOldest) }
      : rv,
    runners: rn.ok
      ? {
          ok: true,
          data: rn.data
            .filter(
              (r) =>
                RUNNER_SHOWN.has(r.status) &&
                (r.status === 'queued' ||
                  r.status === 'running' ||
                  (ageHours(r.completedAt ?? r.createdAt, now) ?? Infinity) <= WEEK_HOURS),
            )
            .sort(byOldest),
        }
      : rn,
    breakglass,
    truncated: {
      needsHuman: nh.ok && nh.data.length >= NEEDS_HUMAN_LIMIT,
      runners: rn.ok && rn.data.length >= RUNNER_LIMIT,
    },
  };
}
