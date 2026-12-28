// Hub admin policy (PRD hub-admin-kit F7, F9; PRD hub-admin-assistant-kit 8.1-8.3, 9.2, A8):
// policies/hub-admin.yaml in the hub's fleet repo, read from `main` (cached 60 s like delegation.yaml),
// validated against hub-admin-policy.v1, merged with the baked kit defaults (/kit/hub-admin-assistant/),
// checked against the non-removable security floor, and served read-only on GET /api/hub/admin-policy
// (MCP operator_policy). Off unless HUB_ADMIN_POLICY_ENABLED: the route answers 503 and the
// Decision needed: reply check does nothing. The schema copies in ./schemas are byte-identical to schemas/ (test).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYamlDoc } from 'yaml';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { canonicalJson } from './plans-contract.js';

export const HUB_ADMIN_POLICY_SCHEMA = JSON.parse(
  readFileSync(new URL('./schemas/hub-admin-policy.v1.json', import.meta.url), 'utf8'),
);
export const KIT_ACTION_SCHEMA = JSON.parse(
  readFileSync(new URL('./schemas/kit-action.v1.json', import.meta.url), 'utf8'),
);
export const DEFAULT_DECISION_PREFIX = 'Decision needed:';
export const DEFAULT_KIT_DIR = '/kit/hub-admin-assistant';

const REPO_KIT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../kit/hub-admin-assistant',
);

const TYPES = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: Number.isInteger,
  boolean: (v) => typeof v === 'boolean',
};

/**
 * The JSON Schema subset hub-admin-policy.v1 uses: type, const, enum, pattern, min/maxLength, minimum, maximum,
 * required, properties, additionalProperties, propertyNames, items, uniqueItems, minItems, oneOf, and local $ref.
 * oneOf must match exactly one alternative. Returns error strings (`path: problem`), empty when valid. The fleet
 * CI guard is the strict gate; this is the runtime check. `rice` is review order only: this function does not
 * read merge classes, and `rice.alters_merge_policy` cannot be true.
 */
export function validateAgainst(schema, value, root = schema, path = '') {
  const at = path || '(top)';
  if (schema.$ref) {
    const name = schema.$ref.replace(/^#\/\$defs\//, '');
    return validateAgainst(root.$defs[name], value, root, path);
  }
  const errors = [];
  if (schema.type && !TYPES[schema.type](value)) return [`${at}: must be ${schema.type}`];
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.map((sub) => validateAgainst(sub, value, root, path));
    const passed = matches.filter((errs) => errs.length === 0).length;
    if (passed !== 1) return [`${at}: must match exactly one allowed shape`, ...matches.flat()];
  }
  if ('const' in schema && value !== schema.const)
    errors.push(`${at}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value))
    errors.push(`${at}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      errors.push(`${at}: does not match ${schema.pattern}`);
    if (schema.minLength != null && value.length < schema.minLength)
      errors.push(`${at}: too short`);
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push(`${at}: too long`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum)
      errors.push(`${at}: below ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum)
      errors.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length)
      errors.push(`${at}: items must be unique`);
    if (schema.minItems != null && value.length < schema.minItems)
      errors.push(`${at}: too few items`);
    if (schema.items)
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
      value.forEach((item, i) =>
        errors.push(...validateAgainst(schema.items, item, root, `${path}[${i}]`)),
      );
  }
  if (TYPES.object(value)) {
    for (const key of schema.required || [])
      if (!(key in value)) errors.push(`${at}: ${key} is required`);
    const props = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      const sub = path ? `${path}.${key}` : key;
      if (schema.propertyNames)
        errors.push(...validateAgainst(schema.propertyNames, key, root, `${sub} (name)`));
      if (props[key]) errors.push(...validateAgainst(props[key], child, root, sub));
      else if (schema.additionalProperties === false) errors.push(`${at}: unknown key ${key}`);
      else if (TYPES.object(schema.additionalProperties))
        errors.push(...validateAgainst(schema.additionalProperties, child, root, sub));
    }
  }
  return errors;
}

export function validateHubAdminPolicy(doc) {
  return validateAgainst(HUB_ADMIN_POLICY_SCHEMA, doc);
}

/** Validate a `kit-action.v1` YAML document, enforcing PRD 7.1 / A17 protected_effect executor constraint. */
export function validateKitAction(doc) {
  const errors = validateAgainst(KIT_ACTION_SCHEMA, doc);
  if (TYPES.object(doc) && doc.protected_effect === true && doc.executor !== 'attended') {
    errors.push(
      `executor: protected_effect actions may only use executor 'attended' (got ${JSON.stringify(doc.executor)})`,
    );
  }
  return errors;
}

/** Parse a policy duration string (`30m`, `24h`, `3d`) into seconds, or null if invalid. */
export function parseDurationSeconds(value) {
  if (typeof value !== 'string') return null;
  const m = /^([1-9][0-9]*)([mhd])$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const mult = m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : 86400;
  return n * mult;
}

function sha256Canonical(obj) {
  return `sha256:${createHash('sha256').update(canonicalJson(obj), 'utf8').digest('hex')}`;
}

function deepClone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

/** Merge kit defaults with overlay: maps merge key by key, lists replace, scalars override (PRD 8.2). */
function mergePolicyLayers(base, overlay) {
  if (!TYPES.object(base) || !TYPES.object(overlay)) return deepClone(overlay);
  const out = deepClone(base);
  for (const [k, v] of Object.entries(overlay)) {
    if (v === undefined) continue;
    if (TYPES.object(v) && TYPES.object(out[k])) {
      out[k] = mergePolicyLayers(out[k], v);
    } else {
      out[k] = deepClone(v);
    }
  }
  return out;
}

function resolveKitDir(explicitDir) {
  if (explicitDir) return explicitDir;
  if (process.env.AXLE_KIT_DIR && existsSync(process.env.AXLE_KIT_DIR)) {
    return process.env.AXLE_KIT_DIR;
  }
  if (existsSync(DEFAULT_KIT_DIR)) return DEFAULT_KIT_DIR;
  if (existsSync(REPO_KIT_DIR)) return REPO_KIT_DIR;
  return DEFAULT_KIT_DIR;
}

const KIT_CACHE = new Map();

/**
 * Load kit defaults, security floor, and vetted `kit-action.v1` action definitions from the baked
 * `/kit/hub-admin-assistant/` directory (or repo-relative fallback during tests).
 */
export function loadKitAssets(kitDir = '') {
  const dir = resolveKitDir(kitDir);
  if (KIT_CACHE.has(dir)) return KIT_CACHE.get(dir);
  const defaultsPath = path.join(dir, 'policy-defaults.yaml');
  const floorPath = path.join(dir, 'security-floor.yaml');
  const defaults = parseYamlDoc(readFileSync(defaultsPath, 'utf8'));
  const securityFloor = parseYamlDoc(readFileSync(floorPath, 'utf8'));
  const actions = {};
  const actionsDir = path.join(dir, 'actions');
  if (existsSync(actionsDir)) {
    for (const entry of readdirSync(actionsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const actionFile = path.join(actionsDir, entry.name, 'action.yaml');
      if (!existsSync(actionFile)) continue;
      const parsed = parseYamlDoc(readFileSync(actionFile, 'utf8'));
      const errs = validateKitAction(parsed);
      if (errs.length > 0) {
        throw new Error(`invalid kit action ${entry.name}: ${errs.join('; ')}`);
      }
      if (parsed.id !== entry.name) {
        throw new Error(`kit action id ${parsed.id} does not match directory ${entry.name}`);
      }
      actions[parsed.id] = parsed;
    }
  }
  const version = String(defaults?.version || '1.0.0');
  const securityFloorVersion = String(securityFloor?.version || 'v1');
  const sha = sha256Canonical({ version, defaults, securityFloor, actions });
  const loaded = Object.freeze({
    dir,
    version,
    sha,
    defaults,
    securityFloor,
    securityFloorVersion,
    actions,
  });
  KIT_CACHE.set(dir, loaded);
  return loaded;
}

function hasNonEmptyTargets(targetEntry) {
  if (!TYPES.object(targetEntry)) return false;
  return Object.values(targetEntry).some((v) => Array.isArray(v) && v.length > 0);
}

/**
 * Resolve a validated overlay document against the kit defaults and non-removable security floor
 * (PRD hub-admin-assistant-kit 8.2, 8.3, 7.1, 7.7, 9.7, A8).
 * Returns `{ resolved, resolvedSha, errors, kit: { version, sha }, securityFloorVersion }`.
 */
export function resolveHubAdminPolicy(overlay, kit = loadKitAssets()) {
  const schemaErrors = validateHubAdminPolicy(overlay);
  if (schemaErrors.length > 0) {
    return {
      resolved: null,
      resolvedSha: '',
      errors: schemaErrors,
      kit: { version: kit.version, sha: kit.sha },
      securityFloorVersion: kit.securityFloorVersion,
    };
  }

  const floor = kit.securityFloor;
  const defaults = deepClone(kit.defaults);
  delete defaults.version;
  const resolved = mergePolicyLayers(defaults, overlay);
  const errors = [];

  // 1. Plan TTL floor (min 60s, max 72h / 259200s; PRD 7.3, 8.2)
  const minTtl = Number(floor?.plans?.min_ttl_seconds ?? 60);
  const maxTtl = Number(floor?.plans?.max_ttl_seconds ?? 259200);
  const plansObj = TYPES.object(resolved.plans) ? resolved.plans : {};
  let ttlSeconds = plansObj.ttl_seconds;
  if (typeof overlay?.plans?.ttl === 'string') {
    const parsedTtl = parseDurationSeconds(overlay.plans.ttl);
    if (parsedTtl == null) {
      errors.push(`plans.ttl: invalid duration ${JSON.stringify(overlay.plans.ttl)}`);
    } else if (
      typeof overlay?.plans?.ttl_seconds === 'number' &&
      overlay.plans.ttl_seconds !== parsedTtl
    ) {
      errors.push('plans: ttl and ttl_seconds disagree');
    } else {
      ttlSeconds = parsedTtl;
    }
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < minTtl || ttlSeconds > maxTtl) {
    errors.push(
      `plans.ttl: ${ttlSeconds}s violates security floor bounds (${minTtl}s..${maxTtl}s / 72h)`,
    );
  }
  resolved.plans = { ...plansObj, ttl_seconds: ttlSeconds, ttlSeconds };

  // 2. Action cooldown normalization
  const actionsObj = TYPES.object(resolved.actions) ? resolved.actions : {};
  let cooldownSeconds = actionsObj.cooldown_seconds;
  if (typeof overlay?.actions?.cooldown === 'string') {
    const parsedCooldown = parseDurationSeconds(overlay.actions.cooldown);
    if (parsedCooldown == null) {
      errors.push(`actions.cooldown: invalid duration ${JSON.stringify(overlay.actions.cooldown)}`);
    } else {
      cooldownSeconds = parsedCooldown;
    }
  }
  resolved.actions = { ...actionsObj, cooldown_seconds: cooldownSeconds, cooldownSeconds };

  // 3. Protected effects cannot be allowed or auto-run (PRD 7.1, 8.2)
  const protectedEffectIds = new Set(
    Array.isArray(floor?.protected_effects) ? floor.protected_effects : [],
  );
  const allowList = Array.isArray(resolved.actions.allow) ? resolved.actions.allow : [];
  for (const id of allowList) {
    const def = kit.actions[id];
    if (
      protectedEffectIds.has(id) ||
      def?.protected_effect === true ||
      def?.executor === 'attended'
    ) {
      errors.push(
        `actions.allow: ${id} is a protected_effect or attended action and cannot be enabled by overlay`,
      );
    }
  }

  // 4. auto_run and routines.authority constraints (PRD 7.7, 8.2).
  // A restricted action class (cloud power) is never auto_run, even when an overlay lists it.
  const restrictedNeverAuto = new Set();
  const restrictedClasses = Array.isArray(floor?.restricted_action_classes)
    ? floor.restricted_action_classes
    : [];
  for (const entry of restrictedClasses) {
    if (entry?.auto_run !== 'never') continue;
    for (const id of Array.isArray(entry.actions) ? entry.actions : []) restrictedNeverAuto.add(id);
  }
  const reqRisk = floor?.auto_run?.required_risk || 'low';
  const reqIdemp = floor?.auto_run?.required_idempotency || 'natural';
  const reqTargets = floor?.auto_run?.require_targets !== false;
  const reqCooldown = floor?.auto_run?.require_cooldown !== false;
  const targetsMap = TYPES.object(resolved.actions.targets) ? resolved.actions.targets : {};

  const checkAutoAction = (sourcePath, actionId) => {
    if (restrictedNeverAuto.has(actionId)) {
      errors.push(`${sourcePath}: ${actionId} is in a restricted action class and cannot auto-run`);
      return;
    }
    const def = kit.actions[actionId];
    if (protectedEffectIds.has(actionId)) {
      errors.push(`${sourcePath}: ${actionId} is a protected_effect and cannot auto-run`);
      return;
    }
    if (!def) {
      errors.push(`${sourcePath}: ${actionId} is not in the vetted kit action library`);
      return;
    }
    if (def.protected_effect === true || def.executor === 'attended') {
      errors.push(`${sourcePath}: ${actionId} is protected_effect/attended and cannot auto-run`);
    }
    if (def.risk !== reqRisk) {
      errors.push(
        `${sourcePath}: ${actionId} has risk ${def.risk}; security floor requires risk=${reqRisk}`,
      );
    }
    if (def.idempotency !== reqIdemp) {
      errors.push(
        `${sourcePath}: ${actionId} has idempotency ${def.idempotency}; security floor requires idempotency=${reqIdemp}`,
      );
    }
    if (reqTargets && !hasNonEmptyTargets(targetsMap[actionId])) {
      errors.push(
        `${sourcePath}: ${actionId} requires explicit actions.targets.${actionId} constraints`,
      );
    }
    if (reqCooldown && !(Number.isFinite(cooldownSeconds) && cooldownSeconds > 0)) {
      errors.push(`${sourcePath}: ${actionId} requires a positive actions.cooldown_seconds`);
    }
  };

  for (const id of Array.isArray(resolved.actions.auto_run) ? resolved.actions.auto_run : []) {
    checkAutoAction('actions.auto_run', id);
  }
  const routineAuth = TYPES.object(resolved.routines?.authority) ? resolved.routines.authority : {};
  for (const [routineName, actionIds] of Object.entries(routineAuth)) {
    for (const id of Array.isArray(actionIds) ? actionIds : []) {
      checkAutoAction(`routines.authority.${routineName}`, id);
    }
  }

  // 5. assistant_merge security floor: core locked to never, minimum protected_paths non-removable (PRD 9.7, 8.2)
  const floorProtectedPaths = Array.isArray(floor?.assistant_merge?.protected_paths)
    ? floor.assistant_merge.protected_paths
    : [];
  const allowedCore = Array.isArray(floor?.assistant_merge?.allowed_core_modes)
    ? floor.assistant_merge.allowed_core_modes
    : ['never'];
  const mergeCfg = TYPES.object(resolved.assistant_merge) ? resolved.assistant_merge : {};
  if (!allowedCore.includes(mergeCfg.core || 'never')) {
    errors.push(
      `assistant_merge.core: ${JSON.stringify(mergeCfg.core)} violates security floor (must be ${allowedCore.join(', ')})`,
    );
  }
  const overlayExtraPaths = Array.isArray(overlay?.assistant_merge?.protected_paths)
    ? overlay.assistant_merge.protected_paths
    : [];
  for (const pat of overlayExtraPaths) {
    if (typeof pat === 'string' && pat.trim().startsWith('!')) {
      errors.push(
        `assistant_merge.protected_paths: negated pattern ${JSON.stringify(pat)} cannot remove security-floor paths`,
      );
    }
  }
  const combinedProtectedPaths = [...new Set([...floorProtectedPaths, ...overlayExtraPaths])];
  resolved.assistant_merge = {
    class_a: mergeCfg.class_a || 'never',
    class_b: mergeCfg.class_b || 'never',
    core: 'never',
    protected_paths: combinedProtectedPaths,
  };
  resolved.protected_paths = combinedProtectedPaths;

  if (errors.length > 0) {
    return {
      resolved: null,
      resolvedSha: '',
      errors,
      kit: { version: kit.version, sha: kit.sha },
      securityFloorVersion: kit.securityFloorVersion,
    };
  }

  const resolvedSha = sha256Canonical({
    kitSha: kit.sha,
    securityFloorVersion: kit.securityFloorVersion,
    resolved,
  });

  return {
    resolved,
    resolvedSha,
    errors: [],
    kit: { version: kit.version, sha: kit.sha },
    securityFloorVersion: kit.securityFloorVersion,
  };
}

function callerMatches(principal, caller) {
  if (caller.kind === 'hub-agent')
    return principal?.kind === 'hub-agent' && principal.persona === caller.persona;
  if (caller.kind === 'service-account' || caller.kind === 'assistant')
    return (
      (principal?.kind === 'service-account' || principal?.kind === 'assistant') &&
      principal.client === caller.clientId
    );
  return false;
}

/**
 * Who may read: the hub token, a human hub-admin bound to the hub, a restricted row-scoped assistant
 * session bound to the hub, and the chart-listed assistant callers (HUB_ADMIN_POLICY_CALLERS).
 * Every other hub agent and every spoke principal is refused.
 */
export function hubAdminPolicyReader(principal, callers = []) {
  if (principal?.kind === 'hub') return true;
  if (principal?.kind === 'human')
    return principal.role === 'hub-admin' && principal.binding === 'hub';
  if (
    principal?.kind === 'assistant' &&
    principal.tier === 'restricted' &&
    principal.binding === 'hub'
  )
    return true;
  return callers.some((caller) => callerMatches(principal, caller));
}

/** Escape a handle for a RegExp. */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * F9: a chat message that starts with the decision prefix must mention the hub admin's handle (`@handle` as a whole
 * word). Returns the refusal text, or '' when the message passes or is not a decision.
 */
export function decisionMentionRefusal(message, policy) {
  if (!policy) return '';
  const prefix = policy.decision_mention?.prefix || DEFAULT_DECISION_PREFIX;
  const handle = policy.handles?.hub_admin;
  if (!handle || typeof message !== 'string' || !message.trimStart().startsWith(prefix)) return '';
  if (new RegExp(`(^|[^A-Za-z0-9._-])@${escapeRe(handle)}(?![A-Za-z0-9_-])`, 'i').test(message))
    return '';
  return `a message that starts with "${prefix}" must mention the hub admin: add @${handle} (policies/hub-admin.yaml handles.hub_admin)`;
}

export class HubAdminPolicy {
  /**
   * @param {object} opts
   * @param {{ getFile(repo: string, path: string, ref: string): Promise<{ text: string, sha: string, commitSha?: string } | null> } | null} opts.github
   * @param {{ enabled?: boolean, repo?: string, base?: string, path?: string, cacheSeconds?: number, callers?: object[], kitDir?: string }} opts.config
   */
  constructor({
    github = null,
    config = {},
    audit = null,
    slug = 'hub',
    now = Date.now,
    kit = null,
  } = {}) {
    this.github = github;
    this.config = {
      enabled: config.enabled === true,
      repo: config.repo || '',
      base: config.base || 'main',
      path: config.path || 'policies/hub-admin.yaml',
      cacheSeconds: config.cacheSeconds ?? 60,
      callers: Array.isArray(config.callers) ? config.callers : [],
      kitDir: config.kitDir || '',
    };
    this.audit = audit;
    this.slug = slug;
    this.now = now;
    this.kit = kit || loadKitAssets(this.config.kitDir);
    this.cache = null;
    this.lastGood = null;
  }

  get enabled() {
    return this.config.enabled && Boolean(this.github && this.config.repo);
  }

  /**
   * Load and resolve the overlay against kit defaults and security floor.
   * When an overlay fails after a previously valid load, `stale` is true and `lastGood` is retained
   * for diagnostic GET reads only (never grants authority).
   */
  async load({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.cache && this.cache.exp > this.now()) return this.cache.value;
    const fetchedAt = new Date(this.now()).toISOString();
    const value = {
      valid: false,
      stale: false,
      policy: null,
      resolved: null,
      resolvedSha: '',
      kit: { version: this.kit.version, sha: this.kit.sha },
      securityFloorVersion: this.kit.securityFloorVersion,
      overlay: { commitSha: '', blobSha: '' },
      errors: [],
      sha: '',
      path: this.config.path,
      repo: this.config.repo,
      fetchedAt,
      readError: null,
    };

    let file;
    try {
      file = await this.github.getFile(this.config.repo, this.config.path, this.config.base);
    } catch (err) {
      if (!this.lastGood) throw err;
      value.stale = true;
      value.readError = err.message || String(err);
      value.errors = [`hub admin policy read failed: ${value.readError}`];
      this.cache = { value, exp: this.now() + this.config.cacheSeconds * 1000 };
      return value;
    }

    if (!file) {
      value.errors = [`${this.config.path} is not on ${this.config.base}`];
    } else {
      value.sha = file.sha;
      value.overlay = { commitSha: file.commitSha || file.sha, blobSha: file.sha };
      let doc = null;
      try {
        doc = parseYamlDoc(file.text);
      } catch (err) {
        value.errors = [`not YAML: ${err.message}`];
      }
      if (doc !== null && !value.errors.length) {
        const res = resolveHubAdminPolicy(doc, this.kit);
        value.errors = res.errors;
        if (!value.errors.length) {
          value.valid = true;
          value.policy = doc;
          value.resolved = res.resolved;
          value.resolvedSha = res.resolvedSha;
          this.lastGood = deepClone({
            schema: doc.schema,
            repo: value.repo,
            path: value.path,
            sha: value.sha,
            fetchedAt: value.fetchedAt,
            policy: doc,
            resolved: res.resolved,
            resolvedSha: res.resolvedSha,
            kit: value.kit,
            securityFloorVersion: value.securityFloorVersion,
            overlay: value.overlay,
          });
        }
      }
    }
    if (!value.valid && this.lastGood) {
      value.stale = true;
    }
    this.cache = { value, exp: this.now() + this.config.cacheSeconds * 1000 };
    return value;
  }

  /** GET /api/hub/admin-policy. Preserves legacy fields and adds resolved/kit/overlay/stale. */
  async get(principal) {
    if (!this.enabled)
      throw new HttpError(503, 'hub admin policy is not configured (HUB_ADMIN_POLICY_ENABLED)');
    if (!hubAdminPolicyReader(principal, this.config.callers))
      throw new HttpError(403, 'hub admin policy is for the hub admin and the assistant callers');
    let value;
    try {
      value = await this.load();
    } catch (err) {
      throw new HttpError(502, `hub admin policy read failed: ${err.message}`);
    }
    if (!value.valid) {
      if (value.stale && this.lastGood) {
        if (this.audit) {
          try {
            await this.audit.append({
              slug: this.slug,
              event: 'hub-admin-policy.read',
              actor: actorOf(principal),
              subject: value.path,
              data: { sha: this.lastGood.sha, resolvedSha: this.lastGood.resolvedSha, stale: true },
            });
          } catch (err) {
            log.warn('hub admin policy audit failed', { error: err.message });
          }
        }
        return {
          ...deepClone(this.lastGood),
          stale: true,
          staleErrors: value.errors.slice(0, 20),
        };
      }
      throw new HttpError(422, 'hub admin policy is invalid', {
        errors: value.errors.slice(0, 20),
        path: value.path,
      });
    }
    if (this.audit) {
      try {
        await this.audit.append({
          slug: this.slug,
          event: 'hub-admin-policy.read',
          actor: actorOf(principal),
          subject: value.path,
          data: { sha: value.sha, resolvedSha: value.resolvedSha, stale: false },
        });
      } catch (err) {
        log.warn('hub admin policy audit failed', { error: err.message });
      }
    }
    return {
      schema: value.policy.schema,
      repo: value.repo,
      path: value.path,
      sha: value.sha,
      fetchedAt: value.fetchedAt,
      policy: value.policy,
      resolved: value.resolved,
      resolvedSha: value.resolvedSha,
      kit: value.kit,
      securityFloorVersion: value.securityFloorVersion,
      overlay: value.overlay,
      stale: false,
    };
  }

  /**
   * Authoritative resolved policy for plan recording, approval, and execution (PRD 8.2, 8.3).
   * Always fail-closed: returns `{ valid: false, stale, error, errors }` whenever missing, invalid,
   * read-failed, or stale (a stale diagnostic copy grants nothing).
   */
  async resolveForPlans({ forceRefresh = true } = {}) {
    if (!this.enabled) {
      return { valid: false, stale: false, error: 'hub admin policy is not enabled', errors: [] };
    }
    let value;
    try {
      value = await this.load({ forceRefresh });
    } catch (err) {
      return {
        valid: false,
        stale: Boolean(this.lastGood),
        error: `hub admin policy read failed: ${err.message}`,
        errors: [err.message || String(err)],
      };
    }
    if (!value.valid || value.stale || !value.resolved) {
      return {
        valid: false,
        stale: Boolean(value.stale),
        error: value.stale
          ? `operator policy is stale/invalid: ${value.errors.join('; ')}`
          : `operator policy is invalid: ${value.errors.join('; ')}`,
        errors: value.errors || [],
      };
    }
    return {
      valid: true,
      stale: false,
      policy: value.resolved,
      resolved: value.resolved,
      resolvedSha: value.resolvedSha,
      securityFloorVersion: value.securityFloorVersion,
      kit: value.kit,
      overlay: value.overlay,
    };
  }

  /** The valid policy, or null (off, missing, invalid, stale, or read failed). Never throws. */
  async current() {
    if (!this.enabled) return null;
    try {
      const loaded = await this.load();
      return loaded.valid && !loaded.stale ? loaded.policy : null;
    } catch (err) {
      log.warn('hub admin policy read failed', { error: err.message });
      return null;
    }
  }

  /** F9 guard for chat writes. '' when the check passes or the policy is off. */
  async checkMessage(message) {
    return decisionMentionRefusal(message, await this.current());
  }
}
