// Directive handlers. Each returns the result object recorded in the audit
// stream; set result.__status to 'rejected' for directives the sidecar
// understands but will not perform.

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { postBlockerStatus } from './blockerstatus.js';
import { createChatTurn } from './chatturn.js';
import { gatewayPerTurnToolAllowlistCapability } from './gateway.js';
import { diffHashes, hashLayers } from './hash.js';
import { createHubAgentPost } from './hubagentpost.js';
import { clearHubAgentStamp, validHubAgentStamp, writeHubAgentStamp } from './hubagentstamp.js';
import { createHubNotice } from './hubnotice.js';
import { readIdleView } from './idle.js';
import { parseJson5 } from './json5.js';
import { log } from './log.js';
import { guardOptIn, MODEL_TIER_IDS } from './model-tiers.js';
import { observeOpenclawVersion } from './openclaw-version.js';
import { applyOverlayPatch, OverlayPolicyError, rollbackOverlay } from './overlay.js';
import { reconcileSpecialists } from './specialists.js';
import { createVerifyTurn, toolCallFromEvent } from './verifyturn.js';
import { probeWebScrape } from './web-smoke.js';

// run-turn session override (tickets plan TK02): agent:<persona>:<segment>[:<segment>...], the same
// shape the Control API validates (services/control-api/src/directives.js SESSION_KEY_RE).
const SESSION_KEY_RE = /^agent:([a-z0-9][a-z0-9-]{0,40})(?::[A-Za-z0-9._@+-]{1,120}){1,8}$/;

// Hub-started conversation turns (run-turn rule CONVERSATION, and chat-turn) run with the persona's
// pack tool allowlist, not the Control API's RUN_TURN_DEFAULTS list. The smallest read of the
// persona pack policy is the live overlay agents.local.json5: compose-config refreshes each pack
// seat's tools from the pack at every boot (pack.refreshPersonaPolicy, gateway templates GT04) and
// the gateway enforces that same file, so there is no second policy store. The spoke policy scopes
// what a hub turn may name: tools.deny, destructive tools (the same DESTRUCTIVE_TOOL_RE the Control
// API applies, services/control-api/src/directives.js) and the peer-send and subagent-spawn tools
// (gateway tools.agentToAgent, subagents) stay denied. Nothing is widened past the pack.
const DESTRUCTIVE_TOOL_RE = /delete|destroy|archive_board|purge/i;
const PEER_TOOL_RE = /^sessions_(send|spawn)$/;
// F2. The child turn's tool list omits runner dispatch. Same three names as
// services/control-api/src/child-scope.js RUNNER_DISPATCH_TOOLS.
const RUNNER_DISPATCH_TOOLS = Object.freeze([
  'POST /api/runners',
  'POST /api/tenants/:slug/runners',
  'runners_create',
]);

function isRunnerDispatchTool(name) {
  const s = String(name || '');
  if (!s) return false;
  if (s === 'runners_create' || s === 'POST /api/runners') return true;
  if (/^POST \/api\/tenants\/[^/]+\/runners$/.test(s)) return true;
  return s.includes('runners_create');
}

/** Pack allow list with runner dispatch removed. The three routes are never on it. */
export function omitRunnerDispatch(tools) {
  const list = Array.isArray(tools) ? tools : [];
  return list.filter((t) => typeof t === 'string' && t && !isRunnerDispatchTool(t));
}
// The Control API's rule value for a hub-started conversation turn (directives.js
// CONVERSATION_RUN_TURN_RULE); mirrored here like SESSION_KEY_RE above.
const HUB_CONVERSATION_RULE = 'CONVERSATION';
// Scoped GitHub App spoke event wake (directives.js GITHUB_EVENT_RUN_TURN_RULE +
// GITHUB_EVENT_READ_ONLY_TOOLS, #2580). Never widened to pack tools; strictly read-only.
const GITHUB_EVENT_RULE = 'GITHUB_EVENT';
const GITHUB_EVENT_READ_ONLY_TOOLS = new Set([
  'github__github_status',
  'github__github_list_repos',
  'github__github_get_tree',
  'github__github_get_file',
  'github__github_search_code',
  'github__github_list_issues',
  'github__github_get_issue',
  'github__github_list_comments',
  'github__github_get_comment',
  'github__github_list_pulls',
  'github__github_get_pull',
  'github__github_get_pull_diff',
  'github__github_issue_status',
  'planka_get_card',
  'planka_list_cards',
  'planka_list_comments',
  'planka_search_cards',
]);
const RUN_TURN_MESSAGE_MAX = 8000;

function toolMatchesPrefix(tool, prefix) {
  if (!prefix) return false;
  if (
    tool.startsWith(`${prefix}__`) ||
    tool.startsWith(`${prefix}_`) ||
    tool.startsWith(`${prefix}/`)
  ) {
    return true;
  }
  return prefix.startsWith('planka-') && tool.startsWith('planka_');
}

function globMatches(pattern, value) {
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (vi < value.length) {
    if (pi < pattern.length && pattern[pi] === value[vi]) {
      pi++;
      vi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi++;
      matchIdx = vi;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      vi = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++;
  return pi === pattern.length;
}

function toolDeniedByPack(tool, denyEntries) {
  const target = typeof tool === 'string' ? tool.trim().toLowerCase() : '';
  if (!target || !Array.isArray(denyEntries) || !denyEntries.length) return false;
  for (const entry of denyEntries) {
    if (typeof entry !== 'string') continue;
    const raw = entry.trim().toLowerCase();
    if (!raw) continue;
    if (raw === '*' || raw === target) return true;
    // Pinned OpenClaw 2026.10.35 treats a `bundle-mcp` deny as deny-all for MCP
    // tools: expandPluginGroups maps plugin id `bundle-mcp` onto every tool with
    // that pluginId, and createMcpServerToolDenyMatcher excludes every MCP
    // server when the denylist contains `bundle-mcp`. MCP tool names are
    // `<server>__<tool>` (buildSafeToolName).
    if (raw === 'bundle-mcp' && (target === 'bundle-mcp' || target.includes('__'))) return true;
    if (raw.startsWith('group:')) {
      const group = raw.slice('group:'.length);
      if (
        group === '*' ||
        group === 'all' ||
        group === 'mcp' ||
        group === 'plugins' ||
        toolMatchesPrefix(target, group)
      ) {
        return true;
      }
    } else if (raw.endsWith('/*')) {
      if (toolMatchesPrefix(target, raw.slice(0, -2))) return true;
    } else if (raw.includes('*')) {
      if (globMatches(raw, target)) return true;
    }
  }
  return false;
}

function toolAllowedByPack(tool, packTools) {
  for (const raw of packTools) {
    if (raw === tool) return true;
    if (raw.endsWith('/*')) {
      if (toolMatchesPrefix(tool, raw.slice(0, -2))) return true;
    } else if (raw.endsWith('*') && raw.length > 1) {
      if (tool.startsWith(raw.slice(0, -1))) return true;
    }
  }
  return false;
}
// Outbound chat delivery on TICKET_RESOLVED requires an explicit chat channel and destination
// on a non-internal session (mirrors services/control-api/src/blocker.js blockerDeliveryAuthorized).
const BLOCKER_DELIVERY_CHANNELS = new Set(['mattermost', 'teams']);
const BLOCKER_NO_DELIVERY_CHANNELS = new Set(['', 'none', 'cron', 'webchat', 'email']);
const BLOCKER_INTERNAL_SESSION_KINDS = new Set([
  'subagent',
  'cron',
  'card',
  'support',
  'conversation',
  'heartbeat',
]);

function sessionKeyKind(sessionKey) {
  if (typeof sessionKey !== 'string') return '';
  const parts = sessionKey.trim().toLowerCase().split(':');
  return parts[0] === 'agent' && parts.length >= 3 ? parts[2] : '';
}

function blockerDeliveryRouteState(status, sessionKey) {
  if (!status || typeof status !== 'object') return { authorized: false, reason: 'unaddressed' };
  const channel = typeof status.channel === 'string' ? status.channel.trim().toLowerCase() : '';
  if (BLOCKER_NO_DELIVERY_CHANNELS.has(channel)) return { authorized: false, reason: 'no-channel' };
  if (!BLOCKER_DELIVERY_CHANNELS.has(channel)) return { authorized: false, reason: 'unaddressed' };
  const threadId = typeof status.threadId === 'string' ? status.threadId.trim() : '';
  const conversationId =
    typeof status.conversationId === 'string' ? status.conversationId.trim() : '';
  if (!threadId && !conversationId) return { authorized: false, reason: 'unaddressed' };
  const kind = sessionKeyKind(sessionKey);
  if (!kind || BLOCKER_INTERNAL_SESSION_KINDS.has(kind))
    return { authorized: false, reason: 'unaddressed' };
  if (channel === 'mattermost' && (kind === 'msteams' || kind === 'teams'))
    return { authorized: false, reason: 'unaddressed' };
  if (channel === 'teams' && kind === 'mattermost')
    return { authorized: false, reason: 'unaddressed' };
  return { authorized: true, reason: null };
}
// A tool-only conversation turn used to relay reply: null (2026-10-24, directive d97d5c7a).
// The line is appended to the prompt. The fallback is what gets relayed when the model still ends on tools.
const CONVERSATION_REPLY_LINE =
  'End with a plain-text reply to the person who asked. That text is what gets relayed. A tool call is not a reply. If you filed a card or handed work on, name the card id and what you asked for.';
const CONVERSATION_EMPTY_REPLY =
  'This turn finished without a text reply. A tool call is not relayed; say what you did in the next message.';

async function readPersonaPackEntryTools(overlayDir, agent) {
  if (!overlayDir || typeof agent !== 'string' || !agent) return null;
  let text;
  try {
    text = await fs.readFile(join(overlayDir, 'agents.local.json5'), 'utf8');
  } catch {
    return null;
  }
  let entry = null;
  try {
    const doc = parseJson5(text);
    const entries =
      doc && typeof doc === 'object' && doc.entries && typeof doc.entries === 'object'
        ? doc.entries
        : {};
    entry = entries[agent] && typeof entries[agent] === 'object' ? entries[agent] : null;
  } catch {
    return null;
  }
  return (
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    entry && entry.tools && typeof entry.tools === 'object' && !Array.isArray(entry.tools)
      ? entry.tools
      : null
  );
}

async function readPersonaPackToolPolicy(overlayDir, agent) {
  const tools = await readPersonaPackEntryTools(overlayDir, agent);
  if (
    !tools ||
    !Array.isArray(tools.allow) ||
    !tools.allow.some((t) => typeof t === 'string' && t)
  ) {
    return null;
  }
  // A present tools.deny must be an array of strings. A string, a non-array, or
  // an array with a non-string entry is malformed: GITHUB_EVENT fails closed
  // instead of treating the deny list as empty.
  let deny = [];
  let malformedDeny = false;
  if (Object.hasOwn(tools, 'deny')) {
    if (!Array.isArray(tools.deny) || tools.deny.some((t) => typeof t !== 'string')) {
      malformedDeny = true;
    } else {
      deny = [...new Set(tools.deny)];
    }
  }
  const allow = [
    ...new Set(
      tools.allow.filter(
        (t) => typeof t === 'string' && t && !DESTRUCTIVE_TOOL_RE.test(t) && !PEER_TOOL_RE.test(t),
      ),
    ),
  ];
  return { allow, deny, malformedDeny };
}

/**
 * The persona's pack tool allowlist as scoped on this spoke: entries.<agent>.tools.allow minus
 * tools.deny, minus destructive and peer/delegation tools, sorted. Null when the persona has no
 * pack tool policy on this spoke (no overlay file, no entry, or no tools.allow): the caller then
 * keeps its own bound instead of inventing one.
 */
export async function personaPackTools(overlayDir, agent) {
  const tools = await readPersonaPackEntryTools(overlayDir, agent);
  if (!tools || !Array.isArray(tools.allow) || !tools.allow.length) return null;
  const deny = new Set(
    (Array.isArray(tools.deny) ? tools.deny : []).filter((t) => typeof t === 'string'),
  );
  const allow = [...new Set(tools.allow.filter((t) => typeof t === 'string' && t && !deny.has(t)))];
  return allow.filter((t) => !DESTRUCTIVE_TOOL_RE.test(t) && !PEER_TOOL_RE.test(t)).sort();
}

function aggregateToolCalls(list) {
  const byName = new Map();
  for (const call of list) {
    if (!call?.name) continue;
    const row = byName.get(call.name) || { name: call.name, phases: [] };
    if (call.phase && !row.phases.includes(call.phase)) row.phases.push(call.phase);
    if (call.reply && !row.reply) row.reply = call.reply;
    if (call.ok === false) row.ok = false;
    else if (call.ok === true && row.ok !== false) row.ok = true;
    byName.set(call.name, row);
  }
  return [...byName.values()].slice(0, 40);
}

async function treeSize(root) {
  let bytes = 0;
  let files = 0;
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) {
        try {
          bytes += (await fs.stat(p)).size;
          files++;
        } catch {
          /* raced */
        }
      }
    }
  }
  await walk(root);
  return { bytes, files };
}

export function createHandlers({
  config,
  gateway,
  kube,
  state,
  backup,
  controlApi = null,
  mcpJwt = null,
  fetchImpl = fetch,
  sleep,
  now,
  controlProxy = null,
  idleSampler = null,
}) {
  const cfg = config;
  // chat-turn (plan HA01, chatturn.js): a visible turn on the spoke Mattermost as the Hub Agent bot.
  const chatTurn = createChatTurn({
    hubAgent: cfg.hubAgent || {},
    fetchImpl,
    controlApi,
    log,
    ...(sleep ? { sleep } : {}),
    ...(now ? { now } : {}),
  });
  // hub-notice (plan HA08, hubnotice.js): one plain-text note as the spoke's own bot via the gateway send RPC.
  const hubNotice = createHubNotice({ gateway, state });
  // hub-agent-post (HA10 phase 2): an Axle channel announcement on a Mattermost spoke, posted as the Hub Agent bot.
  const hubAgentPost = createHubAgentPost({ hubAgent: cfg.hubAgent || {}, fetchImpl, state });

  async function tenantMeta() {
    try {
      return JSON.parse(await fs.readFile(cfg.tenantMetaPath, 'utf8'));
    } catch {
      return {};
    }
  }

  async function baseConfig() {
    try {
      return JSON.parse(await fs.readFile(join(cfg.layers.base, 'openclaw.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  function observeRuntime(health = null) {
    return observeOpenclawVersion({
      gateway,
      health,
      versionFile: cfg.gatewayVersionFile || '',
      chartVersion: cfg.chartOpenclawVersion ?? cfg.openclawVersion ?? '',
      supportedRange: cfg.supportedOpenclawRange,
    });
  }

  async function diagnostic(d) {
    const health = await gateway.health();
    const runtime = await observeRuntime(health);
    const { hashes, files } = await hashLayers(cfg.layers);
    const trees = {};
    for (const t of ['overlay', 'workspace', 'memory', 'sessions', 'tenant-skills']) {
      trees[t] = await treeSize(join(cfg.stateDir, t));
    }
    const out = {
      pod: cfg.pod.name,
      gateway: {
        health: health.health,
        live: health.live.status,
        ready: health.ready.status,
        pid: await gateway.findPid(),
      },
      packVersion: cfg.packVersion,
      // Backward-compatible primary field reports the observed gateway runtime version (or
      // "unknown"), never silently substituting the chart AppVersion declaration.
      openclawVersion: runtime.observedVersion,
      observedOpenclawVersion: runtime.observedVersion,
      chartOpenclawVersion: runtime.chartVersion || '',
      openclawVersionSource: runtime.source,
      openclawRuntime: runtime,
      layers: {
        hashes,
        files,
        baselineMismatch: diffHashes(state.baselineHashes, hashes),
        expectedMismatch: diffHashes(state.expectedHashes, hashes),
      },
      surface:
        typeof gateway.surface === 'function'
          ? await gateway.surface().catch((err) => ({
              agents: [],
              plugins: [],
              channels: [],
              cron: [],
              error: err.message,
            }))
          : { agents: [], plugins: [], channels: [], cron: [], error: 'surface unavailable' },
      state: trees,
      backup: backup?.status || null,
      paused: state.paused,
      restartMode: cfg.restart.mode,
      mcpJwt: mcpJwt?.status || null,
    };
    if (Array.isArray(d?.params?.checks) && d.params.checks.includes('web-scrape')) {
      out.webScrape = await probeWebScrape({ controlProxy, slug: cfg.slug });
      out.checksOk = out.webScrape.ok === true;
      out.failedChecks = out.webScrape.ok === true ? [] : ['web-scrape'];
    }
    return out;
  }

  async function restart(d) {
    if (state.paused) return { __status: 'rejected', error: 'tenant is paused; resume first' };
    // Idle gate deadline: directive params.idleWaitSeconds (0..3600) else the chart default.
    const requested = Number(d.params?.idleWaitSeconds);
    const idleWaitSeconds = Number.isFinite(requested)
      ? Math.min(Math.max(requested, 0), 3600)
      : cfg.restart.idleWaitSeconds;
    const gate = await gateway.waitForIdle({ idleWaitSeconds });
    if (!gate.idle && d.params?.requireIdle === true) {
      return {
        __status: 'rejected',
        error: `gateway not idle after ${idleWaitSeconds}s and params.requireIdle is set`,
        idleGate: gate,
      };
    }
    if (cfg.restart.mode === 'pod-delete') {
      if (!cfg.pod.name) throw new Error('POD_NAME unknown; cannot delete own pod');
      await kube.deletePod(cfg.pod.name, cfg.restart.gracePeriodSeconds);
      return {
        mechanism: 'pod-delete',
        pod: cfg.pod.name,
        gracePeriodSeconds: cfg.restart.gracePeriodSeconds,
        idleGate: gate,
      };
    }
    const pid = await gateway.findPid();
    if (!pid)
      throw new Error(
        'gateway process not visible (shareProcessNamespace required for restart.mode=signal)',
      );
    const before = await gateway.health();
    await gateway.signalRestart(pid, 'SIGUSR1');
    const after = await gateway.waitHealthy({
      timeoutSeconds: Math.min(cfg.restart.gracePeriodSeconds, 300),
    });
    state.lastRestart = {
      at: new Date().toISOString(),
      reason: d.reason,
      ticket: d.ticket,
      requester: d.requester,
      mechanism: 'SIGUSR1',
      pid,
    };
    return {
      mechanism: 'SIGUSR1',
      pid,
      idleGate: gate,
      healthBefore: before.health,
      healthyAfter: after.healthy,
      observedDown: after.sawDown,
    };
  }

  async function reloadConfig(d) {
    // OpenClaw watches its config path (gateway.reload.mode=hybrid) and applies
    // ConfigMap re-projections itself; there is no reload signal on the HTTP
    // surface. The sidecar validates the mounted base and re-hashes the layers
    // so the audit record states what the gateway is now running from.
    // params.force=true escalates to a SIGUSR1 restart.
    const basePath = join(cfg.layers.base, 'openclaw.json');
    let baseValid = false;
    let baseError = null;
    try {
      JSON.parse(await fs.readFile(basePath, 'utf8'));
      baseValid = true;
    } catch (err) {
      baseError = err.message;
    }
    const { hashes } = await hashLayers(cfg.layers);
    if (d.params?.force === true) {
      const r = await restart(d);
      return { mechanism: 'restart', baseValid, baseError, hashes, restart: r };
    }
    return {
      mechanism: 'openclaw-file-watch',
      baseValid,
      baseError,
      hashes,
      note: 'gateway.reload.mode=hybrid applies base changes on its own; use params.force=true to restart',
    };
  }

  async function rotateTokens() {
    // TODO(rotate-tokens): needs Control API endpoints that mint new LiteLLM /
    // MCP tokens into Secret Manager and an ESO refresh; not in v1.
    return { __status: 'rejected', error: 'rotate-tokens is not implemented in sidecar v1' };
  }

  async function pause(d) {
    state.paused = true;
    state.pausedBy = {
      at: new Date().toISOString(),
      reason: d.reason,
      ticket: d.ticket,
      requester: d.requester,
    };
    // TODO(pause): gateway-level cooperative suspend (openclaw gateway suspend)
    // over the gateway RPC; v1 pauses the sidecar's restart directives and
    // flags the tenant paused in telemetry.
    return { scope: 'sidecar', paused: true };
  }

  async function resume() {
    state.paused = false;
    state.pausedBy = null;
    return { scope: 'sidecar', paused: false };
  }

  /**
   * apply-overlay-patch (PRD 12.3 tenant-side application): merge params.patch
   * into one overlay file within the contract and the persona limit, then wait
   * for OpenClaw's hybrid reload to pick it up (health.agents lists the new id).
   */
  async function applyOverlayPatchHandler(d) {
    const p = d.params || {};
    const file = String(p.file || 'agents.local.json5');
    let written;
    try {
      written = await applyOverlayPatch({
        overlayDir: cfg.overlayDir,
        file,
        patch: p.patch,
        op: p.op || 'merge',
        limits: p.limits || {},
        tenantMeta: await tenantMeta(),
        baseConfig: await baseConfig(),
      });
    } catch (err) {
      if (err instanceof OverlayPolicyError) {
        if (controlApi?.enabled) {
          await controlApi
            .postAudit(
              'sidecar.policy.overlay-refused',
              {
                file,
                reason: err.message,
                detail: err.detail,
                directive: d.id,
                requester: d.requester,
              },
              d.id,
            )
            .catch(() => {});
        }
        return { __status: 'failed', error: err.message, policyEvent: true, detail: err.detail };
      }
      throw err;
    }
    // Reload check: OpenClaw (gateway.reload.mode=hybrid) watches the include
    // files and applies a valid change to the running roster. The apply is
    // transactional: if the running gateway does not show the change within
    // the window, the previous file is restored and the directive fails (the
    // request goes needs-human) rather than leaving a file the next restart
    // could refuse. Without the RPC the write stands and `reloaded` is null.
    let reloaded = null;
    let agents = null;
    const windowMs = Math.min(Math.max(Number(p.reloadWaitSeconds) || 60, 5), 180) * 1000;
    if (file === 'agents.local.json5' && gateway.rpc?.enabled) {
      const wanted = Object.keys(p.patch?.entries || {});
      const deadline = Date.now() + windowMs;
      while (Date.now() < deadline) {
        try {
          agents = await gateway.rpc.agents();
          const ids = new Set(agents.map((a) => a.id));
          reloaded =
            (p.op || 'merge') === 'remove'
              ? wanted.every((id) => !ids.has(id))
              : wanted.every((id) => ids.has(id));
          if (reloaded) break;
        } catch {
          reloaded = null;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (reloaded === false) {
        const rb = await rollbackOverlay({ overlayDir: cfg.overlayDir, file });
        if (controlApi?.enabled) {
          await controlApi
            .postAudit(
              'sidecar.policy.overlay-not-reloaded',
              {
                file,
                entries: wanted,
                windowMs,
                rollback: rb,
                directive: d.id,
                requester: d.requester,
              },
              d.id,
            )
            .catch(() => {});
        }
        return {
          __status: 'failed',
          error: `gateway did not reload ${file} within ${windowMs / 1000}s; previous overlay restored`,
          ...written,
          reloaded,
          agents: agents?.map((a) => ({ id: a.id, name: a.name })),
          rollback: rb,
        };
      }
    }
    return { ...written, requestId: p.requestId || null, reloaded, agents };
  }

  // ---- run-turn: one bounded agent turn (plan C21, PRD 5.6 (2)) -------------------------------
  // The gateway's own `agent` RPC on loopback (the method `openclaw agent` calls), over the
  // authenticated WebSocket the idle gate already uses: agentId, session key per card
  // (agent:<id>:card:<cardId>), `timeout` (the gateway aborts the run on expiry), the budget model
  // lane as the run's model override, `deliver: false` and the message tool disabled so the turn
  // cannot post to a chat channel. The one exception is an opt-in RESULT turn (ADR-019): the
  // Control API sets params.resultDelivery only when the deployment opted in, the directive names
  // the recorded requester session, and that session still exists. The message tool stays off.
  // The directive id is the idempotency key (result-<runId> for RESULT) so a re-dispatch after a
  // sidecar restart re-attaches to the same run instead of starting a second one. The sidecar's
  // own deadline is
  // timeout + grace; past it the run is aborted (`chat.abort`) and the directive fails. The
  // gateway has no USD cap per run; spend is read back by the correlation id stamped in the
  // message. The tool allowlist travels in the message (the pack policy is the hard tool bound).
  // Nothing of the message comes back in the result; the reply is truncated.
  const runTurnCfg = {
    maxTimeoutSeconds:
      Number(cfg.runTurn?.maxTimeoutSeconds) ||
      Number(process.env.AXLE_RUN_TURN_MAX_TIMEOUT_SECONDS) ||
      900,
    graceSeconds:
      cfg.runTurn?.graceSeconds ?? (Number(process.env.AXLE_RUN_TURN_GRACE_SECONDS) || 30),
    thinking: cfg.runTurn?.thinking || process.env.AXLE_RUN_TURN_THINKING || '',
    maxReplyChars: 4000,
    githubEventAllowPackPolicyEnforcement: () =>
      cfg.runTurn?.githubEventAllowPackPolicyEnforcement !== undefined
        ? cfg.runTurn.githubEventAllowPackPolicyEnforcement === true
        : process.env.AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT === 'true',
  };
  const rejected = (error, extra = {}) => ({ __status: 'rejected', error, ...extra });

  function replyOf(result) {
    const payloads = Array.isArray(result?.payloads) ? result.payloads : [];
    const chunks = [];
    for (const item of payloads) {
      if (typeof item?.text === 'string' && item.text.trim()) chunks.push(item.text.trim());
      else if (typeof item === 'string' && item.trim()) chunks.push(item.trim());
    }
    const text = chunks.join('\n\n');
    if (text) return text.slice(0, runTurnCfg.maxReplyChars);
    const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
    const agent = meta.agentMeta && typeof meta.agentMeta === 'object' ? meta.agentMeta : {};
    for (const value of [
      result?.reply,
      result?.text,
      meta.finalText,
      meta.reply,
      agent.finalText,
      agent.lastAssistantText,
    ]) {
      if (typeof value === 'string' && value.trim())
        return value.trim().slice(0, runTurnCfg.maxReplyChars);
    }
    return null;
  }

  function usageOf(result) {
    const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
    const usage = meta.agentMeta?.usage ?? meta.usage ?? null;
    return {
      usage:
        usage && typeof usage === 'object' && JSON.stringify(usage).length < 4096 ? usage : null,
      gatewayDurationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
    };
  }

  async function runTurn(d) {
    if (state.paused) return rejected('tenant is paused; resume first');
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    const agent = typeof p.agent === 'string' ? p.agent.trim() : '';
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(agent))
      return rejected('params.agent must be a persona id (lowercase letters, digits, dashes)');
    const cardId = typeof p.cardId === 'string' ? p.cardId.trim() : '';
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(cardId)) return rejected('params.cardId is required');
    const timeoutSeconds = Number(p.timeoutSeconds);
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > runTurnCfg.maxTimeoutSeconds
    ) {
      return rejected(
        `params.timeoutSeconds must be an integer between 1 and ${runTurnCfg.maxTimeoutSeconds} (AXLE_RUN_TURN_MAX_TIMEOUT_SECONDS)`,
      );
    }
    const model = typeof p.model === 'string' ? p.model.trim() : '';
    if (!/^[A-Za-z0-9._/:-]{1,80}$/.test(model))
      return rejected('params.model must be a model id (provider/model)');
    let message = typeof p.message === 'string' ? p.message : '';
    if (!message.trim()) return rejected('params.message is required');
    let tools = Array.isArray(p.tools) ? p.tools.filter((t) => typeof t === 'string') : [];
    let toolsFromPack = false;
    let enforcement = null;
    // A hub-started conversation turn uses the persona's pack tool allowlist as scoped on this
    // spoke (personaPackTools); the directive's tools list (the Control API sends its run-turn
    // defaults) is not that turn's ceiling. The list the turn had travels in the message, the
    // same convention as a sweep turn, so the persona knows what it may call. Board turns keep
    // the directive list: the sweep and the fast path name their own tools.
    if (p.rule === HUB_CONVERSATION_RULE) {
      const lines = [CONVERSATION_REPLY_LINE];
      const packTools = await personaPackTools(cfg.overlayDir, agent);
      if (packTools) {
        tools = packTools;
        toolsFromPack = true;
        lines.unshift(
          packTools.length
            ? `Tools you may use: ${packTools.join(', ')}. Do not call anything else.`
            : 'Do not call any tools.',
        );
      }
      const extra = lines.join('\n\n');
      if (message.length + extra.length + 2 <= RUN_TURN_MESSAGE_MAX)
        message = `${message}\n\n${extra}`;
    } else if (p.rule === GITHUB_EVENT_RULE) {
      if (!tools.length) {
        return rejected('GITHUB_EVENT run-turn requires an explicit read-only tools allowlist', {
          tools,
          toolsFromPack: false,
          enforcement: 'rejected',
        });
      }
      const disallowed = tools.filter(
        (t) =>
          !GITHUB_EVENT_READ_ONLY_TOOLS.has(t) ||
          DESTRUCTIVE_TOOL_RE.test(t) ||
          PEER_TOOL_RE.test(t) ||
          isRunnerDispatchTool(t),
      );
      if (disallowed.length) {
        return rejected(
          `GITHUB_EVENT run-turn rejected non-read-only tools: ${disallowed.join(', ')}`,
          { toolsFromPack: false, enforcement: 'rejected' },
        );
      }
      const packPolicy = await readPersonaPackToolPolicy(cfg.overlayDir, agent);
      if (!packPolicy) {
        return rejected('GITHUB_EVENT run-turn requires a persona pack tool policy on this spoke', {
          toolsFromPack: false,
          enforcement: 'rejected',
        });
      }
      if (packPolicy.malformedDeny) {
        return rejected('GITHUB_EVENT run-turn persona pack tools.deny is malformed', {
          toolsFromPack: false,
          enforcement: 'rejected',
        });
      }
      tools = tools.filter(
        (t) => toolAllowedByPack(t, packPolicy.allow) && !toolDeniedByPack(t, packPolicy.deny),
      );
      toolsFromPack = true;
      if (!tools.length) {
        return rejected(
          `GITHUB_EVENT run-turn has no read-only tools permitted by persona ${agent} pack policy`,
          { toolsFromPack: true, enforcement: 'rejected' },
        );
      }
      const capability = gatewayPerTurnToolAllowlistCapability();
      if (!capability.supported) {
        if (!runTurnCfg.githubEventAllowPackPolicyEnforcement()) {
          return rejected(capability.reason, {
            tools,
            toolsFromPack: true,
            enforcement: 'rejected',
          });
        }
        enforcement = 'pack-policy';
      } else {
        // Reserved for future gateway support ('gateway-per-turn'); fail closed until implemented.
        return rejected('installed gateway does not enforce a per-turn tool allowlist', {
          tools,
          toolsFromPack: true,
          enforcement: 'rejected',
        });
      }
      const readOnlyLine = `Read-only tool ceiling: ${tools.join(', ')}. Do not call any other tool, write to GitHub, dispatch runners, or post to chat.`;
      if (message.length + readOnlyLine.length + 2 <= RUN_TURN_MESSAGE_MAX) {
        message = `${message}\n\n${readOnlyLine}`;
      }
    }
    const correlationId = typeof p.correlationId === 'string' ? p.correlationId : '';
    const rpc = gateway?.rpc;
    if (!rpc?.enabled || typeof rpc.runTurn !== 'function')
      return rejected(
        'gateway rpc is not configured (AXLE_GATEWAY_TOKEN): run-turn runs through the gateway agent RPC',
      );

    // Session (tickets plan TK02, PRD 3.2 step 3): the card session agent:<agent>:card:<cardId> by
    // default. params.sessionKey (validated by the Control API; re-checked here, persona namespace
    // only) names a parked session: the turn runs in it when the gateway still has it (`resumed:
    // existing`), else in the card session (`resumed: fresh`, the card is the durable context).
    // The Control API always sends sessionKey (the card key when there is no override), so only a
    // key different from the card key is an override; an older Control API sends none.
    const cardSessionKey = `agent:${agent}:card:${cardId}`;
    const rawSessionKey = typeof p.sessionKey === 'string' ? p.sessionKey.trim() : '';
    let requestedSessionKey = null;
    if (rawSessionKey && rawSessionKey !== cardSessionKey) {
      const m = rawSessionKey.length <= 200 ? SESSION_KEY_RE.exec(rawSessionKey) : null;
      if (!m)
        return rejected(
          'params.sessionKey must look like agent:<persona>:<rest> (letters, digits, . _ @ + -, colon-separated, max 200 chars)',
        );
      if (m[1] !== agent)
        return rejected(`params.sessionKey belongs to persona ${m[1]}, not params.agent ${agent}`);
      requestedSessionKey = rawSessionKey;
    }
    let sessionKey = cardSessionKey;
    let resumed = 'fresh';
    let sessionLookup = null;
    let sessionActivity = null;
    if (requestedSessionKey) {
      if (typeof rpc.sessionActivity === 'function') {
        try {
          sessionActivity = await rpc.sessionActivity(requestedSessionKey, agent);
          sessionLookup = sessionActivity === 'missing' ? 'missing' : 'found';
        } catch (err) {
          sessionLookup = `error: ${String(err.message).slice(0, 200)}`;
        }
      } else if (typeof rpc.sessionExists !== 'function') sessionLookup = 'unsupported';
      else {
        try {
          sessionLookup = (await rpc.sessionExists(requestedSessionKey, agent))
            ? 'found'
            : 'missing';
          if (sessionLookup === 'found') sessionActivity = 'idle';
        } catch (err) {
          sessionLookup = `error: ${String(err.message).slice(0, 200)}`;
        }
      }
      if (sessionLookup === 'found') {
        sessionKey = requestedSessionKey;
        resumed = 'existing';
      }
    }
    const resultRunId = typeof p.resultRunId === 'string' ? p.resultRunId.trim() : '';
    const resultAttempt =
      p.rule === 'RESULT' &&
      p.resultDelivery === true &&
      Boolean(requestedSessionKey) &&
      /^[A-Za-z0-9._-]{1,80}$/.test(resultRunId);
    const hasBlockerStatus = Boolean(p.blockerStatus && typeof p.blockerStatus === 'object');
    const isBlockerTurn =
      hasBlockerStatus || p.rule === 'TICKET_RESOLVED' || p.rule === 'TICKET_QUESTION';
    const targetExpired = Boolean(requestedSessionKey && sessionLookup === 'missing');
    const blockerDeliveryState = blockerDeliveryRouteState(p.blockerStatus, requestedSessionKey);
    const blockerDeliverAttempt =
      p.rule === 'TICKET_RESOLVED' &&
      p.blockerDelivery === true &&
      Boolean(requestedSessionKey) &&
      blockerDeliveryState.authorized;
    if (resultAttempt && sessionActivity === 'active') {
      return {
        deferred: true,
        deliver: false,
        messageTool: false,
        rule: 'RESULT',
        runId: resultRunId,
        cardId,
        sessionKey: requestedSessionKey,
        reason: 'in-flight',
      };
    }
    if (blockerDeliverAttempt && sessionActivity === 'active') {
      return {
        deferred: true,
        deliver: false,
        messageTool: false,
        rule: 'TICKET_RESOLVED',
        cardId,
        sessionKey: requestedSessionKey,
        reason: 'in-flight',
      };
    }
    if (resultAttempt && sessionLookup === 'missing') {
      if (controlApi?.enabled && typeof controlApi.postAudit === 'function') {
        await controlApi.postAudit(
          'result.delivery-refused',
          {
            runId: resultRunId,
            cardId,
            requesterSession: requestedSessionKey,
            reason: 'session-gone',
          },
          d.id,
        );
      }
      return {
        deliver: false,
        messageTool: false,
        deliveryRefused: 'session-gone',
        rule: 'RESULT',
        runId: resultRunId,
        cardId,
        sessionKey: requestedSessionKey,
      };
    }
    if (resultAttempt && sessionLookup !== 'found') {
      return {
        deferred: true,
        deliver: false,
        messageTool: false,
        rule: 'RESULT',
        runId: resultRunId,
        cardId,
        sessionKey: requestedSessionKey,
        reason: 'session-lookup',
      };
    }
    const stampDir = String(process.env.AXLE_HUB_AGENT_STAMP_DIR || '').trim();
    let stampFile = null;
    if (p.hubAgent != null) {
      if (!validHubAgentStamp(p.hubAgent, cfg.slug))
        return rejected('hub agent stamp is not valid; the turn was not started');
      if (stampDir) {
        try {
          stampFile = await writeHubAgentStamp(
            stampDir,
            sessionKey,
            p.hubAgent,
            Date.now(),
            p.rule === HUB_CONVERSATION_RULE && correlationId === `conversation:${cardId}`
              ? cardId
              : null,
          );
        } catch (err) {
          return rejected(
            `hub agent stamp could not be written: ${String(err.message).slice(0, 200)}`,
          );
        }
      }
    }
    // Only server-flagged RESULT and explicitly addressed TICKET_RESOLVED (blockerDelivery)
    // turns may post, and only into an idle session the gateway still has. Callbacks without
    // an authorized chat channel/destination (e.g. channel: none on a subagent) stay internal
    // (deliver: false) and never infer a channel. Busy sessions were deferred above.
    // The message tool stays off.
    const resultDeliver =
      resultAttempt && sessionLookup === 'found' && sessionKey === requestedSessionKey;
    const blockerDeliver =
      blockerDeliverAttempt && sessionLookup === 'found' && sessionKey === requestedSessionKey;
    const deliver = resultDeliver || blockerDeliver;
    const deliveryMode = isBlockerTurn ? (blockerDeliver ? 'channel' : 'internal') : null;
    let deliverySkippedReason = null;
    if (isBlockerTurn && !blockerDeliver) {
      if (!hasBlockerStatus && (p.rule !== 'TICKET_RESOLVED' || p.blockerDelivery !== true))
        deliverySkippedReason = 'not-requested';
      else if (!blockerDeliveryState.authorized)
        deliverySkippedReason = blockerDeliveryState.reason;
      else if (p.rule !== 'TICKET_RESOLVED' || p.blockerDelivery !== true)
        deliverySkippedReason = 'not-requested';
      else if (targetExpired) deliverySkippedReason = 'target-expired';
      else deliverySkippedReason = 'session-lookup';
    }
    if (isBlockerTurn && targetExpired) {
      const reqId =
        hasBlockerStatus &&
        typeof p.blockerStatus.requestId === 'string' &&
        p.blockerStatus.requestId
          ? p.blockerStatus.requestId
          : cardId;
      const expiredNote = `Original callback session expired (${requestedSessionKey}); continuing internally in a fresh recovery session for request ${reqId}. Verify existing state before starting any new work or coding runner so nothing is duplicated.`;
      if (message.length + expiredNote.length + 2 <= RUN_TURN_MESSAGE_MAX) {
        message = `${message}\n\n${expiredNote}`;
      }
    }
    // Blocker resume (plan 4.5): one fixed status line in the origin thread, then the turn.
    // A missing thread does not fail the turn. Resolved turns flagged with blockerDelivery
    // and an explicitly authorized chat route may deliver into the idle recorded session;
    // the message tool stays off.
    let posted = false;
    if (hasBlockerStatus) {
      const post = await postBlockerStatus({
        hubAgent: cfg.hubAgent || {},
        fetchImpl,
        gateway,
        directiveId: d.id,
        status: p.blockerStatus,
      });
      posted = post?.posted === true;
      if (controlApi?.enabled) {
        controlApi
          .postAudit(
            'blocker.resumed',
            {
              requestId:
                typeof p.blockerStatus.requestId === 'string' ? p.blockerStatus.requestId : null,
              correlationId,
              resumed,
              posted,
              sessionKey,
              requestedSessionKey,
              targetExpired,
              deliveryMode,
              ...(deliverySkippedReason ? { deliverySkippedReason } : {}),
            },
            d.id,
          )
          .catch(() => {});
      }
    }
    const idempotencyKey = resultDeliver ? `result-${resultRunId}` : `run-turn-${d.id}`;
    // `agent` is the Control API sentinel for "use this persona's configured chain"
    // (xAI grok-4.7, then OpenAI gpt-5.6-sol, then litellm/default). Passing it as a
    // model override would be rejected; omitting model lets the gateway apply the chain.
    // Any other id is an explicit pin and still requires operator.admin.
    const modelOverride = model !== 'agent';
    const params = {
      message,
      agentId: agent,
      sessionKey,
      ...(modelOverride ? { model } : {}),
      timeout: timeoutSeconds,
      deliver,
      disableMessageTool: true,
      idempotencyKey,
      ...(runTurnCfg.thinking ? { thinking: runTurnCfg.thinking } : {}),
    };
    const waitMs = (timeoutSeconds + runTurnCfg.graceSeconds) * 1000;
    const base = {
      transport: 'gateway-rpc',
      method: 'agent',
      agent,
      cardId,
      boardId: p.boardId ?? null,
      rule: p.rule ?? null,
      correlationId,
      sessionKey,
      requestedSessionKey,
      resumed,
      sessionLookup,
      model,
      modelOverride,
      timeoutSeconds,
      graceSeconds: runTurnCfg.graceSeconds,
      tools,
      toolsFromPack,
      ...(enforcement ? { enforcement } : {}),
      deliver,
      messageTool: false,
      idempotencyKey,
      ...(hasBlockerStatus ? { posted } : {}),
      ...(isBlockerTurn
        ? {
            targetExpired,
            deliveryMode,
            ...(deliverySkippedReason ? { deliverySkippedReason } : {}),
          }
        : {}),
    };
    if (resultDeliver && controlApi?.enabled && typeof controlApi.postAudit === 'function') {
      await controlApi.postAudit(
        'result.delivered',
        { runId: resultRunId, cardId, requesterSession: sessionKey },
        d.id,
      );
    }
    const started = Date.now();
    let accepted = null;
    const onAccepted = (a) => {
      accepted = a;
      if (controlApi?.enabled) {
        controlApi
          .postAudit(
            'sidecar.run-turn.accepted',
            {
              runId: a?.runId ?? null,
              agent,
              cardId,
              rule: base.rule,
              correlationId,
              sessionKey,
              resumed,
              model,
              timeoutSeconds,
              ...(enforcement ? { toolsFromPack, enforcement } : {}),
              directive: d.id,
              requester: d.requester,
            },
            d.id,
          )
          .catch(() => {});
      }
    };
    const isConversation = p.rule === HUB_CONVERSATION_RULE;
    const isGithubEvent = p.rule === GITHUB_EVENT_RULE;
    const observeTools = isConversation || isGithubEvent;
    const observedToolCalls = [];
    const onEvent = observeTools
      ? (frame) => {
          const eventRunId = frame?.payload?.runId;
          const knownRunId = accepted?.runId ?? null;
          if (knownRunId && eventRunId && eventRunId !== knownRunId) return;
          const call = toolCallFromEvent(frame);
          if (call) observedToolCalls.push(call);
        }
      : null;
    let out;
    try {
      out = await rpc.runTurn({
        params,
        waitMs,
        onAccepted,
        ...(onEvent ? { onEvent } : {}),
      });
    } catch (err) {
      const runId = err.accepted?.runId ?? accepted?.runId ?? null;
      return {
        __status: 'failed',
        error: `gateway agent ${err.code ? `${err.code}: ` : ''}${err.message}`,
        ...base,
        runId,
        accepted: Boolean(runId),
        durationMs: Date.now() - started,
        ...(observeTools ? { toolCalls: aggregateToolCalls(observedToolCalls) } : {}),
      };
    } finally {
      await clearHubAgentStamp(stampFile);
    }
    const durationMs = Date.now() - started;
    const runId = out.accepted?.runId ?? out.payload?.runId ?? null;
    const toolEvidence = observeTools ? { toolCalls: aggregateToolCalls(observedToolCalls) } : {};
    if (out.deadline) {
      return {
        __status: 'failed',
        error: `turn aborted at the deadline (${timeoutSeconds}s + ${runTurnCfg.graceSeconds}s grace)`,
        ...base,
        runId,
        durationMs,
        killed: true,
        abort: out.abort,
        ...toolEvidence,
      };
    }
    const f = out.payload || {};
    const spoken = replyOf(f.result);
    const reply = spoken ?? (isConversation && f.status === 'ok' ? CONVERSATION_EMPTY_REPLY : null);
    const outcome = {
      ...base,
      runId,
      durationMs,
      killed: false,
      status: f.status ?? null,
      summary: f.summary ?? null,
      stopReason: f.stopReason ?? null,
      waited: f.waited === true,
      reply,
      ...toolEvidence,
      ...usageOf(f.result),
    };
    if (f.status === 'ok') return outcome;
    if (f.status === 'timeout')
      return {
        __status: 'failed',
        error: `turn timed out in the gateway (${f.timeoutPhase || f.summary || 'aborted'})`,
        ...outcome,
      };
    return {
      __status: 'failed',
      error: `turn ended ${f.status || 'without a status'}: ${f.summary || f.error || 'no summary'}`,
      ...outcome,
    };
  }

  /**
   * archive-personas (gateway templates F8/F9): back up, then hand the moves to compose-config at the next
   * boot and recreate the pod. The sidecar mounts the state volume read-only (only overlay/ and tokens/ are
   * writable), and the gateway holds its session and index sqlite files open while it runs, so the moves
   * belong in the init container: the sidecar writes overlay/.archive-request.json and compose-config moves
   * per persona workspace/<id> and, unless params.sessions=false, runtime/agents/<id>/sessions and the
   * memory index, plus the MemPalace palace (params.palace) and overlay/agents.local.json5
   * (params.resetRoster), under archive/personas/<label>/ with ARCHIVE.json, then seeds from the pack.
   * Never deletes. Checked before anything is written: restart.mode=pod-delete (only a new pod reruns
   * compose-config), a configured backup that includes every tree moved (unless requireBackup=false),
   * a fresh label, no pending request.
   */
  async function archivePersonas(d) {
    if (state.paused) return { __status: 'rejected', error: 'tenant is paused; resume first' };
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    const personas = Array.isArray(p.personas) ? [...new Set(p.personas.map(String))] : [];
    if (!personas.length) return { __status: 'rejected', error: 'params.personas required' };
    const bad = personas.filter((id) => !/^[a-z][a-z0-9-]{0,40}$/.test(id));
    if (bad.length)
      return { __status: 'rejected', error: `invalid persona ids: ${bad.join(', ')}` };
    const label =
      (typeof p.archiveLabel === 'string' && p.archiveLabel.trim()) ||
      new Date().toISOString().replace(/[:.]/g, '-');
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(label))
      return { __status: 'rejected', error: 'archiveLabel must be a safe path segment' };
    if (cfg.restart.mode !== 'pod-delete') {
      return {
        __status: 'rejected',
        error:
          'archive-personas needs sidecar restart.mode=pod-delete so compose-config runs the archive and reseeds',
      };
    }
    const root = join(cfg.stateDir, 'archive', 'personas', label);
    if (
      await fs.readdir(root).then(
        (e) => e.length > 0,
        () => false,
      )
    ) {
      return { __status: 'rejected', error: `archive ${root} already exists and is not empty` };
    }
    const requestPath = join(cfg.overlayDir, '.archive-request.json');
    if (
      await fs.access(requestPath).then(
        () => true,
        () => false,
      )
    ) {
      return {
        __status: 'rejected',
        error: `an archive request is already pending (${requestPath}); it runs at the next pod start`,
      };
    }
    const request = {
      directive: d.id,
      requester: d.requester,
      reason: d.reason,
      ticket: d.ticket,
      requestedAt: new Date().toISOString(),
      label,
      personas,
      sessions: p.sessions !== false,
      palace: p.palace === true,
      resetRoster: p.resetRoster === true,
    };
    const trees = [
      'workspace',
      ...(request.palace ? ['mempalace'] : []),
      ...(request.resetRoster ? ['overlay'] : []),
    ];

    let backupResult = null;
    if (p.requireBackup !== false) {
      if (!backup?.enabled)
        return {
          __status: 'rejected',
          error:
            'backup required but no backup bucket is configured (params.requireBackup=false to skip)',
        };
      // Sessions and the memory index are derived state and never in the backup (runbook agent-memory 5).
      const missing = trees.filter((t) => !(cfg.backup?.include || []).includes(t));
      if (missing.length)
        return {
          __status: 'rejected',
          error: `backup does not include ${missing.join(', ')}; add it to sidecar.backupInclude first`,
        };
      try {
        backupResult = await backup.runOnce('archive-personas');
      } catch (err) {
        return { __status: 'failed', error: `backup before archive failed: ${err.message}` };
      }
      if (!backupResult || backupResult.skipped) {
        return {
          __status: 'failed',
          error: `backup before archive did not run: ${backupResult?.skipped || 'no result'}`,
        };
      }
    }
    request.backup = backupResult?.object || null;
    const tmp = `${requestPath}.${process.pid}.tmp`;
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await fs.writeFile(tmp, JSON.stringify(request, null, 2) + '\n', { mode: 0o640 });
    await fs.rename(tmp, requestPath);
    let restartResult = null;
    try {
      restartResult = await restart(d);
    } catch (err) {
      await fs.rm(requestPath, { force: true }).catch(() => {});
      return {
        __status: 'failed',
        error: `restart failed; archive request withdrawn: ${err.message}`,
        request,
      };
    }
    if (restartResult?.__status) {
      await fs.rm(requestPath, { force: true }).catch(() => {});
      return { ...restartResult, error: `${restartResult.error}; archive request withdrawn` };
    }
    return {
      scheduled: true,
      archiveRoot: root,
      request,
      backup: request.backup,
      restart: restartResult,
    };
  }

  /**
   * chat-turn (hub conversation chat mode). The persona bot username arrives already resolved from
   * gateway.channels.mattermost.hubAgent.personaBots by the Control API (params.persona); the spoke
   * never re-derives it. The turn is the persona's own channel turn on this gateway, so its tool
   * bound is the persona's pack policy; the scoped pack allowlist (personaPackTools) is recorded on
   * the result. The bot must exist and be active before anything is posted: a missing or
   * deactivated bot fails closed, nothing is posted.
   */
  async function chatTurnHandler(d) {
    if (state.paused) return { __status: 'rejected', error: 'tenant is paused; resume first' };
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    const persona = typeof p.persona === 'string' ? p.persona.trim().replace(/^@/, '') : '';
    const mm = cfg.hubAgent || {};
    if (persona && mm.token && /^https?:\/\//.test(mm.url || '')) {
      let bot = null;
      try {
        const res = await fetchImpl(
          `${mm.url}/api/v4/users/username/${encodeURIComponent(persona)}`,
          { headers: { authorization: `Bearer ${mm.token}`, accept: 'application/json' } },
        );
        if (res.ok) bot = await res.json().catch(() => null);
      } catch {
        bot = null;
      }
      if (!bot || typeof bot.id !== 'string' || !bot.id || Number(bot.delete_at) > 0) {
        return {
          __status: 'rejected',
          error: `persona bot ${persona} is missing or deactivated on this spoke; the chat turn was not started`,
        };
      }
    }
    const result = await chatTurn(d);
    if (result && typeof result === 'object' && !result.__status) {
      const agentId = typeof p.agent === 'string' && p.agent.trim() ? p.agent.trim() : persona;
      const packTools = await personaPackTools(cfg.overlayDir, agentId);
      if (packTools) return { ...result, tools: packTools, toolsFromPack: true };
    }
    return result;
  }

  // Card-first sub-agent (section 4.4). The Control API already built `params.task` from the card.
  // This is one gateway agent turn for that persona. It is not a caller-supplied sessions_spawn,
  // and the turn does not receive sessions_spawn or sessions_send.
  function childReplyText(result) {
    const payloads = Array.isArray(result?.payloads) ? result.payloads : [];
    return payloads
      .map((x) => (typeof x?.text === 'string' ? x.text : ''))
      .filter(Boolean)
      .join('\n');
  }

  // Bounded so the directive result stays far below the Control API's 64 KiB result cap.
  const SUBAGENT_REPLY_CHARS = 4000;

  function pullFromChildReply(result) {
    const text = childReplyText(result);
    const m = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d+)/.exec(text);
    if (!m) return null;
    const sha = /\b(?:sha|commit)\s*[:=]\s*([0-9a-f]{7,40})\b/i.exec(text);
    return { url: m[0], number: Number(m[1]), ...(sha ? { sha: sha[1] } : {}) };
  }

  function subagentModel(p) {
    const model = typeof p.model === 'string' ? p.model.trim() : '';
    const tier = typeof p.modelTier === 'string' ? p.modelTier.trim() : '';
    if (!model && !tier) return {};
    if (!tier) return { error: 'params.model requires params.modelTier' };
    if (!MODEL_TIER_IDS.includes(tier))
      return { error: `unknown model tier ${tier}; known tiers: ${MODEL_TIER_IDS.join(', ')}` };
    let spec;
    try {
      spec = guardOptIn(tier, { explicit: true });
    } catch (err) {
      return { error: err.message };
    }
    if (model && model !== spec.sessionModel)
      return { error: `params.model ${model} does not match tier ${tier} (${spec.sessionModel})` };
    return { model: spec.sessionModel, tier: spec.id };
  }

  async function runSubagent(d) {
    if (state.paused) return rejected('tenant is paused; resume first');
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    const agent = typeof p.agent === 'string' ? p.agent.trim() : '';
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(agent))
      return rejected('params.agent must be a persona id');
    const cardId = typeof p.cardId === 'string' ? p.cardId.trim() : '';
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(cardId)) return rejected('params.cardId is required');
    const task = typeof p.task === 'string' ? p.task : '';
    if (!task.trim()) return rejected('params.task is required');
    const requested = Number(p.timeoutSeconds);
    const timeoutSeconds = Math.min(
      runTurnCfg.maxTimeoutSeconds,
      Number.isInteger(requested) && requested >= 1
        ? requested
        : Math.min(600, runTurnCfg.maxTimeoutSeconds),
    );
    const rpc = gateway?.rpc;
    if (!rpc?.enabled || typeof rpc.runTurn !== 'function')
      return rejected(
        'gateway rpc is not configured (AXLE_GATEWAY_TOKEN): a sub-agent runs through the gateway agent RPC',
      );
    const runId = typeof p.runId === 'string' && p.runId ? p.runId : d.id;
    const sessionKey = `agent:${agent}:subagent:${String(runId)
      .replace(/[^A-Za-z0-9._@+-]/g, '')
      .slice(0, 80)}`;
    const params = {
      message: task,
      agentId: agent,
      sessionKey,
      timeout: timeoutSeconds,
      deliver: false,
      disableMessageTool: true,
      idempotencyKey: `run-subagent-${d.id}`,
    };
    const pinned = subagentModel(p);
    if (pinned.error) return rejected(pinned.error);
    if (pinned.model) params.model = pinned.model;
    // F2. The Control API sets this when the flag is on. The tool list the
    // turn is given drops runner dispatch. OWNS in the task text is not a
    // path boundary. The flag off leaves the message and the tool list as
    // they are today.
    let tools = null;
    if (p.omitRunnerDispatch === true) {
      const pack = await personaPackTools(cfg.overlayDir, agent);
      tools = omitRunnerDispatch(pack || []);
      const line = tools.length
        ? `Tools you may use: ${tools.join(', ')}. Do not call runner dispatch.`
        : 'Do not call runner dispatch.';
      if (params.message.length + line.length + 2 <= RUN_TURN_MESSAGE_MAX)
        params.message = `${params.message}\n\n${line}`;
    }
    // `agent` is the run-turn sentinel for the seat's own chain: no card tier, no override.
    const ran = {
      agent,
      cardId,
      runId,
      model: pinned.model || 'agent',
      modelTier: pinned.tier || null,
      ...(p.omitRunnerDispatch === true
        ? { tools: tools || [], omitted: [...RUNNER_DISPATCH_TOOLS] }
        : {}),
    };
    const waitMs = (timeoutSeconds + runTurnCfg.graceSeconds) * 1000;
    let out;
    try {
      out = await rpc.runTurn({ params, waitMs });
    } catch (err) {
      return {
        __status: 'failed',
        error: `gateway agent ${err.message}`,
        status: 'failed',
        ...ran,
      };
    }
    if (out.deadline)
      return {
        __status: 'failed',
        status: 'timed-out',
        error: 'sub-agent timed out',
        ...ran,
        spendUsd: null,
      };
    const f = out.payload || {};
    const usage = f.result?.meta?.agentMeta?.usage || f.result?.meta?.usage || {};
    const cost = usage.cost ?? usage.totalCost ?? usage.spendUsd;
    const spendUsd = typeof cost === 'number' && Number.isFinite(cost) ? cost : null;
    const pr = pullFromChildReply(f.result);
    const reply = childReplyText(f.result).trim().slice(0, SUBAGENT_REPLY_CHARS);
    const extra = { ...(pr ? { pr } : {}), ...(reply ? { reply } : {}) };
    if (f.status === 'ok') return { status: 'succeeded', spendUsd, ...ran, sessionKey, ...extra };
    if (f.status === 'timeout')
      return {
        __status: 'failed',
        status: 'timed-out',
        error: 'sub-agent timed out',
        spendUsd,
        ...ran,
        ...extra,
      };
    return {
      __status: 'failed',
      status: 'failed',
      error: `sub-agent ended ${f.status || 'without a status'}`,
      spendUsd,
      ...ran,
      ...extra,
    };
  }

  async function reconcileSpecialistsHandler() {
    let baseConfig = null;
    try {
      baseConfig = JSON.parse(await fs.readFile(join(cfg.layers.base, 'openclaw.json'), 'utf8'));
    } catch {
      /* floor file still carries the allow list */
    }
    let floor = { enabled: false };
    try {
      floor = JSON.parse(
        await fs.readFile(join(cfg.layers.base, 'agent-to-agent.floor.json'), 'utf8'),
      );
    } catch {
      /* peer sends stay as the gateway last wrote them */
    }
    const state = cfg.stateDir || '/state';
    const result = await reconcileSpecialists({
      controlApi,
      overlayDir: cfg.overlayDir,
      packDir: cfg.layers.pack ? dirname(cfg.layers.pack) : '/axle/pack',
      workspaceDir: join(state, 'workspace'),
      stateDir: state,
      baseConfig,
      floor,
      mcpProxyPort: cfg.mcp?.proxyPort || 0,
      limits: {},
      verifyChannel: specialistChannelSeen,
      firecrawl: cfg.firecrawlTools === true,
      stripExclusiveTools: cfg.stripExclusiveTools === true,
      dropClaimedBaseClients: cfg.dropClaimedBaseClients === true,
      specialistRedirects: cfg.specialistRedirects === true,
    });
    if (result.status !== 'applied') return result;
    const reloaded = await waitForSpecialistAgents(result.active || []);
    let restartDeferred = false;
    let restarted = null;
    if (result.needsRestart) {
      const mode = cfg.restart?.mode || 'signal';
      if (mode !== 'signal') {
        restartDeferred = true;
      } else {
        const gate = await gateway.waitForIdle({ idleWaitSeconds: 90 });
        if (!gate.idle) {
          restartDeferred = true;
        } else {
          try {
            const out = await restart({
              params: { requireIdle: true, idleWaitSeconds: 90 },
              reason: 'specialist projection needs a gateway restart',
              ticket: 'specialist-restart',
              requester: 'sidecar',
            });
            if (out?.__status) {
              restartDeferred = true;
              restarted = { status: out.__status, error: out.error || '' };
            } else {
              restarted = { mechanism: out.mechanism || 'SIGUSR1' };
            }
          } catch (err) {
            restartDeferred = true;
            restarted = { status: 'failed', error: String(err.message || err).slice(0, 160) };
          }
        }
      }
    }
    return { ...result, reloaded, restartDeferred, restarted };
  }

  /** null when the gateway RPC cannot answer, so a new binding waits instead of guessing. */
  async function specialistChannelSeen(channel) {
    const rpc = gateway?.rpc;
    if (!rpc?.enabled || typeof rpc.channelSeen !== 'function') return null;
    return rpc.channelSeen(channel.provider, channel.id);
  }

  async function waitForSpecialistAgents(wanted) {
    if (!wanted.length || !gateway.rpc?.enabled) return null;
    const windowMs = 60_000;
    const deadline = Date.now() + windowMs;
    let seen = false;
    while (Date.now() < deadline) {
      try {
        const agents = await gateway.rpc.agents();
        const ids = new Set((Array.isArray(agents) ? agents : []).map((a) => a.id));
        seen = wanted.every((id) => ids.has(id));
        if (seen) return true;
      } catch {
        seen = false;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  }

  return {
    'run-diagnostic': diagnostic,
    restart,
    'apply-overlay-patch': applyOverlayPatchHandler,
    'reconcile-specialists': reconcileSpecialistsHandler,
    'reload-config': reloadConfig,
    'rotate-tokens': rotateTokens,
    pause,
    resume,
    'run-turn': runTurn,
    'run-subagent': runSubagent,
    'archive-personas': archivePersonas,
    'chat-turn': chatTurnHandler,
    'hub-notice': hubNotice,
    'hub-agent-post': hubAgentPost,
    // Read-only. Returns the idle view. Does not signal or restart the gateway.
    'idle-status': async () => readIdleView({ gateway, sampler: idleSampler }),
    'verify-turn': createVerifyTurn({
      gateway,
      controlApi,
      state,
      runTurnCfg,
      stampDir: String(process.env.AXLE_HUB_AGENT_STAMP_DIR || '').trim(),
      observeOpenclawVersion: () => observeRuntime(),
    }),
  };
}
