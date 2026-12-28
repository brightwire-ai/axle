/**
 * Opt-in memory session-search isolation.
 *
 * AXLE_MEMORY_SESSION_ISOLATION=1 narrows hits the native visibility filter
 * already kept. Flag absent or any other value leaves that filter unchanged.
 *
 * Authorizing identities are persisted session_participants rows, matched on
 * identity_namespace + actor_id. A caller-supplied actor string is never read.
 * Profile, remote, and observation senderKind human authorize. Agent, bot,
 * unknown, and legacy do not, so a shared routing agent cannot widen search.
 * The requester and every target must be a private direct session. Group,
 * channel, and any other shared key fail closed. The target's authorizing
 * set must be a non-empty subset of the requester's, so an extra person on
 * a session denies it. No process-wide participant cache.
 */
const FLAG = 'AXLE_MEMORY_SESSION_ISOLATION';

export function memorySessionUnresolvedAllowed() {
  return process.env[FLAG] !== '1';
}

export async function memorySessionParticipantsAllow(params) {
  if (process.env[FLAG] !== '1') return true;
  try {
    return await allowByPersistedParticipants(params);
  } catch {
    return false;
  }
}

function agentIdFromSessionKey(sessionKey) {
  const match = /^agent:([^:]+):/.exec(sessionKey);
  return match?.[1] ?? '';
}

function isPrivateDirect(key, entry) {
  if (!entry) return false;
  const folded = key.trim().toLowerCase();
  if (!folded || folded === 'global' || folded.endsWith(':global')) return false;
  if (folded.includes(':group:') || folded.includes(':channel:') || folded.includes(':explicit:'))
    return false;
  if (/:(?:active-memory|cron|heartbeat|hook|node|subagent)(?::|$)/.test(folded)) return false;
  const origin = entry.origin?.chatType ?? entry.deliveryContext?.chatType;
  const chatTypes = [entry.chatType, origin].filter(
    (chatType) => chatType !== void 0 && chatType !== null,
  );
  if (chatTypes.some((chatType) => chatType === 'group' || chatType === 'channel')) return false;
  if (chatTypes.length > 0) return chatTypes.every((chatType) => chatType === 'direct');
  return folded.includes(':direct:') || folded.includes(':dm:');
}

async function allowByPersistedParticipants(params) {
  const requesterKey = params.requesterSessionKey?.trim() ?? '';
  const keys = Array.isArray(params.keys) ? params.keys : [];
  const store = params.store ?? {};
  if (!requesterKey || keys.length === 0) return false;
  if (!isPrivateDirect(requesterKey, store[requesterKey])) return false;
  const { t: listSessionParticipantsReadOnly } = await import(
    './session-accessor.sqlite-participant-read-C1odPdJm.mjs'
  );
  const { n: participantIdentityNamespace } = await import(
    './session-participant-identity-DMHSks5_.mjs'
  );
  const requesterIds = authorizingIds(
    listSessionParticipantsReadOnly,
    participantIdentityNamespace,
    requesterKey,
  );
  if (requesterIds.size === 0) return false;
  for (const key of keys) {
    if (typeof key !== 'string' || !isPrivateDirect(key, store[key])) return false;
    const targetIds = authorizingIds(
      listSessionParticipantsReadOnly,
      participantIdentityNamespace,
      key,
    );
    if (targetIds.size === 0) return false;
    for (const id of targetIds) if (!requesterIds.has(id)) return false;
  }
  return true;
}

function authorizingIds(listSessionParticipantsReadOnly, participantIdentityNamespace, sessionKey) {
  const agentId = agentIdFromSessionKey(sessionKey);
  const ids = new Set();
  if (!agentId) return ids;
  const listed = listSessionParticipantsReadOnly({ agentId, sessionKey });
  const rows = listed?.get?.(sessionKey) ?? [];
  for (const row of rows) {
    const token = authorizingToken(participantIdentityNamespace, row?.identity);
    if (token) ids.add(token);
  }
  return ids;
}

function authorizingToken(participantIdentityNamespace, identity) {
  if (!identity || typeof identity.id !== 'string' || identity.id.length === 0) return '';
  if (
    identity.type !== 'profile' &&
    identity.type !== 'remote' &&
    !(identity.type === 'observation' && identity.senderKind === 'human')
  )
    return '';
  return `${participantIdentityNamespace(identity)}\0${identity.id}`;
}
