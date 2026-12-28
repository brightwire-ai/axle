"use strict";
/**
 * Ordered policy composition.
 *
 * Rules (Casey-locked):
 * 1. Policies run in order
 * 2. DENY short-circuits immediately
 * 3. ASK accumulates; later DENY still wins; if no DENY, return first ASK
 * 4. ALLOW continues; optional data rewrite chains forward
 * 5. Exception → DENY fail-closed
 */

const { VERDICT, normalizeResult, deny } = require("./types");

/**
 * @typedef {object} PolicyContext
 * @property {string} [sessionId]
 * @property {string} [agentId]
 * @property {string} [phase] - e.g. before_tool | before_turn | after_usage
 * @property {string} [toolName]
 * @property {any} [data]
 * @property {Record<string, any>} [meta]
 */

/**
 * A policy is either a function (ctx) => result, or a declarative object
 * with { type, ...params } resolved via a builtins map.
 * @typedef {((ctx: PolicyContext) => any) | { type: string, [k: string]: any }} Policy
 */

/**
 * Evaluate an ordered list of policies against a context.
 *
 * @param {Policy[]} policies
 * @param {PolicyContext} ctx
 * @param {{ builtins?: Record<string, (cfg: any) => (ctx: PolicyContext) => any> }} [opts]
 * @returns {{ verdict: string, reason?: string, data?: any, policy?: string, asks?: Array<{reason?: string, policy?: string}> }}
 */
function evaluate(policies, ctx, opts) {
  const list = Array.isArray(policies) ? policies : [];
  const builtins = (opts && opts.builtins) || {};
  /** @type {PolicyContext} */
  let current = ctx && typeof ctx === "object" ? { ...ctx } : {};
  /** @type {Array<{reason?: string, policy?: string}>} */
  const asks = [];
  /** @type {{ verdict: string, reason?: string, data?: any, policy?: string } | null} */
  let firstAsk = null;

  for (let i = 0; i < list.length; i++) {
    const policy = list[i];
    let fn;
    let policyName = `policy[${i}]`;

    try {
      if (typeof policy === "function") {
        fn = policy;
        policyName = policy.name || policyName;
      } else if (policy && typeof policy === "object" && typeof policy.type === "string") {
        policyName = policy.type;
        const factory = builtins[policy.type];
        if (typeof factory !== "function") {
          return deny(`unknown policy type: ${policy.type}`, {
            policy: policy.type,
          });
        }
        fn = factory(policy);
        if (typeof fn !== "function") {
          return deny(`policy factory did not return evaluator: ${policy.type}`, {
            policy: policy.type,
          });
        }
      } else {
        return deny("invalid policy entry (not function or {type})", {
          policy: policyName,
        });
      }

      const raw = fn(current);
      const result = normalizeResult(raw);

      if (result.verdict === VERDICT.DENY) {
        return {
          verdict: VERDICT.DENY,
          reason: result.reason || `denied by ${policyName}`,
          policy: result.policy || policyName,
          data: result.data !== undefined ? result.data : current.data,
          asks: asks.length ? asks : undefined,
        };
      }

      if (result.verdict === VERDICT.ASK) {
        const askEntry = {
          reason: result.reason,
          policy: result.policy || policyName,
        };
        asks.push(askEntry);
        if (!firstAsk) {
          firstAsk = {
            verdict: VERDICT.ASK,
            reason: result.reason || `ask by ${policyName}`,
            policy: result.policy || policyName,
            data: result.data !== undefined ? result.data : current.data,
          };
        }
        // data may still chain on ASK
        if (result.data !== undefined) {
          current = { ...current, data: result.data };
        }
        continue;
      }

      // ALLOW — chain optional data rewrite
      if (result.data !== undefined) {
        current = { ...current, data: result.data };
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      return deny(`policy exception (fail-closed): ${msg}`, {
        policy: policyName,
      });
    }
  }

  if (firstAsk) {
    return {
      ...firstAsk,
      data: current.data,
      asks,
    };
  }

  return {
    verdict: VERDICT.ALLOW,
    data: current.data,
  };
}

/**
 * Build a bound evaluator from a policy list + builtins.
 * @param {Policy[]} policies
 * @param {{ builtins?: Record<string, Function> }} [opts]
 */
function createEngine(policies, opts) {
  const frozen = Array.isArray(policies) ? policies.slice() : [];
  return {
    policies: frozen,
    /**
     * @param {PolicyContext} ctx
     */
    evaluate(ctx) {
      return evaluate(frozen, ctx, opts);
    },
  };
}

module.exports = {
  evaluate,
  createEngine,
};
