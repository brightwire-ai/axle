"use strict";
/**
 * approve_gate — if tool name is in the configured list → ASK
 * (or DENY if mode === "deny"); else ALLOW.
 *
 * Config:
 *   tools: string[]     — tool names that require gate
 *   mode?: "ask"|"deny" — default "ask"
 *   reason?: string
 */

const { allow, ask, deny } = require("../types");

/**
 * @param {{ tools?: string[], mode?: string, reason?: string, type?: string }} cfg
 * @returns {(ctx: { toolName?: string, phase?: string }) => object}
 */
function approveGate(cfg) {
  const tools = Array.isArray(cfg && cfg.tools)
    ? cfg.tools.filter((t) => typeof t === "string" && t.length > 0)
    : [];
  const toolSet = new Set(tools);
  const mode = cfg && cfg.mode === "deny" ? "deny" : "ask";
  const reasonBase =
    (cfg && typeof cfg.reason === "string" && cfg.reason) ||
    "tool requires human approval";

  return function approveGateEvaluate(ctx) {
    const name = ctx && typeof ctx.toolName === "string" ? ctx.toolName : "";
    if (!name || !toolSet.has(name)) {
      return allow(undefined, { policy: "approve_gate" });
    }
    if (mode === "deny") {
      return deny(reasonBase, { policy: "approve_gate" });
    }
    return ask(reasonBase, { policy: "approve_gate" });
  };
}

module.exports = approveGate;
module.exports.approveGate = approveGate;
