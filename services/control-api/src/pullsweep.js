// Cross-repository open pull request overview for the hub project sweep
// (GET /api/repos/pulls-overview, Axle MCP repos_pulls_overview). Read-only: it classifies, it never
// merges, closes, or updates. Every suggestion is a proposal; the merge gate stays assertCanMerge on
// POST /api/repos/:repo/pulls/:number/merge, recomputed from the head at merge time.
//
// Pull request titles and bodies are untrusted. Bodies are read only to find an explicit
// "supersedes #N" reference and are not returned.

export const OVERVIEW_DEFAULT_STALE_DAYS = 14;
export const OVERVIEW_MAX_STALE_DAYS = 365;
export const OVERVIEW_MAX_PULLS = 300;
export const OVERVIEW_MAX_DETAIL = 150;
export const OVERVIEW_PAGES_PER_REPO = 5;

export const PULL_BUCKETS = Object.freeze([
  'draft',
  'conflicted',
  'failing',
  'pending',
  'behind',
  'ready',
  'unknown',
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const AGENT_CLASSES = new Set(['green', 'a']);
const HUMAN_CLASSES = new Set(['b', 'core']);
const SUPERSEDES_RE =
  /\b(?:supersedes|supersede|superseding|replaces|replacing)\s*:?\s+(?:[\w.-]+\/[\w.-]+)?#(\d{1,7})\b|\b(?:supersedes|supersede|superseding|replaces|replacing)\s*:?\s+https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,7})\b/gi;

/** Whole days between an ISO time and now; null when the time is missing or invalid. */
export function daysSince(iso, nowMs) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.floor((nowMs - t) / DAY_MS));
}

export function validateStaleDays(value) {
  if (value == null || value === '') return OVERVIEW_DEFAULT_STALE_DAYS;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > OVERVIEW_MAX_STALE_DAYS) {
    const err = new Error(`stale_days must be an integer from 1 to ${OVERVIEW_MAX_STALE_DAYS}`);
    err.status = 400;
    throw err;
  }
  return n;
}

/** Title key for duplicate detection: case, spacing, a trailing (#123), and a [WIP]/Draft: prefix do not count. */
export function titleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\(#\d+\)\s*$/, '')
    .replace(/^\s*(?:\[wip\]|wip:|draft:|\[draft\])\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** PR numbers a body or title says it supersedes, in this repository. */
export function supersedesRefs(text, repo) {
  const out = new Set();
  const s = String(text || '');
  for (const m of s.matchAll(SUPERSEDES_RE)) {
    if (m[1]) out.add(Number(m[1]));
    else if (m[2] && m[3] && m[2].toLowerCase() === String(repo || '').toLowerCase())
      out.add(Number(m[3]));
  }
  return out;
}

/**
 * Superseded candidates within one repository. `pulls` are open PRs of that repo with number,
 * title, body, createdAt. Returns Map(number -> {by, reason}). An explicit "supersedes #N" in a
 * newer PR wins; otherwise the older of two PRs with the same title key is the candidate.
 */
export function supersededCandidates(repo, pulls) {
  const out = new Map();
  const byNumber = new Map(pulls.map((pr) => [pr.number, pr]));
  for (const pr of pulls) {
    for (const n of supersedesRefs(`${pr.title || ''}\n${pr.body || ''}`, repo)) {
      if (n === pr.number || !byNumber.has(n) || out.has(n)) continue;
      out.set(n, { by: pr.number, reason: 'explicit' });
    }
  }
  const groups = new Map();
  for (const pr of pulls) {
    const key = titleKey(pr.title);
    if (!key) continue;
    const list = groups.get(key) || [];
    list.push(pr);
    groups.set(key, list);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort(
      (a, b) =>
        (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0) ||
        b.number - a.number,
    );
    const newest = sorted[0];
    for (const older of sorted.slice(1)) {
      if (!out.has(older.number))
        out.set(older.number, { by: newest.number, reason: 'same-title' });
    }
  }
  return out;
}

/** One bucket per PR, in this order: draft, conflicted, failing, pending, behind, ready, unknown. */
export function pullBucket({ draft, mergeable, mergeableState, checks }) {
  const state = String(mergeableState || '').toLowerCase();
  if (draft) return 'draft';
  if (state === 'dirty' || (mergeable === false && state !== 'behind')) return 'conflicted';
  if (checks && checks.failed > 0) return 'failing';
  if (checks && checks.pending > 0) return 'pending';
  if (state === 'behind') return 'behind';
  if (checks && checks.total > 0) return 'ready';
  return 'unknown';
}

/**
 * Who can merge a ready or behind PR under policies/merge-classes.yaml as it reads now:
 *   agent        green or class a with a hub-reviewer or reserved-human approval (repos_pull_merge by a hub agent)
 *   needs-review green or class a without that approval
 *   hub-admin    class b or core: the hub-admin human session decides
 * null when the PR is not mergeable yet or the class could not be read.
 */
export function mergePathOf({ bucket, mergeClass, approvals }) {
  if (bucket !== 'ready' && bucket !== 'behind') return null;
  if (!mergeClass) return null;
  if (HUMAN_CLASSES.has(mergeClass)) return 'hub-admin';
  if (AGENT_CLASSES.has(mergeClass))
    return approvals && (approvals.reviewer || approvals.human) ? 'agent' : 'needs-review';
  return null;
}

/** A proposal for the sweep summary. Nothing here is executed by the Control API. */
export function suggestFor({ bucket, stale, supersededBy, mergePath }) {
  if (supersededBy != null) return 'close-superseded';
  if (stale && ['draft', 'conflicted', 'failing', 'unknown'].includes(bucket)) return 'close-stale';
  if (bucket === 'ready') {
    if (mergePath === 'agent') return 'merge';
    if (mergePath === 'hub-admin') return 'hub-admin-decision';
    if (mergePath === 'needs-review') return 'request-review';
    return 'inspect';
  }
  if (bucket === 'behind') return 'update-branch';
  if (bucket === 'conflicted') return 'rebase-or-close';
  if (bucket === 'failing') return 'fix-or-close';
  if (bucket === 'pending') return 'wait';
  if (bucket === 'draft') return 'ask-owner';
  return 'inspect';
}

/** Approvals that count for the merge gate: not the author, APPROVED, from a reviewer or a reserved human. */
export function approvalsOf(reviews, author, { reviewerLogins = [], humanLogins = [] } = {}) {
  const reviewers = new Set(reviewerLogins);
  const humans = new Set(humanLogins);
  const approved = (Array.isArray(reviews) ? reviews : []).filter(
    (r) => String(r?.state || '').toUpperCase() === 'APPROVED' && r.author && r.author !== author,
  );
  return {
    reviewer: approved.some((r) => reviewers.has(r.author)),
    human: approved.some((r) => humans.has(r.author)),
  };
}

/** Counts for the summary line. */
export function overviewCounts(rows) {
  const byBucket = Object.fromEntries(PULL_BUCKETS.map((b) => [b, 0]));
  const bySuggest = {};
  const byMergePath = {};
  let stale = 0;
  let superseded = 0;
  for (const row of rows) {
    byBucket[row.bucket] = (byBucket[row.bucket] || 0) + 1;
    bySuggest[row.suggest] = (bySuggest[row.suggest] || 0) + 1;
    if (row.mergePath) byMergePath[row.mergePath] = (byMergePath[row.mergePath] || 0) + 1;
    if (row.stale) stale += 1;
    if (row.supersededBy != null) superseded += 1;
  }
  return { open: rows.length, byBucket, bySuggest, byMergePath, stale, superseded };
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
