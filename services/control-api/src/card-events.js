// Shared card wake contract. Card data never becomes instructions or chat text.
import { createHash, randomUUID } from 'node:crypto';
import { normalizeRequestId } from './mention-queue-contract.js';

export const ASSISTANT_RULE = 'hub-admin-assistant';
// card.needs_admin plus each card.* event cardEventRow is called with.
// Originless rows of these types may deliver one ops-channel root while claimed.
export const OPS_POST_EVENTS = new Set([
  'card.needs_admin',
  'card.report',
  'card.comment',
  'card.mention',
  'card.stall',
  'card.no-report',
  'card.review-wait',
  'card.issue',
  'card.followup',
]);
export const assistantOwned = (card) =>
  String(card?.state?.owner_type || '')
    .trim()
    .toLowerCase() === 'assistant';

const QUALIFIED_ORIGIN_RE = /^thread:(mattermost|teams):([^\s]{4,256})$/;
const LEGACY_ORIGIN_RE = /^thread:([a-z0-9]{8,32})$/;

/**
 * Parse a card's STATE origin (PRD hub-admin-assistant-kit 9.3, AX4):
 * accepts both the new provider-qualified `thread:<provider>:<qualified root>` form
 * and the legacy Mattermost `thread:<rootId>` form.
 */
export function cardOrigin(card) {
  const raw = String(card?.state?.origin || '').trim();
  const qualified = QUALIFIED_ORIGIN_RE.exec(raw);
  if (qualified) return { provider: qualified[1], rootId: qualified[2] };
  const legacy = LEGACY_ORIGIN_RE.exec(raw);
  if (legacy) return { rootId: legacy[1] };
  return null;
}

/** Emit provider-qualified card STATE origin `thread:<provider>:<qualified root>` (AX4). */
export function formatCardOrigin(rootId, provider = 'mattermost') {
  const cleanProvider = provider === 'teams' ? 'teams' : 'mattermost';
  const cleanRoot = String(rootId || '').trim();
  if (!cleanRoot) return '';
  return `thread:${cleanProvider}:${cleanRoot}`;
}

/**
 * Deterministic provider-qualified dedupe key for queue rows (AX4, PRD 9.3).
 * Mattermost keeps its bare post id for full backward compatibility; Teams namespaces
 * by tenantId, conversationId, and messageId into `teams:<24-hex>`.
 */
export function providerDedupeKey({
  provider = 'mattermost',
  tenantId = '',
  teamId = '',
  channelId = '',
  conversationId = '',
  messageId = '',
} = {}) {
  const msg = String(messageId || '').trim();
  if (provider !== 'teams') return msg;
  const seed = [
    'teams',
    String(tenantId || '').trim(),
    String(teamId || '').trim(),
    String(channelId || '').trim(),
    String(conversationId || '').trim(),
    msg,
  ].join('|');
  return `teams:${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
}

export function cardEventRow({
  card,
  boardId,
  commentId,
  event,
  rule,
  at,
  provider = '',
  now = Date.now(),
}) {
  const postId = `event:${createHash('sha256').update(`${card.id}|${commentId}|${event}`).digest('hex').slice(0, 24)}`;
  const origin = cardOrigin(card);
  const resolvedProvider = origin?.provider || (provider === 'teams' ? 'teams' : 'mattermost');
  return {
    id: randomUUID(),
    postId,
    provider: resolvedProvider,
    rule: ASSISTANT_RULE,
    mention: ASSISTANT_RULE,
    rootId: origin?.rootId || postId,
    rootResolved: Boolean(origin),
    channelId: 'planka',
    channelName: '',
    userId: 'control-api',
    userName: 'card-watchdog',
    text: '',
    textTruncated: false,
    createdAt: at || new Date(now).toISOString(),
    mode: 'responders',
    kind: 'event',
    caps: {
      cardId: String(card.id),
      boardId,
      commentId,
      event,
      rule,
      origin,
      merged: 1,
      eventIds: [postId],
      reason: event === 'card.report' ? 'REPORT' : 'stale',
    },
  };
}
export function eventFields(row) {
  const caps = typeof row?.caps === 'string' ? JSON.parse(row.caps) : row?.caps || {};
  const fallbackOrigin = row.rootResolved
    ? { provider: row.provider === 'teams' ? 'teams' : 'mattermost', rootId: row.rootId }
    : null;
  const fields = {
    eventId: row.postId || row.post_id,
    cardId: caps.cardId || null,
    boardId: caps.boardId || null,
    commentId: caps.commentId || null,
    event: caps.event || (caps.reason === 'REPORT' ? 'card.report' : 'card.stall'),
    rule: caps.rule || row.rule,
    origin: caps.origin ?? fallbackOrigin,
    merged: caps.merged || 1,
    reason: caps.reason || null,
  };
  // Agent heartbeat rows carry identifiers only. Card rows leave these off.
  if (caps.slug) fields.slug = caps.slug;
  if (caps.agent) fields.agent = caps.agent;
  if (caps.incidentId) fields.incidentId = caps.incidentId;
  if (caps.code) fields.code = caps.code;
  const requestId = normalizeRequestId(caps.requestId);
  if (requestId) fields.requestId = requestId;
  return fields;
}
