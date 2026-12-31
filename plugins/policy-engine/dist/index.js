"use strict";
/**
 * policy-engine — Phase 1 enterprise meta-harness policy-as-code engine
 *
 * Plugin owns:
 *   plugins.entries.policy-engine.config.enabled (default true)
 *   plugins.entries.policy-engine.config.adminPolicies (hub/IT Tier-0)
 *
 * Exposes:
 *   api.runtime.policyEngine = { evaluate, buildEngine, builtins, getStatus, ... }
 *
 * Attaches before_tool_call (priority 80) for gateway tool-boundary enforcement.
 */

const types = require("./types");
const engine = require("./engine");
const builder = require("./builder");
const approveGate = require("./builtins/approve_gate");
const toolCap = require("./builtins/tool_cap");
const costBudget = require("./builtins/cost_budget");
const { decideSubagentSpawn } = require("./card-spawn");
const {
  DEFAULT_SPECIALISTS_PATH,
  decideSpecialistRedirect,
  resetCache: resetSpecialistRedirectCache,
} = require("./specialist-redirect");
const { createWordPreflightHandler } = require("./word-preflight-hook");

const LOG_PREFIX = "[policy-engine]";

const builtins = Object.freeze({
  approve_gate: approveGate,
  tool_cap: toolCap,
  cost_budget: costBudget,
});

/** @type {{ enabled: boolean, adminPolicies: any[], specialistRedirects: boolean, specialistsPath: string, wordRequestPreflight: object }} */
let STATE = {
  enabled: true,
  adminPolicies: [],
  specialistRedirects: false,
  specialistsPath: DEFAULT_SPECIALISTS_PATH,
  wordRequestPreflight: { enabled: false },
};

function normalizeWordRequestPreflight(raw) {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { enabled: false };
}

function normalizeSpecialistRedirects(raw) {
  if (raw === true || raw === "true" || raw === 1) return true;
  if (raw === false || raw === "false" || raw === 0) return false;
  return process.env.AXLE_SPECIALIST_REDIRECTS === "true";
}

function normalizeSpecialistsPath(raw) {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  const envPath = process.env.AXLE_SPECIALISTS_INDEX_PATH;
  if (typeof envPath === "string" && envPath.trim()) return envPath.trim();
  return DEFAULT_SPECIALISTS_PATH;
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
function normalizeEnabled(raw) {
  if (raw === false || raw === "false" || raw === 0) return false;
  return true;
}

/**
 * @param {unknown} raw
 * @returns {any[]}
 */
function normalizeAdminPolicies(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p) => p && (typeof p === "function" || typeof p === "object"));
}

/**
 * Build + evaluate with tier stacking.
 * Admin policies always come from plugin config STATE unless overridden.
 *
 * @param {{
 *   session?: any[],
 *   agent?: any[],
 *   admin?: any[],
 *   ctx?: object,
 * }} input
 */
function evaluateStacked(input) {
  if (!STATE.enabled) {
    return types.allow("policy-engine disabled");
  }
  const admin =
    input && input.admin !== undefined ? input.admin : STATE.adminPolicies;
  const eng = builder.buildEngine(
    {
      session: (input && input.session) || [],
      agent: (input && input.agent) || [],
      admin,
      builtins,
    },
    engine
  );
  return eng.evaluate((input && input.ctx) || {});
}

/**
 * Convenience: evaluate a flat policy list (already ordered).
 * @param {any[]} policies
 * @param {object} ctx
 */
function evaluate(policies, ctx) {
  if (!STATE.enabled) {
    return types.allow("policy-engine disabled");
  }
  return engine.evaluate(policies, ctx || {}, { builtins });
}

/**
 * @param {{ session?: any[], agent?: any[], admin?: any[] }} tiers
 */
function buildEngineFromTiers(tiers) {
  return builder.buildEngine(
    {
      session: (tiers && tiers.session) || [],
      agent: (tiers && tiers.agent) || [],
      admin:
        tiers && tiers.admin !== undefined ? tiers.admin : STATE.adminPolicies,
      builtins,
    },
    engine
  );
}

function getStatus() {
  return {
    enabled: STATE.enabled,
    adminPolicyCount: STATE.adminPolicies.length,
    adminPolicies: STATE.adminPolicies.map((p) =>
      p && typeof p === "object"
        ? { type: p.type, ...(p.max_calls !== undefined ? { max_calls: p.max_calls } : {}), ...(p.max_cost_usd !== undefined ? { max_cost_usd: p.max_cost_usd } : {}) }
        : { type: typeof p }
    ),
    builtins: Object.keys(builtins),
    verdicts: { ...types.VERDICT },
  };
}

/**
 * Truncate operator-facing strings (no secrets assumed in policy reasons).
 * @param {unknown} s
 * @param {number} max
 */
function truncateStr(s, max) {
  const str = s == null ? "" : String(s);
  if (str.length <= max) return str;
  if (max <= 1) return str.slice(0, max);
  return str.slice(0, max - 1) + "…";
}

/**
 * Post-allow tool_cap increment for check-then-commit hook path.
 * @param {string} [sessionId]
 */
function noteToolAllowed(sessionId) {
  if (!STATE.enabled) return 0;
  return toolCap.noteToolAllowed(sessionId);
}

/**
 * Map engine verdict → OpenClaw before_tool_call result.
 * @param {object} result
 * @param {object} evalCtx
 * @param {unknown} originalParams
 */
function mapVerdictToHookResult(result, evalCtx, originalParams) {
  const verdict = result && result.verdict;

  if (verdict === types.VERDICT.DENY) {
    const reason = truncateStr(result.reason || "denied by policy", 300);
    console.warn(
      `${LOG_PREFIX} DENY tool=${evalCtx && evalCtx.toolName ? evalCtx.toolName : "?"} session=${evalCtx && evalCtx.sessionId ? evalCtx.sessionId : "?"} reason=${reason}`
    );
    return { block: true, blockReason: reason };
  }

  if (verdict === types.VERDICT.ASK) {
    const tool = (evalCtx && evalCtx.toolName) || "tool";
    const reason = result.reason || "tool requires human approval";
    const title = truncateStr(`Approve ${tool}`, 80);
    const description = truncateStr(reason, 256);
    const sessionId = evalCtx && evalCtx.sessionId;
    return {
      requireApproval: {
        title,
        description,
        severity: "warning",
        timeoutMs: 120000,
        timeoutBehavior: "deny",
        allowedDecisions: ["allow-once", "deny"],
        onResolution(decision) {
          if (decision === "allow-once" || decision === "allow-always") {
            try {
              noteToolAllowed(sessionId);
            } catch (_) {
              /* non-fatal */
            }
          }
        },
      },
    };
  }

  // ALLOW — commit cap consumption now that the tool may proceed.
  try {
    noteToolAllowed(evalCtx && evalCtx.sessionId);
  } catch (_) {
    /* non-fatal */
  }

  if (
    result &&
    result.data !== undefined &&
    originalParams !== undefined &&
    result.data !== originalParams &&
    result.data &&
    typeof result.data === "object"
  ) {
    return { params: result.data };
  }
  return undefined;
}

/**
 * Build before_tool_call handler (fail-closed on unexpected errors).
 */
function createBeforeToolCallHandler() {
  return function beforeToolCallHandler(event, context) {
    try {
      const ev = event && typeof event === "object" ? event : {};
      const ctxIn = context && typeof context === "object" ? context : {};

      const sessionIdRaw =
        ctxIn.sessionId ||
        ctxIn.sessionKey ||
        ev.sessionId ||
        ev.sessionKey ||
        "default";
      const sessionId = String(sessionIdRaw);
      const agentId = ctxIn.agentId || ev.agentId;
      const runId = ev.runId != null ? ev.runId : ctxIn.runId;
      const toolName = ev.toolName;
      const params = ev.params;

      const spawn = decideSubagentSpawn(toolName, params);
      if (!spawn.allow) {
        return { block: true, blockReason: spawn.reason };
      }

      const redirect = decideSpecialistRedirect(toolName, agentId, sessionId, STATE);
      if (redirect.redirect) {
        console.warn(
          `${LOG_PREFIX} REDIRECT tool=${toolName || "?"} agent=${agentId || "?"} owner=${redirect.ownerId} domain=${redirect.domain}`
        );
        return { block: true, blockReason: redirect.reason };
      }

      const evalCtx = {
        toolName,
        params,
        data: params,
        sessionId,
        agentId,
        phase: "before_tool",
        runId,
        meta: { commit: false },
      };

      const result = evaluateStacked({
        session: [],
        agent: [],
        ctx: evalCtx,
      });
      return mapVerdictToHookResult(result, evalCtx, params);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} before_tool_call error (fail-closed): ${msg}`);
      return {
        block: true,
        blockReason: "policy-engine error (fail-closed)",
      };
    }
  };
}

const runtimeApi = {
  evaluate,
  evaluateStacked,
  buildEngine: buildEngineFromTiers,
  buildPolicyList: builder.buildPolicyList,
  effectiveCaps: builder.effectiveCaps,
  builtins,
  getStatus,
  types,
  engine,
  builder,
  noteToolAllowed,
  decideSpecialistRedirect,
  /** test helper */
  _getState: () => STATE,
  _setStateForTests: (s) => {
    resetSpecialistRedirectCache();
    STATE = {
      enabled: normalizeEnabled(s && s.enabled),
      adminPolicies: normalizeAdminPolicies(s && s.adminPolicies),
      specialistRedirects: normalizeSpecialistRedirects(s && s.specialistRedirects),
      specialistsPath: normalizeSpecialistsPath(s && s.specialistsPath),
      wordRequestPreflight: normalizeWordRequestPreflight(s && s.wordRequestPreflight),
    };
  },
};

/**
 * OpenClaw plugin entry.
 * @param {any} pluginApi
 */
function register(pluginApi) {
  const cfg = (pluginApi && pluginApi.pluginConfig) || {};
  resetSpecialistRedirectCache();
  STATE = {
    enabled: normalizeEnabled(cfg.enabled),
    adminPolicies: normalizeAdminPolicies(cfg.adminPolicies),
    specialistRedirects: normalizeSpecialistRedirects(cfg.specialistRedirects),
    specialistsPath: normalizeSpecialistsPath(cfg.specialistsPath),
    wordRequestPreflight: normalizeWordRequestPreflight(cfg.wordRequestPreflight),
  };
  console.log(
    `${LOG_PREFIX} enabled=${STATE.enabled} adminPolicies=${STATE.adminPolicies.length} specialistRedirects=${STATE.specialistRedirects}`
  );

  try {
    if (pluginApi && pluginApi.runtime && typeof pluginApi.runtime === "object") {
      pluginApi.runtime.policyEngine = runtimeApi;
    }
  } catch (_) {
    /* non-fatal */
  }

  try {
    if (pluginApi && typeof pluginApi.registerTool === "function") {
      pluginApi.registerTool({
        name: "policy_engine_status",
        description:
          "Return policy-engine status: enabled flag, admin policy summary, builtin names.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        async execute() {
          return getStatus();
        },
      });
    }
  } catch (e) {
    console.warn(
      `${LOG_PREFIX} registerTool skipped:`,
      e && e.message ? e.message : e
    );
  }

  try {
    if (pluginApi && typeof pluginApi.on === "function") {
      pluginApi.on("before_tool_call", createBeforeToolCallHandler(), {
        priority: 80,
      });
      console.log(`${LOG_PREFIX} before_tool_call hook attached (priority 80)`);
      pluginApi.on(
        "before_tool_call",
        createWordPreflightHandler(() => STATE.wordRequestPreflight),
        { priority: 40 }
      );
      console.log(`${LOG_PREFIX} word-request-preflight hook attached (priority 40)`);
    } else {
      console.warn(
        `${LOG_PREFIX} api.on missing; before_tool_call hook not attached (non-fatal)`
      );
    }
  } catch (e) {
    console.warn(
      `${LOG_PREFIX} before_tool_call attach failed (non-fatal):`,
      e && e.message ? e.message : e
    );
  }
}

module.exports = register;
module.exports.register = register;
module.exports.api = runtimeApi;
module.exports.builtins = builtins;
module.exports.types = types;
module.exports.engine = engine;
module.exports.builder = builder;
module.exports.evaluate = evaluate;
module.exports.evaluateStacked = evaluateStacked;
module.exports.buildEngine = buildEngineFromTiers;
module.exports.getStatus = getStatus;
module.exports.noteToolAllowed = noteToolAllowed;
module.exports.decideSpecialistRedirect = decideSpecialistRedirect;
module.exports.mapVerdictToHookResult = mapVerdictToHookResult;
module.exports.createBeforeToolCallHandler = createBeforeToolCallHandler;
module.exports._setStateForTests = runtimeApi._setStateForTests;
module.exports._getState = runtimeApi._getState;
