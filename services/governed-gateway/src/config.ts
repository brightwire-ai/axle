/**
 * File-backed configuration with cheap reloads. Kubernetes swaps mounted
 * ConfigMap/Secret files atomically; the loader re-parses when the file
 * content changes, checked at most every `checkIntervalMs`. A content hash
 * catches an in-place rewrite that lands in the same mtime tick.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { normalizeRepo } from './guards.js';
import { BUILTIN_AXLE_ROLES, GROUP_RE, REALM_RE } from './jwt.js';
import { PERSONA_RE } from './policy.js';
import {
  AUTONOMOUS_CEILINGS,
  EFFECT_KINDS,
  GUARD_MODES,
  GUARD_TYPES,
  RISK_TIERS,
} from './types.js';
import { validateWorkspacePolicy } from './workspace.js';

const TOOL_PATTERN_RE = /^[a-z0-9_/*-]+$/;
const SERVER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PERSONA_OVERRIDE_KEYS = new Set(['tiers', 'servers', 'tools', 'repoAllowlist']);
const ACTOR_POLICY_RULE_KEYS = new Set([
  'tools',
  'tiers',
  'servers',
  'requireHuman',
  'allowedGroups',
  'deniedGroups',
  'allowedRoles',
  'autonomousCeiling',
  'message',
]);

function contentFingerprint(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export class ReloadableJson<T> {
  private value: T | null = null;
  private fingerprint: string | null = null;
  private lastCheck = 0;
  private lastError: string | null = null;

  constructor(
    private readonly path: string,
    private readonly validate: (raw: unknown) => T,
    private readonly checkIntervalMs = 10_000,
    private readonly now: () => number = () => Date.now(),
    private readonly failClosed = false,
  ) {}

  get(): T | null {
    const t = this.now();
    if (this.value === null || t - this.lastCheck >= this.checkIntervalMs) {
      this.lastCheck = t;
      try {
        const rawText = readFileSync(this.path, 'utf8');
        const fingerprint = contentFingerprint(rawText);
        if (fingerprint !== this.fingerprint) {
          const raw = JSON.parse(rawText);
          this.value = this.validate(raw);
          this.fingerprint = fingerprint;
          this.lastError = null;
        }
      } catch (e) {
        if (this.failClosed) {
          this.value = null;
          this.fingerprint = null;
        }
        this.lastError = e instanceof Error ? e.message : String(e);
      }
    }
    return this.value;
  }

  get error(): string | null {
    return this.lastError;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

const isStringList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

function effectsProblem(name: string, effects: unknown): string | null {
  if (effects === undefined) return null;
  if (!isRecord(effects)) return `policy: server '${name}' effects must be a map`;
  for (const [tool, e] of Object.entries(effects)) {
    if (!isRecord(e)) return `policy: server '${name}' tool '${tool}' effects must be a map`;
    for (const [kind, v] of Object.entries(e)) {
      if (!(EFFECT_KINDS as readonly string[]).includes(kind)) continue;
      if (typeof v !== 'string' && !isStringList(v))
        return `policy: server '${name}' tool '${tool}' effect '${kind}' must name arguments`;
    }
  }
  return null;
}

function guardsProblem(name: string, g: unknown): string | null {
  if (
    !isRecord(g) ||
    !(GUARD_MODES as readonly string[]).includes(g.mode as string) ||
    !Array.isArray(g.rules)
  ) {
    return `policy: policy set '${name}' guards need a mode (shadow|enforce) and rules`;
  }
  const ids = new Set<string>();
  for (const r of g.rules) {
    if (
      !isRecord(r) ||
      typeof r.id !== 'string' ||
      !r.id ||
      !(GUARD_TYPES as readonly string[]).includes(r.type as string)
    ) {
      return `policy: policy set '${name}' has a guard rule without an id or with a type this gateway does not know`;
    }
    if (r.mode !== undefined && !(GUARD_MODES as readonly string[]).includes(r.mode as string))
      return `policy: policy set '${name}' guard '${r.id}' has an unknown mode`;
    if (r.message !== undefined && typeof r.message !== 'string')
      return `policy: policy set '${name}' guard '${r.id}' message must be a string`;
    if (ids.has(r.id)) return `policy: policy set '${name}' repeats guard id '${r.id}'`;
    ids.add(r.id);
  }
  return null;
}

function tenantGuardProblems(slug: string, t: Record<string, unknown>): string[] {
  const problems: string[] = [];
  if (t.orgDomains !== undefined && !isStringList(t.orgDomains))
    problems.push(
      `policy: tenant '${slug}' orgDomains must be a list of domains (what is not a domain is ignored)`,
    );
  if (t.repoAllowlist !== undefined) {
    if (!isStringList(t.repoAllowlist)) {
      problems.push(
        `policy: tenant '${slug}' repoAllowlist must be a list of owner/repo names (what is not a repository is ignored)`,
      );
    } else if (t.repoAllowlist.some((r) => normalizeRepo(r) === null)) {
      problems.push(
        `policy: tenant '${slug}' repoAllowlist contains invalid owner/repo entries (ignored)`,
      );
    }
  }
  if (t.guardExceptions !== undefined) {
    if (!Array.isArray(t.guardExceptions)) {
      problems.push(`policy: tenant '${slug}' guardExceptions must be a list (read as none)`);
    } else {
      for (const e of t.guardExceptions) {
        if (
          !isRecord(e) ||
          typeof e.guard !== 'string' ||
          !isStringList(e.allowDomains) ||
          typeof e.until !== 'string'
        ) {
          problems.push(
            `policy: tenant '${slug}' has a guard exception without guard, allowDomains or until (not honoured)`,
          );
          break;
        }
      }
    }
  }
  return problems;
}

/**
 * Argument-guard inputs never take the whole document down: fleet pins the chart and the gateway
 * image separately, so a chart may render a guard type or mode this image does not know, and one
 * tenant's guard configuration must not stop every tenant (a running pod would keep a stale policy,
 * a new one would have none). What cannot be read fails closed where it sits (guards.ts): a policy
 * set's unreadable `guards` refuse that set's tenants every tool that declares effects; a server's
 * unreadable `effects` refuse every call on that server for tenants whose set has guards. A
 * tenant's malformed `orgDomains`, `repoAllowlist`, or `guardExceptions` read as empty/none, which
 * only narrows. Each problem goes to `warn`. An effect kind this gateway does not know is only a
 * declaration no guard reads, so it is ignored silently. The chart schema refuses all of these
 * shapes at render time; this is the gateway's own line.
 */
function markGuardInputs(
  servers: Record<string, unknown>,
  policySets: Record<string, unknown>,
  tenants: Record<string, unknown>,
  warn: (problem: string) => void,
): void {
  for (const [name, s] of Object.entries(servers)) {
    const srv = s as Record<string, unknown>;
    delete srv.effectsError;
    const problem = effectsProblem(name, srv.effects);
    if (problem) {
      srv.effectsError = problem;
      warn(problem);
    }
  }
  for (const [name, set] of Object.entries(policySets)) {
    if (!isRecord(set)) continue;
    delete set.guardsError;
    if (set.guards === undefined) continue;
    const problem = guardsProblem(name, set.guards);
    if (problem) {
      set.guardsError = problem;
      warn(problem);
    }
  }
  for (const [slug, t] of Object.entries(tenants)) {
    if (!isRecord(t)) continue;
    for (const problem of tenantGuardProblems(slug, t)) warn(problem);
  }
}

function actorPoliciesProblem(name: string, raw: unknown): string | null {
  if (!Array.isArray(raw)) {
    return `policy: policy set '${name}' actorPolicies must be a list`;
  }
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    if (!isRecord(r) || Object.keys(r).length === 0) {
      return `policy: policy set '${name}' actorPolicies[${i}] must be a non-empty rule object`;
    }
    for (const key of Object.keys(r)) {
      if (!ACTOR_POLICY_RULE_KEYS.has(key)) {
        return `policy: policy set '${name}' actorPolicies[${i}] has unknown key '${key}'`;
      }
    }
    if (r.tools !== undefined) {
      if (
        !isStringList(r.tools) ||
        r.tools.length === 0 ||
        r.tools.some((entry) => !TOOL_PATTERN_RE.test(entry))
      ) {
        return `policy: policy set '${name}' actorPolicies[${i}].tools must be a non-empty list of tool patterns`;
      }
    }
    if (r.tiers !== undefined) {
      if (
        !isStringList(r.tiers) ||
        r.tiers.length === 0 ||
        r.tiers.some((tier) => !(RISK_TIERS as readonly string[]).includes(tier))
      ) {
        return `policy: policy set '${name}' actorPolicies[${i}].tiers contains an unknown risk tier`;
      }
    }
    if (r.servers !== undefined) {
      if (
        !isStringList(r.servers) ||
        r.servers.length === 0 ||
        r.servers.some((srv) => !SERVER_NAME_RE.test(srv))
      ) {
        return `policy: policy set '${name}' actorPolicies[${i}].servers must be a non-empty list of server names`;
      }
    }
    if (r.requireHuman !== undefined && typeof r.requireHuman !== 'boolean') {
      return `policy: policy set '${name}' actorPolicies[${i}].requireHuman must be a boolean`;
    }
    if (r.allowedGroups !== undefined) {
      if (
        !isStringList(r.allowedGroups) ||
        r.allowedGroups.length === 0 ||
        r.allowedGroups.some((g) => !GROUP_RE.test(g))
      ) {
        return `policy: policy set '${name}' actorPolicies[${i}].allowedGroups must be a non-empty list of valid group names`;
      }
    }
    if (r.deniedGroups !== undefined) {
      if (
        !isStringList(r.deniedGroups) ||
        r.deniedGroups.length === 0 ||
        r.deniedGroups.some((g) => !GROUP_RE.test(g))
      ) {
        return `policy: policy set '${name}' actorPolicies[${i}].deniedGroups must be a non-empty list of valid group names`;
      }
    }
    if (r.allowedRoles !== undefined) {
      if (
        !isStringList(r.allowedRoles) ||
        r.allowedRoles.length === 0 ||
        r.allowedRoles.some((role) => !(BUILTIN_AXLE_ROLES as readonly string[]).includes(role))
      ) {
        return `policy: policy set '${name}' actorPolicies[${i}].allowedRoles contains an unknown built-in role`;
      }
    }
    if (
      r.autonomousCeiling !== undefined &&
      !(AUTONOMOUS_CEILINGS as readonly string[]).includes(r.autonomousCeiling as string)
    ) {
      return `policy: policy set '${name}' actorPolicies[${i}].autonomousCeiling is unknown`;
    }
    if (
      r.message !== undefined &&
      (typeof r.message !== 'string' || r.message.length === 0 || r.message.length > 300)
    ) {
      return `policy: policy set '${name}' actorPolicies[${i}].message must be a non-empty string (<= 300 chars)`;
    }
  }
  return null;
}

function tenantActorProblem(slug: string, t: Record<string, unknown>): string | null {
  if (t.allowHubAdmins !== undefined && typeof t.allowHubAdmins !== 'boolean') {
    return `policy: tenant '${slug}' allowHubAdmins must be a boolean`;
  }
  if (t.realm !== undefined && (typeof t.realm !== 'string' || !REALM_RE.test(t.realm))) {
    return `policy: tenant '${slug}' realm must be a valid realm name`;
  }
  if (t.requiredGroups !== undefined) {
    if (
      !isStringList(t.requiredGroups) ||
      t.requiredGroups.length === 0 ||
      t.requiredGroups.some((g) => !GROUP_RE.test(g))
    ) {
      return `policy: tenant '${slug}' requiredGroups must be a non-empty list of valid group names`;
    }
  }
  return null;
}

/**
 * Actor-policy inputs mirror `markGuardInputs`: an unreadable rule or unknown future key never
 * silently opens access and never takes unrelated tenants down — it marks `actorPoliciesError`
 * or `actorConfigError` so `decideActorPolicy` fails closed for the affected set/tenant.
 */
function markActorInputs(
  policySets: Record<string, unknown>,
  tenants: Record<string, unknown>,
  warn: (problem: string) => void,
): void {
  for (const [name, set] of Object.entries(policySets)) {
    if (!isRecord(set)) continue;
    delete set.actorPoliciesError;
    if (set.actorPolicies === undefined) continue;
    const problem = actorPoliciesProblem(name, set.actorPolicies);
    if (problem) {
      set.actorPoliciesError = problem;
      warn(problem);
    }
  }
  for (const [slug, t] of Object.entries(tenants)) {
    if (!isRecord(t)) continue;
    delete t.actorConfigError;
    const problem = tenantActorProblem(slug, t);
    if (problem) {
      t.actorConfigError = problem;
      warn(problem);
    }
  }
}

/**
 * Top-level shape errors (not an object, a server without an http(s) upstream or a tools map)
 * refuse the document; argument-guard and actor-policy problems are marked in place and reported to `warn`.
 */
export function validatePolicy(raw: unknown, warn: (problem: string) => void = () => {}) {
  if (!isRecord(raw)) throw new Error('policy: not an object');
  const servers = isRecord(raw.servers) ? raw.servers : {};
  const policySets = isRecord(raw.policySets) ? raw.policySets : {};
  const tenants = isRecord(raw.tenants) ? raw.tenants : {};
  for (const [name, s] of Object.entries(servers)) {
    if (!isRecord(s) || typeof s.upstream !== 'string' || !/^https?:\/\//.test(s.upstream)) {
      throw new Error(`policy: server '${name}' needs an http(s) upstream`);
    }
    if (!isRecord(s.tools)) throw new Error(`policy: server '${name}' needs a tools map`);
  }
  for (const [name, set] of Object.entries(policySets)) {
    if (!isRecord(set) || !Object.hasOwn(set, 'personaOverrides')) continue;
    const invalid = () => new Error(`policy: policy set '${name}' has invalid personaOverrides`);
    if (!isRecord(set.personaOverrides)) throw invalid();
    for (const [persona, override] of Object.entries(set.personaOverrides)) {
      if (
        !PERSONA_RE.test(persona) ||
        !isRecord(override) ||
        Object.keys(override).length === 0 ||
        Object.keys(override).some((key) => !PERSONA_OVERRIDE_KEYS.has(key))
      )
        throw invalid();
      if (Object.hasOwn(override, 'tiers')) {
        if (!isRecord(override.tiers)) throw invalid();
        for (const [tier, rule] of Object.entries(override.tiers)) {
          if (
            !(RISK_TIERS as readonly string[]).includes(tier) ||
            !isRecord(rule) ||
            Object.keys(rule).some((key) => !['decision', 'audit', 'servers'].includes(key)) ||
            !['allow', 'require-approval', 'deny'].includes(rule.decision as string) ||
            (Object.hasOwn(rule, 'audit') && typeof rule.audit !== 'boolean') ||
            !isStringList(rule.servers) ||
            rule.servers.length === 0 ||
            rule.servers.some((server) => !Object.hasOwn(servers, server))
          )
            throw invalid();
        }
      }
      if (Object.hasOwn(override, 'servers')) {
        if (
          !isStringList(override.servers) ||
          override.servers.length === 0 ||
          override.servers.some((server) => !Object.hasOwn(servers, server))
        )
          throw invalid();
      }
      if (Object.hasOwn(override, 'tools')) {
        if (
          !isRecord(override.tools) ||
          Object.keys(override.tools).some((key) => key !== 'allow' && key !== 'deny')
        )
          throw invalid();
        for (const listKey of ['allow', 'deny'] as const) {
          if (!Object.hasOwn(override.tools, listKey)) continue;
          const list = override.tools[listKey];
          if (!isStringList(list) || list.some((entry) => !TOOL_PATTERN_RE.test(entry)))
            throw invalid();
        }
      }
      if (Object.hasOwn(override, 'repoAllowlist')) {
        if (
          !isStringList(override.repoAllowlist) ||
          override.repoAllowlist.some((repo) => normalizeRepo(repo) === null)
        )
          throw invalid();
      }
    }
  }
  for (const [slug, t] of Object.entries(tenants)) {
    if (!isRecord(t)) throw new Error('policy: invalid tenant');
    if (Object.hasOwn(t, 'requirePersonaJwt') && typeof t.requirePersonaJwt !== 'boolean') {
      throw new Error(`policy: tenant '${slug}' requirePersonaJwt must be a boolean`);
    }
    delete t.workspaceError;
    if (Object.hasOwn(t, 'workspace')) {
      try {
        t.workspace = validateWorkspacePolicy(t.workspace);
      } catch {
        t.workspaceError = 'invalid Workspace policy';
        warn(t.workspaceError as string);
      }
    }
  }
  if (
    raw.workspaceCapabilities !== undefined &&
    (!Array.isArray(raw.workspaceCapabilities) ||
      raw.workspaceCapabilities.some((c) => c !== 'connection.inspect') ||
      new Set(raw.workspaceCapabilities).size !== raw.workspaceCapabilities.length)
  )
    throw new Error('policy: unknown Workspace ceiling');
  markGuardInputs(servers, policySets, tenants, warn);
  markActorInputs(policySets, tenants, warn);
  return {
    servers,
    policySets,
    tenants,
    ...(raw.workspaceCapabilities !== undefined
      ? { workspaceCapabilities: raw.workspaceCapabilities }
      : {}),
  } as import('./types.js').PolicyDocument;
}

export function validateTokens(raw: unknown) {
  if (!isRecord(raw)) throw new Error('tokens: not an object');
  return raw as import('./types.js').TokensDocument;
}

/**
 * Rolling-upgrade opt-in for emitting `h2` actor signatures to `mcp-planka` (default false so
 * un-upgraded `mcp-planka` pods do not 401 on `h2` before `mcp-planka` rolls out).
 */
export function parsePlankaH2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GOVERNED_GATEWAY_PLANKA_H2_ENABLED === 'true';
}
