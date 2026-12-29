// Per-deployment Hub Admin Assistant setup and Needs Admin Auto mode (#2405).
//
// Invariants:
// - Default for unconfigured deployments is Auto mode OFF (`needsAdminAutoMode: false`).
// - Each deployment is keyed by its own `deploymentId` so multiple deployments remain
//   100% isolated and persist across reload/restart.
// - Only an authorized human hub admin (`principal.kind === 'human' && role === 'hub-admin' &&
//   binding === 'hub'`) may change Auto mode. Unauthenticated callers, viewers, spokes, observers,
//   service tokens, and assistant tokens fail closed (401/403) so the assistant can NEVER toggle
//   its own Auto mode.
// - Toggling Auto mode grants NO additional permissions: protected actions, hard limits,
//   tenant exclusions, and human-only approval rules remain enforced server-side.
// - Every mode change and Needs Admin assistant action/hold is audited.

import { randomUUID } from 'node:crypto';
import {
  AUTO_MODE_GUARDRAILS,
  evaluateEscalationPolicy,
  PROTECTED_CATEGORIES,
} from './approval-tiers.js';
import { actorOf } from './auth.js';
import { cardOrigin } from './card-events.js';
import { HttpError } from './http.js';
import {
  extractTicketIdFromCard,
  HUB_TICKETS_DECISION_LIST,
  TERMINAL_REQUEST_STATUSES,
} from './hub-tickets-board.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import {
  cardDecisionDedupeKey,
  classifyCardDecisionRouting,
  decisionDedupeKey,
  isNeedsAdminListName,
  parseDecisionPacket,
} from './ticket-routing.js';

export const DEFAULT_NEEDS_ADMIN_AUTO_MODE = false;

export const ASSISTANT_SETTINGS_SURFACES = Object.freeze(['pulse-support', 'pulse-admin']);

export const NEEDS_ADMIN_BEHAVIOR = Object.freeze({
  off: 'Surface the decision to the admin and wait for explicit approval. Entering Needs Admin alone never triggers an assistant response or disposition.',
  on: 'The assistant reviews evidence, responds to routine items within its existing authority, records the outcome on the relevant ticket or card, and tells the admin what it did. If evidence or authority is missing, leave the item pending and identify the decision needed.',
  permissionsNote:
    'Toggling Auto mode grants no additional permissions. Protected actions, tenant exclusions, and human-only approval rules remain enforced server-side.',
  guardrails: AUTO_MODE_GUARDRAILS,
  protectedCategories: PROTECTED_CATEGORIES,
});

const DEPLOYMENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const EXPLICIT_TICKET_REF_RE =
  /(?:^(?:ticket_id|request_id)\s*:\s*|\/requests\/)([A-Za-z0-9][A-Za-z0-9_-]{3,79})\b/im;

export function normalizeDeploymentId(raw, fallback = 'hub') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase();
  if (clean && DEPLOYMENT_ID_RE.test(clean)) return clean;
  const fb = String(fallback || 'hub')
    .trim()
    .toLowerCase();
  return DEPLOYMENT_ID_RE.test(fb) ? fb : 'hub';
}

function isoOf(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** In-memory durable-interface store for unit/acceptance tests. */
export class MemoryAssistantSettingsStore {
  constructor() {
    this.rows = new Map();
  }

  async get(deploymentId) {
    const key = normalizeDeploymentId(deploymentId);
    const row = this.rows.get(key);
    return row ? { ...row } : null;
  }

  async set(deploymentId, { needsAdminAutoMode, updatedBy, updatedAt }) {
    const key = normalizeDeploymentId(deploymentId);
    const row = {
      deploymentId: key,
      needsAdminAutoMode: Boolean(needsAdminAutoMode),
      updatedBy: updatedBy ? String(updatedBy) : null,
      updatedAt: isoOf(updatedAt) || new Date().toISOString(),
    };
    this.rows.set(key, row);
    return { ...row };
  }
}

/** Postgres-backed per-deployment settings store (`hub_assistant_settings` table). */
export class PgAssistantSettingsStore {
  constructor(pool) {
    this.pool = pool;
  }

  async get(deploymentId) {
    const key = normalizeDeploymentId(deploymentId);
    const res = await this.pool.query(
      `SELECT deployment_id, needs_admin_auto_mode, updated_by, updated_at
       FROM hub_assistant_settings
       WHERE deployment_id = $1`,
      [key],
    );
    const row = res.rows?.[0];
    if (!row) return null;
    return {
      deploymentId: String(row.deployment_id),
      needsAdminAutoMode: Boolean(row.needs_admin_auto_mode),
      updatedBy: row.updated_by ? String(row.updated_by) : null,
      updatedAt: isoOf(row.updated_at),
    };
  }

  async set(deploymentId, { needsAdminAutoMode, updatedBy, updatedAt }) {
    const key = normalizeDeploymentId(deploymentId);
    const ts = isoOf(updatedAt) || new Date().toISOString();
    const res = await this.pool.query(
      `INSERT INTO hub_assistant_settings (deployment_id, needs_admin_auto_mode, updated_by, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (deployment_id) DO UPDATE
       SET needs_admin_auto_mode = EXCLUDED.needs_admin_auto_mode,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at
       RETURNING deployment_id, needs_admin_auto_mode, updated_by, updated_at`,
      [key, Boolean(needsAdminAutoMode), updatedBy ? String(updatedBy) : null, ts],
    );
    const row = res.rows?.[0];
    return {
      deploymentId: String(row?.deployment_id || key),
      needsAdminAutoMode: Boolean(row?.needs_admin_auto_mode ?? needsAdminAutoMode),
      updatedBy: row?.updated_by ? String(row.updated_by) : updatedBy || null,
      updatedAt: isoOf(row?.updated_at) || ts,
    };
  }
}

function isAuthorizedHumanHubAdmin(principal) {
  return Boolean(
    principal &&
      principal.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub',
  );
}

/**
 * Per-deployment Hub Admin Assistant settings service.
 * Enforces human hub-admin-only writes and exposes server-side effective mode checks.
 */
export class AssistantSettings {
  constructor({
    store,
    audit = null,
    deploymentId = 'hub',
    legacyAutoMode = false,
    now = Date.now,
  } = {}) {
    this.store = store || new MemoryAssistantSettingsStore();
    this.audit = audit;
    this.deploymentId = normalizeDeploymentId(deploymentId);
    this.legacyAutoMode = legacyAutoMode === true;
    this.now = now;
  }

  assertAuthorizedAdmin(principal, { action = 'read' } = {}) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (isAuthorizedHumanHubAdmin(principal)) return;
    const msg =
      action === 'write'
        ? 'authorized human hub admin required to update Hub Admin Assistant settings'
        : 'authorized hub admin required to read Hub Admin Assistant settings';
    throw new HttpError(403, msg);
  }

  formatResponse(deploymentId, stored) {
    const depId = normalizeDeploymentId(deploymentId, this.deploymentId);
    const hasStored = Boolean(stored);
    const fromLegacyConfig = !hasStored && this.legacyAutoMode === true;
    const configured = hasStored || fromLegacyConfig;
    const source = hasStored ? 'stored' : fromLegacyConfig ? 'legacy-config' : 'default';
    const needsAdminAutoMode = hasStored
      ? Boolean(stored.needsAdminAutoMode)
      : fromLegacyConfig
        ? true
        : DEFAULT_NEEDS_ADMIN_AUTO_MODE;
    return {
      deploymentId: depId,
      needsAdminAutoMode,
      effectiveMode: needsAdminAutoMode ? 'on' : 'off',
      configured,
      source,
      defaultMode: DEFAULT_NEEDS_ADMIN_AUTO_MODE ? 'on' : 'off',
      updatedBy: stored?.updatedBy || null,
      updatedAt: stored?.updatedAt || null,
      behavior: {
        ...NEEDS_ADMIN_BEHAVIOR,
        guardrails: [...AUTO_MODE_GUARDRAILS],
        protectedCategories: [...PROTECTED_CATEGORIES],
      },
    };
  }

  /** Internal server-side effective setting read (never exposes tokens or trusts caller input). */
  async getEffective(deploymentId = this.deploymentId) {
    const depId = normalizeDeploymentId(deploymentId, this.deploymentId);
    const stored = await this.store.get(depId);
    return this.formatResponse(depId, stored);
  }

  /** Internal server-side boolean gate for Needs Admin Auto mode. Always defaults to false. */
  async isNeedsAdminAutoEnabled(deploymentId = this.deploymentId) {
    const effective = await this.getEffective(deploymentId);
    return effective.needsAdminAutoMode === true;
  }

  /** Authorized GET /api/hub/admin/assistant/settings handler. */
  async get(principal) {
    this.assertAuthorizedAdmin(principal, { action: 'read' });
    return this.getEffective(this.deploymentId);
  }

  /** Authorized human hub-admin ONLY PUT /api/hub/admin/assistant/settings handler. */
  async update(principal, body = {}) {
    this.assertAuthorizedAdmin(principal, { action: 'write' });
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    if (body.deploymentId != null) {
      const requested = normalizeDeploymentId(body.deploymentId, '');
      if (!requested || requested !== this.deploymentId) {
        throw new HttpError(
          403,
          'cannot modify Hub Admin Assistant settings for another deployment',
        );
      }
    }
    if (typeof body.needsAdminAutoMode !== 'boolean') {
      throw new HttpError(400, 'needsAdminAutoMode must be a boolean');
    }
    let surface = null;
    if (body.surface !== undefined && body.surface !== null && body.surface !== '') {
      const s = String(body.surface).trim();
      if (!ASSISTANT_SETTINGS_SURFACES.includes(s)) {
        throw new HttpError(
          400,
          `surface must be one of ${ASSISTANT_SETTINGS_SURFACES.join(', ')}`,
        );
      }
      surface = s;
    }
    const previous = await this.getEffective(this.deploymentId);
    const actor = actorOf(principal);
    const updatedAt = new Date(this.now()).toISOString();
    const saved = await this.store.set(this.deploymentId, {
      needsAdminAutoMode: body.needsAdminAutoMode,
      updatedBy: actor,
      updatedAt,
    });
    const next = this.formatResponse(this.deploymentId, saved);
    await this.audit?.append?.({
      slug: this.deploymentId,
      event: 'assistant.settings.updated',
      actor,
      subject: this.deploymentId,
      data: {
        deploymentId: this.deploymentId,
        previousNeedsAdminAutoMode: previous.needsAdminAutoMode,
        needsAdminAutoMode: next.needsAdminAutoMode,
        previousMode: previous.effectiveMode,
        newMode: next.effectiveMode,
        changed: previous.needsAdminAutoMode !== next.needsAdminAutoMode,
        ...(surface ? { surface } : {}),
      },
    });
    return next;
  }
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

function listNameForCard(card, lists = []) {
  if (card?.listId != null) {
    const hit = lists.find((l) => String(l?.id) === String(card.listId));
    if (hit?.name) return String(hit.name);
  }
  return String(card?.list || '').trim();
}

function isActiveBoardList(card, lists = []) {
  if (card?.listId == null || !lists.length) return true;
  const hit = lists.find((l) => String(l?.id) === String(card.listId));
  if (!hit) return true;
  const type = String(hit.type || '')
    .trim()
    .toLowerCase();
  return !type || type === 'active';
}

function latestDecisionPacketFromComments(comments = []) {
  const list = Array.isArray(comments) ? comments : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const body = list[i]?.text ?? list[i]?.body ?? '';
    const parsed = parseDecisionPacket(body);
    if (parsed) return { packet: parsed, body: String(body) };
  }
  return null;
}

/**
 * Coordinates Planka card entry into Needs Admin (and legacy Needs Human / Human Review)
 * across real-time event delivery and scheduled sweeps (#2405).
 *
 * - Mirrored Hub ticket cards delegate to `requests.enqueueHubAdminMention` with the ticket's
 *   exact durable dedupe key so a mirrored ticket + card + duplicate events produce EXACTLY ONE
 *   outcome (never double-enqueue or double-notify).
 * - Standalone Planka cards enforce `assistantSettings.isNeedsAdminAutoEnabled(deploymentId)`
 *   server-side AND preserve all protected/hard-limit/exclusion/human-only gates.
 */
export class NeedsAdminCoordinator {
  constructor({
    assistantSettings,
    mentionQueue = null,
    requests = null,
    audit = null,
    chat = null,
    deploymentId = 'hub',
    excludeIds = [],
    excludeSlugs = [],
    now = Date.now,
  } = {}) {
    this.assistantSettings = assistantSettings;
    this.mentionQueue = mentionQueue;
    this.requests = requests;
    this.audit = audit;
    this.chat = chat;
    this.deploymentId = normalizeDeploymentId(
      deploymentId || assistantSettings?.deploymentId || 'hub',
    );
    this.excludeIds = Array.isArray(excludeIds) ? excludeIds : [];
    this.excludeSlugs = Array.isArray(excludeSlugs) ? excludeSlugs : [];
    this.now = now;
    this._notifiedKeys = new Set();
  }

  _claimNoticeKey(key) {
    if (!key) return true;
    if (this._notifiedKeys.has(key)) return false;
    if (this._notifiedKeys.size >= 2000) {
      const oldest = this._notifiedKeys.values().next().value;
      if (oldest !== undefined) this._notifiedKeys.delete(oldest);
    }
    this._notifiedKeys.add(key);
    return true;
  }

  async _hasDurableCardEvent(slug, subject, event, dedupeKey) {
    const cacheKey = `${event}:${dedupeKey}`;
    if (this._notifiedKeys.has(cacheKey)) return true;
    if (typeof this.audit?.list === 'function') {
      try {
        const rows = await this.audit.list(slug, { event, limit: 200 });
        if (
          Array.isArray(rows) &&
          rows.some((row) => row?.subject === subject && row?.data?.dedupeKey === dedupeKey)
        ) {
          this._claimNoticeKey(cacheKey);
          return true;
        }
      } catch (err) {
        log.warn('durable card decision dedupe lookup failed', {
          subject,
          event,
          error: err.message,
        });
      }
    }
    return false;
  }

  _postAdminNotice(cacheKey, text, meta = {}) {
    if (!this.chat?.enabled) return false;
    if (!this._claimNoticeKey(cacheKey)) return false;
    this.chat.post(text, meta).catch(() => {});
    return true;
  }

  /**
   * Detect whether a Planka card is a mirror of a Hub ticket without misclassifying ordinary
   * standalone card titles. Returns `{ isMirror: true, ticketId, ticket }` or `{ isMirror: false }`.
   */
  async resolveMirrorTicket(card) {
    if (!card || typeof card !== 'object') return { isMirror: false, ticketId: null, ticket: null };
    const explicitMatch = EXPLICIT_TICKET_REF_RE.exec(String(card.description || ''));
    const explicitId = explicitMatch ? explicitMatch[1] : null;
    const candidateId = explicitId || extractTicketIdFromCard(card);
    if (!candidateId) return { isMirror: false, ticketId: null, ticket: null };

    if (typeof this.requests?.get === 'function') {
      const ticket = await this.requests.get(candidateId);
      if (ticket) return { isMirror: true, ticketId: String(ticket.id), ticket };
      if (explicitId) return { isMirror: true, ticketId: explicitId, ticket: null };
      return { isMirror: false, ticketId: null, ticket: null };
    }
    if (explicitId) return { isMirror: true, ticketId: explicitId, ticket: null };
    return { isMirror: false, ticketId: null, ticket: null };
  }

  /**
   * Handle a single Planka card entering or residing in a Needs Admin list
   * (`Needs Admin`, `Needs Human`, or `Human Review`).
   */
  async handleCardEntry({
    card,
    boardId = '',
    listName = '',
    comments = [],
    slug = '',
    trigger = 'event',
  } = {}) {
    if (!card?.id) return { action: 'ignored', reason: 'missing_card' };
    const effectiveListName = String(listName || card.list || '').trim();
    if (!isNeedsAdminListName(effectiveListName)) {
      return { action: 'ignored', reason: 'not_needs_admin_list' };
    }

    const mirror = await this.resolveMirrorTicket(card);
    if (mirror.isMirror) {
      if (!mirror.ticket) {
        return {
          action: 'skipped',
          reason: 'mirror_ticket_not_found',
          ticketId: mirror.ticketId,
        };
      }
      if (TERMINAL_REQUEST_STATUSES.has(mirror.ticket.status)) {
        return {
          action: 'skipped',
          reason: 'terminal_ticket',
          ticketId: mirror.ticket.id,
        };
      }
      // If the mirrored Hub ticket already has an open assistant queue row (e.g. from a
      // Decision needed packet or follow-up reminder in the same pass), never enqueue a second row.
      if (this.mentionQueue && typeof this.mentionQueue.listForSweep === 'function') {
        const openRows = await this.mentionQueue.listForSweep({ limit: 500 });
        if (
          openRows.some(
            (r) =>
              r &&
              r.status !== 'handled' &&
              (r.requestId === mirror.ticket.id || r.caps?.requestId === mirror.ticket.id),
          )
        ) {
          return {
            action: 'duplicate',
            mirrored: true,
            ticketId: mirror.ticket.id,
            cardId: String(card.id),
            reason: 'ticket_already_queued',
          };
        }
      }
      const ticketComments =
        typeof this.requests?.commentsFor === 'function'
          ? await this.requests.commentsFor(mirror.ticket.id)
          : [];
      const hubAgentPackets = (Array.isArray(ticketComments) ? ticketComments : [])
        .filter(
          (c) => String(c?.author || '').startsWith('hub-agent:') && parseDecisionPacket(c?.body),
        )
        .map((c) => ({ packet: parseDecisionPacket(c.body), body: String(c.body || '') }));
      const latestTicketPacket = hubAgentPackets.at(-1) || null;
      const cardPacket = latestDecisionPacketFromComments(comments);
      const chosen = latestTicketPacket || cardPacket;
      const reason =
        chosen?.packet?.reason ||
        String(mirror.ticket.decisionNote || '').trim() ||
        'Needs Admin decision required';
      const decisionText =
        chosen?.body || String(mirror.ticket.decisionNote || '').trim() || reason;
      const dedupeKey = decisionDedupeKey(mirror.ticket.id, {
        kind: 'decision',
        fingerprint: chosen?.packet?.fingerprint || '',
        reason,
      });
      const outcome = await this.requests.enqueueHubAdminMention(
        mirror.ticket,
        `planka:${trigger}`,
        reason,
        {
          dedupeKey,
          decisionKind: 'mirror_card',
          decisionText,
        },
      );
      return {
        action: outcome,
        mirrored: true,
        ticketId: mirror.ticket.id,
        cardId: String(card.id),
        dedupeKey,
      };
    }

    // Standalone Planka card entering Needs Admin.
    const cardId = String(card.id);
    const cardPacket = latestDecisionPacketFromComments(comments);
    const packetFromDesc = !cardPacket ? parseDecisionPacket(card.description || '') : null;
    const activePacket = cardPacket?.packet || packetFromDesc;
    const reason = activePacket?.reason || 'lane-entry';
    const decisionText = cardPacket?.body || String(card.description || '');
    const dedupeKey = cardDecisionDedupeKey(cardId, {
      fingerprint: activePacket?.fingerprint || '',
      reason,
      explicitKey: activePacket?.explicitKey || '',
    });
    const auditSlug = String(slug || this.deploymentId || 'hub');

    const routing = classifyCardDecisionRouting(card, {
      excludeIds: this.excludeIds,
      excludeSlugs: this.excludeSlugs,
      slug: card.state?.tenant || card.state?.slug || '',
      decisionText,
    });

    if (routing.gated) {
      const alreadyGated = await this._hasDurableCardEvent(
        auditSlug,
        cardId,
        'card.decision_gated',
        dedupeKey,
      );
      if (alreadyGated) {
        return {
          action: 'gated_human_only',
          duplicate: true,
          mirrored: false,
          cardId,
          dedupeKey,
          routingReason: routing.reason,
        };
      }
      const safeName = redactSecrets(String(card.name || cardId))
        .text.replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
      const chatAlerted = this._postAdminNotice(
        `card.decision_gated:${dedupeKey}`,
        `:raising_hand: Protected Planka card \`${cardId}\` (${safeName}) in **${effectiveListName}** requires explicit human hub admin approval (${routing.reason}).`,
        { cardId, boardId: boardId || null, dedupeKey },
      );
      this._claimNoticeKey(`card.decision_gated:${dedupeKey}`);
      await this.audit?.append?.({
        slug: auditSlug,
        event: 'card.decision_gated',
        actor: 'control-api',
        subject: cardId,
        data: {
          deploymentId: this.deploymentId,
          cardId,
          boardId: boardId ? String(boardId) : null,
          listName: effectiveListName,
          dedupeKey,
          trigger,
          routingReason: routing.reason,
          chatAlerted,
        },
      });
      return {
        action: 'gated_human_only',
        mirrored: false,
        cardId,
        dedupeKey,
        routingReason: routing.reason,
      };
    }

    const autoEnabled = this.assistantSettings
      ? await this.assistantSettings.isNeedsAdminAutoEnabled(this.deploymentId)
      : DEFAULT_NEEDS_ADMIN_AUTO_MODE;
    const escalation = evaluateEscalationPolicy({
      classification: {
        tier: routing.tier || 'T1',
        riskTier: routing.riskTier || 'low',
        gated: Boolean(routing.gated),
        reason: routing.reason,
      },
      autoModeEnabled: autoEnabled,
    });

    if (!escalation.allowAuto) {
      const alreadySurfaced = await this._hasDurableCardEvent(
        auditSlug,
        cardId,
        'card.decision_pending_admin',
        dedupeKey,
      );
      if (alreadySurfaced) {
        return {
          action: 'auto_mode_off',
          duplicate: true,
          mirrored: false,
          cardId,
          dedupeKey,
        };
      }
      const safeName = redactSecrets(String(card.name || cardId))
        .text.replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
      const chatAlerted = this._postAdminNotice(
        `card.decision_pending_admin:${dedupeKey}`,
        `:raising_hand: Planka card \`${cardId}\` (${safeName}) entered **${effectiveListName}**. Auto mode is off — waiting for explicit hub admin approval.`,
        { cardId, boardId: boardId || null, dedupeKey },
      );
      this._claimNoticeKey(`card.decision_pending_admin:${dedupeKey}`);
      await this.audit?.append?.({
        slug: auditSlug,
        event: 'card.decision_pending_admin',
        actor: 'control-api',
        subject: cardId,
        data: {
          deploymentId: this.deploymentId,
          cardId,
          boardId: boardId ? String(boardId) : null,
          listName: effectiveListName,
          dedupeKey,
          trigger,
          needsAdminAutoMode: false,
          chatAlerted,
        },
      });
      return {
        action: 'auto_mode_off',
        mirrored: false,
        cardId,
        dedupeKey,
      };
    }

    if (!this.mentionQueue || typeof this.mentionQueue.enqueue !== 'function') {
      return { action: 'unconfigured', mirrored: false, cardId, dedupeKey };
    }

    const origin = cardOrigin(card);
    const text = `@hub-admin-assistant Needs Admin review for standalone Planka card ${cardId} (board ${boardId || 'unknown'}, list ${effectiveListName || HUB_TICKETS_DECISION_LIST}). Review evidence on the card within existing authority, record the outcome on the card, and inform the hub admin. If evidence or authority is missing, leave pending and identify the decision needed.`;
    const queued = await this.mentionQueue.enqueue({
      id: randomUUID(),
      postId: dedupeKey,
      provider: origin?.provider || 'mattermost',
      rule: 'hub-admin-assistant',
      mention: 'hub-admin-assistant',
      rootId: origin?.rootId || dedupeKey,
      rootResolved: Boolean(origin),
      channelId: 'planka',
      channelName: effectiveListName || HUB_TICKETS_DECISION_LIST,
      teamId: null,
      userId: 'control-api',
      userName: 'needs-admin-coordinator',
      text,
      textTruncated: false,
      createdAt: new Date(this.now()).toISOString(),
      mode: 'fanout',
      kind: 'event',
      caps: {
        cardId,
        boardId: boardId ? String(boardId) : null,
        listName: effectiveListName || HUB_TICKETS_DECISION_LIST,
        event: 'card.needs_admin',
        rule: 'NEEDS_ADMIN_AUTO',
        origin,
        merged: 1,
        eventIds: [dedupeKey],
        reason: 'NEEDS_ADMIN',
        decisionKey: dedupeKey,
        needsAdminAuto: true,
        deploymentId: this.deploymentId,
        sourceKind: 'planka_card',
        evidenceRequired: true,
      },
    });
    if (!queued?.inserted && queued?.status === 'full') {
      return { action: 'full', mirrored: false, cardId, dedupeKey };
    }
    if (!queued?.inserted) {
      return {
        action: 'duplicate',
        mirrored: false,
        cardId,
        dedupeKey,
        postId: queued?.postId || dedupeKey,
      };
    }
    await this.audit?.append?.({
      slug: auditSlug,
      event: 'assistant.needs_admin.queued',
      actor: 'control-api',
      subject: queued.postId || dedupeKey,
      data: {
        deploymentId: this.deploymentId,
        sourceKind: 'planka_card',
        cardId,
        boardId: boardId ? String(boardId) : null,
        listName: effectiveListName,
        dedupeKey,
        trigger,
        postId: queued.postId || dedupeKey,
      },
    });
    return {
      action: 'enqueued',
      mirrored: false,
      cardId,
      dedupeKey,
      postId: queued.postId || dedupeKey,
    };
  }

  /**
   * Scan cards from a Planka board summary (during event delivery or scheduled sweep)
   * and process any active card currently in a Needs Admin list.
   */
  async handleBoardCards({
    slug = '',
    boardId = '',
    summary = null,
    focus = '',
    commentsByCardId = null,
    loadComments = null,
    trigger = 'sweep',
  } = {}) {
    const lists = boardListsOf(summary);
    const cards = boardCardsOf(summary);
    const results = [];
    const seenCardIds = new Set();
    for (const card of cards) {
      if (!card?.id) continue;
      const cardKey = String(card.id);
      if (seenCardIds.has(cardKey)) continue;
      seenCardIds.add(cardKey);
      if (focus && cardKey !== String(focus)) continue;
      if (!isActiveBoardList(card, lists)) continue;
      const listName = listNameForCard(card, lists);
      if (!isNeedsAdminListName(listName)) continue;
      let comments = [];
      if (commentsByCardId && Array.isArray(commentsByCardId[card.id])) {
        comments = commentsByCardId[card.id];
      } else if (typeof loadComments === 'function') {
        try {
          comments = (await loadComments(card)) || [];
        } catch (err) {
          log.warn('needs-admin card comments read failed', {
            cardId: card.id,
            error: err.message,
          });
        }
      }
      const res = await this.handleCardEntry({
        card,
        boardId,
        listName,
        comments,
        slug: slug || this.deploymentId,
        trigger,
      });
      results.push(res);
    }
    return results;
  }
}
