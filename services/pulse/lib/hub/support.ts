import { FAN_OUT, mapLimit } from './concurrency';
import { type HubClientOptions, type HubResult, hubClient } from './control-api';
import {
  deduplicateSupportTickets,
  type LinkedIssueState,
  normalizeOverviewTicket,
  normalizeSupportKpis,
  sortSupportRows,
  SUPPORT_TICKETS_LIMIT,
  type SupportOverviewData,
  type SupportTicketRow,
} from './support-model';

export * from './support-model';

/**
 * Hub Support server-side read model (/support, issue #95).
 *
 * Calls `GET /api/hub/support/overview` exclusively as the signed-in human hub admin (`human-only`;
 * never falls back to the Pulse service token). Applies a strict G3 allowlist so customer ticket
 * summaries, evidence bodies, and chat prompts never reach Pulse UI state. Enriches linked GitHub
 * issue states independently when not already embedded, degrading cleanly without failing the page.
 */

const MAX_INDIVIDUAL_ISSUE_LOOKUPS = 20;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface SupportOverviewModel {
  now: number;
  generatedAt: string | null;
  overview: HubResult<SupportOverviewData>;
  platformRepo: string | null;
  /** Set only when at least one ticket links a GitHub issue and live issue state could not be loaded. */
  issueLookupNotice: string | null;
  truncated: boolean;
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

/**
 * Load the hub-admin-only Support dashboard overview (live KPIs, all 5 queue views, and pending
 * approval context). Never falls back to the service token because `/api/hub/support/overview` is
 * registered as `human-only` in `HUB_ROUTES`.
 */
export async function loadSupportOverview(
  opts: HubClientOptions & { limit?: number; now?: number } = {},
): Promise<SupportOverviewModel> {
  const client = hubClient(opts);
  const now = opts.now ?? Date.now();
  const rawLimit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit)
      ? opts.limit
      : SUPPORT_TICKETS_LIMIT;
  const limit = Math.max(1, Math.min(SUPPORT_TICKETS_LIMIT, Math.floor(rawLimit)));

  const overviewRes = await client.read<unknown>(
    `/api/hub/support/overview?limit=${limit}`,
    { includeErrorDetails: true },
  );

  if (!overviewRes.ok) {
    return {
      now,
      generatedAt: null,
      overview: overviewRes,
      platformRepo: null,
      issueLookupNotice: null,
      truncated: false,
    };
  }

  const rawObj =
    overviewRes.data && typeof overviewRes.data === 'object' && !Array.isArray(overviewRes.data)
      ? (overviewRes.data as Record<string, unknown>)
      : null;

  if (!rawObj || !Array.isArray(rawObj.tickets)) {
    return {
      now,
      generatedAt: null,
      overview: {
        ok: false,
        status: 502,
        notice: 'Not available: the Support overview response was malformed.',
      },
      platformRepo: null,
      issueLookupNotice: null,
      truncated: false,
    };
  }

  const generatedAt =
    typeof rawObj.generatedAt === 'string' && Number.isFinite(Date.parse(rawObj.generatedAt))
      ? rawObj.generatedAt
      : null;
  let platformRepo =
    typeof rawObj.platformRepo === 'string' && REPO_RE.test(rawObj.platformRepo.trim())
      ? rawObj.platformRepo.trim()
      : null;

  const parsedRows: SupportTicketRow[] = [];
  for (const item of rawObj.tickets) {
    const clean = normalizeOverviewTicket(item, platformRepo, now);
    if (clean) parsedRows.push(clean);
  }
  const dedupedRows = deduplicateSupportTickets(parsedRows);

  // Enrich linked GitHub issue states independently ONLY if at least one issue lacks live state.
  const unresolvedRefs = new Map<string, { repo: string; number: number }>();
  for (const row of dedupedRows) {
    const li = row.linkedIssue;
    if (li?.kind === 'issue' && li.repo && li.state === null) {
      const k = issueKey(li.repo, li.number);
      if (!unresolvedRefs.has(k)) unresolvedRefs.set(k, { repo: li.repo, number: li.number });
    }
  }

  const resolved = new Map<string, { state: LinkedIssueState; title: string | null }>();
  let issueLookupNotice: string | null = null;

  if (unresolvedRefs.size > 0) {
    const reposRes = await client.read<ReposResponse>('/api/repos', { scope: 'repos:read' });
    if (!reposRes.ok) {
      issueLookupNotice = reposRes.notice;
    } else {
      const hubCtx = reposRes.data?.hubContext ?? null;
      if (
        !platformRepo &&
        typeof hubCtx?.platformRepo === 'string' &&
        REPO_RE.test(hubCtx.platformRepo.trim())
      ) {
        platformRepo = hubCtx.platformRepo.trim();
      }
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
      if (Array.isArray(reposRes.data?.repos)) {
        for (const r of reposRes.data.repos) {
          if (typeof r?.repo === 'string' && REPO_RE.test(r.repo.trim())) {
            readableRepos.add(r.repo.trim().toLowerCase());
          }
        }
      }

      let platformLookupFailed = false;
      const activePlatformRepo = platformRepo;
      const hasPlatformIssues =
        activePlatformRepo !== null &&
        [...unresolvedRefs.values()].some(
          (ref) => ref.repo.toLowerCase() === activePlatformRepo.toLowerCase(),
        );
      if (hasPlatformIssues && activePlatformRepo) {
        const query = `state=open&per_page=100${issueFrom ? `&from=${encodeURIComponent(issueFrom)}` : ''}`;
        const listRes = await client.read<IssuesListResponse>(
          `/api/repos/${encodeURIComponent(activePlatformRepo)}/issues?${query}`,
          { scope: 'repos:read' },
        );
        if (listRes.ok && Array.isArray(listRes.data?.issues)) {
          for (const item of listRes.data.issues) {
            if (typeof item?.number === 'number' && Number.isSafeInteger(item.number)) {
              const state = normalizeIssueState(item.state) ?? 'open';
              resolved.set(issueKey(activePlatformRepo, item.number), {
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

      const remaining = [...unresolvedRefs.entries()]
        .filter(([k, ref]) => {
          if (resolved.has(k) || !readableRepos.has(ref.repo.toLowerCase())) return false;
          if (
            platformLookupFailed &&
            activePlatformRepo &&
            ref.repo.toLowerCase() === activePlatformRepo.toLowerCase()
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

  const rows = sortSupportRows(
    dedupedRows.map((row) => {
      const li = row.linkedIssue;
      if (li?.kind !== 'issue' || !li.repo || li.state !== null) return row;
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
    }),
  );

  const kpis = normalizeSupportKpis(rawObj.kpis, rows);
  const truncated = Boolean(rawObj.truncated) || rawObj.tickets.length >= limit;

  return {
    now,
    generatedAt,
    overview: { ok: true, data: { rows, kpis } },
    platformRepo,
    issueLookupNotice,
    truncated,
  };
}
