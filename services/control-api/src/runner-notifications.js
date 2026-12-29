// Durable terminal notifications for card-dispatched Control runners (#2309).
//
// Invariants:
//   1. Subscriptions are persisted and keyed uniquely by `runner_id`, never only by an
//      ephemeral agent session, so they survive initiating turn exit and control-api restarts.
//   2. Any terminal runner state (`completed`, `failed`, `timed_out`, `cancelled`) delivers
//      EXACTLY ONE final status message to the originating conversation (containing runnerId,
//      final state, and error or PR link) and wakes the dispatch owner ONCE with durable
//      correlation ID `runner-term-<runnerId>`.
//   3. Separate durable idempotency markers (`conversation_delivered_at`, `owner_woken_at`,
//      `blocker_escalated_at`) prevent duplicates across retries, partial failures, concurrent
//      callbacks, and reconciler sweeps.
//   4. Delivery failure schedules bounded durable retries with backoff AND idempotently creates
//      at most ONE visible card/blocker escalation comment so failures never go silent.
//   5. Bounded reconciliation runs on an interval <= 60_000 ms (well inside the <= 2-minute SLA)
//      with startup recovery and overlap protection.

import { actorOf, PERSONA_RE } from './auth.js';
import { RUNNER_TERMINAL_RULE, runTurnLimits, runTurnModel } from './directives.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import { postCardComment, REPORT_PERSONA } from './reporting.js';
import { threadOriginFromCard } from './thread-loop.js';

export const RUNNER_NOTIFICATION_STATUSES = Object.freeze([
  'subscribed',
  'delivered',
  'failed',
  'escalated',
]);

export const RUNNER_TERMINAL_STATES = Object.freeze([
  'completed',
  'failed',
  'timed_out',
  'cancelled',
]);

export const RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS = 30_000;
export const RUNNER_NOTIFICATIONS_MAX_RECONCILE_INTERVAL_MS = 60_000;
export const RUNNER_NOTIFICATIONS_MAX_ATTEMPTS = 5;
export const RUNNER_NOTIFICATIONS_BASE_BACKOFF_MS = 15_000;
export const RUNNER_NOTIFICATIONS_MAX_BACKOFF_MS = 120_000;
export const RUNNER_NOTIFICATIONS_RECONCILE_LIMIT = 50;

const TERMINAL_STATE_ALIASES = Object.freeze({
  succeeded: 'completed',
  completed: 'completed',
  failed: 'failed',
  'timed-out': 'timed_out',
  timed_out: 'timed_out',
  cancelled: 'cancelled',
  canceled: 'cancelled',
});

const CHANNEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SUBSCRIPTION_ALLOWED_KEYS = new Set([
  'cardId',
  'ownerPersona',
  'originChannel',
  'originThreadId',
  'originConversationId',
  'originPrincipalSubject',
  'originPrincipalEmail',
]);

export function normalizeTerminalState(raw) {
  const key = String(raw ?? '')
    .trim()
    .toLowerCase();
  return TERMINAL_STATE_ALIASES[key] || '';
}

export function isTerminalRunnerState(raw) {
  return Boolean(normalizeTerminalState(raw));
}

export function runnerTerminalWakeCorrelationId(runnerId) {
  const id = String(runnerId ?? '').trim();
  return id ? `runner-term-${id}` : '';
}

function extractFencedCardState(description) {
  const text = String(description || '');
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)\n```/g;
  for (const m of text.matchAll(fenceRe)) {
    try {
      const obj = JSON.parse(m[1]);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        if (obj.schema === 'card-state.v1' || typeof obj.origin === 'string') return obj;
      }
    } catch {
      /* ignore non-JSON fences */
    }
  }
  return null;
}

/**
 * Extract originating channel/thread/conversation metadata from a Planka card item
 * (reads `item.state`, fenced `card-state.v1` JSON, and `Origin:` lines).
 */
export function parseCardNotificationOrigin(item) {
  if (!item || typeof item !== 'object') return null;
  const parsedState =
    item.state && typeof item.state === 'object' && !Array.isArray(item.state)
      ? item.state
      : extractFencedCardState(item.description);
  const origin = threadOriginFromCard({
    ...item,
    ...(parsedState ? { state: parsedState } : {}),
  });
  const owner =
    cleanPersona(parsedState?.owner) ||
    cleanPersona(parsedState?.dispatch_owner) ||
    cleanPersona(parsedState?.dispatchOwner) ||
    '';
  const originChannel = cleanId(origin?.provider || parsedState?.origin_channel || '', 64);
  const originThreadId = cleanId(origin?.rootId || parsedState?.origin_thread_id || '', 256);
  const originConversationId = cleanId(
    parsedState?.origin_conversation_id || parsedState?.conversation_id || '',
    256,
  );
  if (!originChannel && !originThreadId && !originConversationId && !owner) return null;
  return {
    originChannel,
    originThreadId,
    originConversationId,
    ownerPersona: owner,
  };
}

function cleanText(value, max = 500) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const redacted = redactSecrets(raw).text;
  return redacted.replace(/\s+/g, ' ').trim().slice(0, max);
}

function cleanId(value, max = 256) {
  const s = String(value ?? '').trim();
  return s ? s.slice(0, max) : '';
}

function cleanPersona(value) {
  const p = String(value ?? '')
    .trim()
    .toLowerCase();
  return PERSONA_RE.test(p) ? p : '';
}

function iso(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function mapRow(row) {
  if (!row) return null;
  return {
    runnerId: String(row.runner_id ?? row.runnerId ?? ''),
    slug: String(row.slug || ''),
    cardId: String(row.card_id ?? row.cardId ?? ''),
    ownerPersona: String(row.owner_persona ?? row.ownerPersona ?? ''),
    originChannel: String(row.origin_channel ?? row.originChannel ?? ''),
    originThreadId: String(row.origin_thread_id ?? row.originThreadId ?? ''),
    originConversationId: String(row.origin_conversation_id ?? row.originConversationId ?? ''),
    originPrincipalSubject: String(
      row.origin_principal_subject ?? row.originPrincipalSubject ?? '',
    ),
    originPrincipalEmail: String(row.origin_principal_email ?? row.originPrincipalEmail ?? ''),
    status: String(row.status || 'subscribed'),
    terminalState: String(row.terminal_state ?? row.terminalState ?? ''),
    terminalError: String(row.terminal_error ?? row.terminalError ?? ''),
    terminalPrUrl: String(row.terminal_pr_url ?? row.terminalPrUrl ?? ''),
    terminalSummary: String(row.terminal_summary ?? row.terminalSummary ?? ''),
    attempts: Number(row.attempts ?? 0) || 0,
    lastError: String(row.last_error ?? row.lastError ?? ''),
    nextRetryAt: iso(row.next_retry_at ?? row.nextRetryAt),
    conversationDeliveredAt: iso(row.conversation_delivered_at ?? row.conversationDeliveredAt),
    ownerWokenAt: iso(row.owner_woken_at ?? row.ownerWokenAt),
    ownerWakeDirectiveId: String(row.owner_wake_directive_id ?? row.ownerWakeDirectiveId ?? ''),
    blockerCardCommentId: String(row.blocker_card_comment_id ?? row.blockerCardCommentId ?? ''),
    blockerEscalatedAt: iso(row.blocker_escalated_at ?? row.blockerEscalatedAt),
    createdAt: iso(row.created_at ?? row.createdAt),
    terminalAt: iso(row.terminal_at ?? row.terminalAt),
    deliveredAt: iso(row.delivered_at ?? row.deliveredAt),
    updatedAt: iso(row.updated_at ?? row.updatedAt),
  };
}

export function publicSubscriptionView(sub) {
  if (!sub) return null;
  return {
    runnerId: sub.runnerId,
    slug: sub.slug,
    cardId: sub.cardId || null,
    ownerPersona: sub.ownerPersona || null,
    originChannel: sub.originChannel || null,
    originThreadId: sub.originThreadId || null,
    originConversationId: sub.originConversationId || null,
    originPrincipalSubject: sub.originPrincipalSubject || null,
    status: sub.status,
    terminalState: sub.terminalState || null,
    attempts: sub.attempts,
    lastError: sub.lastError || null,
    nextRetryAt: sub.nextRetryAt,
    conversationDeliveredAt: sub.conversationDeliveredAt,
    ownerWokenAt: sub.ownerWokenAt,
    blockerCardCommentId: sub.blockerCardCommentId || null,
    blockerEscalatedAt: sub.blockerEscalatedAt,
    createdAt: sub.createdAt,
    terminalAt: sub.terminalAt,
    deliveredAt: sub.deliveredAt,
  };
}

export function formatTerminalStatusMessage(
  sub,
  { terminalState = '', terminalError = '', terminalPrUrl = '', terminalSummary = '' } = {},
) {
  const state = normalizeTerminalState(terminalState || sub?.terminalState) || 'failed';
  const runnerId = String(sub?.runnerId || '');
  const cardPart = sub?.cardId ? ` (card ${sub.cardId})` : '';
  if (state === 'completed') {
    const detail = terminalPrUrl
      ? `PR: ${cleanText(terminalPrUrl, 300)}`
      : terminalSummary
        ? cleanText(terminalSummary, 350)
        : 'Runner finished successfully.';
    return cleanText(
      `Runner ${runnerId}${cardPart} reached terminal state: completed. ${detail}`,
      700,
    );
  }
  const errDetail = cleanText(
    terminalError || sub?.terminalError || `runner ended with state ${state}`,
    400,
  );
  const prTail = terminalPrUrl ? ` PR: ${cleanText(terminalPrUrl, 240)}` : '';
  return cleanText(
    `Runner ${runnerId}${cardPart} reached terminal state: ${state}. Error: ${errDetail}${prTail}`,
    700,
  );
}

export function formatBlockerEscalationComment(
  sub,
  { deliveryError = '', nextRetryAt = null, attempts = 1, maxAttempts = 5 } = {},
) {
  const lines = [
    '## BLOCKER: Runner terminal notification delivery failed',
    '',
    `- runner_id: \`${sub.runnerId}\``,
    `- final_state: \`${sub.terminalState || 'unknown'}\``,
    ...(sub.cardId ? [`- card_id: \`${sub.cardId}\``] : []),
    ...(sub.ownerPersona ? [`- dispatch_owner: \`${sub.ownerPersona}\``] : []),
    ...(sub.originChannel ? [`- origin_channel: \`${sub.originChannel}\``] : []),
    ...(sub.originThreadId ? [`- origin_thread_id: \`${sub.originThreadId}\``] : []),
    ...(sub.originConversationId
      ? [`- origin_conversation_id: \`${sub.originConversationId}\``]
      : []),
    ...(sub.terminalPrUrl ? [`- pr_url: ${cleanText(sub.terminalPrUrl, 300)}`] : []),
    ...(sub.terminalError ? [`- runner_error: ${cleanText(sub.terminalError, 350)}`] : []),
    `- delivery_error: ${cleanText(deliveryError || sub.lastError || 'unknown delivery error', 350)}`,
    nextRetryAt
      ? `- retry: scheduled (attempt ${attempts}/${maxAttempts}, next retry at ${nextRetryAt})`
      : `- retry: exhausted (${attempts}/${maxAttempts}); manual follow-up required`,
  ];
  return lines.join('\n');
}

function buildOwnerWakeMessage(sub, statusMessage) {
  const lines = [
    `Durable runner terminal notification (${sub.terminalState}).`,
    statusMessage,
    sub.cardId
      ? `Inspect card ${sub.cardId} and runner ${sub.runnerId}, then take the next build-lane or coder-dispatch action.`
      : `Inspect runner ${sub.runnerId} and take the next required action.`,
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Persistence: MemRunnerNotificationStore & PgRunnerNotificationStore
// ---------------------------------------------------------------------------

export class MemRunnerNotificationStore {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.rows = new Map();
  }

  async upsertSubscription(input) {
    const runnerId = cleanId(input?.runnerId, 128);
    if (!runnerId) throw new Error('runnerId is required');
    const ts = new Date(this.now()).toISOString();
    const existing = this.rows.get(runnerId);
    if (existing) {
      const updated = {
        ...existing,
        // Never overwrite existing non-empty routing/owner fields on conflict (prevents hijacking).
        cardId: existing.cardId || cleanId(input.cardId, 128),
        ownerPersona: existing.ownerPersona || cleanPersona(input.ownerPersona),
        originChannel: existing.originChannel || cleanId(input.originChannel, 64),
        originThreadId: existing.originThreadId || cleanId(input.originThreadId, 256),
        originConversationId:
          existing.originConversationId || cleanId(input.originConversationId, 256),
        originPrincipalSubject:
          existing.originPrincipalSubject || cleanId(input.originPrincipalSubject, 256),
        originPrincipalEmail:
          existing.originPrincipalEmail || cleanId(input.originPrincipalEmail, 256),
        updatedAt: ts,
      };
      this.rows.set(runnerId, updated);
      return { created: false, subscription: structuredClone(updated) };
    }
    const row = mapRow({
      runnerId,
      slug: cleanId(input.slug, 64),
      cardId: cleanId(input.cardId, 128),
      ownerPersona: cleanPersona(input.ownerPersona),
      originChannel: cleanId(input.originChannel, 64),
      originThreadId: cleanId(input.originThreadId, 256),
      originConversationId: cleanId(input.originConversationId, 256),
      originPrincipalSubject: cleanId(input.originPrincipalSubject, 256),
      originPrincipalEmail: cleanId(input.originPrincipalEmail, 256),
      status: 'subscribed',
      attempts: 0,
      createdAt: ts,
      updatedAt: ts,
    });
    this.rows.set(runnerId, row);
    return { created: true, subscription: structuredClone(row) };
  }

  async getByRunnerId(runnerId) {
    const row = this.rows.get(cleanId(runnerId, 128));
    return row ? structuredClone(row) : null;
  }

  async listByCard(slug, cardId) {
    const cleanSlug = cleanId(slug, 64);
    const cleanCard = cleanId(cardId, 128);
    if (!cleanCard) return [];
    return [...this.rows.values()]
      .filter((r) => (!cleanSlug || r.slug === cleanSlug) && r.cardId === cleanCard)
      .map((r) => structuredClone(r));
  }

  async listPendingReconcile({
    limit = RUNNER_NOTIFICATIONS_RECONCILE_LIMIT,
    maxAttempts = RUNNER_NOTIFICATIONS_MAX_ATTEMPTS,
    nowMs = null,
  } = {}) {
    const nowVal = nowMs != null ? Number(nowMs) : this.now();
    const cap = Math.min(Math.max(1, Number(limit) || RUNNER_NOTIFICATIONS_RECONCILE_LIMIT), 200);
    return [...this.rows.values()]
      .filter((r) => {
        if (r.status === 'delivered') return false;
        if (r.status === 'subscribed') return true;
        if (r.status === 'failed' || r.status === 'escalated') {
          if (r.attempts >= maxAttempts) return false;
          if (!r.nextRetryAt) return true;
          return Date.parse(r.nextRetryAt) <= nowVal;
        }
        return false;
      })
      .sort(
        (a, b) =>
          (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0) ||
          a.runnerId.localeCompare(b.runnerId),
      )
      .slice(0, cap)
      .map((r) => structuredClone(r));
  }

  async recordTerminal(
    runnerId,
    { terminalState, terminalError = '', terminalPrUrl = '', terminalSummary = '', terminalAt },
  ) {
    const row = this.rows.get(cleanId(runnerId, 128));
    if (!row) return null;
    if (row.status === 'delivered') return structuredClone(row);
    const ts = iso(terminalAt) || new Date(this.now()).toISOString();
    if (!row.terminalState) row.terminalState = normalizeTerminalState(terminalState);
    if (!row.terminalError && terminalError) row.terminalError = cleanText(terminalError, 500);
    if (!row.terminalPrUrl && terminalPrUrl) row.terminalPrUrl = cleanText(terminalPrUrl, 300);
    if (!row.terminalSummary && terminalSummary) {
      row.terminalSummary = cleanText(terminalSummary, 500);
    }
    if (!row.terminalAt) row.terminalAt = ts;
    row.updatedAt = new Date(this.now()).toISOString();
    return structuredClone(row);
  }

  async markConversationDelivered(runnerId, { deliveredAt } = {}) {
    const row = this.rows.get(cleanId(runnerId, 128));
    if (!row) return { newlyMarked: false, subscription: null };
    if (row.conversationDeliveredAt) {
      return { newlyMarked: false, subscription: structuredClone(row) };
    }
    const ts = iso(deliveredAt) || new Date(this.now()).toISOString();
    row.conversationDeliveredAt = ts;
    row.updatedAt = new Date(this.now()).toISOString();
    return { newlyMarked: true, subscription: structuredClone(row) };
  }

  async markOwnerWoken(runnerId, { directiveId = '', wokenAt } = {}) {
    const row = this.rows.get(cleanId(runnerId, 128));
    if (!row) return { newlyMarked: false, subscription: null };
    if (row.ownerWokenAt) {
      return { newlyMarked: false, subscription: structuredClone(row) };
    }
    const ts = iso(wokenAt) || new Date(this.now()).toISOString();
    row.ownerWokenAt = ts;
    if (directiveId) row.ownerWakeDirectiveId = cleanId(directiveId, 128);
    row.updatedAt = new Date(this.now()).toISOString();
    return { newlyMarked: true, subscription: structuredClone(row) };
  }

  async markDelivered(runnerId, { deliveredAt } = {}) {
    const row = this.rows.get(cleanId(runnerId, 128));
    if (!row) return null;
    const ts = iso(deliveredAt) || new Date(this.now()).toISOString();
    row.status = 'delivered';
    row.deliveredAt = row.deliveredAt || ts;
    row.lastError = '';
    row.nextRetryAt = null;
    row.updatedAt = new Date(this.now()).toISOString();
    return structuredClone(row);
  }

  async recordDeliveryFailure(
    runnerId,
    { error = '', nextRetryAt = null, escalated = false } = {},
  ) {
    const row = this.rows.get(cleanId(runnerId, 128));
    if (!row) return null;
    if (row.status === 'delivered') return structuredClone(row);
    row.attempts += 1;
    row.lastError = cleanText(error, 400);
    row.nextRetryAt = iso(nextRetryAt);
    row.status = escalated || row.blockerEscalatedAt ? 'escalated' : 'failed';
    row.updatedAt = new Date(this.now()).toISOString();
    return structuredClone(row);
  }

  async markBlockerEscalated(runnerId, { commentId = '', escalatedAt } = {}) {
    const row = this.rows.get(cleanId(runnerId, 128));
    if (!row) return { newlyEscalated: false, subscription: null };
    if (row.blockerEscalatedAt) {
      return { newlyEscalated: false, subscription: structuredClone(row) };
    }
    const ts = iso(escalatedAt) || new Date(this.now()).toISOString();
    row.blockerCardCommentId = cleanId(commentId, 128);
    row.blockerEscalatedAt = ts;
    if (row.status !== 'delivered') row.status = 'escalated';
    row.updatedAt = new Date(this.now()).toISOString();
    return { newlyEscalated: true, subscription: structuredClone(row) };
  }
}

export class PgRunnerNotificationStore {
  constructor(pool, { now = Date.now } = {}) {
    if (!pool) throw new Error('runner notification store needs a pool');
    this.pool = pool;
    this.now = now;
  }

  async upsertSubscription(input) {
    const runnerId = cleanId(input?.runnerId, 128);
    if (!runnerId) throw new Error('runnerId is required');
    const res = await this.pool.query(
      `INSERT INTO runner_terminal_subscriptions (
         runner_id, slug, card_id, owner_persona,
         origin_channel, origin_thread_id, origin_conversation_id,
         origin_principal_subject, origin_principal_email, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'subscribed')
       ON CONFLICT (runner_id) DO UPDATE SET
         card_id = CASE WHEN runner_terminal_subscriptions.card_id = '' THEN EXCLUDED.card_id ELSE runner_terminal_subscriptions.card_id END,
         owner_persona = CASE WHEN runner_terminal_subscriptions.owner_persona = '' THEN EXCLUDED.owner_persona ELSE runner_terminal_subscriptions.owner_persona END,
         origin_channel = CASE WHEN runner_terminal_subscriptions.origin_channel = '' THEN EXCLUDED.origin_channel ELSE runner_terminal_subscriptions.origin_channel END,
         origin_thread_id = CASE WHEN runner_terminal_subscriptions.origin_thread_id = '' THEN EXCLUDED.origin_thread_id ELSE runner_terminal_subscriptions.origin_thread_id END,
         origin_conversation_id = CASE WHEN runner_terminal_subscriptions.origin_conversation_id = '' THEN EXCLUDED.origin_conversation_id ELSE runner_terminal_subscriptions.origin_conversation_id END,
         origin_principal_subject = CASE WHEN runner_terminal_subscriptions.origin_principal_subject = '' THEN EXCLUDED.origin_principal_subject ELSE runner_terminal_subscriptions.origin_principal_subject END,
         origin_principal_email = CASE WHEN runner_terminal_subscriptions.origin_principal_email = '' THEN EXCLUDED.origin_principal_email ELSE runner_terminal_subscriptions.origin_principal_email END,
         updated_at = now()
       RETURNING *, (xmax = 0) AS _inserted`,
      [
        runnerId,
        cleanId(input.slug, 64),
        cleanId(input.cardId, 128),
        cleanPersona(input.ownerPersona),
        cleanId(input.originChannel, 64),
        cleanId(input.originThreadId, 256),
        cleanId(input.originConversationId, 256),
        cleanId(input.originPrincipalSubject, 256),
        cleanId(input.originPrincipalEmail, 256),
      ],
    );
    const row = res.rows[0];
    return {
      created: Boolean(row?._inserted),
      subscription: mapRow(row),
    };
  }

  async getByRunnerId(runnerId) {
    const id = cleanId(runnerId, 128);
    if (!id) return null;
    const res = await this.pool.query(
      'SELECT * FROM runner_terminal_subscriptions WHERE runner_id = $1',
      [id],
    );
    return mapRow(res.rows[0]);
  }

  async listByCard(slug, cardId) {
    const cleanCard = cleanId(cardId, 128);
    if (!cleanCard) return [];
    const params = [cleanCard];
    let sql = 'SELECT * FROM runner_terminal_subscriptions WHERE card_id = $1';
    if (slug) {
      params.push(cleanId(slug, 64));
      sql += ` AND slug = $${params.length}`;
    }
    sql += ' ORDER BY created_at ASC';
    const res = await this.pool.query(sql, params);
    return res.rows.map(mapRow);
  }

  async listPendingReconcile({
    limit = RUNNER_NOTIFICATIONS_RECONCILE_LIMIT,
    maxAttempts = RUNNER_NOTIFICATIONS_MAX_ATTEMPTS,
    nowMs = null,
  } = {}) {
    const cap = Math.min(Math.max(1, Number(limit) || RUNNER_NOTIFICATIONS_RECONCILE_LIMIT), 200);
    const nowIso = iso(nowMs ?? this.now());
    const res = await this.pool.query(
      `SELECT * FROM runner_terminal_subscriptions
        WHERE status = 'subscribed'
           OR (
             status IN ('failed', 'escalated')
             AND attempts < $1
             AND (next_retry_at IS NULL OR next_retry_at <= $2::timestamptz)
           )
        ORDER BY created_at ASC, runner_id ASC
        LIMIT $3`,
      [Math.max(1, Number(maxAttempts) || RUNNER_NOTIFICATIONS_MAX_ATTEMPTS), nowIso, cap],
    );
    return res.rows.map(mapRow);
  }

  async recordTerminal(
    runnerId,
    { terminalState, terminalError = '', terminalPrUrl = '', terminalSummary = '', terminalAt },
  ) {
    const res = await this.pool.query(
      `UPDATE runner_terminal_subscriptions
          SET terminal_state = CASE WHEN terminal_state = '' THEN $2 ELSE terminal_state END,
              terminal_error = CASE WHEN terminal_error = '' AND $3 <> '' THEN $3 ELSE terminal_error END,
              terminal_pr_url = CASE WHEN terminal_pr_url = '' AND $4 <> '' THEN $4 ELSE terminal_pr_url END,
              terminal_summary = CASE WHEN terminal_summary = '' AND $5 <> '' THEN $5 ELSE terminal_summary END,
              terminal_at = COALESCE(terminal_at, $6::timestamptz),
              updated_at = now()
        WHERE runner_id = $1 AND status <> 'delivered'
        RETURNING *`,
      [
        cleanId(runnerId, 128),
        normalizeTerminalState(terminalState),
        cleanText(terminalError, 500),
        cleanText(terminalPrUrl, 300),
        cleanText(terminalSummary, 500),
        iso(terminalAt) || iso(this.now()),
      ],
    );
    if (res.rows[0]) return mapRow(res.rows[0]);
    return this.getByRunnerId(runnerId);
  }

  async markConversationDelivered(runnerId, { deliveredAt } = {}) {
    const ts = iso(deliveredAt) || iso(this.now());
    const res = await this.pool.query(
      `UPDATE runner_terminal_subscriptions
          SET conversation_delivered_at = $2::timestamptz,
              updated_at = now()
        WHERE runner_id = $1 AND conversation_delivered_at IS NULL
        RETURNING *`,
      [cleanId(runnerId, 128), ts],
    );
    if (res.rows[0]) return { newlyMarked: true, subscription: mapRow(res.rows[0]) };
    return { newlyMarked: false, subscription: await this.getByRunnerId(runnerId) };
  }

  async markOwnerWoken(runnerId, { directiveId = '', wokenAt } = {}) {
    const ts = iso(wokenAt) || iso(this.now());
    const res = await this.pool.query(
      `UPDATE runner_terminal_subscriptions
          SET owner_woken_at = $2::timestamptz,
              owner_wake_directive_id = CASE WHEN $3 <> '' THEN $3 ELSE owner_wake_directive_id END,
              updated_at = now()
        WHERE runner_id = $1 AND owner_woken_at IS NULL
        RETURNING *`,
      [cleanId(runnerId, 128), ts, cleanId(directiveId, 128)],
    );
    if (res.rows[0]) return { newlyMarked: true, subscription: mapRow(res.rows[0]) };
    return { newlyMarked: false, subscription: await this.getByRunnerId(runnerId) };
  }

  async markDelivered(runnerId, { deliveredAt } = {}) {
    const ts = iso(deliveredAt) || iso(this.now());
    const res = await this.pool.query(
      `UPDATE runner_terminal_subscriptions
          SET status = 'delivered',
              delivered_at = COALESCE(delivered_at, $2::timestamptz),
              last_error = '',
              next_retry_at = NULL,
              updated_at = now()
        WHERE runner_id = $1
        RETURNING *`,
      [cleanId(runnerId, 128), ts],
    );
    return mapRow(res.rows[0]);
  }

  async recordDeliveryFailure(
    runnerId,
    { error = '', nextRetryAt = null, escalated = false } = {},
  ) {
    const res = await this.pool.query(
      `UPDATE runner_terminal_subscriptions
          SET attempts = attempts + 1,
              last_error = $2,
              next_retry_at = $3::timestamptz,
              status = CASE
                WHEN status = 'delivered' THEN 'delivered'
                WHEN $4::boolean OR blocker_escalated_at IS NOT NULL THEN 'escalated'
                ELSE 'failed'
              END,
              updated_at = now()
        WHERE runner_id = $1 AND status <> 'delivered'
        RETURNING *`,
      [cleanId(runnerId, 128), cleanText(error, 400), iso(nextRetryAt), Boolean(escalated)],
    );
    if (res.rows[0]) return mapRow(res.rows[0]);
    return this.getByRunnerId(runnerId);
  }

  async markBlockerEscalated(runnerId, { commentId = '', escalatedAt } = {}) {
    const ts = iso(escalatedAt) || iso(this.now());
    const res = await this.pool.query(
      `UPDATE runner_terminal_subscriptions
          SET blocker_card_comment_id = CASE WHEN $2 <> '' THEN $2 ELSE blocker_card_comment_id END,
              blocker_escalated_at = $3::timestamptz,
              status = CASE WHEN status = 'delivered' THEN 'delivered' ELSE 'escalated' END,
              updated_at = now()
        WHERE runner_id = $1 AND blocker_escalated_at IS NULL
        RETURNING *`,
      [cleanId(runnerId, 128), cleanId(commentId, 128), ts],
    );
    if (res.rows[0]) return { newlyEscalated: true, subscription: mapRow(res.rows[0]) };
    return { newlyEscalated: false, subscription: await this.getByRunnerId(runnerId) };
  }
}

// ---------------------------------------------------------------------------
// RunnerNotifications service
// ---------------------------------------------------------------------------

export class RunnerNotifications {
  constructor({
    store,
    directives = null,
    audit = null,
    runnerLookup = null,
    originResolver = null,
    deliverConversation = null,
    wakeOwner = null,
    escalateBlocker = null,
    plankaClient = null,
    reportPersona = REPORT_PERSONA,
    hubSlug = 'hub',
    turnModel = null,
    turnTools = null,
    turnTimeoutSeconds = null,
    maxAttempts = RUNNER_NOTIFICATIONS_MAX_ATTEMPTS,
    baseBackoffMs = RUNNER_NOTIFICATIONS_BASE_BACKOFF_MS,
    maxBackoffMs = RUNNER_NOTIFICATIONS_MAX_BACKOFF_MS,
    now = Date.now,
  } = {}) {
    if (!store) throw new Error('RunnerNotifications requires a store');
    this.store = store;
    this.directives = directives;
    this.audit = audit;
    this.runnerLookup = runnerLookup;
    this.originResolver = originResolver;
    this.deliverConversation = deliverConversation;
    this.wakeOwner = wakeOwner;
    this.escalateBlocker = escalateBlocker;
    this.plankaClient = plankaClient;
    this.reportPersona = reportPersona || REPORT_PERSONA;
    this.hubSlug = String(hubSlug || 'hub');
    this.turnModel = typeof turnModel === 'string' && turnModel.trim() ? turnModel.trim() : null;
    this.turnTools = Array.isArray(turnTools) && turnTools.length ? [...turnTools] : null;
    this.turnTimeoutSeconds = turnTimeoutSeconds != null ? Number(turnTimeoutSeconds) : null;
    this.maxAttempts = Math.max(1, Number(maxAttempts) || RUNNER_NOTIFICATIONS_MAX_ATTEMPTS);
    this.baseBackoffMs = Math.max(
      1_000,
      Number(baseBackoffMs) || RUNNER_NOTIFICATIONS_BASE_BACKOFF_MS,
    );
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      Number(maxBackoffMs) || RUNNER_NOTIFICATIONS_MAX_BACKOFF_MS,
    );
    this.now = now;
    this._inFlight = new Map();
    this._reconciling = false;
  }

  async auditSafe(slug, event, actor, subject, data) {
    if (!this.audit?.append) return;
    try {
      await this.audit.append({
        slug: slug || this.hubSlug,
        event,
        actor: actor || 'control-api',
        subject: String(subject || ''),
        data: data || {},
      });
    } catch (err) {
      log.warn('runner notification audit failed', { event, error: err?.message || 'unknown' });
    }
  }

  async resolveOrigin(seed) {
    if (typeof this.originResolver !== 'function') return {};
    try {
      const resolved = await this.originResolver({
        slug: seed.slug || '',
        cardId: seed.cardId || '',
        runnerId: seed.runnerId || '',
      });
      return resolved && typeof resolved === 'object' ? resolved : {};
    } catch (err) {
      log.warn('runner notification origin lookup failed', {
        runnerId: seed.runnerId,
        cardId: seed.cardId || null,
        error: cleanText(err?.message || 'unknown', 200),
      });
      return {};
    }
  }

  async subscribe(input = {}) {
    const runnerId = cleanId(input.runnerId, 128);
    const slug = cleanId(input.slug, 64);
    if (!runnerId || !slug) {
      throw new HttpError(400, 'runnerId and slug are required');
    }
    const cardId = cleanId(input.cardId, 128);
    let ownerPersona = cleanPersona(input.ownerPersona);
    let originChannel = cleanId(input.originChannel, 64);
    let originThreadId = cleanId(input.originThreadId, 256);
    let originConversationId = cleanId(input.originConversationId, 256);
    let originPrincipalSubject = cleanId(input.originPrincipalSubject, 256);
    let originPrincipalEmail = cleanId(input.originPrincipalEmail, 256);

    // Resolve thread/conversation bindings whenever routing IDs are still missing
    // (even when originChannel or originPrincipalSubject is already known), filling
    // only missing fields without clobbering existing ones.
    if (!originThreadId && !originConversationId) {
      const resolved = await this.resolveOrigin({ slug, cardId, runnerId });
      ownerPersona = ownerPersona || cleanPersona(resolved.ownerPersona);
      originChannel = originChannel || cleanId(resolved.originChannel, 64);
      originThreadId = originThreadId || cleanId(resolved.originThreadId, 256);
      originConversationId = originConversationId || cleanId(resolved.originConversationId, 256);
      originPrincipalSubject =
        originPrincipalSubject || cleanId(resolved.originPrincipalSubject, 256);
      originPrincipalEmail = originPrincipalEmail || cleanId(resolved.originPrincipalEmail, 256);
    }

    const { created, subscription } = await this.store.upsertSubscription({
      runnerId,
      slug,
      cardId,
      ownerPersona,
      originChannel,
      originThreadId,
      originConversationId,
      originPrincipalSubject,
      originPrincipalEmail,
    });

    if (created) {
      await this.auditSafe(slug, 'runner.notification-subscribed', 'control-api', runnerId, {
        runnerId,
        cardId: subscription.cardId || null,
        ownerPersona: subscription.ownerPersona || null,
        originChannel: subscription.originChannel || null,
        hasOriginThread: Boolean(subscription.originThreadId),
        hasOriginConversation: Boolean(subscription.originConversationId),
      });
    }

    return { subscribed: true, created, subscription };
  }

  async getSubscription(runnerId) {
    return this.store.getByRunnerId(runnerId);
  }

  /**
   * Governed inspection endpoint backing `GET /api/runners/:id/subscription` and
   * `GET /api/tenants/:slug/runners/:id/subscription`.
   * Fails closed (403) on cross-tenant access and returns 404 when no durable subscription exists.
   */
  async inspectForPrincipal(principal, runnerId, { slug = null, runner = null } = {}) {
    const id = cleanId(runnerId, 128);
    if (!id) throw new HttpError(400, 'runner id is required');
    const sub = await this.store.getByRunnerId(id);
    const actualSlug = sub?.slug || runner?.slug || '';
    if (slug && actualSlug && actualSlug !== slug) {
      await this.auditSafe(slug, 'runner.notification-refused', actorOf(principal), id, {
        reason: 'cross_tenant_refused',
        requestedSlug: slug,
      });
      throw new HttpError(403, 'cross-tenant runner subscription access refused');
    }
    if (!sub) {
      throw new HttpError(404, `no durable terminal notification subscription for runner ${id}`);
    }
    return {
      subscribed: true,
      subscription: publicSubscriptionView(sub),
    };
  }

  /**
   * Governed create/confirm endpoint backing `POST /api/runners/:id/subscription` and
   * `POST /api/tenants/:slug/runners/:id/subscription`.
   *
   * Security invariants:
   *   - Only the runner's creator/dispatch owner, a hub-bound hub-admin, or the internal hub token
   *     may create or confirm a subscription for a runner (fail closed 403).
   *   - Existing non-empty routing/owner fields are never overwritten on confirm.
   *   - `originPrincipalSubject` and `originPrincipalEmail` are derived strictly from the
   *     authenticated principal for non-hub callers (body spoofing fails closed with 403).
   *   - `runner.cardId` and `runner.dispatchOwner` remain authoritative when already set.
   */
  async subscribeForPrincipal(principal, runner, body = {}, { slug = null } = {}) {
    if (!runner?.id) throw new HttpError(404, 'unknown runner');
    if (slug && runner.slug !== slug) {
      await this.auditSafe(slug, 'runner.notification-refused', actorOf(principal), runner.id, {
        reason: 'cross_tenant_refused',
        requestedSlug: slug,
      });
      throw new HttpError(403, 'cross-tenant runner subscription refused');
    }

    // Enforce creator / dispatch-owner authorization before allowing mutation.
    const callerActor = actorOf(principal);
    const trustedTenantRequester =
      principal?.kind === 'tenant' && principal.admittedAgent
        ? `tenant:${principal.slug}/${principal.admittedAgent}`
        : '';
    const runnerOwner = cleanPersona(runner.dispatchOwner);
    const isHubToken = principal?.kind === 'hub';
    const isHubAdmin =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    let authorized = isHubToken || isHubAdmin;
    if (!authorized && principal?.kind === 'hub-agent') {
      const callerPersona = cleanPersona(principal.persona);
      authorized =
        runner.requester === callerActor ||
        (Boolean(callerPersona) && Boolean(runnerOwner) && callerPersona === runnerOwner);
    } else if (!authorized && principal?.kind === 'tenant') {
      if (principal.slug === runner.slug) {
        const callerPersona = cleanPersona(principal.persona);
        const creatorIsSame =
          runner.requester === callerActor ||
          (Boolean(trustedTenantRequester) && runner.requester === trustedTenantRequester);
        const ownerIsSame =
          Boolean(callerPersona) && Boolean(runnerOwner) && callerPersona === runnerOwner;
        const runnerHasPersonaCreator = /^tenant:[^/]+\/[^/]+$/.test(
          String(runner.requester || ''),
        );
        authorized =
          creatorIsSame ||
          ownerIsSame ||
          (!callerPersona && !runnerHasPersonaCreator) ||
          (!runnerHasPersonaCreator && !runnerOwner);
      }
    }
    if (!authorized) {
      await this.auditSafe(
        runner.slug || slug || this.hubSlug,
        'runner.notification-refused',
        callerActor,
        runner.id,
        { reason: 'not_runner_owner' },
      );
      throw new HttpError(
        403,
        'only the runner creator, dispatch owner, or hub admin may manage its subscription',
      );
    }

    const payload = body == null ? {} : body;
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    for (const key of Object.keys(payload)) {
      if (!SUBSCRIPTION_ALLOWED_KEYS.has(key)) {
        throw new HttpError(400, `unexpected field ${key}`);
      }
      if (payload[key] !== undefined && payload[key] !== null) {
        if (typeof payload[key] !== 'string') {
          throw new HttpError(400, `${key} must be a string`);
        }
        const maxLen = key === 'cardId' ? 128 : key === 'originChannel' ? 64 : 256;
        if (payload[key].trim().length > maxLen) {
          throw new HttpError(400, `${key} exceeds maximum length (${maxLen})`);
        }
      }
    }
    const rawOriginChannel =
      typeof payload.originChannel === 'string' ? payload.originChannel.trim() : '';
    if (rawOriginChannel && !CHANNEL_RE.test(rawOriginChannel)) {
      throw new HttpError(400, 'invalid originChannel');
    }
    const rawOwnerPersona =
      typeof payload.ownerPersona === 'string' ? payload.ownerPersona.trim().toLowerCase() : '';
    if (rawOwnerPersona && !PERSONA_RE.test(rawOwnerPersona)) {
      throw new HttpError(400, 'invalid ownerPersona');
    }
    const rawCardId = typeof payload.cardId === 'string' ? payload.cardId.trim() : '';
    const rawOriginThreadId =
      typeof payload.originThreadId === 'string' ? payload.originThreadId.trim() : '';
    const rawOriginConversationId =
      typeof payload.originConversationId === 'string' ? payload.originConversationId.trim() : '';
    const rawOriginSubject =
      typeof payload.originPrincipalSubject === 'string'
        ? payload.originPrincipalSubject.trim()
        : '';
    const rawOriginEmail =
      typeof payload.originPrincipalEmail === 'string'
        ? payload.originPrincipalEmail.trim().toLowerCase()
        : '';

    // Prevent non-hub callers from spoofing principal identity or overriding authoritative ownerPersona.
    let originPrincipalSubject = '';
    let originPrincipalEmail = '';
    if (isHubToken) {
      originPrincipalSubject = rawOriginSubject;
      originPrincipalEmail = rawOriginEmail;
    } else if (principal?.kind === 'human') {
      const authSubject = String(principal.subject || '').trim();
      const authEmail = String(principal.email || '')
        .trim()
        .toLowerCase();
      if (
        (rawOriginSubject && rawOriginSubject !== authSubject) ||
        (rawOriginEmail && rawOriginEmail !== authEmail)
      ) {
        await this.auditSafe(
          runner.slug || this.hubSlug,
          'runner.notification-refused',
          callerActor,
          runner.id,
          { reason: 'principal_spoof_refused' },
        );
        throw new HttpError(403, 'cannot spoof origin principal identity');
      }
      originPrincipalSubject = authSubject;
      originPrincipalEmail = authEmail;
    } else if (rawOriginSubject || rawOriginEmail) {
      await this.auditSafe(
        runner.slug || this.hubSlug,
        'runner.notification-refused',
        callerActor,
        runner.id,
        { reason: 'principal_spoof_refused' },
      );
      throw new HttpError(403, 'cannot specify origin principal identity for this caller');
    }

    if (
      !isHubToken &&
      !isHubAdmin &&
      rawOwnerPersona &&
      runnerOwner &&
      rawOwnerPersona !== runnerOwner
    ) {
      await this.auditSafe(
        runner.slug || this.hubSlug,
        'runner.notification-refused',
        callerActor,
        runner.id,
        { reason: 'owner_override_refused' },
      );
      throw new HttpError(403, 'cannot override authoritative runner dispatch owner');
    }

    const res = await this.subscribe({
      runnerId: runner.id,
      slug: runner.slug,
      cardId: runner.cardId || rawCardId || '',
      ownerPersona:
        runnerOwner ||
        (isHubToken || isHubAdmin ? rawOwnerPersona : '') ||
        cleanPersona(principal?.persona) ||
        rawOwnerPersona ||
        '',
      originChannel: rawOriginChannel,
      originThreadId: rawOriginThreadId,
      originConversationId: rawOriginConversationId,
      originPrincipalSubject,
      originPrincipalEmail,
    });

    // If the runner already reached a terminal state before explicit subscription confirmation,
    // deliver immediately rather than leaving it stale.
    if (isTerminalRunnerState(runner.status)) {
      await this.notifyTerminal(runner, runner.status).catch((err) =>
        log.warn('late subscription terminal notification failed', {
          runnerId: runner.id,
          error: cleanText(err?.message || 'unknown', 200),
        }),
      );
      const refreshed = (await this.store.getByRunnerId(runner.id)) || res.subscription;
      return {
        subscribed: true,
        created: res.created,
        subscription: publicSubscriptionView(refreshed),
      };
    }

    return {
      subscribed: true,
      created: res.created,
      subscription: publicSubscriptionView(res.subscription),
    };
  }

  /**
   * Deliver terminal notification + dispatch-owner wake for a runner.
   * Serialized per runnerId and guarded by durable timestamps so duplicate or concurrent
   * calls produce zero duplicate conversation messages and zero duplicate owner wakes.
   */
  async notifyTerminal(runnerOrPayload, statusOverride = '', extra = {}) {
    const runnerId = cleanId(runnerOrPayload?.id ?? runnerOrPayload?.runnerId, 128);
    if (!runnerId) return { delivered: false, reason: 'missing_runner_id' };
    const terminalState = normalizeTerminalState(statusOverride || runnerOrPayload?.status);
    if (!terminalState) return { delivered: false, reason: 'not_terminal' };

    // Serialize concurrent calls for the same runnerId in this process.
    const prev = this._inFlight.get(runnerId);
    let release;
    const gate = new Promise((resolveGate) => {
      release = resolveGate;
    });
    const tail = (prev || Promise.resolve()).then(() => gate);
    this._inFlight.set(runnerId, tail);

    if (prev) {
      await prev.catch(() => {});
    }

    try {
      return await this._deliverTerminalLocked(runnerId, runnerOrPayload, terminalState, extra);
    } finally {
      release();
      if (this._inFlight.get(runnerId) === tail) {
        this._inFlight.delete(runnerId);
      }
    }
  }

  async _deliverTerminalLocked(runnerId, runnerOrPayload, terminalState, extra) {
    let sub = await this.store.getByRunnerId(runnerId);
    if (!sub) return { delivered: false, reason: 'no_subscription' };
    if (sub.status === 'delivered') {
      return { delivered: false, duplicate: true, subscription: sub };
    }

    const prUrl =
      cleanText(extra.pr?.url || runnerOrPayload?.pr?.url || sub.terminalPrUrl || '', 300) || '';
    const errText =
      cleanText(
        extra.error ||
          runnerOrPayload?.result?.error ||
          runnerOrPayload?.error ||
          sub.terminalError ||
          '',
        500,
      ) || '';
    const summaryText =
      cleanText(
        extra.summary ||
          (typeof extra.report === 'string' ? extra.report.split('\n')[0] : '') ||
          runnerOrPayload?.title ||
          sub.terminalSummary ||
          '',
        500,
      ) || '';

    sub =
      (await this.store.recordTerminal(runnerId, {
        terminalState,
        terminalError: errText,
        terminalPrUrl: prUrl,
        terminalSummary: summaryText,
        terminalAt: runnerOrPayload?.completedAt || new Date(this.now()).toISOString(),
      })) || sub;

    // Best-effort late origin enrichment whenever thread/conversation routing IDs are missing
    // (e.g., thread binding recorded after dispatch or Teams/Mattermost channel without threadId).
    if (!sub.originThreadId && !sub.originConversationId) {
      const resolved = await this.resolveOrigin(sub);
      if (
        resolved.originChannel ||
        resolved.originThreadId ||
        resolved.originConversationId ||
        resolved.originPrincipalSubject ||
        resolved.ownerPersona
      ) {
        const merged = await this.store.upsertSubscription({
          runnerId: sub.runnerId,
          slug: sub.slug,
          cardId: sub.cardId,
          ownerPersona: sub.ownerPersona || resolved.ownerPersona || '',
          originChannel: sub.originChannel || resolved.originChannel || '',
          originThreadId: sub.originThreadId || resolved.originThreadId || '',
          originConversationId: sub.originConversationId || resolved.originConversationId || '',
          originPrincipalSubject:
            sub.originPrincipalSubject || resolved.originPrincipalSubject || '',
          originPrincipalEmail: sub.originPrincipalEmail || resolved.originPrincipalEmail || '',
        });
        sub = merged.subscription;
      }
    }

    const message = formatTerminalStatusMessage(sub, {
      terminalState: sub.terminalState || terminalState,
      terminalError: sub.terminalError || errText,
      terminalPrUrl: sub.terminalPrUrl || prUrl,
      terminalSummary: sub.terminalSummary || summaryText,
    });

    let conversationOk = Boolean(sub.conversationDeliveredAt);
    let conversationError = '';
    const hasOriginTarget = Boolean(
      sub.originChannel ||
        sub.originThreadId ||
        sub.originConversationId ||
        sub.originPrincipalSubject,
    );

    if (!conversationOk) {
      if (typeof this.deliverConversation === 'function') {
        try {
          const out = await this.deliverConversation({
            subscription: sub,
            message,
            terminalState: sub.terminalState || terminalState,
            terminalError: sub.terminalError || errText,
            terminalPrUrl: sub.terminalPrUrl || prUrl,
            terminalSummary: sub.terminalSummary || summaryText,
          });
          if (out && out.ok === false) {
            conversationError = cleanText(out.error || 'conversation delivery failed', 400);
          } else {
            const marked = await this.store.markConversationDelivered(runnerId, {
              deliveredAt: new Date(this.now()).toISOString(),
            });
            sub = marked.subscription || sub;
            conversationOk = true;
          }
        } catch (err) {
          conversationError = cleanText(err?.message || 'conversation delivery threw', 400);
        }
      } else if (hasOriginTarget) {
        conversationError = 'conversation delivery adapter unavailable';
      } else {
        // No originating conversation target was recorded; nothing to post to chat.
        conversationOk = true;
      }
    }

    // Wake dispatch owner independently (so owner is still woken even during a chat outage,
    // and never woken twice on retries).
    let ownerOk = Boolean(sub.ownerWokenAt);
    let ownerError = '';
    const ownerPersona = cleanPersona(sub.ownerPersona || runnerOrPayload?.dispatchOwner);
    if (!ownerOk) {
      if (!ownerPersona) {
        ownerOk = true;
      } else {
        const correlationId = runnerTerminalWakeCorrelationId(runnerId);
        const wakeMsg = buildOwnerWakeMessage(sub, message);
        try {
          let directiveId = '';
          if (typeof this.wakeOwner === 'function') {
            const out = await this.wakeOwner({
              subscription: sub,
              correlationId,
              ownerPersona,
              message: wakeMsg,
              terminalState: sub.terminalState || terminalState,
              terminalError: sub.terminalError || errText,
              terminalPrUrl: sub.terminalPrUrl || prUrl,
            });
            if (out && out.ok === false) {
              throw new Error(out.error || 'owner wake failed');
            }
            directiveId = cleanId(out?.directiveId, 128);
          } else if (this.directives && typeof this.directives.create === 'function') {
            const limits = runTurnLimits();
            const model =
              this.turnModel && limits.models.includes(this.turnModel)
                ? this.turnModel
                : runTurnModel(process.env, limits);
            const preferredTools = [
              'planka_get_card',
              'planka_list_comments',
              'planka_create_comment',
              'planka_update_card',
              'planka_move_card',
            ].filter((t) => limits.toolsAllow.includes(t));
            const tools =
              Array.isArray(this.turnTools) && this.turnTools.length
                ? this.turnTools
                : preferredTools.length
                  ? preferredTools
                  : [...limits.toolsAllow];
            const timeoutSeconds = Math.min(
              Math.max(Number(this.turnTimeoutSeconds) || 300, limits.minTimeoutSeconds),
              limits.maxTimeoutSeconds,
            );
            const created = await this.directives.create(
              sub.slug || this.hubSlug,
              {
                type: 'run-turn',
                reason: cleanText(
                  `runner ${runnerId} ${sub.terminalState || terminalState}${sub.cardId ? ` on card ${sub.cardId}` : ''}`,
                  500,
                ),
                ticket: sub.cardId || runnerId,
                params: {
                  agent: ownerPersona,
                  cardId: sub.cardId || `runner-${runnerId}`,
                  boardId: '',
                  rule: RUNNER_TERMINAL_RULE,
                  message: wakeMsg,
                  timeoutSeconds,
                  tools,
                  model,
                  correlationId,
                },
              },
              { requester: 'control-api' },
            );
            directiveId = cleanId(created?.id, 128);
          }
          const markedWake = await this.store.markOwnerWoken(runnerId, {
            directiveId,
            wokenAt: new Date(this.now()).toISOString(),
          });
          sub = markedWake.subscription || sub;
          ownerOk = true;
        } catch (err) {
          ownerError = cleanText(err?.message || 'owner wake failed', 400);
        }
      }
    }

    if (conversationOk && ownerOk) {
      sub =
        (await this.store.markDelivered(runnerId, {
          deliveredAt: new Date(this.now()).toISOString(),
        })) || sub;
      await this.auditSafe(sub.slug, 'runner.notification-delivered', 'control-api', runnerId, {
        runnerId,
        cardId: sub.cardId || null,
        terminalState: sub.terminalState,
        ownerPersona: sub.ownerPersona || null,
        originChannel: sub.originChannel || null,
        attempts: sub.attempts,
      });
      return { delivered: true, duplicate: false, subscription: sub };
    }

    // Delivery failed: schedule bounded retry + create at most ONE visible card/blocker escalation.
    const combinedError = [conversationError, ownerError].filter(Boolean).join('; ');
    const nextAttempts = sub.attempts + 1;
    const delayMs = Math.min(
      this.baseBackoffMs * 2 ** Math.max(0, nextAttempts - 1),
      this.maxBackoffMs,
    );
    const nextRetryAt =
      nextAttempts < this.maxAttempts ? new Date(this.now() + delayMs).toISOString() : null;

    sub =
      (await this.store.recordDeliveryFailure(runnerId, {
        error: combinedError,
        nextRetryAt,
        escalated: Boolean(sub.blockerEscalatedAt),
      })) || sub;

    await this.auditSafe(sub.slug, 'runner.notification-delivery-failed', 'control-api', runnerId, {
      runnerId,
      cardId: sub.cardId || null,
      terminalState: sub.terminalState,
      attempts: sub.attempts,
      maxAttempts: this.maxAttempts,
      nextRetryAt: sub.nextRetryAt,
      error: combinedError,
    });

    if (!sub.blockerEscalatedAt) {
      await this._escalateBlockerOnce(sub, {
        deliveryError: combinedError,
        nextRetryAt: sub.nextRetryAt,
        attempts: sub.attempts,
      });
      sub = (await this.store.getByRunnerId(runnerId)) || sub;
    }

    return {
      delivered: false,
      failed: true,
      escalated: Boolean(sub.blockerEscalatedAt),
      error: combinedError,
      subscription: sub,
    };
  }

  async _escalateBlockerOnce(sub, { deliveryError, nextRetryAt, attempts }) {
    const comment = formatBlockerEscalationComment(sub, {
      deliveryError,
      nextRetryAt,
      attempts,
      maxAttempts: this.maxAttempts,
    });
    let commentId = '';
    try {
      if (typeof this.escalateBlocker === 'function') {
        const res = await this.escalateBlocker({
          subscription: sub,
          comment,
          deliveryError,
        });
        commentId = cleanId(res?.commentId ?? res?.id, 128);
      } else if (sub.cardId && typeof this.plankaClient?.call === 'function') {
        const res = await postCardComment({
          client: this.plankaClient,
          slug: sub.slug || this.hubSlug,
          cardId: sub.cardId,
          text: comment,
          persona: this.reportPersona,
          runId: sub.runnerId,
        });
        commentId = cleanId(res?.id ?? res?.commentId ?? `card:${sub.cardId}`, 128);
      } else {
        commentId = `audit:${sub.runnerId}`;
      }
      const marked = await this.store.markBlockerEscalated(sub.runnerId, {
        commentId,
        escalatedAt: new Date(this.now()).toISOString(),
      });
      if (marked.newlyEscalated) {
        await this.auditSafe(
          sub.slug,
          'runner.notification-escalated',
          'control-api',
          sub.runnerId,
          {
            runnerId: sub.runnerId,
            cardId: sub.cardId || null,
            terminalState: sub.terminalState,
            blockerCardCommentId: commentId || null,
            deliveryError,
          },
        );
      }
    } catch (err) {
      log.warn('runner notification blocker escalation failed', {
        runnerId: sub.runnerId,
        cardId: sub.cardId || null,
        error: cleanText(err?.message || 'unknown', 200),
      });
      await this.auditSafe(
        sub.slug,
        'runner.notification-escalation-failed',
        'control-api',
        sub.runnerId,
        {
          runnerId: sub.runnerId,
          cardId: sub.cardId || null,
          error: cleanText(err?.message || 'unknown', 200),
        },
      );
    }
  }

  /**
   * Bounded reconciliation sweep (interval <= 60_000 ms -> <= 2-minute SLA):
   * - Recovers missed terminal callbacks by checking subscribed runners against runnerLookup.
   * - Retries due failed/escalated deliveries within maxAttempts.
   * Guarded against overlapping concurrent ticks.
   */
  async reconcile({ limit = RUNNER_NOTIFICATIONS_RECONCILE_LIMIT } = {}) {
    if (this._reconciling) {
      return {
        skipped: 'in_flight',
        checked: 0,
        recovered: 0,
        retried: 0,
        delivered: 0,
        failed: 0,
        escalated: 0,
        errors: 0,
      };
    }
    this._reconciling = true;
    try {
      const due = await this.store.listPendingReconcile({
        limit,
        maxAttempts: this.maxAttempts,
        nowMs: this.now(),
      });
      const summary = {
        checked: 0,
        recovered: 0,
        retried: 0,
        delivered: 0,
        failed: 0,
        escalated: 0,
        errors: 0,
      };
      for (const sub of due) {
        summary.checked++;
        try {
          if (sub.status === 'subscribed') {
            if (sub.terminalState) {
              summary.recovered++;
              const res = await this.notifyTerminal(sub, sub.terminalState);
              if (res.delivered) summary.delivered++;
              else if (res.failed) {
                summary.failed++;
                if (res.escalated) summary.escalated++;
              }
            } else if (typeof this.runnerLookup === 'function') {
              const runner = await this.runnerLookup(sub.runnerId);
              if (runner && isTerminalRunnerState(runner.status)) {
                summary.recovered++;
                const res = await this.notifyTerminal(runner, runner.status, {
                  pr: runner.pr || null,
                  error: runner.result?.error || '',
                });
                if (res.delivered) summary.delivered++;
                else if (res.failed) {
                  summary.failed++;
                  if (res.escalated) summary.escalated++;
                }
              }
            }
          } else if (sub.status === 'failed' || sub.status === 'escalated') {
            summary.retried++;
            const runner =
              !sub.terminalState && typeof this.runnerLookup === 'function'
                ? await this.runnerLookup(sub.runnerId)
                : null;
            const state = sub.terminalState || runner?.status || '';
            if (!isTerminalRunnerState(state)) continue;
            const res = await this.notifyTerminal(runner || sub, state, {
              pr: runner?.pr || null,
              error: sub.terminalError || runner?.result?.error || '',
            });
            if (res.delivered) summary.delivered++;
            else if (res.failed) {
              summary.failed++;
              if (res.escalated) summary.escalated++;
            }
          }
        } catch (err) {
          summary.errors++;
          log.warn('runner notification reconcile entry failed', {
            runnerId: sub.runnerId,
            error: cleanText(err?.message || 'unknown', 200),
          });
        }
      }
      return summary;
    } finally {
      this._reconciling = false;
    }
  }
}
