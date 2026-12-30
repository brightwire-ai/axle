// Which billing route a coding job uses (part 1).
//
// A healthy gateway subscription is an OAuth model ref (`xai/...` or `openai/...`)
// served by the spoke or hub gateway. A LiteLLM alias, including one whose id
// matches the subscription model, still bills the API key and is not this path.
//
// Explicit harness tiers (`review`, `max`) stay on LiteLLM. An explicit
// openai/ or xai/ ref uses the subscription only when that family passes
// the same health, sign-in, exhaustion, and capability gate as the default.
// Any other explicit model stays on LiteLLM. Quota exhaustion, a missing
// sign-in, a provider the gateway cannot serve, and a missing coding
// transport fall back to the existing `coder` alias. That fallback can
// incur API charges. It does not add a model the key was not already
// allowed to call.
//
// Pulse and claim both call this function with the effective runner model,
// the effective harness (including a coder-command inference), and whether
// the spoke sidecar or the hub gateway is configured.
//
// A coding-role override (`codingModel`) leads the subscription chain when
// that family's sign-in is healthy. Clearing it restores the inherited chain.
// Seat overrides are the reconciler's roleModels, not this function.

import { HttpError } from './http.js';

export const GATEWAY_SUBSCRIPTION_REF = /^(?:xai|openai)\/[A-Za-z0-9._:-]+$/;
export const INHERIT_CODING_MODELS = Object.freeze([
  '',
  'coder',
  'litellm/coder',
  'coding',
  'litellm/coding',
  'default',
  'litellm/default',
]);
const INHERIT = new Set(INHERIT_CODING_MODELS);
const SUPPORTED_HARNESSES = new Set(['claude', 'openclaw']);
const EXPLICIT_TIERS = Object.freeze({
  review: 'reviewer',
  max: 'max',
});

export function isGatewaySubscriptionRef(ref) {
  return GATEWAY_SUBSCRIPTION_REF.test(String(ref || '').trim());
}

/**
 * `spoke` when the job slug is not the hub, `hub` when they match, and `''`
 * when either side is missing. A missing topology is not a hub.
 */
export function codingJobTopology({ hubSlug, slug } = {}) {
  const hub = typeof hubSlug === 'string' ? hubSlug.trim() : '';
  const job = typeof slug === 'string' ? slug.trim() : '';
  if (!hub || !job) return '';
  return job === hub ? 'hub' : 'spoke';
}

/**
 * A spoke job needs the sidecar. A hub job needs the hub gateway.
 * No topology is not ready, even when a transport is configured.
 */
export function codingTransportReady({
  hubSlug,
  slug,
  spokeCoding = null,
  codingGateway = null,
} = {}) {
  const topology = codingJobTopology({ hubSlug, slug });
  if (topology === 'spoke') return Boolean(spokeCoding?.enabled);
  if (topology === 'hub') return Boolean(codingGateway?.enabled);
  return false;
}

export function inheritsCodingDefault(model) {
  return INHERIT.has(
    String(model || '')
      .trim()
      .toLowerCase(),
  );
}

function notice(reason) {
  if (reason === 'exhausted')
    return 'Subscription quota is exhausted, so a coding job cannot use the subscription. The existing coder alias can incur API charges.';
  if (reason === 'disconnected')
    return 'Subscription sign-in is missing or disconnected, so a coding job cannot use the subscription. The existing coder alias can incur API charges.';
  if (reason === 'unsupported')
    return 'This subscription cannot be used by the coding harness on the gateway. The existing coder alias can incur API charges.';
  if (reason === 'capabilities-missing')
    return "This gateway's sidecar did not report its capabilities, so a coding job cannot use the subscription. The existing coder alias can incur API charges.";
  if (reason === 'api-model-name')
    return 'A matching API model name still bills the API. This coding job does not use the subscription.';
  return '';
}

function litellm({ model, reason, notices }) {
  const lines = notices || (notice(reason) ? [notice(reason)] : []);
  return {
    route: 'litellm',
    model,
    auth: 'litellm-api',
    apiCharge: true,
    reason,
    widened: false,
    chain: [],
    notices: lines,
  };
}

/**
 * A coding-role ref leads when its family is already a healthy subscription.
 * Otherwise the inherited chain is unchanged, including when the override is cleared.
 */
export function applyCodingOverride(chain, codingModel) {
  const ref = typeof codingModel === 'string' ? codingModel.trim() : '';
  if (!ref || !isGatewaySubscriptionRef(ref)) return chain;
  const family = ref.split('/')[0];
  if (!chain.some((item) => item.split('/')[0] === family)) return chain;
  const rest = chain.filter((item) => item.split('/')[0] !== family && item !== ref);
  return [ref, ...rest];
}

function subscription(chain) {
  return {
    route: 'subscription',
    model: chain[0],
    auth: 'gateway-oauth',
    apiCharge: false,
    reason: 'healthy',
    widened: false,
    chain,
    notices: [],
  };
}

const TRANSPORT_NOTICE =
  'Subscription coding is not configured on this control API, so a coding job stays on the existing coder alias.';

/**
 * The harness a coding job actually starts. RUNNER_CODER_ENGINE wins. When it
 * is unset, the coder command's first token is the same fact. An empty result
 * is not Claude.
 */
export function effectiveCodingHarness({ harness, engine, coderCommand } = {}) {
  const named = String(harness || engine || '')
    .trim()
    .toLowerCase();
  if (named) return named;
  const bin = String(coderCommand || '')
    .trim()
    .split(/\s+/)[0]
    .toLowerCase();
  if (bin === 'openclaw' || bin === 'claude') return bin;
  if (bin && !bin.includes('/')) return bin;
  return '';
}

/**
 * Provider gate for one subscription family. Empty when the family is signed in,
 * healthy, not exhausted, and the gateway reported it can serve that family.
 * Unknown capabilities are already `supported: false` on the provider row.
 * `capabilitiesReported: false` says why: the status carried no capability
 * list at all. That is `capabilities-missing`. A list without the family is
 * `unsupported`. Both stay on the coder alias.
 */
function familyGate(providers, family) {
  let prov = null;
  for (const item of Array.isArray(providers) ? providers : []) {
    if (item && item.family === family) {
      prov = item;
      break;
    }
  }
  if (!prov) return 'disconnected';
  if (prov.supported !== true)
    return prov.capabilitiesReported === false ? 'capabilities-missing' : 'unsupported';
  const ref = String(prov.model || '').trim();
  if (ref && !isGatewaySubscriptionRef(ref))
    return ref.startsWith('litellm/') ? 'api-model-name' : 'unsupported';
  if (prov.exhausted === true || prov.state === 'cooldown') return 'exhausted';
  if (prov.state === 'ok' || prov.state === 'expiring') return '';
  return 'disconnected';
}

/** A subscription result needs the hop that will run it. Otherwise the job stays on coder. */
function requireTransport(route, transportReady) {
  if (route.route !== 'subscription' || transportReady === true) return route;
  return litellm({ model: 'coder', reason: 'disconnected', notices: [TRANSPORT_NOTICE] });
}

/**
 * Families the gateway image reported it can serve. A missing list is unknown,
 * which is not served. A family absent from the list is not served.
 */
function servedFamilies(status) {
  const caps = status?.capabilities;
  if (!Array.isArray(caps)) return null;
  const served = new Set();
  for (const cap of caps) {
    const family = String(cap?.family || '')
      .toLowerCase()
      .split('-')[0];
    if ((family === 'openai' || family === 'xai') && cap?.supported !== false) served.add(family);
  }
  return served;
}

/**
 * Providers from one model-auth status view. The first row of a family wins.
 * `defaultModel` is the fleet subscription ref the sidecar reported.
 * `supported` is whether that view's capabilities say the gateway serves the family.
 * `capabilitiesReported` is whether that view had a capability list at all.
 */
export function providersFromStatus(status) {
  const served = servedFamilies(status);
  const out = [];
  const seen = new Set();
  for (const agent of status?.agents || []) {
    for (const prov of agent?.providers || []) {
      const family = String(prov?.provider || '')
        .toLowerCase()
        .split('-')[0];
      const known = family === 'openai' || family === 'xai' ? family : '';
      if (!known || seen.has(known)) continue;
      seen.add(known);
      // Reports use `status` (`ok`, `cooldown`). `state` is the derived field
      // some callers already set. Either one is the provider's condition.
      const state =
        typeof prov.state === 'string' && prov.state
          ? prov.state
          : typeof prov.status === 'string' && prov.status
            ? prov.status
            : 'unknown';
      out.push({
        family: known,
        state,
        exhausted: prov?.usage?.exhausted === true || state === 'cooldown',
        model: typeof prov.defaultModel === 'string' ? prov.defaultModel : '',
        // Unknown capabilities are unsupported. Only a listed family is served.
        supported: served ? served.has(known) : false,
        // False only when the status had no capability list. Routing reads
        // `supported`; this field only names the reason.
        capabilitiesReported: served !== null,
      });
    }
  }
  return out;
}

/**
 * Billing route for one coding job.
 * `providers` entries: `{ family, state, exhausted, model, supported }`.
 * `order` is the gateway failover order (`xai`, then `openai`, unless saved otherwise).
 */
export function codingBillingRoute({
  configuredModel = 'coder',
  modelTier = null,
  order = ['xai', 'openai'],
  providers = [],
  harness = '',
  transportReady = false,
  codingModel = null,
} = {}) {
  const tier = typeof modelTier === 'string' ? modelTier.trim().toLowerCase() : '';
  if (EXPLICIT_TIERS[tier])
    return litellm({ model: EXPLICIT_TIERS[tier], reason: 'explicit-tier', notices: [] });
  const harnessName = String(harness || '')
    .trim()
    .toLowerCase();
  const configured = String(configuredModel || '').trim();
  if (!inheritsCodingDefault(configured) && !isGatewaySubscriptionRef(configured))
    return litellm({ model: configured, reason: 'api-model-name' });
  if (!SUPPORTED_HARNESSES.has(harnessName))
    return litellm({ model: 'coder', reason: 'unsupported' });
  // An explicit openai/ or xai/ ref uses that model only when its family passes
  // the same health, sign-in, exhaustion, and capability gate as the default.
  if (!inheritsCodingDefault(configured)) {
    const family = configured.split('/')[0].toLowerCase();
    const failed = familyGate(providers, family);
    if (failed) return litellm({ model: 'coder', reason: failed });
    return requireTransport(
      { ...subscription([configured]), reason: 'explicit-model' },
      transportReady,
    );
  }

  const byFamily = new Map();
  for (const prov of providers) {
    if (prov && typeof prov.family === 'string' && !byFamily.has(prov.family))
      byFamily.set(prov.family, prov);
  }
  const chain = [];
  let sawExhausted = false;
  let sawUnsupported = false;
  let sawCapabilitiesMissing = false;
  let sawApiName = false;
  const families = (Array.isArray(order) ? order : []).filter(
    (family) => family === 'xai' || family === 'openai',
  );
  for (const family of families.length ? families : ['xai', 'openai']) {
    const prov = byFamily.get(family);
    if (!prov) continue;
    const ref = String(prov.model || '').trim();
    const failed = familyGate([prov], family);
    if (failed) {
      if (failed === 'api-model-name') sawApiName = true;
      else if (failed === 'exhausted') sawExhausted = true;
      else if (failed === 'capabilities-missing') sawCapabilitiesMissing = true;
      else if (failed === 'unsupported') sawUnsupported = true;
      continue;
    }
    if (ref) chain.push(ref);
  }
  if (chain.length)
    return requireTransport(subscription(applyCodingOverride(chain, codingModel)), transportReady);
  // One reason for the job, most specific first. A LiteLLM name and an
  // exhausted quota are facts about a family the gateway does serve. A status
  // with no capability list comes next: it is one report-level gap, and it
  // hides whether any family is served. A family absent from a reported list
  // follows, then a missing sign-in.
  const reason = sawApiName
    ? 'api-model-name'
    : sawExhausted
      ? 'exhausted'
      : sawCapabilitiesMissing
        ? 'capabilities-missing'
        : sawUnsupported
          ? 'unsupported'
          : 'disconnected';
  return litellm({ model: 'coder', reason });
}

/**
 * POST a normalized gateway body to the spoke sidecar, which holds the OAuth.
 * The caller presents the runner bootstrap token. The sidecar checks it with
 * the Control API before it spends the subscription.
 */
export class SpokeCodingTurn {
  constructor({
    sidecarUrlTemplate = '',
    namespaceOf,
    fetchImpl = globalThis.fetch,
    timeoutMs = 600_000,
  } = {}) {
    this.sidecarUrlTemplate = String(sidecarUrlTemplate || '');
    this.namespaceOf = namespaceOf || (async (slug) => `spoke-${slug}`);
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.capabilityTtlMs = 30_000;
    this.capability = new Map();
  }

  get enabled() {
    return Boolean(this.sidecarUrlTemplate);
  }

  baseUrl(slug, namespace) {
    return this.sidecarUrlTemplate
      .replaceAll('{namespace}', namespace)
      .replaceAll('{slug}', slug)
      .replace(/\/$/, '');
  }

  urlFor(slug, namespace) {
    return `${this.baseUrl(slug, namespace)}/coding-turn`;
  }

  /**
   * Whether this spoke's sidecar advertises POST /coding-turn.
   * A missing field, a failed read, or an older image is not support.
   * The answer is cached per slug for a short time.
   */
  async supports(slug) {
    if (!this.enabled) return false;
    const key = String(slug || '');
    if (!key) return false;
    const cached = this.capability.get(key);
    const now = Date.now();
    if (cached && now - cached.at < this.capabilityTtlMs) return cached.ok;
    let ok = false;
    try {
      const namespace = await this.namespaceOf(key);
      const res = await this.fetch(`${this.baseUrl(key, namespace)}/status`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(2000),
      });
      const text = await res.text();
      const json = text ? JSON.parse(text) : null;
      ok = res.ok === true && json?.codingTurn === true;
    } catch {
      ok = false;
    }
    this.capability.set(key, { ok, at: now });
    return ok;
  }

  litellmCoderFallback(message) {
    return new HttpError(409, message, { fallback: 'litellm', model: 'coder' });
  }

  async run(
    slug,
    gatewayBody,
    {
      token = '',
      runnerId = '',
      model = '',
      chain = [],
      gatewayToolNames = null,
      customNames = null,
    } = {},
  ) {
    if (!this.enabled) throw new HttpError(503, 'spoke subscription coding turn is not configured');
    if (!token || !runnerId) throw new HttpError(401, 'coding turn credential required');
    const refs = (Array.isArray(chain) && chain.length ? chain : model ? [model] : [])
      .map((ref) => String(ref || '').trim())
      .filter(Boolean);
    const claimed = refs.length > 0 && refs.every((ref) => isGatewaySubscriptionRef(ref));
    const toolPairs =
      gatewayToolNames instanceof Map
        ? [...gatewayToolNames].filter((pair) => pair.every((item) => typeof item === 'string'))
        : [];
    const customList =
      customNames instanceof Set ? [...customNames].filter((name) => typeof name === 'string') : [];
    const namespace = await this.namespaceOf(slug);
    const url = this.urlFor(slug, namespace);
    let res;
    let text = '';
    try {
      res = await this.fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-axle-tenant': slug,
          'x-axle-runner': runnerId,
          ...(claimed ? { 'x-axle-model': refs[0], 'x-axle-chain': refs.join(',') } : {}),
          ...(toolPairs.length ? { 'x-axle-tool-names': JSON.stringify(toolPairs) } : {}),
          ...(customList.length ? { 'x-axle-custom-tools': customList.join(',') } : {}),
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(gatewayBody),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch {
      this.capability.set(String(slug), { ok: false, at: Date.now() });
      throw this.litellmCoderFallback('spoke sidecar did not answer the coding turn');
    }
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      // An older sidecar has no /coding-turn. The runner finishes on coder.
      if (res.status === 404 || res.status === 405) {
        this.capability.set(String(slug), { ok: false, at: Date.now() });
        throw this.litellmCoderFallback('spoke sidecar does not serve the coding turn');
      }
      let detail =
        typeof json?.error === 'string' ? json.error : 'spoke gateway coding turn failed';
      // A sidecar 400 is an admission refusal. Keep that status and the reason
      // class; do not rewrite it as 502 and do not fall back to LiteLLM.
      if (res.status === 400) detail = spokeAdmissionDetail(detail, json);
      const status =
        res.status === 400 || res.status === 401 || res.status === 403 || res.status === 409
          ? res.status
          : 502;
      throw new HttpError(status, detail.slice(0, 300));
    }
    if (!spokeAnswerMatchesClaim(json, refs))
      throw new HttpError(502, 'spoke coding turn did not use the subscription');
    return json;
  }
}

const ADMISSION_REASONS = new Set(['request_key', 'configured_token']);
const ADMISSION_PATH = /^[A-Za-z0-9_.[\]-]{1,120}$/;

/**
 * Append a sidecar admission reason and a safe JSON path. A path that is not
 * a short key/index string is dropped so a value cannot ride along.
 */
function spokeAdmissionDetail(detail, json) {
  let out = detail;
  const reason = json?.reason;
  if (typeof reason === 'string' && ADMISSION_REASONS.has(reason)) {
    out = `${out} (reason: ${reason})`;
  }
  const path = json?.path;
  if (typeof path === 'string' && ADMISSION_PATH.test(path)) {
    out = `${out} (path: ${path})`;
  }
  return out;
}

/**
 * The sidecar must bill the claim stored at runner claim time. A different
 * subscription model, a rewritten chain, or a missing subscription billing
 * field is not that claim.
 */
function spokeAnswerMatchesClaim(json, refs) {
  if (!refs.length || !json || typeof json !== 'object') return false;
  if (json.auth !== 'gateway-oauth') return false;
  if (json.billing !== 'subscription') return false;
  if (json.apiCharge !== false) return false;
  if (json.model !== refs[0]) return false;
  if (!Array.isArray(json.chain) || json.chain.length !== refs.length) return false;
  return json.chain.every((ref, index) => ref === refs[index]);
}
