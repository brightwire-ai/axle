/**
 * Tool policy and risk-tier evaluation (PRD 14.1, 17). Pure functions; no I/O.
 */
import type {
  ActorContext,
  AutonomousCeiling,
  Decision,
  PolicyDocument,
  PolicySet,
  RiskTier,
  TierDecision,
} from './types.js';

const TIER_DEFAULTS: Record<string, TierDecision> = {
  read: 'allow',
  write: 'allow',
  destructive: 'require-approval',
  financial: 'require-approval',
  identity: 'require-approval',
  exec: 'deny',
};

export function tenantServers(doc: PolicyDocument, tenant: string): string[] {
  return doc.tenants[tenant]?.servers ?? [];
}

export function tenantPolicySet(doc: PolicyDocument, tenant: string): PolicySet | null {
  const name = doc.tenants[tenant]?.policySet ?? 'default';
  return doc.policySets[name] ?? null;
}

/**
 * Decide a tools/call for a resolved tenant. Order: tenant known -> server
 * enabled for tenant -> tool has a tier (PRD 14: a tool without a risk tier
 * cannot be exposed) -> explicit tool deny -> explicit tool allow (still tier
 * gated) -> persona server and tool lists -> persona/server/tier override ->
 * tier decision -> defaultDecision. After that decision, engineering and
 * reviewer deny every github_delete_* name, and they may close or merge only
 * when the decision is still require-approval. A tenant or persona deny is
 * left as deny.
 */
export function decideToolCall(
  doc: PolicyDocument,
  tenant: string,
  server: string,
  tool: string,
  persona: string | null = null,
): Decision {
  const t = doc.tenants[tenant];
  if (!t) return { kind: 'deny', tier: 'unknown', reason: 'tenant has no policy' };
  if (!tenantServers(doc, tenant).includes(server)) {
    return {
      kind: 'deny',
      tier: 'unknown',
      reason: `server '${server}' is not enabled for this tenant`,
    };
  }
  const srv = Object.hasOwn(doc.servers, server) ? doc.servers[server] : undefined;
  if (!srv) return { kind: 'deny', tier: 'unknown', reason: `unknown server '${server}'` };
  const tier = Object.hasOwn(srv.tools, tool) ? srv.tools[tool] : undefined;
  if (typeof tier !== 'string' || !tier)
    return {
      kind: 'deny',
      tier: 'untiered',
      reason: `tool '${tool}' has no risk tier and cannot be exposed`,
    };

  const set = tenantPolicySet(doc, tenant);
  if (!set) return { kind: 'deny', tier, reason: 'tenant policy set not found' };

  const denyList = set.tools?.deny ?? [];
  if (denyList.includes(tool) || denyList.includes(`${server}/*`)) {
    return { kind: 'deny', tier, reason: `tool '${tool}' is denied by policy` };
  }
  const allowList = set.tools?.allow ?? [];
  if (allowList.length > 0 && !allowList.includes(tool) && !allowList.includes(`${server}/*`)) {
    return { kind: 'deny', tier, reason: `tool '${tool}' is not on the tenant allow list` };
  }

  const personaOverride =
    persona !== null && Object.hasOwn(set.personaOverrides ?? {}, persona)
      ? set.personaOverrides?.[persona]
      : undefined;
  if (personaOverride) {
    if (
      Array.isArray(personaOverride.servers) &&
      personaOverride.servers.length > 0 &&
      !personaOverride.servers.includes(server)
    ) {
      return {
        kind: 'deny',
        tier,
        reason: `server '${server}' is not allowed for persona '${persona}'`,
      };
    }
    const personaDeny = personaOverride.tools?.deny ?? [];
    if (personaDeny.includes(tool) || personaDeny.includes(`${server}/*`)) {
      return {
        kind: 'deny',
        tier,
        reason: `tool '${tool}' is denied for persona '${persona}'`,
      };
    }
    const personaAllow = personaOverride.tools?.allow ?? [];
    if (
      personaAllow.length > 0 &&
      !personaAllow.includes(tool) &&
      !personaAllow.includes(`${server}/*`)
    ) {
      return {
        kind: 'deny',
        tier,
        reason: `tool '${tool}' is not on the allow list for persona '${persona}'`,
      };
    }
  }

  const candidate =
    personaOverride?.tiers && Object.hasOwn(personaOverride.tiers, tier)
      ? personaOverride.tiers[tier]
      : undefined;
  const override = candidate?.servers?.includes(server) ? candidate : undefined;
  const metadata =
    override && persona !== null
      ? {
          override: { persona, tier, servers: override.servers },
          ...(override.audit === true ? { audit: true } : {}),
        }
      : {};
  const setTierDecision =
    set.tiers && Object.hasOwn(set.tiers, tier) ? set.tiers[tier]?.decision : undefined;
  const defaultTierDecision = Object.hasOwn(TIER_DEFAULTS, tier) ? TIER_DEFAULTS[tier] : undefined;
  const tierDecision: TierDecision | undefined =
    override?.decision ?? setTierDecision ?? defaultTierDecision ?? set.defaultDecision ?? 'deny';

  // Spoke triad. These two seats deny the github delete family on any tier, so a
  // later delete tool classified write still does not pass. Close and merge replace
  // only an approval ask. A tenant tier deny, a persona tier override deny, and the
  // tool lists above stay deny. Any other destructive tool, including another
  // server and a github name that merely ends in _merge, keeps the tier decision.
  // Main has no exception.
  if (server === 'github' && (persona === 'engineering' || persona === 'reviewer')) {
    if (tool.startsWith('github_delete_')) {
      return {
        kind: 'deny',
        tier,
        reason: `tool '${tool}' is denied for persona '${persona}'`,
      };
    }
    if (
      tierDecision === 'require-approval' &&
      (tool === 'github_close_issue' ||
        tool === 'github_close_pull' ||
        tool === 'github_pull_merge')
    ) {
      return { kind: 'allow', tier, ...metadata };
    }
  }

  switch (tierDecision) {
    case 'allow':
      return { kind: 'allow', tier, ...metadata };
    case 'require-approval':
      return {
        kind: 'approval-required',
        tier,
        ...metadata,
        reason: `tier '${tier}' requires an approval record`,
      };
    default:
      return { kind: 'deny', tier, ...metadata, reason: `tier '${tier}' is denied by policy` };
  }
}

/** Methods other than tools/call are protocol plumbing; allowed once the tenant may reach the server. */
export function decideProtocol(doc: PolicyDocument, tenant: string, server: string): Decision {
  if (!doc.tenants[tenant])
    return { kind: 'deny', tier: 'protocol', reason: 'tenant has no policy' };
  if (!tenantServers(doc, tenant).includes(server)) {
    return {
      kind: 'deny',
      tier: 'protocol',
      reason: `server '${server}' is not enabled for this tenant`,
    };
  }
  if (!doc.servers[server])
    return { kind: 'deny', tier: 'protocol', reason: `unknown server '${server}'` };
  return { kind: 'allow', tier: 'protocol' };
}

export interface JsonRpcCall {
  id: unknown;
  method: string | null;
  tool: string | null;
  /** params.arguments of a tools/call, for the argument guards only; never logged. */
  arguments?: unknown;
}

/**
 * Extract method/tool/id from a parsed JSON-RPC body (single or batch). Arguments are kept for
 * tools/call only (argument guards read them in memory) and never reach the audit record.
 */
export function extractCalls(body: unknown): JsonRpcCall[] {
  const items = Array.isArray(body) ? body : [body];
  const out: JsonRpcCall[] = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') {
      out.push({ id: null, method: null, tool: null });
      continue;
    }
    const o = it as Record<string, unknown>;
    const method = typeof o.method === 'string' ? o.method : null;
    const params =
      o.params && typeof o.params === 'object' ? (o.params as Record<string, unknown>) : null;
    const tool =
      method === 'tools/call' && params && typeof params.name === 'string' ? params.name : null;
    const call: JsonRpcCall = { id: 'id' in o ? o.id : null, method, tool };
    if (method === 'tools/call' && params && 'arguments' in params)
      call.arguments = params.arguments;
    out.push(call);
  }
  return out;
}

/** Persona ids: pack persona shape (agent-packs schemas/pack.schema.json `id`). */
export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

export type PersonaDecision = { ok: true; persona: string | null } | { ok: false; reason: string };

/**
 * Decide the X-Axle-Persona header for a resolved tenant (plan C13). No header: fine, the request
 * runs as the tenant (v1 path). A header must be one well-formed id and be listed in the tenant's
 * `personas` or in `extra` (active runtime specialists for this tenant). A tenant with neither
 * refuses every persona. The id is lower-cased. `extra` is empty unless the process was given a
 * specialist roster; the fleet list is unchanged.
 */
export function decidePersona(
  doc: PolicyDocument,
  tenant: string,
  raw: string | string[] | undefined,
  extra: readonly string[] = [],
): PersonaDecision {
  if (raw === undefined || raw === null || raw === '') return { ok: true, persona: null };
  if (typeof raw !== 'string')
    return { ok: false, reason: 'X-Axle-Persona must be a single value' };
  const persona = raw.trim().toLowerCase();
  if (!PERSONA_RE.test(persona)) return { ok: false, reason: 'X-Axle-Persona is not a persona id' };
  const t = doc.tenants[tenant];
  if (!t) return { ok: false, reason: 'tenant has no policy' };
  const allowed = new Set<string>([
    ...(t.personas ?? []),
    ...extra.filter((id) => PERSONA_RE.test(id)),
  ]);
  if (!allowed.has(persona))
    return {
      ok: false,
      reason: allowed.size
        ? `persona '${persona}' is not in this tenant's roster`
        : 'this tenant has no personas in policy',
    };
  return { ok: true, persona };
}

/** Entra object id (Teams user), or the exact hub-agent actor. Anything else is dropped, not a 403. */
export const ACTOR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HUB_AGENT_ACTOR = 'hub-agent';

export function decideActor(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const actor = raw.trim().toLowerCase();
  if (actor === HUB_AGENT_ACTOR) return HUB_AGENT_ACTOR;
  return ACTOR_RE.test(actor) ? actor : null;
}

export type SpecialistOwnershipDecision =
  | { ok: true }
  | {
      ok: false;
      owner: string;
      domain: string;
      exclusivity: import('./roster.js').DomainExclusivity;
      reason: string;
    };

/**
 * Enforce specialist domain ownership on a tools/call (Cohort Engine PRD F10).
 * - exclusive-all: only the owning specialist persona may call any tool on the server.
 * - exclusive-write: non-owners and header-less v1 callers may call read-tier tools only;
 *   all non-read tiers (write, destructive, financial, etc.) require the owning specialist.
 * - gmail_delete_draft additionally requires the owning specialist's draftDeletes approval flag.
 * - Verified internal loopback reads (gmail-attachment.ts gmail_get_message) are explicitly admitted.
 */
export function decideSpecialistOwnership(
  doc: PolicyDocument,
  server: string,
  tool: string,
  persona: string | null,
  claims: readonly import('./roster.js').SpecialistClaim[],
  { internalLoopback = false } = {},
): SpecialistOwnershipDecision {
  const matching = claims.filter((c) => c.server === server);
  if (!matching.length) return { ok: true };
  if (internalLoopback && server === 'gmail' && tool === 'gmail_get_message') {
    return { ok: true };
  }
  const srvTools = Object.hasOwn(doc.servers, server) ? doc.servers[server]?.tools : undefined;
  const tier = srvTools && Object.hasOwn(srvTools, tool) ? srvTools[tool] : undefined;
  for (const claim of matching) {
    if (persona !== null && persona === claim.specialistId) {
      if (
        claim.domain === 'gmail' &&
        tool === 'gmail_delete_draft' &&
        claim.draftDeletes !== true
      ) {
        return {
          ok: false,
          owner: claim.specialistId,
          domain: claim.domain,
          exclusivity: claim.exclusivity,
          reason: `specialist '${claim.specialistId}' does not have gmailDraftDeletes approved`,
        };
      }
      continue;
    }
    if (claim.exclusivity === 'exclusive-all') {
      return {
        ok: false,
        owner: claim.specialistId,
        domain: claim.domain,
        exclusivity: claim.exclusivity,
        reason: `server '${server}' (${claim.domain}) is exclusively claimed by specialist '${claim.specialistId}'`,
      };
    }
    if (claim.exclusivity === 'exclusive-write' && tier !== 'read') {
      return {
        ok: false,
        owner: claim.specialistId,
        domain: claim.domain,
        exclusivity: claim.exclusivity,
        reason: `non-read tool '${tool}' on '${server}' (${claim.domain}) requires owning specialist '${claim.specialistId}'`,
      };
    }
  }
  return { ok: true };
}

/**
 * Determine whether a tool should remain visible in a built-in server's `tools/list` response.
 * Denied and untiered tools are hidden from the LLM context window; `allow` and `approval-required`
 * tools stay visible unless specialist ownership denies them (or specialist enforcement is active
 * while the roster is unavailable on cold start).
 */
export function isToolVisible(
  doc: PolicyDocument,
  tenant: string,
  server: string,
  tool: string,
  persona: string | null = null,
  claims: readonly import('./roster.js').SpecialistClaim[] = [],
  {
    enforceSpecialists = false,
    rosterUnavailable = false,
    internalLoopback = false,
  }: { enforceSpecialists?: boolean; rosterUnavailable?: boolean; internalLoopback?: boolean } = {},
): boolean {
  const decision = decideToolCall(doc, tenant, server, tool, persona);
  if (decision.kind === 'deny') return false;
  if (enforceSpecialists) {
    if (rosterUnavailable) return false;
    const ownership = decideSpecialistOwnership(doc, server, tool, persona, claims, {
      internalLoopback,
    });
    if (!ownership.ok) return false;
  }
  return true;
}

const AUTONOMOUS_TIER_RANK: Record<AutonomousCeiling, number> = {
  none: 0,
  read: 1,
  write: 2,
  destructive: 3,
  financial: 4,
  identity: 5,
  exec: 6,
};

export type ActorPolicyDenialCode =
  | 'unreadable_policy'
  | 'human_required'
  | 'autonomous_ceiling'
  | 'group_denied'
  | 'group_not_allowed';

export type ActorPolicyDecision =
  | { ok: true; hubAdminOverride?: boolean }
  | { ok: false; code: ActorPolicyDenialCode; reason: string };

function matchesActorTool(patterns: readonly string[], server: string, tool: string): boolean {
  const wildcard = `${server}/*`;
  for (const p of patterns) {
    if (p === '*' || p === tool || p === wildcard) return true;
  }
  return false;
}

/**
 * Evaluate declarative `actorPolicies` on a `tools/call` (Q1/Q2). Pure function; no I/O.
 * Not called during `tools/list` so startup discovery still advertises human-gated tools.
 */
export function decideActorPolicy(
  doc: PolicyDocument,
  tenant: string,
  server: string,
  tool: string,
  tier: string,
  actorCtx: ActorContext,
): ActorPolicyDecision {
  const t = doc.tenants[tenant];
  const set = tenantPolicySet(doc, tenant);
  if (set?.actorPoliciesError) {
    return { ok: false, code: 'unreadable_policy', reason: set.actorPoliciesError };
  }
  if (t?.actorConfigError) {
    return { ok: false, code: 'unreadable_policy', reason: t.actorConfigError };
  }
  const rules = set?.actorPolicies;
  if (!rules || rules.length === 0) return { ok: true };

  // Q1: raw IdP/Keycloak groups match directly alongside built-in Axle role groups.
  const effectiveGroups = new Set<string>([...actorCtx.groups, ...actorCtx.roles]);
  // Q2: hub-admins satisfies allowedGroups/allowedRoles when allowHubAdmins !== false unless denied.
  const hubAdminAllowed =
    actorCtx.actorKind === 'human' && actorCtx.isHubAdmin && t?.allowHubAdmins !== false;
  let hubAdminOverride = false;

  for (const rule of rules) {
    if (rule.servers && rule.servers.length > 0 && !rule.servers.includes(server)) continue;
    if (rule.tiers && rule.tiers.length > 0 && !rule.tiers.includes(tier as RiskTier)) continue;
    if (rule.tools && rule.tools.length > 0 && !matchesActorTool(rule.tools, server, tool))
      continue;

    if (rule.requireHuman === true && actorCtx.actorKind !== 'human') {
      return {
        ok: false,
        code: 'human_required',
        reason:
          rule.message ?? `tool '${tool}' (tier '${tier}') requires a verified human turn actor`,
      };
    }

    if (rule.autonomousCeiling !== undefined && actorCtx.actorKind === 'autonomous') {
      const ceilingRank = Object.hasOwn(AUTONOMOUS_TIER_RANK, rule.autonomousCeiling)
        ? AUTONOMOUS_TIER_RANK[rule.autonomousCeiling]
        : -1;
      const tierRank = Object.hasOwn(AUTONOMOUS_TIER_RANK, tier)
        ? AUTONOMOUS_TIER_RANK[tier as AutonomousCeiling]
        : Number.POSITIVE_INFINITY;
      if (tierRank > ceilingRank) {
        return {
          ok: false,
          code: 'autonomous_ceiling',
          reason:
            rule.message ??
            `autonomous callers are capped at tier '${rule.autonomousCeiling}' (requested '${tier}')`,
        };
      }
    }

    // Q1/Q2: deniedGroups always wins over allowedGroups, allowedRoles, and hub-admin override.
    if (
      actorCtx.actorKind === 'human' &&
      rule.deniedGroups &&
      rule.deniedGroups.length > 0 &&
      rule.deniedGroups.some((g) => effectiveGroups.has(g))
    ) {
      return {
        ok: false,
        code: 'group_denied',
        reason: rule.message ?? `caller group is explicitly denied for tool '${tool}'`,
      };
    }

    const hasAllowedGroups = Array.isArray(rule.allowedGroups) && rule.allowedGroups.length > 0;
    const hasAllowedRoles = Array.isArray(rule.allowedRoles) && rule.allowedRoles.length > 0;
    if (hasAllowedGroups || hasAllowedRoles) {
      const groupsMatch =
        hasAllowedGroups && rule.allowedGroups?.some((g) => effectiveGroups.has(g)) === true;
      const rolesMatch =
        hasAllowedRoles && rule.allowedRoles?.some((r) => actorCtx.roles.includes(r)) === true;
      const directMatch = actorCtx.actorKind === 'human' && (groupsMatch || rolesMatch);
      if (!directMatch) {
        if (hubAdminAllowed) {
          hubAdminOverride = true;
        } else {
          return {
            ok: false,
            code: 'group_not_allowed',
            reason:
              rule.message ?? `caller lacks required group or role membership for tool '${tool}'`,
          };
        }
      }
    }
  }

  return hubAdminOverride ? { ok: true, hubAdminOverride: true } : { ok: true };
}
