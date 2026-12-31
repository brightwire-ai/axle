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
const turnReadBudgetBuiltin = require("./builtins/turn_read_budget");
const { createTurnReadBudget } = require("./turn-read-budget");
const {
  createTurnReadBudgetEnforcer,
  formatBlockReason,
  mergeTurnReadBudgetConfigs,
  NO_ACTIONS,
} = require("./turn-read-budget-enforcer");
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
  turn_read_budget: turnReadBudgetBuiltin,
});

/** @type {{ enabled: boolean, adminPolicies: any[], specialistRedirects: boolean, specialistsPath: string, turnReadBudget: any, turnBudgetEnforcer: ReturnType<typeof createTurnReadBudgetEnforcer> | null, wordRequestPreflight: object }} */
let STATE = {
  enabled: true,
  adminPolicies: [],
  specialistRedirects: false,
  specialistsPath: DEFAULT_SPECIALISTS_PATH,
  turnReadBudget: null,
  turnBudgetEnforcer: null,
  wordRequestPreflight: { enabled: false },
};

const EMPTY_COUNTS = Object.freeze({
  remoteReads: 0,
  discovery: 0,
  nestedReads: 0,
  invocations: 0,
  refused: 0,
});

/**
 * Build a shared turn-read-budget enforcer when either plugin config
 * `turnReadBudget.enabled === true` or `adminPolicies` includes one or more
 * `turn_read_budget` entries. Returns null when disabled/unconfigured.
 * @param {unknown} rawBudgetConfig
 * @param {any[]} adminPolicies
 */
function buildTurnBudgetState(rawBudgetConfig, adminPolicies) {
  // Parent-to-child order: adminPolicies first (highest authority), then plugin config.
  const configs = [];
  if (Array.isArray(adminPolicies)) {
    for (const policy of adminPolicies) {
      if (policy && typeof policy === "object" && policy.type === "turn_read_budget") {
        configs.push(policy);
      }
    }
  }
  if (
    rawBudgetConfig &&
    typeof rawBudgetConfig === "object" &&
    !Array.isArray(rawBudgetConfig) &&
    /** @type {Record<string, unknown>} */ (rawBudgetConfig).enabled === true
  ) {
    configs.push(rawBudgetConfig);
  }
  if (!configs.length) {
    return { turnReadBudget: null, turnBudgetEnforcer: null };
  }
  const merged = mergeTurnReadBudgetConfigs(configs);
  return {
    turnReadBudget: merged,
    turnBudgetEnforcer: createTurnReadBudgetEnforcer(merged),
  };
}

/**
 * Apply plugin or test configuration to module STATE.
 * @param {any} cfg
 */
function applyState(cfg) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  resetSpecialistRedirectCache();
  if (STATE.turnBudgetEnforcer) {
    STATE.turnBudgetEnforcer.endAllTurns();
  }
  turnReadBudgetBuiltin.resetAll();
  const adminPolicies = normalizeAdminPolicies(c.adminPolicies);
  const budgetState = buildTurnBudgetState(c.turnReadBudget, adminPolicies);
  STATE = {
    enabled: normalizeEnabled(c.enabled),
    adminPolicies,
    specialistRedirects: normalizeSpecialistRedirects(c.specialistRedirects),
    specialistsPath: normalizeSpecialistsPath(c.specialistsPath),
    turnReadBudget: budgetState.turnReadBudget,
    turnBudgetEnforcer: budgetState.turnBudgetEnforcer,
    wordRequestPreflight: normalizeWordRequestPreflight(c.wordRequestPreflight),
  };
}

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
  const turnReadBudget =
    STATE.enabled && STATE.turnBudgetEnforcer
      ? STATE.turnBudgetEnforcer.statusSummary()
      : { enabled: false, configuredRoles: [], hasDefaultLimits: false };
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
    turnReadBudget,
  };
}

/**
 * Admit a tool call against the active turn read budget enforcer (if enabled).
 * @param {any} callSpec
 * @param {any} [context]
 */
function admitTurnRead(callSpec, context) {
  if (!STATE.enabled || !STATE.turnBudgetEnforcer) {
    return {
      allow: true,
      verdict: types.VERDICT.ALLOW,
      reason: "turn_read_budget_disabled",
      hold: false,
      partialCoverage: false,
      counts: { ...EMPTY_COUNTS },
      limits: null,
      actions: { ...NO_ACTIONS },
    };
  }
  return STATE.turnBudgetEnforcer.admitToolCall(callSpec, context);
}

/**
 * Admit before sending and only invoke remoteFn when allowed and not aborted.
 * @param {any} callSpec
 * @param {any} context
 * @param {() => any} remoteFn
 */
async function guardTurnRead(callSpec, context, remoteFn) {
  if (!STATE.enabled || !STATE.turnBudgetEnforcer) {
    const signal = (context && context.signal) || (callSpec && callSpec.signal);
    if (signal && signal.aborted) {
      const err = new Error("turn aborted before remote request");
      err.name = "AbortError";
      throw err;
    }
    const decision = admitTurnRead(callSpec, context);
    const value = await remoteFn();
    return { ok: true, blocked: false, decision, value };
  }
  return STATE.turnBudgetEnforcer.guardCall(callSpec, context, remoteFn);
}

/**
 * Run a turn with guaranteed endTurn() cleanup across success, error,
 * cancellation (AbortSignal), and retries.
 * @param {{ turnId: string, sessionId?: string, role?: string, signal?: AbortSignal }} turnCtx
 * @param {(handle: object) => any} fn
 */
async function runTurn(turnCtx, fn) {
  if (!STATE.enabled || !STATE.turnBudgetEnforcer) {
    const ctx = turnCtx && typeof turnCtx === "object" ? turnCtx : {};
    const turnId = typeof ctx.turnId === "string" ? ctx.turnId.trim() : "";
    if (!turnId) {
      throw new TypeError("runTurn requires a non-blank turnId");
    }
    const signal = ctx.signal;
    if (signal && signal.aborted) {
      const err = new Error("turn aborted before start");
      err.name = "AbortError";
      throw err;
    }
    const baseCtx = { turnId, sessionKey: ctx.sessionKey, sessionId: ctx.sessionId, role: ctx.role, signal };
    const handle = {
      turnId,
      role: ctx.role,
      admit: (callSpec) => admitTurnRead(callSpec, baseCtx),
      invoke: (callSpec, remoteFn) => guardTurnRead(callSpec, baseCtx, remoteFn),
      codeMode: async (invocationId, invFn) => {
        if (signal && signal.aborted) {
          const err = new Error("turn aborted before code_mode invocation");
          err.name = "AbortError";
          throw err;
        }
        return invFn({
          turnId,
          role: ctx.role,
          invocationId,
          admit: (callSpec) => admitTurnRead(callSpec, { ...baseCtx, nested: true, invocationId }),
          invoke: (callSpec, remoteFn) =>
            guardTurnRead(callSpec, { ...baseCtx, nested: true, invocationId }, remoteFn),
          snapshot: () => getTurnReadBudgetSnapshot(turnId),
          isHeld: () => false,
        });
      },
      snapshot: () => getTurnReadBudgetSnapshot(turnId),
      isHeld: () => false,
    };
    try {
      return await fn(handle);
    } finally {
      endTurn(turnId);
    }
  }
  return STATE.turnBudgetEnforcer.runTurn(turnCtx, fn);
}

/**
 * Return payload-free read-budget counts and last-applied limits for a turn.
 * @param {string} turnId
 */
function getTurnReadBudgetSnapshot(turnId) {
  if (STATE.turnBudgetEnforcer) {
    return STATE.turnBudgetEnforcer.snapshot(turnId);
  }
  return turnReadBudgetBuiltin.snapshot(turnId);
}

/**
 * Drop all read-budget state (including holds) for a turn.
 * @param {string | undefined} turnId
 */
function endTurn(turnId) {
  if (STATE.turnBudgetEnforcer) {
    STATE.turnBudgetEnforcer.endTurn(turnId);
  }
  turnReadBudgetBuiltin.endTurn(turnId);
}

/**
 * Extract turn identifiers and lifecycle metadata from Gateway hook event/context objects.
 * Prefers sessionKey over opaque sessionId, matching OpenClaw's hook contract.
 * @param {any} event
 * @param {any} context
 */
function hookTurnInfo(event, context) {
  const ev = event && typeof event === "object" ? event : {};
  const ctxIn = context && typeof context === "object" ? context : {};
  const sessionKeyRaw = ctxIn.sessionKey || ev.sessionKey;
  const sessionKey =
    typeof sessionKeyRaw === "string" && sessionKeyRaw.trim() ? sessionKeyRaw.trim() : undefined;
  const sessionIdRaw = ctxIn.sessionId || ev.sessionId;
  const sessionId =
    typeof sessionIdRaw === "string" && sessionIdRaw.trim() ? sessionIdRaw.trim() : undefined;
  const effectiveSession = sessionKey || sessionId;
  const turnIdRaw = ev.turnId || ctxIn.turnId || ev.runId || ctxIn.runId;
  const runId =
    typeof turnIdRaw === "string" && turnIdRaw.trim() ? turnIdRaw.trim() : undefined;
  const turnId = runId || (effectiveSession ? `session:${effectiveSession}` : undefined);
  const roleRaw = ev.role || ctxIn.role;
  const role = typeof roleRaw === "string" && roleRaw.trim() ? roleRaw.trim() : undefined;
  const agentIdRaw = ctxIn.agentId || ev.agentId;
  const agentId =
    typeof agentIdRaw === "string" && agentIdRaw.trim() ? agentIdRaw.trim() : undefined;
  const prompt = ev.prompt !== undefined ? ev.prompt : ev.content;
  const messageIdRaw = ev.messageId || ctxIn.messageId;
  const messageId =
    typeof messageIdRaw === "string" && messageIdRaw.trim() ? messageIdRaw.trim() : undefined;
  const triggerRaw = ev.trigger || ctxIn.trigger;
  const trigger =
    typeof triggerRaw === "string" && triggerRaw.trim() ? triggerRaw.trim() : undefined;
  const metadataSender =
    ev.metadata && typeof ev.metadata === "object" ? ev.metadata.senderId : undefined;
  const channelSender =
    ctxIn.channelContext &&
    typeof ctxIn.channelContext === "object" &&
    ctxIn.channelContext.sender &&
    typeof ctxIn.channelContext.sender === "object"
      ? ctxIn.channelContext.sender.aadObjectId
      : undefined;
  const senderIdRaw = ev.senderId || ctxIn.senderId || metadataSender || channelSender;
  const senderId =
    typeof senderIdRaw === "string" && senderIdRaw.trim() ? senderIdRaw.trim() : undefined;
  const inputProvenance =
    (ctxIn.inputProvenance && typeof ctxIn.inputProvenance === "object"
      ? ctxIn.inputProvenance
      : undefined) ||
    (ev.inputProvenance && typeof ev.inputProvenance === "object"
      ? ev.inputProvenance
      : undefined);
  const chatIdRaw = ctxIn.chatId || ev.chatId;
  const chatId =
    typeof chatIdRaw === "string" && chatIdRaw.trim() ? chatIdRaw.trim() : undefined;
  return {
    turnId,
    runId,
    sessionKey,
    sessionId,
    role,
    agentId,
    prompt,
    messageId,
    trigger,
    senderId,
    inputProvenance,
    chatId,
  };
}

/**
 * Log a payload-free denial notice for turn_read_budget.
 * @param {any} toolName
 * @param {any} ev
 * @param {any} ctxIn
 * @param {any} decision
 */
function logTurnBudgetDeny(toolName, ev, ctxIn, decision) {
  const info = hookTurnInfo(ev, ctxIn);
  const c = (decision && decision.counts) || EMPTY_COUNTS;
  const action = decision && decision.blockedAction ? ` blockedAction=${decision.blockedAction}` : "";
  console.warn(
    `${LOG_PREFIX} TURN_BUDGET_DENY tool=${toolName || "?"} turn=${info.turnId || "?"} reason=${(decision && decision.reason) || "?"}${action} reads=${c.remoteReads} discovery=${c.discovery} refused=${c.refused} partialCoverage=true hold=true`
  );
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
 * @param {{ onApprovalDenied?: () => void }} [opts]
 */
function mapVerdictToHookResult(result, evalCtx, originalParams, opts) {
  const verdict = result && result.verdict;
  const onApprovalDenied = opts && typeof opts.onApprovalDenied === "function" ? opts.onApprovalDenied : undefined;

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
          } else if (onApprovalDenied) {
            try {
              onApprovalDenied();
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
      const toolCallId = ev.toolCallId || ctxIn.toolCallId;

      const spawn = decideSubagentSpawn(toolName, params);
      if (!spawn.allow) {
        return { block: true, blockReason: spawn.reason };
      }

      if (
        STATE.enabled &&
        STATE.turnBudgetEnforcer &&
        STATE.turnBudgetEnforcer.isTurnHeldForEvent(ev, ctxIn)
      ) {
        const heldDecision = STATE.turnBudgetEnforcer.admitToolCall(ev, ctxIn);
        if (!heldDecision.allow) {
          logTurnBudgetDeny(toolName, ev, ctxIn, heldDecision);
          return { block: true, blockReason: formatBlockReason(heldDecision) };
        }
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
        meta: {
          commit: false,
          turnReadBudgetHandled: Boolean(STATE.enabled && STATE.turnBudgetEnforcer),
        },
      };

      const result = evaluateStacked({
        session: [],
        agent: [],
        ctx: evalCtx,
      });

      // Charge both ALLOW and ASK verdicts fail-closed so approval-gated reads
      // cannot bypass the turn budget or avoid triggering a hold.
      if (
        result &&
        (result.verdict === types.VERDICT.ALLOW || result.verdict === types.VERDICT.ASK) &&
        STATE.enabled &&
        STATE.turnBudgetEnforcer
      ) {
        const budgetDecision = STATE.turnBudgetEnforcer.admitToolCall(ev, ctxIn);
        if (!budgetDecision.allow) {
          logTurnBudgetDeny(toolName, ev, ctxIn, budgetDecision);
          return { block: true, blockReason: formatBlockReason(budgetDecision) };
        }
      }

      const enforcerRef = STATE.turnBudgetEnforcer;
      const onApprovalDenied =
        result &&
        result.verdict === types.VERDICT.ASK &&
        enforcerRef &&
        toolCallId
          ? () => {
              enforcerRef.releaseCallRepeatKey(toolCallId);
            }
          : undefined;

      return mapVerdictToHookResult(result, evalCtx, params, { onApprovalDenied });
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

/**
 * Build message_received handler: records inbound user message arrival so the
 * next before_agent_run distinguishes a genuine new user turn from a retry.
 */
function createMessageReceivedHandler() {
  return function messageReceivedHandler(event, context) {
    try {
      if (!STATE.enabled || !STATE.turnBudgetEnforcer) return;
      STATE.turnBudgetEnforcer.noteMessageReceived(event, context);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} message_received error: ${msg}`);
    }
  };
}

/**
 * Build after_tool_call handler: releases repeat keys on failed paginated reads
 * or discovery calls without refunding consumed budget slots.
 */
function createAfterToolCallHandler() {
  return function afterToolCallHandler(event, context) {
    try {
      if (!STATE.enabled || !STATE.turnBudgetEnforcer) return;
      STATE.turnBudgetEnforcer.noteToolCallResult(event, context);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} after_tool_call error: ${msg}`);
    }
  };
}

/**
 * Build before_agent_run handler: binds turn tracking, carrying state across
 * retries/failovers and resetting only on genuine new requesting turns.
 */
function createBeforeAgentRunHandler() {
  return function beforeAgentRunHandler(event, context) {
    try {
      if (!STATE.enabled || !STATE.turnBudgetEnforcer) return;
      const info = hookTurnInfo(event, context);
      if (info.runId || info.sessionKey || info.sessionId) {
        STATE.turnBudgetEnforcer.beginTurn(info);
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} before_agent_run error: ${msg}`);
    }
  };
}

/**
 * Build agent_end handler: frees clean non-held turns immediately and carries
 * held or errored/aborted runs so retries cannot reset the budget or hold.
 */
function createAgentEndHandler() {
  return function agentEndHandler(event, context) {
    try {
      if (STATE.turnBudgetEnforcer) {
        STATE.turnBudgetEnforcer.endAgentRun(event, context);
      }
      const info = hookTurnInfo(event, context);
      if (info.turnId) {
        turnReadBudgetBuiltin.endTurn(info.turnId);
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} agent_end error: ${msg}`);
    }
  };
}

/**
 * Build gateway_stop handler: clears all active turn-read-budget state.
 */
function createGatewayStopHandler() {
  return function gatewayStopHandler() {
    try {
      if (STATE.turnBudgetEnforcer) {
        STATE.turnBudgetEnforcer.endAllTurns();
      }
      turnReadBudgetBuiltin.resetAll();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} gateway_stop error: ${msg}`);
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
  createTurnReadBudget,
  createTurnReadBudgetEnforcer,
  admitTurnRead,
  guardTurnRead,
  runTurn,
  getTurnReadBudgetSnapshot,
  endTurn,
  /** test helper */
  _getState: () => STATE,
  _setStateForTests: (s) => {
    applyState(s);
  },
};

/**
 * OpenClaw plugin entry.
 * @param {any} pluginApi
 */
function register(pluginApi) {
  const cfg = (pluginApi && pluginApi.pluginConfig) || {};
  applyState(cfg);
  console.log(
    `${LOG_PREFIX} enabled=${STATE.enabled} adminPolicies=${STATE.adminPolicies.length} specialistRedirects=${STATE.specialistRedirects} turnReadBudget=${Boolean(STATE.turnBudgetEnforcer)}`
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
      pluginApi.on("after_tool_call", createAfterToolCallHandler(), {
        priority: 80,
      });
      pluginApi.on("message_received", createMessageReceivedHandler(), {
        priority: 80,
      });
      pluginApi.on("before_agent_run", createBeforeAgentRunHandler(), {
        priority: 80,
      });
      pluginApi.on("agent_end", createAgentEndHandler(), {
        priority: 80,
      });
      pluginApi.on("gateway_stop", createGatewayStopHandler(), {
        priority: 80,
      });
      console.log(
        `${LOG_PREFIX} hooks attached: before_tool_call, after_tool_call, message_received, before_agent_run, agent_end, gateway_stop (priority 80)`
      );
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
module.exports.createAfterToolCallHandler = createAfterToolCallHandler;
module.exports.createMessageReceivedHandler = createMessageReceivedHandler;
module.exports.createBeforeAgentRunHandler = createBeforeAgentRunHandler;
module.exports.createAgentEndHandler = createAgentEndHandler;
module.exports.createGatewayStopHandler = createGatewayStopHandler;
module.exports.createTurnReadBudget = createTurnReadBudget;
module.exports.createTurnReadBudgetEnforcer = createTurnReadBudgetEnforcer;
module.exports.admitTurnRead = admitTurnRead;
module.exports.guardTurnRead = guardTurnRead;
module.exports.runTurn = runTurn;
module.exports.getTurnReadBudgetSnapshot = getTurnReadBudgetSnapshot;
module.exports.endTurn = endTurn;
module.exports._setStateForTests = runtimeApi._setStateForTests;
module.exports._getState = runtimeApi._getState;
