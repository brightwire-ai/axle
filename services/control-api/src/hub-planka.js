// Hub Planka proxy for Axle MCP (docs/runbooks/axle-mcp-hub-planka.md).
//
// mcp-axle does not hold Planka credentials and does not mint a tenant JWT
// (tokens:mint is forbidden for the human role). A hub-admin calls a typed
// planka_* tool. Reads may use the hub tenant API key (the same key the sweep
// uses) because they do not appear as a person in the Planka UI. Writes and
// comments use that hub admin's own Planka API key, minted for their Keycloak
// email and selected only after the OIDC subject and email match a binding.
// Unbound, mismatched, or not-yet-loaded credentials fail closed and do not
// call the gateway as the hub tenant. Spoke slugs cannot be named. Destructive
// tools are not forwarded. planka_archive_board is answered here and reaches
// the gateway only as planka_rename_board.

import {
  ASSISTANT_PLANKA_WRITE_TOOLS,
  isAllowedAssistantCardMove,
  isRestrictedAssistantPrincipal,
} from './assistant-session-contract.js';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import {
  archiveEligibility,
  assertPlankaArguments,
  HUB_PLANKA_ARCHIVE_RULES,
  HUB_PLANKA_CLIENTS,
  HUB_PLANKA_POLICY_VERSION,
  hubPlankaTool,
  humanReviewRows,
  plankaMentionAnswered,
} from './hub-planka-contract.js';
import { HumanPlankaBindings, humanCredentialNotLoadedMessage } from './human-planka-bindings.js';
import {
  cardIdFromPlankaCreate,
  issueFromTrustedCardMetadata,
  ownerIdentityForPrincipal,
} from './issue-ownership.js';
import { log } from './log.js';
import { mapLimit } from './pullsweep.js';

const HUMAN_REVIEW_LIMIT_DEFAULT = 200;
const HUMAN_REVIEW_CONCURRENCY = 4;
const UNANSWERED_MAX_CARDS = 60;

const INDEX_TTL_MS = 15_000;
const ID_KEYS = ['projectId', 'boardId', 'cardId', 'listId', 'taskId', 'labelId'];
const INDEX_INVALIDATING_TOOLS = new Set([
  'planka_create_project',
  'planka_update_project',
  'planka_create_board',
  'planka_create_board_from_template',
  'planka_rename_board',
]);
const LIST_CACHE_INVALIDATING_TOOLS = new Set([
  'planka_create_list',
  'planka_update_list',
  'planka_archive_list',
]);

function sanitize(message) {
  return String(message || 'planka call failed')
    .replace(/x-api-key[^,;\s]*/gi, 'x-api-key=[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .slice(0, 400);
}

function cardBoardId(doc) {
  const item = doc?.item && typeof doc.item === 'object' ? doc.item : null;
  const id = item?.boardId ?? doc?.boardId;
  return id == null || id === '' ? '' : String(id);
}

export function plankaAuditFields(args) {
  return Object.keys(args || {})
    .filter((key) => !ID_KEYS.includes(key))
    .sort();
}

export class HubPlanka {
  /**
   * client: GatewayToolClient (call(slug, name, args)). Null when the tenant
   * JWT signer is not configured; the route then fails closed.
   */
  constructor({
    slug = 'hub',
    config,
    audit,
    client = null,
    humanClient = null,
    eventVisibility = null,
    assistantSessions = null,
    issueOwnership = null,
    now = Date.now,
  }) {
    this.eventVisibility = eventVisibility;
    this.assistantSessions = assistantSessions;
    this.issueOwnership = issueOwnership;
    this.slug = slug || 'hub';
    this.config = {
      enabled: config?.enabled === true,
      allowWrites: config?.allowWrites === true,
      projects: Array.isArray(config?.projects) ? config.projects.filter(Boolean) : [],
    };
    this.auditStream = audit;
    this.client = client;
    this.humanWrites = config?.humanWrites === true;
    this.bindings =
      config?.bindings instanceof HumanPlankaBindings
        ? config.bindings
        : new HumanPlankaBindings(Array.isArray(config?.bindings) ? config.bindings : [], {
            slug: this.slug,
          });
    this.humanClient = humanClient;
    this.now = now;
    this.indexedAt = 0;
    this.projectsById = new Map();
    this.projectIdsByName = new Map();
    this.boards = new Map();
    this.lists = new Map();
  }

  assertCaller(principal) {
    if (isRestrictedAssistantPrincipal(principal)) return;
    if (principal?.kind !== 'human' || principal.role !== 'hub-admin') {
      throw new HttpError(403, 'hub-admin principal with hub binding required');
    }
    if (principal.binding !== 'hub') {
      throw new HttpError(403, 'spoke principals cannot use hub Planka on this edge');
    }
    if (!HUB_PLANKA_CLIENTS.includes(principal.client)) {
      throw new HttpError(403, 'hub planka requires an Axle MCP client');
    }
    if (!principal.email || !principal.subject)
      throw new HttpError(403, 'hub-admin principal with hub binding required');
  }

  async record(principal, data) {
    if (!this.auditStream) return;
    const outcome =
      data.outcome === 'ok'
        ? 'hub.planka.call'
        : data.outcome === 'error'
          ? 'hub.planka.error'
          : 'hub.planka.denied';
    try {
      await this.auditStream.append({
        slug: this.slug,
        event: outcome,
        actor: actorOf(principal),
        subject: data.tool || '',
        data: {
          ...data,
          email: typeof principal?.email === 'string' ? principal.email : '',
          oidcSubject: typeof principal?.subject === 'string' ? principal.subject : '',
        },
      });
    } catch (err) {
      log.error('hub planka audit failed', { tool: data.tool, error: err.message });
    }
  }

  async gateway(name, args) {
    if (!this.client) throw new HttpError(503, 'hub planka gateway client is not configured');
    try {
      const result = await this.client.call(this.slug, name, args);
      // The project-driver handled check reuses a summary this process already
      // read, so a slow reread of every board does not time out a valid pass.
      if (name === 'planka_board_summary' && args?.boardId && Array.isArray(result?.cards)) {
        if (!this.boardSummaries) this.boardSummaries = new Map();
        this.boardSummaries.set(String(args.boardId), { at: this.now(), summary: result });
      }
      return result;
    } catch (err) {
      throw new HttpError(502, sanitize(err.message));
    }
  }

  isIndexFresh() {
    return Boolean(this.indexedAt && this.now() - this.indexedAt < INDEX_TTL_MS);
  }

  async ensureIndex(force = false) {
    if (!force && this.isIndexFresh()) return this.projectsDoc;
    const doc = await this.gateway('planka_list_projects', {});
    const allow = new Set(this.config.projects);
    const projectsById = new Map();
    const projectIdsByName = new Map();
    for (const item of Array.isArray(doc?.items) ? doc.items : []) {
      if (!item?.id || !allow.has(item.name)) continue;
      const id = String(item.id);
      const name = String(item.name);
      projectsById.set(id, { id, name });
      const ids = projectIdsByName.get(name) || [];
      ids.push(id);
      projectIdsByName.set(name, ids);
    }
    const boards = new Map();
    for (const board of Array.isArray(doc?.included?.boards) ? doc.included.boards : []) {
      const project = projectsById.get(String(board?.projectId || ''));
      if (!project || !board?.id) continue;
      boards.set(String(board.id), {
        id: String(board.id),
        projectId: project.id,
        projectName: project.name,
        name: String(board.name || ''),
      });
    }
    this.projectsById = projectsById;
    this.projectIdsByName = projectIdsByName;
    this.boards = boards;
    this.lists = new Map();
    this.indexedAt = this.now();
    this.projectsDoc = doc;
    return doc;
  }

  filterProjects(doc) {
    const ids = new Set(this.projectsById.keys());
    const items = (doc?.items || []).filter((item) => ids.has(String(item?.id)));
    const boards = (doc?.included?.boards || []).filter((board) =>
      ids.has(String(board?.projectId)),
    );
    const projectManagers = (doc?.included?.projectManagers || []).filter((row) =>
      ids.has(String(row?.projectId)),
    );
    const userIds = new Set(projectManagers.map((row) => String(row.userId)));
    const users = (doc?.included?.users || []).filter((user) => userIds.has(String(user?.id)));
    return { items, included: { boards, projectManagers, users } };
  }

  async requireProjectId(projectId) {
    await this.ensureIndex();
    const project = this.projectsById.get(String(projectId));
    if (!project) throw new HttpError(403, 'project is not an allowlisted hub project');
    return project;
  }

  async requireProjectChoice(args) {
    await this.ensureIndex();
    if (args.projectId) return this.requireProjectId(args.projectId);
    const ids = this.projectIdsByName.get(args.project) || [];
    if (ids.length === 0) throw new HttpError(403, 'project is not an allowlisted hub project');
    if (ids.length > 1)
      throw new HttpError(400, 'more than one project has that name; pass projectId');
    return this.projectsById.get(ids[0]);
  }

  async requireBoard(boardId) {
    await this.ensureIndex();
    if (this.boards.has(String(boardId))) return this.boards.get(String(boardId));
    await this.ensureIndex(true);
    const board = this.boards.get(String(boardId));
    if (!board) throw new HttpError(403, 'board is not on an allowlisted hub project');
    return board;
  }

  async scanBoardLists(boards) {
    for (const board of boards) {
      const doc = await this.gateway('planka_list_lists', { boardId: board.id });
      for (const list of Array.isArray(doc?.lists) ? doc.lists : []) {
        if (!list?.id) continue;
        this.lists.set(String(list.id), {
          ...board,
          listId: String(list.id),
          listName: String(list.name || ''),
          listType: String(list.type || ''),
        });
      }
    }
  }

  async requireList(listId) {
    const key = String(listId);
    const wasFresh = this.isIndexFresh();
    await this.ensureIndex();
    if (this.lists.has(key)) return this.lists.get(key);
    const scannedBoardIds = new Set(this.boards.keys());
    await this.scanBoardLists(this.boards.values());
    let hit = this.lists.get(key);
    if (!hit && wasFresh) {
      const previousLists = this.lists;
      await this.ensureIndex(true);
      for (const [id, entry] of previousLists.entries()) {
        const currentBoard = this.boards.get(entry.id);
        if (currentBoard) {
          this.lists.set(id, {
            ...currentBoard,
            listId: entry.listId,
            listName: entry.listName,
            listType: entry.listType,
          });
        }
      }
      const newBoards = [...this.boards.values()].filter((board) => !scannedBoardIds.has(board.id));
      await this.scanBoardLists(newBoards);
      hit = this.lists.get(key);
    }
    if (!hit) throw new HttpError(403, 'list is not on an allowlisted hub project');
    return hit;
  }

  async requireCard(cardId) {
    const doc = await this.gateway('planka_get_card', { cardId });
    const boardId = cardBoardId(doc);
    if (!boardId) throw new HttpError(403, 'card is not on an allowlisted hub project');
    const board = await this.requireBoard(boardId);
    const item = doc?.item && typeof doc.item === 'object' ? doc.item : null;
    const listId = String(item?.listId ?? doc?.listId ?? '');
    const listName = String(item?.listName ?? doc?.listName ?? '');
    return { board, boardId, listId, listName };
  }

  async resolve(tool, args) {
    if (tool.scope === 'none' || tool.scope === 'projects' || tool.scope === 'mentions') return {};
    if (tool.scope === 'projectId') {
      const project = await this.requireProjectId(args.projectId);
      if (
        tool.name === 'planka_update_project' &&
        args.name != null &&
        !this.config.projects.includes(args.name)
      ) {
        throw new HttpError(403, 'project name is not an allowlisted hub project');
      }
      return { projectId: project.id, projectName: project.name };
    }
    if (tool.scope === 'createProject') {
      if (!this.config.projects.includes(args.name))
        throw new HttpError(403, 'project is not an allowlisted hub project');
      return { projectName: args.name };
    }
    if (tool.scope === 'template') {
      const project = await this.requireProjectChoice(args);
      return { projectId: project.id, projectName: project.name };
    }
    if (tool.scope === 'boardId') {
      const board = await this.requireBoard(args.boardId);
      return {
        projectId: board.projectId,
        projectName: board.projectName,
        boardId: board.id,
        ...(args.labelId ? { labelId: args.labelId } : {}),
      };
    }
    if (tool.scope === 'listId') {
      const list = await this.requireList(args.listId);
      if (tool.name === 'planka_create_card' && list.listType && list.listType !== 'active') {
        throw new HttpError(
          400,
          `list ${list.listId} has type '${list.listType}'; cards can only be created in an active list`,
        );
      }
      return {
        projectId: list.projectId,
        projectName: list.projectName,
        boardId: list.id,
        listId: list.listId,
      };
    }
    if (tool.scope === 'cardId') {
      const card = await this.requireCard(args.cardId);
      return {
        projectId: card.board.projectId,
        projectName: card.board.projectName,
        boardId: card.boardId,
        cardId: args.cardId,
      };
    }
    if (tool.scope === 'deploy-seed') {
      if (args.boardId) {
        const board = await this.requireBoard(args.boardId);
        if (args.projectId && String(args.projectId) !== board.projectId)
          throw new HttpError(400, 'board is not in that project');
        return { projectId: board.projectId, projectName: board.projectName, boardId: board.id };
      }
      if (args.projectId) {
        const project = await this.requireProjectId(args.projectId);
        return { projectId: project.id, projectName: project.name };
      }
      if (args.dryRun === true) return {};
      throw new HttpError(400, 'projectId or boardId is required to seed a board');
    }
    if (tool.scope === 'human-review') {
      if (!args.projectId) return {};
      const project = await this.requireProjectId(args.projectId);
      return { projectId: project.id, projectName: project.name };
    }
    if (tool.scope === 'search') {
      const out = {};
      if (args.boardId) {
        const board = await this.requireBoard(args.boardId);
        out.projectId = board.projectId;
        out.projectName = board.projectName;
        out.boardId = board.id;
      }
      if (args.projectId) {
        const project = await this.requireProjectId(args.projectId);
        if (out.projectId && out.projectId !== project.id)
          throw new HttpError(403, 'board is not in that project');
        out.projectId = project.id;
        out.projectName = project.name;
      }
      return out;
    }
    throw new HttpError(500, 'unknown planka scope');
  }

  statusView(upstream) {
    const tenantKeyConfigured =
      typeof upstream?.tenantKeyConfigured === 'boolean' ? upstream.tenantKeyConfigured : undefined;
    const keyValid = typeof upstream?.keyValid === 'boolean' ? upstream.keyValid : undefined;
    return {
      policyVersion: HUB_PLANKA_POLICY_VERSION,
      tenant: this.slug,
      configured:
        upstream?.configured === true && tenantKeyConfigured !== false && keyValid !== false,
      ...(tenantKeyConfigured !== undefined ? { tenantKeyConfigured } : {}),
      ...(keyValid !== undefined ? { keyValid } : {}),
      ...(typeof upstream?.reason === 'string' && upstream.reason
        ? { reason: sanitize(upstream.reason) }
        : {}),
      upstreamWritesEnabled: upstream?.writesEnabled === true,
      edgeEnabled: this.config.enabled,
      edgeWritesEnabled: this.config.allowWrites,
      projects: [...this.config.projects],
      destructive: 'withheld',
      authorship: 'per-person',
      writesUseHubTenantKey: false,
      humanWrites: this.humanWrites,
    };
  }

  /**
   * A human-driven write. The shared hub client is not used. Missing bindings
   * and a writer that is not loaded both fail closed before any gateway call.
   */
  async writeAsHuman(principal, name, args) {
    return (await this.asHuman(principal, name, args)).result;
  }

  /** A call with the bound hub admin's own Planka key. Returns { result, binding }. */
  async asHuman(principal, name, args) {
    const decision = this.bindings.resolve(principal);
    if (!decision.ok) throw new HttpError(403, decision.message);
    if (!this.humanWrites || !this.humanClient)
      throw new HttpError(403, humanCredentialNotLoadedMessage(principal.email));
    try {
      const result = await this.humanClient.call(this.slug, name, args, {
        human: { subject: decision.binding.subject, email: decision.binding.email },
      });
      return { result, binding: decision.binding };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, sanitize(err.message));
    }
  }

  /**
   * Admin Review (and legacy Human Review) cards across the allowlisted boards (or one project),
   * deduplicated by cardId, oldest change first. Board summaries are read with the hub tenant key.
   * A board that fails is listed in errors and does not stop the others.
   */
  async reviewQueue(args) {
    await this.ensureIndex(true);
    const archived = new RegExp(HUB_PLANKA_ARCHIVE_RULES.archivedPrefixPattern);
    const boards = [...this.boards.values()]
      .filter((board) => !args.projectId || board.projectId === String(args.projectId))
      .filter((board) => !archived.test(board.name));
    const nowMs = this.now();
    const errors = [];
    const perBoard = await mapLimit(boards, HUMAN_REVIEW_CONCURRENCY, async (board) => {
      try {
        const summary = await this.gateway('planka_board_summary', {
          boardId: board.id,
          ...(args.withComments ? { withComments: true } : {}),
        });
        return humanReviewRows(summary, board, nowMs);
      } catch (err) {
        errors.push({ boardId: board.id, board: board.name, error: sanitize(err.message) });
        return [];
      }
    });
    const minDays = args.minDays ?? 0;
    const seenCardIds = new Set();
    const rows = perBoard
      .flat()
      .filter((row) => {
        if (seenCardIds.has(row.cardId)) return false;
        seenCardIds.add(row.cardId);
        return true;
      })
      .filter((row) => row.idleDays == null || row.idleDays >= minDays)
      .sort(
        (a, b) =>
          (b.idleDays ?? -1) - (a.idleDays ?? -1) ||
          a.board.localeCompare(b.board) ||
          a.cardId.localeCompare(b.cardId),
      );
    const limit = args.limit ?? HUMAN_REVIEW_LIMIT_DEFAULT;
    return {
      generatedAt: new Date(nowMs).toISOString(),
      boards: boards.length,
      minDays,
      total: rows.length,
      truncated: rows.length > limit,
      cards: rows.slice(0, limit),
      errors,
    };
  }

  /** Backward-compatible alias for reviewQueue(). */
  async humanReview(args) {
    return this.reviewQueue(args);
  }

  /**
   * The calling hub admin's own mention notifications (per-person key), on
   * allowlisted boards. unanswered drops a mention that person commented after.
   */
  async myMentions(principal, args) {
    const upstream = {};
    for (const key of ['unreadOnly', 'since', 'types'])
      if (args[key] !== undefined) upstream[key] = args[key];
    const { result, binding } = await this.asHuman(principal, 'planka_list_mentions', upstream);
    await this.ensureIndex(true);
    const allowed = new Set(this.boards.keys());
    let mentions = (Array.isArray(result?.mentions) ? result.mentions : []).filter(
      (row) => row?.boardId && allowed.has(String(row.boardId)),
    );
    const plankaUserId = binding.plankaUserId || '';
    if (args.unanswered) {
      const cardIds = [
        ...new Set(mentions.map((row) => String(row.cardId || '')).filter(Boolean)),
      ].slice(0, UNANSWERED_MAX_CARDS);
      const comments = new Map();
      await mapLimit(cardIds, HUMAN_REVIEW_CONCURRENCY, async (cardId) => {
        const doc = await this.gateway('planka_list_comments', { cardId, limit: 50 });
        comments.set(cardId, Array.isArray(doc?.comments) ? doc.comments : []);
      });
      mentions = mentions
        .map((row) => {
          const seen = comments.get(String(row.cardId || ''));
          return { ...row, answered: seen ? plankaMentionAnswered(row, seen, plankaUserId) : null };
        })
        .filter((row) => row.answered !== true);
    }
    return {
      forMe: true,
      ...(args.unanswered && !plankaUserId
        ? {
            answeredCheck:
              "unavailable: this hub admin's Planka binding has no plankaUserId, so answered is null",
          }
        : {}),
      mentions,
    };
  }

  /**
   * planka_archive_board on this edge: check one archive rule against the
   * board summary (hub tenant read), then rename the board as the bound hub
   * admin. A refused rule is 409 and nothing is written. dryRun never writes.
   */
  async archiveBoard(principal, args) {
    const summary = await this.gateway('planka_board_summary', { boardId: args.boardId });
    const previousName = String(
      summary?.board?.name || this.boards.get(String(args.boardId))?.name || '',
    );
    if (!previousName)
      throw new HttpError(502, 'board summary had no board name; nothing was modified');
    const archive = {
      reason: args.reason,
      dryRun: args.dryRun === true,
      ...(args.supersededBy ? { supersededBy: args.supersededBy } : {}),
    };
    if (new RegExp(HUB_PLANKA_ARCHIVE_RULES.archivedPrefixPattern).test(previousName)) {
      return {
        result: {
          boardId: String(args.boardId),
          name: previousName,
          alreadyArchived: true,
          archived: false,
        },
        archive: { ...archive, alreadyArchived: true },
      };
    }
    if (args.reason === 'superseded') {
      if (!args.supersededBy)
        throw new HttpError(
          400,
          'superseded needs supersededBy, the board that replaces this one; nothing was modified',
        );
      if (String(args.supersededBy) === String(args.boardId))
        throw new HttpError(400, 'supersededBy must be a different board; nothing was modified');
      const replacement = await this.requireBoard(args.supersededBy);
      if (new RegExp(HUB_PLANKA_ARCHIVE_RULES.archivedPrefixPattern).test(replacement.name)) {
        throw new HttpError(
          409,
          'supersededBy names a board that is already archived; nothing was modified',
        );
      }
    } else if (args.supersededBy) {
      throw new HttpError(400, 'supersededBy is only for reason superseded');
    }
    const decision = archiveEligibility(summary, args, this.now());
    Object.assign(archive, { eligible: decision.eligible, evidence: decision.evidence });
    if (args.dryRun === true) {
      return {
        result: {
          boardId: String(args.boardId),
          name: previousName,
          dryRun: true,
          archived: false,
          eligible: decision.eligible,
          reason: args.reason,
          why: decision.why,
          evidence: decision.evidence,
        },
        archive,
      };
    }
    if (!decision.eligible)
      throw new HttpError(409, `archive refused: ${decision.why}; nothing was modified`);
    const stamp = new Date(this.now()).toISOString().slice(0, 10);
    const name = `[ARCHIVED ${stamp}] ${previousName}`.slice(0, 200);
    const written = await this.writeAsHuman(principal, 'planka_rename_board', {
      boardId: String(args.boardId),
      name,
    });
    this.indexedAt = 0;
    return {
      result: {
        boardId: String(args.boardId),
        archived: true,
        name: written?.name || name,
        previousName,
        reason: args.reason,
        why: decision.why,
        evidence: decision.evidence,
        ...(args.supersededBy ? { supersededBy: String(args.supersededBy) } : {}),
        undo: 'planka_rename_board with name set to previousName',
      },
      archive,
    };
  }

  /**
   * body: { name, arguments }. Returns the upstream tool document (or the
   * status view). Throws HttpError. Never echoes argument values into audit.
   */
  async call(principal, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(400, 'body must be a JSON object');
    const extra = Object.keys(body).filter((key) => key !== 'name' && key !== 'arguments');
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    const name = body.name;
    const tool = hubPlankaTool(name);
    const rawArgs = body.arguments == null ? {} : body.arguments;
    const base = { tool: typeof name === 'string' ? name : '', tier: tool?.tier || 'unknown' };

    const deny = async (status, message) => {
      await this.record(principal, { ...base, outcome: 'denied', reason: message });
      throw new HttpError(status, message);
    };

    try {
      this.assertCaller(principal);
    } catch (err) {
      await this.record(principal, { ...base, outcome: 'denied', reason: err.message });
      throw err;
    }
    if (!tool) return deny(404, 'unknown planka tool');
    if (!this.config.enabled) return deny(403, 'hub planka is disabled');
    if (tool.tier === 'destructive')
      return deny(403, 'destructive Planka tools are withheld on the Axle MCP edge');
    const restrictedAssistant = isRestrictedAssistantPrincipal(principal);
    if (
      restrictedAssistant &&
      tool.tier === 'write' &&
      !ASSISTANT_PLANKA_WRITE_TOOLS.includes(name)
    ) {
      return deny(
        403,
        'assistant restricted tier may only comment, move, or tick checklists on its bound card',
      );
    }
    if (!this.config.projects.length) return deny(503, 'hub planka has no allowlisted projects');
    const seedPreview =
      name === 'deploy_seed_board' &&
      rawArgs &&
      typeof rawArgs === 'object' &&
      !Array.isArray(rawArgs) &&
      rawArgs.dryRun === true;
    if (tool.tier === 'write' && !this.config.allowWrites && !seedPreview)
      return deny(403, 'hub planka writes are disabled');

    let args;
    try {
      args = assertPlankaArguments(name, rawArgs);
    } catch (err) {
      return deny(400, err.message);
    }

    try {
      if (name === 'planka_status') {
        const upstream = await this.gateway('planka_status', {});
        const result = this.statusView(upstream);
        await this.record(principal, { ...base, outcome: 'ok', fields: [] });
        return result;
      }
      if (name === 'planka_list_projects') {
        const doc = await this.ensureIndex(true);
        const result = this.filterProjects(doc);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          fields: [],
          projects: result.items.map((item) => item.name),
        });
        return result;
      }
      const scope = await this.resolve(tool, args);
      if (restrictedAssistant && tool.tier === 'write') {
        const boundCard = principal.session?.cardId;
        if (!boundCard || String(args.cardId || '') !== String(boundCard)) {
          throw new HttpError(403, 'assistant session token is not bound to this card');
        }
        if (name === 'planka_move_card') {
          const cardInfo = await this.requireCard(args.cardId);
          const srcListName =
            cardInfo.listName ||
            (cardInfo.listId ? (await this.requireList(cardInfo.listId)).listName : '');
          const destListName =
            args.listName || (args.listId ? (await this.requireList(args.listId)).listName : '');
          if (!isAllowedAssistantCardMove(srcListName, destListName)) {
            throw new HttpError(
              403,
              'assistant restricted tier may only move cards to Admin Review (or Human Review) or from Blockers to To Do',
            );
          }
        }
        if (this.assistantSessions) {
          await this.assistantSessions.consumeWrite(principal, name);
        }
      }
      if (name === 'planka_card_event_visibility') {
        if (!this.eventVisibility) throw new HttpError(503, 'card event visibility is unavailable');
        const result = await this.eventVisibility.read(args);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          ...scope,
          fields: plankaAuditFields(args),
        });
        return result;
      }
      if (name === 'deploy_seed_board') {
        const result =
          args.dryRun === true
            ? await this.gateway(name, args)
            : await this.writeAsHuman(principal, name, args);
        if (args.dryRun !== true) this.indexedAt = 0;
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          ...scope,
          fields: plankaAuditFields(args),
        });
        return result;
      }
      if (name === 'planka_archive_board') {
        const { result, archive } = await this.archiveBoard(principal, args);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          ...scope,
          fields: plankaAuditFields(args),
          archive,
        });
        return result;
      }
      if (name === 'planka_list_admin_review' || name === 'planka_list_human_review') {
        const result = await this.reviewQueue(args);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          ...scope,
          fields: plankaAuditFields(args),
          cards: result.cards.length,
          boards: result.boards,
        });
        return result;
      }
      if (name === 'planka_list_mentions' && (args.forMe || args.unanswered)) {
        if (restrictedAssistant) throw new HttpError(403, 'forMe requires a human Planka binding');
        if (!args.forMe)
          throw new HttpError(
            400,
            'unanswered needs forMe: answered means the calling hub admin commented after the mention',
          );
        const result = await this.myMentions(principal, args);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          ...scope,
          fields: plankaAuditFields(args),
          mentions: result.mentions.length,
        });
        return result;
      }
      if (name === 'planka_create_card' && this.issueOwnership) {
        const cardMetaIssue = issueFromTrustedCardMetadata({
          name: args.name,
          description: args.description,
        });
        if (cardMetaIssue) {
          const expectedOwner = ownerIdentityForPrincipal(principal);
          const board = scope?.boardId ? this.boards.get(String(scope.boardId)) : null;
          const reservation = await this.issueOwnership.reserve({
            slug: this.slug,
            canonicalIssue: cardMetaIssue,
            expectedOwner,
            authority: 'verified',
            principal,
            listId: args.listId,
            cardName: args.name,
            cardDescription: args.description,
            boardId: scope?.boardId || null,
            boardName: board?.name || null,
            idempotencyKey: args.idempotencyKey || null,
            execute: false,
          });
          if (!reservation.bypassed) {
            if (reservation.cardId || reservation.existingCardId) {
              return {
                item: { id: reservation.existingCardId || reservation.cardId },
                reconciled: true,
              };
            }
            const forwardArgs = reservation.reservationId
              ? { ...args, reservationId: reservation.reservationId }
              : args;
            try {
              const result = restrictedAssistant
                ? await this.gateway(name, forwardArgs)
                : await this.writeAsHuman(principal, name, forwardArgs);
              const createdId = cardIdFromPlankaCreate(result);
              if (createdId) {
                await this.issueOwnership.bindCard(
                  this.slug,
                  cardMetaIssue,
                  reservation.generation,
                  createdId,
                );
              } else {
                await this.issueOwnership
                  .release(this.slug, cardMetaIssue, reservation.generation)
                  .catch(() => {});
              }
              this.indexedAt = 0;
              await this.record(principal, {
                ...base,
                outcome: 'ok',
                ...scope,
                fields: plankaAuditFields(args),
              });
              return result;
            } catch (createErr) {
              await this.issueOwnership
                .release(this.slug, cardMetaIssue, reservation.generation)
                .catch(() => {});
              throw createErr;
            }
          }
        }
      }
      let result =
        tool.tier === 'write'
          ? restrictedAssistant
            ? await this.gateway(name, args)
            : await this.writeAsHuman(principal, name, args)
          : await this.gateway(name, args);
      if (INDEX_INVALIDATING_TOOLS.has(name)) {
        this.indexedAt = 0;
      } else if (LIST_CACHE_INVALIDATING_TOOLS.has(name)) {
        this.lists = new Map();
      }
      if (name === 'planka_list_mentions') {
        await this.ensureIndex(true);
        const allowed = new Set(this.boards.keys());
        const mentions = Array.isArray(result?.mentions)
          ? result.mentions.filter((row) => row?.boardId && allowed.has(String(row.boardId)))
          : [];
        result = {
          ...(result && typeof result === 'object' ? { tenant: result.tenant } : {}),
          mentions,
        };
      }
      await this.record(principal, {
        ...base,
        outcome: 'ok',
        ...scope,
        fields: plankaAuditFields(args),
      });
      if (
        name === 'planka_create_comment' &&
        this.driverQuestions &&
        /^delivery: controller$/m.test(args.text || '')
      ) {
        let delivery;
        try {
          delivery = await this.driverQuestions.observe(principal, args);
        } catch (e) {
          delivery = {
            status: 'not-registered',
            reason: e instanceof HttpError ? e.message : 'registration-unavailable',
          };
        }
        return { result, questionDelivery: delivery || { status: 'disabled' } };
      }
      return result;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      const message = sanitize(err.message);
      if (
        err instanceof HttpError &&
        (status === 403 || status === 400 || status === 409 || status === 429)
      ) {
        await this.record(principal, {
          ...base,
          outcome: 'denied',
          reason: message,
          fields: plankaAuditFields(args),
        });
        throw err;
      }
      await this.record(principal, {
        ...base,
        outcome: 'error',
        reason: message,
        fields: plankaAuditFields(args),
      });
      if (err instanceof HttpError) throw err;
      throw new HttpError(status, message);
    }
  }
}
