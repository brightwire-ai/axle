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
const TEXT_KEYS = ["message", "text", "content"];
const MEDIA_KEYS = ["mediaUrl", "media", "path", "filePath", "file", "mediaUrls", "attachments"];
const REPLY_ACTIONS = new Set(["send", "reply", "thread-reply", "thread_reply"]);
const HOLD_REASON = "word request reply held";
const SESSION_SURFACE_RE =
  /:(?:msteams|mattermost):(channel|group|direct|dm):(.+)$/i;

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
  const next = { ...(isPlainObject(params) ? params : {}) };
  let wrote = false;
  for (const key of TEXT_KEYS) {
    if (typeof next[key] === "string" || key === "message") {
      next[key] = text;
      wrote = true;
    }
  }
  if (!wrote) next.message = text;
  for (const key of MEDIA_KEYS) {
    if (Object.hasOwn(next, key)) delete next[key];
  }
  return next;
}

function stripPreflight(params) {
  if (!isPlainObject(params) || !Object.hasOwn(params, "preflight")) return null;
  const next = { ...params };
  delete next.preflight;
  return next;
}

function saveInputFrom(params, sessionKey, classified) {
  const p = isPlainObject(params) ? params : {};
  const pre = isPlainObject(p.preflight) ? p.preflight : {};
  const fields = isPlainObject(pre.fields) ? pre.fields : pre;
  return {
    format: p.format,
    fields,
    currentContextId:
      typeof pre.currentContextId === "string" && pre.currentContextId
        ? pre.currentContextId
        : sessionKey,
    personVerified: pre.personVerified === true || classified.confirmedPrivate === true,
  };
}

function refuseReason(decision) {
  if (decision.reason === "missing-required-fields") {
    return `missing required fields: ${decision.missingFields.join(", ")}`;
  }
  return `word document save refused: ${decision.reason}`;
}

function contentHasArtifactHandle(params) {
  return (
    isPlainObject(params) &&
    typeof params.content === "string" &&
    params.content.includes("axle-artifact:")
  );
}

/**
 * @param {() => object} getPolicy
 * @returns {(event: object, context: object) => object|undefined}
 */
function createWordPreflightHandler(getPolicy) {
  return function wordPreflightHandler(event, context) {
    const policyRaw = typeof getPolicy === "function" ? getPolicy() : {};
    const policy = normalizeWordPreflightPolicy(policyRaw);
    if (!policy.enabled) return undefined;

    const ev = isPlainObject(event) ? event : {};
    const params = isPlainObject(ev.params) ? ev.params : {};
    const tool = canonicalToolName(ev.toolName);
    const sessionKey = sessionKeyFrom(ev, context);
    const classified = classifySession(sessionKey, context);
    const allowlist = allowlistOf(policyRaw);

    if (tool === "message") {
      const action = String(params.action || "").trim().toLowerCase();
      if (!REPLY_ACTIONS.has(action)) return undefined;
      if (!policy.channelAudienceGuard) return undefined;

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
        ...saveInputFrom(params, sessionKey, classified),
      });
      if (decision.decision === "refuse") {
        const reason = refuseReason(decision);
        console.warn(`${LOG_PREFIX} REFUSE word-save reason=${decision.reason}`);
        return { block: true, blockReason: reason };
      }
      // The artifact-outbox hook runs earlier and rebuilds params from the
      // original call. Leave those calls unchanged here so that rewrite stays;
      // that plugin drops preflight itself.
      if (contentHasArtifactHandle(params)) return undefined;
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
