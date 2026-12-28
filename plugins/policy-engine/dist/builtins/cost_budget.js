"use strict";
/**
 * cost_budget — P1 shape parse/validate only.
 * evaluate may ALLOW always but expose thresholds on the result data.
 * Hard stop (pause/stop + IT continue) is Phase 2.
 *
 * Config:
 *   ask_thresholds_usd?: number[]
 *   max_cost_usd?: number
 *   reason?: string
 */

const { allow, deny } = require("../types");

/**
 * @param {unknown} v
 * @returns {boolean}
 */
function isNonNegFinite(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Validate config shape. Returns { ok, error?, normalized }.
 * @param {any} cfg
 */
function validateConfig(cfg) {
  if (!cfg || typeof cfg !== "object") {
    return { ok: false, error: "cost_budget config must be an object" };
  }

  /** @type {{ ask_thresholds_usd: number[], max_cost_usd?: number }} */
  const normalized = { ask_thresholds_usd: [] };

  if (cfg.ask_thresholds_usd !== undefined) {
    if (!Array.isArray(cfg.ask_thresholds_usd)) {
      return { ok: false, error: "ask_thresholds_usd must be an array of numbers" };
    }
    for (const t of cfg.ask_thresholds_usd) {
      if (!isNonNegFinite(t)) {
        return { ok: false, error: "ask_thresholds_usd entries must be non-negative finite numbers" };
      }
      normalized.ask_thresholds_usd.push(t);
    }
    normalized.ask_thresholds_usd.sort((a, b) => a - b);
  }

  if (cfg.max_cost_usd !== undefined) {
    if (!isNonNegFinite(cfg.max_cost_usd)) {
      return { ok: false, error: "max_cost_usd must be a non-negative finite number" };
    }
    normalized.max_cost_usd = cfg.max_cost_usd;
  }

  return { ok: true, normalized };
}

/**
 * @param {{ ask_thresholds_usd?: number[], max_cost_usd?: number, reason?: string, type?: string }} cfg
 * @returns {(ctx: object) => object}
 */
function costBudget(cfg) {
  const validation = validateConfig(cfg || {});
  if (!validation.ok) {
    // Factory-time invalid config → evaluator always fail-closed DENY
    const err = validation.error || "invalid cost_budget config";
    return function costBudgetInvalid() {
      return deny(`cost_budget invalid config: ${err}`, { policy: "cost_budget" });
    };
  }

  const { ask_thresholds_usd, max_cost_usd } = validation.normalized;

  return function costBudgetEvaluate(_ctx) {
    // P1: no hard stop — always ALLOW, expose thresholds for callers/P2.
    return allow("cost_budget P1 soft-only (hard stop in P2)", {
      policy: "cost_budget",
      data: {
        ask_thresholds_usd: ask_thresholds_usd.slice(),
        max_cost_usd,
        hardStop: false,
        phase: "P1-shape-only",
      },
    });
  };
}

module.exports = costBudget;
module.exports.costBudget = costBudget;
module.exports.validateConfig = validateConfig;
