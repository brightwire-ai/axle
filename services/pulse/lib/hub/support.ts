import type { ControlApiRequest } from '@/lib/control-api-types';
import { FAN_OUT, mapLimit } from './concurrency';
import { ageHours, type HubClientOptions, type HubResult, hubClient } from './control-api';
import { CLOSED_TICKET_STATUSES, TICKETS_READ, type TicketRow, ticketRows } from './queue';
import {
  normalizeSupportOverview,
  SUPPORT_TICKETS_LIMIT as OVERVIEW_LIMIT,
  type SupportOverviewPayload,
} from './support-model';

export type {
  SupportFilter as OverviewFilter,
  SupportOverviewKpis,
  SupportOverviewPayload,
  SupportOverviewTicket,
} from './support-model';
export {
  filterSupportTickets,
  formatDurationMs,
  formatEscalationPercent,
  parseSupportFilter as parseOverviewFilter,
  SUPPORT_FILTERS as OVERVIEW_FILTERS,
} from './support-model';

/**
 * Hub Support read model (/support, issue #2332).
 *
 * Reads existing `support`-kind Control API requests (metadata only; never ticket summaries or
 * evidence bodies per plan amendment G3) and enriches linked GitHub issues (`trackingRef` or a
 * validated GitHub issue URL on the request) with live open/closed state via Control API's
 * `/api/repos` read routes. Every GitHub lookup degrades independently without failing the page.
 */

export const SUPPORT_TICKETS_LIMIT = 500;
const MAX_INDIVIDUAL_ISSUE_LOOKUPS = 20;

export type SupportResponseState = 'hub-agent' | 'hub-admin' | 'awaiting-hub' | 'none';

export type LinkedIssueState = 'open' | 'closed' | null;

export interface LinkedIssue {
  kind: 'issue' | 'pr';
  repo: string | null;
  number: number;
  /** Strictly validated canonical https://github.com/<owner>/<repo>/(issues|pull)/<num> URL, or null. */
  url: string | null;
  label: string;
  state: LinkedIssueState;
  title: string | null;
}

export interface SupportTicketRow extends TicketRow {
  isOpen: boolean;
  lastCommentAgeHours: number | null;
  responseState: SupportResponseState;
  linkedIssue: LinkedIssue | null;
  /** Safe non-URL opaque ref (e.g. request:<uuid>) rendered as plain text, never as an href. */
  displayRef: string | null;
}

export interface SupportMetrics {
  open: number;
  needsHuman: number;
  unanswered: number;
  waitingOnOpenIssue: number;
  linkedIssueCount: number;
  unresolvedIssueCount: number;
  oldestOpenHours: number | null;
  opened7d: number;
  closed7d: number;
  sample: number;
}

export interface SupportModel {
  now: number;
  tickets: HubResult<{ rows: SupportTicketRow[]; metrics: SupportMetrics }>;
  platformRepo: string | null;
  /** Set only when at least one ticket links a GitHub issue and live issue state could not be loaded. */
  issueLookupNotice: string | null;
  truncated: boolean;
}

export const SUPPORT_FILTERS = [
  'all',
  'open',
  'needs-human',
  'unanswered',
  'escalated',
  'closed',
] as const;
export type SupportFilter = (typeof SUPPORT_FILTERS)[number];

export function parseSupportFilter(raw: string | string[] | null | undefined): SupportFilter {
  const val = Array.isArray(raw) ? raw[0] : raw;
  const norm = typeof val === 'string' ? val.trim().toLowerCase() : '';
  return (SUPPORT_FILTERS as readonly string[]).includes(norm) ? (norm as SupportFilter) : 'all';
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_ISSUE_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#][^\s]*)?$/;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#][^\s]*)?$/;
const REPO_SHORTHAND_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const NUM_SHORTHAND_RE = /^#(\d+)$/;
const OPAQUE_REF_RE = /^(?:(?:request|card):)?[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Validate a trackingRef into either a strictly-canonical GitHub issue/PR link or a safe non-link
 * opaque identifier. Rejects javascript:, data:, vbscript:, http:, protocol-relative, and non-GitHub URLs.
 */
export function parseTrackingRef(
  raw: string | null | undefined,
  platformRepo?: string | null,
): { linkedIssue: LinkedIssue | null; displayRef: string | null } {
  if (typeof raw !== 'string') return { linkedIssue: null, displayRef: null };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return { linkedIssue: null, displayRef: null };

  const issueUrl = GITHUB_ISSUE_URL_RE.exec(trimmed);
  if (issueUrl) {
    const repo = issueUrl[1];
    const number = Number(issueUrl[2]);
    if (Number.isSafeInteger(number) && number > 0) {
      return {
        linkedIssue: {
          kind: 'issue',
          repo,
          number,
          url: `https://github.com/${repo}/issues/${number}`,
          label: `#${number}`,
          state: null,
          title: null,
        },
        displayRef: null,
      };
    }
  }

  const prUrl = GITHUB_PR_URL_RE.exec(trimmed);
  if (prUrl) {
    const repo = prUrl[1];
    const number = Number(prUrl[2]);
    if (Number.isSafeInteger(number) && number > 0) {
      return {
        linkedIssue: {
          kind: 'pr',
          repo,
          number,
          url: `https://github.com/${repo}/pull/${number}`,
          label: `PR #${number}`,
          state: null,
          title: null,
        },
        displayRef: null,
      };
    }
  }

  const repoShort = REPO_SHORTHAND_RE.exec(trimmed);
  if (repoShort) {
    const repo = repoShort[1];
    const number = Number(repoShort[2]);
    if (Number.isSafeInteger(number) && number > 0) {
      return {
        linkedIssue: {
          kind: 'issue',
          repo,
          number,
          url: `https://github.com/${repo}/issues/${number}`,
          label: `#${number}`,
          state: null,
          title: null,
        },
        displayRef: null,
      };
    }
  }

  const numShort = NUM_SHORTHAND_RE.exec(trimmed);
  if (numShort) {
    const number = Number(numShort[1]);
    if (Number.isSafeInteger(number) && number > 0) {
      const validRepo =
        typeof platformRepo === 'string' && REPO_RE.test(platformRepo.trim())
          ? platformRepo.trim()
          : null;
      return {
        linkedIssue: {
          kind: 'issue',
          repo: validRepo,
          number,
          url: validRepo ? `https://github.com/${validRepo}/issues/${number}` : null,
          label: `#${number}`,
          state: null,
          title: null,
        },
        displayRef: null,
      };
    }
  }

  if (OPAQUE_REF_RE.test(trimmed)) {
    return { linkedIssue: null, displayRef: trimmed };
  }

  return { linkedIssue: null, displayRef: null };
}

/** Classify whether a hub agent or hub admin has responded based on the latest comment summary. */
export function classifyResponse(
  commentCount: number,
  lastCommentBy: string | null | undefined,
): SupportResponseState {
  if (!Number.isFinite(commentCount) || commentCount <= 0) return 'none';
  const actor = (lastCommentBy ?? '').trim().toLowerCase();
  if (actor.startsWith('hub-agent:')) return 'hub-agent';
  if (actor === 'hub' || actor.startsWith('hub-admin:')) return 'hub-admin';
  return 'awaiting-hub';
}

export function isUnansweredOpen(row: Pick<SupportTicketRow, 'isOpen' | 'responseState'>): boolean {
  return row.isOpen && (row.responseState === 'none' || row.responseState === 'awaiting-hub');
}

export function isWaitingOnOpenIssue(row: Pick<SupportTicketRow, 'linkedIssue'>): boolean {
  return row.linkedIssue?.kind === 'issue' && row.linkedIssue.state === 'open';
}

export function filterSupportRows(
  rows: readonly SupportTicketRow[],
  filter: SupportFilter,
): SupportTicketRow[] {
  switch (filter) {
    case 'open':
      return rows.filter((r) => r.isOpen);
    case 'needs-human':
      return rows.filter((r) => r.status === 'needs-human');
    case 'unanswered':
      return rows.filter((r) => isUnansweredOpen(r));
    case 'escalated':
      return rows.filter((r) => isWaitingOnOpenIssue(r));
    case 'closed':
      return rows.filter((r) => !r.isOpen);
    default:
      return [...rows];
  }
}

interface ReposResponse {
  repos?: { repo?: string }[];
  hubContext?: {
    platformRepo?: string | null;
    fleetRepo?: string | null;
    issueFrom?: string | null;
  };
}

interface IssueItemResponse {
  number?: unknown;
  state?: unknown;
  title?: unknown;
}

interface IssuesListResponse {
  issues?: IssueItemResponse[];
}

function normalizeIssueState(v: unknown): LinkedIssueState {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return s === 'open' || s === 'closed' ? s : null;
}

function normalizeIssueTitle(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = v.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 160) : null;
}

const issueKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

function sortOldestOpenFirst(a: SupportTicketRow, b: SupportTicketRow): number {
  if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
  const ta = Date.parse(a.createdAt ?? '');
  const tb = Date.parse(b.createdAt ?? '');
  if (a.isOpen) {
    return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
  }
  return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
}

/**
 * Load the Hub Support page model:
 * 1. Read support requests (`GET /api/requests?kind=support&limit=500`) and GitHub repo context (`GET /api/repos`).
 * 2. Parse safe trackingRef / structured GitHub issue links and classify hub-agent responses.
 * 3. Resolve live open/closed states for linked GitHub issues (open platform issues in one batch call,
 *    then bounded per-issue reads for closed or remaining issues on readable repos).
 */
export async function loadSupport(
  opts: HubClientOptions & { now?: number } = {},
): Promise<SupportModel> {
  const client = hubClient(opts);
  const now = opts.now ?? Date.now();

  const [ticketsRes, reposRes] = await Promise.all([
    client.read<ControlApiRequest[]>(TICKETS_READ, { scope: 'requests:read' }),
    client.read<ReposResponse>('/api/repos', { scope: 'repos:read' }),
  ]);

  if (!ticketsRes.ok) {
    return {
      now,
      tickets: ticketsRes,
      platformRepo: null,
      issueLookupNotice: null,
      truncated: false,
    };
  }

  const rawRequests = Array.isArray(ticketsRes.data) ? ticketsRes.data : [];
  const base = ticketRows(rawRequests, now);

  const hubCtx = reposRes.ok ? (reposRes.data?.hubContext ?? null) : null;
  const platformRepo =
    typeof hubCtx?.platformRepo === 'string' && REPO_RE.test(hubCtx.platformRepo.trim())
      ? hubCtx.platformRepo.trim()
      : null;
  const fleetRepo =
    typeof hubCtx?.fleetRepo === 'string' && REPO_RE.test(hubCtx.fleetRepo.trim())
      ? hubCtx.fleetRepo.trim()
      : null;
  const issueFrom =
    typeof hubCtx?.issueFrom === 'string' && /^[a-z0-9][a-z0-9-]{0,40}$/i.test(hubCtx.issueFrom)
      ? hubCtx.issueFrom.trim()
      : null;

  const readableRepos = new Set<string>();
  if (platformRepo) readableRepos.add(platformRepo.toLowerCase());
  if (fleetRepo) readableRepos.add(fleetRepo.toLowerCase());
  if (reposRes.ok && Array.isArray(reposRes.data?.repos)) {
    for (const r of reposRes.data.repos) {
      if (typeof r?.repo === 'string' && REPO_RE.test(r.repo.trim())) {
        readableRepos.add(r.repo.trim().toLowerCase());
      }
    }
  }

  const initialRows: SupportTicketRow[] = base.rows.map((row) => {
    const { linkedIssue, displayRef } = parseTrackingRef(row.trackingRef, platformRepo);
    const isOpen = !CLOSED_TICKET_STATUSES.has(row.status);
    return {
      ...row,
      isOpen,
      lastCommentAgeHours: ageHours(row.lastCommentAt, now),
      responseState: classifyResponse(row.commentCount, row.lastCommentBy),
      linkedIssue,
      displayRef,
    };
  });

  const issueRefs = new Map<string, { repo: string; number: number }>();
  for (const row of initialRows) {
    const li = row.linkedIssue;
    if (li?.kind === 'issue' && li.repo) {
      const k = issueKey(li.repo, li.number);
      if (!issueRefs.has(k)) issueRefs.set(k, { repo: li.repo, number: li.number });
    }
  }

  const resolved = new Map<string, { state: LinkedIssueState; title: string | null }>();
  let issueLookupNotice: string | null = null;

  if (issueRefs.size > 0) {
    if (!reposRes.ok) {
      issueLookupNotice = reposRes.notice;
    } else {
      let platformLookupFailed = false;
      const hasPlatformIssues =
        platformRepo !== null &&
        [...issueRefs.values()].some(
          (ref) => ref.repo.toLowerCase() === platformRepo.toLowerCase(),
        );
      if (hasPlatformIssues && platformRepo) {
        const query = `state=open&per_page=100${issueFrom ? `&from=${encodeURIComponent(issueFrom)}` : ''}`;
        const listRes = await client.read<IssuesListResponse>(
          `/api/repos/${encodeURIComponent(platformRepo)}/issues?${query}`,
          { scope: 'repos:read' },
        );
        if (listRes.ok && Array.isArray(listRes.data?.issues)) {
          for (const item of listRes.data.issues) {
            if (typeof item?.number === 'number' && Number.isSafeInteger(item.number)) {
              const state = normalizeIssueState(item.state) ?? 'open';
              resolved.set(issueKey(platformRepo, item.number), {
                state,
                title: normalizeIssueTitle(item.title),
              });
            }
          }
        } else if (!listRes.ok) {
          platformLookupFailed = true;
          issueLookupNotice = listRes.notice;
        }
      }

      const remaining = [...issueRefs.entries()]
        .filter(([k, ref]) => {
          if (resolved.has(k) || !readableRepos.has(ref.repo.toLowerCase())) return false;
          if (
            platformLookupFailed &&
            platformRepo &&
            ref.repo.toLowerCase() === platformRepo.toLowerCase()
          ) {
            return false;
          }
          return true;
        })
        .slice(0, MAX_INDIVIDUAL_ISSUE_LOOKUPS);

      if (remaining.length > 0) {
        await mapLimit(remaining, FAN_OUT, async ([k, ref]) => {
          const singleRes = await client.read<IssueItemResponse>(
            `/api/repos/${encodeURIComponent(ref.repo)}/issues/${ref.number}`,
            { scope: 'repos:read' },
          );
          if (singleRes.ok && singleRes.data) {
            const state = normalizeIssueState(singleRes.data.state);
            if (state) {
              resolved.set(k, {
                state,
                title: normalizeIssueTitle(singleRes.data.title),
              });
            }
          }
        });
      }
    }
  }

  const rows = initialRows
    .map((row) => {
      const li = row.linkedIssue;
      if (li?.kind !== 'issue' || !li.repo) return row;
      const hit = resolved.get(issueKey(li.repo, li.number));
      if (!hit) return row;
      return {
        ...row,
        linkedIssue: {
          ...li,
          state: hit.state,
          title: hit.title,
        },
      };
    })
    .sort(sortOldestOpenFirst);

  const linkedIssueRows = rows.filter((r) => r.linkedIssue?.kind === 'issue');
  const metrics: SupportMetrics = {
    open: base.metrics.open,
    needsHuman: rows.filter((r) => r.status === 'needs-human').length,
    unanswered: rows.filter((r) => isUnansweredOpen(r)).length,
    waitingOnOpenIssue: rows.filter((r) => isWaitingOnOpenIssue(r)).length,
    linkedIssueCount: linkedIssueRows.length,
    unresolvedIssueCount: linkedIssueRows.filter((r) => r.linkedIssue?.state === null).length,
    oldestOpenHours: base.metrics.oldestOpenHours,
    opened7d: base.metrics.opened7d,
    closed7d: base.metrics.closed7d,
    sample: base.metrics.sample,
  };

  return {
    now,
    tickets: { ok: true, data: { rows, metrics } },
    platformRepo,
    issueLookupNotice,
    truncated: rawRequests.length >= SUPPORT_TICKETS_LIMIT,
  };
}

export interface SupportOverviewModel {
  now: number;
  overview: HubResult<SupportOverviewPayload>;
}

/**
 * Hub-admin Support overview. Uses the signed-in admin token only (`human-only`);
 * a missing token fails closed and never falls back to the Pulse service token.
 */
export async function loadSupportOverview(
  opts: HubClientOptions & { now?: number; limit?: number } = {},
): Promise<SupportOverviewModel> {
  const now = opts.now ?? Date.now();
  if (!opts.humanToken) {
    return {
      now,
      overview: {
        ok: false,
        status: 401,
        notice: 'Sign in again as a hub admin to view Support.',
      },
    };
  }
  const client = hubClient(opts);
  const limit = Math.max(1, Math.min(OVERVIEW_LIMIT, Math.floor(opts.limit ?? OVERVIEW_LIMIT)));
  const res = await client.read<unknown>(`/api/hub/support/overview?limit=${limit}`);
  if (!res.ok) return { now, overview: res };
  const parsed = normalizeSupportOverview(res.data);
  if (!parsed) {
    return {
      now,
      overview: {
        ok: false,
        status: 502,
        notice: 'Not available: the Support overview response was malformed.',
      },
    };
  }
  return { now, overview: { ok: true, data: parsed } };
}
