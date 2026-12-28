// Model-auth lane (Model sign-ins, card MS02). Subscription model sign-ins (xAI SuperGrok OAuth,
// OpenAI ChatGPT/Codex device code) are driven from the hub through a second directive lane:
// ConfigMap axle-directives annotation `axle.dev/model-auth-directive`, polled by its own
// DirectiveLoop so a 15-minute sign-in never blocks restart/diagnostic directives on the serial
// lane, and vice versa. At most one model-auth directive runs at a time (the loop is serial).
//
// Login drives the gateway's own wizard over one long-lived operator.admin WebSocket session
// (OpenClaw 2026.9.5 binds the login session to that connection; closing it cancels the login):
//   models.authLogin {sessionId, agentId, authChoice} -> {sessionId, done:false, status:"running"}
//   wizard.next {sessionId, answer?:{stepId, value?}} -> {done, step?, status?, error?}  (long-poll)
//   wizard.cancel {sessionId} -> {status, error?}
// The device code (a `progress` step with `deviceCode` and `externalUrl`) goes to the Control API
// as directive progress for the hub sign-in dialog. Tokens never leave the gateway auth store; the
// code, the verification URL and the account email are never logged.
//
// The status reporter PUTs every subscription-capable agent's `models.authStatus` to the Control
// API on an interval and after each lane directive.
//
// Subscription default-model picker (C90.1): each reported provider also carries, for the Pulse Integrations
// tab, `models` (the model ids the signed-in subscription exposes), `gatewayModels` (the ids the running
// gateway image can serve for that family, from `models.list`) and `defaultModel` (the fleet's
// AXLE_SUBSCRIPTION_MODEL_* value). The subscription list is the authStatus entry's own model list when the
// gateway attaches one. Current OpenClaw authStatus does not: a healthy OAuth read still has no `models`
// array, while `models.list` marks each row `available`. Those `available: true` rows are the catalogue.
// A list with no availability fact stays `{error:'not-readable'}`; the image catalog is never copied in.
// The sidecar never calls the provider. A list that cannot be read disables the picker.

import { randomUUID } from 'node:crypto';
import { DirectiveLoop, parseDirective } from './directives.js';
import { probeFamilies } from './egressprobe.js';
import { log } from './log.js';
import { ModelProbeRunner } from './modelprobe.js';
import { GATEWAY_AUTH_CHOICES, GATEWAY_PROVIDERS, GATEWAY_VERIFY_HOSTS } from './modelproviders.js';

export const MODEL_AUTH_MANIFEST = Object.freeze([
  'model-auth-login',
  'model-auth-logout',
  'model-auth-refresh',
  'model-auth-clear-cooldown',
  'model-auth-probe',
]);
export const AUTH_CHOICES = GATEWAY_AUTH_CHOICES;
export const PROVIDERS = GATEWAY_PROVIDERS;
// Saved profile ids look like `openai:ada@example.com` or `openai-codex:ada@example.com`. The prefix is the
// provider id; the family (openai / xai) is what the logout directive names. Emails in ids are not logged.
export const MAX_LOGOUT_PROFILES = 16;
export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}:[A-Za-z0-9._%+@-]{1,200}$/;
// The gateway returns account identity (email) only to operator.admin; models.authLogin and the
// wizard need it anyway. operator.admin authorizes every method (method-scopes).
export const MODEL_AUTH_SCOPES = Object.freeze(['operator.admin']);
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_RE = /\b(?:https?|wss?):\/\/\S+/gi;
const MAX_STATUS_BYTES = 30 * 1024;
const MAX_SEATS = 64;
const SEAT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
// The Control API accepts a verification URL only on these hosts (and subdomains), https only.
const VERIFY_HOSTS = GATEWAY_VERIFY_HOSTS;

/** https URL on openai.com / chatgpt.com / x.ai (or a subdomain), else undefined. */
export function trustedVerificationUrl(value) {
  if (typeof value !== 'string' || value.length > 1024) return undefined;
  let u;
  try {
    u = new URL(value);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return undefined;
  const host = u.hostname.toLowerCase();
  return VERIFY_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? u.toString() : undefined;
}

/** Text safe for logs and results: known secrets, URLs and emails removed, one line, bounded. */
export function scrub(text, secrets = []) {
  let s = String(text ?? '');
  for (const v of secrets)
    if (typeof v === 'string' && v.length >= 3) s = s.split(v).join('[redacted]');
  return s
    .replace(URL_RE, '[url]')
    .replace(EMAIL_RE, '[email]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** 'openai' | 'xai' | null for a provider id or a model ref's provider part (openai-codex -> openai). */
export function providerFamily(id) {
  const p = String(id || '').toLowerCase();
  for (const f of PROVIDERS) if (p === f || p.startsWith(`${f}-`)) return f;
  return null;
}

/** True when a profile id's provider prefix is in `provider`'s family (`openai-codex:` belongs to openai). */
export function profileBelongsToProvider(profileId, provider) {
  const id = String(profileId || '');
  const colon = id.indexOf(':');
  if (colon <= 0) return false;
  return providerFamily(id.slice(0, colon)) === provider;
}

/**
 * Logout directive params. `profileIds` null means every removable sign-in for the provider (unchanged).
 * A list must be non-empty, unique, and each id must belong to `provider`. Existence is checked against
 * `models.authStatus` before anything is removed. `agentId` `*` is every agent from `agents.list`.
 */
export function normalizeLogoutRequest(params) {
  const rawAgent = params?.agentId;
  const agentId =
    rawAgent === '*'
      ? '*'
      : typeof rawAgent === 'string' && AGENT_ID_RE.test(rawAgent)
        ? rawAgent
        : null;
  if (!agentId) return { error: 'invalid agentId' };
  if (!PROVIDERS.includes(params?.provider)) return { error: 'unsupported provider' };
  const provider = params.provider;
  if (params?.profileIds === undefined) return { agentId, provider, profileIds: null };
  const raw = params.profileIds;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LOGOUT_PROFILES)
    return { error: 'invalid profileIds' };
  const profileIds = [];
  const seen = new Set();
  for (const id of raw) {
    if (
      typeof id !== 'string' ||
      !PROFILE_ID_RE.test(id) ||
      !profileBelongsToProvider(id, provider) ||
      seen.has(id)
    )
      return { error: 'invalid profileIds' };
    seen.add(id);
    profileIds.push(id);
  }
  return { agentId, provider, profileIds };
}

/** Removable sign-in profiles (oauth/token, logout supported, not external). API keys stay. */
function removableProfileIds(prov) {
  return (prov?.profiles || [])
    .filter(
      (p) =>
        (p?.type === 'oauth' || p?.type === 'token') &&
        p.logoutSupported === true &&
        !p.externallyManaged &&
        typeof p.profileId === 'string',
    )
    .map((p) => p.profileId);
}

/**
 * Logout calls for one agent's authStatus. `requested` null keeps every removable profile for the provider.
 * Otherwise only requested ids that are removable on this agent are planned; `found` is those ids.
 */
export function logoutPlansForAgent(status, provider, requested) {
  const plans = [];
  const found = [];
  const providers = (Array.isArray(status?.providers) ? status.providers : []).filter(
    (p) => providerFamily(p?.provider) === provider || providerFamily(p?.authProvider) === provider,
  );
  for (const prov of providers) {
    const removable = removableProfileIds(prov);
    const ids = requested ? requested.filter((id) => removable.includes(id)) : removable;
    for (const id of ids) if (!found.includes(id)) found.push(id);
    if (ids.length) plans.push({ provider: prov.provider, profileIds: ids });
  }
  return { plans, found };
}

function isoFrom(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v).toISOString();
  if (typeof v === 'string' && v && Number.isFinite(Date.parse(v)))
    return new Date(Date.parse(v)).toISOString();
  return undefined;
}

function cleanHealth(h) {
  if (!h || typeof h !== 'object') return null;
  const out = {};
  if (typeof h.cooldownUntil === 'number' && Number.isFinite(h.cooldownUntil))
    out.cooldownUntil = h.cooldownUntil;
  if (typeof h.disabledUntil === 'number' && Number.isFinite(h.disabledUntil))
    out.disabledUntil = h.disabledUntil;
  if (typeof h.disabledReason === 'string' && h.disabledReason)
    out.disabledReason = h.disabledReason.slice(0, 64);
  return Object.keys(out).length ? out : null;
}

// A provider is usable when any of its profiles is: report health only when every profile has a
// window, and then the profile that frees up first.
function providerHealth(profiles) {
  const hs = profiles.map((p) => cleanHealth(p?.health));
  if (!hs.length || hs.some((h) => !h)) return null;
  const until = (h) => Math.max(h.cooldownUntil || 0, h.disabledUntil || 0);
  return hs.reduce((best, h) => (until(h) < until(best) ? h : best));
}

/** One models.authStatus provider entry -> the contract's PUT provider shape. */
export function mapProviderStatus(prov) {
  const profiles = Array.isArray(prov?.profiles) ? prov.profiles : [];
  const sub = profiles.filter((p) => p?.type === 'oauth' || p?.type === 'token');
  const relevant = sub.length ? sub : profiles;
  const out = { provider: String(prov?.provider || ''), status: String(prov?.status || 'unknown') };
  const reason =
    relevant.find((p) => p?.reasonCode && p.status !== 'ok')?.reasonCode ??
    relevant.find((p) => p?.reasonCode)?.reasonCode;
  if (reason) out.reasonCode = String(reason).slice(0, 64);
  const expiresAt = isoFrom(prov?.expiry?.at);
  if (expiresAt) out.expiresAt = expiresAt;
  const health = providerHealth(relevant);
  if (health) out.health = health;
  const email =
    prov?.usage?.accountEmail ||
    relevant.find((p) => typeof p?.email === 'string' && p.email)?.email;
  if (typeof email === 'string' && email) out.accountEmail = email.slice(0, 254);
  if (prov?.usage && typeof prov.usage === 'object') {
    const u = {};
    if (prov.usage.plan !== undefined && prov.usage.plan !== null)
      u.plan = typeof prov.usage.plan === 'string' ? prov.usage.plan.slice(0, 64) : prov.usage.plan;
    if (Array.isArray(prov.usage.windows)) u.windows = prov.usage.windows.slice(0, 8);
    if (Object.keys(u).length) out.usage = u;
  }
  const recorded = aggregateUsageRecord(relevant);
  if (recorded) out.usage = mergeRecordedUsage(out.usage, recorded);
  return out;
}

function finiteNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Max, not sum: the same shared profile is reported on every agent that can see it. */
function aggregateUsageRecord(profiles) {
  const tokens = new Map();
  const windows = [];
  let fallbacks = 0;
  let plan = null;
  let exhausted = false;
  let any = false;
  for (const p of profiles) {
    const rec = p?.usageRecord;
    if (!rec || typeof rec !== 'object') continue;
    any = true;
    const fb = finiteNum(rec.fallbacks);
    if (fb !== null && fb >= 0) fallbacks = Math.max(fallbacks, Math.floor(fb));
    if (!plan && typeof rec.plan === 'string' && rec.plan.trim())
      plan = rec.plan.trim().slice(0, 80);
    if (rec.exhausted === true) exhausted = true;
    if (Array.isArray(rec.tokensByAgent)) {
      for (const row of rec.tokensByAgent) {
        if (!row || typeof row.agentId !== 'string' || !AGENT_ID_RE.test(row.agentId)) continue;
        const prev = tokens.get(row.agentId) || {
          agentId: row.agentId,
          prompt: 0,
          completion: 0,
          total: 0,
        };
        prev.prompt = Math.max(prev.prompt, Math.max(0, Math.floor(finiteNum(row.prompt) ?? 0)));
        prev.completion = Math.max(
          prev.completion,
          Math.max(0, Math.floor(finiteNum(row.completion) ?? 0)),
        );
        prev.total = Math.max(prev.total, Math.max(0, Math.floor(finiteNum(row.total) ?? 0)));
        tokens.set(row.agentId, prev);
      }
    }
    if (Array.isArray(rec.windows)) windows.push(...rec.windows);
  }
  if (!any) return null;
  return { fallbacks, plan, exhausted, tokens: [...tokens.values()].slice(0, 32), windows };
}

function windowLabel(w) {
  return String(w?.label || 'window').slice(0, 24);
}

function mergeWindows(current, incoming) {
  const byLabel = new Map();
  for (const w of [...(current || []), ...(incoming || [])]) {
    if (!w || typeof w !== 'object' || finiteNum(w.usedPercent) === null) continue;
    const label = windowLabel(w);
    const prev = byLabel.get(label);
    if (!prev || w.usedPercent >= prev.usedPercent) byLabel.set(label, { ...prev, ...w, label });
  }
  return [...byLabel.values()].slice(0, 8);
}

function mergeRecordedUsage(existing, recorded) {
  const out = existing && typeof existing === 'object' ? { ...existing } : {};
  if (!out.plan && recorded.plan) out.plan = recorded.plan;
  const windows = mergeWindows(out.windows, recorded.windows);
  if (windows.length) out.windows = windows;
  if (recorded.tokens.length) out.tokensByAgent = recorded.tokens;
  out.fallbacks = recorded.fallbacks;
  if (recorded.exhausted) out.exhausted = true;
  return out;
}

// ---------------------------------------------------------------------------
// Subscription model lists (C90.1)

/** `<provider>/<id>` as the fleet's modelAuthChain keys and the Control API accept it. */
export const MODEL_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9._:-]{1,120}$/;
export const MAX_MODEL_IDS = 64;
export const MODEL_LIST_METHOD = 'models.list';
const LIST_NOT_READABLE = { error: 'not-readable' };

/** `openai/gpt-5.6-sol` for a bare id or a `<any-provider-in-family>/<id>` ref; null when malformed. */
function familyRef(family, raw) {
  const id =
    typeof raw === 'string' ? raw.trim() : typeof raw?.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const slash = id.indexOf('/');
  const bare = slash >= 0 ? id.slice(slash + 1) : id;
  if (slash >= 0 && providerFamily(id.slice(0, slash)) !== family) return null;
  const ref = `${family}/${bare}`;
  return MODEL_REF_RE.test(ref) ? ref : null;
}

function uniqueRefs(family, lists) {
  const out = [];
  let any = false;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    any = true;
    for (const m of list) {
      const ref = familyRef(family, m);
      if (ref && !out.includes(ref)) out.push(ref);
      if (out.length >= MAX_MODEL_IDS) return { any, ids: out };
    }
  }
  return { any, ids: out };
}

/**
 * The model ids the signed-in subscription exposes, from one models.authStatus provider entry: the gateway
 * attaches them as `models` (or `availableModels`, `usage.models`, or per sign-in profile `models`), each a
 * string or `{id}`. `{ids, readAt}` when the answer carries a list; `{error:'not-readable'}` when it does not.
 * No list is ever made up from the gateway catalog or a default. A missing list is filled later from
 * `models.list` rows that say `available: true` (see readGatewayModels); rows without that fact do not count.
 */
export function subscriptionModels(prov, now = Date.now) {
  const family = providerFamily(prov?.provider) || providerFamily(prov?.authProvider);
  if (!family) return LIST_NOT_READABLE;
  const profiles = Array.isArray(prov?.profiles) ? prov.profiles : [];
  const sub = profiles.filter((p) => p?.type === 'oauth' || p?.type === 'token');
  const { any, ids } = uniqueRefs(family, [
    prov?.models,
    prov?.availableModels,
    prov?.usage?.models,
    ...sub.map((p) => p?.models),
  ]);
  if (!any) return LIST_NOT_READABLE;
  return { ids, readAt: new Date(now()).toISOString() };
}

/**
 * One `models.list` answer, per family: `ids` is every ref the running image lists (the gateway catalog).
 * `subscription` is `{ids}` of the rows whose own `available` is true, or `{error:'not-readable'}` when no
 * row for that family carried an `available` boolean. The image catalog is not copied into `subscription`.
 * Null when the answer is not a list.
 */
export function classifyListedModels(answer) {
  const rows = Array.isArray(answer)
    ? answer
    : Array.isArray(answer?.models)
      ? answer.models
      : null;
  if (!rows) return null;
  const gateway = {};
  const subscription = {};
  const saw = {};
  for (const f of PROVIDERS) {
    gateway[f] = [];
    subscription[f] = [];
    saw[f] = false;
  }
  for (const m of rows) {
    const provider =
      typeof m?.provider === 'string'
        ? m.provider
        : typeof m === 'string' && m.includes('/')
          ? m.slice(0, m.indexOf('/'))
          : null;
    const id = typeof m?.id === 'string' ? m.id : typeof m === 'string' ? m : null;
    if (!provider || !id) continue;
    const family = providerFamily(provider);
    if (!family) continue;
    const ref = familyRef(family, id.includes('/') ? id : `${provider}/${id}`);
    if (!ref) continue;
    if (!gateway[family].includes(ref) && gateway[family].length < MAX_MODEL_IDS)
      gateway[family].push(ref);
    if (typeof m?.available === 'boolean') {
      saw[family] = true;
      if (
        m.available &&
        !subscription[family].includes(ref) &&
        subscription[family].length < MAX_MODEL_IDS
      )
        subscription[family].push(ref);
    }
  }
  const out = {};
  for (const f of PROVIDERS)
    out[f] = {
      ids: gateway[f],
      subscription: saw[f] ? { ids: subscription[f] } : LIST_NOT_READABLE,
    };
  return out;
}

/** The catalog half of a classified family entry: `{ids}` or `{error}`. The subscription half stays off it. */
function gatewayCatalog(entry) {
  if (!entry || entry.error) return LIST_NOT_READABLE;
  if (Array.isArray(entry.ids)) return { ids: entry.ids };
  return LIST_NOT_READABLE;
}

/**
 * `models.list` -> per family, the refs the running gateway image can serve (`ids`) and the subscription
 * catalogue (`subscription`, from `available: true` only). A failed or unreadable call gives
 * `{error:'not-readable'}` for both: the picker shows nothing it cannot confirm.
 */
export const PLUGIN_LIST_METHOD = 'plugins.list';

/**
 * The subscription families whose provider plugin the running gateway has installed and enabled.
 * models.list names a subscription provider's models only after that provider has a
 * credential, so a gateway that never signed in lists none and the #2077 capability report came back
 * empty. plugins.list reports every discovered plugin with installed, enabled and state without any
 * credential: a family counts when its plugin (id openai / xai) is installed and enabled, which is
 * what gateway.bundledProviderPlugins renders. A plugin that is missing, disabled or not installed
 * does not count, so a family the image cannot serve is not claimed. Null when the plugin list
 * could not be read.
 */
export async function readEnabledProviderPlugins(call, { timeoutMs = 30_000 } = {}) {
  let answer;
  try {
    answer = await call(PLUGIN_LIST_METHOD, {}, { timeoutMs });
  } catch (err) {
    log.warn('gateway plugin list read failed', { error: scrub(err.message), code: err.code });
    return null;
  }
  const rows = Array.isArray(answer)
    ? answer
    : Array.isArray(answer?.plugins)
      ? answer.plugins
      : null;
  if (!rows) return null;
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object' || typeof r.id !== 'string') continue;
    const family = PROVIDERS.includes(r.id.toLowerCase()) ? r.id.toLowerCase() : null;
    if (!family) continue;
    const enabled =
      r.installed !== false && r.enabled === true && (r.state == null || r.state === 'enabled');
    if (enabled && !out.includes(family)) out.push(family);
  }
  return out;
}

export async function readGatewayModels(call, { timeoutMs = 30_000 } = {}) {
  const failed = {};
  for (const f of PROVIDERS) failed[f] = { error: 'not-readable', subscription: LIST_NOT_READABLE };
  let answer;
  try {
    answer = await call(MODEL_LIST_METHOD, {}, { timeoutMs });
  } catch (err) {
    log.warn('gateway model list read failed', { error: scrub(err.message), code: err.code });
    return failed;
  }
  return classifyListedModels(answer) || failed;
}

const SIGNED_IN = new Set(['ok', 'expiring']);

/**
 * The picker fields of one reported provider entry (C90.1), only while that subscription is signed in (one picker
 * per signed-in subscription); `defaults` is the fleet's family -> model ref map.
 */
export function pickerFields(prov, { gatewayModels = null, defaults = null, now = Date.now } = {}) {
  const family = providerFamily(prov?.provider) || providerFamily(prov?.authProvider);
  if (!family || !SIGNED_IN.has(String(prov?.status || ''))) return {};
  const attached = subscriptionModels(prov, now);
  const discovered = gatewayModels?.[family]?.subscription;
  // The authStatus list wins when the gateway attached one. Otherwise the models.list rows that say
  // available are the catalogue. No availability fact leaves the attached not-readable result in place.
  const models = attached.ids
    ? attached
    : Array.isArray(discovered?.ids)
      ? { ids: discovered.ids, readAt: new Date(now()).toISOString() }
      : attached;
  const out = { models };
  out.gatewayModels = gatewayCatalog(gatewayModels?.[family]);
  const dflt = defaults?.[family];
  out.defaultModel = typeof dflt === 'string' && MODEL_REF_RE.test(dflt) ? dflt : null;
  return out;
}

/** Agents to report: any whose model chain names an openai/ or xai/ ref, plus the default agent. */
export function targetAgents(list) {
  const agents = Array.isArray(list?.agents) ? list.agents : [];
  const out = [];
  for (const a of agents) {
    if (typeof a?.id !== 'string' || !a.id) continue;
    const chain = [
      a.model?.primary,
      ...(Array.isArray(a.model?.fallbacks) ? a.model.fallbacks : []),
    ].filter((r) => typeof r === 'string' && r);
    if (chain.some((ref) => providerFamily(ref.split('/')[0])) || a.id === list?.defaultId)
      out.push({ agentId: a.id, chain });
  }
  if (
    typeof list?.defaultId === 'string' &&
    list.defaultId &&
    !out.some((t) => t.agentId === list.defaultId)
  )
    out.push({ agentId: list.defaultId, chain: [] });
  return out;
}

function capBody(body) {
  const size = () => Buffer.byteLength(JSON.stringify(body));
  if (size() <= MAX_STATUS_BYTES) return body;
  for (const a of body.agents)
    for (const p of a.providers) if (p.usage) delete p.usage.tokensByAgent;
  if (size() <= MAX_STATUS_BYTES) return body;
  for (const a of body.agents) for (const p of a.providers) if (p.usage) delete p.usage.windows;
  if (size() <= MAX_STATUS_BYTES) return body;
  delete body.seats;
  if (size() <= MAX_STATUS_BYTES) return body;
  // Picker lists (C90.1) only on the first agent that carries them; the rest fall back to "not readable".
  const seen = new Set();
  for (const a of body.agents) {
    for (const p of a.providers) {
      const fam = providerFamily(p.provider);
      if (!fam || !p.models) continue;
      if (seen.has(fam)) {
        p.models = { error: 'not-readable' };
        p.gatewayModels = { error: 'not-readable' };
      } else seen.add(fam);
    }
  }
  while (size() > MAX_STATUS_BYTES && body.agents.length > 1) body.agents.pop();
  body.truncated = true;
  return body;
}

export class ModelAuthReporter {
  // `chainer` (MS10, modelchain.js): the subscription model-chain reconciler, run on every report with
  // the same authStatus snapshot; the PUT then carries each agent's effective chain after it.
  // `defaultModels` (C90.1): the fleet's family -> subscription model ref map (AXLE_SUBSCRIPTION_MODEL_*); the
  // chain reconciler's `models` when not given, so the picker can mark the current default.
  // `egressProxyUrl` + `probe`: the tenant egress proxy the gateway's provider calls leave
  // through, asked on every report whether it admits each served family's hosts (egressprobe.js).
  constructor({
    rpc,
    controlApi,
    chainer = null,
    defaultModels = null,
    egressProxyUrl = null,
    probe = probeFamilies,
    intervalSeconds = 300,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    callTimeoutMs = 30_000,
  }) {
    this.rpc = rpc;
    this.controlApi = controlApi;
    this.chainer = chainer;
    this.defaultModels = defaultModels || chainer?.models || null;
    this.egressProxyUrl = egressProxyUrl;
    this.probe = probe;
    this.intervalSeconds = intervalSeconds;
    this.sleep = sleep;
    this.callTimeoutMs = callTimeoutMs;
    this.last = null;
    this.lastError = null;
    // Whether the last capability read came back empty-handed (see capabilities()).
    this.capabilitiesOmitted = false;
    this.stopped = false;
  }

  get enabled() {
    return Boolean(this.rpc?.enabled && this.controlApi?.enabled);
  }

  get chainEnabled() {
    return Boolean(this.chainer?.enabled);
  }

  /** agents.list + models.authStatus for the report targets and the chain candidates (one session). */
  async snapshot(call, { agentId = null, refresh = false } = {}) {
    const list = await call('agents.list', {}, { timeoutMs: this.callTimeoutMs });
    const targets = targetAgents(list);
    const extra = this.chainEnabled ? await this.chainer.candidateIds(list) : [];
    const ids = [...new Set([...targets.map((t) => t.agentId), ...extra])];
    const statuses = new Map();
    let failed = 0;
    for (const id of ids) {
      try {
        const forceRefresh = refresh && (!agentId || agentId === id);
        statuses.set(
          id,
          await call(
            'models.authStatus',
            { agentId: id, ...(forceRefresh ? { refresh: true } : {}) },
            { timeoutMs: this.callTimeoutMs },
          ),
        );
      } catch (err) {
        if (targets.some((t) => t.agentId === id)) failed++;
        log.warn('model-auth status read failed', {
          agentId: id,
          error: scrub(err.message),
          code: err.code,
        });
      }
    }
    if (targets.length && failed === targets.length)
      throw new Error('models.authStatus failed for every agent');
    // Picker (C90.1): the ids the running gateway image serves per family, once per snapshot; never throws.
    const gatewayModels = await readGatewayModels(call, { timeoutMs: this.callTimeoutMs });
    // Loaded provider plugins: families the gateway can serve before any sign-in.
    const enabledPlugins = await readEnabledProviderPlugins(call, {
      timeoutMs: this.callTimeoutMs,
    });
    return { list, statuses, gatewayModels, enabledPlugins };
  }

  /** The contract PUT body from a roster and the raw statuses (`extra`: picker inputs, C90.1). */
  static body(list, statuses, extra = {}) {
    const agents = [];
    for (const t of targetAgents(list)) {
      const st = statuses.get(t.agentId);
      if (!st) continue;
      const providers = (Array.isArray(st?.providers) ? st.providers : [])
        .filter((p) => providerFamily(p?.provider) || providerFamily(p?.authProvider))
        .map((p) => ({
          ...mapProviderStatus(p),
          ...pickerFields(p, { gatewayModels: extra.gatewayModels, defaults: extra.defaultModels }),
        }));
      agents.push({ agentId: t.agentId, ...(t.chain.length ? { chain: t.chain } : {}), providers });
    }
    const body = { reportedAt: new Date().toISOString(), agents };
    if (Array.isArray(extra.capabilities)) body.capabilities = extra.capabilities;
    if (Array.isArray(extra.seats)) body.seats = extra.seats.slice(0, MAX_SEATS);
    return body;
  }

  /**
   * The subscription families the running gateway image can serve, so the hub can offer
   * Connect on a spoke that has never signed in: a family counts when `models.list` names at least one
   * of its refs. Each carries the live egress probe when a proxy is configured. Null when the model
   * list could not be read: nothing is claimed either way.
   *
   * models.list only names a subscription provider's models after it has a credential,
   * so a never-signed-in gateway listed none. enabledPlugins (readEnabledProviderPlugins) adds each
   * family whose provider plugin is installed and enabled, which does not depend on a credential.
   * Null only when neither source could be read.
   */
  async capabilities(gatewayModels, enabledPlugins = null) {
    const readable = PROVIDERS.filter((f) => Array.isArray(gatewayModels?.[f]?.ids));
    const plugins = Array.isArray(enabledPlugins) ? enabledPlugins : null;
    const unreadable = !readable.length && !plugins;
    // Logged when the state changes, not on every report. The Control API
    // stores a report without the list as "not reported" and bills a coding
    // job on the LiteLLM coder alias.
    if (unreadable !== this.capabilitiesOmitted) {
      this.capabilitiesOmitted = unreadable;
      if (unreadable)
        log.warn('model-auth capabilities omitted from the status report', {
          reason: 'gateway model list and provider plugin list could not be read',
        });
      else log.info('model-auth capabilities reported again');
    }
    if (unreadable) return null;
    const families = PROVIDERS.filter(
      (f) =>
        (readable.includes(f) && gatewayModels[f].ids.length > 0) || Boolean(plugins?.includes(f)),
    );
    let probes = null;
    if (families.length && this.egressProxyUrl) {
      try {
        probes = await this.probe(this.egressProxyUrl, families);
      } catch (err) {
        log.warn('subscription egress probe failed', { error: scrub(err.message) });
      }
    }
    return families.map((family) => ({
      family,
      ...(probes?.[family] ? { egress: probes[family] } : {}),
    }));
  }

  /** Each seat's model policy from the chain reconciler; null when it is off or cannot be read. */
  async seats(list) {
    if (!this.chainEnabled || typeof this.chainer.seatPolicies !== 'function') return null;
    try {
      // The roster can hold any id; report only what the Control API stores, so one odd seat costs nothing else.
      const seats = await this.chainer.seatPolicies(list);
      if (!Array.isArray(seats)) return null;
      return seats
        .filter((seat) => typeof seat?.agentId === 'string' && SEAT_ID_RE.test(seat.agentId))
        .map((seat) =>
          typeof seat.model === 'string' && seat.model.length > 160
            ? { agentId: seat.agentId, policy: seat.policy }
            : seat,
        )
        .slice(0, MAX_SEATS);
    } catch (err) {
      log.warn('seat policy read failed', { error: scrub(err.message) });
      return null;
    }
  }

  async collect(call, opts = {}) {
    const { list, statuses, gatewayModels, enabledPlugins } = await this.snapshot(call, opts);
    return ModelAuthReporter.body(list, statuses, {
      gatewayModels,
      defaultModels: this.defaultModels,
      capabilities: await this.capabilities(gatewayModels, enabledPlugins),
      seats: await this.seats(list),
    });
  }

  /**
   * Read, reconcile the seat chains (MS10), and PUT. Throws on failure (the lane refresh directive
   * reports it). Without a Control API token the chains are still reconciled and nothing is PUT.
   */
  async reportOnce(opts = {}) {
    const putting = this.enabled;
    if (!putting && !(this.rpc?.enabled && this.chainEnabled))
      throw new Error('model-auth status reporter disabled (no gateway rpc or control api token)');
    const snap = await this.rpc.session((call) => this.snapshot(call, opts), {
      scopes: [...MODEL_AUTH_SCOPES],
      lifetimeMs: 120_000,
    });
    let list = snap.list;
    if (this.chainEnabled) {
      if (putting && typeof this.controlApi?.getModelAuthConfig === 'function') {
        try {
          const cfg = await this.controlApi.getModelAuthConfig();
          if (Array.isArray(cfg?.failoverOrder) && cfg.failoverOrder.length) {
            this.chainer.setProviderOrder?.(cfg.failoverOrder);
          }
          if (cfg && Object.hasOwn(cfg, 'roleModels')) {
            this.chainer.setRoleModels?.(cfg.roleModels);
          }
        } catch {
          // Older Control API or transient read failure: keep current providerOrder.
        }
      }
      const r = await this.chainer.reconcile(snap);
      if (r?.status === 'applied' && r.list) list = r.list;
    }
    if (!putting) return null;
    const body = capBody(
      ModelAuthReporter.body(list, snap.statuses, {
        gatewayModels: snap.gatewayModels,
        defaultModels: this.defaultModels,
        capabilities: await this.capabilities(snap.gatewayModels, snap.enabledPlugins),
        seats: await this.seats(list),
      }),
    );
    await this.controlApi.putModelAuthStatus(body);
    this.last = {
      at: body.reportedAt,
      agents: body.agents.length,
      providers: body.agents.reduce((n, a) => n + a.providers.length, 0),
    };
    this.lastError = null;
    return this.last;
  }

  /** Never throws: failures are logged and retried next tick. */
  async tick(opts = {}) {
    if (!this.enabled && !(this.rpc?.enabled && this.chainEnabled)) return null;
    try {
      return await this.reportOnce(opts);
    } catch (err) {
      this.lastError = {
        at: new Date().toISOString(),
        error: scrub(err.message),
        status: err.status,
      };
      log.warn('model-auth status report failed', {
        error: scrub(err.message),
        status: err.status,
      });
      return null;
    }
  }

  async run() {
    while (!this.stopped) {
      await this.tick();
      await this.sleep(this.intervalSeconds * 1000);
    }
  }

  stop() {
    this.stopped = true;
  }
}

class LoginFailure extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const FAIL_MESSAGES = {
  cancelled: () => 'sign-in cancelled',
  expired: () => 'the sign-in code expired before it was entered',
  timeout: (m) => `sign-in did not finish within ${m} minutes`,
  'input-required': () =>
    'sign-in asked a question the hub cannot answer safely; it was cancelled and nothing was changed',
  'connection-lost': () => 'gateway connection lost during sign-in; the gateway cancelled it',
  'gateway-error': () => 'gateway sign-in failed',
};

function fail(reason, detail = '', minutes = 15) {
  const base = FAIL_MESSAGES[reason]?.(minutes) || FAIL_MESSAGES['gateway-error']();
  return new LoginFailure(reason, detail ? `${base}: ${detail}` : base);
}

function within(promise, ms) {
  let t;
  const timeout = new Promise((res) => {
    t = setTimeout(() => res({ timedOut: true }), Math.max(0, ms));
    t.unref?.();
  });
  return Promise.race([promise.then((value) => ({ value })), timeout]).finally(() =>
    clearTimeout(t),
  );
}

// OpenClaw throws ProviderAuthConfigApplyError after committing OAuth credentials when a provider plugin
// (e.g. xai/xai-oauth) tries to mutate openclaw.json while OPENCLAW_CONFIG_READONLY=1. Axle manages model
// chains via the sidecar overlay, so we verify the saved profile via models.authStatus instead of failing.
export function isReadonlyConfigApplyError(msg) {
  if (typeof msg !== 'string') return false;
  return (
    /Credentials saved, but provider settings could not be applied/i.test(msg) &&
    /OPENCLAW_CONFIG_READONLY/i.test(msg)
  );
}

// Bounded retry defaults when confirming a read-only login fallback via models.authStatus while the
// gateway model catalog is reloading (~23s of sleeps across 6 attempts, strictly capped at 25s).
const READONLY_STATUS_DEFAULTS = Object.freeze({
  maxAttempts: 6,
  initialDelayMs: 1_000,
  maxDelayMs: 8_000,
  maxWaitMs: 25_000,
});

// Transient readiness errors from models.authStatus while the gateway reloads its model catalog.
// Hard RPC errors and closed WebSockets fail immediately without sleeping.
export function isAuthStatusNotReadyError(err) {
  if (!err) return false;
  const msg = typeof err === 'string' ? err : String(err.message ?? '');
  const code = typeof err === 'object' && err.code ? String(err.code) : '';
  if (/websocket (closed|error)/i.test(msg)) return false;
  if (/catalog/i.test(msg) && /(not ready|reloading|loading|unavailable)/i.test(msg)) return true;
  if (/\b(not ready|reloading)\b/i.test(msg)) return true;
  if (/^(CATALOG_NOT_READY|NOT_READY|RELOADING|UNAVAILABLE)$/i.test(code)) return true;
  return false;
}

function defaultSleep(ms) {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
  });
}

async function readLoginAuthStatus({
  call,
  agentId,
  provider,
  id,
  secrets,
  retry,
  maxAttempts,
  initialDelayMs,
  maxDelayMs,
  maxWaitMs,
  now,
  sleep,
  stage,
}) {
  const limit = retry ? Math.max(1, Math.floor(Number.isFinite(maxAttempts) ? maxAttempts : 1)) : 1;
  const baseDelay = Number.isFinite(initialDelayMs) && initialDelayMs >= 0 ? initialDelayMs : 0;
  const capDelay = Number.isFinite(maxDelayMs) && maxDelayMs >= baseDelay ? maxDelayMs : baseDelay;
  const budgetMs = Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : 0;
  const retryDeadline = now() + budgetMs;
  let delay = baseDelay;
  let attempts = 0;
  let lastError = null;

  for (let attempt = 1; attempt <= limit; attempt++) {
    attempts = attempt;
    lastError = null;
    let retryable = false;
    try {
      const st = await call('models.authStatus', { agentId }, { timeoutMs: 30_000 });
      const providers = Array.isArray(st?.providers) ? st.providers : [];
      const matches = providers.filter(
        (p) =>
          providerFamily(p?.provider) === provider || providerFamily(p?.authProvider) === provider,
      );
      const mappedMatches = matches.map((p) => ({ prov: p, mapped: mapProviderStatus(p) }));
      const chosen =
        mappedMatches.find((m) => m.mapped.status === 'ok' || m.mapped.status === 'expiring') ||
        mappedMatches[0] ||
        null;
      if (chosen) return { ...chosen, attempts, lastError: null };
      retryable = true;
    } catch (err) {
      lastError = scrub(err.message, secrets);
      log.warn('model-auth status after sign-in failed', {
        id,
        attempt,
        error: lastError,
      });
      retryable = isAuthStatusNotReadyError(err);
    }

    if (!retry || !retryable || attempt >= limit) break;
    const remaining = retryDeadline - now();
    if (remaining <= 0) break;
    const waitMs = Math.min(delay, remaining);
    if (attempt === 1) stage('auth-status-retrying');
    await sleep(waitMs);
    delay = Math.min(capDelay, delay > 0 ? delay * 2 : 0);
  }

  return { prov: null, mapped: { status: 'unknown' }, attempts, lastError };
}

function readonlyUnconfirmedMessage({ provider, prov, mapped, attempts, lastError, secrets }) {
  const tries = `${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`;
  if (prov) {
    if (mapped.status === 'missing') {
      return `gateway reported read-only config, and models.authStatus reports ${provider} as missing (credential not saved or not readable)`;
    }
    return `credential was saved by the gateway (read-only config), but models.authStatus reports ${provider} status "${scrub(mapped.status, secrets)}"`;
  }
  if (lastError) {
    return `credential was saved by the gateway (read-only config), but models.authStatus could not confirm ${provider} after ${tries}: ${lastError}`.slice(
      0,
      260,
    );
  }
  return `credential was saved by the gateway (read-only config), but models.authStatus did not report ${provider} after ${tries}`;
}

// The one prompt a credential-only login can raise after sign-in (OpenClaw auth-model-policy:
// "Your current model restrictions may hide <X> models"). Answering "keep" changes nothing.
export function isKeepCurrentPrompt(step) {
  if (step?.type !== 'select' || !Array.isArray(step.options)) return false;
  const keep = step.options.find((o) => o?.value === 'keep');
  return Boolean(
    keep &&
      /keep current/i.test(String(keep.label || '')) &&
      step.options.every((o) => o?.value === 'keep' || o?.value === 'all'),
  );
}

export function createModelAuthHandlers({
  rpc,
  controlApi,
  reporter,
  loginTimeoutMs = 900_000,
  heartbeatMs = 20_000,
  annotationPollMs = 5_000,
  minuteMs = 60_000,
  now = Date.now,
  sleep = defaultSleep,
  readonlyStatusMaxAttempts = READONLY_STATUS_DEFAULTS.maxAttempts,
  readonlyStatusInitialDelayMs = READONLY_STATUS_DEFAULTS.initialDelayMs,
  readonlyStatusMaxDelayMs = READONLY_STATUS_DEFAULTS.maxDelayMs,
  readonlyStatusMaxWaitMs = READONLY_STATUS_DEFAULTS.maxWaitMs,
  probeRunner = null,
}) {
  const minutes = Math.round(loginTimeoutMs / 60_000);
  // Result keys the Control API keeps for model-auth directives; nothing else is sent.
  const failed = (provider, reason, error) => ({
    __status: 'failed',
    ...(provider ? { provider } : {}),
    error,
    code: reason,
    ...(reason === 'cancelled' ? { cancelled: true } : {}),
  });
  const rejected = (error) => ({ __status: 'rejected', error, code: 'invalid-params' });

  async function progress(id, body, quiet = () => false) {
    if (!controlApi?.enabled || quiet()) return 'error';
    try {
      await controlApi.postDirectiveProgress(id, body);
      return 'ok';
    } catch (err) {
      if (err.status === 409) return 'terminal';
      log.warn('model-auth progress post failed', { id, stage: body.stage, status: err.status });
      return 'error';
    }
  }

  // Hub cancel (POST .../directives/:id/cancel) clears the lane annotation: gone, or holding another
  // id, means this directive is over. `loop` is the lane DirectiveLoop (handlers get it as ctx).
  async function stillCurrent(d, loop) {
    if (!loop?.kube) return true;
    try {
      const cm = await loop.kube.getConfigMap(loop.cfg.directivesConfigMap);
      const cur = parseDirective(cm?.metadata?.annotations?.[loop.directiveAnnotation]);
      return Boolean(cur && cur.id === d.id);
    } catch {
      return true; // API server unreachable: keep going, the next poll decides
    }
  }

  async function login(d, loop) {
    const { agentId, authChoice } = d.params || {};
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId))
      return rejected('invalid agentId');
    const provider = AUTH_CHOICES[authChoice];
    if (!provider) return rejected('unsupported authChoice');
    if (!rpc?.enabled) return failed(provider, 'gateway-error', 'gateway rpc not configured');
    const stage = (name) => log.info('model-auth login stage', { id: d.id, provider, stage: name });
    const secrets = [];
    const deadline = now() + loginTimeoutMs;
    let hubCancelled = false;
    const quiet = () => hubCancelled;
    let watcher = null;
    try {
      const result = await rpc.longSession(
        async (call) => {
          stage('starting');
          if ((await progress(d.id, { stage: 'starting' }, quiet)) === 'terminal')
            throw fail('cancelled');
          const sessionId = randomUUID();
          await call('models.authLogin', { sessionId, agentId, authChoice }, { timeoutMs: 30_000 });
          let cancelled = null;
          let code = null;
          let codeExpiresAt = null;
          let deviceBody = null;
          let heartbeat = null;
          const cancel = async (reason) => {
            if (!cancelled) cancelled = reason;
            try {
              await call('wizard.cancel', { sessionId }, { timeoutMs: 10_000 });
            } catch {
              /* the socket close cancels it too */
            }
          };
          watcher = setInterval(async () => {
            if (cancelled || hubCancelled) return;
            if (!(await stillCurrent(d, loop)) && !cancelled) {
              hubCancelled = true;
              stage('cancel-requested');
              await cancel('cancelled');
            }
          }, annotationPollMs);
          watcher.unref?.();
          let readonlyConfigSaved = false;
          try {
            let answer;
            let idle = 0;
            for (let i = 0; ; i++) {
              if (i > 500) throw fail('gateway-error', 'too many wizard steps');
              const left = Math.min(deadline, codeExpiresAt ?? Infinity) - now();
              // Which limit binds this wait (timers may fire a millisecond before Date.now() agrees).
              const reasonAt = () =>
                codeExpiresAt !== null && codeExpiresAt < deadline ? 'expired' : 'timeout';
              if (left <= 0) {
                await cancel(reasonAt());
                throw fail(cancelled, '', minutes);
              }
              const next = call(
                'wizard.next',
                { sessionId, ...(answer ? { answer } : {}) },
                { timeoutMs: null },
              );
              answer = undefined;
              const r = await within(next, left);
              if (r.timedOut) {
                await cancel(reasonAt());
                await within(
                  next.catch(() => null),
                  5_000,
                );
                throw fail(cancelled, '', minutes);
              }
              if (cancelled) throw fail(cancelled, '', minutes);
              const res = r.value;
              if (res?.done) {
                if (res.status === 'done') break;
                if (res.status === 'cancelled') throw fail('cancelled');
                if (isReadonlyConfigApplyError(res.error)) {
                  stage('config-readonly-saved');
                  readonlyConfigSaved = true;
                  break;
                }
                throw fail('gateway-error', scrub(res.error, secrets));
              }
              const step = res?.step;
              if (!step) {
                if (++idle > 3) throw fail('gateway-error', 'wizard returned no step');
                continue;
              }
              idle = 0;
              if (step.type === 'progress') {
                const dc = step.deviceCode;
                if (dc && typeof dc.code === 'string' && dc.code && dc.code !== code) {
                  code = dc.code;
                  const url = trustedVerificationUrl(step.externalUrl);
                  if (step.externalUrl && !url) stage('verification-url-untrusted');
                  secrets.push(code, ...(step.externalUrl ? [step.externalUrl] : []));
                  const mins =
                    Number.isInteger(dc.expiresInMinutes) && dc.expiresInMinutes > 0
                      ? dc.expiresInMinutes
                      : null;
                  codeExpiresAt = mins ? now() + mins * minuteMs : null;
                  deviceBody = {
                    stage: 'device-code',
                    userCode: code,
                    ...(url ? { verificationUrl: url } : {}),
                    ...(codeExpiresAt ? { expiresAt: new Date(codeExpiresAt).toISOString() } : {}),
                  };
                  stage('device-code');
                  if ((await progress(d.id, deviceBody, quiet)) === 'terminal') {
                    await cancel('cancelled');
                    continue;
                  }
                  // Re-post while waiting: keeps the code on the record and finds a hub-side cancel (409).
                  clearInterval(heartbeat);
                  heartbeat = setInterval(async () => {
                    if (cancelled) return;
                    if ((await progress(d.id, deviceBody, quiet)) === 'terminal' && !cancelled) {
                      stage('cancel-requested');
                      await cancel('cancelled');
                    }
                  }, heartbeatMs);
                  heartbeat.unref?.();
                }
                continue; // gateway-executed progress: no answer
              }
              if (step.type === 'note') {
                answer = { stepId: step.id }; // acknowledge
                continue;
              }
              if (step.type === 'action' && step.executor !== 'client') continue;
              if (isKeepCurrentPrompt(step)) {
                stage('keep-current-restrictions');
                answer = { stepId: step.id, value: 'keep' };
                continue;
              }
              stage(`input-required:${String(step.type).slice(0, 16)}`);
              await cancel('input-required');
              throw fail('input-required');
            }
          } finally {
            clearInterval(heartbeat);
          }
          stage('saving');
          await progress(d.id, { stage: 'saving' }, quiet);
          const { mapped, prov, attempts, lastError } = await readLoginAuthStatus({
            call,
            agentId,
            provider,
            id: d.id,
            secrets,
            retry: readonlyConfigSaved,
            maxAttempts: readonlyStatusMaxAttempts,
            initialDelayMs: readonlyStatusInitialDelayMs,
            maxDelayMs: readonlyStatusMaxDelayMs,
            maxWaitMs: readonlyStatusMaxWaitMs,
            now,
            sleep,
            stage,
          });
          if (readonlyConfigSaved && mapped.status !== 'ok' && mapped.status !== 'expiring') {
            throw fail(
              'gateway-error',
              readonlyUnconfirmedMessage({ provider, prov, mapped, attempts, lastError, secrets }),
            );
          }
          return {
            provider,
            status: mapped.status,
            ...(mapped.expiresAt ? { expiresAt: mapped.expiresAt } : {}),
            ...(mapped.accountEmail ? { accountEmail: mapped.accountEmail } : {}),
          };
        },
        { scopes: [...MODEL_AUTH_SCOPES], lifetimeMs: loginTimeoutMs + 60_000 },
      );
      stage('done');
      // Probe plan trigger 1 (modelprobe.js): prove the newly signed-in subscription model serves a
      // real turn before the reporter tick that would otherwise reconcile the rung in. Never throws;
      // openai only (the xAI rung keeps its tool-cap gate).
      await probeRunner?.afterLogin(provider, agentId);
      await reporter?.tick();
      return result;
    } catch (err) {
      let e = err;
      if (!(err instanceof LoginFailure)) {
        if (/websocket (closed|error)/.test(err.message)) e = fail('connection-lost');
        else if (/rpc timeout/.test(err.message)) e = fail('timeout', '', minutes);
        else e = fail('gateway-error', scrub(err.message, secrets));
      }
      stage(`failed:${e.reason}`);
      await reporter?.tick();
      return failed(provider, e.reason, e.message);
    } finally {
      clearInterval(watcher);
    }
  }

  async function logout(d) {
    const req = normalizeLogoutRequest(d.params);
    if (req.error) return rejected(req.error);
    const { agentId, provider, profileIds } = req;
    if (!rpc?.enabled) return failed(provider, 'gateway-error', 'gateway rpc not configured');
    try {
      // Only this provider's signed-in OAuth/token profiles: a bare {provider} logout would also
      // delete saved API keys for it and abort running chats. profileIds, when set, narrows that
      // set; each id must already be a removable sign-in for the provider or the directive is rejected
      // before any logout. agentId `*` reads every agent and removes the profiles where they exist.
      // Profile ids are not logged (they carry the account email).
      const removed = await rpc.longSession(
        async (call) => {
          let agentIds = [agentId];
          if (agentId === '*') {
            const list = await call('agents.list', {}, { timeoutMs: 30_000 });
            agentIds = (Array.isArray(list?.agents) ? list.agents : [])
              .map((a) => a?.id)
              .filter((id) => typeof id === 'string' && AGENT_ID_RE.test(id));
          }
          const plans = [];
          const found = new Set();
          for (const id of agentIds) {
            const st = await call('models.authStatus', { agentId: id }, { timeoutMs: 30_000 });
            const part = logoutPlansForAgent(st, provider, profileIds);
            for (const pid of part.found) found.add(pid);
            for (const plan of part.plans)
              plans.push({ agentId: id, provider: plan.provider, profileIds: plan.profileIds });
          }
          // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
          if (profileIds && profileIds.some((id) => !found.has(id))) {
            const err = new Error('profile not found');
            err.logoutRejected = true;
            throw err;
          }
          let n = 0;
          for (const plan of plans) {
            const r = await call('models.authLogout', plan, { timeoutMs: 60_000 });
            n += Array.isArray(r?.removedProfiles)
              ? r.removedProfiles.length
              : plan.profileIds.length;
          }
          return n;
        },
        { scopes: [...MODEL_AUTH_SCOPES], lifetimeMs: 120_000 },
      );
      log.info('model-auth logout', {
        id: d.id,
        provider,
        agentId,
        removedProfiles: removed,
        selected: Boolean(profileIds),
      });
      await reporter?.tick();
      return { provider, status: removed ? 'signed-out' : 'not-signed-in' };
    } catch (err) {
      await reporter?.tick();
      if (err.logoutRejected)
        return rejected('profileIds must name removable sign-in profiles for this provider');
      return failed(provider, 'gateway-error', `sign-out failed: ${scrub(err.message)}`);
    }
  }

  async function clearCooldown(d) {
    const { agentId, profileId } = d.params || {};
    if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId))
      return rejected('invalid agentId');
    const provider = providerFamily(
      String(profileId || '').slice(0, String(profileId || '').indexOf(':')),
    );
    if (
      typeof profileId !== 'string' ||
      !PROFILE_ID_RE.test(profileId) ||
      !provider ||
      !profileBelongsToProvider(profileId, provider)
    )
      return rejected('invalid profileId');
    if (!rpc?.enabled) return failed(provider, 'gateway-error', 'gateway rpc not configured');
    try {
      // Profile ids carry the account email and are not logged.
      const result = await rpc.longSession(
        async (call) => {
          return await call(
            'models.authClearCooldown',
            { agentId, profileId },
            { timeoutMs: 30_000 },
          );
        },
        { scopes: [...MODEL_AUTH_SCOPES], lifetimeMs: 60_000 },
      );
      await reporter?.tick();
      log.info('model-auth cooldown cleared', {
        id: d.id,
        provider,
        cleared: Boolean(result?.cleared),
      });
      return { provider, status: result?.cleared ? 'cleared' : 'already-clear' };
    } catch (err) {
      await reporter?.tick();
      return failed(
        provider,
        'gateway-error',
        `clear cooldown failed: ${scrub(err.message, [profileId])}`,
      );
    }
  }

  async function refresh(d) {
    const { agentId } = d.params || {};
    if (agentId !== undefined && (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)))
      return rejected('invalid agentId');
    if (!reporter) return failed(null, 'gateway-error', 'status reporter not configured');
    try {
      const r = await reporter.reportOnce({ agentId: agentId || null, refresh: true });
      log.info('model-auth status refreshed', {
        id: d.id,
        agents: r.agents,
        providers: r.providers,
      });
      return { status: 'reported' };
    } catch (err) {
      return failed(null, 'gateway-error', `status refresh failed: ${scrub(err.message)}`);
    }
  }

  // On-demand probe (probe plan trigger 3): one bounded turn on the provider's configured
  // subscription model, dispatched from the hub sign-in dialog. The result carries the scrubbed
  // outcome record only — no reply text, email, URL or token ever reaches it (modelprobe.js).
  async function probe(d) {
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    if (!PROVIDERS.includes(p.provider)) return rejected('unsupported provider');
    if (p.agentId !== undefined && (typeof p.agentId !== 'string' || !AGENT_ID_RE.test(p.agentId)))
      return rejected('invalid agentId');
    if (!probeRunner?.configEnabled)
      return failed(
        p.provider,
        'gateway-error',
        'model probe disabled (AXLE_MODEL_AUTH_PROBE_ENABLED)',
      );
    if (!probeRunner.enabled)
      return failed(
        p.provider,
        'gateway-error',
        'gateway rpc not configured (AXLE_GATEWAY_TOKEN): the probe runs through the gateway agent RPC',
      );
    if (!probeRunner.modelFor(p.provider))
      return rejected(`no subscription model configured for ${p.provider}`);
    try {
      const record = await probeRunner.run(p.provider, {
        agentId: p.agentId || null,
        segment: d.id,
      });
      return {
        provider: p.provider,
        outcome: record.outcome,
        at: record.at,
        latencyMs: record.latencyMs,
        ...(record.servedModel ? { servedModel: record.servedModel } : {}),
        ...(record.note ? { note: record.note } : {}),
      };
    } catch (err) {
      return failed(p.provider, 'gateway-error', `probe failed to run: ${scrub(err.message)}`);
    }
  }

  return {
    'model-auth-login': login,
    'model-auth-logout': logout,
    'model-auth-refresh': refresh,
    'model-auth-clear-cooldown': clearCooldown,
    'model-auth-probe': probe,
  };
}

/** What the lane keeps outside the result endpoint (ConfigMap record, /status, audit): no email. */
export function localModelAuthResult(result) {
  if (!result || typeof result !== 'object') return result;
  const { accountEmail: _drop, ...rest } = result;
  return rest;
}

export function createModelAuthLane({
  kube,
  controlApi,
  config,
  rpc,
  reporter,
  sleep,
  handlerOptions = {},
  probeRunner = null,
}) {
  const m = config.modelAuth;
  // Probe runner (modelprobe.js): the configured subscription models (autoChain.models — the probe
  // names no model of its own) and the AXLE_MODEL_AUTH_PROBE_* bounds. An explicit runner wins
  // (tests, a lane built outside createModelAuthLane).
  const probe =
    probeRunner ||
    new ModelProbeRunner({ rpc, models: m.autoChain?.models || {}, ...(m.probe || {}) });
  return new DirectiveLoop({
    kube,
    controlApi,
    config,
    sleep,
    lane: 'model-auth',
    manifest: MODEL_AUTH_MANIFEST,
    directiveAnnotation: m.directiveAnnotation,
    resultAnnotation: m.resultAnnotation,
    resultDataKey: 'last-model-auth-result',
    localResult: localModelAuthResult,
    handlers: createModelAuthHandlers({
      rpc,
      controlApi,
      reporter,
      loginTimeoutMs: m.loginTimeoutSeconds * 1000,
      ...(sleep ? { sleep } : {}),
      probeRunner: probe,
      ...handlerOptions,
    }),
  });
}
