// Subscription model chains (Model sign-ins, card MS10; Casey 2026-10-08: no hub ticket, no human step).
//
// When this gateway is signed into a subscription provider (xAI SuperGrok OAuth, OpenAI ChatGPT/Codex
// OAuth), the subscription model goes to the front of every eligible seat's model chain; when the
// sign-in is gone or dies (expired, missing, disabled for auth), the seat gets its previous LiteLLM
// model back, exactly. Desired state, recomputed on every model-auth status tick (every 5 min and after
// each sign-in / sign-out directive):
//
//   chain(seat) = [models.xai if xai signed in and the seat's tools fit the xAI cap]
//               + [models.openai if openai signed in]
//               + base(seat)                      (the seat's LiteLLM model(s))
//
// Signed in = an OAuth/token profile with status ok|expiring that is not disabled for auth
// (auth|auth_permanent). A billing / rate_limit cooldown does not remove a provider: the gateway skips a
// cooling profile on its own, and dropping it would reload the gateway twice per cooldown.
//
// Eligible seats: roster agents (agents.list, system agents excluded by the gateway) that have an
// entry in the overlay agents.local.json5, including engineering and any id in AXLE_CODING_AGENTS,
// whose model is
//   - LiteLLM only (base = that model, exactly as written, or "inherit" when the entry has no `model`),
//   - the shape this reconciler writes: configured, previously known, or registry-default
//     subscription refs, then LiteLLM refs only (adopted: base = the LiteLLM tail), or
//   - the value this reconciler wrote last (state file below).
// Anything else (gemini/, openai-codex/, a single xai/ pin, ...) is a deliberate pin and never touched.
// Ordinary seats, including engineering, take the signed-in subscription at the front of `model` and of
// `subagents.model`, so a spawned agent inherits the same subscription. The LiteLLM tail is the existing
// fallback and is not replaced with a wider paid chain. When no subscription is signed in, a foreign
// per-persona subagents.model is removed so the chart default applies.
// A runtime specialist (specialists.local.json5) keeps its own tier. subscription and plan write the
// same chain onto model and subagents.model. coding pins both to the LiteLLM tail and does not take a
// subscription rung. review pins both to the review alias. max pins both to litellm/max and does not
// take a subscription rung.
// roleModels (optional, default empty) is the per-seat subscription ref list a later role override
// sets. An id with no entry inherits the gateway default. Clearing the entry restores that default.
//
// Base-model memory: a small JSON state file in the overlay tree (`<overlay>/.axle-model-chain.json`, the
// state PVC). It also records `knownSubscriptionRefs` (bounded, keeping current refs) so seats naming a
// previously configured or written subscription model stay managed after a default-model change. Not a
// marker in the overlay entry: OpenClaw's agent entry schema is strict (an unknown key
// makes the whole config invalid) and the overlay contract refuses keys outside it. The overlay tree is
// the one sidecar-writable tree that survives pod restarts and is backed up with the overlay.
// compose-config refreshes skills/tools/subagents of pack entries and, when pack.refreshPersonaPolicy is
// on, each pack seat's model (primary and fallbacks) unless pack.seatModelOverrides names that seat. It
// then rewrites an engineering model only when it is still an inherited default
// (coder, coding, litellm/default, and the same aliases). An explicit pin stays,
// including a non-LiteLLM pin and a subscription-only chain. A subscription chain
// with a LiteLLM tail also stays.
// This reconciler still leads an ordinary seat, including engineering, with the signed-in subscription.
//
// keepAsWritten (sidecar.modelAuthChain.keepAsWritten, default empty): seat ids whose chain stays
// exactly as written, including engineering. The reconciler does not add a subscription rung to a
// named seat. A named seat that still carries a rung this reconciler wrote (the state record's
// `written` matches the overlay) is restored once through the sign-out path (desired() with no
// providers, so the recorded base comes back exactly) and the record for that seat is then dropped.
// An active runtime specialist keeps its own tier path, so naming it changes nothing.
//
// xAI tool cap: xAI refuses a request with more than 350 tools. The seat's effective tool count comes from
// the gateway's own `tools.effective` RPC (core + plugin + channel + MCP tools after policy), the highest
// count over the seat's recent sessions. OpenClaw lists a session's MCP tools only once that session's MCP
// runtime is live; an answer carrying an MCP discovery notice (MCP_INCOMPLETE_NOTICES) is incomplete and
// is not a count (MS10.2: a cold hub main read 23 tools while it really shipped 388). A seat over the cap does not get xai (openai and the base still apply) unless a
// `tools.byProvider` clamp for the xai model (or provider) exists in the base config or the seat entry.
// A seat with no session yet has no determinable count: the per-tenant setting
// AXLE_MODEL_AUTH_XAI_WHEN_TOOLS_UNKNOWN (include|exclude, default include) decides, and a count seen
// earlier (state file) wins over the setting.
//
// Removal is debounced (MS10.2): a provider already in a seat's chain comes off only after it is missing
// from dropAfterTicks status answers in a row (default 3, ~15 min), so one empty or partial
// models.authStatus answer does not flip the chain off and back on (seen every few minutes on Brightwire
// and Tenant C). An auth / auth_permanent disable is explicit and drops the provider at once.
// Adding a provider is immediate.
//
// Tool-cap monitor (MS10.2, Casey 2026-10-13: no seat over 350 tools): independent of xAI, every seat's warm tool
// count is read at most once per toolMonitorSeconds (default 3600). A seat that goes over toolCap (default 350)
// logs a warning and posts one `sidecar.tools.over-cap` audit event (again only after it has come back under).
// Kept in memory: a sidecar restart re-announces a seat that is still over, once.
//
// Apply: every changed seat in ONE agents.local.json5 merge-patch, written while no session has a
// live controller. A stored `status: "running"` (hasActiveRun false), a cron row, a stuck task counter,
// or a health-only idle answer (sessions.list timed out, health up) is not busy: those never cleared
// after the Oct 20 roll, so the subscription prepend deferred every tick. A model change is a hot reload
// (no restart, running turns keep their model), so after maxDeferrals live-session ticks in a row
// (default 6, ~30 min) the patch is applied anyway. The deferral count resets only after agents.list
// confirms the chain. A failed reload leaves the count, so the next tick retries instead of waiting
// out another full deferral budget. Pack refresh may rewrite a planning seat to litellm/default (or a
// subscription ref plus that tail) at boot; this reconciler still leads that tail with the signed-in
// subscription models. Already-desired chains are a no-op: no write, no reload.
// Logs and audit carry agent ids and model refs only.

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { isGatewaySubscriptionRef } from './coding-turn.js';
import { parseJson5 } from './json5.js';
import { log } from './log.js';
import { MAX_TIER_MODEL } from './model-tiers.js';
import { MODEL_AUTH_SCOPES, providerFamily } from './modelauth.js';
import { GATEWAY_CHAIN_ORDER, GATEWAY_DEFAULT_MODELS } from './modelproviders.js';
import { applyOverlayPatch, rollbackOverlay } from './overlay.js';
import { readSpawnIndex } from './specialists.js';

export const CHAIN_PROVIDER_ORDER = GATEWAY_CHAIN_ORDER;

/** Normalize a provider failover order into a full permutation of `['xai', 'openai']`. */
export function normalizeProviderOrder(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && CHAIN_PROVIDER_ORDER.includes(item) && !out.includes(item)) {
        out.push(item);
      }
    }
  }
  for (const p of CHAIN_PROVIDER_ORDER) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
export const STATE_FILE = '.axle-model-chain.json';
const MAX_KNOWN_SUBSCRIPTION_REFS = 32;
const AUTH_DISABLED = new Set(['auth', 'auth_permanent']);

function isCleanSubscriptionRef(ref) {
  return typeof ref === 'string' && ref === ref.trim() && isGatewaySubscriptionRef(ref);
}

function collectSubscriptionRefs(lists) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ref of list) {
      if (!isCleanSubscriptionRef(ref)) continue;
      const key = ref.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

const REGISTRY_DEFAULT_REFS = new Set(
  collectSubscriptionRefs([Object.values(GATEWAY_DEFAULT_MODELS)]).map((r) => r.toLowerCase()),
);

function writtenSubscriptionRefs(state) {
  const out = [];
  if (!isObj(state?.seats)) return out;
  for (const rec of Object.values(state.seats)) {
    if (!isObj(rec)) continue;
    for (const key of ['model', 'subagents']) {
      if (!isObj(rec[key]) || !('written' in rec[key])) continue;
      out.push(...refsOf(rec[key].written));
    }
  }
  return out;
}
const SIGNED_STATUSES = new Set(['ok', 'expiring']);
/** tools.effective notices that mean the session's MCP tools are not in the answer (OpenClaw 2026.9.5). */
export const MCP_INCOMPLETE_NOTICES = Object.freeze([
  'mcp-stale-catalog',
  'mcp-not-yet-listed',
  'mcp-not-yet-connected',
]);

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isLitellm = (ref) => typeof ref === 'string' && ref.startsWith('litellm/');

/** Model refs of a model value: 'p/m' or {primary, fallbacks}. */
export function refsOf(value) {
  if (typeof value === 'string') return value ? [value] : [];
  if (!isObj(value)) return [];
  return [value.primary, ...(Array.isArray(value.fallbacks) ? value.fallbacks : [])].filter(
    (r) => typeof r === 'string' && r,
  );
}

function canon(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (!isObj(value)) return JSON.stringify(value);
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    ),
  );
}

/** Same model value (string vs object kept distinct: `fallbacks` absent inherits the defaults). */
export function sameModel(a, b) {
  return canon(a) === canon(b);
}

const sameRefs = (a, b) => a.length === b.length && a.every((r, i) => r === b[i]);

function dedupe(refs) {
  const seen = new Set();
  return refs.filter((r) =>
    // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
    seen.has(r.toLowerCase()) ? false : (seen.add(r.toLowerCase()), true),
  );
}

export const chainValue = (refs) => ({ primary: refs[0], fallbacks: refs.slice(1) });

/** True when the overlay value is exactly the coding alias and nothing else. An absent model inherits. */
export function isExactCodingModel(value, codingModel) {
  const refs = refsOf(value);
  return refs.length === 1 && refs[0] === codingModel;
}

/** subagents without a per-persona model. null deletes the object when model was its only key. */
export function subagentsWithoutModel(sub) {
  if (!isObj(sub)) return null;
  const next = { ...sub };
  delete next.model;
  return Object.keys(next).length ? next : null;
}

/**
 * { prefix, tail } when `refs` is [subscription refs...] + [litellm refs...] (prefix may be empty, tail
 * may not), else null (a pin this reconciler does not own).
 */
export function chainShape(refs, subscriptionRefs) {
  const subs = new Set([...subscriptionRefs].map((r) => r.toLowerCase()));
  let i = 0;
  while (i < refs.length && subs.has(refs[i].toLowerCase())) i++;
  const tail = refs.slice(i);
  if (!tail.length || !tail.every(isLitellm)) return null;
  return { prefix: refs.slice(0, i), tail };
}

/** Provider families with a usable subscription sign-in in one models.authStatus answer. */
export function signedInProviders(status, now = Date.now()) {
  const out = new Set();
  for (const prov of Array.isArray(status?.providers) ? status.providers : []) {
    const fam = providerFamily(prov?.provider) || providerFamily(prov?.authProvider);
    if (!fam) continue;
    const profiles = (Array.isArray(prov.profiles) ? prov.profiles : []).filter(
      (p) => p?.type === 'oauth' || p?.type === 'token',
    );
    const usable = profiles.some((p) => {
      if (!SIGNED_STATUSES.has(String(p.status ?? prov.status ?? ''))) return false;
      const h = p.health || {};
      if (
        AUTH_DISABLED.has(h.disabledReason) &&
        !(typeof h.disabledUntil === 'number' && h.disabledUntil <= now)
      )
        return false;
      return true;
    });
    if (usable) out.add(fam);
  }
  return out;
}

/** Provider families whose subscription sign-in is explicitly disabled for auth (auth|auth_permanent, not ended). */
export function deadProviders(status, now = Date.now()) {
  const out = new Set();
  for (const prov of Array.isArray(status?.providers) ? status.providers : []) {
    const fam = providerFamily(prov?.provider) || providerFamily(prov?.authProvider);
    if (!fam) continue;
    const profiles = (Array.isArray(prov.profiles) ? prov.profiles : []).filter(
      (p) => p?.type === 'oauth' || p?.type === 'token',
    );
    if (
      profiles.length &&
      profiles.every(
        (p) =>
          AUTH_DISABLED.has(p.health?.disabledReason) &&
          !(typeof p.health?.disabledUntil === 'number' && p.health.disabledUntil <= now),
      )
    )
      out.add(fam);
  }
  return out;
}

/** true when a tools.effective answer lacks the session's MCP tools (an MCP discovery notice). */
export function mcpIncomplete(res) {
  return (Array.isArray(res?.notices) ? res.notices : []).some((n) =>
    MCP_INCOMPLETE_NOTICES.includes(n?.id),
  );
}

/** Tool count of one tools.effective answer (tools the session denies are not sent). */
export function countEffectiveTools(res) {
  let n = 0;
  for (const g of Array.isArray(res?.groups) ? res.groups : [])
    for (const t of Array.isArray(g?.tools) ? g.tools : []) if (!t?.deniedBySession) n++;
  return n;
}

function hasXaiClamp(byProvider, xaiRef) {
  if (!isObj(byProvider)) return false;
  const want = new Set([String(xaiRef).toLowerCase(), 'xai']);
  return Object.entries(byProvider).some(
    ([k, v]) => want.has(k.toLowerCase()) && isObj(v) && (Array.isArray(v.allow) || v.profile),
  );
}

/**
 * Why a model-chain hot reload should wait. A live controller waits. A stored
 * running status, cron row, stuck task counter, or health-only idle (the RPC
 * timed out while /healthz is up) does not: those signals stayed set after the
 * Oct 20 roll and the subscription prepend never landed. Null means apply.
 */
export function modelChainBusyReason(gate) {
  if (!gate || typeof gate !== 'object') return 'no-gate';
  const runs = Number(gate.activity?.activeRuns || 0);
  if (runs > 0) return 'live-session';
  if (gate.source === 'sessions.list') return null;
  if (gate.idle) return null;
  return gate.rpcError ? 'rpc-unavailable' : 'gateway-down';
}

export class ModelChainReconciler {
  constructor({
    rpc,
    gateway = null,
    controlApi = null,
    overlayDir,
    baseDir,
    enabled = true,
    models = { xai: 'xai/grok-4.7', openai: 'openai/gpt-5.6-sol' },
    providerOrder = CHAIN_PROVIDER_ORDER,
    xaiToolCap = 350,
    xaiWhenToolsUnknown = 'include',
    codingModel = 'litellm/default',
    codingAgents = ['engineering'],
    roleModels = {},
    keepAsWritten = [],
    idleWaitSeconds = 20,
    idlePollMs = 5000,
    reloadWaitSeconds = 90,
    reloadPollMs = 2000,
    dropAfterTicks = 3,
    maxDeferrals = 6,
    toolCountSessions = 6,
    toolCap = 350,
    toolMonitorSeconds = 3600,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  }) {
    this.rpc = rpc;
    this.gateway = gateway;
    this.controlApi = controlApi;
    this.overlayDir = overlayDir;
    this.baseDir = baseDir;
    this.on = enabled;
    this.models = models;
    this.providerOrder = normalizeProviderOrder(providerOrder);
    this.codingModel =
      typeof codingModel === 'string' && codingModel.startsWith('litellm/')
        ? codingModel
        : 'litellm/default';
    this.codingAgents = new Set(
      (Array.isArray(codingAgents) ? codingAgents : ['engineering']).filter(
        (id) => typeof id === 'string' && id,
      ),
    );
    // Per-seat subscription refs. Empty means every ordinary seat inherits the gateway default.
    // A later role override fills one id; deleting that id restores inheritance.
    this.roleModels = {};
    if (isObj(roleModels)) {
      for (const [id, refs] of Object.entries(roleModels)) {
        if (typeof id !== 'string' || !id || !Array.isArray(refs)) continue;
        const kept = refs.filter((r) => isGatewaySubscriptionRef(r));
        if (kept.length) this.roleModels[id] = kept;
      }
    }
    this.keepAsWritten = new Set(
      (Array.isArray(keepAsWritten) ? keepAsWritten : []).filter(
        (id) => typeof id === 'string' && id,
      ),
    );
    this.xaiToolCap = xaiToolCap;
    this.xaiWhenToolsUnknown = xaiWhenToolsUnknown === 'exclude' ? 'exclude' : 'include';
    this.idleWaitSeconds = idleWaitSeconds;
    this.idlePollMs = idlePollMs;
    this.reloadWaitSeconds = reloadWaitSeconds;
    this.reloadPollMs = reloadPollMs;
    this.dropAfterTicks = Math.max(1, dropAfterTicks);
    this.maxDeferrals = Math.max(0, maxDeferrals);
    this.toolCountSessions = Math.max(1, toolCountSessions);
    this.deferrals = 0;
    this.toolCap = Math.max(0, toolCap);
    this.toolMonitorSeconds = Math.max(0, toolMonitorSeconds);
    /** agentId -> { count|null, over, checkedAt } (tool-cap monitor, in memory). */
    this.toolMonitor = new Map();
    this.sleep = sleep;
    this.now = now;
    this.last = null;
    this.queue = Promise.resolve();
  }

  get enabled() {
    return Boolean(this.on && this.rpc?.enabled && this.overlayDir);
  }

  get statePath() {
    return join(this.overlayDir, STATE_FILE);
  }

  setProviderOrder(raw) {
    this.providerOrder = normalizeProviderOrder(raw);
    return this.providerOrder;
  }

  /**
   * Replace per-seat subscription refs. `coding` is not a seat and is ignored.
   * A missing or empty map clears every override, which restores inheritance.
   * Each value is one subscription ref or a list of them.
   */
  setRoleModels(raw) {
    const next = {};
    if (isObj(raw)) {
      for (const [id, value] of Object.entries(raw)) {
        if (typeof id !== 'string' || !id || id === 'coding') continue;
        const refs = Array.isArray(value) ? value : [value];
        const kept = refs.filter((r) => typeof r === 'string' && /^(?:xai|openai)\//.test(r));
        if (kept.length) next[id] = kept;
      }
    }
    this.roleModels = next;
    return this.roleModels;
  }

  get subscriptionRefs() {
    const refs = this.providerOrder.map((p) => this.models[p]).filter(Boolean);
    for (const extra of Object.values(this.roleModels)) {
      for (const ref of extra) if (!refs.includes(ref)) refs.push(ref);
    }
    return refs;
  }

  /** Subscription refs for one seat. A roleModels entry replaces the gateway default. */
  subscriptionRefsFor(seatId) {
    const override = this.roleModels[seatId];
    if (Array.isArray(override) && override.length) return override;
    return this.providerOrder.map((p) => this.models[p]).filter(Boolean);
  }

  /**
   * Bounded history of subscription refs to persist in the state file.
   * Always retains the currently configured refs without evicting them.
   */
  persistedSubscriptionRefs(state) {
    const all = collectSubscriptionRefs([
      state?.knownSubscriptionRefs,
      writtenSubscriptionRefs(state),
      this.subscriptionRefs,
    ]);
    if (all.length <= MAX_KNOWN_SUBSCRIPTION_REFS) return all;
    const current = new Set(this.subscriptionRefs.map((r) => r.toLowerCase()));
    const keptCurrent = all.filter((r) => current.has(r.toLowerCase()));
    const budget = Math.max(0, MAX_KNOWN_SUBSCRIPTION_REFS - keptCurrent.length);
    const keptHistory = budget
      ? all.filter((r) => !current.has(r.toLowerCase())).slice(-budget)
      : [];
    return [...keptHistory, ...keptCurrent];
  }

  /**
   * Subscription refs recognized when inspecting existing chains: currently configured refs,
   * persisted history, refs recorded in seat `written` entries, and registry defaults.
   * Used only for recognition, never for selecting desired models.
   */
  knownSubscriptionRefs(state) {
    return collectSubscriptionRefs([
      this.subscriptionRefs,
      state?.knownSubscriptionRefs,
      writtenSubscriptionRefs(state),
      Object.values(GATEWAY_DEFAULT_MODELS),
    ]);
  }

  async readOverlay() {
    try {
      const text = await fs.readFile(join(this.overlayDir, 'agents.local.json5'), 'utf8');
      const doc = text.trim() ? parseJson5(text) : {};
      return isObj(doc?.entries) ? doc.entries : {};
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }

  async readBase() {
    try {
      return JSON.parse(await fs.readFile(join(this.baseDir, 'openclaw.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  async readState() {
    try {
      const s = JSON.parse(await fs.readFile(this.statePath, 'utf8'));
      return isObj(s?.seats) ? s : { version: 1, seats: {} };
    } catch {
      return { version: 1, seats: {} };
    }
  }

  async writeState(state) {
    const tmp = `${this.statePath}.${process.pid}.tmp`;
    await fs.writeFile(
      tmp,
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      JSON.stringify(
        { ...state, version: 1, updatedAt: new Date(this.now()).toISOString() },
        null,
        2,
      ) + '\n',
      { mode: 0o640 },
    );
    await fs.rename(tmp, this.statePath);
  }

  /** Overlay seat ids: the reporter reads models.authStatus for these too. */
  async candidateIds(list) {
    if (!this.enabled) return [];
    const entries = await this.readOverlay().catch(() => ({}));
    return (Array.isArray(list?.agents) ? list.agents : [])
      .map((a) => a?.id)
      .filter((id) => typeof id === 'string' && entries[id]);
  }

  /**
   * Each roster seat's model policy, read the way plan treats it and changing nothing:
   *   subscription  takes the signed-in subscription default at the front of its chain,
   *                 including engineering and other ordinary seats
   *   coding        retained for an older report; this reconciler no longer assigns it
   *   tier          an active runtime specialist on its own tier (coding, max or review)
   *   kept          named in keepAsWritten, left as written
   *   pinned        an overlay seat with a chain of its own
   *   unmanaged     not an overlay seat
   * `model` is the seat's effective primary. Null when the reconciler is off.
   */
  async seatPolicies(list) {
    if (!this.enabled) return null;
    const entries = await this.readOverlay().catch(() => ({}));
    const state = await this.readState();
    const knownRefs = this.knownSubscriptionRefs(state);
    const spawn = await readSpawnIndex(this.overlayDir).catch(() => ({}));
    const out = [];
    for (const a of Array.isArray(list?.agents) ? list.agents : []) {
      if (typeof a?.id !== 'string' || !a.id) continue;
      const eff = refsOf(a.model);
      const entry = entries[a.id];
      const spec = spawn[a.id]?.status === 'active' ? spawn[a.id] : null;
      let policy;
      if (!entry) policy = 'unmanaged';
      else if (spec && ['coding', 'max', 'review'].includes(spec.modelTier)) policy = 'tier';
      else if (this.keepAsWritten.has(a.id) && !spec) policy = 'kept';
      else if (this.codingAgents.has(a.id) || entry) {
        const rec = isObj(state.seats[a.id]) ? state.seats[a.id] : {};
        policy = this.resolveKey({
          rec: rec.model,
          own: entry.model,
          eff,
          adoptPureLitellm: true,
          knownSubscriptionRefs: knownRefs,
        })
          ? 'subscription'
          : 'pinned';
      }
      out.push({ agentId: a.id, policy, ...(eff[0] ? { model: eff[0] } : {}) });
    }
    return out;
  }

  /**
   * One key (`model` or `subagents.model`): { base, desiredFor(providers) } or null (not ours).
   * `rec` is the state record for that key, `own` the overlay value (undefined = absent), `eff` the
   * effective refs (agents.list) used for an absent `model`.
   */
  resolveKey({ rec, own, eff, adoptPureLitellm, knownSubscriptionRefs = this.subscriptionRefs }) {
    if (rec && 'written' in rec && sameModel(rec.written, own)) return rec.base;
    if (own === undefined && !adoptPureLitellm) return null;
    const refs = own !== undefined ? refsOf(own) : eff;
    if (!refs.length) return null;
    const shape = chainShape(refs, knownSubscriptionRefs);
    if (!shape) return null;
    if (shape.prefix.length) {
      if (isObj(rec?.base) && Array.isArray(rec.base.refs) && sameRefs(rec.base.refs, shape.tail)) {
        return rec.base;
      }
      return { value: chainValue(shape.tail), refs: shape.tail };
    }
    if (!adoptPureLitellm) return null;
    // LiteLLM only: remember exactly what is written; the chain keeps what the seat actually runs
    // (effective refs, which include inherited default fallbacks), LiteLLM refs only.
    const effLitellm = eff.filter(isLitellm);
    const baseRefs = effLitellm.length && effLitellm[0] === refs[0] ? effLitellm : refs;
    return own === undefined ? { inherit: true, refs: baseRefs } : { value: own, refs: baseRefs };
  }

  /**
   * signedInProviders with removal debounce: a provider in the seat's running chain that this answer does not
   * show stays for dropAfterTicks answers in a row (count kept in rec.missing), unless it is explicitly
   * auth-disabled. Mutates rec.missing.
   */
  debouncedSigned(rec, status, eff, knownSubscriptionRefs = this.subscriptionRefs) {
    const now = this.now();
    const signed = signedInProviders(status, now);
    const dead = deadProviders(status, now);
    const missing = isObj(rec.missing) ? rec.missing : {};
    for (const p of this.providerOrder) {
      const ref = this.models[p];
      const familyPrefix = `${p.toLowerCase()}/`;
      const familySubs = new Set(
        knownSubscriptionRefs
          .filter((r) => typeof r === 'string' && r.toLowerCase().startsWith(familyPrefix))
          .map((r) => r.toLowerCase()),
      );
      if (ref) familySubs.add(ref.toLowerCase());
      const inChain = Boolean(ref) && eff.some((r) => familySubs.has(r.toLowerCase()));
      if (signed.has(p) || !inChain || dead.has(p)) {
        delete missing[p];
        continue;
      }
      const n = (Number.isInteger(missing[p]) ? missing[p] : 0) + 1;
      if (n < this.dropAfterTicks) {
        missing[p] = n;
        signed.add(p);
      } else delete missing[p];
    }
    if (Object.keys(missing).length) rec.missing = missing;
    else delete rec.missing;
    return signed;
  }

  desired(base, providers, seatId) {
    const allowed = new Set(this.subscriptionRefsFor(seatId));
    const subs = [];
    for (const ref of this.subscriptionRefsFor(seatId)) {
      const family = ref.split('/')[0];
      if (providers.includes(family) && allowed.has(ref) && !subs.includes(ref)) subs.push(ref);
    }
    if (!subs.length) return base.inherit ? null : base.value;
    return chainValue(dedupe([...subs, ...base.refs]));
  }

  async toolCounts(ids) {
    const out = new Map();
    if (!ids.length) return out;
    try {
      await this.rpc.session(
        async (call) => {
          for (const id of ids) {
            try {
              const list = await call(
                'sessions.list',
                { agentId: id, limit: 20 },
                { timeoutMs: 15_000 },
              );
              const keys = (Array.isArray(list?.sessions) ? list.sessions : [])
                .map((s) => s?.key)
                .filter((k) => typeof k === 'string' && k.toLowerCase().startsWith(`agent:${id}:`))
                .slice(0, this.toolCountSessions);
              // Highest complete count over recent sessions; a cold session (no MCP tools listed yet) is not a count.
              let best = null;
              for (const key of keys) {
                const res = await call(
                  'tools.effective',
                  { agentId: id, sessionKey: key },
                  { timeoutMs: 30_000 },
                );
                if (mcpIncomplete(res)) continue;
                const n = countEffectiveTools(res);
                if (best === null || n > best) best = n;
              }
              if (best !== null) out.set(id, best);
            } catch (err) {
              log.debug('model-chain tool count unavailable', {
                agentId: id,
                error: String(err.message).slice(0, 120),
              });
            }
          }
        },
        { scopes: [...MODEL_AUTH_SCOPES], lifetimeMs: 30_000 + ids.length * 45_000 },
      );
    } catch (err) {
      log.warn('model-chain tool count read failed', { error: String(err.message).slice(0, 120) });
    }
    return out;
  }

  /**
   * Plan from one status snapshot: { changes, patch, state }. `statuses` maps agentId -> the raw
   * models.authStatus answer (a seat without one is left alone this tick).
   */
  async plan({ list, statuses }) {
    const entries = await this.readOverlay();
    const base = await this.readBase();
    const state = await this.readState();
    const knownRefs = this.knownSubscriptionRefs(state);
    const persistedRefs = this.persistedSubscriptionRefs(state);
    const spawn = await readSpawnIndex(this.overlayDir).catch(() => ({}));
    const agents = (Array.isArray(list?.agents) ? list.agents : []).filter(
      (a) => typeof a?.id === 'string' && entries[a.id],
    );
    const work = [];
    for (const a of agents) {
      const entry = entries[a.id];
      const rec = isObj(state.seats[a.id]) ? state.seats[a.id] : {};
      state.seats[a.id] = rec;
      const st = statuses.get(a.id);
      const eff = refsOf(a.model);
      const subOwn = isObj(entry.subagents) ? entry.subagents.model : undefined;
      const spec = spawn[a.id]?.status === 'active' ? spawn[a.id] : null;
      const stripSubagents = subOwn !== undefined && !spec;
      if (spec?.modelTier === 'coding') {
        delete rec.model;
        delete rec.subagents;
        delete rec.missing;
        const tail = spec.modelTail || this.codingModel;
        if (!isExactCodingModel(entry.model, tail) || !isExactCodingModel(subOwn, tail)) {
          work.push({
            a,
            entry,
            rec,
            eff,
            spawnCoding: true,
            tail,
            signed: new Set(),
            modelBase: null,
            stripSubagents: false,
            subOwn,
          });
        }
        continue;
      }
      if (spec?.modelTier === 'max') {
        const maxModel = spec.laneModel || MAX_TIER_MODEL;
        delete rec.model;
        delete rec.subagents;
        delete rec.missing;
        if (!isExactCodingModel(entry.model, maxModel) || !isExactCodingModel(subOwn, maxModel)) {
          work.push({
            a,
            entry,
            rec,
            eff,
            spawnReview: true,
            reviewModel: maxModel,
            signed: new Set(),
            modelBase: null,
            stripSubagents: false,
            subOwn,
          });
        }
        continue;
      }
      if (spec?.modelTier === 'review') {
        const reviewModel = spec.laneModel || 'litellm/reviewer';
        delete rec.model;
        delete rec.subagents;
        delete rec.missing;
        if (
          !isExactCodingModel(entry.model, reviewModel) ||
          !isExactCodingModel(subOwn, reviewModel)
        ) {
          work.push({
            a,
            entry,
            rec,
            eff,
            spawnReview: true,
            reviewModel,
            signed: new Set(),
            modelBase: null,
            stripSubagents: false,
            subOwn,
          });
        }
        continue;
      }
      // Named planning seats stay as written. A rung this reconciler still owns is restored
      // with no providers (the sign-out path) and the seat record is dropped. An active
      // specialist keeps its own tier path even when the same id is named.
      if (this.keepAsWritten.has(a.id) && !spec) {
        const current = entry.model === undefined ? null : entry.model;
        const owned =
          isObj(rec.model) &&
          'written' in rec.model &&
          sameModel(rec.model.written, current) &&
          isObj(rec.model.base);
        if (owned) {
          work.push({
            a,
            entry,
            rec,
            eff,
            coding: false,
            signed: new Set(),
            modelBase: rec.model.base,
            stripSubagents: false,
            subOwn,
            dropSeatRecord: true,
          });
        }
        continue;
      }
      if (!st) continue;
      const modelBase = this.resolveKey({
        rec: rec.model,
        own: entry.model,
        eff,
        adoptPureLitellm: true,
        knownSubscriptionRefs: knownRefs,
      });
      const spawnSub = spec?.modelTier === 'subscription' || spec?.modelTier === 'plan';
      let subBase = null;
      if (spawnSub) {
        const tail = spec.modelTail || this.codingModel;
        const subEff = refsOf(subOwn);
        subBase = this.resolveKey({
          rec: rec.subagents,
          own: subOwn,
          eff: subEff.length ? subEff : [tail],
          adoptPureLitellm: true,
          knownSubscriptionRefs: knownRefs,
        });
      } else delete rec.subagents;
      if (!modelBase && !stripSubagents && !subBase) continue;
      work.push({
        a,
        entry,
        rec,
        eff,
        coding: false,
        spawnSub,
        subBase,
        signed: modelBase || subBase ? this.debouncedSigned(rec, st, eff, knownRefs) : new Set(),
        modelBase,
        stripSubagents,
        subOwn,
      });
    }
    for (const id of Object.keys(state.seats)) if (!entries[id]) delete state.seats[id];

    // xAI tool cap: count only where xai would be added and no clamp applies.
    const needCount =
      this.xaiToolCap > 0
        ? work
            .filter(
              (w) =>
                w.signed.has('xai') &&
                !hasXaiClamp(base?.tools?.byProvider, this.models.xai) &&
                !hasXaiClamp(w.entry?.tools?.byProvider, this.models.xai),
            )
            .map((w) => w.a.id)
        : [];
    const nowMs = this.now();
    const monitor =
      this.toolCap > 0 && this.toolMonitorSeconds > 0
        ? agents
            .map((a) => a.id)
            .filter(
              (id) =>
                !(this.toolMonitor.get(id)?.checkedAt > nowMs - this.toolMonitorSeconds * 1000),
            )
        : [];
    const counts = await this.toolCounts([...new Set([...needCount, ...monitor])]);
    const alerts = this.recordToolCounts(monitor, counts, nowMs);

    const changes = [];
    const patch = {};
    for (const w of work) {
      let xaiOk = true;
      if (needCount.includes(w.a.id)) {
        const n = counts.get(w.a.id);
        if (Number.isInteger(n)) {
          xaiOk = n <= this.xaiToolCap;
          w.rec.xaiTools = { count: n, allowed: xaiOk, at: new Date(this.now()).toISOString() };
        } else if (typeof w.rec.xaiTools?.allowed === 'boolean') xaiOk = w.rec.xaiTools.allowed;
        else xaiOk = this.xaiWhenToolsUnknown === 'include';
      }
      const providers = this.providerOrder.filter((p) => w.signed.has(p) && (p !== 'xai' || xaiOk));
      const body = {};
      if (w.coding) {
        if (!isExactCodingModel(w.entry.model, this.codingModel)) {
          body.model = this.codingModel;
          changes.push({
            agentId: w.a.id,
            key: 'model',
            from: refsOf(w.entry.model).length ? refsOf(w.entry.model) : w.eff,
            to: [this.codingModel],
            want: this.codingModel,
            prevPrimary: w.eff[0],
          });
        }
      } else if (w.spawnCoding) {
        if (!isExactCodingModel(w.entry.model, w.tail)) {
          body.model = w.tail;
          changes.push({
            agentId: w.a.id,
            key: 'model',
            from: refsOf(w.entry.model).length ? refsOf(w.entry.model) : w.eff,
            to: [w.tail],
            want: w.tail,
            prevPrimary: w.eff[0],
          });
        }
        if (!isExactCodingModel(w.subOwn, w.tail)) {
          body.subagents = {
            ...(isObj(w.entry.subagents) ? w.entry.subagents : {}),
            model: w.tail,
          };
          changes.push({
            agentId: w.a.id,
            key: 'subagents.model',
            from: refsOf(w.subOwn),
            to: [w.tail],
            want: w.tail,
            prevPrimary: w.eff[0],
          });
        }
      } else if (w.spawnReview) {
        if (!isExactCodingModel(w.entry.model, w.reviewModel)) {
          body.model = w.reviewModel;
          changes.push({
            agentId: w.a.id,
            key: 'model',
            from: refsOf(w.entry.model).length ? refsOf(w.entry.model) : w.eff,
            to: [w.reviewModel],
            want: w.reviewModel,
            prevPrimary: w.eff[0],
          });
        }
        if (!isExactCodingModel(w.subOwn, w.reviewModel)) {
          body.subagents = {
            ...(isObj(w.entry.subagents) ? w.entry.subagents : {}),
            model: w.reviewModel,
          };
          changes.push({
            agentId: w.a.id,
            key: 'subagents.model',
            from: refsOf(w.subOwn),
            to: [w.reviewModel],
            want: w.reviewModel,
            prevPrimary: w.eff[0],
          });
        }
      } else if (w.modelBase) {
        const want = this.desired(w.modelBase, providers, w.a.id);
        // An entry without `model` that already runs the desired chain (the hub: agents.defaults.model carries
        // it) stays without one: nothing to write.
        const inheritedAlready =
          w.entry.model === undefined && want !== null && sameRefs(refsOf(want), w.eff);
        if (!sameModel(want, w.entry.model) && !inheritedAlready) {
          body.model = want;
          changes.push({
            agentId: w.a.id,
            key: 'model',
            from: refsOf(w.entry.model).length ? refsOf(w.entry.model) : w.eff,
            to: want === null ? ['(inherit)'] : refsOf(want),
            want,
            prevPrimary: w.eff[0],
          });
          // written: null = the entry has no `model` (inherit); JSON keeps it across restarts.
          w.rec.model = { base: w.modelBase, written: want };
        } else {
          w.rec.model = {
            base: w.modelBase,
            written: w.entry.model === undefined ? null : w.entry.model,
          };
        }
      }
      if (w.spawnSub && w.subBase) {
        const chained = this.desired(w.subBase, providers, w.a.id);
        const subWant =
          chained == null
            ? w.subBase.inherit
              ? chainValue(w.subBase.refs)
              : w.subBase.value
            : chained;
        const subHave = isObj(w.entry.subagents) ? w.entry.subagents.model : undefined;
        if (subWant !== null && !sameModel(subWant, subHave)) {
          body.subagents = {
            ...(isObj(w.entry.subagents) ? w.entry.subagents : {}),
            model: subWant,
          };
          changes.push({
            agentId: w.a.id,
            key: 'subagents.model',
            from: refsOf(subHave),
            to: refsOf(subWant),
            want: subWant,
            prevPrimary: w.eff[0],
          });
          w.rec.subagents = { base: w.subBase, written: subWant };
        } else if (subWant !== null) {
          w.rec.subagents = { base: w.subBase, written: subHave === undefined ? null : subHave };
        }
      }
      if (!w.coding && !w.spawnCoding && !w.spawnReview && !w.spawnSub && !w.dropSeatRecord) {
        const spawnWant = w.modelBase ? this.desired(w.modelBase, providers, w.a.id) : null;
        const lead = spawnWant && refsOf(spawnWant).some((r) => !isLitellm(r));
        if (lead && !sameModel(spawnWant, w.subOwn)) {
          body.subagents = {
            ...(isObj(w.entry.subagents) ? w.entry.subagents : {}),
            model: spawnWant,
          };
          changes.push({
            agentId: w.a.id,
            key: 'subagents.model',
            from: refsOf(w.subOwn),
            to: refsOf(spawnWant),
            want: spawnWant,
            prevPrimary: w.eff[0],
          });
        } else if (!lead && w.stripSubagents) {
          body.subagents = subagentsWithoutModel(w.entry.subagents);
          changes.push({
            agentId: w.a.id,
            key: 'subagents.model',
            from: refsOf(w.subOwn),
            to: ['(chart default)'],
          });
        }
      }
      if (w.dropSeatRecord) delete state.seats[w.a.id];
      if (Object.keys(body).length) patch[w.a.id] = body;
    }
    for (const [id, rec] of Object.entries(state.seats))
      if (!isObj(rec) || !Object.keys(rec).length) delete state.seats[id];
    if (persistedRefs.length) state.knownSubscriptionRefs = persistedRefs;
    else delete state.knownSubscriptionRefs;
    return { changes, patch, state, alerts, knownRefs };
  }

  /** Tool-cap monitor bookkeeping; returns the seats that just went over toolCap. */
  recordToolCounts(checked, counts, nowMs) {
    const alerts = [];
    for (const id of checked) {
      const prev = this.toolMonitor.get(id);
      const n = counts.get(id);
      if (!Number.isInteger(n)) {
        this.toolMonitor.set(id, {
          count: prev?.count ?? null,
          over: prev?.over ?? false,
          checkedAt: nowMs,
        });
        continue;
      }
      const over = n > this.toolCap;
      if (over && !prev?.over) alerts.push({ agentId: id, count: n, cap: this.toolCap });
      if (!over && prev?.over)
        log.info('model-chain seat back under the tool cap', {
          agentId: id,
          count: n,
          cap: this.toolCap,
        });
      this.toolMonitor.set(id, { count: n, over, checkedAt: nowMs });
    }
    return alerts;
  }

  /** Never throws. Returns { status: 'noop'|'applied'|'deferred'|'failed'|'disabled', changes? }. */
  reconcile(snapshot) {
    const run = this.queue.then(() => this.reconcileNow(snapshot));
    this.queue = run.catch(() => {});
    return run;
  }

  async reconcileNow(snapshot) {
    const at = new Date(this.now()).toISOString();
    const done = (r) => {
      this.last = {
        at,
        ...r,
        changes: r.changes?.map(({ agentId, key, from, to }) => ({ agentId, key, from, to })),
      };
      return this.last;
    };
    if (!this.enabled) return done({ status: 'disabled' });
    let planned;
    try {
      planned = await this.plan(snapshot);
    } catch (err) {
      log.warn('model-chain plan failed', { error: String(err.message).slice(0, 160) });
      return done({ status: 'failed', error: 'plan failed' });
    }
    const { changes, patch, state, alerts = [], knownRefs = this.subscriptionRefs } = planned;
    for (const a of alerts) {
      log.warn('model-chain seat over the tool cap', a);
      await this.audit('sidecar.tools.over-cap', a);
    }
    if (!changes.length) {
      this.deferrals = 0;
      await this.saveIfChanged(state);
      return done({ status: 'noop' });
    }
    if (this.gateway?.waitForIdle) {
      const gate = await this.gateway.waitForIdle({
        idleWaitSeconds: this.idleWaitSeconds,
        pollMs: this.idlePollMs,
        sleep: this.sleep,
        now: this.now,
      });
      const reason = modelChainBusyReason(gate);
      if (reason) {
        const agents = [...new Set(changes.map((c) => c.agentId))];
        if (this.deferrals < this.maxDeferrals) {
          this.deferrals++;
          log.info('model-chain change deferred: gateway busy', {
            reason,
            agents,
            deferrals: this.deferrals,
            activeKeys: gate.activity?.activeKeys || [],
          });
          return done({ status: 'deferred', changes, reason });
        }
        // A model change is a hot reload: running turns keep their model. Never wait forever on a live session.
        log.info('model-chain applying while busy (hot reload)', {
          reason,
          agents,
          deferrals: this.deferrals,
        });
      }
    }
    try {
      await applyOverlayPatch({
        overlayDir: this.overlayDir,
        file: 'agents.local.json5',
        patch: { entries: patch },
        op: 'merge',
        baseConfig: await this.readBase(),
        packKeys: ['subagents'],
      });
    } catch (err) {
      log.warn('model-chain overlay write failed', { error: String(err.message).slice(0, 160) });
      return done({ status: 'failed', error: 'overlay write failed', changes });
    }
    const list = await this.waitReload(
      changes.filter((c) => c.key === 'model'),
      knownRefs,
    );
    if (!list) {
      const rb = await rollbackOverlay({
        overlayDir: this.overlayDir,
        file: 'agents.local.json5',
      }).catch((err) => ({ rolledBack: false, reason: err.message }));
      log.warn('model-chain change not reloaded; previous overlay restored', {
        agents: [...new Set(changes.map((c) => c.agentId))],
        rolledBack: rb.rolledBack,
      });
      await this.audit('sidecar.model-chain.not-reloaded', {
        changes: changes.map(({ agentId, key, to }) => ({ agentId, key, to })),
        rolledBack: rb.rolledBack,
      });
      return done({
        status: 'failed',
        error: 'gateway did not reload the chain; previous overlay restored',
        changes,
      });
    }
    this.deferrals = 0;
    await this.writeState(state);
    for (const c of changes)
      log.info('model-chain applied', { agentId: c.agentId, key: c.key, from: c.from, to: c.to });
    await this.audit('sidecar.model-chain.applied', {
      changes: changes.map(({ agentId, key, from, to }) => ({ agentId, key, from, to })),
    });
    return done({ status: 'applied', changes, list });
  }

  async saveIfChanged(state) {
    const before = await this.readState();
    const beforeRefs = Array.isArray(before.knownSubscriptionRefs)
      ? before.knownSubscriptionRefs
      : [];
    const stateRefs = Array.isArray(state.knownSubscriptionRefs) ? state.knownSubscriptionRefs : [];
    if (
      canonDeep(before.seats) === canonDeep(state.seats) &&
      canonDeep(beforeRefs) === canonDeep(stateRefs)
    )
      return;
    if (
      !Object.keys(state.seats).length &&
      !Object.keys(before.seats).length &&
      !beforeRefs.length &&
      stateRefs.every((r) => typeof r === 'string' && REGISTRY_DEFAULT_REFS.has(r.toLowerCase()))
    )
      return;
    await this.writeState(state).catch((err) =>
      log.warn('model-chain state write failed', { error: err.message }),
    );
  }

  async audit(event, data) {
    if (!this.controlApi?.enabled) return;
    await this.controlApi.postAudit(event, data, 'model-chain').catch(() => {});
  }

  /** agents.list once every changed seat shows its new chain, else null after the window. */
  async waitReload(modelChanges, knownSubscriptionRefs = this.subscriptionRefs) {
    const deadline = this.now() + this.reloadWaitSeconds * 1000;
    const knownSubs = new Set(knownSubscriptionRefs.map((r) => r.toLowerCase()));
    for (;;) {
      try {
        const list = await this.rpc.session(
          (call) => call('agents.list', {}, { timeoutMs: 15_000 }),
          { scopes: [...MODEL_AUTH_SCOPES], lifetimeMs: 30_000 },
        );
        const byId = new Map(
          (Array.isArray(list?.agents) ? list.agents : []).map((a) => [a.id, a]),
        );
        const ok = modelChanges.every((c) => {
          const effRefs = refsOf(byId.get(c.agentId)?.model);
          if (c.want === null)
            return (
              effRefs[0] !== c.prevPrimary || !knownSubs.has(String(effRefs[0] || '').toLowerCase())
            );
          const wantRefs = refsOf(c.want);
          if (typeof c.want === 'string') return effRefs[0] === wantRefs[0];
          return effRefs.length === wantRefs.length && effRefs.every((r, i) => r === wantRefs[i]);
        });
        if (ok) return list;
      } catch {
        /* reloading: retry */
      }
      if (this.now() >= deadline) return null;
      await this.sleep(this.reloadPollMs);
    }
  }
}

function canonDeep(v) {
  if (Array.isArray(v)) return `[${v.map(canonDeep).join(',')}]`;
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .filter((k) => k !== 'at')
      .map((k) => `${JSON.stringify(k)}:${canonDeep(v[k])}`)
      .join(',')}}`;
  return JSON.stringify(v ?? null);
}
