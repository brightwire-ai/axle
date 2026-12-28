"use strict";
/**
 * tool_cap — per-session call counter.
 * DENY when the next call would exceed max_calls.
 *
 * Config:
 *   max_calls: number (required, finite >= 0)
 *   reason?: string
 *
 * State: in-memory Map sessionId → count (P1).
 * Counting applies on phase "before_tool" (default when toolName present).
 *
 * Commit semantics:
 *   - Default (ctx.meta.commit !== false): increment on ALLOW path.
 *   - Check-only (ctx.meta.commit === false): under-cap → ALLOW without
 *     increment so ASK/approval can defer consumption until allow.
 *   - noteToolAllowed(sessionId): explicit post-allow increment (hook path).
 */

const { allow, deny } = require("../types");

/** @type {Map<string, number>} */
const sessionCounts = new Map();

/**
 * @param {string} sessionId
 * @returns {number}
 */
function getCount(sessionId) {
  const id = String(sessionId || "");
  return sessionCounts.has(id) ? /** @type {number} */ (sessionCounts.get(id)) : 0;
}

/**
 * @param {string} sessionId
 */
function resetCount(sessionId) {
  sessionCounts.delete(String(sessionId || ""));
}

function resetAll() {
  sessionCounts.clear();
}

/**
 * Increment session counter after a tool is allowed to proceed.
 * Used by before_tool_call hook after check-only evaluate (commit:false).
 * @param {string} [sessionId]
 */
function noteToolAllowed(sessionId) {
  const id = String(sessionId || "default");
  const current = getCount(id);
  sessionCounts.set(id, current + 1);
  return current + 1;
}

/**
 * @param {{ max_calls?: number, reason?: string, type?: string }} cfg
 * @returns {(ctx: { sessionId?: string, phase?: string, toolName?: string, meta?: { commit?: boolean }, data?: any }) => object}
 */
function toolCap(cfg) {
  const maxRaw = cfg && cfg.max_calls;
  const maxCalls = typeof maxRaw === "number" && Number.isFinite(maxRaw) ? maxRaw : NaN;
  const reasonBase =
    (cfg && typeof cfg.reason === "string" && cfg.reason) ||
    "tool call cap exceeded";

  return function toolCapEvaluate(ctx) {
    if (!Number.isFinite(maxCalls) || maxCalls < 0) {
      return deny("tool_cap invalid max_calls (fail-closed)", { policy: "tool_cap" });
    }

    const phase = ctx && ctx.phase;
    const toolName = ctx && ctx.toolName;
    // Only count tool executions; allow other phases through.
    const isToolPhase =
      phase === "before_tool" || (phase == null && typeof toolName === "string");
    if (!isToolPhase) {
      return allow(undefined, { policy: "tool_cap" });
    }

    const sessionId = (ctx && ctx.sessionId) || "default";
    const current = getCount(sessionId);
    if (current + 1 > maxCalls) {
      return deny(
        `${reasonBase} (${current}/${maxCalls})`,
        {
          policy: "tool_cap",
          data: { sessionId, count: current, max_calls: maxCalls },
        }
      );
    }

    // Preserve ctx.data so param-rewrite chains are not clobbered by diagnostics.
    const preservedData =
      ctx && Object.prototype.hasOwnProperty.call(ctx, "data") ? ctx.data : undefined;

    // Reserve/increment only when commit is not explicitly false.
    // Hook path uses commit:false then noteToolAllowed after real allow.
    const shouldCommit = !(ctx && ctx.meta && ctx.meta.commit === false);
    if (shouldCommit) {
      sessionCounts.set(String(sessionId), current + 1);
    }
    return allow(undefined, {
      policy: "tool_cap",
      data: preservedData,
    });
  };
}

module.exports = toolCap;
module.exports.toolCap = toolCap;
module.exports.getCount = getCount;
module.exports.resetCount = resetCount;
module.exports.resetAll = resetAll;
module.exports.noteToolAllowed = noteToolAllowed;
module.exports._sessionCounts = sessionCounts;
