/**
 * Opt-in private-human boundary for session tools.
 *
 * Pinned to openclaw@2026.9.5. AXLE_SESSION_TOOL_ISOLATION=1 is the only
 * switch. Any other value, including unset, returns true before any read.
 *
 * Callers run this only after the native visibility decision has already
 * allowed the target. The requester is the factory session key. Tool
 * arguments are not read. Authorizing rows match the memory actor policy:
 * profile, remote, and observation senderKind human, as
 * identity_namespace + actor_id. Agent, bot, unknown, and legacy rows do
 * not authorize, so a shared routing agent cannot grant a human DM.
 *
 * The return is a boolean. A Promise is not treated as allow.
 * There is no process-wide participant cache.
 *
 * Machine handoffs are separate from private DMs. A private direct session
 * is allowed only when its authorizing human set is a non-empty subset of
 * the requester's. Group, channel, and explicit keys fail closed. A
 * non-direct session is allowed only when persisted spawnedBy or
 * parentSessionKey is the requester, or the target is a different agent
 * with no authorizing human rows (native agent-to-agent already allowed
 * it). A same-agent main or agent-only session is not that authority.
 *
 * A cross-agent agent:<target>:main with chatType direct is a handoff
 * target only when it is unbound: stored delivery absent or exactly kind
 * none or internal, no route or other routing field, no parentSessionKey
 * or spawnedBy, and only machine participant rows. Zero rows count only
 * when the reader returns an empty Map and the entry agrees.
 */

import { t as loadExactSessionEntryReadOnlyResult } from './session-accessor.sqlite-entry-availability-IIDVGcDu.mjs';
import { t as listSessionParticipantsReadOnly } from './session-accessor.sqlite-participant-read-C1odPdJm.mjs';
import { n as participantIdentityNamespace } from './session-participant-identity-DMHSks5_.mjs';

const FLAG = 'AXLE_SESSION_TOOL_ISOLATION';

export function sessionToolParticipantsAllow(params) {
  if (process.env[FLAG] !== '1') return true;
  try {
    return decide(params) === true;
  } catch {
    return false;
  }
}

function decide(params) {
  const requesterKey =
    typeof params?.requesterSessionKey === 'string' ? params.requesterSessionKey.trim() : '';
  const targetKey =
    typeof params?.targetSessionKey === 'string' ? params.targetSessionKey.trim() : '';
  if (!requesterKey || !targetKey) return false;
  if (targetKey === 'current' || targetKey === requesterKey) return true;
  const targetEntry = readEntry(targetKey);
  if (isUnsafeContext(targetKey, targetEntry)) return false;
  const requesterIds = authorizingIds(requesterKey);
  const targetIds = authorizingIds(targetKey);
  if (isPrivateDirect(targetKey, targetEntry)) {
    const requesterAgent = agentIdFromSessionKey(requesterKey);
    const targetAgent = agentIdFromSessionKey(targetKey);
    if (
      requesterAgent &&
      targetAgent &&
      requesterAgent.toLowerCase() !== targetAgent &&
      targetIds.size === 0 &&
      isUnboundMachineMain(targetKey, targetEntry, targetAgent) &&
      hasOnlyMachineParticipants(targetKey, targetEntry)
    ) {
      return true;
    }
    if (requesterIds.size === 0 || targetIds.size === 0) return false;
    for (const id of targetIds) if (!requesterIds.has(id)) return false;
    return true;
  }
  if (targetIds.size > 0) {
    if (requesterIds.size === 0) return false;
    for (const id of targetIds) if (!requesterIds.has(id)) return false;
  }
  if (hasStructuralAuthority(requesterKey, targetEntry)) return true;
  const requesterAgent = agentIdFromSessionKey(requesterKey);
  const targetAgent = agentIdFromSessionKey(targetKey);
  return Boolean(
    requesterAgent && targetAgent && requesterAgent !== targetAgent && targetIds.size === 0,
  );
}

function agentIdFromSessionKey(sessionKey) {
  const match = /^agent:([^:]+):/.exec(sessionKey);
  return match?.[1] ?? '';
}

function readEntry(sessionKey) {
  const agentId = agentIdFromSessionKey(sessionKey);
  if (!agentId) return null;
  const loaded = loadExactSessionEntryReadOnlyResult({ agentId, sessionKey });
  if (!loaded || loaded.found === false) return null;
  return loaded.value?.entry ?? null;
}

function isUnsafeContext(key, entry) {
  const folded = key.trim().toLowerCase();
  if (!folded || folded === 'global' || folded.endsWith(':global')) return true;
  if (folded.includes(':group:') || folded.includes(':channel:') || folded.includes(':explicit:'))
    return true;
  const origin = entry?.origin?.chatType ?? entry?.deliveryContext?.chatType;
  const chatTypes = [entry?.chatType, origin].filter(
    (chatType) => chatType !== void 0 && chatType !== null,
  );
  return chatTypes.some((chatType) => chatType === 'group' || chatType === 'channel');
}

function isPrivateDirect(key, entry) {
  const folded = key.trim().toLowerCase();
  if (!folded || folded === 'global' || folded.endsWith(':global')) return false;
  if (folded.includes(':group:') || folded.includes(':channel:') || folded.includes(':explicit:'))
    return false;
  if (/:(?:active-memory|cron|heartbeat|hook|node|subagent)(?::|$)/.test(folded)) return false;
  const origin = entry?.origin?.chatType ?? entry?.deliveryContext?.chatType;
  const chatTypes = [entry?.chatType, origin].filter(
    (chatType) => chatType !== void 0 && chatType !== null,
  );
  if (chatTypes.some((chatType) => chatType === 'group' || chatType === 'channel')) return false;
  // A DM key stays private whatever chatType says; a bad value must not open it.
  if (folded.includes(':direct:') || folded.includes(':dm:')) return true;
  return chatTypes.length > 0 && chatTypes.every((chatType) => chatType === 'direct');
}

function hasAnyNonEmptyField(obj, fields) {
  if (obj === void 0 || obj === null) return false;
  if (typeof obj !== 'object' || Array.isArray(obj)) return true;
  return fields.some((field) => {
    const value = obj[field];
    if (value === void 0 || value === null) return false;
    if (typeof value !== 'string') return true;
    return value.trim().length > 0;
  });
}

function hasNonEmptyObject(obj) {
  if (obj === void 0 || obj === null) return false;
  if (typeof obj !== 'object' || Array.isArray(obj)) return true;
  return Reflect.ownKeys(obj).length > 0;
}

function hasExternalRouting(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
  if (
    hasAnyNonEmptyField(entry, [
      'channel',
      'lastChannel',
      'lastTo',
      'lastAccountId',
      'lastThreadId',
      'groupId',
      'groupChannel',
      'space',
      'subject',
    ])
  ) {
    return true;
  }
  if (hasStoredDeliveryRouting(entry.delivery)) return true;
  return (
    hasNonEmptyObject(entry.route) ||
    hasNonEmptyObject(entry.deliveryContext) ||
    hasNonEmptyObject(entry.origin)
  );
}

// The store persists routing as one closed state. Only an absent state, or
// exactly { kind: 'none' } or { kind: 'internal' }, is unbound.
function hasStoredDeliveryRouting(delivery) {
  if (delivery === void 0) return false;
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return true;
  const keys = Reflect.ownKeys(delivery);
  if (keys.length !== 1 || keys[0] !== 'kind') return true;
  return delivery.kind !== 'none' && delivery.kind !== 'internal';
}

function hasParentLink(entry) {
  return hasAnyNonEmptyField(entry, ['parentSessionKey', 'spawnedBy']);
}

function isUnboundMachineMain(key, entry, targetAgent) {
  if (!targetAgent) return false;
  // Exact canonical spelling only. The readers look keys up verbatim, so another
  // spelling could name this agent's own main or miss its participant rows.
  if (key !== `agent:${targetAgent}:main` || !/^[a-z0-9][a-z0-9_-]*$/.test(targetAgent))
    return false;
  return !hasExternalRouting(entry) && !hasParentLink(entry);
}

function isMachineOnlyIdentity(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false;
  if (typeof identity.id !== 'string' || identity.id.length === 0) return false;
  if (identity.type === 'agent') return true;
  return identity.type === 'observation' && identity.senderKind === 'agent';
}

// The reader returns a Map without the key when the session has zero rows,
// and keyed rows otherwise. The entry projection, when present, must agree
// with the exact row count and contain only dense machine-only rows.
function entryParticipantsAgreeWithRows(entry, rowCount) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { participants, participantCount } = entry;
  if (participants === void 0) {
    if (participantCount === void 0) return true;
    return participantCount === 0 && rowCount === 0;
  }
  if (!Array.isArray(participants) || participants.length !== rowCount) return false;
  for (let i = 0; i < participants.length; i += 1) {
    if (!Object.hasOwn(participants, i)) return false;
    if (!isMachineOnlyIdentity(participants[i]?.identity)) return false;
  }
  return participantCount === void 0 || participantCount === rowCount;
}

function hasOnlyMachineParticipants(sessionKey, entry) {
  const agentId = agentIdFromSessionKey(sessionKey);
  if (!agentId) return false;
  const listed = listSessionParticipantsReadOnly({ agentId, sessionKey });
  if (!(listed instanceof Map)) return false;
  if (!listed.has(sessionKey)) {
    return listed.size === 0 && entryParticipantsAgreeWithRows(entry, 0);
  }
  const rows = listed.get(sessionKey);
  if (!Array.isArray(rows) || rows.length === 0) return false;
  for (let i = 0; i < rows.length; i += 1) {
    if (!Object.hasOwn(rows, i)) return false;
    if (!isMachineOnlyIdentity(rows[i]?.identity)) return false;
  }
  return entryParticipantsAgreeWithRows(entry, rows.length);
}

function hasStructuralAuthority(requesterKey, entry) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.spawnedBy === requesterKey || entry.parentSessionKey === requesterKey;
}

function authorizingIds(sessionKey) {
  const agentId = agentIdFromSessionKey(sessionKey);
  const ids = new Set();
  if (!agentId) return ids;
  const listed = listSessionParticipantsReadOnly({ agentId, sessionKey });
  const rows = listed?.get?.(sessionKey) ?? [];
  for (const row of rows) {
    const token = authorizingToken(row?.identity);
    if (token) ids.add(token);
  }
  return ids;
}

function authorizingToken(identity) {
  if (!identity || typeof identity.id !== 'string' || identity.id.length === 0) return '';
  if (
    identity.type !== 'profile' &&
    identity.type !== 'remote' &&
    !(identity.type === 'observation' && identity.senderKind === 'human')
  )
    return '';
  return `${participantIdentityNamespace(identity)}\0${identity.id}`;
}
