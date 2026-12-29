// Hub tickets Planka board setup, stable list resolution, and mirror reconciliation (issue #2403).
//
// Invariants:
// - Wire request status `needs-human` is preserved everywhere; the canonical board list name is
//   "Needs Admin" while legacy "Needs Human" and "Human Review" lists are accepted without ever
//   creating a second decision list.
// - Existing lists resolve by stable list ID first, then canonical name, then legacy alias.
// - Mirror reconciliation moves stale cards (including terminal requests still sitting in the
//   decision or open list) to their matching terminal list and creates missing mirrors idempotently.
// - Terminal history is ALWAYS preserved: this module NEVER deletes any card, list, or comment.
// - Card text is G3-compliant metadata only (ticket id, kind, urgency color, spoke, owner);
//   request summaries and customer free-text are never copied onto Planka cards.

import { log } from './log.js';

export const HUB_TICKETS_BOARD_NAME = 'Hub tickets';
export const HUB_TICKETS_PROJECT_NAME = 'Hub operations';
export const HUB_TICKETS_DECISION_LIST = 'Needs Admin';
export const HUB_TICKETS_DECISION_LIST_ALIASES = Object.freeze([
  'Needs Admin',
  'Needs Human',
  'Human Review',
  'Admin Review',
]);

export const HUB_TICKETS_LISTS = Object.freeze([
  Object.freeze({ status: 'open', name: 'Open', aliases: Object.freeze(['Open']) }),
  Object.freeze({
    status: 'needs-human',
    name: HUB_TICKETS_DECISION_LIST,
    aliases: HUB_TICKETS_DECISION_LIST_ALIASES,
  }),
  Object.freeze({ status: 'approved', name: 'Approved', aliases: Object.freeze(['Approved']) }),
  Object.freeze({ status: 'applied', name: 'Applied', aliases: Object.freeze(['Applied']) }),
  Object.freeze({ status: 'closed', name: 'Closed', aliases: Object.freeze(['Closed']) }),
  Object.freeze({ status: 'rejected', name: 'Rejected', aliases: Object.freeze(['Rejected']) }),
  Object.freeze({ status: 'cancelled', name: 'Cancelled', aliases: Object.freeze(['Cancelled']) }),
]);

export const ACTIVE_REQUEST_STATUSES = Object.freeze(new Set(['open', 'needs-human', 'approved']));
export const TERMINAL_REQUEST_STATUSES = Object.freeze(
  new Set(['applied', 'closed', 'rejected', 'cancelled']),
);

const ARCHIVED_PREFIX_RE = /^\[archived\b/i;
const CARD_NAME_ID_RE = /^([A-Za-z0-9][A-Za-z0-9_-]{3,79})(?:\s*[·|—–-]\s*|\s|$)/;
const DESC_TICKET_ID_RE = /^ticket_id\s*:\s*([A-Za-z0-9][A-Za-z0-9_-]{3,79})\s*$/im;
const URGENCY_COLORS = new Set(['red', 'yellow', 'green']);

function normName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

const TERMINAL_FALLBACK_NAMES = Object.freeze(['done', 'closed', 'completed', 'resolved']);

function isEligibleTargetList(list, { allowClosedType = false } = {}) {
  if (!list?.id) return false;
  if (ARCHIVED_PREFIX_RE.test(String(list.name || '').trim())) return false;
  const type = String(list.type || '')
    .trim()
    .toLowerCase();
  if (!type || type === 'active') return true;
  if (allowClosedType && type === 'closed') return true;
  return false;
}

function isClosedListType(list) {
  return (
    String(list?.type || '')
      .trim()
      .toLowerCase() === 'closed'
  );
}

/** Prefer active lists before Planka closed-type lists when both match. */
function findMatchingList(eligible, predicate) {
  return (
    eligible.find((l) => !isClosedListType(l) && predicate(l)) ||
    eligible.find((l) => isClosedListType(l) && predicate(l)) ||
    null
  );
}

function configuredListId(listIds, status) {
  if (!listIds || typeof listIds !== 'object') return '';
  if (listIds[status] != null && String(listIds[status]).trim()) {
    return String(listIds[status]).trim();
  }
  if (status === 'needs-human' && listIds.needsHuman != null && String(listIds.needsHuman).trim()) {
    return String(listIds.needsHuman).trim();
  }
  return '';
}

/**
 * Resolve one Hub tickets status list from board lists:
 *   1. Stable list ID (highest priority; survives list renames)
 *   2. Canonical list name (case-insensitive trimmed; e.g. "Needs Admin")
 *   3. Legacy alias (case-insensitive trimmed; e.g. "Needs Human", "Human Review")
 *   4. Terminal fallback ("Done" / "Closed" / "Completed" / "Resolved") for terminal statuses
 *
 * Open/decision/approved lists require active Planka list types; terminal target lists also
 * accept Planka `type: 'closed'` lists (preferring active lists when both exist).
 */
export function resolveHubTicketList(lists, status, { listIds = {} } = {}) {
  const spec = HUB_TICKETS_LISTS.find((entry) => entry.status === status);
  if (!spec) return null;
  const isTerminal = TERMINAL_REQUEST_STATUSES.has(status);
  const eligible = (Array.isArray(lists) ? lists : []).filter((l) =>
    isEligibleTargetList(l, { allowClosedType: isTerminal }),
  );

  const stableId = configuredListId(listIds, status);
  if (stableId) {
    const byId = eligible.find((l) => String(l.id) === stableId);
    if (byId) return { list: byId, resolvedBy: 'id' };
  }

  const canonical = normName(spec.name);
  const byCanonical = findMatchingList(eligible, (l) => normName(l.name) === canonical);
  if (byCanonical) return { list: byCanonical, resolvedBy: 'name' };

  for (const alias of spec.aliases) {
    const normAlias = normName(alias);
    if (normAlias === canonical) continue;
    const byAlias = findMatchingList(eligible, (l) => normName(l.name) === normAlias);
    if (byAlias) return { list: byAlias, resolvedBy: 'legacy-alias' };
  }

  if (isTerminal) {
    for (const fallback of TERMINAL_FALLBACK_NAMES) {
      const hit = findMatchingList(eligible, (l) => normName(l.name) === fallback);
      if (hit) return { list: hit, resolvedBy: 'terminal-fallback' };
    }
  }

  return null;
}

/**
 * Resolve every Hub tickets status list on a board without creating duplicates.
 * Returns { byStatus, missing, listIds } where listIds maps status -> stable list id.
 */
export function resolveHubTicketsBoardLists(lists, { listIds = {} } = {}) {
  const byStatus = {};
  const resolvedIds = {};
  const missing = [];
  for (const spec of HUB_TICKETS_LISTS) {
    const hit = resolveHubTicketList(lists, spec.status, { listIds });
    if (hit) {
      byStatus[spec.status] = hit;
      resolvedIds[spec.status] = String(hit.list.id);
    } else {
      missing.push(spec);
    }
  }
  return { byStatus, missing, listIds: resolvedIds };
}

/** Extract the exact Control API request ID from a Hub tickets mirror card, or null. */
export function extractTicketIdFromCard(card) {
  if (!card || typeof card !== 'object') return null;
  const descMatch = DESC_TICKET_ID_RE.exec(String(card.description || ''));
  if (descMatch) return descMatch[1];
  const nameMatch = CARD_NAME_ID_RE.exec(String(card.name || '').trim());
  if (nameMatch) return nameMatch[1];
  return null;
}

function safeMeta(value, fallback = 'none') {
  const clean = String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return clean || fallback;
}

/**
 * Format a G3-compliant, secret-free mirror card for a Control API request.
 * Never copies `summary` or free-text payload fields onto Planka.
 */
export function formatHubTicketCard(request) {
  const id = safeMeta(request?.id, 'unknown');
  const kind = safeMeta(request?.kind, 'support');
  const rawUrgency = String(request?.payload?.urgency || '')
    .trim()
    .toLowerCase();
  const color = URGENCY_COLORS.has(rawUrgency) ? rawUrgency : 'none';
  const spoke = safeMeta(request?.slug, 'unknown');
  const owner = safeMeta(request?.payload?.owner || request?.requester, 'unknown');
  const status = safeMeta(request?.status, 'open');
  const name = `${id} · ${kind} · ${color} · ${spoke}`.slice(0, 200);
  const description = [
    `ticket_id: ${id}`,
    `kind: ${kind}`,
    `urgency: ${color}`,
    `spoke: ${spoke}`,
    `owner: ${owner}`,
    `status: ${status}`,
  ].join('\n');
  return { name, description };
}

function boardListsOf(summary) {
  if (Array.isArray(summary?.lists)) return summary.lists;
  if (Array.isArray(summary?.included?.lists)) return summary.included.lists;
  return [];
}

function boardCardsOf(summary) {
  if (Array.isArray(summary?.cards)) return summary.cards;
  if (Array.isArray(summary?.included?.cards)) return summary.included.cards;
  return [];
}

function cardListIdOf(card, lists) {
  if (card?.listId != null && String(card.listId).trim()) return String(card.listId).trim();
  const listName = normName(card?.list);
  if (!listName) return '';
  const hit = findMatchingList(
    lists.filter((l) => isEligibleTargetList(l, { allowClosedType: true })),
    (l) => normName(l.name) === listName,
  );
  return hit ? String(hit.id) : '';
}

function isExcluded(request, excludeIds, excludeSlugs) {
  const id = String(request?.id || '');
  const slug = String(request?.slug || '');
  if (Array.isArray(excludeIds) && excludeIds.some((p) => p && id.startsWith(p))) return true;
  if (Array.isArray(excludeSlugs) && excludeSlugs.includes(slug)) return true;
  return false;
}

/**
 * Pure mirror reconciliation planner.
 *
 * - Resolves board lists by stable ID first, then canonical ("Needs Admin") or legacy
 *   ("Needs Human" / "Human Review") name — never planning duplicate lists.
 * - Detects stale mirrors (including terminal requests still sitting in Needs Admin / Needs Human
 *   / Open) and plans non-destructive moves to their matching list, preserving terminal history.
 * - Detects missing mirrors for active/parked requests and plans idempotent creation.
 * - Never plans card deletion.
 */
export async function planHubTicketsMirrorSync({
  requests = [],
  boardSummary = null,
  listIds = {},
  excludeIds = [],
  excludeSlugs = [],
  lookupRequest = null,
} = {}) {
  const lists = boardListsOf(boardSummary);
  const cards = boardCardsOf(boardSummary);
  const resolved = resolveHubTicketsBoardLists(lists, { listIds });

  const nonTerminalListIds = new Set(
    ['open', 'needs-human', 'approved']
      .map((status) => resolved.byStatus[status]?.list?.id)
      .filter(Boolean)
      .map(String),
  );

  const byTicketId = new Map();
  for (const r of Array.isArray(requests) ? requests : []) {
    if (r?.id) byTicketId.set(String(r.id), r);
  }

  const cardsByTicketId = new Map();
  const duplicateMirrors = [];
  for (const card of cards) {
    const ticketId = extractTicketIdFromCard(card);
    if (!ticketId) continue;
    const list = cardsByTicketId.get(ticketId) || [];
    list.push(card);
    cardsByTicketId.set(ticketId, list);
  }

  const moves = [];
  const creates = [];
  const skipped = [];

  // 1. Reconcile existing mirror cards (stale mirrors, including terminal requests in open/decision lists).
  for (const [ticketId, matchedCards] of cardsByTicketId.entries()) {
    if (matchedCards.length > 1) {
      duplicateMirrors.push({ ticketId, cardIds: matchedCards.map((c) => String(c.id)) });
    }
    const card = matchedCards[0];
    const currentListId = cardListIdOf(card, lists);
    let req = byTicketId.get(ticketId) || null;
    if (!req && nonTerminalListIds.has(currentListId) && typeof lookupRequest === 'function') {
      try {
        req = await lookupRequest(ticketId);
      } catch (err) {
        log.warn('hub tickets mirror lookup failed', { ticketId, error: err.message });
      }
    }
    if (!req) continue;
    if (req.kind === 'site-publish' || isExcluded(req, excludeIds, excludeSlugs)) continue;
    const targetHit = resolved.byStatus[req.status];
    if (!targetHit) {
      skipped.push({ ticketId, status: req.status, reason: 'missing_target_list' });
      continue;
    }
    const targetListId = String(targetHit.list.id);
    if (currentListId && currentListId !== targetListId) {
      moves.push({
        action: 'move',
        cardId: String(card.id),
        ticketId,
        status: req.status,
        terminal: TERMINAL_REQUEST_STATUSES.has(req.status),
        fromListId: currentListId,
        toListId: targetListId,
        toListName: targetHit.list.name,
        resolvedBy: targetHit.resolvedBy,
      });
    }
  }

  // 2. Reconcile missing mirrors for active/parked requests (never duplicate an existing card).
  for (const req of Array.isArray(requests) ? requests : []) {
    if (!req?.id) continue;
    if (!ACTIVE_REQUEST_STATUSES.has(req.status)) continue;
    if (req.kind === 'site-publish' || isExcluded(req, excludeIds, excludeSlugs)) continue;
    if (cardsByTicketId.has(String(req.id))) continue;
    const targetHit = resolved.byStatus[req.status];
    if (!targetHit) {
      skipped.push({ ticketId: String(req.id), status: req.status, reason: 'missing_target_list' });
      continue;
    }
    const formatted = formatHubTicketCard(req);
    creates.push({
      action: 'create',
      ticketId: String(req.id),
      status: req.status,
      listId: String(targetHit.list.id),
      listName: targetHit.list.name,
      resolvedBy: targetHit.resolvedBy,
      name: formatted.name,
      description: formatted.description,
    });
  }

  return {
    resolved,
    moves,
    creates,
    skipped,
    duplicateMirrors,
  };
}

/**
 * Ensure all Hub tickets board lists exist using canonical names ("Needs Admin" for needs-human).
 * Existing lists resolved by stable ID, canonical name, or legacy alias ("Needs Human", "Human Review")
 * are reused as-is — NEVER creating a second decision list.
 */
export async function ensureHubTicketsBoardLists({
  gateway,
  slug = 'hub',
  boardId,
  lists = [],
  listIds = {},
}) {
  const existing = [...(Array.isArray(lists) ? lists : [])];
  const initial = resolveHubTicketsBoardLists(existing, { listIds });
  const created = [];
  if (!initial.missing.length) {
    return { lists: existing, resolved: initial, created };
  }
  let maxPos = existing.reduce((acc, l) => {
    const p = Number(l?.position);
    return Number.isFinite(p) && p > acc ? p : acc;
  }, 0);
  for (const spec of initial.missing) {
    maxPos += 65536;
    const res = await gateway.call(slug, 'planka_create_list', {
      boardId: String(boardId),
      name: spec.name,
      position: maxPos,
    });
    const item = res?.item || res || {};
    const newList = {
      id: String(item.id || ''),
      name: String(item.name || spec.name),
      type: item.type || 'active',
      position: item.position ?? maxPos,
    };
    if (newList.id) existing.push(newList);
    created.push({ status: spec.status, id: newList.id, name: newList.name });
  }
  return {
    lists: existing,
    resolved: resolveHubTicketsBoardLists(existing, { listIds }),
    created,
  };
}

/**
 * Reconciler for a deployment's Hub tickets Planka board.
 * Non-destructive: only creates truly missing lists/cards and moves stale cards by stable list ID.
 */
export class HubTicketsBoardReconciler {
  constructor({
    gateway,
    requests,
    audit = null,
    slug = 'hub',
    boardId = '',
    listIds = {},
    ensureLists = false,
    excludeIds = [],
    excludeSlugs = [],
    maxActions = 25,
    needsAdmin = null,
  }) {
    this.gateway = gateway;
    this.requests = requests;
    this.audit = audit;
    this.slug = slug || 'hub';
    this.boardId = String(boardId || '').trim();
    this.listIds = { ...(listIds || {}) };
    this.ensureLists = ensureLists === true;
    this.excludeIds = Array.isArray(excludeIds) ? excludeIds : [];
    this.excludeSlugs = Array.isArray(excludeSlugs) ? excludeSlugs : [];
    this.maxActions = Math.max(1, Number(maxActions) || 25);
    this.needsAdmin = needsAdmin;
  }

  get enabled() {
    return Boolean(this.gateway && this.requests && this.boardId);
  }

  async reconcile({ requests: providedRequests = null, ensureLists = this.ensureLists } = {}) {
    if (!this.enabled) return { skipped: true };
    const summary = await this.gateway.call(this.slug, 'planka_board_summary', {
      boardId: this.boardId,
    });
    let lists = boardListsOf(summary);
    const createdLists = [];
    if (ensureLists) {
      const ensured = await ensureHubTicketsBoardLists({
        gateway: this.gateway,
        slug: this.slug,
        boardId: this.boardId,
        lists,
        listIds: this.listIds,
      });
      lists = ensured.lists;
      createdLists.push(...ensured.created);
    }

    const activeRequests =
      providedRequests ||
      (await this.requests.list({
        status: ['open', 'needs-human', 'approved'],
        limit: 500,
        order: 'oldest',
      }));

    const plan = await planHubTicketsMirrorSync({
      requests: activeRequests,
      boardSummary: { ...summary, lists },
      listIds: this.listIds,
      excludeIds: this.excludeIds,
      excludeSlugs: this.excludeSlugs,
      lookupRequest: (ticketId) => this.requests.get(ticketId),
    });

    // Remember resolved stable list IDs across passes in-process.
    for (const [status, id] of Object.entries(plan.resolved.listIds)) {
      if (id && !this.listIds[status]) this.listIds[status] = id;
    }

    let moved = 0;
    let created = 0;
    let budget = this.maxActions;

    for (const move of plan.moves) {
      if (budget <= 0) break;
      await this.gateway.call(this.slug, 'planka_move_card', {
        cardId: move.cardId,
        listId: move.toListId,
      });
      moved += 1;
      budget -= 1;
    }

    for (const item of plan.creates) {
      if (budget <= 0) break;
      await this.gateway.call(this.slug, 'planka_create_card', {
        listId: item.listId,
        name: item.name,
        description: item.description,
      });
      created += 1;
      budget -= 1;
    }

    const out = {
      boardId: this.boardId,
      listIds: plan.resolved.listIds,
      decisionList: plan.resolved.byStatus['needs-human']
        ? {
            id: String(plan.resolved.byStatus['needs-human'].list.id),
            name: plan.resolved.byStatus['needs-human'].list.name,
            resolvedBy: plan.resolved.byStatus['needs-human'].resolvedBy,
          }
        : null,
      createdLists: createdLists.length,
      moved,
      created,
      skipped: plan.skipped.length,
      duplicateMirrors: plan.duplicateMirrors.length,
    };

    if (moved || created || createdLists.length) {
      await this.audit?.append?.({
        slug: this.slug,
        event: 'hub_tickets_board.reconciled',
        actor: 'control-api',
        subject: this.boardId,
        data: out,
      });
      log.info('hub tickets board reconciled', out);
    }

    if (this.needsAdmin && typeof this.needsAdmin.handleBoardCards === 'function') {
      try {
        out.needsAdminCards = await this.needsAdmin.handleBoardCards({
          slug: this.slug,
          boardId: this.boardId,
          summary: { ...summary, lists },
          trigger: 'sweep',
        });
      } catch (err) {
        log.warn('hub tickets board needs-admin card sweep failed', {
          boardId: this.boardId,
          error: err.message,
        });
      }
    }

    return out;
  }
}
