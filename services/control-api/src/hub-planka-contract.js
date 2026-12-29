// Hub Planka tools on the Axle MCP edge (docs/runbooks/axle-mcp-hub-planka.md).
// Names match services/mcp/planka/tools.yaml, and so do tiers except for a
// `composed` tool. The only import is node:crypto, so mcp-axle can copy this
// file into its image.
//
// Destructive tools (every planka_delete_*) stay in the matrix and are never
// advertised or forwarded: the governed gateway answers approval_required for
// that tier, and this edge does not mint an approval record (Casey,
// 2026-10-08: Planka deletes stay approval-gated).
//
// planka_archive_board is `composed` here: the edge never forwards it. It
// checks HUB_PLANKA_ARCHIVE_RULES against planka_board_summary, then sends the
// write-tier planka_rename_board as the bound hub admin. Nothing is deleted,
// and a rename undoes it. The gateway's own planka_archive_board stays
// destructive for agents.
//
// planka_list_admin_review (and legacy alias planka_list_human_review) is
// `edgeOnly`: mcp-planka has no such tool. The edge reads planka_board_summary
// per allowlisted board and keeps the cards on Admin Review and legacy Human
// Review lists, deduplicated by card id.
//
// Human-driven writes are attributed to the Keycloak hub admin, not the hub
// tenant API key. The assistant shares that person's Keycloak subject and
// email. humanPlankaKeyId(email) is the Secret Manager suffix the
// human-admins hook mints and mcp-planka loads. The shared key
// int--planka--<slug>--API_KEY stays on non-attribution reads (the sweep and
// this edge's allowlist checks). Spoke principals are outside this contract.

import { createHash } from 'node:crypto';
import {
  collectReviewCards,
  isHumanOnlyGate,
  isNeedsAdminLabel,
  isReviewStateStatus,
  normalizeListName,
  REVIEW_LIST_CANONICAL,
  REVIEW_LIST_LEGACY,
  REVIEW_LIST_NAMES,
  resolveReviewLists,
  reviewListKind,
} from './review-list-compat.js';

export const HUB_PLANKA_POLICY_VERSION = '2026-10-08';

export const DEFAULT_HUB_PLANKA_PROJECTS = Object.freeze(['Axle platform', 'Hub operations']);

/** OIDC clients accepted on POST /api/hub/planka. Token exchange remints azp as the edge client (mcp-axle), including for a self-registered public client. Do not add dynamic client ids here. */
export const HUB_PLANKA_CLIENTS = Object.freeze(['claude-code', 'codex', 'cursor', 'mcp-axle']);

const id = (required = true) => ({ type: 'string', pattern: '^[0-9]{1,32}$', required });
const str = (maxLength, required = false) => ({ type: 'string', maxLength, required });
const bool = (required = false) => ({ type: 'boolean', required });
const num = (required = false) => ({ type: 'number', required });

const EPIC = {
  type: 'object',
  properties: {
    archetype: str(80),
    risk_class: str(40),
    owner: str(80),
    reviewer: str(80),
    contributors: { type: 'array', items: str(80), maxItems: 20 },
    human: str(80),
    origin: str(200),
    estimate_usd: num(),
    cap_usd: num(),
    topology: str(80),
    prd: str(200),
    plan: str(200),
  },
};

const CADENCE = {
  type: 'object',
  properties: {
    owner: str(80),
    weekly_capacity: { type: 'integer', minimum: 1, maximum: 1000 },
    publish_rules: str(500),
    due_date_rule: str(200),
  },
};

export const HUB_PLANKA_TOOLS = Object.freeze([
  {
    name: 'planka_card_event_visibility',
    tier: 'read',
    scope: 'cardId',
    edgeOnly: true,
    description:
      'Read all pending and claimed card-event ids across responders and editor provenance since a decision comment id or timestamp. Non-complete visibility or insufficient/unauthorized provenance refuses dependent moves. Does not grant mutation authority.',
    args: { cardId: id(), decisionAnchor: str(120, true) },
  },
  {
    name: 'planka_status',
    tier: 'read',
    scope: 'none',
    description:
      "Hub Planka status for the hub tenant: configured, upstream write flag, and this edge's flags. No keys and no API URL.",
    args: {},
  },
  {
    name: 'planka_list_projects',
    tier: 'read',
    scope: 'projects',
    description:
      'Projects on hub Planka limited to the allowlist (Axle platform and Hub operations by default).',
    args: {},
  },
  {
    name: 'planka_list_boards',
    tier: 'read',
    scope: 'projectId',
    description: 'Boards of an allowlisted hub project.',
    args: { projectId: id() },
  },
  {
    name: 'planka_list_cards',
    tier: 'read',
    scope: 'boardId',
    description: 'Lists and cards on an allowlisted hub board, optionally one list.',
    args: { boardId: id(), listId: id(false) },
  },
  {
    name: 'planka_get_card',
    tier: 'read',
    scope: 'cardId',
    description: 'One card on an allowlisted hub board.',
    args: { cardId: id() },
  },
  {
    name: 'planka_list_lists',
    tier: 'read',
    scope: 'boardId',
    description: 'Lists of an allowlisted hub board in position order.',
    args: { boardId: id() },
  },
  {
    name: 'planka_list_labels',
    tier: 'read',
    scope: 'boardId',
    description: 'Labels of an allowlisted hub board.',
    args: { boardId: id() },
  },
  {
    name: 'planka_list_comments',
    tier: 'read',
    scope: 'cardId',
    description: 'Comments of a card on an allowlisted hub board, oldest first.',
    args: { cardId: id(), all: bool(), limit: { type: 'integer', minimum: 1, maximum: 200 } },
  },
  {
    name: 'planka_list_card_actions',
    tier: 'read',
    scope: 'cardId',
    description:
      'Read complete paginated card activity editor history without action data or card text.',
    args: { cardId: id() },
  },
  {
    name: 'planka_board_summary',
    tier: 'read',
    scope: 'boardId',
    description:
      'Compact board state, including parsed card-state.v1 on each card. Descriptions and comment texts are omitted.',
    args: { boardId: id(), withComments: bool() },
  },
  {
    name: 'planka_search_cards',
    tier: 'read',
    scope: 'search',
    description:
      'Cards whose name or description contains text, on one allowlisted board or project.',
    args: {
      query: str(200, true),
      boardId: id(false),
      projectId: id(false),
      listName: str(120),
      limit: { type: 'integer', minimum: 1, maximum: 200 },
    },
    requireOneOf: ['boardId', 'projectId'],
  },
  {
    name: 'planka_list_mentions',
    tier: 'read',
    scope: 'mentions',
    description:
      "Notifications kept only when the card is on an allowlisted board. Default: the hub Planka API user's. forMe: the calling hub admin's own, read with their per-person key. unanswered (needs forMe): drop a mention when that person commented on the card after it; each row gets answered true, false, or null when the binding has no plankaUserId.",
    args: {
      unreadOnly: bool(),
      since: str(40),
      types: { type: 'array', items: str(40), maxItems: 8 },
      forMe: bool(),
      unanswered: bool(),
    },
  },
  {
    name: 'planka_list_admin_review',
    tier: 'read',
    scope: 'human-review',
    edgeOnly: true,
    description:
      'Every card on an Admin Review (or legacy Human Review) list across the allowlisted hub boards (or one project), deduplicated by cardId, oldest change first: board, listId, list, listKind, labels, assignees, idle days, the card-state.v1 status and owner, hold (human or return), additive reviewTarget (human, admin, or return), and the EPIC status. Archived boards are skipped. No descriptions or comment texts. withComments adds the last comment shape (one request per card, slow on many boards). Read-only.',
    args: {
      projectId: id(false),
      minDays: { type: 'integer', minimum: 0, maximum: 365 },
      withComments: bool(),
      limit: { type: 'integer', minimum: 1, maximum: 300 },
    },
  },
  {
    name: 'planka_list_human_review',
    tier: 'read',
    scope: 'human-review',
    edgeOnly: true,
    description:
      'Legacy alias for planka_list_admin_review. Every card on an Admin Review or legacy Human Review list across the allowlisted hub boards (or one project), deduplicated by cardId, oldest change first: board, listId, list, listKind, labels, assignees, idle days, the card-state.v1 status and owner, hold (human or return), additive reviewTarget (human, admin, or return), and the EPIC status. Archived boards are skipped. No descriptions or comment texts. withComments adds the last comment shape (one request per card, slow on many boards). Read-only.',
    args: {
      projectId: id(false),
      minDays: { type: 'integer', minimum: 0, maximum: 365 },
      withComments: bool(),
      limit: { type: 'integer', minimum: 1, maximum: 300 },
    },
  },
  {
    name: 'planka_list_board_members',
    tier: 'read',
    scope: 'boardId',
    description: 'Members of an allowlisted hub board and their editor or viewer role.',
    args: { boardId: id() },
  },
  {
    name: 'planka_create_card',
    tier: 'write',
    scope: 'listId',
    description: 'Create a card in a list on an allowlisted hub board.',
    args: { listId: id(), name: str(200, true), description: str(20000), idempotencyKey: str(200) },
  },
  {
    name: 'planka_update_card',
    tier: 'write',
    scope: 'cardId',
    description: "Update a card's name, description, or position on an allowlisted hub board.",
    args: { cardId: id(), name: str(200), description: str(20000), position: num() },
    requireOneOf: ['name', 'description', 'position'],
  },
  {
    name: 'planka_move_card',
    tier: 'write',
    scope: 'cardId',
    description: 'Move a card to a list by name or id on an allowlisted hub board.',
    args: { cardId: id(), listName: str(120), listId: id(false), position: num() },
    requireOneOf: ['listName', 'listId'],
  },
  {
    name: 'planka_create_comment',
    tier: 'write',
    scope: 'cardId',
    description: 'Comment on a card on an allowlisted hub board.',
    args: { cardId: id(), text: str(20000, true) },
  },
  {
    name: 'planka_add_label',
    tier: 'write',
    scope: 'cardId',
    description: 'Attach a label by name on an allowlisted hub board.',
    args: { cardId: id(), label: str(120, true), color: str(40) },
  },
  {
    name: 'planka_remove_label',
    tier: 'write',
    scope: 'cardId',
    description: 'Detach a label by name on an allowlisted hub board.',
    args: { cardId: id(), label: str(120, true) },
  },
  {
    name: 'planka_set_due_date',
    tier: 'write',
    scope: 'cardId',
    description: 'Set, complete, or clear a card due date on an allowlisted hub board.',
    args: {
      cardId: id(),
      dueDate: { type: 'string', maxLength: 40, nullable: true },
      isDueCompleted: bool(),
    },
    requireOneOf: ['dueDate', 'isDueCompleted'],
  },
  {
    name: 'planka_assign_member',
    tier: 'write',
    scope: 'cardId',
    description: 'Assign or remove a person by username or display name. Email is refused.',
    args: { cardId: id(), user: str(120, true), remove: bool() },
  },
  {
    name: 'planka_add_checklist_item',
    tier: 'write',
    scope: 'cardId',
    description: 'Append a checklist item on an allowlisted hub card.',
    args: { cardId: id(), name: str(500, true), checklist: str(120) },
  },
  {
    name: 'planka_set_checklist_item',
    tier: 'write',
    scope: 'cardId',
    description:
      'Tick or untick a checklist item. cardId is required on this edge so the project can be checked.',
    args: { cardId: id(), taskId: id(false), name: str(500), isCompleted: bool(true) },
  },
  {
    name: 'planka_create_board_from_template',
    tier: 'write',
    scope: 'template',
    description:
      'Create a board-conventions board in an allowlisted hub project (project or workflow).',
    args: {
      projectId: id(false),
      project: str(120),
      name: str(200, true),
      kind: { type: 'string', enum: ['project', 'workflow'], required: true },
      epic: EPIC,
      cadence: CADENCE,
      members: { type: 'array', items: str(80), maxItems: 20 },
      position: num(),
    },
    requireExactlyOneOf: ['projectId', 'project'],
  },
  {
    name: 'planka_rename_board',
    tier: 'write',
    scope: 'boardId',
    description: 'Rename a board on an allowlisted hub project.',
    args: { boardId: id(), name: str(200, true) },
  },
  {
    name: 'planka_create_project',
    tier: 'write',
    scope: 'createProject',
    description:
      'Create a hub Planka project. The name must be on the hub project allowlist. type defaults to shared.',
    args: {
      name: str(200, true),
      description: str(2000),
      type: { type: 'string', enum: ['shared', 'private'] },
    },
  },
  {
    name: 'planka_update_project',
    tier: 'write',
    scope: 'projectId',
    description:
      'Rename an allowlisted hub project (the new name must also be allowlisted) or replace its description.',
    args: { projectId: id(), name: str(200), description: str(2000) },
    requireOneOf: ['name', 'description'],
  },
  {
    name: 'planka_create_board',
    tier: 'write',
    scope: 'template',
    description:
      'Create an empty board in an allowlisted hub project. Adds main, engineering and reviewer as editors when those users exist.',
    args: {
      projectId: id(false),
      project: str(120),
      name: str(200, true),
      members: { type: 'array', items: str(80), maxItems: 20 },
      position: num(),
    },
    requireExactlyOneOf: ['projectId', 'project'],
  },
  {
    name: 'planka_create_list',
    tier: 'write',
    scope: 'boardId',
    description:
      'Create an active list on an allowlisted hub board, after the last list unless position is given.',
    args: { boardId: id(), name: str(128, true), position: { type: 'number', minimum: 0 } },
  },
  {
    name: 'planka_update_list',
    tier: 'write',
    scope: 'listId',
    description:
      'Rename or reposition a list on an allowlisted hub board. Never moves it to another board.',
    args: { listId: id(), name: str(128), position: { type: 'number', minimum: 0 } },
    requireOneOf: ['name', 'position'],
  },
  {
    name: 'planka_archive_list',
    tier: 'write',
    scope: 'listId',
    description:
      'Archive an empty list on an allowlisted hub board: closed, renamed [ARCHIVED yyyy-mm-dd] and moved last. Never deletes; refuses while it holds cards.',
    args: { listId: id() },
  },
  {
    name: 'planka_create_label',
    tier: 'write',
    scope: 'boardId',
    description: 'Create a label on an allowlisted hub board. color is a Planka palette name.',
    args: { boardId: id(), name: str(120, true), color: str(40, true), position: num() },
  },
  {
    name: 'planka_update_label',
    tier: 'write',
    scope: 'boardId',
    description:
      'Rename a label, change its color, or move it on an allowlisted hub board. boardId confirms the label is on that board.',
    args: { boardId: id(), labelId: id(), name: str(120), color: str(40), position: num() },
    requireOneOf: ['name', 'color', 'position'],
  },
  {
    name: 'planka_add_board_member',
    tier: 'write',
    scope: 'boardId',
    description:
      'Add a member to an allowlisted hub board or change their role. role is editor or viewer. user is a username or display name, never an email.',
    args: {
      boardId: id(),
      user: str(120, true),
      role: { type: 'string', enum: ['editor', 'viewer'] },
    },
  },
  {
    name: 'planka_remove_board_member',
    tier: 'write',
    scope: 'boardId',
    description:
      'Remove a member from an allowlisted hub board. user is a username or display name, never an email. Does not delete the user.',
    args: { boardId: id(), user: str(120, true) },
  },
  {
    name: 'planka_add_project_manager',
    tier: 'write',
    scope: 'template',
    description:
      'Make a person a manager of an allowlisted hub project. Does not change their global Planka role.',
    args: { projectId: id(false), project: str(120), user: str(120, true) },
    requireExactlyOneOf: ['projectId', 'project'],
  },
  {
    name: 'planka_remove_project_manager',
    tier: 'write',
    scope: 'template',
    description:
      'Remove a manager from an allowlisted hub project. Does not delete the user or their board memberships.',
    args: { projectId: id(false), project: str(120), user: str(120, true) },
    requireExactlyOneOf: ['projectId', 'project'],
  },
  {
    name: 'deploy_seed_board',
    tier: 'write',
    scope: 'deploy-seed',
    description:
      'Seed a customer-install board from an install profile (azure-customer or gcp-hub). Reuses boardId or a board named Install · <customer> in projectId, then adds phase lists, cards, checklists, and owner labels. Idempotent via a deploy-key marker on each card. dryRun returns the plan and writes nothing, including when writes are disabled.',
    args: {
      customer: str(80, true),
      profile: str(41, true),
      projectId: id(false),
      boardId: id(false),
      dryRun: bool(),
    },
  },
  {
    name: 'planka_archive_board',
    tier: 'write',
    scope: 'boardId',
    composed: 'planka_rename_board',
    description:
      'Archive an allowlisted hub board without deleting anything: the edge checks one archive rule against the board, then renames it `[ARCHIVED yyyy-mm-dd] <name>` as you. reason is epic_done (EPIC `## STATE` status done, closed, cancelled, or superseded), all_cards_done (every card is on a Done-type list), idle (no card changed for idleDays, at least 30), or superseded (supersededBy names the allowlisted board that replaces it). dryRun true checks the rule and changes nothing. Undo with planka_rename_board to previousName. Hub-admin human session only; audited with the reason.',
    args: {
      boardId: id(),
      reason: {
        type: 'string',
        enum: ['epic_done', 'all_cards_done', 'idle', 'superseded'],
        required: true,
      },
      supersededBy: id(false),
      idleDays: { type: 'integer', minimum: 30, maximum: 365 },
      dryRun: bool(),
    },
  },
  {
    name: 'planka_delete_card',
    tier: 'destructive',
    scope: 'cardId',
    description:
      'Withheld on Axle MCP. Delete stays on the governed gateway, which requires an approval record.',
    args: { cardId: id() },
  },
  {
    name: 'planka_delete_list',
    tier: 'destructive',
    scope: 'listId',
    description:
      'Withheld on Axle MCP. Delete stays on the governed gateway, which requires an approval record.',
    args: { listId: id() },
  },
  {
    name: 'planka_delete_label',
    tier: 'destructive',
    scope: 'boardId',
    description:
      'Withheld on Axle MCP. Delete stays on the governed gateway, which requires an approval record.',
    args: { boardId: id(), labelId: id() },
  },
  {
    name: 'planka_delete_board',
    tier: 'destructive',
    scope: 'boardId',
    description:
      'Withheld on Axle MCP. Delete stays on the governed gateway, which requires an approval record.',
    args: { boardId: id() },
  },
  {
    name: 'planka_delete_project',
    tier: 'destructive',
    scope: 'projectId',
    description:
      'Withheld on Axle MCP. Delete stays on the governed gateway, which requires an approval record.',
    args: { projectId: id() },
  },
]);

const BY_NAME = new Map(HUB_PLANKA_TOOLS.map((tool) => [tool.name, tool]));

/** Archive rules planka_archive_board checks on the edge. */
export const HUB_PLANKA_ARCHIVE_RULES = Object.freeze({
  minIdleDays: 30,
  epicTerminalStatuses: Object.freeze(['done', 'closed', 'cancelled', 'canceled', 'superseded']),
  doneListPattern:
    '^(?:\\[archived[^\\]]*\\]\\s*)?(?:done|closed|complete|completed|shipped|released|archive|archived)\\b',
  archivedPrefixPattern: '^\\[ARCHIVED \\d{4}-\\d{2}-\\d{2}\\]',
});

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Decide one archive reason against a planka_board_summary document. Pure.
 * Returns { eligible, reason, why, evidence }. `supersededBy` is checked by the caller (allowlist).
 */
export function archiveEligibility(
  summary,
  { reason, idleDays, supersededBy } = {},
  nowMs = Date.now(),
) {
  const rules = HUB_PLANKA_ARCHIVE_RULES;
  const cards = Array.isArray(summary?.cards) ? summary.cards : [];
  const doneRe = new RegExp(rules.doneListPattern, 'i');
  const doneCards = cards.filter((card) => doneRe.test(String(card?.list || ''))).length;
  let last = null;
  for (const card of cards) {
    for (const at of [card?.updatedAt, card?.createdAt]) {
      const t = Date.parse(String(at || ''));
      if (Number.isFinite(t) && (last == null || t > last)) last = t;
    }
  }
  const epicStatus =
    summary?.epic?.state?.status == null ? null : String(summary.epic.state.status).toLowerCase();
  const evidence = {
    cards: cards.length,
    doneCards,
    epicStatus,
    lastActivityAt: last == null ? null : new Date(last).toISOString(),
    idleDays: last == null ? null : Math.floor((nowMs - last) / DAY_MS),
  };
  const out = (eligible, why) => ({ eligible, reason, why, evidence });
  if (reason === 'epic_done') {
    if (!epicStatus) return out(false, 'the board has no EPIC card with a card-state.v1 status');
    if (!rules.epicTerminalStatuses.includes(epicStatus))
      return out(
        false,
        `the EPIC status is ${epicStatus}, not one of ${rules.epicTerminalStatuses.join(', ')}`,
      );
    return out(true, `the EPIC status is ${epicStatus}`);
  }
  if (reason === 'all_cards_done') {
    if (!cards.length)
      return out(false, 'the board has no cards; use idle or superseded, or rename it by hand');
    if (doneCards !== cards.length)
      return out(
        false,
        `${cards.length - doneCards} of ${cards.length} cards are not on a Done-type list`,
      );
    return out(true, `all ${cards.length} cards are on a Done-type list`);
  }
  if (reason === 'idle') {
    const need = Math.max(
      rules.minIdleDays,
      Number.isInteger(idleDays) ? idleDays : rules.minIdleDays,
    );
    evidence.thresholdDays = need;
    if (!cards.length || evidence.idleDays == null)
      return out(
        false,
        'the board has no card activity to measure; use superseded, or rename it by hand',
      );
    if (evidence.idleDays < need)
      return out(false, `the last card change was ${evidence.idleDays} days ago, under ${need}`);
    return out(true, `no card changed for ${evidence.idleDays} days (threshold ${need})`);
  }
  if (reason === 'superseded') {
    if (!supersededBy)
      return out(false, 'superseded needs supersededBy, the board that replaces this one');
    return out(true, `superseded by board ${supersededBy}`);
  }
  return out(false, 'unknown reason');
}

/** Canonical board-conventions review list name. */
export const HUB_PLANKA_ADMIN_REVIEW_LIST = REVIEW_LIST_CANONICAL;
/** Legacy board-conventions review list name kept for backward compatibility. */
export const HUB_PLANKA_HUMAN_REVIEW_LIST = REVIEW_LIST_LEGACY;
export const HUB_PLANKA_REVIEW_LISTS = REVIEW_LIST_NAMES;

/**
 * Target reviewer for a review-list card (`'human'`, `'admin'`, or `'return'`).
 * Explicit human-only gates (`owner_type: 'human'`, `human-only`, `protected`, `core-approval`,
 * `hard-limit`, `site-publish`) always return `'human'`. Routine review statuses (`admin-review`,
 * `human-review`, `needs-admin`, `needs-human`, `human`) or labels (`needs-admin`, `needs-human`)
 * return `'admin'`. Everything else returns `'return'`.
 */
export function humanReviewTarget(card) {
  const state =
    card?.state && typeof card.state === 'object' && !Array.isArray(card.state) ? card.state : null;
  if (isHumanOnlyGate(card, state)) return 'human';
  if (!state || !Object.keys(state).length) return 'return';
  const labeled = (Array.isArray(card.labels) ? card.labels : []).some((label) =>
    isNeedsAdminLabel(label),
  );
  if (isReviewStateStatus(state.status) || labeled) return 'admin';
  return 'return';
}

/**
 * Same rule as review-hold.js `reviewDisposition`. Preserves `'human' | 'return'` return values
 * while recognizing both canonical (`admin-review` / `needs-admin`) and legacy (`human-review` /
 * `needs-human`) holds and explicit human-only gates.
 */
export function humanReviewHold(card) {
  return humanReviewTarget(card) === 'return' ? 'return' : 'human';
}

const STATE_KEYS = ['card', 'status', 'owner', 'owner_type', 'parent', 'origin', 'human'];

/**
 * Admin Review / legacy Human Review cards of one planka_board_summary, deduplicated by cardId,
 * with idle days from the card's last change. Only short card-state.v1 fields are kept. Pure.
 */
export function humanReviewRows(summary, board, nowMs = Date.now()) {
  const cards = Array.isArray(summary?.cards) ? summary.cards : [];
  const epicStatus =
    summary?.epic?.state?.status == null ? null : String(summary.epic.state.status);
  const hasLists = Array.isArray(summary?.lists) && summary.lists.length > 0;
  const listMetaById = new Map();
  const listMetaByName = new Map();
  let matchedCards;
  if (hasLists) {
    const resolution = resolveReviewLists(summary.lists);
    for (const list of resolution.lists) {
      const idStr = String(list.id);
      if (!listMetaById.has(idStr)) listMetaById.set(idStr, list);
      const norm = normalizeListName(list.name);
      if (norm && !listMetaByName.has(norm)) listMetaByName.set(norm, list);
    }
    matchedCards = collectReviewCards(cards, resolution).cards;
  } else {
    const seen = new Set();
    matchedCards = [];
    for (const card of cards) {
      if (!card || typeof card !== 'object') continue;
      if (reviewListKind(card.list) === null) continue;
      if (card.id !== null && card.id !== undefined && card.id !== '') {
        const key = String(card.id);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      matchedCards.push(card);
    }
  }

  const rows = [];
  for (const card of matchedCards) {
    const meta =
      card.listId !== null && card.listId !== undefined && card.listId !== ''
        ? listMetaById.get(String(card.listId)) || null
        : listMetaByName.get(normalizeListName(card.list)) || null;
    const listId = meta
      ? String(meta.id)
      : card.listId !== null && card.listId !== undefined && card.listId !== ''
        ? String(card.listId)
        : null;
    const listName = meta?.name != null ? String(meta.name) : String(card.list || '');
    const listKind = meta?.kind ?? reviewListKind(listName);
    const changed = Date.parse(String(card.updatedAt || card.createdAt || ''));
    const state = {};
    if (card.state && typeof card.state === 'object' && !Array.isArray(card.state)) {
      for (const key of STATE_KEYS) {
        if (card.state[key] != null && typeof card.state[key] !== 'object')
          state[key] = String(card.state[key]).slice(0, 200);
      }
    }
    const reviewTarget = humanReviewTarget(card);
    rows.push({
      cardId: String(card.id),
      name: String(card.name || '').slice(0, 200),
      boardId: board.id,
      board: board.name,
      project: board.projectName,
      listId,
      list: listName,
      listKind,
      labels: Array.isArray(card.labels) ? card.labels : [],
      assignees: Array.isArray(card.assignees) ? card.assignees : [],
      dueDate: card.dueDate ?? null,
      overdue: card.overdue === true,
      updatedAt: Number.isFinite(changed) ? new Date(changed).toISOString() : null,
      idleDays: Number.isFinite(changed) ? Math.floor((nowMs - changed) / DAY_MS) : null,
      state,
      hold: reviewTarget === 'return' ? 'return' : 'human',
      reviewTarget,
      stateError: card.stateError ?? null,
      epicStatus,
      ...(card.lastComment !== undefined ? { lastComment: card.lastComment } : {}),
    });
  }
  return rows;
}

/**
 * Whether a Planka mention was answered: the mentioned person (plankaUserId)
 * commented on the card after the notification. null when the id is unknown. Pure.
 */
export function plankaMentionAnswered(mention, comments, plankaUserId) {
  if (!plankaUserId) return null;
  const at = Date.parse(String(mention?.createdAt || ''));
  return (Array.isArray(comments) ? comments : []).some((comment) => {
    if (String(comment?.userId || '') !== String(plankaUserId)) return false;
    const t = Date.parse(String(comment?.createdAt || ''));
    return Number.isFinite(t) && (!Number.isFinite(at) || t > at);
  });
}

export function hubPlankaTool(name) {
  return BY_NAME.get(name) || null;
}

export function hubPlankaEdgeFlags(env = process.env) {
  return {
    enabled: env.MCP_AXLE_PLANKA_ENABLED === 'true',
    allowWrites: env.MCP_AXLE_PLANKA_ALLOW_WRITES === 'true',
  };
}

export function hubPlankaAdvertised(tool, flags) {
  if (!flags.enabled || tool.tier === 'destructive') return false;
  if (tool.tier === 'write') return flags.allowWrites === true;
  return true;
}

function jsonType(spec) {
  if (spec.type === 'integer')
    return {
      type: 'integer',
      ...(spec.minimum != null ? { minimum: spec.minimum } : {}),
      ...(spec.maximum != null ? { maximum: spec.maximum } : {}),
    };
  if (spec.type === 'number') return { type: 'number' };
  if (spec.type === 'boolean') return { type: 'boolean' };
  if (spec.type === 'array')
    return {
      type: 'array',
      items: jsonType(spec.items),
      ...(spec.maxItems ? { maxItems: spec.maxItems } : {}),
    };
  if (spec.type === 'object') {
    const properties = {};
    for (const [key, child] of Object.entries(spec.properties || {}))
      properties[key] = jsonType(child);
    return { type: 'object', properties, additionalProperties: false };
  }
  const out = { type: 'string' };
  if (spec.enum) out.enum = spec.enum;
  if (spec.maxLength) out.maxLength = spec.maxLength;
  if (spec.nullable) out.description = 'ISO-8601, or null to clear';
  return out;
}

export function hubPlankaInputSchema(tool) {
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(tool.args || {})) {
    properties[key] = jsonType(spec);
    if (spec.required) required.push(key);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

export function hubPlankaCatalog(env = process.env) {
  const flags = hubPlankaEdgeFlags(env);
  return HUB_PLANKA_TOOLS.filter((tool) => hubPlankaAdvertised(tool, flags)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: hubPlankaInputSchema(tool),
  }));
}

export function hubPlankaCapability(env = process.env) {
  const flags = hubPlankaEdgeFlags(env);
  return {
    policyVersion: HUB_PLANKA_POLICY_VERSION,
    enabled: flags.enabled,
    allowWrites: flags.allowWrites,
    tenant: 'hub',
    projects: [...DEFAULT_HUB_PLANKA_PROJECTS],
    principals: 'human hub-admin, binding hub (Keycloak group hub-admins)',
    credential:
      'writes use the hub admin Planka API key bound to the Keycloak subject and email; the hub tenant API key is not used for human-driven writes; reads may use it; caller cannot name a slug',
    destructive: 'withheld; governed gateway require-approval; this edge does not mint an approval',
    tools: HUB_PLANKA_TOOLS.map((tool) => ({
      name: tool.name,
      tier: tool.tier,
      advertised: hubPlankaAdvertised(tool, flags),
    })),
  };
}

const HUMAN_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

/**
 * Stable Secret Manager key id for one hub admin. The local part is readable;
 * the hash of the whole email keeps two admins who share a local part apart.
 * Never the tenant key id `API_KEY`.
 */
export function humanPlankaKeyId(email) {
  const normalized = String(email || '')
    .trim()
    .toLowerCase();
  if (!HUMAN_EMAIL_RE.test(normalized)) {
    const err = new Error('hub admin email is not usable as a Planka binding');
    err.code = 'invalid_params';
    throw err;
  }
  const local = normalized
    .slice(0, normalized.lastIndexOf('@'))
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  if (!local) {
    const err = new Error('hub admin email is not usable as a Planka binding');
    err.code = 'invalid_params';
    throw err;
  }
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 8).toUpperCase();
  return `HUMAN_${local.toUpperCase()}_${hash}`;
}

/** int--planka--<slug>--HUMAN_<LOCAL>_<HASH>_API_KEY. Not int--planka--<slug>--API_KEY. */
export function humanPlankaSecretName(email, slug = 'hub') {
  const tenant = String(slug || 'hub').trim() || 'hub';
  return `int--planka--${tenant}--${humanPlankaKeyId(email)}_API_KEY`;
}

function fail(message) {
  const err = new Error(message);
  err.code = 'invalid_params';
  throw err;
}

function checkString(key, spec, value) {
  if (typeof value !== 'string') fail(`${key} must be a string`);
  if (spec.maxLength && value.length > spec.maxLength) fail(`${key} is too long`);
  if (spec.minLength && value.length < spec.minLength) fail(`${key} is too short`);
  if (spec.pattern && !new RegExp(spec.pattern).test(value)) fail(`${key} is not a Planka id`);
  if (spec.enum && !spec.enum.includes(value))
    fail(`${key} must be one of ${spec.enum.join(', ')}`);
  if (key === 'user' && value.includes('@'))
    fail('user must be a username or display name, not an email');
}

function checkValue(key, spec, value) {
  if (value === null && spec.nullable) return;
  if (spec.type === 'string') return checkString(key, spec, value);
  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') fail(`${key} must be a boolean`);
    return;
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${key} must be a number`);
    if (spec.type === 'integer' && !Number.isInteger(value)) fail(`${key} must be an integer`);
    if (spec.minimum != null && value < spec.minimum) fail(`${key} is below ${spec.minimum}`);
    if (spec.maximum != null && value > spec.maximum) fail(`${key} is above ${spec.maximum}`);
    return;
  }
  if (spec.type === 'array') {
    if (!Array.isArray(value)) fail(`${key} must be an array`);
    if (spec.maxItems && value.length > spec.maxItems) fail(`${key} has too many items`);
    // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
    value.forEach((item, i) => checkValue(`${key}[${i}]`, spec.items, item));
    return;
  }
  if (spec.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      fail(`${key} must be an object`);
    for (const child of Object.keys(value)) {
      if (!Object.hasOwn(spec.properties || {}, child)) fail(`${key}.${child} is not accepted`);
    }
    for (const [child, childSpec] of Object.entries(spec.properties || {})) {
      if (Object.hasOwn(value, child)) checkValue(`${key}.${child}`, childSpec, value[child]);
      else if (childSpec.required) fail(`${key}.${child} is required`);
    }
  }
}

/** Validate a tools/call argument object. Returns a copy of the accepted fields. */
export function assertPlankaArguments(name, args) {
  const tool = hubPlankaTool(name);
  if (!tool) fail(`unknown planka tool ${name}`);
  if (args == null) args = {};
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('arguments must be an object');
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(tool.args, key)) fail(`unexpected argument ${key}`);
  }
  for (const [key, spec] of Object.entries(tool.args)) {
    if (!Object.hasOwn(args, key)) {
      if (spec.required) fail(`${key} is required`);
      continue;
    }
    checkValue(key, spec, args[key]);
  }
  const present = (key) => Object.hasOwn(args, key) && args[key] !== undefined && args[key] !== '';
  if (tool.requireOneOf && !tool.requireOneOf.some(present))
    fail(`provide one of ${tool.requireOneOf.join(', ')}`);
  if (tool.requireExactlyOneOf) {
    const n = tool.requireExactlyOneOf.filter(present).length;
    if (n !== 1) fail(`give exactly one of ${tool.requireExactlyOneOf.join(' and ')}`);
  }
  const copy = {};
  for (const key of Object.keys(tool.args)) if (Object.hasOwn(args, key)) copy[key] = args[key];
  return copy;
}
