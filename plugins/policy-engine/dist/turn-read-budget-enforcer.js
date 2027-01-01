"use strict";
/**
 * turn-read-budget-enforcer — runtime enforcement wrapper over turn-read-budget.js.
 *
 * Maps tool calls and OpenClaw Gateway lifecycle events onto the pure per-turn ledger:
 *   - Classifies calls into local, discovery, remote_read, code_mode, metered_side_effect
 *     (shell and spawn/delegation tools metered before hold), or side_effect actions
 *     (handoff, message, write). Unknown tools fail closed as remote_read.
 *   - Derives payload-free SHA-256 repeat keys for paginated remote reads and
 *     discovery queries; failed attempts release only their repeat key so a charged
 *     retry is allowed while non-paginated retries always consume another slot.
 *   - Keys sessions primarily by sessionKey (matching OpenClaw's hook contract where
 *     before_tool_call omits runId), pins the resolved role at turn start, and derives
 *     session-kind roles (cron:<jobId>, <agentId>:cron, <agentId>:subagent,
 *     <agentId>:heartbeat) before falling back to agentId.
 *   - Carries budget counts and holds across retries, failovers, and continuations;
 *     only a genuine new requesting turn resets the ledger.
 *   - Locks held/exhausted turns against handoffs, messages, writes, and further
 *     Code Mode / Tool Search invocations until the turn ends cleanly or is replaced
 *     by a genuine new turn. Unlisted/invalid-limit roles fail closed on all tool
 *     categories including writes, messages, and handoffs.
 *   - Bounds in-memory tracking maps by TTL and maximum entry count.
 *
 * Never stores raw prompts, request arguments, results, or payload text in counters,
 * snapshots, decisions, or formatted block reasons.
 */

const crypto = require("node:crypto");
const { createTurnReadBudget, KIND, REASON } = require("./turn-read-budget");

const NO_ACTIONS = Object.freeze({ handoff: false, message: false, write: false });

const HOLD_REASONS = new Set([
  REASON.REPEATED_PAGE,
  REASON.REPEATED_DISCOVERY,
  REASON.READ_BUDGET_EXHAUSTED,
  REASON.DISCOVERY_BUDGET_EXHAUSTED,
  REASON.TURN_ON_HOLD,
]);

const DEFAULT_TURN_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_TRACKED_TURNS = 512;

// Real OpenClaw dispatch / code execution tools plus internal runTurn().codeMode() sentinel.
// Note: `exec` with host-set `toolKind: "code_mode_exec"` and unprefixed `wait` are
// classified as code_mode dynamically in classifyToolCallWithoutSideEffects.
// `code_execution` is xAI's remote Python sandbox tool and is metered as remote_read.
const DEFAULT_CODE_MODE_TOOLS = new Set([
  "code_mode",
  "dispatch_action",
]);

// Shell and spawn/delegation tools consume a remote_read slot even before any hold,
// and block with their respective blockedAction once exhausted or held.
const DEFAULT_METERED_HANDOFF_TOOLS = new Set([
  "sessions_spawn",
  "delegate_to_specialist",
  "sessions_send",
]);

const DEFAULT_METERED_WRITE_TOOLS = new Set([
  "exec",
  "bash",
  "process",
]);

const DEFAULT_HANDOFF_TOOLS = new Set([
  "maintainer_handoff_create",
  "maintainer_handoff_followup",
  "maintainer_handoff_reply",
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
  "tool_describe",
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

const NON_USER_TRIGGERS = new Set([
  "retry",
  "fallback",
  "failover",
  "continuation",
  "followup",
  "follow_up",
  "compaction",
  "resume",
  "internal",
  "recovery",
]);

const INDEPENDENT_TRIGGERS = new Set([
  "heartbeat",
  "cron",
  "event",
]);

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const AGENT_SESSION_RE = /^agent:([a-z][a-z0-9_-]{0,60})(?::|$)/i;
const CRON_JOB_RE = /:cron:([^:]+?)(?::run:|:|$)/;
const CRON_RUN_RE = /:cron:[^:]+:run:[^:]+/;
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
 * @param {object} obj
 * @param {string} key
 * @returns {boolean}
 */
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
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
 * @param {unknown} sessionKey
 * @returns {string | undefined}
 */
function agentIdFromSessionKey(sessionKey) {
  if (!isNonBlankString(sessionKey)) return undefined;
  const match = AGENT_SESSION_RE.exec(sessionKey.trim());
  return match ? match[1] : undefined;
}

/**
 * Parse a cron job reference from an OpenClaw session key
 * (e.g. `agent:main:cron:<jobId>:run:<runId>`). Matches litellm-end-user conventions.
 * @param {unknown} sessionKey
 * @returns {string | undefined}
 */
function extractCronJobRef(sessionKey) {
  if (!isNonBlankString(sessionKey)) return undefined;
  const match = CRON_JOB_RE.exec(sessionKey.trim());
  if (!match || !match[1]) return undefined;
  const cleaned = match[1]
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || undefined;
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
 * Hash a prompt or message text without storing raw payload content.
 * @param {unknown} raw
 * @returns {string | null}
 */
function hashPromptText(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return hashKey("prompt", trimmed);
}

/**
 * Hash host-set inter_session provenance when carrying a caller runId.
 * @param {unknown} provenance
 * @returns {string | null}
 */
function hashInterSessionProvenance(provenance) {
  if (!isPlainObject(provenance)) return null;
  const p = /** @type {Record<string, unknown>} */ (provenance);
  if (p.kind !== "inter_session" || !isNonBlankString(p.runId)) return null;
  return hashKey("prov", {
    kind: p.kind,
    sourceTool: isNonBlankString(p.sourceTool) ? p.sourceTool.trim() : "",
    sourceSessionKey: isNonBlankString(p.sourceSessionKey) ? p.sourceSessionKey.trim() : "",
    runId: p.runId.trim(),
  });
}

/**
 * @param {any} event
 * @param {any} ctxIn
 * @returns {boolean}
 */
function isToolResultError(event, ctxIn) {
  const ev = isPlainObject(event) ? event : {};
  const ctx = isPlainObject(ctxIn) ? ctxIn : {};
  if (ev.error !== undefined && ev.error !== null && ev.error !== false && ev.error !== "") {
    return true;
  }
  if (ev.isError === true || ctx.isError === true) return true;
  if (isPlainObject(ev.result) && ev.result.isError === true) return true;
  return false;
}

/**
 * Classify a tool call without applying sideEffectTools.
 * @param {unknown} toolName
 * @param {unknown} params
 * @param {object} [config]
 * @param {{ toolKind?: string }} [meta]
 * @returns {{ category: "local" | "discovery" | "remote_read" | "code_mode" | "metered_side_effect" | "side_effect", ledgerKind: string, blockedAction?: "handoff" | "message" | "write" }}
 */
function classifyToolCallWithoutSideEffects(toolName, params, config, meta) {
  const cfg = isPlainObject(config) ? /** @type {Record<string, unknown>} */ (config) : {};
  const { full, base } = splitToolName(toolName);
  const toolKind =
    isPlainObject(meta) && isNonBlankString(/** @type {Record<string, unknown>} */ (meta).toolKind)
      ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (meta).toolKind).trim()
      : "";

  const customCodeMode = toToolSet(cfg.codeModeTools);
  const customLocal = toToolSet(cfg.localTools);
  const customDiscovery = toToolSet(cfg.discoveryTools);
  const customRemoteRead = toToolSet(cfg.remoteReadTools);

  // Tightening: explicit remoteReadTools wins over permissive lists.
  if (setMatches(customRemoteRead, full, base)) {
    return { category: "remote_read", ledgerKind: KIND.REMOTE_READ };
  }

  // Host-authoritative Code Mode exec shares the `exec` name with plain shell exec;
  // check toolKind before DEFAULT_METERED_WRITE_TOOLS so Code Mode is a boundary
  // while nested tool calls inside it are metered individually.
  if (toolKind === "code_mode_exec" && base === "exec") {
    return { category: "code_mode", ledgerKind: KIND.LOCAL };
  }

  // Shell and spawn/delegation tools are always metered against maxReads before hold
  // and cannot be downgraded to unmetered side_effect via customSideEffects.
  if (DEFAULT_METERED_HANDOFF_TOOLS.has(full) || DEFAULT_METERED_HANDOFF_TOOLS.has(base)) {
    return { category: "metered_side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction: "handoff" };
  }
  if (DEFAULT_METERED_WRITE_TOOLS.has(full) || DEFAULT_METERED_WRITE_TOOLS.has(base)) {
    return { category: "metered_side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction: "write" };
  }

  if (setMatches(customCodeMode, full, base)) {
    return { category: "code_mode", ledgerKind: KIND.LOCAL };
  }
  if (setMatches(customLocal, full, base)) {
    return { category: "local", ledgerKind: KIND.LOCAL };
  }
  if (setMatches(customDiscovery, full, base)) {
    return { category: "discovery", ledgerKind: KIND.DISCOVERY };
  }

  if (
    DEFAULT_CODE_MODE_TOOLS.has(full) ||
    DEFAULT_CODE_MODE_TOOLS.has(base) ||
    full === "wait"
  ) {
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
 * Classify a tool call for budget admission and post-exhaustion side-effect locking.
 * sideEffectTools may mark local or already-side-effect tools, but cannot reclassify
 * a remote read, discovery call, or metered shell/spawn tool.
 * @param {unknown} toolName
 * @param {unknown} params
 * @param {object} [config]
 * @param {{ toolKind?: string }} [meta]
 * @returns {{ category: "local" | "discovery" | "remote_read" | "code_mode" | "metered_side_effect" | "side_effect", ledgerKind: string, blockedAction?: "handoff" | "message" | "write" }}
 */
function classifyToolCall(toolName, params, config, meta) {
  const cfg = isPlainObject(config) ? /** @type {Record<string, unknown>} */ (config) : {};
  const classified = classifyToolCallWithoutSideEffects(toolName, params, cfg, meta);
  const customSideEffects = toToolSet(cfg.sideEffectTools);
  const { full, base } = splitToolName(toolName);
  if (
    setMatches(customSideEffects, full, base) &&
    (classified.category === "local" || classified.category === "side_effect")
  ) {
    const blockedAction =
      classified.blockedAction ||
      (DEFAULT_HANDOFF_TOOLS.has(base)
        ? "handoff"
        : DEFAULT_MESSAGE_TOOLS.has(base)
          ? "message"
          : "write");
    return { category: "side_effect", ledgerKind: KIND.REMOTE_READ, blockedAction };
  }
  return classified;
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

const TIGHTENING_TOOL_LIST_KEYS = ["remoteReadTools", "sideEffectTools"];
const PERMISSIVE_TOOL_LIST_KEYS = ["localTools", "codeModeTools", "discoveryTools"];
const ALL_TOOL_LIST_KEYS = [...TIGHTENING_TOOL_LIST_KEYS, ...PERMISSIVE_TOOL_LIST_KEYS];

/**
 * Normalize a single tool list array to sorted unique non-blank strings.
 * @param {unknown} raw
 * @returns {string[] | undefined}
 */
function normalizeToolList(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = new Set();
  for (const item of raw) {
    if (isNonBlankString(item)) out.add(item.trim());
  }
  return Array.from(out).sort();
}

/**
 * Normalize a single turnReadBudget config entry before parent-to-child folding.
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
function normalizeConfigEntry(raw) {
  /** @type {Record<string, any>} */
  const out = {};
  if (hasOwn(raw, "limitsByRole")) {
    /** @type {Record<string, any>} */
    const map = {};
    if (isPlainObject(raw.limitsByRole)) {
      for (const role of Object.keys(raw.limitsByRole)) {
        map[role] = normalizeLimitsEntry(raw.limitsByRole[role]);
      }
    }
    out.limitsByRole = map;
  }
  if (hasOwn(raw, "defaultLimits")) {
    out.defaultLimits = normalizeLimitsEntry(raw.defaultLimits);
  }
  for (const key of ALL_TOOL_LIST_KEYS) {
    const list = normalizeToolList(raw[key]);
    if (list !== undefined) out[key] = list;
  }
  return out;
}

/**
 * Remove any tool explicitly classified in remoteReadTools from permissive lists.
 * @param {Record<string, any>} cfg
 */
function stripRemoteReadsFromPermissive(cfg) {
  if (!Array.isArray(cfg.remoteReadTools) || cfg.remoteReadTools.length === 0) return;
  const remoteSet = new Set(cfg.remoteReadTools);
  for (const key of PERMISSIVE_TOOL_LIST_KEYS) {
    if (Array.isArray(cfg[key])) {
      cfg[key] = cfg[key].filter((tool) => !remoteSet.has(tool));
    }
  }
}

/**
 * Fold turnReadBudget configs in parent-to-child order (`configs[0]` is highest
 * authority parent, e.g. admin -> agent -> session) so a child can tighten limits
 * or restrict permissive tool lists, but can never raise a limit above the parent
 * (including via a role absent from the parent), introduce defaultLimits when the
 * parent omits it, or add tools to localTools / codeModeTools / discoveryTools.
 * sideEffectTools union across tiers cannot loosen metering: classification ignores
 * sideEffectTools for remote reads, discovery calls, and metered shell/spawn tools.
 * @param {Array<any>} configs
 * @returns {Record<string, any> | null}
 */
function mergeTurnReadBudgetConfigs(configs) {
  const valid = (Array.isArray(configs) ? configs : []).filter((c) => isPlainObject(c));
  if (!valid.length) return null;

  const acc = normalizeConfigEntry(valid[0]);

  for (let i = 1; i < valid.length; i += 1) {
    const child = normalizeConfigEntry(valid[i]);
    const accHasDefault = hasOwn(acc, "defaultLimits");
    const childHasDefault = hasOwn(child, "defaultLimits");
    const accDefault = accHasDefault ? acc.defaultLimits : undefined;
    const childDefault = childHasDefault ? child.defaultLimits : undefined;

    if (accHasDefault && childHasDefault) {
      acc.defaultLimits = mergeLimitsPair(accDefault, childDefault, true, true);
    }

    const accRoles = isPlainObject(acc.limitsByRole) ? acc.limitsByRole : {};
    const childRoles = isPlainObject(child.limitsByRole) ? child.limitsByRole : {};
    const accRoleKeys = Object.keys(accRoles);
    const childRoleKeys = Object.keys(childRoles);

    if (hasOwn(acc, "limitsByRole") || childRoleKeys.length > 0) {
      /** @type {Record<string, any>} */
      const nextRoles = {};
      for (const role of accRoleKeys) {
        if (hasOwn(childRoles, role)) {
          nextRoles[role] = mergeLimitsPair(accRoles[role], childRoles[role], true, true);
        } else if (childHasDefault) {
          nextRoles[role] = mergeLimitsPair(accRoles[role], childDefault, true, true);
        } else {
          nextRoles[role] = accRoles[role];
        }
      }
      for (const role of childRoleKeys) {
        if (hasOwn(nextRoles, role)) continue;
        if (accHasDefault) {
          // Cap new child role against parent's defaultLimits.
          nextRoles[role] = mergeLimitsPair(accDefault, childRoles[role], true, true);
        } else {
          // Parent fails closed for unlisted roles; child cannot grant a new role.
          nextRoles[role] = null;
        }
      }
      acc.limitsByRole = nextRoles;
    }

    // Tightening lists: union parent and child.
    for (const key of TIGHTENING_TOOL_LIST_KEYS) {
      const hasAcc = Array.isArray(acc[key]);
      const hasChild = Array.isArray(child[key]);
      if (hasAcc || hasChild) {
        const union = new Set([
          ...(hasAcc ? acc[key] : []),
          ...(hasChild ? child[key] : []),
        ]);
        acc[key] = Array.from(union).sort();
      }
    }

    // Permissive lists: child may only intersect (narrow), never add tools.
    for (const key of PERMISSIVE_TOOL_LIST_KEYS) {
      if (!Array.isArray(child[key])) continue;
      if (!Array.isArray(acc[key])) {
        delete acc[key];
      } else {
        const childSet = new Set(child[key]);
        acc[key] = acc[key].filter((tool) => childSet.has(tool));
      }
    }
  }

  stripRemoteReadsFromPermissive(acc);
  return acc;
}

/**
 * @param {unknown} sessionKey
 * @returns {boolean}
 */
function isCronSessionKey(sessionKey) {
  if (!isNonBlankString(sessionKey)) return false;
  const sk = sessionKey.trim();
  return sk.includes(":cron:") || sk.includes("cron:");
}

/**
 * @param {unknown} sessionKey
 * @returns {boolean}
 */
function isHeartbeatSessionKey(sessionKey) {
  return isNonBlankString(sessionKey) && sessionKey.trim().includes("heartbeat");
}

/**
 * Per-run cron keys (`…:cron:<job>:run:<runId>`) already isolate each schedule.
 * @param {unknown} sessionKey
 * @returns {boolean}
 */
function isPerRunCronSessionKey(sessionKey) {
  return isNonBlankString(sessionKey) && CRON_RUN_RE.test(sessionKey.trim());
}

/**
 * Fixed scheduled keys reused across invocations, from sidecar/control-api evidence
 * such as `agent:main:cron:hourly` and `agent:ops-c:heartbeat:tick`.
 * @param {unknown} sessionKey
 * @returns {boolean}
 */
function isFixedScheduledSessionKey(sessionKey) {
  if (isPerRunCronSessionKey(sessionKey)) return false;
  return isCronSessionKey(sessionKey) || isHeartbeatSessionKey(sessionKey);
}

/**
 * Evaluate whether a new runId on the same session represents a genuine new
 * requesting turn (resetting the ledger) or a retry/failover/continuation
 * (carrying counters, repeat keys, pinned role, and holds).
 * @param {any} prevMeta
 * @param {{ trigger: string, promptDigest: string | null, messageId: string | null, provenanceKind: string, provenanceKey: string | null, senderId: string | null, sessionKey: string | undefined, hasDistinctRunId?: boolean, prevHeld?: boolean }} nextInfo
 * @param {{ seq: number, messageId: string | null, at: number, idle: boolean, senderId: string | null, contentDigest: string | null } | undefined} sessionMsg
 * @returns {boolean}
 */
function isGenuineNewTurn(prevMeta, nextInfo, sessionMsg) {
  const trigger = nextInfo.trigger;
  if (trigger && NON_USER_TRIGGERS.has(trigger)) return false;
  // Same-runId retries are already handled in step 1 of beginTurn. A distinct
  // runId after a cleanly ended turn (no hold, no error) starts a fresh budget
  // even without inbound message_received (e.g. sessions_send, gateway agent RPC).
  if (
    nextInfo.hasDistinctRunId &&
    prevMeta.ended &&
    !prevMeta.endedWithError &&
    !nextInfo.prevHeld
  ) {
    return true;
  }
  // Peer deliveries must not clear a hold or errored/active turn, even if a leftover inbound record exists.
  if (nextInfo.provenanceKind === "inter_session") return false;

  const hasNewInboundMessage = Boolean(sessionMsg && sessionMsg.seq > prevMeta.userMessageSeq);
  if (hasNewInboundMessage && sessionMsg) {
    const sameSender = Boolean(
      sessionMsg.senderId &&
        prevMeta.requesterSender &&
        sessionMsg.senderId === prevMeta.requesterSender
    );
    const senderUnknown = !sessionMsg.senderId || !prevMeta.requesterSender;
    const distinctPrompt = Boolean(
      nextInfo.promptDigest &&
        prevMeta.promptDigest &&
        nextInfo.promptDigest !== prevMeta.promptDigest
    );
    const queuedPromptMatches = Boolean(
      sessionMsg.contentDigest &&
        nextInfo.promptDigest &&
        sessionMsg.contentDigest === nextInfo.promptDigest
    );
    // After agent_end, an idle inbound message is a genuine new request,
    // including another participant in a shared channel or a same-text resend.
    // A message queued while the previous run was active becomes the next turn
    // when the following prompt matches that inbound content.
    if (prevMeta.ended && sessionMsg.idle) return true;
    if (prevMeta.ended && queuedPromptMatches) return true;
    // Unclosed turns reset only for the original requester, or for a distinct
    // prompt when sender identity is unavailable. Other participants cannot.
    if (!prevMeta.ended && sameSender) return true;
    if (!prevMeta.ended && distinctPrompt && senderUnknown) return true;
  }

  // Distinct messageId is a fallback when message_received omitted sessionKey.
  const hasDistinctMessageId = Boolean(
    prevMeta.ended && nextInfo.messageId && nextInfo.messageId !== prevMeta.messageId
  );
  if (hasDistinctMessageId) return true;

  // Fixed cron/heartbeat keys reuse one session. After agent_end, a non-retry
  // scheduled run is a new invocation; retries keep the hold.
  if (prevMeta.ended && isFixedScheduledSessionKey(nextInfo.sessionKey || prevMeta.sessionKey)) {
    return true;
  }

  // Inter-session provenance, trigger "user", and distinct prompts alone never
  // reset a held or carried turn.
  return false;
}

/**
 * Build a stateful enforcer bound to a turn-read-budget ledger.
 * @param {any} rawConfig
 * @param {{ turnTtlMs?: number, maxTrackedTurns?: number }} [options]
 */
function createTurnReadBudgetEnforcer(rawConfig, options) {
  const cfg = isPlainObject(rawConfig) ? /** @type {Record<string, any>} */ (rawConfig) : {};
  const opts = isPlainObject(options) ? /** @type {Record<string, any>} */ (options) : {};
  const turnTtlMs =
    typeof opts.turnTtlMs === "number" && Number.isFinite(opts.turnTtlMs) && opts.turnTtlMs > 0
      ? opts.turnTtlMs
      : DEFAULT_TURN_TTL_MS;
  const maxTrackedTurns =
    typeof opts.maxTrackedTurns === "number" &&
    Number.isSafeInteger(opts.maxTrackedTurns) &&
    opts.maxTrackedTurns > 0
      ? opts.maxTrackedTurns
      : DEFAULT_MAX_TRACKED_TURNS;

  const ledger = createTurnReadBudget({
    limitsByRole: cfg.limitsByRole,
    defaultLimits: cfg.defaultLimits,
  });

  const configuredRoles = isPlainObject(cfg.limitsByRole)
    ? Object.keys(cfg.limitsByRole).sort()
    : [];
  const configuredRolesSet = new Set(configuredRoles);
  const hasDefaultLimits = normalizeLimitsEntry(cfg.defaultLimits) !== null;

  /** @type {Map<string, string>} */
  const activeTurnBySession = new Map();
  /** @type {Map<string, string>} */
  const carriedTurnBySession = new Map();
  /** @type {Map<string, string>} */
  const carriedScheduledTurnBySession = new Map();
  /** @type {Map<string, string>} */
  const lastEndedTurnBySession = new Map();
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
  /** @type {Map<string, string>} */
  const turnIdByRunId = new Map();
  /** @type {Map<string, { turnId: string, sessionKey: string | undefined, lane: "user" | "scheduled", runIds: Set<string>, ended: boolean, endedWithError: boolean, endedAt: number, firstHoldEndedAt: number, promptDigest: string | null, messageId: string | null, userMessageSeq: number, provenanceKey: string | null, requesterSender: string | null, lastActivityAt: number }>} */
  const turnMetaByTurn = new Map();
  /** @type {Map<string, string>} */
  const sessionKeyBySessionId = new Map();
  /** @type {Map<string, string>} */
  const sessionKeyByConversationId = new Map();
  /** @type {Map<string, { seq: number, messageId: string | null, at: number, idle: boolean, senderId: string | null, contentDigest: string | null }>} */
  const userMessageBySession = new Map();
  /** @type {Array<{ seq: number, messageId: string | null, at: number, senderId: string | null, contentDigest: string | null, conversationId: string | null, channelId: string | null }>} */
  const unboundMessages = [];
  /** @type {Map<string, { turnId: string, pageKey: string | undefined, discoveryKey: string | undefined, at: number }>} */
  const inFlightRepeatKeys = new Map();

  let messageSeqCounter = 0;

  /**
   * @param {any} ev
   * @param {any} ctxIn
   */
  function nowFrom(ev, ctxIn) {
    const candidate = (ev && ev.now) ?? (ctxIn && ctxIn.now);
    return typeof candidate === "number" && Number.isFinite(candidate) ? candidate : Date.now();
  }

  /**
   * Record a sessionId -> sessionKey alias with bounded retention.
   * @param {string | undefined} sessionId
   * @param {string | undefined} sessionKey
   */
  function rememberSessionAlias(sessionId, sessionKey) {
    if (!sessionId || !sessionKey || sessionId === sessionKey) return;
    sessionKeyBySessionId.delete(sessionId);
    sessionKeyBySessionId.set(sessionId, sessionKey);
    while (sessionKeyBySessionId.size > maxTrackedTurns) {
      sessionKeyBySessionId.delete(sessionKeyBySessionId.keys().next().value);
    }
  }

  /**
   * Resolve canonical session key, preferring sessionKey over opaque sessionId.
   * Falls back to recorded sessionId -> sessionKey alias when sessionKey is absent.
   * @param {any} ev
   * @param {any} ctxIn
   * @returns {string | undefined}
   */
  function resolveSessionKey(ev, ctxIn) {
    const explicitKey =
      (ctxIn && ctxIn.sessionKey) || (ev && ev.sessionKey);
    const explicitId =
      (ctxIn && ctxIn.sessionId) || (ev && ev.sessionId);
    const keyStr = isNonBlankString(explicitKey) ? explicitKey.trim() : undefined;
    const idStr = isNonBlankString(explicitId) ? explicitId.trim() : undefined;
    if (keyStr) {
      if (idStr) rememberSessionAlias(idStr, keyStr);
      return keyStr;
    }
    if (idStr) {
      return sessionKeyBySessionId.get(idStr) || idStr;
    }
    return undefined;
  }

  /**
   * Map a raw run/turn identifier onto its canonical turnId (following retry aliases).
   * @param {string | undefined} rawId
   * @returns {string | undefined}
   */
  function canonicalizeTurnId(rawId) {
    if (!isNonBlankString(rawId)) return undefined;
    const id = rawId.trim();
    return turnIdByRunId.get(id) || id;
  }

  /**
   * @param {any} ev
   * @param {any} ctxIn
   * @param {string | undefined} sessionKey
   * @returns {string | undefined}
   */
  function resolveTurnId(ev, ctxIn, sessionKey) {
    const explicit =
      (ev && ev.turnId) ||
      (ctxIn && ctxIn.turnId) ||
      (ev && ev.runId) ||
      (ctxIn && ctxIn.runId);
    if (isNonBlankString(explicit)) {
      return canonicalizeTurnId(explicit);
    }
    if (sessionKey && activeTurnBySession.has(sessionKey)) {
      return activeTurnBySession.get(sessionKey);
    }
    if (sessionKey && carriedTurnBySession.has(sessionKey)) {
      return carriedTurnBySession.get(sessionKey);
    }
    if (sessionKey && carriedScheduledTurnBySession.has(sessionKey)) {
      return carriedScheduledTurnBySession.get(sessionKey);
    }
    if (sessionKey) return `session:${sessionKey}`;
    return undefined;
  }

  /**
   * Resolve role for a new turn using explicit role, session-kind keys derived from
   * OpenClaw's sessionKey (cron, heartbeat, subagent), and agentId fallback.
   * @param {any} ev
   * @param {any} ctxIn
   * @param {string | undefined} sessionKey
   * @returns {string | undefined}
   */
  function resolveRoleForNewTurn(ev, ctxIn, sessionKey) {
    const explicitRole = (ev && ev.role) || (ctxIn && ctxIn.role);
    if (isNonBlankString(explicitRole)) return explicitRole.trim();

    const rawSessionKey =
      (ctxIn && isNonBlankString(ctxIn.sessionKey) && ctxIn.sessionKey.trim()) ||
      (ev && isNonBlankString(ev.sessionKey) && ev.sessionKey.trim()) ||
      sessionKey ||
      "";
    const explicitAgent = (ctxIn && ctxIn.agentId) || (ev && ev.agentId);
    const agentId = isNonBlankString(explicitAgent)
      ? explicitAgent.trim()
      : agentIdFromSessionKey(rawSessionKey);

    const jobRef = extractCronJobRef(rawSessionKey);
    if (jobRef) {
      const candidates = [`cron:${jobRef}`];
      if (agentId) {
        candidates.push(`${agentId}:cron:${jobRef}`);
        candidates.push(`${agentId}:cron`);
      }
      candidates.push("cron");
      for (const candidate of candidates) {
        if (configuredRolesSet.has(candidate)) return candidate;
      }
    }

    const trigger =
      (ev && isNonBlankString(ev.trigger) && ev.trigger.trim().toLowerCase()) ||
      (ctxIn && isNonBlankString(ctxIn.trigger) && ctxIn.trigger.trim().toLowerCase()) ||
      "";
    if (rawSessionKey.includes("heartbeat") || trigger === "heartbeat") {
      const candidates = [];
      if (agentId) candidates.push(`${agentId}:heartbeat`);
      candidates.push("heartbeat");
      for (const candidate of candidates) {
        if (configuredRolesSet.has(candidate)) return candidate;
      }
    }

    if (rawSessionKey.includes("subagent:")) {
      const candidates = [];
      if (agentId) candidates.push(`${agentId}:subagent`);
      candidates.push("subagent");
      for (const candidate of candidates) {
        if (configuredRolesSet.has(candidate)) return candidate;
      }
    }

    return agentId;
  }

  /**
   * Return the pinned role for an existing turn, or resolve it for a new turn.
   * A nested call or retry presenting a different agentId can never switch roles.
   * @param {any} ev
   * @param {any} ctxIn
   * @param {string | undefined} sessionKey
   * @param {string | undefined} turnId
   * @returns {string | undefined}
   */
  function resolveRole(ev, ctxIn, sessionKey, turnId) {
    if (turnId && roleByTurn.has(turnId)) return roleByTurn.get(turnId);
    return resolveRoleForNewTurn(ev, ctxIn, sessionKey);
  }

  /**
   * Ensure metadata exists for a turnId (e.g. direct admitToolCall without beginTurn).
   * Only refreshes lastActivityAt when opts.touchActivity is true and the turn is not held.
   * @param {string} turnId
   * @param {string | undefined} sessionKey
   * @param {number} now
   * @param {{ touchActivity?: boolean, lane?: "user" | "scheduled" }} [opts]
   */
  function ensureTurnMeta(turnId, sessionKey, now, opts) {
    const touchActivity = Boolean(opts && opts.touchActivity === true);
    const lane = opts && opts.lane === "scheduled" ? "scheduled" : "user";
    let meta = turnMetaByTurn.get(turnId);
    if (!meta) {
      pruneTurns(now, maxTrackedTurns - 1);
      const sessionMsg = sessionKey ? userMessageBySession.get(sessionKey) : undefined;
      meta = {
        turnId,
        sessionKey,
        lane,
        runIds: new Set([turnId]),
        ended: false,
        endedWithError: false,
        endedAt: 0,
        firstHoldEndedAt: 0,
        promptDigest: null,
        messageId: null,
        userMessageSeq: sessionMsg ? sessionMsg.seq : 0,
        provenanceKey: null,
        requesterSender: null,
        lastActivityAt: now,
      };
      turnMetaByTurn.set(turnId, meta);
      turnIdByRunId.set(turnId, turnId);
    } else {
      if (touchActivity && !heldTurns.has(turnId)) {
        meta.lastActivityAt = now;
      }
      if (sessionKey && !meta.sessionKey) meta.sessionKey = sessionKey;
    }
    return meta;
  }

  /**
   * Drop all state for a single turn, including holds, retry aliases, and in-flight keys.
   * @param {string | undefined} turnId
   */
  function endTurn(turnId) {
    if (!isNonBlankString(turnId)) return;
    const id = canonicalizeTurnId(turnId);
    if (!id) return;
    ledger.endTurn(id);
    heldTurns.delete(id);
    cancelledTurns.delete(id);
    activeInvocationByTurn.delete(id);
    roleByTurn.delete(id);

    const meta = turnMetaByTurn.get(id);
    if (meta) {
      for (const alias of meta.runIds) {
        if (turnIdByRunId.get(alias) === id) {
          turnIdByRunId.delete(alias);
        }
      }
      turnMetaByTurn.delete(id);
    }
    if (turnIdByRunId.get(id) === id) {
      turnIdByRunId.delete(id);
    }

    const sid = sessionByTurn.get(id) || (meta && meta.sessionKey);
    sessionByTurn.delete(id);
    if (sid) {
      if (activeTurnBySession.get(sid) === id) {
        activeTurnBySession.delete(sid);
      }
      if (carriedTurnBySession.get(sid) === id) {
        carriedTurnBySession.delete(sid);
      }
      if (carriedScheduledTurnBySession.get(sid) === id) {
        carriedScheduledTurnBySession.delete(sid);
      }
      if (lastEndedTurnBySession.get(sid) === id) {
        lastEndedTurnBySession.delete(sid);
      }
    }

    for (const [callId, entry] of inFlightRepeatKeys) {
      if (entry.turnId === id) {
        inFlightRepeatKeys.delete(callId);
      }
    }
  }

  /**
   * Clear all tracked turns and auxiliary maps (e.g. on gateway_stop or test reset).
   */
  function endAllTurns() {
    const ids = new Set([
      ...turnMetaByTurn.keys(),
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
    carriedTurnBySession.clear();
    carriedScheduledTurnBySession.clear();
    lastEndedTurnBySession.clear();
    turnIdByRunId.clear();
    turnMetaByTurn.clear();
    inFlightRepeatKeys.clear();
    sessionKeyBySessionId.clear();
    sessionKeyByConversationId.clear();
    userMessageBySession.clear();
    unboundMessages.length = 0;
  }

  /**
   * Eviction priority for overflow pruning (lower numbers are evicted first).
   * @param {string} id
   * @param {{ ended: boolean, endedWithError: boolean }} meta
   * @returns {number}
   */
  function evictionPriority(id, meta) {
    const isHeld = heldTurns.has(id);
    if (meta.ended && !isHeld && !meta.endedWithError) return 0;
    if (meta.ended && !isHeld) return 1;
    if (!meta.ended && !isHeld) return 2;
    if (meta.ended && isHeld) return 3;
    return 4;
  }

  /**
   * Prune expired and overflow entries so long-lived gateways never leak turn state.
   * Live held turns do not expire by TTL before agent_end; ended holds expire
   * turnTtlMs after their first agent_end (firstHoldEndedAt).
   * @param {number} now
   * @param {number} [maxAllowed]
   */
  function pruneTurns(now, maxAllowed) {
    const cap = typeof maxAllowed === "number" ? Math.max(0, maxAllowed) : maxTrackedTurns;
    const cutoff = now - turnTtlMs;
    for (const [id, meta] of [...turnMetaByTurn.entries()]) {
      const isHeld = heldTurns.has(id);
      if (isHeld && !meta.ended) continue;
      const expiryBase = isHeld ? meta.firstHoldEndedAt || meta.lastActivityAt : meta.lastActivityAt;
      if (expiryBase < cutoff) {
        endTurn(id);
      }
    }
    if (turnMetaByTurn.size > cap) {
      const sorted = Array.from(turnMetaByTurn.entries()).sort((a, b) => {
        const tierDiff = evictionPriority(a[0], a[1]) - evictionPriority(b[0], b[1]);
        return tierDiff !== 0 ? tierDiff : a[1].lastActivityAt - b[1].lastActivityAt;
      });
      for (const [id] of sorted) {
        if (turnMetaByTurn.size <= cap) break;
        endTurn(id);
      }
    }
    const maxInFlight = maxTrackedTurns * 4;
    for (const [callId, entry] of [...inFlightRepeatKeys.entries()]) {
      if (entry.at < cutoff) inFlightRepeatKeys.delete(callId);
    }
    while (inFlightRepeatKeys.size > maxInFlight) {
      inFlightRepeatKeys.delete(inFlightRepeatKeys.keys().next().value);
    }
    while (userMessageBySession.size > maxTrackedTurns) {
      userMessageBySession.delete(userMessageBySession.keys().next().value);
    }
    while (sessionKeyBySessionId.size > maxTrackedTurns) {
      sessionKeyBySessionId.delete(sessionKeyBySessionId.keys().next().value);
    }
    while (sessionKeyByConversationId.size > maxTrackedTurns) {
      sessionKeyByConversationId.delete(sessionKeyByConversationId.keys().next().value);
    }
    for (let i = unboundMessages.length - 1; i >= 0; i -= 1) {
      if (unboundMessages[i].at < cutoff) {
        unboundMessages.splice(i, 1);
      }
    }
    while (unboundMessages.length > maxTrackedTurns) {
      unboundMessages.shift();
    }
  }

  /**
   * Record an inbound user message on a session so the next before_agent_run knows
   * a genuine new requesting turn arrived (does not clear an active hold immediately).
   * @param {any} event
   * @param {any} context
   */
  function extractSenderId(ev, ctxIn) {
    const metadataSender =
      ev && isPlainObject(ev.metadata) && isNonBlankString(ev.metadata.senderId)
        ? ev.metadata.senderId
        : undefined;
    const channelSender =
      ctxIn &&
      isPlainObject(ctxIn.channelContext) &&
      isPlainObject(ctxIn.channelContext.sender) &&
      ctxIn.channelContext.sender.aadObjectId;
    // Bundled gateway payloads carry senderId on the event and context. event.from
    // is the conversation address in group chats, so it is not a participant id.
    const raw = ev.senderId || ctxIn.senderId || metadataSender || channelSender;
    return isNonBlankString(raw) ? raw.trim() : null;
  }

  /**
   * Extract optional conversation identifier from message_received event/context.
   * @param {any} ev
   * @param {any} ctxIn
   * @returns {string | null}
   */
  function extractConversationId(ev, ctxIn) {
    const metaConv =
      ev && isPlainObject(ev.metadata)
        ? ev.metadata.originatingTo || ev.metadata.to
        : undefined;
    const raw = ctxIn.conversationId || ev.conversationId || metaConv;
    return isNonBlankString(raw) ? raw.trim() : null;
  }

  /**
   * Record a conversationId -> sessionKey alias; store "" sentinel if ambiguous
   * across multiple distinct sessions.
   * @param {string | null} conversationId
   * @param {string | undefined} sessionKey
   */
  function rememberConversationAlias(conversationId, sessionKey) {
    if (!conversationId || !sessionKey) return;
    const conv = conversationId.trim();
    const sk = sessionKey.trim();
    if (!conv || !sk) return;
    if (sessionKeyByConversationId.has(conv)) {
      const existing = sessionKeyByConversationId.get(conv);
      if (existing !== "" && existing !== sk) {
        sessionKeyByConversationId.delete(conv);
        sessionKeyByConversationId.set(conv, "");
      }
      return;
    }
    sessionKeyByConversationId.set(conv, sk);
    while (sessionKeyByConversationId.size > maxTrackedTurns) {
      sessionKeyByConversationId.delete(sessionKeyByConversationId.keys().next().value);
    }
  }

  /**
   * Check whether a conversationId reliably identifies the given sessionKey.
   * @param {string} conversationId
   * @param {string} sessionKey
   * @param {string | null} chatId
   * @returns {boolean}
   */
  function conversationMatchesSession(conversationId, sessionKey, chatId) {
    if (!conversationId || !sessionKey) return false;
    const convRaw = conversationId.trim();
    const convLower = convRaw.toLowerCase();
    const sk = sessionKey.trim();
    const skLower = sk.toLowerCase();
    if (chatId && chatId.trim().toLowerCase() === convLower) return true;
    if (sessionKeyByConversationId.has(convRaw)) {
      const alias = sessionKeyByConversationId.get(convRaw);
      if (alias) return alias === sk;
      // Ambiguous multi-session conversation sentinel: fall through to suffix check.
    }
    return skLower === convLower || skLower.endsWith(`:${convLower}`);
  }

  /**
   * Match and consume the newest unbound session-less message that reliably belongs
   * to sessionKey. Never releases a held turn without strong correlation.
   * @param {string | undefined} sessionKey
   * @param {{ messageId: string | null, promptDigest: string | null, chatId: string | null }} nextInfo
   * @param {any} prevMeta
   * @returns {{ seq: number, messageId: string | null, at: number, idle: boolean, senderId: string | null, contentDigest: string | null } | undefined}
   */
  function consumeMatchingUnboundMessage(sessionKey, nextInfo, prevMeta) {
    if (!sessionKey || unboundMessages.length === 0) return undefined;
    for (let i = unboundMessages.length - 1; i >= 0; i -= 1) {
      const u = unboundMessages[i];
      if (prevMeta) {
        if (u.seq <= prevMeta.userMessageSeq || !prevMeta.ended) continue;
      }
      if (
        u.conversationId &&
        !conversationMatchesSession(u.conversationId, sessionKey, nextInfo.chatId)
      ) {
        continue;
      }
      const exactMessageIdMatch = Boolean(
        u.messageId &&
          nextInfo.messageId &&
          u.messageId === nextInfo.messageId &&
          (!prevMeta || nextInfo.messageId !== prevMeta.messageId)
      );
      const exactContentMatch = Boolean(
        u.contentDigest &&
          nextInfo.promptDigest &&
          u.contentDigest === nextInfo.promptDigest
      );
      const matched = prevMeta
        ? exactMessageIdMatch ||
          (exactContentMatch &&
            (Boolean(u.conversationId) ||
              !prevMeta.promptDigest ||
              nextInfo.promptDigest !== prevMeta.promptDigest))
        : Boolean(u.conversationId) || exactMessageIdMatch || exactContentMatch;
      if (!matched) continue;

      unboundMessages.splice(i, 1);
      const bound = {
        seq: u.seq,
        messageId: u.messageId,
        at: u.at,
        idle: !activeTurnBySession.has(sessionKey),
        senderId: u.senderId,
        contentDigest: u.contentDigest,
      };
      userMessageBySession.delete(sessionKey);
      userMessageBySession.set(sessionKey, bound);
      return bound;
    }
    return undefined;
  }

  /**
   * @param {string | undefined} sessionKey
   * @param {string | undefined} sessionId
   * @returns {{ seq: number, messageId: string | null, at: number, idle: boolean, senderId: string | null, contentDigest: string | null } | undefined}
   */
  function lookupSessionMessage(sessionKey, sessionId) {
    if (sessionKey && userMessageBySession.has(sessionKey)) {
      return userMessageBySession.get(sessionKey);
    }
    if (sessionId && userMessageBySession.has(sessionId)) {
      return userMessageBySession.get(sessionId);
    }
    if (sessionId && sessionKeyBySessionId.has(sessionId)) {
      const aliased = sessionKeyBySessionId.get(sessionId);
      if (aliased && userMessageBySession.has(aliased)) return userMessageBySession.get(aliased);
    }
    return undefined;
  }

  function noteMessageReceived(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const sessionKey = resolveSessionKey(ev, ctxIn);
    const now = nowFrom(ev, ctxIn);
    pruneTurns(now);
    const messageIdRaw = ev.messageId || ctxIn.messageId;
    const messageId = isNonBlankString(messageIdRaw) ? messageIdRaw.trim() : null;
    const senderId = extractSenderId(ev, ctxIn);
    const contentDigest = hashPromptText(ev.content);
    const conversationId = extractConversationId(ev, ctxIn);
    const channelId = isNonBlankString(ctxIn.channelId)
      ? ctxIn.channelId.trim()
      : isNonBlankString(ev.channelId)
        ? ev.channelId.trim()
        : null;
    messageSeqCounter += 1;
    if (sessionKey) {
      rememberConversationAlias(conversationId, sessionKey);
      const idle = !activeTurnBySession.has(sessionKey);
      const recorded = {
        seq: messageSeqCounter,
        messageId,
        at: now,
        idle,
        senderId,
        contentDigest,
      };
      userMessageBySession.delete(sessionKey);
      userMessageBySession.set(sessionKey, recorded);
      const sessionIdRaw = ctxIn.sessionId || ev.sessionId;
      if (isNonBlankString(sessionIdRaw) && sessionIdRaw.trim() !== sessionKey) {
        userMessageBySession.set(sessionIdRaw.trim(), recorded);
      }
      return;
    }

    // Never attach a session-less message directly to any tracked session.
    // Keep it unbound until beginTurn can reliably match it.
    unboundMessages.push({
      seq: messageSeqCounter,
      messageId,
      at: now,
      senderId,
      contentDigest,
      conversationId,
      channelId,
    });
    while (unboundMessages.length > maxTrackedTurns) {
      unboundMessages.shift();
    }
  }

  /**
   * Begin or continue tracking a turn. Retries, failovers, and continuations carry
   * the existing ledger and any hold; genuine new user turns or independent
   * heartbeat/cron/event runs after agent_end start fresh without clearing a user hold.
   * @param {{ turnId?: string, runId?: string, sessionKey?: string, sessionId?: string, role?: string, agentId?: string, prompt?: string, messageId?: string, trigger?: string, senderId?: string, chatId?: string, inputProvenance?: any, now?: number }} info
   */
  function beginTurn(info) {
    const i = isPlainObject(info) ? info : {};
    const now = typeof i.now === "number" && Number.isFinite(i.now) ? i.now : Date.now();
    pruneTurns(now);

    const sessionKey = resolveSessionKey(i, i);
    const incomingRunRaw = i.turnId || i.runId;
    const incomingRunId = isNonBlankString(incomingRunRaw) ? incomingRunRaw.trim() : undefined;
    if (!incomingRunId && !sessionKey) return undefined;

    const trigger = isNonBlankString(i.trigger) ? i.trigger.trim().toLowerCase() : "";
    const promptDigest = hashPromptText(i.prompt !== undefined ? i.prompt : i.content);
    const messageId = isNonBlankString(i.messageId) ? i.messageId.trim() : null;
    const senderId = isNonBlankString(i.senderId) ? i.senderId.trim() : null;
    const chatId = isNonBlankString(i.chatId) ? i.chatId.trim() : null;
    const provenance = i.inputProvenance;
    const provenanceKind =
      isPlainObject(provenance) && isNonBlankString(provenance.kind)
        ? String(provenance.kind).trim()
        : "";
    const provenanceKey = hashInterSessionProvenance(provenance);
    const sessionId = isNonBlankString(i.sessionId) ? i.sessionId.trim() : undefined;

    // 1. Check same runId first so automatic per-attempt retries after agent_end
    //    (including success:true) always continue the same ledger and hold.
    const existingByRun = incomingRunId ? turnIdByRunId.get(incomingRunId) : undefined;
    if (existingByRun && turnMetaByTurn.has(existingByRun)) {
      const prevMeta = ensureTurnMeta(existingByRun, sessionKey, now, { touchActivity: true });
      prevMeta.ended = false;
      if (sessionKey) {
        if (carriedTurnBySession.get(sessionKey) === existingByRun) {
          carriedTurnBySession.delete(sessionKey);
        }
        if (carriedScheduledTurnBySession.get(sessionKey) === existingByRun) {
          carriedScheduledTurnBySession.delete(sessionKey);
        }
        activeTurnBySession.set(sessionKey, existingByRun);
        sessionByTurn.set(existingByRun, sessionKey);
      }
      if (!roleByTurn.has(existingByRun)) {
        const role = resolveRoleForNewTurn(i, i, sessionKey);
        if (role) roleByTurn.set(existingByRun, role);
      }
      return existingByRun;
    }

    const isIndependentTrigger = Boolean(
      trigger && INDEPENDENT_TRIGGERS.has(trigger) && provenanceKind !== "inter_session"
    );
    const isRetryTrigger = Boolean(trigger && NON_USER_TRIGGERS.has(trigger));
    const activeId = sessionKey ? activeTurnBySession.get(sessionKey) : undefined;
    const canMatchUnbound =
      !isRetryTrigger && !isIndependentTrigger && provenanceKind !== "inter_session";

    // 2. When no turn is active, independent heartbeat/cron/event runs start a fresh
    //    scheduled-lane turn without clearing or refreshing any held user turn.
    let turnLane = isIndependentTrigger ? "scheduled" : "user";
    let sessionMsg = lookupSessionMessage(sessionKey, sessionId);

    if (!activeId && isIndependentTrigger) {
      const prevSched = sessionKey ? carriedScheduledTurnBySession.get(sessionKey) : undefined;
      if (prevSched) endTurn(prevSched);
    } else {
      let prevId;
      if (activeId) {
        prevId = activeId;
      } else if (isRetryTrigger && sessionKey) {
        const lastEnded = lastEndedTurnBySession.get(sessionKey);
        const carriedUser = carriedTurnBySession.get(sessionKey);
        const carriedSched = carriedScheduledTurnBySession.get(sessionKey);
        const lastEndedMeta = lastEnded ? turnMetaByTurn.get(lastEnded) : undefined;
        const carriedUserMeta = carriedUser ? turnMetaByTurn.get(carriedUser) : undefined;
        if (
          lastEnded &&
          (heldTurns.has(lastEnded) || (lastEndedMeta && lastEndedMeta.endedWithError))
        ) {
          prevId = lastEnded;
        } else if (
          carriedUser &&
          (heldTurns.has(carriedUser) || (carriedUserMeta && carriedUserMeta.endedWithError))
        ) {
          prevId = carriedUser;
        } else {
          prevId = lastEnded || carriedUser || carriedSched;
        }
      } else if (sessionKey) {
        prevId =
          carriedTurnBySession.get(sessionKey) ||
          carriedScheduledTurnBySession.get(sessionKey);
      }

      if (prevId) {
        const prevMeta = ensureTurnMeta(prevId, sessionKey, now, { touchActivity: false });
        if (canMatchUnbound) {
          const matchedUnbound = consumeMatchingUnboundMessage(
            sessionKey,
            { messageId, promptDigest, chatId },
            prevMeta
          );
          if (matchedUnbound && (!sessionMsg || matchedUnbound.seq > sessionMsg.seq)) {
            sessionMsg = matchedUnbound;
          }
        }

        const newTurn = isGenuineNewTurn(
          prevMeta,
          {
            trigger,
            promptDigest,
            messageId,
            provenanceKind,
            provenanceKey,
            senderId,
            sessionKey,
            hasDistinctRunId: Boolean(incomingRunId && !prevMeta.runIds.has(incomingRunId)),
            prevHeld: heldTurns.has(prevId),
          },
          sessionMsg
        );

        if (!newTurn) {
          // Carry ledger, counters, pinned role, and any hold across the retry/failover.
          if (incomingRunId) {
            prevMeta.runIds.add(incomingRunId);
            turnIdByRunId.set(incomingRunId, prevId);
          }
          prevMeta.ended = false;
          if (!heldTurns.has(prevId)) {
            prevMeta.lastActivityAt = now;
          }
          if (sessionKey) {
            if (carriedTurnBySession.get(sessionKey) === prevId) {
              carriedTurnBySession.delete(sessionKey);
            }
            if (carriedScheduledTurnBySession.get(sessionKey) === prevId) {
              carriedScheduledTurnBySession.delete(sessionKey);
            }
            activeTurnBySession.set(sessionKey, prevId);
            sessionByTurn.set(prevId, sessionKey);
          }
          return prevId;
        }

        endTurn(prevId);
      }
    }

    if (canMatchUnbound && !sessionMsg) {
      sessionMsg = consumeMatchingUnboundMessage(
        sessionKey,
        { messageId, promptDigest, chatId },
        null
      );
    }

    const turnId = incomingRunId || `session:${sessionKey}`;
    pruneTurns(now, maxTrackedTurns - 1);
    const meta = {
      turnId,
      sessionKey,
      lane: /** @type {"user" | "scheduled"} */ (turnLane),
      runIds: new Set([turnId]),
      ended: false,
      endedWithError: false,
      endedAt: 0,
      firstHoldEndedAt: 0,
      promptDigest,
      messageId: messageId || (sessionMsg && sessionMsg.messageId) || null,
      userMessageSeq: sessionMsg ? sessionMsg.seq : 0,
      provenanceKey,
      requesterSender: senderId || (sessionMsg && sessionMsg.senderId) || null,
      lastActivityAt: now,
    };
    turnMetaByTurn.set(turnId, meta);
    turnIdByRunId.set(turnId, turnId);
    if (sessionKey) {
      activeTurnBySession.set(sessionKey, turnId);
      sessionByTurn.set(turnId, sessionKey);
      if (turnLane === "scheduled") {
        carriedScheduledTurnBySession.delete(sessionKey);
      } else {
        carriedTurnBySession.delete(sessionKey);
      }
    }
    const role = resolveRoleForNewTurn(i, i, sessionKey);
    if (role) roleByTurn.set(turnId, role);
    return turnId;
  }

  /**
   * Handle agent_end: never frees the turn immediately because OpenClaw fires
   * agent_end (with success:true) between automatic retries on the same runId.
   * Instead marks the turn ended and carries it in its lane until a genuine new
   * turn, TTL/cap pruning, gateway_stop, or explicit endTurn() cleans it up.
   * Never refreshes lastActivityAt on a held turn.
   * @param {any} event
   * @param {any} context
   */
  function endAgentRun(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const now = nowFrom(ev, ctxIn);
    const sessionKey = resolveSessionKey(ev, ctxIn);
    const explicitRun = ev.turnId || ctxIn.turnId || ev.runId || ctxIn.runId;
    const turnId = isNonBlankString(explicitRun)
      ? canonicalizeTurnId(explicitRun)
      : sessionKey
        ? activeTurnBySession.get(sessionKey) ||
          lastEndedTurnBySession.get(sessionKey) ||
          carriedTurnBySession.get(sessionKey) ||
          carriedScheduledTurnBySession.get(sessionKey)
        : undefined;
    if (!turnId) return;

    const isErrorOrAbort =
      Boolean(ev.error) || ev.aborted === true || ev.success === false;
    const isHeld = heldTurns.has(turnId);

    const meta = ensureTurnMeta(turnId, sessionKey, now, { touchActivity: !isHeld });
    meta.ended = true;
    meta.endedWithError = isErrorOrAbort;
    meta.endedAt = now;
    if (isHeld) {
      if (!meta.firstHoldEndedAt) {
        meta.firstHoldEndedAt = now;
      }
    } else {
      meta.lastActivityAt = now;
    }
    const sid = sessionKey || sessionByTurn.get(turnId) || meta.sessionKey;
    if (sid) {
      if (activeTurnBySession.get(sid) === turnId) {
        activeTurnBySession.delete(sid);
      }
      if (meta.lane === "scheduled") {
        carriedScheduledTurnBySession.set(sid, turnId);
      } else {
        carriedTurnBySession.set(sid, turnId);
      }
      lastEndedTurnBySession.set(sid, turnId);
    }
  }

  /**
   * Handle after_tool_call: release only the repeat key when a paginated read or
   * discovery call fails, leaving its consumed budget slot charged.
   * @param {any} event
   * @param {any} context
   */
  function noteToolCallResult(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const toolCallIdRaw = ev.toolCallId || ctxIn.toolCallId;
    if (!isNonBlankString(toolCallIdRaw)) return;
    const toolCallId = toolCallIdRaw.trim();
    const entry = inFlightRepeatKeys.get(toolCallId);
    if (!entry) return;
    inFlightRepeatKeys.delete(toolCallId);
    if (isToolResultError(ev, ctxIn)) {
      ledger.releaseRepeatKey(entry.turnId, {
        pageKey: entry.pageKey,
        discoveryKey: entry.discoveryKey,
      });
    }
  }

  /**
   * Release repeat keys for a specific toolCallId (e.g. human denied an ASK call)
   * without refunding its charged budget slot or clearing a hold.
   * @param {string | undefined} toolCallIdRaw
   */
  function releaseCallRepeatKey(toolCallIdRaw) {
    if (!isNonBlankString(toolCallIdRaw)) return;
    const toolCallId = toolCallIdRaw.trim();
    const entry = inFlightRepeatKeys.get(toolCallId);
    if (!entry) return;
    inFlightRepeatKeys.delete(toolCallId);
    ledger.releaseRepeatKey(entry.turnId, {
      pageKey: entry.pageKey,
      discoveryKey: entry.discoveryKey,
    });
  }

  /**
   * @param {string | undefined} turnId
   */
  function isTurnHeld(turnId) {
    const id = canonicalizeTurnId(turnId);
    return Boolean(id && heldTurns.has(id));
  }

  /**
   * @param {any} event
   * @param {any} context
   */
  function isTurnHeldForEvent(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const sessionKey = resolveSessionKey(ev, ctxIn);
    const turnId = resolveTurnId(ev, ctxIn, sessionKey);
    return isTurnHeld(turnId);
  }

  /**
   * @param {string | undefined} turnId
   */
  function snapshot(turnId) {
    const id = canonicalizeTurnId(turnId);
    return ledger.snapshot(id || "");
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
   * Admit a single tool call and return both the decision and any repeat keys used.
   * @param {any} event
   * @param {any} context
   */
  function admitToolCallInternal(event, context) {
    const ev = isPlainObject(event) ? event : {};
    const ctxIn = isPlainObject(context) ? context : {};
    const now = nowFrom(ev, ctxIn);
    pruneTurns(now);

    const sessionKey = resolveSessionKey(ev, ctxIn);
    const turnId = resolveTurnId(ev, ctxIn, sessionKey);
    const role = resolveRole(ev, ctxIn, sessionKey, turnId);
    const toolName = ev.toolName != null ? ev.toolName : ctxIn.toolName;
    const params = ev.params !== undefined ? ev.params : ctxIn.params;
    const toolCallIdRaw = ev.toolCallId || ctxIn.toolCallId;
    const toolCallId = isNonBlankString(toolCallIdRaw) ? toolCallIdRaw.trim() : undefined;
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

    const wasHeld = Boolean(turnId && heldTurns.has(turnId));
    let meta;
    if (turnId) {
      meta = ensureTurnMeta(turnId, sessionKey, now, { touchActivity: false });
      if (
        sessionKey &&
        !activeTurnBySession.has(sessionKey) &&
        !carriedTurnBySession.has(sessionKey) &&
        !carriedScheduledTurnBySession.has(sessionKey)
      ) {
        activeTurnBySession.set(sessionKey, turnId);
        sessionByTurn.set(turnId, sessionKey);
      }
      if (role && !roleByTurn.has(turnId)) {
        roleByTurn.set(turnId, role);
      }
    }

    const toolKind =
      (isNonBlankString(ev.toolKind) && ev.toolKind.trim()) ||
      (isNonBlankString(ctxIn.toolKind) && ctxIn.toolKind.trim()) ||
      undefined;
    const classification = classifyToolCall(toolName, params, cfg, { toolKind });
    const held = turnId ? heldTurns.get(turnId) : undefined;

    /** @type {{ decision: any, turnId: string | undefined, pageKey?: string, discoveryKey?: string }} */
    let out;

    if (classification.category === "metered_side_effect") {
      if (held) {
        const effectiveRole = role || held.role || "unknown";
        const denied = ledger.admit({
          turnId,
          role: effectiveRole,
          kind: KIND.REMOTE_READ,
        });
        out = {
          decision: { ...denied, blockedAction: classification.blockedAction },
          turnId,
        };
      } else {
        const decision = ledger.admit({
          turnId,
          role,
          kind: KIND.REMOTE_READ,
          nested,
          invocationId,
        });
        recordDecision(turnId, role, decision);
        out = {
          decision: decision.allow
            ? decision
            : { ...decision, blockedAction: classification.blockedAction },
          turnId,
        };
      }
    } else if (classification.category === "side_effect") {
      if (held) {
        const effectiveRole = role || held.role || "unknown";
        const denied = ledger.admit({
          turnId,
          role: effectiveRole,
          kind: KIND.REMOTE_READ,
        });
        out = {
          decision: { ...denied, blockedAction: classification.blockedAction },
          turnId,
        };
      } else {
        // Fail closed on missing/invalid limits for writes, messages, and handoffs too.
        const check = ledger.admit({
          turnId,
          role,
          kind: KIND.LOCAL,
        });
        out = {
          decision: check.allow ? check : { ...check, blockedAction: classification.blockedAction },
          turnId,
        };
      }
    } else if (classification.category === "code_mode") {
      if (held) {
        const effectiveRole = role || held.role || "unknown";
        const denied = ledger.admit({
          turnId,
          role: effectiveRole,
          kind: KIND.REMOTE_READ,
        });
        out = {
          decision: recordDecision(turnId, effectiveRole, denied),
          turnId,
        };
      } else {
        const check = ledger.admit({
          turnId,
          role,
          kind: KIND.LOCAL,
        });
        if (check.allow && turnId) {
          const nextInvId =
            (isNonBlankString(ev.invocationId) && ev.invocationId.trim()) ||
            (isNonBlankString(ctxIn.invocationId) && ctxIn.invocationId.trim()) ||
            toolCallId ||
            undefined;
          if (nextInvId) activeInvocationByTurn.set(turnId, nextInvId);
        }
        out = { decision: check, turnId };
      }
    } else if (classification.category === "local") {
      out = {
        decision: ledger.admit({
          turnId,
          role,
          kind: KIND.LOCAL,
          pageKey: ev.pageKey !== undefined ? ev.pageKey : ctxIn.pageKey,
          discoveryKey: ev.discoveryKey !== undefined ? ev.discoveryKey : ctxIn.discoveryKey,
        }),
        turnId,
      };
    } else if (classification.category === "discovery") {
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
      if (decision.allow && turnId && toolCallId && isNonBlankString(discoveryKey)) {
        inFlightRepeatKeys.set(toolCallId, { turnId, pageKey: undefined, discoveryKey, at: now });
      }
      out = {
        decision: recordDecision(turnId, role, decision),
        turnId,
        discoveryKey: isNonBlankString(discoveryKey) ? discoveryKey : undefined,
      };
    } else {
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
      if (decision.allow && turnId && toolCallId && isNonBlankString(pageKey)) {
        inFlightRepeatKeys.set(toolCallId, { turnId, pageKey, discoveryKey: undefined, at: now });
      }
      out = {
        decision: recordDecision(turnId, role, decision),
        turnId,
        pageKey: isNonBlankString(pageKey) ? pageKey : undefined,
      };
    }

    // Refresh idle activity only on allowed non-held calls or the initial hold transition.
    // Denied calls on an already-held turn must never extend the hold TTL.
    if (meta && turnId && !wasHeld && (out.decision.allow || heldTurns.has(turnId))) {
      meta.lastActivityAt = now;
    }
    return out;
  }

  /**
   * Admit a single tool call against the turn's read budget ledger.
   * @param {any} event
   * @param {any} context
   */
  function admitToolCall(event, context) {
    return admitToolCallInternal(event, context).decision;
  }

  /**
   * Admit before sending, and only invoke remoteFn when allowed and not aborted.
   * On failure, releases only the repeat key while keeping the budget slot charged.
   * @param {any} callSpec
   * @param {any} context
   * @param {() => any} remoteFn
   */
  async function guardCall(callSpec, context, remoteFn) {
    const spec = isPlainObject(callSpec) ? callSpec : {};
    const ctx = isPlainObject(context) ? context : {};
    const signal = ctx.signal || spec.signal;
    const sessionKey = resolveSessionKey(spec, ctx);
    const turnId = resolveTurnId(spec, ctx, sessionKey);

    if ((signal && signal.aborted) || (turnId && cancelledTurns.has(turnId))) {
      throw createAbortError("turn cancelled before remote request");
    }

    const admitted = admitToolCallInternal(spec, ctx);
    const { decision } = admitted;
    if (!decision.allow) {
      return {
        ok: false,
        blocked: true,
        decision,
        blockReason: formatBlockReason(decision),
      };
    }

    try {
      const value = await remoteFn();
      return {
        ok: true,
        blocked: false,
        decision,
        value,
      };
    } catch (err) {
      if (admitted.turnId && (admitted.pageKey || admitted.discoveryKey)) {
        ledger.releaseRepeatKey(admitted.turnId, {
          pageKey: admitted.pageKey,
          discoveryKey: admitted.discoveryKey,
        });
      }
      throw err;
    }
  }

  /**
   * Run a turn with guaranteed endTurn() cleanup across success, error,
   * cancellation (AbortSignal), and retries.
   * @param {{ turnId: string, sessionKey?: string, sessionId?: string, role?: string, signal?: AbortSignal }} turnCtx
   * @param {(handle: object) => any} fn
   */
  async function runTurn(turnCtx, fn) {
    const ctx = isPlainObject(turnCtx) ? turnCtx : {};
    const turnId = isNonBlankString(ctx.turnId) ? ctx.turnId.trim() : undefined;
    if (!turnId) {
      throw new TypeError("runTurn requires a non-blank turnId");
    }
    const role = isNonBlankString(ctx.role) ? ctx.role.trim() : undefined;
    const sessionKey = isNonBlankString(ctx.sessionKey) ? ctx.sessionKey.trim() : undefined;
    const sessionId = isNonBlankString(ctx.sessionId) ? ctx.sessionId.trim() : undefined;
    const signal = ctx.signal;

    const onAbort = () => {
      cancelledTurns.add(turnId);
    };

    beginTurn({ turnId, sessionKey, sessionId, role });
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        cancelledTurns.add(turnId);
        endTurn(turnId);
        throw createAbortError("turn aborted before start");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const baseCtx = { turnId, sessionKey, sessionId, role, signal };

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
          baseCtx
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
              nestedCtx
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
              remoteFn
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
    noteMessageReceived,
    noteToolCallResult,
    releaseCallRepeatKey,
    admitToolCall,
    guardCall,
    runTurn,
    snapshot,
    isTurnHeld,
    isTurnHeldForEvent,
    endAgentRun,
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
