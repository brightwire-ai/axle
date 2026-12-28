// Fixed model tiers (Casey, 2026-10-27).
// Copied in services/control-api/src and services/sidecar/src. The image context is the
// service directory, so the two copies must stay identical.
//
// `plan` is the Sol subscription chain the sidecar leads (openai/gpt-5.6-sol, then the
// LiteLLM tail). `review` and `coding` are single LiteLLM aliases. `max` is opt-in:
// a LiteLLM chain (gpt-6-astra-xhigh, then claude-fable-5, then claude-opus-5-max),
// never a subscription rung, never part of `default` or the run-turn chain, and never
// chosen by the router. A spoke OpenAI subscription that covers Sol, Terra and Luna
// does not cover Astra, so `max` bills through the proxy.
//
// List price of that chain is about USD 10 per million input tokens and USD 50 per
// million output tokens. Spend still carries the per-agent tags; an explicit `max`
// call also carries `tier:max`.

export const MAX_TIER_ID = 'max';
/** Gateway model id. The proxy alias owns the fallback chain. */
export const MAX_TIER_MODEL = 'litellm/max';
/** LiteLLM model_name the coding harness requests, and the proxy fallbacks the key must allow. */
export const MAX_HARNESS_MODELS = Object.freeze(['max', 'claude-fable-5', 'claude-opus-5-max']);

export const MODEL_TIERS = Object.freeze({
  plan: Object.freeze({
    id: 'plan',
    optIn: false,
    billing: 'subscription',
    chain: Object.freeze(['openai/gpt-5.6-sol', 'litellm/default']),
    sessionModel: 'openai/gpt-5.6-sol',
    // A coding harness does not hold the ChatGPT sign-in. Naming `plan` keeps the
    // harness default: the gateway subscription when that sign-in is healthy, and
    // the coder alias when it is not.
    harnessModel: null,
    harnessModels: null,
  }),
  review: Object.freeze({
    id: 'review',
    optIn: false,
    billing: 'litellm',
    chain: Object.freeze(['litellm/reviewer']),
    sessionModel: 'litellm/reviewer',
    harnessModel: 'reviewer',
    harnessModels: Object.freeze(['reviewer']),
  }),
  coding: Object.freeze({
    id: 'coding',
    optIn: false,
    billing: 'litellm',
    chain: Object.freeze(['litellm/default']),
    sessionModel: 'litellm/default',
    // Naming `coding` keeps the harness default. A healthy gateway subscription
    // replaces the coder alias; review and max stay explicit LiteLLM claims.
    harnessModel: null,
    harnessModels: null,
  }),
  max: Object.freeze({
    id: 'max',
    optIn: true,
    billing: 'litellm',
    chain: Object.freeze([
      'litellm/gpt-6-astra-xhigh',
      'litellm/claude-fable-5',
      'litellm/claude-opus-5-max',
    ]),
    sessionModel: MAX_TIER_MODEL,
    harnessModel: 'max',
    harnessModels: MAX_HARNESS_MODELS,
    inputUsdPerMillion: 10,
    outputUsdPerMillion: 50,
  }),
});

export const MODEL_TIER_IDS = Object.freeze(Object.keys(MODEL_TIERS));

const TIER_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const FENCE_RE = /```([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)```/g;

export function isOptInModel(ref) {
  const name = String(ref || '');
  if (name === MAX_TIER_MODEL || name === 'max') return true;
  return MODEL_TIERS.max.chain.includes(name);
}

/** Throws when an automatic chain names an opt-in model. */
export function assertNoOptIn(refs, label) {
  const hit = [...(refs || [])].find((ref) => isOptInModel(ref));
  if (hit) {
    const err = new Error(
      `${label} includes opt-in model ${hit}; max is explicit only and is not part of an automatic chain`,
    );
    err.code = 'opt_in';
    throw err;
  }
}

/**
 * `explicit` is true only when a person, a card, or a specialist create named the tier.
 * An opt-in tier without that flag is refused. A non-opt-in tier's own chain must not
 * contain an opt-in model.
 */
export function guardOptIn(tier, { explicit = false } = {}) {
  const spec = MODEL_TIERS[tier];
  if (!spec) {
    const err = new Error(`unknown model tier ${tier}; known tiers: ${MODEL_TIER_IDS.join(', ')}`);
    err.code = 'unknown_tier';
    throw err;
  }
  if (spec.optIn && !explicit) {
    const err = new Error(`model tier ${tier} is opt-in and is not part of an automatic chain`);
    err.code = 'opt_in';
    throw err;
  }
  if (!spec.optIn) assertNoOptIn(spec.chain, `tier ${tier}`);
  return spec;
}

export function sessionModelFor(tier) {
  return MODEL_TIERS[tier]?.sessionModel || null;
}

/** Coding-harness claim for an explicit tier, or null to keep the harness default (`coder`). */
export function harnessClaim(tier) {
  const spec = MODEL_TIERS[tier];
  if (!spec?.harnessModel) return null;
  guardOptIn(tier, { explicit: true });
  return {
    model: spec.harnessModel,
    models: [...spec.harnessModels],
    tags: spec.optIn ? [`tier:${spec.id}`] : [],
  };
}

function parseFlatYaml(body) {
  const out = {};
  for (const raw of String(body || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1);
    if (value === '' || value === 'null' || value === '~') out[m[1]] = null;
    else if (value === 'true') out[m[1]] = true;
    else if (value === 'false') out[m[1]] = false;
    else out[m[1]] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** The object in the first fenced block under `## STATE`, JSON or a flat YAML mapping. */
export function cardStateObject(description) {
  const text = String(description || '');
  const stateAt = text.search(/^##\s+STATE\s*$/m);
  const region = stateAt >= 0 ? text.slice(stateAt) : text;
  FENCE_RE.lastIndex = 0;
  const m = FENCE_RE.exec(region);
  if (!m) return null;
  const lang = (m[1] || '').toLowerCase();
  const body = m[2].trim();
  if (!body) return null;
  if (lang === 'json' || body.startsWith('{')) {
    try {
      const value = JSON.parse(body);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      if (lang === 'json' || body.startsWith('{')) return null;
    }
  }
  if (lang === 'yaml' || lang === 'yml' || lang === '') return parseFlatYaml(body);
  return null;
}

const EMPTY = Object.freeze({
  outcome: 'absent',
  tier: null,
  model: null,
  harnessModel: null,
  chain: null,
  message: '',
});

function invalidTier(value) {
  return {
    ...EMPTY,
    outcome: 'invalid',
    message: `model_tier ${JSON.stringify(value)} is not a tier; known tiers: ${MODEL_TIER_IDS.join(', ')}`,
  };
}

/**
 * Read `model_tier` from a card-state.v1 block.
 * Absent (no block, no field, null, blank) keeps the seat's chain: outcome `absent`.
 * A value that is not a tier slug is `invalid` and a slug that is not a known tier is
 * `unknown`; the caller rejects both visibly and never falls back to another tier.
 * A known tier is `selected`.
 */
export function parseCardModelTier(description) {
  const state = cardStateObject(description);
  if (!state || !Object.hasOwn(state, 'model_tier')) return { ...EMPTY };
  const value = state.model_tier;
  if (value == null) return { ...EMPTY };
  if (typeof value !== 'string') return invalidTier(value);
  const slug = value.trim().toLowerCase();
  if (!slug) return { ...EMPTY };
  if (!TIER_SLUG.test(slug)) return invalidTier(value);
  const spec = MODEL_TIERS[slug];
  if (!spec) {
    return {
      outcome: 'unknown',
      tier: slug,
      model: null,
      harnessModel: null,
      chain: null,
      message: `unknown model_tier ${JSON.stringify(slug)}; known tiers: ${MODEL_TIER_IDS.join(', ')}`,
    };
  }
  return {
    outcome: 'selected',
    tier: spec.id,
    model: spec.sessionModel,
    harnessModel: spec.harnessModel,
    chain: spec.chain,
    optIn: spec.optIn,
    message: '',
  };
}
