import { createHash, randomUUID } from 'node:crypto';
import { HttpError } from '../http.js';
import { isControlApiRequestRow, normalizeRequestId } from '../mention-queue-contract.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');

export const MATTERMOST_CAPABILITIES = Object.freeze({
  reply: 'push',
  attachments: false,
  progress: false,
});

function identifier(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512)
    throw new HttpError(400, `invalid ${name}`);
  return value;
}

const TURN_TEXT_MAX = 8000;

function boundedText(value, name) {
  if (typeof value !== 'string') throw new HttpError(400, `invalid ${name}`);
  return value.slice(0, TURN_TEXT_MAX);
}

const HUMAN_PREFIX = 'human:';
const PRINCIPAL_EMAIL_RE = /^[^@\s:]{1,64}@[^@\s:]{1,190}\.[^@\s:]{2,}$/;
const SESSION_HEX_32_RE = /^[0-9a-f]{32,64}$/;
const INPUT_HEX_RE = /^[0-9a-f]{16,64}$/;
const HISTORY_HASH_RE = /^[ua]:[0-9a-f]{16}$/;
export const SESSION_NOTICE_PREFIX = 'Session notice:';
export const MAX_SESSION_NOTICES = 4;
const SESSION_NOTICE_PATTERN = /^session\s+notice\s*:/i;

/** True when `text` starts with a session notice prefix (case-insensitive, whitespace-tolerant). */
export function isSessionNoticeText(text) {
  return typeof text === 'string' && SESSION_NOTICE_PATTERN.test(text.trim());
}

/**
 * Compute server-verified opaque session binding & history lineage hashes for a `kind: turn` row.
 * Contains ONLY SHA-256 digests, bounded counts, and booleans — never raw prompt text, emails,
 * credentials, or raw conversation identifiers.
 */
export function buildTurnSessionContext({
  door,
  principalSubject,
  actorPrincipal,
  conversationId,
  text,
  conversation,
  textTruncated = false,
  conversationTruncated = false,
}) {
  const safeDoor = String(door || '');
  const safeSub = String(principalSubject || '');
  const safeActor = String(actorPrincipal || '').toLowerCase();
  const safeConvId = String(conversationId || '');
  const conv = Array.isArray(conversation) ? conversation : [];
  const historyHashes = conv.slice(-50).map((msg) => {
    const role = msg?.role === 'assistant' ? 'assistant' : 'user';
    const prefix = role === 'assistant' ? 'a' : 'u';
    const msgText = typeof msg?.text === 'string' ? msg.text : '';
    return `${prefix}:${hash(`${role}\0${msgText}`).slice(0, 16)}`;
  });
  return {
    operatorKey: hash(JSON.stringify(['operator', safeDoor, safeSub, safeActor])).slice(0, 32),
    chatKey: hash(JSON.stringify(['chat', safeDoor, safeConvId])).slice(0, 32),
    sessionKey: hash(JSON.stringify(['session', safeDoor, safeSub, safeActor, safeConvId])).slice(
      0,
      32,
    ),
    inputHash: hash(`user\0${typeof text === 'string' ? text : ''}`).slice(0, 24),
    historyHashes,
    historyCount: conv.length,
    textTruncated: Boolean(textTruncated),
    conversationTruncated: Boolean(conversationTruncated),
  };
}

/** Validate and sanitize stored `turnSession` metadata (fail closed to null on malformed input). */
export function sanitizeTurnSessionContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const operatorKey = typeof raw.operatorKey === 'string' ? raw.operatorKey : '';
  const chatKey = typeof raw.chatKey === 'string' ? raw.chatKey : '';
  const sessionKey = typeof raw.sessionKey === 'string' ? raw.sessionKey : '';
  const inputHash = typeof raw.inputHash === 'string' ? raw.inputHash : '';
  if (
    !SESSION_HEX_32_RE.test(operatorKey) ||
    !SESSION_HEX_32_RE.test(chatKey) ||
    !SESSION_HEX_32_RE.test(sessionKey) ||
    !INPUT_HEX_RE.test(inputHash)
  ) {
    return null;
  }
  const rawHashes = Array.isArray(raw.historyHashes) ? raw.historyHashes : [];
  if (rawHashes.length > 50) return null;
  const historyHashes = [];
  for (const item of rawHashes) {
    if (typeof item !== 'string' || !HISTORY_HASH_RE.test(item)) return null;
    historyHashes.push(item);
  }
  const historyCount =
    Number.isInteger(raw.historyCount) && raw.historyCount >= 0 && raw.historyCount <= 50
      ? raw.historyCount
      : historyHashes.length;
  return {
    operatorKey,
    chatKey,
    sessionKey,
    inputHash,
    historyHashes,
    historyCount,
    textTruncated: Boolean(raw.textTruncated),
    conversationTruncated: Boolean(raw.conversationTruncated),
  };
}

/** Sanitize a trusted `caps.sessionNotices` string array (never reads progressUpdates). */
export function sanitizeSessionNotices(items) {
  if (!Array.isArray(items) || !items.length) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = typeof item === 'string' ? item.trim() : '';
    if (!text.startsWith(SESSION_NOTICE_PREFIX) || seen.has(text)) continue;
    seen.add(text);
    out.push(text.slice(0, 500));
    if (out.length >= MAX_SESSION_NOTICES) break;
  }
  return out;
}

export function humanActor(principal) {
  return `${HUMAN_PREFIX}${String(principal?.email || '')
    .trim()
    .toLowerCase()}`;
}

/**
 * Extract the normalized lowercase email from a verified `human:<email>` actor principal.
 * Fails closed (returns null) for missing/non-human prefixes, double namespaces, whitespace,
 * or malformed emails.
 */
export function parseHumanActorEmail(principal) {
  if (typeof principal !== 'string' || !principal.startsWith(HUMAN_PREFIX)) return null;
  const email = principal.slice(HUMAN_PREFIX.length);
  if (!PRINCIPAL_EMAIL_RE.test(email)) return null;
  return email.toLowerCase();
}

/**
 * Normalize a configured policy principal (`policy.identity.hub_admin_principal`, bare email
 * or optional `human:<email>`) to a lowercase email, or null when missing/malformed.
 */
export function normalizePolicyPrincipalEmail(policyPrincipal) {
  if (typeof policyPrincipal !== 'string') return null;
  const trimmed = policyPrincipal.trim();
  const candidate = trimmed.startsWith(HUMAN_PREFIX) ? trimmed.slice(HUMAN_PREFIX.length) : trimmed;
  if (!PRINCIPAL_EMAIL_RE.test(candidate)) return null;
  return candidate.toLowerCase();
}

/**
 * Compare a verified `human:<email>` turn actor against a configured policy email
 * (`policy.identity.hub_admin_principal`), normalizing email casing and requiring the
 * `human:` namespace on the actor. Always fails closed on missing or malformed inputs.
 */
export function humanPrincipalMatchesPolicy(actorPrincipal, policyPrincipal) {
  const actorEmail = parseHumanActorEmail(actorPrincipal);
  const policyEmail = normalizePolicyPrincipalEmail(policyPrincipal);
  return Boolean(actorEmail && policyEmail && actorEmail === policyEmail);
}

export function buildEnvelope(body, principal, rule, adapter, now, limits) {
  // Unknown authority fields are refused rather than silently endorsed.
  const allowed = new Set([
    'conversationId',
    'messageId',
    'replyId',
    'text',
    'conversation',
    'doorUserId',
    'display',
    'attachments',
  ]);
  if (!body || Object.keys(body).some((key) => !allowed.has(key)))
    throw new HttpError(400, 'unknown assistant turn field');
  const conversationId = identifier(body.conversationId, 'conversationId');
  const messageId = identifier(body.messageId, 'messageId');
  const replyId = identifier(body.replyId, 'replyId');
  const text = boundedText(body.text, 'text');
  if (!text.trim()) throw new HttpError(400, 'assistant turn needs text');
  if (
    body.attachments !== undefined &&
    (!Array.isArray(body.attachments) || body.attachments.length)
  )
    throw new HttpError(400, 'assistant attachments are disabled');
  if (body.conversation !== undefined && !Array.isArray(body.conversation))
    throw new HttpError(400, 'invalid conversation');
  const rawConversation = body.conversation || [];
  let conversationClippedMessages = 0;
  const mappedConversation = rawConversation.map((message) => {
    if (
      !message ||
      !['user', 'assistant'].includes(message.role) ||
      Object.keys(message).some((key) => !['role', 'text'].includes(key))
    )
      throw new HttpError(400, 'invalid conversation message');
    const bounded = boundedText(message.text, 'conversation text');
    if (message.text.length > bounded.length) conversationClippedMessages += 1;
    return { role: message.role, text: bounded };
  });
  const conversation = mappedConversation.slice(-limits.conversationMessages);
  let conversationDroppedMessages = Math.max(0, mappedConversation.length - conversation.length);
  let characters = conversation.reduce((sum, message) => sum + message.text.length, 0);
  while (characters > limits.conversationCharacters && conversation.length) {
    characters -= conversation.shift().text.length;
    conversationDroppedMessages += 1;
  }
  const textTruncated = body.text.length > text.length;
  const conversationTruncated = conversationClippedMessages > 0 || conversationDroppedMessages > 0;
  const postId = `turn:${hash(JSON.stringify([rule.door, principal.subject, conversationId, replyId])).slice(0, 24)}`;
  const actorPrincipal = humanActor(principal);
  const sessionContext = buildTurnSessionContext({
    door: rule.door,
    principalSubject: principal.subject,
    actorPrincipal,
    conversationId,
    text,
    conversation,
    textTruncated,
    conversationTruncated,
  });
  return {
    schema: 'axle.assistant.turn.v1',
    turnId: randomUUID(),
    postId,
    kind: 'turn',
    door: rule.door,
    conversationId,
    messageId,
    actor: {
      principal: actorPrincipal,
      email: parseHumanActorEmail(actorPrincipal) || '',
      doorUserId: body.doorUserId === undefined ? '' : identifier(body.doorUserId, 'doorUserId'),
      display: body.display === undefined ? '' : identifier(body.display, 'display'),
    },
    text,
    textTruncated,
    conversationTruncated,
    conversationDroppedMessages,
    conversationClippedMessages,
    sessionContext,
    attachments: [],
    conversation,
    capabilities: structuredClone(adapter.capabilities),
    untrusted: true,
    createdAt: new Date(now).toISOString(),
  };
}

function parseEnvelope(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

/**
 * Project either a stored `kind: turn` row or a Mattermost `kind: mention` row
 * into the uniform `axle.assistant.turn.v1` envelope without modifying the row.
 */
export function envelopeFromRow(row, { hubAdminPolicyPrincipal = undefined } = {}) {
  if (!row) return null;
  const kind = row.kind || 'mention';
  if (kind === 'turn') {
    const stored = parseEnvelope(row.envelope);
    const door = stored?.door || row.door || '';
    const rawActor = stored?.actor
      ? structuredClone(stored.actor)
      : {
          principal: row.userName
            ? `${HUMAN_PREFIX}${String(row.userName).trim().toLowerCase()}`
            : '',
          doorUserId: row.userId || '',
          display: row.userName || '',
        };
    const actorPrincipal = typeof rawActor.principal === 'string' ? rawActor.principal : '';
    const actorEmail = parseHumanActorEmail(actorPrincipal) || '';
    const actor = {
      ...rawActor,
      principal: actorPrincipal,
      email: actorEmail,
      ...(hubAdminPolicyPrincipal !== undefined
        ? {
            matchesHubAdminPrincipal: humanPrincipalMatchesPolicy(
              actorPrincipal,
              hubAdminPolicyPrincipal,
            ),
          }
        : {}),
    };
    return {
      schema: 'axle.assistant.turn.v1',
      turnId: stored?.turnId || row.id,
      postId: stored?.postId || row.postId,
      kind: 'turn',
      door,
      conversationId: stored?.conversationId || row.rootId || '',
      messageId: stored?.messageId || row.postId,
      actor,
      text: typeof stored?.text === 'string' ? stored.text : '',
      textTruncated: Boolean(stored?.textTruncated ?? row.textTruncated),
      ...(stored?.conversationTruncated !== undefined
        ? {
            conversationTruncated: Boolean(stored.conversationTruncated),
            conversationDroppedMessages: Number(stored.conversationDroppedMessages) || 0,
            conversationClippedMessages: Number(stored.conversationClippedMessages) || 0,
          }
        : {}),
      attachments: Array.isArray(stored?.attachments) ? structuredClone(stored.attachments) : [],
      conversation: Array.isArray(stored?.conversation) ? structuredClone(stored.conversation) : [],
      capabilities:
        stored?.capabilities && typeof stored.capabilities === 'object'
          ? structuredClone(stored.capabilities)
          : { reply: 'pull', attachments: false, progress: false },
      untrusted: true,
      createdAt: stored?.createdAt || row.createdAt || row.receivedAt || null,
    };
  }
  const caps = parseEnvelope(row.caps);
  const requestId = normalizeRequestId(row.requestId) || normalizeRequestId(caps?.requestId);
  const controlApiRequest = isControlApiRequestRow(row);
  return {
    schema: 'axle.assistant.turn.v1',
    turnId: row.id,
    postId: row.postId,
    kind: 'mention',
    door: controlApiRequest ? 'control-api' : 'mattermost',
    ...(requestId ? { requestId } : {}),
    conversationId: row.rootId || row.postId,
    messageId: row.postId,
    actor: {
      principal: '',
      doorUserId: row.userId || '',
      display: row.userName || '',
    },
    text: typeof row.text === 'string' ? row.text : typeof row.body === 'string' ? row.body : '',
    textTruncated: Boolean(row.textTruncated ?? row.text_truncated),
    attachments: [],
    conversation: [],
    capabilities: structuredClone(MATTERMOST_CAPABILITIES),
    untrusted: true,
    createdAt: row.createdAt || row.receivedAt || null,
  };
}

function botAuthored(post) {
  const props = post?.props && typeof post.props === 'object' ? post.props : {};
  return (
    props.from_bot === true ||
    props.from_bot === 'true' ||
    props.from_webhook === true ||
    props.from_webhook === 'true'
  );
}

/**
 * Earlier messages of a Mattermost thread, oldest first, excluding the current post
 * and anything after it. Deleted posts are omitted. Bot and webhook posts are
 * `assistant`; every other post is `user`. Fails closed to an empty list when the
 * current post is not in the thread. Bounds match a chat turn's conversation cap.
 */
export function conversationFromMattermostThread(thread, { postId = '', limits } = {}) {
  const maxMessages =
    Number(limits?.conversationMessages) > 0 ? Number(limits.conversationMessages) : 20;
  const maxChars =
    Number(limits?.conversationCharacters) > 0 ? Number(limits.conversationCharacters) : 32000;
  const byId =
    thread?.posts && typeof thread.posts === 'object' && !Array.isArray(thread.posts)
      ? thread.posts
      : {};
  const order = Array.isArray(thread?.order) ? thread.order.map(String) : Object.keys(byId);
  const seen = new Set();
  const raw = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    const post = byId[id];
    if (!post || typeof post !== 'object') continue;
    raw.push(post);
  }
  raw.sort(
    (a, b) =>
      Number(a.create_at || 0) - Number(b.create_at || 0) ||
      String(a.id || '').localeCompare(String(b.id || '')),
  );
  const current = String(postId || '');
  const at = raw.findIndex((post) => String(post.id || '') === current);
  if (current && at < 0) return [];
  const earlier = at >= 0 ? raw.slice(0, at) : raw;
  const messages = [];
  for (const post of earlier) {
    if (post.deleted === true || Number(post.delete_at || 0) > 0) continue;
    const text = typeof post.message === 'string' ? post.message.slice(0, TURN_TEXT_MAX) : '';
    if (!text.trim()) continue;
    messages.push({ role: botAuthored(post) ? 'assistant' : 'user', text });
  }
  const capped = messages.slice(-maxMessages);
  let characters = capped.reduce((sum, message) => sum + message.text.length, 0);
  while (characters > maxChars && capped.length) characters -= capped.shift().text.length;
  return capped;
}

/** Drop the earlier conversation copy when a turn closes (PRD F19, N3). */
export function dropConversation(raw) {
  const env = parseEnvelope(raw);
  if (!env) return null;
  const { sessionContext: _droppedSession, ...rest } = structuredClone(env);
  return { ...rest, conversation: [] };
}

/** One-line system notice when a turn ends unanswered (PRD F20, issue #2366). */
export function unansweredNotice(turnId, reason, details = {}) {
  if (reason === 'max_queue_timeout') {
    return `This turn went unanswered before a responder could take it (turn ${turnId}). No assistant action ran; you can safely retry your request.`;
  }
  if (reason === 'max_turn_timeout') {
    return `This turn went unanswered after reaching the maximum turn time limit (turn ${turnId}). Check whether any work already completed before retrying.`;
  }
  if (reason === 'claimed_attempt_timeout') {
    return `This turn went unanswered after a responder claimed it and timed out before replying (turn ${turnId}). Check whether any work already completed before retrying.`;
  }
  if (reason === 'claimed_responder_failed') {
    if (details?.lastFailureCategory === 'quota_exhausted') {
      return `This turn went unanswered after a responder claimed it and hit a provider quota limit before replying (turn ${turnId}). You can retry once quota recovers or another responder is available.`;
    }
    return `This turn went unanswered after a responder claimed it and exited before replying (turn ${turnId}). Check whether any work already completed before retrying.`;
  }
  return `This turn went unanswered because no responder was available to complete it (turn ${turnId}). You can safely retry once a responder is online.`;
}
