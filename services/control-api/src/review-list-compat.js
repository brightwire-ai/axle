// Review list compatibility helpers (issue #2658).
//
// Review queues were discovered by exact list name, so renaming "Human Review" to "Admin Review"
// could make queued cards invisible. These helpers recognize both names, resolve the review lists
// of one board, classify the board, and de-duplicate review cards by card id.
//
// Invariants:
// - Pure functions: no I/O, no Planka calls, no input mutation.
// - Stable list IDs win over names: a card with a listId is matched by that id only.
// - This module NEVER creates, renames, moves, merges, or deletes a list or a card. A board with
//   both names keeps both lists; cards are de-duplicated by card id only.
// - "Needs Admin" / "Needs Human" belong to the hub tickets board decision list and are resolved
//   there, not here.
// - No authorization logic.

export const REVIEW_LIST_CANONICAL = 'Admin Review';
export const REVIEW_LIST_LEGACY = 'Human Review';
export const REVIEW_LIST_NAMES = Object.freeze([REVIEW_LIST_CANONICAL, REVIEW_LIST_LEGACY]);

const MIGRATION_ACTIONS = Object.freeze({
  legacy: 'rename-in-place',
  admin: 'none',
  mixed: 'hold-mixed',
  none: 'missing',
});

/** Trim, collapse internal whitespace, and lowercase. A non-string yields ''. */
export function normalizeListName(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

const CANONICAL_NORM = normalizeListName(REVIEW_LIST_CANONICAL);
const LEGACY_NORM = normalizeListName(REVIEW_LIST_LEGACY);

/** 'admin' for "Admin Review", 'legacy' for "Human Review", otherwise null. */
export function reviewListKind(name) {
  const norm = normalizeListName(name);
  if (norm === CANONICAL_NORM) return 'admin';
  if (norm === LEGACY_NORM) return 'legacy';
  return null;
}

/** True when `name` is Admin Review or legacy Human Review. */
export function isReviewListName(name) {
  return reviewListKind(name) !== null;
}

/**
 * Resolve a move-by-name target for a review list.
 *
 * Exact non-review names match as usual. When the caller names either review
 * list and the board has exactly one review list, resolve to that list (same
 * id). A mixed board fails closed. A missing review list is `missing`.
 */
export function resolveReviewMoveTarget(lists, requestedName) {
  const active = (Array.isArray(lists) ? lists : []).filter(
    (list) => list && (!list.type || String(list.type).toLowerCase() === 'active'),
  );
  if (isReviewListName(requestedName)) {
    const resolution = resolveReviewLists(active);
    if (resolution.lists.length === 1) return { list: resolution.lists[0] };
    if (resolution.lists.length > 1) return { error: 'ambiguous', matches: resolution.lists };
    return { error: 'missing' };
  }
  const want = normalizeListName(requestedName);
  const hit = active.find((list) => normalizeListName(list.name) === want);
  return hit ? { list: hit } : { error: 'missing' };
}

/** The board's single review list id, or null when none or mixed. */
export function singleReviewListId(lists) {
  const resolution = resolveReviewLists(lists);
  return resolution.lists.length === 1 ? resolution.lists[0].id : null;
}

function hasId(id) {
  return id !== null && id !== undefined && id !== '';
}

function idSet(ids) {
  const set = new Set();
  if (!Array.isArray(ids)) return set;
  for (const id of ids) {
    if (hasId(id)) set.add(String(id));
  }
  return set;
}

/**
 * Resolve the review lists of one board summary.
 *
 * A list is a review list when its name is a review list name, or when its id is in `knownIds`.
 * `knownIds` adds identity for a renamed list; it never hides a list that matches by name.
 * Lists keep their input order and their ids as given.
 */
export function resolveReviewLists(lists, { knownIds = [] } = {}) {
  const known = idSet(knownIds);
  const resolved = [];
  for (const list of Array.isArray(lists) ? lists : []) {
    if (!list || typeof list !== 'object' || !hasId(list.id)) continue;
    const kind = reviewListKind(list.name) || (known.has(String(list.id)) ? 'renamed' : null);
    if (kind) resolved.push({ id: list.id, name: list.name, kind });
  }

  let state = 'none';
  if (resolved.length > 1) {
    state = 'mixed';
  } else if (resolved.length === 1) {
    // A single known-id list with an unrelated name reports 'legacy': rename it in place.
    state = resolved[0].kind === 'admin' ? 'admin' : 'legacy';
  }

  const admins = resolved.filter((list) => list.kind === 'admin');
  return { state, lists: resolved, canonicalId: admins.length === 1 ? admins[0].id : null };
}

/**
 * Collect the cards of the review queue for a resolution from `resolveReviewLists`.
 *
 * A card matches by `listId`. The list name is a fallback only when `listId` is absent. Cards are
 * de-duplicated by card id (first occurrence wins) and returned as the same object references.
 * A card without an id has no identity to de-duplicate on, so it is always kept.
 */
export function collectReviewCards(cards, resolution) {
  const out = { cards: [], duplicates: 0, byList: {} };
  if (!Array.isArray(cards)) return out;

  const byId = new Map();
  const byName = new Map();
  for (const list of Array.isArray(resolution?.lists) ? resolution.lists : []) {
    if (!list || typeof list !== 'object' || !hasId(list.id)) continue;
    const key = String(list.id);
    if (!byId.has(key)) byId.set(key, key);
    const norm = normalizeListName(list.name);
    if (norm && !byName.has(norm)) byName.set(norm, key);
  }

  const seen = new Set();
  for (const card of cards) {
    if (!card || typeof card !== 'object') continue;
    const listKey =
      card.listId === null || card.listId === undefined
        ? byName.get(normalizeListName(card.list))
        : byId.get(String(card.listId));
    if (listKey === undefined) continue;
    if (hasId(card.id)) {
      const cardKey = String(card.id);
      if (seen.has(cardKey)) {
        out.duplicates += 1;
        continue;
      }
      seen.add(cardKey);
    }
    out.cards.push(card);
    out.byList[listKey] = (Object.hasOwn(out.byList, listKey) ? out.byList[listKey] : 0) + 1;
  }
  return out;
}

/**
 * Read-only migration plan for one board. It describes an action and performs none.
 *
 * - 'legacy' -> 'rename-in-place' (same list id, no card moves)
 * - 'admin'  -> 'none'
 * - 'mixed'  -> 'hold-mixed' (keep every review list; never merge or delete automatically)
 * - 'none'   -> 'missing'
 */
export function reviewListMigrationPlan(lists, { knownIds = [] } = {}) {
  const resolution = resolveReviewLists(lists, { knownIds });
  return {
    state: resolution.state,
    action: MIGRATION_ACTIONS[resolution.state],
    keepIds: resolution.lists.map((list) => list.id),
  };
}
