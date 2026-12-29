// Stale-draft PR sweeper (PRC2): a deterministic daily sweep. Repositories MUST come from an
// explicit STALE_DRAFT_REPOS list (no fallback to digest/runner/fleet repos; empty disables the
// sweep) and are intersected with the hub's approved cleanup policy (`policy.pr_cleanup.repos` and
// repo allowlist when configured). The sweep is an explicit opt-in (STALE_DRAFT_ENABLED) because
// it closes pull requests. STALE_DRAFT_DRY_RUN lists candidates without writing anything. No model
// is ever called; the clock is the pull request's own activity across all pages of PR commits,
// issue comments, review comments, and reviews. Mandatory human holds (human-review, needs-human,
// human-gated, needs-casey, hold, on-hold, keep-open, do-not-close) are always preserved even when
// STALE_DRAFT_EXEMPT_LABELS or policy exemptions are customized. Unknown ownership, PR head, draft
// state, labels, activity, pagination truncation, or insufficient permissions fail closed with zero
// writes. Immediately before any write, the sweeper re-reads the PR's immutable head SHA, holds,
// and activity to abort on concurrent updates. When the PR carries a linked Planka card, warn/close
// posts a `## REPORT` comment via the governed gateway. Every run audits `draft.swept` and appears
// as one warned/closed summary line in the daily digest (digest.js).
import { randomUUID } from 'node:crypto';
import { log } from './log.js';

export const STALE_LABEL = 'stale';
// Mandatory human holds and explicit keep-open markers that cannot be dropped by env or policy
// overrides. Custom STALE_DRAFT_EXEMPT_LABELS and policy.pr_cleanup labels are always unioned on
// top of this set.
export const MANDATORY_HOLD_LABELS = Object.freeze([
  'admin-review',
  'needs-admin',
  'human-review',
  'needs-human',
  'human-gated',
  'needs-casey',
  'hold',
  'on-hold',
  'keep-open',
  'do-not-close',
]);
export const EXEMPT_LABELS = Object.freeze([...MANDATORY_HOLD_LABELS]);
export const DEFAULT_STALE_DRAFTS = Object.freeze({ warnDays: 7, closeDays: 14 });
export const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const HEAD_SHA_RE = /^[0-9a-f]{40}$/i;
const DAY = 86_400_000;
const DEFAULT_MAX_PAGES = 50;
const PR_COMMITS_MAX_PAGES = 3;
const PR_COMMITS_CAP = 250;
// A card URL anywhere in the PR body (the brief's card line, plan C60) ...
const CARD_URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]{0,120}(?::\d{2,5})?\/cards\/(\d{1,32})/i;
// ... or the `card-<id>` ticket form anywhere in the PR body ...
const CARD_TICKET_RE = /\bcard-(\d{1,32})\b/i;
// ... or the runner's card branch (`cardBranch`, plan C60).
const CARD_BRANCH_RE = /^card\/(\d{1,32})(?:[-_/]|$)/;
// The sweeper's own comment shape: starts with `## STALE DRAFT`, so it never resets the clock it is
// measuring (and a human quoting `## STALE DRAFT` later in a reply still counts as human activity).
const OWN_COMMENT_RE = /^\s*##\s+STALE DRAFT\b/;

/** Merge label lists while always preserving every mandatory human hold, deduplicated case-insensitively. */
export function mergeExemptLabels(...lists) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const label = String(raw ?? '').trim();
    if (!label) return;
    const key = label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(label);
  };
  for (const h of MANDATORY_HOLD_LABELS) add(h);
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) add(item);
  }
  return out;
}

/** Validate an exact `owner/repo` slug (rejecting `.` and `..` path segments); returns trimmed slug or null. */
export function parseRepoSlug(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!REPO_SLUG_RE.test(s)) return null;
  const slash = s.indexOf('/');
  const owner = s.slice(0, slash);
  const name = s.slice(slash + 1);
  if (owner === '.' || name === '.' || owner.includes('..') || name.includes('..')) {
    return null;
  }
  return s;
}

/** Validate and deduplicate exact `owner/repo` entries; returns `{ valid, invalid }`. */
export function normalizeRepoList(entries) {
  const valid = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const slug = parseRepoSlug(raw);
    if (!slug) {
      const text = String(raw ?? '').trim();
      if (text) invalid.push(text);
      continue;
    }
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(slug);
  }
  return { valid, invalid };
}

function repoMatchesRuleList(repo, rules) {
  const slash = repo.indexOf('/');
  if (slash <= 0) return false;
  const owner = repo.slice(0, slash).toLowerCase();
  const name = repo.slice(slash + 1);
  for (const rule of rules) {
    if (typeof rule === 'string') {
      if (rule.trim().toLowerCase() === repo.toLowerCase()) return true;
      continue;
    }
    if (
      rule &&
      typeof rule.owner === 'string' &&
      rule.re instanceof RegExp &&
      rule.owner.toLowerCase() === owner &&
      (rule.re.test(name) || new RegExp(rule.re.source, 'i').test(name))
    ) {
      return true;
    }
  }
  return false;
}

const hasLabel = (pr, label) =>
  (Array.isArray(pr?.labels) ? pr.labels : []).some(
    (l) => String(l).trim().toLowerCase() === String(label).toLowerCase(),
  );

/** Case-insensitive: a mandatory human hold, keep-open, or configured exempt label means this draft stays. */
export function isExempt(pr, exemptLabels = EXEMPT_LABELS) {
  const effective = mergeExemptLabels(exemptLabels);
  return effective.some((l) => hasLabel(pr, l));
}

function isOwnStaleComment(c) {
  return OWN_COMMENT_RE.test(String(c?.body || ''));
}

function parseTs(raw) {
  if (raw == null || raw === '') return null;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

function maxValidTs(...values) {
  let best = null;
  for (const v of values) {
    const ms = parseTs(v);
    if (ms != null && (best == null || ms > best)) best = ms;
  }
  return best;
}

/**
 * Validate that a PR object has known open-draft status, labels, ownership, immutable head SHA,
 * head ref, head repo, and matching base repo. Any missing/unknown field fails closed.
 */
export function validateDraftIdentity(pr, expectedRepo = null) {
  if (!pr || typeof pr !== 'object') return { ok: false, reason: 'not an open draft' };
  if (pr.state !== 'open' || pr.merged === true) return { ok: false, reason: 'not an open draft' };
  if (pr.draftKnown === false || typeof pr.draft !== 'boolean') {
    return { ok: false, reason: 'unknown draft state' };
  }
  if (pr.draft !== true) return { ok: false, reason: 'not an open draft' };
  if (pr.labelsKnown === false || !Array.isArray(pr.labels)) {
    return { ok: false, reason: 'unknown labels' };
  }
  if (typeof pr.author !== 'string' || !pr.author.trim()) {
    return { ok: false, reason: 'unknown ownership' };
  }
  if (typeof pr.headSha !== 'string' || !HEAD_SHA_RE.test(pr.headSha)) {
    return { ok: false, reason: 'unknown head sha' };
  }
  if (typeof pr.headRef !== 'string' || !pr.headRef.trim()) {
    return { ok: false, reason: 'unknown head ref' };
  }
  if (typeof pr.headRepo !== 'string' || !parseRepoSlug(pr.headRepo)) {
    return { ok: false, reason: 'unknown head repo' };
  }
  const baseRepo = typeof pr.baseRepo === 'string' ? parseRepoSlug(pr.baseRepo) : null;
  if (!baseRepo) {
    return { ok: false, reason: 'unknown base repo' };
  }
  if (expectedRepo && baseRepo.toLowerCase() !== String(expectedRepo).trim().toLowerCase()) {
    return { ok: false, reason: 'base repo mismatch' };
  }
  return { ok: true };
}

/**
 * The draft's last activity in ms: the newest of PR creation, PR commits, non-sweeper issue
 * comments, PR review comments, and submitted PR reviews. Returns null (fail closed) whenever PR
 * creation or any non-sweeper activity item has a missing/unparseable timestamp.
 */
export function draftLastActivityAt(
  pr,
  comments = [],
  commits = [],
  { reviewComments = [], reviews = [] } = {},
) {
  let t = parseTs(pr?.createdAt);
  if (t == null) return null;
  for (const c of commits || []) {
    const d = maxValidTs(c?.committedAt, c?.authoredAt, c?.date);
    if (d == null) return null;
    if (d > t) t = d;
  }
  for (const c of comments || []) {
    if (isOwnStaleComment(c)) continue;
    const d = maxValidTs(c?.createdAt, c?.updatedAt);
    if (d == null) return null;
    if (d > t) t = d;
  }
  for (const c of reviewComments || []) {
    if (isOwnStaleComment(c)) continue;
    const d = maxValidTs(c?.createdAt, c?.updatedAt);
    if (d == null) return null;
    if (d > t) t = d;
  }
  for (const r of reviews || []) {
    if (String(r?.state || '').toUpperCase() === 'PENDING') continue;
    const d = parseTs(r?.submittedAt);
    if (d == null) return null;
    if (d > t) t = d;
  }
  return t > 0 ? t : null;
}

/**
 * One draft against the rule table. Returns `{ action: 'warn' | 'close' | 'unstale' | null, days, at }`
 * or `{ action: null, reason }` when ineligible or failing closed on unknown state/activity.
 */
export function evaluateDraft(
  pr,
  {
    comments = [],
    reviewComments = [],
    reviews = [],
    commits = [],
    now = Date.now(),
    warnDays = DEFAULT_STALE_DRAFTS.warnDays,
    closeDays = DEFAULT_STALE_DRAFTS.closeDays,
    exemptLabels = EXEMPT_LABELS,
    staleLabel = STALE_LABEL,
    repo = null,
  } = {},
) {
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(warnDays) ||
    !Number.isFinite(closeDays) ||
    warnDays < 1 ||
    closeDays <= warnDays
  ) {
    return { action: null, reason: 'invalid thresholds' };
  }
  const identity = validateDraftIdentity(pr, repo || pr?.repo || null);
  if (!identity.ok) return { action: null, reason: identity.reason };
  if (isExempt(pr, exemptLabels)) return { action: null, reason: 'exempt label' };
  const at = draftLastActivityAt(pr, comments, commits, { reviewComments, reviews });
  if (at == null) return { action: null, reason: 'no activity timestamp' };
  const days = (now - at) / DAY;
  const out = { days, at: new Date(at).toISOString() };
  const warned = hasLabel(pr, staleLabel);
  // Activity resumed under the warn threshold while the stale label lingers: clear it, so the next
  // staleness cycle warns afresh instead of skipping straight to close.
  if (days < warnDays) return { action: warned ? 'unstale' : null, ...out };
  // Idle at least closeDays: close on this run. The warn covers only the window before that
  // threshold, so a backlog already past it is closed, not warned.
  if (days >= closeDays) return { action: 'close', ...out };
  return { action: warned ? null : 'warn', ...out };
}

/**
 * { card, cardId } from the PR body's card URL, the body's `card-<id>` ticket form, or its
 * `card/<id>-<slug>` branch; null when none match.
 */
export function linkedCard(pr) {
  const body = String(pr?.body || '');
  const m = CARD_URL_RE.exec(body);
  if (m) return { card: m[0], cardId: m[1] };
  const t = CARD_TICKET_RE.exec(body);
  if (t) return { card: null, cardId: t[1] };
  const b = CARD_BRANCH_RE.exec(String(pr?.headRef || ''));
  if (b) return { card: null, cardId: b[1] };
  return null;
}

export function renderStaleWarnComment(
  pr,
  ev,
  {
    runId = '',
    warnDays = DEFAULT_STALE_DRAFTS.warnDays,
    closeDays = DEFAULT_STALE_DRAFTS.closeDays,
  } = {},
) {
  return [
    '## STALE DRAFT',
    `no commits and no comments for ${Math.floor(ev.days)} day(s) (warn at ${warnDays}); a push or a comment resets the clock`,
    `at ${closeDays} day(s) of inactivity this pull request is closed and its branch \`${pr.headRef || 'head'}\` is kept; reopen it to resume. A keep-open, hold, admin-review, human-review, needs-admin, needs-human, or human-gated label leaves it open`,
    `stale-draft sweeper run ${runId}; no model was called`,
  ].join('\n');
}

export function renderStaleCloseComment(
  pr,
  ev,
  { runId = '', closeDays = DEFAULT_STALE_DRAFTS.closeDays } = {},
) {
  return [
    '## STALE DRAFT',
    `closed: no commits and no comments for ${Math.floor(ev.days)} day(s) (close at ${closeDays})`,
    `branch \`${pr.headRef || 'head'}\` is kept. Reopen this pull request to resume the work`,
    `stale-draft sweeper run ${runId}; no model was called`,
  ].join('\n');
}

/** The `## REPORT` body for the linked card (the runner report shape, plan C63). */
export function renderStaleCardReport(
  pr,
  action,
  ev,
  { runId = '', now = Date.now, closeDays = DEFAULT_STALE_DRAFTS.closeDays } = {},
) {
  const lines = [
    '## REPORT stale-draft-sweeper',
    `draft PR: ${pr.repo}#${pr.number} (${String(pr.title || '')
      .replace(/\s+/g, ' ')
      .slice(0, 120)})${pr.url ? ` — ${pr.url}` : ''}`,
    `state: **${action === 'close' ? 'closed as stale' : 'warned (stale)'}** · inactivity: ${Math.floor(ev.days)} day(s) since ${ev.at}`,
  ];
  if (action === 'close') lines.push(`branch: \`${pr.headRef || 'head'}\` kept`);
  lines.push(`at: ${new Date(now()).toISOString()}`);
  lines.push(
    action === 'close'
      ? 'next: reopen this pull request; the branch is still on the repository'
      : `next: ${closeDays} day(s) of inactivity close the pull request and keep its branch; a push or a comment resets the clock`,
  );
  lines.push(`sweeper run: ${runId}; no model was called`);
  return lines.join('\n');
}

/**
 * Walk every page of a paginated GitHub reader, failing closed on missing reader, non-array page,
 * page cap truncation, or item cap truncation (e.g. GitHub's 250-commit cap on PR commits).
 */
async function collectAllPages({
  allCall,
  pageCall,
  perPage = 100,
  maxPages = DEFAULT_MAX_PAGES,
  maxItems = null,
}) {
  if (typeof allCall === 'function') {
    const res = await allCall();
    if (res?.complete !== true || !Array.isArray(res.items)) {
      return { ok: false, items: [], reason: res?.reason || 'pagination_incomplete' };
    }
    if (maxItems != null && res.items.length >= maxItems) {
      return { ok: false, items: [], reason: 'item_cap_reached' };
    }
    return { ok: true, items: res.items };
  }
  if (typeof pageCall !== 'function') {
    return { ok: false, items: [], reason: 'reader_unavailable' };
  }
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await pageCall(page, perPage);
    if (!Array.isArray(batch)) {
      return { ok: false, items: [], reason: 'non_array_page' };
    }
    for (const row of batch) {
      if (!row || typeof row !== 'object') {
        return { ok: false, items: [], reason: 'malformed_item' };
      }
      items.push(row);
    }
    if (maxItems != null && items.length >= maxItems) {
      return { ok: false, items: [], reason: 'item_cap_reached' };
    }
    if (batch.length < perPage) {
      return { ok: true, items };
    }
    if (page === maxPages) {
      return { ok: false, items: [], reason: 'page_cap_reached' };
    }
  }
  return { ok: false, items: [], reason: 'page_cap_reached' };
}

export class StaleDraftSweeper {
  /**
   * @param {object} o
   * @param {object|null} o.github GitHubClient
   * @param {object} o.pool Postgres pool (digest stats)
   * @param {object} o.audit AuditStream
   * @param {object} [o.config] staleDrafts config (`enabled`, `dryRun`, `repos`, `approvedRepos`, `warnDays`, `closeDays`, `exemptLabels`, `maxPages`, `hubSlug`)
   * @param {object|null} [o.policy] HubAdminPolicy instance for authoritative `pr_cleanup` intersection
   * @param {Array|null} [o.repoAllowlist] Optional parsed allowlist rules (`REPOS_ALLOWLIST`)
   * @param {object|null} [o.cards] GatewayToolClient for `## REPORT` card comments
   * @param {Function} [o.now] Clock function
   */
  constructor({
    github,
    pool,
    audit,
    config,
    policy = null,
    repoAllowlist = null,
    cards = null,
    now = Date.now,
  }) {
    this.github = github;
    this.pool = pool;
    this.audit = audit;
    this.policy = policy;
    this.repoAllowlist = repoAllowlist ?? config?.repoAllowlist ?? null;
    this.cards = cards;
    this.now = now;
    const rawCfg = config || {};
    this.cfg = {
      enabled: false,
      dryRun: false,
      repos: [],
      approvedRepos: null,
      ...DEFAULT_STALE_DRAFTS,
      label: STALE_LABEL,
      hubSlug: 'hub',
      maxPages: DEFAULT_MAX_PAGES,
      ...rawCfg,
      exemptLabels: mergeExemptLabels(rawCfg.exemptLabels),
    };
  }

  // Explicit opt-in (STALE_DRAFT_ENABLED) + explicit non-empty repos + valid thresholds:
  // the sweep closes pull requests, so it never runs implicitly or without explicit repo scope.
  get enabled() {
    return (
      this.cfg.enabled === true &&
      Boolean(this.github) &&
      Array.isArray(this.cfg.repos) &&
      this.cfg.repos.length > 0 &&
      Number.isFinite(this.cfg.warnDays) &&
      Number.isFinite(this.cfg.closeDays) &&
      this.cfg.warnDays >= 1 &&
      this.cfg.closeDays > this.cfg.warnDays
    );
  }

  disabledReason() {
    if (this.cfg.enabled !== true) return 'disabled';
    if (!this.github) return 'no_github_client';
    if (!Array.isArray(this.cfg.repos) || this.cfg.repos.length === 0) return 'no_explicit_repos';
    if (
      !Number.isFinite(this.cfg.warnDays) ||
      !Number.isFinite(this.cfg.closeDays) ||
      this.cfg.warnDays < 1 ||
      this.cfg.closeDays <= this.cfg.warnDays
    ) {
      return 'invalid_thresholds';
    }
    return null;
  }

  /**
   * Verify GitHub installation token permissions before reading or mutating.
   * Fails closed if permissions are unavailable, malformed, or insufficient.
   */
  async verifyPermissions({ dryRun }) {
    if (!this.github || typeof this.github.installationPermissions !== 'function') {
      return {
        ok: false,
        reason: 'unknown_or_insufficient_permissions',
        error: 'GitHub client does not expose installationPermissions()',
      };
    }
    let perms;
    try {
      perms = await this.github.installationPermissions();
    } catch (err) {
      return {
        ok: false,
        reason: 'unknown_or_insufficient_permissions',
        error: `reading installation permissions failed: ${err.message}`,
      };
    }
    if (!perms || typeof perms !== 'object') {
      return {
        ok: false,
        reason: 'unknown_or_insufficient_permissions',
        error: 'installation permissions are unknown',
      };
    }
    const prPerm = String(perms.pull_requests || '').toLowerCase();
    const ok = dryRun ? prPerm === 'read' || prPerm === 'write' : prPerm === 'write';
    if (!ok) {
      return {
        ok: false,
        reason: 'unknown_or_insufficient_permissions',
        error: dryRun
          ? `pull_requests permission is ${prPerm || 'missing'}; read or write required`
          : `pull_requests permission is ${prPerm || 'missing'}; write required`,
      };
    }
    return { ok: true, permissions: perms };
  }

  /**
   * Load authoritative hub-admin policy (when attached) and intersect configured repos, exemptions,
   * holds, and thresholds. Fails closed on missing/invalid/stale policy, missing `pr_cleanup`,
   * out-of-policy repos, or paused cleanup writes.
   */
  async resolveScope({ dryRun }) {
    const { valid: configuredRepos, invalid: invalidRepos } = normalizeRepoList(this.cfg.repos);
    const skippedRepos = invalidRepos.map((repo) => ({ repo, reason: 'invalid_repo' }));

    let warnDays = this.cfg.warnDays;
    let closeDays = this.cfg.closeDays;
    let exemptLabels = mergeExemptLabels(this.cfg.exemptLabels);
    let pausedByPolicy = false;
    let policyRepos = null;

    if (this.policy) {
      let loaded = null;
      try {
        if (typeof this.policy.resolveForPlans === 'function') {
          const res = await this.policy.resolveForPlans({ forceRefresh: true });
          if (res?.valid !== true || res.stale === true || !res.policy) {
            return {
              ok: false,
              isError: true,
              reason: 'policy_unavailable',
              error: res?.error || 'hub admin policy is invalid or stale',
              pausedByPolicy: false,
              skippedRepos,
            };
          }
          loaded = res.policy;
        } else if (typeof this.policy.load === 'function') {
          const res = await this.policy.load({ forceRefresh: true });
          if (res?.valid !== true || res.stale === true || !res.policy) {
            return {
              ok: false,
              isError: true,
              reason: 'policy_unavailable',
              error: (res?.errors || []).join('; ') || 'hub admin policy is invalid or stale',
              pausedByPolicy: false,
              skippedRepos,
            };
          }
          loaded = res.policy;
        } else if (typeof this.policy.current === 'function') {
          loaded = await this.policy.current();
          if (!loaded || typeof loaded !== 'object') {
            return {
              ok: false,
              isError: true,
              reason: 'policy_unavailable',
              error: 'hub admin policy returned no authoritative policy',
              pausedByPolicy: false,
              skippedRepos,
            };
          }
        } else {
          return {
            ok: false,
            isError: true,
            reason: 'policy_unavailable',
            error: 'hub admin policy provider has no authoritative loader',
            pausedByPolicy: false,
            skippedRepos,
          };
        }
      } catch (err) {
        return {
          ok: false,
          isError: true,
          reason: 'policy_unavailable',
          error: `hub admin policy read failed: ${err.message}`,
          pausedByPolicy: false,
          skippedRepos,
        };
      }

      const prCleanup = loaded.pr_cleanup;
      if (!prCleanup || typeof prCleanup !== 'object') {
        return {
          ok: false,
          isError: true,
          reason: 'policy_missing_pr_cleanup',
          error: 'hub admin policy does not define pr_cleanup',
          pausedByPolicy: false,
          skippedRepos,
        };
      }

      const disabledRoutines = Array.isArray(loaded.routines?.disabled)
        ? loaded.routines.disabled.map((r) => String(r).trim().toLowerCase())
        : [];
      const stalePolicy =
        prCleanup.stale_drafts && typeof prCleanup.stale_drafts === 'object'
          ? prCleanup.stale_drafts
          : {};
      if (disabledRoutines.includes('pr-cleanup') || stalePolicy.adopted !== true) {
        pausedByPolicy = true;
        if (!dryRun) {
          return {
            ok: false,
            isError: false,
            reason: 'paused_by_policy',
            error: disabledRoutines.includes('pr-cleanup')
              ? 'pr-cleanup routine is disabled in hub admin policy'
              : 'pr_cleanup.stale_drafts.adopted is not true in hub admin policy',
            pausedByPolicy: true,
            skippedRepos,
          };
        }
      }

      exemptLabels = mergeExemptLabels(
        exemptLabels,
        stalePolicy.exempt_labels,
        stalePolicy.hold_labels,
      );

      if (Number.isInteger(stalePolicy.warn_days) && stalePolicy.warn_days >= 1) {
        warnDays = Math.max(warnDays, stalePolicy.warn_days);
      }
      if (Number.isInteger(stalePolicy.idle_days) && stalePolicy.idle_days >= 1) {
        closeDays = Math.max(closeDays, stalePolicy.idle_days);
      }
      if (closeDays <= warnDays) {
        return {
          ok: false,
          isError: true,
          reason: 'invalid_policy_thresholds',
          error: `effective closeDays (${closeDays}) must exceed warnDays (${warnDays})`,
          pausedByPolicy,
          skippedRepos,
        };
      }

      if (Array.isArray(prCleanup.repos) && prCleanup.repos.length > 0) {
        policyRepos = prCleanup.repos;
      } else if (Array.isArray(this.repoAllowlist) && this.repoAllowlist.length > 0) {
        // Per hub-admin-policy.v1: empty pr_cleanup.repos defers to the hub's repo allowlist.
        policyRepos = this.repoAllowlist;
      } else {
        // Neither explicit pr_cleanup.repos nor repoAllowlist exists: fail closed.
        policyRepos = [];
      }
    }

    const approvedRepos = Array.isArray(this.cfg.approvedRepos) ? this.cfg.approvedRepos : null;
    const repoAllowlist =
      Array.isArray(this.repoAllowlist) && this.repoAllowlist.length > 0
        ? this.repoAllowlist
        : null;

    const effectiveRepos = [];
    for (const repo of configuredRepos) {
      if (policyRepos !== null && !repoMatchesRuleList(repo, policyRepos)) {
        skippedRepos.push({ repo, reason: 'out_of_policy' });
        continue;
      }
      if (approvedRepos !== null && !repoMatchesRuleList(repo, approvedRepos)) {
        skippedRepos.push({ repo, reason: 'out_of_policy' });
        continue;
      }
      if (repoAllowlist !== null && !repoMatchesRuleList(repo, repoAllowlist)) {
        skippedRepos.push({ repo, reason: 'out_of_policy' });
        continue;
      }
      effectiveRepos.push(repo);
    }

    return {
      ok: true,
      repos: effectiveRepos,
      skippedRepos,
      exemptLabels,
      warnDays,
      closeDays,
      pausedByPolicy,
    };
  }

  /** Fetch all open PRs for `repo`, deduplicated by number; fails closed on any error or truncation. */
  async readOpenPullRequests(repo) {
    const maxPages = Math.max(1, Math.trunc(Number(this.cfg.maxPages) || DEFAULT_MAX_PAGES));
    const res = await collectAllPages({
      allCall:
        typeof this.github.listPullRequestsAll === 'function'
          ? () =>
              this.github.listPullRequestsAll(repo, {
                state: 'open',
                sort: 'created',
                direction: 'asc',
                perPage: 100,
                maxPages,
              })
          : null,
      pageCall:
        typeof this.github.listPullRequests === 'function'
          ? (page, perPage) =>
              this.github.listPullRequests(repo, {
                state: 'open',
                sort: 'created',
                direction: 'asc',
                perPage,
                page,
              })
          : null,
      perPage: 100,
      maxPages,
    });
    if (!res.ok) return res;
    const seen = new Set();
    const pulls = [];
    for (const pr of res.items) {
      if (!Number.isInteger(pr?.number) || pr.number <= 0) {
        return { ok: false, items: [], reason: 'malformed_pull_number' };
      }
      if (seen.has(pr.number)) continue;
      seen.add(pr.number);
      pulls.push(pr);
    }
    return { ok: true, items: pulls };
  }

  /**
   * Fetch all pages of PR activity (issue comments, inline review comments, PR reviews, and
   * fork-safe PR commits verified against immutable `pr.headSha`). Fails closed on any missing
   * reader, API error, truncation, or unconfirmed head commit.
   */
  async readDraftActivity(repo, pr) {
    const maxPages = Math.max(1, Math.trunc(Number(this.cfg.maxPages) || DEFAULT_MAX_PAGES));
    const [commentsRes, reviewCommentsRes, reviewsRes, commitsRes] = await Promise.all([
      collectAllPages({
        allCall:
          typeof this.github.listIssueCommentsAll === 'function'
            ? () => this.github.listIssueCommentsAll(repo, pr.number, { perPage: 100, maxPages })
            : null,
        pageCall:
          typeof this.github.listIssueComments === 'function'
            ? (page, perPage) => this.github.listIssueComments(repo, pr.number, { perPage, page })
            : null,
        perPage: 100,
        maxPages,
      }),
      collectAllPages({
        allCall:
          typeof this.github.listReviewCommentsAll === 'function'
            ? () => this.github.listReviewCommentsAll(repo, pr.number, { perPage: 100, maxPages })
            : null,
        pageCall:
          typeof this.github.listReviewComments === 'function'
            ? (page, perPage) => this.github.listReviewComments(repo, pr.number, { perPage, page })
            : null,
        perPage: 100,
        maxPages,
      }),
      collectAllPages({
        allCall:
          typeof this.github.listPullRequestReviewsAll === 'function'
            ? () =>
                this.github.listPullRequestReviewsAll(repo, pr.number, { perPage: 100, maxPages })
            : null,
        pageCall:
          typeof this.github.listPullRequestReviews === 'function'
            ? (page, perPage) =>
                this.github.listPullRequestReviews(repo, pr.number, { perPage, page })
            : null,
        perPage: 100,
        maxPages,
      }),
      collectAllPages({
        allCall:
          typeof this.github.listPullRequestCommitsAll === 'function'
            ? () =>
                this.github.listPullRequestCommitsAll(repo, pr.number, {
                  perPage: 100,
                  maxPages: PR_COMMITS_MAX_PAGES,
                  maxItems: PR_COMMITS_CAP,
                })
            : null,
        pageCall:
          typeof this.github.listPullRequestCommits === 'function'
            ? (page, perPage) =>
                this.github.listPullRequestCommits(repo, pr.number, { perPage, page })
            : null,
        perPage: 100,
        maxPages: PR_COMMITS_MAX_PAGES,
        maxItems: PR_COMMITS_CAP,
      }),
    ]);

    if (!commentsRes.ok) return { ok: false, reason: `issue_comments:${commentsRes.reason}` };
    if (!reviewCommentsRes.ok) {
      return { ok: false, reason: `review_comments:${reviewCommentsRes.reason}` };
    }
    if (!reviewsRes.ok) return { ok: false, reason: `reviews:${reviewsRes.reason}` };
    if (!commitsRes.ok) return { ok: false, reason: `commits:${commitsRes.reason}` };

    const expectedSha = String(pr.headSha || '').toLowerCase();
    let commits = commitsRes.items;
    if (commits.length === 0) {
      if (typeof this.github.getCommit !== 'function') {
        return { ok: false, reason: 'commits:unknown_head_commit' };
      }
      const headCommit = await this.github.getCommit(repo, pr.headSha);
      if (
        !headCommit ||
        typeof headCommit.sha !== 'string' ||
        headCommit.sha.toLowerCase() !== expectedSha
      ) {
        return { ok: false, reason: 'commits:head_sha_mismatch' };
      }
      commits = [headCommit];
    } else {
      const hasHead = commits.some(
        (c) => typeof c?.sha === 'string' && c.sha.toLowerCase() === expectedSha,
      );
      if (!hasHead) {
        return { ok: false, reason: 'commits:head_sha_not_found' };
      }
    }

    return {
      ok: true,
      comments: commentsRes.items,
      reviewComments: reviewCommentsRes.items,
      reviews: reviewsRes.items,
      commits,
    };
  }

  /**
   * Immutable pre-write TOCTOU guard: immediately before any GitHub write, re-verify permissions,
   * policy scope, current PR metadata (`state`, `draft`, immutable `headSha`, `headRepo`, holds),
   * and full paginated activity. Aborts cleanly on any drift or unreadable state.
   */
  async verifyBeforeWrite(repo, pr, expectedAction, ev, scope) {
    const perms = await this.verifyPermissions({ dryRun: false });
    if (!perms.ok) {
      return { ok: false, reason: perms.reason, observedHeadSha: null };
    }

    let activeScope = scope;
    if (this.policy) {
      const freshScope = await this.resolveScope({ dryRun: false });
      if (!freshScope.ok) {
        return { ok: false, reason: freshScope.reason, observedHeadSha: null };
      }
      if (!freshScope.repos.some((r) => r.toLowerCase() === repo.toLowerCase())) {
        return { ok: false, reason: 'out_of_policy', observedHeadSha: null };
      }
      activeScope = freshScope;
    }

    if (typeof this.github.pullRequest !== 'function') {
      return { ok: false, reason: 'pull_reread_unavailable', observedHeadSha: null };
    }

    let freshPr;
    try {
      freshPr = await this.github.pullRequest(repo, pr.number);
    } catch (err) {
      return {
        ok: false,
        reason: `pull_reread_failed:${err.message}`,
        observedHeadSha: null,
      };
    }

    const observedHeadSha = typeof freshPr?.headSha === 'string' ? freshPr.headSha : null;
    const identity = validateDraftIdentity(freshPr, repo);
    if (!identity.ok) {
      return { ok: false, reason: identity.reason, observedHeadSha };
    }
    if (freshPr.number !== pr.number) {
      return { ok: false, reason: 'pr_number_mismatch', observedHeadSha };
    }
    if (freshPr.headSha.toLowerCase() !== pr.headSha.toLowerCase()) {
      return { ok: false, reason: 'head_sha_changed', observedHeadSha };
    }
    if (freshPr.headRepo.toLowerCase() !== pr.headRepo.toLowerCase()) {
      return { ok: false, reason: 'head_repo_changed', observedHeadSha };
    }
    if (isExempt(freshPr, activeScope.exemptLabels)) {
      return { ok: false, reason: 'exempt_or_hold_added', observedHeadSha };
    }

    let activity;
    try {
      activity = await this.readDraftActivity(repo, freshPr);
    } catch (err) {
      return {
        ok: false,
        reason: `activity_reread_failed:${err.message}`,
        observedHeadSha,
      };
    }
    if (!activity.ok) {
      return { ok: false, reason: activity.reason, observedHeadSha };
    }

    const freshEv = evaluateDraft(freshPr, {
      comments: activity.comments,
      reviewComments: activity.reviewComments,
      reviews: activity.reviews,
      commits: activity.commits,
      now: this.now(),
      warnDays: activeScope.warnDays,
      closeDays: activeScope.closeDays,
      exemptLabels: activeScope.exemptLabels,
      staleLabel: this.cfg.label,
      repo,
    });
    if (freshEv.action !== expectedAction) {
      return {
        ok: false,
        reason: `action_changed:${freshEv.action || freshEv.reason || 'none'}`,
        observedHeadSha,
      };
    }
    if (freshEv.at !== ev.at) {
      return { ok: false, reason: 'activity_changed', observedHeadSha };
    }

    return { ok: true, pr: freshPr, ev: freshEv, scope: activeScope };
  }

  /**
   * Second immutable PR metadata check right before PATCH state=closed (after posting the close
   * comment), so a last-instant push, ready transition, or hold label still prevents closure.
   */
  async confirmImmutableBeforeClose(repo, expectedPr, exemptLabels) {
    if (typeof this.github.pullRequest !== 'function') {
      return { ok: false, reason: 'pull_reread_unavailable', observedHeadSha: null };
    }
    let freshPr;
    try {
      freshPr = await this.github.pullRequest(repo, expectedPr.number);
    } catch (err) {
      return { ok: false, reason: `pull_reread_failed:${err.message}`, observedHeadSha: null };
    }
    const observedHeadSha = typeof freshPr?.headSha === 'string' ? freshPr.headSha : null;
    const identity = validateDraftIdentity(freshPr, repo);
    if (!identity.ok) return { ok: false, reason: identity.reason, observedHeadSha };
    if (freshPr.headSha.toLowerCase() !== expectedPr.headSha.toLowerCase()) {
      return { ok: false, reason: 'head_sha_changed', observedHeadSha };
    }
    if (freshPr.headRepo.toLowerCase() !== expectedPr.headRepo.toLowerCase()) {
      return { ok: false, reason: 'head_repo_changed', observedHeadSha };
    }
    if (isExempt(freshPr, exemptLabels)) {
      return { ok: false, reason: 'exempt_or_hold_added', observedHeadSha };
    }
    return { ok: true, pr: freshPr };
  }

  async recordWriteAborted(repo, pr, action, reason, observedHeadSha, out) {
    out.aborted += 1;
    log.warn('stale-draft sweep: pre-write verification aborted write', {
      repo,
      runId: out.runId,
      prNumber: pr.number,
      action,
      reason,
      expectedHeadSha: pr.headSha || null,
      observedHeadSha: observedHeadSha || null,
    });
    await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'draft.write-aborted',
      actor: 'control-api',
      subject: `${repo}#${pr.number}`,
      data: {
        runId: out.runId,
        repo,
        pr: pr.number,
        action,
        reason,
        expectedHeadSha: pr.headSha || null,
        observedHeadSha: observedHeadSha || null,
      },
    });
  }

  async run() {
    const runId = randomUUID();
    const dryRun = this.cfg.dryRun === true;
    const out = {
      runId,
      dryRun,
      repos: 0,
      drafts: 0,
      warned: 0,
      closed: 0,
      unstaled: 0,
      exempt: 0,
      skipped: 0,
      aborted: 0,
      skippedRepos: [],
      pausedByPolicy: false,
      abortedReason: null,
      reports: 0,
      reportErrors: 0,
      errors: 0,
      candidates: [],
    };
    const started = this.now();
    if (!this.enabled) {
      out.abortedReason = this.disabledReason();
    } else {
      const perms = await this.verifyPermissions({ dryRun });
      if (!perms.ok) {
        out.errors += 1;
        out.abortedReason = perms.reason;
        log.warn('stale-draft sweep aborted: insufficient or unknown GitHub permissions', {
          runId,
          dryRun,
          reason: perms.reason,
          error: perms.error,
        });
      } else {
        const scope = await this.resolveScope({ dryRun });
        out.skippedRepos.push(...(scope.skippedRepos || []));
        out.pausedByPolicy = scope.pausedByPolicy === true;
        if (!scope.ok) {
          if (scope.isError) out.errors += 1;
          out.abortedReason = scope.reason;
          log.warn('stale-draft sweep did not write: policy gate blocked run', {
            runId,
            dryRun,
            reason: scope.reason,
            error: scope.error,
          });
        } else {
          for (const skipped of scope.skippedRepos) {
            log.warn('stale-draft sweep: repository skipped outside policy scope', {
              repo: skipped.repo,
              runId,
              reason: skipped.reason,
            });
          }
          for (const repo of scope.repos) {
            out.repos += 1;
            let pullsRes;
            try {
              pullsRes = await this.readOpenPullRequests(repo);
            } catch (err) {
              out.errors += 1;
              out.skippedRepos.push({ repo, reason: 'list_pulls_failed' });
              log.warn('stale-draft sweep: listing open PRs failed', {
                repo,
                runId,
                error: err.message,
              });
              continue;
            }
            if (!pullsRes.ok) {
              out.errors += 1;
              out.skippedRepos.push({ repo, reason: pullsRes.reason });
              log.warn(
                'stale-draft sweep: open PR pagination incomplete, failing closed for repo',
                {
                  repo,
                  runId,
                  reason: pullsRes.reason,
                },
              );
              continue;
            }
            for (const pr of pullsRes.items) {
              if (pr?.state !== 'open' || pr.merged === true) continue;
              if (pr.draftKnown === false || typeof pr.draft !== 'boolean') {
                out.skipped += 1;
                log.warn('stale-draft sweep: skipping PR with unknown draft state', {
                  repo,
                  runId,
                  prNumber: pr.number,
                });
                continue;
              }
              if (pr.draft !== true) continue;
              out.drafts += 1;
              try {
                await this.sweepDraft(repo, pr, scope, out);
              } catch (err) {
                out.errors += 1;
                log.warn('stale-draft sweep failed for a PR', {
                  repo,
                  runId,
                  prNumber: pr.number,
                  error: err.message,
                });
              }
            }
          }
        }
      }
    }
    out.durationMs = this.now() - started;
    await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'draft.swept',
      actor: 'control-api',
      subject: runId,
      data: { ...out },
    });
    return out;
  }

  async sweepDraft(repo, pr, scope, out) {
    const identity = validateDraftIdentity(pr, repo);
    if (!identity.ok) {
      out.skipped += 1;
      log.warn('stale-draft sweep: skipping draft with incomplete or unknown metadata', {
        repo,
        runId: out.runId,
        prNumber: pr.number,
        reason: identity.reason,
      });
      return;
    }
    if (isExempt(pr, scope.exemptLabels)) {
      out.exempt += 1;
      return;
    }
    const activity = await this.readDraftActivity(repo, pr);
    if (!activity.ok) {
      out.skipped += 1;
      out.errors += 1;
      log.warn('stale-draft sweep: activity incomplete or truncated, failing closed for PR', {
        repo,
        runId: out.runId,
        prNumber: pr.number,
        reason: activity.reason,
      });
      return;
    }
    const ev = evaluateDraft(pr, {
      comments: activity.comments,
      reviewComments: activity.reviewComments,
      reviews: activity.reviews,
      commits: activity.commits,
      now: this.now(),
      warnDays: scope.warnDays,
      closeDays: scope.closeDays,
      exemptLabels: scope.exemptLabels,
      staleLabel: this.cfg.label,
      repo,
    });
    if (!ev.action) {
      if (ev.reason && ev.reason !== 'exempt label') {
        out.skipped += 1;
      }
      return;
    }
    // Dry run: list what the sweep would do — no comment, no label, no close, no card post.
    // The branch is never deleted. The run-level `draft.swept` audit record carries the candidate list.
    if (this.cfg.dryRun === true) {
      out.candidates.push({
        repo,
        pr: pr.number,
        url: pr.url || null,
        branch: pr.headRef || null,
        headSha: pr.headSha || null,
        action: ev.action,
        days: Math.floor(ev.days),
      });
      return;
    }

    const verified = await this.verifyBeforeWrite(repo, pr, ev.action, ev, scope);
    if (!verified.ok) {
      await this.recordWriteAborted(
        repo,
        pr,
        ev.action,
        verified.reason,
        verified.observedHeadSha,
        out,
      );
      return;
    }
    const livePr = verified.pr;
    const liveEv = verified.ev;
    const liveScope = verified.scope;

    if (liveEv.action === 'unstale') {
      // Activity resumed: take the stale label back off so a later staleness cycle warns afresh.
      try {
        await this.github.removeIssueLabel(repo, livePr.number, this.cfg.label);
      } catch (err) {
        if (err?.status !== 404) throw err; // 404: the label is already gone (raced a human)
      }
      out.unstaled += 1;
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'draft.unstaled',
        actor: 'control-api',
        subject: `${repo}#${livePr.number}`,
        data: {
          runId: out.runId,
          repo,
          pr: livePr.number,
          url: livePr.url || null,
          branch: livePr.headRef || null,
          headSha: livePr.headSha,
          days: Math.floor(liveEv.days),
        },
      });
      return;
    }
    if (liveEv.action === 'warn') {
      await this.github.createIssueComment(
        repo,
        livePr.number,
        renderStaleWarnComment(livePr, liveEv, {
          runId: out.runId,
          warnDays: liveScope.warnDays,
          closeDays: liveScope.closeDays,
        }),
      );
      await this.github.addIssueLabels(repo, livePr.number, [this.cfg.label]);
      out.warned += 1;
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'draft.warned',
        actor: 'control-api',
        subject: `${repo}#${livePr.number}`,
        data: {
          runId: out.runId,
          repo,
          pr: livePr.number,
          url: livePr.url || null,
          branch: livePr.headRef || null,
          headSha: livePr.headSha,
          days: Math.floor(liveEv.days),
        },
      });
      await this.reportCard(repo, livePr, 'warn', liveEv, liveScope, out);
      return;
    }
    if (liveEv.action === 'close') {
      await this.github.createIssueComment(
        repo,
        livePr.number,
        renderStaleCloseComment(livePr, liveEv, {
          runId: out.runId,
          closeDays: liveScope.closeDays,
        }),
      );
      const stillOk = await this.confirmImmutableBeforeClose(repo, livePr, liveScope.exemptLabels);
      if (!stillOk.ok) {
        await this.recordWriteAborted(
          repo,
          livePr,
          'close',
          stillOk.reason,
          stillOk.observedHeadSha,
          out,
        );
        return;
      }
      await this.github.updatePullRequest(repo, livePr.number, { state: 'closed' });
      // The head branch stays. Reopening the pull request is how the work resumes.
      out.closed += 1;
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'draft.closed',
        actor: 'control-api',
        subject: `${repo}#${livePr.number}`,
        data: {
          runId: out.runId,
          repo,
          pr: livePr.number,
          url: livePr.url || null,
          branch: livePr.headRef || null,
          headSha: livePr.headSha,
          branchKept: true,
          days: Math.floor(liveEv.days),
        },
      });
      await this.reportCard(repo, livePr, 'close', liveEv, liveScope, out);
    }
  }

  /** One `## REPORT` comment on the linked card; a failed post is logged, never a failed sweep. */
  async reportCard(repo, pr, action, ev, scope, out) {
    const ref = linkedCard(pr);
    if (!ref || !this.cards) return;
    try {
      await this.cards.call(this.cfg.hubSlug, 'planka_create_comment', {
        cardId: ref.cardId,
        text: renderStaleCardReport({ ...pr, repo }, action, ev, {
          runId: out.runId,
          now: this.now,
          closeDays: scope?.closeDays ?? this.cfg.closeDays,
        }),
      });
      out.reports += 1;
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'draft.reported',
        actor: 'control-api',
        subject: `${repo}#${pr.number}`,
        data: { runId: out.runId, repo, pr: pr.number, cardId: ref.cardId, action },
      });
    } catch (err) {
      out.reportErrors += 1;
      log.warn('stale-draft card report failed', {
        repo,
        runId: out.runId,
        prNumber: pr.number,
        cardId: ref.cardId,
        error: err.message,
      });
      await this.audit
        .append({
          slug: this.cfg.hubSlug,
          event: 'draft.report-failed',
          actor: 'control-api',
          subject: `${repo}#${pr.number}`,
          data: {
            runId: out.runId,
            repo,
            pr: pr.number,
            cardId: ref.cardId,
            action,
            error: String(err.message || err).slice(0, 300),
          },
        })
        .catch(() => {});
    }
  }

  /**
   * The digest's per-run view of a window: { runs: [{ runId, at, warned, closed }] } over the
   * `draft.swept` / `draft.warned` / `draft.closed` audit events, oldest run first; null when the
   * window holds no run (the digest line is absent, like the lessons line when lessons are off).
   */
  async stats({ since, until }) {
    const { rows } = await this.pool.query(
      `SELECT event, ts, data FROM audit_events WHERE event IN ('draft.swept', 'draft.warned', 'draft.closed') AND ts >= $1 AND ts < $2 ORDER BY ts ASC`,
      [since, until],
    );
    if (!rows.length) return null;
    const runs = new Map();
    const runOf = (runId, ts) => {
      let r = runs.get(runId);
      if (!r) {
        r = { runId, at: ts instanceof Date ? ts.toISOString() : ts, warned: 0, closed: 0 };
        runs.set(runId, r);
      }
      return r;
    };
    for (const row of rows) {
      const data = typeof row.data === 'string' ? JSON.parse(row.data) : row.data || {};
      const runId = String(data.runId || row.subject || '');
      const r = runOf(runId, row.ts);
      if (row.event === 'draft.warned') r.warned += 1;
      else if (row.event === 'draft.closed') r.closed += 1;
    }
    return { runs: [...runs.values()] };
  }
}
