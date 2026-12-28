/**
 * The approve link (docs/plan/pulse-sso-approve-link-plan.md 4.1).
 * Pure: the page renders this, and the POST does only what `planApproveLinkPost` allows.
 * Opening the link never files and never approves.
 */
import type { SiteReviewHistory, SiteReviewStatus } from '../control-api-types';
import { sameSha, shortSha } from './format';
import { requestSha, siteReleaseDecision } from './publish-status';

export const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export type LinkIntent = 'publish' | 'rollback';
export type LinkDecision = 'approve' | 'request' | 'none';

export interface ReleaseRow {
  sha: string;
  at: string | null;
  tag?: string | null;
  approver?: string | null;
  prs?: Array<{ number: number | null; title: string | null }>;
  routes?: string[];
}

export interface WaitingPublish {
  id: string;
  sha: string | null;
  status: string | null;
}

export interface ApproveLinkView {
  intent: LinkIntent | null;
  decision: LinkDecision;
  /** Commit a click may file or approve. Null when the click must not file. */
  sha: string | null;
  /** Commit shown on the page, including a query value that is not a sha. */
  shownSha: string | null;
  productionSha: string | null;
  devSha: string | null;
  buttonLabel: string | null;
  enabled: boolean;
  reason: string | null;
  /** Approver signed in, but the session has no usable access token. Ordinary sign-in, never step-up. */
  signIn: boolean;
  refused: boolean;
  waitingSame: WaitingPublish | null;
  waitingOther: WaitingPublish | null;
  callbackPath: string;
}

export interface ApproveLinkPostPlan {
  ok: boolean;
  status: number;
  error: string | null;
  approve: boolean;
  sha: string | null;
  rollback: boolean;
  requestId: string | null;
}

export function parseLinkIntent(raw: string | null | undefined): LinkIntent | null {
  return raw === 'publish' || raw === 'rollback' ? raw : null;
}

/** Callback back to this page, including the intent and optional sha. No token. */
export function linkCallback(intent: string, sha: string): string {
  const q = new URLSearchParams();
  if (intent) q.set('intent', intent);
  if (sha) q.set('sha', sha);
  const qs = q.toString();
  return qs ? `/website/publish/link?${qs}` : '/website/publish/link';
}

/** Newest applied release that is not the commit production serves now. */
export function previousReleaseSha(
  rows: ReleaseRow[],
  productionSha: string | null,
): string | null {
  const ranked = rows
    .filter((row) => COMMIT_SHA_RE.test(row.sha))
    .map((row, index) => ({ ...row, index, atMs: Date.parse(row.at || '') }));
  ranked.sort((a, b) => {
    const at = Number.isFinite(a.atMs) ? a.atMs : Number.NEGATIVE_INFINITY;
    const bt = Number.isFinite(b.atMs) ? b.atMs : Number.NEGATIVE_INFINITY;
    if (bt !== at) return bt - at;
    return a.index - b.index;
  });
  return ranked.find((row) => !sameSha(row.sha, productionSha))?.sha ?? null;
}

export function releasesFromHistory(history: SiteReviewHistory | null | undefined): ReleaseRow[] {
  const rows = (history?.entries ?? [])
    .filter(
      (entry) => entry.event === 'site.published' && entry.sha && COMMIT_SHA_RE.test(entry.sha),
    )
    .map((entry) => ({
      sha: entry.sha as string,
      at: entry.at,
      tag: entry.tag ?? null,
      approver: entry.approver?.identity ?? null,
      prs: (entry.prs ?? []).map((p) => ({ number: p.number, title: p.title })),
      routes: (entry.changedRoutes ?? [])
        .map((r) => r.route ?? r.path)
        .filter((v): v is string => Boolean(v)),
    }));
  rows.sort((a, b) => {
    const at = Date.parse(a.at || '');
    const bt = Date.parse(b.at || '');
    const av = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
    const bv = Number.isFinite(bt) ? bt : Number.NEGATIVE_INFINITY;
    return bv - av;
  });
  return rows;
}

/** Distinct non-current releases (newest first) for the rollback picker (up to `limit`). */
export function recentRollbackTargets(
  rows: ReleaseRow[],
  productionSha: string | null,
  limit = 5,
): ReleaseRow[] {
  const out: ReleaseRow[] = [];
  for (const row of rows) {
    if (!COMMIT_SHA_RE.test(row.sha)) continue;
    if (sameSha(row.sha, productionSha)) continue;
    if (out.some((x) => sameSha(x.sha, row.sha))) continue;
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

function productionShaOf(status: SiteReviewStatus): string | null {
  return status.live.sha || status.prod.release?.sha || status.prod.manifest?.source?.sha || null;
}

function devShaOf(status: SiteReviewStatus): string | null {
  return status.dev.manifest?.source?.sha || status.candidate.sha || null;
}

function waitingPublishes(status: SiteReviewStatus): WaitingPublish[] {
  const rows: WaitingPublish[] = [];
  const push = (id: string | null | undefined, sha: string | null, rowStatus: string | null) => {
    if (!id || rows.some((row) => row.id === id)) return;
    if (rowStatus !== 'open' && rowStatus !== 'needs-human' && rowStatus !== 'approved') return;
    rows.push({ id, sha, status: rowStatus });
  };
  for (const row of [...(status.waiting ?? []), ...(status.staleWaiting ?? [])])
    push(row.id, row.sha, row.status);
  if (status.pending) push(status.pending.id, requestSha(status.pending), status.pending.status);
  return rows;
}

function buttonLabel(intent: LinkIntent, decision: LinkDecision): string | null {
  if (decision === 'approve')
    return intent === 'rollback' ? 'Approve this rollback' : 'Approve this publish';
  if (decision === 'request')
    return intent === 'rollback' ? 'Request this rollback' : 'Request this publish';
  return null;
}

/**
 * What the page shows. `shaQuery` is the optional `sha` on the link. A publish always uses the dev commit.
 * A rollback uses that query when it is 7 to 40 hex characters, otherwise the previous applied release.
 */
export function describeApproveLink(input: {
  intent: string | null;
  shaQuery: string | null;
  status: SiteReviewStatus;
  releases: ReleaseRow[];
  roles: readonly string[] | undefined;
  email: string | null | undefined;
  hasAccessToken: boolean;
}): ApproveLinkView {
  const intent = parseLinkIntent(input.intent);
  const decision = siteReleaseDecision(input.roles, input.email, input.status.publishers);
  const productionSha = productionShaOf(input.status);
  const devSha = devShaOf(input.status);
  const callbackPath = linkCallback(input.intent || '', input.shaQuery || '');
  const waiting = waitingPublishes(input.status);
  const base = {
    intent,
    decision,
    productionSha,
    devSha,
    callbackPath,
    sha: null as string | null,
    shownSha: null as string | null,
    buttonLabel: null as string | null,
    enabled: false,
    reason: null as string | null,
    signIn: false,
    refused: false,
    waitingSame: null as WaitingPublish | null,
    waitingOther: null as WaitingPublish | null,
  };
  if (!intent) {
    return { ...base, reason: 'This link does not name a publish or a rollback.' };
  }

  const query = (input.shaQuery || '').trim();
  let target: string | null = null;
  let shown = devSha;
  let blocked: string | null = null;
  if (intent === 'publish') {
    target = devSha && COMMIT_SHA_RE.test(devSha) ? devSha : null;
    shown = devSha;
    if (!target) blocked = 'The dev build does not report its source commit.';
    else if (input.status.candidate.onMain === false) blocked = 'The preview is not on main yet.';
  } else if (query) {
    shown = query;
    if (!COMMIT_SHA_RE.test(query)) blocked = 'The commit in this link is not a commit sha.';
    else target = query;
  } else {
    target = previousReleaseSha(input.releases, productionSha);
    shown = target;
    if (!target) blocked = 'There is no earlier release to roll back to.';
  }
  if (target && sameSha(target, productionSha)) {
    blocked = 'Production already serves this commit.';
    target = null;
  }
  const focus = target ?? (shown && COMMIT_SHA_RE.test(shown) ? shown : null);
  const waitingSame = focus ? (waiting.find((row) => sameSha(row.sha, focus)) ?? null) : null;
  const waitingOther = focus
    ? (waiting.find((row) => row.id !== waitingSame?.id && !sameSha(row.sha, focus)) ?? null)
    : null;
  const label = buttonLabel(intent, decision);
  const next = {
    ...base,
    sha: blocked ? null : target,
    shownSha: shown,
    buttonLabel: label,
    waitingSame,
    waitingOther,
  };

  if (decision === 'none') {
    return {
      ...next,
      buttonLabel: null,
      refused: true,
      reason: 'This account cannot request or approve a production publish.',
    };
  }
  if (waitingSame?.status === 'approved') {
    return {
      ...next,
      sha: null,
      enabled: false,
      buttonLabel: label,
      reason: `Publish ${shortSha(waitingSame.sha)} is already approved and is being released.`,
    };
  }
  if (blocked || !target) {
    return { ...next, enabled: false, reason: blocked };
  }
  if (decision === 'request' && waitingSame) {
    return {
      ...next,
      sha: null,
      enabled: false,
      reason:
        'This request is already waiting. A spoke-admin approves it by opening this same link.',
    };
  }
  if (decision === 'approve' && !input.hasAccessToken) {
    return {
      ...next,
      buttonLabel: null,
      signIn: true,
      reason:
        'Sign in again to approve. You come back to this page. No extra Keycloak verification is asked for.',
    };
  }
  return { ...next, enabled: true, sha: target };
}

/** What one POST may do. A disabled or refused view files nothing and approves nothing. */
export function planApproveLinkPost(view: ApproveLinkView): ApproveLinkPostPlan {
  const empty = {
    approve: false,
    sha: null as string | null,
    rollback: false,
    requestId: null as string | null,
  };
  if (!view.intent) return { ok: false, status: 400, error: view.reason, ...empty };
  if (view.refused) return { ok: false, status: 403, error: view.reason, ...empty };
  if (view.signIn) return { ok: false, status: 409, error: view.reason, ...empty };
  if (!view.enabled || !view.sha)
    return {
      ok: false,
      status: 409,
      error: view.reason || 'This publish cannot be filed.',
      ...empty,
      requestId: view.waitingSame?.id ?? null,
    };
  if (view.decision === 'request' && view.waitingSame) {
    return { ok: false, status: 409, error: view.reason, ...empty, requestId: view.waitingSame.id };
  }
  return {
    ok: true,
    status: view.decision === 'approve' ? 200 : 201,
    error: null,
    approve: view.decision === 'approve',
    sha: view.sha,
    rollback: view.intent === 'rollback',
    requestId: view.waitingSame && view.decision === 'approve' ? view.waitingSame.id : null,
  };
}
