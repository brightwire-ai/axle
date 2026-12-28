// Landing a pull request when the base branch may have a GitHub merge queue.
// enqueuePullRequest is the queue. The REST merge stays the fallback for a
// repository whose queue is off, so a merge still lands before the queue is
// enabled. A failed merge group and a removal are errors: they do not fall
// through to a direct merge. Strict status checks are unchanged.

/** Reasons GitHub puts on RemovedFromMergeQueueEvent that are not a merge. */
export const QUEUE_REMOVAL_REASONS = Object.freeze([
  'failed_checks',
  'checks_timed_out',
  'manual',
  'merge_conflict',
  'stack_invalidated',
]);

export function queueOffMessage(branch) {
  const name = branch || 'the base branch';
  return `merge queue is not enabled on ${name}; merged directly`;
}

export function queueLookupFailedMessage(detail) {
  const why = String(detail || 'lookup failed').slice(0, 160);
  return `merge queue could not be read (${why}); merged directly`;
}

export function queueRefusalMessage(kind, { removalReason } = {}) {
  if (kind === 'merge-group-failed') {
    return 'merge group checks failed; the pull request was not merged. Fix the failing check, then enqueue again';
  }
  if (kind === 'removed') {
    const why = removalReason ? ` (${removalReason})` : '';
    return `pull request was removed from the merge queue${why}; it was not merged`;
  }
  return 'merge queue refused the pull request; it was not merged';
}

const QUEUE_REMOVAL_REASON_RE = new RegExp(`\\b(${QUEUE_REMOVAL_REASONS.join('|')})\\b`, 'i');

function extractRemovalReason(err) {
  const msg = `${err?.message || ''} ${err?.body || ''}`;
  const match = QUEUE_REMOVAL_REASON_RE.exec(msg);
  return match ? match[1].toLowerCase() : null;
}

/** Classify a GitHub error from enqueuePullRequest or the queue lookup. */
export function classifyQueueError(err) {
  const msg = `${err?.message || ''} ${err?.body || ''}`;
  if (
    /merge queue is not enabled|does not have a merge queue|merge queues? (?:is|are) (?:not enabled|disabled)|not configured to use a merge queue/i.test(
      msg,
    )
  ) {
    return 'unavailable';
  }
  if (
    /failed_checks|checks_timed_out|merge group checks failed|checks failed on the merge group|\bUNMERGEABLE\b/i.test(
      msg,
    )
  ) {
    return 'merge-group-failed';
  }
  if (
    /removed from (?:the )?(?:merge )?queue|\b(?:stack_invalidated|merge_conflict)\b/i.test(msg)
  ) {
    return 'removed';
  }
  return null;
}

/**
 * What to do with a pull request whose queue status was already read.
 * `merge` is the REST fallback. `already` reports the current position.
 * `refuse` is a failed merge group (the entry is UNMERGEABLE). `enqueue` adds it.
 * A past removal does not block a new enqueue: calling again is how the pull
 * request re-enters the queue.
 */
export function queueDecision(status) {
  if (status?.enabled !== true || status.lookupFailed) return { action: 'merge' };
  if (status.inQueue && status.state === 'UNMERGEABLE') {
    return { action: 'refuse', kind: 'merge-group-failed' };
  }
  if (status.inQueue) {
    return {
      action: 'already',
      position: status.position ?? null,
      state: status.state || null,
    };
  }
  return { action: 'enqueue' };
}

function refusalError(kind, status) {
  const err = new Error(queueRefusalMessage(kind, { removalReason: status?.removalReason }));
  err.status = 409;
  err.queue = kind;
  return err;
}

function mergedDirectly(merged, message) {
  return {
    sha: merged?.sha ?? null,
    merged: Boolean(merged?.merged),
    queued: false,
    position: null,
    state: null,
    via: 'merge',
    message: message || merged?.message || '',
  };
}

/**
 * Enqueue when the base has a merge queue. Otherwise squash-merge (or whatever
 * method the caller passed) through mergePullRequest. A client without
 * mergeOrEnqueue is treated as a repository with no queue.
 */
export async function landPullRequest(github, repo, number, opts = {}) {
  if (typeof github?.mergeOrEnqueue === 'function') {
    return github.mergeOrEnqueue(repo, number, opts);
  }
  const merged = await github.mergePullRequest(repo, number, opts);
  return mergedDirectly(merged, merged?.message || '');
}

/**
 * Apply a queue status the caller already read, or read it here. Lookup
 * failures fall back to the REST merge and say so. An UNMERGEABLE entry and an
 * enqueue error that is a failed merge group or a removal do not.
 */
export async function enqueueOrMerge(github, repo, number, opts = {}) {
  const { method = 'squash', sha, title, message, base, queueStatus } = opts;
  let status = queueStatus || null;
  if (!status) {
    try {
      status = await github.pullRequestQueue(repo, number);
    } catch (err) {
      if (classifyQueueError(err) === 'unavailable') {
        status = { enabled: false, base };
      } else {
        const merged = await github.mergePullRequest(repo, number, { method, sha, title, message });
        return mergedDirectly(merged, queueLookupFailedMessage(err.message));
      }
    }
  } else if (status.lookupFailed) {
    const merged = await github.mergePullRequest(repo, number, { method, sha, title, message });
    return mergedDirectly(merged, status.message || queueLookupFailedMessage('lookup failed'));
  }
  const branch = status.base || base;
  const decision = queueDecision(status);
  if (decision.action === 'merge') {
    const merged = await github.mergePullRequest(repo, number, { method, sha, title, message });
    return mergedDirectly(merged, queueOffMessage(branch));
  }
  if (decision.action === 'refuse') throw refusalError(decision.kind, status);
  if (decision.action === 'already') {
    return {
      sha: sha || null,
      merged: false,
      queued: true,
      position: decision.position,
      state: decision.state,
      via: 'merge-queue',
      message: `already in the merge queue at position ${decision.position}`,
    };
  }
  try {
    const enqueued = await github.enqueuePullRequest(repo, number, {
      expectedHeadOid: sha,
      pullRequestId: status.id,
    });
    return {
      sha: enqueued.sha || sha || null,
      merged: false,
      queued: true,
      position: enqueued.position ?? null,
      state: enqueued.state || null,
      estimatedTimeToMerge: enqueued.estimatedTimeToMerge ?? null,
      via: 'merge-queue',
      message: `enqueued in the merge queue at position ${enqueued.position}`,
    };
  } catch (err) {
    const kind = err.queue || classifyQueueError(err);
    if (kind === 'unavailable') {
      const merged = await github.mergePullRequest(repo, number, { method, sha, title, message });
      return mergedDirectly(merged, queueOffMessage(branch));
    }
    if (kind === 'merge-group-failed' || kind === 'removed') {
      const removalReason = extractRemovalReason(err) || status?.removalReason;
      throw refusalError(kind, { ...status, removalReason });
    }
    throw err;
  }
}
