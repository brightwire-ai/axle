"use strict";
/**
 * turn-read-budget-enforcer — runtime enforcement wrapper over turn-read-budget.js.
 *
 * Maps tool calls and OpenClaw lifecycle events onto the pure per-turn ledger:
 *   - Classifies calls into local, discovery, remote_read, code_mode, or side-effect
 *     actions (handoff, message, write). Unknown tools fail closed as remote_read.
 *   - Derives payload-free SHA-256 repeat keys for paginated remote reads and
 *     discovery queries, while leaving non-paginated retries unkeyed so retries
 *     consume another budget slot.
 *   - Locks held/exhausted turns against handoffs, messages, writes, and further
 *     Code Mode invocations until endTurn(turnId).
 *   - Wraps turn execution via runTurn() with guaranteed endTurn() cleanup across
 *     success, sync/async errors, cancellation (AbortSignal), and retries.
 *
 * Never stores request arguments, results, or payload text in counters,
 * snapshots, decisions, or formatted block reasons.
 */

const crypto = require("node:crypto");
const { createTurnReadBudget, KIND, REASON, VERDICT } = require("./turn-read-budget");

const NO_ACTIONS = Object.freeze({ handoff: false, message: false, write: false });

const HOLD_REASONS = new Set([
  REASON.REPEATED_PAGE,
  REASON.REPEATED_DISCOVERY,
  REASON.READ_BUDGET_EXHAUSTED,
  REASON.DISCOVERY_BUDGET_EXHAUSTED,
  REASON.TURN_ON_HOLD,
]);

const DEFAULT_CODE_MODE_TOOLS = new Set([
  "code_mode",
  "execute_code",
  "run_code",
  "dispatch_action",
]);

const DEFAULT_HANDOFF_TOOLS = new Set([
  "maintainer_handoff_create",
  "maintainer_handoff_followup",
  "maintainer_handoff_reply",
  "delegate_to_specialist",
  "sessions_spawn",
  "sessions_send",
  "handoff",
  "create_handoff",
]);

const DEFAULT_MESSAGE_TOOLS = new Set([
  "message",
  "send_message",
  "hub_notice",
  "post_message",
]);

const DEFAULT_WRITE_TOOLS = new Set([
  "write",
  "edit",
  "apply_patch",
  "delete",
  "remove",
  "mkdir",
  "exec",
  "bash",
  "process",
  "write_file",
  "edit_file",
  "delete_file",
]);

const DEFAULT_LOCAL_TOOLS = new Set([
  "read",
  "read_file",
  "ls",
  "list_dir",
  "glob",
  "grep",
  "find_by_name",
  "grep_search",
  "memory_search",
  "memory_get",
  "policy_engine_status",
]);

const DEFAULT_DISCOVERY_TOOLS = new Set([
  "tool_search",
  "search_tools",
  "list_tools",
  "tools_list",
  "discover_tools",
  "operator_capabilities",
  "operator_identity",
  "repos_list",
  "repos_search",
  "fleet_projects",
  "diagnostics_namespaces",
]);

const HANDOFF_RE = /(^|_)(handoff|delegate)(_|$)/i;
const HANDOFF_READ_SUFFIX_RE = /_(get|list|status|read)$/i;
const MESSAGE_RE = /(^|_)(send|post|reply|notify|broadcast|dm|announce)(_|$)/i;
const WRITE_RE =
  /(^|_)(create|update|delete|remove|write|edit|patch|put|post|merge|close|reopen|approve|reject|revoke|mint|rotate|restart|pause|resume|deploy|apply|upload|publish|comment|label|assign|acquire|release|trigger|dispatch|cancel|add|set|enable|disable|archive|prune|purge)(_|$)/i;
const DISCOVERY_RE =
  /(^|_)(tool_search|search_tools|discover|discovery|capabilities|list_tools|tools_list)(_|$)/i;

const PAGINATION_KEYS = new Set([
  "page",
  "pageNumber",
  "cursor",
  "nextCursor",
  "pageToken",
  "nextPageToken",
  "offset",
  "after",
  "before",
  "continuationToken",
  "skip",
  "startAt",
]);

const DISCOVERY_KEY_FIELDS = new Set([
  "query",
  "q",
  "search",
  "pattern",
  "page",
  "cursor",
  "offset",
  "after",
  "pageToken",
  "nextPageToken",
  "nextCursor",
  "continuationToken",
]);

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const AGENT_SESSION_RE = /^agent:([a-z][a-z0-9_-]{0,60})(?::|$)/i;
const NESTED_TOOL_CALL_RE = /^tool_call:([^:]+):/;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonBlankString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidLimitValue(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {unknown} raw
 * @returns {boolean}
 */
function isPlainObject(raw) {
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
}

/**
 * Normalize a configured tool name list into a Set.
 * @param {unknown} raw
 * @returns {Set<string> | null}
 */
function toToolSet(raw) {
  if (!Array.isArray(raw)) return null;
  const set = new Set();
  for (const item of raw) {
    if (isNonBlankString(item)) set.add(item.trim());
  }
  return set;
}

/**
 * Split optional MCP server prefix (`server__tool` or `server/tool`).
 * @param {unknown} toolName
 * @returns {{ full: string, base: string }}
 */
function splitToolName(toolName) {
  if (!isNonBlankString(toolName)) return { full: "", base: "" };
  const full = toolName.trim();
  const dunder = full.indexOf("__");
  if (dunder > 0) return { full, base: full.slice(dunder + 2) };
  const slash = full.indexOf("/");
  if (slash > 0) return { full, base: full.slice(slash + 1) };
  return { full, base: full };
}

/**
 * @param {Set<string> | null} set
 * @param {string} full
 * @param {string} base
 */
function setMatches(set, full, base) {
  return Boolean(set && (set.has(full) || (base && set.has(base))));
}

/**
 * Recursively canonicalize a value with sorted object keys for hashing.
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Return a short SHA-256 digest of prefix + canonicalized input.
 * @param {string} prefix
 * @param {unknown} value
 * @returns {string}
 */
function hashKey(prefix, value) {
  const digest = crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
  return `${prefix}:${digest.slice(0, 32)}`;
}

/**
 * @param {unknown} params
 * @param {Set<string>} keySet
 * @returns {boolean}
 */
function hasAnyParamKey(params, keySet) {
  if (!isPlainObject(params)) return false;
  const obj = /** @type {Record<string, unknown>} */ (params);
  for (const key of Object.keys(obj)) {
    if (keySet.has(key) && obj[key] !== undefined && obj[key] !== null) return true;
  }
  return false;
}

/**
 * @param {string} message
 */
function createAbortError(message) {
  const err = new Error(message || "turn aborted");
  err.name = "AbortError";
  return err;
}

/**
 * @param {unknown} sessionId
 * @returns {string | undefined}
 */
function agentIdFromSessionKey(sessionId) {
  if (!isNonBlankString(sessionId)) return undefined;
  const match = AGENT_SESSION_RE.exec(sessionId.trim());
  return match ? match[1] : undefined;
}

/**
 * @param {unknown} toolCallId
 * @returns {string | undefined}
 */
function parentFromToolCallId(toolCallId) {
  if (!isNonBlankString(toolCallId)) return undefined;
  const match = NESTED_TOOL_CALL_RE.exec(toolCallId.trim());
  if (!match || !match[1] || match[1] === "direct") return undefined;
  return match[1];
}

/**
 * Classify a tool call for budget admission and post-exhaustion side-effect locking.
 * @param {unknown} toolName
 * @param {unknown} params
 * @param {object} [config]
 * @returns {{ category: "local" | "discovery" | "remote_read" | "code_mode" | "side_effect", ledgerKind: string, blockedAction?: "handoff" | "message" | "write" }}
 */
function classifyToolCall(toolName, params, config) {
  const cfg = isPlainObject(config) ? /** @type {Record<string, unknown>} */ (config) : {};
  const { full, base } = splitToolName(toolName);

  const customCodeMode = toToolSet(cfg.codeModeTools);
  const customSideEffects = toToolSet(cfg.sideEffectTools);
  const customLocal = toToolSet(cfg.localTools);
  const customDiscovery = toToolSet(cfg.discoveryTools);
  const customRemoteRead = toToolSet(cfg.remoteReadTools);

  if (setMatches(customCodeMode, full, base)) {
    return { category: "code_mode", ledgerKind: KIND.LOCAL };
  }
  if (setMatches(customSideEffects, full, base)) {
    const blockedAction = DEFAULT_HANDOFF_TOOLS.has(base)
      ? "handoff"
      : DEFAULT_MESSAGE_TOOLS.has(base)
        ? "message"
        : "write";
    return { category: "side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction };
  }
  if (setMatches(customLocal, full, base)) {
    return { category: "local", ledgerKind: KIND.LOCAL };
  }
  if (setMatches(customDiscovery, full, base)) {
    return { category: "discovery", ledgerKind: KIND.DISCOVERY };
  }
  if (setMatches(customRemoteRead, full, base)) {
    return { category: "remote_read", ledgerKind: KIND.REMOTE_READ };
  }

  if (DEFAULT_CODE_MODE_TOOLS.has(full) || DEFAULT_CODE_MODE_TOOLS.has(base)) {
    return { category: "code_mode", ledgerKind: KIND.LOCAL };
  }

  if (
    DEFAULT_HANDOFF_TOOLS.has(full) ||
    DEFAULT_HANDOFF_TOOLS.has(base) ||
    (HANDOFF_RE.test(base) && !HANDOFF_READ_SUFFIX_RE.test(base))
  ) {
    return { category: "side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction: "handoff" };
  }

  if (DEFAULT_MESSAGE_TOOLS.has(full) || DEFAULT_MESSAGE_TOOLS.has(base) || MESSAGE_RE.test(base)) {
    return { category: "side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction: "message" };
  }

  if (base === "control_api_request" && isPlainObject(params)) {
    const method = /** @type {Record<string, unknown>} */ (params).method;
    if (isNonBlankString(method) && !SAFE_HTTP_METHODS.has(method.trim().toUpperCase())) {
      return { category: "side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction: "write" };
    }
  }

  if (DEFAULT_WRITE_TOOLS.has(full) || DEFAULT_WRITE_TOOLS.has(base) || WRITE_RE.test(base)) {
    return { category: "side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction: "write" };
  }

  if (DEFAULT_LOCAL_TOOLS.has(full) || DEFAULT_LOCAL_TOOLS.has(base)) {
    return { category: "local", ledgerKind: KIND.LOCAL };
  }

  if (
    DEFAULT_DISCOVERY_TOOLS.has(full) ||
    DEFAULT_DISCOVERY_TOOLS.has(base) ||
    DISCOVERY_RE.test(base)
  ) {
    return { category: "discovery", ledgerKind: KIND.DISCOVERY };
  }

  // Fail closed: unknown tools count as remote reads.
  return { category: "remote_read", ledgerKind: KIND.REMOTE_READ };
}

/**
 * Derive a payload-free repeat key for paginated remote reads.
 * Explicit pageKey is passed straight through (including invalid/blank values).
 * @param {unknown} toolName
 * @param {unknown} params
 * @param {unknown} explicitKey
 */
function derivePageKey(toolName, params, explicitKey) {
  if (explicitKey !== undefined && explicitKey !== null) return explicitKey;
  if (!hasAnyParamKey(params, PAGINATION_KEYS)) return undefined;
  return hashKey("page", { tool: String(toolName || ""), params });
}

/**
 * Derive a payload-free repeat key for discovery calls with query/pagination params.
 * Explicit discoveryKey is passed straight through (including invalid/blank values).
 * @param {unknown} toolName
 * @param {unknown} params
 * @param {unknown} explicitKey
 */
function deriveDiscoveryKey(toolName, params, explicitKey) {
  if (explicitKey !== undefined && explicitKey !== null) return explicitKey;
  if (!hasAnyParamKey(params, DISCOVERY_KEY_FIELDS)) return undefined;
  return hashKey("disc", { tool: String(toolName || ""), params });
}

/**
 * Format a payload-free operator/caller block reason from a ledger decision.
 * @param {any} decision
 * @returns {string}
 */
function formatBlockReason(decision) {
  const d = decision && typeof decision === "object" ? decision : {};
  const counts = d.counts || {
    remoteReads: 0,
    discovery: 0,
    nestedReads: 0,
    invocations: 0,
    refused: 0,
  };
  const maxR = d.limits && typeof d.limits.maxReads === "number" ? d.limits.maxReads : "?";
  const maxD = d.limits && typeof d.limits.maxDiscovery === "number" ? d.limits.maxDiscovery : "?";
  const actionPart = d.blockedAction ? ` blocked_action=${d.blockedAction}` : "";
  return `turn_read_budget denied (${d.reason || REASON.INVALID_REQUEST}): partial_coverage=true hold=true${actionPart} reads=${counts.remoteReads}/${maxR} discovery=${counts.discovery}/${maxD} nested=${counts.nestedReads} invocations=${counts.invocations} refused=${counts.refused} actions=none`;
}

/**
 * Normalize a limits object while preserving invalid values as null.
 * @param {unknown} raw
 * @returns {{ maxReads: number, maxDiscovery: number } | null}
 */
function normalizeLimitsEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (!isValidLimitValue(obj.maxReads) || !isValidLimitValue(obj.maxDiscovery)) return null;
  return {
    maxReads: /** @type {number} */ (obj.maxReads),
    maxDiscovery: /** @type {number} */ (obj.maxDiscovery),
  };
}

/**
 * Min-merge two limits values; invalid entries stay null (fail closed).
 * @param {unknown} a
 * @param {unknown} b
 * @param {boolean} hasA
 * @param {boolean} hasB
 * @returns {{ maxReads: number, maxDiscovery: number } | null | undefined}
 */
function mergeLimitsPair(a, b, hasA, hasB) {
  if (!hasA && !hasB) return undefined;
  const na = hasA ? normalizeLimitsEntry(a) : undefined;
  const nb = hasB ? normalizeLimitsEntry(b) : undefined;
  if (hasA && na === null) return null;
  if (hasB && nb === null) return null;
  if (na && nb) {
    return {
      maxReads: Math.min(na.maxReads, nb.maxReads),
      maxDiscovery: Math.min(na.maxDiscovery, nb.maxDiscovery),
    };
  }
  return na || nb || null;
}

/**
 * Union optional tool override arrays across merged configs.
 * @param {Array<Record<string, unknown>>} configs
 * @param {string} key
 * @returns {string[] | undefined}
 */
function mergeToolList(configs, key) {
  const out = new Set();
  let seen = false;
  for (const cfg of configs) {
    if (Array.isArray(cfg[key])) {
      seen = true;
      for (const item of cfg[key]) {
        if (isNonBlankString(item)) out.add(item.trim());
      }
    }
  }
  return seen ? Array.from(out).sort() : undefined;
}

/**
 * Min-merge multiple turnReadBudget configuration objects so a narrower tier
 * always wins and a child tier can never loosen a parent budget.
 * @param {Array<any>} configs
 * @returns {Record<string, any> | null}
 */
function mergeTurnReadBudgetConfigs(configs) {
  const valid = (Array.isArray(configs) ? configs : []).filter((c) => isPlainObject(c));
  if (!valid.length) return null;

  /** @type {Record<string, any>} */
  const limitsByRole = {};
  let hasLimitsByRole = false;
  let defaultLimits;
  let hasDefaultLimits = false;

  for (const cfg of valid) {
    if (Object.prototype.hasOwnProperty.call(cfg, "limitsByRole")) {
      hasLimitsByRole = true;
      const rawMap = cfg.limitsByRole;
      if (isPlainObject(rawMap)) {
        for (const role of Object.keys(rawMap)) {
          const had = Object.prototype.hasOwnProperty.call(limitsByRole, role);
          limitsByRole[role] = mergeLimitsPair(limitsByRole[role], rawMap[role], had, true);
        }
      }
    }
    if (Object.prototype.hasOwnProperty.call(cfg, "defaultLimits")) {
      const nextDefault = mergeLimitsPair(
        defaultLimits,
        cfg.defaultLimits,
        hasDefaultLimits,
        true,
      );
      defaultLimits = nextDefault;
      hasDefaultLimits = true;
    }
  }

  /** @type {Record<string, any>} */
  const out = {};
  if (hasLimitsByRole) out.limitsByRole = limitsByRole;
  if (hasDefaultLimits) out.defaultLimits = defaultLimits;
  for (const key of [
    "localTools",
    "discoveryTools",
    "remoteReadTools",
    "sideEffectTools",
    "codeModeTools",
  ]) {
    const merged = mergeToolList(valid, key);
    if (merged !== undefined) out[key] = merged;
  }
  return out;
}

/**
 * Build a stateful enforcer bound to a turn-read-budget ledger.
 * @param {any} rawConfig
 */
function createTurnReadBudgetEnforcer(rawConfig) {
  const cfg = isPlainObject(rawConfig) ? /** @type {Record<string, any>} */ (rawConfig) : {};
  const ledger = createTurnReadBudget({
    limitsByRole: cfg.limitsByRole,
    defaultLimits: cfg.defaultLimits,
  });

  const configuredRoles = isPlainObject(cfg.limitsByRole)
    ? Object.keys(cfg.limitsByRole).sort()
    : [];
  const hasDefaultLimits = normalizeLimitsEntry(cfg.defaultLimits) !== null;

  /** @type {Map<string, string>} */
  const activeTurnBySession = new Map();
  /** @type {Map<string, string>} */
  const sessionByTurn = new Map();
  /** @type {Map<string, string>} */
  const roleByTurn = new Map();
  /** @type {Map<string, string>} */
  const activeInvocationByTurn = new Map();
  /** @type {Map<string, { reason: string, role: string }>} */
  const heldTurns = new Map();
  /** @type {Set<string>} */
  const cancelledTurns = new Set();

  /**
   * @param {any} ev
   * @param {any} ctxIn
   */
  function resolveSessionId(ev, ctxIn) {
    const raw =
      (ctxIn && (ctxIn.sessionId || ctxIn.sessionKey)) ||
      (ev && (ev.sessionId || ev.sessionKey));
    return isNonBlankString(raw) ? raw.trim() : undefined;
  }

  /**
   * @param {any} ev
   * @param {any} ctxIn
   * @param {string | undefined} sessionId
   */
  function resolveTurnId(ev, ctxIn, sessionId) {
    const explicit =
      (ev && ev.turnId) ||
      (ctxIn && ctxIn.turnId) ||
      (ev && ev.runId) ||
      (ctxIn && ctxIn.runId);
    if (isNonBlankString(explicit)) return explicit.trim();
    if (sessionId && activeTurnBySession.has(sessionId)) {
      return activeTurnBySession.get(sessionId);
    }
    if (sessionId) return `session:${sessionId}`;
    return undefined;
  }

  /**
   * @param {any} ev
   * @param {any} ctxIn
   * @param {string | undefined} sessionId
   * @param {string | undefined} turnId
   */
  function resolveRole(ev, ctxIn, sessionId, turnId) {
    const explicit =
      (ev && ev.role) ||
      (ctxIn && ctxIn.role) ||
      (ctxIn && ctxIn.agentId) ||
      (ev && ev.agentId);
    if (isNonBlankString(explicit)) return explicit.trim();
    const fromSession = agentIdFromSessionKey(sessionId);
    if (fromSession) return fromSession;
    if (turnId && roleByTurn.has(turnId)) return roleByTurn.get(turnId);
    return undefined;
  }

  /**
   * Drop all state for a single turn, including holds and session bindings.
   * @param {string | undefined} turnId
   */
  function endTurn(turnId) {
    if (!isNonBlankString(turnId)) return;
    const id = turnId.trim();
    ledger.endTurn(id);
    heldTurns.delete(id);
    cancelledTurns.delete(id);
    activeInvocationByTurn.delete(id);
    roleByTurn.delete(id);
    const sid = sessionByTurn.get(id);
    if (sid) {
      sessionByTurn.delete(id);
      if (activeTurnBySession.get(sid) === id) {
        activeTurnBySession.delete(sid);
      }
    }
  }

  /**
   * Clear all tracked turns (e.g. on gateway_stop or test reset).
   */
  function endAllTurns() {
    const ids = new Set([
      ...sessionByTurn.keys(),
      ...roleByTurn.keys(),
      ...heldTurns.keys(),
      ...cancelledTurns.values(),
      ...activeInvocationByTurn.keys(),
    ]);
    for (const id of ids) {
      endTurn(id);
    }
    activeTurnBySession.clear();
  }

  /**
   * Begin tracking a turn, cleaning up any stale unclosed turn on the same session.
   * @param {{ turnId?: string, sessionId?: string, role?: string }} info
   */
  function beginTurn(info) {
    const i = isPlainObject(info) ? info : {};
    const sessionId = isNonBlankString(i.sessionId) ? i.sessionId.trim() : undefined;
    const turnId = isNonBlankString(i.turnId)
      ? i.turnId.trim()
      : sessionId
        ? `session:${sessionId}`
        : undefined;
    if (!turnId) return undefined;

    if (sessionId) {
      const prev = activeTurnBySession.get(sessionId);
      if (prev && prev !== turnId) {
        endTurn(prev);
      }
      activeTurnBySession.set(sessionId, turnId);
      sessionByTurn.set(turnId, sessionId);
    }
    if (isNonBlankString(i.role)) {
      roleByTurn.set(turnId, i.role.trim());
    }
    return turnId;
  }

  /**
   * @param {string | undefined} turnId
   */
  function isTurnHeld(turnId) {
    return Boolean(isNonBlankString(turnId) && heldTurns.has(turnId.trim()));
  }

  /**
   * @param {any} event
   * @param {any} context
   */
  function isTurnHeldForEvent(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const sessionId = resolveSessionId(ev, ctxIn);
    const turnId = resolveTurnId(ev, ctxIn, sessionId);
    return isTurnHeld(turnId);
  }

  /**
   * @param {string | undefined} turnId
   */
  function snapshot(turnId) {
    return ledger.snapshot(isNonBlankString(turnId) ? turnId.trim() : "");
  }

  /**
   * Record hold transitions from a ledger decision.
   * @param {string | undefined} turnId
   * @param {string | undefined} role
   * @param {any} result
   */
  function recordDecision(turnId, role, result) {
    if (turnId && result && !result.allow && HOLD_REASONS.has(result.reason)) {
      heldTurns.set(turnId, {
        reason: result.reason,
        role: isNonBlankString(role) ? role : "",
      });
    }
    return result;
  }

  /**
   * Admit a single tool call against the turn's read budget ledger.
   * @param {any} event
   * @param {any} context
   */
  function admitToolCall(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const sessionId = resolveSessionId(ev, ctxIn);
    const turnId = resolveTurnId(ev, ctxIn, sessionId);
    const role = resolveRole(ev, ctxIn, sessionId, turnId);
    const toolName = ev.toolName != null ? ev.toolName : ctxIn.toolName;
    const params = ev.params !== undefined ? ev.params : ctxIn.params;
    const toolCallId = ev.toolCallId || ctxIn.toolCallId;
    const parentToolCallId =
      ev.parentToolCallId ||
      ctxIn.parentToolCallId ||
      (ev.meta && ev.meta.parentToolCallId) ||
      (ctxIn.meta && ctxIn.meta.parentToolCallId) ||
      parentFromToolCallId(toolCallId);
    const nested = ev.nested === true || ctxIn.nested === true || Boolean(parentToolCallId);
    const invocationId =
      (isNonBlankString(ev.invocationId) && ev.invocationId.trim()) ||
      (isNonBlankString(ctxIn.invocationId) && ctxIn.invocationId.trim()) ||
      parentToolCallId ||
      (turnId ? activeInvocationByTurn.get(turnId) : undefined);

    if (sessionId && turnId && !activeTurnBySession.has(sessionId)) {
      activeTurnBySession.set(sessionId, turnId);
      sessionByTurn.set(turnId, sessionId);
    }
    if (turnId && role && !roleByTurn.has(turnId)) {
      roleByTurn.set(turnId, role);
    }

    const classification = classifyToolCall(toolName, params, cfg);
    const held = turnId ? heldTurns.get(turnId) : undefined;

    if (classification.category === "side_effect") {
      if (held) {
        const effectiveRole = role || held.role || "unknown";
        const denied = ledger.admit({
          turnId,
          role: effectiveRole,
          kind: KIND.REMOTE_READ,
        });
        return {
          ...denied,
          blockedAction: classification.blockedAction,
        };
      }
      const snap = ledger.snapshot(turnId || "");
      return {
        allow: true,
        verdict: VERDICT.ALLOW,
        reason: REASON.LOCAL,
        hold: false,
        partialCoverage: false,
        counts: snap.counts,
        limits: snap.limits,
        actions: { ...NO_ACTIONS },
      };
    }

    if (classification.category === "code_mode") {
      if (held) {
        const effectiveRole = role || held.role || "unknown";
        const denied = ledger.admit({
          turnId,
          role: effectiveRole,
          kind: KIND.REMOTE_READ,
        });
        return recordDecision(turnId, effectiveRole, denied);
      }
      const check = ledger.admit({
        turnId,
        role,
        kind: KIND.LOCAL,
      });
      if (check.allow && turnId) {
        const nextInvId =
          (isNonBlankString(ev.invocationId) && ev.invocationId.trim()) ||
          (isNonBlankString(ctxIn.invocationId) && ctxIn.invocationId.trim()) ||
          (isNonBlankString(toolCallId) && toolCallId.trim()) ||
          undefined;
        if (nextInvId) activeInvocationByTurn.set(turnId, nextInvId);
      }
      return check;
    }

    if (classification.category === "local") {
      return ledger.admit({
        turnId,
        role,
        kind: KIND.LOCAL,
        pageKey: ev.pageKey !== undefined ? ev.pageKey : ctxIn.pageKey,
        discoveryKey: ev.discoveryKey !== undefined ? ev.discoveryKey : ctxIn.discoveryKey,
      });
    }

    if (classification.category === "discovery") {
      const explicitKey = ev.discoveryKey !== undefined ? ev.discoveryKey : ctxIn.discoveryKey;
      const discoveryKey = deriveDiscoveryKey(toolName, params, explicitKey);
      const decision = ledger.admit({
        turnId,
        role,
        kind: KIND.DISCOVERY,
        discoveryKey,
        nested,
        invocationId,
      });
      return recordDecision(turnId, role, decision);
    }

    const explicitPageKey = ev.pageKey !== undefined ? ev.pageKey : ctxIn.pageKey;
    const pageKey = derivePageKey(toolName, params, explicitPageKey);
    const decision = ledger.admit({
      turnId,
      role,
      kind: KIND.REMOTE_READ,
      pageKey,
      nested,
      invocationId,
    });
    return recordDecision(turnId, role, decision);
  }

  /**
   * Admit before sending, and only invoke remoteFn when allowed and not aborted.
   * @param {any} callSpec
   * @param {any} context
   * @param {() => any} remoteFn
   */
  async function guardCall(callSpec, context, remoteFn) {
    const spec = isPlainObject(callSpec) ? callSpec : {};
    const ctx = isPlainObject(context) ? context : {};
    const signal = ctx.signal || spec.signal;
    const sessionId = resolveSessionId(spec, ctx);
    const turnId = resolveTurnId(spec, ctx, sessionId);

    if ((signal && signal.aborted) || (turnId && cancelledTurns.has(turnId))) {
      throw createAbortError("turn cancelled before remote request");
    }

    const decision = admitToolCall(spec, ctx);
    if (!decision.allow) {
      return {
        ok: false,
        blocked: true,
        decision,
        blockReason: formatBlockReason(decision),
      };
    }

    const value = await remoteFn();
    return {
      ok: true,
      blocked: false,
      decision,
      value,
    };
  }

  /**
   * Run a turn with guaranteed endTurn() cleanup across success, error,
   * cancellation (AbortSignal), and retries.
   * @param {{ turnId: string, sessionId?: string, role?: string, signal?: AbortSignal }} turnCtx
   * @param {(handle: object) => any} fn
   */
  async function runTurn(turnCtx, fn) {
    const ctx = isPlainObject(turnCtx) ? turnCtx : {};
    const turnId = isNonBlankString(ctx.turnId) ? ctx.turnId.trim() : undefined;
    if (!turnId) {
      throw new TypeError("runTurn requires a non-blank turnId");
    }
    const role = isNonBlankString(ctx.role) ? ctx.role.trim() : undefined;
    const sessionId = isNonBlankString(ctx.sessionId) ? ctx.sessionId.trim() : undefined;
    const signal = ctx.signal;

    const onAbort = () => {
      cancelledTurns.add(turnId);
    };

    beginTurn({ turnId, sessionId, role });
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        cancelledTurns.add(turnId);
        endTurn(turnId);
        throw createAbortError("turn aborted before start");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const baseCtx = { turnId, sessionId, role, signal };

    const handle = {
      turnId,
      role,
      admit(callSpec) {
        return admitToolCall({ ...(isPlainObject(callSpec) ? callSpec : {}), turnId, role }, baseCtx);
      },
      invoke(callSpec, remoteFn) {
        return guardCall({ ...(isPlainObject(callSpec) ? callSpec : {}), turnId, role }, baseCtx, remoteFn);
      },
      async codeMode(invocationId, invFn) {
        if (signal && signal.aborted) {
          throw createAbortError("turn aborted before code_mode invocation");
        }
        const invId = isNonBlankString(invocationId) ? invocationId.trim() : undefined;
        const boundary = admitToolCall(
          { toolName: "code_mode", turnId, role, invocationId: invId },
          baseCtx,
        );
        if (!boundary.allow) {
          return {
            ok: false,
            blocked: true,
            decision: boundary,
            blockReason: formatBlockReason(boundary),
          };
        }
        const nestedCtx = { ...baseCtx, nested: true, invocationId: invId };
        const cmHandle = {
          turnId,
          role,
          invocationId: invId,
          admit(callSpec) {
            return admitToolCall(
              {
                ...(isPlainObject(callSpec) ? callSpec : {}),
                turnId,
                role,
                nested: true,
                invocationId: invId,
              },
              nestedCtx,
            );
          },
          invoke(callSpec, remoteFn) {
            return guardCall(
              {
                ...(isPlainObject(callSpec) ? callSpec : {}),
                turnId,
                role,
                nested: true,
                invocationId: invId,
              },
              nestedCtx,
              remoteFn,
            );
          },
          snapshot() {
            return snapshot(turnId);
          },
          isHeld() {
            return isTurnHeld(turnId);
          },
        };
        return invFn(cmHandle);
      },
      snapshot() {
        return snapshot(turnId);
      },
      isHeld() {
        return isTurnHeld(turnId);
      },
    };

    try {
      return await fn(handle);
    } finally {
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      endTurn(turnId);
    }
  }

  function statusSummary() {
    return {
      enabled: true,
      configuredRoles,
      hasDefaultLimits,
    };
  }

  return {
    beginTurn,
    admitToolCall,
    guardCall,
    runTurn,
    snapshot,
    isTurnHeld,
    isTurnHeldForEvent,
    endTurn,
    endAllTurns,
    statusSummary,
  };
}

module.exports = {
  createTurnReadBudgetEnforcer,
  classifyToolCall,
  derivePageKey,
  deriveDiscoveryKey,
  formatBlockReason,
  mergeTurnReadBudgetConfigs,
  canonicalJson,
  NO_ACTIONS,
  HOLD_REASONS,
};
