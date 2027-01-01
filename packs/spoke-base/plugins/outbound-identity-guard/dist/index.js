"use strict";
/**
 * outbound-identity-guard — fail-closed multi-account outbound identity
 *
 * Casey GO Option C (brightwire / Mattermost incident):
 * OpenClaw message tool falls back to channels.<ch>.defaultAccount /
 * accounts.default when agentAccountId is empty. Bound agents without an
 * explicit params.accountId can therefore post as antonio-admin / hub default.
 *
 * This plugin attaches before_tool_call and:
 *   1. Intercepts toolName "message" outbound actions (send and peers).
 *   2. Resolves agentId from hook context / sessionKey.
 *   3. Loads gateway config (openclaw.json + optional accounts.local.json5).
 *   4. Resolves the agent's bound/configured account for the target channel.
 *   5. Unbound → block (zero posts).
 *   6. Bound + missing accountId → inject bound accountId.
 *   7. accountId set but not that agent's (or disabled/missing) → block.
 *
 * Fail-closed on unexpected errors. No secrets in logs.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const LOG_PREFIX = "[outbound-identity-guard]";

/** Actions that post or mutate as a bot identity (multi-account sensitive). */
const OUTBOUND_ACTIONS = new Set([
  "send",
  "broadcast",
  "edit",
  "delete",
  "react",
  "unreact",
  "reply",
  "thread-reply",
  "thread_reply",
  "poll",
  "poll-vote",
  "pin",
  "unpin",
  "emoji",
  "presence",
  "typing",
]);

/** Read-only / non-identity actions that must not be blocked by this guard. */
const READ_ACTIONS = new Set([
  "read",
  "search",
  "list",
  "list-channels",
  "channel-list",
  "thread-list",
  "permissions",
  "status",
]);

/** @type {{
 *   enabled: boolean,
 *   channels: string[]|null,
 *   configPath: string|null,
 *   configTtlMs: number,
 *   strictAccountOwnership: boolean,
 *   allowDefaultAgentPassthrough: boolean,
 * }} */
let STATE = {
  enabled: true,
  channels: ["mattermost"],
  configPath: null,
  configTtlMs: 5000,
  strictAccountOwnership: true,
  allowDefaultAgentPassthrough: false,
};

/** @type {{ cfg: object, loadedAt: number, path: string }|null} */
let CONFIG_CACHE = null;

/**
 * The gateway's resolved runtime config (pluginApi.runtime.config.current()). Spoke gateways keep accounts, bindings
 * and agents in overlay files that /axle/base/openclaw.json pulls in with `$include`; the raw file has none of them,
 * so a file read found no binding for any agent and blocked every proactive send. Preferred over the file whenever a
 * runtime is present; configPath (tests, overrides) still forces the file.
 * @type {(() => any)|null}
 */
let RUNTIME_CONFIG = null;

/** @param {(() => any)|null} fn */
function setRuntimeConfigSource(fn) {
  RUNTIME_CONFIG = typeof fn === "function" ? fn : null;
}

// ── pure helpers (exported for unit tests) ─────────────────────────────

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeId(value) {
  if (value == null) return "";
  return String(value).trim().toLowerCase();
}

/**
 * @param {unknown} value
 * @returns {string|undefined}
 */
function normalizeOptionalId(value) {
  const n = normalizeId(value);
  return n || undefined;
}

/**
 * Parse agentId from OpenClaw session keys:
 *   agent:<agentId>:...
 *   agent:<agentId>
 * Also accepts bare agent ids.
 * @param {unknown} sessionKey
 * @returns {string|undefined}
 */
function parseAgentIdFromSessionKey(sessionKey) {
  if (sessionKey == null) return undefined;
  const raw = String(sessionKey).trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower.startsWith("agent:")) {
    const rest = lower.slice("agent:".length);
    const agentId = rest.split(":")[0];
    return agentId || undefined;
  }
  // bare id (no colons) — treat as agent id
  if (!lower.includes(":")) return lower;
  return undefined;
}

/**
 * Resolve agent id from hook event/context.
 * @param {object} event
 * @param {object} context
 * @returns {string|undefined}
 */
function resolveAgentId(event, context) {
  const ev = event && typeof event === "object" ? event : {};
  const ctx = context && typeof context === "object" ? context : {};
  const direct =
    normalizeOptionalId(ctx.agentId) ||
    normalizeOptionalId(ev.agentId) ||
    normalizeOptionalId(ctx.sessionAgentId) ||
    normalizeOptionalId(ev.sessionAgentId);
  if (direct) return direct;

  const sessionKey =
    ctx.sessionKey ||
    ctx.sessionId ||
    ev.sessionKey ||
    ev.sessionId ||
    "";
  return parseAgentIdFromSessionKey(sessionKey);
}

/**
 * @param {unknown} action
 * @returns {boolean}
 */
function isOutboundMessageAction(action) {
  const a = normalizeId(action);
  if (!a) return false;
  if (READ_ACTIONS.has(a)) return false;
  if (OUTBOUND_ACTIONS.has(a)) return true;
  // Unknown actions that look mutative: fail closed if they are not read-like.
  // Conservative: only enforce known outbound set (avoid blocking discovery).
  return false;
}

/**
 * Resolve target channel from params (default mattermost for multi-account guard).
 * @param {object} params
 * @param {string} [fallback]
 * @returns {string}
 */
function resolveTargetChannel(params, fallback) {
  const p = params && typeof params === "object" ? params : {};
  const ch =
    normalizeOptionalId(p.channel) ||
    normalizeOptionalId(p.provider) ||
    normalizeOptionalId(fallback) ||
    "mattermost";
  return ch;
}

/**
 * Default agent id from config.
 * @param {object} cfg
 * @returns {string}
 */
function resolveDefaultAgentId(cfg) {
  const list = cfg && cfg.agents && Array.isArray(cfg.agents.list) ? cfg.agents.list : [];
  for (const entry of list) {
    if (entry && entry.default === true && entry.id) return normalizeId(entry.id);
  }
  if (list.length && list[0] && list[0].id) return normalizeId(list[0].id);
  return "main";
}

/**
 * Collect account ids bound to an agent for a channel.
 * Sources (union, first-class):
 *   1. bindings[] route entries: match.channel + match.accountId → agentId
 *   2. channels.<ch>.accounts.<id> where id === agentId (common hub convention)
 *   3. channels.<ch>.accounts.<id>.agentId / boundAgentId / agents[] membership
 *
 * @param {object} cfg
 * @param {string} agentId
 * @param {string} channel
 * @returns {string[]}
 */
function resolveBoundAccountIds(cfg, agentId, channel) {
  const agent = normalizeId(agentId);
  const ch = normalizeId(channel);
  if (!agent || !ch || !cfg || typeof cfg !== "object") return [];

  /** @type {Set<string>} */
  const ids = new Set();

  const bindings = Array.isArray(cfg.bindings) ? cfg.bindings : [];
  for (const b of bindings) {
    if (!b || typeof b !== "object") continue;
    const bAgent = normalizeId(b.agentId);
    if (bAgent !== agent) continue;
    const match = b.match && typeof b.match === "object" ? b.match : {};
    const matchCh = normalizeId(match.channel || match.provider);
    if (matchCh && matchCh !== ch) continue;
    // If binding has no channel match, only accept when type is route and accountId present
    const acc = normalizeOptionalId(match.accountId || b.accountId);
    if (acc) ids.add(acc);
  }

  const channels = cfg.channels && typeof cfg.channels === "object" ? cfg.channels : {};
  const chCfg = channels[ch] || channels[channel] || null;
  const accounts =
    chCfg && chCfg.accounts && typeof chCfg.accounts === "object" ? chCfg.accounts : null;
  if (accounts) {
    // Convention: account key equals agent id
    if (Object.prototype.hasOwnProperty.call(accounts, agent)) {
      ids.add(agent);
    }
    // Also scan account values for agent binding fields
    for (const [accId, accVal] of Object.entries(accounts)) {
      const nid = normalizeId(accId);
      if (!nid) continue;
      if (!accVal || typeof accVal !== "object") continue;
      const bound =
        normalizeOptionalId(accVal.agentId) ||
        normalizeOptionalId(accVal.boundAgentId) ||
        normalizeOptionalId(accVal.ownerAgentId);
      if (bound === agent) ids.add(nid);
      if (Array.isArray(accVal.agents)) {
        for (const a of accVal.agents) {
          if (normalizeId(a) === agent) ids.add(nid);
        }
      }
      if (Array.isArray(accVal.agentIds)) {
        for (const a of accVal.agentIds) {
          if (normalizeId(a) === agent) ids.add(nid);
        }
      }
    }
  }

  // Default agent is intentionally the channel default identity (not a fallback for others).
  // Only the configured default agent may claim defaultAccount / accounts.default.
  const defaultAgentId = resolveDefaultAgentId(cfg);
  if (agent === defaultAgentId && chCfg && typeof chCfg === "object") {
    const configuredDefault =
      normalizeOptionalId(chCfg.defaultAccount) ||
      (accounts && Object.prototype.hasOwnProperty.call(accounts, "default")
        ? "default"
        : undefined);
    if (configuredDefault) {
      if (!accounts || Object.keys(accounts).some((k) => normalizeId(k) === configuredDefault)) {
        ids.add(configuredDefault);
      }
    }
  }

  return Array.from(ids);
}

/**
 * @param {object} cfg
 * @param {string} channel
 * @param {string} accountId
 * @returns {{ exists: boolean, enabled: boolean, disabled: boolean }}
 */
function inspectAccount(cfg, channel, accountId) {
  const ch = normalizeId(channel);
  const acc = normalizeId(accountId);
  const empty = { exists: false, enabled: false, disabled: true };
  if (!cfg || !ch || !acc) return empty;
  const channels = cfg.channels && typeof cfg.channels === "object" ? cfg.channels : {};
  const chCfg = channels[ch] || null;
  if (!chCfg || typeof chCfg !== "object") return empty;
  const accounts =
    chCfg.accounts && typeof chCfg.accounts === "object" ? chCfg.accounts : null;
  // OpenClaw's implicit default account: the channel's top-level botToken with no accounts.default entry (for example,
  // one installation). A binding to `default` names that account; treat it as present unless the channel is disabled.
  const hasDefaultEntry =
    !!accounts && Object.keys(accounts).some((k) => normalizeId(k) === "default");
  if (acc === "default" && !hasDefaultEntry && chCfg.botToken) {
    const enabled = chCfg.enabled !== false;
    return { exists: true, enabled, disabled: !enabled };
  }
  if (!accounts) {
    // Channel exists but no multi-account map — treat named non-default as missing
    // unless channel-level single-account (no accounts object): allow only if not multi-account.
    return empty;
  }
  if (!Object.prototype.hasOwnProperty.call(accounts, acc)) {
    // try case-sensitive original keys
    const hit = Object.keys(accounts).find((k) => normalizeId(k) === acc);
    if (!hit) return empty;
    const val = accounts[hit];
    const enabled = !(val && typeof val === "object" && val.enabled === false);
    return { exists: true, enabled, disabled: !enabled };
  }
  const val = accounts[acc];
  const enabled = !(val && typeof val === "object" && val.enabled === false);
  return { exists: true, enabled, disabled: !enabled };
}

/**
 * Whether this channel is under enforcement.
 * @param {object} cfg
 * @param {string} channel
 * @param {string[]|null} channelAllowlist
 */
function shouldEnforceChannel(cfg, channel, channelAllowlist) {
  const ch = normalizeId(channel);
  if (!ch) return false;
  if (Array.isArray(channelAllowlist) && channelAllowlist.length > 0) {
    return channelAllowlist.map(normalizeId).includes(ch);
  }
  // No allowlist: enforce when channel has an accounts map (multi-account).
  const channels = cfg && cfg.channels && typeof cfg.channels === "object" ? cfg.channels : {};
  const chCfg = channels[ch];
  return !!(chCfg && chCfg.accounts && typeof chCfg.accounts === "object");
}

/**
 * Core decision. Pure — no I/O.
 *
 * @param {{
 *   cfg: object,
 *   agentId: string|undefined,
 *   params: object,
 *   channelAllowlist?: string[]|null,
 *   strictAccountOwnership?: boolean,
 *   allowDefaultAgentPassthrough?: boolean,
 *   defaultChannel?: string,
 * }} input
 * @returns {{
 *   action: 'allow'|'block'|'rewrite',
 *   reason?: string,
 *   params?: object,
 *   boundAccountIds?: string[],
 *   agentId?: string,
 *   channel?: string,
 * }}
 */
function evaluateOutboundIdentity(input) {
  const cfg = (input && input.cfg) || {};
  const paramsIn = (input && input.params && typeof input.params === "object")
    ? input.params
    : {};
  const params = { ...paramsIn };
  const action = normalizeId(params.action);
  if (!isOutboundMessageAction(action)) {
    return { action: "allow", reason: "non-outbound action" };
  }

  const channel = resolveTargetChannel(params, input.defaultChannel || "mattermost");
  if (!shouldEnforceChannel(cfg, channel, input.channelAllowlist ?? STATE.channels)) {
    return { action: "allow", reason: "channel not enforced", channel };
  }

  let agentId = normalizeOptionalId(input.agentId);
  if (!agentId) {
    return {
      action: "block",
      reason: "no channel account for agent unknown; bind account or use sessions_send",
      channel,
    };
  }

  const bound = resolveBoundAccountIds(cfg, agentId, channel);
  const strict =
    input.strictAccountOwnership !== undefined
      ? !!input.strictAccountOwnership
      : STATE.strictAccountOwnership !== false;
  const allowDefaultPassthrough =
    input.allowDefaultAgentPassthrough !== undefined
      ? !!input.allowDefaultAgentPassthrough
      : !!STATE.allowDefaultAgentPassthrough;

  const explicit = normalizeOptionalId(params.accountId);
  const defaultAgentId = resolveDefaultAgentId(cfg);

  if (bound.length === 0) {
    // Optional passthrough for the gateway default agent only (off by default).
    if (allowDefaultPassthrough && agentId === defaultAgentId) {
      return {
        action: "allow",
        reason: "default agent passthrough (no binding)",
        agentId,
        channel,
        boundAccountIds: bound,
      };
    }
    return {
      action: "block",
      reason: `no channel account for agent ${agentId}; bind account or use sessions_send`,
      agentId,
      channel,
      boundAccountIds: bound,
    };
  }

  // Prefer binding order; first bound id is primary.
  const primary = bound[0];

  if (!explicit) {
    const insp = inspectAccount(cfg, channel, primary);
    if (!insp.exists || insp.disabled) {
      return {
        action: "block",
        reason: `no channel account for agent ${agentId}; bind account or use sessions_send`,
        agentId,
        channel,
        boundAccountIds: bound,
      };
    }
    params.accountId = primary;
    return {
      action: "rewrite",
      reason: `injected bound accountId=${primary}`,
      params,
      agentId,
      channel,
      boundAccountIds: bound,
    };
  }

  // Explicit accountId present
  if (strict && !bound.map(normalizeId).includes(explicit)) {
    return {
      action: "block",
      reason: `accountId ${explicit} is not bound to agent ${agentId}; bind account or use sessions_send`,
      agentId,
      channel,
      boundAccountIds: bound,
    };
  }

  const insp = inspectAccount(cfg, channel, explicit);
  if (!insp.exists) {
    return {
      action: "block",
      reason: `accountId ${explicit} missing for channel ${channel}; bind account or use sessions_send`,
      agentId,
      channel,
      boundAccountIds: bound,
    };
  }
  if (insp.disabled) {
    return {
      action: "block",
      reason: `accountId ${explicit} disabled for channel ${channel}; bind account or use sessions_send`,
      agentId,
      channel,
      boundAccountIds: bound,
    };
  }

  // Normalize accountId casing to canonical bound form when possible
  const canonical = bound.find((b) => normalizeId(b) === explicit) || explicit;
  if (normalizeId(params.accountId) !== normalizeId(canonical) || params.accountId !== canonical) {
    params.accountId = canonical;
    return {
      action: "rewrite",
      reason: `normalized accountId=${canonical}`,
      params,
      agentId,
      channel,
      boundAccountIds: bound,
    };
  }

  return {
    action: "allow",
    reason: "accountId ok",
    agentId,
    channel,
    boundAccountIds: bound,
  };
}

// ── config loading ─────────────────────────────────────────────────────

function defaultConfigPath() {
  return (
    process.env.OUTBOUND_IDENTITY_GUARD_CONFIG ||
    process.env.OPENCLAW_CONFIG_PATH ||
    path.join(os.homedir(), ".openclaw", "openclaw.json")
  );
}

/**
 * Minimal JSON5-ish strip for accounts.local.json5:
 * remove // line comments and trailing commas. Not a full JSON5 parser.
 * @param {string} text
 * @returns {string}
 */
function stripJson5Loose(text) {
  let s = String(text || "");
  // block comments
  s = s.replace(/\/\*[\s\S]*?\*\//g, "");
  // line comments
  s = s.replace(/(^|[^:])\/\/.*$/gm, "$1");
  // trailing commas before } or ]
  s = s.replace(/,\s*([}\]])/g, "$1");
  return s;
}

/**
 * Deep-merge source into target (objects only; arrays replaced).
 * @param {any} target
 * @param {any} source
 */
function deepMerge(target, source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return source;
  const out = target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(source)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Load openclaw.json (+ optional accounts.local.json5 beside it).
 * Never returns secrets to callers beyond raw cfg object (in-process only).
 * @param {string} [configPath]
 * @param {{ force?: boolean }} [opts]
 */
function loadGatewayConfig(configPath, opts) {
  if (!configPath && !STATE.configPath && RUNTIME_CONFIG) {
    try {
      const live = RUNTIME_CONFIG();
      if (live && typeof live === "object") return live;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} runtime config unavailable, reading the file: ${msg}`);
    }
  }
  const p = configPath || STATE.configPath || defaultConfigPath();
  const ttl = STATE.configTtlMs > 0 ? STATE.configTtlMs : 0;
  const now = Date.now();
  if (
    !opts?.force &&
    CONFIG_CACHE &&
    CONFIG_CACHE.path === p &&
    ttl > 0 &&
    now - CONFIG_CACHE.loadedAt < ttl
  ) {
    return CONFIG_CACHE.cfg;
  }

  let cfg = {};
  try {
    const raw = fs.readFileSync(p, "utf8");
    cfg = JSON.parse(raw);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.warn(`${LOG_PREFIX} failed to read config ${p}: ${msg}`);
    cfg = {};
  }

  // Optional sidecar overlays (seed/hub patterns)
  const dir = path.dirname(p);
  const sidecars = [
    path.join(dir, "accounts.local.json5"),
    path.join(dir, "accounts.local.json"),
    path.join(dir, "openclaw.accounts.json"),
  ];
  for (const side of sidecars) {
    try {
      if (!fs.existsSync(side)) continue;
      const text = fs.readFileSync(side, "utf8");
      let overlay;
      if (side.endsWith(".json5")) {
        overlay = JSON.parse(stripJson5Loose(text));
      } else {
        overlay = JSON.parse(text);
      }
      if (overlay && typeof overlay === "object") {
        // Sidecar may be full config, {channels:…}, or {accounts:…} for mattermost
        if (overlay.channels || overlay.bindings || overlay.agents) {
          cfg = deepMerge(cfg, overlay);
        } else if (overlay.accounts) {
          cfg = deepMerge(cfg, { channels: { mattermost: { accounts: overlay.accounts } } });
        } else {
          cfg = deepMerge(cfg, { channels: { mattermost: { accounts: overlay } } });
        }
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} sidecar merge skipped ${path.basename(side)}: ${msg}`);
    }
  }

  CONFIG_CACHE = { cfg, loadedAt: now, path: p };
  return cfg;
}

function clearConfigCache() {
  CONFIG_CACHE = null;
}

// ── hook ───────────────────────────────────────────────────────────────

/**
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
 * @returns {(event: any, context: any) => any}
 */
function createBeforeToolCallHandler(deps) {
  const loadCfg = (deps && deps.loadGatewayConfig) || loadGatewayConfig;
  const evaluate = (deps && deps.evaluateOutboundIdentity) || evaluateOutboundIdentity;

  return function beforeToolCallHandler(event, context) {
    try {
      if (!STATE.enabled) return undefined;

      const ev = event && typeof event === "object" ? event : {};
      const toolName = normalizeId(ev.toolName || ev.name || ev.tool);
      if (toolName !== "message") return undefined;

      const params = ev.params && typeof ev.params === "object" ? ev.params : {};
      const agentId = resolveAgentId(ev, context);
      const cfg = loadCfg();

      const result = evaluate({
        cfg,
        agentId,
        params,
        channelAllowlist: STATE.channels,
        strictAccountOwnership: STATE.strictAccountOwnership,
        allowDefaultAgentPassthrough: STATE.allowDefaultAgentPassthrough,
      });

      if (result.action === "block") {
        const reason = truncateStr(
          result.reason ||
            `no channel account for agent ${agentId || "unknown"}; bind account or use sessions_send`,
          300
        );
        console.warn(
          `${LOG_PREFIX} BLOCK agent=${agentId || "?"} channel=${result.channel || "?"} reason=${reason}`
        );
        return { block: true, blockReason: reason };
      }

      if (result.action === "rewrite" && result.params && typeof result.params === "object") {
        console.log(
          `${LOG_PREFIX} REWRITE agent=${agentId || "?"} accountId=${result.params.accountId || "?"} channel=${result.channel || "?"}`
        );
        return { params: result.params };
      }

      return undefined;
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.warn(`${LOG_PREFIX} before_tool_call error (fail-closed): ${msg}`);
      return {
        block: true,
        blockReason:
          "outbound-identity-guard error (fail-closed); bind account or use sessions_send",
      };
    }
  };
}

function normalizeChannels(raw) {
  if (raw == null) return ["mattermost"];
  if (!Array.isArray(raw)) return ["mattermost"];
  const out = raw.map((c) => String(c).trim().toLowerCase()).filter(Boolean);
  return out.length ? out : ["mattermost"];
}

function applyPluginConfig(cfg) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  STATE = {
    enabled: !(c.enabled === false || c.enabled === "false" || c.enabled === 0),
    channels: normalizeChannels(c.channels),
    configPath: c.configPath ? String(c.configPath) : null,
    configTtlMs:
      typeof c.configTtlMs === "number" && c.configTtlMs >= 0 ? c.configTtlMs : 5000,
    strictAccountOwnership: c.strictAccountOwnership !== false,
    allowDefaultAgentPassthrough: c.allowDefaultAgentPassthrough === true,
  };
  clearConfigCache();
}

function getStatus() {
  return {
    enabled: STATE.enabled,
    channels: STATE.channels,
    configPath: STATE.configPath || defaultConfigPath(),
    configTtlMs: STATE.configTtlMs,
    strictAccountOwnership: STATE.strictAccountOwnership,
    allowDefaultAgentPassthrough: STATE.allowDefaultAgentPassthrough,
    outboundActions: Array.from(OUTBOUND_ACTIONS).sort(),
  };
}

/**
 * OpenClaw plugin entry.
 * @param {any} pluginApi
 */
function register(pluginApi) {
  applyPluginConfig((pluginApi && pluginApi.pluginConfig) || {});
  const runtimeConfig = pluginApi && pluginApi.runtime && pluginApi.runtime.config;
  if (runtimeConfig && typeof runtimeConfig.current === "function") {
    setRuntimeConfigSource(() => runtimeConfig.current());
  } else if (pluginApi && pluginApi.config && typeof pluginApi.config === "object") {
    setRuntimeConfigSource(() => pluginApi.config);
  }
  console.log(
    `${LOG_PREFIX} enabled=${STATE.enabled} channels=${(STATE.channels || []).join(",")} strict=${STATE.strictAccountOwnership} config=${RUNTIME_CONFIG ? "runtime" : "file"}`
  );

  try {
    if (pluginApi && pluginApi.runtime && typeof pluginApi.runtime === "object") {
      pluginApi.runtime.outboundIdentityGuard = {
        getStatus,
        evaluateOutboundIdentity,
        resolveBoundAccountIds,
        resolveAgentId,
        loadGatewayConfig,
        clearConfigCache,
      };
    }
  } catch (_) {
    /* non-fatal */
  }

  try {
    if (pluginApi && typeof pluginApi.on === "function") {
      pluginApi.on("before_tool_call", createBeforeToolCallHandler(), {
        priority: 85,
      });
      console.log(`${LOG_PREFIX} before_tool_call hook attached (priority 85)`);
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
module.exports.evaluateOutboundIdentity = evaluateOutboundIdentity;
module.exports.resolveBoundAccountIds = resolveBoundAccountIds;
module.exports.resolveAgentId = resolveAgentId;
module.exports.parseAgentIdFromSessionKey = parseAgentIdFromSessionKey;
module.exports.isOutboundMessageAction = isOutboundMessageAction;
module.exports.resolveTargetChannel = resolveTargetChannel;
module.exports.inspectAccount = inspectAccount;
module.exports.shouldEnforceChannel = shouldEnforceChannel;
module.exports.loadGatewayConfig = loadGatewayConfig;
module.exports.setRuntimeConfigSource = setRuntimeConfigSource;
module.exports.clearConfigCache = clearConfigCache;
module.exports.createBeforeToolCallHandler = createBeforeToolCallHandler;
module.exports.getStatus = getStatus;
module.exports.applyPluginConfig = applyPluginConfig;
module.exports.OUTBOUND_ACTIONS = OUTBOUND_ACTIONS;
module.exports._getState = () => STATE;
module.exports._setStateForTests = (s) => {
  applyPluginConfig(s || {});
};
