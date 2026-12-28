// Catalog preflight for llm-proxy (LiteLLM): verify configured aliases together with their fallback
// rungs before a catalog change is adopted. LlmProxy.probe() answers for one alias per call; a
// fallback chain (`proxy_config.router_settings.fallbacks` in the fleet's llm/models.yaml) is only
// as good as its weakest rung, and nothing checked the chain as a whole.
//
// This module is the pure half: it reads no network, no clock and no file, and it never writes.
//
//   parseCatalogChains()  catalog names and fallback chains out of the models document (shape rules
//                         of fleet-template/ci/model_catalog_guard.py; a violation is an error)
//   planPreflight()       which names to probe, static problems, and the cost, stated up front
//   runPreflight()        the planned probes through an injected probeOne, bounded, never retried
//   judgePreflight()      per-rung outcomes and a fail-closed adoption verdict
//
// Safety invariants:
//   - Cost bound: at most `maxProbes` one-token completions per preflight. Over budget is a refusal,
//     never a silent truncation.
//   - Fail closed: an unreadable catalog, a malformed chain, an unknown name, a missing result, a
//     budget refusal or an empty plan all give `adoptable: false`.
//   - Output carries model names, statuses, latencies and sanitized errors only. A name that fails
//     MODEL_RE is reported by position, never echoed.

import { MODEL_RE } from './llmproxy.js';
import { getPath, parseYaml } from './miniyaml.js';
import { redactSecrets } from './redact.js';

export const PREFLIGHT_DEFAULTS = Object.freeze({ maxProbes: 20, maxRungsPerChain: 8 });

const MAX_ALIASES = 50;
const MAX_CONCURRENCY = 4;
const ERROR_CAP = 300;
const UNREACHABLE = 'llm-proxy unreachable';
const TIMEOUT_RE = /timed?[\s_-]*out/i;
const TIMEOUT_SUFFIX = ' (timeout)';
const STATIC_PROBLEMS = new Set(['missing-from-catalog', 'missing-from-proxy', 'chain-too-long']);

const isName = (v) => typeof v === 'string' && MODEL_RE.test(v);
const isMapping = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * Catalog names and fallback chains from the models document text.
 * Returns { catalog: string[], chains: Map<alias, rung[]>, errors: string[] }. Any error means the
 * document must not be trusted: a chain that breaks a shape rule is left out, never guessed.
 * A repeated model_name is one catalog entry (several deployments may share an alias); a repeated
 * chain alias is an error because the two rung lists cannot both be the chain.
 */
export function parseCatalogChains(yamlText) {
  const unreadable = { catalog: [], chains: new Map(), errors: ['catalog unreadable'] };
  if (typeof yamlText !== 'string') return unreadable;
  let doc;
  try {
    doc = parseYaml(yamlText);
  } catch {
    return unreadable;
  }
  if (!isMapping(doc)) return unreadable;

  const errors = [];
  const catalog = [];
  const chains = new Map();

  const modelList = getPath(doc, 'proxy_config.model_list');
  if (!Array.isArray(modelList)) errors.push('proxy_config.model_list must be a list');
  else {
    const seen = new Set();
    modelList.forEach((entry, i) => {
      const name = isMapping(entry) ? entry.model_name : undefined;
      if (!isName(name)) errors.push(`model_list[${i}]: model_name is not a valid model name`);
      else if (!seen.has(name)) {
        seen.add(name);
        catalog.push(name);
      }
    });
  }

  const proxyConfig = getPath(doc, 'proxy_config');
  const rs = isMapping(proxyConfig) ? proxyConfig.router_settings : undefined;
  if (rs === undefined || rs === null) return { catalog, chains, errors };
  if (!isMapping(rs)) {
    errors.push('router_settings must be a mapping');
    return { catalog, chains, errors };
  }
  const fallbacks = rs.fallbacks;
  if (fallbacks === undefined || fallbacks === null) return { catalog, chains, errors };
  if (!Array.isArray(fallbacks)) {
    errors.push('router_settings.fallbacks must be a list of {alias: [rung, ...]}');
    return { catalog, chains, errors };
  }
  fallbacks.forEach((item, i) => {
    const at = `fallbacks[${i}]`;
    if (!isMapping(item) || Object.keys(item).length !== 1) {
      errors.push(`${at}: each item is one {alias: [rung, ...]} mapping`);
      return;
    }
    const [[alias, rungs]] = Object.entries(item);
    if (!isName(alias)) {
      errors.push(`${at}: alias is not a valid model name`);
      return;
    }
    if (!Array.isArray(rungs) || rungs.length === 0) {
      errors.push(`${at}: fallback chain of ${alias} must be a nonempty list`);
      return;
    }
    if (!rungs.every(isName)) {
      errors.push(`${at}: fallback chain of ${alias} has a rung that is not a valid model name`);
      return;
    }
    if (!rungs.some((r) => r !== alias)) {
      errors.push(`${at}: fallback chain of ${alias} must contain a distinct fallback rung`);
      return;
    }
    if (chains.has(alias)) {
      errors.push(`${at}: fallback chain of ${alias} is declared twice`);
      return;
    }
    chains.set(alias, [...rungs]);
  });
  return { catalog, chains, errors };
}

function refusal(reason, extra = {}) {
  return {
    ok: false,
    reason,
    ...extra,
    probes: [],
    targets: [],
    probeCost: { completions: 0, maxTokensEach: 1 },
  };
}

/**
 * Decide what to probe. `ok` means "probing may run", not "the catalog is fine": static problems
 * are listed per target and always make the verdict non-adoptable in judgePreflight().
 *
 *   aliases       null verifies every alias that has a chain. A list (1..50 valid names) verifies
 *                 exactly those; a requested alias without a chain is verified as a primary alone.
 *   liveCatalog   names from LlmProxy.models(); when given, a name absent there is missing-from-proxy.
 *   errors        parseCatalogChains().errors; a non-empty list refuses the plan (catalog-invalid).
 *
 * A name with a static problem is not probed (it costs money to learn nothing new). A chain with
 * more than maxRungsPerChain distinct rungs is chain-too-long: the first maxRungsPerChain rungs are
 * planned and the alias can no longer pass.
 *
 * Refusals ({ ok: false, reason }, no probes): catalog-invalid, invalid-input, invalid-aliases,
 * no-targets (nothing to verify is not a pass), probe-budget-exceeded ({ planned, maxProbes }).
 */
export function planPreflight({
  catalog,
  chains,
  aliases = null,
  liveCatalog = null,
  maxProbes = PREFLIGHT_DEFAULTS.maxProbes,
  maxRungsPerChain = PREFLIGHT_DEFAULTS.maxRungsPerChain,
  errors = [],
} = {}) {
  if (!Array.isArray(errors) || errors.length > 0) return refusal('catalog-invalid');
  const chainMap =
    chains instanceof Map ? chains : isMapping(chains) ? new Map(Object.entries(chains)) : null;
  if (
    !Array.isArray(catalog) ||
    !catalog.every(isName) ||
    chainMap === null ||
    (liveCatalog !== null && !Array.isArray(liveCatalog)) ||
    !Number.isInteger(maxProbes) ||
    maxProbes < 1 ||
    !Number.isInteger(maxRungsPerChain) ||
    maxRungsPerChain < 1
  )
    return refusal('invalid-input');
  for (const [alias, rungs] of chainMap)
    if (
      !isName(alias) ||
      !Array.isArray(rungs) ||
      rungs.length === 0 ||
      !rungs.every(isName) ||
      !rungs.some((r) => r !== alias)
    )
      return refusal('invalid-input');
  if (
    aliases !== null &&
    (!Array.isArray(aliases) || aliases.length > MAX_ALIASES || !aliases.every(isName))
  )
    return refusal('invalid-aliases');

  const wanted = [...new Set(aliases ?? chainMap.keys())].sort();
  if (wanted.length === 0) return refusal('no-targets');

  const inCatalog = new Set(catalog);
  const inProxy = liveCatalog === null ? null : new Set(liveCatalog);
  const probes = new Set();
  const targets = wanted.map((alias) => {
    const distinct = [...new Set(chainMap.get(alias) ?? [])].filter((r) => r !== alias);
    const rungs = distinct.slice(0, maxRungsPerChain);
    const problems = [];
    if (distinct.length > maxRungsPerChain)
      problems.push({ name: alias, role: 'primary', problem: 'chain-too-long' });
    [alias, ...rungs].forEach((name, i) => {
      const role = i === 0 ? 'primary' : 'rung';
      let clean = true;
      if (!inCatalog.has(name)) {
        problems.push({ name, role, problem: 'missing-from-catalog' });
        clean = false;
      }
      if (inProxy && !inProxy.has(name)) {
        problems.push({ name, role, problem: 'missing-from-proxy' });
        clean = false;
      }
      if (clean) probes.add(name);
    });
    return { alias, rungs, static: problems };
  });

  if (probes.size > maxProbes)
    return refusal('probe-budget-exceeded', { planned: probes.size, maxProbes });
  const ordered = [...probes].sort();
  return {
    ok: true,
    probes: ordered,
    targets,
    probeCost: { completions: ordered.length, maxTokensEach: 1 },
  };
}

function validatePlan(plan, maxProbes = PREFLIGHT_DEFAULTS.maxProbes) {
  if (!Number.isInteger(maxProbes) || maxProbes < 1) return { ok: false, reason: 'invalid-input' };
  if (!isMapping(plan)) return { ok: false, reason: 'plan-missing' };
  if (plan.ok !== true) {
    return {
      ok: false,
      reason: typeof plan.reason === 'string' && plan.reason !== '' ? plan.reason : 'plan-missing',
    };
  }
  const { probes, targets, probeCost } = plan;
  if (!Array.isArray(probes) || !Array.isArray(targets) || targets.length === 0)
    return { ok: false, reason: 'invalid-plan' };
  if (
    !isMapping(probeCost) ||
    probeCost.completions !== probes.length ||
    probeCost.maxTokensEach !== 1
  )
    return { ok: false, reason: 'invalid-plan' };

  const probeSet = new Set();
  for (const name of probes) {
    if (!isName(name) || probeSet.has(name)) return { ok: false, reason: 'invalid-plan' };
    probeSet.add(name);
  }

  const seenAliases = new Set();
  const expectedProbes = new Set();
  const blockedNames = new Set();
  for (const target of targets) {
    if (!isMapping(target)) return { ok: false, reason: 'invalid-plan' };
    const { alias, rungs, static: problems } = target;
    if (!isName(alias) || seenAliases.has(alias)) return { ok: false, reason: 'invalid-plan' };
    if (!Array.isArray(rungs) || !Array.isArray(problems))
      return { ok: false, reason: 'invalid-plan' };
    seenAliases.add(alias);

    const seenRungs = new Set();
    for (const rung of rungs) {
      if (!isName(rung) || rung === alias || seenRungs.has(rung))
        return { ok: false, reason: 'invalid-plan' };
      seenRungs.add(rung);
    }

    const seenStatic = new Set();
    let targetBlockedPrimary = false;
    const targetBlockedRungs = new Set();
    for (const p of problems) {
      if (!isMapping(p)) return { ok: false, reason: 'invalid-plan' };
      const { name, role, problem } = p;
      if (!isName(name) || !STATIC_PROBLEMS.has(problem))
        return { ok: false, reason: 'invalid-plan' };
      const key = `${name}\0${role}\0${problem}`;
      if (seenStatic.has(key)) return { ok: false, reason: 'invalid-plan' };
      seenStatic.add(key);

      if (problem === 'chain-too-long') {
        if (role !== 'primary' || name !== alias) return { ok: false, reason: 'invalid-plan' };
      } else if (role === 'primary') {
        if (name !== alias) return { ok: false, reason: 'invalid-plan' };
        targetBlockedPrimary = true;
        blockedNames.add(name);
      } else if (role === 'rung') {
        if (!seenRungs.has(name)) return { ok: false, reason: 'invalid-plan' };
        targetBlockedRungs.add(name);
        blockedNames.add(name);
      } else {
        return { ok: false, reason: 'invalid-plan' };
      }
    }

    if (!targetBlockedPrimary) expectedProbes.add(alias);
    for (const rung of seenRungs) {
      if (!targetBlockedRungs.has(rung)) expectedProbes.add(rung);
    }
  }

  for (const name of expectedProbes) {
    if (blockedNames.has(name)) return { ok: false, reason: 'invalid-plan' };
  }
  if (probeSet.size !== expectedProbes.size) return { ok: false, reason: 'invalid-plan' };
  for (const name of expectedProbes) {
    if (!probeSet.has(name)) return { ok: false, reason: 'invalid-plan' };
  }
  if (probeSet.size > maxProbes) return { ok: false, reason: 'probe-budget-exceeded' };

  return { ok: true, probes: [...probeSet], probeSet, targets };
}

/**
 * Run the planned probes. probeOne(model) is injected (the route wraps LlmProxy.probe). The plan
 * must be structurally valid, consistent across probes/targets/probeCost, and within maxProbes
 * (default PREFLIGHT_DEFAULTS.maxProbes) before any worker launches. At most `concurrency` probes
 * are in flight (default 2, clamped to 1..4), each planned name is probed exactly once and never
 * retried: a retry would multiply the cost the plan reported. A throw becomes an unreachable
 * answer; an answer that is not an object is dropped, which the verdict reads as not-probed.
 * Plain-object answers are normalized to `{ ok, status, latencyMs, error }` with redacted, capped
 * error strings so headers, raw bodies, and extra fields are never retained. An invalid,
 * over-budget, or non-ok plan probes nothing.
 */
export async function runPreflight({
  plan,
  probeOne,
  concurrency = 2,
  maxProbes = PREFLIGHT_DEFAULTS.maxProbes,
} = {}) {
  const results = new Map();
  if (typeof probeOne !== 'function') return results;
  const checked = validatePlan(plan, maxProbes);
  if (!checked.ok) return results;
  const queue = [...checked.probes];
  const width = Number.isInteger(concurrency)
    ? Math.min(Math.max(concurrency, 1), MAX_CONCURRENCY)
    : 2;
  const worker = async () => {
    while (queue.length > 0) {
      const model = queue.shift();
      try {
        const answer = await probeOne(model);
        if (isMapping(answer)) results.set(model, normalizeProbeResult(answer));
      } catch {
        results.set(model, { ok: false, status: null, latencyMs: null, error: UNREACHABLE });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, queue.length) }, worker));
  return results;
}

/** Redact secret shapes from a string error; only a string is ever copied. */
function redactError(error) {
  if (typeof error !== 'string' || error === '') return 'upstream error';
  return redactSecrets(error).text;
}

function normalizeProbeResult(answer) {
  const ok = answer.ok === true;
  const status = Number.isInteger(answer.status) ? answer.status : null;
  const latencyMs =
    Number.isFinite(answer.latencyMs) && answer.latencyMs >= 0 ? answer.latencyMs + 0 : null;
  if (ok) return { ok: true, status, latencyMs, error: null };
  const redacted = redactError(answer.error);
  let error = redacted.slice(0, ERROR_CAP);
  if (status === null && TIMEOUT_RE.test(redacted) && !TIMEOUT_RE.test(error)) {
    error = `${redacted.slice(0, ERROR_CAP - TIMEOUT_SUFFIX.length)}${TIMEOUT_SUFFIX}`;
  }
  return { ok: false, status, latencyMs, error };
}

function record(name, role, problems, result) {
  const base = { name, role, ok: false, status: null, latencyMs: null };
  if (problems.length > 0)
    return { ...base, outcome: 'static-problem', error: problems.join(', ') };
  if (!isMapping(result)) return { ...base, outcome: 'not-probed', error: null };
  const status = Number.isInteger(result.status) ? result.status : null;
  const latencyMs =
    Number.isFinite(result.latencyMs) && result.latencyMs >= 0 ? result.latencyMs : null;
  if (result.ok === true)
    return { name, role, ok: true, status, latencyMs, outcome: 'pass', error: null };
  const redacted = redactError(result.error);
  const error = redacted.slice(0, ERROR_CAP);
  let outcome = 'fail';
  if (status === 408 || status === 504) outcome = 'timeout';
  else if (status === null) outcome = TIMEOUT_RE.test(redacted) ? 'timeout' : 'unreachable';
  return { ...base, status, latencyMs, outcome, error };
}

/**
 * Turn probe results into the adoption verdict. `results` is a Map or object keyed by model name
 * with values shaped like the probe() answer ({ ok, status, latencyMs, error }).
 *
 * Rung outcome: pass (ok is exactly true), fail (an upstream status), timeout (no status and a
 * timeout message, or 408/504), unreachable (no status), not-probed (no result), static-problem
 * (the plan found the name missing; this wins over any result, and `error` names the problem).
 * chain-too-long is a problem of the chain, not of a name: the primary keeps its probe outcome.
 *
 * Alias verdict, first match wins:
 *   fail      the primary did anything but pass or go unprobed (fail, timeout, unreachable, static)
 *   unknown   the primary was not probed
 *   degraded  the primary passes and a rung is broken (fail, timeout, unreachable, static)
 *   unknown   a rung was not probed, or the chain is too long to verify whole
 *   pass      the primary and every rung pass
 *
 * adoptable is true only when the plan is structurally valid, within maxProbes (default
 * PREFLIGHT_DEFAULTS.maxProbes), covers every required target name in plan.probes, has at least one
 * alias, and every verdict is pass. A refused, invalid, or over-budget plan reports its `reason`
 * and every listed alias as unknown.
 */
export function judgePreflight({ plan, results, maxProbes = PREFLIGHT_DEFAULTS.maxProbes } = {}) {
  const lookup =
    results instanceof Map
      ? (name) => results.get(name)
      : isMapping(results)
        ? (name) => (Object.hasOwn(results, name) ? results[name] : undefined)
        : () => undefined;
  const checked = validatePlan(plan, maxProbes);
  const planOk = checked.ok;
  const plannedProbes = checked.ok ? checked.probeSet : null;
  const targets = checked.ok
    ? checked.targets
    : isMapping(plan) && Array.isArray(plan.targets)
      ? plan.targets
      : [];
  const summary = { pass: 0, degraded: 0, fail: 0, unknown: 0 };

  const aliases = targets.map((target) => {
    if (!isMapping(target)) {
      summary.unknown += 1;
      return {
        alias: null,
        primary: record(null, 'primary', [], undefined),
        rungs: [],
        verdict: 'unknown',
      };
    }
    const rawProblems = Array.isArray(target.static) ? target.static : [];
    const malformedStatic =
      (target.static !== undefined && !Array.isArray(target.static)) ||
      rawProblems.some((p) => !isMapping(p) || typeof p.problem !== 'string');
    const malformedRungs = target.rungs !== undefined && !Array.isArray(target.rungs);
    const problems = rawProblems.filter((p) => isMapping(p) && typeof p.problem === 'string');
    const judge = (name, role) => {
      const validName = isName(name) ? name : null;
      return record(
        validName,
        role,
        validName
          ? problems
              .filter(
                (p) => p.name === validName && p.role === role && p.problem !== 'chain-too-long',
              )
              .map((p) => p.problem)
          : [],
        planOk && validName && plannedProbes.has(validName) ? lookup(validName) : undefined,
      );
    };
    const alias = isName(target.alias) ? target.alias : null;
    const primary = judge(target.alias, 'primary');
    const rungs = (Array.isArray(target.rungs) ? target.rungs : []).map((r) => judge(r, 'rung'));
    const broken = (r) => r.outcome !== 'pass' && r.outcome !== 'not-probed';
    const tooLong = problems.some((p) => p.problem === 'chain-too-long');
    let verdict = 'pass';
    if (!planOk || malformedStatic || malformedRungs) verdict = 'unknown';
    else if (primary.outcome === 'not-probed') verdict = 'unknown';
    else if (primary.outcome !== 'pass') verdict = 'fail';
    else if (rungs.some(broken)) verdict = 'degraded';
    else if (tooLong || rungs.some((r) => r.outcome === 'not-probed')) verdict = 'unknown';
    summary[verdict] += 1;
    return { alias, primary, rungs, verdict };
  });

  const out = {
    adoptable: planOk && aliases.length > 0 && summary.pass === aliases.length,
    aliases,
    summary,
    probeCost: {
      completions: planOk ? checked.probes.length : 0,
      maxTokensEach: 1,
    },
  };
  if (!planOk) out.reason = checked.reason;
  return out;
}
