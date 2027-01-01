// Scoped post-turn continuity for delegated work, fresh PR review evidence gating,
// bounded reconciliation, and pre-dispatch already-shipped detection (#2379).
//
// Invariants:
//   1. One terminal reply per assistant turn is never broken: material post-turn state
//      transitions emit separate authenticated follow-up events scoped strictly to
//      (hubSlug, door, conversationId, principalSubject, principalEmail), with a visible
//      inbox fallback whenever the originating door cannot push (e.g. Open WebUI).
//   2. Cross-user and cross-hub reads, deliveries, and acknowledgments ALWAYS fail closed
//      (refused and audited).
//   3. Before allowing `waiting on reviewer` (on runner report, review webhook, FastPath
//      wake, or bounded reconciliation), resolve fresh PR state, current headSha, and
//      latest applicable review per reviewer on headSha. Standing CHANGES_REQUESTED routes
//      to an accountable owner with blocker + nextAction; missing PR/review access escalates
//      explicitly (fail closed). Never grants write permissions or triggers auto-spend.
//   4. Durable transition deduplication on (linkId, transitionKey) makes forward/reverse
//      event orderings, duplicates, stale-head reviews, lost webhooks, and closed PRs
//      converge to at most one actionable notification per transition with zero idle loops.

import { randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';

export const RECONCILE_DEFAULT_INTERVAL_SECONDS = 300;
export const RECONCILE_MAX_INTERVAL_SECONDS = 600;
export const RECONCILE_DEFAULT_LIMIT = 50;
export const STALE_PENDING_FALLBACK_MS = 60_000;

export const TRANSITION_KINDS = Object.freeze([
  'runner_succeeded',
  'runner_failed',
  'runner_timed_out',
  'runner_cancelled',
  'review_changes_requested',
  'review_approved',
  'pr_merged',
  'pr_closed',
  'access_escalated',
  'blocker_escalated',
  'already_shipped',
]);

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const DOOR_RE = /^[a-z][a-z0-9-]{0,40}$/;
const OWNER_AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,10})\b/gi;
const ISSUE_URL_RE =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d{1,10})\b/gi;
const QUALIFIED_REF_RE = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,10})\b/g;
// Explicit GitHub closing clauses only (never contextual "Follow-up to issue #N" / "See PR #N").
const CLOSING_KEYWORD_RE =
  /(?<![A-Za-z0-9_])(not\s+|doesn['’]t\s+|does\s+not\s+|won['’]t\s+|will\s+not\s+|cannot\s+|can['’]t\s+)?(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s*(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,10})|https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/(\d{1,10})|#(\d{1,10}))(?![0-9])/gi;
const SUBJECT_PAREN_NUM_RE = /\(#(\d{1,10})\)/g;
const MERGE_PR_SUBJECT_RE = /^merge\s+pull\s+request\s+#(\d{1,10})\b/i;
const REVERT_SUBJECT_RE = /^\s*revert\s+"(.+)"\s*(?:\(#(\d{1,10})\))?\s*$/i;
const REVERTS_COMMIT_RE = /this\s+reverts\s+commit\s+([0-9a-f]{7,64})\b/gi;

function normSha(value) {
  const s = String(value || '')
    .trim()
    .toLowerCase();
  return HEX_SHA_RE.test(s) ? s : '';
}

export function sameCommitSha(a, b) {
  const sa = normSha(a);
  const sb = normSha(b);
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  const shorter = sa.length <= sb.length ? sa : sb;
  const longer = sa.length <= sb.length ? sb : sa;
  return shorter.length >= 7 && longer.startsWith(shorter);
}

function normEmail(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function cleanText(value, max = 500) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const redacted = redactSecrets(raw).text;
  return redacted.replace(/\s+/g, ' ').trim().slice(0, max);
}

function iso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Extract the first GitHub pull request reference (`{ repo, prNumber, prUrl }`) from text. */
export function extractPrRefFromText(text) {
  const s = String(text || '');
  if (!s) return null;
  PR_URL_RE.lastIndex = 0;
  const m = PR_URL_RE.exec(s);
  if (!m) return null;
  const repo = m[1];
  const prNumber = Number(m[2]);
  if (!REPO_RE.test(repo) || !Number.isInteger(prNumber) || prNumber <= 0) return null;
  return {
    repo,
    prNumber,
    prUrl: `https://github.com/${repo}/pull/${prNumber}`,
  };
}

/**
 * Extract the most recent GitHub pull request reference for a Planka card:
 * checks newest-first `## REPORT` comments first, then other comments, then card description/state.
 */
export function extractPrRefFromCard(card, comments = []) {
  const list = Array.isArray(comments) ? [...comments] : [];
  list.sort(
    (a, b) =>
      (Date.parse(b?.at ?? b?.createdAt ?? '') || 0) -
      (Date.parse(a?.at ?? a?.createdAt ?? '') || 0),
  );
  for (const c of list) {
    if (c?.shape === 'REPORT' || /^##\s+REPORT\b/m.test(String(c?.text || ''))) {
      const ref = extractPrRefFromText(c?.text);
      if (ref) return ref;
    }
  }
  for (const c of list) {
    const ref = extractPrRefFromText(c?.text);
    if (ref) return ref;
  }
  const fromState = extractPrRefFromText(card?.state?.pr || card?.state?.prUrl || '');
  if (fromState) return fromState;
  return extractPrRefFromText(card?.description || '');
}

/**
 * Effective standing reviews on `headSha`:
 * - Ignores `PENDING` reviews.
 * - Excludes stale-head reviews whose `commitId` does not match `headSha`.
 * - Includes unpinned reviews (`commitId == null`) fail-closed (same rule as reviews.js).
 * - Walks oldest -> newest (`submittedAt`, tie-breaking by numeric `id`):
 *   - `APPROVED` / `CHANGES_REQUESTED` pushes onto that reviewer's standing history.
 *   - `DISMISSED` pops that reviewer's latest standing state.
 *   - `COMMENTED` leaves standing state unchanged.
 */
export function resolveHeadReviews(reviews, headSha) {
  const list = Array.isArray(reviews) ? reviews : [];
  const onHead = [];
  let staleReviewCount = 0;
  for (const r of list) {
    if (!r?.author) continue;
    const state = String(r.state || '').toUpperCase();
    if (state === 'PENDING') continue;
    if (r.commitId != null && !sameCommitSha(r.commitId, headSha)) {
      if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') staleReviewCount++;
      continue;
    }
    onHead.push(r);
  }
  const ordered = [...onHead].sort(
    (a, b) =>
      (Date.parse(a.submittedAt || '') || 0) - (Date.parse(b.submittedAt || '') || 0) ||
      Number(a.id || 0) - Number(b.id || 0),
  );
  const history = new Map(); // author -> [{ id, author, state, submittedAt, commitId, url }]
  for (const r of ordered) {
    const state = String(r.state || '').toUpperCase();
    const author = String(r.author).trim();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') {
      if (!history.has(author)) history.set(author, []);
      history.get(author).push({
        id: r.id ?? null,
        author,
        state,
        submittedAt: iso(r.submittedAt),
        commitId: r.commitId ? normSha(r.commitId) || String(r.commitId) : null,
        url: typeof r.url === 'string' ? r.url : null,
      });
    } else if (state === 'DISMISSED') {
      history.get(author)?.pop();
    }
  }
  const standing = [];
  for (const stack of history.values()) {
    if (stack.length) standing.push(stack.at(-1));
  }
  standing.sort((a, b) => a.author.localeCompare(b.author));
  return {
    standing,
    changesRequestedBy: standing.filter((r) => r.state === 'CHANGES_REQUESTED'),
    approvedBy: standing.filter((r) => r.state === 'APPROVED'),
    staleReviewCount,
  };
}

/**
 * Resolve fresh PR state, head SHA, and latest applicable reviews on that head SHA
 * before allowing `waiting on reviewer`.
 *
 * Fail-closed: missing GitHub access, API errors, or missing headSha ALWAYS return
 * `allowWaitingOnReviewer: false` and `disposition: 'escalate_access'`.
 */
export async function resolveFreshPrEvidence({ github, repo, prNumber, maxPages = 5 } = {}) {
  const prNum = Number(prNumber);
  const prRef = repo && Number.isInteger(prNum) && prNum > 0 ? `${repo}#${prNum}` : 'unknown PR';
  const prUrl =
    repo && Number.isInteger(prNum) && prNum > 0 ? `https://github.com/${repo}/pull/${prNum}` : '';

  const accessFailure = (reason, detail) => ({
    ok: false,
    accessMissing: true,
    reason,
    repo: repo || '',
    prNumber: Number.isInteger(prNum) && prNum > 0 ? prNum : null,
    prUrl,
    prState: 'unknown',
    headSha: '',
    mergeCommit: '',
    draft: false,
    changesRequestedBy: [],
    approvedBy: [],
    reviewsOnHead: [],
    staleReviewCount: 0,
    allowWaitingOnReviewer: false,
    disposition: 'escalate_access',
    blocker: cleanText(
      `Cannot verify fresh PR/review state for ${prRef} (${reason}${detail ? `: ${detail}` : ''}).`,
      400,
    ),
    nextAction: cleanText(
      `Escalate missing GitHub read access for ${prRef}; do not mark intentionally-idle waiting on reviewer and do not grant write permissions or auto-spend.`,
      400,
    ),
  });

  if (!REPO_RE.test(String(repo || '')) || !Number.isInteger(prNum) || prNum <= 0) {
    return accessFailure('invalid_pr_ref', 'missing repo or PR number');
  }
  if (
    !github ||
    typeof github.pullRequest !== 'function' ||
    typeof github.listPullRequestReviews !== 'function'
  ) {
    return accessFailure('github_access_missing', 'GitHub PR/review read client unavailable');
  }

  let pr;
  try {
    pr = await github.pullRequest(repo, prNum);
  } catch (err) {
    const status = Number(err?.status);
    const reason =
      status === 401 || status === 403
        ? 'github_access_denied'
        : status === 404
          ? 'pr_not_found_or_no_access'
          : 'github_read_failed';
    return accessFailure(reason, cleanText(err?.message || 'PR lookup failed', 180));
  }

  if (!pr || typeof pr !== 'object') {
    return accessFailure('pr_not_found_or_no_access', 'empty PR response');
  }

  const headSha = normSha(pr.headSha || pr.head?.sha || '');
  const mergeCommit = normSha(pr.mergeCommit || pr.merge_commit_sha || '');
  const resolvedUrl = typeof pr.url === 'string' && pr.url ? pr.url : prUrl;
  const merged = Boolean(pr.merged || pr.mergedAt || pr.merged_at);
  const rawState = String(pr.state || 'open').toLowerCase();

  if (merged) {
    return {
      ok: true,
      accessMissing: false,
      reason: 'pr_merged',
      repo,
      prNumber: prNum,
      prUrl: resolvedUrl,
      prState: 'merged',
      headSha,
      mergeCommit: mergeCommit || headSha,
      draft: false,
      changesRequestedBy: [],
      approvedBy: [],
      reviewsOnHead: [],
      staleReviewCount: 0,
      allowWaitingOnReviewer: false,
      disposition: 'pr_merged',
      blocker: '',
      nextAction: cleanText(
        `PR ${prRef} is already merged${mergeCommit ? ` (${mergeCommit.slice(0, 7)})` : ''}; close out the card instead of waiting on reviewer.`,
        400,
      ),
    };
  }

  if (rawState === 'closed') {
    return {
      ok: true,
      accessMissing: false,
      reason: 'pr_closed',
      repo,
      prNumber: prNum,
      prUrl: resolvedUrl,
      prState: 'closed',
      headSha,
      mergeCommit: '',
      draft: Boolean(pr.draft),
      changesRequestedBy: [],
      approvedBy: [],
      reviewsOnHead: [],
      staleReviewCount: 0,
      allowWaitingOnReviewer: false,
      disposition: 'pr_closed',
      blocker: cleanText(`PR ${prRef} is closed without merging.`, 300),
      nextAction: cleanText(
        `PR ${prRef} is closed (unmerged); reconcile or close out the card instead of waiting on reviewer.`,
        400,
      ),
    };
  }

  if (!headSha) {
    return accessFailure('missing_head_sha', 'PR response omitted headSha');
  }

  const allReviews = [];
  const capPages = Math.min(Math.max(1, Number(maxPages) || 5), 10);
  try {
    for (let page = 1; page <= capPages; page++) {
      const batch = await github.listPullRequestReviews(repo, prNum, { perPage: 100, page });
      const rows = Array.isArray(batch) ? batch : [];
      allReviews.push(...rows);
      if (rows.length < 100) break;
    }
  } catch (err) {
    const status = Number(err?.status);
    const reason = status === 401 || status === 403 ? 'review_access_denied' : 'review_read_failed';
    return accessFailure(reason, cleanText(err?.message || 'PR reviews lookup failed', 180));
  }

  const { standing, changesRequestedBy, approvedBy, staleReviewCount } = resolveHeadReviews(
    allReviews,
    headSha,
  );
  const shortSha = headSha.slice(0, 7);

  if (changesRequestedBy.length > 0) {
    const reviewerSummary = changesRequestedBy
      .map((r) => (r.id != null ? `${r.author} (review ${r.id})` : r.author))
      .join(', ');
    return {
      ok: true,
      accessMissing: false,
      reason: 'changes_requested',
      repo,
      prNumber: prNum,
      prUrl: resolvedUrl,
      prState: 'open',
      headSha,
      mergeCommit: '',
      draft: Boolean(pr.draft),
      changesRequestedBy,
      approvedBy,
      reviewsOnHead: standing,
      staleReviewCount,
      allowWaitingOnReviewer: false,
      disposition: 'changes_requested',
      blocker: cleanText(
        `Standing CHANGES_REQUESTED on ${prRef} head ${shortSha} by ${reviewerSummary}.`,
        400,
      ),
      nextAction: cleanText(
        `Route to accountable owner: address requested changes on ${prRef} (head ${shortSha}, ${reviewerSummary}) and push a new commit before re-requesting review. Do not mark intentionally-idle waiting on reviewer.`,
        400,
      ),
    };
  }

  if (approvedBy.length > 0) {
    const approvers = approvedBy.map((r) => r.author).join(', ');
    return {
      ok: true,
      accessMissing: false,
      reason: 'approved',
      repo,
      prNumber: prNum,
      prUrl: resolvedUrl,
      prState: 'open',
      headSha,
      mergeCommit: '',
      draft: Boolean(pr.draft),
      changesRequestedBy: [],
      approvedBy,
      reviewsOnHead: standing,
      staleReviewCount,
      allowWaitingOnReviewer: false,
      disposition: 'approved',
      blocker: '',
      nextAction: cleanText(
        `PR ${prRef} head ${shortSha} is approved by ${approvers}; verify checks and proceed with merge/closeout.`,
        400,
      ),
    };
  }

  return {
    ok: true,
    accessMissing: false,
    reason: 'no_standing_review_on_head',
    repo,
    prNumber: prNum,
    prUrl: resolvedUrl,
    prState: 'open',
    headSha,
    mergeCommit: '',
    draft: Boolean(pr.draft),
    changesRequestedBy: [],
    approvedBy: [],
    reviewsOnHead: standing,
    staleReviewCount,
    allowWaitingOnReviewer: true,
    disposition: 'waiting_on_reviewer',
    blocker: '',
    nextAction: cleanText(
      `Fresh PR check verified ${prRef} is open at head ${shortSha} with no standing review yet; waiting on reviewer is allowed.`,
      400,
    ),
  };
}

// ---------------------------------------------------------------------------
// Pre-dispatch check against current `main` and recent merges
// ---------------------------------------------------------------------------

function normalizeFingerprint(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/\b(?:feat|fix|chore|docs|refactor|test|ci|build)\s*(?:\([^)]*\))?\s*:/g, ' ')
    .replace(/\(#\d+\)/g, ' ')
    .replace(/#\d+\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const tokens = cleaned.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length < 4 || cleaned.length < 24) return '';
  return tokens.join(' ');
}

/**
 * Extract closing target issue/PR numbers (scoped to `repo`) and normalized title fingerprint
 * from a card/dispatch brief for pre-dispatch already-shipped comparison.
 *
 * Only explicit target metadata (`canonicalIssue`, `pull`) and non-negated GitHub closing clauses
 * (`Fixes #N`, `Closes owner/repo#N`, `Resolves https://github.com/owner/repo/issues/N`) are
 * extracted; contextual mentions like `Follow-up to issue #N` or `See PR #N` are intentionally
 * excluded so legitimate follow-up cards are never falsely blocked.
 */
export function extractBriefShippedRefs({
  repo = '',
  title = '',
  brief = '',
  canonicalIssue = '',
  pull = null,
} = {}) {
  const normRepo = String(repo || '')
    .trim()
    .toLowerCase();
  const issueNumbers = new Set();
  const prNumbers = new Set();

  const addCanonical = (raw) => {
    const s = String(raw || '').trim();
    if (!s) return;
    const bare = /^#?(\d{1,10})$/.exec(s);
    if (bare) {
      const n = Number(bare[1]);
      if (Number.isInteger(n) && n > 0) issueNumbers.add(n);
      return;
    }
    QUALIFIED_REF_RE.lastIndex = 0;
    for (const m of s.matchAll(QUALIFIED_REF_RE)) {
      if (m[1].toLowerCase() === normRepo) {
        const n = Number(m[2]);
        if (Number.isInteger(n) && n > 0) issueNumbers.add(n);
      }
    }
    ISSUE_URL_RE.lastIndex = 0;
    for (const m of s.matchAll(ISSUE_URL_RE)) {
      if (m[1].toLowerCase() === normRepo) {
        const n = Number(m[2]);
        if (Number.isInteger(n) && n > 0) issueNumbers.add(n);
      }
    }
    PR_URL_RE.lastIndex = 0;
    for (const m of s.matchAll(PR_URL_RE)) {
      if (m[1].toLowerCase() === normRepo) {
        const n = Number(m[2]);
        if (Number.isInteger(n) && n > 0) prNumbers.add(n);
      }
    }
  };

  if (canonicalIssue) addCanonical(canonicalIssue);
  if (pull?.number && (!pull.repo || pull.repo.toLowerCase() === normRepo)) {
    const n = Number(pull.number);
    if (Number.isInteger(n) && n > 0) prNumbers.add(n);
  }

  const combined = `${title || ''}\n${brief || ''}`;
  CLOSING_KEYWORD_RE.lastIndex = 0;
  for (const m of combined.matchAll(CLOSING_KEYWORD_RE)) {
    if (m[1]) continue; // negated closing clause ("does not fix #N")
    if (m[2] && m[3]) {
      if (m[2].toLowerCase() === normRepo) {
        const n = Number(m[3]);
        if (Number.isInteger(n) && n > 0) issueNumbers.add(n);
      }
    } else if (m[4] && m[5] && m[6]) {
      if (m[4].toLowerCase() === normRepo) {
        const n = Number(m[6]);
        if (Number.isInteger(n) && n > 0) {
          if (m[5].toLowerCase() === 'pull') prNumbers.add(n);
          else issueNumbers.add(n);
        }
      }
    } else if (m[7]) {
      const n = Number(m[7]);
      if (Number.isInteger(n) && n > 0) issueNumbers.add(n);
    }
  }

  return {
    issueNumbers: [...issueNumbers].sort((a, b) => a - b),
    prNumbers: [...prNumbers].sort((a, b) => a - b),
    titleFingerprint: normalizeFingerprint(title),
  };
}

/**
 * True only when `text` contains a non-negated GitHub closing clause (`Fixes #N`, `Closes #N`,
 * `Resolves #N`, optionally repo-qualified for `repo`) for `num`. Never matches arbitrary `#N`
 * prose mentions (`Refs #N`, `See #N`, `Follow-up to #N`, `Does not fix #N`).
 */
function textClosesNumber(text, num, repo = '') {
  const s = String(text || '');
  if (!s || !Number.isInteger(num) || num <= 0) return false;
  const normRepo = String(repo || '')
    .trim()
    .toLowerCase();
  CLOSING_KEYWORD_RE.lastIndex = 0;
  for (const m of s.matchAll(CLOSING_KEYWORD_RE)) {
    if (m[1]) continue; // negated ("does not fix #N")
    if (m[2] && m[3]) {
      if ((!normRepo || m[2].toLowerCase() === normRepo) && Number(m[3]) === num) return true;
    } else if (m[4] && m[6]) {
      if ((!normRepo || m[4].toLowerCase() === normRepo) && Number(m[6]) === num) return true;
    } else if (m[7] && Number(m[7]) === num) {
      return true;
    }
  }
  return false;
}

/** Extract parenthesized issue/PR numbers `(#N)` or `Merge pull request #N` from a commit/PR subject. */
function subjectReferencedNumbers(subject) {
  const s = String(subject || '');
  const nums = new Set();
  const mergeMatch = MERGE_PR_SUBJECT_RE.exec(s);
  if (mergeMatch) {
    const n = Number(mergeMatch[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  SUBJECT_PAREN_NUM_RE.lastIndex = 0;
  for (const m of s.matchAll(SUBJECT_PAREN_NUM_RE)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  return nums;
}

function parseRevertMetadata(msg, subject) {
  const revertedShas = [];
  const revertedPrNumbers = [];
  let revertedSubject = '';
  const subjMatch = REVERT_SUBJECT_RE.exec(subject);
  const isRevert = Boolean(subjMatch) || /^\s*revert\b/i.test(subject);
  if (!isRevert) return null;
  if (subjMatch?.[1]) {
    revertedSubject = subjMatch[1].trim();
    for (const n of subjectReferencedNumbers(revertedSubject)) {
      revertedPrNumbers.push(n);
    }
  }
  REVERTS_COMMIT_RE.lastIndex = 0;
  for (const m of String(msg || '').matchAll(REVERTS_COMMIT_RE)) {
    const sha = normSha(m[1]);
    if (sha) revertedShas.push(sha);
  }
  return {
    revertedShas,
    revertedPrNumbers,
    revertedSubject,
    revertedFingerprint: normalizeFingerprint(revertedSubject),
  };
}

/**
 * Read-only pre-dispatch check comparing the card/dispatch brief against current `base` (`main`)
 * commits and recent merged PRs to catch work already shipped before spending compute.
 * Fails open (`checked: false, alreadyShipped: false`) if read-only GitHub metadata is unavailable.
 */
export async function checkAlreadyShipped({
  github,
  repo,
  base = 'main',
  title = '',
  brief = '',
  canonicalIssue = '',
  pull = null,
  dispatchDespiteShipped = false,
  lookbackCommits = 30,
  lookbackMergedPrs = 30,
} = {}) {
  if (dispatchDespiteShipped === true) {
    return { checked: false, alreadyShipped: false, skippedReason: 'override' };
  }
  if (!REPO_RE.test(String(repo || ''))) {
    return { checked: false, alreadyShipped: false, skippedReason: 'invalid_repo' };
  }
  const hasCommits = typeof github?.listCommits === 'function';
  const hasPulls = typeof github?.listPullRequests === 'function';
  if (!github || (!hasCommits && !hasPulls)) {
    return { checked: false, alreadyShipped: false, skippedReason: 'github_read_unavailable' };
  }

  const refs = extractBriefShippedRefs({ repo, title, brief, canonicalIssue, pull });
  if (!refs.issueNumbers.length && !refs.prNumbers.length && !refs.titleFingerprint) {
    return { checked: true, alreadyShipped: false, reason: 'no_shippable_refs' };
  }

  let checkedAny = false;
  // Track reverted commits/PRs discovered while walking newest -> oldest commits on `base`
  // so reverted work can be cleanly re-dispatched, while a newer re-land above the revert still matches.
  const revertedShas = [];
  const revertedPrNumbers = new Set();
  const revertedFingerprints = new Set();
  const revertedExactSubjects = new Set();

  const isShaReverted = (sha) => Boolean(sha) && revertedShas.some((r) => sameCommitSha(r, sha));

  if (hasCommits) {
    try {
      const commits = await github.listCommits(repo, {
        sha: base || 'main',
        perPage: Math.min(Math.max(1, Number(lookbackCommits) || 30), 100),
      });
      checkedAny = true;
      for (const c of Array.isArray(commits) ? commits : []) {
        const msg = String(c?.message || '');
        const subject = msg.split('\n')[0] || '';
        const commitSha = normSha(c?.sha) || String(c?.sha || '');
        const revertInfo = parseRevertMetadata(msg, subject);
        if (revertInfo) {
          for (const s of revertInfo.revertedShas) revertedShas.push(s);
          for (const n of revertInfo.revertedPrNumbers) revertedPrNumbers.add(n);
          if (revertInfo.revertedFingerprint)
            revertedFingerprints.add(revertInfo.revertedFingerprint);
          if (revertInfo.revertedSubject) {
            revertedExactSubjects.add(revertInfo.revertedSubject.toLowerCase());
          }
          continue;
        }
        const subjectNums = subjectReferencedNumbers(subject);
        const subjectFp = normalizeFingerprint(subject);
        const commitReverted =
          isShaReverted(commitSha) ||
          revertedExactSubjects.has(subject.trim().toLowerCase()) ||
          (subjectFp && revertedFingerprints.has(subjectFp)) ||
          [...subjectNums].some((n) => revertedPrNumbers.has(n));
        if (commitReverted) continue;

        // Match parenthesized `(#N)` / `Merge pull request #N` in subjects ONLY against PR targets
        // — never against issue targets, because squash subjects on multi-phase issues commonly
        // carry the parent issue number (e.g. `feat: ... (Phase 5B) (#2358) (#2402)`).
        for (const prNum of refs.prNumbers) {
          if (subjectNums.has(prNum) || textClosesNumber(msg, prNum, repo)) {
            return {
              checked: true,
              alreadyShipped: true,
              matchType: 'commit_on_base',
              base: base || 'main',
              matchedRef: `${repo}#${prNum}`,
              sha: commitSha,
              prNumber: prNum,
              prUrl: c.url || '',
              title: cleanText(subject, 200),
              reason: `commit ${commitSha.slice(0, 7)} on ${base || 'main'} already landed ${repo}#${prNum}`,
            };
          }
        }
        for (const issueNum of refs.issueNumbers) {
          if (textClosesNumber(msg, issueNum, repo)) {
            return {
              checked: true,
              alreadyShipped: true,
              matchType: 'commit_on_base',
              base: base || 'main',
              matchedRef: `${repo}#${issueNum}`,
              sha: commitSha,
              prNumber: null,
              prUrl: c.url || '',
              title: cleanText(subject, 200),
              reason: `commit ${commitSha.slice(0, 7)} on ${base || 'main'} already closed ${repo}#${issueNum}`,
            };
          }
        }
        if (refs.titleFingerprint && subjectFp === refs.titleFingerprint) {
          return {
            checked: true,
            alreadyShipped: true,
            matchType: 'commit_title_on_base',
            base: base || 'main',
            matchedRef: cleanText(subject, 120),
            sha: commitSha,
            prNumber: null,
            prUrl: c.url || '',
            title: cleanText(subject, 200),
            reason: `commit ${commitSha.slice(0, 7)} on ${base || 'main'} matches card title`,
          };
        }
      }
    } catch (err) {
      log.warn('pre-dispatch commit check unavailable', {
        repo,
        base,
        error: cleanText(err?.message || 'listCommits failed', 200),
      });
    }
  }

  if (hasPulls) {
    try {
      const closedPrs = await github.listPullRequests(repo, {
        state: 'closed',
        base: base || 'main',
        sort: 'updated',
        direction: 'desc',
        perPage: Math.min(Math.max(1, Number(lookbackMergedPrs) || 30), 100),
      });
      checkedAny = true;
      for (const pr of Array.isArray(closedPrs) ? closedPrs : []) {
        const isMerged = Boolean(pr?.merged || pr?.mergedAt || pr?.merged_at);
        if (!isMerged) continue;
        const prNum = Number(pr.number);
        const prTitle = String(pr.title || '');
        const prBody = String(pr.body || '');
        const mergeSha = normSha(pr.mergeCommit || pr.merge_commit_sha || pr.headSha || '');
        const prUrl = pr.url || `https://github.com/${repo}/pull/${prNum}`;
        const prFp = normalizeFingerprint(prTitle);
        const prReverted =
          revertedPrNumbers.has(prNum) ||
          isShaReverted(mergeSha) ||
          (prFp && revertedFingerprints.has(prFp)) ||
          revertedExactSubjects.has(`${prTitle.trim()} (#${prNum})`.toLowerCase()) ||
          revertedExactSubjects.has(prTitle.trim().toLowerCase());
        if (prReverted) continue;

        if (refs.prNumbers.includes(prNum)) {
          return {
            checked: true,
            alreadyShipped: true,
            matchType: 'merged_pr',
            base: base || 'main',
            matchedRef: `${repo}#${prNum}`,
            sha: mergeSha,
            prNumber: prNum,
            prUrl,
            title: cleanText(prTitle, 200),
            reason: `PR ${repo}#${prNum} is already merged into ${base || 'main'}`,
          };
        }
        const prText = `${prTitle}\n${prBody}`;
        for (const num of refs.issueNumbers) {
          if (textClosesNumber(prText, num, repo)) {
            return {
              checked: true,
              alreadyShipped: true,
              matchType: 'merged_pr_for_issue',
              base: base || 'main',
              matchedRef: `${repo}#${num}`,
              sha: mergeSha,
              prNumber: prNum,
              prUrl,
              title: cleanText(prTitle, 200),
              reason: `merged PR ${repo}#${prNum} into ${base || 'main'} already closed ${repo}#${num}`,
            };
          }
        }
        if (refs.titleFingerprint && prFp === refs.titleFingerprint) {
          return {
            checked: true,
            alreadyShipped: true,
            matchType: 'merged_pr_title',
            base: base || 'main',
            matchedRef: `${repo}#${prNum}`,
            sha: mergeSha,
            prNumber: prNum,
            prUrl,
            title: cleanText(prTitle, 200),
            reason: `merged PR ${repo}#${prNum} into ${base || 'main'} matches card title`,
          };
        }
      }
    } catch (err) {
      log.warn('pre-dispatch merged PR check unavailable', {
        repo,
        base,
        error: cleanText(err?.message || 'listPullRequests failed', 200),
      });
    }
  }

  return {
    checked: checkedAny,
    alreadyShipped: false,
    ...(checkedAny ? {} : { skippedReason: 'github_read_failed' }),
  };
}

// ---------------------------------------------------------------------------
// Persistence: MemDelegatedFollowupStore & PgDelegatedFollowupStore
// ---------------------------------------------------------------------------

function mapLinkRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    hubSlug: String(row.hub_slug ?? row.hubSlug ?? 'hub'),
    door: String(row.door || 'openwebui'),
    conversationId: String(row.conversation_id ?? row.conversationId ?? ''),
    turnId: String(row.turn_id ?? row.turnId ?? ''),
    principalSubject: String(row.principal_subject ?? row.principalSubject ?? ''),
    principalEmail: normEmail(row.principal_email ?? row.principalEmail ?? ''),
    principalActor: String(row.principal_actor ?? row.principalActor ?? ''),
    cardId: String(row.card_id ?? row.cardId ?? ''),
    runnerId: String(row.runner_id ?? row.runnerId ?? ''),
    repo: String(row.repo || ''),
    prNumber:
      row.pr_number != null || row.prNumber != null ? Number(row.pr_number ?? row.prNumber) : null,
    prUrl: String(row.pr_url ?? row.prUrl ?? ''),
    ownerAgent: String(row.owner_agent ?? row.ownerAgent ?? ''),
    state: row.state === 'closed' ? 'closed' : 'active',
    lastHeadSha: String(row.last_head_sha ?? row.lastHeadSha ?? ''),
    lastPrState: String(row.last_pr_state ?? row.lastPrState ?? ''),
    lastReviewState: String(row.last_review_state ?? row.lastReviewState ?? ''),
    lastReconciledAt: iso(row.last_reconciled_at ?? row.lastReconciledAt),
    createdAt: iso(row.created_at ?? row.createdAt),
    updatedAt: iso(row.updated_at ?? row.updatedAt),
  };
}

function mapFollowupRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    linkId: String(row.link_id ?? row.linkId ?? ''),
    hubSlug: String(row.hub_slug ?? row.hubSlug ?? 'hub'),
    door: String(row.door || 'openwebui'),
    conversationId: String(row.conversation_id ?? row.conversationId ?? ''),
    principalSubject: String(row.principal_subject ?? row.principalSubject ?? ''),
    principalEmail: normEmail(row.principal_email ?? row.principalEmail ?? ''),
    transitionKey: String(row.transition_key ?? row.transitionKey ?? ''),
    transitionKind: String(row.transition_kind ?? row.transitionKind ?? ''),
    cardId: String(row.card_id ?? row.cardId ?? ''),
    runnerId: String(row.runner_id ?? row.runnerId ?? ''),
    repo: String(row.repo || ''),
    prNumber:
      row.pr_number != null || row.prNumber != null ? Number(row.pr_number ?? row.prNumber) : null,
    headSha: String(row.head_sha ?? row.headSha ?? ''),
    ownerAgent: String(row.owner_agent ?? row.ownerAgent ?? ''),
    blocker: String(row.blocker || ''),
    nextAction: String(row.next_action ?? row.nextAction ?? ''),
    summary: String(row.summary || ''),
    deliveryMode: String(row.delivery_mode ?? row.deliveryMode ?? 'inbox'),
    deliveryState: String(row.delivery_state ?? row.deliveryState ?? 'inbox'),
    deliveredAt: iso(row.delivered_at ?? row.deliveredAt),
    ackedAt: iso(row.acked_at ?? row.ackedAt),
    createdAt: iso(row.created_at ?? row.createdAt),
  };
}

export class MemDelegatedFollowupStore {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.links = new Map();
    this.events = new Map();
    this.eventSeq = new Map();
    this.seqCounter = 0;
    this.transitionIndex = new Map(); // `${linkId}|${transitionKey}` -> eventId
  }

  async upsertLink(input) {
    const ts = new Date(this.now()).toISOString();
    // Reuse an active link for the exact same (hubSlug, principalSubject, conversationId, cardId/runnerId/pr)
    const existing = [...this.links.values()].find(
      (l) =>
        l.hubSlug === input.hubSlug &&
        l.principalSubject === input.principalSubject &&
        l.principalEmail === normEmail(input.principalEmail) &&
        l.conversationId === input.conversationId &&
        ((input.cardId && l.cardId === input.cardId) ||
          (input.runnerId && l.runnerId === input.runnerId) ||
          (input.repo && input.prNumber && l.repo === input.repo && l.prNumber === input.prNumber)),
    );
    if (existing) {
      const updated = {
        ...existing,
        turnId: input.turnId || existing.turnId,
        door: input.door || existing.door,
        cardId: input.cardId || existing.cardId,
        runnerId: input.runnerId || existing.runnerId,
        repo: input.repo || existing.repo,
        prNumber: input.prNumber ?? existing.prNumber,
        prUrl: input.prUrl || existing.prUrl,
        ownerAgent: input.ownerAgent || existing.ownerAgent,
        updatedAt: ts,
      };
      this.links.set(updated.id, updated);
      return structuredClone(updated);
    }
    const row = mapLinkRow({
      id: input.id || randomUUID(),
      ...input,
      principalEmail: normEmail(input.principalEmail),
      state: 'active',
      createdAt: ts,
      updatedAt: ts,
    });
    this.links.set(row.id, row);
    return structuredClone(row);
  }

  async getLinkById(id) {
    const row = this.links.get(String(id || ''));
    return row ? structuredClone(row) : null;
  }

  async findLinksByCard(hubSlug, cardId) {
    if (!cardId) return [];
    return [...this.links.values()]
      .filter((l) => l.hubSlug === hubSlug && l.cardId === String(cardId))
      .map((l) => structuredClone(l));
  }

  async findLinksByRunner(hubSlug, runnerId) {
    if (!runnerId) return [];
    return [...this.links.values()]
      .filter((l) => l.hubSlug === hubSlug && l.runnerId === String(runnerId))
      .map((l) => structuredClone(l));
  }

  async findLinksByPr(repo, prNumber) {
    const normRepo = String(repo || '').toLowerCase();
    const num = Number(prNumber);
    if (!normRepo || !Number.isInteger(num) || num <= 0) return [];
    return [...this.links.values()]
      .filter((l) => l.repo.toLowerCase() === normRepo && l.prNumber === num)
      .map((l) => structuredClone(l));
  }

  async listActiveLinksWithPr({ hubSlug = null, limit = RECONCILE_DEFAULT_LIMIT } = {}) {
    return [...this.links.values()]
      .filter(
        (l) =>
          l.state === 'active' &&
          (!hubSlug || l.hubSlug === hubSlug) &&
          l.repo &&
          Number.isInteger(l.prNumber) &&
          l.prNumber > 0,
      )
      .sort(
        (a, b) =>
          (Date.parse(a.lastReconciledAt || '1970-01-01T00:00:00Z') || 0) -
          (Date.parse(b.lastReconciledAt || '1970-01-01T00:00:00Z') || 0),
      )
      .slice(0, limit)
      .map((l) => structuredClone(l));
  }

  async updateLink(linkId, patch) {
    const cur = this.links.get(String(linkId));
    if (!cur) return null;
    const next = {
      ...cur,
      ...(patch.runnerId ? { runnerId: patch.runnerId } : {}),
      ...(patch.repo ? { repo: patch.repo } : {}),
      ...(patch.prNumber != null ? { prNumber: Number(patch.prNumber) } : {}),
      ...(patch.prUrl ? { prUrl: patch.prUrl } : {}),
      ...(patch.ownerAgent ? { ownerAgent: patch.ownerAgent } : {}),
      ...(patch.state ? { state: patch.state } : {}),
      ...(patch.lastHeadSha !== undefined ? { lastHeadSha: patch.lastHeadSha } : {}),
      ...(patch.lastPrState !== undefined ? { lastPrState: patch.lastPrState } : {}),
      ...(patch.lastReviewState !== undefined ? { lastReviewState: patch.lastReviewState } : {}),
      ...(patch.lastReconciledAt !== undefined
        ? { lastReconciledAt: iso(patch.lastReconciledAt) }
        : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.links.set(cur.id, next);
    return structuredClone(next);
  }

  async recordFollowupEvent(input) {
    const dedupe = `${input.linkId}|${input.transitionKey}`;
    if (this.transitionIndex.has(dedupe)) {
      const existing = this.events.get(this.transitionIndex.get(dedupe));
      return { inserted: false, event: existing ? structuredClone(existing) : null };
    }
    const ts = new Date(this.now()).toISOString();
    const row = mapFollowupRow({
      id: input.id || randomUUID(),
      ...input,
      principalEmail: normEmail(input.principalEmail),
      createdAt: ts,
    });
    this.events.set(row.id, row);
    this.eventSeq.set(row.id, ++this.seqCounter);
    this.transitionIndex.set(dedupe, row.id);
    return { inserted: true, event: structuredClone(row) };
  }

  async markFollowupDelivered(id, { deliveryMode, deliveryState, deliveredAt }) {
    const row = this.events.get(String(id));
    if (!row) return null;
    row.deliveryMode = deliveryMode || row.deliveryMode;
    row.deliveryState = deliveryState || row.deliveryState;
    if (deliveredAt === null) row.deliveredAt = null;
    else if (deliveredAt !== undefined) row.deliveredAt = iso(deliveredAt);
    else row.deliveredAt = iso(this.now());
    return structuredClone(row);
  }

  async promoteStalePendingToInbox({
    hubSlug = null,
    olderThanMs = STALE_PENDING_FALLBACK_MS,
    limit = 100,
  } = {}) {
    const cutoff = this.now() - Math.max(0, Number(olderThanMs) || 0);
    const cap = Math.min(Math.max(1, Number(limit) || 100), 200);
    const matched = [...this.events.values()]
      .filter(
        (e) =>
          e.deliveryState === 'pending' &&
          (!hubSlug || e.hubSlug === hubSlug) &&
          (Date.parse(e.createdAt || '') || 0) <= cutoff,
      )
      .sort(
        (a, b) =>
          (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0) ||
          (this.eventSeq.get(a.id) || 0) - (this.eventSeq.get(b.id) || 0) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, cap);
    for (const row of matched) {
      row.deliveryMode = 'inbox';
      row.deliveryState = 'inbox';
      row.deliveredAt = null;
    }
    return matched.map((e) => structuredClone(e));
  }

  async getFollowupById(id) {
    const row = this.events.get(String(id || ''));
    return row ? structuredClone(row) : null;
  }

  async listInbox({
    hubSlug,
    principalSubject,
    principalEmail,
    door = '',
    conversationId = '',
    includeCollected = false,
    limit = 50,
  }) {
    const email = normEmail(principalEmail);
    const allowedStates = includeCollected
      ? new Set(['inbox', 'collected', 'pushed'])
      : new Set(['inbox']);
    return [...this.events.values()]
      .filter(
        (e) =>
          e.hubSlug === hubSlug &&
          e.principalSubject === principalSubject &&
          e.principalEmail === email &&
          (!door || e.door === door) &&
          (!conversationId || e.conversationId === conversationId) &&
          allowedStates.has(e.deliveryState),
      )
      .sort(
        (a, b) =>
          (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0) ||
          (this.eventSeq.get(a.id) || 0) - (this.eventSeq.get(b.id) || 0) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, limit)
      .map((e) => structuredClone(e));
  }

  async collectInbox({
    hubSlug,
    principalSubject,
    principalEmail,
    door = '',
    conversationId = '',
    limit = 20,
  }) {
    const email = normEmail(principalEmail);
    const ts = new Date(this.now()).toISOString();
    const matched = [...this.events.values()]
      .filter(
        (e) =>
          e.hubSlug === hubSlug &&
          e.principalSubject === principalSubject &&
          e.principalEmail === email &&
          (!door || e.door === door) &&
          (!conversationId || e.conversationId === conversationId) &&
          e.deliveryState === 'inbox',
      )
      .sort(
        (a, b) =>
          (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0) ||
          (this.eventSeq.get(a.id) || 0) - (this.eventSeq.get(b.id) || 0) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, limit);
    for (const row of matched) {
      row.deliveryState = 'collected';
      row.deliveredAt = row.deliveredAt || ts;
    }
    return matched.map((e) => structuredClone(e));
  }

  async ackFollowup(id, { hubSlug, principalSubject, principalEmail }) {
    const row = this.events.get(String(id || ''));
    if (!row) return { ok: false, reason: 'missing' };
    if (
      row.hubSlug !== hubSlug ||
      row.principalSubject !== principalSubject ||
      row.principalEmail !== normEmail(principalEmail)
    ) {
      return { ok: false, reason: 'forbidden' };
    }
    const ts = new Date(this.now()).toISOString();
    row.deliveryState = 'acked';
    row.ackedAt = row.ackedAt || ts;
    return { ok: true, event: structuredClone(row) };
  }
}

export class PgDelegatedFollowupStore {
  constructor(pool, { now = Date.now } = {}) {
    if (!pool) throw new Error('delegated followup store needs a pool');
    this.pool = pool;
    this.now = now;
  }

  async upsertLink(input) {
    const email = normEmail(input.principalEmail);
    const findSql = `
      SELECT * FROM delegated_work_links
       WHERE hub_slug = $1
         AND principal_subject = $2
         AND lower(principal_email) = lower($3)
         AND conversation_id = $4
         AND (
           ($5 <> '' AND card_id = $5)
           OR ($6 <> '' AND runner_id = $6)
           OR ($7 <> '' AND $8::integer IS NOT NULL AND lower(repo) = lower($7) AND pr_number = $8::integer)
         )
       ORDER BY created_at ASC
       LIMIT 1`;
    const found = await this.pool.query(findSql, [
      input.hubSlug,
      input.principalSubject,
      email,
      input.conversationId,
      input.cardId || '',
      input.runnerId || '',
      input.repo || '',
      input.prNumber ?? null,
    ]);
    if (found.rows[0]) {
      const existing = mapLinkRow(found.rows[0]);
      const updated = await this.pool.query(
        `UPDATE delegated_work_links
            SET turn_id = CASE WHEN $2 <> '' THEN $2 ELSE turn_id END,
                door = CASE WHEN $3 <> '' THEN $3 ELSE door END,
                card_id = CASE WHEN $4 <> '' THEN $4 ELSE card_id END,
                runner_id = CASE WHEN $5 <> '' THEN $5 ELSE runner_id END,
                repo = CASE WHEN $6 <> '' THEN $6 ELSE repo END,
                pr_number = COALESCE($7::integer, pr_number),
                pr_url = CASE WHEN $8 <> '' THEN $8 ELSE pr_url END,
                owner_agent = CASE WHEN $9 <> '' THEN $9 ELSE owner_agent END,
                updated_at = now()
          WHERE id = $1
          RETURNING *`,
        [
          existing.id,
          input.turnId || '',
          input.door || '',
          input.cardId || '',
          input.runnerId || '',
          input.repo || '',
          input.prNumber ?? null,
          input.prUrl || '',
          input.ownerAgent || '',
        ],
      );
      return mapLinkRow(updated.rows[0]);
    }
    const id = input.id || randomUUID();
    const res = await this.pool.query(
      `INSERT INTO delegated_work_links (
         id, hub_slug, door, conversation_id, turn_id,
         principal_subject, principal_email, principal_actor,
         card_id, runner_id, repo, pr_number, pr_url, owner_agent, state
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'active')
       RETURNING *`,
      [
        id,
        input.hubSlug,
        input.door || 'openwebui',
        input.conversationId,
        input.turnId || '',
        input.principalSubject,
        email,
        input.principalActor || '',
        input.cardId || '',
        input.runnerId || '',
        input.repo || '',
        input.prNumber ?? null,
        input.prUrl || '',
        input.ownerAgent || '',
      ],
    );
    return mapLinkRow(res.rows[0]);
  }

  async getLinkById(id) {
    const res = await this.pool.query('SELECT * FROM delegated_work_links WHERE id = $1', [
      String(id || ''),
    ]);
    return mapLinkRow(res.rows[0]);
  }

  async findLinksByCard(hubSlug, cardId) {
    if (!cardId) return [];
    const res = await this.pool.query(
      'SELECT * FROM delegated_work_links WHERE hub_slug = $1 AND card_id = $2 ORDER BY created_at ASC',
      [hubSlug, String(cardId)],
    );
    return res.rows.map(mapLinkRow);
  }

  async findLinksByRunner(hubSlug, runnerId) {
    if (!runnerId) return [];
    const res = await this.pool.query(
      'SELECT * FROM delegated_work_links WHERE hub_slug = $1 AND runner_id = $2 ORDER BY created_at ASC',
      [hubSlug, String(runnerId)],
    );
    return res.rows.map(mapLinkRow);
  }

  async findLinksByPr(repo, prNumber) {
    const num = Number(prNumber);
    if (!repo || !Number.isInteger(num) || num <= 0) return [];
    const res = await this.pool.query(
      'SELECT * FROM delegated_work_links WHERE lower(repo) = lower($1) AND pr_number = $2 ORDER BY created_at ASC',
      [repo, num],
    );
    return res.rows.map(mapLinkRow);
  }

  async listActiveLinksWithPr({ hubSlug = null, limit = RECONCILE_DEFAULT_LIMIT } = {}) {
    const cap = Math.min(Math.max(1, Number(limit) || RECONCILE_DEFAULT_LIMIT), 200);
    const params = [];
    const where = ["state = 'active'", "repo <> ''", 'pr_number IS NOT NULL'];
    if (hubSlug) {
      params.push(hubSlug);
      where.push(`hub_slug = $${params.length}`);
    }
    params.push(cap);
    const res = await this.pool.query(
      `SELECT * FROM delegated_work_links
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(last_reconciled_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, created_at ASC
        LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapLinkRow);
  }

  async updateLink(linkId, patch) {
    const res = await this.pool.query(
      `UPDATE delegated_work_links
          SET runner_id = CASE WHEN $2 <> '' THEN $2 ELSE runner_id END,
              repo = CASE WHEN $3 <> '' THEN $3 ELSE repo END,
              pr_number = COALESCE($4::integer, pr_number),
              pr_url = CASE WHEN $5 <> '' THEN $5 ELSE pr_url END,
              owner_agent = CASE WHEN $6 <> '' THEN $6 ELSE owner_agent END,
              state = COALESCE($7, state),
              last_head_sha = COALESCE($8, last_head_sha),
              last_pr_state = COALESCE($9, last_pr_state),
              last_review_state = COALESCE($10, last_review_state),
              last_reconciled_at = COALESCE($11::timestamptz, last_reconciled_at),
              updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [
        String(linkId),
        patch.runnerId || '',
        patch.repo || '',
        patch.prNumber != null ? Number(patch.prNumber) : null,
        patch.prUrl || '',
        patch.ownerAgent || '',
        patch.state ?? null,
        patch.lastHeadSha ?? null,
        patch.lastPrState ?? null,
        patch.lastReviewState ?? null,
        patch.lastReconciledAt ? iso(patch.lastReconciledAt) : null,
      ],
    );
    return mapLinkRow(res.rows[0]);
  }

  async recordFollowupEvent(input) {
    const id = input.id || randomUUID();
    const res = await this.pool.query(
      `INSERT INTO delegated_followup_events (
         id, link_id, hub_slug, door, conversation_id,
         principal_subject, principal_email,
         transition_key, transition_kind,
         card_id, runner_id, repo, pr_number, head_sha,
         owner_agent, blocker, next_action, summary,
         delivery_mode, delivery_state
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (link_id, transition_key) DO NOTHING
       RETURNING *`,
      [
        id,
        input.linkId,
        input.hubSlug,
        input.door,
        input.conversationId,
        input.principalSubject,
        normEmail(input.principalEmail),
        input.transitionKey,
        input.transitionKind,
        input.cardId || '',
        input.runnerId || '',
        input.repo || '',
        input.prNumber ?? null,
        input.headSha || '',
        input.ownerAgent || '',
        input.blocker || '',
        input.nextAction || '',
        input.summary || '',
        input.deliveryMode || 'inbox',
        input.deliveryState || 'inbox',
      ],
    );
    if (res.rows[0]) return { inserted: true, event: mapFollowupRow(res.rows[0]) };
    const existing = await this.pool.query(
      'SELECT * FROM delegated_followup_events WHERE link_id = $1 AND transition_key = $2',
      [input.linkId, input.transitionKey],
    );
    return { inserted: false, event: mapFollowupRow(existing.rows[0]) };
  }

  async markFollowupDelivered(id, { deliveryMode, deliveryState, deliveredAt }) {
    const res = await this.pool.query(
      `UPDATE delegated_followup_events
          SET delivery_mode = $2,
              delivery_state = $3,
              delivered_at = $4::timestamptz
        WHERE id = $1
        RETURNING *`,
      [
        String(id),
        deliveryMode,
        deliveryState,
        deliveredAt === null ? null : iso(deliveredAt ?? this.now()),
      ],
    );
    return mapFollowupRow(res.rows[0]);
  }

  async promoteStalePendingToInbox({
    hubSlug = null,
    olderThanMs = STALE_PENDING_FALLBACK_MS,
    limit = 100,
  } = {}) {
    const cap = Math.min(Math.max(1, Number(limit) || 100), 200);
    const cutoffIso = iso(this.now() - Math.max(0, Number(olderThanMs) || 0));
    const params = [cutoffIso];
    const where = ["delivery_state = 'pending'", 'created_at <= $1::timestamptz'];
    if (hubSlug) {
      params.push(hubSlug);
      where.push(`hub_slug = $${params.length}`);
    }
    params.push(cap);
    const res = await this.pool.query(
      `WITH target AS (
         SELECT id
           FROM delegated_followup_events
          WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC, id ASC
          LIMIT $${params.length}
          FOR UPDATE
       ), updated AS (
         UPDATE delegated_followup_events e
            SET delivery_mode = 'inbox',
                delivery_state = 'inbox',
                delivered_at = NULL
           FROM target
          WHERE e.id = target.id
          RETURNING e.*
       )
       SELECT * FROM updated ORDER BY created_at ASC, id ASC`,
      params,
    );
    return res.rows.map(mapFollowupRow);
  }

  async getFollowupById(id) {
    const res = await this.pool.query('SELECT * FROM delegated_followup_events WHERE id = $1', [
      String(id || ''),
    ]);
    return mapFollowupRow(res.rows[0]);
  }

  async listInbox({
    hubSlug,
    principalSubject,
    principalEmail,
    door = '',
    conversationId = '',
    includeCollected = false,
    limit = 50,
  }) {
    const cap = Math.min(Math.max(1, Number(limit) || 50), 200);
    const states = includeCollected ? ['inbox', 'collected', 'pushed'] : ['inbox'];
    const params = [hubSlug, principalSubject, normEmail(principalEmail), states];
    const where = [
      'hub_slug = $1',
      'principal_subject = $2',
      'lower(principal_email) = lower($3)',
      'delivery_state = ANY($4::text[])',
    ];
    if (door) {
      params.push(door);
      where.push(`door = $${params.length}`);
    }
    if (conversationId) {
      params.push(conversationId);
      where.push(`conversation_id = $${params.length}`);
    }
    params.push(cap);
    const res = await this.pool.query(
      `SELECT * FROM delegated_followup_events
        WHERE ${where.join(' AND ')}
        ORDER BY created_at ASC, id ASC
        LIMIT $${params.length}`,
      params,
    );
    return res.rows.map(mapFollowupRow);
  }

  async collectInbox({
    hubSlug,
    principalSubject,
    principalEmail,
    door = '',
    conversationId = '',
    limit = 20,
  }) {
    const cap = Math.min(Math.max(1, Number(limit) || 20), 100);
    const params = [hubSlug, principalSubject, normEmail(principalEmail)];
    const where = [
      'hub_slug = $1',
      'principal_subject = $2',
      'lower(principal_email) = lower($3)',
      "delivery_state = 'inbox'",
    ];
    if (door) {
      params.push(door);
      where.push(`door = $${params.length}`);
    }
    if (conversationId) {
      params.push(conversationId);
      where.push(`conversation_id = $${params.length}`);
    }
    params.push(cap);
    const res = await this.pool.query(
      `WITH target AS (
         SELECT id
           FROM delegated_followup_events
          WHERE ${where.join(' AND ')}
          ORDER BY created_at ASC, id ASC
          LIMIT $${params.length}
          FOR UPDATE
       ), updated AS (
         UPDATE delegated_followup_events e
            SET delivery_state = 'collected',
                delivered_at = COALESCE(e.delivered_at, now())
           FROM target
          WHERE e.id = target.id
          RETURNING e.*
       )
       SELECT * FROM updated ORDER BY created_at ASC, id ASC`,
      params,
    );
    return res.rows.map(mapFollowupRow);
  }

  async ackFollowup(id, { hubSlug, principalSubject, principalEmail }) {
    const cur = await this.getFollowupById(id);
    if (!cur) return { ok: false, reason: 'missing' };
    if (
      cur.hubSlug !== hubSlug ||
      cur.principalSubject !== principalSubject ||
      cur.principalEmail !== normEmail(principalEmail)
    ) {
      return { ok: false, reason: 'forbidden' };
    }
    const res = await this.pool.query(
      `UPDATE delegated_followup_events
          SET delivery_state = 'acked',
              acked_at = COALESCE(acked_at, now())
        WHERE id = $1
          AND hub_slug = $2
          AND principal_subject = $3
          AND lower(principal_email) = lower($4)
        RETURNING *`,
      [cur.id, hubSlug, principalSubject, normEmail(principalEmail)],
    );
    return res.rows[0]
      ? { ok: true, event: mapFollowupRow(res.rows[0]) }
      : { ok: false, reason: 'forbidden' };
  }
}

// ---------------------------------------------------------------------------
// DelegatedFollowupService
// ---------------------------------------------------------------------------

function buildPrTransition(evidence, { ownerAgent = '', cardId = '', runnerId = '' } = {}) {
  const repo = evidence.repo || '';
  const prNumber = evidence.prNumber;
  const prRef = repo && prNumber ? `${repo}#${prNumber}` : 'PR';
  const headSha = evidence.headSha || '';
  const shortSha = headSha ? headSha.slice(0, 7) : '';

  if (evidence.disposition === 'changes_requested') {
    const reviewerKey = (evidence.changesRequestedBy || [])
      .map((r) => `${String(r.author || '').toLowerCase()}:${r.id ?? ''}`)
      .sort()
      .join(',');
    return {
      transitionKey: `pr:${repo.toLowerCase()}#${prNumber}:sha:${headSha}:changes_requested:${reviewerKey}`,
      transitionKind: 'review_changes_requested',
      cardId,
      runnerId,
      repo,
      prNumber,
      headSha,
      ownerAgent,
      blocker: evidence.blocker,
      nextAction: evidence.nextAction,
      summary: cleanText(
        `Changes requested on ${prRef}${shortSha ? ` (${shortSha})` : ''}: ${evidence.blocker}`,
        500,
      ),
      routeOwner: true,
      closeLink: false,
    };
  }

  if (evidence.disposition === 'pr_merged') {
    const keySha = evidence.mergeCommit || headSha || 'merged';
    return {
      transitionKey: `pr:${repo.toLowerCase()}#${prNumber}:merged:${keySha}`,
      transitionKind: 'pr_merged',
      cardId,
      runnerId,
      repo,
      prNumber,
      headSha: evidence.mergeCommit || headSha,
      ownerAgent,
      blocker: '',
      nextAction: evidence.nextAction,
      summary: cleanText(
        `PR ${prRef} merged${keySha !== 'merged' ? ` (${keySha.slice(0, 7)})` : ''}.`,
        500,
      ),
      routeOwner: false,
      closeLink: true,
    };
  }

  if (evidence.disposition === 'pr_closed') {
    return {
      transitionKey: `pr:${repo.toLowerCase()}#${prNumber}:closed:${headSha || 'closed'}`,
      transitionKind: 'pr_closed',
      cardId,
      runnerId,
      repo,
      prNumber,
      headSha,
      ownerAgent,
      blocker: evidence.blocker,
      nextAction: evidence.nextAction,
      summary: cleanText(`PR ${prRef} closed without merging.`, 500),
      routeOwner: false,
      closeLink: true,
    };
  }

  if (evidence.disposition === 'escalate_access') {
    return {
      transitionKey: `pr:${repo.toLowerCase()}#${prNumber}:access_escalated:${evidence.reason || 'access_missing'}`,
      transitionKind: 'access_escalated',
      cardId,
      runnerId,
      repo,
      prNumber,
      headSha,
      ownerAgent,
      blocker: evidence.blocker,
      nextAction: evidence.nextAction,
      summary: cleanText(`Escalation for ${prRef}: ${evidence.blocker}`, 500),
      routeOwner: true,
      closeLink: false,
    };
  }

  if (evidence.disposition === 'approved') {
    const approverKey = (evidence.approvedBy || [])
      .map((r) => `${String(r.author || '').toLowerCase()}:${r.id ?? ''}`)
      .sort()
      .join(',');
    return {
      transitionKey: `pr:${repo.toLowerCase()}#${prNumber}:sha:${headSha}:approved:${approverKey}`,
      transitionKind: 'review_approved',
      cardId,
      runnerId,
      repo,
      prNumber,
      headSha,
      ownerAgent,
      blocker: '',
      nextAction: evidence.nextAction,
      summary: cleanText(
        `PR ${prRef}${shortSha ? ` (${shortSha})` : ''} approved. ${evidence.nextAction}`,
        500,
      ),
      routeOwner: false,
      closeLink: false,
    };
  }

  return null;
}

export class DelegatedFollowupService {
  constructor({
    store,
    github = null,
    adapters = null,
    audit = null,
    hubSlug = 'hub',
    turnLookup = null,
    onOwnerRoute = null,
    now = Date.now,
  } = {}) {
    if (!store) throw new Error('DelegatedFollowupService requires a store');
    this.store = store;
    this.github = github;
    this.adapters = adapters;
    this.audit = audit;
    this.hubSlug = String(hubSlug || 'hub');
    this.turnLookup = turnLookup; // optional async (turnId) => row (for assistant-initiated link binding)
    this.onOwnerRoute = onOwnerRoute;
    this.now = now;
  }

  async auditSafe(event, actor, subject, data) {
    if (!this.audit?.append) return;
    try {
      await this.audit.append({
        slug: this.hubSlug,
        event,
        actor: actor || 'control-api',
        subject: String(subject || ''),
        data: data || {},
      });
    } catch (err) {
      log.warn('delegated followup audit failed', { event, error: err?.message || 'unknown' });
    }
  }

  /**
   * Register/update a scoped continuity link binding an originating conversation + verified
   * principal to a card, runner, and/or PR.
   * Fail closed: never allows binding across users or hubs.
   */
  async registerLink(principal, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const allowedKeys = new Set([
      'conversationId',
      'turnId',
      'door',
      'cardId',
      'runnerId',
      'repo',
      'prNumber',
      'prUrl',
      'ownerAgent',
      'hubSlug',
      'principalSubject',
      'principalEmail',
    ]);
    for (const k of Object.keys(body)) {
      if (!allowedKeys.has(k)) throw new HttpError(400, `unexpected field ${k}`);
    }

    const requestedHub = typeof body.hubSlug === 'string' ? body.hubSlug.trim() : '';
    if (requestedHub && requestedHub !== this.hubSlug) {
      await this.auditSafe('delegated.link.refused', actorOf(principal), requestedHub, {
        reason: 'cross_hub_refused',
        requestedHub,
        hubSlug: this.hubSlug,
      });
      throw new HttpError(403, 'cross-hub continuity link is refused');
    }

    let principalSubject = '';
    let principalEmail = '';
    let principalActor = '';
    let door = typeof body.door === 'string' ? body.door.trim() : 'openwebui';
    let conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
    const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';

    if (principal?.kind === 'human') {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
        throw new HttpError(403, 'delegated continuity links require a hub-admin principal');
      }
      principalSubject = String(principal.subject || '').trim();
      principalEmail = normEmail(principal.email);
      principalActor = actorOf(principal);
      if (!principalSubject || !principalEmail) {
        throw new HttpError(403, 'verified principal subject and email are required');
      }
      if (
        (body.principalSubject && String(body.principalSubject).trim() !== principalSubject) ||
        (body.principalEmail && normEmail(body.principalEmail) !== principalEmail)
      ) {
        await this.auditSafe('delegated.link.refused', principalActor, conversationId, {
          reason: 'cross_user_refused',
        });
        throw new HttpError(403, 'cannot register continuity link for another principal');
      }
    } else if (principal?.kind === 'assistant' || principal?.kind === 'hub') {
      if (principal.kind === 'assistant' && principal.binding !== 'hub') {
        throw new HttpError(403, 'assistant principal must be bound to hub');
      }
      if (principal.kind === 'assistant' && principal.tier === 'restricted') {
        const boundRowId = String(principal.session?.rowId || principal.rowId || '').trim();
        if (!boundRowId || turnId !== boundRowId) {
          await this.auditSafe('delegated.link.refused', actorOf(principal), turnId, {
            reason: 'restricted_row_mismatch',
            rowId: boundRowId || null,
          });
          throw new HttpError(403, 'restricted assistant session may only link its own turn row');
        }
      }
      if (turnId && typeof this.turnLookup === 'function') {
        const turnRow = await this.turnLookup(turnId);
        if (!turnRow) throw new HttpError(404, 'originating turn not found');
        const env =
          typeof turnRow.envelope === 'string'
            ? JSON.parse(turnRow.envelope)
            : turnRow.envelope || {};
        principalSubject = String(turnRow.userId || '').trim();
        principalEmail = normEmail(turnRow.userName || env?.actor?.email || '');
        principalActor = env?.actor?.principal || (principalEmail ? `human:${principalEmail}` : '');
        door = turnRow.door || env?.door || door;
        conversationId = env?.conversationId || conversationId;
        if (body.principalSubject && String(body.principalSubject).trim() !== principalSubject) {
          throw new HttpError(403, 'principalSubject does not match originating turn');
        }
        if (body.principalEmail && normEmail(body.principalEmail) !== principalEmail) {
          throw new HttpError(403, 'principalEmail does not match originating turn');
        }
      } else if (principal.kind === 'hub') {
        principalSubject = String(body.principalSubject || '').trim();
        principalEmail = normEmail(body.principalEmail);
        principalActor = principalEmail ? `human:${principalEmail}` : '';
      } else {
        throw new HttpError(400, 'assistant link registration requires a valid turnId');
      }
    } else {
      throw new HttpError(403, 'principal not allowed to register continuity links');
    }

    if (!DOOR_RE.test(door)) throw new HttpError(400, 'invalid door');
    if (!conversationId || conversationId.length > 512) {
      throw new HttpError(400, 'conversationId is required');
    }
    if (!principalSubject || !principalEmail) {
      throw new HttpError(400, 'verified principal subject and email are required');
    }

    const cardId = typeof body.cardId === 'string' ? body.cardId.trim().slice(0, 128) : '';
    const runnerId = typeof body.runnerId === 'string' ? body.runnerId.trim().slice(0, 128) : '';
    let repo = typeof body.repo === 'string' ? body.repo.trim() : '';
    let prNumber = body.prNumber == null ? null : Number(body.prNumber);
    let prUrl = typeof body.prUrl === 'string' ? body.prUrl.trim() : '';
    if (prUrl) {
      const parsed = extractPrRefFromText(prUrl);
      if (!parsed) throw new HttpError(400, 'invalid prUrl');
      if (!repo) repo = parsed.repo;
      if (prNumber == null) prNumber = parsed.prNumber;
      prUrl = parsed.prUrl;
    }
    if (repo && !REPO_RE.test(repo)) throw new HttpError(400, 'invalid repo');
    if (prNumber != null && (!Number.isInteger(prNumber) || prNumber <= 0)) {
      throw new HttpError(400, 'invalid prNumber');
    }
    if (prNumber != null && !repo) throw new HttpError(400, 'repo is required with prNumber');
    if (repo && prNumber != null && !prUrl) {
      prUrl = `https://github.com/${repo}/pull/${prNumber}`;
    }
    if (!cardId && !runnerId && !prNumber) {
      throw new HttpError(400, 'at least one of cardId, runnerId, or prNumber is required');
    }
    const ownerAgent =
      typeof body.ownerAgent === 'string' && OWNER_AGENT_RE.test(body.ownerAgent.trim())
        ? body.ownerAgent.trim()
        : '';

    const link = await this.store.upsertLink({
      hubSlug: this.hubSlug,
      door,
      conversationId,
      turnId,
      principalSubject,
      principalEmail,
      principalActor,
      cardId,
      runnerId,
      repo,
      prNumber,
      prUrl,
      ownerAgent,
    });
    await this.auditSafe('delegated.link.registered', actorOf(principal), link.id, {
      linkId: link.id,
      door: link.door,
      cardId: link.cardId || null,
      runnerId: link.runnerId || null,
      repo: link.repo || null,
      prNumber: link.prNumber,
    });
    return link;
  }

  /**
   * Bind a newly created runner (and optional PR) onto existing continuity link(s) for `cardId`.
   * Never creates cross-user links.
   */
  async attachRunner({
    slug = this.hubSlug,
    cardId = '',
    runnerId = '',
    repo = '',
    prNumber = null,
    prUrl = '',
    ownerAgent = '',
  } = {}) {
    if (slug && slug !== this.hubSlug) return [];
    const byCard = cardId ? await this.store.findLinksByCard(this.hubSlug, cardId) : [];
    const updated = [];
    for (const link of byCard) {
      const next = await this.store.updateLink(link.id, {
        runnerId: runnerId || link.runnerId,
        repo: repo || link.repo,
        prNumber: prNumber ?? link.prNumber,
        prUrl: prUrl || link.prUrl,
        ownerAgent: ownerAgent || link.ownerAgent,
      });
      if (next) updated.push(next);
    }
    return updated;
  }

  /** Fresh PR state, head SHA, and latest applicable review evaluation (fail closed on missing access). */
  async evaluatePrEvidence({ repo, prNumber } = {}) {
    return resolveFreshPrEvidence({ github: this.github, repo, prNumber });
  }

  /**
   * Emit one deduplicated, authenticated follow-up event for a link.
   * Never delivers across users or hubs; falls back visibly to inbox if the door cannot push.
   */
  async emitTransition(link, transition) {
    if (
      !link ||
      !transition?.transitionKey ||
      !TRANSITION_KINDS.includes(transition.transitionKind)
    ) {
      return { emitted: false, reason: 'invalid_transition' };
    }
    if (link.hubSlug !== this.hubSlug || !link.principalSubject || !link.principalEmail) {
      await this.auditSafe('delegated.followup.refused', 'control-api', link.id || '', {
        reason: 'scope_mismatch',
        linkHubSlug: link.hubSlug || '',
        hubSlug: this.hubSlug,
      });
      return { emitted: false, refused: true, reason: 'scope_mismatch' };
    }

    const adapter =
      this.adapters && typeof this.adapters.has === 'function' && this.adapters.has(link.door)
        ? this.adapters.get(link.door)
        : null;
    const canPush = Boolean(
      adapter?.capabilities?.followup === 'push' && typeof adapter.deliverFollowup === 'function',
    );

    const recorded = await this.store.recordFollowupEvent({
      linkId: link.id,
      hubSlug: link.hubSlug,
      door: link.door,
      conversationId: link.conversationId,
      principalSubject: link.principalSubject,
      principalEmail: link.principalEmail,
      transitionKey: transition.transitionKey,
      transitionKind: transition.transitionKind,
      cardId: transition.cardId || link.cardId || '',
      runnerId: transition.runnerId || link.runnerId || '',
      repo: transition.repo || link.repo || '',
      prNumber: transition.prNumber ?? link.prNumber ?? null,
      headSha: transition.headSha || '',
      ownerAgent: transition.ownerAgent || link.ownerAgent || '',
      blocker: cleanText(transition.blocker || '', 400),
      nextAction: cleanText(transition.nextAction || '', 400),
      summary: cleanText(transition.summary || '', 500),
      deliveryMode: canPush ? 'push' : 'inbox',
      deliveryState: canPush ? 'pending' : 'inbox',
    });

    if (!recorded.inserted) {
      return { emitted: false, duplicate: true, event: recorded.event };
    }

    let event = recorded.event;
    if (canPush) {
      let pushed = false;
      try {
        const pushResult = await adapter.deliverFollowup({
          event,
          scope: {
            hubSlug: link.hubSlug,
            door: link.door,
            conversationId: link.conversationId,
            principalSubject: link.principalSubject,
            principalEmail: link.principalEmail,
          },
        });
        if (pushResult?.delivered === true) {
          pushed = true;
          event =
            (await this.store.markFollowupDelivered(event.id, {
              deliveryMode: 'push',
              deliveryState: 'pushed',
              deliveredAt: this.now(),
            })) || event;
        }
      } catch (err) {
        log.warn('delegated followup push failed; falling back to inbox', {
          linkId: link.id,
          eventId: event.id,
          door: link.door,
          error: cleanText(err?.message || 'push failed', 200),
        });
      }
      if (!pushed) {
        event =
          (await this.store.markFollowupDelivered(event.id, {
            deliveryMode: 'inbox',
            deliveryState: 'inbox',
            deliveredAt: null,
          })) || event;
      }
    }

    if (transition.routeOwner === true && typeof this.onOwnerRoute === 'function') {
      try {
        await this.onOwnerRoute({ link, transition, event });
      } catch (err) {
        log.warn('delegated followup owner route failed', {
          linkId: link.id,
          eventId: event.id,
          error: cleanText(err?.message || 'owner route failed', 200),
        });
      }
    }

    await this.auditSafe('delegated.followup.emitted', 'control-api', event.id, {
      linkId: link.id,
      transitionKind: event.transitionKind,
      transitionKey: event.transitionKey,
      deliveryMode: event.deliveryMode,
      deliveryState: event.deliveryState,
      door: event.door,
      cardId: event.cardId || null,
      runnerId: event.runnerId || null,
      repo: event.repo || null,
      prNumber: event.prNumber,
    });

    return { emitted: true, duplicate: false, event };
  }

  /** Evaluate fresh PR evidence for one link, update persisted state, and emit any material transition. */
  async evaluatePrForLink(link, { trigger = 'reconcile', precomputedEvidence = null } = {}) {
    if (!link?.repo || !link?.prNumber) {
      return { checked: false, reason: 'no_pr', emitted: false };
    }
    const evidence =
      precomputedEvidence ||
      (await this.evaluatePrEvidence({ repo: link.repo, prNumber: link.prNumber }));

    const nextLinkState =
      evidence.disposition === 'pr_merged' || evidence.disposition === 'pr_closed'
        ? 'closed'
        : link.state;

    const updatedLink =
      (await this.store.updateLink(link.id, {
        lastHeadSha: evidence.headSha || link.lastHeadSha,
        lastPrState: evidence.prState || link.lastPrState,
        lastReviewState: evidence.disposition || link.lastReviewState,
        state: nextLinkState,
        lastReconciledAt: new Date(this.now()).toISOString(),
      })) || link;

    const transition = buildPrTransition(evidence, {
      ownerAgent: updatedLink.ownerAgent,
      cardId: updatedLink.cardId,
      runnerId: updatedLink.runnerId,
    });

    if (!transition) {
      return {
        checked: true,
        trigger,
        evidence,
        emitted: false,
        duplicate: false,
      };
    }

    const out = await this.emitTransition(updatedLink, transition);
    return {
      checked: true,
      trigger,
      evidence,
      ...out,
    };
  }

  /**
   * Handle a runner terminal report (`succeeded`, `failed`, `timed-out`, `cancelled`).
   * On `succeeded` with a PR, ALWAYS resolves fresh PR evidence BEFORE allowing a
   * `waiting on reviewer` notification: if `CHANGES_REQUESTED`, closed/merged PR, or
   * missing access already exists, emits that actionable transition instead (deduped with
   * any webhook that arrived first!).
   */
  async handleRunnerReport({
    slug = this.hubSlug,
    runnerId = '',
    cardId = '',
    status = '',
    repo = '',
    pr = null,
    error = '',
  } = {}) {
    if (slug && slug !== this.hubSlug) return { matched: 0, results: [] };
    const matchedMap = new Map();
    if (runnerId) {
      for (const l of await this.store.findLinksByRunner(this.hubSlug, runnerId)) {
        matchedMap.set(l.id, l);
      }
    }
    if (cardId) {
      for (const l of await this.store.findLinksByCard(this.hubSlug, cardId)) {
        matchedMap.set(l.id, l);
      }
    }
    const prNumber = pr?.number != null ? Number(pr.number) : null;
    const prUrl = typeof pr?.url === 'string' ? pr.url : '';
    const parsedFromUrl = prUrl ? extractPrRefFromText(prUrl) : null;
    const resolvedRepo = repo || parsedFromUrl?.repo || '';
    const resolvedPrNumber = prNumber || parsedFromUrl?.prNumber || null;
    const resolvedPrUrl =
      prUrl ||
      (resolvedRepo && resolvedPrNumber
        ? `https://github.com/${resolvedRepo}/pull/${resolvedPrNumber}`
        : '');

    if (resolvedRepo && resolvedPrNumber) {
      for (const l of await this.store.findLinksByPr(resolvedRepo, resolvedPrNumber)) {
        if (l.hubSlug === this.hubSlug) matchedMap.set(l.id, l);
      }
    }

    const links = [...matchedMap.values()];
    if (!links.length) return { matched: 0, results: [] };

    let sharedEvidence = null;
    if (status === 'succeeded' && resolvedRepo && resolvedPrNumber) {
      sharedEvidence = await this.evaluatePrEvidence({
        repo: resolvedRepo,
        prNumber: resolvedPrNumber,
      });
    }

    const results = [];
    for (const rawLink of links) {
      const link =
        (await this.store.updateLink(rawLink.id, {
          runnerId: runnerId || rawLink.runnerId,
          repo: resolvedRepo || rawLink.repo,
          prNumber: resolvedPrNumber ?? rawLink.prNumber,
          prUrl: resolvedPrUrl || rawLink.prUrl,
        })) || rawLink;

      if (status === 'succeeded') {
        const effRepo = link.repo || resolvedRepo;
        const effPr = link.prNumber ?? resolvedPrNumber;
        if (effRepo && effPr) {
          const evidence =
            sharedEvidence &&
            sharedEvidence.repo.toLowerCase() === effRepo.toLowerCase() &&
            sharedEvidence.prNumber === effPr
              ? sharedEvidence
              : await this.evaluatePrEvidence({ repo: effRepo, prNumber: effPr });

          if (!evidence.allowWaitingOnReviewer) {
            const evalResult = await this.evaluatePrForLink(link, {
              trigger: 'runner_report',
              precomputedEvidence: evidence,
            });
            results.push({ linkId: link.id, ...evalResult });
            continue;
          }

          await this.store.updateLink(link.id, {
            lastHeadSha: evidence.headSha,
            lastPrState: evidence.prState,
            lastReviewState: evidence.disposition,
            lastReconciledAt: new Date(this.now()).toISOString(),
          });
          const out = await this.emitTransition(link, {
            transitionKey: `runner:${runnerId || link.runnerId || link.cardId}:succeeded:${evidence.headSha || 'pr'}`,
            transitionKind: 'runner_succeeded',
            cardId: link.cardId,
            runnerId: runnerId || link.runnerId,
            repo: effRepo,
            prNumber: effPr,
            headSha: evidence.headSha,
            ownerAgent: link.ownerAgent,
            blocker: '',
            nextAction: evidence.nextAction,
            summary: cleanText(
              `Runner succeeded and opened ${effRepo}#${effPr} (head ${evidence.headSha.slice(0, 7)}); no standing review on head yet.`,
              500,
            ),
            routeOwner: false,
          });
          results.push({ linkId: link.id, evidence, ...out });
          continue;
        }

        const out = await this.emitTransition(link, {
          transitionKey: `runner:${runnerId || link.runnerId || link.cardId}:succeeded`,
          transitionKind: 'runner_succeeded',
          cardId: link.cardId,
          runnerId: runnerId || link.runnerId,
          repo: effRepo,
          prNumber: null,
          headSha: '',
          ownerAgent: link.ownerAgent,
          blocker: '',
          nextAction: 'Inspect runner report and confirm follow-up action.',
          summary: cleanText(
            `Runner ${runnerId || ''} succeeded for card ${link.cardId || ''}.`,
            500,
          ),
          routeOwner: false,
        });
        results.push({ linkId: link.id, ...out });
        continue;
      }

      if (status === 'failed' || status === 'timed-out' || status === 'cancelled') {
        const kind =
          status === 'failed'
            ? 'runner_failed'
            : status === 'timed-out'
              ? 'runner_timed_out'
              : 'runner_cancelled';
        const errText = cleanText(error || `runner ${status}`, 300);
        const out = await this.emitTransition(link, {
          transitionKey: `runner:${runnerId || link.runnerId || link.cardId}:${status}`,
          transitionKind: kind,
          cardId: link.cardId,
          runnerId: runnerId || link.runnerId,
          repo: link.repo,
          prNumber: link.prNumber,
          headSha: link.lastHeadSha,
          ownerAgent: link.ownerAgent,
          blocker: errText,
          nextAction: `Inspect runner ${runnerId || ''} failure and decide whether to revise brief or close card.`,
          summary: cleanText(
            `Delegated runner ${runnerId || ''} ${status}${link.cardId ? ` on card ${link.cardId}` : ''}: ${errText}`,
            500,
          ),
          routeOwner: status !== 'cancelled',
        });
        results.push({ linkId: link.id, ...out });
      }
    }
    return { matched: links.length, results };
  }

  /** Handle a GitHub `pull_request_review` webhook (`submitted`, `edited`, `dismissed`). */
  async handleReviewWebhook(event) {
    if (!event?.repo || !Number.isInteger(Number(event.number))) {
      return { checked: false, woke: false, skipReason: 'invalid-event' };
    }
    const links = (await this.store.findLinksByPr(event.repo, event.number)).filter(
      (l) => l.hubSlug === this.hubSlug && l.state === 'active',
    );
    if (!links.length) {
      return { checked: true, woke: false, skipReason: 'not-linked' };
    }
    const evidence = await this.evaluatePrEvidence({
      repo: event.repo,
      prNumber: event.number,
    });
    let woke = false;
    const results = [];
    for (const link of links) {
      const r = await this.evaluatePrForLink(link, {
        trigger: 'review_webhook',
        precomputedEvidence: evidence,
      });
      if (r.emitted) woke = true;
      results.push({ linkId: link.id, ...r });
    }
    return {
      checked: true,
      woke,
      disposition: evidence.disposition,
      allowWaitingOnReviewer: evidence.allowWaitingOnReviewer,
      results,
    };
  }

  /** Handle a GitHub `pull_request` webhook (`closed`, `synchronize`, `reopened`, etc.). */
  async handlePullRequestWebhook(event) {
    if (!event?.repo || !Number.isInteger(Number(event.number))) {
      return { checked: false, woke: false, skipReason: 'invalid-event' };
    }
    const links = (await this.store.findLinksByPr(event.repo, event.number)).filter(
      (l) => l.hubSlug === this.hubSlug && l.state === 'active',
    );
    if (!links.length) {
      return { checked: true, woke: false, skipReason: 'not-linked' };
    }
    const evidence = await this.evaluatePrEvidence({
      repo: event.repo,
      prNumber: event.number,
    });
    let woke = false;
    const results = [];
    for (const link of links) {
      const r = await this.evaluatePrForLink(link, {
        trigger: 'pull_request_webhook',
        precomputedEvidence: evidence,
      });
      if (r.emitted) woke = true;
      results.push({ linkId: link.id, ...r });
    }
    return {
      checked: true,
      woke,
      disposition: evidence.disposition,
      results,
    };
  }

  /** Feed FastPath fresh PR evidence into any linked conversation(s) for `cardId`. */
  async handleCardPrEvidence({
    slug = this.hubSlug,
    cardId = '',
    prEvidence = null,
    ownerAgent = '',
  } = {}) {
    if (!prEvidence || !cardId || (slug && slug !== this.hubSlug))
      return { matched: 0, results: [] };
    const links = (await this.store.findLinksByCard(this.hubSlug, cardId)).filter(
      (l) => l.state === 'active',
    );
    if (!links.length) return { matched: 0, results: [] };
    const results = [];
    for (const rawLink of links) {
      const link =
        (await this.store.updateLink(rawLink.id, {
          repo: prEvidence.repo || rawLink.repo,
          prNumber: prEvidence.prNumber ?? rawLink.prNumber,
          prUrl: prEvidence.prUrl || rawLink.prUrl,
          ownerAgent: ownerAgent || rawLink.ownerAgent,
        })) || rawLink;
      const r = await this.evaluatePrForLink(link, {
        trigger: 'fastpath',
        precomputedEvidence: prEvidence,
      });
      results.push({ linkId: link.id, ...r });
    }
    return { matched: links.length, results };
  }

  /** Notify linked conversation(s) when pre-dispatch check catches work already shipped on `main`. */
  async handleAlreadyShipped({
    slug = this.hubSlug,
    cardId = '',
    repo = '',
    base = 'main',
    match = null,
  } = {}) {
    if (!match?.alreadyShipped || !cardId || (slug && slug !== this.hubSlug)) {
      return { matched: 0, results: [] };
    }
    const links = (await this.store.findLinksByCard(this.hubSlug, cardId)).filter(
      (l) => l.state === 'active',
    );
    const results = [];
    for (const link of links) {
      const keyTarget = match.prNumber
        ? `pr:${match.prNumber}`
        : `sha:${match.sha || match.matchedRef}`;
      const out = await this.emitTransition(link, {
        transitionKey: `already_shipped:${repo.toLowerCase()}:${base}:${keyTarget}`,
        transitionKind: 'already_shipped',
        cardId,
        repo,
        prNumber: match.prNumber || link.prNumber,
        headSha: match.sha || '',
        ownerAgent: link.ownerAgent,
        blocker: cleanText(match.reason || 'Work already shipped on main.', 300),
        nextAction: cleanText(
          `Paid dispatch skipped because ${match.matchedRef || 'this work'} already shipped on ${base}. Close or reconcile the card.`,
          400,
        ),
        summary: cleanText(
          `Skipped paid runner dispatch for card ${cardId}: ${match.reason}.`,
          500,
        ),
        routeOwner: false,
      });
      results.push({ linkId: link.id, ...out });
    }
    return { matched: links.length, results };
  }

  /**
   * Bounded reconciliation sweep over active delegated links with PRs.
   * Catches lost review / PR-closed webhooks within the reconciliation interval (default 5 min, <= 10 min).
   * Guarded against overlapping concurrent ticks.
   */
  async reconcile({
    limit = RECONCILE_DEFAULT_LIMIT,
    stalePendingMs = STALE_PENDING_FALLBACK_MS,
  } = {}) {
    if (this._reconciling) {
      return {
        skipped: 'in_flight',
        checked: 0,
        emitted: 0,
        duplicates: 0,
        closed: 0,
        escalated: 0,
        promotedPending: 0,
        errors: 0,
        results: [],
      };
    }
    this._reconciling = true;
    try {
      const promoted =
        typeof this.store.promoteStalePendingToInbox === 'function'
          ? await this.store.promoteStalePendingToInbox({
              hubSlug: this.hubSlug,
              olderThanMs: stalePendingMs,
            })
          : [];
      const links = await this.store.listActiveLinksWithPr({ hubSlug: this.hubSlug, limit });
      const summary = {
        checked: 0,
        emitted: 0,
        duplicates: 0,
        closed: 0,
        escalated: 0,
        promotedPending: promoted.length,
        errors: 0,
        results: [],
      };
      for (const link of links) {
        try {
          const res = await this.evaluatePrForLink(link, { trigger: 'reconcile' });
          summary.checked++;
          if (res.emitted) summary.emitted++;
          if (res.duplicate) summary.duplicates++;
          if (
            res.evidence?.disposition === 'pr_merged' ||
            res.evidence?.disposition === 'pr_closed'
          ) {
            summary.closed++;
          }
          if (res.evidence?.disposition === 'escalate_access') summary.escalated++;
          summary.results.push({ linkId: link.id, ...res });
        } catch (err) {
          summary.errors++;
          log.warn('delegated followup reconcile link failed', {
            linkId: link.id,
            error: cleanText(err?.message || 'reconcile error', 200),
          });
        }
      }
      return summary;
    } finally {
      this._reconciling = false;
    }
  }

  /**
   * Collect unread inbox follow-up events for a verified principal on `POST /api/hub/assistant/turns`.
   * Strictly scoped to `(this.hubSlug, door, principal.subject, principal.email)`.
   */
  async collectInboxForTurn({ door, principal, conversationId = '', limit = 20 } = {}) {
    if (
      principal?.kind !== 'human' ||
      principal.binding !== 'hub' ||
      principal.role !== 'hub-admin' ||
      !principal.subject ||
      !principal.email
    ) {
      return [];
    }
    const items = await this.store.collectInbox({
      hubSlug: this.hubSlug,
      principalSubject: String(principal.subject).trim(),
      principalEmail: normEmail(principal.email),
      door: String(door || '').trim(),
      conversationId: String(conversationId || '').trim(),
      limit,
    });
    return items.map(publicFollowupView);
  }

  /**
   * List authenticated follow-up inbox events for the caller.
   * Human hub-admins are strictly pinned to their own `(hubSlug, subject, email)`.
   * Any cross-user or cross-hub query parameter is refused with 403 and audited.
   */
  async listInbox(principal, query = {}) {
    const requestedHub = String(query.hubSlug || '').trim();
    if (requestedHub && requestedHub !== this.hubSlug) {
      await this.auditSafe('delegated.followup.refused', actorOf(principal), requestedHub, {
        reason: 'cross_hub_refused',
      });
      throw new HttpError(403, 'cross-hub follow-up access is refused');
    }

    let principalSubject = '';
    let principalEmail = '';
    if (principal?.kind === 'human') {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
        throw new HttpError(403, 'follow-up inbox requires a hub-admin principal');
      }
      principalSubject = String(principal.subject || '').trim();
      principalEmail = normEmail(principal.email);
      if (!principalSubject || !principalEmail) {
        throw new HttpError(403, 'verified principal subject and email are required');
      }
      if (
        (query.principalSubject && String(query.principalSubject).trim() !== principalSubject) ||
        (query.principalEmail && normEmail(query.principalEmail) !== principalEmail)
      ) {
        await this.auditSafe('delegated.followup.refused', actorOf(principal), principalSubject, {
          reason: 'cross_user_refused',
        });
        throw new HttpError(403, 'cannot read follow-up inbox for another principal');
      }
    } else if (principal?.kind === 'hub') {
      principalSubject = String(query.principalSubject || '').trim();
      principalEmail = normEmail(query.principalEmail);
      if (!principalSubject || !principalEmail) {
        throw new HttpError(400, 'principalSubject and principalEmail are required for hub token');
      }
    } else {
      throw new HttpError(403, 'principal cannot read follow-up inbox');
    }

    const items = await this.store.listInbox({
      hubSlug: this.hubSlug,
      principalSubject,
      principalEmail,
      door: String(query.door || '').trim(),
      conversationId: String(query.conversationId || '').trim(),
      includeCollected: query.includeCollected === true || query.includeCollected === 'true',
      limit: Math.min(Math.max(1, Number(query.limit) || 50), 200),
    });
    return {
      hubSlug: this.hubSlug,
      followups: items.map(publicFollowupView),
    };
  }

  /**
   * Acknowledge a follow-up inbox item. Strictly enforces `(hubSlug, subject, email)` ownership;
   * refuses cross-user or cross-hub attempts with 403 and audits the refusal.
   */
  async ackFollowup(principal, id, { hubSlug = '' } = {}) {
    if (hubSlug && hubSlug !== this.hubSlug) {
      await this.auditSafe('delegated.followup.refused', actorOf(principal), id, {
        reason: 'cross_hub_refused',
      });
      throw new HttpError(403, 'cross-hub follow-up ack is refused');
    }
    if (
      principal?.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub' ||
      !principal.subject ||
      !principal.email
    ) {
      throw new HttpError(403, 'follow-up acknowledgment requires the owning hub-admin principal');
    }
    const res = await this.store.ackFollowup(id, {
      hubSlug: this.hubSlug,
      principalSubject: String(principal.subject).trim(),
      principalEmail: normEmail(principal.email),
    });
    if (!res.ok) {
      if (res.reason === 'missing') throw new HttpError(404, 'follow-up event not found');
      await this.auditSafe('delegated.followup.refused', actorOf(principal), id, {
        reason: 'cross_user_or_hub_ack_refused',
      });
      throw new HttpError(403, 'follow-up event belongs to another principal or hub');
    }
    await this.auditSafe('delegated.followup.acked', actorOf(principal), res.event.id, {
      linkId: res.event.linkId,
      transitionKind: res.event.transitionKind,
    });
    return { ok: true, followup: publicFollowupView(res.event) };
  }
}

export function publicFollowupView(event) {
  return {
    id: event.id,
    linkId: event.linkId,
    door: event.door,
    conversationId: event.conversationId,
    transitionKind: event.transitionKind,
    transitionKey: event.transitionKey,
    cardId: event.cardId || null,
    runnerId: event.runnerId || null,
    repo: event.repo || null,
    prNumber: event.prNumber ?? null,
    headSha: event.headSha || null,
    ownerAgent: event.ownerAgent || null,
    blocker: event.blocker || '',
    nextAction: event.nextAction || '',
    summary: event.summary,
    deliveryMode: event.deliveryMode,
    deliveryState: event.deliveryState,
    deliveredAt: event.deliveredAt,
    ackedAt: event.ackedAt,
    createdAt: event.createdAt,
  };
}
