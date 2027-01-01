// Mention queue store and the Axle MCP handler (ADR-011 amendment 2026-10-21).
//
// Matched mentions are rows in mention_queue. A pull harness lists pending rows
// and acks one. The first ack wins. A webhook that returns 2xx marks the row
// handled only while it is still pending, so an ack during that POST stays.
// Message text is stored here for the harness and is not copied onto the audit.
// An ack is stored as status acked. A later handled from the same actor stays handled.
// Row status is pending, acked, or handled.

import { createHash } from 'node:crypto';
import { configuredAdapters, turnContextFor } from './assistant/adapters.js';
import {
  conversationFromMattermostThread,
  dropConversation,
  envelopeFromRow,
  humanActor,
  humanPrincipalMatchesPolicy,
  isSessionNoticeText,
  MAX_SESSION_NOTICES,
  parseHumanActorEmail,
  SESSION_NOTICE_PREFIX,
  sanitizeSessionNotices,
  sanitizeTurnSessionContext,
} from './assistant/envelope.js';
import { DEFAULT_TURN_LIMITS } from './assistant/limits.js';
import {
  ASSISTANT_MENTION_TOOLS,
  isPollerAssistantPrincipal,
  isRestrictedAssistantPrincipal,
} from './assistant-session-contract.js';
import { actorOf } from './auth.js';
import { eventFields, OPS_POST_EVENTS } from './card-events.js';
import { mattermostCall } from './chat.js';
import { HttpError } from './http.js';
import { messageMentionsUsername } from './hub-mattermost.js';
import { log } from './log.js';
import {
  ASSISTANT_PROGRESS_MAX_CHARS,
  ASSISTANT_PROGRESS_MAX_UPDATES,
  ASSISTANT_PROGRESS_MIN_INTERVAL_MS,
  ASSISTANT_PROGRESS_RING_SIZE,
  assertMentionQueueArguments,
  DEFAULT_WAIT_KINDS,
  isControlApiRequestRow,
  isTextlessWorkKind,
  mentionQueueTool,
  normalizedWorkKind,
  normalizeRequestId,
  sanitizeIssueWatchContext,
  sanitizePlanFinishedContext,
  sanitizeProgressText,
  WORK_KINDS,
} from './mention-queue-contract.js';
import { claimOwner, DEFAULT_WAKE_SECONDS, nextResponderAction } from './mention-responders.js';

const RULE_RE = /^[a-z][a-z0-9-]{0,40}$/;
const FILTER_RULE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;
const LIST_STORE_PAGE_SIZE = 100;
const LIST_MAX_SCAN_PAGES = 5;
const CURSOR_MAX_LEN = 512;
const CURSOR_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CURSOR_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const CURSOR_TIME = Symbol('cursorTime');
const KIND_RANK_SQL =
  "CASE WHEN kind IN ('routine', 'event', 'issue.watch', 'plan.finished') THEN 1 ELSE 0 END";

/** Routine run rows use post_id `routine:<name>:<slot>` (PRD hub-admin-kit 6.3). */
export function isRoutinePostId(postId) {
  return typeof postId === 'string' && postId.startsWith('routine:');
}

const MATTERMOST_POST_ID = /^[a-z0-9]{26}$/;
const MAX_EXCLUDE_POST_IDS = 32;
const EXCLUDE_POST_ID_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;

function parseExcludePostIds(query) {
  const raw = query.get('excludePostIds');
  if (raw == null || raw === '') return new Set();
  const parts = raw.split(',');
  if (parts.length > MAX_EXCLUDE_POST_IDS) {
    throw new HttpError(400, `excludePostIds supports at most ${MAX_EXCLUDE_POST_IDS} ids`);
  }
  const excluded = new Set();
  for (const part of parts) {
    if (!EXCLUDE_POST_ID_RE.test(part)) {
      throw new HttpError(400, 'excludePostIds must contain safe post ids');
    }
    excluded.add(part);
  }
  return excluded;
}

const BACKGROUND_WORK_KINDS = new Set(['routine', 'event', 'issue.watch', 'plan.finished']);
const OPT_IN_WEBHOOK_KINDS = new Set(['turn', 'issue.watch', 'plan.finished']);

/**
 * Background `axle.work.v1` rows sort after interactive mentions. Within a rank,
 * older rows stay first. Used by the webhook retry sweep and the queue listing
 * that feeds it, so a mention is not stuck behind a page of work retries.
 */
export function webhookDeliveryRank(row) {
  return BACKGROUND_WORK_KINDS.has(row?.kind) ? 1 : 0;
}

function cursorTimeOf(row) {
  return row?.[CURSOR_TIME] || row?.receivedAt || row?.received_at || '';
}

function cursorKeyOf(row) {
  return {
    r: webhookDeliveryRank(row),
    t: String(cursorTimeOf(row)),
    i: String(row?.id || ''),
  };
}

function subMillisecondMicros(iso) {
  const match = /\.(\d{1,6})(?:Z|[+-]\d{2}:\d{2})$/.exec(iso);
  if (!match) return 0;
  return Number(match[1].padEnd(6, '0').slice(3, 6));
}

function compareQueueKeyValues(a, b) {
  const rank = a.r - b.r;
  if (rank) return rank;
  const aMs = Date.parse(a.t);
  const bMs = Date.parse(b.t);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    if (aMs !== bMs) return aMs - bMs;
    const aMicros = subMillisecondMicros(a.t);
    const bMicros = subMillisecondMicros(b.t);
    if (aMicros !== bMicros) return aMicros - bMicros;
  } else {
    const received = a.t.localeCompare(b.t);
    if (received) return received;
  }
  return a.i.localeCompare(b.i);
}

export function orderWebhookDeliveries(rows) {
  return [...(rows || [])].sort((a, b) => compareQueueKeyValues(cursorKeyOf(a), cursorKeyOf(b)));
}

function compareQueueKey(row, after) {
  return compareQueueKeyValues(cursorKeyOf(row), after);
}

function isValidCursorTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = CURSOR_ISO_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].slice(0, 3).padEnd(3, '0')) : 0;
  if (
    year < 1000 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (!Number.isFinite(date.getTime())) return false;
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}

function cursorCallerId(principal) {
  const base = actorOf(principal);
  if (isRestrictedAssistantPrincipal(principal)) {
    return `${base}:restricted:${principal.session?.rowId || ''}`;
  }
  if ((principal?.kind === 'human' || principal?.kind === 'service-account') && principal.subject) {
    return `${base}:${principal.subject}`;
  }
  return base;
}

function cursorFingerprint({ rule, kind, responder, callerId }) {
  return createHash('sha256')
    .update(JSON.stringify([rule || '', kind || '', responder || '', callerId || '']), 'utf8')
    .digest('base64url')
    .slice(0, 16);
}

function encodeListCursor(row, fingerprint) {
  const key = cursorKeyOf(row);
  if (!key.t || !key.i) return null;
  return Buffer.from(
    JSON.stringify({ v: 1, r: key.r, t: key.t, i: key.i, f: fingerprint }),
    'utf8',
  ).toString('base64url');
}

function decodeListCursor(raw, expectedFingerprint) {
  if (typeof raw !== 'string' || !raw || raw.length > CURSOR_MAX_LEN) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (!CURSOR_BASE64URL_RE.test(raw)) {
    throw new HttpError(400, 'invalid cursor');
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (Object.keys(parsed).length !== 5) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (parsed.v !== 1) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (parsed.r !== 0 && parsed.r !== 1) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (!isValidCursorTimestamp(parsed.t)) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (typeof parsed.i !== 'string' || !parsed.i || parsed.i.length > 200) {
    throw new HttpError(400, 'invalid cursor');
  }
  if (typeof parsed.f !== 'string' || parsed.f !== expectedFingerprint) {
    throw new HttpError(400, 'invalid cursor');
  }
  return { r: parsed.r, t: parsed.t, i: parsed.i };
}

/**
 * Conversation ordering key for `kind === 'turn'` rows. Scoped by door/rule,
 * user, and hashed conversation id (`rootId`) so turns in one conversation stay
 * strictly ordered without blocking independent conversations.
 */
export function turnConversationKey(row) {
  if (row?.kind !== 'turn' || !row.rootId) return null;
  return `${row.door || row.rule || ''}:${row.userId || ''}:${row.rootId}`;
}

export const QUEUE_PROVIDERS = Object.freeze(['mattermost', 'teams']);

/** Closed allowlist of sanitized failure / release categories (issue #2366). Never freeform text. */
export const FAILURE_CATEGORIES = Object.freeze([
  'subprocess_timeout',
  'quota_exhausted',
  'nonzero_exit',
  'spawn_error',
  'unclaimed_exit',
  'cap_unsupported',
  'session_unavailable',
  'unsupported_kind',
  'row_cooldown',
  'wake_expired',
  'claim_timeout',
  'reply_failed',
  'admin_released',
  'responder_removed',
  'responder_failed',
  'max_turn_timeout',
]);

const FAILURE_CATEGORY_SET = new Set(FAILURE_CATEGORIES);

export function parseReleaseCategory(raw, fieldName = 'category') {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') throw new HttpError(400, `${fieldName} must be a string`);
  const normalized = raw.trim().toLowerCase();
  if (!FAILURE_CATEGORY_SET.has(normalized)) {
    throw new HttpError(400, `invalid release ${fieldName}`);
  }
  return normalized;
}

/** True when a row has any recorded prior claim or failed/expired attempt. */
export function hasPriorClaim(row) {
  if (!row) return false;
  if (row.claimedEver === true || row.claimed_ever === true) return true;
  if (Number(row.attemptCount ?? row.attempt_count ?? 0) > 0) return true;
  if (row.lastClaimOwner || row.last_claim_owner) return true;
  const attempts = attemptsOf(row.attempts);
  return Object.values(attempts).some((state) => state === 'failed' || state === 'expired');
}

export function normalizeQueueProvider(raw, fallback = 'mattermost') {
  const v = String(raw || '')
    .trim()
    .toLowerCase();
  if (v === 'teams' || v === 'mattermost') return v;
  return fallback === 'teams' ? 'teams' : 'mattermost';
}

/**
 * Post id of a real Hub Mattermost mention. Synthetic queue rows (request
 * handoffs, Planka card events, routine runs) and non-Mattermost rows (Teams)
 * have no Mattermost post to react to.
 */
export function mattermostReactionPostId(row) {
  if (!row) return '';
  if (row.provider && row.provider !== 'mattermost') return '';
  const kind = row.kind || 'mention';
  if (kind !== 'mention') return '';
  const postId = String(row.postId || row.post_id || '');
  if (!postId || isRoutinePostId(postId) || postId.startsWith('event:')) return '';
  const channelId = String(row.channelId || row.channel_id || '');
  const channelName = String(row.channelName || row.channel_name || '').toLowerCase();
  if (channelId === 'control-api' || channelId === 'planka' || channelName === 'requests')
    return '';
  if (!MATTERMOST_POST_ID.test(postId)) return '';
  return postId;
}

/** Best-effort eyes reaction. Never throws. 400 is the "already reacted" case. */
export async function addEyesReaction({
  url,
  token,
  postId,
  fetchImpl = fetch,
  userIds = null,
} = {}) {
  const base = String(url || '').trim();
  const cred = String(token || '').trim();
  const id = String(postId || '');
  if (!base || !cred || !MATTERMOST_POST_ID.test(id)) return { ok: false, skipped: true };
  try {
    let userId = userIds?.get(cred) || '';
    if (!userId) {
      const me = await mattermostCall({
        url: base,
        token: cred,
        method: 'GET',
        path: '/users/me',
        fetchImpl,
      });
      if (!me.ok || !me.body?.id) {
        log.warn('mention claim reaction skipped', {
          postId: id,
          reason: me.reason || 'users/me failed',
        });
        return { ok: false, skipped: true };
      }
      userId = String(me.body.id);
      userIds?.set(cred, userId);
    }
    const posted = await mattermostCall({
      url: base,
      token: cred,
      method: 'POST',
      path: '/reactions',
      body: { user_id: userId, post_id: id, emoji_name: 'eyes' },
      fetchImpl,
    });
    if (!posted.ok) {
      const quiet = posted.status === 400;
      log[quiet ? 'info' : 'warn']('mention claim reaction not applied', {
        postId: id,
        status: posted.status || null,
        reason: posted.reason || 'reaction failed',
      });
      return { ok: false, status: posted.status || null };
    }
    return { ok: true };
  } catch (err) {
    log.warn('mention claim reaction failed', {
      postId: id,
      error: String(err?.message || err).slice(0, 200),
    });
    return { ok: false };
  }
}

/** True when a mention_queue row represents queued Needs Admin Auto mode work (#2405). */
export function isNeedsAdminAutoRow(row) {
  return Boolean(capsOf(row?.caps)?.needsAdminAuto === true);
}

/** Validated Control API request id attached to a queue row (top-level or inside caps), or null. */
export function rowRequestId(row) {
  if (!row || typeof row !== 'object') return null;
  return normalizeRequestId(row.requestId) || normalizeRequestId(capsOf(row.caps)?.requestId);
}

/** Merge validated requestId into caps, stripping any invalid requestId value (fail closed). */
function capsWithRequestId(input) {
  const base = capsOf(input?.caps);
  const requestId = normalizeRequestId(input?.requestId) || normalizeRequestId(base?.requestId);
  if (!requestId) {
    if (!base || !Object.hasOwn(base, 'requestId')) return base;
    const { requestId: _dropped, ...rest } = base;
    return Object.keys(rest).length ? rest : null;
  }
  return { ...(base || {}), requestId };
}

/** Normalize and sanitize structured caps for storage according to work kind. */
function capsForKind(kind, input) {
  if (kind === 'issue.watch') {
    return sanitizeIssueWatchContext(input?.caps, { requestId: input?.requestId });
  }
  if (kind === 'plan.finished') {
    return sanitizePlanFinishedContext(input?.caps, { runId: input?.runId });
  }
  if (kind === 'turn') {
    const base = capsWithRequestId(input);
    const turnSession = sanitizeTurnSessionContext(base?.turnSession);
    if (!base) return null;
    const { turnSession: _rawSession, ...rest } = base;
    if (turnSession) return { ...rest, turnSession };
    return Object.keys(rest).length ? rest : null;
  }
  return capsWithRequestId(input);
}

/**
 * Work fields on list, wait, and webhook rows. `kind` always.
 * A routine row adds routine, runId, slot and caps (no text).
 * An event row (assistant card wake) adds cardId and reason from caps. rootId and channelName
 * are already on the row. Comment text is not copied here.
 * An issue.watch row adds bounded structured watched-issue metadata (no raw issue/comment text).
 * A plan.finished row adds bounded structured plan/workflow completion metadata (no freeform text).
 * A control-api/requests mention row adds its validated structural requestId.
 */
export function workFields(row) {
  const kind = row.kind || 'mention';
  const requestId = rowRequestId(row);
  if (kind === 'turn') return { kind, turnId: row.id, door: row.door };
  if (kind === 'routine')
    return { kind, routine: row.routine, runId: row.runId, slot: row.slot, caps: row.caps || null };
  if (kind === 'event') return { kind, ...eventFields(row) };
  if (kind === 'issue.watch') {
    const ctx = sanitizeIssueWatchContext(row.caps, { requestId });
    return { kind, ...ctx, caps: ctx };
  }
  if (kind === 'plan.finished') {
    const ctx = sanitizePlanFinishedContext(row.caps, {
      runId: row.runId || row.run_id || null,
    });
    return { kind, ...ctx, caps: ctx };
  }
  return { kind, ...(requestId ? { requestId } : {}) };
}

function publicRow(row) {
  if (!row) return null;
  const created = row.createdAt || row.created_at || null;
  const received = row.receivedAt || row.received_at || null;
  const postId = row.postId || row.post_id;
  const provider = normalizeQueueProvider(row.provider);
  const messageId = row.messageId || row.message_id || (provider === 'mattermost' ? postId : null);
  const kind = row.kind || 'mention';
  const requestId = rowRequestId(row);
  const rawRunId = row.runId || row.run_id || null;
  const caps =
    kind === 'issue.watch'
      ? sanitizeIssueWatchContext(row.caps, { requestId })
      : kind === 'plan.finished'
        ? sanitizePlanFinishedContext(row.caps, { runId: rawRunId })
        : capsOf(row.caps);
  const runId = kind === 'plan.finished' ? caps.runId : rawRunId;
  return {
    id: row.id,
    postId,
    provider,
    tenantId: row.tenantId || row.tenant_id || null,
    rootId: row.rootId || row.root_id,
    channelId: row.channelId || row.channel_id,
    channelName: row.channelName || row.channel_name || '',
    teamId: row.teamId || row.team_id || null,
    conversationId: row.conversationId || row.conversation_id || null,
    messageId: messageId || null,
    replyToId: row.replyToId || row.reply_to_id || null,
    userId: row.userId || row.user_id,
    userName: row.userName || row.user_name,
    author: row.userName || row.user_name,
    ...(kind === 'turn'
      ? {}
      : { text: isTextlessWorkKind(kind) ? '' : (row.text ?? row.body ?? '') }),
    textTruncated: isTextlessWorkKind(kind)
      ? false
      : Boolean(row.textTruncated ?? row.text_truncated),
    createdAt: created instanceof Date ? created.toISOString() : created,
    receivedAt: received instanceof Date ? received.toISOString() : received,
    rule: row.rule,
    mention: row.mention,
    rootResolved: Boolean(row.rootResolved ?? row.root_resolved),
    status: row.status,
    webhookState: row.webhookState || row.webhook_state || 'none',
    mode: row.mode || 'fanout',
    responder: row.responder || null,
    attempts: attemptsOf(row.attempts),
    wakingUntil: iso(row.wakingUntil || row.waking_until),
    replyPostId: row.replyPostId || row.reply_post_id || null,
    escalatedTo: row.escalatedTo || row.escalated_to || null,
    ackedBy: row.ackedBy || row.acked_by || null,
    ackKind: row.ackKind || row.ack_kind || null,
    ackedAt: iso(row.ackedAt || row.acked_at),
    claimedEver: Boolean(row.claimedEver ?? row.claimed_ever ?? hasPriorClaim(row)),
    attemptCount: Number(row.attemptCount ?? row.attempt_count ?? 0) || 0,
    lastClaimOwner: row.lastClaimOwner ?? row.last_claim_owner ?? null,
    lastClaimedAt: iso(row.lastClaimedAt ?? row.last_claimed_at),
    lastFailureReason: row.lastFailureReason ?? row.last_failure_reason ?? null,
    lastFailureCategory: row.lastFailureCategory ?? row.last_failure_category ?? null,
    ...(kind === 'turn' ? { turnId: row.id, door: row.door } : {}),
    ...(requestId ? { requestId } : {}),
    kind,
    routine: row.routine || null,
    runId,
    slot: iso(row.slot),
    caps,
  };
}

/** Routine caps (usd_per_run, usd_per_day, minutes) from a jsonb column or an object; null when absent. */
function capsOf(value) {
  if (!value) return null;
  const parsed =
    typeof value === 'string'
      ? (() => {
          try {
            return JSON.parse(value);
          } catch {
            return null;
          }
        })()
      : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/** Skip old webhook responders that did not opt into turn/issue.watch/plan.finished kinds so the next responder is eligible immediately. */
export function responderRow(rule, row) {
  const kind = row?.kind || 'mention';
  if (!OPT_IN_WEBHOOK_KINDS.has(kind) || !rule?.responders) return row;
  const attempts = { ...row.attempts };
  for (const responder of rule.responders) {
    if (responder.route.type === 'webhook' && !responder.kinds?.includes(kind))
      attempts[responder.name] = 'skipped';
  }
  return { ...row, attempts };
}

function assertTurnId(input) {
  if (input.kind === 'turn' && !/^turn:[a-f0-9]{24}$/.test(input.postId))
    throw new HttpError(400, 'turn postId must be turn: followed by 24 hex characters');
}

export { WORK_KINDS };

/** Claim window for a row: the queue's claim timeout, or a routine's minutes cap plus two, whichever is longer. */
export function claimWindowMs(row, claimTimeoutMs) {
  const minutes = Number(capsOf(row?.caps)?.minutes);
  return Number.isFinite(minutes) && minutes > 0
    ? Math.max(claimTimeoutMs, (minutes + 2) * 60_000)
    : claimTimeoutMs;
}

function attemptsOf(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const TERMINAL_ATTEMPTS = new Set(['expired', 'failed', 'missed', 'skipped']);

/** A stored Mattermost reply id. `pending` is an in-progress lock, not a reply. */
function realReplyId(row) {
  const id = row?.replyPostId || row?.reply_post_id || '';
  return id && id !== 'pending' ? id : '';
}

/**
 * An originless ops-post reservation survives claim loss. Clearing `pending`
 * on release would let a reclaim post a second ops root after Mattermost
 * accepted the first one and saving the id failed. Other event rows keep the
 * previous behavior and drop `pending` when the claim ends.
 */
function keepOpsPostDeliveryReservation(row) {
  if ((row?.kind || '') !== 'event') return false;
  const caps = capsOf(row.caps) || {};
  if (row.rootResolved === true || row.root_resolved === true || caps.origin) return false;
  return OPS_POST_EVENTS.has(caps.event);
}

const OPS_POST_EVENT_SQL = [...OPS_POST_EVENTS].map((event) => `'${event}'`).join(', ');
const KEEP_EVENT_PENDING_SQL = `CASE
                WHEN reply_post_id = 'pending'
                 AND kind = 'event'
                 AND COALESCE(root_resolved, false) = false
                 AND (caps->'origin' IS NULL OR jsonb_typeof(caps->'origin') = 'null')
                 AND caps->>'event' IN (${OPS_POST_EVENT_SQL})
                THEN reply_post_id
                WHEN reply_post_id = 'pending' THEN NULL
                ELSE reply_post_id
              END`;

function attemptTerminal(attempts, responder) {
  if (!responder) return false;
  return TERMINAL_ATTEMPTS.has(attemptsOf(attempts)[responder]);
}

/**
 * Explicit event identity wins, then a claimed card event in its origin thread.
 * For ordinary mentions prefer the exact post, then the held/newest open row,
 * then the last row so a finished thread reports already replied.
 */
function chooseReplyRow(rows, postId, responder, { cardId, eventId } = {}) {
  if (!rows?.length) return null;
  // An explicit event binds retries to that card and origin, including coalesced IDs.
  if (eventId || cardId) {
    const events = rows.filter(
      (row) =>
        row.kind === 'event' &&
        (!cardId || row.caps?.cardId === cardId) &&
        (!eventId || (row.caps?.eventIds || [row.postId]).includes(eventId)),
    );
    return (
      events.find(
        (row) =>
          responder &&
          row.responder === responder &&
          !realReplyId(row) &&
          (row.status === 'acked' || row.status === 'waking'),
      ) ||
      events.at(-1) ||
      null
    );
  }
  // A new claimed card event is independent of an answered mention at the root.
  const heldEvent = rows.find(
    (row) =>
      row.kind === 'event' &&
      responder &&
      row.responder === responder &&
      !realReplyId(row) &&
      (row.status === 'acked' || row.status === 'waking'),
  );
  if (heldEvent) return heldEvent;
  const exact = rows.find((row) => (row.postId || row.post_id) === postId);
  if (exact) return exact;
  const open = rows.filter((row) => !realReplyId(row) && row.status !== 'handled');
  const mine = open.find((row) => responder && row.responder === responder);
  if (mine) return mine;
  if (open.length) return open[open.length - 1];
  return rows[rows.length - 1];
}

function fullRow(row) {
  if (!row) return null;
  return {
    ...publicRow(row),
    envelope: row.envelope ?? null,
    replyBody: row.replyBody ?? row.reply_body ?? null,
    replyState: row.replyState ?? row.reply_state ?? null,
    closedReason: row.closedReason ?? row.closed_reason ?? null,
  };
}

function stripTurnClaimCaps(caps, { stripSession = false } = {}) {
  const current = capsOf(caps);
  if (!current) return null;
  const {
    claimedAt: _c,
    progress: _p,
    progressSeq: _ps,
    lastProgressAt: _lpa,
    progressUpdates: _pu,
    ...rest
  } = current;
  if (stripSession) {
    const { turnSession: _ts, ...withoutSession } = rest;
    return Object.keys(withoutSession).length ? withoutSession : null;
  }
  return Object.keys(rest).length ? rest : null;
}

function stampTurnClaimCaps(row, nowIso) {
  if (row?.kind !== 'turn') return;
  const current = capsOf(row.caps) || {};
  if (!current.claimedAt) row.caps = { ...current, claimedAt: nowIso };
}

function queueAuditTarget(args) {
  const out = {};
  if (!args || typeof args !== 'object') return out;
  for (const key of ['postId', 'id', 'action', 'responder', 'class']) {
    if (typeof args[key] === 'string' && args[key]) out[key] = args[key].slice(0, 80);
  }
  return out;
}

function iso(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function callerMatches(principal, caller) {
  if (caller.kind === 'human') {
    return (
      principal?.kind === 'human' && principal.role === caller.role && principal.binding === 'hub'
    );
  }
  if (caller.kind === 'hub-agent') {
    return principal?.kind === 'hub-agent' && principal.persona === caller.persona;
  }
  if (caller.kind === 'service-account' || caller.kind === 'assistant') {
    return (
      (principal?.kind === 'service-account' || principal?.kind === 'assistant') &&
      principal.client === caller.clientId
    );
  }
  return false;
}

/**
 * Server-side allow decision. The hub token passes. A human must match a chart
 * caller and carry the scope on the token. A hub-agent or a responder service
 * account must match a chart caller whose scopes include the tool; the chart
 * is the grant, because neither token is minted with mentions:read,
 * mentions:ack, or mentions:wait.
 */
export function mentionQueueDecision(principal, callers, scope) {
  if (principal?.kind === 'hub') return { ok: true };
  const matched = (callers || []).find((caller) => callerMatches(principal, caller));
  if (!matched) return { ok: false, reason: 'mention queue caller is not allowed' };
  if (!matched.scopes?.includes(scope)) return { ok: false, reason: `scope ${scope} required` };
  if (
    principal.kind === 'human' &&
    (!Array.isArray(principal.scopes) || !principal.scopes.includes(scope))
  ) {
    return { ok: false, reason: `scope ${scope} required` };
  }
  return { ok: true };
}

/** Chart caller binding for this principal, if the entry names a responder. */
export function boundResponder(principal, callers) {
  const matched = (callers || []).find((caller) => callerMatches(principal, caller));
  return matched?.responder || '';
}

function asTime(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Ensure synthetic event rows satisfy mention_queue NOT NULL user_id/user_name columns. */
function normalizeEventInput(input) {
  const userId = input.userId ?? (input.channelId || 'control-api');
  const userName = input.userName ?? (input.channelName || 'control-api');
  return userId === input.userId && userName === input.userName
    ? input
    : { ...input, userId, userName };
}

/** In-memory queue for tests. Same methods as {@link MentionQueue}. */
export class MemoryMentionQueue {
  constructor({ maxPending = 500, retentionHours = 168, now = Date.now } = {}) {
    this.maxPending = maxPending;
    this.retentionHours = retentionHours;
    this.now = now;
    this.rows = new Map();
    this.health = new Map();
  }

  pendingCount() {
    let n = 0;
    for (const row of this.rows.values()) if (row.status === 'pending') n += 1;
    return n;
  }

  async activeRoutine(name) {
    return (
      [...this.rows.values()].find(
        (r) => r.kind === 'routine' && r.routine === name && r.status !== 'handled',
      ) || null
    );
  }

  async retain(hours = this.retentionHours) {
    const cutoff = this.now() - hours * 3_600_000;
    let deleted = 0;
    for (const [postId, row] of this.rows) {
      const at = Date.parse(row.receivedAt);
      if (Number.isFinite(at) && at < cutoff) {
        this.rows.delete(postId);
        deleted += 1;
      }
    }
    return deleted;
  }

  async countRoutineWakes(routine, sinceIso, untilIso) {
    const since = Date.parse(sinceIso);
    const until = Date.parse(untilIso);
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.kind !== 'routine' || row.routine !== routine) continue;
      const slot = Date.parse(row.slot || '');
      if (!Number.isFinite(slot) || slot < since || slot >= until) continue;
      if (
        row.ackKind === 'skipped_unchanged' ||
        row.ackKind === 'skipped_cap' ||
        row.ackKind === 'missed'
      )
        continue;
      n += 1;
    }
    return n;
  }

  /** A scheduled slot the server finished without waking the assistant. Never pending, so nothing delivers it. */
  async recordServerHandled(input) {
    const existing = this.rows.get(input.postId);
    if (existing)
      return { inserted: false, status: existing.status, id: existing.id, postId: existing.postId };
    const ackKind = input.ackKind === 'skipped_cap' ? 'skipped_cap' : 'skipped_unchanged';
    const provider = normalizeQueueProvider(input.provider);
    const kind = normalizedWorkKind(input.kind);
    const caps = capsForKind(kind, input);
    const runId = kind === 'plan.finished' ? caps?.runId || null : input.runId || null;
    const row = {
      id: input.id,
      postId: input.postId,
      provider,
      tenantId: input.tenantId || null,
      rule: input.rule,
      mention: input.mention,
      rootId: input.rootId,
      channelId: input.channelId,
      channelName: input.channelName || '',
      teamId: input.teamId || null,
      conversationId: input.conversationId || null,
      messageId: input.messageId || (provider === 'mattermost' ? input.postId : null),
      replyToId: input.replyToId || null,
      userId: input.userId,
      userName: input.userName,
      text: isTextlessWorkKind(kind) ? '' : (input.text ?? ''),
      textTruncated: isTextlessWorkKind(kind) ? false : Boolean(input.textTruncated),
      createdAt: asTime(input.createdAt),
      receivedAt: new Date(this.now()).toISOString(),
      rootResolved: Boolean(input.rootResolved),
      status: 'handled',
      webhookState: 'none',
      ackedAt: new Date(this.now()).toISOString(),
      ackedBy: 'project-driver-slot',
      ackKind,
      claimedEver: false,
      attemptCount: 0,
      lastClaimOwner: null,
      lastClaimedAt: null,
      lastFailureReason: null,
      lastFailureCategory: null,
      mode: input.mode === 'responders' ? 'responders' : 'fanout',
      responder: null,
      attempts: {},
      wakingUntil: null,
      replyPostId: null,
      escalatedTo: null,
      kind,
      routine: input.routine || null,
      runId,
      slot: asTime(input.slot),
      caps,
    };
    this.rows.set(row.postId, row);
    return { inserted: true, status: 'handled', id: row.id, postId: row.postId };
  }

  async enqueue(input) {
    assertTurnId(input);
    await this.retain();
    const existing = this.rows.get(input.postId);
    if (existing)
      return { inserted: false, status: existing.status, id: existing.id, postId: existing.postId };
    if (this.pendingCount() >= this.maxPending) return { inserted: false, status: 'full' };
    const provider = normalizeQueueProvider(input.provider);
    const kind = normalizedWorkKind(input.kind);
    const caps = capsForKind(kind, input);
    const runId = kind === 'plan.finished' ? caps?.runId || null : input.runId || null;
    const row = {
      id: input.id,
      postId: input.postId,
      provider,
      tenantId: input.tenantId || null,
      rule: input.rule,
      mention: input.mention,
      rootId: input.rootId,
      channelId: input.channelId,
      channelName: input.channelName || '',
      teamId: input.teamId || null,
      conversationId: input.conversationId || null,
      messageId: input.messageId || (provider === 'mattermost' ? input.postId : null),
      replyToId: input.replyToId || null,
      userId: input.userId,
      userName: input.userName,
      text: isTextlessWorkKind(kind) ? '' : (input.text ?? ''),
      textTruncated: isTextlessWorkKind(kind) ? false : Boolean(input.textTruncated),
      createdAt: asTime(input.createdAt),
      receivedAt: new Date(this.now()).toISOString(),
      rootResolved: Boolean(input.rootResolved),
      status: 'pending',
      webhookState: 'none',
      ackedAt: null,
      ackedBy: null,
      ackKind: null,
      claimedEver: false,
      attemptCount: 0,
      lastClaimOwner: null,
      lastClaimedAt: null,
      lastFailureReason: null,
      lastFailureCategory: null,
      mode: input.mode === 'responders' ? 'responders' : 'fanout',
      responder: null,
      attempts: {},
      wakingUntil: null,
      replyPostId: null,
      escalatedTo: null,
      kind,
      routine: input.routine || null,
      runId,
      slot: asTime(input.slot),
      caps,
      ...(kind === 'turn'
        ? {
            door: input.door || null,
            envelope: input.envelope || null,
            replyBody: input.replyBody || null,
            replyState: input.replyState || null,
            closedReason: input.closedReason || null,
          }
        : {}),
    };
    this.rows.set(row.postId, row);
    return { inserted: true, status: 'pending', id: row.id, postId: row.postId };
  }

  async enqueueEvent(input) {
    const normalized = normalizeEventInput(input);
    const kind = normalizedWorkKind(normalized.kind);
    const cardId =
      typeof normalized.caps?.cardId === 'string' && normalized.caps.cardId.trim()
        ? normalized.caps.cardId.trim()
        : '';
    if (kind === 'event' && cardId) {
      const prior = [...this.rows.values()].find(
        (r) => r.kind === 'event' && (r.caps?.eventIds || [r.postId]).includes(normalized.postId),
      );
      if (prior)
        return {
          inserted: false,
          status: prior.status,
          postId: prior.postId,
          merged: prior.caps.merged || 1,
        };
      const open = [...this.rows.values()].find(
        (r) =>
          r.kind === 'event' &&
          r.status !== 'handled' &&
          r.caps?.cardId === cardId &&
          r.rootId === normalized.rootId,
      );
      if (open) {
        open.caps = {
          ...open.caps,
          ...normalized.caps,
          merged: (open.caps.merged || 1) + (normalized.caps.merged || 1),
          eventIds: [...(open.caps.eventIds || [open.postId]), normalized.postId],
        };
        return {
          inserted: false,
          status: open.status,
          postId: open.postId,
          merged: open.caps.merged,
        };
      }
    }
    return this.enqueue(normalized);
  }

  async markWebhook(postId, state) {
    const row = this.rows.get(postId);
    if (!row) return { updated: false, status: null };
    if (state === 'delivered') {
      if (row.status !== 'pending') return { updated: false, status: row.status };
      row.status = 'handled';
      row.ackKind = 'webhook';
      row.ackedBy = 'webhook';
      row.ackedAt = new Date(this.now()).toISOString();
      row.webhookState = 'delivered';
      return { updated: true, status: 'handled' };
    }
    if (row.status === 'pending') {
      row.webhookState = 'missed';
      return { updated: true, status: 'pending' };
    }
    return { updated: false, status: row.status };
  }

  async listPending({ limit = 10, rule = '' } = {}) {
    return this.listForSweep({ limit, rule }).then((rows) =>
      rows.filter((row) => row.status === 'pending').slice(0, limit),
    );
  }

  async listForSweep({ limit = 100, rule = '', since = null, kinds = null } = {}) {
    const rows = orderWebhookDeliveries(
      [...this.rows.values()].filter(
        (row) =>
          row.status !== 'handled' &&
          (!kinds || kinds.includes(row.kind || 'mention')) &&
          (!rule || row.rule === rule) &&
          (since == null || Date.parse(row.createdAt || row.receivedAt) >= since),
      ),
    );
    return rows.slice(0, limit).map((row) => publicRow(row));
  }

  async listPage({ after = null, limit = 100, rule = '', kinds = null } = {}) {
    const ordered = orderWebhookDeliveries(
      [...this.rows.values()].filter(
        (row) =>
          row.status !== 'handled' &&
          (!kinds || kinds.includes(row.kind || 'mention')) &&
          (!rule || row.rule === rule),
      ),
    );
    const filtered = after ? ordered.filter((row) => compareQueueKey(row, after) > 0) : ordered;
    return filtered.slice(0, limit).map((row) => publicRow(row));
  }

  async get(postId) {
    const row = this.rows.get(postId);
    return row ? publicRow(row) : null;
  }

  async markAttempt(postId, responder, state) {
    const row = this.rows.get(postId);
    if (!row) return { updated: false };
    row.attempts = { ...row.attempts, [responder]: state };
    return { updated: true };
  }

  /** A routine run nobody took: pending -> handled with ack_kind missed. Returns { changed }. */
  async markMissed(postId) {
    const row = this.rows.get(postId);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!row || row.status !== 'pending') return { changed: false };
    row.status = 'handled';
    row.ackKind = 'missed';
    row.ackedAt = new Date(this.now()).toISOString();
    return { changed: true };
  }

  /**
   * Hold a queued Needs Admin Auto mode row when Auto mode was turned OFF before execution (#2405).
   * Prevents any responder from claiming or executing it while leaving the decision pending with the admin.
   */
  async holdAutoOff(postId, { actor = 'control-api', reason = 'needs_admin_auto_mode_off' } = {}) {
    const row = this.rows.get(postId);
    if (!row || row.status === 'handled') {
      return {
        changed: false,
        id: row?.id || null,
        postId: row?.postId || postId,
        status: row?.status || 'missing',
        previousStatus: row?.status || null,
      };
    }
    const previousStatus = row.status;
    row.status = 'handled';
    row.ackKind = 'held_auto_off';
    row.ackedBy = String(actor || 'control-api');
    row.ackedAt = new Date(this.now()).toISOString();
    row.responder = null;
    row.wakingUntil = null;
    row.lastFailureReason = String(reason || 'needs_admin_auto_mode_off').slice(0, 120);
    return {
      changed: true,
      id: row.id,
      postId: row.postId,
      status: 'handled',
      previousStatus,
    };
  }

  /** Release only a failed event notice; routine misses and replies stay terminal. */
  async retryEventMissed(postId) {
    const row = this.rows.get(postId);
    if (
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      !row ||
      row.kind !== 'event' ||
      row.status !== 'handled' ||
      row.ackKind !== 'missed' ||
      row.replyPostId != null
    )
      return { changed: false };
    row.status = 'pending';
    row.ackKind = null;
    row.ackedAt = null;
    return { changed: true };
  }

  async noteEscalation(postId, responder) {
    const row = this.rows.get(postId);
    if (!row || !responder) return { changed: false };
    if (row.escalatedTo === responder) return { changed: false };
    row.escalatedTo = responder;
    return { changed: true };
  }

  async setHealth(name, status, reportedAt, until) {
    this.health.set(name, { status, reportedAt, until: until || null });
  }

  async healthMap() {
    return Object.fromEntries(this.health);
  }

  rowsForAnchor(postId) {
    return [...this.rows.values()]
      .filter((row) => row.postId === postId || row.rootId === postId)
      .sort(
        (a, b) =>
          String(a.receivedAt).localeCompare(String(b.receivedAt)) ||
          String(a.id).localeCompare(String(b.id)),
      );
  }

  async reserve(postId, responder, actor, untilIso) {
    const row = this.rows.get(postId);
    if (!row) return { ok: false, status: 'missing' };
    if (attemptTerminal(row.attempts, responder)) return { ok: false, status: 'skipped' };
    if (
      (row.status === 'waking' || row.status === 'acked') &&
      row.responder === responder &&
      !realReplyId(row)
    ) {
      return { ok: true, reused: true, id: row.id, postId: row.postId };
    }
    if (row.status !== 'pending') return { ok: false, status: row.status };
    const nowIso = new Date(this.now()).toISOString();
    row.status = 'waking';
    row.responder = responder;
    row.ackedBy = actor;
    row.ackKind = 'waking';
    row.ackedAt = nowIso;
    row.wakingUntil = untilIso;
    row.claimedEver = true;
    row.attemptCount = (Number(row.attemptCount) || 0) + 1;
    row.lastClaimOwner = responder || actor || row.lastClaimOwner || null;
    row.lastClaimedAt = nowIso;
    stampTurnClaimCaps(row, nowIso);
    return { ok: true, reused: false, id: row.id, postId: row.postId };
  }

  clearHold(row, attempt, { reason = null, category = null } = {}) {
    if (row.responder && attempt) row.attempts = { ...row.attempts, [row.responder]: attempt };
    if (row.responder || row.ackedBy) {
      row.claimedEver = true;
      row.attemptCount = Math.max(Number(row.attemptCount) || 0, 1);
      row.lastClaimOwner = row.responder || row.lastClaimOwner || row.ackedBy || null;
      row.lastClaimedAt = row.lastClaimedAt || row.ackedAt || null;
    }
    if (reason) row.lastFailureReason = reason;
    if (category) row.lastFailureCategory = category;
    if (row.replyPostId === 'pending' && !keepOpsPostDeliveryReservation(row))
      row.replyPostId = null;
    if (row.kind === 'turn') row.caps = stripTurnClaimCaps(row.caps);
    row.status = 'pending';
    row.responder = null;
    row.wakingUntil = null;
    row.ackKind = null;
    row.ackedBy = null;
    row.ackedAt = null;
  }

  async releaseExpired({ now, claimTimeoutMs }) {
    if (!Number.isFinite(now)) return 0;
    let released = 0;
    for (const row of this.rows.values()) {
      if (row.mode !== 'responders') continue;
      if (row.status !== 'waking' && row.status !== 'acked') continue;
      if (realReplyId(row)) continue;
      const at = Date.parse(row.ackedAt || '');
      if (!Number.isFinite(at) || now - at < claimWindowMs(row, claimTimeoutMs)) continue;
      this.clearHold(row, 'expired', { reason: 'claim_timeout', category: 'claim_timeout' });
      released += 1;
    }
    return released;
  }

  /** A hold whose responder is no longer on that rule returns to pending. */
  async releaseUnknownResponders(rules) {
    const byRule = new Map();
    for (const rule of rules || []) {
      if (!Array.isArray(rule?.responders)) continue;
      byRule.set(rule.name, new Set(rule.responders.map((responder) => responder.name)));
    }
    let released = 0;
    for (const row of this.rows.values()) {
      if (row.mode !== 'responders') continue;
      if (row.status !== 'waking' && row.status !== 'acked') continue;
      if (realReplyId(row) || !row.responder) continue;
      const names = byRule.get(row.rule);
      if (!names || names.has(row.responder)) continue;
      this.clearHold(row, null, { reason: 'responder_removed', category: 'responder_removed' });
      released += 1;
    }
    return released;
  }

  async renew({
    id,
    postId,
    responder = '',
    now = this.now(),
    maxTurnMs = null,
    wakeSeconds = DEFAULT_WAKE_SECONDS,
  }) {
    const row = this.find(id, postId);
    if (!row) return { ok: false, status: 'missing' };
    if (realReplyId(row) || row.status === 'handled') return { ok: false, status: 'replied' };
    if (row.status !== 'acked' && row.status !== 'waking') return { ok: false, status: row.status };
    if (!responder || row.responder !== responder)
      return { ok: false, status: 'claimed', responder: row.responder };
    if (row.kind === 'turn' && Number.isFinite(maxTurnMs) && maxTurnMs > 0) {
      const claimedAt = Date.parse(capsOf(row.caps)?.claimedAt || row.ackedAt || '');
      if (Number.isFinite(claimedAt) && now - claimedAt >= maxTurnMs) {
        return { ok: false, status: 'expired_turn', responder: row.responder };
      }
    }
    if (row.status === 'waking' && row.wakingUntil) {
      const until = Date.parse(row.wakingUntil);
      if (Number.isFinite(until) && until <= now) {
        return { ok: false, status: 'wake_expired', responder: row.responder };
      }
    }
    row.ackedAt = new Date(now).toISOString();
    if (
      row.status === 'waking' &&
      row.wakingUntil &&
      Number.isFinite(wakeSeconds) &&
      wakeSeconds > 0
    ) {
      const nextUntil = now + wakeSeconds * 1000;
      const curUntil = Date.parse(row.wakingUntil);
      if (Number.isFinite(curUntil) && nextUntil > curUntil) {
        row.wakingUntil = new Date(nextUntil).toISOString();
      }
    }
    const requestId = rowRequestId(row);
    return {
      ok: true,
      id: row.id,
      postId: row.postId,
      status: row.status,
      action: 'renew',
      responder: row.responder,
      ...(requestId ? { requestId } : {}),
    };
  }

  async adminRelease({ id, postId }) {
    const row = this.find(id, postId);
    if (!row) return { ok: false, status: 'missing' };
    if (realReplyId(row) || row.status === 'handled') return { ok: false, status: 'replied' };
    if (row.status === 'pending' && !row.responder) {
      return { ok: true, released: false, id: row.id, postId: row.postId, status: 'pending' };
    }
    const from = row.responder || null;
    this.clearHold(row, null, { reason: 'admin_released', category: 'admin_released' });
    return { ok: true, released: true, id: row.id, postId: row.postId, status: 'pending', from };
  }

  async adminReassign({ id, postId, responder, actor }) {
    const row = this.find(id, postId);
    if (!row) return { ok: false, status: 'missing' };
    if (realReplyId(row) || row.status === 'handled') return { ok: false, status: 'replied' };
    const from = row.responder || null;
    const nowIso = new Date(this.now()).toISOString();
    row.status = 'waking';
    row.responder = responder;
    row.ackedBy = actor;
    row.ackKind = 'reassign';
    row.ackedAt = nowIso;
    row.wakingUntil = null;
    row.claimedEver = true;
    row.attemptCount = (Number(row.attemptCount) || 0) + 1;
    row.lastClaimOwner = responder;
    row.lastClaimedAt = nowIso;
    if (row.kind === 'turn') row.caps = { ...(capsOf(row.caps) || {}), claimedAt: nowIso };
    if (row.replyPostId === 'pending' && !keepOpsPostDeliveryReservation(row))
      row.replyPostId = null;
    return { ok: true, id: row.id, postId: row.postId, status: row.status, responder, from };
  }

  async failHold(postId, responder, { reason = null, category = null } = {}) {
    const row = this.rows.get(postId);
    if (!row) return { ok: false, status: 'missing' };
    if (realReplyId(row) || row.status === 'handled') return { ok: false, status: 'replied' };
    if (
      row.responder &&
      row.responder !== responder &&
      (row.status === 'waking' || row.status === 'acked')
    ) {
      return { ok: false, status: 'claimed' };
    }
    if (row.status === 'pending') return { ok: true, reused: true, postId: row.postId, id: row.id };
    if ((row.status === 'waking' || row.status === 'acked') && row.responder === responder) {
      const failureReason = reason || category || 'responder_failed';
      this.clearHold(row, 'failed', { reason: failureReason, category: category || null });
      return { ok: true, postId: row.postId, id: row.id };
    }
    return { ok: false, status: row.status };
  }

  async deferHold(postId, responder) {
    const row = this.rows.get(postId);
    if (!row) return { ok: false, status: 'missing' };
    if (realReplyId(row) || row.status === 'handled') return { ok: false, status: 'replied' };
    if (
      row.responder &&
      row.responder !== responder &&
      (row.status === 'waking' || row.status === 'acked')
    ) {
      return { ok: false, status: 'claimed' };
    }
    if (row.status === 'pending') return { ok: true, reused: true, postId: row.postId, id: row.id };
    if (row.status === 'waking' && row.responder === responder) {
      this.clearHold(row, null, {});
      return { ok: true, postId: row.postId, id: row.id };
    }
    return { ok: false, status: row.status };
  }

  async beginReply(postId, responder, event = {}) {
    const row = chooseReplyRow(this.rowsForAnchor(postId), postId, responder, event);
    if (!row && (event.strict || event.eventId || event.cardId))
      return { ok: false, status: 'missing' };
    if (!row) return { ok: true, skipped: true };
    if (realReplyId(row)) return { ok: false, status: 'replied' };
    if (row.mode !== 'responders' && row.kind !== 'turn' && !event.strict)
      return { ok: true, skipped: true };
    if (
      (row.kind === 'event' || row.kind === 'turn' || event.strict) &&
      row.replyPostId === 'pending'
    )
      return { ok: false, status: 'replied' };
    if (!responder && (row.mode === 'responders' || row.responder))
      return { ok: false, status: 'responder' };
    if (row.status !== 'acked' && row.status !== 'waking' && row.status !== 'handled')
      return { ok: false, status: row.status };
    if (row.responder && responder !== row.responder)
      return { ok: false, status: 'claimed', responder: row.responder };
    if (!row.responder && event.strict && event.actor && row.ackedBy !== event.actor)
      return { ok: false, status: 'claimed', responder: null };
    row.replyPostId = 'pending';
    return { ok: true, postId: row.postId };
  }

  async finishReply(postId, replyPostId) {
    const row = this.rows.get(postId);
    if (!row) return { ok: false };
    row.replyPostId = replyPostId;
    row.status = 'handled';
    row.ackKind = 'handled';
    return { ok: true, responder: row.responder };
  }

  async finishAssistantReply(
    postId,
    { replyPostId, replyBody = null, replyState = 'delivered', closedReason = 'replied' },
  ) {
    const row = this.rows.get(postId);
    if (!row) return { ok: false };
    row.replyPostId = replyPostId;
    row.status = 'handled';
    row.ackKind = 'handled';
    row.wakingUntil = null;
    row.replyBody = replyBody;
    row.replyState = replyState;
    row.closedReason = closedReason;
    if (row.kind === 'turn') {
      row.envelope = dropConversation(row.envelope);
      row.caps = stripTurnClaimCaps(row.caps, { stripSession: true });
    }
    return { ok: true, responder: row.responder || null };
  }

  async recordProgress(
    postId,
    text,
    {
      responder = '',
      actor = '',
      now = this.now(),
      maxTurnMs = null,
      minIntervalMs = ASSISTANT_PROGRESS_MIN_INTERVAL_MS,
      maxUpdates = ASSISTANT_PROGRESS_MAX_UPDATES,
      ringSize = ASSISTANT_PROGRESS_RING_SIZE,
      isSessionNotice = false,
    } = {},
  ) {
    const row = this.rows.get(postId);
    if (!row) return { ok: false, status: 'missing' };
    if (row.status === 'handled' || realReplyId(row)) return { ok: false, status: 'replied' };
    if (row.status !== 'acked' && row.status !== 'waking') return { ok: false, status: row.status };
    if (row.responder) {
      if (!responder || row.responder !== responder)
        return { ok: false, status: 'claimed', responder: row.responder };
    } else if (actor && row.ackedBy !== actor) {
      return { ok: false, status: 'claimed', responder: null };
    }
    const caps = capsOf(row.caps) || {};
    if (row.kind === 'turn' && Number.isFinite(maxTurnMs) && maxTurnMs > 0) {
      const claimedAt = Date.parse(caps.claimedAt || row.ackedAt || '');
      if (Number.isFinite(claimedAt) && now - claimedAt >= maxTurnMs) {
        return { ok: false, status: 'expired_turn', responder: row.responder };
      }
    }
    const nowIso = new Date(now).toISOString();
    if (isSessionNotice) {
      const prevNotices = sanitizeSessionNotices(caps.sessionNotices);
      if (!prevNotices.includes(text) && prevNotices.length >= MAX_SESSION_NOTICES) {
        return {
          ok: false,
          status: 'rate_limited',
          reason: 'max_session_notices',
          limit: MAX_SESSION_NOTICES,
        };
      }
      const sessionNotices = sanitizeSessionNotices([...prevNotices, text]);
      row.caps = {
        ...caps,
        sessionNotices,
      };
      row.ackedAt = nowIso;
      return {
        ok: true,
        seq: sessionNotices.length,
        at: nowIso,
        count: sessionNotices.length,
        status: row.status,
        responder: row.responder || responder || null,
        sessionNotice: true,
      };
    }
    const prevSeq =
      Number.isInteger(caps.progressSeq) && caps.progressSeq > 0 ? caps.progressSeq : 0;
    if (Number.isFinite(maxUpdates) && maxUpdates > 0 && prevSeq >= maxUpdates) {
      return { ok: false, status: 'rate_limited', reason: 'max_updates', limit: maxUpdates };
    }
    const lastAtMs = Date.parse(caps.lastProgressAt || '');
    if (
      Number.isFinite(minIntervalMs) &&
      minIntervalMs > 0 &&
      Number.isFinite(lastAtMs) &&
      now - lastAtMs < minIntervalMs
    ) {
      return {
        ok: false,
        status: 'rate_limited',
        reason: 'min_interval',
        retryAfterMs: Math.max(0, minIntervalMs - (now - lastAtMs)),
      };
    }
    const seq = prevSeq + 1;
    const prevUpdates = Array.isArray(caps.progressUpdates) ? caps.progressUpdates : [];
    const capSize =
      Number.isFinite(ringSize) && ringSize > 0 ? ringSize : ASSISTANT_PROGRESS_RING_SIZE;
    const progressUpdates = [...prevUpdates, { seq, text, at: nowIso }].slice(-capSize);
    row.caps = {
      ...caps,
      progress: text,
      progressSeq: seq,
      lastProgressAt: nowIso,
      progressUpdates,
    };
    row.ackedAt = nowIso;
    return {
      ok: true,
      seq,
      at: nowIso,
      count: seq,
      status: row.status,
      responder: row.responder || responder || null,
    };
  }

  async closeUnanswered(postId, { notice, delivery = 'pull', replyPostId, reason = null }) {
    const row = this.rows.get(postId);
    if (row?.kind !== 'turn' || row.status === 'handled' || realReplyId(row))
      return { changed: false };
    if (row.status === 'acked' || row.status === 'waking') {
      row.claimedEver = true;
      row.attemptCount = Math.max(Number(row.attemptCount) || 0, 1);
      row.lastClaimOwner = row.lastClaimOwner || row.responder || row.ackedBy || null;
      row.lastClaimedAt = row.lastClaimedAt || row.ackedAt || null;
      if (reason === 'max_turn_timeout') {
        row.lastFailureReason = row.lastFailureReason || 'max_turn_timeout';
        row.lastFailureCategory = row.lastFailureCategory || 'max_turn_timeout';
      }
    }
    row.status = 'handled';
    row.ackKind = 'unanswered';
    row.closedReason = 'unanswered';
    row.replyPostId = replyPostId || `unanswered:${row.id}`;
    row.wakingUntil = null;
    row.replyBody = delivery === 'pull' ? notice : null;
    row.replyState = delivery === 'pull' ? 'stored' : 'delivered';
    row.envelope = dropConversation(row.envelope);
    row.caps = stripTurnClaimCaps(row.caps, { stripSession: true });
    return {
      changed: true,
      id: row.id,
      postId: row.postId,
      door: row.door || null,
      responder: row.responder || null,
      claimedEver: Boolean(row.claimedEver),
      attemptCount: Number(row.attemptCount) || 0,
      lastClaimOwner: row.lastClaimOwner || row.responder || null,
      lastClaimedAt: row.lastClaimedAt || null,
      lastFailureReason: row.lastFailureReason || null,
      lastFailureCategory: row.lastFailureCategory || null,
    };
  }

  async cancelReply(postId) {
    const row = this.rows.get(postId);
    if (row && row.replyPostId === 'pending') row.replyPostId = null;
  }

  find(id, postId) {
    if (id) {
      for (const row of this.rows.values()) if (row.id === id) return row;
    }
    if (postId && this.rows.has(postId)) return this.rows.get(postId);
    return null;
  }

  async locate({ id, postId }) {
    const row = this.find(id, postId);
    return row ? publicRow(row) : null;
  }

  async locateFull({ id, postId }) {
    const row = this.find(id, postId);
    return row ? fullRow(row) : null;
  }

  async ack({ id, postId, action, actor, responder = '' }) {
    const row = this.find(id, postId);
    if (!row) return { ok: false, status: 'missing' };
    const requestId = rowRequestId(row);
    if (
      action === 'ack' &&
      responder &&
      row.status === 'acked' &&
      row.responder === responder &&
      (!actor || row.ackedBy === actor)
    ) {
      return {
        ok: true,
        reused: true,
        id: row.id,
        postId: row.postId,
        status: row.status,
        action,
        responder: row.responder,
        ...(requestId ? { requestId } : {}),
      };
    }
    const status = action === 'ack' ? 'acked' : 'handled';
    const wakingMine = row.status === 'waking' && (!responder || row.responder === responder);
    if (row.status === 'pending' || (action === 'ack' && wakingMine)) {
      const wasPending = row.status === 'pending';
      const nowIso = new Date(this.now()).toISOString();
      row.status = status;
      row.ackKind = action;
      row.ackedBy = actor;
      row.ackedAt = nowIso;
      if (responder) row.responder = responder;
      if (row.status !== 'waking') row.wakingUntil = null;
      if (status === 'acked') {
        row.claimedEver = true;
        row.attemptCount = wasPending
          ? (Number(row.attemptCount) || 0) + 1
          : Math.max(Number(row.attemptCount) || 0, 1);
        row.lastClaimOwner = responder || row.responder || actor || row.lastClaimOwner || null;
        row.lastClaimedAt = nowIso;
        stampTurnClaimCaps(row, nowIso);
      }
      return {
        ok: true,
        id: row.id,
        postId: row.postId,
        status: row.status,
        action,
        responder: row.responder,
        ...(requestId ? { requestId } : {}),
      };
    }
    if (
      (row.status === 'acked' || row.status === 'waking') &&
      action === 'handled' &&
      row.ackedBy === actor
    ) {
      row.status = 'handled';
      row.ackKind = 'handled';
      return {
        ok: true,
        id: row.id,
        postId: row.postId,
        status: row.status,
        action,
        responder: row.responder,
        ...(requestId ? { requestId } : {}),
      };
    }
    return {
      ok: false,
      status: row.status,
      id: row.id,
      postId: row.postId,
      conflict: true,
      responder: row.responder,
    };
  }
}

const QUEUE_COLUMNS = `id, post_id, provider, tenant_id, rule, mention, root_id, channel_id, channel_name, team_id,
  conversation_id, message_id, reply_to_id,
  user_id, user_name, body, text_truncated, created_at, received_at, root_resolved, status, webhook_state,
  acked_at, acked_by, ack_kind, mode, responder, attempts, waking_until, reply_post_id, escalated_to,
  kind, routine, run_id, slot, caps, door,
  claimed_ever, attempt_count, last_claim_owner, last_claimed_at, last_failure_reason, last_failure_category`;

function mapPg(row) {
  if (!row) return null;
  const mapped = publicRow(row);
  if (typeof row.received_at_key === 'string' && row.received_at_key) {
    Object.defineProperty(mapped, CURSOR_TIME, {
      value: row.received_at_key,
      enumerable: false,
    });
  }
  return mapped;
}

/** Postgres mention_queue. */
export class MentionQueue {
  constructor({ pool, maxPending = 500, retentionHours = 168 }) {
    this.pool = pool;
    this.maxPending = maxPending;
    this.retentionHours = retentionHours;
  }

  async activeRoutine(name) {
    const { rows } = await this.pool.query(
      `SELECT post_id AS "postId", status FROM mention_queue
      WHERE kind = 'routine' AND routine = $1 AND status <> 'handled' ORDER BY received_at LIMIT 1`,
      [name],
    );
    return rows[0] || null;
  }

  async retain(hours = this.retentionHours) {
    const res = await this.pool.query(
      `DELETE FROM mention_queue WHERE received_at < now() - make_interval(hours => $1::int)`,
      [hours],
    );
    return res.rowCount || 0;
  }

  async countRoutineWakes(routine, sinceIso, untilIso) {
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS n FROM mention_queue
        WHERE kind = 'routine' AND routine = $1
          AND slot >= $2::timestamptz AND slot < $3::timestamptz
          AND COALESCE(ack_kind, '') NOT IN ('skipped_unchanged', 'skipped_cap', 'missed')`,
      [routine, sinceIso, untilIso],
    );
    return rows[0]?.n || 0;
  }

  /** Insert a scheduled slot already handled. A conflict leaves the existing row. */
  async recordServerHandled(input) {
    await this.retain();
    const ackKind = input.ackKind === 'skipped_cap' ? 'skipped_cap' : 'skipped_unchanged';
    const provider = normalizeQueueProvider(input.provider);
    const kind = normalizedWorkKind(input.kind);
    const caps = capsForKind(kind, input);
    const runId = kind === 'plan.finished' ? caps?.runId || null : input.runId || null;
    const inserted = await this.pool.query(
      `INSERT INTO mention_queue (
         id, post_id, provider, tenant_id, rule, mention, root_id, channel_id, channel_name, team_id,
         conversation_id, message_id, reply_to_id,
         user_id, user_name, body, text_truncated, created_at, root_resolved,
         status, webhook_state, mode, kind, routine, run_id, slot, caps,
         ack_kind, acked_by, acked_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
         'handled','none',$20,$21,$22,$23,$24,$25,$26,'project-driver-slot', now())
       ON CONFLICT (post_id) DO NOTHING
       RETURNING id`,
      [
        input.id,
        input.postId,
        provider,
        input.tenantId || null,
        input.rule,
        input.mention,
        input.rootId,
        input.channelId,
        input.channelName || '',
        input.teamId || null,
        input.conversationId || null,
        input.messageId || (provider === 'mattermost' ? input.postId : null),
        input.replyToId || null,
        input.userId,
        input.userName,
        isTextlessWorkKind(kind) ? '' : (input.text ?? ''),
        isTextlessWorkKind(kind) ? false : Boolean(input.textTruncated),
        asTime(input.createdAt),
        Boolean(input.rootResolved),
        input.mode === 'responders' ? 'responders' : 'fanout',
        kind,
        input.routine || null,
        runId,
        asTime(input.slot),
        caps ? JSON.stringify(caps) : null,
        ackKind,
      ],
    );
    if (inserted.rows[0])
      return { inserted: true, status: 'handled', id: inserted.rows[0].id, postId: input.postId };
    const existing = await this.pool.query(
      `SELECT id, status FROM mention_queue WHERE post_id = $1`,
      [input.postId],
    );
    return {
      inserted: false,
      status: existing.rows[0]?.status || 'handled',
      id: existing.rows[0]?.id || null,
      postId: input.postId,
    };
  }

  async enqueue(input) {
    assertTurnId(input);
    await this.retain();
    const pending = await this.pool.query(
      `SELECT count(*)::int AS n FROM mention_queue WHERE status = 'pending'`,
    );
    if ((pending.rows[0]?.n || 0) >= this.maxPending) {
      const existing = await this.pool.query(
        `SELECT id, status FROM mention_queue WHERE post_id = $1`,
        [input.postId],
      );
      if (existing.rows[0])
        return {
          inserted: false,
          status: existing.rows[0].status,
          id: existing.rows[0].id,
          postId: input.postId,
        };
      return { inserted: false, status: 'full' };
    }
    const created = asTime(input.createdAt);
    const provider = normalizeQueueProvider(input.provider);
    const kind = normalizedWorkKind(input.kind);
    const caps = capsForKind(kind, input);
    const runId = kind === 'plan.finished' ? caps?.runId || null : input.runId || null;
    const inserted = await this.pool.query(
      `INSERT INTO mention_queue (
         id, post_id, provider, tenant_id, rule, mention, root_id, channel_id, channel_name, team_id,
         conversation_id, message_id, reply_to_id,
         user_id, user_name, body, text_truncated, created_at, root_resolved, status, webhook_state, mode,
         kind, routine, run_id, slot, caps, door, envelope, reply_body, reply_state, closed_reason
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'pending','none',$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
       ON CONFLICT (post_id) DO NOTHING
       RETURNING id`,
      [
        input.id,
        input.postId,
        provider,
        input.tenantId || null,
        input.rule,
        input.mention,
        input.rootId,
        input.channelId,
        input.channelName || '',
        input.teamId || null,
        input.conversationId || null,
        input.messageId || (provider === 'mattermost' ? input.postId : null),
        input.replyToId || null,
        input.userId,
        input.userName,
        isTextlessWorkKind(kind) ? '' : (input.text ?? ''),
        isTextlessWorkKind(kind) ? false : Boolean(input.textTruncated),
        created,
        Boolean(input.rootResolved),
        input.mode === 'responders' ? 'responders' : 'fanout',
        kind,
        input.routine || null,
        runId,
        asTime(input.slot),
        caps ? JSON.stringify(caps) : null,
        input.door || null,
        input.envelope ? JSON.stringify(input.envelope) : null,
        input.replyBody || null,
        input.replyState || null,
        input.closedReason || null,
      ],
    );
    if (inserted.rows[0])
      return { inserted: true, status: 'pending', id: inserted.rows[0].id, postId: input.postId };
    const existing = await this.pool.query(
      `SELECT id, status FROM mention_queue WHERE post_id = $1`,
      [input.postId],
    );
    return {
      inserted: false,
      status: existing.rows[0]?.status || 'pending',
      id: existing.rows[0]?.id || null,
      postId: input.postId,
    };
  }

  async enqueueEvent(input) {
    const normalized = normalizeEventInput(input);
    const kind = normalizedWorkKind(normalized.kind);
    const cardId =
      typeof normalized.caps?.cardId === 'string' && normalized.caps.cardId.trim()
        ? normalized.caps.cardId.trim()
        : '';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      let result;
      if (kind === 'event' && cardId) {
        // Serialize all event writers (fast path and sweep) for this card across processes.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `card-event:${cardId}`,
        ]);
        const prior = await client.query(
          `SELECT post_id, status, caps FROM mention_queue WHERE kind = 'event' AND (post_id = $1 OR caps->'eventIds' ? $1) LIMIT 1`,
          [normalized.postId],
        );
        if (prior.rows[0]) {
          await client.query('COMMIT');
          return {
            inserted: false,
            status: prior.rows[0].status,
            postId: prior.rows[0].post_id,
            merged: prior.rows[0].caps?.merged || 1,
          };
        }
        const open = await client.query(
          `SELECT post_id, status, caps FROM mention_queue WHERE kind = 'event' AND status <> 'handled' AND caps->>'cardId' = $1 AND root_id = $2 FOR UPDATE`,
          [cardId, normalized.rootId],
        );
        if (open.rows[0]) {
          const row = open.rows[0];
          const caps = {
            ...row.caps,
            ...normalized.caps,
            merged: (row.caps?.merged || 1) + (normalized.caps.merged || 1),
            eventIds: [...(row.caps?.eventIds || [row.post_id]), normalized.postId],
          };
          await client.query('UPDATE mention_queue SET caps = $2::jsonb WHERE post_id = $1', [
            row.post_id,
            JSON.stringify(caps),
          ]);
          result = {
            inserted: false,
            status: row.status,
            postId: row.post_id,
            merged: caps.merged,
          };
        } else {
          result = await new MentionQueue({
            pool: client,
            maxPending: this.maxPending,
            retentionHours: this.retentionHours,
          }).enqueue(normalized);
        }
      } else {
        result = await new MentionQueue({
          pool: client,
          maxPending: this.maxPending,
          retentionHours: this.retentionHours,
        }).enqueue(normalized);
      }
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async markWebhook(postId, state) {
    if (state === 'delivered') {
      const res = await this.pool.query(
        `UPDATE mention_queue
            SET status = 'handled', ack_kind = 'webhook', acked_by = 'webhook', acked_at = now(), webhook_state = 'delivered'
          WHERE post_id = $1 AND status = 'pending'
          RETURNING status`,
        [postId],
      );
      if (res.rows[0]) return { updated: true, status: 'handled' };
    } else {
      const res = await this.pool.query(
        `UPDATE mention_queue SET webhook_state = 'missed' WHERE post_id = $1 AND status = 'pending' RETURNING status`,
        [postId],
      );
      if (res.rows[0]) return { updated: true, status: 'pending' };
    }
    const cur = await this.pool.query(`SELECT status FROM mention_queue WHERE post_id = $1`, [
      postId,
    ]);
    return { updated: false, status: cur.rows[0]?.status || null };
  }

  async listPending({ limit = 10, rule = '' } = {}) {
    const res = await this.pool.query(
      `SELECT ${QUEUE_COLUMNS}
         FROM mention_queue
        WHERE status = 'pending' AND ($2::text = '' OR rule = $2)
        ORDER BY received_at ASC, id ASC
        LIMIT $1`,
      [limit, rule || ''],
    );
    return res.rows.map(mapPg);
  }

  async listForSweep({ limit = 100, rule = '', since = null, kinds = null } = {}) {
    const res = await this.pool.query(
      `SELECT ${QUEUE_COLUMNS}, to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_key
         FROM mention_queue
        WHERE status <> 'handled' AND ($2::text = '' OR rule = $2)
          AND ($3::timestamptz IS NULL OR COALESCE(created_at, received_at) >= $3)
          AND ($4::text[] IS NULL OR kind = ANY($4))
        ORDER BY ${KIND_RANK_SQL}, received_at ASC, id ASC
        LIMIT $1`,
      [limit, rule || '', since == null ? null : new Date(since).toISOString(), kinds],
    );
    return res.rows.map(mapPg);
  }

  async listPage({ after = null, limit = 100, rule = '', kinds = null } = {}) {
    const res = after
      ? await this.pool.query(
          `SELECT ${QUEUE_COLUMNS}, to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_key
             FROM mention_queue
            WHERE status <> 'handled' AND ($2::text = '' OR rule = $2)
              AND ($3::text[] IS NULL OR kind = ANY($3))
              AND (${KIND_RANK_SQL}, received_at, id) > ($4::int, $5::timestamptz, $6::text)
            ORDER BY ${KIND_RANK_SQL}, received_at ASC, id ASC
            LIMIT $1`,
          [limit, rule || '', kinds, after.r, after.t, after.i],
        )
      : await this.pool.query(
          `SELECT ${QUEUE_COLUMNS}, to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_key
             FROM mention_queue
            WHERE status <> 'handled' AND ($2::text = '' OR rule = $2)
              AND ($3::text[] IS NULL OR kind = ANY($3))
            ORDER BY ${KIND_RANK_SQL}, received_at ASC, id ASC
            LIMIT $1`,
          [limit, rule || '', kinds],
        );
    return res.rows.map(mapPg);
  }

  async get(postId) {
    const res = await this.pool.query(
      `SELECT ${QUEUE_COLUMNS} FROM mention_queue WHERE post_id = $1`,
      [postId],
    );
    return mapPg(res.rows[0]);
  }

  async locate({ id, postId }) {
    const res = await this.pool.query(
      `SELECT ${QUEUE_COLUMNS} FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    return mapPg(res.rows[0]);
  }

  async locateFull({ id, postId }) {
    const res = await this.pool.query(
      `SELECT ${QUEUE_COLUMNS}, envelope, reply_body, reply_state, closed_reason FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    return res.rows[0] ? fullRow(res.rows[0]) : null;
  }

  async markAttempt(postId, responder, state) {
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET attempts = COALESCE(attempts, '{}'::jsonb) || jsonb_build_object($2::text, $3::text)
        WHERE post_id = $1
        RETURNING post_id`,
      [postId, responder, state],
    );
    return { updated: Boolean(res.rows[0]) };
  }

  /** A routine run nobody took: pending -> handled with ack_kind missed. Returns { changed }. */
  async markMissed(postId) {
    const res = await this.pool.query(
      `UPDATE mention_queue SET status = 'handled', ack_kind = 'missed', acked_at = now()
        WHERE post_id = $1 AND status = 'pending'
        RETURNING post_id`,
      [postId],
    );
    return { changed: res.rowCount > 0 };
  }

  /**
   * Hold a queued Needs Admin Auto mode row when Auto mode was turned OFF before execution (#2405).
   * Prevents any responder from claiming or executing it while leaving the decision pending with the admin.
   */
  async holdAutoOff(postId, { actor = 'control-api', reason = 'needs_admin_auto_mode_off' } = {}) {
    const prev = await this.pool.query(
      `SELECT id, post_id, status FROM mention_queue WHERE post_id = $1`,
      [postId],
    );
    const existing = prev.rows[0];
    if (!existing || existing.status === 'handled') {
      return {
        changed: false,
        id: existing?.id || null,
        postId: existing?.post_id || postId,
        status: existing?.status || 'missing',
        previousStatus: existing?.status || null,
      };
    }
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET status = 'handled',
              ack_kind = 'held_auto_off',
              acked_by = $2,
              acked_at = now(),
              responder = NULL,
              waking_until = NULL,
              last_failure_reason = $3
        WHERE post_id = $1 AND status <> 'handled'
        RETURNING id, post_id`,
      [
        postId,
        String(actor || 'control-api'),
        String(reason || 'needs_admin_auto_mode_off').slice(0, 120),
      ],
    );
    return {
      changed: res.rowCount > 0,
      id: res.rows[0]?.id || existing.id,
      postId: res.rows[0]?.post_id || existing.post_id,
      status: 'handled',
      previousStatus: existing.status,
    };
  }

  /** Release only a failed event notice; routine misses and replies stay terminal. */
  async retryEventMissed(postId) {
    const res = await this.pool.query(
      `UPDATE mention_queue SET status = 'pending', ack_kind = NULL, acked_at = NULL
        WHERE post_id = $1 AND kind = 'event' AND status = 'handled'
          AND ack_kind = 'missed' AND reply_post_id IS NULL
        RETURNING post_id`,
      [postId],
    );
    return { changed: res.rowCount > 0 };
  }

  async noteEscalation(postId, responder) {
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET escalated_to = $2
        WHERE post_id = $1 AND escalated_to IS DISTINCT FROM $2
        RETURNING post_id`,
      [postId, responder],
    );
    return { changed: Boolean(res.rows[0]) };
  }

  async setHealth(name, status, reportedAt, until) {
    await this.pool.query(
      `INSERT INTO mention_responder_health (name, status, reported_at, until)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET status = EXCLUDED.status, reported_at = EXCLUDED.reported_at, until = EXCLUDED.until`,
      [name, status, reportedAt, until],
    );
  }

  async healthMap() {
    const res = await this.pool.query(
      `SELECT name, status, reported_at, until FROM mention_responder_health`,
    );
    const out = {};
    for (const row of res.rows) {
      out[row.name] = {
        status: row.status,
        reportedAt:
          row.reported_at instanceof Date ? row.reported_at.toISOString() : row.reported_at,
        until: row.until instanceof Date ? row.until.toISOString() : row.until,
      };
    }
    return out;
  }

  async rowsForAnchor(postId) {
    const res = await this.pool.query(
      `SELECT ${QUEUE_COLUMNS}
         FROM mention_queue
        WHERE post_id = $1 OR root_id = $1
        ORDER BY received_at ASC, id ASC`,
      [postId],
    );
    return res.rows.map(mapPg);
  }

  async reserve(postId, responder, actor, untilIso) {
    const cur = await this.get(postId);
    if (!cur) return { ok: false, status: 'missing' };
    if (attemptTerminal(cur.attempts, responder)) return { ok: false, status: 'skipped' };
    if (
      (cur.status === 'waking' || cur.status === 'acked') &&
      cur.responder === responder &&
      !realReplyId(cur)
    ) {
      return { ok: true, reused: true, id: cur.id, postId: cur.postId };
    }
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET status = 'waking', responder = $2, acked_by = $3, ack_kind = 'waking', acked_at = now(), waking_until = $4,
              claimed_ever = true,
              attempt_count = attempt_count + 1,
              last_claim_owner = COALESCE(NULLIF($2::text, ''), $3::text, last_claim_owner),
              last_claimed_at = now(),
              caps = CASE
                WHEN kind = 'turn' AND COALESCE(caps->>'claimedAt', '') = ''
                THEN COALESCE(caps, '{}'::jsonb) || jsonb_build_object('claimedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                ELSE caps
              END
        WHERE post_id = $1 AND status = 'pending'
        RETURNING id, post_id`,
      [postId, responder, actor, untilIso],
    );
    if (!res.rows[0]) {
      const again = await this.get(postId);
      return { ok: false, status: again?.status || 'missing' };
    }
    return { ok: true, reused: false, id: res.rows[0].id, postId: res.rows[0].post_id };
  }

  async releaseExpired({ now, claimTimeoutMs }) {
    if (!Number.isFinite(now)) return 0;
    const claims = await this.pool.query(
      `UPDATE mention_queue
          SET attempts = COALESCE(attempts, '{}'::jsonb) || CASE WHEN responder IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(responder, 'expired') END,
              claimed_ever = true,
              attempt_count = GREATEST(attempt_count, 1),
              last_claim_owner = COALESCE(responder, last_claim_owner, acked_by),
              last_claimed_at = COALESCE(last_claimed_at, acked_at),
              last_failure_reason = 'claim_timeout',
              last_failure_category = 'claim_timeout',
              status = 'pending', responder = NULL, waking_until = NULL, ack_kind = NULL, acked_by = NULL, acked_at = NULL,
              caps = CASE WHEN kind = 'turn' AND caps IS NOT NULL THEN NULLIF(caps - 'claimedAt' - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates', '{}'::jsonb) ELSE caps END,
              reply_post_id = ${KEEP_EVENT_PENDING_SQL}
        WHERE mode = 'responders' AND status IN ('waking', 'acked')
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
          AND acked_at <= $1::timestamptz - make_interval(secs => GREATEST($2::int, COALESCE(((caps->>'minutes')::int + 2) * 60, 0)))
        RETURNING post_id`,
      [new Date(now).toISOString(), Math.ceil(claimTimeoutMs / 1000)],
    );
    return claims.rowCount;
  }

  async releaseUnknownResponders(rules) {
    const named = [];
    const ruleNames = [];
    for (const rule of rules || []) {
      if (!Array.isArray(rule?.responders) || !rule.name) continue;
      ruleNames.push(rule.name);
      for (const responder of rule.responders) {
        if (responder?.name) named.push({ rule: rule.name, responder: responder.name });
      }
    }
    if (!ruleNames.length) return 0;
    const claims = await this.pool.query(
      `UPDATE mention_queue
          SET claimed_ever = true,
              attempt_count = GREATEST(attempt_count, 1),
              last_claim_owner = COALESCE(responder, last_claim_owner, acked_by),
              last_claimed_at = COALESCE(last_claimed_at, acked_at),
              last_failure_reason = 'responder_removed',
              last_failure_category = 'responder_removed',
              status = 'pending', responder = NULL, waking_until = NULL, ack_kind = NULL, acked_by = NULL, acked_at = NULL,
              caps = CASE WHEN kind = 'turn' AND caps IS NOT NULL THEN NULLIF(caps - 'claimedAt' - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates', '{}'::jsonb) ELSE caps END,
              reply_post_id = ${KEEP_EVENT_PENDING_SQL}
        WHERE mode = 'responders' AND status IN ('waking', 'acked')
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
          AND responder IS NOT NULL
          AND rule = ANY($1::text[])
          AND NOT EXISTS (
            SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS allowed(rule text, responder text)
            WHERE allowed.rule = mention_queue.rule AND allowed.responder = mention_queue.responder
          )
        RETURNING post_id`,
      [ruleNames, JSON.stringify(named)],
    );
    return claims.rowCount;
  }

  async renew({
    id,
    postId,
    responder = '',
    now = Date.now(),
    maxTurnMs = null,
    wakeSeconds = DEFAULT_WAKE_SECONDS,
  }) {
    const maxTurnSecs =
      Number.isFinite(maxTurnMs) && maxTurnMs > 0 ? Math.floor(maxTurnMs / 1000) : null;
    const wakeSecs =
      Number.isFinite(wakeSeconds) && wakeSeconds > 0
        ? Math.floor(wakeSeconds)
        : DEFAULT_WAKE_SECONDS;
    const nowIso = new Date(now).toISOString();
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET acked_at = $5::timestamptz,
              waking_until = CASE
                WHEN status = 'waking' AND waking_until IS NOT NULL
                  THEN GREATEST(waking_until, $5::timestamptz + make_interval(secs => $6::int))
                ELSE waking_until
              END
        WHERE status IN ('waking', 'acked')
          AND responder = $3
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
          AND (
            status <> 'waking'
            OR waking_until IS NULL
            OR waking_until > $5::timestamptz
          )
          AND (
            kind <> 'turn'
            OR $4::int IS NULL
            OR COALESCE((caps->>'claimedAt')::timestamptz, acked_at) > $5::timestamptz - make_interval(secs => $4::int)
          )
          AND (($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2))
        RETURNING id, post_id, status, responder, caps`,
      [id || '', postId || '', responder || '', maxTurnSecs, nowIso, wakeSecs],
    );
    if (res.rows[0]) {
      const requestId = rowRequestId(res.rows[0]);
      return {
        ok: true,
        id: res.rows[0].id,
        postId: res.rows[0].post_id,
        status: res.rows[0].status,
        action: 'renew',
        responder: res.rows[0].responder,
        ...(requestId ? { requestId } : {}),
      };
    }
    const cur = await this.pool.query(
      `SELECT id, post_id, kind, status, responder, acked_at, waking_until, caps, reply_post_id FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    const row = cur.rows[0];
    if (!row) return { ok: false, status: 'missing' };
    if (row.status === 'handled' || (row.reply_post_id && row.reply_post_id !== 'pending'))
      return { ok: false, status: 'replied', responder: row.responder };
    if (
      row.status === 'waking' &&
      row.responder === responder &&
      row.waking_until &&
      Date.parse(iso(row.waking_until) || '') <= now
    ) {
      return { ok: false, status: 'wake_expired', responder: row.responder };
    }
    if (
      row.kind === 'turn' &&
      (row.status === 'waking' || row.status === 'acked') &&
      row.responder === responder &&
      maxTurnSecs != null
    ) {
      const claimedAt = Date.parse(capsOf(row.caps)?.claimedAt || iso(row.acked_at) || '');
      if (Number.isFinite(claimedAt) && now - claimedAt >= maxTurnSecs * 1000) {
        return { ok: false, status: 'expired_turn', responder: row.responder };
      }
    }
    return {
      ok: false,
      status: 'claimed',
      responder: row.responder,
    };
  }

  async adminRelease({ id, postId }) {
    const cur = await this.pool.query(
      `SELECT id, post_id, status, responder, reply_post_id FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    const row = cur.rows[0];
    if (!row) return { ok: false, status: 'missing' };
    if ((row.reply_post_id && row.reply_post_id !== 'pending') || row.status === 'handled')
      return { ok: false, status: 'replied' };
    if (row.status === 'pending' && !row.responder)
      return { ok: true, released: false, id: row.id, postId: row.post_id, status: 'pending' };
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET claimed_ever = CASE WHEN responder IS NOT NULL OR acked_by IS NOT NULL THEN true ELSE claimed_ever END,
              attempt_count = CASE WHEN responder IS NOT NULL OR acked_by IS NOT NULL THEN GREATEST(attempt_count, 1) ELSE attempt_count END,
              last_claim_owner = COALESCE(responder, last_claim_owner, acked_by),
              last_claimed_at = COALESCE(last_claimed_at, acked_at),
              last_failure_reason = 'admin_released',
              last_failure_category = 'admin_released',
              status = 'pending', responder = NULL, waking_until = NULL, ack_kind = NULL, acked_by = NULL, acked_at = NULL,
              caps = CASE WHEN kind = 'turn' AND caps IS NOT NULL THEN NULLIF(caps - 'claimedAt' - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates', '{}'::jsonb) ELSE caps END,
              reply_post_id = ${KEEP_EVENT_PENDING_SQL}
        WHERE id = $1 AND status IN ('pending', 'waking', 'acked')
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
        RETURNING id, post_id`,
      [row.id],
    );
    if (!res.rows[0]) return { ok: false, status: 'replied' };
    return {
      ok: true,
      released: true,
      id: res.rows[0].id,
      postId: res.rows[0].post_id,
      status: 'pending',
      from: row.responder || null,
    };
  }

  async adminReassign({ id, postId, responder, actor }) {
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET status = 'waking', responder = $3, acked_by = $4, ack_kind = 'reassign', acked_at = now(), waking_until = NULL,
              claimed_ever = true,
              attempt_count = attempt_count + 1,
              last_claim_owner = $3,
              last_claimed_at = now(),
              caps = CASE
                WHEN kind = 'turn'
                THEN COALESCE(caps, '{}'::jsonb) || jsonb_build_object('claimedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                ELSE caps
              END,
              reply_post_id = ${KEEP_EVENT_PENDING_SQL}
        WHERE status IN ('pending', 'waking', 'acked')
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
          AND (($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2))
        RETURNING id, post_id, status, responder`,
      [id || '', postId || '', responder, actor],
    );
    if (res.rows[0]) {
      return {
        ok: true,
        id: res.rows[0].id,
        postId: res.rows[0].post_id,
        status: res.rows[0].status,
        responder: res.rows[0].responder,
      };
    }
    const cur = await this.pool.query(
      `SELECT id, post_id, status FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    if (!cur.rows[0]) return { ok: false, status: 'missing' };
    return { ok: false, status: 'replied' };
  }

  async failHold(postId, responder, { reason = null, category = null } = {}) {
    const cur = await this.get(postId);
    if (!cur) return { ok: false, status: 'missing' };
    if (realReplyId(cur) || cur.status === 'handled') return { ok: false, status: 'replied' };
    if (
      cur.responder &&
      cur.responder !== responder &&
      (cur.status === 'waking' || cur.status === 'acked')
    ) {
      return { ok: false, status: 'claimed' };
    }
    if (cur.status === 'pending') return { ok: true, reused: true, postId: cur.postId, id: cur.id };
    const failureReason = reason || category || 'responder_failed';
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET attempts = COALESCE(attempts, '{}'::jsonb) || jsonb_build_object($2::text, 'failed'),
              claimed_ever = true,
              attempt_count = GREATEST(attempt_count, 1),
              last_claim_owner = COALESCE(responder, $2, last_claim_owner),
              last_claimed_at = COALESCE(last_claimed_at, acked_at),
              last_failure_reason = $3,
              last_failure_category = COALESCE($4::text, last_failure_category),
              status = 'pending', responder = NULL, waking_until = NULL, ack_kind = NULL,
              acked_by = NULL, acked_at = NULL,
              caps = CASE WHEN kind = 'turn' AND caps IS NOT NULL THEN NULLIF(caps - 'claimedAt' - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates', '{}'::jsonb) ELSE caps END,
              reply_post_id = ${KEEP_EVENT_PENDING_SQL}
        WHERE post_id = $1 AND responder = $2 AND status IN ('waking', 'acked')
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
        RETURNING id, post_id`,
      [postId, responder, failureReason, category || null],
    );
    if (!res.rows[0]) return { ok: false, status: cur.status };
    return { ok: true, postId: res.rows[0].post_id, id: res.rows[0].id };
  }

  async deferHold(postId, responder) {
    const cur = await this.get(postId);
    if (!cur) return { ok: false, status: 'missing' };
    if (realReplyId(cur) || cur.status === 'handled') return { ok: false, status: 'replied' };
    if (
      cur.responder &&
      cur.responder !== responder &&
      (cur.status === 'waking' || cur.status === 'acked')
    ) {
      return { ok: false, status: 'claimed' };
    }
    if (cur.status === 'pending') return { ok: true, reused: true, postId: cur.postId, id: cur.id };
    if (cur.status !== 'waking' || cur.responder !== responder) {
      return { ok: false, status: cur.status };
    }
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET status = 'pending', responder = NULL, waking_until = NULL, ack_kind = NULL,
              acked_by = NULL, acked_at = NULL,
              caps = CASE WHEN kind = 'turn' AND caps IS NOT NULL THEN NULLIF(caps - 'claimedAt' - 'progress', '{}'::jsonb) ELSE caps END,
              reply_post_id = ${KEEP_EVENT_PENDING_SQL}
        WHERE post_id = $1 AND responder = $2 AND status = 'waking'
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
        RETURNING id, post_id`,
      [postId, responder],
    );
    if (!res.rows[0]) return { ok: false, status: cur.status };
    return { ok: true, postId: res.rows[0].post_id, id: res.rows[0].id };
  }

  async beginReply(postId, responder, event = {}) {
    const row = chooseReplyRow(await this.rowsForAnchor(postId), postId, responder, event);
    if (!row && (event.strict || event.eventId || event.cardId))
      return { ok: false, status: 'missing' };
    if (!row) return { ok: true, skipped: true };
    if (realReplyId(row)) return { ok: false, status: 'replied' };
    if (row.mode !== 'responders' && row.kind !== 'turn' && !event.strict)
      return { ok: true, skipped: true };
    if (
      (row.kind === 'event' || row.kind === 'turn' || event.strict) &&
      row.replyPostId === 'pending'
    )
      return { ok: false, status: 'replied' };
    if (!responder && (row.mode === 'responders' || row.responder))
      return { ok: false, status: 'responder' };
    if (row.status !== 'acked' && row.status !== 'waking' && row.status !== 'handled')
      return { ok: false, status: row.status };
    if (row.responder && responder !== row.responder)
      return { ok: false, status: 'claimed', responder: row.responder };
    if (!row.responder && event.strict && event.actor && row.ackedBy !== event.actor)
      return { ok: false, status: 'claimed', responder: null };
    const res = await this.pool.query(
      `UPDATE mention_queue SET reply_post_id = 'pending'
        WHERE post_id = $1
          AND (reply_post_id IS NULL OR (kind <> 'turn' AND NOT $3::boolean AND kind <> 'event' AND reply_post_id = 'pending'))
          AND status IN ('acked', 'waking', 'handled')
          AND (responder IS NULL OR responder = $2)
        RETURNING post_id`,
      [row.postId, responder || '', Boolean(event.strict)],
    );
    if (!res.rows[0]) return { ok: false, status: 'replied' };
    return { ok: true, postId: row.postId };
  }

  async finishReply(postId, replyPostId) {
    const res = await this.pool.query(
      `UPDATE mention_queue SET reply_post_id = $2, status = 'handled', ack_kind = 'handled'
        WHERE post_id = $1
        RETURNING responder`,
      [postId, replyPostId],
    );
    return { ok: Boolean(res.rows[0]), responder: res.rows[0]?.responder || null };
  }

  async finishAssistantReply(
    postId,
    { replyPostId, replyBody = null, replyState = 'delivered', closedReason = 'replied' },
  ) {
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET reply_post_id = $2,
              status = 'handled',
              ack_kind = 'handled',
              waking_until = NULL,
              reply_body = $3,
              reply_state = $4,
              closed_reason = $5,
              envelope = CASE
                WHEN kind = 'turn' AND envelope IS NOT NULL
                THEN jsonb_set(envelope, '{conversation}', '[]'::jsonb, true)
                ELSE envelope
              END,
              caps = CASE
                WHEN kind = 'turn' AND caps IS NOT NULL
                THEN NULLIF(caps - 'claimedAt' - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates' - 'turnSession', '{}'::jsonb)
                ELSE caps
              END
        WHERE post_id = $1
        RETURNING responder`,
      [postId, replyPostId, replyBody, replyState, closedReason],
    );
    return { ok: Boolean(res.rows[0]), responder: res.rows[0]?.responder || null };
  }

  async recordProgress(
    postId,
    text,
    {
      responder = '',
      actor = '',
      now = Date.now(),
      maxTurnMs = null,
      minIntervalMs = ASSISTANT_PROGRESS_MIN_INTERVAL_MS,
      maxUpdates = ASSISTANT_PROGRESS_MAX_UPDATES,
      ringSize = ASSISTANT_PROGRESS_RING_SIZE,
      isSessionNotice = false,
    } = {},
  ) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(
        `SELECT id, post_id, kind, status, responder, acked_by, acked_at, reply_post_id, caps
           FROM mention_queue
          WHERE post_id = $1
          FOR UPDATE`,
        [postId],
      );
      const row = cur.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return { ok: false, status: 'missing' };
      }
      if (row.status === 'handled' || (row.reply_post_id && row.reply_post_id !== 'pending')) {
        await client.query('ROLLBACK');
        return { ok: false, status: 'replied' };
      }
      if (row.status !== 'acked' && row.status !== 'waking') {
        await client.query('ROLLBACK');
        return { ok: false, status: row.status };
      }
      if (row.responder) {
        if (!responder || row.responder !== responder) {
          await client.query('ROLLBACK');
          return { ok: false, status: 'claimed', responder: row.responder };
        }
      } else if (actor && row.acked_by !== actor) {
        await client.query('ROLLBACK');
        return { ok: false, status: 'claimed', responder: null };
      }
      const caps = capsOf(row.caps) || {};
      if (row.kind === 'turn' && Number.isFinite(maxTurnMs) && maxTurnMs > 0) {
        const claimedAt = Date.parse(caps.claimedAt || iso(row.acked_at) || '');
        if (Number.isFinite(claimedAt) && now - claimedAt >= maxTurnMs) {
          await client.query('ROLLBACK');
          return { ok: false, status: 'expired_turn', responder: row.responder };
        }
      }
      const nowIso = new Date(now).toISOString();
      if (isSessionNotice) {
        const prevNotices = sanitizeSessionNotices(caps.sessionNotices);
        if (!prevNotices.includes(text) && prevNotices.length >= MAX_SESSION_NOTICES) {
          await client.query('ROLLBACK');
          return {
            ok: false,
            status: 'rate_limited',
            reason: 'max_session_notices',
            limit: MAX_SESSION_NOTICES,
          };
        }
        const sessionNotices = sanitizeSessionNotices([...prevNotices, text]);
        const nextCaps = {
          ...caps,
          sessionNotices,
        };
        await client.query(
          `UPDATE mention_queue
              SET caps = $2::jsonb,
                  acked_at = $3::timestamptz
            WHERE post_id = $1`,
          [postId, JSON.stringify(nextCaps), nowIso],
        );
        await client.query('COMMIT');
        return {
          ok: true,
          seq: sessionNotices.length,
          at: nowIso,
          count: sessionNotices.length,
          status: row.status,
          responder: row.responder || responder || null,
          sessionNotice: true,
        };
      }
      const prevSeq =
        Number.isInteger(caps.progressSeq) && caps.progressSeq > 0 ? caps.progressSeq : 0;
      if (Number.isFinite(maxUpdates) && maxUpdates > 0 && prevSeq >= maxUpdates) {
        await client.query('ROLLBACK');
        return { ok: false, status: 'rate_limited', reason: 'max_updates', limit: maxUpdates };
      }
      const lastAtMs = Date.parse(caps.lastProgressAt || '');
      if (
        Number.isFinite(minIntervalMs) &&
        minIntervalMs > 0 &&
        Number.isFinite(lastAtMs) &&
        now - lastAtMs < minIntervalMs
      ) {
        await client.query('ROLLBACK');
        return {
          ok: false,
          status: 'rate_limited',
          reason: 'min_interval',
          retryAfterMs: Math.max(0, minIntervalMs - (now - lastAtMs)),
        };
      }
      const seq = prevSeq + 1;
      const prevUpdates = Array.isArray(caps.progressUpdates) ? caps.progressUpdates : [];
      const capSize =
        Number.isFinite(ringSize) && ringSize > 0 ? ringSize : ASSISTANT_PROGRESS_RING_SIZE;
      const progressUpdates = [...prevUpdates, { seq, text, at: nowIso }].slice(-capSize);
      const nextCaps = {
        ...caps,
        progress: text,
        progressSeq: seq,
        lastProgressAt: nowIso,
        progressUpdates,
      };
      await client.query(
        `UPDATE mention_queue
            SET caps = $2::jsonb,
                acked_at = $3::timestamptz
          WHERE post_id = $1`,
        [postId, JSON.stringify(nextCaps), nowIso],
      );
      await client.query('COMMIT');
      return {
        ok: true,
        seq,
        at: nowIso,
        count: seq,
        status: row.status,
        responder: row.responder || responder || null,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async closeUnanswered(postId, { notice, delivery = 'pull', replyPostId, reason = null }) {
    const res = await this.pool.query(
      `UPDATE mention_queue
          SET claimed_ever = CASE WHEN status IN ('waking', 'acked') THEN true ELSE claimed_ever END,
              attempt_count = CASE WHEN status IN ('waking', 'acked') THEN GREATEST(attempt_count, 1) ELSE attempt_count END,
              last_claim_owner = CASE WHEN status IN ('waking', 'acked') THEN COALESCE(last_claim_owner, responder, acked_by) ELSE last_claim_owner END,
              last_claimed_at = CASE WHEN status IN ('waking', 'acked') THEN COALESCE(last_claimed_at, acked_at) ELSE last_claimed_at END,
              last_failure_reason = CASE WHEN status IN ('waking', 'acked') AND $5::text = 'max_turn_timeout' THEN COALESCE(last_failure_reason, 'max_turn_timeout') ELSE last_failure_reason END,
              last_failure_category = CASE WHEN status IN ('waking', 'acked') AND $5::text = 'max_turn_timeout' THEN COALESCE(last_failure_category, 'max_turn_timeout') ELSE last_failure_category END,
              status = 'handled',
              ack_kind = 'unanswered',
              closed_reason = 'unanswered',
              reply_post_id = COALESCE($2::text, 'unanswered:' || id),
              waking_until = NULL,
              reply_body = CASE WHEN $3::text = 'pull' THEN $4::text ELSE NULL END,
              reply_state = CASE WHEN $3::text = 'pull' THEN 'stored' ELSE 'delivered' END,
              envelope = CASE
                WHEN envelope IS NOT NULL
                THEN jsonb_set(envelope, '{conversation}', '[]'::jsonb, true)
                ELSE envelope
              END,
              caps = CASE
                WHEN caps IS NOT NULL
                THEN NULLIF(caps - 'claimedAt' - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates' - 'turnSession', '{}'::jsonb)
                ELSE caps
              END
        WHERE post_id = $1
          AND kind = 'turn'
          AND status <> 'handled'
          AND (reply_post_id IS NULL OR reply_post_id = 'pending')
        RETURNING id, post_id AS "postId", door, responder,
                  claimed_ever AS "claimedEver", attempt_count AS "attemptCount",
                  last_claim_owner AS "lastClaimOwner", last_claimed_at AS "lastClaimedAt",
                  last_failure_reason AS "lastFailureReason", last_failure_category AS "lastFailureCategory"`,
      [postId, replyPostId || null, delivery, notice, reason || null],
    );
    if (!res.rows[0]) return { changed: false };
    return {
      changed: true,
      id: res.rows[0].id,
      postId: res.rows[0].postId,
      door: res.rows[0].door || null,
      responder: res.rows[0].responder || null,
      claimedEver: Boolean(res.rows[0].claimedEver),
      attemptCount: Number(res.rows[0].attemptCount) || 0,
      lastClaimOwner: res.rows[0].lastClaimOwner || res.rows[0].responder || null,
      lastClaimedAt: iso(res.rows[0].lastClaimedAt),
      lastFailureReason: res.rows[0].lastFailureReason || null,
      lastFailureCategory: res.rows[0].lastFailureCategory || null,
    };
  }

  async cancelReply(postId) {
    await this.pool.query(
      `UPDATE mention_queue SET reply_post_id = NULL WHERE post_id = $1 AND reply_post_id = 'pending'`,
      [postId],
    );
  }

  async ack({ id, postId, action, actor, responder = '' }) {
    const cur = await this.pool.query(
      `SELECT id, post_id, status, responder, acked_by, caps FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    const existing = cur.rows[0];
    if (
      existing &&
      action === 'ack' &&
      responder &&
      existing.status === 'acked' &&
      existing.responder === responder &&
      (!actor || existing.acked_by === actor)
    ) {
      const requestId = rowRequestId(existing);
      return {
        ok: true,
        reused: true,
        id: existing.id,
        postId: existing.post_id,
        status: existing.status,
        action,
        responder: existing.responder,
        ...(requestId ? { requestId } : {}),
      };
    }
    const status = action === 'ack' ? 'acked' : 'handled';
    const claim = await this.pool.query(
      `UPDATE mention_queue
          SET claimed_ever = CASE WHEN $3 = 'acked' THEN true ELSE claimed_ever END,
              attempt_count = CASE
                WHEN $3 = 'acked' AND status = 'pending' THEN attempt_count + 1
                WHEN $3 = 'acked' THEN GREATEST(attempt_count, 1)
                ELSE attempt_count
              END,
              last_claim_owner = CASE
                WHEN $3 = 'acked' THEN COALESCE(NULLIF($6::text, ''), responder, $5::text, last_claim_owner)
                ELSE last_claim_owner
              END,
              last_claimed_at = CASE WHEN $3 = 'acked' THEN now() ELSE last_claimed_at END,
              status = $3, ack_kind = $4, acked_by = $5, acked_at = now(),
              responder = CASE WHEN $6::text <> '' THEN $6 ELSE responder END,
              waking_until = NULL,
              caps = CASE
                WHEN kind = 'turn' AND $3 = 'acked' AND COALESCE(caps->>'claimedAt', '') = ''
                THEN COALESCE(caps, '{}'::jsonb) || jsonb_build_object('claimedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                ELSE caps
              END
        WHERE (status = 'pending' OR (status = 'waking' AND $3 = 'acked' AND ($6::text = '' OR responder = $6)))
          AND (($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2))
        RETURNING id, post_id, status, responder, caps`,
      [id || '', postId || '', status, action, actor, responder || ''],
    );
    if (claim.rows[0]) {
      const requestId = rowRequestId(claim.rows[0]);
      return {
        ok: true,
        id: claim.rows[0].id,
        postId: claim.rows[0].post_id,
        status: claim.rows[0].status,
        action,
        responder: claim.rows[0].responder || null,
        ...(requestId ? { requestId } : {}),
      };
    }
    if (action === 'handled') {
      const done = await this.pool.query(
        `UPDATE mention_queue
            SET status = 'handled', ack_kind = 'handled'
          WHERE status = 'acked' AND acked_by = $3 AND (($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2))
          RETURNING id, post_id, status, caps`,
        [id || '', postId || '', actor],
      );
      if (done.rows[0]) {
        const requestId = rowRequestId(done.rows[0]);
        return {
          ok: true,
          id: done.rows[0].id,
          postId: done.rows[0].post_id,
          status: done.rows[0].status,
          action,
          ...(requestId ? { requestId } : {}),
        };
      }
    }
    const conflict = await this.pool.query(
      `SELECT id, post_id, status FROM mention_queue
        WHERE ($1::text <> '' AND id = $1) OR ($2::text <> '' AND post_id = $2)
        LIMIT 1`,
      [id || '', postId || ''],
    );
    if (!conflict.rows[0]) return { ok: false, status: 'missing' };
    return {
      ok: false,
      status: conflict.rows[0].status,
      id: conflict.rows[0].id,
      postId: conflict.rows[0].post_id,
      conflict: true,
    };
  }
}

const DRIVER_SLOT_EVENTS = new Set(['card.stall', 'check-run.failure', 'pr.green']);

/** A handled project-driver pass or focused event updates the accepted inventory fingerprint. */
function driverSlotWork(row) {
  if (!row) return false;
  if (row.kind === 'routine' && row.routine === 'project-driver') return true;
  return row.kind === 'event' && DRIVER_SLOT_EVENTS.has(row.caps?.event);
}

const APPROVE_GRAMMAR_RE =
  /^(?:@[a-z0-9][a-z0-9._-]{0,63}\s+)*approve(?:\s+plan\s+(\d{1,6}))?[.!]?$/i;

/**
 * Parse plain approval grammar for AX3/AX6 (PRD hub-admin-assistant-kit 7.3, 9.4):
 * accepts `approve`, `@bot approve`, `approve plan N`, or `@bot approve plan N` (optional trailing `.`/`!`).
 * Rejects prose sentences containing the word approve.
 */
export function parseApproveGrammar(text) {
  const clean = String(text || '').trim();
  if (!clean || clean.includes('\n')) return null;
  const match = APPROVE_GRAMMAR_RE.exec(clean);
  if (!match) return null;
  if (!match[1]) return { n: null };
  const n = Number.parseInt(match[1], 10);
  return Number.isInteger(n) && n >= 1 ? { n } : null;
}

export class MentionQueueApi {
  /**
   * @param {object} opts
   * @param {MemoryMentionQueue|MentionQueue} opts.store
   * @param {{ enabled?: boolean, queue?: { callers?: object[], maxWaitSeconds?: number, retentionHours?: number } }} opts.config
   * @param {{ append: Function }} opts.audit
   */
  constructor({
    store,
    config,
    audit,
    driverCoverage = null,
    driverQuestions = null,
    driverSlots = null,
    assistantSessions = null,
    assistantSettings = null,
    deploymentId = '',
    chatIdentities = null,
    hubAdminPolicy = null,
    fetchRawPost = null,
    hubSlug = 'hub',
    hubChatProvider = 'mattermost',
    mattermost = {},
    adapters = null,
    fetchImpl = fetch,
    now = Date.now,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    this.store = store;
    this.driverCoverage = driverCoverage;
    this.driverQuestions = driverQuestions;
    this.driverSlots = driverSlots;
    this.assistantSessions = assistantSessions;
    this.assistantSettings = assistantSettings;
    this.deploymentId = String(deploymentId || assistantSettings?.deploymentId || hubSlug || 'hub');
    this.chatIdentities = chatIdentities;
    this.hubAdminPolicy = hubAdminPolicy;
    this.fetchRawPost = typeof fetchRawPost === 'function' ? fetchRawPost : null;
    this.hubChatProvider = hubChatProvider;
    this.config = config;
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.mattermost = mattermost || {};
    this.adapters = adapters;
    this.fetchImpl = fetchImpl;
    this.reactionUsers = new Map();
    this.now = now;
    this.sleep = sleep;
  }

  /**
   * Resolve `policy.identity.hub_admin_principal` for turn identity checks.
   * Returns:
   * - `undefined` when hubAdminPolicy is disabled/unconfigured or a valid policy omits `hub_admin_principal`
   * - `null` (fail closed) when an enabled policy fails to load or is invalid/stale
   * - the configured policy principal string when valid and present
   */
  async resolveHubAdminPolicyPrincipal() {
    if (!this.hubAdminPolicy?.enabled) return undefined;
    try {
      const loaded = await this.hubAdminPolicy.load();
      if (loaded?.valid !== true) return null;
      const configured = loaded.policy?.identity?.hub_admin_principal;
      return configured === undefined ? undefined : configured;
    } catch {
      return null;
    }
  }

  mentionReadToken() {
    return String(this.mattermost?.token || this.mattermost?.assistantToken || '').trim();
  }

  /**
   * SSO-linked Mattermost author as `human:<email>`. Email is the verified Keycloak
   * address, not the chat profile. Unlinked, unverified, and directory failures stay empty.
   */
  async lookupMentionActor(row) {
    const empty = { principal: '', email: '', hubAdmin: false };
    if (typeof this.chatIdentities?.resolveLinkedMattermostAuthor !== 'function') return empty;
    let linked;
    try {
      linked = await this.chatIdentities.resolveLinkedMattermostAuthor({
        providerUserId: row.userId || '',
      });
    } catch {
      return empty;
    }
    if (!linked?.ok) return empty;
    const principal = humanActor({ email: linked.email });
    const email = parseHumanActorEmail(principal);
    if (!email) return empty;
    return { principal, email, hubAdmin: linked.hubAdmin === true };
  }

  async readMattermostJson(path) {
    const url = String(this.mattermost?.url || '').trim();
    const token = this.mentionReadToken();
    if (!url || !token) return null;
    try {
      const res = await mattermostCall({
        url,
        token,
        method: 'GET',
        path,
        fetchImpl: this.fetchImpl,
      });
      return res.ok && res.body && typeof res.body === 'object' ? res.body : null;
    } catch {
      return null;
    }
  }

  async readMentionPost(row) {
    if (this.fetchRawPost) {
      try {
        const raw = await this.fetchRawPost(row);
        return raw && typeof raw === 'object' ? raw : null;
      } catch {
        return null;
      }
    }
    const postId = String(row.postId || '');
    if (!postId) return null;
    return this.readMattermostJson(`/posts/${encodeURIComponent(postId)}`);
  }

  /**
   * Ids-only mention rows store no message. The claim holder reads the live post and the
   * earlier thread here. A stored message is left as-is. Nothing is written back to the row.
   */
  async fillMattermostMentionContent(row, envelope) {
    const stored = typeof row.text === 'string' ? row.text : '';
    if (!stored.trim()) {
      const raw = await this.readMentionPost(row);
      const deleted = Boolean(raw && (raw.deleted === true || Number(raw.delete_at || 0) > 0));
      if (raw && !deleted) {
        const live =
          typeof raw.message === 'string'
            ? raw.message
            : typeof raw.text === 'string'
              ? raw.text
              : '';
        envelope.text = live.slice(0, 8000);
        envelope.textTruncated = live.length > envelope.text.length;
      }
    }
    const rootId = String(row.rootId || row.postId || '');
    if (!rootId) return;
    const thread = await this.readMattermostJson(`/posts/${encodeURIComponent(rootId)}/thread`);
    if (!thread) return;
    envelope.conversation = conversationFromMattermostThread(thread, {
      postId: row.postId,
      limits: {
        conversationMessages:
          this.config?.limits?.conversationMessages || DEFAULT_TURN_LIMITS.conversationMessages,
        conversationCharacters:
          this.config?.limits?.conversationCharacters || DEFAULT_TURN_LIMITS.conversationCharacters,
      },
    });
  }

  /**
   * Project a claimed Mattermost mention into the same actor fields as an authenticated
   * chat turn. `matchesHubAdminPrincipal` requires a live hub admin whose verified email
   * matches policy, and fails closed for an unlinked author, a non-admin, an assistant
   * account, or an unreadable policy.
   */
  async projectMattermostMention(row, envelope) {
    const policyPrincipal = await this.resolveHubAdminPolicyPrincipal();
    if (this.chatIdentities || policyPrincipal !== undefined) {
      const actor = await this.lookupMentionActor(row);
      envelope.actor = {
        ...envelope.actor,
        principal: actor.principal,
        email: actor.email,
      };
      if (policyPrincipal !== undefined) {
        envelope.actor.matchesHubAdminPrincipal =
          actor.hubAdmin === true &&
          !this.isAssistantAccountPrincipal(actor.principal) &&
          humanPrincipalMatchesPolicy(actor.principal, policyPrincipal);
      }
    }
    await this.fillMattermostMentionContent(row, envelope);
  }

  isAssistantAccountPrincipal(actorPrincipal) {
    if (!actorPrincipal) return false;
    const assistantAccounts = Array.isArray(this.config?.assistantAccounts)
      ? this.config.assistantAccounts
      : [];
    const normalized = String(actorPrincipal).toLowerCase();
    return assistantAccounts.some((account) => String(account || '').toLowerCase() === normalized);
  }

  /** Enforce AX2 row binding when a restricted row-scoped assistant token targets a queue row. */
  async assertRestrictedRow(principal, { id = '', postId = '' } = {}, located = null) {
    if (!isRestrictedAssistantPrincipal(principal)) return;
    const boundRowId = principal.session?.rowId;
    if (!boundRowId) throw new HttpError(403, 'assistant session has no bound row');
    if (id && String(id) !== String(boundRowId)) {
      throw new HttpError(403, 'assistant session token is not bound to this work row');
    }
    const row =
      located ||
      (this.store.locate ? await this.store.locate({ id: id || '', postId: postId || '' }) : null);
    if (!row || String(row.id) !== String(boundRowId)) {
      throw new HttpError(403, 'assistant session token is not bound to this work row');
    }
  }

  /**
   * POST /api/hub/work/:rowId/session (AX2, PRD hub-admin-assistant-kit 9.6):
   * Only the poller holding the active claim on `rowId` (kind `assistant`, tier `poller`) may mint
   * a row-scoped restricted Ed25519 session JWT.
   */
  async mintSession(principal, rowId, body = {}) {
    if (!isPollerAssistantPrincipal(principal)) {
      throw new HttpError(403, 'assistant poller principal required');
    }
    if (!this.assistantSessions) {
      throw new HttpError(503, 'assistant sessions are not configured');
    }
    this.assertCaller(principal, 'mentions:ack');
    if (body != null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const payload = body || {};
    const extra = Object.keys(payload).filter((k) => k !== 'responder' && k !== 'ttlSeconds');
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    const responder = this.responderFilter(
      principal,
      typeof payload.responder === 'string' ? payload.responder : '',
    );
    await this.reapClaims();
    const locate = this.store.locateFull
      ? (q) => this.store.locateFull(q)
      : (q) => this.store.locate(q);
    const row = await locate({ id: String(rowId || '').trim() });
    if (!row) throw new HttpError(404, 'work row not found');
    const autoCheck = await this.checkNeedsAdminAutoRow(row, principal);
    if (!autoCheck.allowed) {
      throw new HttpError(
        409,
        'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
        { code: 'needs_admin_auto_off' },
      );
    }
    if (row.status !== 'acked' && row.status !== 'waking') {
      throw new HttpError(409, 'work row is not actively claimed');
    }
    if (row.responder) {
      if (!responder || responder !== row.responder) {
        throw new HttpError(409, 'work row is not claimed by this responder');
      }
    } else if (row.ackedBy !== actorOf(principal)) {
      throw new HttpError(409, 'work row is not claimed by this caller');
    }
    const timeoutMs = (this.config.queue?.claimTimeoutSeconds || 600) * 1000;
    const windowMs = claimWindowMs(row, timeoutMs);
    let claimExpiresAtMs;
    if (row.status === 'waking') {
      if (
        row.wakingUntil &&
        Number.isFinite(Date.parse(row.wakingUntil)) &&
        Date.parse(row.wakingUntil) <= this.now()
      ) {
        throw new HttpError(409, 'work row claim has expired');
      }
      // Once the child harness starts and calls mention_queue_ack(ack), the row stays claimed for
      // windowMs (600s, or the routine's minutes cap). If it never acks, reapClaims() returns the
      // row to pending at wakingUntil and assistantSessions.verify() rejects the JWT via live row status.
      claimExpiresAtMs = this.now() + windowMs;
    } else if (row.ackedAt && Number.isFinite(Date.parse(row.ackedAt))) {
      claimExpiresAtMs = Date.parse(row.ackedAt) + windowMs;
    } else {
      claimExpiresAtMs = this.now() + windowMs;
    }
    if (claimExpiresAtMs <= this.now()) {
      throw new HttpError(409, 'work row claim has expired');
    }
    return this.assistantSessions.mintForClaim(principal, {
      row,
      responder: row.responder || responder || null,
      claimExpiresAtMs,
      ttlSeconds: payload.ttlSeconds,
    });
  }

  maxTurnSeconds() {
    return (
      this.config?.limits?.maxTurnSeconds ??
      turnContextFor(this.store)?.config?.limits?.maxTurnSeconds ??
      DEFAULT_TURN_LIMITS.maxTurnSeconds
    );
  }

  adapterFor(door) {
    if (!door) return null;
    if (this.adapters?.has?.(door)) return this.adapters.get(door);
    const sharedAdapters = turnContextFor(this.store)?.adapters;
    if (sharedAdapters?.has?.(door)) return sharedAdapters.get(door);
    const fallback = configuredAdapters(this.config);
    return fallback.has(door) ? fallback.get(door) : null;
  }

  assertCaller(principal, scope) {
    if (this.hubChatProvider !== 'mattermost' && !this.config?.assistantQueueEnabled) {
      throw new HttpError(
        409,
        `mention queue is unsupported on this hub (hub chat ${this.hubChatProvider}): mentions of the hub bot reach main through the hub gateway's msteams channel`,
        { code: 'unsupported_on_hub' },
      );
    }
    if (!this.config?.enabled) throw new HttpError(503, 'mention queue is not configured');
    const decision = mentionQueueDecision(principal, this.config.queue?.callers, scope);
    if (!decision.ok) throw new HttpError(403, decision.reason);
  }

  reactionToken() {
    return String(this.mattermost?.assistantToken || this.mattermost?.token || '').trim();
  }

  /** Eyes on a real Mattermost post. Failures stay off the ack result. */
  async reactToClaim(row) {
    const postId = mattermostReactionPostId(row);
    if (!postId) return;
    await addEyesReaction({
      url: this.mattermost?.url,
      token: this.reactionToken(),
      postId,
      fetchImpl: this.fetchImpl,
      userIds: this.reactionUsers,
    });
  }

  async record(principal, event, subject, data) {
    try {
      await this.audit.append({
        slug: this.hubSlug,
        event,
        actor: actorOf(principal),
        subject,
        data,
      });
    } catch (err) {
      log.error('mention queue audit failed', { event, error: err.message });
    }
  }

  ruleByName(name) {
    return (this.config.rules || []).find((rule) => rule.name === name) || null;
  }

  responderFilter(principal, requested) {
    const bound = boundResponder(principal, this.config.queue?.callers);
    if (bound && requested && requested !== bound)
      throw new HttpError(403, 'responder is not this caller');
    const name = requested || bound || '';
    if (name && !RULE_RE.test(name)) throw new HttpError(400, 'responder must be a short slug');
    return name;
  }

  async reapClaims() {
    if (this.store.releaseUnknownResponders)
      await this.store.releaseUnknownResponders(this.config.rules || []);
    if (this.store.releaseExpired) {
      const timeoutMs = (this.config.queue?.claimTimeoutSeconds || 600) * 1000;
      await this.store.releaseExpired({ now: this.now(), claimTimeoutMs: timeoutMs });
    }
  }

  /**
   * Recheck per-deployment Needs Admin Auto mode BEFORE delivering, claiming, or executing
   * a queued Needs Admin assistant item (#2405). If Auto mode was turned OFF after enqueueing,
   * hold the row so the assistant never acts and write an audit event (`assistant.needs_admin.held_auto_off`).
   */
  async checkNeedsAdminAutoRow(row, principal = null, { readOnly = false } = {}) {
    if (!row || !isNeedsAdminAutoRow(row) || !this.assistantSettings) {
      return { allowed: true };
    }
    const caps = capsOf(row.caps) || {};
    const depId = String(caps.deploymentId || this.deploymentId || this.hubSlug || 'hub');
    const enabled = await this.assistantSettings.isNeedsAdminAutoEnabled(depId);
    if (enabled) return { allowed: true };
    if (readOnly) return { allowed: false, held: false, deploymentId: depId };
    const held = this.store.holdAutoOff
      ? await this.store.holdAutoOff(row.postId, {
          actor: 'control-api',
          reason: 'needs_admin_auto_mode_off',
        })
      : { changed: false, previousStatus: row.status };
    if (held?.changed) {
      if (this.assistantSessions && row.id) {
        await this.assistantSessions.revokeForRow(row.id, 'held_auto_off');
      }
      await this.audit?.append?.({
        slug: depId,
        event: 'assistant.needs_admin.held_auto_off',
        actor: principal ? actorOf(principal) : 'control-api',
        subject: row.postId,
        data: {
          id: row.id,
          postId: row.postId,
          deploymentId: depId,
          sourceKind: caps.sourceKind || null,
          requestId: rowRequestId(row) || null,
          cardId: caps.cardId || null,
          decisionKey: caps.decisionKey || null,
          previousStatus: held.previousStatus || row.status,
          reason: 'needs_admin_auto_mode_off',
        },
      });
    }
    return { allowed: false, held: true, deploymentId: depId };
  }

  async isRowVisible(
    row,
    {
      responder = '',
      kinds = null,
      restrictedRowId = '',
      health = {},
      seenTurnConversations,
      readOnlyNeedsAdmin = false,
    },
  ) {
    if (kinds && !kinds.includes(row.kind || 'mention')) return false;
    const autoCheck = await this.checkNeedsAdminAutoRow(row, null, {
      readOnly: readOnlyNeedsAdmin,
    });
    if (!autoCheck.allowed) return false;
    // Preserve per-conversation turn ordering: only the oldest open turn for a
    // conversation is eligible to be claimed until it reaches `handled`.
    const convKey = turnConversationKey(row);
    if (convKey) {
      if (seenTurnConversations.has(convKey)) return false;
      seenTurnConversations.add(convKey);
    }
    const rule = this.ruleByName(row.rule);
    if (!rule?.responders?.length || row.mode !== 'responders') {
      if (row.status !== 'pending') return false;
      if (responder && attemptTerminal(row.attempts, responder)) return false;
    } else if (!(row.status === 'waking' && (!responder || row.responder === responder))) {
      const action = nextResponderAction(rule, responderRow(rule, row), health, this.now());
      if (action.action !== 'queue') return false;
      if (responder && action.responder?.name !== responder) return false;
    }
    if (restrictedRowId && String(row.id) !== String(restrictedRowId)) return false;
    return true;
  }

  async collectVisibleFromBatch(
    rows,
    {
      limit,
      responder = '',
      kinds = null,
      restrictedRowId = '',
      health = {},
      seenTurnConversations,
      mentions,
      readOnlyNeedsAdmin = false,
    },
  ) {
    let lastScanned = null;
    let scanned = 0;
    let hitLimit = false;
    let hitIndex = -1;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      lastScanned = row;
      scanned += 1;
      const ok = await this.isRowVisible(row, {
        responder,
        kinds,
        restrictedRowId,
        health,
        seenTurnConversations,
        readOnlyNeedsAdmin,
      });
      if (!ok) continue;
      mentions.push(row);
      if (mentions.length >= limit) {
        hitLimit = true;
        hitIndex = i;
        break;
      }
    }
    return { lastScanned, scanned, hitLimit, hitIndex };
  }

  async visible(ruleFilter, responder, kinds = null, windowMeta = null) {
    await this.reapClaims();
    const health = this.store.healthMap ? await this.store.healthMap() : {};
    const rows = this.store.listForSweep
      ? await this.store.listForSweep({ limit: LIST_STORE_PAGE_SIZE, rule: ruleFilter, kinds })
      : await this.store.listPending({ limit: LIST_STORE_PAGE_SIZE, rule: ruleFilter });
    if (windowMeta) {
      windowMeta.fetchedCount = rows.length;
      windowMeta.lastFetched = rows.length ? rows[rows.length - 1] : null;
    }
    const seenTurnConversations = new Set();
    const eligible = [];
    for (const row of rows) {
      if (
        await this.isRowVisible(row, {
          responder,
          kinds,
          health,
          seenTurnConversations,
        })
      ) {
        eligible.push(row);
      }
    }
    return eligible;
  }

  async list(principal, args) {
    this.assertCaller(principal, 'mentions:read');
    const restrictedRowId = isRestrictedAssistantPrincipal(principal)
      ? String(principal.session?.rowId || '')
      : '';
    const cap = this.config.queue?.maxWaitSeconds ?? 25;
    const requested = args.waitSeconds == null ? 0 : args.waitSeconds;
    const waitSeconds = Math.min(Math.max(0, requested), cap);
    const limit = args.limit == null ? 10 : args.limit;
    const rule = args.rule || '';
    if (rule && !FILTER_RULE_RE.test(rule)) throw new HttpError(400, 'rule must be a short slug');
    const kind = typeof args.kind === 'string' ? args.kind.trim() : '';
    if (kind && !WORK_KINDS.includes(kind)) {
      throw new HttpError(400, `kind must be one of ${WORK_KINDS.join(', ')}`);
    }
    const kinds = kind ? [kind] : null;
    const responder = this.responderFilter(principal, args.responder || '');
    if (args.cursor != null && typeof args.cursor !== 'string') {
      throw new HttpError(400, 'invalid cursor');
    }
    const cursor = typeof args.cursor === 'string' ? args.cursor.trim() : '';
    const paged = Boolean(cursor);
    const fingerprint = cursorFingerprint({
      rule,
      kind,
      responder,
      callerId: cursorCallerId(principal),
    });
    let mentions = [];
    let lastScanned = null;
    let scanned = 0;
    let hasMore = false;
    if (paged) {
      if (requested > 0) {
        throw new HttpError(400, 'waitSeconds cannot be combined with cursor');
      }
      if (isRestrictedAssistantPrincipal(principal) && !restrictedRowId) {
        throw new HttpError(403, 'assistant session has no bound row');
      }
      const after = decodeListCursor(cursor, fingerprint);
      if (!this.store.listPage) {
        throw new HttpError(503, 'mention queue pagination is not configured');
      }
      await this.store.retain(this.config.queue?.retentionHours);
      await this.reapClaims();
      const health = this.store.healthMap ? await this.store.healthMap() : {};
      const seenTurnConversations = new Set();
      let currentAfter = after;
      for (let page = 0; page < LIST_MAX_SCAN_PAGES; page += 1) {
        const rows = await this.store.listPage({
          after: currentAfter,
          limit: LIST_STORE_PAGE_SIZE,
          rule,
          kinds,
        });
        if (!rows.length) {
          hasMore = false;
          break;
        }
        const batch = await this.collectVisibleFromBatch(rows, {
          limit,
          responder,
          kinds,
          restrictedRowId,
          health,
          seenTurnConversations,
          mentions,
          readOnlyNeedsAdmin: true,
        });
        scanned += batch.scanned;
        lastScanned = batch.lastScanned || lastScanned;
        if (batch.hitLimit) {
          hasMore = batch.hitIndex < rows.length - 1 || rows.length >= LIST_STORE_PAGE_SIZE;
          break;
        }
        if (rows.length < LIST_STORE_PAGE_SIZE) {
          hasMore = false;
          break;
        }
        if (page + 1 >= LIST_MAX_SCAN_PAGES) {
          hasMore = true;
          break;
        }
        currentAfter = cursorKeyOf(lastScanned);
      }
    } else {
      const deadline = this.now() + waitSeconds * 1000;
      for (;;) {
        await this.store.retain(this.config.queue?.retentionHours);
        const windowMeta = { fetchedCount: 0, lastFetched: null };
        const visibleRows = await this.visible(rule, responder, kinds, windowMeta);
        mentions = visibleRows.slice(0, limit);
        if (visibleRows.length > limit) {
          lastScanned = mentions[mentions.length - 1];
          hasMore = true;
        } else if (windowMeta.fetchedCount >= LIST_STORE_PAGE_SIZE) {
          lastScanned =
            visibleRows.length === limit && mentions.length
              ? mentions[mentions.length - 1]
              : windowMeta.lastFetched;
          hasMore = true;
        } else {
          lastScanned = windowMeta.lastFetched;
          hasMore = false;
        }
        if (mentions.length || this.now() >= deadline) break;
        const pause = Math.min(250, deadline - this.now());
        if (!Number.isFinite(pause) || pause <= 0) break;
        await this.sleep(pause);
      }
    }
    const nextCursor =
      hasMore && lastScanned && this.store.listPage
        ? encodeListCursor(lastScanned, fingerprint)
        : null;
    if (mentions.length || paged) {
      await this.record(principal, 'mention.queue.listed', mentions[0]?.postId || 'mention-queue', {
        count: mentions.length,
        postIds: mentions.map((row) => row.postId),
        rule: rule || null,
        ...(kind ? { kind } : {}),
        waitSeconds,
        ...(paged ? { paged: true, scanned } : {}),
      });
    }
    return {
      mentions: mentions.map((row) => ({
        id: row.id,
        postId: row.postId,
        provider: normalizeQueueProvider(row.provider),
        tenantId: row.tenantId || null,
        rootId: row.rootId,
        channelId: row.channelId,
        channelName: row.channelName,
        teamId: row.teamId,
        conversationId: row.conversationId || null,
        messageId:
          row.messageId ||
          (normalizeQueueProvider(row.provider) === 'mattermost' ? row.postId : null),
        replyToId: row.replyToId || null,
        userId: row.userId,
        userName: row.userName,
        author: row.author,
        ...(row.kind === 'turn' ? {} : { text: row.text, textTruncated: row.textTruncated }),
        createdAt: row.createdAt,
        receivedAt: row.receivedAt,
        rule: row.rule,
        mention: row.mention,
        rootResolved: row.rootResolved,
        status: row.status,
        webhookState: row.webhookState,
        responder: row.responder,
        ...workFields(row),
      })),
      waitSeconds,
      nextCursor,
    };
  }

  async ack(principal, args) {
    this.assertCaller(principal, 'mentions:ack');
    const action = args.action || 'ack';
    if (action !== 'ack' && action !== 'handled' && action !== 'renew')
      throw new HttpError(400, 'action must be ack, handled, or renew');
    await this.assertRestrictedRow(principal, { id: args.id || '', postId: args.postId || '' });
    const responder = this.responderFilter(principal, args.responder || '');
    await this.reapClaims();
    if (action === 'renew') {
      if (!responder) throw new HttpError(400, 'responder is required');
      if (!this.store.renew) throw new HttpError(503, 'mention renew is not configured');
      const existing = this.store.locate
        ? await this.store.locate({ id: args.id || '', postId: args.postId || '' })
        : args.postId && this.store.get
          ? await this.store.get(args.postId)
          : null;
      if (existing) {
        const autoCheck = await this.checkNeedsAdminAutoRow(existing, principal);
        if (!autoCheck.allowed) {
          throw new HttpError(
            409,
            'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
            { code: 'needs_admin_auto_off' },
          );
        }
      }
      const result = await this.store.renew({
        id: args.id || '',
        postId: args.postId || '',
        responder,
        now: this.now(),
        maxTurnMs: this.maxTurnSeconds() * 1000,
      });
      if (result.status === 'missing') throw new HttpError(404, 'mention not found');
      if (result.status === 'replied') throw new HttpError(409, 'mention already replied');
      if (result.status === 'expired_turn')
        throw new HttpError(409, 'turn exceeded maxTurnSeconds');
      if (result.status === 'wake_expired')
        throw new HttpError(409, 'mention wake reservation has expired');
      if (!result.ok) throw new HttpError(409, 'mention is not claimed by this responder');
      await this.record(principal, 'mention.renewed', result.postId, {
        id: result.id,
        postId: result.postId,
        action: 'renew',
        responder,
      });
      return {
        id: result.id,
        postId: result.postId,
        status: result.status,
        action: 'renew',
        responder,
        ...(result.requestId ? { requestId: result.requestId } : {}),
      };
    }
    if (action === 'ack' && (args.id || args.postId)) {
      const row = this.store.locate
        ? await this.store.locate({ id: args.id || '', postId: args.postId || '' })
        : args.postId && this.store.get
          ? await this.store.get(args.postId)
          : null;
      if (row) {
        const autoCheck = await this.checkNeedsAdminAutoRow(row, principal);
        if (!autoCheck.allowed) {
          throw new HttpError(
            409,
            'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
            { code: 'needs_admin_auto_off' },
          );
        }
      }
      const rule = row ? this.ruleByName(row.rule) : null;
      if (row && rule?.responders?.length && row.mode === 'responders') {
        const health = this.store.healthMap ? await this.store.healthMap() : {};
        const owner = claimOwner(rule, responderRow(rule, row), health, this.now());
        const named = responder || owner;
        if (!owner || named !== owner)
          throw new HttpError(409, "mention is not this responder's turn");
      }
      const convKey = turnConversationKey(row);
      if (convKey && this.store.listForSweep) {
        const openTurns = await this.store.listForSweep({
          limit: 100,
          rule: row.rule,
          kinds: ['turn'],
        });
        const head = openTurns.find((candidate) => turnConversationKey(candidate) === convKey);
        if (head && head.postId !== row.postId) {
          throw new HttpError(409, 'an earlier turn in this conversation is still open');
        }
      }
    }
    let handledRow = null;
    if (action === 'handled') {
      handledRow = await this.store.locate({ id: args.id || '', postId: args.postId || '' });
      const row = handledRow;
      if (row?.kind === 'routine' && row.routine === 'project-driver' && row.status !== 'handled') {
        if (row.status !== 'pending' && row.ackedBy !== actorOf(principal))
          throw new HttpError(409, 'mention is not claimed by this actor');
        if (!this.driverCoverage)
          throw new HttpError(503, 'project-driver coverage check is unavailable');
        await this.driverCoverage.verify(row);
      }
      if (row && this.driverQuestions && row.status !== 'handled') {
        if (row.ackedBy !== actorOf(principal) || row.status !== 'acked') {
          // Unclaimed ordinary rows retain their existing ack semantics.
          if (row.kind === 'routine' && row.routine === 'project-driver')
            throw new HttpError(409, 'driver work is not claimed by this actor');
        } else await this.driverQuestions.verifyWork(row);
      }
    }
    const result = await this.store.ack({
      id: args.id || '',
      postId: args.postId || '',
      action,
      actor: actorOf(principal),
      responder,
    });
    if (result.status === 'missing') throw new HttpError(404, 'mention not found');
    if (!result.ok) throw new HttpError(409, 'mention already handled');
    await this.record(principal, 'mention.queue.acked', result.postId, {
      id: result.id,
      postId: result.postId,
      action,
      status: result.status,
      responder: result.responder || responder || null,
    });
    if (action === 'ack' && !result.reused) {
      await this.record(principal, 'mention.claimed', result.postId, {
        postId: result.postId,
        responder: result.responder || responder || null,
      });
      const row = this.store.get ? await this.store.get(result.postId) : null;
      if (row?.kind !== 'turn') await this.reactToClaim(row);
    }
    if (isRoutinePostId(result.postId) && (action === 'handled' || !result.reused)) {
      const row = this.store.get ? await this.store.get(result.postId) : null;
      await this.record(
        principal,
        action === 'handled' ? 'routine.finished' : 'routine.claimed',
        result.postId,
        {
          routine: row?.routine || null,
          runId: row?.runId || null,
          slot: row?.slot || null,
          responder: result.responder || responder || null,
        },
      );
    }
    if (action === 'handled' && result.ok && this.driverSlots && driverSlotWork(handledRow)) {
      try {
        await this.driverSlots.accept(handledRow);
      } catch (err) {
        log.warn('project driver slot accept failed', {
          postId: result.postId,
          error: err.message,
        });
      }
    }
    if (action === 'handled' && result.ok && this.assistantSessions) {
      await this.assistantSessions.revokeForRow(result.id, 'handled');
    }
    return {
      id: result.id,
      postId: result.postId,
      status: result.status,
      action,
      responder: result.responder || responder || null,
      ...(result.requestId ? { requestId: result.requestId } : {}),
    };
  }

  waitMention(row, responder) {
    const provider = normalizeQueueProvider(row.provider);
    const kind = row.kind || 'mention';
    const turnSession =
      kind === 'turn' ? sanitizeTurnSessionContext(capsOf(row.caps)?.turnSession) : null;
    return {
      ...(row.id != null ? { id: row.id } : {}),
      postId: row.postId,
      provider,
      ...(row.tenantId ? { tenantId: row.tenantId } : {}),
      ...(row.teamId ? { teamId: row.teamId } : {}),
      rootId: row.rootId,
      channelId: row.channelId,
      channelName: row.channelName,
      ...(row.conversationId ? { conversationId: row.conversationId } : {}),
      ...(row.messageId ? { messageId: row.messageId } : {}),
      ...(row.replyToId ? { replyToId: row.replyToId } : {}),
      rule: row.rule,
      mention: row.mention,
      responder,
      receivedAt: row.receivedAt,
      ...workFields(row),
      ...(kind === 'turn' ? { maxTurnSeconds: this.maxTurnSeconds() } : {}),
      ...(turnSession ? { turnSession } : {}),
    };
  }

  async wait(principal, query) {
    try {
      this.assertCaller(principal, 'mentions:read');
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 403) throw err;
      this.assertCaller(principal, 'mentions:wait');
    }
    const rawKinds = query.get('kinds');
    const parsedKinds = rawKinds == null ? [...DEFAULT_WAIT_KINDS] : rawKinds.split(',');
    if (!parsedKinds.length || parsedKinds.some((kind) => !WORK_KINDS.includes(kind)))
      throw new HttpError(400, `kinds must list ${WORK_KINDS.join(', ')}`);
    const kinds = [...new Set(parsedKinds)];
    const cap = this.config.queue?.maxWaitSeconds ?? 25;
    const requested = Number(query.get('timeout') || '0');
    const waitSeconds = Math.min(Math.max(0, Number.isFinite(requested) ? requested : 0), cap);
    const responder = this.responderFilter(principal, query.get('responder') || '');
    if (!responder) throw new HttpError(400, 'responder is required');
    const rule = query.get('rule') || '';
    if (rule && !FILTER_RULE_RE.test(rule)) throw new HttpError(400, 'rule must be a short slug');
    const excludePostIds = parseExcludePostIds(query);
    const deadline = this.now() + waitSeconds * 1000;
    const actor = actorOf(principal);
    const releasedOnce = new Set();
    for (;;) {
      await this.store.retain(this.config.queue?.retentionHours);
      const mentions = (await this.visible(rule, responder, kinds)).filter((row) =>
        kinds.includes(row.kind || 'mention'),
      );
      const mine = mentions.find(
        (row) =>
          row.status === 'waking' &&
          row.responder === responder &&
          row.ackedBy === actor &&
          !realReplyId(row) &&
          !excludePostIds.has(row.postId),
      );
      if (mine) {
        const until = Date.parse(mine.wakingUntil || '');
        if (!Number.isFinite(until) || until > this.now()) {
          return { mentions: [this.waitMention(mine, responder)] };
        }
        // The previous launch ended without a reply. Release once. Do not reserve again.
        if (!releasedOnce.has(mine.postId) && this.store.failHold) {
          releasedOnce.add(mine.postId);
          const released = await this.store.failHold(mine.postId, responder, {
            reason: 'wake_expired',
            category: 'wake_expired',
          });
          if (released?.ok && !released.reused) {
            await this.record(principal, 'mention.released', mine.postId, {
              postId: mine.postId,
              responder,
              reason: 'wake expired before a reply',
              category: 'wake_expired',
            });
          }
          continue;
        }
      }
      if (this.store.reserve) {
        const until = new Date(this.now() + DEFAULT_WAKE_SECONDS * 1000).toISOString();
        for (const hit of mentions) {
          if (hit.status !== 'pending' || excludePostIds.has(hit.postId)) continue;
          const reserved = await this.store.reserve(hit.postId, responder, actor, until);
          if (reserved.ok) {
            if (!reserved.reused) {
              await this.record(principal, 'mention.claimed', hit.postId, {
                postId: hit.postId,
                responder,
                reserved: true,
              });
            }
            return { mentions: [this.waitMention(hit, responder)] };
          }
        }
      }
      if (this.now() >= deadline) return { mentions: [] };
      const pause = Math.min(250, deadline - this.now());
      if (!Number.isFinite(pause) || pause <= 0) return { mentions: [] };
      await this.sleep(pause);
    }
  }

  async heartbeat(principal, body) {
    try {
      this.assertCaller(principal, 'mentions:read');
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 403) throw err;
      this.assertCaller(principal, 'mentions:wait');
    }
    const name = typeof body?.responder === 'string' ? body.responder.trim() : '';
    if (!RULE_RE.test(name)) throw new HttpError(400, 'responder must be a short slug');
    this.responderFilter(principal, name);
    const status = body?.status;
    if (status !== 'up' && status !== 'down' && status !== 'quota')
      throw new HttpError(400, 'status must be up, down, or quota');
    const reportedAt = new Date(this.now()).toISOString();
    if (!this.store.setHealth)
      throw new HttpError(503, 'mention responder health is not configured');
    await this.store.setHealth(name, status, reportedAt, null);
    await this.record(principal, 'mention.heartbeat', name, { responder: name, status });
    return { responder: name, status };
  }

  async beginReply(principal, args) {
    if (!this.store.beginReply) return;
    await this.reapClaims();
    const responder = this.responderFilter(principal, args.responder || '');
    const lookupPostId = args.eventId || args.postId || '';
    if (lookupPostId) {
      const candidate = this.store.locate
        ? await this.store.locate({ postId: lookupPostId })
        : this.store.get
          ? await this.store.get(lookupPostId)
          : null;
      if (candidate) {
        const autoCheck = await this.checkNeedsAdminAutoRow(candidate, principal);
        if (!autoCheck.allowed) {
          throw new HttpError(
            409,
            'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
            { code: 'needs_admin_auto_off' },
          );
        }
      }
    }
    const result = await this.store.beginReply(args.postId, responder, {
      cardId: args.cardId,
      eventId: args.eventId,
      strict: Boolean(args.strict),
      actor: args.actor || actorOf(principal),
    });
    if (!result.ok) {
      if (result.status === 'responder') throw new HttpError(400, 'responder is required');
      throw new HttpError(
        409,
        result.status === 'replied'
          ? 'mention already replied'
          : 'mention is not claimed by this responder',
      );
    }
    if (result.postId) {
      const matched = this.store.get ? await this.store.get(result.postId) : null;
      if (matched) {
        const autoCheck = await this.checkNeedsAdminAutoRow(matched, principal);
        if (!autoCheck.allowed) {
          if (this.store.cancelReply) await this.store.cancelReply(result.postId);
          throw new HttpError(
            409,
            'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
            { code: 'needs_admin_auto_off' },
          );
        }
      }
      args.queuePostId = result.postId;
    }
    args.replyHeld = !result.skipped;
  }

  async finishReply(principal, args, replyPostId) {
    if (!this.store.finishReply || !replyPostId) return;
    const postId = args.queuePostId || args.postId;
    const existing = postId && this.store.get ? await this.store.get(postId) : null;
    if (existing) {
      const autoCheck = await this.checkNeedsAdminAutoRow(existing, principal);
      if (!autoCheck.allowed) {
        if (this.store.cancelReply) await this.store.cancelReply(postId);
        throw new HttpError(
          409,
          'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
          { code: 'needs_admin_auto_off' },
        );
      }
    }
    const result = await this.store.finishReply(postId, replyPostId);
    if (result?.ok && result.responder) {
      await this.record(principal, 'mention.replied', postId, {
        postId,
        replyPostId,
        responder: result.responder,
      });
    }
  }

  async cancelReply(args) {
    const postId = args?.queuePostId || args?.postId;
    if (this.store.cancelReply && postId) await this.store.cancelReply(postId);
  }

  /** Drop a responders hold after the reply itself failed, so the other responder can take it. */
  async failReply(principal, args) {
    if (!args?.replyHeld || !this.store.failHold) return;
    const postId = args.queuePostId || args.postId;
    const responder = typeof args.responder === 'string' ? args.responder : '';
    if (!postId || !responder) return;
    const result = await this.store.failHold(postId, responder, {
      reason: 'reply_failed',
      category: 'reply_failed',
    });
    if (result?.ok && !result.reused) {
      await this.record(principal, 'mention.released', postId, {
        postId,
        responder,
        reason: 'reply failed',
        category: 'reply_failed',
      });
    }
  }

  /**
   * Refuse a channel root while a mention is still unanswered.
   * The Mattermost caller is often a different actor than the claim holder,
   * so an open mention in the target channel is enough.
   */
  async guardRootPost(principal, { channel, message, username } = {}) {
    if (!this.store.listForSweep) return;
    await this.reapClaims();
    const cutoff = this.now() - (this.config.queue?.rootGuardMaxAgeHours ?? 24) * 3_600_000;
    const rows = await this.store.listForSweep({
      limit: this.config.queue?.maxPending ?? 500,
      since: cutoff,
    });
    // A routine run posts its own roots (the digest, a cleanup list): only mention rows guard root posts.
    const open = rows.filter(
      (row) =>
        (row.kind || 'mention') === 'mention' &&
        Date.parse(row.createdAt || row.receivedAt) >= cutoff &&
        (row.status === 'pending' || row.status === 'waking' || row.status === 'acked'),
    );
    if (!open.length) return;
    const actor = actorOf(principal);
    const bound = boundResponder(principal, this.config.queue?.callers);
    const held = open.some(
      (row) => (row.ackedBy && row.ackedBy === actor) || (bound && row.responder === bound),
    );
    if (held) {
      throw new HttpError(
        409,
        'root post refused: this caller holds an unhandled mention claim; reply in the thread',
      );
    }
    const channelName = typeof channel === 'string' ? channel : '';
    if (channelName && open.some((row) => row.channelName === channelName)) {
      throw new HttpError(
        409,
        'root post refused: an unhandled mention is open in this channel; reply in its thread',
      );
    }
    const text = typeof message === 'string' ? message : '';
    const references = open.some(
      (row) =>
        (row.postId && text.includes(row.postId)) ||
        (row.rootId && row.rootId !== row.postId && text.includes(row.rootId)),
    );
    const mentionsHandle =
      typeof username === 'string' && username && messageMentionsUsername(text, username);
    if (references || mentionsHandle) {
      throw new HttpError(
        409,
        'root post refused: message references an unhandled mention; reply in the thread',
      );
    }
  }

  assertHubAdminHuman(principal) {
    if (
      principal?.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    )
      return;
    throw new HttpError(403, 'mention queue admin is hub-admin only');
  }

  /** Release or reassign a claim. Human hub-admin bound to hub only. */
  async admin(principal, args) {
    if (this.hubChatProvider !== 'mattermost' && !this.config?.assistantQueueEnabled) {
      throw new HttpError(
        409,
        `mention queue is unsupported on this hub (hub chat ${this.hubChatProvider}): mentions of the hub bot reach main through the hub gateway's msteams channel`,
        { code: 'unsupported_on_hub' },
      );
    }
    if (!this.config?.enabled) throw new HttpError(503, 'mention queue is not configured');
    this.assertHubAdminHuman(principal);
    const action = args.action;
    if (action !== 'release' && action !== 'reassign')
      throw new HttpError(400, 'action must be release or reassign');
    if (!args.id && !args.postId) throw new HttpError(400, 'id or postId is required');
    await this.reapClaims();
    if (!this.store.locate || !this.store.adminRelease || !this.store.adminReassign) {
      throw new HttpError(503, 'mention queue admin is not configured');
    }
    const row = await this.store.locate({ id: args.id || '', postId: args.postId || '' });
    if (!row) throw new HttpError(404, 'mention not found');
    if (action === 'release') {
      const result = await this.store.adminRelease({ id: row.id, postId: row.postId });
      if (!result.ok)
        throw new HttpError(
          result.status === 'missing' ? 404 : 409,
          result.status === 'replied' ? 'mention already replied' : 'mention cannot be released',
        );
      if (result.released) {
        await this.record(principal, 'mention.released', result.postId, {
          id: result.id,
          postId: result.postId,
          responder: result.from || null,
          reason: 'admin',
        });
      }
      return {
        id: result.id,
        postId: result.postId,
        status: 'pending',
        action: 'release',
        released: Boolean(result.released),
      };
    }
    const responder = typeof args.responder === 'string' ? args.responder.trim() : '';
    if (!RULE_RE.test(responder)) throw new HttpError(400, 'responder must be a short slug');
    const rule = this.ruleByName(row.rule);
    const known = (rule?.responders || []).some((item) => item.name === responder);
    if (!known) throw new HttpError(400, 'responder is not on this mention rule');
    const result = await this.store.adminReassign({
      id: row.id,
      postId: row.postId,
      responder,
      actor: actorOf(principal),
    });
    if (!result.ok)
      throw new HttpError(
        result.status === 'missing' ? 404 : 409,
        result.status === 'replied' ? 'mention already replied' : 'mention cannot be reassigned',
      );
    await this.record(principal, 'mention.reassigned', result.postId, {
      id: result.id,
      postId: result.postId,
      responder,
      from: row.responder || null,
    });
    return {
      id: result.id,
      postId: result.postId,
      status: result.status,
      action: 'reassign',
      responder,
    };
  }

  /** Best-effort release for the poller when a harness exits without a reply. */
  async release(principal, body) {
    this.assertCaller(principal, 'mentions:ack');
    const postId = typeof body?.postId === 'string' ? body.postId.trim() : '';
    if (!postId) throw new HttpError(400, 'postId is required');
    const responder = this.responderFilter(
      principal,
      typeof body?.responder === 'string' ? body.responder : '',
    );
    if (!responder) throw new HttpError(400, 'responder is required');
    if (body?.defer !== undefined && typeof body.defer !== 'boolean') {
      throw new HttpError(400, 'defer must be a boolean');
    }
    if (body?.defer === true) {
      if (body?.category !== undefined || body?.reason !== undefined) {
        throw new HttpError(400, 'defer release cannot specify category or reason');
      }
      if (!this.store.deferHold) throw new HttpError(503, 'mention defer is not configured');
      const result = await this.store.deferHold(postId, responder);
      if (result.status === 'missing') throw new HttpError(404, 'mention not found');
      if (!result.ok) {
        throw new HttpError(
          409,
          result.status === 'replied'
            ? 'mention already replied'
            : 'mention waking hold is not active for this responder',
        );
      }
      if (!result.reused) {
        if (this.assistantSessions && result.id) {
          await this.assistantSessions.revokeForRow(result.id, 'deferred');
        } else if (this.assistantSessions && this.store.locate) {
          const releasedRow = await this.store.locate({ postId: result.postId });
          if (releasedRow?.id)
            await this.assistantSessions.revokeForRow(releasedRow.id, 'deferred');
        }
        await this.record(principal, 'mention.released', result.postId, {
          postId: result.postId,
          responder,
          deferred: true,
        });
      }
      return { postId: result.postId, status: 'pending', released: !result.reused, deferred: true };
    }
    const category = parseReleaseCategory(body?.category, 'category');
    const reason = parseReleaseCategory(body?.reason, 'reason');
    if (!this.store.failHold) throw new HttpError(503, 'mention release is not configured');
    const result = await this.store.failHold(postId, responder, {
      reason: reason || category || 'responder_failed',
      category,
    });
    if (result.status === 'missing') throw new HttpError(404, 'mention not found');
    if (!result.ok) {
      throw new HttpError(
        409,
        result.status === 'replied'
          ? 'mention already replied'
          : 'mention is not claimed by this responder',
      );
    }
    if (!result.reused) {
      if (this.assistantSessions && result.id) {
        await this.assistantSessions.revokeForRow(result.id, 'released');
      } else if (this.assistantSessions && this.store.locate) {
        const releasedRow = await this.store.locate({ postId: result.postId });
        if (releasedRow?.id) await this.assistantSessions.revokeForRow(releasedRow.id, 'released');
      }
      await this.record(principal, 'mention.released', result.postId, {
        postId: result.postId,
        responder,
        reason: 'responder released',
        ...(category ? { category } : {}),
        ...(reason || category ? { failureReason: reason || category } : {}),
      });
    }
    return {
      ok: true,
      postId: result.postId,
      responder,
      released: !result.reused,
      ...(category ? { category } : {}),
    };
  }

  /** Holder-only read of a claimed turn (or Mattermost mention) as axle.assistant.turn.v1. */
  async getTurn(principal, args) {
    this.assertCaller(principal, 'mentions:read');
    const responder = this.responderFilter(principal, args.responder || '');
    await this.reapClaims();
    const locate = this.store.locateFull
      ? (q) => this.store.locateFull(q)
      : (q) => this.store.locate(q);
    const row = await locate({ id: args.id || '', postId: args.postId || '' });
    if (!row) throw new HttpError(404, 'turn not found');
    const autoCheck = await this.checkNeedsAdminAutoRow(row, principal);
    if (!autoCheck.allowed) {
      throw new HttpError(
        409,
        'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
        { code: 'needs_admin_auto_off' },
      );
    }
    await this.assertRestrictedRow(
      principal,
      { id: args.id || '', postId: args.postId || '' },
      row,
    );
    const kind = row.kind || 'mention';
    if (kind !== 'turn' && kind !== 'mention')
      throw new HttpError(400, 'row is not a chat turn or mention');
    if (row.status !== 'acked') throw new HttpError(409, 'turn is not claimed by this responder');
    if (row.responder) {
      if (!responder || responder !== row.responder)
        throw new HttpError(409, 'turn is not claimed by this responder');
    } else if (row.ackedBy !== actorOf(principal)) {
      throw new HttpError(409, 'turn is not claimed by this responder');
    }
    const hubAdminPolicyPrincipal =
      kind === 'turn' ? await this.resolveHubAdminPolicyPrincipal() : undefined;
    const envelope = envelopeFromRow(row, { hubAdminPolicyPrincipal });
    if (
      kind === 'turn' &&
      envelope?.actor?.matchesHubAdminPrincipal === true &&
      this.isAssistantAccountPrincipal(envelope.actor.principal)
    ) {
      envelope.actor.matchesHubAdminPrincipal = false;
    }
    if (
      kind === 'mention' &&
      normalizeQueueProvider(row.provider) === 'mattermost' &&
      !isControlApiRequestRow(row)
    ) {
      await this.projectMattermostMention(row, envelope);
    }
    await this.record(principal, 'assistant.turn.read', row.postId, {
      id: row.id,
      turnId: row.id,
      postId: row.postId,
      door: envelope.door,
      kind,
      responder: row.responder || responder || null,
    });
    return envelope;
  }

  /**
   * Append a bounded, rate-limited non-terminal progress update on a claimed turn or mention.
   * Holder-only; refreshes claim liveness (ackedAt) without closing the turn or consuming the reply slot.
   * Progress text is never written to audit records.
   */
  async progressTurn(principal, args, { strictLength = true } = {}) {
    this.assertCaller(principal, 'mentions:ack');
    const id = typeof args?.id === 'string' ? args.id.trim() : '';
    const postId = typeof args?.postId === 'string' ? args.postId.trim() : '';
    if (!id && !postId) throw new HttpError(400, 'id or postId is required');
    if (typeof args?.text !== 'string') throw new HttpError(400, 'text must be a string');
    if (strictLength && args.text.length > ASSISTANT_PROGRESS_MAX_CHARS) {
      throw new HttpError(400, `text exceeds ${ASSISTANT_PROGRESS_MAX_CHARS} characters`);
    }
    const cleanText = sanitizeProgressText(args.text, ASSISTANT_PROGRESS_MAX_CHARS);
    if (!cleanText) throw new HttpError(400, 'text is required');
    const looksLikeSessionNotice = isSessionNoticeText(cleanText);
    const trustedSessionNoticeCaller =
      isPollerAssistantPrincipal(principal) ||
      (principal?.kind === 'service-account' && principal?.binding === 'hub') ||
      (principal?.kind === 'human' && principal?.role === 'hub-admin');
    if (looksLikeSessionNotice && !trustedSessionNoticeCaller) {
      throw new HttpError(400, 'restricted session cannot emit session notices');
    }
    const isSessionNotice =
      trustedSessionNoticeCaller && cleanText.startsWith(SESSION_NOTICE_PREFIX);
    const responder = this.responderFilter(
      principal,
      typeof args?.responder === 'string' ? args.responder.trim() : '',
    );
    await this.reapClaims();
    const locate = this.store.locateFull
      ? (q) => this.store.locateFull(q)
      : (q) => this.store.locate(q);
    const row = await locate({ id, postId });
    if (!row) throw new HttpError(404, 'turn not found');
    const autoCheck = await this.checkNeedsAdminAutoRow(row, principal);
    if (!autoCheck.allowed) {
      throw new HttpError(
        409,
        'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
        { code: 'needs_admin_auto_off' },
      );
    }
    await this.assertRestrictedRow(principal, { id, postId }, row);
    const kind = row.kind || 'mention';
    if (kind !== 'turn' && kind !== 'mention')
      throw new HttpError(400, 'row is not a chat turn or mention');
    if (kind === 'mention' && isControlApiRequestRow(row)) {
      throw new HttpError(
        409,
        'control-api/requests wakes do not have a chat thread; record the outcome with requests_comment, requests_applied, or requests_close and mark the row handled with mention_queue_ack',
      );
    }
    if (realReplyId(row) || row.status === 'handled')
      throw new HttpError(409, 'mention already replied');
    if (row.status !== 'acked' && row.status !== 'waking')
      throw new HttpError(409, 'turn is not claimed by this responder');
    const actor = actorOf(principal);
    if (row.responder) {
      if (!responder || responder !== row.responder)
        throw new HttpError(409, 'turn is not claimed by this responder');
    } else if (row.ackedBy !== actor) {
      throw new HttpError(409, 'turn is not claimed by this responder');
    }
    const door = kind === 'turn' ? row.door || '' : 'mattermost';
    const adapter = this.adapterFor(door);
    const activeResponder = row.responder || responder || null;
    const textBytes = Buffer.byteLength(cleanText, 'utf8');
    const supportsProgress = Boolean(
      adapter?.capabilities?.progress ?? row.envelope?.capabilities?.progress,
    );
    if (!supportsProgress) {
      await this.record(principal, 'assistant.turn.progress', row.postId, {
        id: row.id,
        turnId: row.id,
        postId: row.postId,
        door,
        kind,
        responder: activeResponder,
        delivered: false,
        textBytes,
      });
      return {
        id: row.id,
        turnId: row.id,
        postId: row.postId,
        class: 'progress',
        delivered: false,
        dropped: true,
        status: row.status,
        responder: activeResponder,
      };
    }
    const minIntervalMs =
      this.config?.queue?.progressMinIntervalMs ?? ASSISTANT_PROGRESS_MIN_INTERVAL_MS;
    const maxUpdates = this.config?.queue?.progressMaxUpdates ?? ASSISTANT_PROGRESS_MAX_UPDATES;
    const ringSize = this.config?.queue?.progressRingSize ?? ASSISTANT_PROGRESS_RING_SIZE;
    let recorded = { ok: true, seq: 1, at: new Date(this.now()).toISOString(), count: 1 };
    if (this.store.recordProgress) {
      recorded = await this.store.recordProgress(row.postId, cleanText, {
        responder: activeResponder || '',
        actor,
        now: this.now(),
        maxTurnMs: this.maxTurnSeconds() * 1000,
        minIntervalMs,
        maxUpdates,
        ringSize,
        isSessionNotice,
      });
      if (!recorded?.ok) {
        if (recorded?.status === 'rate_limited') {
          throw new HttpError(
            429,
            recorded.reason === 'max_session_notices'
              ? 'session notice cap reached for this turn'
              : recorded.reason === 'max_updates'
                ? 'progress update cap reached for this turn'
                : 'progress updates are rate-limited',
            { reason: recorded.reason || 'rate_limited' },
          );
        }
        if (recorded?.status === 'expired_turn') {
          throw new HttpError(409, 'turn exceeded maxTurnSeconds');
        }
        if (recorded?.status === 'replied') {
          throw new HttpError(409, 'mention already replied');
        }
        throw new HttpError(409, 'turn is not claimed by this responder');
      }
    }
    if (typeof adapter?.deliver === 'function') {
      await adapter.deliver({
        class: 'progress',
        row,
        text: cleanText,
        responder: activeResponder,
        principal,
      });
    }
    await this.record(principal, 'assistant.turn.progress', row.postId, {
      id: row.id,
      turnId: row.id,
      postId: row.postId,
      door,
      kind,
      responder: activeResponder,
      delivered: true,
      seq: recorded.seq,
      count: recorded.count,
      textBytes,
    });
    return {
      id: row.id,
      turnId: row.id,
      postId: row.postId,
      class: 'progress',
      delivered: true,
      seq: recorded.seq,
      at: recorded.at,
      status: row.status,
      responder: activeResponder,
    };
  }

  /** Deliver a progress status update or the single terminal reply for a claimed row. */
  async replyTurn(principal, args) {
    const replyClass = args.class || 'terminal';
    if (replyClass === 'progress') {
      return this.progressTurn(principal, args, { strictLength: false });
    }
    this.assertCaller(principal, 'mentions:ack');
    const responder = this.responderFilter(principal, args.responder || '');
    await this.reapClaims();
    const locate = this.store.locateFull
      ? (q) => this.store.locateFull(q)
      : (q) => this.store.locate(q);
    const row = await locate({ id: args.id || '', postId: args.postId || '' });
    if (!row) throw new HttpError(404, 'turn not found');
    const autoCheck = await this.checkNeedsAdminAutoRow(row, principal);
    if (!autoCheck.allowed) {
      throw new HttpError(
        409,
        'Needs Admin Auto mode is off; item held for explicit human hub admin approval',
        { code: 'needs_admin_auto_off' },
      );
    }
    await this.assertRestrictedRow(
      principal,
      { id: args.id || '', postId: args.postId || '' },
      row,
    );
    const kind = row.kind || 'mention';
    if (kind !== 'turn' && kind !== 'mention')
      throw new HttpError(400, 'row is not a chat turn or mention');
    if (kind === 'mention' && isControlApiRequestRow(row)) {
      throw new HttpError(
        409,
        'control-api/requests wakes do not have a chat thread; record the outcome with requests_comment, requests_applied, or requests_close and mark the row handled with mention_queue_ack',
      );
    }
    const door = kind === 'turn' ? row.door || '' : 'mattermost';
    const adapter = this.adapterFor(door);
    const activeResponder = row.responder || responder || null;
    const textBytes = Buffer.byteLength(args.text, 'utf8');

    const replyArgs = {
      postId: row.postId,
      responder,
      strict: true,
      actor: actorOf(principal),
    };
    await this.beginReply(principal, replyArgs);
    let replyPostId = '';
    let delivery = 'pull';
    try {
      if (typeof adapter?.deliver === 'function') {
        const sent = await adapter.deliver({
          class: 'terminal',
          row,
          text: args.text,
          responder: activeResponder,
          principal,
        });
        replyPostId = String(sent?.replyPostId || sent?.postId || `reply:${row.id}`);
        delivery = 'push';
        await this.store.finishAssistantReply(row.postId, {
          replyPostId,
          replyBody: null,
          replyState: 'delivered',
          closedReason: 'replied',
        });
      } else if (kind === 'mention') {
        if (this.hubChatProvider !== 'mattermost') {
          throw new HttpError(
            409,
            `mattermost reply is unsupported on this hub (hub chat ${this.hubChatProvider})`,
            { code: 'unsupported_on_hub' },
          );
        }
        const token = this.reactionToken();
        if (!this.mattermost?.url || !token)
          throw new HttpError(503, 'mattermost reply is not configured');
        const posted = await mattermostCall({
          url: this.mattermost.url,
          token,
          method: 'POST',
          path: '/posts',
          body: {
            channel_id: row.channelId,
            root_id: row.rootId || row.postId,
            message: args.text,
          },
          fetchImpl: this.fetchImpl,
        });
        if (!posted.ok || !posted.body?.id)
          throw new HttpError(502, posted.reason || 'mattermost reply failed');
        replyPostId = String(posted.body.id);
        delivery = 'push';
        await this.store.finishAssistantReply(row.postId, {
          replyPostId,
          replyBody: null,
          replyState: 'delivered',
          closedReason: 'replied',
        });
      } else {
        replyPostId = `reply:${row.id}`;
        delivery = 'pull';
        await this.store.finishAssistantReply(row.postId, {
          replyPostId,
          replyBody: args.text,
          replyState: 'stored',
          closedReason: 'replied',
        });
      }
    } catch (err) {
      await this.cancelReply(replyArgs);
      throw err;
    }
    if (activeResponder) {
      await this.record(principal, 'mention.replied', row.postId, {
        postId: row.postId,
        replyPostId,
        responder: activeResponder,
      });
    }
    await this.record(principal, 'assistant.turn.replied', row.postId, {
      id: row.id,
      turnId: row.id,
      postId: row.postId,
      door,
      kind,
      responder: activeResponder,
      replyPostId,
      delivery,
      textBytes,
    });
    if (this.assistantSessions) {
      await this.assistantSessions.revokeForRow(row.id, 'replied');
    }
    return {
      id: row.id,
      turnId: row.id,
      postId: row.postId,
      status: 'handled',
      class: 'terminal',
      delivery,
      replyPostId,
      responder: activeResponder,
    };
  }

  /**
   * Claimant-only `mention_verify` (AX3, PRD hub-admin-assistant-kit 9.4, A2):
   * re-fetches raw provider metadata server-side, verifies live hub-admin membership
   * via `chatIdentities`, and returns `{ rowId, postId, authorIsHubAdmin, edited, deleted, approve }`.
   */
  async verify(principal, args) {
    this.assertCaller(principal, 'mentions:read');
    const rowIdArg = args.rowId || args.id || '';
    const postIdArg = args.postId || '';
    const responder = this.responderFilter(principal, args.responder || '');
    await this.reapClaims();
    const locate = this.store.locateFull
      ? (q) => this.store.locateFull(q)
      : (q) => this.store.locate(q);
    const row = await locate({ id: rowIdArg, postId: postIdArg });
    if (!row) throw new HttpError(404, 'mention row not found');
    await this.assertRestrictedRow(principal, { id: rowIdArg, postId: postIdArg }, row);
    if (row.status !== 'acked' && row.status !== 'waking') {
      throw new HttpError(403, 'mention_verify is restricted to the active claim holder');
    }
    if (row.responder) {
      if (!responder || responder !== row.responder) {
        throw new HttpError(403, 'mention_verify is restricted to the active claim holder');
      }
    } else if (row.ackedBy !== actorOf(principal)) {
      throw new HttpError(403, 'mention_verify is restricted to the active claim holder');
    }

    const kind = row.kind || 'mention';
    if (kind === 'turn') {
      const envelope = envelopeFromRow(row);
      const actorPrincipal = envelope?.actor?.principal || '';
      const actorEmail = parseHumanActorEmail(actorPrincipal);
      const subject = String(row.userId || '').trim();
      const isAssistantAccount = this.isAssistantAccountPrincipal(actorPrincipal);
      let authorIsHubAdmin = false;
      if (actorEmail && subject && !isAssistantAccount) {
        if (this.chatIdentities?.directory?.isHubAdminSubject) {
          try {
            const authz = await this.chatIdentities.directory.isHubAdminSubject(subject);
            authorIsHubAdmin = Boolean(authz?.ok);
          } catch {
            authorIsHubAdmin = false;
          }
        } else {
          // Turn rows are only created by AssistantTurns.createTurn after OidcVerifier
          // verifies a hub-realm hub-admins JWT with MFA and verified email.
          authorIsHubAdmin = true;
        }
      }
      const policyPrincipal = await this.resolveHubAdminPolicyPrincipal();
      const matchesHubAdminPrincipal =
        policyPrincipal === undefined
          ? undefined
          : authorIsHubAdmin && humanPrincipalMatchesPolicy(actorPrincipal, policyPrincipal);
      const ruleCfg = (this.config?.rules || []).find((item) => item.name === row.rule);
      const approveEnabled = ruleCfg ? ruleCfg.approveGrammar !== false : true;
      const approve =
        approveEnabled && authorIsHubAdmin ? parseApproveGrammar(envelope?.text || '') : null;
      return {
        rowId: row.id,
        postId: row.postId,
        authorIsHubAdmin,
        actorPrincipal,
        actorEmail: actorEmail || '',
        ...(matchesHubAdminPrincipal !== undefined ? { matchesHubAdminPrincipal } : {}),
        edited: false,
        deleted: false,
        approve,
      };
    }

    if (isControlApiRequestRow(row) || kind === 'issue.watch' || kind === 'plan.finished') {
      const requestId = rowRequestId(row);
      return {
        rowId: row.id,
        postId: row.postId,
        ...(requestId ? { requestId } : {}),
        authorIsHubAdmin: false,
        edited: false,
        deleted: false,
        approve: null,
      };
    }

    const provider = normalizeQueueProvider(row.provider);
    let rawPost = null;
    if (this.fetchRawPost) {
      rawPost = await this.fetchRawPost(row);
    } else if (
      provider === 'mattermost' &&
      this.mattermost?.url &&
      this.mattermost?.token &&
      row.postId
    ) {
      const res = await mattermostCall({
        url: this.mattermost.url,
        token: this.mattermost.token,
        method: 'GET',
        path: `/posts/${encodeURIComponent(row.postId)}`,
        fetchImpl: this.fetchImpl,
      });
      rawPost = res.ok ? res.body : null;
    }

    const deleted = Boolean(
      !rawPost || rawPost.deleted === true || Number(rawPost.delete_at || 0) > 0,
    );
    const edited = Boolean(
      rawPost && (rawPost.edited === true || Number(rawPost.edit_at || 0) > 0),
    );
    const rawProps = rawPost?.props && typeof rawPost.props === 'object' ? rawPost.props : {};
    const fromBotOrWebhook = Boolean(
      rawPost?.fromApplication === true ||
        rawProps.from_bot === true ||
        rawProps.from_bot === 'true' ||
        rawProps.from_webhook === true ||
        rawProps.from_webhook === 'true',
    );
    const providerUserId = String(
      rawPost?.authorProviderUserId || rawPost?.user_id || row.userId || '',
    ).trim();
    let authorIsHubAdmin = false;
    if (!deleted && !fromBotOrWebhook && providerUserId && this.chatIdentities) {
      const authz = await this.chatIdentities.resolveHubAdminAuthor({
        provider,
        providerUserId,
        tenantId: row.tenantId || '',
      });
      authorIsHubAdmin = Boolean(authz?.ok);
    }
    const ruleCfg = (this.config?.rules || []).find((item) => item.name === row.rule);
    const approveEnabled = ruleCfg ? ruleCfg.approveGrammar !== false : true;
    const message =
      typeof rawPost?.message === 'string'
        ? rawPost.message
        : typeof rawPost?.text === 'string'
          ? rawPost.text
          : '';
    const approve =
      approveEnabled && !deleted && !edited && authorIsHubAdmin
        ? parseApproveGrammar(message)
        : null;
    return {
      rowId: row.id,
      postId: row.postId,
      authorIsHubAdmin,
      edited,
      deleted,
      approve,
    };
  }

  async call(principal, body) {
    const name = body?.name;
    const tool = mentionQueueTool(name);
    if (!tool) throw new HttpError(400, 'unknown mention queue tool');
    if (isRestrictedAssistantPrincipal(principal) && !ASSISTANT_MENTION_TOOLS.includes(name)) {
      throw new HttpError(403, `assistant restricted tier cannot call ${name}`);
    }
    const raw = body?.arguments && typeof body.arguments === 'object' ? body.arguments : {};
    let args = raw;
    try {
      args = assertMentionQueueArguments(name, raw);
      if (name === 'mention_queue_list') return await this.list(principal, args);
      if (name === 'mention_queue_ack') return await this.ack(principal, args);
      if (name === 'mention_queue_admin') return await this.admin(principal, args);
      if (name === 'mention_responder_heartbeat') return await this.heartbeat(principal, args);
      if (name === 'assistant_turn_get') return await this.getTurn(principal, args);
      if (name === 'assistant_reply') return await this.replyTurn(principal, args);
      if (name === 'assistant_progress') return await this.progressTurn(principal, args);
      if (name === 'mention_verify') return await this.verify(principal, args);
      throw new HttpError(400, 'unknown mention queue tool');
    } catch (err) {
      const message = String(err?.message || 'mention queue call failed').slice(0, 400);
      const target = queueAuditTarget(args);
      await this.record(
        principal,
        'mention.queue.error',
        target.postId || target.id || (typeof name === 'string' ? name : 'mention-queue'),
        {
          tool: typeof name === 'string' ? name : '',
          error: message,
          ...target,
        },
      );
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err.message);
    }
  }
}
