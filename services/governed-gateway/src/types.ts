/**
 * Contracts shared by the gateway modules.
 *
 * policy.json (ConfigMap governed-gateway-policy, rendered by charts/axle-hub from
 * services/mcp/<server>/tools.yaml, the fleet policy sets and the fleet tenant list):
 *
 *   {
 *     "servers":    { "<server>": { "upstream": "http://mcp-<server>.platform.svc:8080",
 *                                   "tools": { "<tool>": "<tier>" },
 *                                   "effects": { "<tool>": { "recipients": ["to", "cc"] } } } },
 *     "policySets": { "<set>": { "defaultDecision": "deny",
 *                                "tiers": { "<tier>": { "decision": "allow|require-approval|deny" } },
 *                                "tools": { "allow": [], "deny": [] },
 *                                "guards": { "mode": "shadow|enforce",
 *                                            "rules": [{ "id": "<id>", "type": "<guard type>" }] } } },
 *     "tenants":    { "<slug>": { "policySet": "<set>", "servers": ["<server>"],
 *                                 "rateLimitPerMinute": 120, "personas": ["<persona-id>"],
 *                                 "orgDomains": ["example.com"],
 *                                 "guardExceptions": [{ "guard": "<id>", "allowDomains": [], "until": "<ISO>",
 *                                                       "reason": "", "ticket": "" }] } }
 *   }
 *
 * `effects` (optional, from each tool's manifest entry) and `guards` / `orgDomains` /
 * `guardExceptions` (optional, fleet) drive the argument guards (guards.ts). All absent: the
 * gateway decides on tool name and tier only, exactly as before.
 *
 * tokens.json (Secret governed-gateway-tenant-tokens): { "<slug>": { "sha256": "<hex>" | ["<hex>", ...] } }
 * Only hashes of tenant MCP tokens are stored gateway-side; the plaintext lives in
 * tenant--<slug>--MCP_TOKEN and is synced into that tenant's namespace only.
 */

export const RISK_TIERS = [
  'read',
  'write',
  'destructive',
  'financial',
  'identity',
  'exec',
] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

export type TierDecision = 'allow' | 'require-approval' | 'deny';

/**
 * What a tool reaches, declared per tool in its manifest (`effects`): the names of the arguments
 * that carry recipients or principals (addresses / UPNs), the sending mailbox, a sharing scope,
 * or a target repository (`owner/repo`). Each value is one argument name or a list of them.
 */
export const EFFECT_KINDS = [
  'recipients',
  'principals',
  'from',
  'sharingScope',
  'repository',
] as const;
export type EffectKind = (typeof EFFECT_KINDS)[number];
export type ToolEffects = Partial<Record<EffectKind, string | string[]>>;

export interface ServerPolicy {
  upstream: string;
  tools: Record<string, string>;
  effects?: Record<string, ToolEffects>;
  /**
   * Set by validatePolicy (never rendered) when `effects` could not be read: for tenants whose
   * policy set has guards, every tools/call on this server is refused (fail closed).
   */
  effectsError?: string;
}

/** Built-in argument guard types (D7, Design A); each reads one effect kind. */
export const GUARD_TYPES = [
  'recipients-in-tenant-domains',
  'principals-in-tenant-domains',
  'sender-in-tenant-domains',
  'sharing-scope-not-anonymous',
  'repo-in-spoke-allowlist',
] as const;
export type GuardType = (typeof GUARD_TYPES)[number];
export const GUARD_MODES = ['shadow', 'enforce'] as const;
export type GuardMode = (typeof GUARD_MODES)[number];

/** Guard id and type of the refusal for guard configuration this gateway could not read. */
export const UNREADABLE_GUARD = {
  id: 'guard-configuration',
  type: 'unreadable-configuration',
} as const;

export interface GuardRule {
  id: string;
  type: GuardType;
  /** Overrides the set's mode for this rule (staged flips). */
  mode?: GuardMode;
  /** Plain-language lead sentence of the refusal; the gateway appends the facts (domains, counts). */
  message?: string;
}

export interface PersonaTierOverride {
  decision: TierDecision;
  audit?: boolean;
  servers: string[];
}

export interface PersonaOverride {
  tiers?: Record<string, PersonaTierOverride>;
  servers?: string[];
  tools?: { allow?: string[]; deny?: string[] };
  repoAllowlist?: string[];
}

export const AUTONOMOUS_CEILINGS = ['none', ...RISK_TIERS] as const;
export type AutonomousCeiling = (typeof AUTONOMOUS_CEILINGS)[number];

/**
 * Declarative human/autonomous actor and group authorization rule evaluated on `tools/call`.
 * Matching rules are ANDed together; `deniedGroups` always wins over `allowedGroups`/`allowedRoles`
 * and over hub-admin cross-spoke access (Q1/Q2).
 */
export interface ActorPolicyRule {
  /** Tool names or `<server>/*` or `*` patterns this rule matches (absent = all tools). */
  tools?: string[];
  /** Risk tiers this rule matches (e.g. ['write', 'destructive']; absent = all tiers). */
  tiers?: RiskTier[];
  /** Servers this rule matches (e.g. ['github']; absent = all servers). */
  servers?: string[];
  /** Require verified `actorKind === 'human'` (refuse autonomous/cron/spawned). */
  requireHuman?: boolean;
  /** Allowed raw IdP/Keycloak groups or built-in Axle roles (`hub-admins`, `spoke-admins`, `spoke-users`) — Q1. */
  allowedGroups?: string[];
  /** Denied raw IdP/Keycloak groups or built-in Axle roles (deny wins over allow) — Q1. */
  deniedGroups?: string[];
  /** Allowed built-in Axle roles (`hub-admins` | `spoke-admins` | `spoke-users`). */
  allowedRoles?: string[];
  /** Max risk tier allowed when `actorKind === 'autonomous'` (e.g. `'read'` or `'none'`). */
  autonomousCeiling?: AutonomousCeiling;
  /** Optional plain-language refusal reason. */
  message?: string;
}

/** Resolved caller actor identity for the current gateway request (never forged from caller headers). */
export interface ActorContext {
  actorKind: 'human' | 'autonomous';
  /** True when authenticated via legacy `HUMAN_PLANKA_JWT_AUDIENCE` (keeps `h1` upstream compat). */
  legacyH1?: boolean;
  subject?: string;
  email?: string;
  realm?: string;
  groups: string[];
  roles: string[];
  turnId?: string;
  msgId?: string;
  via?: string;
  /** True when caller is a hub-realm `hub-admins` human. */
  isHubAdmin: boolean;
  /** True when a hub-realm `hub-admins` human accesses a spoke tenant (always audited per Q2). */
  hubAdminCrossSpoke: boolean;
  /** Why a human turn token was not established (fail-closed to `autonomous`). */
  dropReason?: string;
}

export interface PolicySet {
  personaOverrides?: Record<string, PersonaOverride>;
  defaultDecision?: TierDecision;
  tiers?: Record<string, { decision?: TierDecision; audit?: boolean }>;
  tools?: { allow?: string[]; deny?: string[] };
  /** Argument guards: shadow logs would-deny and forwards; enforce refuses with 403 guard_denied. */
  guards?: { mode: GuardMode; rules: GuardRule[] };
  /**
   * Set by validatePolicy (never rendered) when `guards` could not be read, e.g. a guard type or
   * mode newer than this gateway: the set's tenants are refused every tool that declares effects.
   */
  guardsError?: string;
  /** Declarative human/autonomous actor and group policies evaluated on `tools/call`. */
  actorPolicies?: ActorPolicyRule[];
  /**
   * Set by validatePolicy (never rendered) when `actorPolicies` could not be read, e.g. an unknown
   * field or ceiling newer than this gateway: the set's tenants are refused every `tools/call`.
   */
  actorPoliciesError?: string;
}

/** A time-limited widening of one guard for one tenant; ignored once `until` has passed. */
export interface GuardException {
  guard: string;
  allowDomains: string[];
  until: string;
  reason: string;
  ticket: string;
}

export interface TenantPolicy {
  workspace?: import('./workspace.js').WorkspacePolicy;
  workspaceError?: string;
  policySet?: string;
  servers?: string[];
  rateLimitPerMinute?: number;
  /**
   * Persona ids (the tenant pack's roster) allowed to act through the gateway under their own
   * MCP identity (plan C13). A request carrying X-Axle-Persona with an id not listed here is
   * refused; a tenant without this list refuses every persona and keeps the v1 signature.
   */
  personas?: string[];
  /**
   * Per-turn identity passthrough for runtime specialists (PRD website-module P10, D12). Default
   * off: a Teams actor on a call for a runtime specialist is dropped. On: kept only with a valid
   * turn binding from the gateway plugin (passthrough.ts), signed a3 for the connector.
   */
  actorPassthrough?: boolean;
  /**
   * Specialist ownership enforcement on base MCP clients (Cohort Engine PRD F10). Default off:
   * non-owner personas and header-less v1 callers receive HTTP 403 persona_server_denied on
   * claimed exclusive scopes, and cold-start roster outages fail closed with HTTP 503.
   */
  specialistEnforcement?: boolean;
  /**
   * Require a per-persona Ed25519 JWT (aud: axle-governed-gateway-persona, RS31) whenever a
   * request names X-Axle-Persona. Default false for staged rollout; when true, persona-header
   * calls using a legacy tenant JWT or hash token are refused 403 (persona_jwt_required).
   */
  requirePersonaJwt?: boolean;
  /**
   * Whether hub-realm `hub-admins` may act across this spoke tenant (Q2). Defaults to `true` for
   * standard/ops spokes; set `false` for confidential spokes (Legal/HR). Always audited.
   */
  allowHubAdmins?: boolean;
  /** Optional Keycloak realm override for turn-token verification (defaults to `hub` or `client-<slug>`). */
  realm?: string;
  /** Optional tenant-wide baseline group membership required for non-hub-admin human turn tokens (Q1). */
  requiredGroups?: string[];
  /**
   * Set by validatePolicy (never rendered) when tenant actor settings could not be read; fails
   * closed on actor evaluation.
   */
  actorConfigError?: string;
  /** The tenant's own mail domains (exact match; a subdomain counts only when listed). */
  orgDomains?: string[];
  /** The tenant's allowed GitHub repositories (`owner/repo`) for `repo-in-spoke-allowlist`. */
  repoAllowlist?: string[];
  guardExceptions?: GuardException[];
}

export interface PolicyDocument {
  workspaceCapabilities?: 'connection.inspect'[];
  servers: Record<string, ServerPolicy>;
  policySets: Record<string, PolicySet>;
  tenants: Record<string, TenantPolicy>;
}

export type TokensDocument = Record<string, { sha256: string | string[] }>;

export type Decision = {
  override?: { persona: string; tier: string; servers: string[] };
  audit?: boolean;
} & (
  | { kind: 'allow'; tier: string }
  | { kind: 'deny'; tier: string; reason: string }
  | { kind: 'approval-required'; tier: string; reason: string }
);

export type AutomationSideEffect = 'send' | 'delete';

export interface AutomationAuditFact {
  via: 'cron';
  decision: 'allow' | 'deny';
  sideEffectClass: AutomationSideEffect;
  tool: string;
  reason?: string;
  approverPresent: boolean;
  approver?: string;
  expiresAt?: string;
  cap?: number;
  used?: number;
  turn?: string;
}

export interface AuditRecord {
  override?: 'persona-tier';
  type: 'axle.audit';
  ts: string;
  rosterStatus?: 'ok' | 'stale' | 'unavailable';
  requestId: string;
  tenant: string | null;
  server: string | null;
  tool: string | null;
  method: string | null;
  tier: string | null;
  decision: string;
  status: number;
  latencyMs: number;
  /** Number of tool calls classified by policy as read (protocol and mutations excluded). */
  sourceReadAttempts?: number;
  /** True when the caller sent an X-Axle-Tenant header (ignored and overwritten). */
  tenantHeaderIgnored: boolean;
  /** Persona the caller named (X-Axle-Persona, lower-cased) or bound via persona JWT; null when absent. */
  persona?: string | null;
  /** True when the persona was cryptographically bound by a per-persona Ed25519 JWT (RS31). */
  personaBound?: boolean;
  /** Teams user (X-Axle-Actor) when it was a well-formed Entra object id. */
  actor?: string | null;
  /** A runtime specialist call that kept the actor (P10): specialist id, via, turn id, source message id. */
  passthrough?: {
    specialist: string;
    via: 'channel' | 'delegated';
    turn: string;
    sourceMessage: string;
  };
  /** A runtime specialist call whose actor was dropped (P10), and why: passthrough-off, spawned-worker, no-turn-binding, persona-mismatch, expired, ttl-too-long, no-actor. */
  actorDropped?: { specialist: string; reason: string };
  /** Which credential identified the tenant: legacy hashed token or Control API JWT (null when none). */
  authMode: 'hash' | 'jwt' | null;
  /** Why authentication failed (no-token, unknown-token, jwt-expired, jwt-signature, ...); absent on success. */
  authReason?: string;
  workspace?: import('./workspace.js').WorkspaceContext;
  /** Scheduled automation send/delete approver gate outcome; absent for non-cron or non-send/delete calls. */
  automation?: AutomationAuditFact;
  /** One entry per (guard, tool) that applied, summed over the request's calls; absent when no guard applied. */
  guards?: GuardFact[];
  /** Guard facts left out beyond the first 20 (refusals are kept first); absent when none. */
  guardsTruncated?: number;
  /** Resolved actor kind for the request (`human` from verified turn/h1 JWT or `autonomous`). */
  actorKind?: 'human' | 'autonomous';
  /** Verified human subject (`sub`) when `actorKind === 'human'` or rejected cross-tenant turn token. */
  humanSubject?: string;
  /** Verified human email when `actorKind === 'human'` or rejected cross-tenant turn token. */
  humanEmail?: string;
  /** Verified turn-token Keycloak realm (`hub` or `client-<slug>`). */
  humanRealm?: string;
  /** Count of verified IdP/Keycloak groups carried by the turn token. */
  humanGroupsCount?: number;
  /** Verified turn id from `axle.actor.v1` turn token. */
  turnId?: string;
  /** Verified ingress channel (`pulse`, `openwebui`, `mattermost`, `teams`, `delegated`). */
  via?: string;
  /** True whenever a hub-realm `hub-admins` human accesses a spoke tenant (Q2, always audited). */
  hubAdminCrossSpoke?: boolean;
  /** True when a hub-realm `hub-admins` human satisfied an `actorPolicies` group/role rule via Q2 override. */
  hubAdminOverride?: boolean;
  /** Structured denial when `actorPolicies` refused the call (`403 actor_policy_denied`). */
  actorPolicyDenied?: { reason: string; code: string };
  /** Why a turn token was not accepted as human (fail-closed to `autonomous`). */
  actorDroppedReason?: string;
}

/**
 * What a guard saw, for the audit line: counts and domains only. Never a local part, a full
 * address, a subject or a body.
 */
export interface GuardFact {
  guard: string;
  type: GuardType | typeof UNREADABLE_GUARD.type;
  mode: GuardMode;
  /** The worst over the calls it sums: deny, then would-deny, then pass. */
  decision: 'pass' | 'deny' | 'would-deny';
  tool: string;
  /** tools/call entries of the request this fact sums (a batch); absent means one. */
  calls?: number;
  /** Values checked (addresses, or 0/1 for a sharing scope). */
  count: number;
  /** Addresses outside the allowed domains, guest accounts included. */
  outside: number;
  /** Values that could not be read (refused: fail closed). */
  malformed: number;
  /** Argument names that held a refused value (at most 10). */
  fields?: string[];
  /** Distinct outside domains (at most 10). */
  domains?: string[];
  /** Distinct outside repositories (at most 10). */
  repos?: string[];
  /** Guest accounts (#EXT# UPNs), counted in `outside`. */
  guests?: number;
  /** Tickets of the exceptions that admitted a domain (at most 10). */
  exceptions?: string[];
  /** Sharing scope as sent (anonymous wins over a batch): organization, anonymous, users, existingaccess or other. */
  scope?: string;
}
