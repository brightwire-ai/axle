// Module-only scopes are never part of a hub-agent role or delegable token.
export const MODULE_RENDER_SCOPES = Object.freeze(['renders:module']);

// Scopes and roles for hub-agent tokens (PRD 9.2, 12.2). A hub-agent token is
// minted per persona with one role; the role expands to a closed set of scopes
// that is stored on the token row and enforced per route (auth.requireScope).
// The hub shared token (HUB_TOKEN) is the admin identity and bypasses scopes;
// tenant tokens never carry scopes and keep their slug-bound behaviour.

export const SCOPES = Object.freeze([
  'telemetry:read',
  'tenants:read',
  'requests:read',
  'requests:create',
  'requests:approve',
  // integration tool-grant (TG01) is not a new scope. requests:approve still decides it.
  // Requests.applyViaIntegrationGrant runs the live-hub checks and opens the spoke toolFilter
  // PR (gateway.baseConfigOverrides.mcp.servers.<server>) as the Control API. A pack allow PR
  // is opened only when personas[].tools.allow does not already cover the tool. The spoke PR
  // merge rolls the gateway through Argo CD. Grants opened on the old pack-then-pin path still
  // finish in continueToolGrant; that pack build uses releases.build, not the approver's token.
  // Support may park a request for a human (POST /api/requests/:id/needs-human). Not an approval.
  'requests:triage',
  // Cancel a pending site-publish (POST /api/requests/:id/cancel). Every hub-agent role carries
  // it. A human hub admin cancels by role, not by this scope. Spoke agents and tenant tokens
  // never carry scopes. requests:approve does not grant it.
  'requests:cancel',
  'directives:restart',
  'directives:diagnostic',
  // Gateway templates GT07: archive-personas directive. Not on specialist roles; admin (and hub mint) only.
  'directives:archive',
  'runners:create',
  'runners:read',
  'audit:read',
  'fleet:read',
  // Cloud power inventory (GET /api/fleet/cloud-power). Read-only. Every hub-agent role.
  // A token minted before this scope existed still reads when it holds fleet:read.
  // The hub admin assistant uses assistant:cloud-power-read, not this scope.
  'cloud-power:read',
  'cost:read',
  'policy:propose',
  'reviews:post',
  // MC22 (docs/plan/merge-classes-plan.md M3): request a review row for any open PR, POST /api/reviews.
  'reviews:write',
  'digest:read',
  'digest:post',
  'repos:read',
  // Hub-agent GitHub writes (POST /api/repos/*). Not grandfathered onto tenants:read: a token minted
  // before this scope existed cannot write until it is re-minted. Spoke and tenant tokens never hold it.
  // Merge still goes through the merge-class gate; this scope does not widen auto-merge.
  'repos:write',
  // Provision plan (docs/plan/control-api-provision-plan.md 4.2, 4.3): allowlisted secret provision
  // (metadata in, metadata out, never a value), secret metadata reads, and the release catalog.
  // Adoption is a request kind (pack-pin / image-pin) and rides `requests:create`.
  'secrets:provision',
  'secrets:read-meta',
  // Secret entry (Casey, 2026-10-09): a person adds a version holding a value they typed, to a human placeholder or a
  // declared integration credential (POST /api/secrets/:name/value, confirmed, audited). Human-only: no role has it.
  'secrets:write-value',
  'releases:read',
  // ADR-008 (3), card HC11, plan unit A7: build at the head of main (POST /api/releases/build), a workflow_dispatch
  // through the hub's GitHub App (or, deprecated, an allowlisted Cloud Build trigger). Building is an operation the
  // Control API performs as itself, never a command a persona runs.
  'releases:build',
  // Plan unit A7: record a release imported into this hub's registry (POST /api/releases/intake with the manifest
  // tools/release/import-release.sh verified; grade `imported`). Workflow tokens need no scope: they are not principals.
  'releases:write',
  // hub-agent capabilities plan 4.2: read-only pods, logs, events, Argo CD state through the Control API
  // (GET /api/diagnostics/*); PRD 9.2 Kubernetes row ("read-only: get, list, watch, logs"). Personas never
  // hold kubectl (ADR-006 (3)); this scope is the only way they see cluster state.
  'diagnostics:read',
  // docs/plan/llm-proxy-management-plan.md: catalog, keys and health reads; reconcile + probe (PRD 12.1
  // policies). Persona tokens minted before these existed carry neither, so the routes also accept older
  // scopes: reads take `cost:read` or `directives:diagnostic`, reconcile / probe take `policy:propose` or
  // `directives:diagnostic`. Re-mint to get the exact set.
  'llmproxy:read',
  'llmproxy:reconcile',
  // Foundry catalogue, regional availability, deployments, and quota (docs/design/foundry-control.md).
  // Read-only. Not implied by llmproxy:read. admin (Hub Ops main on a customer hub) holds it because
  // admin is every non-human scope; modelops holds it because that seat owns the model catalog.
  // A token minted before this scope existed does not gain it until it is re-minted.
  'foundry:read',
  // Keycloak IdP SSO (plan keycloak-idp-sso 3.1): list/enable/disable identity providers.
  // metadata only, never returns client secrets.
  'identity:read',
  'identity:write',
  // Delegated minting: a hub-agent holding tokens:mint may mint, list and revoke hub-agent tokens no
  // broader than its own (tokens.js assertCanDelegate). Never part of a role: only the hub token grants
  // it, on top of `admin` (`grantMint: true`), so no agent can hand it on or give it to itself.
  'tokens:mint',
  // IT operator (ADR-010 (1), docs/prd/it-operator-prd.md F2, plan OP03): the human principal's reads of the
  // tickets record and its three writes (a decision on a card, an attestation of human-only work, a break-glass
  // record). The ticket routes arrive with the tickets programme (TK/OP06); the scopes are declared here so the
  // operator role is exact from the first release.
  'tickets:read',
  'tickets:decide',
  'tickets:attest',
  'breakglass:write',
  // Axle channel announcements (HA10, Casey 2026-10-19): POST /api/tenants/:slug/announcements, one verbatim post by
  // the spoke's bot in its Axle Teams channel. `admin` (every scope), `reliability`, `deployment` and `support` (the
  // roles that announce maintenance, rollouts and outages). A human hub-admin announces by role, not by this scope.
  'announcements:post',
  // Mention queue (ADR-011 amendment 2026-10-21). List and ack are not persona
  // powers: MENTION_QUEUE_SCOPES stay off every hub-agent role. The hub-admin
  // human role carries them. The hub-admin-assistant persona is admitted only
  // by mentionRouter.queue.callers in the chart, which the control API enforces.
  'mentions:read',
  'mentions:ack',
  // Hub render service (fleet-rendering PRD phase 1): POST /api/tenants/:slug/render/{diagram,html}. Every role, like
  // repos:read; the routes also accept repos:read so tokens minted before this scope need no re-issue. A hub-admin
  // human renders by role. Tenant tokens are refused until phase 2.
  'renders:create',
]);

/** Scopes no role carries; only the hub token adds them at mint time. */
export const HUB_GRANTED_SCOPES = Object.freeze(['tokens:mint']);

/**
 * Scopes only a human principal carries (ADR-010 (1), (5), (8)): deciding, attesting human-only work and
 * writing break-glass records are human acts. No hub-agent role holds them, `admin` included, so no persona
 * token can be minted with them (tokens.js mints from ROLES only).
 */
export const HUMAN_ONLY_SCOPES = Object.freeze([
  'tickets:decide',
  'tickets:attest',
  'breakglass:write',
  'secrets:write-value',
]);

/**
 * Mention-queue scopes. On the hub-admin human role, and on no hub-agent role
 * (a persona token cannot be minted with them). Not HUMAN_ONLY_SCOPES: those
 * each name an operator-contract operation, and this queue is not an operator
 * route. The chart caller list is the other half of the check.
 */
export const MENTION_QUEUE_SCOPES = Object.freeze(['mentions:read', 'mentions:ack']);

/**
 * role -> scope list. `admin` is every scope except HUB_GRANTED_SCOPES; the others follow the PRD 9.2 persona table.
 * `digest:read` / `digest:post` (daily digest, docs/operations/fleet-operations-guide.md) were added
 * after the first persona tokens were minted; the digest routes therefore also accept the
 * older `telemetry:read` (read) and `requests:create` (post) so those tokens need no re-issue.
 * `repos:read` (repository reads, GET /api/repos/*) is granted to every role for the same
 * reason its routes also accept `tenants:read`: personas plan from the code they can read.
 * `repos:write` (comments, pull-request state, reviews, labels, branch refs, explicit merge) is on
 * every hub-agent role too. It is not accepted via `tenants:read`, and it is not a human scope.
 * A hub-admin human reaches those routes by role (app.js), not by this scope. The merge class gate
 * still refuses class b and core for a hub agent.
 * `releases:read` (GET /api/releases) is granted to every role likewise: any persona may look up which
 * digests exist. `releases:build` and `releases:write` (record an imported release) go to `admin` and `deployment`
 * only (the role that promotes pins). Neither is a human scope: the customer installer imports with the hub token.
 * `secrets:provision` goes to `admin` and `deployment` only (the roles that run integration
 * onboarding and pin PRs, PRD 9.2); `secrets:read-meta` also to `reliability` and `support` (diagnosis:
 * does the secret exist, how many versions), never a payload.
 * `diagnostics:read` (capabilities plan 4.2) goes to `reliability`, `deployment`, `modelops` and `support`
 * (the roles that diagnose spokes and rollouts), not `governance` or `reviewer`. Like the digest routes
 * with `telemetry:read`, the diagnostics routes also accept the older `directives:diagnostic` so persona
 * tokens minted before this scope existed need no re-issue. `llmproxy:read` (LiteLLM catalog, keys,
 * health, allowlist) goes to every operating role but `reviewer`; `llmproxy:reconcile` (allowlist -> keys,
 * probe) to `modelops` only, the persona that owns the model catalog (docs/plan/llm-proxy-management-plan.md).
 * `foundry:read` (Foundry catalogue, availability, deployments, quota) goes to `modelops` and, through
 * the admin filter, to `admin`. It is not grandfathered onto `llmproxy:read`.
 */
export const ROLES = Object.freeze({
  admin: SCOPES.filter(
    (s) =>
      !HUB_GRANTED_SCOPES.includes(s) &&
      !HUMAN_ONLY_SCOPES.includes(s) &&
      !MENTION_QUEUE_SCOPES.includes(s),
  ),
  reliability: [
    'telemetry:read',
    'tenants:read',
    'requests:read',
    'requests:create',
    'requests:cancel',
    'directives:restart',
    'directives:diagnostic',
    'runners:create',
    'runners:read',
    'fleet:read',
    'cloud-power:read',
    'audit:read',
    'digest:read',
    'digest:post',
    'repos:read',
    'repos:write',
    'secrets:read-meta',
    'releases:read',
    'diagnostics:read',
    'llmproxy:read',
    'identity:read',
    'announcements:post',
    'renders:create',
  ],
  deployment: [
    'tenants:read',
    'telemetry:read',
    'requests:read',
    'requests:create',
    'requests:cancel',
    'runners:create',
    'runners:read',
    'fleet:read',
    'cloud-power:read',
    'directives:diagnostic',
    'digest:read',
    'repos:read',
    'repos:write',
    'secrets:provision',
    'secrets:read-meta',
    'releases:read',
    'releases:build',
    'releases:write',
    'diagnostics:read',
    'llmproxy:read',
    'identity:read',
    'identity:write',
    'announcements:post',
    'renders:create',
  ],
  modelops: [
    'telemetry:read',
    'tenants:read',
    'cost:read',
    'cloud-power:read',
    'policy:propose',
    'runners:create',
    'runners:read',
    'requests:create',
    'requests:cancel',
    'digest:read',
    'repos:read',
    'repos:write',
    'releases:read',
    'diagnostics:read',
    'llmproxy:read',
    'llmproxy:reconcile',
    'foundry:read',
    'identity:read',
    'renders:create',
  ],
  support: [
    'telemetry:read',
    'tenants:read',
    'cloud-power:read',
    'requests:read',
    'requests:approve',
    'requests:create',
    'requests:triage',
    'requests:cancel',
    'directives:diagnostic',
    'runners:create',
    'runners:read',
    'digest:read',
    'repos:read',
    'repos:write',
    'secrets:read-meta',
    'releases:read',
    'reviews:write',
    'diagnostics:read',
    'llmproxy:read',
    'identity:read',
    'identity:write',
    'announcements:post',
    'renders:create',
  ],
  governance: [
    'audit:read',
    'policy:propose',
    'cost:read',
    'fleet:read',
    'cloud-power:read',
    'requests:read',
    'requests:create',
    'requests:cancel',
    'runners:create',
    'runners:read',
    'reviews:post',
    'reviews:write',
    'tenants:read',
    'telemetry:read',
    'digest:read',
    'digest:post',
    'repos:read',
    'repos:write',
    'releases:read',
    'llmproxy:read',
    'identity:read',
    'renders:create',
  ],
  reviewer: [
    'reviews:post',
    'fleet:read',
    'cloud-power:read',
    'audit:read',
    'runners:read',
    'digest:read',
    'repos:read',
    'repos:write',
    'releases:read',
    'identity:read',
    'requests:cancel',
    'renders:create',
  ],
});

export const ROLE_NAMES = Object.freeze(Object.keys(ROLES));

/**
 * Roles of the `human` principal (ADR-010 (1), IT operator PRD F2/F3), kept apart from ROLES so that no hub-agent
 * token can ever be minted with them. The only human role in HUMAN_ROLES is `hub-admin` (group `hub-admins`; the
 * `operators` alias was retired 2026-10-08). It is narrower than `admin`: the read lanes the PRD lists, plus
 * approving requests, deciding on cards, attesting tickets, writing break-glass records, managing the mention queue,
 * `secrets:read-meta` for the hub Secrets page (names and metadata, never values; PULSE-SECRETS), and
 * `secrets:write-value` for secret entry. Never `secrets:provision`, `runners:*`, `tokens:mint`, `directives:*`, or
 * any other write. (A hub-admin may send run-diagnostic and read its result by role, not by scope: requireHumanRoute
 * and the directive handlers in app.js.) It includes core-class approval (`coreApproval` on the principal). No
 * group maps to `admin`; the hub token stays break-glass (ADR-006 (5)).
 */
const HUB_ADMIN_SCOPES = Object.freeze([
  'fleet:read',
  'tenants:read',
  'diagnostics:read',
  'llmproxy:read',
  'foundry:read',
  'audit:read',
  'releases:read',
  'requests:read',
  'tickets:read',
  'repos:read',
  // PULSE-SECRETS (2026-10-08): the hub Secrets page reads GET /api/secrets as the signed-in hub admin. Names and
  // metadata only (labels, version count and state, create/rotation times, replication); no Control API route
  // returns a secret value. The only route this adds is that GET (HUMAN_ROUTES); secrets:provision stays off.
  'secrets:read-meta',
  // Secret entry (2026-10-09): enter a value for a placeholder or an integration credential from hub Pulse. The only
  // route is POST /api/secrets/:name/value (secrets.js authorizeValueWrite); values are never returned anywhere.
  'secrets:write-value',
  'requests:approve',
  'tickets:decide',
  'tickets:attest',
  'breakglass:write',
  'mentions:read',
  'mentions:ack',
]);
export const HUMAN_ROLES = Object.freeze({
  'hub-admin': HUB_ADMIN_SCOPES,
});
export const HUMAN_ROLE_NAMES = Object.freeze(Object.keys(HUMAN_ROLES));
/**
 * Scopes of the tenant-realm `spoke-admin` human (oidc.js; group `spoke-admins`). Not a HUMAN_ROLES entry, so it gets
 * no operator route or core approval. One scope: entering values for its own tenant's integration credentials and
 * tenant-- placeholders (secrets.js authorizeValueWrite binds the name to the realm's tenant).
 */
export const SPOKE_ADMIN_SCOPES = Object.freeze(['secrets:write-value']);
/**
 * Human roles that add core-class approval (ADR-010 (1), OP-D3).
 * `spoke-admin` is intentionally absent. That role approves one spoke's production website publish and
 * rollback only (sitepublish.js, from the tenant-realm group `spoke-admins`). Putting it here would grant
 * Class C fleet approval and the hub-admin scope set. `spoke-user` is absent for the same reason: a customer
 * staff token must not become a Control API human principal.
 */
export const CORE_APPROVAL_ROLES = Object.freeze(['hub-admin']);

/**
 * Explicit scopes for the `assistant` principal kind (AX2, PRD hub-admin-assistant-kit 9.6).
 * Kept separate from ROLES and HUMAN_ROLES: never includes secrets, decisions, confirmations,
 * runners, directives, repo writes, or core approval.
 */
export const ASSISTANT_POLLER_SCOPES = Object.freeze([
  'mentions:read',
  'mentions:ack',
  'assistant:policy-read',
]);
export const ASSISTANT_RESTRICTED_SCOPES = Object.freeze([
  'fleet:read',
  'tenants:read',
  'diagnostics:read',
  'llmproxy:read',
  'foundry:read',
  'audit:read',
  'releases:read',
  'requests:read',
  'tickets:read',
  'repos:read',
  'mentions:read',
  'mentions:ack',
  'assistant:policy-read',
  'assistant:cloud-cost-read',
  'assistant:cloud-power-read',
  'assistant:memory-read',
  'assistant:memory-write',
  'assistant:planka-read',
  'assistant:planka-write',
  'assistant:chat-read',
  'assistant:chat-reply',
  'assistant:plans-read',
  'assistant:plans-write',
  // Cloud power unit 5 (#2242): lets the restricted hub admin assistant record
  // cloud-power-pause and cloud-power-resume plans only (never approve, never other actions).
  'assistant:cloud-power-request',
  'assistant:issues-create',
]);

/**
 * Closed read-only scope set for `observer` MCP tokens minted by a hub admin in Hub Pulse.
 * Kept separate from ROLES and HUMAN_ROLES: zero write scopes, zero core approval, zero
 * conversation/chat/document/email access. `observer:logs` and `secrets:read-meta` are
 * opt-in at mint time and off by default.
 */
export const OBSERVER_ROLE = 'hub-observer';
export const OBSERVER_CONFIG_REPOS_SCOPES = Object.freeze([
  'fleet:read',
  'diagnostics:read',
  'releases:read',
  'repos:read',
]);
export const OBSERVER_DEFAULT_SCOPES = Object.freeze([
  'fleet:read',
  'tenants:read',
  'diagnostics:read',
  'audit:read',
  'releases:read',
  'requests:read',
  'repos:read',
  'llmproxy:read',
  'foundry:read',
]);
export const OBSERVER_OPT_IN_SCOPES = Object.freeze([
  'observer:logs',
  'secrets:read-meta',
  'observer:handoff',
  'testbed:verify',
]);
export const OBSERVER_ALLOWED_SCOPES = Object.freeze([
  ...OBSERVER_DEFAULT_SCOPES,
  ...OBSERVER_OPT_IN_SCOPES,
]);
/**
 * Double-gated testbed write scopes (`repos:workflow-dispatch`, `repos:write`) kept outside
 * OBSERVER_ALLOWED_SCOPES so default/production hubs remain strictly read-only.
 */
export const OBSERVER_TESTBED_WRITE_SCOPES = Object.freeze([
  'repos:workflow-dispatch',
  'repos:write',
]);

/** Validate and normalize requested scopes for an observer token. */
export function resolveObserverScopes(
  requested,
  {
    handoffEnabled = false,
    testbedVerifyEnabled = false,
    allowWorkflowDispatch = false,
    allowRepoWrites = false,
  } = {},
) {
  if (requested === undefined || requested === null) return [...OBSERVER_DEFAULT_SCOPES];
  if (!Array.isArray(requested)) throw new TypeError('scopes must be an array');
  const out = [];
  for (const s of requested) {
    const isReadOrOptIn = typeof s === 'string' && OBSERVER_ALLOWED_SCOPES.includes(s);
    const isTestbedWrite = typeof s === 'string' && OBSERVER_TESTBED_WRITE_SCOPES.includes(s);
    if (!isReadOrOptIn && !isTestbedWrite) {
      throw new TypeError(`scope ${String(s)} is not permitted on a read-only observer token`);
    }
    if (s === 'observer:handoff' && !handoffEnabled) {
      throw new TypeError(
        'scope observer:handoff requires observerTokens.handoffEnabled=true on this hub',
      );
    }
    if (s === 'testbed:verify' && !testbedVerifyEnabled) {
      throw new TypeError(
        'scope testbed:verify requires hub.deploymentTier=testbed and observerTokens.testbedAutoVerify=true',
      );
    }
    if (s === 'repos:workflow-dispatch' && !allowWorkflowDispatch) {
      throw new TypeError(
        'scope repos:workflow-dispatch requires hub.deploymentTier=testbed and observerTokens.allowWorkflowDispatch=true',
      );
    }
    if (s === 'repos:write' && !allowRepoWrites) {
      throw new TypeError(
        'scope repos:write requires hub.deploymentTier=testbed and observerTokens.allowRepoWrites=true',
      );
    }
    if (!out.includes(s)) out.push(s);
  }
  if (!out.length) throw new TypeError('observer token must carry at least one scope');
  return out;
}

/** True when a bearer credential has the read-only observer token shape (`axo_...`). */
export function looksLikeObserverToken(token) {
  return typeof token === 'string' && /^axo_[A-Za-z0-9_-]{32,128}$/.test(token);
}

/**
 * Closed telemetry-only scope set for `partner-telemetry` MCP tokens (`axp_...`).
 * Kept strictly separate from `observer` tokens (`axo_...`): never grants
 * `repos:*`, `observer:handoff`, `observer:logs`, `testbed:verify`, `requests:*`,
 * `audit:*`, `diagnostics:*`, `secrets:*`, or any write scope.
 */
export const PARTNER_TELEMETRY_ROLE = 'partner-telemetry-reader';
export const PARTNER_TELEMETRY_DEFAULT_SCOPES = Object.freeze(['telemetry:read']);
export const PARTNER_TELEMETRY_ALLOWED_SCOPES = Object.freeze(['telemetry:read']);

/** Validate and normalize requested scopes for a partner telemetry token. */
export function resolvePartnerTelemetryScopes(requested) {
  if (requested === undefined || requested === null) return [...PARTNER_TELEMETRY_DEFAULT_SCOPES];
  if (!Array.isArray(requested)) throw new TypeError('scopes must be an array');
  const out = [];
  for (const s of requested) {
    if (typeof s !== 'string' || !PARTNER_TELEMETRY_ALLOWED_SCOPES.includes(s)) {
      throw new TypeError(`scope ${String(s)} is not permitted on a partner telemetry token`);
    }
    if (!out.includes(s)) out.push(s);
  }
  if (!out.length) throw new TypeError('partner telemetry token must carry at least one scope');
  return out;
}

/** True when a bearer credential has the partner telemetry token shape (`axp_...`). */
export function looksLikePartnerTelemetryToken(token) {
  return typeof token === 'string' && /^axp_[A-Za-z0-9_-]{32,128}$/.test(token);
}

/** Scopes of a human role (a copy; unknown role -> []). */
export function scopesForHumanRole(role) {
  return Object.hasOwn(HUMAN_ROLES, role) ? [...HUMAN_ROLES[role]] : [];
}

export function isScope(s) {
  return SCOPES.includes(s);
}

/** Scopes granted by a role (a copy; unknown role -> []). */
export function scopesForRole(role) {
  const list = ROLES[role];
  return list ? [...list] : [];
}

/**
 * Scopes for a minted token: the role's scopes, optionally narrowed by an
 * explicit `requested` list (never widened; unknown scopes are rejected).
 */
export function resolveScopes(role, requested) {
  const base = scopesForRole(role);
  if (requested === undefined || requested === null) return base;
  if (!Array.isArray(requested)) throw new TypeError('scopes must be an array');
  const out = [];
  for (const s of requested) {
    if (!isScope(s)) throw new TypeError(`unknown scope ${String(s)}`);
    if (base.includes(s) && !out.includes(s)) out.push(s);
  }
  return out;
}
