"use strict";
/**
 * Tier merge + numeric min-merge.
 *
 * Stack build order for evaluation list: session → agent → admin.
 * (Session first so session-local gates run before broader tiers; numeric
 * caps are min-merged so a child cannot loosen a parent.)
 *
 * Min-merge keys:
 *   - tool_cap.max_calls
 *   - cost_budget.max_cost_usd
 *
 * Deny-lists union across tiers.
 * Child cannot loosen parent caps.
 */

const { mergeTurnReadBudgetConfigs } = require("./turn-read-budget-enforcer");

const MIN_MERGE_KEYS = Object.freeze({
  tool_cap: Object.freeze(["max_calls"]),
  cost_budget: Object.freeze(["max_cost_usd"]),
});

/**
 * @param {unknown} v
 * @returns {v is number}
 */
function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Collect numeric values for a policy type + field across policy arrays.
 * @param {Array<any[]>} tiers
 * @param {string} type
 * @param {string} field
 * @returns {number[]}
 */
function collectNumeric(tiers, type, field) {
  /** @type {number[]} */
  const vals = [];
  for (const tier of tiers) {
    if (!Array.isArray(tier)) continue;
    for (const p of tier) {
      if (!p || typeof p !== "object") continue;
      if (p.type !== type) continue;
      if (isFiniteNumber(p[field])) vals.push(p[field]);
    }
  }
  return vals;
}

/**
 * Min of finite numbers; undefined if none.
 * @param {number[]} vals
 * @returns {number|undefined}
 */
function minOf(vals) {
  if (!vals.length) return undefined;
  return vals.reduce((a, b) => (a < b ? a : b));
}

/**
 * Union string lists from a field across policies of a given type.
 * @param {Array<any[]>} tiers
 * @param {string} type
 * @param {string} field
 * @returns {string[]|undefined}
 */
function unionStringLists(tiers, type, field) {
  /** @type {Set<string>} */
  const set = new Set();
  let seen = false;
  for (const tier of tiers) {
    if (!Array.isArray(tier)) continue;
    for (const p of tier) {
      if (!p || typeof p !== "object") continue;
      if (p.type !== type) continue;
      const arr = p[field];
      if (!Array.isArray(arr)) continue;
      seen = true;
      for (const item of arr) {
        if (typeof item === "string" && item.length) set.add(item);
      }
    }
  }
  if (!seen) return undefined;
  return Array.from(set);
}

/**
 * Clone a declarative policy shallowly.
 * @param {any} p
 */
function clonePolicy(p) {
  if (typeof p === "function") return p;
  if (!p || typeof p !== "object") return p;
  return { ...p };
}

/**
 * Apply effective min-merged numeric caps onto the first matching policy
 * of each type in the output list; strip duplicate type entries' cap fields
 * so the tightest value wins once.
 *
 * Strategy:
 * 1. Compute effective mins across all tiers.
 * 2. Flatten session → agent → admin (preserve order, clone entries).
 * 3. For types with min-merge, stamp effective values onto every instance
 *    (so any single evaluator sees the tightest cap).
 * 4. Union deny-lists (tools for approve_gate when mode=deny, etc.).
 *
 * @param {{ session?: any[], agent?: any[], admin?: any[] }} tiers
 * @returns {any[]}
 */
function buildPolicyList(tiers) {
  const session = (tiers && tiers.session) || [];
  const agent = (tiers && tiers.agent) || [];
  const admin = (tiers && tiers.admin) || [];
  const allTiers = [session, agent, admin];

  /** @type {Record<string, Record<string, number>>} */
  const effective = {};
  for (const [type, fields] of Object.entries(MIN_MERGE_KEYS)) {
    effective[type] = {};
    for (const field of fields) {
      const m = minOf(collectNumeric(allTiers, type, field));
      if (m !== undefined) effective[type][field] = m;
    }
  }

  // Union deny tool lists for approve_gate (mode=deny) and generic denyLists
  const approveGateToolsUnion = unionStringLists(allTiers, "approve_gate", "tools");

  const flat = [];
  for (const tier of allTiers) {
    if (!Array.isArray(tier)) continue;
    for (const p of tier) {
      flat.push(clonePolicy(p));
    }
  }

  // Stamp min-merged caps + unioned lists onto declarative policies
  for (const p of flat) {
    if (!p || typeof p !== "object" || typeof p.type !== "string") continue;
    const caps = effective[p.type];
    if (caps) {
      for (const [field, value] of Object.entries(caps)) {
        p[field] = value;
      }
    }
    if (p.type === "approve_gate" && approveGateToolsUnion) {
      p.tools = approveGateToolsUnion.slice();
    }
  }

  // Collapse types with numeric min-merge to a single policy so stacked
  // identical counters (tool_cap) do not multi-increment per evaluate.
  // Also collapse turn_read_budget entries in parent-to-child order
  // (admin -> agent -> session) so a child cannot loosen a parent budget.
  // sideEffectTools cannot reclassify remote reads, discovery, or metered shell tools.
  const collectTurnBudgets = (tier) =>
    Array.isArray(tier)
      ? tier.filter((p) => p && typeof p === "object" && p.type === "turn_read_budget")
      : [];
  const turnBudgetEntries = [
    ...collectTurnBudgets(admin),
    ...collectTurnBudgets(agent),
    ...collectTurnBudgets(session),
  ];
  const mergedTurnBudget = turnBudgetEntries.length
    ? { type: "turn_read_budget", ...mergeTurnReadBudgetConfigs(turnBudgetEntries) }
    : null;

  const collapsed = [];
  /** @type {Set<string>} */
  const seenMinMergeTypes = new Set();
  let insertedTurnBudget = false;
  for (const p of flat) {
    if (p && typeof p === "object" && p.type === "turn_read_budget") {
      if (insertedTurnBudget) continue;
      insertedTurnBudget = true;
      collapsed.push(mergedTurnBudget);
      continue;
    }
    if (p && typeof p === "object" && typeof p.type === "string" && MIN_MERGE_KEYS[p.type]) {
      if (seenMinMergeTypes.has(p.type)) continue;
      seenMinMergeTypes.add(p.type);
      collapsed.push(p);
      continue;
    }
    collapsed.push(p);
  }

  return collapsed;
}

/**
 * Build a ready-to-evaluate engine from tiered policy inputs.
 *
 * @param {{
 *   session?: any[],
 *   agent?: any[],
 *   admin?: any[],
 *   builtins?: Record<string, Function>,
 * }} input
 * @param {{ evaluate: Function, createEngine?: Function }} engineMod
 */
function buildEngine(input, engineMod) {
  const policies = buildPolicyList({
    session: input && input.session,
    agent: input && input.agent,
    admin: input && input.admin,
  });
  const builtins = (input && input.builtins) || undefined;
  if (engineMod && typeof engineMod.createEngine === "function") {
    return engineMod.createEngine(policies, { builtins });
  }
  return {
    policies,
    evaluate(ctx) {
      return engineMod.evaluate(policies, ctx, { builtins });
    },
  };
}

/**
 * Inspect effective numeric caps without building full list (test helper).
 * @param {{ session?: any[], agent?: any[], admin?: any[] }} tiers
 */
function effectiveCaps(tiers) {
  const session = (tiers && tiers.session) || [];
  const agent = (tiers && tiers.agent) || [];
  const admin = (tiers && tiers.admin) || [];
  const allTiers = [session, agent, admin];
  /** @type {Record<string, number|undefined>} */
  const out = {
    max_calls: minOf(collectNumeric(allTiers, "tool_cap", "max_calls")),
    max_cost_usd: minOf(collectNumeric(allTiers, "cost_budget", "max_cost_usd")),
  };
  return out;
}

module.exports = {
  MIN_MERGE_KEYS,
  buildPolicyList,
  buildEngine,
  effectiveCaps,
  minOf,
  collectNumeric,
};
