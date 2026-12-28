// Subscription model probe (docs/plan/openai-subscription-model-probe-plan.md OP01). One bounded,
// tool-less, no-deliver turn through the gateway's own `agent` RPC (GatewayRpc.runTurn, the same
// machinery run-turn uses), on the provider's *configured* subscription model applied as a
// run-scoped override exactly as run-turn applies its budget-lane pin. The probe pins nothing and
// writes nothing to the overlay, the pack or the catalog: without a fresh `served` outcome the
// model is never proven, and the chain reconciler gate that consumes the record is OP02.
//
// Outcome: `served` (the turn completed on the subscription model), `served-on-fallback` (it
// completed, but a different model served — the session-pin-fallback patch walks the agent's
// configured ladder after the requested model, so a completed turn is not proof), or
// `failed:<reason>` with the reason from auth / billing / rate_limit / timeout / rpc. The record is
// { outcome, at, latencyMs }; the only free text it can carry is a sidecar-authored note (the
// deadline line). The gateway's reply and error text is read for classification and dropped: no
// reply text, account email, URL, token or secret ever leaves this module.
//
// Sessions are their own keys, `agent:<agentId>:model-auth-probe:<segment>`, never delivered
// anywhere; the idempotency key is `model-auth-probe-<segment>` where the segment is the
// originating directive id for on-demand probes and a sidecar-minted id for automatic ones.

import { randomUUID } from 'node:crypto';
import { log } from './log.js';
import { MODEL_REF_RE, PROVIDERS, scrub } from './modelauth.js';

// ~10 tokens, fixed: no tool call is asked for and none may happen.
export const PROBE_PROMPT = 'Reply with the single word: ready. Do not call any tools.';
export const PROBE_SESSION_TAG = 'model-auth-probe';
// The gateway agent RPC persona id charset (handlers.js): the segment must survive it verbatim.
const SEGMENT_SAFE_RE = /[^A-Za-z0-9._@+-]/g;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** Probe session key `agent:<agentId>:model-auth-probe:<segment>` (segment sanitized, bounded). */
export function probeSessionKey(agentId, segment) {
  const agent = String(agentId || '');
  const seg = String(segment || '')
    .replace(SEGMENT_SAFE_RE, '')
    .slice(0, 80);
  if (!AGENT_ID_RE.test(agent) || !seg)
    throw new Error('probe session needs a valid agentId and segment');
  return `agent:${agent}:${PROBE_SESSION_TAG}:${seg}`;
}

/**
 * The model that actually served the turn, from the OP04 stamp
 * `result.meta.agentMeta.axleServed.model`, or null when that stamp is absent.
 * A requested model echoed on `agentMeta.model` is not attribution: a missing stamp
 * stays unknown so a fallback cannot certify a dead subscription.
 */
export function servingModelOf(result) {
  const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
  const agentMeta = meta.agentMeta && typeof meta.agentMeta === 'object' ? meta.agentMeta : {};
  const stamped =
    agentMeta.axleServed && typeof agentMeta.axleServed === 'object' ? agentMeta.axleServed : null;
  const model = typeof stamped?.model === 'string' ? stamped.model.trim() : '';
  if (model && model.length <= 200) return model;
  return null;
}

/** True when `served` names the same model as the requested override (bare ids compare on the id part). */
export function sameModel(requested, served) {
  const want = String(requested || '').toLowerCase();
  const got = String(served || '').toLowerCase();
  if (!want || !got) return false;
  if (got === want) return true;
  const idOf = (ref) => ref.slice(ref.indexOf('/') + 1);
  return idOf(got) === idOf(want);
}

// Failure classification, aligned with the gateway's own failover reasons (xai-usage-failover:
// auth, rate_limit, billing) so a probe outcome means what the gateway meant. Auth and billing are
// hard evidence (the plan drops the rung at once); a rolling usage window is rate_limit.
const FAILURE_PATTERNS = [
  [
    'auth',
    /^auth(entication|orization)?[ _-]*$|\b401\b|unauthorized|invalidated oauth|revoked|not authenticated|auth(enticat|oriz)(ion|e)? (failed|required|error)|missing scope/i,
  ],
  [
    'billing',
    /\bbilling\b|payment required|subscription (required|inactive|expired|plan)|insufficient (credits|funds)|card (declined|expired)/i,
  ],
  [
    'rate_limit',
    /rate.?limit|too many requests|\b429\b|usage (window|resets|quota)|used all the [a-z ]*usage|quota (exceeded|window)|throttl|overloaded|at capacity/i,
  ],
  ['timeout', /timeout|timed out|deadline/i],
];

/** 'auth' | 'billing' | 'rate_limit' | 'timeout' | null for text that names none of them. */
export function classifyFailureReason(text) {
  const s = String(text ?? '');
  if (!s) return null;
  for (const [reason, re] of FAILURE_PATTERNS) if (re.test(s)) return reason;
  return null;
}

/** The failure reason of a rejected gateway call (code first, then message); 'rpc' when neither names one. */
export function classifyRpcFailure(err) {
  return classifyFailureReason(err?.code) || classifyFailureReason(err?.message) || 'rpc';
}

/**
 * One bounded probe turn. Returns the scrubbed probe record: { outcome, at, latencyMs, sessionKey,
 * model, runId?, servedModel?, note?, aborted? }. The reply text is never read, so it can never
 * leave. `out.deadline` (GatewayRpc.runTurn) means the sidecar deadline passed and the run was
 * aborted with `chat.abort`.
 */
export async function runModelProbe({
  rpc,
  agentId,
  model,
  segment,
  timeoutSeconds = 120,
  graceSeconds = 30,
  now = Date.now,
} = {}) {
  const started = now();
  const at = new Date(started).toISOString();
  const sessionKey = probeSessionKey(agentId, segment);
  const base = { at, sessionKey, model };
  if (!rpc?.enabled || typeof rpc.runTurn !== 'function')
    return { outcome: 'failed:rpc', ...base, latencyMs: 0, note: 'gateway rpc not configured' };
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0)
    throw new Error('timeoutSeconds must be positive');
  const params = {
    message: PROBE_PROMPT,
    agentId,
    sessionKey,
    model,
    timeout: timeoutSeconds,
    deliver: false,
    disableMessageTool: true,
    idempotencyKey: `model-auth-probe-${String(segment).replace(SEGMENT_SAFE_RE, '').slice(0, 80)}`,
  };
  let out;
  try {
    out = await rpc.runTurn({ params, waitMs: (timeoutSeconds + graceSeconds) * 1000 });
  } catch (err) {
    return {
      outcome: `failed:${classifyRpcFailure(err)}`,
      ...base,
      latencyMs: now() - started,
      runId: err.accepted?.runId ?? null,
    };
  }
  const latencyMs = now() - started;
  if (out.deadline) {
    return {
      outcome: 'failed:timeout',
      ...base,
      latencyMs,
      runId: out.accepted?.runId ?? null,
      aborted: out.abort?.ok === true,
      note: `turn aborted at the deadline (${timeoutSeconds}s + ${graceSeconds}s grace)`,
    };
  }
  const f = out.payload || {};
  const runId = f.runId ?? out.accepted?.runId ?? null;
  if (f.status === 'ok') {
    const served = servingModelOf(f.result);
    // OP04: a missing axleServed stamp stays unknown. A present stamp that names a
    // different model is served-on-fallback. Only an exact match is served.
    const outcome = !served
      ? 'unknown'
      : sameModel(model, served)
        ? 'served'
        : 'served-on-fallback';
    return { outcome, ...base, latencyMs, runId, ...(served ? { servedModel: served } : {}) };
  }
  // The gateway's own summary/error text is classified but never echoed: it can carry quota text,
  // account identity or worse, and the outcome already names the reason. `note` is reserved for
  // sidecar-authored strings only.
  if (f.status === 'timeout') return { outcome: 'failed:timeout', ...base, latencyMs, runId };
  const reason =
    classifyFailureReason(`${f.stopReason ?? ''} ${f.summary ?? ''} ${f.error ?? ''}`) || 'rpc';
  return { outcome: `failed:${reason}`, ...base, latencyMs, runId };
}

/**
 * The probe runner the model-auth lane drives. Holds the bounded per-provider record
 * ({ outcome, at, latencyMs } — the shape the chain state file keeps from OP02 on) and the
 * automatic path: plan trigger 1, one probe right after a successful openai sign-in, floored by
 * minIntervalSeconds between probes and skipped while a fresh `served` record exists. The
 * validity-window refresh on the reporter tick (plan trigger 2) lands with the reconciler gate
 * (OP02), which is what consumes freshness.
 */
export class ModelProbeRunner {
  constructor({
    rpc,
    models = {},
    enabled = true,
    timeoutSeconds = 120,
    graceSeconds = 30,
    minIntervalSeconds = 3600,
    validityHours = 12,
    now = Date.now,
    runProbe = runModelProbe,
  } = {}) {
    this.rpc = rpc;
    this.models = models && typeof models === 'object' ? models : {};
    this.configEnabled = enabled !== false;
    this.timeoutSeconds = timeoutSeconds;
    this.graceSeconds = graceSeconds;
    this.minIntervalSeconds = minIntervalSeconds;
    this.validityHours = validityHours;
    this.now = now;
    this.runProbe = runProbe;
    this.records = new Map();
    this.lastProbeAt = new Map();
    this._defaultAgent = undefined;
  }

  get enabled() {
    return (
      this.configEnabled && Boolean(this.rpc?.enabled && typeof this.rpc.runTurn === 'function')
    );
  }

  /** The provider's configured subscription model ref (AXLE_SUBSCRIPTION_MODEL_*), or null. */
  modelFor(provider) {
    if (!PROVIDERS.includes(provider)) return null;
    const m = this.models?.[provider];
    return typeof m === 'string' && MODEL_REF_RE.test(m) ? m : null;
  }

  /** The last bounded record for the provider (a copy), or null. */
  recordFor(provider) {
    const r = this.records.get(provider);
    return r ? { ...r } : null;
  }

  /** True while the provider's last probe is a `served` younger than validityHours. */
  freshServed(provider) {
    const r = this.records.get(provider);
    return Boolean(
      r && r.outcome === 'served' && this.now() - Date.parse(r.at) < this.validityHours * 3600_000,
    );
  }

  /** True while the last probe of the provider is younger than minIntervalSeconds. */
  withinMinInterval(provider) {
    const last = this.lastProbeAt.get(provider);
    return Boolean(last && this.now() - last < this.minIntervalSeconds * 1000);
  }

  /** The gateway's default agent for probes that do not name one (agents.list, cached, 'main' fallback). */
  async resolveAgentId() {
    if (this._defaultAgent !== undefined) return this._defaultAgent;
    try {
      const list = await this.rpc.session(
        (call) => call('agents.list', {}, { timeoutMs: 10_000 }),
        { lifetimeMs: 15_000 },
      );
      this._defaultAgent =
        typeof list?.defaultId === 'string' && list.defaultId ? list.defaultId : 'main';
    } catch {
      this._defaultAgent = 'main';
    }
    return this._defaultAgent;
  }

  /**
   * Run one probe and keep the record. `segment` is the idempotency segment: the originating
   * directive id on demand, a sidecar-minted id for automatic probes. Throws only before the turn
   * starts (no model configured, bad agent); once the turn runs, failures are outcomes.
   */
  async run(provider, { agentId = null, segment = null } = {}) {
    if (!PROVIDERS.includes(provider)) throw new Error(`unsupported provider ${provider}`);
    const model = this.modelFor(provider);
    if (!model) throw new Error(`no subscription model configured for ${provider}`);
    const agent = agentId || (await this.resolveAgentId());
    const seg = segment || randomUUID();
    const record = await this.runProbe({
      rpc: this.rpc,
      agentId: agent,
      model,
      segment: seg,
      timeoutSeconds: this.timeoutSeconds,
      graceSeconds: this.graceSeconds,
      now: this.now,
    });
    this.records.set(provider, {
      outcome: record.outcome,
      at: record.at,
      latencyMs: record.latencyMs,
      ...(record.servedModel ? { servedModel: record.servedModel } : {}),
    });
    this.lastProbeAt.set(provider, this.now());
    log.info('model-auth probe', {
      provider,
      outcome: record.outcome,
      latencyMs: record.latencyMs,
      agentId: agent,
      sessionKey: record.sessionKey,
    });
    return record;
  }

  /**
   * Plan trigger 1: one probe after a successful openai sign-in, before the reporter tick that
   * would otherwise reconcile the rung in. Never throws: a probe that cannot run is logged and the
   * sign-in result stands on its own. xAI keeps its tool-cap gate (MS10) and does not auto-probe.
   */
  async afterLogin(provider, agentId) {
    if (!this.enabled || provider !== 'openai') return null;
    if (this.withinMinInterval(provider) || this.freshServed(provider)) return null;
    try {
      return await this.run(provider, { agentId });
    } catch (err) {
      log.warn('model-auth probe could not run after sign-in', {
        provider,
        error: scrub(err.message),
      });
      return null;
    }
  }
}
