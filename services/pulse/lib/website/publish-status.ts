/**
 * Approval gate and post-approval status for the Website review page
 * (docs/plan/pulse-website-review-plan.md 2.4; PRD F6-F8). Pure functions:
 * the page renders what these return, the Control API stays authoritative
 * for every decision (it re-checks all of this before it releases).
 */
import type { ControlApiRequest, SiteReviewStatus } from '../control-api-types';
import { sameSha, shortSha } from './format';

export interface ApproveGate {
  /** Render the Approve / Request changes controls at all (listed publishers only). */
  visible: boolean;
  enabled: boolean;
  /** Why approve is disabled (shown next to the button). */
  reason: string | null;
  /** Non-blocking notice (newer commit on main). */
  warning: string | null;
}

export function isListedPublisher(
  status: SiteReviewStatus,
  email: string | null | undefined,
): boolean {
  const e = (email ?? '').trim().toLowerCase();
  return Boolean(e) && status.publishers.includes(e);
}

/**
 * Who may approve or request a production publish (and a rollback, which is another publish).
 * Keycloak roles win. `spoke-user` may request and never approve, even if the email is still on the
 * transitional publisher list. With no spoke role, that list still approves (rollout fallback).
 * The Control API checks the step-up token; this only decides which controls Pulse shows.
 */
export function siteReleaseDecision(
  roles: readonly string[] | undefined,
  email: string | null | undefined,
  publishers: readonly string[],
): 'approve' | 'request' | 'none' {
  const list = roles ?? [];
  if (list.includes('hub-admin') || list.includes('spoke-admin')) return 'approve';
  if (list.includes('spoke-user')) return 'request';
  const e = (email ?? '').trim().toLowerCase();
  if (e && publishers.includes(e)) return 'approve';
  return 'none';
}

export function requestSha(r: ControlApiRequest | null | undefined): string | null {
  const sha = r?.payload?.sha;
  return typeof sha === 'string' && sha ? sha : null;
}

function offMainReason(status: SiteReviewStatus): string | null {
  if (status.candidate.onMain !== false) return null;
  const ref = status.candidate.ref
    ? ` (${status.candidate.ref.replace(/^refs\/heads\//, '')})`
    : '';
  const ahead = status.candidate.aheadBy;
  const behind = status.candidate.behindBy;
  let compare = '';
  if (ahead !== null || behind !== null) {
    const a = ahead ?? 0;
    const b = behind ?? 0;
    const parts: string[] = [];
    if (a > 0) parts.push(`ahead by ${a}`);
    if (b > 0) parts.push(`behind by ${b}`);
    compare = parts.length
      ? ` The compare with main: ${parts.join(' and ')} commit${a + b === 1 ? '' : 's'}${a > 0 && b > 0 ? ' (diverged)' : ''}.`
      : '';
  }
  return `The dev site shows ${shortSha(status.candidate.sha)}${ref}, a preview that is not on main yet.${compare} Merge its pull request first; the new dev build can then be published.`;
}

/**
 * Builder check findings on the dev build a publisher is about to promote (WR02 manifest `checks`), as
 * short warnings: noindex routes, broken internal links, missing assets, canonical mismatches.
 */
export function devCheckWarnings(status: SiteReviewStatus): string[] {
  const checks = status.dev.manifest?.checks ?? null;
  if (!checks) return [];
  const sample = (xs: string[]) => {
    const head = xs.slice(0, 5).join(', ');
    return xs.length > 5 ? `${head} and ${xs.length - 5} more` : head;
  };
  const out: string[] = [];
  const noindex = checks.robots.noindexRoutes;
  if (noindex.length)
    out.push(
      `${noindex.length} route${noindex.length === 1 ? '' : 's'} marked noindex: ${sample(noindex)}`,
    );
  const broken = checks.internalLinks.broken;
  if (broken.length)
    out.push(
      `${broken.length} broken internal link${broken.length === 1 ? '' : 's'}: ${sample(broken.map((l) => `${l.route ?? '?'} → ${l.href ?? '?'}`))}`,
    );
  const missing = checks.assets.missing;
  if (missing.length)
    out.push(
      `${missing.length} missing asset${missing.length === 1 ? '' : 's'}: ${sample(missing.map((l) => `${l.route ?? '?'} → ${l.href ?? '?'}`))}`,
    );
  const canonical = checks.canonical.mismatches;
  if (canonical.length)
    out.push(
      `${canonical.length} canonical link${canonical.length === 1 ? '' : 's'} pointing elsewhere: ${sample(canonical.map((l) => `${l.route ?? '?'} → ${l.href ?? '?'}`))}`,
    );
  return out;
}

/**
 * Pure: may a publisher file a new request for the current dev build? Yes when nothing is pending, or when the
 * pending request is still open / needs-human but names another commit (superseded: an old preview or build).
 */
export function canRequestPublish(status: SiteReviewStatus): boolean {
  const pending = status.pending;
  if (!pending) return true;
  if (pending.status !== 'open' && pending.status !== 'needs-human') return false;
  const devSha = status.dev.manifest?.source?.sha ?? null;
  const reqSha = requestSha(pending);
  return Boolean(devSha && reqSha && !sameSha(devSha, reqSha));
}

/**
 * Pure: may this viewer withdraw the waiting request (rollout RO01)? A listed publisher may close a request that is
 * still open / needs-human when the dev site has moved on to another commit (the approve path can never pass its
 * build match) or when the request already carries a change note (needs-human). It never applies to an approved
 * request: that one is being released.
 */
/**
 * Pure: may this viewer cancel the waiting publish request? Spoke admin and hub admin, while it is still
 * pending (open, needs-human, or approved and not yet applied). Cancelling never publishes.
 */
export function canCancel(status: SiteReviewStatus, viewerCanCancel: boolean): boolean {
  if (!viewerCanCancel) return false;
  const pending = status.pending;
  if (!pending) return false;
  return (
    pending.status === 'open' || pending.status === 'needs-human' || pending.status === 'approved'
  );
}

export function canWithdraw(
  status: SiteReviewStatus,
  viewerEmail: string | null | undefined,
  roles?: readonly string[],
): boolean {
  if (siteReleaseDecision(roles, viewerEmail, status.publishers) !== 'approve') return false;
  const pending = status.pending;
  if (!pending) return false;
  if (pending.status !== 'open' && pending.status !== 'needs-human') return false;
  if (pending.status === 'needs-human') return true;
  const devSha = status.dev.manifest?.source?.sha ?? null;
  const reqSha = requestSha(pending);
  return Boolean(devSha && reqSha && !sameSha(devSha, reqSha));
}

/** Pure: why "Request publish of this dev build" is unavailable, or null when it may be filed. */
export function requestPublishBlock(status: SiteReviewStatus): string | null {
  if (!status.dev.manifest?.source?.sha) return 'The dev build does not report its source commit.';
  return offMainReason(status);
}

/**
 * Pure: may this viewer approve the pending request now?
 * `controlApiReason` is the Control API's refusal from the last prepare call;
 * `readinessBlock` is a hard readiness failure (WR11).
 */
export function approveGate(
  status: SiteReviewStatus,
  viewerEmail: string | null | undefined,
  extra: {
    controlApiReason?: string | null;
    readinessBlock?: string | null;
    roles?: readonly string[];
  } = {},
): ApproveGate {
  const hidden: ApproveGate = {
    visible: false,
    enabled: false,
    reason:
      'Only a spoke-admin of this spoke, or a hub-admin, can approve a production publish or rollback.',
    warning: null,
  };
  if (siteReleaseDecision(extra.roles, viewerEmail, status.publishers) !== 'approve') return hidden;
  const block = (reason: string): ApproveGate => ({
    visible: true,
    enabled: false,
    reason,
    warning: null,
  });
  const pending = status.pending;
  if (!pending)
    return block(
      'No publish request is waiting. Request a publish of the current dev build first.',
    );
  if (pending.status !== 'open' && pending.status !== 'needs-human')
    return block(`The request is ${pending.status}.`);
  if (status.frozen) return block('Publishing is frozen for this workspace.');
  if (status.dailyRemaining !== null && status.dailyRemaining <= 0)
    return block('The daily publish limit is reached; try again tomorrow.');
  const devSha = status.dev.manifest?.source?.sha ?? null;
  const reqSha = requestSha(pending);
  if (!devSha)
    return block(
      'The dev build does not report its source commit, so this approval cannot be bound to it.',
    );
  const offMain = offMainReason(status);
  if (offMain) return block(offMain);
  if (!reqSha) return block('The request does not name a commit.');
  if (!sameSha(devSha, reqSha))
    return block(
      `The dev site now serves ${shortSha(devSha)}; this request is for ${shortSha(reqSha)}. Review the new build and request a publish for it.`,
    );
  if (extra.readinessBlock) return block(extra.readinessBlock);
  if (extra.controlApiReason) return block(extra.controlApiReason);
  return {
    visible: true,
    enabled: true,
    reason: null,
    warning: status.stale
      ? 'A newer commit is on main than the dev build; approving publishes the build you reviewed, not the newer commit.'
      : null,
  };
}

/** Role label of a Pulse withdraw's approval record: who closed the request (publish-status naming). */
function withdrawRole(r: ControlApiRequest): string {
  const a = (r.approval ?? {}) as { kind?: unknown; role?: unknown };
  if (a.role === 'hub-admin' || a.kind === 'hub-admin') return 'hub-admin';
  if (a.role === 'spoke-admin') return 'spoke-admin';
  return 'publisher';
}

export type PublishBadge =
  | 'waiting'
  | 'changes-requested'
  | 'approved'
  | 'building'
  | 'live'
  | 'failed';

export interface PublishState {
  badge: PublishBadge;
  detail: string;
  links: { tag: string | null; site: string | null };
}

const STUCK_MS = 30 * 60 * 1000;

function startedAt(r: ControlApiRequest): number | null {
  const a = r.approval as { at?: unknown } | null | undefined;
  for (const v of [r.appliedAt, typeof a?.at === 'string' ? a.at : null, r.updatedAt]) {
    if (typeof v === 'string') {
      const t = Date.parse(v);
      if (!Number.isNaN(t)) return t;
    }
  }
  return null;
}

/**
 * Pure: request + read model -> badge. "live" needs the production manifest at
 * the request SHA (source.sha or release.sha) and a passing verify result;
 * an API success alone is never "live" (PRD F8).
 */
export function publishState(
  r: ControlApiRequest,
  status: SiteReviewStatus,
  now = Date.now(),
): PublishState {
  const sha = requestSha(r);
  const app = (r.application ?? {}) as { tag?: unknown; repo?: unknown };
  const tag = typeof app.tag === 'string' ? app.tag : null;
  const repo =
    typeof app.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(app.repo) ? app.repo : null;
  const links = {
    tag: tag && repo ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}` : null,
    site: null as string | null,
  };

  if (r.status === 'cancelled')
    return {
      badge: 'changes-requested',
      detail: r.decisionNote ?? 'The publish request was cancelled. Nothing was published.',
      links,
    };
  if (r.status === 'closed')
    return {
      badge: 'changes-requested',
      detail: r.decisionNote || 'Closed by Hub Admin, not refused. Nothing was published.',
      links,
    };
  if (r.status === 'rejected') {
    // A Pulse withdraw lands on rejected (terminal) with approval.decision "withdrawn": the publisher closed it,
    // the hub did not refuse it.
    const a = (r.approval ?? {}) as { decision?: unknown; note?: unknown };
    if (a.decision === 'withdrawn') {
      const note = typeof a.note === 'string' && a.note ? `: ${a.note}` : '';
      return {
        badge: 'changes-requested',
        detail: `Withdrawn by the ${withdrawRole(r)} in Pulse${note}. Nothing was published.`,
        links,
      };
    }
    return {
      badge: 'changes-requested',
      detail: r.decisionNote ?? 'Changes were requested.',
      links,
    };
  }
  if (r.status === 'needs-human' && /application failed/i.test(r.decisionNote ?? ''))
    return {
      badge: 'failed',
      detail: r.decisionNote ?? 'The release could not be applied.',
      links,
    };
  if (r.status === 'open' || r.status === 'needs-human')
    return {
      badge: 'waiting',
      detail: r.decisionNote ?? "Waiting for a publisher's approval.",
      links,
    };

  const m = status.prod.manifest;
  const prodAtSha = sameSha(m?.source?.sha, sha) || sameSha(m?.release?.sha, sha);
  const v = status.prod.verify;
  const verify = v?.result ?? 'unknown';
  // PRD F8: live only when the PUBLIC endpoint serves the request SHA (prod.verify.servedSha) and verify passed.
  const servedHere = sameSha(v?.servedSha, sha);
  if (verify === 'pass' && servedHere)
    return {
      badge: 'live',
      detail: `Production serves ${shortSha(sha)} and verification passed.`,
      links: { ...links, site: status.prod.url },
    };
  if (verify === 'fail' && servedHere)
    return {
      badge: 'failed',
      detail: `Production serves ${shortSha(sha)} but verification failed${v?.detail ? `: ${v.detail}` : '.'}`,
      links,
    };
  if (m?.build === 'failed')
    return { badge: 'failed', detail: 'The production build failed.', links };
  const t0 = startedAt(r);
  if (t0 !== null && now - t0 > STUCK_MS)
    return { badge: 'failed', detail: 'No progress for 30 minutes after approval.', links };
  const snapshotAtSha = sameSha(status.prod.release?.sha, sha) || sameSha(status.live.sha, sha);
  if (prodAtSha)
    return {
      badge: 'building',
      detail: 'Production is built at this commit; waiting for verification.',
      links,
    };
  if (snapshotAtSha)
    return {
      badge: 'building',
      detail: 'The release snapshot is published; production is building.',
      links,
    };
  return {
    badge: 'approved',
    detail: tag
      ? `Approved; release tag ${tag} created. Content CI publishes the snapshot next.`
      : 'Approved; the release tag is being created.',
    links,
  };
}

/** Poll every 10 s for the first five minutes after approval, then every minute. */
export function pollDelayMs(elapsedMs: number): number {
  return elapsedMs < 5 * 60 * 1000 ? 10_000 : 60_000;
}

export function isTerminal(badge: PublishBadge): boolean {
  return badge === 'live' || badge === 'failed' || badge === 'changes-requested';
}
