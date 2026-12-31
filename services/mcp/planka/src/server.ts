/**
 * mcp-planka: Axle MCP server package for Planka boards (per tenant).
 *
 * Runs hub-side in the platform namespace behind the governed gateway, which is
 * the only pod allowed to reach it. The gateway authenticates the tenant token,
 * enforces tool policy and risk tiers, and sets X-Axle-Tenant; this server maps
 * that slug to the tenant's Planka credentials (credsFor) and nothing else.
 *
 * Tools and tiers: tools.yaml (package contract, PRD 14). Writes are also
 * gated by MCP_PLANKA_ALLOW_WRITES (coarse kill switch; default off).
 *
 * Endpoints:
 *   GET  /healthz   -> 200 (no tenant)
 *   POST /mcp       -> Streamable HTTP MCP (X-Axle-Tenant required)
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type Request, type Response } from 'express';
import { z } from 'zod';
import { plankaSeedClient, seedInstall } from './deploy-seed.js';
import { loadProfile } from './install-manifest.js';
import {
  createIssueOwnershipGuard,
  extractCanonicalIssue,
  extractDispatchTargetPersona,
  type IssueOwnershipGuard,
  IssueOwnershipGuardError,
  isDispatchHandoffComment,
  type OwnershipCallerContext,
} from './issue-ownership.js';
import {
  MemoryPendingMembershipStore,
  type PendingMembershipRuntime,
  pendingMembershipEnabled,
  recordRequesterPendingGrant,
} from './pending-membership.js';
import {
  addBoardMember,
  addCardLabel,
  addCardMember,
  addProjectManager,
  createBoard,
  createCard,
  createComment,
  createLabel,
  createList,
  createProject,
  createTask,
  createTaskList,
  deleteBoard,
  deleteBoardMembership,
  deleteCard,
  deleteLabel,
  deleteList,
  deleteProject,
  deleteProjectManager,
  getBoard,
  getCard,
  getList,
  getMe,
  getProject,
  listCardActions,
  listComments,
  listNotifications,
  listProjects,
  listUsers,
  moveCard,
  PlankaHttpError,
  removeCardLabel,
  removeCardMember,
  updateBoard,
  updateBoardMembership,
  updateCard,
  updateLabel,
  updateList,
  updateProject,
  updateTask,
} from './planka.js';
import {
  boardSummary,
  type CardMatch,
  commentsView,
  labelsView,
  listsView,
  mentionsView,
  parseStateBlock,
  projectsView,
  recentCards,
  searchBoard,
} from './summary.js';
import {
  cadenceDescription,
  epicDescription,
  FIXED_LABELS,
  nextPosition,
  PLANKA_COLORS,
  PLANNING_CARDS,
  PROJECT_LISTS,
  planningDescription,
  positions,
  resolveMoveTargetList,
  WORKFLOW_LISTS,
} from './template.js';
import { TenantHeader } from './tenant-header.js';
import type { TenantCreds } from './tenants.js';
import { loadTenantCreds, loadTenantCredsFromDir, TenantResolver } from './tenants.js';

export const VERSION = '0.8.1';

const STATUS_PROBE_TTL_MS = 30_000;
const STATUS_PROBE_TIMEOUT_MS = 2_000;
const STATUS_PROBE_CACHE_MAX = 256;

type StatusProbeResult = { ok: boolean; keyValid: boolean | null; reason: string | null };

const statusProbeCache = new Map<string, StatusProbeResult & { expiresAt: number }>();

function cacheStatusProbe(cacheKey: string, now: number, result: StatusProbeResult): void {
  if (statusProbeCache.size >= STATUS_PROBE_CACHE_MAX) {
    for (const [k, entry] of statusProbeCache) {
      if (now >= entry.expiresAt) statusProbeCache.delete(k);
    }
    if (statusProbeCache.size >= STATUS_PROBE_CACHE_MAX) {
      const oldest = statusProbeCache.keys().next().value;
      if (oldest !== undefined) statusProbeCache.delete(oldest);
    }
  }
  statusProbeCache.set(cacheKey, { expiresAt: now + STATUS_PROBE_TTL_MS, ...result });
}

/**
 * Probe GET /api/users/me with a short-TTL cache keyed by (slug, actor, sha256(apiKey), apiUrl)
 * so rotating a key file immediately invalidates the cache. Only HTTP 401/403 (rejected/stale key)
 * marks the active key invalid; transient 429/5xx and network/timeout errors do not crash
 * planka_status and are not cached. Never logs or returns key material.
 */
async function probeStatusKey(
  creds: TenantCreds,
  actorKey: string,
  keyLabel: string,
): Promise<StatusProbeResult> {
  const keyHash = createHash('sha256').update(creds.apiKey).digest('hex');
  const cacheKey = `${creds.slug}:${actorKey}:${keyHash}:${creds.apiUrl}`;
  const now = Date.now();
  const cached = statusProbeCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return { ok: cached.ok, keyValid: cached.keyValid, reason: cached.reason };
  }
  try {
    const res = await fetch(`${creds.apiUrl}/users/me`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'x-api-key': creds.apiKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(STATUS_PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) {
      const result: StatusProbeResult = {
        ok: false,
        keyValid: false,
        reason: `${keyLabel} was rejected (HTTP ${res.status})`,
      };
      cacheStatusProbe(cacheKey, now, result);
      return result;
    }
    if ((res.status >= 300 && res.status < 400) || res.status === 429 || res.status >= 500) {
      return { ok: true, keyValid: null, reason: null };
    }
    const result: StatusProbeResult = { ok: true, keyValid: true, reason: null };
    cacheStatusProbe(cacheKey, now, result);
    return result;
  } catch {
    return { ok: true, keyValid: null, reason: null };
  }
}

/**
 * Editors every new board gets, besides the API user that creates it: the hub triad
 * (Casey 2026-10-08: main as well as engineering and reviewer) plus coding-agent, the
 * runner's Planka user (runner card recovery, plan unit 1). A default editor with no
 * Planka user on this instance is skipped and reported; a name the caller passes in
 * `members` is still an error when it does not exist. Lookup is the project's users, then
 * GET /users, so main is added even when main is not a project manager. The identities
 * hook names the user coding-agent and usernames it coding_agent; findUser matches either.
 * Override with MCP_PLANKA_DEFAULT_BOARD_EDITORS (comma-separated; an empty value means none).
 */
export const DEFAULT_BOARD_EDITORS: readonly string[] = Object.freeze([
  'main',
  'engineering',
  'reviewer',
  'coding-agent',
]);

export const BOARD_ROLES = ['editor', 'viewer'] as const;

export function defaultBoardEditors(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const raw = env.MCP_PLANKA_DEFAULT_BOARD_EDITORS;
  if (raw === undefined) return DEFAULT_BOARD_EDITORS;
  return Object.freeze(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Planka answers an already-present board membership with 409 E_CONFLICT ("User already board member"). */
function isConflict(e: unknown): boolean {
  return /Planka HTTP 409\b/.test(e instanceof Error ? e.message : String(e));
}

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type BoardEditorPick = { members: any[]; skipped: string[]; error?: string };

/**
 * Explicit members must exist (the caller named them). Default editors are skipped when the
 * instance has no such user. Project users are checked first; GET /users fills anyone who is
 * not a project manager, which is how `main` is found.
 */
export async function collectBoardEditors(
  creds: TenantCreds,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  projectUsers: any[],
  explicit: string[],
  defaults: readonly string[],
): Promise<BoardEditorPick> {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let allUsers: any[] | null = null;
  const lookup = async (who: string) =>
    findUser(projectUsers, who) ??
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    findUser((allUsers ??= (await listUsers(creds))?.items ?? []), who);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const members: any[] = [];
  for (const who of explicit) {
    const u = await lookup(who);
    if (!u)
      return {
        members: [],
        skipped: [],
        error: `No Planka user named '${who}'. No board was created.`,
      };
    if (!members.some((m) => String(m.id) === String(u.id))) members.push(u);
  }
  const skipped: string[] = [];
  for (const who of defaults) {
    if (explicit.some((name) => name.toLowerCase() === who.toLowerCase())) continue;
    const u = await lookup(who);
    if (!u) {
      skipped.push(who);
      continue;
    }
    if (!members.some((m) => String(m.id) === String(u.id))) members.push(u);
  }
  return { members, skipped };
}

export async function grantBoardEditors(
  creds: TenantCreds,
  boardId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  members: any[],
): Promise<string[]> {
  const already: string[] = [];
  for (const u of members) {
    try {
      await addBoardMember(creds, boardId, String(u.id), 'editor');
    } catch (e) {
      if (!isConflict(e)) throw e;
      already.push(String(u.username ?? u.name));
    }
  }
  return already;
}

function memberView(
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  memberships: any[],
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  users: any[],
): {
  membershipId: string;
  userId: string;
  username: string | null;
  name: string | null;
  role: string;
}[] {
  return (memberships ?? []).map((m) => {
    const u = (users ?? []).find((x) => String(x?.id) === String(m?.userId));
    return {
      membershipId: String(m.id),
      userId: String(m.userId),
      username: u?.username ?? null,
      name: u?.name ?? null,
      role: String(m.role ?? 'editor'),
    };
  });
}
export const TOOL_NAMES = [
  'planka_status',
  'planka_list_projects',
  'planka_list_boards',
  'planka_list_cards',
  'planka_get_card',
  'planka_list_lists',
  'planka_list_labels',
  'planka_list_comments',
  'planka_list_card_actions',
  'planka_board_summary',
  'planka_search_cards',
  'planka_list_mentions',
  'planka_list_board_members',
  'planka_create_card',
  'planka_update_card',
  'planka_move_card',
  'planka_create_comment',
  'planka_add_label',
  'planka_remove_label',
  'planka_set_due_date',
  'planka_assign_member',
  'planka_add_checklist_item',
  'planka_set_checklist_item',
  'planka_create_board_from_template',
  'planka_rename_board',
  'planka_create_project',
  'planka_update_project',
  'planka_create_board',
  'planka_create_list',
  'planka_update_list',
  'planka_archive_list',
  'planka_create_label',
  'planka_update_label',
  'planka_add_board_member',
  'planka_remove_board_member',
  'planka_add_project_manager',
  'planka_remove_project_manager',
  'deploy_seed_board',
  'planka_archive_board',
  'planka_delete_card',
  'planka_delete_list',
  'planka_delete_label',
  'planka_delete_board',
  'planka_delete_project',
] as const;

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}
function err(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
function clip(obj: unknown, max = 12000): string {
  return JSON.stringify(obj, null, 2).slice(0, max);
}

/**
 * Text rendering of a JSON document for a model: the whole document pretty-printed, else compact, else
 * visibly cut. Never a silently truncated JSON prefix (the sweep read that as "no projects", 2026-09-24).
 */
export function jsonText(obj: unknown, max = 12000): string {
  const pretty = JSON.stringify(obj, null, 2) ?? 'null';
  if (pretty.length <= max) return pretty;
  const compact = JSON.stringify(obj) ?? 'null';
  if (compact.length <= max) return compact;
  const marker = `\n[truncated: ${compact.length} chars over the ${max}-char text limit, so this text is not valid JSON; structuredContent carries the whole document; narrow the call (boardId, listId, limit) for a complete text answer]`;
  return compact.slice(0, Math.max(0, max - marker.length)) + marker;
}

/**
 * Reply of a read tool: the whole document as MCP structuredContent (lossless, what programmatic callers
 * such as the Control API sweep and fast path read) plus the jsonText rendering for models.
 */
export function jsonReply(doc: object, max = 12000) {
  return {
    content: [{ type: 'text' as const, text: jsonText(doc, max) }],
    structuredContent: doc as Record<string, unknown>,
  };
}
/** Redact anything that looks like a key/token in upstream error text. */
function safeErr(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/x-api-key[^,;\s]*/gi, 'x-api-key=[REDACTED]').slice(0, 400);
}

export type PlankaHumanInput = {
  subject: string;
  email: string;
  groups?: string[];
  turnId?: string | null;
};

type AuditMeta = {
  persona?: string | null;
  actorKind?: 'human' | 'autonomous';
  human?: PlankaHumanInput | null;
  requestId?: string | null;
};

/** One JSON line per mutation: who/what/which id, never field values. */
function emitAudit(
  slug: string,
  tool: string,
  id: string | null,
  dataKeys: string[],
  meta: AuditMeta = {},
) {
  const human = meta.human ?? null;
  console.log(
    JSON.stringify({
      type: 'mcp.mutation',
      server: 'planka',
      ts: new Date().toISOString(),
      tenant: slug,
      persona: meta.persona ?? undefined,
      actorKind: meta.actorKind ?? (human ? 'human' : 'autonomous'),
      human: human?.email ?? undefined,
      humanSubject: human?.subject || undefined,
      humanEmail: human?.email ?? undefined,
      turnId: human?.turnId ?? undefined,
      requestId: meta.requestId ?? undefined,
      tool,
      id: id ?? undefined,
      fields: dataKeys.length ? dataKeys : undefined,
    }),
  );
}

/** The card's board document (one GET card + one GET board); lists, labels, memberships and users come with it. */
async function cardBoard(
  creds: TenantCreds,
  cardId: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<{ card: any; board: any; boardId: string }> {
  const card = await getCard(creds, cardId);
  const boardId = String(card?.item?.boardId ?? card?.boardId ?? '');
  if (!boardId) throw new Error(`card ${cardId} has no boardId`);
  const board = await getBoard(creds, boardId);
  return { card, board, boardId };
}

function membershipRole(membership: { role?: unknown }): string {
  // Fail closed when `role` is omitted, null, non-string, empty, or unknown.
  if (typeof membership.role !== 'string') return 'unknown';
  return membership.role.trim().toLowerCase() || 'unknown';
}

function canMembershipComment(membership: { role?: unknown; canComment?: unknown }): boolean {
  const role = membershipRole(membership);
  return role === 'editor' || (role === 'viewer' && membership.canComment === true);
}

/**
 * Diagnose an HTTP 404/403 from POST /cards/:id/comments using the exact same caller creds.
 * Distinguishes a genuinely deleted/unreadable card from missing board comment/write permission
 * without ever granting access or leaking keys/email addresses.
 */
async function diagnoseCommentWriteError(
  creds: TenantCreds,
  cardId: string,
  error: PlankaHttpError,
): Promise<string> {
  if (!cardId?.trim()) return safeErr(error);
  // biome-ignore lint/suspicious/noExplicitAny: upstream Planka payload is untyped
  let card: any;
  try {
    card = await getCard(creds, cardId);
  } catch (readErr) {
    if (error.status === 404 && readErr instanceof PlankaHttpError && readErr.status === 404) {
      return `Card ${cardId} not found or not readable by this caller (${safeErr(error)}).`;
    }
    return safeErr(error);
  }
  if (String(card?.item?.id ?? '') !== cardId) return safeErr(error);
  const boardId = String(card?.item?.boardId ?? card?.boardId ?? '').trim();
  if (!boardId) {
    return `Denied: 'planka_create_comment': card ${cardId} is readable (not deleted), but Planka rejected comment creation with HTTP ${error.status} (missing comment/write permission). No data was modified.`;
  }
  const [me, board] = await Promise.all([
    getMe(creds).catch(() => null),
    getBoard(creds, boardId).catch(() => null),
  ]);
  const rawUserId = me?.item?.id;
  const userId =
    typeof rawUserId === 'string' || typeof rawUserId === 'number' ? String(rawUserId).trim() : '';
  const rawUsername = typeof me?.item?.username === 'string' ? me.item.username.trim() : '';
  const safeUsername = rawUsername && !rawUsername.includes('@') ? rawUsername : '';
  const actorLabel = safeUsername ? ` '${safeUsername}'` : userId ? ` (user ${userId})` : '';
  const boardMatches = String(board?.item?.id ?? '') === boardId;
  const memberships =
    boardMatches && Array.isArray(board?.included?.boardMemberships)
      ? board.included.boardMemberships
      : null;
  if (userId && memberships) {
    const membership = memberships.find(
      // biome-ignore lint/suspicious/noExplicitAny: upstream Planka payload is untyped
      (m: any) =>
        String(m?.userId ?? '') === userId && (m?.boardId == null || String(m.boardId) === boardId),
    );
    if (!membership) {
      return `Denied: 'planka_create_comment': card ${cardId} exists on board ${boardId} and is readable, but caller${actorLabel} is not a member of board ${boardId} (read access does not grant comment/write permission; Planka returned HTTP ${error.status}). Ask a board or project administrator to grant editor membership or enable viewer comments. No data was modified.`;
    }
    const role = membershipRole(membership);
    if (!canMembershipComment(membership)) {
      return `Denied: 'planka_create_comment': card ${cardId} exists on board ${boardId} and is readable, but caller${actorLabel} has board role '${role}' without comment permission (Planka returned HTTP ${error.status}). Ask a board or project administrator to grant editor membership or enable viewer comments. No data was modified.`;
    }
    return `Denied: 'planka_create_comment': card ${cardId} exists on board ${boardId} and is readable (not deleted), but Planka rejected comment creation with HTTP ${error.status} despite board role '${role}' (missing comment/write permission or card state prevents comments). No data was modified.`;
  }
  return `Denied: 'planka_create_comment': card ${cardId} exists on board ${boardId} and is readable (not deleted), but Planka rejected comment creation with HTTP ${error.status} (missing board comment/write permission; board membership could not be verified). No data was modified.`;
}

/** Seat-only preflight. Never expose upstream error bodies (which can contain credentials).
 * Identity and memberships are read afresh for each write, using the same key as the mutation.
 */
async function seatWriteScope(
  creds: TenantCreds,
  tool: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  a: any,
): Promise<string | undefined> {
  const refuse = (reason: string): never => {
    throw new Error(`Denied: '${tool}': ${reason}. No data was modified.`);
  };
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const read = async (fn: () => Promise<any>) => {
    try {
      return await fn();
    } catch {
      return refuse('target or seat identity could not be resolved');
    }
  };
  const id = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;
  const me = await read(() => getMe(creds));
  const userId = me?.item?.id;
  if (!id(userId)) return refuse('seat user could not be resolved');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const member = (board: any, boardId: string) => {
    if (!id(boardId) || String(board?.item?.id ?? '') !== boardId)
      return refuse('board could not be resolved');
    const memberships = board?.included?.boardMemberships;
    const membership = Array.isArray(memberships)
      ? memberships.find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (m: any) => String(m.userId ?? '') === userId && String(m.boardId ?? '') === boardId,
        )
      : undefined;
    if (!membership) {
      return refuse('seat is not a member of the board');
    }
    const role = membershipRole(membership);
    if (tool === 'planka_create_comment') {
      if (!canMembershipComment(membership)) {
        return refuse(
          `seat has board role '${role}' on board ${boardId} without comment permission`,
        );
      }
    } else if (role !== 'editor') {
      return refuse(`seat has board role '${role}' on board ${boardId} (editor role required)`);
    }
  };
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let source: { card: any; board: any; boardId: string } | undefined;
  if (tool !== 'planka_create_card') {
    if (!id(a.cardId)) return refuse('card id is required');
    source = await read(() => cardBoard(creds, a.cardId));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (String(source!.card?.item?.id ?? '') !== a.cardId)
      return refuse('card could not be resolved');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    member(source!.board, source!.boardId);
    if (tool === 'planka_create_comment') return;
  }
  let listId = a.listId;
  if (!listId && source && id(a.listName)) {
    const lists = (source.board?.included?.lists || []).filter(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (l: any) => l && l.type === 'active',
    );
    const resolved = resolveMoveTargetList(lists, String(a.listName));
    if ('error' in resolved) {
      if (resolved.error === 'ambiguous')
        return refuse(
          `ambiguous review list '${a.listName}' on mixed board with multiple review lists`,
        );
      return refuse('target list could not be resolved');
    }
    listId = resolved.list.id;
  }
  if (!id(listId)) return refuse('target list could not be resolved');
  const list = await read(() => getList(creds, listId));
  const boardId = list?.item?.boardId;
  if (String(list?.item?.id ?? '') !== listId || !id(boardId))
    return refuse('list board could not be resolved');
  const board =
    source?.boardId === boardId ? source.board : await read(() => getBoard(creds, boardId));
  member(board, boardId);
  if (source && source.boardId !== boardId) return refuse('cross-board moves are not allowed');
  if (
    !Array.isArray(board?.included?.lists) ||
    !board.included.lists.some(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (l: any) =>
        String(l.id) === listId &&
        String(l.boardId ?? '') === boardId &&
        (!source || l.type === 'active'),
    )
  ) {
    return refuse(
      source ? 'target list is not an active list of the board' : 'target list is not on the board',
    );
  }
  return listId;
}

/** Resolve a person by username or display name, case-insensitive; never by e-mail (SSO users have none). */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function findUser(users: any[], who: string): any | null {
  const q = String(who).trim().toLowerCase();
  if (!q || q.includes('@')) return null;
  return (
    users.find((u) => String(u?.username ?? '').toLowerCase() === q) ??
    users.find((u) => String(u?.name ?? '').toLowerCase() === q) ??
    users.find((u) => String(u?.id) === who) ??
    null
  );
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** Lists a caller can edit; Planka's per-board archive and trash lists are system lists. */
const FINITE_LIST_TYPES = new Set(['active', 'closed']);
const ARCHIVED_LIST_RE = /^\[ARCHIVED \d{4}-\d{2}-\d{2}\]/;

/** What a runtime specialist seat may call with its own key (D13). Shared reads stay on the tenant client. */
export const SEAT_TOOLS: ReadonlySet<string> = new Set([
  'planka_status',
  'planka_get_card',
  'planka_list_lists',
  'planka_move_card',
  'planka_create_comment',
  'planka_create_card',
]);

/** Scoped board read tools projected additionally for the dependency-steward seat only (#2412). */
const DEPENDENCY_STEWARD_SEAT_READ_TOOLS: ReadonlySet<string> = new Set([
  'planka_list_projects',
  'planka_list_boards',
  'planka_list_cards',
  'planka_list_labels',
  'planka_list_comments',
  'planka_board_summary',
  'planka_search_cards',
  'planka_list_mentions',
  'planka_list_board_members',
]);

export function buildMcpServer(
  slug: string,
  resolver: TenantResolver,
  allowWrites: boolean,
  persona: string | null = null,
  human: PlankaHumanInput | null = null,
  defaultEditors: readonly string[] = DEFAULT_BOARD_EDITORS,
  actorMeta?: {
    actorKind?: 'human' | 'autonomous';
    directHuman?: boolean;
    requestId?: string | null;
  },
  ownershipGuard: IssueOwnershipGuard | null = null,
  pendingMembership: PendingMembershipRuntime | null = null,
): McpServer {
  const mcp = new McpServer({ name: 'mcp-planka', version: VERSION });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = mcp as any;
  const actorKind: 'human' | 'autonomous' =
    actorMeta?.actorKind ?? (human ? 'human' : 'autonomous');
  const directHuman = actorMeta?.directHuman ?? (!!human && !persona);
  const requestId = actorMeta?.requestId ?? null;
  const callerCtx: OwnershipCallerContext = {
    slug,
    persona,
    actorKind,
    directHuman,
    human,
    requestId,
  };
  const audit = (
    s: string,
    tool: string,
    id: string | null,
    dataKeys: string[],
    p: string | null = persona,
    hEmail: string | null = human?.email ?? null,
  ) =>
    emitAudit(s, tool, id, dataKeys, {
      persona: p,
      actorKind,
      human: human ?? (hEmail ? { subject: '', email: hEmail } : null),
      requestId,
    });
  // Every upstream call is bound to the resolved tenant. Only a direct h1 human header
  // (persona === null && directHuman) selects that hub admin's key and never the tenant key.
  // A persona header or an h2 turn-token call selects credsFor(slug, persona) (plan C13).
  // Unknown key -> credsFor throws -> isError, no request.
  const credsOf = (): TenantCreds => {
    if (human && !persona && directHuman) return resolver.credsForHuman(slug, human.email);
    const personaId = persona;
    return resolver.credsFor(slug, personaId);
  };
  const isSeat = !!persona && resolver.isSeat(slug, persona);
  // A runtime specialist seat (D13) is held to SEAT_TOOLS: its own reads, card creation, moves and comments.
  // Everything else is refused before any upstream call, whatever the gateway tiers admit for the tenant.
  if (isSeat) {
    const register = server.registerTool.bind(server);
    server.registerTool = (name: string, config: unknown, cb: unknown) =>
      register(
        name,
        config,
        SEAT_TOOLS.has(name) ||
          (persona === 'dependency-steward' && DEPENDENCY_STEWARD_SEAT_READ_TOOLS.has(name))
          ? cb
          : async () =>
              err(
                `Denied: '${name}' is not a seat tool (runtime specialist '${persona}' creates, moves and comments on cards of its own boards only). No data was modified.`,
              ),
      );
  }
  const denyWrites = (action: string) =>
    err(
      `Denied: '${action}' is a write action and this server is read-only (MCP_PLANKA_ALLOW_WRITES is not 'true'). No data was modified.`,
    );

  server.registerTool(
    'planka_status',
    {
      description:
        "Report whether THIS tenant's Planka is configured on the hub (tenant slug, tenant key presence, active caller key validity via a short-cached /users/me probe, persona if the gateway named one and whether its key is configured, writes flag). Never returns keys. Read-only.",
      inputSchema: {},
    },
    async () => {
      const hasCreds = resolver.hasCreds(slug);
      const tenantKeyConfigured = resolver.hasTenantKey(slug);
      const isDirectHuman = Boolean(human && !persona && directHuman);
      const personaConfigured = persona ? resolver.hasPersona(slug, persona) : null;
      const humanConfigured = isDirectHuman && human ? resolver.hasHuman(slug, human.email) : null;

      let configured = false;
      let keyValid: boolean | null = false;
      let reason: string | null = null;
      let creds: TenantCreds | null = null;
      let actorKey = 'tenant';
      let keyLabel = `Planka tenant key for '${slug}'`;

      if (!hasCreds) {
        reason = `Planka not configured for tenant '${slug}'`;
      } else if (isDirectHuman && human) {
        actorKey = `human:${human.email.trim().toLowerCase()}`;
        keyLabel = `Planka key for hub admin '${human.email}'`;
        if (!humanConfigured) {
          reason = `Planka key for hub admin '${human.email}' is not configured`;
        } else {
          try {
            creds = resolver.credsForHuman(slug, human.email);
            configured = true;
          } catch (e) {
            reason = safeErr(e);
          }
        }
      } else if (persona) {
        actorKey = `persona:${persona}`;
        keyLabel = `Planka key for persona '${persona}' of tenant '${slug}'`;
        if (!personaConfigured) {
          reason = `Planka key for persona '${persona}' of tenant '${slug}' not configured`;
        } else {
          try {
            creds = resolver.credsFor(slug, persona);
            configured = true;
          } catch (e) {
            reason = safeErr(e);
          }
        }
      } else if (!tenantKeyConfigured) {
        reason = `Planka tenant key for '${slug}' is not configured (only persona keys are)`;
      } else {
        try {
          creds = resolver.credsFor(slug, null);
          configured = true;
        } catch (e) {
          reason = safeErr(e);
        }
      }

      if (configured && creds) {
        const probe = await probeStatusKey(creds, actorKey, keyLabel);
        keyValid = probe.keyValid;
        if (!probe.ok) {
          configured = false;
          reason = probe.reason;
        }
      }

      return ok(
        JSON.stringify({
          tenant: slug,
          persona,
          actorKind,
          directHuman: isDirectHuman,
          human: human?.email ?? null,
          humanSubject: human?.subject ?? null,
          turnId: human?.turnId ?? null,
          configured,
          tenantKeyConfigured,
          sweepKeyConfigured: resolver.hasSweepKey(slug),
          keyValid,
          reason,
          personaConfigured,
          personasConfigured: resolver.personasOf(slug),
          humanConfigured,
          writesEnabled: allowWrites,
          apiUrl: resolver.apiUrlOf(slug),
        }),
      );
    },
  );

  server.registerTool(
    'planka_list_projects',
    {
      description:
        "List the projects in THIS tenant's Planka visible to the caller: { items: [{ id, name, description, isHidden, isFavorite, ownerProjectManagerId (set on private projects) }], included: { boards: [{ id, projectId, name, position }], projectManagers: [{ projectId, userId }], users: [{ id, name, username }] } }. Read-only.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonReply(projectsView(await listProjects(credsOf())), 40000);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_boards',
    {
      description: 'List the boards of a project (projectId from planka_list_projects). Read-only.',
      inputSchema: { projectId: z.string().describe('Project id') },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const data = await getProject(credsOf(), a.projectId);
        return jsonReply({
          projectId: a.projectId,
          boards: data?.included?.boards ?? data?.item?.boards ?? [],
        });
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_cards',
    {
      description: 'List lists and cards on a board, optionally only one list. Read-only.',
      inputSchema: {
        boardId: z.string().describe('Board id'),
        listId: z.string().optional().describe('Only cards in this list'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const data = await getBoard(credsOf(), a.boardId);
        const inc = data?.included ?? {};
        let cards = inc.cards ?? [];
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        if (a.listId) cards = cards.filter((c: any) => c?.listId === a.listId);
        return jsonReply({ boardId: a.boardId, lists: inc.lists ?? [], cards });
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_get_card',
    {
      description: 'Fetch one card by id with its included resources. Read-only.',
      inputSchema: { cardId: z.string().describe('Card id') },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const doc = await getCard(credsOf(), a.cardId);
        return doc && typeof doc === 'object' ? jsonReply(doc) : err(`card ${a.cardId} not found`);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  // ---- Read tools of the spoke project workflow (plan C11). All read tier; each call is bound to
  // THIS tenant's creds through credsOf() and never to a caller-supplied endpoint.

  server.registerTool(
    'planka_list_lists',
    {
      description:
        'Lists of a board in position order with their type (active, closed, archive, trash); board-conventions treats active lists as the card states. Read-only.',
      inputSchema: { boardId: z.string().describe('Board id') },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const board = await getBoard(credsOf(), a.boardId);
        return jsonReply({ boardId: a.boardId, lists: listsView(board) });
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_labels',
    {
      description: 'Labels of a board (id, name, colour). Read-only.',
      inputSchema: { boardId: z.string().describe('Board id') },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const board = await getBoard(credsOf(), a.boardId);
        return jsonReply({ boardId: a.boardId, labels: labelsView(board) });
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_comments',
    {
      description:
        'Comments of a card, oldest first, with the author and the board-conventions shape of each (REPORT, REVIEW, DISPATCH, DECISION NEEDED, SWEEP) and the word after it (progress, approve, changes, a sweep rule). Read-only.',
      inputSchema: {
        cardId: z.string().describe('Card id'),
        all: z
          .boolean()
          .optional()
          .describe('Enumerate every page; fails if history cannot be completed'),
        limit: z
          .number()
          .int()
          .positive()
          .max(200)
          .optional()
          .describe('Newest N comments (default all, max 200)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const doc = await listComments(credsOf(), a.cardId, a.limit, a.all);
        return jsonReply(
          {
            cardId: a.cardId,
            comments: commentsView(doc, a.cardId),
            complete: doc.complete === true,
          },
          40000,
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_card_actions',
    {
      description:
        'Complete paginated card activity editor history. Read-only; no action data or card text is returned.',
      inputSchema: { cardId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const doc = await listCardActions(credsOf(), a.cardId);
        const users = new Map(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (doc.included?.users ?? []).map((u: any) => [String(u.id), u.username]),
        );
        return jsonReply(
          {
            cardId: a.cardId,
            complete: doc.complete === true,
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            actions: doc.items.map((x: any) => ({
              id: String(x.id),
              userId: x.userId,
              actor: users.get(String(x.userId)) ?? null,
              timestamp: x.createdAt,
              type: x.type,
            })),
          },
          40000,
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_board_summary',
    {
      description:
        "Compact state of a board for a persona or the sweep: active lists as states with card counts, every card with list, labels, assignees, due date, overdue flag and its parsed `## STATE` block (card-state.v1; stateError when missing or invalid), the EPIC card, and with withComments the shape of each card's last comment. No descriptions or comment texts. Read-only.",
      inputSchema: {
        boardId: z.string().describe('Board id'),
        withComments: z
          .boolean()
          .optional()
          .describe(
            "Also fetch each card's comments (one request per card, the 60 most recently updated cards) and report the last comment's id and shape",
          ),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = credsOf();
        const summary = boardSummary(await getBoard(creds, a.boardId));
        if (a.withComments) {
          // Read comments for the 60 most recently updated cards (Planka bumps a card's
          // updatedAt on a new comment), not the first 60 in list order: a long board
          // otherwise hides new comments on its later cards from the fast path (F30).
          for (const card of recentCards(summary.cards, 60)) {
            const cs = commentsView(await listComments(creds, card.id), card.id);
            const last = cs[cs.length - 1];
            card.lastComment = last
              ? {
                  id: last.id,
                  shape: last.shape,
                  kind: last.kind,
                  runnerId: last.runnerId,
                  by: last.by,
                  at: last.createdAt,
                }
              : null;
          }
        }
        return jsonReply(summary, 60000);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_search_cards',
    {
      description:
        'Find cards whose name or description contains a text (case-insensitive) on one board, or across every board of a project (first 20 boards); optionally only in one list by name. Returns id, board and list per match, no descriptions. Read-only.',
      inputSchema: {
        query: z.string().min(1).describe('Text to find'),
        boardId: z.string().optional().describe('Search this board'),
        projectId: z.string().optional().describe('Or every board of this project'),
        listName: z.string().optional().describe('Only cards in the list with this name'),
        limit: z.number().int().positive().max(200).optional().describe('Max matches (default 50)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!a.boardId && !a.projectId) return err('Provide boardId or projectId.');
      try {
        const creds = credsOf();
        let boardIds: string[] = [];
        if (a.boardId) boardIds = [a.boardId];
        else {
          const project = await getProject(creds, a.projectId);
          boardIds = (project?.included?.boards ?? project?.item?.boards ?? [])
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            .map((b: any) => String(b.id))
            .slice(0, 20);
        }
        const matches: CardMatch[] = [];
        for (const id of boardIds)
          matches.push(...searchBoard(await getBoard(creds, id), a.query, a.listName));
        return jsonReply({
          query: a.query,
          boardsSearched: boardIds.length,
          matches: matches.slice(0, a.limit ?? 50),
        });
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_mentions',
    {
      description:
        "Notifications addressed to THIS tenant's Planka API user, newest first: by default comment mentions (type mentionInComment), optionally other types (moveCard, commentCard, addMemberToCard), unread only, or since a date. Each carries card id and name, board id, who wrote it and a 240-character excerpt. Read-only; does not mark anything read.",
      inputSchema: {
        unreadOnly: z.boolean().optional(),
        since: z
          .string()
          .optional()
          .describe('ISO date-time; only notifications created at or after it'),
        types: z
          .array(z.string())
          .optional()
          .describe('Planka notification types to include (default [mentionInComment])'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const doc = await listNotifications(credsOf());
        return jsonReply(
          {
            tenant: slug,
            mentions: mentionsView(doc, {
              types: a.types,
              unreadOnly: a.unreadOnly,
              since: a.since,
            }),
          },
          40000,
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_list_board_members',
    {
      description:
        'Board members of one board: membership id, user id, username, display name, and role (editor or viewer). Project managers are a separate role; use planka_list_projects (included.projectManagers). Read-only.',
      inputSchema: { boardId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const memberships = board?.included?.boardMemberships ?? [];
        const users = [...(board?.included?.users ?? [])];
        const needsUserLookup = memberships.some(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (m: any) => !users.some((x) => String(x?.id) === String(m?.userId)),
        );
        if (needsUserLookup) {
          try {
            for (const u of (await listUsers(creds))?.items ?? []) {
              if (!users.some((x) => String(x?.id) === String(u?.id))) users.push(u);
            }
          } catch (e) {
            // Non-admin boardUser callers may receive 403 from GET /api/users.
            // Keep board.included.users when present; rethrow when zero users were resolved.
            if (users.length === 0) throw e;
          }
        }
        return jsonReply({
          boardId: a.boardId,
          members: memberView(memberships, users),
        });
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_create_card',
    {
      description:
        'Create a card in a list. Seat callers are held to boards they are members of. Write tier.',
      inputSchema: {
        listId: z.string(),
        name: z.string(),
        description: z.string().optional(),
        idempotencyKey: z.string().max(200).optional(),
        reservationId: z.string().max(120).optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_card');
      let reserved: { canonicalIssue: string; generation: number } | null = null;
      try {
        const creds = credsOf();
        if (isSeat) await seatWriteScope(creds, 'planka_create_card', a);
        if (ownershipGuard?.isEnabledForTenant(slug)) {
          const issue = extractCanonicalIssue({ name: a.name, description: a.description });
          if (issue) {
            let boardId: string | null = null;
            let boardName: string | null = null;
            try {
              const list = await getList(creds, a.listId);
              boardId = list?.item?.boardId ? String(list.item.boardId) : null;
              if (!boardId) throw new Error(`list ${a.listId} has no boardId`);
              const board = await getBoard(creds, boardId);
              boardName = board?.item?.name ? String(board.item.name) : null;
            } catch (resolveErr) {
              throw new IssueOwnershipGuardError({
                status: 503,
                code: 'issue_ownership_hold',
                message: `target board for list ${a.listId} could not be resolved (${safeErr(resolveErr)}); failing closed`,
                canonicalIssue: issue.key,
              });
            }
            if (ownershipGuard.isBoardCovered(slug, { boardId, boardName })) {
              const res = await ownershipGuard.reserve(callerCtx, {
                canonicalIssue: issue.key,
                listId: a.listId,
                boardId,
                boardName,
                cardName: a.name,
                cardDescription: a.description ?? null,
                idempotencyKey: a.idempotencyKey ?? null,
                reservationId: a.reservationId ?? null,
                execute: true,
              });
              if (!res.bypassed) {
                const existingId = res.existingCardId ?? res.cardId ?? null;
                if (res.reconciled && existingId) {
                  let existingCard: unknown = { id: existingId };
                  try {
                    const doc = await getCard(creds, existingId);
                    existingCard = doc?.item ?? doc ?? { id: existingId };
                  } catch {
                    /* return id fallback if card fetch fails */
                  }
                  const reconciledItem =
                    existingCard && typeof existingCard === 'object'
                      ? (existingCard as Record<string, unknown>)
                      : { id: String(existingId) };
                  return {
                    content: [
                      {
                        type: 'text' as const,
                        text: `Reconciled existing card (id: ${existingId}) for ${issue.key}.\n${clip(existingCard, 4000)}`,
                      },
                    ],
                    structuredContent: {
                      id: String(existingId),
                      item: reconciledItem,
                      reconciled: true,
                    },
                  };
                }
                if (typeof res.generation === 'number') {
                  reserved = { canonicalIssue: issue.key, generation: res.generation };
                }
              }
            }
          }
        }
        const created = await createCard(creds, a.listId, {
          name: a.name,
          description: a.description,
        });
        if (reserved && created?.id) {
          try {
            await ownershipGuard?.bindCard(callerCtx, {
              canonicalIssue: reserved.canonicalIssue,
              generation: reserved.generation,
              cardId: String(created.id),
            });
          } catch (bindErr) {
            console.warn(
              JSON.stringify({
                type: 'mcp.issue_ownership_bind_warn',
                server: 'planka',
                tenant: slug,
                cardId: String(created.id),
                canonicalIssue: reserved.canonicalIssue,
                msg: safeErr(bindErr),
              }),
            );
          }
          reserved = null;
        } else if (reserved) {
          await ownershipGuard?.release(callerCtx, reserved).catch(() => {});
          reserved = null;
        }
        audit(
          slug,
          'planka_create_card',
          created?.id ?? null,
          ['name', ...(a.description ? ['description'] : [])],
          persona,
          human?.email ?? null,
        );
        const createdId = created?.id != null ? String(created.id) : null;
        const createdItem =
          created && typeof created === 'object'
            ? (created as Record<string, unknown>)
            : createdId
              ? { id: createdId }
              : null;
        return {
          content: [
            {
              type: 'text' as const,
              text: `Created card (id: ${createdId ?? '?'}) in list ${a.listId}.\n${clip(created, 4000)}`,
            },
          ],
          structuredContent: {
            id: createdId,
            item: createdItem,
            reconciled: false,
          },
        };
      } catch (e) {
        if (reserved) {
          await ownershipGuard?.release(callerCtx, reserved).catch(() => {});
        }
        if (e instanceof IssueOwnershipGuardError) {
          return err(e.formatRefusal());
        }
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_update_card',
    {
      description: 'Partial-update a card (name, description, position). Write tier.',
      inputSchema: {
        cardId: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        position: z.number().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_update_card');
      const patch: Record<string, unknown> = {};
      if (a.name != null) patch.name = a.name;
      if (a.description != null) patch.description = a.description;
      if (a.position != null) patch.position = a.position;
      if (Object.keys(patch).length === 0)
        return err('Nothing to update: provide at least one of name, description, position.');
      try {
        const creds = credsOf();
        if (ownershipGuard?.isEnabledForTenant(slug) && (a.name != null || a.description != null)) {
          let resolved: Awaited<ReturnType<typeof cardBoard>>;
          try {
            resolved = await cardBoard(creds, a.cardId);
          } catch (readErr) {
            throw new IssueOwnershipGuardError({
              status: 503,
              code: 'issue_ownership_hold',
              message: `card ${a.cardId} could not be read before update (${safeErr(readErr)}); failing closed`,
            });
          }
          const existingIssue = extractCanonicalIssue({
            name: resolved.card?.item?.name,
            description: resolved.card?.item?.description,
          });
          const mergedName =
            a.name != null ? String(a.name) : String(resolved.card?.item?.name ?? '');
          const mergedDescription =
            a.description != null
              ? String(a.description)
              : String(resolved.card?.item?.description ?? '');
          const mergedIssue = extractCanonicalIssue({
            name: mergedName,
            description: mergedDescription,
          });
          const issuesToVerify: string[] = [];
          if (mergedIssue) issuesToVerify.push(mergedIssue.key);
          if (existingIssue && existingIssue.key !== mergedIssue?.key) {
            issuesToVerify.push(existingIssue.key);
          }
          if (issuesToVerify.length > 0) {
            const boardName = resolved.board?.item?.name ? String(resolved.board.item.name) : null;
            if (ownershipGuard.isBoardCovered(slug, { boardId: resolved.boardId, boardName })) {
              for (const canonicalIssueKey of issuesToVerify) {
                await ownershipGuard.verify(callerCtx, {
                  canonicalIssue: canonicalIssueKey,
                  boardId: resolved.boardId,
                  boardName,
                  currentCardId: a.cardId,
                });
              }
            }
          }
        }
        const updated = await updateCard(creds, a.cardId, patch);
        audit(
          slug,
          'planka_update_card',
          a.cardId,
          Object.keys(patch),
          persona,
          human?.email ?? null,
        );
        return ok(`Updated card ${a.cardId}.\n${clip(updated, 4000)}`);
      } catch (e) {
        if (e instanceof IssueOwnershipGuardError) {
          return err(e.formatRefusal());
        }
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_move_card',
    {
      description:
        "Move a card to another list, by list NAME from the board's active lists (board-conventions: Backlog, In Progress, QA, Question, Blockers, Admin Review [legacy alias Human Review], Done; workflow boards: This Week, Review, Published) or by list id. When the caller names either review list and the board has exactly one review list, the move resolves to that list. Mixed boards fail closed. Seat callers are held to boards they are members of, with both ends of a move on the same board and the target list active. Always after the `## REPORT` or `## REVIEW` comment. Write tier.",
      inputSchema: {
        cardId: z.string(),
        listName: z
          .string()
          .optional()
          .describe("Target list name (case-insensitive) on the card's board"),
        listId: z.string().optional().describe('Or the list id'),
        position: z.number().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_move_card');
      if (!isSeat && !a.listId && !a.listName) return err('Provide listName or listId.');
      try {
        const creds = credsOf();
        const guardActive = Boolean(ownershipGuard?.isEnabledForTenant(slug));
        let listId: string = isSeat
          ? // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            (await seatWriteScope(creds, 'planka_move_card', a))!
          : a.listId;
        let sourceCardBoard: Awaited<ReturnType<typeof cardBoard>> | null = null;
        if (!listId) {
          sourceCardBoard = await cardBoard(creds, a.cardId);
          const lists = listsView(sourceCardBoard.board).filter((l) => l.type === 'active');
          const resolved = resolveMoveTargetList(lists, String(a.listName));
          if ('error' in resolved) {
            if (resolved.error === 'ambiguous')
              return err(
                `Ambiguous review list '${a.listName}' on mixed board with multiple review lists (${(
                  resolved.matches || []
                )
                  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
                  .map((l: any) => l.name)
                  .join(', ')}). Pass listId. No data was modified.`,
              );
            return err(
              `No active list named '${a.listName}' on this board. Lists: ${
                // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
                lists.map((l: any) => l.name).join(', ')
              }. No data was modified.`,
            );
          }
          listId = String(resolved.list.id);
        }
        if (guardActive && ownershipGuard) {
          if (!sourceCardBoard) {
            try {
              sourceCardBoard = await cardBoard(creds, a.cardId);
            } catch (readErr) {
              throw new IssueOwnershipGuardError({
                status: 503,
                code: 'issue_ownership_hold',
                message: `card ${a.cardId} could not be read before move (${safeErr(readErr)}); failing closed`,
              });
            }
          }
          const issue = extractCanonicalIssue({
            name: sourceCardBoard.card?.item?.name,
            description: sourceCardBoard.card?.item?.description,
          });
          if (issue) {
            let targetBoardId = sourceCardBoard.boardId;
            let targetBoardName: string | null = sourceCardBoard.board?.item?.name
              ? String(sourceCardBoard.board.item.name)
              : null;
            let targetList: { name?: string; type?: string } | null =
              listsView(sourceCardBoard.board).find(
                // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
                (l: any) => String(l.id) === String(listId),
              ) ?? null;
            if (!targetList) {
              try {
                const listDoc = await getList(creds, listId);
                const resolvedBoardId = String(
                  listDoc?.item?.boardId ?? listDoc?.boardId ?? '',
                ).trim();
                if (!resolvedBoardId) {
                  throw new Error(`list ${listId} has no boardId`);
                }
                const targetBoard = await getBoard(creds, resolvedBoardId);
                targetBoardId = resolvedBoardId;
                targetBoardName = targetBoard?.item?.name ? String(targetBoard.item.name) : null;
                targetList = {
                  name: listDoc?.item?.name ? String(listDoc.item.name) : '',
                  type: listDoc?.item?.type ? String(listDoc.item.type) : 'active',
                };
              } catch (resolveErr) {
                throw new IssueOwnershipGuardError({
                  status: 503,
                  code: 'issue_ownership_hold',
                  message: `target board for list ${listId} could not be resolved before move (${safeErr(resolveErr)}); failing closed`,
                  canonicalIssue: issue.key,
                });
              }
            }
            const targetIsClosed =
              (targetList?.type != null && String(targetList.type).toLowerCase() !== 'active') ||
              /^(?:done|archived?|closed|trash|completed?)$/i.test(
                String(targetList?.name ?? '').trim(),
              );
            if (
              !targetIsClosed &&
              ownershipGuard.isBoardCovered(slug, {
                boardId: targetBoardId,
                boardName: targetBoardName,
              })
            ) {
              await ownershipGuard.verify(callerCtx, {
                canonicalIssue: issue.key,
                boardId: targetBoardId,
                boardName: targetBoardName,
                currentCardId: a.cardId,
              });
            }
          }
        }
        const moved = await moveCard(creds, a.cardId, listId, a.position);
        audit(
          slug,
          'planka_move_card',
          a.cardId,
          ['listId', 'position'],
          persona,
          human?.email ?? null,
        );
        return ok(
          `Moved card ${a.cardId} to list ${listId}${a.listName ? ` (${a.listName})` : ''}.\n${clip(moved, 4000)}`,
        );
      } catch (e) {
        if (e instanceof IssueOwnershipGuardError) {
          return err(e.formatRefusal());
        }
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_create_comment',
    {
      description:
        'Add a comment to a card. Requires board comment/write permission (editor role, or viewer with comment permission); read-only board visibility is insufficient. Seat callers are enforced fail-closed against their board membership role before writing. Write tier.',
      inputSchema: { cardId: z.string(), text: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_comment');
      let creds: TenantCreds | null = null;
      try {
        creds = credsOf();
        if (isSeat) await seatWriteScope(creds, 'planka_create_comment', a);
        if (ownershipGuard?.isEnabledForTenant(slug) && isDispatchHandoffComment(a.text)) {
          let resolved: Awaited<ReturnType<typeof cardBoard>>;
          try {
            resolved = await cardBoard(creds, a.cardId);
          } catch (readErr) {
            throw new IssueOwnershipGuardError({
              status: 503,
              code: 'issue_ownership_hold',
              message: `card ${a.cardId} could not be read before DISPATCH handoff (${safeErr(readErr)}); failing closed`,
            });
          }
          const issue = extractCanonicalIssue({
            name: resolved.card?.item?.name,
            description: resolved.card?.item?.description,
          });
          const boardName = resolved.board?.item?.name ? String(resolved.board.item.name) : null;
          if (
            issue &&
            ownershipGuard.isBoardCovered(slug, { boardId: resolved.boardId, boardName })
          ) {
            await ownershipGuard.handoff(callerCtx, {
              canonicalIssue: issue.key,
              cardId: a.cardId,
              boardId: resolved.boardId,
              boardName,
              targetPersona: extractDispatchTargetPersona(a.text),
            });
          }
        }
        const created = await createComment(creds, a.cardId, a.text);
        audit(
          slug,
          'planka_create_comment',
          created?.id ?? a.cardId,
          ['text'],
          persona,
          human?.email ?? null,
        );
        return ok(`Added comment to card ${a.cardId} (id: ${created?.id ?? '?'}).`);
      } catch (e) {
        if (e instanceof IssueOwnershipGuardError) {
          return err(e.formatRefusal());
        }
        if (creds && e instanceof PlankaHttpError && (e.status === 404 || e.status === 403)) {
          return err(await diagnoseCommentWriteError(creds, String(a.cardId ?? ''), e));
        }
        return err(safeErr(e));
      }
    },
  );

  // ---- Write tools of the spoke project workflow (plan C12). All gated by MCP_PLANKA_ALLOW_WRITES and
  // bound to THIS tenant's creds. Legacy cookbook pitfalls are honoured here and pinned in
  // src/test/pitfalls.test.ts (labels need a position and a palette colour, people by name never
  // e-mail, list ids resolved from board detail, no project-managers, no deletes, positions upfront).

  server.registerTool(
    'planka_add_label',
    {
      description:
        'Attach a label to a card by name. Fixed board-conventions labels (epic, planning, lane:*, tier:*, artifact:*, risk:R0..R2, needs-human, over-estimate, stalled, residual, retro) are created with the template colour when the board lacks them; a tenant-local label needs `color` from the Planka palette. Write tier.',
      inputSchema: {
        cardId: z.string(),
        label: z.string().describe('Label name'),
        color: z.string().optional().describe('Planka colour for a new tenant-local label'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_add_label');
      const fixed = FIXED_LABELS[a.label];
      const color = a.color ?? fixed;
      if (a.color && !(PLANKA_COLORS as readonly string[]).includes(a.color))
        return err(
          `'${a.color}' is not a Planka colour. Use one of: ${PLANKA_COLORS.join(', ')}. No data was modified.`,
        );
      try {
        const creds = credsOf();
        const { board, boardId } = await cardBoard(creds, a.cardId);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const labels: any[] = board?.included?.labels ?? [];
        let label = labels.find(
          (l) => String(l.name).toLowerCase() === String(a.label).toLowerCase(),
        );
        if (!label) {
          if (!color)
            return err(
              `Label '${a.label}' does not exist on this board and is not a fixed board-conventions label: pass color (${PLANKA_COLORS.join(', ')}). No data was modified.`,
            );
          label = await createLabel(creds, boardId, a.label, color, nextPosition(labels));
          audit(
            slug,
            'planka_add_label',
            label?.id ?? null,
            ['name', 'color', 'position'],
            persona,
            human?.email ?? null,
          );
        }
        if (
          (board?.included?.cardLabels ?? []).some(
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            (cl: any) => cl.cardId === a.cardId && cl.labelId === label.id,
          )
        ) {
          return ok(
            JSON.stringify({
              cardId: a.cardId,
              labelId: label.id,
              label: label.name,
              alreadyAttached: true,
            }),
          );
        }
        await addCardLabel(creds, a.cardId, String(label.id));
        audit(slug, 'planka_add_label', a.cardId, ['labelId'], persona, human?.email ?? null);
        return ok(
          JSON.stringify({
            cardId: a.cardId,
            labelId: label.id,
            label: label.name,
            created: !labels.includes(label),
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_remove_label',
    {
      description: 'Detach a label from a card by name. Write tier.',
      inputSchema: { cardId: z.string(), label: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_remove_label');
      try {
        const creds = credsOf();
        const { board } = await cardBoard(creds, a.cardId);
        const label = (board?.included?.labels ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (l: any) => String(l.name).toLowerCase() === String(a.label).toLowerCase(),
        );
        if (!label) return err(`No label named '${a.label}' on this board. No data was modified.`);
        await removeCardLabel(creds, a.cardId, String(label.id));
        audit(slug, 'planka_remove_label', a.cardId, ['labelId'], persona, human?.email ?? null);
        return ok(
          JSON.stringify({ cardId: a.cardId, labelId: label.id, label: label.name, removed: true }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_set_due_date',
    {
      description:
        "Set, complete or clear a card's due date (ISO date or date-time; null clears). Write tier.",
      inputSchema: {
        cardId: z.string(),
        dueDate: z.string().nullable().optional().describe('ISO 8601, or null to clear'),
        isDueCompleted: z.boolean().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_set_due_date');
      const patch: Record<string, unknown> = {};
      if (a.dueDate === null) patch.dueDate = null;
      else if (typeof a.dueDate === 'string') {
        if (!ISO_DATE_RE.test(a.dueDate) || Number.isNaN(Date.parse(a.dueDate)))
          return err(`dueDate '${a.dueDate}' is not an ISO 8601 date. No data was modified.`);
        patch.dueDate = new Date(a.dueDate).toISOString();
      }
      if (typeof a.isDueCompleted === 'boolean') patch.isDueCompleted = a.isDueCompleted;
      if (Object.keys(patch).length === 0)
        return err('Provide dueDate (or null) and/or isDueCompleted.');
      try {
        const updated = await updateCard(credsOf(), a.cardId, patch);
        audit(
          slug,
          'planka_set_due_date',
          a.cardId,
          Object.keys(patch),
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            cardId: a.cardId,
            dueDate: updated?.dueDate ?? patch.dueDate ?? null,
            isDueCompleted: updated?.isDueCompleted ?? patch.isDueCompleted ?? false,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_assign_member',
    {
      description:
        'Assign a person to a card (or remove them) by Planka username or display name, case-insensitive; never by e-mail (SSO users have none). Write tier.',
      inputSchema: {
        cardId: z.string(),
        user: z.string().describe('Username, display name or user id'),
        remove: z.boolean().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_assign_member');
      if (String(a.user).includes('@'))
        return err(
          'Look people up by username or name, not e-mail (SSO users have no e-mail in Planka). No data was modified.',
        );
      try {
        const creds = credsOf();
        const { board } = await cardBoard(creds, a.cardId);
        let user = findUser(board?.included?.users ?? [], a.user);
        if (!user) user = findUser((await listUsers(creds))?.items ?? [], a.user);
        if (!user) return err(`No Planka user named '${a.user}'. No data was modified.`);
        if (a.remove) {
          await removeCardMember(creds, a.cardId, String(user.id));
          audit(
            slug,
            'planka_assign_member',
            a.cardId,
            ['userId', 'remove'],
            persona,
            human?.email ?? null,
          );
          return ok(
            JSON.stringify({
              cardId: a.cardId,
              userId: user.id,
              user: user.username ?? user.name,
              removed: true,
            }),
          );
        }
        if (
          (board?.included?.cardMemberships ?? []).some(
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            (m: any) => m.cardId === a.cardId && m.userId === user.id,
          )
        ) {
          return ok(
            JSON.stringify({
              cardId: a.cardId,
              userId: user.id,
              user: user.username ?? user.name,
              alreadyAssigned: true,
            }),
          );
        }
        await addCardMember(creds, a.cardId, String(user.id));
        audit(slug, 'planka_assign_member', a.cardId, ['userId'], persona, human?.email ?? null);
        return ok(
          JSON.stringify({
            cardId: a.cardId,
            userId: user.id,
            user: user.username ?? user.name,
            assigned: true,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_add_checklist_item',
    {
      description:
        "Append an item to a card's checklist (default checklist 'Acceptance'; created when absent). One item per acceptance criterion; the reviewer ticks them. Write tier.",
      inputSchema: {
        cardId: z.string(),
        name: z.string().min(1),
        checklist: z.string().optional().describe('Checklist name (default Acceptance)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_add_checklist_item');
      const listName = a.checklist ?? 'Acceptance';
      try {
        const creds = credsOf();
        const card = await getCard(creds, a.cardId);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const taskLists: any[] = card?.included?.taskLists ?? [];
        let tl = taskLists.find((t) => String(t.name).toLowerCase() === listName.toLowerCase());
        if (!tl) {
          tl = await createTaskList(creds, a.cardId, listName, nextPosition(taskLists));
          audit(
            slug,
            'planka_add_checklist_item',
            tl?.id ?? null,
            ['taskList'],
            persona,
            human?.email ?? null,
          );
        }
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const tasks: any[] = (card?.included?.tasks ?? []).filter(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (t: any) => t.taskListId === tl.id,
        );
        const task = await createTask(creds, String(tl.id), a.name, nextPosition(tasks));
        audit(
          slug,
          'planka_add_checklist_item',
          task?.id ?? null,
          ['name', 'position'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            cardId: a.cardId,
            checklist: tl.name,
            taskListId: tl.id,
            taskId: task?.id ?? null,
            name: a.name,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_set_checklist_item',
    {
      description:
        'Tick or untick a checklist item by task id, or by card id + item name. Write tier.',
      inputSchema: {
        taskId: z.string().optional(),
        cardId: z.string().optional(),
        name: z.string().optional().describe('Item name on the card (with cardId)'),
        isCompleted: z.boolean(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_set_checklist_item');
      if (!a.taskId && !(a.cardId && a.name)) return err('Provide taskId, or cardId and name.');
      try {
        const creds = credsOf();
        let taskId: string = a.taskId;
        if (!taskId) {
          const card = await getCard(creds, a.cardId);
          const t = (card?.included?.tasks ?? []).find(
            // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
            (x: any) => String(x.name).toLowerCase() === String(a.name).toLowerCase(),
          );
          if (!t)
            return err(
              `No checklist item named '${a.name}' on card ${a.cardId}. No data was modified.`,
            );
          taskId = String(t.id);
        }
        const updated = await updateTask(creds, taskId, { isCompleted: a.isCompleted });
        audit(
          slug,
          'planka_set_checklist_item',
          taskId,
          ['isCompleted'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            taskId,
            name: updated?.name ?? a.name ?? null,
            isCompleted: updated?.isCompleted ?? a.isCompleted,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_create_board_from_template',
    {
      description:
        'Create a board from the board-conventions template in a project given by projectId or by its exact name (project); exactly one of the two. kind project: the seven lists (Backlog, In Progress, QA, Question, Blockers, Admin Review, Done), the fixed labels with their colours, the EPIC card (`## STATE` block, status intake, label epic) and the planning cards P1-P4 (label planning) in Backlog. kind workflow: the five lists (Backlog, This Week, In Progress, Review, Published), the fixed labels and the Cadence card. members are added as board editors (never project managers), and so are the default editors main, engineering, reviewer and coding-agent. Write tier.',
      inputSchema: {
        projectId: z
          .string()
          .optional()
          .describe(
            'Project id (from planka_list_projects). Give exactly one of projectId and project.',
          ),
        project: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Exact project name, resolved among the projects visible to the caller (e.g. 'Marketing', 'Cross-department'). Give exactly one of projectId and project.",
          ),
        name: z.string().min(1),
        kind: z.enum(['project', 'workflow']),
        epic: z
          .object({
            archetype: z.string().optional(),
            risk_class: z.string().optional(),
            owner: z.string().optional(),
            reviewer: z.string().optional(),
            contributors: z.array(z.string()).optional(),
            human: z.string().optional(),
            origin: z.string().optional(),
            estimate_usd: z.number().optional(),
            cap_usd: z.number().optional(),
            topology: z.string().optional(),
            prd: z.string().optional(),
            plan: z.string().optional(),
          })
          .optional(),
        cadence: z
          .object({
            owner: z.string().optional(),
            weekly_capacity: z.number().int().positive().optional(),
            publish_rules: z.string().optional(),
            due_date_rule: z.string().optional(),
          })
          .optional(),
        members: z
          .array(z.string())
          .optional()
          .describe('Usernames or names added as board editors'),
        position: z.number().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_board_from_template');
      if (a.kind !== 'project' && a.kind !== 'workflow')
        return err(`kind must be 'project' or 'workflow' (got '${a.kind}'). No board was created.`);
      const byId = typeof a.projectId === 'string' && a.projectId !== '';
      const byName = typeof a.project === 'string' && a.project !== '';
      if (byId === byName)
        return err(
          'Give exactly one of projectId and project (the exact project name). No board was created.',
        );
      try {
        const creds = credsOf();
        let projectId: string = a.projectId;
        if (byName) {
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          const visible: any[] = (await listProjects(creds))?.items ?? [];
          const matches = visible.filter((p) => p?.name === a.project);
          if (matches.length === 0) {
            const names = visible.map((p) => `'${p?.name}'`).join(', ') || 'none';
            return err(
              `No project named '${a.project}' is visible to you (visible: ${names}). Names match exactly. No board was created.`,
            );
          }
          if (matches.length > 1)
            return err(
              `${matches.length} projects are named '${a.project}' (ids ${matches.map((p) => p.id).join(', ')}): pass projectId instead. No board was created.`,
            );
          projectId = String(matches[0].id);
        }
        const project = await getProject(creds, projectId);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const existing: any[] = project?.included?.boards ?? project?.item?.boards ?? [];
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const users: any[] = project?.included?.users ?? [];
        const picked = await collectBoardEditors(creds, users, a.members ?? [], defaultEditors);
        if (picked.error) return err(picked.error);
        const members = picked.members;
        const membersSkipped = picked.skipped;
        const board = await createBoard(
          creds,
          projectId,
          a.name,
          a.position ?? nextPosition(existing),
        );
        const boardId = String(board.id);
        audit(
          slug,
          'planka_create_board_from_template',
          boardId,
          ['name', 'kind'],
          persona,
          human?.email ?? null,
        );
        const listNames = a.kind === 'project' ? [...PROJECT_LISTS] : [...WORKFLOW_LISTS];
        const listPos = positions(listNames.length);
        const lists: { id: string; name: string }[] = [];
        for (let i = 0; i < listNames.length; i++)
          lists.push({
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            id: String((await createList(creds, boardId, listNames[i]!, listPos[i]!)).id),
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            name: listNames[i]!,
          });
        const labelNames = Object.keys(FIXED_LABELS);
        const labelPos = positions(labelNames.length);
        const labels: Record<string, string> = {};
        for (let i = 0; i < labelNames.length; i++)
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          labels[labelNames[i]!] = String(
            (
              await createLabel(
                creds,
                boardId,
                // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
                labelNames[i]!,
                // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
                FIXED_LABELS[labelNames[i]!]!,
                // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
                labelPos[i]!,
              )
            ).id,
          );
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const backlog = lists[0]!;
        const cards: { id: string; name: string }[] = [];
        if (a.kind === 'project') {
          const epic = await createCard(creds, backlog.id, {
            name: `EPIC — ${a.name}`,
            description: epicDescription(a.name, a.epic ?? {}),
            position: 65536,
          });
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          await addCardLabel(creds, String(epic.id), labels.epic!);
          cards.push({ id: String(epic.id), name: epic.name });
          const owner = a.epic?.owner ?? null;
          const planPos = positions(PLANNING_CARDS.length + 1).slice(1);
          for (let i = 0; i < PLANNING_CARDS.length; i++) {
            const no = `P${i + 1}`;
            const c = await createCard(creds, backlog.id, {
              // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              name: PLANNING_CARDS[i]!,
              description: planningDescription(no, owner, i === 0 ? [] : [`P${i}`]),
              // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              position: planPos[i]!,
            });
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            await addCardLabel(creds, String(c.id), labels.planning!);
            cards.push({ id: String(c.id), name: c.name });
          }
        } else {
          const cadence = await createCard(creds, backlog.id, {
            name: `Cadence — ${a.name}`,
            description: cadenceDescription(a.name, a.cadence ?? {}),
            position: 65536,
          });
          cards.push({ id: String(cadence.id), name: cadence.name });
        }
        // One membership at a time; an already-present member (409, e.g. the API user that created the
        // board) is reported, not fatal, so the remaining editors are still added.
        const membersAlreadyPresent = await grantBoardEditors(creds, boardId, members);
        const membersPending = recordRequesterPendingGrant({
          enabled: pendingMembership?.enabled === true,
          store: pendingMembership?.store,
          tenant: slug,
          subject: pendingMembership?.verifiedSubject ?? '',
          boardId,
          projectId,
          project,
        });
        audit(
          slug,
          'planka_create_board_from_template',
          boardId,
          ['lists', 'labels', 'cards', ...(members.length ? ['members'] : [])],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            boardId,
            projectId,
            name: a.name,
            kind: a.kind,
            lists,
            labels,
            cards,
            members: members.map((u) => u.username ?? u.name),
            membersAlreadyPresent,
            membersSkipped,
            ...(membersPending ? { membersPending: true } : {}),
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_rename_board',
    {
      description: 'Rename a board (closeout notes, moves). Write tier.',
      inputSchema: { boardId: z.string(), name: z.string().min(1) },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_rename_board');
      try {
        const updated = await updateBoard(credsOf(), a.boardId, { name: a.name });
        audit(slug, 'planka_rename_board', a.boardId, ['name'], persona, human?.email ?? null);
        return ok(JSON.stringify({ boardId: a.boardId, name: updated?.name ?? a.name }));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  const projectChoice = z.object({
    projectId: z
      .string()
      .optional()
      .describe('Project id. Give exactly one of projectId and project.'),
    project: z
      .string()
      .min(1)
      .optional()
      .describe('Exact project name among the projects visible to the caller.'),
  });

  async function resolveProject(
    creds: TenantCreds,
    a: { projectId?: string; project?: string },
  ): Promise<{ projectId: string } | { error: string }> {
    const byId = typeof a.projectId === 'string' && a.projectId !== '';
    const byName = typeof a.project === 'string' && a.project !== '';
    if (byId === byName)
      return {
        error:
          'Give exactly one of projectId and project (the exact project name). Nothing was modified.',
      };
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (byId) return { projectId: a.projectId! };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const visible: any[] = (await listProjects(creds))?.items ?? [];
    const matches = visible.filter((p) => p?.name === a.project);
    if (matches.length === 0) {
      const names = visible.map((p) => `'${p?.name}'`).join(', ') || 'none';
      return {
        error: `No project named '${a.project}' is visible to you (visible: ${names}). Names match exactly. Nothing was modified.`,
      };
    }
    if (matches.length > 1)
      return {
        error: `${matches.length} projects are named '${a.project}' (ids ${matches.map((p) => p.id).join(', ')}): pass projectId instead. Nothing was modified.`,
      };
    return { projectId: String(matches[0].id) };
  }

  server.registerTool(
    'planka_create_project',
    {
      description:
        'Create a Planka project. type defaults to shared (visible to admins and its managers). private is visible only to its owner. Write tier. Does not delete anything.',
      inputSchema: {
        name: z.string().min(1),
        description: z.string().optional(),
        type: z.enum(['shared', 'private']).optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_project');
      try {
        const created = await createProject(credsOf(), {
          name: a.name,
          description: a.description,
          type: a.type,
        });
        audit(
          slug,
          'planka_create_project',
          created?.id ?? null,
          ['name', 'type'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            projectId: created?.id ?? null,
            name: created?.name ?? a.name,
            type: created?.type ?? a.type ?? 'shared',
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_update_project',
    {
      description:
        'Rename a project or replace its description. Write tier. Does not delete the project.',
      inputSchema: {
        projectId: z.string(),
        name: z.string().min(1).optional(),
        description: z.string().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_update_project');
      if (a.name == null && a.description == null)
        return err('Give name or description. Nothing was modified.');
      try {
        const patch: Record<string, unknown> = {};
        if (a.name != null) patch.name = a.name;
        if (a.description != null) patch.description = a.description;
        const updated = await updateProject(credsOf(), a.projectId, patch);
        audit(
          slug,
          'planka_update_project',
          a.projectId,
          Object.keys(patch),
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({ projectId: a.projectId, name: updated?.name ?? a.name ?? null }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_create_board',
    {
      description:
        'Create an empty board in a project (projectId or exact project name; exactly one). The default editors main, engineering, reviewer and coding-agent are added as board editors when those Planka users exist, and so is anyone named in members. This does not seed lists or labels; use planka_create_board_from_template for a board-conventions board. Write tier.',
      inputSchema: {
        ...projectChoice.shape,
        name: z.string().min(1),
        position: z.number().optional(),
        members: z
          .array(z.string())
          .optional()
          .describe('Usernames or display names added as board editors'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_board');
      try {
        const creds = credsOf();
        const resolved = await resolveProject(creds, a);
        if ('error' in resolved) return err(resolved.error);
        const project = await getProject(creds, resolved.projectId);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const existing: any[] = project?.included?.boards ?? [];
        const picked = await collectBoardEditors(
          creds,
          project?.included?.users ?? [],
          a.members ?? [],
          defaultEditors,
        );
        if (picked.error) return err(picked.error);
        const board = await createBoard(
          creds,
          resolved.projectId,
          a.name,
          a.position ?? nextPosition(existing),
        );
        const boardId = String(board.id);
        const membersAlreadyPresent = await grantBoardEditors(creds, boardId, picked.members);
        const membersPending = recordRequesterPendingGrant({
          enabled: pendingMembership?.enabled === true,
          store: pendingMembership?.store,
          tenant: slug,
          subject: pendingMembership?.verifiedSubject ?? '',
          boardId,
          projectId: resolved.projectId,
          project,
        });
        audit(
          slug,
          'planka_create_board',
          boardId,
          ['name', ...(picked.members.length ? ['members'] : [])],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            boardId,
            projectId: resolved.projectId,
            name: board?.name ?? a.name,
            members: picked.members.map((u) => u.username ?? u.name),
            membersAlreadyPresent,
            membersSkipped: picked.skipped,
            ...(membersPending ? { membersPending: true } : {}),
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );
  // ---- List tools (hub roadmap boards, 2026-10-08). Write tier, same gate as planka_create_card. Planka lists
  // are never deleted here: planka_archive_list closes an EMPTY list, prefixes its name and moves it last.

  server.registerTool(
    'planka_create_list',
    {
      description:
        'Create an active list on a board, after the last list unless position is given. Write tier.',
      inputSchema: {
        boardId: z.string().describe('Board id'),
        name: z.string().min(1).max(128).describe('List name'),
        position: z
          .number()
          .nonnegative()
          .optional()
          .describe('Planka position (lists are spaced 65536 apart)'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_list');
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const finite = listsView(board).filter((l) => FINITE_LIST_TYPES.has(l.type));
        const position = typeof a.position === 'number' ? a.position : nextPosition(finite);
        const created = await createList(creds, a.boardId, a.name, position, 'active');
        audit(
          slug,
          'planka_create_list',
          created?.id ?? null,
          ['name', 'position'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            boardId: a.boardId,
            listId: created?.id ?? null,
            name: created?.name ?? a.name,
            position: created?.position ?? position,
            type: created?.type ?? 'active',
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_update_list',
    {
      description:
        'Rename a list and/or change its position on its board (lists are spaced 65536 apart; planka_list_lists shows the current positions). Never moves a list to another board. Write tier.',
      inputSchema: {
        listId: z.string().describe('List id'),
        name: z.string().min(1).max(128).optional().describe('New name'),
        position: z.number().nonnegative().optional().describe('New Planka position'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_update_list');
      const patch: { name?: string; position?: number } = {};
      if (a.name != null) patch.name = a.name;
      if (a.position != null) patch.position = a.position;
      if (Object.keys(patch).length === 0)
        return err('Nothing to update: provide name and/or position. No data was modified.');
      try {
        const creds = credsOf();
        const current = await getList(creds, a.listId);
        if (!current?.item?.id) return err(`list ${a.listId} not found. No data was modified.`);
        const updated = await updateList(creds, a.listId, patch);
        audit(
          slug,
          'planka_update_list',
          a.listId,
          Object.keys(patch),
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            listId: a.listId,
            boardId: String(updated?.boardId ?? current.item.boardId ?? ''),
            name: updated?.name ?? patch.name ?? current.item.name,
            position: updated?.position ?? patch.position ?? current.item.position,
            previousName: current.item.name,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_archive_list',
    {
      description:
        'Archive an EMPTY list: Planka has no list archive and this server never deletes a list, so the list is set to type closed, renamed with the `[ARCHIVED yyyy-mm-dd]` prefix and moved after the last list. Refuses while the list still holds cards (move them first). Reversible with planka_update_list. Write tier.',
      inputSchema: { listId: z.string().describe('List id') },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_archive_list');
      try {
        const creds = credsOf();
        const current = await getList(creds, a.listId);
        const item = current?.item;
        if (!item?.id) return err(`list ${a.listId} not found. No data was modified.`);
        const name = String(item.name ?? '');
        if (ARCHIVED_LIST_RE.test(name) && item.type === 'closed')
          return ok(
            JSON.stringify({
              listId: a.listId,
              boardId: String(item.boardId ?? ''),
              name,
              alreadyArchived: true,
            }),
          );
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const cards: any[] = current?.included?.cards ?? [];
        if (cards.length > 0)
          return err(
            `Refused: list '${name}' still holds ${cards.length} card(s). Move them to another list first. No data was modified.`,
          );
        const board = await getBoard(creds, String(item.boardId));
        const finite = listsView(board).filter(
          (l) => FINITE_LIST_TYPES.has(l.type) && l.id !== String(item.id),
        );
        const stamp = new Date().toISOString().slice(0, 10);
        const archivedName = ARCHIVED_LIST_RE.test(name)
          ? name
          : `[ARCHIVED ${stamp}] ${name}`.slice(0, 128);
        const position = nextPosition(finite);
        const updated = await updateList(creds, a.listId, {
          name: archivedName,
          type: 'closed',
          position,
        });
        audit(
          slug,
          'planka_archive_list',
          a.listId,
          ['name', 'type', 'position'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            listId: a.listId,
            boardId: String(item.boardId ?? ''),
            name: updated?.name ?? archivedName,
            type: updated?.type ?? 'closed',
            position: updated?.position ?? position,
            archived: true,
            previousName: name,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_create_label',
    {
      description:
        'Create a label on a board (the label itself, not a card attachment). color must be a Planka palette name. Write tier. Attaching a label to a card is planka_add_label.',
      inputSchema: {
        boardId: z.string(),
        name: z.string().min(1),
        color: z.string().min(1),
        position: z.number().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_create_label');
      if (!(PLANKA_COLORS as readonly string[]).includes(a.color))
        return err(`Color '${a.color}' is not a Planka palette color. Nothing was modified.`);
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const position = a.position ?? nextPosition(board?.included?.labels ?? []);
        const created = await createLabel(creds, a.boardId, a.name, a.color, position);
        audit(
          slug,
          'planka_create_label',
          created?.id ?? null,
          ['name', 'color', 'position'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            labelId: created?.id ?? null,
            boardId: a.boardId,
            name: created?.name ?? a.name,
            color: created?.color ?? a.color,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_update_label',
    {
      description:
        'Rename a label, change its palette color, or move it. boardId is required so the label is confirmed on that board before the write. Write tier.',
      inputSchema: {
        boardId: z.string(),
        labelId: z.string(),
        name: z.string().min(1).optional(),
        color: z.string().min(1).optional(),
        position: z.number().optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_update_label');
      if (a.name == null && a.color == null && a.position == null)
        return err('Give name, color, or position. Nothing was modified.');
      if (a.color != null && !(PLANKA_COLORS as readonly string[]).includes(a.color))
        return err(`Color '${a.color}' is not a Planka palette color. Nothing was modified.`);
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const label = (board?.included?.labels ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (x: any) => String(x?.id) === String(a.labelId),
        );
        if (!label)
          return err(`Label ${a.labelId} is not on board ${a.boardId}. Nothing was modified.`);
        const patch: Record<string, unknown> = {};
        if (a.name != null) patch.name = a.name;
        if (a.color != null) patch.color = a.color;
        if (a.position != null) patch.position = a.position;
        const updated = await updateLabel(creds, a.labelId, patch);
        audit(
          slug,
          'planka_update_label',
          a.labelId,
          Object.keys(patch),
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            labelId: a.labelId,
            boardId: a.boardId,
            name: updated?.name ?? a.name ?? label.name,
            color: updated?.color ?? a.color ?? label.color,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_add_board_member',
    {
      description:
        'Add a person to a board, or change their board role. role is editor or viewer. Planka has no board role named manager; a project manager is planka_add_project_manager. user is a username or display name, never an email. An existing member whose role already matches is left as-is. Write tier.',
      inputSchema: {
        boardId: z.string(),
        user: z.string().min(1),
        role: z.enum(BOARD_ROLES).optional(),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_add_board_member');
      const role = a.role ?? 'editor';
      if (String(a.user).includes('@'))
        return err('user must be a username or display name, not an email. Nothing was modified.');
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const user = findUser(
          [...(board?.included?.users ?? []), ...((await listUsers(creds))?.items ?? [])],
          a.user,
        );
        if (!user) return err(`No Planka user named '${a.user}'. Nothing was modified.`);
        const existing = (board?.included?.boardMemberships ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (m: any) => String(m?.userId) === String(user.id),
        );
        if (existing && String(existing.role ?? 'editor') === role) {
          return ok(
            JSON.stringify({
              boardId: a.boardId,
              userId: String(user.id),
              username: user.username ?? user.name,
              role,
              alreadyMember: true,
            }),
          );
        }
        if (existing) {
          const updated = await updateBoardMembership(creds, String(existing.id), role);
          audit(
            slug,
            'planka_add_board_member',
            a.boardId,
            ['userId', 'role'],
            persona,
            human?.email ?? null,
          );
          return ok(
            JSON.stringify({
              boardId: a.boardId,
              membershipId: String(existing.id),
              userId: String(user.id),
              username: user.username ?? user.name,
              role: updated?.role ?? role,
              updated: true,
            }),
          );
        }
        const created = await addBoardMember(creds, a.boardId, String(user.id), role);
        audit(
          slug,
          'planka_add_board_member',
          a.boardId,
          ['userId', 'role'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            boardId: a.boardId,
            membershipId: created?.id ?? null,
            userId: String(user.id),
            username: user.username ?? user.name,
            role,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_remove_board_member',
    {
      description:
        'Remove a person from a board. user is a username or display name, never an email. Write tier. Does not delete the Planka user.',
      inputSchema: { boardId: z.string(), user: z.string().min(1) },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_remove_board_member');
      if (String(a.user).includes('@'))
        return err('user must be a username or display name, not an email. Nothing was modified.');
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const user = findUser(
          [...(board?.included?.users ?? []), ...((await listUsers(creds))?.items ?? [])],
          a.user,
        );
        if (!user) return err(`No Planka user named '${a.user}'. Nothing was modified.`);
        const existing = (board?.included?.boardMemberships ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (m: any) => String(m?.userId) === String(user.id),
        );
        if (!existing)
          return err(
            `${user.username ?? a.user} is not a member of board ${a.boardId}. Nothing was modified.`,
          );
        await deleteBoardMembership(creds, String(existing.id));
        audit(
          slug,
          'planka_remove_board_member',
          a.boardId,
          ['userId'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            boardId: a.boardId,
            membershipId: String(existing.id),
            userId: String(user.id),
            username: user.username ?? user.name,
            removed: true,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_add_project_manager',
    {
      description:
        "Make a person a manager of a project (Planka project-manager, the manager role). projectId or the exact project name; exactly one. user is a username or display name, never an email. Planka only accepts this from an admin or an existing project manager, and the target user must already be allowed to manage projects. This tool does not change a user's global Planka role. Write tier.",
      inputSchema: { ...projectChoice.shape, user: z.string().min(1) },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_add_project_manager');
      if (String(a.user).includes('@'))
        return err('user must be a username or display name, not an email. Nothing was modified.');
      try {
        const creds = credsOf();
        const resolved = await resolveProject(creds, a);
        if ('error' in resolved) return err(resolved.error);
        const user = findUser((await listUsers(creds))?.items ?? [], a.user);
        if (!user) return err(`No Planka user named '${a.user}'. Nothing was modified.`);
        const project = await getProject(creds, resolved.projectId);
        const existing = (project?.included?.projectManagers ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (m: any) => String(m?.userId) === String(user.id),
        );
        if (existing)
          return ok(
            JSON.stringify({
              projectId: resolved.projectId,
              managerId: String(existing.id),
              userId: String(user.id),
              username: user.username ?? user.name,
              role: 'manager',
              alreadyManager: true,
            }),
          );
        const created = await addProjectManager(creds, resolved.projectId, String(user.id));
        audit(
          slug,
          'planka_add_project_manager',
          resolved.projectId,
          ['userId'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            projectId: resolved.projectId,
            managerId: created?.id ?? null,
            userId: String(user.id),
            username: user.username ?? user.name,
            role: 'manager',
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_remove_project_manager',
    {
      description:
        "Remove a person's project-manager role. projectId or the exact project name; exactly one. user is a username or display name, never an email. Write tier. Does not delete the user or their board memberships.",
      inputSchema: { ...projectChoice.shape, user: z.string().min(1) },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_remove_project_manager');
      if (String(a.user).includes('@'))
        return err('user must be a username or display name, not an email. Nothing was modified.');
      try {
        const creds = credsOf();
        const resolved = await resolveProject(creds, a);
        if ('error' in resolved) return err(resolved.error);
        const user = findUser((await listUsers(creds))?.items ?? [], a.user);
        if (!user) return err(`No Planka user named '${a.user}'. Nothing was modified.`);
        const project = await getProject(creds, resolved.projectId);
        const existing = (project?.included?.projectManagers ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (m: any) => String(m?.userId) === String(user.id),
        );
        if (!existing)
          return err(
            `${user.username ?? a.user} is not a manager of project ${resolved.projectId}. Nothing was modified.`,
          );
        await deleteProjectManager(creds, String(existing.id));
        audit(
          slug,
          'planka_remove_project_manager',
          resolved.projectId,
          ['userId'],
          persona,
          human?.email ?? null,
        );
        return ok(
          JSON.stringify({
            projectId: resolved.projectId,
            managerId: String(existing.id),
            userId: String(user.id),
            username: user.username ?? user.name,
            role: 'manager',
            removed: true,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_archive_board',
    {
      description:
        "DESTRUCTIVE closeout. Archive a project board: refuses unless the EPIC card's `## STATE` block reads status done. Planka has no board-archive flag, so the board is renamed with the `[ARCHIVED yyyy-mm-dd]` prefix and stays readable. Nothing is deleted. To delete the board, use planka_delete_board. The governed gateway records this as tier destructive.",
      inputSchema: { boardId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_archive_board');
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const name = String(board?.item?.name ?? '');
        if (/^\[ARCHIVED \d{4}-\d{2}-\d{2}\]/.test(name))
          return ok(JSON.stringify({ boardId: a.boardId, name, alreadyArchived: true }));
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const cards: any[] = board?.included?.cards ?? [];
        const epic =
          cards
            .map((c) => ({ c, s: parseStateBlock(c.description).state }))
            .find((x) => x.s?.card === 'EPIC') ?? null;
        if (!epic)
          return err(
            `Board ${a.boardId} has no EPIC card with a \`## STATE\` block; archive it by hand if it is not a project board. No data was modified.`,
          );
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const status = epic.s!.status;
        if (status !== 'done')
          return err(
            `Refused: the EPIC's status is '${status}', not 'done'. Close the project first (project-close). No data was modified.`,
          );
        const stamp = new Date().toISOString().slice(0, 10);
        const updated = await updateBoard(creds, a.boardId, {
          name: `[ARCHIVED ${stamp}] ${name}`,
        });
        audit(slug, 'planka_archive_board', a.boardId, ['name'], persona, human?.email ?? null);
        return ok(
          JSON.stringify({
            boardId: a.boardId,
            name: updated?.name ?? `[ARCHIVED ${stamp}] ${name}`,
            archived: true,
            epicId: epic.c.id,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_delete_card',
    {
      description:
        'DESTRUCTIVE. Delete a card permanently. The name is the action: the card is removed, not archived. Audited. The governed gateway requires an approval record for this tier on every tenant.',
      inputSchema: { cardId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_delete_card');
      try {
        await deleteCard(credsOf(), a.cardId);
        audit(slug, 'planka_delete_card', a.cardId, [], persona, human?.email ?? null);
        return ok(`Deleted card ${a.cardId}.`);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_delete_list',
    {
      description:
        'DESTRUCTIVE. Delete a list permanently, including the cards Planka removes with it. The name is the action. Audited. Archiving a list without deleting it is planka_archive_list.',
      inputSchema: { listId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_delete_list');
      try {
        await deleteList(credsOf(), a.listId);
        audit(slug, 'planka_delete_list', a.listId, [], persona, human?.email ?? null);
        return ok(`Deleted list ${a.listId}.`);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_delete_label',
    {
      description:
        'DESTRUCTIVE. Delete a label from a board. boardId is required so the label is confirmed on that board before the delete. Audited. Detaching a label from one card is planka_remove_label.',
      inputSchema: { boardId: z.string(), labelId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_delete_label');
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const label = (board?.included?.labels ?? []).find(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (x: any) => String(x?.id) === String(a.labelId),
        );
        if (!label)
          return err(`Label ${a.labelId} is not on board ${a.boardId}. Nothing was modified.`);
        await deleteLabel(creds, a.labelId);
        audit(slug, 'planka_delete_label', a.labelId, ['name'], persona, human?.email ?? null);
        return ok(
          JSON.stringify({
            labelId: a.labelId,
            boardId: a.boardId,
            name: label.name,
            deleted: true,
          }),
        );
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_delete_board',
    {
      description:
        'DESTRUCTIVE. Delete a board permanently, including its lists and cards. The name is the action. Audited. The closeout rename that keeps the board readable is planka_archive_board.',
      inputSchema: { boardId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_delete_board');
      try {
        const creds = credsOf();
        const board = await getBoard(creds, a.boardId);
        const name = String(board?.item?.name ?? '');
        await deleteBoard(creds, a.boardId);
        audit(slug, 'planka_delete_board', a.boardId, ['name'], persona, human?.email ?? null);
        return ok(JSON.stringify({ boardId: a.boardId, name, deleted: true }));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  server.registerTool(
    'planka_delete_project',
    {
      description:
        'DESTRUCTIVE. Delete a project permanently. Refuses while the project still has boards: delete those with planka_delete_board first (Planka answers a project that still has boards with 422). Does not cascade. Audited.',
      inputSchema: { projectId: z.string() },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      if (!allowWrites) return denyWrites('planka_delete_project');
      try {
        const creds = credsOf();
        const project = await getProject(creds, a.projectId);
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const boards: any[] = project?.included?.boards ?? [];
        if (boards.length) {
          const ids = boards
            .map((b) => String(b?.id))
            .filter(Boolean)
            .join(', ');
          return err(
            `Refused: project ${a.projectId} still has ${boards.length} board(s) (${ids}). Delete them with planka_delete_board first. Nothing was modified.`,
          );
        }
        const name = String(project?.item?.name ?? '');
        await deleteProject(creds, a.projectId);
        audit(slug, 'planka_delete_project', a.projectId, ['name'], persona, human?.email ?? null);
        return ok(JSON.stringify({ projectId: a.projectId, name, deleted: true }));
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  mcp.registerTool(
    'deploy_seed_board',
    {
      description:
        "Seed a customer-install board from deploy/templates/<profile>.yaml. Creates a project-template board (or reuses boardId, or a board already named 'Install · <customer>' in projectId), then adds one list per phase, the cards, Checklist task lists, and owner:* labels. Each card description starts with <!-- deploy-key: ... --> so a re-run adds only what is missing. dryRun returns the plan and writes nothing. Write tier; dryRun is allowed while writes are off.",
      inputSchema: {
        customer: z
          .string()
          .min(1)
          .max(80)
          .describe('Customer or hub name, used in the board title. Not a secret.'),
        profile: z
          .string()
          .min(1)
          .max(41)
          .describe('Install profile id, for example azure-customer or gcp-hub.'),
        projectId: z
          .string()
          .optional()
          .describe('Project to create the board in. Required to write unless boardId is set.'),
        boardId: z.string().optional().describe('Reuse this board instead of creating one.'),
        dryRun: z.boolean().optional().describe('Return the plan and write nothing.'),
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    async (a: any) => {
      // biome-ignore lint/suspicious/noImplicitAnyLet: inferred any is existing; annotating changes types
      let manifest;
      try {
        manifest = loadProfile(String(a.profile ?? ''));
      } catch (e) {
        return err(safeErr(e));
      }
      const dryRun = a.dryRun === true;
      if (!dryRun && !allowWrites) return denyWrites('deploy_seed_board');
      try {
        const needsPlanka = !dryRun || Boolean(a.projectId || a.boardId);
        const client = needsPlanka
          ? plankaSeedClient(credsOf(), async (projectId, boardId) => {
              const project = await getProject(credsOf(), projectId);
              const picked = await collectBoardEditors(
                credsOf(),
                project?.included?.users ?? [],
                [],
                defaultEditors,
              );
              if (picked.error) throw new Error(picked.error);
              await grantBoardEditors(credsOf(), boardId, picked.members);
            })
          : null;
        const plan = await seedInstall(manifest, client, {
          customer: String(a.customer ?? ''),
          profile: manifest.metadata.name,
          projectId: a.projectId,
          boardId: a.boardId,
          dryRun,
        });
        if (!dryRun)
          audit(
            slug,
            'deploy_seed_board',
            plan.board.id,
            ['customer', 'profile', 'board'],
            persona,
            human?.email ?? null,
          );
        return jsonReply(plan, 80000);
      } catch (e) {
        return err(safeErr(e));
      }
    },
  );

  return mcp;
}

export function createApp(env: NodeJS.ProcessEnv = process.env) {
  const allowWrites = env.MCP_PLANKA_ALLOW_WRITES === 'true';
  const credsDir = env.MCP_TENANT_CREDS_DIR ?? '';
  const credsBySlug = credsDir
    ? loadTenantCredsFromDir(credsDir, env.PLANKA_URL_TEMPLATE, env)
    : loadTenantCreds(
        env,
        (env.MCP_TENANT_SLUGS ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
  const resolver = new TenantResolver(credsBySlug, credsDir || null, env.PLANKA_URL_TEMPLATE, env);
  const pubKey = env.AXLE_TENANT_PUBLIC_KEY_FILE
    ? readFileSync(env.AXLE_TENANT_PUBLIC_KEY_FILE, 'utf8')
    : (env.AXLE_TENANT_PUBLIC_KEY ?? null);
  const tenantHeader = new TenantHeader({ publicKeyPem: pubKey || null });
  const defaultEditors = defaultBoardEditors(env);
  const ownershipGuard = createIssueOwnershipGuard(env);
  const pendingMembership: PendingMembershipRuntime = {
    enabled: pendingMembershipEnabled(env),
    store: new MemoryPendingMembershipStore(),
  };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req, res) =>
    res.status(200).json({
      ok: true,
      service: 'mcp-planka',
      version: VERSION,
      tenantsConfigured: resolver.tenantCount,
      writes: allowWrites,
      verifyingGatewaySignature: tenantHeader.verifying,
      issueOwnershipEnabled: ownershipGuard.enabled,
    }),
  );

  const mcpHandler = async (req: Request, res: Response) => {
    const identity = tenantHeader.resolve(req.headers);
    const slug = identity?.slug ?? null;
    if (!identity || !slug) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: no valid tenant identity from the governed gateway',
        },
        id: null,
      });
      return;
    }
    try {
      const server = buildMcpServer(
        slug,
        resolver,
        allowWrites,
        identity.persona,
        identity.human,
        defaultEditors,
        {
          actorKind: identity.actorKind,
          directHuman: identity.directHuman,
          requestId: identity.requestId,
        },
        ownershipGuard,
        pendingMembership,
      );
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        transport.close();
        server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    } catch (e: any) {
      console.error(
        JSON.stringify({
          type: 'mcp.error',
          server: 'planka',
          tenant: slug,
          persona: identity.persona ?? undefined,
          actorKind: identity.actorKind,
          humanSubject: identity.human?.subject ?? undefined,
          humanEmail: identity.human?.email ?? undefined,
          turnId: identity.human?.turnId ?? undefined,
          requestId: identity.requestId ?? undefined,
          msg: String(e?.message ?? e).slice(0, 300),
        }),
      );
      if (!res.headersSent)
        res
          .status(500)
          .json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  };
  app.post('/mcp', mcpHandler);
  app.get('/mcp', (_req, res) =>
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server)' },
      id: null,
    }),
  );
  app.delete('/mcp', (_req, res) =>
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server)' },
      id: null,
    }),
  );
  return { app, resolver, allowWrites, tenantHeader };
}

if (process.argv[1] && /server\.js$/.test(process.argv[1])) {
  const PORT = parseInt(process.env.PORT ?? '8080', 10);
  const { app, resolver, allowWrites, tenantHeader } = createApp();
  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        type: 'mcp.start',
        server: 'planka',
        version: VERSION,
        port: PORT,
        tenantsConfigured: resolver.tenantCount,
        writes: allowWrites,
        verifyingGatewaySignature: tenantHeader.verifying,
      }),
    );
  });
}
