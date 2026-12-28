// Secure software factory phase 4 (F1). A hub runner pull request merges only
// when three facts are true of one sha: the required checks concluded success, the
// work-topology reviewer approved that sha, and the approval of record the
// governance policy names for the changed paths exists. The reviewer fact is a
// GitHub approval of that sha and the Control API's own approve row for it.
// GitHub's commit_id moves when the base is merged; the row's head_sha does not.
//
// Q11, read 2026-12-02 from GitHubClient.commitChecks: the aggregate a caller
// sees today treats a completed check run of success, neutral, or skipped as
// passed (failed is not incremented). cancelled increments failed. A missing
// list is total 0, which auto-merge does not refuse. This module is the
// stricter rule, used only when requireIndependentVerification is on. Flag off
// does not call it. markReady is not this gate.

import { inferModelFamily } from './tenant-review-independence.js';

export const INDEPENDENT_REVIEW_CONTEXT = 'axle/independent-review';

const NOT_SUCCESS = new Set(['skipped', 'neutral', 'cancelled', 'missing']);

function label(outcome) {
  return `${outcome.name}=${outcome.state}`;
}

/**
 * Only success counts when `required` is absent, not an array, or empty.
 * skipped, neutral, cancelled, and a missing list do not. pending is its own
 * kind so the caller can keep waiting. A non-empty `required` list instead
 * demands each named context exist and be success; any other outcome may be
 * success, skipped, or neutral. Without `outcomes` (a test double that only
 * has the aggregate), skipped and neutral are invisible and a non-empty clean
 * aggregate passes. Production commitChecks always sets outcomes.
 */
export function independentCheckGap(checks, { required } = {}) {
  if (!checks || checks.unavailable) {
    return { ok: false, kind: 'missing', reason: 'required checks missing on the head sha' };
  }
  const outcomes = Array.isArray(checks.outcomes) ? checks.outcomes : null;
  if (!outcomes) {
    if (!checks.total) {
      return { ok: false, kind: 'missing', reason: 'required checks missing on the head sha' };
    }
    if (checks.pending > 0) {
      return { ok: false, kind: 'pending', reason: 'checks still pending on the head sha' };
    }
    if (checks.failed > 0) {
      return { ok: false, kind: 'failed', reason: 'checks failed on the head sha' };
    }
    return { ok: true, kind: 'success' };
  }
  const pending = outcomes.filter((o) => o.state === 'pending');
  if (pending.length) {
    return {
      ok: false,
      kind: 'pending',
      reason: `checks still pending on the head sha (${pending.map(label).slice(0, 12).join(', ')})`,
      names: pending.map((o) => o.name),
    };
  }
  const requiredNames = Array.isArray(required) && required.length ? new Set(required) : null;
  if (requiredNames) {
    for (const name of required) {
      if (!outcomes.some((o) => o.name === name)) {
        return {
          ok: false,
          kind: 'missing',
          reason: `required check missing on the head sha (${name})`,
        };
      }
    }
  } else if (!outcomes.length) {
    return { ok: false, kind: 'missing', reason: 'required checks missing on the head sha' };
  }
  const bad = outcomes.filter((o) => {
    if (!requiredNames) return o.state !== 'success';
    if (requiredNames.has(o.name)) return o.state !== 'success';
    return o.state !== 'success' && o.state !== 'skipped' && o.state !== 'neutral';
  });
  if (!bad.length) return { ok: true, kind: 'success' };
  const kind = bad.some(
    (o) => !NOT_SUCCESS.has(o.state) || (requiredNames != null && !requiredNames.has(o.name)),
  )
    ? 'failed'
    : 'not-success';
  const detail = bad.map(label).slice(0, 12).join(', ');
  const reason =
    kind === 'failed'
      ? `checks failed on the head sha (${detail})`
      : `required checks did not conclude success on the head sha (${detail})`;
  return { ok: false, kind, reason, names: bad.map((o) => o.name) };
}

const sameSha = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/**
 * Standing APPROVED or CHANGES_REQUESTED for the named logins on exactly `sha`.
 * A review with no commit id is not this sha. A later review by the same
 * login supersedes the earlier one. DISMISSED pops the state it voids.
 * Returns { ok, login } and never a reason.
 */
export function standingApproval(reviews, sha, logins) {
  const wanted = new Set((Array.isArray(logins) ? logins : []).map(String).filter(Boolean));
  if (!sha || !wanted.size) return { ok: false, login: null };
  const onSha = (Array.isArray(reviews) ? reviews : []).filter((r) => {
    if (!r?.author || !wanted.has(r.author)) return false;
    if (String(r.state || '').toUpperCase() === 'PENDING') return false;
    return r.commitId != null && sameSha(r.commitId, sha);
  });
  const ordered = [...onSha].sort(
    (a, b) =>
      (Date.parse(a.submittedAt) || 0) - (Date.parse(b.submittedAt) || 0) ||
      Number(a.id || 0) - Number(b.id || 0),
  );
  const history = new Map();
  for (const r of ordered) {
    const state = String(r.state || '').toUpperCase();
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') {
      if (!history.has(r.author)) history.set(r.author, []);
      history.get(r.author).push(state);
    } else if (state === 'DISMISSED') {
      history.get(r.author)?.pop();
    }
  }
  for (const [login, states] of history) {
    if (states.at(-1) === 'APPROVED') return { ok: true, login };
  }
  return { ok: false, login: null };
}

/**
 * A hub review row whose verdict is approve for exactly `sha`. A tenant row does not
 * count. GitHub can retarget commit_id; this row stays on the commit that was read.
 * When a non-empty `model` is recorded on the row, fail closed on unknown or matching
 * model families. Empty/whitespace `model` (from Postgres `NOT NULL DEFAULT ''` on
 * legacy/modelless rows) preserves backward-compatible hub approval behavior.
 */
function recordedHeadApproval(rows, sha, { hubSlug = 'hub' } = {}) {
  if (!sha) return { ok: false, reason: 'head sha is missing' };
  const hub = String(hubSlug || '');
  const matching = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row) return false;
    if (String(row.verdict || '').toLowerCase() !== 'approve') return false;
    if (row.status != null && String(row.status).toLowerCase() !== 'approved') return false;
    if (String(row.slug || '') !== hub) return false;
    return sameSha(row.headSha, sha);
  });
  if (!matching.length) {
    return { ok: false, reason: 'reviewer has no recorded approval of the head sha' };
  }
  let failureReason = 'reviewer has no recorded approval of the head sha';
  for (const row of matching) {
    const modelStr = typeof row.model === 'string' ? row.model.trim() : '';
    if (modelStr) {
      const reviewerFamily = inferModelFamily(modelStr);
      if (!reviewerFamily) {
        failureReason = 'reviewer model family is unknown on the head sha';
        continue;
      }
      if (
        row.coderIsLlm === true &&
        (row.coderControlPlaneUnknown === true ||
          !Array.isArray(row.coderFamilies) ||
          !row.coderFamilies.length)
      ) {
        failureReason = 'coder model family is unknown on the head sha';
        continue;
      }
      if (Array.isArray(row.coderFamilies) && row.coderFamilies.includes(reviewerFamily)) {
        failureReason = `reviewer model family (${reviewerFamily}) matches coder model family`;
        continue;
      }
    }
    return { ok: true, reason: null };
  }
  return { ok: false, reason: failureReason };
}

/**
 * The work-topology reviewer approved this head sha. An approval on another sha
 * does not. When `recordedApprovals` is passed, a GitHub approval of this sha is
 * not enough: the Control API row must be an approve of the same sha.
 */
export function reviewerApprovedSha(
  reviews,
  sha,
  reviewerLogins,
  { recordedApprovals, hubSlug = 'hub' } = {},
) {
  const logins = (Array.isArray(reviewerLogins) ? reviewerLogins : []).map(String).filter(Boolean);
  if (!sha) return { ok: false, kind: 'review', reason: 'head sha is missing' };
  if (!logins.length) {
    return {
      ok: false,
      kind: 'review',
      reason: 'work-topology reviewer identity is not configured',
    };
  }
  const hit = standingApproval(reviews, sha, logins);
  if (hit.ok) {
    if (recordedApprovals !== undefined) {
      const recorded = recordedHeadApproval(recordedApprovals, sha, { hubSlug });
      if (!recorded.ok) {
        return {
          ok: false,
          kind: 'review',
          reason: recorded.reason,
        };
      }
    }
    return { ok: true, kind: 'review', login: hit.login };
  }
  const stale = (Array.isArray(reviews) ? reviews : []).some((r) => {
    if (!r?.author || !logins.includes(r.author)) return false;
    if (String(r.state || '').toUpperCase() !== 'APPROVED') return false;
    return r.commitId != null && !sameSha(r.commitId, sha);
  });
  return {
    ok: false,
    kind: 'review',
    reason: stale
      ? 'reviewer approved a different sha'
      : 'work-topology reviewer has not approved the head sha',
  };
}

/**
 * The approval of record for the merge class, on this sha.
 * Green and class a: the hub reviewer, or a reserved human.
 * Class b and core: a reserved human. A hub-admin session is that human when
 * the policy grants mergeWithoutApproval. The reviewer is not the record for
 * a red class.
 */
export function approvalOfRecordPresent({
  mergeClass,
  reviews,
  sha,
  reviewerLogins,
  humanLogins,
  callerKind,
  hubAdminMergeWithoutApproval = false,
}) {
  const cls = mergeClass || 'b';
  const agent = cls === 'green' || cls === 'a';
  if (
    callerKind === 'human' &&
    hubAdminMergeWithoutApproval === true &&
    (agent || cls === 'b' || cls === 'core')
  ) {
    return { ok: true, kind: 'approval', approval: 'hub-admin' };
  }
  const human = standingApproval(reviews, sha, humanLogins);
  if (agent) {
    const reviewer = standingApproval(reviews, sha, reviewerLogins);
    if (reviewer.ok || human.ok) {
      return {
        ok: true,
        kind: 'approval',
        approval: reviewer.ok ? 'reviewer' : 'human',
      };
    }
    return {
      ok: false,
      kind: 'approval',
      reason: `approval of record for class ${cls} is missing on the head sha`,
    };
  }
  if (callerKind === 'assistant') {
    return {
      ok: false,
      kind: 'approval',
      reason: `class ${cls} is reserved for a human approval of record; assistant accounts do not merge it`,
    };
  }
  if (human.ok) return { ok: true, kind: 'approval', approval: 'human' };
  return {
    ok: false,
    kind: 'approval',
    reason: `approval of record for class ${cls} is a human approval on the head sha`,
  };
}

/** First failing F1 condition, or { ok: true, approval }. */
export function independentMergeGap({
  checks,
  reviews,
  sha,
  mergeClass,
  reviewerLogins,
  humanLogins,
  callerKind,
  hubAdminMergeWithoutApproval = false,
  requiredChecks,
  recordedApprovals = [],
  hubSlug = 'hub',
}) {
  const check = independentCheckGap(checks, { required: requiredChecks });
  if (!check.ok) return check;
  const approved = reviewerApprovedSha(reviews, sha, reviewerLogins, {
    recordedApprovals,
    hubSlug,
  });
  if (!approved.ok) return approved;
  const record = approvalOfRecordPresent({
    mergeClass,
    reviews,
    sha,
    reviewerLogins,
    humanLogins,
    callerKind,
    hubAdminMergeWithoutApproval,
  });
  if (!record.ok) return record;
  return { ok: true, kind: 'success', approval: record.approval };
}

/**
 * True when a commit list shows runner work. A verified merge GitHub itself
 * made from the base (two or more parents, committer login web-flow) does not
 * count. 250 or more commits may be an incomplete list and count as present.
 */
export function runnerCommitPresent(commits, { botLogin, runnerAuthor } = {}) {
  if (commits.length >= 250) return true;
  const same = (left, right) =>
    typeof left === 'string' &&
    typeof right === 'string' &&
    left.toLowerCase() === right.toLowerCase();
  const name = runnerAuthor?.name;
  const email = runnerAuthor?.email;
  for (const commit of commits) {
    if (
      commit.parents >= 2 &&
      same(commit.committerLogin, 'web-flow') &&
      commit.verified === true
    ) {
      continue;
    }
    if (botLogin && (same(commit.authorLogin, botLogin) || same(commit.committerLogin, botLogin))) {
      return true;
    }
    if (name && (same(commit.authorName, name) || same(commit.committerName, name))) {
      return true;
    }
    if (email && (same(commit.authorEmail, email) || same(commit.committerEmail, email))) {
      return true;
    }
  }
  return false;
}
