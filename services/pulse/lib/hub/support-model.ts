import { normalizePendingApproval, type PendingApprovalItem } from './approvals-model';

/**
 * Pure, client-safe types, queue filters, dual-name compatibility helpers, KPI normalizers, and
 * G3-safe ticket normalizers for the Hub Pulse Support dashboard (#95).
 *
 * Imports zero server-only or token modules so `'use client'` components obey `token-boundary.test.ts`.
 */

export const SUPPORT_TICKETS_LIMIT = 500;

export type SupportResponseState = 'hub-agent' | 'hub-admin' | 'awaiting-hub' | 'none';
export type LinkedIssueState = 'open' | 'closed' | null;
export type SupportQueueState = 'open' | 'in-progress' | 'needs-admin' | 'resolved' | 'escalated';
export type SupportResolutionSource = 'auto' | 'admin' | 'other' | null;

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

export interface SupportCardRef {
  boardId: string | null;
  cardId: string | null;
  listName: string | null;
  /** Validated https:// URL or null. */
  url: string | null;
}

export interface SupportTicketRow {
  id: string;
  slug: string;
  status: string;
  queueState: SupportQueueState;
  legacyListName: string | null;
  isOpen: boolean;
  category: string;
  severity: string;
  createdAt: string | null;
  updatedAt: string | null;
  firstHubResponseAt: string | null;
  resolvedAt: string | null;
  resolutionSource: SupportResolutionSource;
  escalated: boolean;
  escalationReason: string | null;
  ageHours: number | null;
  commentCount: number;
  lastCommentAt: string | null;
  lastCommentAgeHours: number | null;
  lastCommentBy: string | null;
  responseState: SupportResponseState;
  outcome: string | null;
  closeReason: string | null;
  trackingRef: string | null;
  linkedIssue: LinkedIssue | null;
  /** Safe non-URL opaque ref (e.g. request:<uuid>) rendered as plain text, never as an href. */
  displayRef: string | null;
  cardRef: SupportCardRef | null;
  pendingApproval: PendingApprovalItem | null;
}

export interface DurationMetric {
  median: number | null;
  p95: number | null;
  sample: number;
}

export interface ResolutionVolumeMetric {
  autoResolved: number;
  adminApproved: number;
  other: number;
}

export interface EscalationRateMetric {
  escalated: number;
  total: number;
  ratio: number | null;
}

export interface SupportKpis {
  openCount: number;
  awaitingAdminApproval: number;
  inProgressCount: number;
  resolvedCount: number;
  escalatedCount: number;
  timeToFirstResponseMs: DurationMetric;
  timeToResolutionMs: DurationMetric;
  resolutionVolume: ResolutionVolumeMetric;
  escalationRate: EscalationRateMetric;
}

export interface SupportOverviewData {
  rows: SupportTicketRow[];
  kpis: SupportKpis;
}

export const SUPPORT_FILTERS = [
  'all',
  'open',
  'in-progress',
  'needs-admin',
  'resolved',
  'escalated',
] as const;
export type SupportFilter = (typeof SUPPORT_FILTERS)[number];

const CLOSED_STATUSES = new Set(['applied', 'rejected', 'cancelled', 'closed', 'resolved']);
const NEEDS_ADMIN_LIST_NAMES = new Set([
  'needs admin',
  'needs human',
  'human review',
  'admin review',
  'needs-admin',
  'needs-human',
  'needs_admin',
  'needs_human',
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters from remote strings
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_ISSUE_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#][^\s]*)?$/;
const GITHUB_PR_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#][^\s]*)?$/;
const REPO_SHORTHAND_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const NUM_SHORTHAND_RE = /^#(\d+)$/;
const OPAQUE_REF_RE = /^(?:(?:request|card):)?[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function safeHttpsUrl(v: unknown): string | null {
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

function nonNegInt(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

function nonNegMs(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

export function calcAgeHours(iso: string | null | undefined, now = Date.now()): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, (now - t) / 3_600_000) : null;
}

export function formatSupportAge(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return '—';
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} d`;
}

/** Format a live KPI duration in milliseconds cleanly (e.g. `45 s`, `7 m`, `1.5 h`, `2.3 d`, or `—`). */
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

export function formatEscalationPercent(rate: EscalationRateMetric): string {
  if (rate.ratio === null || !Number.isFinite(rate.ratio)) {
    return rate.total > 0 ? `${Math.round((rate.escalated / rate.total) * 1000) / 10}%` : '—';
  }
  return `${Math.round(rate.ratio * 1000) / 10}%`;
}

/**
 * Parse `?filter=...` query values into canonical queue filter names.
 * Accepts legacy aliases (`needs-human`, `needs_human`, `needs_admin`, `human-review`, `closed`, `in_progress`).
 */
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
    norm === 'human-review' ||
    norm === 'admin-review'
  ) {
    return 'needs-admin';
  }
  if (norm === 'resolved' || norm === 'closed') return 'resolved';
  if (norm === 'escalated') return 'escalated';
  return 'all';
}

/** Dual-name recognizer for canonical `Needs Admin`/`Admin Review` and legacy `Needs Human`/`Human Review`. */
export function isNeedsAdminListName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  return NEEDS_ADMIN_LIST_NAMES.has(name.trim().toLowerCase());
}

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
  if (actor === 'hub' || actor.startsWith('hub-admin:') || actor.startsWith('human:'))
    return 'hub-admin';
  return 'awaiting-hub';
}

export function isUnansweredOpen(row: Pick<SupportTicketRow, 'isOpen' | 'responseState'>): boolean {
  return row.isOpen && (row.responseState === 'none' || row.responseState === 'awaiting-hub');
}

export function isWaitingOnOpenIssue(row: Pick<SupportTicketRow, 'linkedIssue'>): boolean {
  return row.linkedIssue?.kind === 'issue' && row.linkedIssue.state === 'open';
}

export function isNeedsAdminTicket(
  row: Pick<SupportTicketRow, 'status' | 'queueState' | 'legacyListName' | 'cardRef' | 'isOpen'>,
): boolean {
  if (!row.isOpen && row.queueState === 'resolved') return false;
  const st = row.status.trim().toLowerCase();
  return (
    row.queueState === 'needs-admin' ||
    st === 'needs-human' ||
    st === 'needs-admin' ||
    isNeedsAdminListName(row.cardRef?.listName) ||
    isNeedsAdminListName(row.legacyListName)
  );
}

export function isEscalatedTicket(
  row: Pick<SupportTicketRow, 'escalated' | 'queueState' | 'linkedIssue'>,
): boolean {
  return row.escalated || row.queueState === 'escalated' || isWaitingOnOpenIssue(row);
}

export function filterSupportRows(
  rows: readonly SupportTicketRow[],
  filter: SupportFilter,
): SupportTicketRow[] {
  switch (filter) {
    case 'open':
      return rows.filter((r) => r.isOpen);
    case 'in-progress':
      return rows.filter((r) => r.isOpen && r.queueState === 'in-progress');
    case 'needs-admin':
      return rows.filter((r) => isNeedsAdminTicket(r));
    case 'resolved':
      return rows.filter((r) => !r.isOpen || r.queueState === 'resolved');
    case 'escalated':
      return rows.filter((r) => isEscalatedTicket(r));
    default:
      return [...rows];
  }
}

function normalizeQueueState(
  rawState: unknown,
  status: string,
  legacyListName: string | null,
  cardListName: string | null,
  escalated: boolean,
  responseState: SupportResponseState,
): SupportQueueState {
  if (typeof rawState === 'string') {
    const s = rawState.trim().toLowerCase();
    if (
      s === 'open' ||
      s === 'in-progress' ||
      s === 'needs-admin' ||
      s === 'resolved' ||
      s === 'escalated'
    ) {
      return s;
    }
    if (s === 'needs-human' || s === 'needs_admin' || s === 'needs_human') return 'needs-admin';
    if (s === 'closed') return 'resolved';
  }
  const st = status.trim().toLowerCase();
  if (CLOSED_STATUSES.has(st)) return 'resolved';
  if (
    st === 'needs-human' ||
    st === 'needs-admin' ||
    isNeedsAdminListName(cardListName) ||
    isNeedsAdminListName(legacyListName)
  ) {
    return 'needs-admin';
  }
  if (escalated) return 'escalated';
  if (
    st === 'in-progress' ||
    st === 'triaging' ||
    responseState === 'hub-agent' ||
    responseState === 'hub-admin'
  ) {
    return 'in-progress';
  }
  return 'open';
}

function normalizeResolutionSource(raw: unknown): SupportResolutionSource {
  if (raw === 'auto' || raw === 'admin' || raw === 'other') return raw;
  return null;
}

function normalizeCardRef(raw: unknown): SupportCardRef | null {
  if (typeof raw === 'string') {
    const cardId = cleanLine(raw, 80);
    return cardId ? { boardId: null, cardId, listName: null, url: null } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const boardId = cleanLine(obj.boardId, 80);
  const cardId = cleanLine(obj.cardId, 80);
  const listName = cleanLine(obj.listName, 80);
  const url = safeHttpsUrl(obj.url);
  if (!boardId && !cardId && !listName && !url) return null;
  return { boardId, cardId, listName, url };
}

function normalizeDurationMetric(raw: unknown): DurationMetric {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { median: null, p95: null, sample: 0 };
  }
  const obj = raw as Record<string, unknown>;
  return {
    median: nonNegMs(obj.median),
    p95: nonNegMs(obj.p95),
    sample: nonNegInt(obj.sample, 0),
  };
}

/**
 * Strict G3 allowlist normalizer for a ticket item returned by `GET /api/hub/support/overview`.
 * Never copies raw customer summaries, evidence, bodies, prompts, or replies.
 */
export function normalizeOverviewTicket(
  raw: unknown,
  platformRepo: string | null,
  now = Date.now(),
): SupportTicketRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = cleanLine(obj.id, 120);
  const slug = cleanLine(obj.slug, 64);
  if (!id || !slug) return null;

  const status = cleanLine(obj.status, 40) ?? 'open';
  const commentCount = nonNegInt(obj.commentCount, 0);
  const lastCommentAt = cleanIso(obj.lastCommentAt);
  const lastCommentBy = cleanLine(obj.lastCommentBy, 120);
  const responseState = classifyResponse(commentCount, lastCommentBy);
  const cardRef = normalizeCardRef(obj.cardRef);
  const legacyListName = cleanLine(obj.legacyListName, 80);
  const escalated = Boolean(obj.escalated);
  const queueState = normalizeQueueState(
    obj.queueState,
    status,
    legacyListName,
    cardRef?.listName ?? null,
    escalated,
    responseState,
  );
  const isOpen = queueState !== 'resolved' && !CLOSED_STATUSES.has(status.toLowerCase());

  const trackingRef = cleanLine(obj.trackingRef, 500);
  const { linkedIssue: parsedIssue, displayRef } = parseTrackingRef(trackingRef, platformRepo);
  let linkedIssue = parsedIssue;
  if (
    linkedIssue &&
    obj.linkedIssue &&
    typeof obj.linkedIssue === 'object' &&
    !Array.isArray(obj.linkedIssue)
  ) {
    const liObj = obj.linkedIssue as Record<string, unknown>;
    const st = typeof liObj.state === 'string' ? liObj.state.trim().toLowerCase() : '';
    const title = cleanLine(liObj.title, 160);
    linkedIssue = {
      ...linkedIssue,
      state: st === 'open' || st === 'closed' ? st : linkedIssue.state,
      title: title ?? linkedIssue.title,
    };
  }

  const cleanTag = (v: unknown) =>
    typeof v === 'string' && /^[a-z0-9 _-]{1,40}$/i.test(v.trim()) ? v.trim() : '—';

  const createdAt = cleanIso(obj.createdAt);
  const pendingApproval = normalizePendingApproval(obj.pendingApproval);

  return {
    id,
    slug,
    status,
    queueState,
    legacyListName,
    isOpen,
    category: cleanTag(obj.category),
    severity: cleanTag(obj.severity),
    createdAt,
    updatedAt: cleanIso(obj.updatedAt),
    firstHubResponseAt: cleanIso(obj.firstHubResponseAt),
    resolvedAt: cleanIso(obj.resolvedAt),
    resolutionSource: normalizeResolutionSource(obj.resolutionSource),
    escalated,
    escalationReason: cleanLine(obj.escalationReason, 120),
    ageHours: calcAgeHours(createdAt, now),
    commentCount,
    lastCommentAt,
    lastCommentAgeHours: calcAgeHours(lastCommentAt, now),
    lastCommentBy,
    responseState,
    outcome: cleanLine(obj.outcome, 240),
    closeReason:
      typeof obj.closeReason === 'string' && /^[a-z0-9_-]{1,40}$/i.test(obj.closeReason)
        ? obj.closeReason
        : null,
    trackingRef,
    linkedIssue,
    displayRef,
    cardRef,
    pendingApproval,
  };
}

/** Deduplicate tickets by ticket ID (preserving canonical Needs Admin & pendingApproval if merged). */
export function deduplicateSupportTickets(rows: readonly SupportTicketRow[]): SupportTicketRow[] {
  const byId = new Map<string, SupportTicketRow>();
  for (const row of rows) {
    const existing = byId.get(row.id);
    if (!existing) {
      byId.set(row.id, row);
      continue;
    }
    const mergedNeedsAdmin = isNeedsAdminTicket(existing) || isNeedsAdminTicket(row);
    byId.set(row.id, {
      ...existing,
      queueState: mergedNeedsAdmin && existing.isOpen ? 'needs-admin' : existing.queueState,
      pendingApproval: existing.pendingApproval ?? row.pendingApproval,
      cardRef: existing.cardRef ?? row.cardRef,
      legacyListName: existing.legacyListName ?? row.legacyListName,
    });
  }
  return [...byId.values()];
}

export function sortSupportRows(rows: readonly SupportTicketRow[]): SupportTicketRow[] {
  return [...rows].sort((a, b) => {
    if (a.isOpen !== b.isOpen) return a.isOpen ? -1 : 1;
    const ta = Date.parse(a.createdAt ?? '');
    const tb = Date.parse(b.createdAt ?? '');
    if (a.isOpen) {
      return (Number.isFinite(ta) ? ta : Infinity) - (Number.isFinite(tb) ? tb : Infinity);
    }
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

export function normalizeSupportKpis(raw: unknown, rows: readonly SupportTicketRow[]): SupportKpis {
  const obj =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const resVol =
    obj.resolutionVolume &&
    typeof obj.resolutionVolume === 'object' &&
    !Array.isArray(obj.resolutionVolume)
      ? (obj.resolutionVolume as Record<string, unknown>)
      : {};
  const escRate =
    obj.escalationRate &&
    typeof obj.escalationRate === 'object' &&
    !Array.isArray(obj.escalationRate)
      ? (obj.escalationRate as Record<string, unknown>)
      : {};

  const fallbackOpen = rows.filter((r) => r.isOpen).length;
  const fallbackNeedsAdmin = rows.filter((r) => isNeedsAdminTicket(r)).length;
  const fallbackInProgress = rows.filter((r) => r.isOpen && r.queueState === 'in-progress').length;
  const fallbackResolved = rows.filter((r) => !r.isOpen || r.queueState === 'resolved').length;
  const fallbackEscalated = rows.filter((r) => isEscalatedTicket(r)).length;

  const escCount = nonNegInt(escRate.escalated, nonNegInt(obj.escalatedCount, fallbackEscalated));
  const totalCount = nonNegInt(escRate.total, rows.length);
  const rawRatio =
    typeof escRate.ratio === 'number' && Number.isFinite(escRate.ratio) && escRate.ratio >= 0
      ? escRate.ratio
      : totalCount > 0
        ? escCount / totalCount
        : null;

  return {
    openCount: nonNegInt(obj.openCount, fallbackOpen),
    awaitingAdminApproval: nonNegInt(obj.awaitingAdminApproval, fallbackNeedsAdmin),
    inProgressCount: nonNegInt(obj.inProgressCount, fallbackInProgress),
    resolvedCount: nonNegInt(obj.resolvedCount, fallbackResolved),
    escalatedCount: nonNegInt(obj.escalatedCount, fallbackEscalated),
    timeToFirstResponseMs: normalizeDurationMetric(obj.timeToFirstResponseMs),
    timeToResolutionMs: normalizeDurationMetric(obj.timeToResolutionMs),
    resolutionVolume: {
      autoResolved: nonNegInt(
        resVol.autoResolved,
        rows.filter((r) => !r.isOpen && r.resolutionSource === 'auto').length,
      ),
      adminApproved: nonNegInt(
        resVol.adminApproved,
        rows.filter((r) => !r.isOpen && r.resolutionSource === 'admin').length,
      ),
      other: nonNegInt(
        resVol.other,
        rows.filter(
          (r) => !r.isOpen && r.resolutionSource !== 'auto' && r.resolutionSource !== 'admin',
        ).length,
      ),
    },
    escalationRate: {
      escalated: escCount,
      total: totalCount,
      ratio: rawRatio,
    },
  };
}
