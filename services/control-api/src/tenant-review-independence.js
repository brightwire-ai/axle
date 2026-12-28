// PL F8 (Spoke Build Lane units L202 & L203) & L207 helpers:
// - Tenant review independence: refuse an `approve` from the dispatching persona (L202) or from a
//   non-reviewer seat (L203), and downgrade an `approve` whose model family matches the coder's
//   model family to a `comment` (never auto-merging), labelling caller-reported checks best-effort.
// - Structured formatting of pull request check runs and commit statuses (L207).

import { PERSONA_RE } from './auth.js';
import { CODING_SUBSCRIPTION_CHAIN } from './coding-turn.js';
import { matchesAny } from './globs.js';
import { MODEL_TIERS } from './model-tiers.js';

export const DEFAULT_TENANT_REVIEWER_PERSONAS = Object.freeze(['reviewer']);
export const WIKI_REVIEWER_PATHS = Object.freeze(['wiki/**']);
export const TRUSTED_AUTO_REVIEW_MODEL_SOURCES = Object.freeze([
  'litellm-proxy-header',
  'litellm-model-id',
  'litellm-response',
]);

const OPAQUE_ALIASES = new Set([
  'n/a',
  'na',
  'none',
  'unknown',
  'default',
  'coder',
  'coding',
  'reviewer',
  'plan',
  'max',
  'auto',
]);

const ROUTER_PREFIXES = new Set([
  'litellm',
  'openrouter',
  'fireworks',
  'fireworks_ai',
  'together',
  'together_ai',
  'bedrock',
  'azure',
  'vertex',
  'vertex_ai',
  'github',
  'proxy',
]);

const PROVIDER_FAMILY_PREFIX = Object.freeze({
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  'openai-codex': 'openai',
  'azure-openai': 'openai',
  chatgpt: 'openai',
  codex: 'openai',
  google: 'google',
  'google-gemini': 'google',
  'google-antigravity': 'google',
  gemini: 'google',
  xai: 'xai',
  'x-ai': 'xai',
  deepseek: 'deepseek',
  meta: 'meta',
  'meta-llama': 'meta',
  mistral: 'mistral',
  mistralai: 'mistral',
  qwen: 'qwen',
  alibaba: 'qwen',
  cohere: 'cohere',
});

const DOT_VENDOR_FAMILY = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  meta: 'meta',
  mistral: 'mistral',
  cohere: 'cohere',
  deepseek: 'deepseek',
  xai: 'xai',
  qwen: 'qwen',
});

/**
 * Normalize a model string for exact-match fallback (lowercased, trimmed, router prefix stripped).
 * Returns null for empty or placeholder values like `n/a` / `unknown`.
 */
export function normalizeModelIdentifier(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (!s || s === 'n/a' || s === 'na' || s === 'none' || s === 'unknown') return null;
  for (let i = 0; i < 3; i++) {
    const slash = s.indexOf('/');
    if (slash <= 0) break;
    const prefix = s.slice(0, slash);
    const rest = s.slice(slash + 1);
    if (ROUTER_PREFIXES.has(prefix) && rest) {
      s = rest;
      continue;
    }
    break;
  }
  return s || null;
}

/**
 * Infer a canonical model family (`anthropic`, `openai`, `google`, `xai`, `deepseek`, `meta`,
 * `mistral`, `qwen`, `cohere`) from a provider/model identifier, or null when unknown/opaque.
 */
export function inferModelFamily(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (!s || OPAQUE_ALIASES.has(s)) return null;

  for (let i = 0; i < 3; i++) {
    const slash = s.indexOf('/');
    if (slash <= 0) break;
    const prefix = s.slice(0, slash);
    const rest = s.slice(slash + 1);
    if (Object.hasOwn(PROVIDER_FAMILY_PREFIX, prefix)) {
      const tail = rest.includes('/') ? rest.slice(rest.lastIndexOf('/') + 1) : rest;
      if (!rest || OPAQUE_ALIASES.has(rest) || OPAQUE_ALIASES.has(tail)) return null;
      return PROVIDER_FAMILY_PREFIX[prefix];
    }
    if (ROUTER_PREFIXES.has(prefix) && rest) {
      s = rest;
      continue;
    }
    break;
  }

  if (OPAQUE_ALIASES.has(s)) return null;

  const dot = s.indexOf('.');
  if (dot > 0) {
    const vendor = s.slice(0, dot);
    if (Object.hasOwn(DOT_VENDOR_FAMILY, vendor)) return DOT_VENDOR_FAMILY[vendor];
  }

  const tail = s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
  if (/^claude(?:$|[-_.\d])/.test(tail)) return 'anthropic';
  if (/^(?:gpt|chatgpt|codex|o[134])(?:$|[-_.])/.test(tail)) return 'openai';
  if (/^(?:gemini|gemma|palm)(?:$|[-_.])/.test(tail)) return 'google';
  if (/^grok(?:$|[-_.])/.test(tail)) return 'xai';
  if (/^deepseek(?:$|[-_.])/.test(tail)) return 'deepseek';
  if (/^llama(?:$|[-_.\d])/.test(tail)) return 'meta';
  if (/^(?:mistral|mixtral|codestral|pixtral)(?:$|[-_.])/.test(tail)) return 'mistral';
  if (/^qwen(?:$|[-_.\d])/.test(tail)) return 'qwen';
  if (/^command-[ra](?:$|[-_.])/.test(tail)) return 'cohere';
  return null;
}

/**
 * Extract the lowercased tenant persona from a runner requester string (`tenant:<slug>/<persona>`).
 * When `slug` is provided, requester slugs that do not match return null.
 */
export function extractDispatcherPersona(requester, slug = null) {
  const raw = String(requester || '').trim();
  if (!raw) return null;
  const match = /^tenant:([^/]+)\/([a-z0-9-]+)$/i.exec(raw);
  if (!match) return null;
  if (slug && match[1].toLowerCase() !== String(slug).toLowerCase()) return null;
  return match[2].toLowerCase();
}

/** Normalize a configured list of allowed tenant reviewer personas, falling back to `['reviewer']`. */
export function normalizePersonaList(raw, fallback = DEFAULT_TENANT_REVIEWER_PERSONAS) {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const cleaned = [
    ...new Set(
      items
        .map((p) =>
          String(p || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ];
  return cleaned.length ? cleaned : [...fallback];
}

function parseJsonColumn(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return null;
    }
  }
  return typeof val === 'object' ? val : null;
}

function pushModels(target, value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && trimmed.toLowerCase() !== 'n/a') target.push(trimmed);
  } else if (Array.isArray(value)) {
    for (const item of value) pushModels(target, item);
  }
}

function isOpaqueAlias(raw) {
  const norm = normalizeModelIdentifier(raw);
  if (!norm) return true;
  if (OPAQUE_ALIASES.has(norm) || norm === 'coding-subscription') return true;
  return /^openclaw(?:\/|$)/i.test(norm);
}

function isConcreteModelRef(raw) {
  return typeof raw === 'string' && raw.trim().length > 0 && !isOpaqueAlias(raw);
}

function pushConcreteModels(target, value) {
  const tmp = [];
  pushModels(tmp, value);
  for (const m of tmp) {
    if (isConcreteModelRef(m)) target.push(m);
  }
  return tmp;
}

function collectSeatModels(modelAuthState, persona, { allowMainFallback = true } = {}) {
  if (!modelAuthState || typeof modelAuthState !== 'object') return [];
  const seat = String(persona || '')
    .trim()
    .toLowerCase();
  const out = [];

  if (seat && modelAuthState.roleModels && typeof modelAuthState.roleModels === 'object') {
    pushConcreteModels(out, modelAuthState.roleModels[seat]);
  }

  const seats = Array.isArray(modelAuthState.seats) ? modelAuthState.seats : [];
  if (seat && seats.length) {
    const match = seats.find((s) => String(s?.agentId || '').toLowerCase() === seat);
    if (match) {
      pushConcreteModels(out, match.model);
      pushConcreteModels(out, match.chain);
    }
  }

  const agents = Array.isArray(modelAuthState.agents) ? modelAuthState.agents : [];
  if (agents.length) {
    let agent = seat ? agents.find((a) => String(a?.agentId || '').toLowerCase() === seat) : null;
    if (!agent && allowMainFallback) {
      agent = agents.find((a) => String(a?.agentId || '').toLowerCase() === 'main') || agents[0];
    }
    if (agent) {
      const chain = Array.isArray(agent.chain)
        ? agent.chain.filter((m) => isConcreteModelRef(m))
        : [];
      const nonLitellm = chain.filter(
        (m) => !String(m).trim().toLowerCase().startsWith('litellm/'),
      );
      out.push(...(nonLitellm.length ? nonLitellm : chain));

      if (!out.length && Array.isArray(agent.providers)) {
        const order = Array.isArray(modelAuthState.failoverOrder)
          ? modelAuthState.failoverOrder.map((p) => String(p || '').toLowerCase())
          : [];
        const healthy = agent.providers.filter((p) => {
          const st = String(p?.state || p?.status || '').toLowerCase();
          return st === 'ok' || st === 'expiring';
        });
        healthy.sort((a, b) => {
          const ia = order.indexOf(String(a?.provider || '').toLowerCase());
          const ib = order.indexOf(String(b?.provider || '').toLowerCase());
          return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
        });
        for (const p of healthy) {
          if (isConcreteModelRef(p?.defaultModel)) out.push(p.defaultModel.trim());
        }
      }
    }
  }

  return [...new Set(out)];
}

function resolveInheritedCoderModels({ runner, config, modelAuthState }) {
  const candidates = [];
  const dispatcher = extractDispatcherPersona(runner?.requester, runner?.slug);
  const seatsToTry = ['coding', ...(dispatcher ? [dispatcher] : []), 'engineering', 'main'];
  for (const s of seatsToTry) {
    const found = collectSeatModels(modelAuthState, s, { allowMainFallback: s === 'main' });
    if (found.length) {
      candidates.push(...found);
      break;
    }
  }
  if (!candidates.length && config.roleModels && typeof config.roleModels === 'object') {
    const slugEntry = runner?.slug ? config.roleModels[runner.slug] : null;
    if (slugEntry && typeof slugEntry === 'object') {
      for (const s of seatsToTry) {
        if (isConcreteModelRef(slugEntry[s])) {
          candidates.push(slugEntry[s].trim());
          break;
        }
      }
    }
  }
  return [...new Set(candidates)];
}

function expandCodingAliases(models, subscriptionChain) {
  const expanded = [];
  for (const m of models) {
    const norm = normalizeModelIdentifier(m);
    if (norm === 'coding' || norm === 'coding-subscription') {
      pushModels(expanded, subscriptionChain);
    } else {
      expanded.push(m);
    }
  }
  return [...new Set(expanded)];
}

/**
 * Resolve the coder model list and inferred families for a runner.
 * Precedence (control-plane evidence ALWAYS wins; runner self-reported result.* models are
 * unioned additively and can NEVER shadow control-plane evidence or clear an unknown
 * control-plane coder model):
 *  1. Control-plane runtime execution evidence from runner audit events:
 *     `runner.coding-turn` actual `model` (else `chain`), then `runner.llm-key-minted`
 *  2. Control-plane dispatch / spoke-role inheritance (`runner.task`, `modelAuthState`,
 *     `config.roleModels`, `config.codingModels` / `config.codingModel`) — ONLY when a
 *     non-edit runner `task` exists (so human PRs with `task` undefined do NOT invent coder
 *     families from default config or set `coderIsLlm=true`)
 *  3. Self-reported runner `result` (`actualModel`/`model`/`models`/`fallbackModel`/
 *     `reportedModel`/`reportedModels`) — unioned additively onto control-plane models.
 */
export function resolveCoderModels({
  runner = null,
  auditEvents = [],
  config = {},
  modelAuthState = null,
} = {}) {
  const task = parseJsonColumn(runner?.task);
  const result = parseJsonColumn(runner?.result);

  const turnModels = [];
  const turnChains = [];
  const mintedModels = [];
  if (Array.isArray(auditEvents) && auditEvents.length) {
    for (const ev of auditEvents) {
      if (ev?.event === 'runner.coding-turn') {
        const explicit = [];
        pushConcreteModels(explicit, ev.data?.actualModel);
        pushConcreteModels(explicit, ev.data?.model);
        if (explicit.length) {
          turnModels.push(...explicit);
        } else {
          pushConcreteModels(turnChains, ev.data?.chain);
        }
      } else if (ev?.event === 'runner.llm-key-minted') {
        pushConcreteModels(mintedModels, ev.data?.model);
        pushConcreteModels(mintedModels, ev.data?.models);
      }
    }
  }

  const controlPlaneRuntime = turnModels.length
    ? turnModels
    : turnChains.length
      ? turnChains
      : mintedModels;

  // Non-LLM PR: either no runner/task exists (human/external PR under REVIEW_ALL_PR_SOURCES)
  // or an explicit non-LLM `edit` task, with no control-plane LLM turn/key evidence.
  const isNonLlm = (!task || task.kind === 'edit') && controlPlaneRuntime.length === 0;
  if (isNonLlm) {
    return {
      models: [],
      families: [],
      controlPlaneFamilies: [],
      isNonLlm: true,
      coderIsLlm: false,
      coderControlPlaneUnknown: false,
    };
  }

  const controlPlaneRaw = [...controlPlaneRuntime];
  let sawCodingAlias = false;

  if (!turnModels.length && !turnChains.length) {
    const tier = typeof task?.modelTier === 'string' ? task.modelTier.trim().toLowerCase() : '';
    const inherited = resolveInheritedCoderModels({ runner, config, modelAuthState });

    const taskConcrete = [];
    const taskRaw = [
      ...pushConcreteModels(taskConcrete, task?.model),
      ...pushConcreteModels(taskConcrete, task?.models),
    ];
    controlPlaneRaw.push(...taskConcrete);
    for (const m of taskRaw) {
      const norm = normalizeModelIdentifier(m);
      if (
        norm === 'coding' ||
        norm === 'coding-subscription' ||
        norm === 'coder' ||
        norm === 'default'
      ) {
        sawCodingAlias = true;
      }
    }

    if (!controlPlaneRaw.length && tier && Object.hasOwn(MODEL_TIERS, tier)) {
      if (tier === 'review') {
        const revModels = collectSeatModels(modelAuthState, 'reviewer');
        if (revModels.length) controlPlaneRaw.push(...revModels);
        else pushModels(controlPlaneRaw, config.model);
      } else if (tier === 'coding') {
        if (inherited.length) controlPlaneRaw.push(...inherited);
        else {
          const cfgRaw = [
            ...pushConcreteModels(controlPlaneRaw, config.codingModels),
            ...pushConcreteModels(controlPlaneRaw, config.codingModel),
          ];
          if (
            !controlPlaneRaw.length ||
            cfgRaw.some((m) => normalizeModelIdentifier(m) === 'coding')
          ) {
            sawCodingAlias = true;
          }
        }
      } else if (tier === 'plan') {
        if (inherited.length) controlPlaneRaw.push(...inherited);
        else pushModels(controlPlaneRaw, MODEL_TIERS[tier].chain);
      } else {
        pushModels(controlPlaneRaw, MODEL_TIERS[tier].chain);
      }
    }

    if (!controlPlaneRaw.length) {
      if (inherited.length) {
        controlPlaneRaw.push(...inherited);
      } else {
        const cfgModels = [];
        pushModels(cfgModels, config.codingModels);
        pushModels(cfgModels, config.codingModel);
        for (const m of cfgModels) {
          const norm = normalizeModelIdentifier(m);
          if (norm === 'coding' || norm === 'coding-subscription') {
            sawCodingAlias = true;
          } else if (isConcreteModelRef(m)) {
            controlPlaneRaw.push(m);
          }
        }
      }
    }
  }

  const subscriptionChain =
    Array.isArray(config.codingSubscriptionChain) && config.codingSubscriptionChain.length
      ? config.codingSubscriptionChain
      : CODING_SUBSCRIPTION_CHAIN;

  if (!controlPlaneRaw.length && sawCodingAlias) {
    pushModels(controlPlaneRaw, subscriptionChain);
  }

  const controlPlaneModels = expandCodingAliases(controlPlaneRaw, subscriptionChain);
  const controlPlaneFamilies = [
    ...new Set(controlPlaneModels.map((m) => inferModelFamily(m)).filter(Boolean)),
  ];

  // Runner self-reported result models are unioned additively ONLY — never allowed to
  // suppress control-plane evidence or turn an unknown control-plane family into known.
  const selfReportedRaw = [];
  pushConcreteModels(selfReportedRaw, result?.actualModel);
  pushConcreteModels(selfReportedRaw, result?.model);
  pushConcreteModels(selfReportedRaw, result?.models);
  pushConcreteModels(selfReportedRaw, result?.fallbackModel);
  pushConcreteModels(selfReportedRaw, result?.reportedModel);
  pushConcreteModels(selfReportedRaw, result?.reportedModels);
  const selfReportedModels = expandCodingAliases(selfReportedRaw, subscriptionChain);

  const models = [...new Set([...controlPlaneModels, ...selfReportedModels])];
  const families = [...new Set(models.map((m) => inferModelFamily(m)).filter(Boolean))];
  const coderIsLlm = task?.kind === 'llm' || controlPlaneRuntime.length > 0 || models.length > 0;
  const coderControlPlaneUnknown = coderIsLlm && controlPlaneFamilies.length === 0;
  return {
    models,
    families,
    controlPlaneFamilies,
    isNonLlm: false,
    coderIsLlm,
    coderControlPlaneUnknown,
  };
}

/**
 * Resolve and union coder models/families across all runners that contributed to a PR.
 * Falls back to single-runner `resolveCoderModels` when `runnerEntries` is empty.
 */
export function resolveCoderModelsForRunners({
  runnerEntries = [],
  runner = null,
  auditEvents = [],
  config = {},
  modelAuthState = null,
} = {}) {
  const entries = Array.isArray(runnerEntries) ? runnerEntries.filter(Boolean) : [];
  if (!entries.length) {
    return resolveCoderModels({ runner, auditEvents, config, modelAuthState });
  }
  const results = entries.map((entry) =>
    resolveCoderModels({
      runner: entry.runner || null,
      auditEvents: Array.isArray(entry.auditEvents) ? entry.auditEvents : [],
      config,
      modelAuthState,
    }),
  );
  const models = [...new Set(results.flatMap((r) => r.models))];
  const families = [...new Set(results.flatMap((r) => r.families))];
  const controlPlaneFamilies = [...new Set(results.flatMap((r) => r.controlPlaneFamilies))];
  const coderIsLlm = results.some((r) => r.coderIsLlm);
  const coderControlPlaneUnknown = results.some((r) => r.coderControlPlaneUnknown);
  return {
    models,
    families,
    controlPlaneFamilies,
    isNonLlm: !coderIsLlm,
    coderIsLlm,
    coderControlPlaneUnknown,
  };
}

/**
 * Resolve the reviewer's effective model and provenance (`gateway-config` vs `caller-reported`).
 * Per PL F8 and SF-P3, when gateway/spoke/role inheritance configuration supplies the seat's model
 * it is authoritative (`bestEffort: false`), including matching a reported failover rung on the
 * seat's active chain; otherwise the caller-reported model is evaluated and labelled `bestEffort: true`.
 */
export async function resolveTenantReviewerModel({
  slug,
  persona,
  callerModel = 'n/a',
  config = {},
  modelAuthState = null,
  allowSlugShorthand = true,
} = {}) {
  let configured = null;
  if (typeof config.resolveTenantReviewerModel === 'function') {
    const looked = await config.resolveTenantReviewerModel(slug, persona);
    if (typeof looked === 'string' && looked.trim()) configured = looked.trim();
  }
  if (
    !configured &&
    config.tenantReviewerModels &&
    typeof config.tenantReviewerModels === 'object'
  ) {
    const entry = config.tenantReviewerModels[slug];
    if (allowSlugShorthand && typeof entry === 'string' && entry.trim()) {
      configured = entry.trim();
    } else if (
      entry &&
      typeof entry === 'object' &&
      Object.hasOwn(entry, persona) &&
      typeof entry[persona] === 'string' &&
      entry[persona].trim()
    ) {
      configured = entry[persona].trim();
    }
  }
  if (!configured && config.roleModels && typeof config.roleModels === 'object') {
    const entry = config.roleModels[slug];
    if (entry && typeof entry === 'object' && isConcreteModelRef(entry[persona])) {
      configured = entry[persona].trim();
    }
  }
  if (!configured && modelAuthState) {
    const inherited = collectSeatModels(modelAuthState, persona || 'reviewer', {
      allowMainFallback: allowSlugShorthand,
    });
    if (inherited.length) {
      const callerNorm = normalizeModelIdentifier(callerModel);
      const callerFamily = inferModelFamily(callerModel);
      const inheritedNorms = inherited.map((m) => normalizeModelIdentifier(m)).filter(Boolean);
      // If caller reports a concrete failover rung in the seat's configured chain, use that actual model.
      if (callerFamily && callerNorm && inheritedNorms.includes(callerNorm)) {
        configured = callerModel.trim();
      } else {
        configured = inherited[0];
      }
    }
  }
  if (configured) {
    return {
      model: configured,
      modelSource: 'gateway-config',
      bestEffort: false,
    };
  }
  return {
    model: typeof callerModel === 'string' && callerModel.trim() ? callerModel.trim() : 'n/a',
    modelSource: 'caller-reported',
    bestEffort: true,
  };
}

function compareReviewerAndCoder({ reviewerInfo, coderInfo }) {
  const reviewerFamily = inferModelFamily(reviewerInfo.model);
  const normalizedReviewer = normalizeModelIdentifier(reviewerInfo.model);
  const normalizedCoders = coderInfo.models.map((m) => normalizeModelIdentifier(m)).filter(Boolean);

  let sameModelFamily = false;
  let matchedFamily = null;
  if (reviewerFamily && coderInfo.families.includes(reviewerFamily)) {
    sameModelFamily = true;
    matchedFamily = reviewerFamily;
  } else if (
    !reviewerFamily &&
    normalizedReviewer &&
    !OPAQUE_ALIASES.has(normalizedReviewer) &&
    normalizedCoders.includes(normalizedReviewer)
  ) {
    sameModelFamily = true;
    matchedFamily = normalizedReviewer;
  }
  return { reviewerFamily, sameModelFamily, matchedFamily };
}

/**
 * Evaluate SF-P3 model-family independence for hub reviews (`autoReview` and `decide`).
 * Fails closed whenever the reviewer model family is `unknown`, an LLM runner's control-plane
 * coder model family is `unknown`, or the resolved reviewer and coder model families match.
 */
export async function evaluateIndependentReviewModel({
  review,
  runner = null,
  auditEvents = [],
  runnerEntries = [],
  persona = 'governance',
  callerModel = 'n/a',
  config = {},
  modelAuthState = null,
  reviewerProvenance = null,
  allowGatewayConfig = true,
  requireTrustedSource = Boolean(reviewerProvenance) || !allowGatewayConfig,
}) {
  let reviewerInfo;
  let trustedSource = false;
  if (reviewerProvenance && typeof reviewerProvenance === 'object') {
    const src =
      typeof reviewerProvenance.modelSource === 'string' && reviewerProvenance.modelSource.trim()
        ? reviewerProvenance.modelSource.trim()
        : 'litellm-unresolved';
    trustedSource = TRUSTED_AUTO_REVIEW_MODEL_SOURCES.includes(src);
    const modelStr =
      typeof reviewerProvenance.servedModel === 'string' && reviewerProvenance.servedModel.trim()
        ? reviewerProvenance.servedModel.trim()
        : typeof callerModel === 'string' && callerModel.trim()
          ? callerModel.trim()
          : 'n/a';
    reviewerInfo = {
      model: modelStr,
      modelSource: src,
      bestEffort: !trustedSource,
    };
  } else if (!allowGatewayConfig) {
    trustedSource = false;
    reviewerInfo = {
      model: typeof callerModel === 'string' && callerModel.trim() ? callerModel.trim() : 'n/a',
      modelSource: 'caller-reported',
      bestEffort: true,
    };
  } else {
    reviewerInfo = await resolveTenantReviewerModel({
      slug: review?.slug || config.hubSlug || 'hub',
      persona,
      callerModel,
      config,
      modelAuthState,
    });
    trustedSource = reviewerInfo.modelSource === 'gateway-config';
  }
  const coderInfo = resolveCoderModelsForRunners({
    runnerEntries,
    runner,
    auditEvents,
    config,
    modelAuthState,
  });
  let { reviewerFamily, sameModelFamily, matchedFamily } = compareReviewerAndCoder({
    reviewerInfo,
    coderInfo,
  });

  if (!sameModelFamily && reviewerProvenance && Array.isArray(reviewerProvenance.observedModels)) {
    for (const observed of reviewerProvenance.observedModels) {
      if (typeof observed !== 'string' || !observed.trim()) continue;
      const check = compareReviewerAndCoder({
        reviewerInfo: { model: observed.trim() },
        coderInfo,
      });
      if (check.sameModelFamily) {
        sameModelFamily = true;
        matchedFamily = check.matchedFamily;
        break;
      }
    }
  }

  const provenanceSummary =
    reviewerProvenance && typeof reviewerProvenance === 'object'
      ? {
          transport: reviewerProvenance.transport || 'litellm-auto-review',
          requestedModel: reviewerProvenance.requestedModel || null,
          responseModel: reviewerProvenance.responseModel || null,
          servedModel: reviewerProvenance.servedModel || null,
          servedProvider: reviewerProvenance.servedProvider || null,
          modelId: reviewerProvenance.modelId || null,
          modelGroup: reviewerProvenance.modelGroup || null,
          routeModel: reviewerProvenance.routeModel || null,
          callId: reviewerProvenance.callId || null,
          failover: Boolean(reviewerProvenance.failover),
          observedModels: Array.isArray(reviewerProvenance.observedModels)
            ? reviewerProvenance.observedModels
            : [],
        }
      : null;

  const independence = {
    seat: String(persona || 'governance').toLowerCase(),
    reviewerModel: reviewerInfo.model,
    reviewerFamily,
    coderModels: coderInfo.models,
    coderFamilies: coderInfo.families,
    modelSource: reviewerInfo.modelSource,
    bestEffort: reviewerInfo.bestEffort,
    sameModelFamily,
    ...(provenanceSummary ? { provenance: provenanceSummary } : {}),
  };

  if (!reviewerFamily) {
    return {
      ok: false,
      reason: 'unknown_model_family',
      effectiveModel: reviewerInfo.model,
      independence,
      message: `independent review refused: reviewer model "${reviewerInfo.model}" has an unknown model family (SF-P3)`,
    };
  }
  if (requireTrustedSource && !trustedSource) {
    return {
      ok: false,
      reason: 'untrusted_model_source',
      effectiveModel: reviewerInfo.model,
      independence,
      message: `independent review refused: reviewer model source "${reviewerInfo.modelSource}" is not a trusted server-side record (SF-P3)`,
    };
  }
  if (coderInfo.coderIsLlm && (coderInfo.coderControlPlaneUnknown || !coderInfo.families.length)) {
    return {
      ok: false,
      reason: 'unknown_model_family',
      effectiveModel: reviewerInfo.model,
      independence,
      message: `independent review refused: coder model family is unknown (${coderInfo.models.join(', ') || 'unrecorded'}); cannot verify model independence (SF-P3)`,
    };
  }
  if (sameModelFamily) {
    return {
      ok: false,
      reason: 'same_model_family',
      effectiveModel: reviewerInfo.model,
      independence,
      message: `independent review refused: reviewer model "${reviewerInfo.model}" (family "${matchedFamily}") matches coder model family "${matchedFamily}" (coder: ${coderInfo.models.join(', ')}) (SF-P3)`,
    };
  }
  return {
    ok: true,
    reason: null,
    effectiveModel: reviewerInfo.model,
    independence,
    message: null,
  };
}

/** True when a single repo-relative path is strictly inside `wiki/**` (no empty, `.`, `..`, or backslash segments). */
export function isWikiOnlyPath(filePath) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\\')) return false;
  const segs = filePath.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return false;
  return matchesAny(filePath, WIKI_REVIEWER_PATHS);
}

/**
 * Expand a PR file list (strings or GitHub file objects carrying `filename` and optional
 * `previous_filename` / `previousFilename`) into every touched path. Returns null (fail closed)
 * when the list is missing, empty, or contains any malformed item.
 */
function normalizeFileEntries(files) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const out = [];
  for (const entry of files) {
    if (typeof entry === 'string') {
      if (!entry) return null;
      out.push(entry);
    } else if (entry && typeof entry === 'object') {
      if (typeof entry.filename !== 'string' || !entry.filename) return null;
      out.push(entry.filename);
      const prev =
        entry.previous_filename !== undefined ? entry.previous_filename : entry.previousFilename;
      if (prev !== undefined && prev !== null) {
        if (typeof prev !== 'string' || !prev) return null;
        out.push(prev);
      }
    } else {
      return null;
    }
  }
  return out;
}

/** True when `files` is a non-empty list and every touched path (including rename origins) is strictly inside `wiki/**`. */
export function isWikiOnlyFiles(files) {
  const expanded = normalizeFileEntries(files);
  return Boolean(expanded?.every((f) => isWikiOnlyPath(f)));
}

/**
 * Look up the configured wiki-only reviewer persona for `(slug, repo)`, or null if absent/invalid.
 * Accepts a Map or plain object keyed by `"<slug> <owner/repo>"`.
 */
export function resolveTenantWikiReviewer({ slug, repo, tenantWikiReviewers = null } = {}) {
  const key = slug && repo ? `${slug} ${repo}` : '';
  if (!key || !tenantWikiReviewers) return null;
  let raw;
  if (tenantWikiReviewers instanceof Map) {
    raw = tenantWikiReviewers.get(key);
  } else if (typeof tenantWikiReviewers === 'object' && Object.hasOwn(tenantWikiReviewers, key)) {
    raw = tenantWikiReviewers[key];
  }
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return PERSONA_RE.test(normalized) ? normalized : null;
}

/**
 * Evaluate PL F8 independence rules (L202 + L203) for a tenant `approve` decision.
 * Returns either:
 *   { refused: true, reason, message, dispatcherPersona, persona, allowedSeats, wikiReviewer? }
 * or:
 *   { refused: false, sameModelFamily, effectiveModel, finding, independence }
 */
export async function evaluateTenantApproveIndependence({
  review,
  runner = null,
  auditEvents = [],
  runnerEntries = [],
  persona = '',
  callerModel = 'n/a',
  config = {},
  modelAuthState = null,
  files = undefined,
  loadFiles = null,
}) {
  const decidingPersona = String(persona || '')
    .trim()
    .toLowerCase();
  const dispatcherPersonas = [
    ...new Set(
      [
        extractDispatcherPersona(runner?.requester, review?.slug),
        ...(Array.isArray(runnerEntries)
          ? runnerEntries.map((e) => extractDispatcherPersona(e?.runner?.requester, review?.slug))
          : []),
      ].filter(Boolean),
    ),
  ];
  const dispatcherPersona = dispatcherPersonas[0] || null;
  const allowedSeats = normalizePersonaList(config.tenantReviewerPersonas);

  // L202: refuse an approve from any persona that dispatched a runner on this PR.
  if (decidingPersona && dispatcherPersonas.includes(decidingPersona)) {
    return {
      refused: true,
      reason: 'dispatcher-self-approve',
      persona: decidingPersona,
      dispatcherPersona: decidingPersona,
      allowedSeats,
      message: `approval refused: persona "${decidingPersona}" dispatched this runner and cannot approve its own work (PL F8)`,
    };
  }

  // L203a: only the configured tenant reviewer seat may submit `approve`, or the tenant's
  // configured `wikiReviewer` strictly for wiki-only (`wiki/**`) PRs on that wiki repository.
  let wikiScoped = false;
  if (!decidingPersona || !allowedSeats.includes(decidingPersona)) {
    const configuredWikiReviewer = resolveTenantWikiReviewer({
      slug: review?.slug,
      repo: review?.repo,
      tenantWikiReviewers: config.tenantWikiReviewers,
    });
    if (!decidingPersona || !configuredWikiReviewer || decidingPersona !== configuredWikiReviewer) {
      return {
        refused: true,
        reason: 'non-reviewer-seat',
        persona: decidingPersona || null,
        dispatcherPersona,
        allowedSeats,
        message: `approval refused: only the tenant reviewer seat (${allowedSeats.join(', ')}) may approve; got "${decidingPersona || 'none'}" (PL F8)`,
      };
    }
    const prFiles =
      files !== undefined
        ? files
        : typeof loadFiles === 'function'
          ? await loadFiles({ strict: true })
          : null;
    const expandedFiles = normalizeFileEntries(prFiles);
    if (!expandedFiles) {
      return {
        refused: true,
        reason: 'wiki-reviewer-files-unverified',
        persona: decidingPersona,
        dispatcherPersona,
        allowedSeats,
        wikiReviewer: configuredWikiReviewer,
        message: `approval refused: configured wiki reviewer "${decidingPersona}" may only approve wiki-only (wiki/**) pull requests on ${review?.repo || 'this repository'}, but changed files could not be verified (PL F8)`,
      };
    }
    if (!expandedFiles.every((f) => isWikiOnlyPath(f))) {
      const nonWiki = expandedFiles.filter((f) => !isWikiOnlyPath(f));
      return {
        refused: true,
        reason: 'wiki-reviewer-non-wiki-paths',
        persona: decidingPersona,
        dispatcherPersona,
        allowedSeats,
        wikiReviewer: configuredWikiReviewer,
        message: `approval refused: configured wiki reviewer "${decidingPersona}" may only approve wiki-only (wiki/**) pull requests on ${review?.repo || 'this repository'}; non-wiki paths: ${nonWiki.slice(0, 5).join(', ')} (PL F8)`,
      };
    }
    wikiScoped = true;
  }

  // L203b: resolve reviewer and coder models after spoke/role inheritance & failover.
  // For a wikiScoped persona, do not apply the tenant-wide string shorthand in tenantReviewerModels
  // (which belongs to the dedicated reviewer seat); require an explicit per-persona entry or fall
  // back to callerModel (best-effort).
  const reviewerInfo = await resolveTenantReviewerModel({
    slug: review?.slug,
    persona: decidingPersona,
    callerModel,
    config,
    modelAuthState,
    allowSlugShorthand: !wikiScoped,
  });
  const coderInfo = resolveCoderModelsForRunners({
    runnerEntries,
    runner,
    auditEvents,
    config,
    modelAuthState,
  });
  const { reviewerFamily, sameModelFamily, matchedFamily } = compareReviewerAndCoder({
    reviewerInfo,
    coderInfo,
  });
  const requireStrict = config.requireIndependentVerification === true;

  const independence = {
    seat: decidingPersona,
    ...(wikiScoped ? { wikiScoped: true } : {}),
    dispatcherPersona,
    reviewerModel: reviewerInfo.model,
    reviewerFamily,
    coderModels: coderInfo.models,
    coderFamilies: coderInfo.families,
    modelSource: reviewerInfo.modelSource,
    bestEffort: reviewerInfo.bestEffort,
    sameModelFamily,
  };

  if (requireStrict && !reviewerFamily) {
    return {
      refused: true,
      reason: 'unknown-reviewer-model-family',
      persona: decidingPersona,
      dispatcherPersona,
      allowedSeats,
      independence,
      message: `approval refused: reviewer model "${reviewerInfo.model}" has an unknown model family; independent review requires an identifiable model family`,
    };
  }

  if (
    requireStrict &&
    coderInfo.coderIsLlm &&
    (coderInfo.coderControlPlaneUnknown || !coderInfo.families.length)
  ) {
    return {
      refused: true,
      reason: 'unknown-coder-model-family',
      persona: decidingPersona,
      dispatcherPersona,
      allowedSeats,
      independence,
      message: `approval refused: coder model family is unknown (${coderInfo.models.join(', ') || 'unrecorded'}); independent review requires identifiable model families`,
    };
  }

  if (requireStrict && sameModelFamily) {
    return {
      refused: true,
      reason: 'same-model-family',
      persona: decidingPersona,
      dispatcherPersona,
      allowedSeats,
      independence,
      message: `approval refused: reviewer model "${reviewerInfo.model}" (family "${matchedFamily}") matches the coder model family "${matchedFamily}" (SF-P3)`,
    };
  }

  let finding = null;
  if (sameModelFamily) {
    const provenance = reviewerInfo.bestEffort
      ? `${reviewerInfo.modelSource}, best-effort`
      : reviewerInfo.modelSource;
    finding = `Approval downgraded to comment: reviewer model "${reviewerInfo.model}" (family "${matchedFamily}", source: ${provenance}) matches the coder model family "${matchedFamily}" (coder: ${coderInfo.models.join(', ')}). Independent review requires a different model family (PL F8); this review will not auto-merge.`;
  }

  return {
    refused: false,
    sameModelFamily,
    effectiveModel: reviewerInfo.model,
    finding,
    independence,
  };
}

const PASSING_STATES = new Set(['success', 'neutral', 'skipped']);

/**
 * Format raw `github.commitChecks(repo, sha)` output into a structured response for L207 so a
 * tenant builder seat can inspect and quote check runs, commit statuses, and failing checks.
 */
export function formatPullCheckResults({ review, pr = null, headSha, rawChecks }) {
  const unavailable = rawChecks?.unavailable || null;
  const missing = Array.isArray(rawChecks?.missing) ? rawChecks.missing : [];
  const missingPermissions = Array.isArray(rawChecks?.missingPermissions)
    ? rawChecks.missingPermissions
    : [];
  const partialOutcomes = Array.isArray(rawChecks?.partialOutcomes)
    ? rawChecks.partialOutcomes
    : [];

  const normalized = [];
  if (Array.isArray(rawChecks?.outcomes)) {
    for (const o of rawChecks.outcomes) {
      if (!o?.name) continue;
      const kind = o.kind === 'status' ? 'status' : 'check';
      const state = String(o.state || 'unknown').toLowerCase();
      const pending = state === 'pending';
      normalized.push({
        name: String(o.name),
        kind,
        status: pending ? 'pending' : 'completed',
        conclusion: pending ? null : state,
        state,
        id: o.id != null ? String(o.id) : null,
        url: typeof o.url === 'string' && o.url ? o.url : null,
        title: typeof o.title === 'string' && o.title ? o.title : null,
        summary:
          typeof o.summary === 'string' && o.summary
            ? o.summary
            : typeof o.description === 'string' && o.description
              ? o.description
              : null,
      });
    }
  } else if (Array.isArray(rawChecks?.names) && rawChecks.names.length) {
    const fallbackState =
      rawChecks.failed > 0 ? 'failure' : rawChecks.pending > 0 ? 'pending' : 'success';
    for (const name of rawChecks.names) {
      const pending = fallbackState === 'pending';
      normalized.push({
        name: String(name),
        kind: 'check',
        status: pending ? 'pending' : 'completed',
        conclusion: pending ? null : fallbackState,
        state: fallbackState,
        id: null,
        url: null,
        title: null,
        summary: null,
      });
    }
  }

  const checkRuns = normalized.filter((c) => c.kind === 'check');
  const commitStatuses = normalized.filter((c) => c.kind === 'status');
  const failedChecks = normalized.filter(
    (c) => c.state !== 'pending' && !PASSING_STATES.has(c.state),
  );
  const pendingCount =
    normalized.length > 0
      ? normalized.filter((c) => c.state === 'pending').length
      : Number(rawChecks?.pending || 0);
  const failedCount = normalized.length > 0 ? failedChecks.length : Number(rawChecks?.failed || 0);
  const totalCount = normalized.length > 0 ? normalized.length : Number(rawChecks?.total || 0);
  const passedCount = Math.max(0, totalCount - failedCount - pendingCount);

  let state;
  if (unavailable) state = 'unavailable';
  else if (totalCount === 0) state = 'none';
  else if (failedCount > 0) state = 'failing';
  else if (pendingCount > 0) state = 'pending';
  else state = 'passing';

  return {
    id: review.id,
    slug: review.slug,
    repo: review.repo,
    prNumber: review.prNumber,
    prUrl: review.prUrl,
    headSha,
    prState: pr?.state || 'open',
    draft: Boolean(pr?.draft),
    merged: Boolean(pr?.merged),
    state,
    summary: {
      total: totalCount,
      passed: passedCount,
      failed: failedCount,
      pending: pendingCount,
      superseded: Number(rawChecks?.superseded || 0),
    },
    checks: normalized,
    checkRuns,
    commitStatuses,
    failedChecks,
    ...(unavailable
      ? {
          unavailable,
          missing,
          ...(missingPermissions.length ? { missingPermissions } : {}),
          ...(partialOutcomes.length ? { partialOutcomes } : {}),
        }
      : {}),
  };
}
