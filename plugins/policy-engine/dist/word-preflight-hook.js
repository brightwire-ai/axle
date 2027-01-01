"use strict";
/**
 * before_tool_call enforcement for the opt-in Word request preflight.
 * Off unless plugin config wordRequestPreflight.enabled is true.
 * Diagnostics and block reasons carry field names and fixed codes only.
 */

const {
  decideChannelReply,
  checkDocxSavePreflight,
  normalizeWordPreflightPolicy,
} = require("./word-preflight");

const LOG_PREFIX = "[policy-engine]";
const TEXT_KEYS = ["message", "text", "content", "caption", "body", "markdown", "html"];
const HOLD_REASON = "word request reply held";
const SESSION_SURFACE_RE =
  /:(?:msteams|mattermost):(channel|group|direct|dm):(.+)$/i;
const DEST_KEYS = [
  "target",
  "to",
  "channelId",
  "channel_id",
  "conversationId",
  "conversation_id",
  "chatId",
  "chat_id",
  "destination",
  "targets",
  "recipients",
];
const ROUTE_KEYS = [
  "action",
  "channel",
  "target",
  "to",
  "channelId",
  "channel_id",
  "conversationId",
  "conversation_id",
  "chatId",
  "chat_id",
  "destination",
  "targets",
  "recipients",
  "accountId",
  "replyTo",
  "threadId",
  "thread_id",
  "messageId",
  "newRoot",
];
const READ_ONLY_ACTIONS = new Set([
  "read",
  "search",
  "list",
  "list-channels",
  "channel-list",
  "thread-list",
  "permissions",
  "status",
  "history",
  "fetch",
  "get",
  "members",
  "member-info",
  "channel-info",
]);
const CONTENT_ACTIONS = new Set([
  "send",
  "reply",
  "thread-reply",
  "broadcast",
  "sendattachment",
  "send-attachment",
  "sendwitheffect",
  "send-with-effect",
  "edit",
  "upload-file",
  "uploadfile",
  "poll",
]);
const NON_CONTENT_ACTIONS = new Set([
  "react",
  "unreact",
  "delete",
  "pin",
  "unpin",
  "emoji",
  "presence",
  "typing",
  "poll-vote",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalToolName(toolName) {
  const name = String(toolName || "");
  const cut = name.lastIndexOf("__");
  return cut >= 0 ? name.slice(cut + 2) : name;
}

function sessionKeyFrom(event, context) {
  const ev = isPlainObject(event) ? event : {};
  const ctx = isPlainObject(context) ? context : {};
  return String(ctx.sessionKey || ctx.sessionId || ev.sessionKey || ev.sessionId || "");
}

function flagEnabled(value) {
  if (value === true) return true;
  return typeof value === "string" && value.trim().toLowerCase() === "true";
}

function coerceWordPolicy(raw) {
  if (!isPlainObject(raw)) return raw;
  return {
    ...raw,
    enabled: flagEnabled(raw.enabled),
    channelAudienceGuard: flagEnabled(raw.channelAudienceGuard),
  };
}

function classifySession(sessionKey, context) {
  const key = String(sessionKey || "");
  const match = SESSION_SURFACE_RE.exec(key);
  if (match) {
    const kind = match[1].toLowerCase();
    const surface = kind === "dm" ? "direct" : kind;
    return { surface, conversationId: match[2], confirmedPrivate: surface === "direct" };
  }

  const ctx = isPlainObject(context) ? context : {};
  const chat =
    (ctx.channelContext && ctx.channelContext.chat) ||
    ctx.chat ||
    {};
  const chatType = String(
    ctx.conversationType || ctx.chatType || chat.type || chat.conversationType || ""
  ).toLowerCase();
  if (chatType === "personal" || chatType === "direct" || chatType === "dm") {
    return { surface: "direct", conversationId: "", confirmedPrivate: true };
  }
  if (chatType === "channel") {
    return { surface: "channel", conversationId: String(ctx.channelId || chat.id || ""), confirmedPrivate: false };
  }
  if (chatType === "groupchat" || chatType === "group") {
    return { surface: "group", conversationId: String(ctx.channelId || chat.id || ""), confirmedPrivate: false };
  }
  return { surface: "", conversationId: "", confirmedPrivate: false };
}

function classifyDestinationValue(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;

  const sessionMatch = SESSION_SURFACE_RE.exec(value);
  if (sessionMatch) {
    const kind = sessionMatch[1].toLowerCase();
    const surface = kind === "dm" ? "direct" : kind;
    return { surface, conversationId: sessionMatch[2], confirmedPrivate: surface === "direct" };
  }

  const lower = value.toLowerCase();
  if (lower.startsWith("user:") || lower.startsWith("dm:") || lower.startsWith("direct:")) {
    return {
      surface: "direct",
      conversationId: value.replace(/^(user|dm|direct):/i, ""),
      confirmedPrivate: true,
    };
  }
  if (lower.startsWith("channel:")) {
    return {
      surface: "channel",
      conversationId: value.slice("channel:".length),
      confirmedPrivate: false,
    };
  }
  if (lower.startsWith("group:") || lower.startsWith("groupchat:")) {
    return {
      surface: "group",
      conversationId: value.replace(/^(group|groupchat):/i, ""),
      confirmedPrivate: false,
    };
  }

  const id = lower.startsWith("conversation:") ? value.slice("conversation:".length) : value;
  if (/@thread\.tacv2(?:;|$)/i.test(id)) {
    return { surface: "channel", conversationId: id.split(";")[0], confirmedPrivate: false };
  }
  if (/@thread\.v2$/i.test(id)) {
    return { surface: "group", conversationId: id, confirmedPrivate: false };
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return { surface: "direct", conversationId: id, confirmedPrivate: true };
  }
  return { surface: "", conversationId: id, confirmedPrivate: false };
}

function destinationScan(params) {
  const p = isPlainObject(params) ? params : {};
  const values = [];
  let malformed = false;
  for (const key of DEST_KEYS) {
    if (!Object.hasOwn(p, key) || p[key] == null || p[key] === "") continue;
    const raw = p[key];
    if (typeof raw === "string" && raw.trim()) {
      values.push(raw.trim());
      continue;
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string" && entry.trim()) values.push(entry.trim());
        else malformed = true;
      }
      continue;
    }
    malformed = true;
  }
  return { values, malformed };
}

function classifyDelivery(sessionKey, context, params) {
  const session = classifySession(sessionKey, context);
  const scanned = destinationScan(params);
  const dests = scanned.values.map(classifyDestinationValue).filter(Boolean);
  const shared = dests.find((d) => d.surface === "channel" || d.surface === "group");
  if (shared) return shared;
  if (scanned.malformed || dests.some((d) => !d.surface)) {
    return { surface: "", conversationId: "", confirmedPrivate: false };
  }
  if (session.surface === "channel" || session.surface === "group" || !session.surface) {
    return session;
  }
  if (dests.length > 0) return dests[0];
  return session;
}

function allowlistOf(rawPolicy) {
  const raw = isPlainObject(rawPolicy) ? rawPolicy.verifiedAudienceIds : undefined;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id) => typeof id === "string" && id.trim()).map((id) => id.trim());
}

function audienceVerified(classified, allowlist) {
  if (!classified.conversationId || allowlist.length === 0) return false;
  return allowlist.includes(classified.conversationId);
}

function candidateReply(params) {
  const p = isPlainObject(params) ? params : {};
  for (const key of TEXT_KEYS) {
    if (typeof p[key] === "string") return p[key];
  }
  return "";
}

function rewriteNeutral(params, text) {
  const p = isPlainObject(params) ? params : {};
  const next = {};
  for (const key of ROUTE_KEYS) {
    if (!Object.hasOwn(p, key)) continue;
    const value = p[key];
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
      next[key] = value;
    } else if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      next[key] = value.slice();
    }
  }
  next.message = text;
  for (const key of ["message", "text", "content"]) {
    if (Object.hasOwn(p, key) || key === "message") next[key] = text;
  }
  return next;
}

function stripPreflight(params) {
  if (!isPlainObject(params) || !Object.hasOwn(params, "preflight")) return null;
  const next = { ...params };
  delete next.preflight;
  return next;
}

function personVerifiedFrom(context, classified) {
  if (classified && classified.confirmedPrivate === true) return true;
  const ctx = isPlainObject(context) ? context : {};
  if (ctx.personVerified === true) return true;
  const requester = isPlainObject(ctx.requester) ? ctx.requester : {};
  return requester.verified === true;
}

function saveInputFrom(params, sessionKey, classified, context) {
  const p = isPlainObject(params) ? params : {};
  const pre = isPlainObject(p.preflight) ? p.preflight : {};
  const fields = isPlainObject(pre.fields) ? pre.fields : pre;
  return {
    format: p.format,
    fields,
    currentContextId: sessionKey,
    personVerified: personVerifiedFrom(context, classified),
  };
}

function refuseReason(decision) {
  if (decision.reason === "missing-required-fields") {
    return `missing required fields: ${decision.missingFields.join(", ")}`;
  }
  return `word document save refused: ${decision.reason}`;
}

function normalizeAction(action) {
  return String(action || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
}

function hasContentFields(params) {
  const p = isPlainObject(params) ? params : {};
  for (const key of TEXT_KEYS) {
    if (typeof p[key] === "string" && p[key]) return true;
  }
  return (
    Object.hasOwn(p, "presentation") ||
    Object.hasOwn(p, "interactive") ||
    Object.hasOwn(p, "attachments") ||
    Object.hasOwn(p, "media") ||
    Object.hasOwn(p, "mediaUrl") ||
    Object.hasOwn(p, "filePath")
  );
}

/**
 * @param {() => object} getPolicy
 * @returns {(event: object, context: object) => object|undefined}
 */
function createWordPreflightHandler(getPolicy) {
  return function wordPreflightHandler(event, context) {
    const policyRaw = coerceWordPolicy(typeof getPolicy === "function" ? getPolicy() : {});
    const policy = normalizeWordPreflightPolicy(policyRaw);
    if (!policy.enabled) return undefined;

    const ev = isPlainObject(event) ? event : {};
    const params = isPlainObject(ev.params) ? ev.params : {};
    const tool = canonicalToolName(ev.toolName);
    const sessionKey = sessionKeyFrom(ev, context);
    const classified = classifyDelivery(sessionKey, context, params);
    const allowlist = allowlistOf(policyRaw);

    if (tool === "message") {
      if (!policy.channelAudienceGuard) return undefined;
      const action = normalizeAction(params.action);
      if (READ_ONLY_ACTIONS.has(action)) return undefined;
      if (!CONTENT_ACTIONS.has(action) && NON_CONTENT_ACTIONS.has(action) && !hasContentFields(params)) {
        return undefined;
      }
      if (!CONTENT_ACTIONS.has(action) && !NON_CONTENT_ACTIONS.has(action)) {
        console.warn(`${LOG_PREFIX} HOLD word-reply reason=action-unknown`);
        return { block: true, blockReason: HOLD_REASON };
      }

      const decision = decideChannelReply({
        policy,
        surface: classified.surface,
        directedMention:
          params.mention === true ||
          (isPlainObject(context) && context.directedMention === true),
        audienceVerified: audienceVerified(classified, allowlist),
        confirmedPrivate: classified.confirmedPrivate,
        candidateReply: candidateReply(params),
      });

      if (decision.action === "deliver") return undefined;
      if (decision.action === "hold") {
        console.warn(`${LOG_PREFIX} HOLD word-reply reason=${decision.reason}`);
        return { block: true, blockReason: HOLD_REASON };
      }
      console.warn(`${LOG_PREFIX} REWRITE word-reply reason=${decision.reason}`);
      return { params: rewriteNeutral(params, decision.text) };
    }

    if (tool === "office_document_save") {
      const decision = checkDocxSavePreflight({
        policy,
        ...saveInputFrom(params, sessionKey, classified, context),
      });
      if (decision.decision === "refuse") {
        const reason = refuseReason(decision);
        console.warn(`${LOG_PREFIX} REFUSE word-save reason=${decision.reason}`);
        return { block: true, blockReason: reason };
      }
      if (decision.reason === "no-required-fields") {
        console.warn(`${LOG_PREFIX} REFUSE word-save reason=no-required-fields`);
        return { block: true, blockReason: "word document save refused: no-required-fields" };
      }
      const stripped = stripPreflight(params);
      return stripped ? { params: stripped } : undefined;
    }

    return undefined;
  };
}

module.exports = {
  createWordPreflightHandler,
  classifySession,
  canonicalToolName,
};
