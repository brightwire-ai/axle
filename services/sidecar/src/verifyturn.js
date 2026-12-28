// verify-turn (docs/plan/spoke-verify-turn-plan.md). One agent turn on the seat's existing
// channel session, so the tool policy is the one a Mattermost or Teams channel turn already
// has. deliver stays false and the message tool is not disabled: the final reply is not posted,
// and a call to the message tool fails the check. Nothing is posted from this handler.

import { clearHubAgentStamp, validHubAgentStamp, writeHubAgentStamp } from './hubagentstamp.js';

export const VERIFY_SYSTEM_PROMPT =
  "Verification turn from the hub agent. Do not call the message tool. Do not post, mention, or announce in any channel. If you call sessions_send, use private delivery so the reply returns here and is not announced. The tools on this session are this seat's channel tools.";

export const VERIFY_HUB_SYSTEM_PROMPT =
  "Verification turn from the hub agent on a hub-owned session (no external chat channel). Do not call the message tool. Do not post, mention, or announce in any channel. Use your real tools and never claim work or tool outputs you did not call. The tools on this session are this seat's own policy tools.";

const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,80}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SESSION_KEY_AGENT_RE = /^agent:([a-z0-9][a-z0-9-]{0,63}):/i;
const SESSION_KEY_INLINE_RE = /\bagent:[a-z0-9][a-z0-9-]{0,63}:[A-Za-z0-9:._@-]+/gi;
const SESSION_ID_INLINE_RE = /\b(session[_-]?id\s*[:=]\s*["']?)[A-Za-z0-9._-]+(["']?)/gi;
const SKIP_REPLY_RE =
  /^(?:ANNOUNCE_SKIP|REPLY_SKIP|NO_REPLY|HEARTBEAT_OK)(?:\s+(?:ANNOUNCE_SKIP|REPLY_SKIP|NO_REPLY|HEARTBEAT_OK))*$/i;
const RECEIPT_STRIP_KEYS = new Set([
  'message',
  'prompt',
  'messages',
  'history',
  'transcript',
  'sessionkey',
  'sessionid',
  'targetsessionkey',
  'targetsessionid',
  'childsessionkey',
  'childsessionid',
  'requestersessionkey',
  'requestersessionid',
  'canonicalkey',
  'storepath',
]);
const TOOL_OK_STATUSES = new Set(['ok', 'success', 'succeeded', 'completed', 'done', 'delivered']);
const TOOL_ERROR_STATUSES = new Set(['error', 'failed', 'fail']);
const TOOL_REJECTED_STATUSES = new Set([
  'rejected',
  'denied',
  'forbidden',
  'unauthorized',
  'blocked',
]);
const TOOL_PENDING_STATUSES = new Set([
  'pending',
  'accepted',
  'queued',
  'in_flight',
  'running',
  'scheduled',
  'deferred',
  'timeout',
  'timed_out',
  'aborted',
  'cancelled',
]);
const TOOL_AMBIGUOUS_STATUSES = new Set(['ambiguous', 'unknown', 'partial', 'inconclusive']);

const INCOMPLETE_INVENTORY_NOTICES = new Set([
  'mcp-stale-catalog',
  'mcp-not-yet-listed',
  'mcp-not-yet-connected',
]);

function isUnknownSessionError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('unknown session') ||
    msg.includes('session not found') ||
    msg.includes('no such session')
  );
}

function hubVerifySessionKey(agent, directiveId) {
  const idPart =
    String(directiveId || 'turn')
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .slice(0, 64) || 'turn';
  return `agent:${agent}:verify:${idPart}`;
}

/**
 * Pick the seat's channel session for this surface and channel name or id.
 * A key is not a match just because the persona id contains the channel name.
 * Returns the session row, or null, plus the channel ids that were seen.
 */
export function selectChannelSession(sessions, { agent, surface, channel } = {}) {
  const rows = Array.isArray(sessions) ? sessions : [];
  const needle = String(channel || '').toLowerCase();
  const seen = [];
  const named = [];
  for (const row of rows) {
    const key = typeof row === 'string' ? row : row?.key;
    if (typeof key !== 'string') continue;
    const id = channelIdOf(key, agent, surface);
    if (!id) continue;
    if (key.includes(':thread:verify')) continue;
    const item = typeof row === 'string' ? { key } : row;
    seen.push(id);
    if (channelMatches(item, agent, surface, needle)) named.push(item);
  }
  const roots = named.filter((row) => !String(row.key).includes(':thread:'));
  const pool = roots.length ? roots : named;
  return { session: newest(pool), channelIds: [...new Set(seen)].slice(0, 8) };
}

export function channelIdOf(key, agent, surface) {
  const prefix = `agent:${agent}:${surface}:channel:`;
  if (!String(key).startsWith(prefix)) return null;
  // A Teams conversation id itself contains a colon. Only the explicit thread suffix is removed.
  const id = String(key).slice(prefix.length).split(':thread:')[0];
  const plain = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id);
  const teams =
    surface === 'msteams' && /^19:[A-Za-z0-9_.-]{1,200}@thread\.[a-z0-9]{1,12}$/.test(id);
  return plain || teams ? id : null;
}

function channelMatches(row, agent, surface, needle) {
  if (!needle) return false;
  const id = channelIdOf(row.key, agent, surface);
  if (id && id.toLowerCase() === needle) return true;
  const origin = row.origin && typeof row.origin === 'object' ? row.origin : {};
  const fields = [
    row.displayName,
    row.label,
    row.groupChannel,
    row.channel,
    row.subject,
    origin.label,
  ];
  for (const field of fields) {
    if (typeof field !== 'string') continue;
    const text = field.trim().toLowerCase();
    if (text === needle || text === `#${needle}`) return true;
    const words = text.split(/[^a-z0-9]+/).filter(Boolean);
    if (words.includes(needle)) return true;
  }
  return false;
}

function newest(rows) {
  if (!rows.length) return null;
  return [...rows].sort((a, b) => sessionTime(b) - sessionTime(a))[0];
}

function sessionTime(row) {
  const raw = row.updatedAt ?? row.updated_at ?? row.lastActivityAt ?? 0;
  const n = typeof raw === 'number' ? raw : Date.parse(raw);
  return Number.isFinite(n) ? n : 0;
}

/** Tool names and notices from a tools.effective payload. Null when the payload has no inventory. */
export function inventoryFromEffective(res) {
  const groups = Array.isArray(res?.groups) ? res.groups : null;
  if (!groups) return null;
  const present = new Set();
  const denied = new Set();
  for (const group of groups) {
    const tools = Array.isArray(group?.tools) ? group.tools : [];
    for (const tool of tools) {
      const name =
        typeof tool?.name === 'string' ? tool.name : typeof tool?.id === 'string' ? tool.id : '';
      if (!TOOL_NAME_RE.test(name)) continue;
      if (tool.deniedBySession === true || tool.denied === true) denied.add(name);
      else present.add(name);
    }
  }
  const notices = [];
  const rawNotices = Array.isArray(res?.notices) ? res.notices : [];
  for (const notice of rawNotices) {
    const id =
      typeof notice === 'string'
        ? notice.trim()
        : typeof notice?.id === 'string'
          ? notice.id.trim()
          : '';
    if (!id || notices.includes(id)) continue;
    notices.push(id);
    if (notices.length >= 20) break;
  }
  return { present: [...present].sort(), denied: [...denied].sort(), notices };
}

function classifyInventory({
  inventory,
  inventoryError,
  expectTool,
  toolCalls = [],
  deferredInventory = false,
}) {
  const hasInventory = Boolean(inventory && !inventoryError);
  const expectToolPresent = expectTool
    ? Boolean(hasInventory && inventory.present.includes(expectTool))
    : null;
  const expectToolDenied = expectTool
    ? Boolean(hasInventory && inventory.denied.includes(expectTool))
    : null;
  const expectCall = expectTool ? toolCalls.find((call) => call.name === expectTool) || null : null;
  const expectToolCalled = expectTool ? Boolean(expectCall) : null;
  const expectToolSucceeded = expectTool ? expectCall?.ok === true : null;
  const inventoryOmittedExecutedTools = hasInventory
    ? toolCalls
        .filter(
          (call) =>
            call.ok === true &&
            !inventory.present.includes(call.name) &&
            !inventory.denied.includes(call.name),
        )
        .map((call) => call.name)
        .sort()
    : [];
  const hasIncompleteNotice = Boolean(
    hasInventory &&
      Array.isArray(inventory.notices) &&
      inventory.notices.some((id) => INCOMPLETE_INVENTORY_NOTICES.has(id)),
  );
  const expectToolOmittedAfterSuccess = Boolean(
    deferredInventory &&
      hasInventory &&
      expectTool &&
      !expectToolPresent &&
      !expectToolDenied &&
      expectToolSucceeded,
  );
  const inventoryIncomplete = Boolean(
    hasInventory && (inventoryOmittedExecutedTools.length > 0 || hasIncompleteNotice),
  );
  let inventoryStatus = 'complete';
  if (!hasInventory) inventoryStatus = 'unreadable';
  else if (expectToolDenied) inventoryStatus = 'denied';
  else if (expectToolOmittedAfterSuccess) inventoryStatus = 'incomplete';
  else if (expectTool && !expectToolPresent)
    inventoryStatus = hasIncompleteNotice ? 'incomplete' : 'missing';
  else if (inventoryIncomplete) inventoryStatus = 'incomplete';
  return {
    expectCall,
    expectToolPresent,
    expectToolDenied,
    expectToolCalled,
    expectToolSucceeded,
    expectToolOmittedAfterSuccess,
    inventoryOmittedExecutedTools,
    inventoryIncomplete,
    inventoryStatus,
  };
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseJsonObject(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function rawTextOf(value, maxChars = 8192) {
  if (typeof value === 'string') return value.slice(0, maxChars);
  if (isPlainObject(value)) {
    if (typeof value.text === 'string' && value.text.trim()) return value.text.slice(0, maxChars);
    if (typeof value.reply === 'string' && value.reply.trim())
      return value.reply.slice(0, maxChars);
    if (Array.isArray(value.content) && value.content.length > 0) {
      const parts = [];
      let rawLen = 0;
      const limit = Math.min(value.content.length, CONTENT_TEXT_BLOCKS);
      for (let i = 0; i < limit; i++) {
        const block = value.content[i];
        if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string')
          continue;
        if (!block.text.trim()) continue;
        const room = maxChars - rawLen;
        if (room <= 0) break;
        const clipped = block.text.length > room ? block.text.slice(0, room) : block.text;
        parts.push(clipped);
        rawLen += clipped.length;
        if (rawLen >= maxChars) break;
      }
      if (parts.length) return parts.join('\n');
    }
  }
  return '';
}

function hasPayloadSignal(obj) {
  return (
    Object.hasOwn(obj, 'status') ||
    Object.hasOwn(obj, 'ok') ||
    Object.hasOwn(obj, 'success') ||
    Object.hasOwn(obj, 'error') ||
    Object.hasOwn(obj, 'isError') ||
    Object.hasOwn(obj, 'reply') ||
    Object.hasOwn(obj, 'sessionKey') ||
    Object.hasOwn(obj, 'targetSessionKey') ||
    Object.hasOwn(obj, 'childSessionKey') ||
    Object.hasOwn(obj, 'targetAgentId') ||
    Object.hasOwn(obj, 'agentId') ||
    Object.hasOwn(obj, 'httpStatus') ||
    Object.hasOwn(obj, 'statusCode') ||
    Object.hasOwn(obj, 'delivery')
  );
}

function structuredPayloadOf(value) {
  if (!value) return null;
  const parsed = parseJsonObject(rawTextOf(value, 8192));
  if (parsed) return parsed;
  if (isPlainObject(value)) {
    if (Array.isArray(value.content)) {
      if (isPlainObject(value.details) && hasPayloadSignal(value.details)) return value.details;
      return null;
    }
    return value;
  }
  return null;
}

function hasStrippedKey(obj, depth = 0) {
  if (depth > 4 || !obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) return obj.some((item) => hasStrippedKey(item, depth + 1));
  for (const [k, v] of Object.entries(obj)) {
    if (RECEIPT_STRIP_KEYS.has(k.toLowerCase())) return true;
    if (v && typeof v === 'object' && hasStrippedKey(v, depth + 1)) return true;
  }
  return false;
}

function sanitizeJsonReceipt(obj, depth = 0) {
  if (depth > 4) return undefined;
  if (typeof obj === 'string') return scrubText(obj);
  if (obj === null || typeof obj === 'number' || typeof obj === 'boolean') return obj;
  if (Array.isArray(obj)) {
    return obj
      .slice(0, 20)
      .map((item) => sanitizeJsonReceipt(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (!isPlainObject(obj)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (RECEIPT_STRIP_KEYS.has(k.toLowerCase())) continue;
    const clean = sanitizeJsonReceipt(v, depth + 1);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

function classifyStatusString(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (TOOL_OK_STATUSES.has(norm)) return 'ok';
  if (TOOL_ERROR_STATUSES.has(norm)) return 'error';
  if (TOOL_REJECTED_STATUSES.has(norm)) return 'rejected';
  if (TOOL_PENDING_STATUSES.has(norm)) return 'pending';
  if (TOOL_AMBIGUOUS_STATUSES.has(norm)) return 'ambiguous';
  return 'ambiguous';
}

function classifyToolResultOutcome(name, phase, data, payloadObj, rawReply) {
  if (data.isError === true) return { ok: false, outcome: 'error' };
  if (phase !== 'result') return { ok: null, outcome: null };
  if (payloadObj) {
    const httpCode = Number.isFinite(payloadObj.httpStatus)
      ? payloadObj.httpStatus
      : Number.isFinite(payloadObj.statusCode)
        ? payloadObj.statusCode
        : null;
    if (httpCode === 401 || httpCode === 403) return { ok: false, outcome: 'rejected' };
    if (httpCode !== null && httpCode >= 400) return { ok: false, outcome: 'error' };
    const statusClass = classifyStatusString(payloadObj.status);
    if (payloadObj.isError === true || payloadObj.ok === false || payloadObj.success === false) {
      return {
        ok: false,
        outcome: statusClass && statusClass !== 'ok' ? statusClass : 'error',
      };
    }
    if (statusClass && statusClass !== 'ok') return { ok: false, outcome: statusClass };
    const deliveryClass = isPlainObject(payloadObj.delivery)
      ? classifyStatusString(payloadObj.delivery.status)
      : null;
    if (deliveryClass && deliveryClass !== 'ok') return { ok: false, outcome: deliveryClass };
    const hasError =
      (typeof payloadObj.error === 'string' && payloadObj.error.trim().length > 0) ||
      isPlainObject(payloadObj.error);
    if (hasError && payloadObj.ok !== true) return { ok: false, outcome: 'error' };
  }
  if (name === 'sessions_send') {
    if (payloadObj) {
      const replyVal =
        typeof payloadObj.reply === 'string'
          ? payloadObj.reply.trim()
          : typeof payloadObj.text === 'string'
            ? payloadObj.text.trim()
            : '';
      if (!replyVal || SKIP_REPLY_RE.test(replyVal)) return { ok: false, outcome: 'ambiguous' };
    } else {
      const trimmed = typeof rawReply === 'string' ? rawReply.trim() : '';
      if (!trimmed || SKIP_REPLY_RE.test(trimmed)) return { ok: false, outcome: 'ambiguous' };
    }
  }
  return { ok: true, outcome: 'ok' };
}

function targetAgentFromPayload(payloadObj) {
  if (!payloadObj) return null;
  for (const field of ['targetAgentId', 'targetAgent', 'agentId', 'specialist', 'target']) {
    const val = payloadObj[field];
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (AGENT_ID_RE.test(trimmed)) return trimmed;
    const m = SESSION_KEY_AGENT_RE.exec(trimmed);
    if (m) return m[1].toLowerCase();
  }
  for (const field of ['targetSessionKey', 'childSessionKey', 'sessionKey']) {
    const val = payloadObj[field];
    if (typeof val !== 'string') continue;
    const m = SESSION_KEY_AGENT_RE.exec(val.trim());
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function replyTextFromPayload(payloadObj, rawReply) {
  if (payloadObj && typeof payloadObj.reply === 'string') return payloadObj.reply;
  if (payloadObj && typeof payloadObj.text === 'string') return payloadObj.text;
  return rawReply || '';
}

function toolObservationFromEvent(frame) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!frame || frame.type !== 'event') return null;
  if (frame.event !== 'agent' && frame.event !== 'tool') return null;
  const payload = payloadObjOrEmpty(frame.payload);
  const data = isPlainObject(payload.data) ? payload.data : payload;
  const stream = payload.stream || data.stream || '';
  if (frame.event === 'agent' && stream && stream !== 'tool') return null;
  const name =
    typeof data.name === 'string'
      ? data.name
      : typeof data.toolName === 'string'
        ? data.toolName
        : '';
  if (!TOOL_NAME_RE.test(name)) return null;
  const phase = typeof data.phase === 'string' && data.phase ? data.phase.slice(0, 20) : 'start';
  const rawSource = data.result ?? data.output ?? data.text;
  const rawReply = rawTextOf(rawSource, 8192);
  const payloadObj =
    structuredPayloadOf(data.result) ||
    structuredPayloadOf(data.output) ||
    structuredPayloadOf(data.text);
  const reply = textOf(data.result) || textOf(data.output) || textOf(data.text);
  const { ok, outcome } = classifyToolResultOutcome(name, phase, data, payloadObj, rawReply);
  return {
    call: {
      name,
      phase,
      ...(reply ? { reply } : {}),
      ...(ok === null ? {} : { ok }),
      ...(outcome === null ? {} : { outcome }),
    },
    targetAgent: targetAgentFromPayload(payloadObj),
    replyText: replyTextFromPayload(payloadObj, rawReply),
  };
}

function payloadObjOrEmpty(value) {
  return isPlainObject(value) ? value : {};
}

/** One tool-call observation from a gateway event, or null. */
export function toolCallFromEvent(frame) {
  return toolObservationFromEvent(frame)?.call ?? null;
}

// MCP/Pi actualAgentToolResult content[] budget (OpenClaw 2026.9.5): examine at most
// CONTENT_TEXT_BLOCKS array entries; keep only type==='text' string `.text` (never image/media/
// base64/details/args/arbitrary objects); stop once raw joined length reaches CONTENT_TEXT_CHARS;
// then scrubText (secret redaction + hard max 500) on the combined string only.
const CONTENT_TEXT_BLOCKS = 8;
const CONTENT_TEXT_CHARS = 500;

function textOf(value) {
  const parsed = parseJsonObject(rawTextOf(value, 8192));
  if (parsed && hasStrippedKey(parsed)) {
    return scrubText(JSON.stringify(sanitizeJsonReceipt(parsed)));
  }
  if (typeof value === 'string' && value.trim()) return scrubText(value);
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string' && value.text.trim()) return scrubText(value.text);
    if (typeof value.reply === 'string' && value.reply.trim()) return scrubText(value.reply);
    const fromBlocks = textFromContentBlocks(value.content);
    if (fromBlocks) return fromBlocks;
  }
  return '';
}

function textFromContentBlocks(content) {
  if (!Array.isArray(content) || content.length === 0) return '';
  const parts = [];
  let rawLen = 0;
  const limit = Math.min(content.length, CONTENT_TEXT_BLOCKS);
  for (let i = 0; i < limit; i++) {
    const block = content[i];
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    const piece = block.text;
    if (!piece.trim()) continue;
    const room = CONTENT_TEXT_CHARS - rawLen;
    if (room <= 0) break;
    const clipped = piece.length > room ? piece.slice(0, room) : piece;
    parts.push(clipped);
    rawLen += clipped.length;
    if (rawLen >= CONTENT_TEXT_CHARS) break;
  }
  if (!parts.length) return '';
  return scrubText(parts.join('\n'));
}

export function scrubText(text) {
  return String(text)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(SESSION_KEY_INLINE_RE, '[session-redacted]')
    .replace(SESSION_ID_INLINE_RE, '$1[redacted]$2')
    .replace(/\0/g, '')
    .slice(0, 500);
}

function replyOf(result, maxChars) {
  const payloads = Array.isArray(result?.payloads) ? result.payloads : [];
  const text = payloads
    .map((item) => (typeof item?.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join('\n\n');
  return text ? scrubText(text).slice(0, maxChars) : null;
}

function usageOf(result) {
  const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
  const usage = meta.agentMeta?.usage ?? meta.usage ?? null;
  return {
    usage: usage && typeof usage === 'object' && JSON.stringify(usage).length < 4096 ? usage : null,
    gatewayDurationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
  };
}

function callsFrom(list) {
  const byName = new Map();
  for (const call of list) {
    if (!call || !TOOL_NAME_RE.test(call.name)) continue;
    const row = byName.get(call.name) || { name: call.name, phases: [] };
    if (call.phase && !row.phases.includes(call.phase)) row.phases.push(call.phase);
    if (call.reply && !row.reply) row.reply = call.reply;
    if (call.ok === false) {
      if (row.ok !== false) row.outcome = call.outcome || 'error';
      row.ok = false;
    } else if (call.ok === true && row.ok !== false) {
      row.ok = true;
      row.outcome = call.outcome || 'ok';
    } else if (call.ok === undefined && row.ok === undefined && call.outcome) {
      row.outcome = call.outcome;
    }
    byName.set(call.name, row);
  }
  return [...byName.values()].slice(0, 40);
}

/**
 * @param {{ gateway: { rpc?: { enabled?: boolean, listSessions?: Function, toolsEffective?: Function, runTurn?: Function } }, controlApi?: { enabled?: boolean, postAudit?: Function }, state: { paused: boolean }, runTurnCfg: { maxTimeoutSeconds: number, graceSeconds: number, thinking?: string, maxReplyChars: number }, stampDir?: string, observeOpenclawVersion?: Function | null }} deps
 */
export function createVerifyTurn({
  gateway,
  controlApi = null,
  state,
  runTurnCfg,
  stampDir = '',
  observeOpenclawVersion = null,
}) {
  const rejected = (error, extra = {}) => ({ __status: 'rejected', error, ...extra });
  const failed = (error, extra = {}) => ({
    __status: 'failed',
    error,
    deliver: false,
    messageTool: true,
    toolPolicySource: extra.toolPolicySource || null,
    ...extra,
  });

  return async function verifyTurn(d) {
    if (state.paused) return rejected('tenant is paused; resume first');
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    const agent = typeof p.agent === 'string' ? p.agent.trim() : '';
    const surface = typeof p.surface === 'string' ? p.surface.trim() : '';
    const isHub = surface === 'hub';
    const rawChannel = typeof p.channel === 'string' ? p.channel.trim() : '';
    const channel = isHub && !rawChannel ? 'hub' : rawChannel;
    const message = typeof p.message === 'string' ? p.message : '';
    const expectTool = typeof p.expectTool === 'string' && p.expectTool ? p.expectTool : null;
    let expectTarget = null;
    if (p.expectTarget != null && p.expectTarget !== '') {
      if (typeof p.expectTarget !== 'string')
        return rejected('params.expectTarget must be a persona id');
      expectTarget = p.expectTarget.trim();
      if (!AGENT_ID_RE.test(expectTarget))
        return rejected(
          'params.expectTarget must be a persona id (lowercase letters, digits, dashes)',
        );
      if (!expectTool) return rejected('params.expectTarget requires params.expectTool');
    }
    let expectReply = null;
    if (p.expectReply != null && p.expectReply !== '') {
      if (typeof p.expectReply !== 'string') return rejected('params.expectReply must be a string');
      expectReply = p.expectReply;
      if (!expectReply.trim() || expectReply.length > 200 || /[\r\n\0]/.test(expectReply)) {
        return rejected('params.expectReply must be a single-line string (1-200 chars)');
      }
      if (!expectTool) return rejected('params.expectReply requires params.expectTool');
    }
    const timeoutSeconds = Number(p.timeoutSeconds);
    if (!message.trim()) return rejected('params.message is required');
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > runTurnCfg.maxTimeoutSeconds
    ) {
      return rejected(
        `params.timeoutSeconds must be an integer between 1 and ${runTurnCfg.maxTimeoutSeconds}`,
      );
    }
    if (p.hubAgent != null && !validHubAgentStamp(p.hubAgent))
      return rejected('hub agent stamp is not valid; the turn was not started');
    const rpc = gateway?.rpc;
    if (
      !rpc?.enabled ||
      typeof rpc.runTurn !== 'function' ||
      typeof rpc.toolsEffective !== 'function' ||
      (!isHub && typeof rpc.listSessions !== 'function')
    ) {
      return rejected(
        'gateway rpc is not configured (AXLE_GATEWAY_TOKEN): verify-turn runs through the gateway agent RPC',
      );
    }

    let runtimeMeta = {};
    if (typeof observeOpenclawVersion === 'function') {
      const runtime = await observeOpenclawVersion();
      runtimeMeta = {
        openclawVersion: runtime.observedVersion,
        observedOpenclawVersion: runtime.observedVersion,
        chartOpenclawVersion: runtime.chartVersion,
        openclawVersionSource: runtime.source,
        openclawRuntime: runtime,
      };
      if (!runtime.supported) {
        return failed(
          runtime.reason || `unsupported OpenClaw runtime ${runtime.observedVersion || 'unknown'}`,
          {
            ...runtimeMeta,
            toolPolicySource: null,
            turnRan: false,
            passed: false,
            expectTool,
          },
        );
      }
    }

    const toolPolicySource = isHub ? 'hub-session' : 'channel-session';
    let sessionKey;
    if (isHub) {
      sessionKey = hubVerifySessionKey(agent, d.id);
    } else {
      let sessions;
      try {
        sessions = await rpc.listSessions(agent);
      } catch (err) {
        return failed(
          `channel sessions could not be listed: ${String(err.message).slice(0, 200)}`,
          {
            toolPolicySource: null,
          },
        );
      }
      const { session, channelIds } = selectChannelSession(sessions, { agent, surface, channel });
      if (!session) {
        return failed(
          `no ${surface} channel session for ${agent} named ${channel}. File a hub ticket for the missing channel session. Do not ask a human to post.`,
          {
            toolPolicySource: null,
            channelIds,
            turnRan: false,
            passed: false,
            expectTool,
            expectToolPresent: false,
            expectToolCalled: false,
          },
        );
      }
      if (
        session.hasActiveRun === true ||
        (Array.isArray(session.activeRunIds) && session.activeRunIds.length)
      ) {
        return failed('channel session has a live turn; retry when it is idle', {
          toolPolicySource,
          sessionKey: session.key,
          turnRan: false,
          passed: false,
          expectTool,
        });
      }
      sessionKey = session.key;
    }

    let inventory = null;
    let deferredInventory = false;
    try {
      inventory = inventoryFromEffective(await rpc.toolsEffective(sessionKey, agent));
    } catch (err) {
      if (isHub && isUnknownSessionError(err)) {
        // Fresh hub-owned session keys do not exist in sessions.list before the first agent turn.
        // Read tools.effective again immediately after the turn so evidence reflects the live policy.
        deferredInventory = true;
      } else {
        const label = isHub ? 'hub session' : 'channel';
        return failed(
          `${label} tool policy could not be read: ${String(err.message).slice(0, 200)}`,
          {
            toolPolicySource,
            sessionKey,
            turnRan: false,
            passed: false,
            expectTool,
            inventoryStatus: 'unreadable',
            inventoryIncomplete: false,
          },
        );
      }
    }
    if (!inventory && !deferredInventory) {
      const label = isHub ? 'hub session' : 'channel';
      return failed(`${label} tool policy had no inventory`, {
        toolPolicySource,
        sessionKey,
        turnRan: false,
        passed: false,
        expectTool,
        inventoryStatus: 'unreadable',
        inventoryIncomplete: false,
      });
    }
    const pre = inventory
      ? classifyInventory({
          inventory,
          inventoryError: null,
          expectTool,
          toolCalls: [],
          deferredInventory: false,
        })
      : null;
    const base = {
      ...runtimeMeta,
      transport: 'gateway-rpc',
      method: 'agent',
      agent,
      surface,
      channel,
      sessionKey,
      toolPolicySource,
      deliver: false,
      messageTool: true,
      toolsPresent: inventory ? inventory.present.slice(0, 400) : [],
      toolsDenied: inventory ? inventory.denied.slice(0, 80) : [],
      expectTool,
      expectTarget,
      expectToolPresent: pre ? pre.expectToolPresent : null,
      expectToolDenied: pre ? pre.expectToolDenied : null,
      inventoryStatus: pre ? pre.inventoryStatus : null,
      inventoryIncomplete: pre ? pre.inventoryIncomplete : false,
      inventoryOmittedExecutedTools: [],
      turnRan: false,
      channelPostAttempted: false,
    };
    if (inventory && expectTool && !pre.expectToolPresent) {
      return {
        ...base,
        passed: false,
        toolDiscoveryPassed: false,
        operationalPassed: false,
        expectToolCalled: false,
        expectToolSucceeded: false,
        expectToolOutcome: 'not-called',
        expectTargetMatched: expectTarget ? false : null,
        expectReplyMatched: expectReply ? false : null,
        toolCalls: [],
        reply: null,
        runId: null,
      };
    }

    let stampFile = null;
    if (p.hubAgent != null && stampDir) {
      try {
        stampFile = await writeHubAgentStamp(stampDir, sessionKey, p.hubAgent);
      } catch (err) {
        return failed(
          `hub agent stamp could not be written: ${String(err.message).slice(0, 200)}`,
          { ...base, turnRan: false, passed: false },
        );
      }
    }
    const observations = [];
    const idempotencyKey = `verify-turn-${d.id}`;
    const params = {
      message,
      agentId: agent,
      sessionKey,
      timeout: timeoutSeconds,
      deliver: false,
      idempotencyKey,
      extraSystemPrompt: isHub ? VERIFY_HUB_SYSTEM_PROMPT : VERIFY_SYSTEM_PROMPT,
      ...(runTurnCfg.thinking ? { thinking: runTurnCfg.thinking } : {}),
    };
    const waitMs = (timeoutSeconds + runTurnCfg.graceSeconds) * 1000;
    const started = Date.now();
    let out;
    try {
      out = await rpc.runTurn({
        params,
        waitMs,
        onEvent: (frame) => {
          const obs = toolObservationFromEvent(frame);
          if (obs) observations.push(obs);
        },
      });
    } catch (err) {
      const toolCalls = callsFrom(observations.map((o) => o.call));
      const expectCall = expectTool
        ? toolCalls.find((call) => call.name === expectTool) || null
        : null;
      return failed(
        `gateway agent ${err.code ? `${err.code}: ` : ''}${String(err.message).slice(0, 300)}`,
        {
          ...base,
          turnRan: true,
          passed: false,
          operationalPassed: false,
          toolCalls,
          expectToolCalled: expectTool ? Boolean(expectCall) : null,
          expectToolSucceeded: expectTool ? expectCall?.ok === true : null,
          expectToolOutcome: expectTool
            ? !expectCall
              ? 'not-called'
              : expectCall.outcome || 'pending'
            : null,
          expectToolReply: expectCall?.reply || null,
          channelPostAttempted: toolCalls.some((call) => call.name === 'message'),
          durationMs: Date.now() - started,
        },
      );
    } finally {
      await clearHubAgentStamp(stampFile);
    }
    const durationMs = Date.now() - started;
    let postInventoryError = null;
    if (deferredInventory) {
      try {
        inventory = inventoryFromEffective(await rpc.toolsEffective(sessionKey, agent));
        if (!inventory) postInventoryError = 'hub session tool policy had no inventory';
      } catch (err) {
        postInventoryError = `hub session tool policy could not be read: ${String(err.message).slice(0, 200)}`;
      }
    }
    const toolCalls = callsFrom(observations.map((o) => o.call));
    const channelPostAttempted = toolCalls.some((call) => call.name === 'message');
    const final = out?.payload || {};
    const turnOk = !out?.deadline && final.status === 'ok';
    const post = classifyInventory({
      inventory,
      inventoryError: postInventoryError,
      expectTool,
      toolCalls,
      deferredInventory,
    });
    const expectToolOutcome = expectTool
      ? !post.expectCall
        ? 'not-called'
        : post.expectCall.outcome || 'pending'
      : null;
    const successfulExpectObs =
      expectTool && post.expectToolSucceeded
        ? observations.filter(
            (o) => o.call.name === expectTool && o.call.phase === 'result' && o.call.ok === true,
          )
        : [];
    const expectTargetMatched = expectTarget
      ? successfulExpectObs.some((o) => o.targetAgent === expectTarget)
      : null;
    const expectReplyMatched = expectReply
      ? successfulExpectObs.some(
          (o) => typeof o.replyText === 'string' && o.replyText.includes(expectReply),
        )
      : null;
    const targetAndReplyMatched =
      expectTarget && expectReply
        ? successfulExpectObs.some(
            (o) =>
              o.targetAgent === expectTarget &&
              typeof o.replyText === 'string' &&
              o.replyText.includes(expectReply),
          )
        : true;
    const expectTargetOk = !expectTarget || expectTargetMatched === true;
    const expectReplyOk = !expectReply || expectReplyMatched === true;
    const toolDiscoveryPassed = expectTool
      ? Boolean(post.expectToolPresent || post.expectToolOmittedAfterSuccess)
      : Boolean(inventory && !postInventoryError);
    const operationalPassed = expectTool
      ? Boolean(
          turnOk &&
            post.expectToolCalled &&
            post.expectToolSucceeded &&
            expectTargetOk &&
            expectReplyOk &&
            targetAndReplyMatched &&
            !channelPostAttempted,
        )
      : isHub
        ? Boolean(turnOk && toolCalls.length > 0 && !channelPostAttempted)
        : null;
    const passed =
      postInventoryError || !turnOk
        ? false
        : expectTool
          ? Boolean(toolDiscoveryPassed && !post.expectToolDenied && operationalPassed)
          : isHub && (toolCalls.length === 0 || channelPostAttempted)
            ? false
            : null;
    const evidence = {
      ...base,
      toolsPresent: inventory ? inventory.present.slice(0, 400) : [],
      toolsDenied: inventory ? inventory.denied.slice(0, 80) : [],
      expectToolPresent: post.expectToolPresent,
      expectToolDenied: post.expectToolDenied,
      expectToolCalled: post.expectToolCalled,
      expectToolSucceeded: post.expectToolSucceeded,
      expectToolOutcome,
      expectTarget,
      expectTargetMatched,
      expectReplyMatched,
      toolDiscoveryPassed,
      operationalPassed,
      expectToolReply: post.expectCall?.reply || null,
      inventoryStatus: post.inventoryStatus,
      inventoryIncomplete: post.inventoryIncomplete,
      inventoryOmittedExecutedTools: post.inventoryOmittedExecutedTools,
      turnRan: true,
      toolCalls,
      channelPostAttempted,
      passed,
      durationMs,
      idempotencyKey,
    };
    if (out?.deadline) {
      return failed(
        `turn aborted at the deadline (${timeoutSeconds}s + ${runTurnCfg.graceSeconds}s grace)`,
        { ...evidence, runId: out.accepted?.runId ?? null, killed: true },
      );
    }
    const outcome = {
      ...evidence,
      runId: final.runId ?? out?.accepted?.runId ?? null,
      status: final.status ?? null,
      reply: replyOf(final.result, runTurnCfg.maxReplyChars),
      ...usageOf(final.result),
    };
    if (controlApi?.enabled) {
      controlApi
        .postAudit(
          'sidecar.verify-turn.finished',
          {
            runId: outcome.runId,
            agent,
            surface,
            channel,
            sessionKey,
            toolPolicySource,
            expectTool,
            expectTarget,
            expectToolPresent: post.expectToolPresent,
            expectToolDenied: post.expectToolDenied,
            expectToolCalled: post.expectToolCalled,
            expectToolSucceeded: post.expectToolSucceeded,
            expectToolOutcome,
            expectTargetMatched,
            expectReplyMatched,
            toolDiscoveryPassed,
            operationalPassed,
            inventoryStatus: post.inventoryStatus,
            inventoryIncomplete: post.inventoryIncomplete,
            passed,
            channelPostAttempted,
            directive: d.id,
          },
          d.id,
        )
        .catch(() => {});
    }
    if (postInventoryError) return failed(postInventoryError, outcome);
    if (final.status === 'ok') return outcome;
    if (final.status === 'timeout')
      return failed(`turn timed out in the gateway (${final.summary || 'aborted'})`, outcome);
    return failed(
      `turn ended ${final.status || 'without a status'}: ${final.summary || 'no summary'}`,
      outcome,
    );
  };
}
