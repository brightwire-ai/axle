"use strict";
/**
 * turn_read_budget — declarative policy builtin backed by the per-turn read budget ledger.
 *
 * Shares one enforcer per canonical config across repeated evaluate() /
 * evaluateStacked() calls so counters accumulate across nested calls and
 * invocations of the same turn. On the before_tool_call hook path,
 * index.js sets ctx.meta.turnReadBudgetHandled = true to avoid double-counting.
 */

const { allow, deny } = require("../types");
const {
  createTurnReadBudgetEnforcer,
  formatBlockReason,
  canonicalJson,
} = require("../turn-read-budget-enforcer");

/** @type {Map<string, ReturnType<typeof createTurnReadBudgetEnforcer>>} */
const enforcers = new Map();

/**
 * @param {any} cfg
 */
function enforcerForConfig(cfg) {
  const key = canonicalJson(cfg && typeof cfg === "object" ? cfg : {});
  let enforcer = enforcers.get(key);
  if (!enforcer) {
    enforcer = createTurnReadBudgetEnforcer(cfg);
    enforcers.set(key, enforcer);
  }
  return enforcer;
}

/**
 * @param {any} cfg
 */
function turnReadBudget(cfg) {
  const enforcer = enforcerForConfig(cfg);
  return function turnReadBudgetEvaluate(ctx) {
    const c = ctx && typeof ctx === "object" ? ctx : {};
    if (c.meta && c.meta.turnReadBudgetHandled === true) {
      return allow(undefined, { policy: "turn_read_budget", data: c.data });
    }
    const phase = c.phase;
    const isToolPhase =
      phase === "before_tool" || (phase == null && typeof c.toolName === "string");
    if (!isToolPhase) {
      return allow(undefined, { policy: "turn_read_budget", data: c.data });
    }

    const decision = enforcer.admitToolCall(c, c);
    if (!decision.allow) {
      return deny(formatBlockReason(decision), {
        policy: "turn_read_budget",
        data: decision,
      });
    }
    const preservedData = Object.prototype.hasOwnProperty.call(c, "data") ? c.data : undefined;
    return allow(undefined, {
      policy: "turn_read_budget",
      data: preservedData,
    });
  };
}

/**
 * Drop turn state from all cached declarative enforcers.
 * @param {string} turnId
 */
function endTurn(turnId) {
  for (const enforcer of enforcers.values()) {
    enforcer.endTurn(turnId);
  }
}

/**
 * Snapshot counts from cached declarative enforcers for a turn (first match or zeros).
 * @param {string} turnId
 */
function snapshot(turnId) {
  for (const enforcer of enforcers.values()) {
    const snap = enforcer.snapshot(turnId);
    if (
      snap.limits !== null ||
      snap.counts.remoteReads > 0 ||
      snap.counts.discovery > 0 ||
      snap.counts.refused > 0
    ) {
      return snap;
    }
  }
  return {
    counts: { remoteReads: 0, discovery: 0, nestedReads: 0, invocations: 0, refused: 0 },
    limits: null,
  };
}

function resetAll() {
  for (const enforcer of enforcers.values()) {
    enforcer.endAllTurns();
  }
  enforcers.clear();
}

module.exports = turnReadBudget;
module.exports.turnReadBudget = turnReadBudget;
module.exports.endTurn = endTurn;
module.exports.snapshot = snapshot;
module.exports.resetAll = resetAll;
