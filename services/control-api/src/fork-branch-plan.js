// Pure planner for the branch a card dispatch lands on when the card may be a fix fork.
//
// A branch is bound to one card. A fix fork is a different card id than its parent, so it cannot land on
// the parent's branch while a runner row binds that branch to the parent. The planner picks the fork's own
// branch in that case and tells the caller to drop the requested branch and the requested pull request.
// It never relaxes the one-branch-per-card rule. No I/O, and the input is not mutated.

/**
 * The trimmed string, or null when it is not a string or is blank. Used for branch names and reasons
 * so surrounding whitespace never hides a binding and non-strings are ignored.
 */
function str(value) {
  if (typeof value !== 'string') return null;
  return value.trim() || null;
}

/**
 * The trimmed string id, or null when blank or non-finite. Finite numbers are accepted because card
 * and pull request ids are sometimes numeric.
 */
function idText(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  return str(value);
}

/**
 * `card/<cardId>-<slug>`: the same rule as `cardBranch` in runners.js, kept local so this module loads
 * without the runner store. The test pins both to the same output.
 */
export function forkCardBranch(cardId, title) {
  let slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  slug = slug.slice(0, 48).replace(/-+$/g, '') || 'work';
  return `card/${String(cardId).slice(0, 32)}-${slug}`;
}

function refuse(reason, conflictCardId = null) {
  return { decision: 'refuse', branch: null, omitRequestedBranch: false, conflictCardId, reason };
}

/**
 * The branch a card dispatch should use, or a refusal that matches the 409 of `resolveBranch`.
 *
 * Fix-fork fallback applies only when `parentCardId` differs from `cardId` and `forkReason` is
 * `'fix'`. Non-fix parented cards keep the standard one-branch-per-card refusal.
 *
 * `omitRequestedBranch: true` means the caller drops both the requested branch and the requested pull
 * request and dispatches on `branch` alone; it is always `false` on refusal. A non-blank
 * `prHeadBranch` is a requested head even without `requestedPr`, so it always takes part in the
 * binding and mismatch checks. `reason` carries only card ids and branch names, never card titles or
 * pull request identifiers.
 *
 * @param {{
 *   cardId: string|number,
 *   title?: string,
 *   parentCardId?: string|number|null,
 *   forkReason?: string|null,
 *   requestedBranch?: string|null,
 *   requestedPr?: string|number|null,
 *   prHeadBranch?: string|null,
 *   bindings?: { branch: string, cardId: string|number|null }[],
 *   priorBranchForCard?: string|null,
 * }} input
 * @returns {{
 *   decision: 'own-branch'|'reuse-same-card'|'explicit-branch'|'refuse',
 *   branch: string|null,
 *   omitRequestedBranch: boolean,
 *   conflictCardId: string|null,
 *   reason: string,
 * }}
 */
export function planForkBranch(input) {
  const src = input && typeof input === 'object' ? input : {};
  const cardId = idText(src.cardId);
  if (!cardId) return refuse('card id is required');

  const requestedBranch = str(src.requestedBranch);
  const requestedPr = idText(src.requestedPr);
  const prHeadBranch = str(src.prHeadBranch);
  if (requestedPr && !prHeadBranch) {
    return refuse(
      'requested pull request has no known head branch; resolve the head before dispatch',
    );
  }

  const bindings = Array.isArray(src.bindings) ? src.bindings : [];
  /** The card id of the first binding that ties `branch` to a card other than this one, or null. */
  const boundTo = (branch) => {
    for (const row of bindings) {
      if (!row || typeof row !== 'object') continue;
      if (str(row.branch) !== branch) continue;
      const owner = idText(row.cardId);
      if (owner && owner !== cardId) return owner;
    }
    return null;
  };

  const parentCardId = idText(src.parentCardId);
  const forkReason = str(src.forkReason);
  const isFixFork = Boolean(parentCardId) && parentCardId !== cardId && forkReason === 'fix';
  const priorBranch = str(src.priorBranchForCard);

  const requested = [];
  for (const branch of [requestedBranch, prHeadBranch]) {
    if (branch && !requested.includes(branch)) requested.push(branch);
  }
  let conflictBranch = null;
  let conflictCardId = null;
  for (const branch of requested) {
    const owner = boundTo(branch);
    if (owner) {
      conflictBranch = branch;
      conflictCardId = owner;
      break;
    }
  }

  if (conflictCardId && !isFixFork) {
    return refuse(`branch ${conflictBranch} is bound to card ${conflictCardId}`, conflictCardId);
  }

  if (conflictCardId || requested.length === 0) {
    const omit = Boolean(conflictCardId);
    const branch = priorBranch || forkCardBranch(cardId, src.title);
    const owner = boundTo(branch);
    if (owner) return refuse(`branch ${branch} is bound to card ${owner}`, owner);
    if (omit) {
      return {
        decision: 'own-branch',
        branch,
        omitRequestedBranch: true,
        conflictCardId,
        reason: `branch ${conflictBranch} is bound to card ${conflictCardId}; fork card ${cardId} uses its own branch ${branch}`,
      };
    }
    if (isFixFork) {
      return {
        decision: 'own-branch',
        branch,
        omitRequestedBranch: false,
        conflictCardId: null,
        reason: `fork card ${cardId} uses its own branch ${branch}`,
      };
    }
    if (priorBranch) {
      return {
        decision: 'reuse-same-card',
        branch,
        omitRequestedBranch: false,
        conflictCardId: null,
        reason: `card ${cardId} reuses its branch ${branch}`,
      };
    }
    return {
      decision: 'own-branch',
      branch,
      omitRequestedBranch: false,
      conflictCardId: null,
      reason: `card ${cardId} uses its own branch ${branch}`,
    };
  }

  if (requested.length > 1) {
    return refuse(
      `requested branch ${requestedBranch} differs from pull request head ${prHeadBranch}; request one branch`,
    );
  }

  return {
    decision: 'explicit-branch',
    branch: requested[0],
    omitRequestedBranch: false,
    conflictCardId: null,
    reason: `branch ${requested[0]} is not bound to another card`,
  };
}
