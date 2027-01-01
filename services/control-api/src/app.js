import {
  SPECIALIST_AUDIT_ACTOR,
  SPECIALIST_AUDIT_EVENT,
  SPECIALIST_AUDIT_PATH,
  specialistAuditMetadata,
  specialistAuditRow,
} from './specialist-audit.js';

// Route table. Everything under /api requires a token; /healthz and /readyz do
// not. Hub-only (admin) routes call requireHub; tenant-scoped routes call
// requireTenantScope so a tenant token can act only on its own slug; routes a
// hub-agent persona may reach call requireScope / requireTenantOrScope with the
// scope from scopes.js. Tenant tokens keep exactly their pre-Phase-6 behaviour.

import { refusalPrincipalKind, stampRefusalBody } from './accesslog.js';
import {
  actorOf,
  hasScope,
  mcpGithubRouteScope,
  mcpPageforgeRouteScope,
  mcpPlankaRouteScope,
  PERSONA_RE,
  parseBearer,
  requireHub,
  requireHumanBinding,
  requireScope,
  requireTenantOrScope,
  requireTenantScope,
} from './auth.js';
import { validateBreakglassInput } from './breakglass.js';
import {
  createCloudCostFromEnv,
  parseCloudCostProvider,
  parseCloudCostSince,
} from './cloudcost.js';
import {
  assertCloudPowerCaller,
  createCloudPowerFromEnv,
  parseCloudPowerProvider,
} from './cloudpower.js';
import { AUDITOR_KIND, CODING_AGENT_KIND, SAFE_AGENT_TOOL_RE } from './coding-agent-contract.js';
import { requestBodyLimit } from './coding-turn.js';
import { SLUG_RE } from './config.js';
import {
  ConfirmationStore,
  RELEASE_ADOPT_ACTION,
  RELEASE_AUTO_UPDATE_ACTION,
  RELEASE_MERGE_ACTION,
  releaseAdoptPayloadHash,
  releaseAdoptResource,
  releaseAutoUpdatePayloadHash,
  releaseAutoUpdateResource,
  releaseMergePayloadHash,
  releaseMergeResource,
  requestPayloadHash,
} from './confirmations.js';
import { validateNamespaceName } from './diagnostics.js';
import { parseWindow } from './digest.js';
import { DIRECTIVE_TYPES, validateDirectiveInput, validateResultInput } from './directives.js';
import { admittedAgent, CARD_READ, grantCardId } from './dispatch-grants.js';
import { registerEmailTurn } from './email-turn.js';
import { spokeWebPersona } from './firecrawl-contract.js';
import { parseShape } from './fleetread.js';
import { parseFleetSince } from './fleetspend.js';
import { FOUNDRY_NOT_CONFIGURED } from './foundry-config.js';
import { GITHUB_ACTIONS_ISSUER, unverifiedIssuer } from './github-oidc.js';
import { HttpError, Router, readJson, readJsonWithRaw, sendJson } from './http.js';
import { ownerIdentityForPrincipal } from './issue-ownership.js';
import { filingSessionForPersona } from './issue-watch.js';
import { TURN_ID_RE, TURN_TOKEN_VIA } from './jwt.js';
import { validateLessonInput } from './lessons.js';
import { ALIAS_RE, MODEL_RE } from './llmproxy.js';
import { log } from './log.js';
import {
  isHubAssistantSlug,
  isModelAuthType,
  MODEL_AUTH_TYPES,
  pulseActorOf,
  SPOKE_WRITE_TYPES,
  validateAuthCodeInput,
  validateProgressInput,
  validateStatusInput,
} from './modelauth.js';
import { authorizeDirectCancel } from './publishcancel.js';
import { redactSecrets } from './redact.js';
import { mergeCallerKind } from './repomerge.js';
import {
  REQUEST_KINDS,
  REQUEST_STATES,
  Requests,
  requestCreatedResponse,
  validateRequestInput,
} from './requests.js';
import { requesterSessionFromTurn } from './result-delivery.js';
import { validateDecisionInput } from './reviews.js';
import {
  acceptsClientLitellmFallback,
  LITELLM_FALLBACK_HEADER,
  REPO_RE,
  validateRunnerProgressInput,
  validateRunnerResultInput,
} from './runners.js';
import { PARTNER_TELEMETRY_ROLE, ROLES, SCOPES } from './scopes.js';
import { parseInventoryQuery, VALUE_ACTION, valuePayloadHash, valueResource } from './secrets.js';
import { SecretReveal } from './secrets-reveal.js';
import { recordEvalRun } from './sf-eval.js';
import { assertSpecialistReader, assertSpecialistWriter } from './specialists.js';
import { parseSpendQuery } from './spend.js';
import { hubIssueCaller, SPOKE_ISSUE_MARKER, spokeIssueSummary } from './spoke-issue-contract.js';
import {
  isPulseHubAdmin,
  requiresSupportConfirmation,
  routingOptions,
  supportOverview,
} from './support-overview.js';
import { validateExpectedInput, validateTelemetryInput } from './telemetry.js';
import {
  canReadPulseUrl,
  shapeTenantPulseFields,
  telemetryOptInAllows,
  validateTelemetryOptIn,
  validateTenantInput,
} from './tenants.js';

// Directive types a hub-agent persona may issue, by scope. Everything else
// (rotate-tokens, pause, resume) stays hub-only.
// apply-overlay-patch: hub-agent with directives:restart may patch tenant overlay
// files the sidecar contract allows (agents, mcp, accounts, bindings) for any slug.
const DIRECTIVE_SCOPE = Object.freeze({
  restart: 'directives:restart',
  'run-diagnostic': 'directives:diagnostic',
  'reload-config': 'directives:diagnostic',
  'apply-overlay-patch': 'directives:restart',
});

// The operator route list (ADR-010 (1), (8); IT operator PRD F2; plan OP03): the only routes a `human` principal
// reaches. Everything else answers 403 before its handler runs. Binding per route:
//   hub     hub-wide route: only a hub-realm operator (binding `hub`)
//   tenant  the path's :slug must be the operator's tenant (or the operator is hub-bound)
//   record  the handler checks the tenant of the record it loads (requireTenantOrScope)
// Every write here is an approval, a rejection, or a break-glass record; decisions and attestations join with
// the ticket routes (OP06). The handler's own scope check still runs (scopes.js HUMAN_ROLES).
export const HUMAN_ROUTES = Object.freeze({
  'GET /api/tenants': 'record',
  'GET /api/tenants/:slug': 'tenant',
  'GET /api/tenants/:slug/audit': 'tenant',
  'GET /api/tenants/:slug/specialist-audit': 'tenant',
  'GET /api/tenants/:slug/requests': 'tenant',
  'GET /api/tenants/:slug/lessons': 'tenant',
  'GET /api/tenants/:slug/projects': 'tenant',
  'GET /api/tenants/:slug/breakglass': 'tenant',
  'GET /api/tenants/:slug/breakglass/:id': 'tenant',
  'GET /api/tenants/:slug/pods': 'tenant',
  'GET /api/tenants/:slug/pods/:pod/logs': 'tenant',
  'GET /api/tenants/:slug/events': 'tenant',
  'GET /api/tenants/:slug/site-review': 'tenant',
  'GET /api/tenants/:slug/site-review/inventory': 'tenant',
  'GET /api/tenants/:slug/site-review/history': 'tenant',
  'GET /api/tenants/:slug/site-review/compare': 'tenant',
  'GET /api/tenants/:slug/site-render': 'tenant',
  'GET /api/tenants/:slug/teams/package': 'tenant',
  'GET /api/tenants/:slug/integrations/microsoft-permissions': 'tenant',
  'GET /api/tenants/:slug/integrations/haa-access': 'tenant',
  'GET /api/requests': 'hub',
  'GET /api/requests/:id': 'record',
  'GET /api/requests/:id/comments': 'record',
  'GET /api/requests/:id/preview': 'hub',
  'GET /api/lessons': 'hub',
  'GET /api/lessons/stats': 'hub',
  'GET /api/lessons/:id': 'record',
  'POST /api/requests/:id/approve': 'hub',
  'POST /api/requests/:id/reject': 'hub',
  'POST /api/requests/:id/close': 'hub',
  'POST /api/confirmations': 'hub',
  'POST /api/confirmations/:id/accept': 'hub',
  'POST /api/tenants/:slug/breakglass': 'hub',
  'POST /api/tenants/:slug/breakglass/:id/revoke': 'hub',
  'GET /api/releases': 'hub',
  'GET /api/releases/:id': 'hub',
  'GET /api/repos': 'hub',
  'GET /api/repos/pulls-overview': 'hub',
  'GET /api/repos/:repo/tree': 'hub',
  'GET /api/repos/:repo/file': 'hub',
  'GET /api/repos/:repo/search': 'hub',
  'GET /api/repos/:repo/pulls': 'hub',
  'GET /api/repos/:repo/pulls/:number': 'hub',
  'GET /api/repos/:repo/pulls/:number/files': 'hub',
  'GET /api/repos/:repo/pulls/:number/diff': 'hub',
  'GET /api/repos/:repo/pulls/:number/comments': 'hub',
  'GET /api/repos/:repo/pulls/:number/reviews': 'hub',
  'GET /api/repos/:repo/issues': 'hub',
  'GET /api/repos/:repo/issues/:number': 'hub',
  'GET /api/repos/:repo/issues/:number/comments': 'hub',
  'GET /api/repos/:repo/commits': 'hub',
  'GET /api/repos/:repo/branches': 'hub',
  'GET /api/docs': 'hub',
  'GET /api/docs/list': 'hub',
  'GET /api/diagnostics/namespaces': 'hub',
  'GET /api/diagnostics/namespaces/:ns/pods': 'hub',
  'GET /api/diagnostics/namespaces/:ns/pods/:pod/logs': 'hub',
  'GET /api/diagnostics/namespaces/:ns/events': 'hub',
  'GET /api/diagnostics/argocd/applications': 'hub',
  'GET /api/diagnostics/argocd/applications/:name': 'hub',
  'GET /api/foundry/models': 'hub',
  'GET /api/foundry/availability': 'hub',
  'GET /api/foundry/deployments': 'hub',
  'GET /api/foundry/quota': 'hub',
  'GET /api/llm-proxy/health': 'hub',
  'GET /api/llm-proxy/models': 'hub',
  'GET /api/llm-proxy/keys': 'hub',
  'GET /api/llm-proxy/allowlist': 'hub',
  'GET /api/fleet/status': 'hub',
  'GET /api/fleet/model-auth/overview': 'hub',
  'GET /api/fleet/spend': 'hub',
  'GET /api/fleet/projects': 'hub',
  'GET /api/llm/keys': 'hub',
  // Hub Pulse Secrets page (PULSE-SECRETS, 2026-10-08): names and metadata only, never values. The handler
  // (secrets.js list / inventory) has no payload read; hub-admin carries secrets:read-meta for this one read.
  // POST /api/secrets and the tenant secrets routes (provision) stay off this list.
  'GET /api/secrets': 'hub',
  // Secret entry (Casey, 2026-10-09; PRD 12.3 as amended): a hub-admin enters a value for a placeholder or a declared
  // integration credential, after a one-use confirmation bound to the person, the action and the name. The value is
  // write-only (secrets.js setValue answers {name, version, createdAt}). A tenant-realm spoke-admin reaches the same
  // route for its own tenant through SECRET_ENTRY_ROUTES below; agents and service tokens are refused in the handler.
  'POST /api/secrets/:name/value': 'hub',
});

// Secret entry routes a tenant-realm spoke-admin human also reaches (its confirmation, the accept, the write). The
// handlers admit that human only for `secret.value.set` and only for its own tenant's names (secrets.js
// authorizeValueWrite); request confirmations still need requests:approve, which a spoke-admin never holds.
const SECRET_ENTRY_ROUTES = new Set([
  'POST /api/confirmations',
  'POST /api/confirmations/:id/accept',
  'POST /api/secrets/:name/value',
]);

// Routes a hub-realm hub-admin human reaches by role (not on HUMAN_ROUTES): run-diagnostic (2026-10-07) and model
// sign-ins (MS01). The directive handlers admit only run-diagnostic and the model-auth types for a human.
const HUB_ADMIN_DIRECTIVE_ROUTES = new Set([
  'POST /api/tenants/:slug/directives',
  'GET /api/tenants/:slug/directives',
  'GET /api/tenants/:slug/directives/:id',
  'POST /api/tenants/:slug/directives/:id/cancel',
  'POST /api/tenants/:slug/directives/:id/code',
  'GET /api/tenants/:slug/model-auth',
  'GET /api/tenants/:slug/model-auth/pickers',
  'POST /api/tenants/:slug/model-auth/default-model',
  // The hub Save (Casey 2026-11-19): the hub-realm hub-admin human only; the handler refuses every other principal.
  'POST /api/tenants/:slug/model-auth/default-model/save',
  'GET /api/tenants/:slug/model-auth/role-models',
  'POST /api/tenants/:slug/model-auth/role-models',
  'PUT /api/tenants/:slug/model-auth/failover',
  'GET /api/fleet/model-auth',
  // Connect a spoke that never signed in: the preflight read and the scoped egress change. The
  // handlers refuse every principal but the hub-realm hub-admin human (the egress change) or a hub reader.
  'GET /api/tenants/:slug/model-auth/connect',
  'POST /api/tenants/:slug/model-auth/egress',
  'POST /api/tenants/:slug/model-auth/plugin',
]);
const HUMAN_DIRECTIVE_TYPES = Object.freeze(['run-diagnostic', ...MODEL_AUTH_TYPES]);
// Hub-admin Pulse render (MS11): a hub-realm hub-admin human sees any tenant's Pulse (spokes and `hub`) through a
// one-time viewer ticket. Not an operator route (no tenant-realm operator reaches it).
// Hub render service (fleet-rendering PRD phase 1): the same hub-admin renders diagrams and documents as any tenant.
// Not operator routes: a render changes nothing and needs no confirmation.
const HUB_ADMIN_RENDER_ROUTES = new Set([
  'GET /api/tenants/:slug/pulse-render',
  'POST /api/tenants/:slug/render/diagram',
  'POST /api/tenants/:slug/render/drawio',
  'POST /api/tenants/:slug/render/html',
]);
// Hub-admin repository writes (HP-D4, 2026-10-21): the hub-realm hub-admin may use the repo writes
// already defined for hub agents, including repos_pull_merge. The merge class gate is assertCanMerge.
// Class b and core, including .github/**, are that principal only. An App-posted review still does not
// count as the reserved-human GitHub approval. The GitHub App acts; repos.js writeContext names the person.
const HUB_ADMIN_REPO_WRITE_ROUTES = new Set([
  'POST /api/repos/:repo/issues/:number/comments',
  'POST /api/repos/:repo/issues/:number/coordination',
  'POST /api/repos/:repo/pulls/:number/comments',
  'POST /api/repos/:repo/pulls',
  'POST /api/repos/:repo/issues',
  'POST /api/repos/:repo/pulls/:number',
  'POST /api/repos/:repo/pulls/:number/draft',
  'POST /api/repos/:repo/pulls/:number/ready',
  'POST /api/repos/:repo/pulls/:number/reviewers',
  'POST /api/repos/:repo/pulls/:number/reviews',
  'POST /api/repos/:repo/issues/:number/labels',
  'POST /api/repos/:repo/pulls/:number/update-branch',
  'POST /api/repos/:repo/branches',
  'POST /api/repos/:repo/pulls/:number/merge',
  'POST /api/repos/:repo/workflows/:workflow/dispatch',
  'GET /api/repos/:repo/workflows/:workflow/runs',
  'GET /api/issues/watches',
  'POST /api/issues/watches/:id/mute',
  'POST /api/issues/watches/:id/unmute',
]);
const HUB_ADMIN_GITHUB_EXTENSION_ROUTES = new Set([
  'GET /api/repos/:repo/projects',
  'GET /api/repos/:repo/issues/:number/sub-issues',
  'POST /api/repos/:repo/issues/:number/sub-issues',
  'POST /api/repos/:repo/check-runs',
  'PATCH /api/repos/:repo/check-runs/:id',
  'GET /api/repos/:repo/deployments',
  'GET /api/repos/:repo/discussions',
]);
const ANNOUNCEMENT_ROUTES = new Set([
  'POST /api/tenants/:slug/announcements',
  'GET /api/tenants/:slug/announcements',
  'GET /api/tenants/:slug/announcements/:id',
]);

/** 403 unless the route is on the operator list and the principal's binding admits it. No-op for other kinds. */
export function requireHumanRoute(principal, method, pattern, params = {}) {
  if (principal?.kind !== 'human') return;
  const key = `${method} ${pattern}`;
  // End-user per-turn identity token (Phase 3B, axle.actor.v1): hub-realm hub-admin on any tenant,
  // or tenant-realm human (hub-admin / spoke-admin / spoke-user) strictly on its own tenant.
  if (key === 'POST /api/tenants/:slug/turn-token') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    if (
      params.slug &&
      principal.binding === `tenant:${params.slug}` &&
      (principal.role === 'hub-admin' ||
        principal.role === 'spoke-admin' ||
        principal.role === 'spoke-user')
    ) {
      return;
    }
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Spoke build lane acceptance (PL F9, Q5c, unit L303): a signed-in human with an OIDC role bound
  // to this tenant (or hub-admin on hub) may read or submit build acceptance; BuildAcceptance
  // enforces requester/approver strictly. Unroled operator probes keep the unlisted-route refusal.
  if (
    key === 'GET /api/tenants/:slug/builds/:buildId/acceptance' ||
    key === 'POST /api/tenants/:slug/builds/:buildId/accept'
  ) {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    if (principal.role && params.slug && principal.binding === `tenant:${params.slug}`) return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Defense in depth: spoke-user is refused on EVERY other route (never widens admin/operator surfaces).
  if (principal.role === 'spoke-user') {
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Hub-admin conversation and turn creation use the hub-admin list below, not the operator list.
  // Neither grants the operator role another write or needs a confirmation page.
  // Any other human is refused with the same error as an unlisted route.
  // Cancel is not an operator approval route. A human hub-admin (hub realm, any tenant) and a
  // human spoke-admin (that tenant's realm only) reach it. Neither is an agent. Every other human
  // still gets the unlisted-route refusal. The handler checks the request row's tenant.
  // Mark applied (requests_applied, 2026-10-08): only a human hub-admin bound to hub, and the handler admits that
  // human only on channel mcp for kinds with no automated application path. Not an operator route: an operator or
  // spoke human gets the unlisted-route refusal, and HUMAN_ROUTES is unchanged.
  if (key === 'POST /api/secrets/create' || key === 'POST /api/secrets/:name/reveal') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  if (
    key === 'GET /api/tenants/:slug/telemetry-opt-in' ||
    key === 'PATCH /api/tenants/:slug/telemetry-opt-in' ||
    key === 'GET /api/tenants/:slug/remote-mcp' ||
    key === 'POST /api/tenants/:slug/remote-mcp' ||
    key === 'POST /api/tenants/:slug/remote-mcp/discover' ||
    key === 'POST /api/tenants/:slug/remote-mcp/oauth/start' ||
    key === 'POST /api/tenants/:slug/remote-mcp/oauth/callback' ||
    key === 'GET /api/tenants/:slug/remote-mcp/:id' ||
    key === 'PATCH /api/tenants/:slug/remote-mcp/:id' ||
    key === 'DELETE /api/tenants/:slug/remote-mcp/:id' ||
    // Non-human principals (hub, tenant, agent) return early at line 312 above and are checked by requireOutlookMailboxRead.
    key === 'GET /api/tenants/:slug/integrations/outlook-agent-mailbox' ||
    key === 'PUT /api/tenants/:slug/integrations/outlook-agent-mailbox' ||
    key === 'POST /api/tenants/:slug/integrations/outlook-agent-mailbox/verify' ||
    key === 'POST /api/tenants/:slug/integrations/outlook-agent-mailbox/round-trip' ||
    key === 'POST /api/tenants/:slug/integrations/outlook-agent-mailbox/activate' ||
    key === 'POST /api/tenants/:slug/integrations/outlook-agent-mailbox/disable' ||
    key === 'GET /api/tenants/:slug/automations/capabilities' ||
    key === 'GET /api/tenants/:slug/automations' ||
    key === 'GET /api/tenants/:slug/automations/:jobId'
  ) {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    if (
      principal.role === 'spoke-admin' &&
      params.slug &&
      principal.binding === `tenant:${params.slug}`
    )
      return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  if (key === 'POST /api/requests/:id/applied') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Append-only request comment (requests_comment). Not an operator confirmation and not a decision:
  // the handler does not change status, payloadHash, or updatedAt. The owning spoke-admin may append
  // a note (the handler checks the request's tenant). A spoke user is not a principal.
  if (key === 'POST /api/requests/:id/comments') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    if (
      principal.role === 'spoke-admin' &&
      typeof principal.binding === 'string' &&
      principal.binding.startsWith('tenant:')
    )
      return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  if (key === 'POST /api/requests/:id/cancel') {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    if (
      principal.role === 'spoke-admin' &&
      typeof principal.binding === 'string' &&
      principal.binding.startsWith('tenant:')
    )
      return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Runtime specialists. Not an operator route: main uses the tenant token. A spoke admin of this
  // tenant approves a proposal when the realm has a spoke-admins group. A hub-realm hub-admin may
  // approve only when that group is absent (decide() checks the group and refuses when it exists).
  // A hub-realm human can read. Every other human is refused.
  // The seat Planka identity route (reconcile, rotate, revoke) is human only; plankaSeatAction() applies the same
  // approver rule as a proposal, and lets a hub-realm hub admin revoke at any time.
  if (key === 'POST /api/tenants/:slug/specialists/:id/planka-seat') {
    if (
      principal.role === 'spoke-admin' &&
      params.slug &&
      principal.binding === `tenant:${params.slug}`
    )
      return;
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  if (
    key === 'GET /api/tenants/:slug/specialists' ||
    key === 'GET /api/tenants/:slug/specialists/:id' ||
    key === 'POST /api/tenants/:slug/specialists/:id/decision'
  ) {
    if (
      key === 'POST /api/tenants/:slug/specialists/:id/decision' &&
      principal.role === 'spoke-admin' &&
      params.slug &&
      principal.binding === `tenant:${params.slug}`
    )
      return;
    if (
      key === 'POST /api/tenants/:slug/specialists/:id/decision' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    )
      return;
    if (
      key.startsWith('GET ') &&
      principal.role === 'spoke-admin' &&
      params.slug &&
      principal.binding === `tenant:${params.slug}`
    )
      return;
    if (key.startsWith('GET ') && principal.role === 'hub-admin' && principal.binding === 'hub')
      return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Hub-admin diagnostics (Casey, 2026-10-07): a hub-admin in the hub realm may start a run-diagnostic on any tenant
  // and read that directive back. Not an operator route and not directives:diagnostic: the handlers refuse every
  // other directive type for a human, so restart, reload-config, pause and the rest stay hub-agent or hub only.
  // Model sign-ins (MS01): the same hub-realm hub-admin may start, cancel, list and read model-auth directives for
  // any tenant (including `hub`) and read the sign-in status. Not operator routes; the handlers narrow the types.
  if (HUB_ADMIN_DIRECTIVE_ROUTES.has(key) || HUB_ADMIN_RENDER_ROUTES.has(key)) {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Axle channel announcements (HA10): the hub-realm hub-admin, like hub_conversation. Not an operator route, so the
  // operator contract is unchanged; Announcements.requireAnnouncer checks the same thing again in the handler.
  if (
    ANNOUNCEMENT_ROUTES.has(key) ||
    HUB_ADMIN_REPO_WRITE_ROUTES.has(key) ||
    HUB_ADMIN_GITHUB_EXTENSION_ROUTES.has(key)
  ) {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Owner-gated Platform Capabilities (#2506): hub-admin with coreApproval: true only.
  if (
    key === 'GET /api/hub/github/capabilities' ||
    key === 'POST /api/hub/github/capabilities/propose-pr'
  ) {
    if (
      principal.role === 'hub-admin' &&
      principal.binding === 'hub' &&
      principal.coreApproval === true
    ) {
      return;
    }
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Hub admin policy read (operator_policy) and hub memory notes (hub_memory_note): the hub-realm hub-admin only.
  // Not operator routes.
  if (
    key === 'GET /api/hub/admin-policy' ||
    key === 'GET /api/hub/merge-permissions' ||
    key === 'POST /api/hub/merge-permissions/propose-pr' ||
    key === 'GET /api/hub/github/governance' ||
    key === 'POST /api/hub/github/governance/propose-pr' ||
    key === 'GET /api/hub/github/publish-runner/status' ||
    key === 'POST /api/hub/github/publish-runner/convert' ||
    key === 'POST /api/hub/github/publish-runner/discover-installation' ||
    key === 'GET /api/hub/github/deployment-app/status' ||
    key === 'POST /api/hub/github/deployment-app/convert' ||
    key === 'POST /api/hub/github/deployment-app/discover-installation' ||
    key === 'POST /api/hub/github/deployment-app/import' ||
    key === 'GET /api/hub/assistant/status' ||
    key === 'GET /api/hub/admin/assistant/settings' ||
    key === 'PUT /api/hub/admin/assistant/settings' ||
    key === 'GET /api/hub/support/overview' ||
    key === 'POST /api/hub/support/requests/:id/approve' ||
    key === 'POST /api/hub/memory/notes' ||
    key === 'GET /api/hub/memory/notes' ||
    key === 'POST /api/hub/memory/notes/:id/withdraw' ||
    key === 'POST /api/hub/memory/notes/:id/filed' ||
    key === 'POST /api/hub/memory/notes/:id/dropped' ||
    key === 'POST /api/hub/memory/uploads' ||
    key === 'GET /api/hub/memory/uploads' ||
    key === 'POST /api/hub/memory/uploads/:id/withdraw' ||
    key === 'POST /api/hub/memory/uploads/:id/filed' ||
    key === 'POST /api/hub/memory/uploads/:id/dropped' ||
    key === 'GET /api/hub/memory/catchup' ||
    key === 'GET /api/hub/memory/kg' ||
    key === 'GET /api/hub/memory/search' ||
    key === 'POST /api/hub/identity/mfa-resets' ||
    key === 'POST /api/hub/identity/mfa-resets/:id/approve' ||
    key === 'GET /api/hub/identity/mfa' ||
    key === 'POST /api/hub/identity/enroll/teams' ||
    key === 'GET /api/hub/identity/enrollments' ||
    key === 'GET /api/hub/plans' ||
    key === 'GET /api/hub/plans/audit-backlog' ||
    key === 'GET /api/hub/plans/:id' ||
    key === 'POST /api/hub/plans' ||
    key === 'POST /api/hub/plans/:id/close' ||
    key === 'GET /api/hub/kit/skills' ||
    key === 'GET /api/hub/kit/skills/:name' ||
    key === 'GET /api/hub/kit/actions/:id' ||
    key === 'GET /api/releases/manifests' ||
    key === 'GET /api/hub/releases/auto-update' ||
    key === 'POST /api/hub/releases/auto-update' ||
    key === 'POST /api/hub/releases/adopt' ||
    key === 'POST /api/hub/releases/merge' ||
    key === 'GET /api/llm-proxy/budgets' ||
    key === 'POST /api/llm-proxy/budgets/policy' ||
    key === 'POST /api/llm-proxy/budgets/reconcile' ||
    key === 'GET /api/github/webhooks/status' ||
    key === 'GET /api/github/hook/config' ||
    key === 'POST /api/github/hook/config' ||
    key === 'GET /api/github/spoke-routing/status' ||
    key === 'GET /api/github/spoke-routing/deliveries' ||
    key === 'POST /api/github/spoke-routing/bindings/:id/revoke' ||
    key === 'POST /api/github/spoke-routing/deliveries/:id/ack' ||
    key === 'POST /api/github/spoke-routing/deliveries/:id/turn-proof' ||
    key === 'GET /api/testbed/leases' ||
    key === 'POST /api/testbed/leases' ||
    key === 'DELETE /api/testbed/leases' ||
    key === 'DELETE /api/testbed/leases/:id'
  ) {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  // Hub cloud cost report (cloud cost review CC1): the hub-realm hub-admin reads it like hub Pulse does
  // (the route also serves cost:read / fleet:read personas). Not an operator route, so the operator
  // contract is unchanged; its contract entry lands with the MCP tool (plan unit CC6), and a
  // tenant-realm operator never reads the hub's cloud bill.
  if (
    key === 'GET /api/fleet/cloud-cost' ||
    key === 'GET /api/fleet/cloud-power' ||
    key === 'GET /api/runners/refusals'
  ) {
    if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
    throw new HttpError(403, 'human principal not accepted on this route');
  }
  if (
    key === 'POST /api/hub/chat' ||
    key === 'POST /api/hub/assistant/turns' ||
    key === 'POST /api/hub/assistant/links' ||
    key === 'GET /api/hub/assistant/followups' ||
    key === 'POST /api/hub/assistant/followups/:id/ack' ||
    key === 'GET /api/hub/chat-agents' ||
    key === 'POST /api/hub/chat-agents/turns' ||
    key === 'POST /api/hub/antigravity/dispatch'
  ) {
    if (principal.role !== 'hub-admin' || principal.binding !== 'hub')
      throw new HttpError(403, 'human principal not accepted on this route');
    return requireHumanBinding(principal);
  }
  if (
    key === 'POST /api/conversations' ||
    key === 'POST /api/hub/planka' ||
    key === 'POST /api/hub/deploy/seed' ||
    key === 'POST /api/hub/mattermost' ||
    key === 'POST /api/hub/runners' ||
    key === 'POST /api/hub/mentions' ||
    key === 'GET /api/hub/mentions/wait' ||
    key === 'POST /api/hub/mentions/heartbeat' ||
    key === 'POST /api/hub/mentions/release' ||
    key === 'POST /api/hub/assistant/turns/:id/progress'
  ) {
    if (principal.role !== 'hub-admin')
      throw new HttpError(403, 'human principal not accepted on this route');
    // Hub Planka / Mattermost are the hub-admin rung only. Spoke user and spoke admin
    // sign in through tenant-realm groups (planned card "Spoke sign-in — Pulse edits
    // the Keycloak group"). They must not reach hub board/channel writes on this edge.
    if (
      (key === 'POST /api/hub/planka' || key === 'POST /api/hub/deploy/seed') &&
      principal.binding !== 'hub'
    ) {
      throw new HttpError(403, 'spoke principals cannot use hub Planka on this edge');
    }
    if (key === 'POST /api/hub/mattermost' && principal.binding !== 'hub') {
      throw new HttpError(403, 'spoke principals cannot use hub Mattermost on this edge');
    }
    // Hub runners: the dedicated follow-on to operator-mcp-decisions-prd N3. runners:create /
    // runners:read stay off HUMAN_ROUTES; this route is hub-pinned and fails closed on repo policy.
    if (key === 'POST /api/hub/runners' && principal.binding !== 'hub') {
      throw new HttpError(403, 'spoke principals cannot use hub runners on this edge');
    }
    if (
      (key === 'POST /api/hub/mentions' ||
        key === 'GET /api/hub/mentions/wait' ||
        key === 'POST /api/hub/mentions/heartbeat' ||
        key === 'POST /api/hub/mentions/release' ||
        key === 'POST /api/hub/assistant/turns/:id/progress') &&
      principal.binding !== 'hub'
    ) {
      throw new HttpError(403, 'spoke principals cannot use the mention queue on this edge');
    }
    return requireHumanBinding(principal);
  }
  if (
    (key === 'GET /api/observer-tokens' ||
      key === 'POST /api/observer-tokens' ||
      key === 'POST /api/observer-tokens/consent-approve' ||
      key === 'POST /api/observer-tokens/revoke-testbed-writes' ||
      key === 'POST /api/observer-tokens/:id/revoke' ||
      key === 'GET /api/hub/testbed-verification/status' ||
      key === 'GET /api/partner-telemetry-tokens' ||
      key === 'POST /api/partner-telemetry-tokens' ||
      key === 'POST /api/partner-telemetry-tokens/:id/revoke' ||
      key === 'GET /api/partner-telemetry/tenants' ||
      key === 'GET /api/spoke-handoffs' ||
      key === 'GET /api/tenants/:slug/handoffs' ||
      key === 'GET /api/tenants/:slug/handoffs/:id' ||
      key === 'POST /api/tenants/:slug/handoffs' ||
      key === 'POST /api/tenants/:slug/handoffs/:id/reply' ||
      key === 'POST /api/tenants/:slug/handoffs/:id/followup' ||
      key === 'GET /api/maintainer-handoffs' ||
      key === 'GET /api/maintainer-handoffs/:id' ||
      key === 'POST /api/maintainer-handoffs' ||
      key === 'POST /api/maintainer-handoffs/:id/reply' ||
      key === 'POST /api/maintainer-handoffs/:id/followup') &&
    principal.role === 'hub-admin'
  ) {
    return requireHumanBinding(principal);
  }
  if (
    SECRET_ENTRY_ROUTES.has(key) &&
    principal.role === 'spoke-admin' &&
    typeof principal.binding === 'string' &&
    principal.binding.startsWith('tenant:')
  )
    return;
  const binding = HUMAN_ROUTES[key];
  if (!binding) throw new HttpError(403, 'human principal not accepted on this route');
  if (binding === 'hub') requireHumanBinding(principal);
  else if (binding === 'tenant') requireHumanBinding(principal, params.slug);
}

// AX2 strict route allowlists for kind `assistant` (PRD hub-admin-assistant-kit 6.2, 9.6, A3).
// Every route absent from these sets returns 403 over direct REST before any handler runs.
const ASSISTANT_RESTRICTED_ROUTES = new Set([
  'GET /api/fleet/status',
  'GET /api/fleet/spend',
  'GET /api/fleet/projects',
  'GET /api/fleet/cloud-cost',
  'GET /api/fleet/cloud-power',
  'GET /api/maintainer-handoffs',
  'GET /api/maintainer-handoffs/:id',
  'POST /api/maintainer-handoffs/:id/reply',
  'GET /api/tenants',
  'GET /api/tenants/:slug',
  'GET /api/tenants/:slug/telemetry',
  'GET /api/tenants/:slug/specialists',
  'GET /api/tenants/:slug/specialists/:id',
  'GET /api/requests',
  'GET /api/requests/:id',
  'GET /api/requests/:id/comments',
  'GET /api/releases',
  'GET /api/releases/:id',
  'GET /api/runners/refusals',
  'GET /api/audit',
  'GET /api/repos',
  'GET /api/repos/:repo/tree',
  'GET /api/repos/:repo/file',
  'GET /api/repos/:repo/search',
  'GET /api/repos/:repo/pulls',
  'GET /api/repos/:repo/pulls/:number',
  'GET /api/repos/:repo/pulls/:number/files',
  'GET /api/repos/:repo/pulls/:number/comments',
  'GET /api/repos/:repo/pulls/:number/reviews',
  'GET /api/repos/:repo/issues',
  'GET /api/repos/:repo/issues/:number',
  'GET /api/repos/:repo/issues/:number/comments',
  'GET /api/repos/:repo/commits',
  'GET /api/repos/:repo/branches',
  'GET /api/docs',
  'GET /api/docs/list',
  'GET /api/diagnostics/namespaces',
  'GET /api/diagnostics/namespaces/:ns/pods',
  'GET /api/diagnostics/namespaces/:ns/pods/:pod/logs',
  'GET /api/diagnostics/namespaces/:ns/events',
  'GET /api/diagnostics/argocd/applications',
  'GET /api/diagnostics/argocd/applications/:name',
  'GET /api/foundry/models',
  'GET /api/foundry/availability',
  'GET /api/foundry/deployments',
  'GET /api/foundry/quota',
  'GET /api/llm-proxy/health',
  'GET /api/llm-proxy/models',
  'GET /api/llm-proxy/keys',
  'GET /api/llm-proxy/allowlist',
  'GET /api/llm/keys',
  'GET /api/hub/admin-policy',
  'GET /api/hub/merge-permissions',
  'GET /api/hub/memory/search',
  'GET /api/hub/memory/notes',
  'POST /api/hub/memory/notes',
  'POST /api/hub/memory/uploads',
  'GET /api/hub/memory/catchup',
  'GET /api/hub/memory/kg',
  'POST /api/hub/planka',
  'POST /api/hub/chat',
  'POST /api/hub/mattermost',
  'POST /api/hub/mentions',
  'POST /api/hub/assistant/turns/:id/progress',
  'POST /api/hub/assistant/links',
  'GET /api/hub/plans',
  'GET /api/hub/plans/audit-backlog',
  'GET /api/hub/plans/:id',
  'POST /api/hub/plans',
  'POST /api/hub/plans/:id/close',
  'GET /api/hub/kit/skills',
  'GET /api/hub/kit/skills/:name',
  'GET /api/hub/kit/actions/:id',
  'POST /api/repos/:repo/issues',
  'POST /api/repos/:repo/issues/:number/coordination',
  'GET /api/issues/watches',
  'POST /api/issues/watches/:id/mute',
  'POST /api/issues/watches/:id/unmute',
]);

const ASSISTANT_POLLER_ROUTES = new Set([
  'GET /api/hub/mentions/wait',
  'POST /api/hub/mentions/heartbeat',
  'POST /api/hub/mentions/release',
  'POST /api/hub/mentions',
  'POST /api/hub/assistant/turns/:id/progress',
  'POST /api/hub/assistant/links',
  'POST /api/hub/work/:rowId/session',
  'GET /api/hub/admin-policy',
  'GET /api/hub/kit/skills',
  'GET /api/hub/kit/skills/:name',
  'GET /api/hub/kit/actions/:id',
  'GET /api/tenants/:slug/directives/pull',
  'POST /api/tenants/:slug/directives/:id/progress',
  'POST /api/tenants/:slug/directives/:id/consume-code',
  'POST /api/tenants/:slug/directives/:id/complete',
  'PUT /api/tenants/:slug/model-auth/status',
  'GET /api/tenants/:slug/model-auth/config',
]);

/** 403 unless the route is explicitly admitted for the assistant principal's tier. No-op for other kinds. */
export function requireAssistantRoute(principal, method, pattern) {
  if (principal?.kind !== 'assistant') return;
  if (principal.binding !== 'hub') {
    throw new HttpError(403, 'assistant principal must be bound to hub');
  }
  const key = `${method} ${pattern}`;
  if (principal.tier === 'restricted') {
    if (ASSISTANT_RESTRICTED_ROUTES.has(key)) return;
    throw new HttpError(403, 'assistant restricted principal not accepted on this route');
  }
  if (ASSISTANT_POLLER_ROUTES.has(key)) return;
  throw new HttpError(403, 'assistant poller principal not accepted on this route');
}

/**
 * Strict read-only route allowlist for `observer` MCP tokens (`axo_...`).
 * Every non-GET request and every unlisted GET route returns 403 before any handler runs.
 * Pod log routes additionally require the opt-in `observer:logs` scope.
 */
export const OBSERVER_LOG_ROUTES = Object.freeze(
  new Set([
    'GET /api/diagnostics/namespaces/:ns/pods/:pod/logs',
    'GET /api/tenants/:slug/pods/:pod/logs',
  ]),
);

export const OBSERVER_ALLOWED_ROUTES = Object.freeze(
  new Set([
    'GET /api/observer-tokens/self',
    'GET /api/fleet/status',
    'GET /api/fleet/model-auth/overview',
    'GET /api/fleet/spend',
    'GET /api/fleet/projects',
    'GET /api/llm/keys',
    'GET /api/tenants',
    'GET /api/tenants/:slug',
    'GET /api/tenants/:slug/audit',
    'GET /api/tenants/:slug/specialist-audit',
    'GET /api/tenants/:slug/requests',
    'GET /api/tenants/:slug/projects',
    'GET /api/tenants/:slug/lessons',
    'GET /api/tenants/:slug/site-review',
    'GET /api/tenants/:slug/site-review/inventory',
    'GET /api/tenants/:slug/site-review/history',
    'GET /api/tenants/:slug/site-review/compare',
    'GET /api/tenants/:slug/integrations/microsoft-permissions',
    'GET /api/tenants/:slug/breakglass',
    'GET /api/tenants/:slug/breakglass/:id',
    'GET /api/tenants/:slug/pods',
    'GET /api/tenants/:slug/pods/:pod/logs',
    'GET /api/tenants/:slug/events',
    'GET /api/requests',
    'GET /api/requests/:id',
    'GET /api/lessons',
    'GET /api/lessons/stats',
    'GET /api/lessons/:id',
    'GET /api/releases',
    'GET /api/releases/manifests',
    'GET /api/releases/:id',
    'GET /api/repos',
    'GET /api/repos/pulls-overview',
    'GET /api/repos/:repo/tree',
    'GET /api/repos/:repo/file',
    'GET /api/repos/:repo/search',
    'GET /api/repos/:repo/pulls',
    'GET /api/repos/:repo/pulls/:number',
    'GET /api/repos/:repo/pulls/:number/files',
    'GET /api/repos/:repo/pulls/:number/diff',
    'GET /api/repos/:repo/pulls/:number/comments',
    'GET /api/repos/:repo/pulls/:number/reviews',
    'GET /api/repos/:repo/issues',
    'GET /api/repos/:repo/issues/:number',
    'GET /api/repos/:repo/issues/:number/comments',
    'GET /api/repos/:repo/commits',
    'GET /api/repos/:repo/branches',
    'GET /api/repos/:repo/projects',
    'GET /api/repos/:repo/issues/:number/sub-issues',
    'GET /api/repos/:repo/deployments',
    'GET /api/repos/:repo/discussions',
    'GET /api/docs',
    'GET /api/docs/list',
    'GET /api/diagnostics/namespaces',
    'GET /api/diagnostics/namespaces/:ns/pods',
    'GET /api/diagnostics/namespaces/:ns/pods/:pod/logs',
    'GET /api/diagnostics/namespaces/:ns/events',
    'GET /api/diagnostics/argocd/applications',
    'GET /api/diagnostics/argocd/applications/:name',
    'GET /api/llm-proxy/health',
    'GET /api/llm-proxy/models',
    'GET /api/llm-proxy/keys',
    'GET /api/llm-proxy/allowlist',
    'GET /api/foundry/models',
    'GET /api/foundry/availability',
    'GET /api/foundry/deployments',
    'GET /api/foundry/quota',
    'GET /api/secrets',
  ]),
);

export const OBSERVER_HANDOFF_ROUTES = Object.freeze(
  new Set([
    'GET /api/maintainer-handoffs',
    'GET /api/maintainer-handoffs/:id',
    'POST /api/maintainer-handoffs',
    'POST /api/maintainer-handoffs/:id/followup',
  ]),
);

export const OBSERVER_TESTBED_VERIFY_ROUTES = Object.freeze(
  new Set([
    'POST /api/tenants/:slug/directives',
    'GET /api/tenants/:slug/directives/:id',
    'GET /api/tenants/:slug/pulse-render',
    'GET /api/tenants/:slug/site-render',
  ]),
);

export const OBSERVER_TESTBED_LEASE_ROUTES = Object.freeze(
  new Set([
    'GET /api/testbed/leases',
    'POST /api/testbed/leases',
    'DELETE /api/testbed/leases',
    'DELETE /api/testbed/leases/:id',
  ]),
);

export const OBSERVER_WORKFLOW_ROUTES = Object.freeze(
  new Set([
    'POST /api/repos/:repo/workflows/:workflow/dispatch',
    'GET /api/repos/:repo/workflows/:workflow/runs',
  ]),
);

export const OBSERVER_REPO_WRITE_ROUTES = Object.freeze(
  new Set([
    'POST /api/repos/:repo/issues/:number/comments',
    'POST /api/repos/:repo/pulls/:number/comments',
    'POST /api/repos/:repo/pulls',
    'POST /api/repos/:repo/pulls/:number',
    'POST /api/repos/:repo/pulls/:number/draft',
    'POST /api/repos/:repo/pulls/:number/ready',
    'POST /api/repos/:repo/pulls/:number/reviewers',
    'POST /api/repos/:repo/pulls/:number/reviews',
    'POST /api/repos/:repo/issues/:number/labels',
    'POST /api/repos/:repo/pulls/:number/update-branch',
    'POST /api/repos/:repo/branches',
    'POST /api/repos/:repo/pulls/:number/merge',
  ]),
);

/**
 * 403 unless the route is a GET on OBSERVER_ALLOWED_ROUTES (and pod logs carry observer:logs),
 * an opt-in handoff route when both OBSERVER_HANDOFF_ENABLED and scope `observer:handoff` hold,
 * or a testbed-gated workflow/repo-write route when both the hub flag and explicit token scope hold.
 */
export function requireObserverRoute(
  principal,
  method,
  pattern,
  {
    handoffEnabled = false,
    testbedVerifyEnabled = false,
    testbedLeaseEnabled = false,
    allowWorkflowDispatch = false,
    allowRepoWrites = false,
  } = {},
) {
  if (principal?.kind !== 'observer') return;
  if (principal.binding !== 'hub') {
    throw new HttpError(403, 'observer principal must be bound to hub');
  }
  const key = `${method} ${pattern}`;
  if (OBSERVER_HANDOFF_ROUTES.has(key)) {
    if (!handoffEnabled) {
      throw new HttpError(403, 'observer maintainer handoffs are disabled on this hub');
    }
    if (!hasScope(principal, 'observer:handoff')) {
      throw new HttpError(403, 'scope observer:handoff required');
    }
    return;
  }
  if (OBSERVER_TESTBED_VERIFY_ROUTES.has(key)) {
    if (!testbedVerifyEnabled) {
      throw new HttpError(403, 'observer testbed verification is disabled on this hub');
    }
    if (!hasScope(principal, 'testbed:verify')) {
      throw new HttpError(403, 'scope testbed:verify required');
    }
    return;
  }
  if (OBSERVER_TESTBED_LEASE_ROUTES.has(key)) {
    if (!testbedLeaseEnabled) {
      throw new HttpError(403, 'testbed verification leases are disabled on this hub');
    }
    if (!hasScope(principal, 'testbed:verify')) {
      throw new HttpError(403, 'scope testbed:verify required');
    }
    return;
  }
  if (OBSERVER_WORKFLOW_ROUTES.has(key)) {
    if (!allowWorkflowDispatch) {
      throw new HttpError(403, 'observer workflow dispatch is disabled on this hub');
    }
    if (!hasScope(principal, 'repos:workflow-dispatch')) {
      throw new HttpError(403, 'scope repos:workflow-dispatch required');
    }
    return;
  }
  if (OBSERVER_REPO_WRITE_ROUTES.has(key)) {
    if (!allowRepoWrites) {
      throw new HttpError(403, 'observer repository writes are disabled on this hub');
    }
    if (!hasScope(principal, 'repos:write')) {
      throw new HttpError(403, 'scope repos:write required');
    }
    return;
  }
  if (method !== 'GET') {
    throw new HttpError(403, 'observer token is read-only');
  }
  if (!OBSERVER_ALLOWED_ROUTES.has(key)) {
    throw new HttpError(403, 'observer token not accepted on this route');
  }
  if (OBSERVER_LOG_ROUTES.has(key) && !hasScope(principal, 'observer:logs')) {
    throw new HttpError(403, 'scope observer:logs required');
  }
}

/**
 * Strict telemetry-only route allowlist for `partner-telemetry` MCP tokens (`axp_...`).
 * Completely separate from `OBSERVER_ALLOWED_ROUTES`: never admits repos, handoffs,
 * testbed:verify, fleet pins, pod logs, secrets, requests, or writes.
 */
export const PARTNER_TELEMETRY_ALLOWED_ROUTES = Object.freeze(
  new Set([
    'GET /api/partner-telemetry-tokens/self',
    'GET /api/partner-telemetry/tenants',
    'GET /api/tenants/:slug/telemetry',
    'GET /api/tenants/:slug/expected-hashes',
  ]),
);

/**
 * 403 unless the route is a GET on PARTNER_TELEMETRY_ALLOWED_ROUTES.
 * No-op for every other principal kind.
 */
export function requirePartnerTelemetryRoute(principal, method, pattern) {
  if (principal?.kind !== 'partner-telemetry') return;
  if (principal.binding !== 'hub') {
    throw new HttpError(403, 'partner telemetry principal must be bound to hub');
  }
  if (method !== 'GET') {
    throw new HttpError(403, 'partner telemetry token is read-only');
  }
  const key = `${method} ${pattern}`;
  if (!PARTNER_TELEMETRY_ALLOWED_ROUTES.has(key)) {
    throw new HttpError(403, 'partner telemetry token not accepted on this route');
  }
}

/**
 * POST /api/releases/intake (plan unit A7; ADR-008 (3) §34-37). Mounted with the webhooks, before the authenticator,
 * because a GitHub Actions ID token is not an Axle principal. The token's unverified issuer only picks the verifier:
 *   GitHub Actions issuer  GithubActionsVerifier (signature, aud, exp), then Releases.intakeWorkflow checks the
 *                          repository, ref and workflow claims -> workflow-main | workflow-tag
 *   anything else          the normal authenticator; the hub token (the installer) or a hub-agent token with
 *                          `releases:write` (admin, deployment) -> Releases.intakeImported. Not an operator route:
 *                          a human principal is refused like on any unlisted route (ADR-010 (8), no unconfirmed
 *                          human writes), and the operator contract lists releases:write as forbidden.
 * 201 when a row was recorded, 200 when every entry was already in the catalog.
 */
export function createReleaseIntakeHook({ releases, authenticator, verifier = null }) {
  return async ({ req, body }) => {
    if (!releases) throw new HttpError(503, 'release catalog is not configured');
    const token = parseBearer(req.headers.authorization);
    if (!token) throw new HttpError(401, 'authentication required');
    let out;
    if (unverifiedIssuer(token) === GITHUB_ACTIONS_ISSUER) {
      if (!verifier)
        throw new HttpError(403, 'GitHub Actions intake is off on this hub (RELEASES_INGEST)');
      const rawDigest = req.headers['x-axle-release-digest'];
      const manifestDigest =
        typeof rawDigest === 'string' && rawDigest.trim() ? rawDigest.trim() : null;
      out = await releases.intakeWorkflow(body, await verifier.verify(token), { manifestDigest });
    } else {
      const principal = await authenticator.authenticate(req);
      requireHumanRoute(principal, 'POST', '/api/releases/intake');
      requireScope(principal, 'releases:write');
      out = await releases.intakeImported(body, principal);
    }
    return {
      status: out.recorded.length ? 201 : 200,
      body: {
        version: out.version,
        provenance: out.provenance,
        buildId: out.buildId,
        recorded: out.recorded.length,
        present: out.present,
        releases: out.recorded.map((r) => ({
          id: r.id,
          kind: r.kind,
          name: r.name,
          version: r.version,
          digest: r.digest,
        })),
      },
    };
  };
}

/**
 * AX9 workflow envelope fetch & consumption hook (`POST /api/hub/plans/:id/envelope`, PRD 9.9):
 * Authenticated strictly by a GitHub Actions OIDC JWT (RS256, `iss = GITHUB_ACTIONS_ISSUER`).
 * Never accepts assistant, human, or hub bearer tokens.
 */
export function createPlanEnvelopeHook({ plans, verifier }) {
  return async ({ req, params, body }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    if (!verifier) throw new HttpError(503, 'workflow OIDC verifier is not configured');
    const token = parseBearer(req.headers.authorization);
    if (!token) throw new HttpError(401, 'workflow OIDC token required');
    if (unverifiedIssuer(token) !== GITHUB_ACTIONS_ISSUER) {
      throw new HttpError(403, 'endpoint accepts GitHub Actions OIDC tokens only');
    }
    const claims = await verifier.verify(token);
    const envelopeHash = typeof body?.envelopeHash === 'string' ? body.envelopeHash.trim() : '';
    const out = await plans.fetchWorkflowEnvelope({
      planId: params.id,
      envelopeHash,
      claims,
    });
    return { status: 200, body: out };
  };
}

/**
 * AX9 workflow terminal result callback (`POST /api/hub/plans/:id/workflow-result`, PRD 9.9):
 * Authenticated strictly by the same GitHub Actions OIDC run that consumed the envelope.
 */
export function createPlanWorkflowResultHook({ plans, verifier }) {
  return async ({ req, params, body }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    if (!verifier) throw new HttpError(503, 'workflow OIDC verifier is not configured');
    const token = parseBearer(req.headers.authorization);
    if (!token) throw new HttpError(401, 'workflow OIDC token required');
    if (unverifiedIssuer(token) !== GITHUB_ACTIONS_ISSUER) {
      throw new HttpError(403, 'endpoint accepts GitHub Actions OIDC tokens only');
    }
    const claims = await verifier.verify(token);
    const out = await plans.reportWorkflowResult({
      planId: params.id,
      claims,
      body,
    });
    return { status: 200, body: out };
  };
}

/**
 * Scoped GitHub Actions OIDC -> single-repo contents:write installation token (#2052).
 * Mounted with webhooks before the standard authenticator; accepts GitHub Actions OIDC JWTs only.
 */
export function createWorkflowTokenHook({ workflowTokens, verifier, audit = null }) {
  return async ({ req }) => {
    const token = parseBearer(req.headers.authorization);
    if (!token) {
      if (audit?.append) {
        await audit.append({
          slug: 'hub',
          event: 'workflow_token.refused',
          actor: 'github-actions:unverified',
          subject: 'workflow-token',
          data: { reason: 'missing_bearer_token' },
        });
      }
      throw new HttpError(401, 'workflow OIDC token required');
    }
    if (!verifier || !workflowTokens) {
      if (audit?.append) {
        await audit.append({
          slug: 'hub',
          event: 'workflow_token.refused',
          actor: 'github-actions:unverified',
          subject: 'workflow-token',
          data: { reason: 'workflow_token_not_configured' },
        });
      }
      throw new HttpError(403, 'workflow token endpoint is not enabled');
    }
    let claims;
    try {
      claims = await verifier.verify(token);
    } catch (err) {
      if (audit?.append) {
        await audit.append({
          slug: 'hub',
          event: 'workflow_token.refused',
          actor: 'github-actions:unverified',
          subject: 'workflow-token',
          data: { reason: err?.message || 'invalid_oidc_token' },
        });
      }
      throw err;
    }
    const out = await workflowTokens.mint(claims);
    return { status: 200, body: out };
  };
}

/**
 * AX5 Teams admin intake hook (`POST /api/hub/teams/admin-intake`, PRD 9.3, A13):
 * Authenticated strictly by Bot Framework RS256 JWT (`iss = https://api.botframework.com`,
 * `aud = TEAMS_ADMIN_BOT_APP_ID`), never by Axle human/assistant/hub bearer tokens.
 */
export function createTeamsAdminIntakeHook({ intake }) {
  return async ({ req, body }) => {
    if (!intake) throw new HttpError(503, 'Teams admin intake is not configured');
    return intake.handleActivity({
      authorization: req.headers?.authorization || '',
      body,
    });
  };
}

/** `status`, `kind` (one of REQUEST_KINDS) and `limit` (1-500, default 100) for the request list routes. */
export function requestListFilter(query) {
  const kind = query.get('kind') || undefined;
  if (kind && !REQUEST_KINDS.includes(kind))
    throw new HttpError(400, `kind must be one of ${REQUEST_KINDS.join(', ')}`);
  const rawLimit = query.get('limit');
  const limit = rawLimit == null || rawLimit === '' ? 100 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500)
    throw new HttpError(400, 'limit must be an integer from 1 to 500');
  const rawStatus = query.get('status') || '';
  const statuses = [
    ...new Set(
      rawStatus
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  for (const s of statuses) {
    if (!REQUEST_STATES.includes(s))
      throw new HttpError(
        400,
        `status must be one or more of ${REQUEST_STATES.join(', ')}, comma-separated`,
      );
  }
  const status = statuses.length === 0 ? undefined : statuses.length === 1 ? statuses[0] : statuses;
  const order = query.get('order') || 'newest';
  if (order !== 'newest' && order !== 'oldest')
    throw new HttpError(400, 'order must be newest or oldest');
  return { status, kind, limit, order, comments: true };
}

/**
 * `?prefix=` on the audit read: a lower-case dotted event prefix ending in `.` (e.g. `token.`, `request.site.`),
 * at most 40 characters. No `_` or `%`: audit.list strips LIKE wildcards, so a prefix holding them would match
 * something else than asked. Omitted -> undefined (no filter).
 */
export const AUDIT_PREFIX_RE = /^[a-z][a-z0-9-]*\.(?:[a-z0-9-]+\.){0,3}$/;
export function auditPrefixOf(query) {
  const v = query.get('prefix');
  if (v === null || v === '') return undefined;
  if (v.length > 40 || !AUDIT_PREFIX_RE.test(v))
    throw new HttpError(
      400,
      'prefix must be a lower-case dotted event prefix ending in "." (at most 40 characters)',
    );
  return v;
}

/**
 * Query of `GET /api/tenants/:slug/audit`, validated (400 with the reason otherwise):
 * - `limit` as before (default 100, capped at 1000 by audit.list); `event` exact; `prefix` (auditPrefixOf);
 * - `actor`: case-insensitive substring by default (`casey`); a trailing `*` is a case-sensitive prefix
 *   (`human:casey@*`); a leading `=` is an exact match (`=hub`); not both; at most 120 characters of the actor charset
 *   (`hub`, `llm-proxy`, `hub-agent:mateo-reliability`, `human:casey@brightwire.ai via pulse`, `tenant:acme/sofia`);
 * - `q`: case-insensitive substring of `subject`, at most 80 characters, no control characters (LIKE-escaped);
 * - `from` / `to`: ISO-8601 (a date, or a date-time with `Z` or an offset), inclusive; `to` >= `from`; at most 366 days apart;
 * - `before`: paging cursor, an event id (events after it, newest first) or an ISO-8601 time (events strictly older).
 */
export const AUDIT_ACTOR_RE = /^=?[A-Za-z0-9 ._:@+/=-]+\*?$/;
export const AUDIT_ACTOR_MAX = 120;
export const AUDIT_Q_MAX = 80;
export const AUDIT_RANGE_MAX_DAYS = 366;
const AUDIT_TIME_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const AUDIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function auditTimeOf(v, name) {
  const ok =
    AUDIT_TIME_RE.test(v) &&
    Number.isFinite(Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v)) &&
    // A calendar date that does not exist (2026-02-30) parses by rolling over; refuse it.
    new Date(`${v.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === v.slice(0, 10);
  if (!ok)
    throw new HttpError(
      400,
      `${name} must be an ISO-8601 date or date-time with a zone (e.g. 2026-10-08T00:00:00Z)`,
    );
  return new Date(v.length === 10 ? `${v}T00:00:00Z` : v);
}

export function auditListFilter(query) {
  const opt = (k) => {
    const v = query.get(k);
    return v === null || v === '' ? undefined : v;
  };
  const out = {
    limit: Number(query.get('limit')) || 100,
    event: opt('event'),
    eventPrefix: auditPrefixOf(query),
  };
  const actor = opt('actor');
  if (actor !== undefined) {
    const exact = actor.startsWith('=');
    const body = actor.slice(exact ? 1 : 0, actor.endsWith('*') ? -1 : undefined);
    if (
      actor.length > AUDIT_ACTOR_MAX ||
      !AUDIT_ACTOR_RE.test(actor) ||
      !body.trim() ||
      (exact && actor.endsWith('*'))
    ) {
      throw new HttpError(
        400,
        `actor must be part of an actor name (letters, digits, space and . _ : @ + / = -), with a leading = for an exact match or a trailing * for a prefix (not both), at most ${AUDIT_ACTOR_MAX} characters`,
      );
    }
    out.actor = actor;
  }
  const q = opt('q');
  if (q !== undefined) {
    if (q.length > AUDIT_Q_MAX || CONTROL_RE.test(q))
      throw new HttpError(400, `q must be plain text of at most ${AUDIT_Q_MAX} characters`);
    out.q = q;
  }
  const from = opt('from');
  const to = opt('to');
  if (from !== undefined) out.from = auditTimeOf(from, 'from');
  if (to !== undefined) out.to = auditTimeOf(to, 'to');
  if (out.from && out.to) {
    if (out.to < out.from) throw new HttpError(400, 'to must not be before from');
    if (out.to - out.from > AUDIT_RANGE_MAX_DAYS * 86_400_000)
      throw new HttpError(400, `from and to must be at most ${AUDIT_RANGE_MAX_DAYS} days apart`);
  }
  const before = opt('before');
  if (before !== undefined) {
    if (/^\d{4}-\d{2}-\d{2}/.test(before)) out.before = { ts: auditTimeOf(before, 'before') };
    else if (AUDIT_ID_RE.test(before)) out.before = { id: before };
    else throw new HttpError(400, 'before must be an audit event id or an ISO-8601 date-time');
  }
  return out;
}

/**
 * Optional `from` and `to` ISO-8601 bounds for runner report routes (SF unit S121).
 * Empty values mean no bound; invalid timestamps or `to < from` answer 400.
 */
export function reportTimeRange(query) {
  const opt = (k) => {
    const v = query.get(k);
    return v === null || v === '' ? undefined : v;
  };
  const out = {};
  const from = opt('from');
  const to = opt('to');
  if (from !== undefined) out.from = auditTimeOf(from, 'from');
  if (to !== undefined) out.to = auditTimeOf(to, 'to');
  if (out.from && out.to && out.to < out.from) {
    throw new HttpError(400, 'to must not be before from');
  }
  return out;
}

export function buildRouter(svc) {
  const r = new Router();
  const {
    modelAuth = null,
    tenants,
    workspaceBindings = null,
    directives,
    telemetry,
    requests,
    tokens,
    observerTokensEnabled = false,
    partnerTelemetryEnabled = false,
    observerHandoffEnabled = false,
    observerDeploymentTier = 'production',
    observerTestbedVerifyEnabled = false,
    observerTestbedLeaseEnabled = false,
    observerAllowWorkflowDispatch = false,
    observerAllowRepoWrites = false,
    observerConsent = null,
    maintainerHandoffs = null,
    testbedLeases = null,
    testbedVerification = null,
    audit,
    breakglass,
    tenantJwt = null,
    runners = null,
    issueOwnership = null,
    reviews = null,
    checkfix = null,
    digest = null,
    docs = null,
    repos = null,
    githubExtensions = null,
    spokeIssue = null,
    productDecisions = null,
    spokeLegacyGithubOptOut = null,
    spokeHandoffs = null,
    automations = null,
    remoteMcp = null,
    remoteMcpOAuth = null,
    issueWatcher = null,
    firecrawl = null,
    sweep = null,
    spend = null,
    spendAggregate = null,
    fastpath = null,
    secrets = null,
    secretReveal = null,
    releases = null,
    releaseAutoUpdate = null,
    diagnostics = null,
    llmproxy = null,
    foundry = null,
    llmbudget = null,
    llmkeyprovision = null,
    sitereview = null,
    siterender = null,
    teamspackage = null,
    graphPermissions = null,
    outlookAgentMailbox = null,
    haaAccess = null,
    conversations = null,
    hubPlanka = null,
    hubMattermost = null,
    hubChat = null,
    hubRunners = null,
    mentionQueue = null,
    assistantSessions = null,
    chatIdentities = null,
    plans = null,
    kitCatalog = null,
    agentProfiles = null,
    agentGitTokens = null,
    antigravityBridge = null,
    mergePermissions = null,
    githubGovernance = null,
    platformCapabilities = null,
    publishRunnerApp = null,
    deploymentGitHubApp = null,
    assistantTurns = null,
    delegatedFollowup = null,
    runnerNotifications = null,
    assistantSettings = null,
    hubAgentChat = null,
    assistantQueue = null,
    hubAdminPolicy = null,
    hubMemory = null,
    hubMfaReset = null,
    lessons = null,
    confirmations = new ConfirmationStore(),
    siteDevBuild = null,
    sitePromote = null,
    fleetStatus = null,
    fleetSpend = null,
    fleetProjects = null,
    cloudCost = null,
    cloudPower = null,
    llmkeys = null,
    hubSlug = 'hub',
    pulserender = null,
    pageforge = null,
    renders = null,
    renderTenants = [],
    renderDailyCap = 0,
    hubPulsePersona = 'pulse',
    announcements = null,
    cloudProvider = 'gcp',
    tenantSource = null,
    tenantDatasets = null,
    specialists = null,
    specialistAuditIngestConfigured = false,
    mercury = null,
    softwareFactory = null,
    buildAcceptance = null,
    artefactRegister = null,
    refusedRequests = null,
  } = svc;
  // Work-topology unit 1 inert seams. Each stays null and its route answers 503
  // until the owning unit's module is wired.
  const {
    dispatchReadiness = null,
    cardLint = null,
    dispatchState = null,
    generations = null,
    scoutPlan = null,
  } = svc;
  // siteDevBuild(slug) -> {source: {sha}, sourceHash, builtAt, changedRoutes?} | null: the dev manifest identity the
  // Pulse publisher approval binds to (WR05). Filled by the site-review read model (WR04, sitereview.js); until then
  // null and the publisher routes answer 503.

  // Spoke-level "Help improve Axle" opt-in enforcement for observer tokens (U2).
  const isObserverOptedIn = (tenant, required = 'config') => {
    if (!tenant) return false;
    if (tenant.slug === 'hub') return true;
    return telemetryOptInAllows(tenant.telemetryOptIn, required);
  };
  const tenantNamespaceOf = (tenant) =>
    tenant?.namespace ||
    (diagnostics && typeof diagnostics.namespaceForSlug === 'function'
      ? diagnostics.namespaceForSlug(tenant.slug)
      : `tenant-${tenant.slug}`);
  r.checkObserverTenantOptIn = async (principal, pattern, params) => {
    if (principal?.kind !== 'observer') return;
    const isLogRoute = OBSERVER_LOG_ROUTES.has(`GET ${pattern}`);
    if (params?.slug && params.slug !== 'hub') {
      const t = await tenants.get(params.slug);
      if (!t || !isObserverOptedIn(t, 'config')) {
        throw new HttpError(404, 'unknown tenant');
      }
      if (isLogRoute && !isObserverOptedIn(t, 'logs')) {
        throw new HttpError(403, 'spoke has not opted in to log telemetry');
      }
    }
    if (params?.ns && params.ns !== 'hub') {
      const all = await tenants.list();
      const match = all.find((t) => t.slug !== 'hub' && tenantNamespaceOf(t) === params.ns);
      if (match) {
        if (!isObserverOptedIn(match, 'config')) {
          throw new HttpError(404, 'unknown namespace');
        }
        if (isLogRoute && !isObserverOptedIn(match, 'logs')) {
          throw new HttpError(403, 'spoke has not opted in to log telemetry');
        }
      }
    }
  };
  r.checkPartnerTelemetryTenantOptIn = async (principal, _pattern, params) => {
    if (principal?.kind !== 'partner-telemetry') return;
    if (!params?.slug) return;
    if (!SLUG_RE.test(params.slug)) throw new HttpError(400, 'invalid slug');
    const t = await tenants.get(params.slug);
    if (!t || !telemetryOptInAllows(t.telemetryOptIn, 'config')) {
      throw new HttpError(404, 'unknown tenant');
    }
  };

  // ---- tenants (read model) ----
  const shapeTenants = (rows, principal) =>
    rows.map((row) => shapeTenantPulseFields(row, principal, hubSlug));
  r.add('GET', '/api/tenants', async ({ principal }) => {
    if (principal.kind === 'hub') return shapeTenants(await tenants.list(), principal);
    if (principal.kind === 'human') {
      if (!hasScope(principal, 'tenants:read'))
        throw new HttpError(403, 'scope tenants:read required');
      if (principal.binding === 'hub') return shapeTenants(await tenants.list(), principal);
      const own = await tenants.get(principal.slug);
      return own ? shapeTenants([own], principal) : [];
    }
    if (principal.kind === 'observer') {
      requireScope(principal, 'tenants:read');
      const all = await tenants.list();
      return shapeTenants(
        all.filter((t) => isObserverOptedIn(t, 'config')),
        principal,
      );
    }
    if (principal.kind === 'hub-agent') {
      requireScope(principal, 'tenants:read');
      return shapeTenants(await tenants.list(), principal);
    }
    if (principal.kind !== 'tenant') throw new HttpError(403, 'token is not scoped to tenants');
    const t = await tenants.get(principal.slug);
    return t ? shapeTenants([t], principal) : [];
  });
  r.add('POST', '/api/tenants', async ({ principal, body }) => {
    requireHub(principal);
    const list = Array.isArray(body.tenants) ? body.tenants : [body];
    const out = [];
    for (const item of list) {
      const t = validateTenantInput(item);
      await tenants.upsert(t, 'api');
      out.push(await tenants.get(t.slug));
    }
    return { tenants: out };
  });
  r.add('GET', '/api/tenants/:slug', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'tenants:read');
    return shapeTenantPulseFields(await tenants.mustExist(params.slug), principal, hubSlug);
  });
  r.add('GET', '/api/tenants/:slug/telemetry-opt-in', async ({ principal, params }) => {
    const canRead =
      principal.kind === 'hub' ||
      (principal.kind === 'tenant' && principal.slug === params.slug) ||
      (principal.kind === 'human' &&
        ((principal.role === 'hub-admin' && principal.binding === 'hub') ||
          (principal.role === 'spoke-admin' && principal.binding === `tenant:${params.slug}`)));
    if (!canRead) throw new HttpError(403, 'not authorized to read spoke telemetry opt-in');
    const t = await tenants.mustExist(params.slug);
    return {
      slug: t.slug,
      telemetryOptIn: t.telemetryOptIn || 'off',
      updatedAt: t.telemetryOptInUpdatedAt || null,
      updatedBy: t.telemetryOptInUpdatedBy || '',
    };
  });
  r.add('PATCH', '/api/tenants/:slug/telemetry-opt-in', async ({ principal, params, body }) => {
    const canWrite =
      principal.kind === 'hub' ||
      (principal.kind === 'human' &&
        ((principal.role === 'hub-admin' && principal.binding === 'hub') ||
          (principal.role === 'spoke-admin' && principal.binding === `tenant:${params.slug}`)));
    if (!canWrite) {
      throw new HttpError(403, 'only a hub admin or this spoke admin may update telemetry opt-in');
    }
    const existing = await tenants.mustExist(params.slug);
    const level = validateTelemetryOptIn(body?.telemetryOptIn ?? body?.level);
    const actor = actorOf(principal);
    const updated = await tenants.setTelemetryOptIn(params.slug, level, actor);
    await audit.append({
      slug: params.slug,
      event: 'tenant.telemetry_opt_in.updated',
      actor,
      subject: params.slug,
      data: { previous: existing.telemetryOptIn || 'off', current: updated.telemetryOptIn },
    });
    return {
      slug: updated.slug,
      telemetryOptIn: updated.telemetryOptIn,
      updatedAt: updated.telemetryOptInUpdatedAt || null,
      updatedBy: updated.telemetryOptInUpdatedBy || '',
    };
  });

  // ---- Standard Remote MCP Server Integrations (PRD remote-mcp-integrations, U3) ----
  const remoteMcpReady = () => {
    if (!remoteMcp?.enabled) {
      throw new HttpError(404, 'remote MCP integrations are not enabled on this hub');
    }
    return remoteMcp;
  };
  r.add('POST', '/api/tenants/:slug/remote-mcp/discover', async ({ principal, params, body }) => {
    return remoteMcpReady().discover(params.slug, body, principal);
  });
  r.add(
    'POST',
    '/api/tenants/:slug/remote-mcp/oauth/start',
    async ({ principal, params, body }) => {
      if (!remoteMcpOAuth?.config?.enabled) {
        throw new HttpError(404, 'remote MCP integrations are not enabled on this hub');
      }
      return remoteMcpOAuth.start(params.slug, body, principal);
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/remote-mcp/oauth/callback',
    async ({ principal, params, body }) => {
      if (!remoteMcpOAuth?.config?.enabled) {
        throw new HttpError(404, 'remote MCP integrations are not enabled on this hub');
      }
      return remoteMcpOAuth.complete({
        expectedSlug: params.slug,
        state: body?.state,
        code: body?.code,
        error: body?.error,
        errorDescription: body?.errorDescription,
        principal,
      });
    },
  );
  r.add('GET', '/api/tenants/:slug/remote-mcp', async ({ principal, params }) => {
    const connectors = await remoteMcpReady().list(params.slug, principal);
    return { slug: params.slug, count: connectors.length, connectors };
  });
  r.add('POST', '/api/tenants/:slug/remote-mcp', async ({ principal, params, body }) => {
    const out = await remoteMcpReady().create(params.slug, body, principal);
    return { status: 201, body: out };
  });
  r.add('GET', '/api/tenants/:slug/remote-mcp/:id', async ({ principal, params }) => {
    return remoteMcpReady().get(params.slug, params.id, principal);
  });
  r.add('PATCH', '/api/tenants/:slug/remote-mcp/:id', async ({ principal, params, body }) => {
    return remoteMcpReady().update(params.slug, params.id, body, principal);
  });
  r.add('DELETE', '/api/tenants/:slug/remote-mcp/:id', async ({ principal, params }) => {
    return remoteMcpReady().remove(params.slug, params.id, principal);
  });
  r.add(
    'GET',
    '/api/internal/remote-mcp/:slug/:id/credentials',
    async ({ principal, params, req }) => {
      return remoteMcpReady().brokerCredentials(params.slug, params.id, {
        principal,
        brokerHeader: req.headers['x-axle-broker-secret'],
      });
    },
  );

  // Governed self-service scheduled automations for hub and spoke personas (#2404).
  // Policy-controlled (AUTOMATIONS_SELF_SERVICE_ENABLED, off by default). Static
  // /capabilities route is registered before /:jobId so Router.match resolves it first.
  const automationsReady = () => {
    if (!automations) {
      throw new HttpError(
        403,
        'governed self-service automations are disabled by policy (AUTOMATIONS_SELF_SERVICE_ENABLED=false)',
        { denialReason: 'automations_disabled' },
      );
    }
    return automations;
  };
  r.add(
    'GET',
    '/api/tenants/:slug/automations/capabilities',
    async ({ principal, params, query }) => {
      return automationsReady().capabilities(params.slug, principal, query);
    },
  );
  r.add('GET', '/api/tenants/:slug/automations', async ({ principal, params, query }) => {
    return automationsReady().list(params.slug, principal, query);
  });
  r.add('POST', '/api/tenants/:slug/automations', async ({ principal, params, body, query }) => {
    return automationsReady().create(params.slug, body, principal, query);
  });
  r.add('GET', '/api/tenants/:slug/automations/:jobId', async ({ principal, params }) => {
    return automationsReady().get(params.slug, params.jobId, principal);
  });
  r.add(
    'PATCH',
    '/api/tenants/:slug/automations/:jobId',
    async ({ principal, params, body, query }) => {
      return automationsReady().update(params.slug, params.jobId, body, principal, query);
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/automations/:jobId/pause',
    async ({ principal, params, body, query }) => {
      return automationsReady().pause(params.slug, params.jobId, body, principal, query);
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/automations/:jobId/resume',
    async ({ principal, params, body, query }) => {
      return automationsReady().resume(params.slug, params.jobId, body, principal, query);
    },
  );
  r.add(
    'DELETE',
    '/api/tenants/:slug/automations/:jobId',
    async ({ principal, params, body, query }) => {
      return automationsReady().remove(params.slug, params.jobId, body, principal, query);
    },
  );

  // Hub-admin MCP conversation (HC1–HC3). Not on HUMAN_ROUTES: the operator role is unchanged and
  // this line is the hub admin's own message, so it does not use the confirmation page.
  r.add('POST', '/api/conversations', async ({ principal, body }) => {
    if (!conversations) throw new HttpError(503, 'conversations are not configured');
    return { status: 201, body: await conversations.assign(principal, body) };
  });
  // Spoke channel-tool verification. Hub-agent only: not a human route, not the hub token, not a
  // raw directive. The handler does not post to Mattermost.
  r.add('POST', '/api/tenants/:slug/verify-turns', async ({ principal, params, body }) => {
    if (!conversations) throw new HttpError(503, 'conversations are not configured');
    if (principal.kind !== 'hub-agent') throw new HttpError(403, 'hub agent required');
    await tenants.mustExist(params.slug);
    return { status: 202, body: await conversations.verifySpoke(principal, params.slug, body) };
  });

  // Hub Planka for Axle MCP. Not a generic operator route: the handler pins tenant
  // hub, the project allowlist, and the write flag. Spoke slugs are not accepted.
  r.add('POST', '/api/hub/planka', async ({ principal, body }) => {
    if (!hubPlanka) throw new HttpError(503, 'hub planka is not configured');
    return hubPlanka.call(principal, body);
  });
  // Install-board seeder. Same caller and the same Hub Planka flags as /api/hub/planka.
  // Body is the deploy_seed_board arguments, not a tool envelope.
  r.add('POST', '/api/hub/deploy/seed', async ({ principal, body }) => {
    if (!hubPlanka) throw new HttpError(503, 'hub planka is not configured');
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(400, 'body must be a JSON object');
    const allowed = ['customer', 'profile', 'projectId', 'boardId', 'dryRun'];
    const extra = Object.keys(body).filter((key) => !allowed.includes(key));
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    return hubPlanka.call(principal, { name: 'deploy_seed_board', arguments: body });
  });
  r.add('POST', '/api/hub/mattermost', async ({ principal, body }) => {
    if (!hubMattermost) throw new HttpError(503, 'hub mattermost is not configured');
    return hubMattermost.call(principal, body);
  });
  r.assistantTurns = assistantTurns;
  r.hubAgentChat = hubAgentChat;
  r.assistantSessions = assistantSessions;
  r.add('POST', '/api/hub/assistant/turns', async ({ principal, body, req }) => {
    if (!assistantTurns) throw new HttpError(404, 'not found');
    return assistantTurns.create(principal, body, req.headers['x-assistant-door']);
  });
  r.add('GET', '/api/hub/assistant/turns/:id', async ({ params, req }) => {
    if (!assistantTurns) throw new HttpError(404, 'not found');
    return assistantTurns.read(params.id, req.headers['x-assistant-turn-handle']);
  });
  r.add('POST', '/api/hub/assistant/turns/:id/progress', async ({ principal, params, body }) => {
    if (!mentionQueue) throw new HttpError(503, 'mention queue is not configured');
    if (body != null && (typeof body !== 'object' || Array.isArray(body))) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    const payload = body || {};
    const extra = Object.keys(payload).filter((k) => k !== 'responder' && k !== 'text');
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    const targetId = typeof params.id === 'string' ? params.id.trim() : '';
    return mentionQueue.progressTurn(principal, {
      ...(targetId.startsWith('turn:') ? { postId: targetId } : { id: targetId }),
      ...(payload.responder !== undefined ? { responder: payload.responder } : {}),
      ...(payload.text !== undefined ? { text: payload.text } : {}),
    });
  });
  r.add('POST', '/api/hub/assistant/links', async ({ principal, body }) => {
    if (!delegatedFollowup) throw new HttpError(503, 'delegated follow-up is not configured');
    return { status: 201, body: await delegatedFollowup.registerLink(principal, body) };
  });
  r.add('GET', '/api/hub/assistant/followups', async ({ principal, query }) => {
    if (!delegatedFollowup) throw new HttpError(503, 'delegated follow-up is not configured');
    return delegatedFollowup.listInbox(principal, {
      hubSlug: query.get('hubSlug') || '',
      principalSubject: query.get('principalSubject') || '',
      principalEmail: query.get('principalEmail') || '',
      door: query.get('door') || '',
      conversationId: query.get('conversationId') || '',
      includeCollected: query.get('includeCollected') === 'true',
      limit: query.get('limit') ? Number(query.get('limit')) : undefined,
    });
  });
  r.add('POST', '/api/hub/assistant/followups/:id/ack', async ({ principal, params, body }) => {
    if (!delegatedFollowup) throw new HttpError(503, 'delegated follow-up is not configured');
    const hubSlugOverride =
      body && typeof body === 'object' && typeof body.hubSlug === 'string' ? body.hubSlug : '';
    return delegatedFollowup.ackFollowup(principal, params.id, { hubSlug: hubSlugOverride });
  });
  r.add('GET', '/api/hub/chat-agents', async ({ principal, req }) => {
    if (!hubAgentChat) throw new HttpError(404, 'not found');
    return hubAgentChat.list(principal, req.headers['x-assistant-door']);
  });
  r.add('POST', '/api/hub/chat-agents/turns', async ({ principal, body, req, res }) => {
    if (!hubAgentChat) throw new HttpError(404, 'not found');
    return hubAgentChat.streamTurn(principal, body, req.headers['x-assistant-door'], req, res);
  });
  const assistantCallers = [
    ...(assistantQueue?.queue?.callers || []),
    ...(assistantTurns?.config?.queue?.callers || []),
    ...(mentionQueue?.config?.queue?.callers || []),
  ].filter(
    (c) =>
      (c?.kind === 'service-account' || c?.kind === 'assistant') &&
      typeof c.clientId === 'string' &&
      c.clientId,
  );

  const ensureModelAuthTarget = async (slug) =>
    isHubAssistantSlug(slug) ? { slug, virtual: true } : tenants.mustExist(slug);

  const requireAssistantResponder = (principal, slug) => {
    if (!isHubAssistantSlug(slug)) {
      throw new HttpError(403, 'responder pull routes are restricted to hub-assistant');
    }
    const isPollerPrincipal =
      principal?.kind === 'service-account' ||
      (principal?.kind === 'assistant' && principal.tier !== 'restricted');
    if (
      !isPollerPrincipal ||
      (principal.binding && principal.binding !== 'hub') ||
      !principal.client ||
      !assistantCallers.some((c) => c.clientId === principal.client)
    ) {
      throw new HttpError(403, 'allowlisted assistant responder service-account required');
    }
  };

  r.add('GET', '/api/hub/assistant/status', async ({ principal, query }) => {
    if (!assistantTurns) throw new HttpError(404, 'not found');
    const out = await assistantTurns.status(principal, { limit: query.get('limit') });
    if (modelAuth && out.defaultModels === undefined) {
      const prefs = await modelAuth.getAssistantConfig();
      out.failoverOrder = prefs.failoverOrder;
      out.defaultModels = prefs.defaultModels;
    }
    return out;
  });
  // Per-deployment Hub Admin Assistant setup & Needs Admin Auto mode (#2405).
  // Authorized human hub-admin ONLY (fail closed for viewers, spokes, observers, service/assistant tokens).
  r.add('GET', '/api/hub/admin/assistant/settings', async ({ principal }) => {
    if (!assistantSettings) throw new HttpError(503, 'hub admin assistant settings not configured');
    return assistantSettings.get(principal);
  });
  r.add('PUT', '/api/hub/admin/assistant/settings', async ({ principal, body }) => {
    if (!assistantSettings) throw new HttpError(503, 'hub admin assistant settings not configured');
    return assistantSettings.update(principal, body);
  });
  // Hub-admin Support overview (#95): metadata only, human hub-admin token only.
  r.add('GET', '/api/hub/support/overview', async ({ principal, query }) => {
    requireScope(principal, 'requests:read');
    return supportOverview(principal, requests, {
      limit: query.get('limit'),
      filter: query.get('filter'),
    });
  });
  // Support one-click is this route only. Surface is derived here, never from the body.
  // Routine support tickets compare-and-set the overview revision. Other kinds stay on
  // POST /api/requests/:id/approve with the existing two-step confirmation.
  r.add('POST', '/api/hub/support/requests/:id/approve', async ({ principal, params, body }) => {
    requireScope(principal, 'requests:approve');
    if (!isPulseHubAdmin(principal)) {
      throw new HttpError(403, 'Support approval is only for a Pulse hub-admin');
    }
    if (body?.surface != null && String(body.surface).trim() !== '') {
      throw new HttpError(403, 'approval surface is derived server-side');
    }
    if (body?.channel != null && String(body.channel).trim() !== '') {
      throw new HttpError(403, 'approval channel is derived server-side');
    }
    const request = await requests.get(params.id);
    if (!request) throw new HttpError(404, 'unknown request');
    if (request.kind !== 'support') {
      throw new HttpError(403, 'Support approval is only for support tickets');
    }
    if (request.status !== 'needs-human' && request.status !== 'needs-admin') {
      throw new HttpError(409, 'Support resolution is only for Needs Admin tickets');
    }
    requests.assertRevision(request, body || {});
    const decisionBody = { ...(body || {}) };
    delete decisionBody.channel;
    delete decisionBody.surface;
    if (requiresSupportConfirmation(request, routingOptions(requests))) {
      await consumeHumanConfirmation(principal, params.id, 'request.applied', decisionBody);
    }
    return requests.markAppliedFromSupport(params.id, principal, decisionBody);
  });
  // hub_chat_* (plan unit A11): the hub's chat whatever the provider; the handler checks the hub-admin caller.
  r.add('POST', '/api/hub/chat', async ({ principal, body }) => {
    if (!hubChat) throw new HttpError(503, 'hub chat is not configured');
    return hubChat.call(principal, body);
  });
  // Mention queue for a pull harness. Not an operator route. The handler checks
  // mentions:read / mentions:ack and mentionRouter.queue.callers.
  r.add('POST', '/api/hub/mentions', async ({ principal, body }) => {
    if (!mentionQueue) throw new HttpError(503, 'mention queue is not configured');
    return mentionQueue.call(principal, body);
  });
  r.add('GET', '/api/hub/mentions/wait', async ({ principal, query }) => {
    if (!mentionQueue) throw new HttpError(503, 'mention queue is not configured');
    return mentionQueue.wait(principal, query);
  });
  r.add('POST', '/api/hub/mentions/heartbeat', async ({ principal, body }) => {
    if (!mentionQueue) throw new HttpError(503, 'mention queue is not configured');
    return mentionQueue.heartbeat(principal, body);
  });
  r.add('POST', '/api/hub/mentions/release', async ({ principal, body }) => {
    if (!mentionQueue) throw new HttpError(503, 'mention queue is not configured');
    return mentionQueue.release(principal, body);
  });
  // AX2 row-scoped restricted assistant session token (PRD hub-admin-assistant-kit 9.6):
  // only the poller holding the active claim on :rowId (kind `assistant`, tier `poller`) may mint.
  r.add('POST', '/api/hub/work/:rowId/session', async ({ principal, params, body }) => {
    if (!mentionQueue) throw new HttpError(503, 'mention queue is not configured');
    return { status: 201, body: await mentionQueue.mintSession(principal, params.rowId, body) };
  });
  // AX0 verified chat identity enrollment (PRD hub-admin-assistant-kit 9.4):
  // hub-realm hub-admin human only; reads (tid, oid) strictly from Keycloak read-only broker attributes.
  r.add('POST', '/api/hub/identity/enroll/teams', async ({ principal }) => {
    if (!chatIdentities) throw new HttpError(503, 'chat identity enrollment is not configured');
    if (
      principal?.kind !== 'human' ||
      principal.binding !== 'hub' ||
      principal.role !== 'hub-admin'
    ) {
      throw new HttpError(403, 'hub-admin human session bound to hub is required');
    }
    const result = await chatIdentities.enrollFromTeamsSignIn(principal);
    if (!result.ok) {
      const status =
        result.reason === 'directory_unavailable'
          ? 503
          : result.reason === 'duplicate_mapping'
            ? 409
            : 403;
      throw new HttpError(status, `teams enrollment refused (${result.reason})`);
    }
    return result;
  });
  r.add('GET', '/api/hub/identity/enrollments', async ({ principal, query }) => {
    if (!chatIdentities) throw new HttpError(503, 'chat identity enrollment is not configured');
    if (
      principal?.kind !== 'hub' &&
      !(
        principal?.kind === 'human' &&
        principal.binding === 'hub' &&
        principal.role === 'hub-admin'
      )
    ) {
      throw new HttpError(403, 'hub-admin human session bound to hub is required');
    }
    const provider = String(query.get('provider') || '')
      .trim()
      .toLowerCase();
    return { identities: await chatIdentities.list({ provider }) };
  });
  // AX6 Hub Admin Assistant plans (PRD hub-admin-assistant-kit 7.2-7.5, 9.8):
  // Record, list, get, and close typed authorization envelopes. Execution is strictly
  // server-side via the transactional outbox (never exposed over REST to assistants).
  r.add('POST', '/api/hub/plans', async ({ principal, body }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    return { status: 201, body: { plan: await plans.record(principal, body) } };
  });
  r.add('GET', '/api/hub/plans', async ({ principal, query }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    return plans.list(principal, {
      threadRef: query.get('threadRef') || '',
      cardId: query.get('cardId') || '',
      state: query.get('state') || '',
      limit: query.get('limit') || '',
    });
  });
  // AX8 durable audit outbox backlog metric (PRD 9.12, A12): registered before `:id` so static path wins.
  r.add('GET', '/api/hub/plans/audit-backlog', async ({ principal }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    return plans.auditOutboxStats(principal);
  });
  r.add('GET', '/api/hub/plans/:id', async ({ principal, params }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    return plans.get(principal, params.id);
  });
  r.add('POST', '/api/hub/plans/:id/close', async ({ principal, params, body }) => {
    if (!plans) throw new HttpError(503, 'assistant plans are not configured');
    const b = body && typeof body === 'object' ? body : {};
    return plans.close(principal, {
      planId: params.id,
      reason: typeof b.reason === 'string' ? b.reason : '',
      resolution: typeof b.resolution === 'string' ? b.resolution : 'closed',
    });
  });
  // Hub admin policy (PRD hub-admin-kit F7): policies/hub-admin.yaml from the fleet repo, read-only. The handler
  // admits the hub token, a hub-realm hub-admin, and the chart-listed assistant callers; hub agents are refused.
  r.add('GET', '/api/hub/admin-policy', async ({ principal }) => {
    if (!hubAdminPolicy) throw new HttpError(503, 'hub admin policy is not configured');
    return hubAdminPolicy.get(principal);
  });
  // File a needs-human second-factor reset. The handler refuses every non-human,
  // including the hub token. Filing does not delete credentials.
  r.add('POST', '/api/hub/identity/mfa-resets', async ({ principal, body }) => {
    if (!hubMfaReset) throw new HttpError(503, 'identity reset is not configured');
    return { status: 202, body: await hubMfaReset.open(principal, body) };
  });
  // A different hub admin approves. The filer and the target are both refused, by user id or email.
  r.add('POST', '/api/hub/identity/mfa-resets/:id/approve', async ({ principal, params }) => {
    if (!hubMfaReset) throw new HttpError(503, 'identity reset is not configured');
    return hubMfaReset.approve(principal, params.id);
  });
  // Enrolled second-factor types and dates. Same callers as the reset. No secret material.
  r.add('GET', '/api/hub/identity/mfa', async ({ principal }) => {
    if (!hubMfaReset) throw new HttpError(503, 'identity reset is not configured');
    return hubMfaReset.list(principal);
  });
  // AX7 Kit Catalog (PRD hub-admin-assistant-kit 9.11, A9, A20): baked /kit skills and vetted actions with SHA-256.
  r.add('GET', '/api/hub/kit/skills', async ({ principal }) => {
    if (!kitCatalog) throw new HttpError(503, 'hub kit catalog is not configured');
    return kitCatalog.listSkills(principal);
  });
  r.add('GET', '/api/hub/kit/skills/:name', async ({ principal, params }) => {
    if (!kitCatalog) throw new HttpError(503, 'hub kit catalog is not configured');
    return kitCatalog.getSkill(principal, params.name);
  });
  r.add('GET', '/api/hub/kit/actions/:id', async ({ principal, params }) => {
    if (!kitCatalog) throw new HttpError(503, 'hub kit catalog is not configured');
    return kitCatalog.getAction(principal, params.id);
  });
  // Versioned local CLI agent profiles & branch-scoped git push token broker (#2328, #2285).
  r.add('GET', '/api/hub/agent-profiles', async ({ principal }) => {
    if (!agentProfiles) throw new HttpError(503, 'agent profiles are not configured');
    return agentProfiles.listProfiles(principal);
  });
  r.add('GET', '/api/hub/agent-profile', async ({ principal, url }) => {
    if (!agentProfiles) throw new HttpError(503, 'agent profiles are not configured');
    return agentProfiles.getProfile(principal, url.searchParams.get('tool') || '');
  });
  r.add('POST', '/api/hub/agent-git/token', async ({ principal, body }) => {
    if (!agentGitTokens) throw new HttpError(503, 'agent git push tokens are not configured');
    return agentGitTokens.mintToken(principal, body);
  });
  r.add('POST', '/api/hub/antigravity/dispatch', async ({ principal, body }) => {
    if (!antigravityBridge) throw new HttpError(503, 'antigravity bridge is not configured');
    const out = await antigravityBridge.dispatch(principal, body);
    return { status: out.transport === 'webhook' ? 202 : 200, body: out };
  });
  // AX13 Merge-permissions matrix (PRD hub-admin-assistant-kit 9.14, 9.15, A21): read-only matrix computed
  // from assertCanMerge, resolved assistant_merge, and the security floor.
  r.add('GET', '/api/hub/merge-permissions', async ({ principal }) => {
    if (!mergePermissions) throw new HttpError(503, 'merge permissions are not configured');
    return mergePermissions.get(principal);
  });
  r.add('POST', '/api/hub/merge-permissions/propose-pr', async ({ principal, body }) => {
    if (!mergePermissions) throw new HttpError(503, 'merge permissions are not configured');
    return mergePermissions.proposePolicyPr(principal, body);
  });
  // #2325 Pulse GitHub Governance: opt-in repo status, velocity metrics, and owner-gated auto-merge policy PRs.
  r.add('GET', '/api/hub/github/governance', async ({ principal, query }) => {
    if (!githubGovernance) throw new HttpError(503, 'github governance is not configured');
    return githubGovernance.getHubDashboard(principal, { repos: query.get('repos') || '' });
  });
  r.add('POST', '/api/hub/github/governance/propose-pr', async ({ principal, body }) => {
    if (!githubGovernance) throw new HttpError(503, 'github governance is not configured');
    return githubGovernance.proposePolicyPr(principal, body);
  });
  // #2506 Owner-gated Platform Capabilities & opt-ins easy-button (GET live state, POST GitOps fleet PR).
  r.add('GET', '/api/hub/github/capabilities', async ({ principal }) => {
    if (!platformCapabilities) {
      throw new HttpError(503, 'platform capabilities are not configured');
    }
    return platformCapabilities.getCapabilities(principal);
  });
  r.add('POST', '/api/hub/github/capabilities/propose-pr', async ({ principal, body }) => {
    if (!platformCapabilities) {
      throw new HttpError(503, 'platform capabilities are not configured');
    }
    return platformCapabilities.proposePr(principal, body);
  });
  // #2607 Azure publish runner GitHub App Manifest wizard (status, manifest conversion, installation discovery).
  r.add('GET', '/api/hub/github/publish-runner/status', async ({ principal }) => {
    if (!publishRunnerApp) {
      throw new HttpError(503, 'publish-runner app onboarding is not configured');
    }
    return publishRunnerApp.getStatus(principal);
  });
  r.add('POST', '/api/hub/github/publish-runner/convert', async ({ principal, body }) => {
    if (!publishRunnerApp) {
      throw new HttpError(503, 'publish-runner app onboarding is not configured');
    }
    return publishRunnerApp.convertManifest(principal, body);
  });
  r.add(
    'POST',
    '/api/hub/github/publish-runner/discover-installation',
    async ({ principal, body }) => {
      if (!publishRunnerApp) {
        throw new HttpError(503, 'publish-runner app onboarding is not configured');
      }
      return publishRunnerApp.discoverInstallation(principal, body);
    },
  );
  // #1875 Deployment GitHub App onboarding, drift check, and Enterprise IT import (default-off).
  r.add('GET', '/api/hub/github/deployment-app/status', async ({ principal }) => {
    if (!deploymentGitHubApp) {
      throw new HttpError(503, 'deployment GitHub App onboarding is not configured');
    }
    return deploymentGitHubApp.getStatus(principal);
  });
  r.add('POST', '/api/hub/github/deployment-app/convert', async ({ principal, body }) => {
    if (!deploymentGitHubApp) {
      throw new HttpError(503, 'deployment GitHub App onboarding is not configured');
    }
    return deploymentGitHubApp.convertManifest(principal, body);
  });
  r.add(
    'POST',
    '/api/hub/github/deployment-app/discover-installation',
    async ({ principal, body }) => {
      if (!deploymentGitHubApp) {
        throw new HttpError(503, 'deployment GitHub App onboarding is not configured');
      }
      return deploymentGitHubApp.discoverInstallation(principal, body);
    },
  );
  r.add('POST', '/api/hub/github/deployment-app/import', async ({ principal, body }) => {
    if (!deploymentGitHubApp) {
      throw new HttpError(503, 'deployment GitHub App onboarding is not configured');
    }
    return deploymentGitHubApp.importCredentials(principal, body);
  });
  r.add('GET', '/api/tenants/:slug/github/governance', async ({ principal, params, query }) => {
    if (!githubGovernance) throw new HttpError(503, 'github governance is not configured');
    return githubGovernance.getSpokeDashboard(principal, params.slug, {
      repos: query.get('repos') || '',
    });
  });
  // Hub memory notes (PRD hub-admin-kit 6.10.2, phase 10g): queue a note for the MemPalace W2 job, withdraw a
  // queued one, or let the filer list queued notes and mark them filed or dropped. Off unless
  // HUB_MEMORY_ENABLED (503). Queue and withdraw admit the operator_policy readers. The filer routes also
  // admit the hub tenant token with scope memory:sources:read.
  r.add('POST', '/api/hub/memory/notes', async ({ principal, body }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.note(principal, body);
  });
  r.add('GET', '/api/hub/memory/notes', async ({ principal, query }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    if (query.get('status') !== 'queued') throw new HttpError(400, 'status must be queued');
    return hubMemory.listQueuedNotes(principal, {
      limit: query.get('limit'),
      after: query.get('after'),
    });
  });
  // Hub memory search (PRD hub-admin-kit 6.10 Reader, 6.10.3, F16; phase 10c; unified hub memory):
  // the palace through the hub sidecar plus queued notes and uploads. Default scope is `assistant`
  // (wing hub-admin-assistant); explicit `scope=hub` searches the full hub palace (optional `wing`).
  r.add('GET', '/api/hub/memory/search', async ({ principal, query }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.search(principal, {
      query: query.get('query'),
      scope: query.get('scope'),
      wing: query.get('wing'),
      room: query.get('room'),
      since: query.get('since'),
      limit: query.get('limit'),
    });
  });
  r.add('POST', '/api/hub/memory/notes/:id/withdraw', async ({ principal, params }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.withdraw(principal, params.id);
  });
  r.add('POST', '/api/hub/memory/notes/:id/filed', async ({ principal, params, body }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.markNote(principal, params.id, {
      status: 'filed',
      reason: body && typeof body === 'object' ? body.reason : undefined,
    });
  });
  r.add('POST', '/api/hub/memory/notes/:id/dropped', async ({ principal, params, body }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.markNote(principal, params.id, {
      status: 'dropped',
      reason: body && typeof body === 'object' ? body.reason : undefined,
    });
  });
  // Hub memory uploads (PRD hub-admin-kit 6.10.3, HAK-M6, harness-agnostic MCP session-summary & memory-file
  // write-back): queue, withdraw, and filer list/mark routes. Same callers and HUB_MEMORY_ENABLED flag as notes.
  r.add('POST', '/api/hub/memory/uploads', async ({ principal, body }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.upload(principal, body);
  });
  r.add('GET', '/api/hub/memory/uploads', async ({ principal, query }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    if (query.get('status') !== 'queued') throw new HttpError(400, 'status must be queued');
    return hubMemory.listQueuedUploads(principal, {
      limit: query.get('limit'),
      after: query.get('after'),
    });
  });
  r.add('POST', '/api/hub/memory/uploads/:id/withdraw', async ({ principal, params }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.withdrawUpload(principal, params.id);
  });
  r.add('POST', '/api/hub/memory/uploads/:id/filed', async ({ principal, params, body }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.markUpload(principal, params.id, {
      status: 'filed',
      reason: body && typeof body === 'object' ? body.reason : undefined,
    });
  });
  r.add('POST', '/api/hub/memory/uploads/:id/dropped', async ({ principal, params, body }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.markUpload(principal, params.id, {
      status: 'dropped',
      reason: body && typeof body === 'object' ? body.reason : undefined,
    });
  });
  // Cross-harness catch-up (PRD 6.11.3, F24, HAK-M6): recent notes, uploads, and optional palace query.
  r.add('GET', '/api/hub/memory/catchup', async ({ principal, query }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.catchup(principal, {
      harness: query.get('harness'),
      dryRun: query.get('dryRun'),
      query: query.get('query'),
      scope: query.get('scope'),
      limit: query.get('limit'),
    });
  });
  // Read-only Hub MemPalace Knowledge Graph, timeline, and status (hub-only via hub sidecar).
  r.add('GET', '/api/hub/memory/kg', async ({ principal, query }) => {
    if (!hubMemory) throw new HttpError(503, 'hub memory is not configured');
    return hubMemory.kg(principal, {
      mode: query.get('mode'),
      entity: query.get('entity'),
      asOf: query.get('asOf') ?? query.get('as_of'),
      direction: query.get('direction'),
    });
  });
  // Hub runners for Axle MCP: a hub admin briefs a runner (draft PR, review on). Not runners:create on the
  // operator routes; the repo policy must name principal human or the call is refused.
  r.add('POST', '/api/hub/runners', async ({ principal, body }) => {
    if (!hubRunners) throw new HttpError(503, 'hub runners are not configured');
    return hubRunners.call(principal, body);
  });

  // Axle channel announcements (HA10): one plain-text post by the spoke's own bot in its Axle Teams channel.
  r.add('POST', '/api/tenants/:slug/announcements', async ({ principal, params, body }) => {
    if (!announcements) throw new HttpError(503, 'announcements are not configured');
    return { status: 202, body: await announcements.post(principal, params.slug, body) };
  });
  r.add('GET', '/api/tenants/:slug/announcements', async ({ principal, params, query }) => {
    if (!announcements) throw new HttpError(503, 'announcements are not configured');
    return announcements.list(principal, params.slug, { limit: query.get('limit') || 20 });
  });
  r.add('GET', '/api/tenants/:slug/announcements/:id', async ({ principal, params }) => {
    if (!announcements) throw new HttpError(503, 'announcements are not configured');
    return announcements.get(principal, params.slug, params.id);
  });

  registerEmailTurn(r, { ...svc.emailTurns, tenants });

  // ---- directives ----
  r.add('GET', '/api/directive-types', async () => ({ types: DIRECTIVE_TYPES }));
  r.add('POST', '/api/tenants/:slug/directives', async ({ principal, params, body }) => {
    // Directives flow down (ADR-003): hub, or a hub-agent persona holding the
    // scope for the directive type. A tenant token gets 403, except run-diagnostic
    // and the model-auth types on its own slug.
    if (principal.kind === 'hub-agent') {
      const scope = DIRECTIVE_SCOPE[body?.type];
      if (!scope) throw new HttpError(403, 'hub token required for this directive type');
      requireScope(principal, scope);
    } else if (principal.kind === 'tenant' && body?.type === 'run-diagnostic') {
      requireTenantScope(principal, params.slug);
    } else if (principal.kind === 'tenant' && isModelAuthType(body?.type)) {
      // Model sign-ins (MS04b, Casey 2026-10-08): each spoke signs in with its own subscription account, started by
      // the spoke's own Pulse admin through the tenant token, own slug only. `actor` names that admin for the audit.
      requireTenantScope(principal, params.slug);
      // once the hub manages subscriptions, the spoke keeps the status refresh only (no sign-in,
      // sign-out, cooldown clear or model probe).
      if (SPOKE_WRITE_TYPES.includes(body?.type))
        modelAuth?.assertSpokeWrite(principal, params.slug);
      principal = pulseActorOf(principal, body?.actor);
    } else if (principal.kind === 'human') {
      // requireHumanRoute admitted a hub-realm hub-admin: run-diagnostic and the model-auth types (MS01), any slug.
      if (!HUMAN_DIRECTIVE_TYPES.includes(body?.type))
        throw new HttpError(
          403,
          'a hub admin may only send run-diagnostic or model-auth directives',
        );
    } else if (principal.kind === 'observer') {
      if (
        !effectiveTestbedVerifyEnabled ||
        principal.binding !== 'hub' ||
        !hasScope(principal, 'testbed:verify')
      ) {
        throw new HttpError(403, 'observer testbed verification is disabled on this hub');
      }
      if (body?.type !== 'run-diagnostic') {
        throw new HttpError(403, 'a testbed observer may only send run-diagnostic directives');
      }
    } else {
      requireHub(principal);
    }
    await ensureModelAuthTarget(params.slug);
    if (isHubAssistantSlug(params.slug) && !isModelAuthType(body?.type)) {
      throw new HttpError(400, 'hub-assistant accepts model-auth directives only');
    }
    const input = validateDirectiveInput(body);
    return { status: 201, body: await directives.create(params.slug, input, principal) };
  });
  r.add('GET', '/api/tenants/:slug/directives', async ({ principal, params, query }) => {
    // A hub admin (admitted by requireHumanRoute) lists model-auth directives only (MS01).
    if (principal.kind !== 'human') requireTenantOrScope(principal, params.slug, 'telemetry:read');
    await ensureModelAuthTarget(params.slug);
    const type = query.get('type') || undefined;
    if (type && !DIRECTIVE_TYPES.includes(type))
      throw new HttpError(400, `type must be one of ${DIRECTIVE_TYPES.join(', ')}`);
    let types = type ? [type] : undefined;
    if (principal.kind === 'human')
      types = (types || MODEL_AUTH_TYPES).filter((t) => MODEL_AUTH_TYPES.includes(t));
    return directives.list(params.slug, {
      limit: Number(query.get('limit')) || 50,
      status: query.get('status') || undefined,
      types,
    });
  });
  // Responder pull route MUST be registered before `/api/tenants/:slug/directives/:id`.
  r.add('GET', '/api/tenants/:slug/directives/pull', async ({ principal, params }) => {
    requireAssistantResponder(principal, params.slug);
    const directive = await directives.pullNext(params.slug, principal);
    if (!directive) return { status: 204 };
    return { directive };
  });
  r.add('GET', '/api/tenants/:slug/directives/:id', async ({ principal, params }) => {
    // A hub admin (admitted by requireHumanRoute) reads run-diagnostic and model-auth directives only;
    // a testbed observer holding testbed:verify reads run-diagnostic directives only.
    if (principal.kind === 'observer') {
      if (
        !effectiveTestbedVerifyEnabled ||
        principal.binding !== 'hub' ||
        !hasScope(principal, 'testbed:verify')
      ) {
        throw new HttpError(403, 'observer testbed verification is disabled on this hub');
      }
    } else if (principal.kind !== 'human') {
      requireTenantOrScope(principal, params.slug, 'telemetry:read');
    }
    const d = await directives.get(params.slug, params.id);
    if (
      !d ||
      (principal.kind === 'human' && !HUMAN_DIRECTIVE_TYPES.includes(d.type)) ||
      (principal.kind === 'observer' && d.type !== 'run-diagnostic')
    )
      throw new HttpError(404, 'unknown directive');
    return d;
  });
  r.add('POST', '/api/tenants/:slug/directives/:id/result', async ({ principal, params, body }) => {
    requireTenantScope(principal, params.slug);
    return directives.complete(params.slug, params.id, validateResultInput(body), principal);
  });
  r.add(
    'POST',
    '/api/tenants/:slug/directives/:id/complete',
    async ({ principal, params, body }) => {
      requireAssistantResponder(principal, params.slug);
      const input = validateResultInput(body);
      if (!['done', 'failed'].includes(input.status)) {
        throw new HttpError(400, 'status must be done or failed');
      }
      return directives.complete(params.slug, params.id, input, principal);
    },
  );
  r.add('POST', '/api/tenants/:slug/directives/:id/code', async ({ principal, params, body }) => {
    if (
      principal.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub'
    ) {
      throw new HttpError(403, 'hub-admin human required');
    }
    if (!isHubAssistantSlug(params.slug)) {
      throw new HttpError(400, 'code submission is restricted to hub-assistant');
    }
    const { code } = validateAuthCodeInput(body);
    return directives.submitAuthCode(params.slug, params.id, code, principal);
  });
  r.add('POST', '/api/tenants/:slug/directives/:id/consume-code', async ({ principal, params }) => {
    requireAssistantResponder(principal, params.slug);
    const out = await directives.consumeAuthCode(params.slug, params.id);
    if (!out) return { status: 204 };
    return out;
  });
  // Model sign-ins (MS01): sign-in progress from the sidecar or responder while a model-auth directive is dispatched
  // (tenant token on spokes/hub, or allowlisted responder service-account on hub-assistant; body at most 4 KB). 409 once terminal.
  r.add(
    'POST',
    '/api/tenants/:slug/directives/:id/progress',
    async ({ principal, params, body }) => {
      if (isHubAssistantSlug(params.slug)) requireAssistantResponder(principal, params.slug);
      else requireTenantScope(principal, params.slug);
      const progress = validateProgressInput(body, {
        verificationHosts: directives.modelAuth?.verificationHosts,
      });
      const d = await directives.progress(params.slug, params.id, progress, principal);
      return { id: d.id, status: d.status, progressAt: d.progressAt };
    },
  );
  // Cancel a model-auth directive (sign-in dialog): hub-realm hub-admin human, the hub token, or the tenant token of
  // that slug (spoke Pulse, MS04b; optional `actor` as on create). directives.cancel refuses other directive types.
  r.add('POST', '/api/tenants/:slug/directives/:id/cancel', async ({ principal, params, body }) => {
    if (principal.kind === 'tenant') {
      requireTenantScope(principal, params.slug);
      // once the hub manages subscriptions, a spoke cannot cancel the sign-in a hub admin started.
      modelAuth?.assertSpokeWrite(principal, params.slug);
      return directives.cancel(params.slug, params.id, pulseActorOf(principal, body?.actor));
    }
    if (principal.kind !== 'human') requireHub(principal);
    return directives.cancel(params.slug, params.id, principal);
  });

  // ---- model sign-in status (MS01) ----
  const modelAuthReady = () => {
    if (!modelAuth) throw new HttpError(503, 'model sign-in status is not configured');
    return modelAuth;
  };
  r.add('PUT', '/api/tenants/:slug/model-auth/status', async ({ principal, params, body }) => {
    if (isHubAssistantSlug(params.slug)) {
      requireAssistantResponder(principal, params.slug);
      return modelAuthReady().put(
        params.slug,
        validateStatusInput(body, { target: params.slug }),
        principal,
      );
    }
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    return modelAuthReady().put(params.slug, validateStatusInput(body), principal);
  });
  r.add('GET', '/api/tenants/:slug/model-auth/config', async ({ principal, params }) => {
    if (isHubAssistantSlug(params.slug)) {
      requireAssistantResponder(principal, params.slug);
      return modelAuthReady().getAssistantConfig();
    }
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    return modelAuthReady().getTenantConfig(params.slug);
  });
  r.add('GET', '/api/tenants/:slug/model-auth', async ({ principal, params }) => {
    // Hub-admin human (requireHumanRoute), hub token, hub agent with telemetry:read, or the tenant token of its own
    // slug. The tenant sees its own account email too (each spoke signs in with its own account, MS04b).
    if (principal.kind !== 'human') requireTenantOrScope(principal, params.slug, 'telemetry:read');
    await ensureModelAuthTarget(params.slug);
    return modelAuthReady().read(params.slug);
  });
  r.add('GET', '/api/fleet/model-auth', async ({ principal }) => {
    if (principal.kind !== 'human') requireScope(principal, 'telemetry:read');
    return modelAuthReady().fleet();
  });
  // The read-only fleet view: states, served families, egress probe and seat policies, with no
  // account, quota, model list or directive. Any fleet reader, so hub Pulse can show it to a viewer.
  r.add('GET', '/api/fleet/model-auth/overview', async ({ principal }) => {
    requireScope(principal, 'fleet:read');
    const overview = await modelAuthReady().overview();
    if (principal.kind === 'observer' && Array.isArray(overview?.tenants)) {
      const all = await tenants.list();
      const allowed = new Set(all.filter((t) => isObserverOptedIn(t, 'config')).map((t) => t.slug));
      return { ...overview, tenants: overview.tenants.filter((t) => allowed.has(t.slug)) };
    }
    return overview;
  });
  // Connect preflight: may a hub admin start the owner's sign-in on this gateway now? Hub-admin
  // human, the hub token, or a hub agent with telemetry:read. Not the tenant: the fleet allowlist is hub data.
  r.add('GET', '/api/tenants/:slug/model-auth/connect', async ({ principal, params, query }) => {
    if (principal.kind !== 'human') requireScope(principal, 'telemetry:read');
    await ensureModelAuthTarget(params.slug);
    return modelAuthReady().connectPreflight(params.slug, { family: query.get('family') });
  });
  // The scoped egress change the hub admin approves in the Connect dialog: one fleet pull request that adds only
  // the family's subscription host class to this spoke's allowlist, merged when green under the hub-agent grant.
  // The hub-realm hub-admin human only, like the Save.
  r.add('POST', '/api/tenants/:slug/model-auth/egress', async ({ principal, params, body }) => {
    if (principal.kind !== 'human')
      throw new HttpError(403, 'the subscription egress change is a hub admin action');
    await ensureModelAuthTarget(params.slug);
    const out = await modelAuthReady().saveSubscriptionEgress(params.slug, body, principal);
    return { status: out.merged ? 200 : 202, body: out };
  });
  // Scoped provider plugin enablement: one fleet pull request adding a gateway-supported
  // family (openai | xai) to gateway.bundledProviderPlugins, merged when green under hubAgent.mergeWhenGreen.
  r.add('POST', '/api/tenants/:slug/model-auth/plugin', async ({ principal, params, body }) => {
    if (principal.kind !== 'human')
      throw new HttpError(403, 'the provider plugin change is a hub admin action');
    await ensureModelAuthTarget(params.slug);
    const out = await modelAuthReady().enableProviderPlugin(params.slug, body, principal);
    return { status: out.merged ? 200 : 202, body: out };
  });
  // Subscription default-model picker (C90.1): the picker state per family (same readers as the status read), and
  // the proposal that opens a DRAFT fleet PR for that one spoke key. Tenant token on its own slug (spoke Pulse
  // admin), hub-realm hub-admin human, or the hub token; nothing is merged, synced or restarted here.
  r.add('GET', '/api/tenants/:slug/model-auth/pickers', async ({ principal, params }) => {
    if (principal.kind !== 'human') requireTenantOrScope(principal, params.slug, 'telemetry:read');
    await ensureModelAuthTarget(params.slug);
    return modelAuthReady().pickers(params.slug);
  });
  r.add(
    'POST',
    '/api/tenants/:slug/model-auth/default-model',
    async ({ principal, params, body }) => {
      if (principal.kind === 'tenant') requireTenantScope(principal, params.slug);
      else if (principal.kind !== 'human') requireHub(principal);
      await ensureModelAuthTarget(params.slug);
      return {
        status: 201,
        body: await modelAuthReady().proposeDefaultModel(params.slug, body, principal),
      };
    },
  );
  // The hub Save (Casey 2026-11-19): a hub-realm hub-admin human (requireHumanRoute) picks the default OpenAI or xAI
  // model for one spoke on Model sign-ins and presses Save. The same C90.1 checks as the spoke proposal, but the
  // Control API merges the one-key fleet change itself when its checks are green (the hubAgent.mergeWhenGreen grant);
  // no draft is left for the same admin to approve. Every other principal — the tenant token that keeps the spoke
  // Propose change, the hub token, hub agents — is refused here.
  r.add(
    'POST',
    '/api/tenants/:slug/model-auth/default-model/save',
    async ({ principal, params, body }) => {
      if (principal.kind !== 'human')
        throw new HttpError(403, 'the subscription default Save is a hub admin action');
      await ensureModelAuthTarget(params.slug);
      const out = await modelAuthReady().saveDefaultModel(params.slug, body, principal);
      return { status: out.merged ? 200 : 202, body: out };
    },
  );
  r.add('GET', '/api/tenants/:slug/model-auth/role-models', async ({ principal, params }) => {
    if (principal.kind === 'human') {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub')
        throw new HttpError(403, 'role models are a hub admin action');
    } else {
      requireTenantOrScope(principal, params.slug, 'telemetry:read');
    }
    await ensureModelAuthTarget(params.slug);
    return modelAuthReady().readRoleModels(params.slug);
  });
  r.add(
    'POST',
    '/api/tenants/:slug/model-auth/role-models',
    async ({ principal, params, body }) => {
      if (
        principal.kind !== 'human' ||
        principal.role !== 'hub-admin' ||
        principal.binding !== 'hub'
      ) {
        throw new HttpError(403, 'a role model is a hub admin action');
      }
      await ensureModelAuthTarget(params.slug);
      return modelAuthReady().saveRoleModel(params.slug, body, principal);
    },
  );
  r.add('PUT', '/api/tenants/:slug/model-auth/failover', async ({ principal, params, body }) => {
    if (
      principal.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub'
    ) {
      throw new HttpError(403, 'failover order is a hub-admin human action');
    }
    if (isHubAssistantSlug(params.slug)) {
      return modelAuthReady().saveAssistantFailover(body, principal);
    }
    await tenants.mustExist(params.slug);
    return modelAuthReady().saveGatewayFailover(params.slug, body, principal);
  });

  // ---- telemetry ----
  r.add('POST', '/api/tenants/:slug/telemetry', async ({ principal, params, body }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    return {
      status: 202,
      body: await telemetry.report(params.slug, validateTelemetryInput(body, principal), principal),
    };
  });
  r.add('GET', '/api/tenants/:slug/telemetry', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'telemetry:read');
    await tenants.mustExist(params.slug);
    return telemetry.latest(params.slug, { history: Number(query.get('history')) || 20 });
  });
  r.add('GET', '/api/tenants/:slug/expected-hashes', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'telemetry:read');
    await tenants.mustExist(params.slug);
    return (await telemetry.getExpected(params.slug)) || { hashes: null };
  });
  r.add('PUT', '/api/tenants/:slug/expected-hashes', async ({ principal, params, body }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    return telemetry.setExpected(params.slug, validateExpectedInput(body), principal);
  });

  // ---- trusted gateway specialist metadata (separate from arbitrary tenant annotations) ----
  r.add('POST', SPECIALIST_AUDIT_PATH, async ({ principal, body }) => {
    if (principal.kind !== 'gateway-audit')
      throw new HttpError(403, 'gateway audit credential required');
    const data = specialistAuditMetadata(body);
    await tenants.mustExist(data.tenant);
    const record = await audit.append({
      slug: data.tenant,
      event: SPECIALIST_AUDIT_EVENT,
      actor: SPECIALIST_AUDIT_ACTOR,
      subject: data.specialist,
      data,
    });
    return {
      status: 201,
      body: { id: record.id, ts: record.ts, stored: true, objectStored: Boolean(record.objectUri) },
    };
  });
  r.add('GET', '/api/tenants/:slug/specialist-audit', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'audit:read');
    await tenants.mustExist(params.slug);
    const rows = await audit.list(params.slug, {
      event: SPECIALIST_AUDIT_EVENT,
      actor: `=${SPECIALIST_AUDIT_ACTOR}`,
      limit: 100,
    });
    return {
      ingestConfigured: specialistAuditIngestConfigured === true,
      events: rows.map((row) => specialistAuditRow(row, params.slug)).filter(Boolean),
      limit: 100,
    };
  });

  // ---- audit ----
  r.add('GET', '/api/tenants/:slug/audit', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'audit:read');
    const filter = auditListFilter(query);
    await tenants.mustExist(params.slug);
    const rows = await audit.list(params.slug, filter);
    if (rows === null) throw new HttpError(400, 'before names no event on this stream');
    return rows;
  });
  r.add('POST', '/api/tenants/:slug/audit', async ({ principal, params, body }) => {
    // Sidecars append their own events (directive execution detail, backup
    // completion, policy events). A hub-agent persona that may open requests
    // (requests:create) may also annotate the stream as hub-agent:<persona>.
    // Event names are namespaced by actor; the stream is append-only.
    requireTenantOrScope(principal, params.slug, 'requests:create');
    await tenants.mustExist(params.slug);
    const event = String(body.event || '');
    if (!/^[a-z][a-z0-9-]*(\.[a-z0-9-]+){1,4}$/.test(event))
      throw new HttpError(400, 'event must be dotted lower-case');
    const data = body.data && typeof body.data === 'object' ? body.data : {};
    if (JSON.stringify(data).length > 64 * 1024) throw new HttpError(400, 'data too large');
    const actor = principal.kind === 'tenant' ? `sidecar:${principal.slug}` : actorOf(principal);
    return {
      status: 201,
      body: await audit.append({
        slug: params.slug,
        event,
        actor,
        subject: String(body.subject || ''),
        data,
      }),
    };
  });

  // ---- lessons (docs/prd/fleet-self-improvement-prd.md F1, F9) ----
  // Filed by a tenant persona for its own slug, or by a hub persona that may open requests; read by whoever
  // reads requests. Decisions: a hub persona with requests:triage/approve, or a human hub-admin bound to hub.
  const lessonsReady = () => {
    if (!lessons) throw new HttpError(503, 'lessons are not configured on this Control API');
    return lessons;
  };
  const lessonFilter = (query) => ({
    status: query.get('status') || undefined,
    scope: query.get('scope') || undefined,
    source: query.get('source') || undefined,
    limit: query.get('limit') ? Number(query.get('limit')) : undefined,
  });
  r.add('POST', '/api/tenants/:slug/lessons', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'requests:create');
    await tenants.mustExist(params.slug);
    return {
      status: 201,
      body: await lessonsReady().file(params.slug, validateLessonInput(body), principal),
    };
  });
  r.add('GET', '/api/tenants/:slug/lessons', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'requests:read');
    await tenants.mustExist(params.slug);
    return lessonsReady().list({ slug: params.slug, ...lessonFilter(query) });
  });
  r.add('GET', '/api/lessons', async ({ principal, query }) => {
    requireScope(principal, 'requests:read');
    return lessonsReady().list({ slug: query.get('slug') || undefined, ...lessonFilter(query) });
  });
  r.add('GET', '/api/lessons/stats', async ({ principal, query }) => {
    requireAny(principal, ['requests:read', 'digest:read', 'telemetry:read']);
    return lessonsReady().stats({ days: query.get('days') ? Number(query.get('days')) : 7 });
  });
  r.add('GET', '/api/lessons/:id', async ({ principal, params }) => {
    const l = await lessonsReady().get(params.id);
    if (!l) throw new HttpError(404, 'unknown lesson');
    requireTenantOrScope(principal, l.slug, 'requests:read');
    return l;
  });
  r.add('POST', '/api/lessons/:id/decide', async ({ principal, params, body }) => {
    // Humans reach this route in P1 with an F18 confirmation (operator contract); until then it is a persona route.
    if (principal.kind === 'human')
      throw new HttpError(403, 'lesson decisions are not an operator route yet');
    if (body?.status === 'proposed') {
      requireAny(principal, ['requests:triage', 'requests:approve', 'requests:create']);
    } else {
      requireAny(principal, ['requests:triage', 'requests:approve']);
    }
    return lessonsReady().decide(params.id, body || {}, principal);
  });

  const legacyGithubOptOut = (() => {
    const raw = spokeLegacyGithubOptOut ?? spokeIssue?.cfg?.legacyControlApiOptOut ?? null;
    if (!raw) return new Set();
    if (raw instanceof Set) {
      return new Set([...raw].map((s) => String(s).trim().toLowerCase()).filter(Boolean));
    }
    if (Array.isArray(raw)) {
      return new Set(raw.map((s) => String(s).trim().toLowerCase()).filter(Boolean));
    }
    return new Set();
  })();
  r.add('GET', '/api/tenants/:slug/capabilities', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'tenants:read');
    await tenants.mustExist(params.slug);
    const slug = params.slug;
    const normalizedSlug = String(slug || '')
      .trim()
      .toLowerCase();
    const isHub = principal.kind === 'hub';
    const isOwnTenant = principal.kind === 'tenant' && principal.slug === slug;
    const canTenantRoute = isHub || isOwnTenant;

    const requestsCreate = canTenantRoute || hasScope(principal, 'requests:create');
    const requestsRead = canTenantRoute || hasScope(principal, 'requests:read');
    const requestsComment = canTenantRoute;
    let blockerLoop = false;
    if (typeof requests?.blockerLoopEnabled === 'function') {
      try {
        blockerLoop = (await requests.blockerLoopEnabled(slug)) === true;
      } catch {
        blockerLoop = false;
      }
    }

    const legacyControlApiOptOut =
      principal.kind === 'tenant' && legacyGithubOptOut.has(normalizedSlug);
    const hubRepoConfigured = Boolean(spokeIssue?.enabled);
    const hubRepoAllowed = canTenantRoute && hubRepoConfigured && !legacyControlApiOptOut;
    let hubRepos = [];
    let hubReposListed = false;
    if (hubRepoAllowed && typeof spokeIssue?.listRepos === 'function') {
      try {
        const listed = await spokeIssue.listRepos({ slug });
        if (Array.isArray(listed?.repos)) {
          hubReposListed = true;
          hubRepos = listed.repos.map((entry) => ({
            repo: String(entry.repo || ''),
            permissions: Array.isArray(entry.permissions) ? [...entry.permissions] : [],
          }));
        }
      } catch {
        hubRepos = [];
        hubReposListed = false;
      }
    }
    // Fail closed: if listRepos fails or returns empty, do not over-advertise repo capabilities.
    const hasRepoOp = (op) =>
      hubRepoAllowed && hubReposListed && hubRepos.some((entry) => entry.permissions.includes(op));
    const hubRepoRead = hubRepoAllowed && hasRepoOp('read');
    const hubRepoComment = hubRepoAllowed && hasRepoOp('comment');
    const hubRepoLabels = hubRepoAllowed && hasRepoOp('label');
    const hubIssueFile =
      hubRepoAllowed &&
      (typeof spokeIssue?.enabledFor === 'function' ? spokeIssue.enabledFor(slug) === true : true);

    const sourceRead = canTenantRoute && Boolean(tenantSource?.cfg?.tenantPolicies?.[slug]);
    const datasetsRead = canTenantRoute && Boolean(tenantDatasets?.cfg?.tenantPolicies?.[slug]);
    const runnersEnabled = Boolean(runners?.enabled);
    const runnersCreate =
      runnersEnabled &&
      (isHub ||
        hasScope(principal, 'runners:create') ||
        (isOwnTenant &&
          Boolean(runners?.cfg?.tenantPolicies?.[slug] || runners?.cfg?.tenantRepos?.[slug])));
    const runnersRead =
      runnersEnabled && (isHub || hasScope(principal, 'runners:read') || isOwnTenant);
    const webEnabled = canTenantRoute && Boolean(firecrawl?.enabled);
    const handoffsEnabled = canTenantRoute && Boolean(spokeHandoffs);

    const routes = [`GET /api/tenants/${slug}/capabilities`];
    if (requestsCreate) routes.push(`POST /api/tenants/${slug}/requests`);
    if (requestsRead) {
      routes.push(
        `GET /api/tenants/${slug}/requests`,
        `GET /api/tenants/${slug}/requests/:id`,
        `GET /api/tenants/${slug}/requests/:id/comments`,
      );
    }
    if (requestsComment) routes.push(`POST /api/tenants/${slug}/requests/:id/comments`);
    if (hubRepoRead) {
      routes.push(
        `GET /api/tenants/${slug}/hub-repo/repos`,
        `GET /api/tenants/${slug}/hub-repo/tree`,
        `GET /api/tenants/${slug}/hub-repo/file`,
        `GET /api/tenants/${slug}/hub-repo/search`,
        `GET /api/tenants/${slug}/hub-repo/issues`,
        `GET /api/tenants/${slug}/hub-repo/issues/:number`,
        `GET /api/tenants/${slug}/hub-repo/issues/:number/comments`,
        `GET /api/tenants/${slug}/hub-repo/pulls`,
        `GET /api/tenants/${slug}/hub-repo/pulls/:number`,
        `GET /api/tenants/${slug}/hub-repo/pulls/:number/diff`,
      );
    }
    if (hubRepoComment) {
      routes.push(
        `POST /api/tenants/${slug}/hub-repo/issues/:number/comments`,
        `PATCH /api/tenants/${slug}/hub-repo/comments/:id`,
        `DELETE /api/tenants/${slug}/hub-repo/comments/:id`,
      );
    }
    if (hubRepoLabels) {
      routes.push(`POST /api/tenants/${slug}/hub-repo/issues/:number/labels`);
    }
    if (hubIssueFile) {
      routes.push(`GET /api/tenants/${slug}/hub-issue`, `POST /api/tenants/${slug}/hub-issue`);
    }
    if (sourceRead) routes.push(`GET /api/tenants/${slug}/source`);
    if (datasetsRead) routes.push(`GET /api/tenants/${slug}/datasets`);
    if (runnersRead) {
      routes.push(`GET /api/tenants/${slug}/runners`, `GET /api/tenants/${slug}/runners/:id`);
    }
    if (runnersCreate) routes.push(`POST /api/tenants/${slug}/runners`);
    if (webEnabled) {
      routes.push(
        `POST /api/tenants/${slug}/web/scrape`,
        `POST /api/tenants/${slug}/web/map`,
        `POST /api/tenants/${slug}/web/crawl`,
        `GET /api/tenants/${slug}/web/crawl/:id`,
        `POST /api/tenants/${slug}/web/extract`,
      );
    }
    if (handoffsEnabled) {
      routes.push(
        `GET /api/tenants/${slug}/handoffs`,
        `POST /api/tenants/${slug}/handoffs`,
        `GET /api/tenants/${slug}/handoffs/:id`,
        `POST /api/tenants/${slug}/handoffs/:id/reply`,
      );
    }

    return {
      slug,
      checkedAt: new Date().toISOString(),
      caller: {
        kind: principal.kind,
        persona: principal.persona || null,
        role: principal.role || null,
        scopes: Array.isArray(principal.scopes) ? [...principal.scopes] : [],
      },
      features: {
        requests: {
          create: requestsCreate,
          read: requestsRead,
          comment: requestsComment,
          blockerLoop,
        },
        hubRepo: {
          enabled: hubRepoAllowed,
          read: hubRepoRead,
          comment: hubRepoComment,
          labels: hubRepoLabels,
          issueFile: hubIssueFile,
          legacyControlApiOptOut,
          repos: hubRepos,
        },
        source: { read: sourceRead },
        datasets: { read: datasetsRead },
        runners: { create: runnersCreate, read: runnersRead },
        web: { enabled: webEnabled },
        handoffs: { enabled: handoffsEnabled },
      },
      routes,
    };
  });
  // ---- requests ----
  r.add('POST', '/api/tenants/:slug/requests', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'requests:create');
    await tenants.mustExist(params.slug);
    return requestCreatedResponse(
      await requests.create(params.slug, validateRequestInput(body, { cloudProvider }), principal),
    );
  });
  // Spoke platform-repo access (card 1906931252812842192): the spoke's own token files one issue
  // and reads through the fleet GitHub App. Filing is fixed to the platform repo. from:<spoke>,
  // the kill switch, opt-out, daily cap, redaction and the linked support request are enforced in
  // spoke-issue.js. Reads are tree, file, code search, issues, one issue, comments, and
  // pull-request metadata. Comment and label writes may name the same allowlist. Issue close
  // and reopen are refused.
  // A named repository that is not on that list is refused. Pushes, branch and ref writes,
  // pull-request create, update, and merge, reviews, and repository settings are not routes.
  const spokeIssueReady = () => {
    if (!spokeIssue) throw new HttpError(503, 'spoke issue filing is not configured');
    return spokeIssue;
  };
  const guardSpokeGithubRoute = (principal, slug, reqPath) => {
    // mcp-github permanently uses these routes; only raw spoke tenant tokens are legacy.
    if (principal?.kind === 'mcp-github') return;
    if (principal?.kind !== 'tenant') return;
    const normalizedSlug = String(slug || '')
      .trim()
      .toLowerCase();
    if (legacyGithubOptOut.has(normalizedSlug)) {
      throw new HttpError(
        410,
        'legacy tenant control_api_request GitHub routes are disabled for this spoke; use mcp-github',
      );
    }
    log.warn('deprecated spoke github route', {
      type: 'controlapi.deprecated_spoke_github_route',
      tenant: normalizedSlug,
      persona: principal.persona ?? null,
      path: reqPath,
    });
  };
  const addSpokeGithubRoute = (method, pattern, handler) =>
    r.add(method, pattern, async (ctx) => {
      requireTenantScope(ctx.principal, ctx.params.slug);
      const reqPath = String(ctx.req?.url || '').split('?')[0] || pattern;
      guardSpokeGithubRoute(ctx.principal, ctx.params.slug, reqPath);
      return handler(ctx);
    });
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-issue',
    async ({ principal, params, body, query, req }) => {
      const admitted = String(principal.admittedAgent || '').trim();
      const claimed = String(principal.persona || '').trim();
      if (admitted && claimed && admitted !== claimed) {
        throw new HttpError(403, 'x-axle-persona must match the gateway filing persona');
      }
      // The watch binds only to the gateway stamp. X-Axle-Persona is caller-supplied
      // and is left unset when two sessions call at once, so a missing stamp records
      // no persona and no session and the later wake goes to triage.
      const sessionHeader = String(req?.headers?.['x-axle-session'] || '').trim();
      if (sessionHeader && !admitted) {
        throw new HttpError(400, 'x-axle-session requires the gateway filing persona');
      }
      const session = admitted ? filingSessionForPersona(sessionHeader, admitted) : '';
      const out = await spokeIssueReady().file({
        slug: params.slug,
        persona: admitted || claimed || null,
        title: body?.title,
        body: body?.body,
        repo: body?.repo || query.get('repo'),
        principal,
        session,
      });
      if (issueWatcher) {
        await issueWatcher.safeRecordFiled({
          repo: out.repo,
          number: out.number,
          principal: { ...principal, persona: admitted },
          requestId: out.requestId || '',
          gatewaySlug: admitted ? params.slug : '',
          session,
        });
      }
      return {
        status: 201,
        body: out,
      };
    },
  );
  addSpokeGithubRoute('GET', '/api/tenants/:slug/hub-issue', async ({ params }) => {
    return spokeIssueReady().status({ slug: params.slug });
  });
  addSpokeGithubRoute('GET', '/api/tenants/:slug/hub-repo/repos', async ({ params }) => {
    return spokeIssueReady().listRepos({ slug: params.slug });
  });
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/tree',
    async ({ principal, params, query }) => {
      return spokeIssueReady().tree({
        slug: params.slug,
        path: query.get('path'),
        ref: query.get('ref'),
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/file',
    async ({ principal, params, query }) => {
      return spokeIssueReady().readFile({
        slug: params.slug,
        path: query.get('path'),
        ref: query.get('ref'),
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/search',
    async ({ principal, params, query }) => {
      return spokeIssueReady().search({
        slug: params.slug,
        q: query.get('q'),
        page: query.get('page'),
        perPage: query.get('per_page'),
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/issues',
    async ({ principal, params, query }) => {
      if (query.has('cursor')) {
        throw new HttpError(
          400,
          'spoke issue lists use page and per_page; cursor is not supported',
        );
      }
      return spokeIssueReady().issues({
        slug: params.slug,
        state: query.get('state'),
        page: query.get('page'),
        perPage: query.get('per_page'),
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/issues/:number/comments',
    async ({ principal, params, query }) => {
      return spokeIssueReady().comments({
        slug: params.slug,
        number: params.number,
        page: query.get('page'),
        perPage: query.get('per_page'),
        repo: query.get('repo'),
        principal,
      });
    },
  );
  const productDecisionsReady = () => {
    if (!productDecisions) throw new HttpError(503, 'product issue decisions are not configured');
    return productDecisions;
  };
  const guardIssueOwnershipRoute = (principal, slug) => {
    if (!SLUG_RE.test(slug) && slug !== 'hub') throw new HttpError(400, 'invalid tenant slug');
    if (principal.kind === 'mcp-planka') {
      if (principal.slug !== slug) {
        throw new HttpError(403, 'mcp-planka X-Axle-Tenant does not match route tenant slug');
      }
      return;
    }
    if (principal.kind === 'hub') return;
    if (principal.kind === 'tenant') {
      if (principal.slug !== slug) throw new HttpError(403, 'tenant scope mismatch');
      return;
    }
    if (principal.kind === 'hub-agent' && hasScope(principal, 'runners:create')) return;
    throw new HttpError(403, 'caller is not authorized for issue ownership coordination');
  };
  const issueOwnershipReady = () => {
    if (!issueOwnership) {
      throw new HttpError(
        503,
        'issue ownership guard is not enabled on Control API; failing closed',
        { code: 'issue_ownership_unavailable', hold: true },
      );
    }
    return issueOwnership;
  };
  const resolveSpokeOwnershipPrincipal = (principal, req) => {
    if (principal.kind !== 'tenant') return principal;
    const rawPersona = String(req?.headers?.['x-axle-persona'] || '')
      .trim()
      .toLowerCase();
    const rawAgent = String(req?.headers?.['x-axle-agent'] || '')
      .trim()
      .toLowerCase();
    const trustedAgent = admittedAgent(rawAgent) || principal.admittedAgent || '';
    if (rawAgent && !trustedAgent) {
      throw new HttpError(403, 'invalid gateway X-Axle-Agent header', {
        code: 'issue_ownership_denied',
        hold: true,
      });
    }
    if (rawPersona && (!trustedAgent || rawPersona !== trustedAgent)) {
      throw new HttpError(
        403,
        'tenant X-Axle-Persona must match gateway-stamped X-Axle-Agent; failing closed',
        { code: 'issue_ownership_denied', hold: true },
      );
    }
    // Bind spoke ownership identity strictly to gateway-stamped X-Axle-Agent (never caller X-Axle-Persona).
    return { ...principal, persona: trustedAgent };
  };
  const resolveOwnershipCaller = (principal, slug, body) => {
    const derived = ownerIdentityForPrincipal(principal);
    if (
      principal.kind === 'hub' &&
      typeof body?.expectedOwner === 'string' &&
      body.expectedOwner.trim()
    ) {
      return body.expectedOwner.trim().toLowerCase();
    }
    if (derived) return derived;
    return slug ? `tenant:${slug}` : '';
  };
  r.add(
    'POST',
    '/api/tenants/:slug/issue-ownership/reserve',
    async ({ principal, params, body, req }) => {
      guardIssueOwnershipRoute(principal, params.slug);
      const caller = resolveSpokeOwnershipPrincipal(principal, req);
      const owner = resolveOwnershipCaller(caller, params.slug, body);
      return issueOwnershipReady().reserve({
        slug: params.slug,
        canonicalIssue: body?.canonicalIssue,
        expectedOwner: owner,
        authority: 'verified',
        principal: caller,
        persona: caller.persona || null,
        idempotencyKey:
          typeof body?.idempotencyKey === 'string' && body.idempotencyKey.trim()
            ? body.idempotencyKey.trim()
            : null,
        reservationId:
          typeof body?.reservationId === 'string' && body.reservationId.trim()
            ? body.reservationId.trim()
            : null,
        acceptedAt: body?.acceptedAt ?? null,
        currentCardId: body?.currentCardId ?? null,
        listId: body?.listId ?? null,
        cardName: body?.cardName ?? null,
        cardDescription: body?.cardDescription ?? null,
        boardId: body?.boardId ?? null,
        boardName: body?.boardName ?? null,
        execute: body?.execute === true,
      });
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/issue-ownership/bind-card',
    async ({ principal, params, body, req }) => {
      guardIssueOwnershipRoute(principal, params.slug);
      const caller = resolveSpokeOwnershipPrincipal(principal, req);
      if (!body?.canonicalIssue || !body?.cardId || !Number.isInteger(Number(body?.generation))) {
        throw new HttpError(400, 'canonicalIssue, generation, and cardId are required');
      }
      const expectedOwner =
        caller.kind === 'hub' ? null : resolveOwnershipCaller(caller, params.slug, body);
      await issueOwnershipReady().bindCard(
        params.slug,
        body.canonicalIssue,
        Number(body.generation),
        String(body.cardId),
        { expectedOwner },
      );
      return { ok: true };
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/issue-ownership/handoff',
    async ({ principal, params, body, req }) => {
      guardIssueOwnershipRoute(principal, params.slug);
      const caller = resolveSpokeOwnershipPrincipal(principal, req);
      const owner = resolveOwnershipCaller(caller, params.slug, body);
      const targetPersona =
        typeof body?.targetPersona === 'string' && body.targetPersona.trim()
          ? body.targetPersona.trim().toLowerCase()
          : '';
      if (targetPersona && !PERSONA_RE.test(targetPersona)) {
        throw new HttpError(400, 'invalid targetPersona');
      }
      const targetOwner =
        typeof body?.targetOwner === 'string' && body.targetOwner.trim()
          ? body.targetOwner.trim().toLowerCase()
          : targetPersona
            ? params.slug === 'hub'
              ? `hub-agent:${targetPersona}`
              : `tenant:${params.slug}/${targetPersona}`
            : null;
      return issueOwnershipReady().authorizeHandoff({
        slug: params.slug,
        canonicalIssue: body?.canonicalIssue,
        cardId: body?.cardId,
        principal: caller,
        expectedOwner: owner,
        authority: 'verified',
        targetOwner,
        handoffId: body?.handoffId ?? null,
        persona: caller.persona || null,
        boardId: body?.boardId ?? null,
        boardName: body?.boardName ?? null,
        acceptedAt: body?.acceptedAt ?? null,
      });
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/issue-ownership/release',
    async ({ principal, params, body, req }) => {
      guardIssueOwnershipRoute(principal, params.slug);
      const caller = resolveSpokeOwnershipPrincipal(principal, req);
      if (!body?.canonicalIssue || !Number.isInteger(Number(body?.generation))) {
        throw new HttpError(400, 'canonicalIssue and generation are required');
      }
      const expectedOwner =
        caller.kind === 'hub' ? null : resolveOwnershipCaller(caller, params.slug, body);
      await issueOwnershipReady().release(
        params.slug,
        body.canonicalIssue,
        Number(body.generation),
        { expectedOwner },
      );
      return { ok: true };
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/issue-ownership/verify',
    async ({ principal, params, body, req }) => {
      guardIssueOwnershipRoute(principal, params.slug);
      const caller = resolveSpokeOwnershipPrincipal(principal, req);
      const owner = resolveOwnershipCaller(caller, params.slug, body);
      return issueOwnershipReady().verifyIssueOwnership({
        slug: params.slug,
        canonicalIssue: body?.canonicalIssue,
        expectedOwner: owner,
        authority: 'verified',
        principal: caller,
        persona: caller.persona || null,
        boardId: body?.boardId ?? null,
        boardName: body?.boardName ?? null,
        currentCardId: body?.currentCardId ?? null,
        allowPullNumbers: Array.isArray(body?.allowPullNumbers) ? body.allowPullNumbers : [],
        acceptedAt: body?.acceptedAt ?? null,
        idempotencyKey: body?.idempotencyKey ?? null,
      });
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/hub-issue/:number/decision',
    async ({ principal, params, body, req }) => {
      requireTenantScope(principal, params.slug);
      return productDecisionsReady().decide({
        slug: params.slug,
        number: params.number,
        body,
        idempotencyKey: req?.headers?.['idempotency-key'] || '',
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/issues/:number',
    async ({ principal, params, query }) => {
      return spokeIssueReady().issue({
        slug: params.slug,
        number: params.number,
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/pulls',
    async ({ principal, params, query }) => {
      return spokeIssueReady().pulls({
        slug: params.slug,
        repo: query.get('repo'),
        state: query.get('state'),
        page: query.get('page'),
        perPage: query.get('per_page'),
        head: query.get('head'),
        base: query.get('base'),
        sort: query.get('sort'),
        direction: query.get('direction'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/pulls/:number/diff',
    async ({ principal, params, query }) => {
      return spokeIssueReady().pullDiff({
        slug: params.slug,
        number: params.number,
        repo: query.get('repo'),
        headSha: query.get('headSha') || query.get('sha') || undefined,
        page: query.get('page') ?? undefined,
        offset: query.get('offset') ?? undefined,
        limit: query.get('limit') ?? undefined,
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/pulls/:number/files',
    async ({ principal, params, query }) => {
      return spokeIssueReady().pullFiles({
        slug: params.slug,
        number: params.number,
        repo: query.get('repo'),
        headSha: query.get('headSha') || query.get('sha') || undefined,
        page: query.get('page') ?? undefined,
        perPage: query.get('per_page') ?? undefined,
        patchOffset: query.get('patchOffset') ?? undefined,
        patchLimit: query.get('patchLimit') ?? undefined,
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/pulls/:number',
    async ({ principal, params, query }) => {
      return spokeIssueReady().pull({
        slug: params.slug,
        number: params.number,
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'GET',
    '/api/tenants/:slug/hub-repo/comments/:id',
    async ({ principal, params, query }) => {
      return spokeIssueReady().comment({
        slug: params.slug,
        id: params.id,
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/issues/:number/comments',
    async ({ principal, params, body, query }) => {
      const out = await spokeIssueReady().createComment({
        slug: params.slug,
        number: params.number,
        body: body?.body,
        repo: body?.repo || query.get('repo'),
        persona: principal.persona || null,
        principal,
      });
      return { status: 201, body: out };
    },
  );
  addSpokeGithubRoute(
    'PATCH',
    '/api/tenants/:slug/hub-repo/comments/:id',
    async ({ principal, params, body, query }) => {
      return spokeIssueReady().updateComment({
        slug: params.slug,
        id: params.id,
        body: body?.body,
        repo: body?.repo || query.get('repo'),
        persona: principal.persona || null,
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'DELETE',
    '/api/tenants/:slug/hub-repo/comments/:id',
    async ({ principal, params, query }) => {
      return spokeIssueReady().deleteComment({
        slug: params.slug,
        id: params.id,
        repo: query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/issues/:number/labels',
    async ({ principal, params, body, query }) => {
      return spokeIssueReady().setLabels({
        slug: params.slug,
        number: params.number,
        add: body?.add,
        remove: body?.remove,
        repo: body?.repo || query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/pulls/:number/draft',
    async ({ principal, params, body, query }) => {
      return spokeIssueReady().setDraft({
        slug: params.slug,
        number: params.number,
        draft: true,
        repo: body?.repo || query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/pulls/:number/ready',
    async ({ principal, params, body, query }) => {
      return spokeIssueReady().setDraft({
        slug: params.slug,
        number: params.number,
        draft: false,
        repo: body?.repo || query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/pulls/:number/reviews',
    async ({ principal, params, body, query }) => {
      const out = await spokeIssueReady().submitReview({
        slug: params.slug,
        number: params.number,
        event: body?.event,
        body: body?.body,
        repo: body?.repo || query.get('repo'),
        persona: principal.persona || null,
        principal,
      });
      return { status: 201, body: out };
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/issues/:number/state',
    async ({ principal, params, body, query }) => {
      return spokeIssueReady().setIssueState({
        slug: params.slug,
        number: params.number,
        state: body?.state,
        repo: body?.repo || query.get('repo'),
        principal,
      });
    },
  );
  addSpokeGithubRoute(
    'POST',
    '/api/tenants/:slug/hub-repo/pulls/:number/state',
    async ({ principal, params, body, query }) => {
      return spokeIssueReady().setPullState({
        slug: params.slug,
        number: params.number,
        state: body?.state,
        repo: body?.repo || query.get('repo'),
        principal,
      });
    },
  );
  // Hub Firecrawl (card FIRECRAWL-HUB). Off unless FIRECRAWL_ENABLED and FIRECRAWL_URL.
  // The slug in the path is the spoke the call is metered to. A tenant token only
  // reaches its own slug. Public pages may be cached; auth material is not.
  const firecrawlReady = () => {
    if (!firecrawl) throw new HttpError(503, 'Firecrawl is not configured');
    return firecrawl;
  };
  const webCall =
    (tool) =>
    async ({ principal, params, body, req }) => {
      requireTenantScope(principal, params.slug);
      await tenants.mustExist(params.slug);
      const args = tool === 'web_crawl_status' ? { id: params.id } : body || {};
      return firecrawlReady().handle({
        tool,
        slug: params.slug,
        args,
        principal,
        persona: spokeWebPersona(req?.headers?.['x-axle-persona'] || principal?.persona),
      });
    };
  r.add('POST', '/api/tenants/:slug/web/scrape', webCall('web_scrape'));
  r.add('POST', '/api/tenants/:slug/web/map', webCall('web_map'));
  r.add('POST', '/api/tenants/:slug/web/crawl', webCall('web_crawl'));
  r.add('GET', '/api/tenants/:slug/web/crawl/:id', webCall('web_crawl_status'));
  r.add('POST', '/api/tenants/:slug/web/extract', webCall('web_extract'));
  r.add('POST', '/api/tenants/:slug/web/schedules', webCall('web_crawl_schedule'));
  r.add('GET', '/api/tenants/:slug/web/schedules', async ({ principal, params }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    return firecrawlReady().listSchedules(params.slug);
  });
  r.add('GET', '/api/tenants/:slug/web/references', async ({ principal, params }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    return firecrawlReady().listReferences(params.slug);
  });
  r.add('GET', '/api/tenants/:slug/web/references/:id', async ({ principal, params }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    return firecrawlReady().getReference(params.slug, params.id);
  });
  r.add('GET', '/api/tenants/:slug/web/usage', webCall('web_usage'));
  // Runtime specialists. The tenant token reads. Writes require persona main (or the hub token).
  // The spoke admin approves a proposal. The sidecar projects active rows; this route does not
  // edit the gateway itself.
  const specialistsReady = () => {
    if (!specialists)
      throw new HttpError(503, 'specialists are not configured on this Control API');
    return specialists;
  };
  // Sidecar-only, bounded module installation. Agent proxies carry a persona and cannot call it.
  r.add(
    'POST',
    '/api/tenants/:slug/module-specialists/site',
    async ({ principal, params, body }) => {
      if (principal.kind !== 'tenant' || principal.slug !== params.slug || principal.persona) {
        throw new HttpError(403, 'sidecar tenant principal required');
      }
      await tenants.mustExist(params.slug);
      return specialistsReady().ensureSiteSeat(params.slug, body, principal);
    },
  );
  r.add('GET', '/api/tenants/:slug/specialists', async ({ principal, params, query }) => {
    assertSpecialistReader(principal, params.slug);
    await tenants.mustExist(params.slug);
    return specialistsReady().list(params.slug, { status: query.get('status') || undefined });
  });
  r.add('GET', '/api/tenants/:slug/specialists/:id', async ({ principal, params }) => {
    assertSpecialistReader(principal, params.slug);
    await tenants.mustExist(params.slug);
    return specialistsReady().get(params.slug, params.id);
  });
  r.add('POST', '/api/tenants/:slug/specialists', async ({ principal, params, body }) => {
    assertSpecialistWriter(principal, params.slug);
    await tenants.mustExist(params.slug);
    return { status: 201, body: await specialistsReady().create(params.slug, body, principal) };
  });
  r.add('POST', '/api/tenants/:slug/specialists/:id', async ({ principal, params, body }) => {
    assertSpecialistWriter(principal, params.slug);
    await tenants.mustExist(params.slug);
    return specialistsReady().update(params.slug, params.id, body, principal);
  });
  r.add('POST', '/api/tenants/:slug/specialists/:id/retire', async ({ principal, params }) => {
    assertSpecialistWriter(principal, params.slug);
    await tenants.mustExist(params.slug);
    return specialistsReady().retire(params.slug, params.id, principal);
  });
  r.add(
    'POST',
    '/api/tenants/:slug/specialists/:id/decision',
    async ({ principal, params, body }) => {
      await tenants.mustExist(params.slug);
      return specialistsReady().decide(params.slug, params.id, body, principal);
    },
  );
  // Seat Planka identity (D13): humans only. Agents, tenant tokens and the hub token are refused in the handler.
  r.add(
    'POST',
    '/api/tenants/:slug/specialists/:id/planka-seat',
    async ({ principal, params, body }) => {
      if (principal?.kind !== 'human')
        throw new HttpError(403, 'a seat Planka identity is operated by a person, not an agent');
      await tenants.mustExist(params.slug);
      return specialistsReady().plankaSeatAction(params.slug, params.id, body, principal);
    },
  );
  // site-publish tenant-user approval: re-run the verification after the end user answered (sitepublish.js).
  r.add('POST', '/api/tenants/:slug/requests/:id/verify', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'requests:create');
    await tenants.mustExist(params.slug);
    const existing = await requests.get(params.id);
    if (!existing || existing.slug !== params.slug) throw new HttpError(404, 'unknown request');
    return requests.verifyTenantApproval(params.id);
  });
  // site-publish publisher approval through Pulse (plan pulse-website-review 2.3, WR05). The tenant service token
  // calls these for its end user; the user's own fresh ID token is the evidence, verified in requests.js.
  const pulseRoute = async (principal, params) => {
    requireTenantOrScope(principal, params.slug, 'requests:create');
    if (principal.kind !== 'tenant' && principal.kind !== 'hub')
      throw new HttpError(403, 'publisher approval is relayed by the tenant service token');
    await tenants.mustExist(params.slug);
    const existing = await requests.get(params.id);
    if (!existing || existing.slug !== params.slug) throw new HttpError(404, 'unknown request');
    return { confirmations, devBuild: siteDevBuild, actor: actorOf(principal) };
  };
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-confirmation',
    async ({ principal, params }) =>
      requests.publisherConfirmation(params.id, await pulseRoute(principal, params)),
  );
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-approve',
    async ({ principal, params, body }) =>
      requests.publisherDecision(params.id, 'approve', body, await pulseRoute(principal, params)),
  );
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-reject',
    async ({ principal, params, body }) =>
      requests.publisherDecision(params.id, 'reject', body, await pulseRoute(principal, params)),
  );
  // Withdraw a waiting request (RO01): same publisher step-up, bound to the request, never to a dev build.
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-withdraw-confirmation',
    async ({ principal, params }) =>
      requests.publisherWithdrawConfirmation(params.id, await pulseRoute(principal, params)),
  );
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-withdraw',
    async ({ principal, params, body }) =>
      requests.publisherWithdraw(params.id, body, await pulseRoute(principal, params)),
  );
  // Cancel from Pulse: the tenant service token relays; the ID token is the person. The path slug must
  // match the request row (pulseRoute). A slug in the body is ignored.
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-cancel-confirmation',
    async ({ principal, params }) =>
      requests.publisherCancelConfirmation(params.id, await pulseRoute(principal, params)),
  );
  r.add(
    'POST',
    '/api/tenants/:slug/requests/:id/publisher-cancel',
    async ({ principal, params, body }) =>
      requests.publisherCancel(params.id, body, await pulseRoute(principal, params)),
  );
  // Deterministic promote-current-dev (sitepromote.js). `{action:'start'}` returns the exact-SHA promotion
  // pull request at once (no check wait). `{action:'continue'}` checks the merge gate once: a green gate merges
  // that sha and files one needs-human site-publish; red, pending, draft or a missing non-author approval leaves
  // the pull request open. The body-less call of current callers still runs start and the inline wait. `{sha}`
  // with no action stays the preview-sha path: one pull request, no merge, no site-publish. The relayed tenant
  // token is the requester of record only: the filed publish is never approved here.
  r.add('POST', '/api/tenants/:slug/site-promote', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'requests:create');
    if (principal.kind !== 'tenant' && principal.kind !== 'hub')
      throw new HttpError(403, 'promote is relayed by the tenant service token');
    await tenants.mustExist(params.slug);
    if (!sitePromote) throw new HttpError(503, 'promote-current-dev is not configured');
    const actor = actorOf(principal);
    const bodyObj = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
    if (bodyObj?.action === 'start') return sitePromote.start(params.slug, { actor, principal });
    if (bodyObj?.action === 'continue') {
      return sitePromote.continue(params.slug, {
        actor,
        principal,
        sha: bodyObj.sha || null,
        pr: bodyObj.pr ?? bodyObj.pullRequest ?? null,
      });
    }
    // `{sha}`: open a pull request from exactly that preview commit into main and stop (no merge, no publish).
    // No action: promote-current-dev (start, then the inline gate wait) as before.
    const sha = bodyObj ? bodyObj.sha : undefined;
    return sitePromote.promote(params.slug, { sha, actor, principal });
  });
  r.add('GET', '/api/tenants/:slug/requests', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'requests:read');
    await tenants.mustExist(params.slug);
    return requests.list({ slug: params.slug, ...requestListFilter(query) });
  });
  // Tenant-scoped detail and comments aliases so spoke agents reaching Control API through
  // the sidecar loopback proxy (/api/tenants/:slug/requests/...) can read hub comments and reply.
  r.add('GET', '/api/tenants/:slug/requests/:id', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'requests:read');
    await tenants.mustExist(params.slug);
    const req = await requests.get(params.id);
    if (!req || req.slug !== params.slug) throw new HttpError(404, 'unknown request');
    return req;
  });
  r.add('GET', '/api/tenants/:slug/requests/:id/comments', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'requests:read');
    await tenants.mustExist(params.slug);
    const req = await requests.get(params.id);
    if (!req || req.slug !== params.slug) throw new HttpError(404, 'unknown request');
    return requests.listComments(params.id, principal);
  });
  r.add('POST', '/api/tenants/:slug/requests/:id/comments', async ({ principal, params, body }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    const req = await requests.get(params.id);
    if (!req || req.slug !== params.slug) throw new HttpError(404, 'unknown request');
    return { status: 201, body: await requests.addComment(params.id, principal, body || {}) };
  });
  r.add('GET', '/api/requests', async ({ principal, query }) => {
    requireScope(principal, 'requests:read');
    return requests.list(requestListFilter(query));
  });
  r.add('GET', '/api/requests/:id', async ({ principal, params }) => {
    const req = await requests.get(params.id);
    if (!req) throw new HttpError(404, 'unknown request');
    requireTenantOrScope(principal, req.slug, 'requests:read');
    return req;
  });
  // Comment list. Same read audience as the request, plus a spoke-admin of the owning tenant
  // (that role has no requests:read). Bodies are omitted from the list endpoints.
  r.add('GET', '/api/requests/:id/comments', async ({ principal, params }) =>
    requests.listComments(params.id, principal),
  );
  // Revision before a compare-and-set decision. A human hub-admin reads it before approve,
  // reject, close, or applied. A hub agent reads it before closing a support request.
  // Not a decision. Spoke agents and spoke users are refused.
  r.add('GET', '/api/requests/:id/preview', async ({ principal, params }) => {
    const human =
      principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (!human && principal.kind !== 'hub-agent') {
      throw new HttpError(
        403,
        'request preview is only for a human hub-admin bound to hub, or a hub agent',
      );
    }
    if (human) requireScope(principal, 'requests:read');
    return requests.preview(params.id);
  });
  // A human approve or reject must present a one-use confirmation bound to this request.
  // Hub-agent and hub-token callers are unchanged. A body boolean is not a confirmation.
  // channel mcp is the non-browser path for a human hub-admin bound to hub: the verified
  // access token is the person, and approve/reject compare-and-set the previewed revision.
  // It does not accept a confirmation in the browser and it does not mint one.
  const consumeHumanConfirmation = async (principal, requestId, action, body) => {
    if (body?.channel === 'mcp') {
      if (
        principal.kind !== 'human' ||
        principal.role !== 'hub-admin' ||
        principal.binding !== 'hub'
      ) {
        throw new HttpError(403, 'mcp channel is only for a human hub-admin bound to hub');
      }
      return;
    }
    const confirmationId = body?.confirmationId;
    if (principal.kind !== 'human') return;
    const request = await requests.get(requestId);
    if (!request) throw new HttpError(404, 'unknown request');
    if (!confirmationId) {
      const created = confirmations.create({
        subject: principal.subject,
        action,
        payloadHash: requestPayloadHash(request),
        resource: `request:${request.id}`,
      });
      throw new HttpError(403, 'confirmation required', {
        confirmationId: created.id,
        confirmationUrl: created.confirmationUrl,
      });
    }
    try {
      confirmations.consume({
        id: confirmationId,
        subject: principal.subject,
        action,
        payloadHash: requestPayloadHash(request),
        resource: `request:${request.id}`,
      });
    } catch (err) {
      throw new HttpError(err.status || 403, err.message);
    }
  };
  r.add('POST', '/api/confirmations', async ({ principal, body }) => {
    if (principal.kind !== 'human')
      throw new HttpError(403, 'a confirmation is issued to the signed-in operator');
    if (body?.action === VALUE_ACTION) {
      // Secret entry: the name rules run first (secrets.js previewValueWrite), so a refused name never gets a
      // confirmation. Bound to the person (sub), the action and the exact name; never to the value.
      if (!hasScope(principal, 'secrets:write-value'))
        throw new HttpError(403, 'scope secrets:write-value required');
      const name = typeof body?.name === 'string' ? body.name : '';
      if (!name || name.length > 255) throw new HttpError(400, 'name is required');
      const preview = await secretsReady().previewValueWrite(name, principal);
      const created = confirmations.create({
        subject: principal.subject,
        action: VALUE_ACTION,
        payloadHash: valuePayloadHash(name),
        resource: valueResource(name),
      });
      return { ...created, preview };
    }
    if (body?.action === RELEASE_ADOPT_ACTION) {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
        throw new HttpError(403, 'release adoption confirmations require a hub-realm hub-admin');
      }
      const preview = reposReady().previewReleaseAdopt({
        repo: body?.repo,
        workflow: body?.workflow,
        version: body?.version,
        digest: body?.digest,
        downgrade: body?.downgrade === true,
      });
      const created = confirmations.create({
        subject: principal.subject,
        action: RELEASE_ADOPT_ACTION,
        payloadHash: releaseAdoptPayloadHash(preview),
        resource: releaseAdoptResource(preview.repo, preview.version),
      });
      return { ...created, preview };
    }
    if (body?.action === RELEASE_MERGE_ACTION) {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
        throw new HttpError(403, 'release merge confirmations require a hub-realm hub-admin');
      }
      const preview = await reposReady().previewReleaseMerge({
        repo: body?.repo,
        number: body?.number,
        sha: body?.sha,
      });
      const created = confirmations.create({
        subject: principal.subject,
        action: RELEASE_MERGE_ACTION,
        payloadHash: releaseMergePayloadHash(preview),
        resource: releaseMergeResource(preview.repo, preview.number),
      });
      return { ...created, preview };
    }
    if (body?.action === RELEASE_AUTO_UPDATE_ACTION) {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
        throw new HttpError(403, 'release auto-update confirmations require a hub-realm hub-admin');
      }
      if (!releaseAutoUpdate) {
        throw new HttpError(503, 'release auto-update settings not configured');
      }
      const preview = await releaseAutoUpdate.previewChange({
        mode: body?.mode,
        autoMerge: body?.autoMerge,
      });
      const created = confirmations.create({
        subject: principal.subject,
        action: RELEASE_AUTO_UPDATE_ACTION,
        payloadHash: releaseAutoUpdatePayloadHash(preview),
        resource: releaseAutoUpdateResource(hubSlug),
      });
      return { ...created, preview };
    }
    requireScope(principal, 'requests:approve');
    const action = body?.action;
    if (
      action !== 'request.approve' &&
      action !== 'request.reject' &&
      action !== 'request.close' &&
      action !== 'request.applied'
    )
      throw new HttpError(
        400,
        `action must be request.approve, request.reject, request.close, request.applied or ${VALUE_ACTION}`,
      );
    const request = await requests.get(body?.requestId);
    if (!request) throw new HttpError(404, 'unknown request');
    return confirmations.create({
      subject: principal.subject,
      action,
      payloadHash: requestPayloadHash(request),
      resource: `request:${request.id}`,
    });
  });
  r.add('POST', '/api/confirmations/:id/accept', async ({ principal, params, req }) => {
    if (principal.kind !== 'human')
      throw new HttpError(403, 'a confirmation is accepted by the signed-in operator');
    // A secret-entry confirmation is accepted with secrets:write-value (a spoke-admin holds no requests:approve);
    // every other confirmation as before. accept() still checks that it is this person's confirmation.
    if (confirmations.get(params.id)?.action === VALUE_ACTION) {
      if (!hasScope(principal, 'secrets:write-value'))
        throw new HttpError(403, 'scope secrets:write-value required');
    } else {
      requireScope(principal, 'requests:approve');
    }
    const origin = req.headers.origin;
    if (origin) {
      let host;
      try {
        host = new URL(origin).host;
      } catch {
        host = '';
      }
      if (host !== req.headers.host)
        throw new HttpError(403, 'confirmation must be accepted from this host');
    }
    try {
      return confirmations.accept({ id: params.id, subject: principal.subject });
    } catch (err) {
      throw new HttpError(err.status || 403, err.message);
    }
  });
  r.add('POST', '/api/requests/:id/approve', async ({ principal, params, body }) => {
    requireScope(principal, 'requests:approve');
    await consumeHumanConfirmation(principal, params.id, 'request.approve', body);
    return requests.approve(params.id, principal, body);
  });
  // Reject matches approve's authority for a human principal (requests:approve, hub binding). The hub token
  // keeps its existing path. A hub-agent persona is not added on requests:approve: that scope on an agent token
  // is still only the delegated approve path. One narrow exception (P1d): the support role triages its own lane,
  // so a hub-agent holding requests:triage may refuse a `support` request, and only that kind, with a note.
  r.add('POST', '/api/requests/:id/reject', async ({ principal, params, body }) => {
    if (principal.kind === 'hub-agent') {
      requireScope(principal, 'requests:triage');
      const req = await requests.get(params.id);
      if (!req) throw new HttpError(404, 'unknown request');
      if (req.kind !== 'support')
        throw new HttpError(
          403,
          'a hub-agent with requests:triage may reject support requests only',
        );
      const note = String(body?.note || '').trim();
      if (note.length < 10)
        throw new HttpError(400, 'a triage rejection needs a note of at least 10 characters');
      return requests.transition(params.id, 'rejected', principal, note);
    }
    requireScope(principal, 'requests:approve');
    await consumeHumanConfirmation(principal, params.id, 'request.reject', body);
    return requests.reject(params.id, principal, body);
  });
  // Close is not a refusal. Hub-admin (browser confirmation, or channel mcp compare-and-set), the hub
  // token, or a hub agent closing a support request (compare-and-set, no browser confirmation).
  // A tenant token and a spoke user are refused. A rejected row can be relabeled closed once.
  r.add('POST', '/api/requests/:id/close', async ({ principal, params, body }) => {
    if (principal.kind === 'tenant' || principal.kind === 'runner')
      throw new HttpError(403, 'closing a request is not a spoke action');
    if (principal.kind === 'hub-agent') {
      const existing = await requests.get(params.id);
      if (!existing) throw new HttpError(404, 'unknown request');
      if (existing.kind !== 'support')
        throw new HttpError(403, 'a hub agent may close support requests only');
      return requests.close(params.id, principal, body);
    }
    requireScope(principal, 'requests:approve');
    await consumeHumanConfirmation(principal, params.id, 'request.close', body);
    return requests.close(params.id, principal, body);
  });
  // Append-only comment. Not a decision: no confirmation, no preview hash, and the requests
  // row (status, decision, payloadHash, updatedAt) is not written. Hub-admin, hub agent, or hub token.
  r.add('POST', '/api/requests/:id/comments', async ({ principal, params, body }) => {
    return { status: 201, body: await requests.addComment(params.id, principal, body || {}) };
  });
  // Cancel a pending publish. Not reject, and not requests:approve. Tenant is the request row.
  r.add('POST', '/api/requests/:id/cancel', async ({ principal, params, body }) => {
    const existing = await requests.get(params.id);
    if (!existing) throw new HttpError(404, 'unknown request');
    authorizeDirectCancel(principal, existing);
    return requests.cancel(params.id, principal, { reason: body?.reason });
  });
  // Support parks a request for a human. Applied stays hub-only: it records that the work was done.
  r.add('POST', '/api/requests/:id/needs-human', async ({ principal, params, body }) => {
    if (principal.kind === 'hub-agent') requireScope(principal, 'requests:triage');
    else requireHub(principal);
    return requests.transition(params.id, 'needs-human', principal, body.note || '');
  });
  r.add('POST', '/api/requests/:id/applied', async ({ principal, params, body }) => {
    // A hub agent may mark kind support applied (evidence note, compare-and-set). That is checked before
    // channel mcp so an agent body that also says channel mcp does not fall through to the human path.
    // The seat-activation executor is unchanged. Every other hub-agent applied call stays hub-token only.
    if (principal.kind === 'hub-agent') {
      const existing = await requests.get(params.id);
      if (existing?.kind === 'support')
        return requests.markAppliedByHubAgent(params.id, principal, body);
      // Unknown id and every non-support kind stay the old hub-token refusal, including a missing row.
      const executor = existing?.kind === 'seat-activation' ? existing.application?.executor : null;
      if (!executor || executor !== principal.persona)
        throw new HttpError(403, 'hub token required');
      return requests.transition(params.id, 'applied', principal, body.note || '');
    }
    // Hub-admin MCP channel (requests_applied): the same audience as an MCP approve/reject (a human hub-admin bound to
    // hub, requests:approve, no browser confirmation, compare-and-set on the preview). Only kinds with no automated
    // application path; markAppliedByHubAdmin refuses the rest. The hub token below is unchanged, and any other
    // human is refused by requireHumanRoute before this handler runs.
    if (body?.channel === 'mcp') {
      requireScope(principal, 'requests:approve');
      await consumeHumanConfirmation(principal, params.id, 'request.applied', body);
      return requests.markAppliedByHubAdmin(params.id, principal, body);
    }
    requireHub(principal);
    return requests.transition(params.id, 'applied', principal, body.note || '');
  });

  // ---- site review: the tenant website read model (docs/plan/pulse-website-review-plan.md 2.2, sitereview.js) ----
  const siteReview = async (principal, slug) => {
    requireTenantOrScope(principal, slug, 'requests:read');
    if (!sitereview?.enabled)
      throw new HttpError(
        503,
        'site review is not configured (GCP project and SITE_BUCKET_TEMPLATE)',
      );
    await tenants.mustExist(slug);
    return sitereview;
  };
  r.add('GET', '/api/tenants/:slug/site-review', async ({ principal, params }) =>
    (await siteReview(principal, params.slug)).status(params.slug),
  );
  r.add('GET', '/api/tenants/:slug/site-review/inventory', async ({ principal, params, query }) =>
    (await siteReview(principal, params.slug)).inventory(params.slug, {
      groups: query.get('groups') || '',
    }),
  );
  r.add('GET', '/api/tenants/:slug/site-review/history', async ({ principal, params, query }) =>
    (await siteReview(principal, params.slug)).history(params.slug, {
      env: query.get('env') || '',
      route: query.get('route') || '',
      limit: Number(query.get('limit')) || 100,
    }),
  );
  r.add('GET', '/api/tenants/:slug/site-review/compare', async ({ principal, params, query }) =>
    (await siteReview(principal, params.slug)).compare(
      params.slug,
      query.get('a') || '',
      query.get('b') || '',
    ),
  );
  // ---- site render: a screenshot of one tenant page through that tenant's gateway browser (siterender.js) ----
  r.add('GET', '/api/tenants/:slug/site-render', async ({ principal, params, query }) => {
    // Same-tenant read. A tenant token (spoke personas through the sidecar loopback proxy, which
    // forwards x-axle-persona) renders its own site. Hub personas and humans with requests:read
    // read any tenant. Testbed observers holding testbed:verify may also read on testbed hubs.
    const testbedObserver =
      principal.kind === 'observer' &&
      principal.binding === 'hub' &&
      effectiveTestbedVerifyEnabled &&
      hasScope(principal, 'testbed:verify');
    if (!testbedObserver) {
      requireTenantOrScope(principal, params.slug, 'requests:read');
    }
    if (!siterender?.enabled)
      throw new HttpError(
        503,
        'site render is not configured (SIDECAR_URL_TEMPLATE and SITE_DEV_URL_TEMPLATE)',
      );
    await tenants.mustExist(params.slug);
    return siterender.render(
      params.slug,
      {
        env: query.get('env') || 'dev',
        path: query.get('path') || '/',
        width: query.get('width') || '',
        height: query.get('height') || '',
        fullPage: query.get('fullPage') || '',
      },
      { actor: actorOf(principal) },
    );
  });

  // ---- Pulse render (MS11): a hub admin's signed-in view of any tenant's Pulse, through a one-time ticket ----
  r.add('GET', '/api/tenants/:slug/pulse-render', async ({ principal, params, query }) => {
    // The hub token, a hub-realm hub-admin human, or a testbed observer holding testbed:verify.
    // Tenant tokens, hub agents and runners are refused: the ticket opens a Pulse viewer session.
    const humanAdmin =
      principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    const testbedObserver =
      principal.kind === 'observer' &&
      principal.binding === 'hub' &&
      effectiveTestbedVerifyEnabled &&
      hasScope(principal, 'testbed:verify');
    if (principal.kind !== 'hub' && !humanAdmin && !testbedObserver)
      throw new HttpError(403, 'pulse render is for a hub admin (hub realm) or the hub token');
    if (!pulserender?.enabled)
      throw new HttpError(
        503,
        'pulse render is not configured (SIDECAR_URL_TEMPLATE and PULSE_URL_TEMPLATE)',
      );
    await tenants.mustExist(params.slug);
    const operator = humanAdmin
      ? String(principal.email || '')
      : testbedObserver
        ? actorOf(principal)
        : 'hub';
    return pulserender.render(
      params.slug,
      {
        path: query.get('path') || '/',
        width: query.get('width') || '',
        height: query.get('height') || '',
        fullPage: query.get('fullPage') || '',
      },
      { actor: actorOf(principal), operator },
    );
  });

  // ---- Tenant-scoped Pulse dashboard render & PR preview (PL F7 / Q6, pulserender.js) ----
  // Admits a tenant token for its own slug or the hub token (`requireTenantScope`). Refuses
  // another tenant's token, hub agents, runners, and humans (403). Uses a strictly read-only
  // service identity (`role: 'viewer'`, `viewerOnly: true`) scoped to `/dashboards/...` only.
  r.add('GET', '/api/tenants/:slug/dashboards/render', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    if (!pulserender?.enabled) {
      throw new HttpError(
        503,
        'pulse render is not configured (SIDECAR_URL_TEMPLATE and PULSE_URL_TEMPLATE)',
      );
    }
    await tenants.mustExist(params.slug);
    return pulserender.renderTenantDashboard(
      params.slug,
      {
        path: query.get('path') || '',
        width: query.get('width') || '',
        widths: query.get('widths') || '',
        viewports: query.get('viewports') || '',
        height: query.get('height') || '',
        fullPage: query.get('fullPage') || '',
      },
      { actor: actorOf(principal) },
    );
  });

  r.add('GET', '/api/tenants/:slug/dashboards/preview', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    if (!pulserender?.enabled) {
      throw new HttpError(
        503,
        'pulse render is not configured (SIDECAR_URL_TEMPLATE and PULSE_URL_TEMPLATE)',
      );
    }
    await tenants.mustExist(params.slug);
    return pulserender.previewTenantDashboard(
      params.slug,
      {
        path: query.get('path') || '',
        pr: query.get('pr') || '',
        sha: query.get('sha') || '',
        theme: query.get('theme') || '',
        width: query.get('width') || '',
        widths: query.get('widths') || '',
        viewports: query.get('viewports') || '',
        height: query.get('height') || '',
        fullPage: query.get('fullPage') || '',
      },
      { actor: actorOf(principal) },
    );
  });

  // ---- Governed same-tenant pulse.dataset.v1 manifest read & preview-build (#2418) ----
  // Admits only the tenant's own token or the hub token (`requireTenantScope`). Strictly
  // read-only / preview-only: never branches, pushes, merges to `main`, or publishes.
  const tenantDatasetsReady = () => {
    if (!tenantDatasets) throw new HttpError(503, 'dataset manifest reads are not configured');
    return tenantDatasets;
  };
  r.add('GET', '/api/tenants/:slug/datasets', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const svc = tenantDatasetsReady();
    await tenants.mustExist(params.slug);
    if (query.get('repo')) {
      throw new HttpError(
        400,
        'datasets reads the tenant content repository only; do not pass repo',
      );
    }
    return svc.list({ slug: params.slug, actor: actorOf(principal) });
  });
  // Static /preview registered before /:name so preview routes match statically.
  r.add('GET', '/api/tenants/:slug/datasets/preview', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const svc = tenantDatasetsReady();
    await tenants.mustExist(params.slug);
    if (query.get('repo')) {
      throw new HttpError(
        400,
        'datasets reads the tenant content repository only; do not pass repo',
      );
    }
    return svc.previewFromRef({
      slug: params.slug,
      name: query.get('name') || '',
      path: query.get('path') || '',
      pr: query.get('pr') || '',
      sha: query.get('sha') || '',
      actor: actorOf(principal),
    });
  });
  r.add(
    'POST',
    '/api/tenants/:slug/datasets/preview',
    async ({ principal, params, query, body }) => {
      requireTenantScope(principal, params.slug);
      const svc = tenantDatasetsReady();
      await tenants.mustExist(params.slug);
      if (query.get('repo')) {
        throw new HttpError(
          400,
          'datasets reads the tenant content repository only; do not pass repo',
        );
      }
      return svc.previewCandidate({
        slug: params.slug,
        body,
        actor: actorOf(principal),
      });
    },
  );
  r.add('GET', '/api/tenants/:slug/datasets/:name', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const svc = tenantDatasetsReady();
    await tenants.mustExist(params.slug);
    if (query.get('repo')) {
      throw new HttpError(
        400,
        'datasets reads the tenant content repository only; do not pass repo',
      );
    }
    return svc.get({
      slug: params.slug,
      name: params.name,
      actor: actorOf(principal),
    });
  });

  // ---- Hub render service (fleet-rendering PRD phase 1, renderservice.js) ----
  // The hub token, hub personas (renders:create, or repos:read which every role has, so tokens minted before the
  // scope existed need no re-issue) and the hub-realm hub-admin (requireHumanRoute). Phase 2 (plan unit P2-1) admits
  // a tenant token on render/diagram only, only for its own slug, and only when that slug is on the RENDER_TENANTS
  // allowlist (chart render.tenants, default empty: the phase-1 behaviour). render/html stays hub-only for tenant
  // tokens (Casey's decision D-B, 2026-11-02) until a named use arrives.
  const renderAllow = new Set(renderTenants);
  const requireRenderer = (principal, slug, kind) => {
    if (principal.kind === 'hub') return;
    if (principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
      return;
    if (
      principal.kind === 'hub-agent' &&
      (hasScope(principal, 'renders:create') || hasScope(principal, 'repos:read'))
    )
      return;
    if (principal.kind === 'hub-agent') throw new HttpError(403, 'scope renders:create required');
    if (principal.kind === 'module') {
      if (
        kind === 'html' &&
        principal.slug === slug &&
        principal.scopes?.includes('renders:module')
      )
        return;
      throw new HttpError(403, 'module credential permits own-tenant HTML only');
    }
    if (principal.kind === 'mcp-pageforge') {
      if (kind !== 'diagram' && kind !== 'drawio')
        throw new HttpError(403, 'mcp-pageforge may render diagrams only; render/html is hub-only');
      if (principal.slug !== slug)
        throw new HttpError(403, 'mcp-pageforge renders only its own tenant');
      if (!renderAllow.has(slug))
        throw new HttpError(403, 'this tenant is not on the render allowlist (render.tenants)');
      return;
    }
    if (principal.kind === 'tenant') {
      if (kind !== 'diagram' && kind !== 'drawio')
        throw new HttpError(403, 'tenant tokens may render diagrams only; render/html is hub-only');
      if (principal.slug !== slug)
        throw new HttpError(403, 'a tenant token renders only its own tenant');
      if (!renderAllow.has(slug))
        throw new HttpError(403, 'this tenant is not on the render allowlist (render.tenants)');
      return;
    }
    throw new HttpError(403, 'rendering is for the hub, hub personas and the hub admin');
  };
  // Phase 2 per-tenant daily cap (render.dailyCap, plan finding C7): tenant-token renders per tenant per UTC day,
  // counted in memory per process once they succeed. 0 disables the cap. Hub-side renders are internal and uncapped.
  // The count rides the render.performed audit row (dayCount) so Pulse shows how close a tenant is.
  const renderDay = new Map();
  const dayCountOf = (slug) => {
    const day = new Date().toISOString().slice(0, 10);
    let cur = renderDay.get(slug);
    if (!cur || cur.day !== day) {
      cur = { day, count: 0 };
      renderDay.set(slug, cur);
    }
    return cur;
  };
  const runAuthorizedRender = async (principal, slug, kind, body) => {
    requireRenderer(principal, slug, kind);
    if (!renders?.enabled)
      throw new HttpError(
        503,
        renders?.disabledReason || 'render service is not configured (RENDER_URL)',
      );
    const tenantCaller =
      principal.kind === 'tenant' ||
      principal.kind === 'module' ||
      principal.kind === 'mcp-pageforge';
    if (tenantCaller && renderDailyCap > 0) {
      const { count } = dayCountOf(slug);
      if (count >= renderDailyCap) {
        log.warn('render daily cap reached', {
          slug,
          cap: renderDailyCap,
          code: 'quota',
        });
        throw new HttpError(
          429,
          `daily render cap reached for ${slug} (${renderDailyCap} renders per day)`,
          { code: 'quota', cap: renderDailyCap },
        );
      }
    }
    await tenants.mustExist(slug);
    const dayCount = tenantCaller ? dayCountOf(slug).count + 1 : null;
    const out = await renders[kind](slug, body, {
      actor: actorOf(principal),
      dayCount,
      caller: principal.kind === 'module' ? 'module' : 'agent',
    });
    if (tenantCaller) dayCountOf(slug).count += 1;
    return out;
  };
  for (const kind of ['diagram', 'drawio', 'html']) {
    r.add('POST', `/api/tenants/:slug/render/${kind}`, async ({ principal, params, body }) =>
      runAuthorizedRender(principal, params.slug, kind, body),
    );
  }

  // ---- PageForge 2.0 out-of-Pulse agent endpoints (D05, pageforge.js) ----
  const requirePageforge = (principal, slug) => {
    if (principal.kind === 'hub') return;
    if (principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
      return;
    if (principal.kind === 'tenant' && principal.slug === slug) return;
    if (principal.kind === 'mcp-pageforge' && principal.slug === slug) return;
    throw new HttpError(403, 'PageForge access is limited to the owning tenant or hub');
  };
  const ensurePageforge = async (principal, slug) => {
    requirePageforge(principal, slug);
    if (!pageforge?.enabled)
      throw new HttpError(503, 'PageForge storage is not configured (SITE_BUCKET_TEMPLATE)');
    await tenants.mustExist(slug);
  };
  const findPageforgeOwner = async (slug) => {
    if (typeof specialists?.repo?.list !== 'function') return null;
    const rows = await specialists.repo.list(slug);
    if (!Array.isArray(rows)) return null;
    const active = rows.filter((row) => row?.status === 'active');
    const explicit = active.find((row) => {
      const specDomains = Array.isArray(row?.spec?.exclusiveDomains)
        ? row.spec.exclusiveDomains
        : [];
      const topDomains = Array.isArray(row?.exclusiveDomains) ? row.exclusiveDomains : [];
      return specDomains.includes('pageforge') || topDomains.includes('pageforge');
    });
    if (explicit?.id) return explicit.id;
    const byId = active.find((row) => row?.id === 'pageforge');
    return byId?.id || null;
  };
  // mcp-pageforge sits behind mcp-pageforge-strict (governed-gateway only), uses hub-only
  // MCP_PAGEFORGE_TOKEN, and sets X-Axle-Persona strictly from the Ed25519 v2
  // X-Axle-Tenant-Signature verified in services/mcp/pageforge/src/tenant-header.ts
  // (same internal trust boundary as mcp-github and mcp-planka).
  const ensurePageforgeWrite = async (principal, slug) => {
    await ensurePageforge(principal, slug);
    const isMcpPageforge = principal.kind === 'mcp-pageforge';
    const isTenantSpoke = principal.kind === 'tenant' && Boolean(principal.persona);
    if (!isMcpPageforge && !isTenantSpoke) return;
    const ownerId = await findPageforgeOwner(slug);
    if (ownerId && principal.persona !== ownerId) {
      throw new HttpError(
        403,
        `PageForge writes are owned by specialist "${ownerId}". Delegate via delegate_to_specialist(specialist="${ownerId}", ...).`,
      );
    }
  };
  const prefersImageAccept = (header) => {
    if (typeof header !== 'string' || !header.trim()) return false;
    let imageQ = -1;
    let jsonQ = -1;
    for (const part of header.split(',')) {
      const [rawType, ...params] = part.trim().split(';');
      const type = rawType.trim().toLowerCase();
      let q = 1;
      for (const p of params) {
        const m = /^q\s*=\s*([0-9.]+)$/i.exec(p.trim());
        if (m) {
          const parsed = Number.parseFloat(m[1]);
          if (Number.isFinite(parsed)) q = parsed;
        }
      }
      if (q <= 0) continue;
      if (type.startsWith('image/')) imageQ = Math.max(imageQ, q);
      else if (type === 'application/json') jsonQ = Math.max(jsonQ, q);
    }
    return imageQ > 0 && imageQ > jsonQ;
  };
  r.add('GET', '/api/tenants/:slug/pageforge/folders', async ({ principal, params }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.getFolders(params.slug);
  });
  r.add('POST', '/api/tenants/:slug/pageforge/folders', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.createFolder(params.slug, body, actorOf(principal));
  });
  r.add('GET', '/api/tenants/:slug/pageforge/assets', async ({ principal, params, query }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.listAssets(params.slug, {
      folderId: query.get('folderId') || undefined,
      kind: query.get('kind') || undefined,
      q: query.get('q') || undefined,
    });
  });
  r.add('POST', '/api/tenants/:slug/pageforge/assets/move', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.moveAsset(params.slug, body, actorOf(principal));
  });
  r.add('GET', '/api/tenants/:slug/pageforge/diagrams', async ({ principal, params, query }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.listAssets(params.slug, {
      kind: 'diagrams',
      folderId: query.get('folderId') || undefined,
    });
  });
  r.add('POST', '/api/tenants/:slug/pageforge/diagrams', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.createDiagram(params.slug, body, actorOf(principal));
  });
  r.add('GET', '/api/tenants/:slug/pageforge/diagrams/:id', async ({ principal, params }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.getDiagram(params.slug, params.id);
  });
  r.add('PUT', '/api/tenants/:slug/pageforge/diagrams/:id', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.saveDiagram(params.slug, params.id, body, actorOf(principal));
  });
  r.add(
    'POST',
    '/api/tenants/:slug/pageforge/diagrams/:id',
    async ({ principal, params, body }) => {
      await ensurePageforgeWrite(principal, params.slug);
      return pageforge.saveDiagram(params.slug, params.id, body, actorOf(principal));
    },
  );
  r.add('GET', '/api/tenants/:slug/pageforge/mermaid', async ({ principal, params, query }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.listAssets(params.slug, {
      kind: 'mermaid',
      folderId: query.get('folderId') || undefined,
    });
  });
  r.add('POST', '/api/tenants/:slug/pageforge/mermaid', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.createMermaid(params.slug, body, actorOf(principal));
  });
  r.add('GET', '/api/tenants/:slug/pageforge/mermaid/:id', async ({ principal, params }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.getMermaid(params.slug, params.id);
  });
  r.add('PUT', '/api/tenants/:slug/pageforge/mermaid/:id', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.saveMermaid(params.slug, params.id, body, actorOf(principal));
  });
  r.add('POST', '/api/tenants/:slug/pageforge/mermaid/:id', async ({ principal, params, body }) => {
    await ensurePageforgeWrite(principal, params.slug);
    return pageforge.saveMermaid(params.slug, params.id, body, actorOf(principal));
  });
  r.add(
    'GET',
    '/api/tenants/:slug/pageforge/:kind/:id/export',
    async ({ req, res, principal, params, query }) => {
      await ensurePageforge(principal, params.slug);
      if (principal.kind === 'mcp-pageforge') {
        const renderKind = params.kind === 'mermaid' ? 'diagram' : 'drawio';
        requireRenderer(principal, params.slug, renderKind);
      }
      const exported = await pageforge.exportAsset(params.slug, params.kind, params.id, {
        format: query.get('format') || 'png',
        actor: actorOf(principal),
        render: (renderKind, renderBody) =>
          runAuthorizedRender(principal, params.slug, renderKind, renderBody),
      });
      if (query.get('raw') === '1' || prefersImageAccept(req.headers.accept)) {
        const buf = Buffer.from(exported.dataBase64, 'base64');
        res.writeHead(200, {
          'content-type': exported.contentType,
          'content-length': buf.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-pageforge-rev-id': exported.revId,
        });
        res.end(buf);
        return;
      }
      return exported;
    },
  );
  r.add('POST', '/api/tenants/:slug/pageforge/resolve-url', async ({ principal, params, body }) => {
    await ensurePageforge(principal, params.slug);
    return pageforge.resolveUrl(params.slug, body?.url);
  });
  // Pulse's `axle-operator` sign-in consumes a ticket: the tenant service token of its own slug (no persona: a spoke
  // agent through the sidecar proxy carries one), or for the hub's Pulse its hub-agent viewer token (persona `pulse`).
  r.add(
    'POST',
    '/api/tenants/:slug/pulse/operator-tickets/consume',
    async ({ principal, params, body }) => {
      const tenantPulse =
        principal.kind === 'tenant' && principal.slug === params.slug && !principal.persona;
      const hubPulse =
        principal.kind === 'hub-agent' &&
        principal.persona === hubPulsePersona &&
        params.slug === hubSlug;
      if (!tenantPulse && !hubPulse)
        throw new HttpError(403, "only the tenant's own Pulse may consume its operator tickets");
      if (!pulserender) throw new HttpError(404, 'unknown operator ticket');
      return pulserender.consume(params.slug, body);
    },
  );
  // Pulse's `/dashboards/preview` consumes a single-use PR preview document token: same own-Pulse-only principal rule.
  r.add(
    'POST',
    '/api/tenants/:slug/pulse/dashboard-previews/consume',
    async ({ principal, params, body }) => {
      const tenantPulse =
        principal.kind === 'tenant' && principal.slug === params.slug && !principal.persona;
      const hubPulse =
        principal.kind === 'hub-agent' &&
        principal.persona === hubPulsePersona &&
        params.slug === hubSlug;
      if (!tenantPulse && !hubPulse) {
        throw new HttpError(403, "only the tenant's own Pulse may consume its dashboard previews");
      }
      if (!pulserender) throw new HttpError(404, 'unknown dashboard preview token');
      return pulserender.consumePreview(params.slug, body);
    },
  );

  // ---- Teams app package: built on demand from fleet + template + bot app id (teamspackage.js) ----
  r.add('GET', '/api/tenants/:slug/teams/package', async ({ req, principal, params, query }) => {
    // The tenant (Pulse admin) downloads its own package; hub personas and operators with requests:read any tenant's.
    requireTenantOrScope(principal, params.slug, 'requests:read');
    if (!teamspackage?.enabled)
      throw new HttpError(
        503,
        'Teams package is not configured (GitHub App, GCP project and FLEET_REPO)',
      );
    await tenants.mustExist(params.slug);
    const meta = query.get('meta') === '1' || query.get('meta') === 'true';
    // Pulse passes the signed-in user; it is recorded as data, never as the actor (the token is the actor).
    const onBehalfOf =
      principal.kind === 'tenant'
        ? String(req?.headers?.['x-axle-on-behalf-of'] || '').slice(0, 254)
        : '';
    return teamspackage.build(params.slug, { meta, actor: actorOf(principal), onBehalfOf });
  });

  // Connect Mercury (PULSE-MERCURY-1). Status is secret metadata (no payload). Test calls
  // mercury_status through the governed gateway as the tenant and returns pass/fail only.
  r.add('GET', '/api/tenants/:slug/integrations/mercury', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'tenants:read');
    if (!mercury) throw new HttpError(503, 'Mercury status is not configured');
    await tenants.mustExist(params.slug);
    return mercury.read(params.slug);
  });
  r.add('POST', '/api/tenants/:slug/integrations/mercury/test', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'tenants:read');
    if (!mercury) throw new HttpError(503, 'Mercury test is not configured');
    await tenants.mustExist(params.slug);
    return mercury.test(params.slug, actorOf(principal));
  });

  // Microsoft Graph permissions & copy-paste Cloud Shell grant card (#1644, #1716).
  // Read-only: compares declared fleet manifest against live Graph assignments; never writes.
  r.add(
    'GET',
    '/api/tenants/:slug/integrations/microsoft-permissions',
    async ({ principal, params }) => {
      requireTenantOrScope(principal, params.slug, 'tenants:read');
      if (!graphPermissions?.enabled)
        throw new HttpError(
          503,
          'Microsoft permissions status is not configured (GitHub App and FLEET_REPO)',
        );
      await tenants.mustExist(params.slug);
      return graphPermissions.read(params.slug);
    },
  );

  // Per-spoke Outlook agent mailbox guided setup, verification, round-trip evidence, and activation (#345).
  const requireOutlookMailboxRead = (principal, slug) => {
    const allowed =
      principal?.kind === 'hub' ||
      (principal?.kind === 'tenant' && principal.slug === slug) ||
      (principal?.kind === 'human' &&
        ((principal.role === 'hub-admin' && principal.binding === 'hub') ||
          (principal.role === 'spoke-admin' && principal.binding === `tenant:${slug}`))) ||
      (['hub-agent', 'assistant', 'observer', 'partner-telemetry'].includes(principal?.kind) &&
        hasScope(principal, 'tenants:read'));
    if (!allowed) {
      throw new HttpError(403, 'not authorized to read Outlook agent mailbox setup');
    }
  };
  const requireOutlookMailboxAdminHuman = (principal, slug) => {
    const allowed =
      principal?.kind === 'human' &&
      ((principal.role === 'hub-admin' && principal.binding === 'hub') ||
        (principal.role === 'spoke-admin' && principal.binding === `tenant:${slug}`));
    if (!allowed) {
      throw new HttpError(
        403,
        'only a spoke admin for this tenant or a hub admin may manage Outlook agent mailbox setup',
      );
    }
  };
  const outlookMailboxReady = () => {
    if (!outlookAgentMailbox) {
      throw new HttpError(503, 'Outlook agent mailbox setup is not configured');
    }
    return outlookAgentMailbox;
  };
  r.add(
    'GET',
    '/api/tenants/:slug/integrations/outlook-agent-mailbox',
    async ({ principal, params }) => {
      requireOutlookMailboxRead(principal, params.slug);
      await tenants.mustExist(params.slug);
      return outlookMailboxReady().get(params.slug);
    },
  );
  r.add(
    'PUT',
    '/api/tenants/:slug/integrations/outlook-agent-mailbox',
    async ({ principal, params, body }) => {
      requireOutlookMailboxAdminHuman(principal, params.slug);
      await tenants.mustExist(params.slug);
      return outlookMailboxReady().update(params.slug, body, actorOf(principal));
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/integrations/outlook-agent-mailbox/verify',
    async ({ principal, params, body }) => {
      requireOutlookMailboxAdminHuman(principal, params.slug);
      await tenants.mustExist(params.slug);
      return outlookMailboxReady().verify(params.slug, body, actorOf(principal));
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/integrations/outlook-agent-mailbox/round-trip',
    async ({ principal, params, body }) => {
      requireOutlookMailboxAdminHuman(principal, params.slug);
      await tenants.mustExist(params.slug);
      return outlookMailboxReady().recordRoundTrip(params.slug, body, actorOf(principal));
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/integrations/outlook-agent-mailbox/activate',
    async ({ principal, params, body }) => {
      requireOutlookMailboxAdminHuman(principal, params.slug);
      await tenants.mustExist(params.slug);
      return outlookMailboxReady().activate(params.slug, body, actorOf(principal));
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/integrations/outlook-agent-mailbox/disable',
    async ({ principal, params, body }) => {
      requireOutlookMailboxAdminHuman(principal, params.slug);
      await tenants.mustExist(params.slug);
      return outlookMailboxReady().disable(params.slug, body, actorOf(principal));
    },
  );

  // Hub Admin Assistant access template vs live IAM (#2199). Read-only. The script is add-only
  // and is run by an admin in Cloud Shell. This route never grants a role and never returns a secret.
  r.add('GET', '/api/tenants/:slug/integrations/haa-access', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'tenants:read');
    if (!haaAccess?.enabled) {
      throw new HttpError(503, 'Hub Admin Assistant access template is not available');
    }
    await tenants.mustExist(params.slug);
    return haaAccess.read(params.slug);
  });

  // ---- project boards: the deterministic sweep's read model (plan C20, PRD 5.6) ----
  r.add('GET', '/api/tenants/:slug/projects', async ({ principal, params, query }) => {
    // The tenant reads its own boards (the dataset producer runs with the tenant identity, C50);
    // hub personas with tenants:read see every tenant's.
    requireTenantOrScope(principal, params.slug, 'tenants:read');
    if (!sweep?.enabled)
      throw new HttpError(
        503,
        'project sweep not configured (SWEEP_TENANTS and the tenant JWT signing key)',
      );
    await tenants.mustExist(params.slug);
    const flags = query.get('flags');
    if (flags === '1' || flags === 'true') return sweep.projectFlags(params.slug);
    return sweep.projects(params.slug, { history: Number(query.get('history')) || 1 });
  });
  r.add('POST', '/api/tenants/:slug/sweep', async ({ principal, params, body }) => {
    // Run one sweep now (canary verification, drills). Hub token, or a hub-agent persona with
    // directives:diagnostic; never a tenant token. `mode` may override the tenant's configured mode.
    if (principal.kind === 'hub-agent') requireScope(principal, 'directives:diagnostic');
    else requireHub(principal);
    if (!sweep?.enabled)
      throw new HttpError(
        503,
        'project sweep not configured (SWEEP_TENANTS and the tenant JWT signing key)',
      );
    await tenants.mustExist(params.slug);
    if (body?.mode !== undefined && !['report', 'comment', 'act'].includes(body.mode))
      throw new HttpError(400, 'mode must be report, comment or act');
    if (
      body?.boardId !== undefined &&
      (typeof body.boardId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(body.boardId))
    )
      throw new HttpError(400, 'boardId must be a board identifier');
    return sweep.runTenant(params.slug, {
      mode: body?.mode,
      trigger: actorOf(principal),
      ...(body?.boardId !== undefined ? { boardId: body.boardId } : {}),
    });
  });

  // ---- tenant window spend (plan C23, D7): LiteLLM spend logs by tenant key / tag, optional persona ----
  r.add('GET', '/api/tenants/:slug/spend', async ({ principal, params, query }) => {
    // The tenant reads its own spend (personas through the sidecar's loopback proxy); hub personas with
    // cost:read (Miguel modelops, Gabriela governance) read any tenant's. Read-only; audited spend.read.
    requireTenantOrScope(principal, params.slug, 'cost:read');
    if (!spend?.enabled)
      throw new HttpError(503, 'tenant spend is not configured (LITELLM_SPEND_KEY)');
    const w = parseSpendQuery(query, {
      now: spend.now(),
      maxWindowDays: spend.cfg.maxWindowDays,
      defaultWindowHours: spend.cfg.defaultWindowHours,
    });
    await tenants.mustExist(params.slug);
    const out = await spend.windowSpend(params.slug, w);
    await audit.append({
      slug: params.slug,
      event: 'spend.read',
      actor: actorOf(principal),
      subject: out.persona || '',
      data: {
        since: out.since,
        until: out.until,
        persona: out.persona,
        correlation: out.correlation,
        windowSpendUsd: out.windowSpendUsd,
        requests: out.requests,
        truncated: out.truncated,
      },
    });
    return out;
  });

  // ---- fast path (plan C22): run the 5-minute mention / report / human-comment check now ----
  r.add('POST', '/api/tenants/:slug/fastpath', async ({ principal, params, body }) => {
    // Canary verification and drills: hub token or directives:diagnostic; never a tenant token (the
    // scheduled tick and the Planka webhook are the normal triggers).
    if (principal.kind === 'hub-agent') requireScope(principal, 'directives:diagnostic');
    else requireHub(principal);
    if (!fastpath?.enabled)
      throw new HttpError(
        503,
        'fast path not configured (SWEEP_TENANTS, the tenant JWT signing key and FASTPATH_ENABLED)',
      );
    await tenants.mustExist(params.slug);
    if (body?.mode !== undefined && !['report', 'comment', 'act'].includes(body.mode))
      throw new HttpError(400, 'mode must be report, comment or act');
    return fastpath.runTenant(params.slug, { mode: body?.mode, trigger: actorOf(principal) });
  });

  // ---- tenant JWT for the governed MCP gateway ----
  // Minted for the caller's own slug (sidecar) or any slug (hub); 1h default
  // (30m max for per-persona JWTs, RS31), returned once, never stored. The
  // gateway verifies with the public key.
  r.add('POST', '/api/tenants/:slug/mcp-token', async ({ principal, params, body }) => {
    requireTenantScope(principal, params.slug);
    const tenantRow = await tenants.mustExist(params.slug);
    if (!tenantJwt) throw new HttpError(503, 'tenant JWT signing is not configured');
    const hasPersona =
      body !== null &&
      typeof body === 'object' &&
      Object.hasOwn(body, 'persona') &&
      body.persona !== undefined &&
      body.persona !== null;
    if (hasPersona) {
      const persona = typeof body.persona === 'string' ? body.persona.trim().toLowerCase() : '';
      if (!persona || !PERSONA_RE.test(persona)) {
        throw new HttpError(400, 'invalid persona');
      }
      const fleetPersonas = new Set([
        ...(typeof tenants.personasFor === 'function' ? tenants.personasFor(params.slug) : []),
        ...(Array.isArray(tenantRow?.personas) ? tenantRow.personas : []),
      ]);
      let allowed = fleetPersonas.has(persona);
      if (!allowed && typeof specialists?.repo?.list === 'function') {
        const rows = await specialists.repo.list(params.slug);
        allowed = rows.some((row) => row?.status === 'active' && row?.id === persona);
      }
      if (!allowed) throw new HttpError(403, 'persona not in tenant roster');
      const minted = tenantJwt.mintPersona(params.slug, persona, body.ttlSeconds);
      await audit.append({
        slug: params.slug,
        event: 'token.mcp-jwt.issued',
        actor: principal.kind === 'hub' ? 'hub' : `sidecar:${principal.slug}`,
        subject: minted.jti,
        data: { expiresAt: minted.expiresAt, persona },
      });
      return {
        status: 201,
        body: { ...minted, slug: params.slug, persona, publicKey: tenantJwt.publicKeyPem },
      };
    }
    // Optional shorter lifetime (drills, one-shot calls); never longer than configured.
    const minted = tenantJwt.mint(params.slug, body?.ttlSeconds);
    await audit.append({
      slug: params.slug,
      event: 'token.mcp-jwt.issued',
      actor: principal.kind === 'hub' ? 'hub' : `sidecar:${principal.slug}`,
      subject: minted.jti,
      data: { expiresAt: minted.expiresAt },
    });
    return {
      status: 201,
      body: { ...minted, slug: params.slug, publicKey: tenantJwt.publicKeyPem },
    };
  });
  // ---- axle.actor.v1 end-user turn token (Phase 3B, D4/Q1) ----
  // Mints a short-lived Ed25519 JWT binding a single turn to a verified human identity.
  // Raw user OAuth tokens never enter spoke pods; token strings are never logged or stored.
  r.add('POST', '/api/tenants/:slug/turn-token', async ({ principal, params, body }) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'body must be a JSON object');
    }
    if (principal.kind === 'human') {
      if (principal.binding !== 'hub' && principal.slug !== params.slug) {
        throw new HttpError(403, 'operator token is not bound to this tenant');
      }
      await tenants.mustExist(params.slug);
      if (!tenantJwt) throw new HttpError(503, 'tenant JWT signing is not configured');
      const persona =
        body.persona === undefined
          ? 'main'
          : typeof body.persona === 'string'
            ? body.persona.trim()
            : '';
      if (!PERSONA_RE.test(persona)) throw new HttpError(400, 'invalid persona');
      const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
      if (!TURN_ID_RE.test(turnId)) throw new HttpError(400, 'invalid turnId');
      const msgId = typeof body.msgId === 'string' ? body.msgId.trim() : '';
      if (!TURN_ID_RE.test(msgId)) throw new HttpError(400, 'invalid msgId');
      const via = typeof body.via === 'string' ? body.via.trim().toLowerCase() : '';
      if (!TURN_TOKEN_VIA.includes(via)) {
        throw new HttpError(400, `via must be one of ${TURN_TOKEN_VIA.join(', ')}`);
      }
      if (
        body.ttlSeconds !== undefined &&
        (typeof body.ttlSeconds !== 'number' ||
          !Number.isFinite(body.ttlSeconds) ||
          body.ttlSeconds <= 0)
      ) {
        throw new HttpError(400, 'ttlSeconds must be a positive number');
      }
      const realm =
        principal.realm || (principal.binding === 'hub' ? 'hub' : `client-${principal.slug}`);
      const roles = Array.isArray(principal.roles)
        ? principal.roles
        : principal.role === 'hub-admin'
          ? ['hub-admins']
          : principal.role === 'spoke-admin'
            ? ['spoke-admins']
            : principal.role === 'spoke-user'
              ? ['spoke-users']
              : [];
      const groups = Array.isArray(principal.groups) ? principal.groups : [];
      let minted;
      try {
        minted = tenantJwt.mintTurnToken({
          tenant: params.slug,
          realm,
          persona,
          human: {
            sub: principal.subject,
            email: principal.email,
            idp: 'keycloak',
            ...(principal.entraOid ? { entraOid: principal.entraOid } : {}),
            ...(principal.entraTid ? { entraTid: principal.entraTid } : {}),
          },
          groups,
          roles,
          turnId,
          msgId,
          via,
          ttlSeconds: body.ttlSeconds,
        });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      await audit?.append({
        slug: params.slug,
        event: 'token.turn.issued',
        actor: actorOf(principal),
        subject: minted.jti,
        data: {
          persona,
          via,
          turnId,
          realm,
          actorKind: 'human',
          expiresAt: minted.expiresAt,
        },
      });
      return {
        status: 201,
        body: {
          token: minted.token,
          jti: minted.jti,
          expiresAt: minted.expiresAt,
          issuedAt: minted.issuedAt,
          tenant: params.slug,
          realm,
          persona,
          via,
          turnId,
        },
      };
    }

    if (principal.kind === 'tenant') {
      if (principal.slug !== params.slug) {
        throw new HttpError(403, 'token is not scoped to this tenant');
      }
      await tenants.mustExist(params.slug);
      if (!tenantJwt) throw new HttpError(503, 'tenant JWT signing is not configured');
      const via = typeof body.via === 'string' ? body.via.trim().toLowerCase() : '';
      if (via !== 'teams') {
        throw new HttpError(403, 'tenant token may only mint Teams turn tokens');
      }
      const persona = typeof body.persona === 'string' ? body.persona.trim() : '';
      if (!PERSONA_RE.test(persona)) throw new HttpError(400, 'invalid persona');
      const turnId = typeof body.turnId === 'string' ? body.turnId.trim() : '';
      if (!TURN_ID_RE.test(turnId)) throw new HttpError(400, 'invalid turnId');
      const msgId = typeof body.msgId === 'string' ? body.msgId.trim() : '';
      if (!TURN_ID_RE.test(msgId)) throw new HttpError(400, 'invalid msgId');
      if (
        body.ttlSeconds !== undefined &&
        (typeof body.ttlSeconds !== 'number' ||
          !Number.isFinite(body.ttlSeconds) ||
          body.ttlSeconds <= 0)
      ) {
        throw new HttpError(400, 'ttlSeconds must be a positive number');
      }
      if (!chatIdentities) {
        throw new HttpError(503, 'chat identity enrollment is not configured');
      }
      const resolved = await chatIdentities.resolveTeamsTurnActor({
        entraOid: body.entraOid,
        entraTid: body.entraTid,
        tenant: params.slug,
      });
      if (!resolved.ok) {
        throw new HttpError(
          resolved.status || 403,
          `Teams turn identity refused: ${resolved.reason}`,
        );
      }
      let minted;
      try {
        minted = tenantJwt.mintTurnToken({
          tenant: params.slug,
          realm: resolved.realm,
          persona,
          human: resolved.human,
          groups: resolved.groups,
          roles: resolved.roles,
          turnId,
          msgId,
          via: 'teams',
          ttlSeconds: body.ttlSeconds,
        });
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      await audit?.append({
        slug: params.slug,
        event: 'token.turn.issued',
        actor: `sidecar:${principal.slug}`,
        subject: minted.jti,
        data: {
          persona,
          via: 'teams',
          turnId,
          realm: resolved.realm,
          actorKind: 'human',
          expiresAt: minted.expiresAt,
        },
      });
      return {
        status: 201,
        body: {
          token: minted.token,
          jti: minted.jti,
          expiresAt: minted.expiresAt,
          issuedAt: minted.issuedAt,
          tenant: params.slug,
          realm: resolved.realm,
          persona,
          via: 'teams',
          turnId,
        },
      };
    }

    throw new HttpError(403, 'turn token requires a verified human or tenant principal');
  });
  // Hub-only diagnostic bootstrap. The gateway is authoritative for current
  // actor grants, connection state and revision; minting does not activate them.
  r.add('POST', '/api/tenants/:slug/workspace-token', async ({ principal, params, body }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    if (!tenantJwt) throw new HttpError(503, 'tenant JWT signing is not configured');
    const minted = tenantJwt.mintWorkspace(params.slug, body);
    await audit.append({
      slug: params.slug,
      event: 'token.workspace.issued',
      actor: actorOf(principal),
      subject: minted.jti,
      data: { expiresAt: minted.expiresAt, workspace: body },
    });
    return { status: 201, body: { ...minted, slug: params.slug } };
  });
  // Registry lifecycle is hub-only until tenant-admin OIDC exchange is verified.
  // A row never grants authority to the existing tenant token or diagnostic bootstrap.
  r.add('POST', '/api/tenants/:slug/workspace-bindings', async ({ principal, params, body }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    if (!workspaceBindings) throw new HttpError(503, 'Workspace registry not configured');
    const binding = await workspaceBindings.create(params.slug, body, actorOf(principal));
    await audit.append({
      slug: params.slug,
      event: 'workspace.binding.created',
      actor: actorOf(principal),
      subject: binding.id,
      data: {
        requesterKind: binding.requesterKind,
        actor: binding.actor,
        connection: binding.connection,
        state: binding.state,
        revision: binding.revision,
      },
    });
    return { status: 201, body: binding };
  });
  r.add('GET', '/api/tenants/:slug/workspace-bindings', async ({ principal, params }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    if (!workspaceBindings) throw new HttpError(503, 'Workspace registry not configured');
    return { bindings: await workspaceBindings.list(params.slug) };
  });
  r.add(
    'PATCH',
    '/api/tenants/:slug/workspace-bindings/:id',
    async ({ principal, params, body }) => {
      requireHub(principal);
      await tenants.mustExist(params.slug);
      if (!workspaceBindings) throw new HttpError(503, 'Workspace registry not configured');
      const binding = await workspaceBindings.setState(
        params.slug,
        params.id,
        body,
        actorOf(principal),
      );
      await audit.append({
        slug: params.slug,
        event: 'workspace.binding.state',
        actor: actorOf(principal),
        subject: binding.id,
        data: { state: binding.state, revision: binding.revision },
      });
      return binding;
    },
  );
  r.add('GET', '/api/mcp-token/public-key', async () => {
    if (!tenantJwt) throw new HttpError(503, 'tenant JWT signing is not configured');
    return { alg: 'EdDSA', publicKey: tenantJwt.publicKeyPem };
  });
  void SLUG_RE;

  // ---- break-glass (PRD 13.5) ----
  // Hub-only grant and revoke; tenants may read their own windows. The API
  // records and times the window and audits granted/revoked/expired; the IAM
  // elevation is a Terraform-managed conditional binding, never written here.
  // An operator (human principal, `breakglass:write`, hub-bound) records a window for themself: the identity is
  // the principal's e-mail, never typed in (ADR-010 (1)); reads take `audit:read` for the operator.
  const requireBreakglassWrite = (principal) => {
    if (principal.kind === 'human') requireScope(principal, 'breakglass:write');
    else requireHub(principal);
  };
  const requireBreakglassRead = (principal, slug) => {
    if (principal.kind === 'human' || principal.kind === 'observer')
      requireTenantOrScope(principal, slug, 'audit:read');
    else requireTenantScope(principal, slug);
  };
  r.add('POST', '/api/tenants/:slug/breakglass', async ({ principal, params, body }) => {
    requireBreakglassWrite(principal);
    await tenants.mustExist(params.slug);
    let input = body;
    if (principal.kind === 'human') {
      const typed = typeof body.identity === 'string' ? body.identity.trim().toLowerCase() : '';
      if (typed && typed !== principal.email)
        throw new HttpError(403, 'an operator records break-glass for their own identity only');
      input = { ...body, identity: principal.email };
    }
    return {
      status: 201,
      body: await breakglass.grant(params.slug, validateBreakglassInput(input), principal),
    };
  });
  r.add('GET', '/api/tenants/:slug/breakglass', async ({ principal, params, query }) => {
    requireBreakglassRead(principal, params.slug);
    await tenants.mustExist(params.slug);
    return breakglass.list(params.slug, {
      status: query.get('status') || undefined,
      limit: Number(query.get('limit')) || 50,
    });
  });
  r.add('GET', '/api/tenants/:slug/breakglass/:id', async ({ principal, params }) => {
    requireBreakglassRead(principal, params.slug);
    const g = await breakglass.get(params.slug, params.id);
    if (!g) throw new HttpError(404, 'unknown grant');
    return g;
  });
  r.add('POST', '/api/tenants/:slug/breakglass/:id/revoke', async ({ principal, params, body }) => {
    requireBreakglassWrite(principal);
    return breakglass.revoke(params.slug, params.id, principal, body.note || '');
  });

  // Module credentials use the existing per-tenant list/revoke routes (hub-only).
  r.add('POST', '/api/tenants/:slug/module-render-tokens', async ({ principal, params, body }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    return { status: 201, body: await tokens.mintModule(params.slug, body, principal) };
  });

  // ---- tokens: tenant (per slug) ----
  r.add('POST', '/api/tenants/:slug/tokens', async ({ principal, params, body }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    return { status: 201, body: await tokens.mint(params.slug, body, principal) };
  });
  r.add('GET', '/api/tenants/:slug/tokens', async ({ principal, params }) => {
    requireHub(principal);
    await tenants.mustExist(params.slug);
    return tokens.list(params.slug);
  });
  r.add('DELETE', '/api/tenants/:slug/tokens/:id', async ({ principal, params }) => {
    requireHub(principal);
    await tokens.revoke(params.slug, params.id, principal);
    return { status: 204 };
  });

  // ---- tokens: hub-agent (per persona, scoped by role) ----
  r.add('GET', '/api/scopes', async () => ({ scopes: SCOPES, roles: ROLES }));
  // Hub token, or a hub-agent holding tokens:mint within the limits of tokens.assertCanDelegate /
  // revokeById (never broader than itself, never tokens:mint, never its own persona, hub-agent kind only).
  r.add('POST', '/api/tokens', async ({ principal, body }) => {
    requireScope(principal, 'tokens:mint');
    if (body.kind !== 'hub-agent')
      throw new HttpError(
        400,
        'kind must be hub-agent (tenant tokens: POST /api/tenants/:slug/tokens)',
      );
    return { status: 201, body: await tokens.mintHubAgent(body, principal) };
  });
  r.add('GET', '/api/tokens', async ({ principal, query }) => {
    requireScope(principal, 'tokens:mint');
    const kind = query.get('kind') || 'hub-agent';
    if (principal.kind !== 'hub' && kind !== 'hub-agent')
      throw new HttpError(403, 'hub token required to list tenant tokens');
    return tokens.listByKind(kind);
  });
  r.add('DELETE', '/api/tokens/:id', async ({ principal, params }) => {
    requireScope(principal, 'tokens:mint');
    await tokens.revokeById(params.id, principal);
    return { status: 204 };
  });

  // ---- tokens: read-only observer MCP tokens (opt-in via OBSERVER_TOKENS_ENABLED=true) ----
  const effectiveObserverHandoffEnabled = Boolean(
    observerTokensEnabled && (observerHandoffEnabled || maintainerHandoffs?.enabled),
  );
  r.observerHandoffEnabled = effectiveObserverHandoffEnabled;
  const requireObserverAdmin = (principal) => {
    if (!observerTokensEnabled)
      throw new HttpError(404, 'observer tokens are disabled on this hub');
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
  };
  const effectiveTestbedVerifyEnabled = Boolean(
    observerTokensEnabled && observerDeploymentTier === 'testbed' && observerTestbedVerifyEnabled,
  );
  const effectiveTestbedLeaseEnabled = Boolean(
    observerTokensEnabled && observerDeploymentTier === 'testbed' && observerTestbedLeaseEnabled,
  );
  const effectiveObserverWorkflowDispatchEnabled = Boolean(
    observerTokensEnabled && observerDeploymentTier === 'testbed' && observerAllowWorkflowDispatch,
  );
  const effectiveObserverRepoWritesEnabled = Boolean(
    observerTokensEnabled && observerDeploymentTier === 'testbed' && observerAllowRepoWrites,
  );
  r.observerTestbedVerifyEnabled = effectiveTestbedVerifyEnabled;
  r.observerTestbedLeaseEnabled = effectiveTestbedLeaseEnabled;
  r.observerAllowWorkflowDispatch = effectiveObserverWorkflowDispatchEnabled;
  r.observerAllowRepoWrites = effectiveObserverRepoWritesEnabled;
  r.add('GET', '/api/observer-tokens', async ({ principal }) => {
    requireObserverAdmin(principal);
    return {
      tokens: await tokens.listObserver(),
      handoffEnabled: effectiveObserverHandoffEnabled,
      deploymentTier: observerDeploymentTier === 'testbed' ? 'testbed' : 'production',
      testbedVerifyEnabled: effectiveTestbedVerifyEnabled,
      testbedLeaseEnabled: effectiveTestbedLeaseEnabled,
      allowWorkflowDispatch: effectiveObserverWorkflowDispatchEnabled,
      allowRepoWrites: effectiveObserverRepoWritesEnabled,
    };
  });
  r.add('POST', '/api/observer-tokens', async ({ principal, body }) => {
    requireObserverAdmin(principal);
    return {
      status: 201,
      body: await tokens.mintObserver(body, principal, {
        handoffEnabled: effectiveObserverHandoffEnabled,
        testbedVerifyEnabled: effectiveTestbedVerifyEnabled,
        allowWorkflowDispatch: effectiveObserverWorkflowDispatchEnabled,
        allowRepoWrites: effectiveObserverRepoWritesEnabled,
      }),
    };
  });
  r.add('POST', '/api/observer-tokens/consent-approve', async ({ principal, body }) => {
    requireObserverAdmin(principal);
    if (!observerConsent) throw new HttpError(404, 'observer consent is not configured');
    return {
      status: 201,
      headers: { 'cache-control': 'no-store' },
      body: await observerConsent.approve(body, principal),
    };
  });
  r.add('POST', '/api/observer-tokens/consent-exchange', async ({ principal, body }) => {
    if (!observerTokensEnabled || !observerConsent)
      throw new HttpError(404, 'observer tokens are disabled on this hub');
    if (principal?.kind !== 'hub') {
      throw new HttpError(403, 'hub service token required for consent exchange');
    }
    return {
      status: 200,
      headers: { 'cache-control': 'no-store' },
      body: await observerConsent.exchange(body),
    };
  });
  r.add('POST', '/api/observer-tokens/:id/revoke', async ({ principal, params }) => {
    requireObserverAdmin(principal);
    return tokens.revokeObserver(params.id, principal);
  });
  r.add('POST', '/api/observer-tokens/revoke-testbed-writes', async ({ principal }) => {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    return tokens.revokeObserverTestbedWriteTokens(principal);
  });
  r.add('GET', '/api/hub/testbed-verification/status', async ({ principal }) => {
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
    if (!testbedVerification) {
      throw new HttpError(503, 'testbed verification is not configured');
    }
    return testbedVerification.status();
  });
  r.add('GET', '/api/observer-tokens/self', async ({ principal }) => {
    if (!observerTokensEnabled)
      throw new HttpError(404, 'observer tokens are disabled on this hub');
    if (principal?.kind !== 'observer') {
      throw new HttpError(403, 'observer token required');
    }
    return {
      kind: 'observer',
      role: principal.role || 'hub-observer',
      tokenId: principal.tokenId,
      label: principal.label || '',
      scopes: [...(principal.scopes || [])],
      binding: 'hub',
      subject: `observer:${principal.tokenId}`,
    };
  });

  // ---- testbed verification leases (#2529; double-gated testbed + opt-in flag) ----
  const requireTestbedLeasesService = () => {
    if (observerDeploymentTier !== 'testbed') {
      throw new HttpError(403, 'testbed verification leases are disabled on production hubs');
    }
    if (!effectiveTestbedLeaseEnabled || !testbedLeases) {
      throw new HttpError(403, 'testbed verification leases are disabled on this hub');
    }
    return testbedLeases;
  };
  r.add('GET', '/api/testbed/leases', async ({ principal }) => {
    return requireTestbedLeasesService().status(principal);
  });
  r.add('POST', '/api/testbed/leases', async ({ principal, body }) => {
    return requireTestbedLeasesService().acquire(principal, body);
  });
  r.add('DELETE', '/api/testbed/leases', async ({ principal, query }) => {
    return requireTestbedLeasesService().release(principal, {
      id: query.get('id') || null,
      force: query.get('force') === 'true',
      reason: query.get('reason') || '',
    });
  });
  r.add('DELETE', '/api/testbed/leases/:id', async ({ principal, params, query }) => {
    return requireTestbedLeasesService().release(principal, {
      id: params.id,
      force: query.get('force') === 'true',
      reason: query.get('reason') || '',
    });
  });

  // ---- tokens: opt-in telemetry-only partner MCP tokens (PARTNER_TELEMETRY_ENABLED=true) ----
  const requirePartnerTelemetryAdmin = (principal) => {
    if (!partnerTelemetryEnabled) {
      throw new HttpError(404, 'partner telemetry tokens are disabled on this hub');
    }
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    if (principal?.kind !== 'hub' && !isHubAdminHuman) {
      throw new HttpError(403, 'hub admin human or hub token required');
    }
  };
  r.add('GET', '/api/partner-telemetry-tokens', async ({ principal }) => {
    requirePartnerTelemetryAdmin(principal);
    return {
      enabled: true,
      tokens: await tokens.listPartnerTelemetry(),
    };
  });
  r.add('POST', '/api/partner-telemetry-tokens', async ({ principal, body }) => {
    requirePartnerTelemetryAdmin(principal);
    return {
      status: 201,
      body: await tokens.mintPartnerTelemetry(body, principal),
    };
  });
  r.add('POST', '/api/partner-telemetry-tokens/:id/revoke', async ({ principal, params }) => {
    requirePartnerTelemetryAdmin(principal);
    return tokens.revokePartnerTelemetry(params.id, principal);
  });
  r.add('GET', '/api/partner-telemetry-tokens/self', async ({ principal }) => {
    if (!partnerTelemetryEnabled) {
      throw new HttpError(404, 'partner telemetry tokens are disabled on this hub');
    }
    if (principal?.kind !== 'partner-telemetry') {
      throw new HttpError(403, 'partner telemetry token required');
    }
    return {
      kind: 'partner-telemetry',
      role: principal.role || PARTNER_TELEMETRY_ROLE,
      tokenId: principal.tokenId,
      label: principal.label || '',
      scopes: [...(principal.scopes || [])],
      binding: 'hub',
      subject: `partner-telemetry:${principal.tokenId}`,
    };
  });
  r.add('GET', '/api/partner-telemetry/tenants', async ({ principal }) => {
    if (!partnerTelemetryEnabled) {
      throw new HttpError(404, 'partner telemetry is disabled on this hub');
    }
    const isHubAdminHuman =
      principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
    const isPartnerToken = principal?.kind === 'partner-telemetry';
    if (principal?.kind !== 'hub' && !isHubAdminHuman && !isPartnerToken) {
      throw new HttpError(403, 'partner telemetry token or hub admin required');
    }
    if (isPartnerToken) requireScope(principal, 'telemetry:read');
    const all = await tenants.list();
    return {
      tenants: all
        .filter((t) => telemetryOptInAllows(t.telemetryOptIn, 'config'))
        .map((t) => ({
          slug: t.slug,
          telemetryOptIn: t.telemetryOptIn,
          telemetryOptInUpdatedAt: t.telemetryOptInUpdatedAt || null,
        })),
    };
  });

  // ---- hub-mediated cross-spoke async handoffs (#2266, opt-in via SPOKE_HANDOFFS_ENABLED=true) ----
  const spokeHandoffsReady = () => {
    if (!spokeHandoffs?.enabled) {
      throw new HttpError(404, 'hub-mediated cross-spoke handoffs are disabled on this hub');
    }
    return spokeHandoffs;
  };
  const requireSpokeHandoffActor = (principal, slug) => {
    if (principal?.kind === 'hub') return;
    if (
      principal?.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    ) {
      return;
    }
    if (principal?.kind === 'tenant' && principal.slug === slug) return;
    throw new HttpError(403, `tenant token for ${slug} or hub admin required`);
  };
  r.add('GET', '/api/spoke-handoffs', async ({ principal, query }) => {
    const svcHandoffs = spokeHandoffsReady();
    const isHubAdmin =
      principal?.kind === 'hub' ||
      (principal?.kind === 'human' &&
        principal.role === 'hub-admin' &&
        principal.binding === 'hub');
    if (!isHubAdmin) throw new HttpError(403, 'hub admin human or hub token required');
    return {
      handoffs: await svcHandoffs.listAll({
        slug: query.get('slug') || '',
        status: query.get('status') || '',
        limit: query.get('limit') || '50',
      }),
    };
  });
  r.add('POST', '/api/tenants/:slug/handoffs', async ({ principal, params, body }) => {
    const svcHandoffs = spokeHandoffsReady();
    requireSpokeHandoffActor(principal, params.slug);
    await tenants.mustExist(params.slug);
    if (body && typeof body.targetSlug === 'string' && body.targetSlug.trim()) {
      await tenants.mustExist(body.targetSlug.trim().toLowerCase());
    }
    const out = await svcHandoffs.create(params.slug, body, principal);
    return { status: out.created ? 201 : 200, body: out };
  });
  r.add('GET', '/api/tenants/:slug/handoffs', async ({ principal, params, query }) => {
    const svcHandoffs = spokeHandoffsReady();
    requireSpokeHandoffActor(principal, params.slug);
    await tenants.mustExist(params.slug);
    return {
      handoffs: await svcHandoffs.listForSpoke(params.slug, {
        status: query.get('status') || '',
        limit: query.get('limit') || '50',
      }),
    };
  });
  r.add('GET', '/api/tenants/:slug/handoffs/:id', async ({ principal, params }) => {
    const svcHandoffs = spokeHandoffsReady();
    requireSpokeHandoffActor(principal, params.slug);
    await tenants.mustExist(params.slug);
    return { handoff: await svcHandoffs.getForSpoke(params.slug, params.id, principal) };
  });
  r.add('POST', '/api/tenants/:slug/handoffs/:id/reply', async ({ principal, params, body }) => {
    const svcHandoffs = spokeHandoffsReady();
    requireSpokeHandoffActor(principal, params.slug);
    await tenants.mustExist(params.slug);
    return svcHandoffs.reply(params.slug, params.id, body, principal);
  });
  r.add('POST', '/api/tenants/:slug/handoffs/:id/followup', async ({ principal, params, body }) => {
    const svcHandoffs = spokeHandoffsReady();
    requireSpokeHandoffActor(principal, params.slug);
    await tenants.mustExist(params.slug);
    return svcHandoffs.followup(params.slug, params.id, body, principal);
  });

  // ---- cross-hub observer async handoffs (#2263, double opt-in) ----
  const maintainerHandoffsReady = () => {
    if (!effectiveObserverHandoffEnabled || !maintainerHandoffs?.enabled) {
      throw new HttpError(404, 'observer maintainer handoffs are disabled on this hub');
    }
    return maintainerHandoffs;
  };
  r.add('POST', '/api/maintainer-handoffs', async ({ principal, body }) => {
    const out = await maintainerHandoffsReady().create(body, principal);
    return { status: out.created ? 201 : 200, body: out };
  });
  r.add('GET', '/api/maintainer-handoffs', async ({ principal, query }) => {
    return {
      handoffs: await maintainerHandoffsReady().list(
        {
          status: query.get('status') || '',
          limit: query.get('limit') || '50',
        },
        principal,
      ),
    };
  });
  r.add('GET', '/api/maintainer-handoffs/:id', async ({ principal, params }) => {
    return { handoff: await maintainerHandoffsReady().get(params.id, principal) };
  });
  r.add('POST', '/api/maintainer-handoffs/:id/reply', async ({ principal, params, body }) => {
    return maintainerHandoffsReady().reply(params.id, body, principal);
  });
  r.add('POST', '/api/maintainer-handoffs/:id/followup', async ({ principal, params, body }) => {
    return maintainerHandoffsReady().followup(params.id, body, principal);
  });

  const requireAnyScope = (principal, scopes) => {
    if (principal.kind === 'hub') return;
    requireHumanBinding(principal);
    if (scopes.some((sc) => hasScope(principal, sc))) return;
    throw new HttpError(403, `scope ${scopes.join(' or ')} required`);
  };

  // ---- secrets: allowlisted provision, metadata only (provision plan 4.2) ----
  // Tenant route: tenant token (its own slug; tenant-- names only, enforced in secrets.js) or a persona with
  // secrets:provision / secrets:read-meta. Hub route: the hub token or an `admin`-role persona.
  const secretsReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!secrets || !secrets.enabled)
      throw new HttpError(
        503,
        'secret provision is not configured (SECRET_PROVISION_POLICY, GCP_PROJECT)',
      );
    return secrets;
  };
  const requireHubOrAdminPersona = (principal, scope) => {
    requireScope(principal, scope);
    if (principal.kind === 'hub-agent' && principal.role !== 'admin')
      throw new HttpError(403, 'hub-scoped secrets need the hub token or an admin persona');
  };
  r.add('POST', '/api/tenants/:slug/secrets', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'secrets:provision');
    await tenants.mustExist(params.slug);
    const out = await secretsReady().provision(params.slug, body, principal);
    return { status: out.created ? 201 : 200, body: out };
  });
  r.add('GET', '/api/tenants/:slug/secrets', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'secrets:read-meta');
    await tenants.mustExist(params.slug);
    return secretsReady().list(params.slug, principal);
  });
  r.add('POST', '/api/secrets', async ({ principal, body }) => {
    requireHubOrAdminPersona(principal, 'secrets:provision');
    const out = await secretsReady().provision(null, body, principal);
    return { status: out.created ? 201 : 200, body: out };
  });
  // Hub Pulse direct secret creation (#2303): human hub-admin only; creates container + version 1 atomically.
  r.add('POST', '/api/secrets/create', async ({ principal, body }) => {
    const out = await secretsReady().createWithValue(body, principal);
    return { status: 201, body: out };
  });
  // Secret entry (Casey, 2026-10-09): a person enters a value for a placeholder or a declared integration credential.
  // Humans only (hub-admin bound to hub, or a spoke-admin for its own tenant); every other principal, the hub token
  // included, is refused and audited `secret.value_denied`. Body {value, confirmationId, note?}; answer
  // {name, version, createdAt}. The value is never returned, logged or audited (secrets.js setValue).
  r.add('POST', '/api/secrets/:name/value', async ({ principal, params, body }) => {
    const consumeConfirmation = async (name, id) => {
      try {
        confirmations.consume({
          id,
          subject: principal.subject,
          action: VALUE_ACTION,
          payloadHash: valuePayloadHash(name),
          resource: valueResource(name),
        });
      } catch (err) {
        throw new HttpError(err.status || 403, err.message);
      }
    };
    const out = await secretsReady().setValue(params.name, body, principal, {
      consumeConfirmation,
    });
    return { status: 201, body: out };
  });
  // `?view=metadata` (hub Pulse Secrets page; a hub-admin human reaches it through HUMAN_ROUTES): platform--,
  // tenant-- and int-- names project-wide with version metadata, filtered by prefix / tenant / q. Without `view`
  // the hub-scoped list above is unchanged. Both are metadata only and audited `secrets.list`.
  r.add('GET', '/api/secrets', async ({ principal, query }) => {
    requireHubOrAdminPersona(principal, 'secrets:read-meta');
    const view = query.get('view');
    if (view === 'metadata') return secretsReady().inventory(parseInventoryQuery(query), principal);
    if (view) throw new HttpError(400, 'view must be metadata (or omitted)');
    return secretsReady().list(null, principal);
  });

  // ---- releases: the artifact catalog (provision plan 4.3) ----
  // Audited human hub-admin secret reveal/copy (#2303), kept outside the metadata-only secrets block.
  const effectiveSecretReveal =
    secretReveal ||
    (secrets
      ? new SecretReveal({
          gcp: secrets.gcp,
          audit: secrets.audit,
          policy: secrets.policy,
          hubSlug: secrets.hubSlug,
          now: secrets.now,
        })
      : null);
  r.add('POST', '/api/secrets/:name/reveal', async ({ principal, params, body }) => {
    if (!effectiveSecretReveal?.enabled)
      throw new HttpError(503, 'secret reveal is not configured');
    return effectiveSecretReveal.reveal(params.name, body, principal);
  });
  // Reads: releases:read, or repos:read / tenants:read for persona tokens minted before the scope existed.
  // Manual records: hub token only, ticket required. Adoption is a request kind, not a route here.
  const releasesReady = () => {
    if (!releases) throw new HttpError(503, 'release catalog is not configured');
    return releases;
  };
  r.add('GET', '/api/releases', async ({ principal, query }) => {
    requireAnyScope(principal, ['releases:read', 'repos:read', 'tenants:read']);
    return releasesReady().list({
      kind: query.get('kind'),
      name: query.get('name'),
      pack: query.get('pack'),
      channel: query.get('channel'),
      provenance: query.get('provenance'),
      limit: query.get('limit') || undefined,
    });
  });
  r.add('GET', '/api/releases/manifests', async ({ principal, query }) => {
    requireAnyScope(principal, ['releases:read', 'repos:read', 'tenants:read']);
    return releasesReady().listManifests({
      provenance: query.get('provenance'),
      limit: query.get('limit') || undefined,
    });
  });
  r.add('GET', '/api/releases/:id', async ({ principal, params }) => {
    requireAnyScope(principal, ['releases:read', 'repos:read', 'tenants:read']);
    const rel = await releasesReady().get(params.id);
    if (!rel) throw new HttpError(404, 'unknown release');
    return rel;
  });
  r.add('POST', '/api/releases', async ({ principal, body }) => {
    requireHub(principal);
    return { status: 201, body: await releasesReady().recordManual(body, principal) };
  });
  // Build = dispatch one allowlisted workflow (or, deprecated, run one Cloud Build trigger) at the head of main
  // (ADR-008 (3), HC11, plan unit A7); 202, the row arrives through the release ingest when the build succeeds.
  // POST /api/releases/intake is not here: createReleaseIntakeHook serves it beside the webhooks.
  r.add('POST', '/api/releases/build', async ({ principal, body }) => {
    requireScope(principal, 'releases:build');
    return { status: 202, body: await releasesReady().build(body, principal) };
  });
  // Adopt = open a pack-pin / image-pin request for the release (requests:create; tenant tokens never adopt).
  // Approval then opens the fleet PR (delegated for the canary target, human otherwise).
  r.add('POST', '/api/releases/:id/adopt', async ({ principal, params, body }) => {
    requireScope(principal, 'requests:create');
    const release = await releasesReady().get(params.id);
    if (!release) throw new HttpError(404, 'unknown release');
    const canary = await requests.loadCanary();
    const t = Requests.adoptTarget(release, body.target, {
      canary,
      hubSlug: requests.hubSlug,
      releaseTargets: requests.releaseTargets,
    });
    await tenants.mustExist(t.slug);
    const summary = String(
      body.summary ||
        `adopt ${release.kind} ${release.name} ${release.version || release.digest.slice(0, 19)} -> ${t.target}`,
    ).slice(0, 500);
    const input = validateRequestInput({
      kind: t.kind,
      summary,
      payload: {
        releaseId: release.id,
        target: t.target,
        releaseName: release.name,
        digest: release.digest,
        version: release.version || '',
      },
    });
    return { status: 201, body: await requests.create(t.slug, input, principal) };
  });

  // ---- runners (PRD 9.3) ----
  const runnersReady = () => {
    if (!runners) throw new HttpError(503, 'runners are not configured');
    return runners;
  };
  r.add('POST', '/api/runners', async ({ principal, body }) => {
    requireScope(principal, 'runners:create');
    const svcRunners = runnersReady();
    if (!svcRunners.enabled && typeof svcRunners.directives?.create !== 'function')
      throw new HttpError(
        503,
        'runners are not configured (RUNNER_JOB_TEMPLATE_PATH / Kubernetes client)',
      );
    // Card reference only. An inline brief, including a pull repair, is 400 and creates nothing.
    return {
      status: 201,
      body: await svcRunners.dispatchCard(body, principal, { route: 'operator' }),
    };
  });
  r.add('GET', '/api/runners', async ({ principal, query }) => {
    requireScope(principal, 'runners:read');
    return runnersReady().list({
      slug: query.get('slug') || undefined,
      status: query.get('status') || undefined,
      limit: Number(query.get('limit')) || 100,
    });
  });
  const seatSpendSources = () => ({
    spend: spend || fleetSpend?.spend || null,
    spendAggregate: spendAggregate || fleetSpend?.aggregate || null,
  });
  const seatRangeTo = (query, range) => {
    const raw = query.get('to');
    if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) return raw.trim();
    return range.to || undefined;
  };
  r.add('GET', '/api/runners/report', async ({ principal, query }) => {
    requireScope(principal, 'runners:read');
    const svc = runnersReady();
    const run = String(query.get('run') || '').trim();
    if (run) return svc.auditRecord({ runId: run, slug: query.get('slug') || undefined });
    const range = reportTimeRange(query);
    const { spend: sp, spendAggregate: agg } = seatSpendSources();
    const toBound = sp?.enabled || agg?.enabled ? seatRangeTo(query, range) : range.to;
    return svc.metrics({
      slug: query.get('slug') || undefined,
      limit: Number(query.get('limit')) || 200,
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
      ...(sp?.enabled ? { spend: sp } : {}),
      ...(agg?.enabled ? { spendAggregate: agg } : {}),
      ...(sp?.enabled || agg?.enabled ? (toBound ? { seatTo: toBound } : {}) : {}),
      ...(buildAcceptance ? { buildAcceptance } : {}),
    });
  });
  // Spoke build lane cost per build and cost per accepted build over S121 date range (L217, L305, L401; PL F12).
  // Registered before /api/runners/:id so the router matches it first.
  r.add('GET', '/api/runners/builds', async ({ principal, query }) => {
    requireScope(principal, 'runners:read');
    const svc = runnersReady();
    const range = reportTimeRange(query);
    return svc.builds({
      slug: query.get('slug') || undefined,
      limit: Number(query.get('limit')) || 200,
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
      target: query.get('target') || undefined,
      track: query.get('track') || undefined,
      cardId: query.get('cardId') || undefined,
      buildId: query.get('buildId') || undefined,
      ...(buildAcceptance ? { buildAcceptance } : {}),
    });
  });
  // Daily seat spend and tokens per day beside the ledger (L220; PL Q15a).
  // Registered before /api/runners/:id.
  r.add('GET', '/api/runners/seat-spend', async ({ principal, query }) => {
    if (!hasScope(principal, 'runners:read') && !hasScope(principal, 'cost:read')) {
      throw new HttpError(403, 'scope runners:read or cost:read required');
    }
    const svc = runnersReady();
    const range = reportTimeRange(query);
    const { spend: sp, spendAggregate: agg } = seatSpendSources();
    const toVal = seatRangeTo(query, range);
    return svc.seatSpend({
      slug: query.get('slug') || undefined,
      ...(range.from ? { from: range.from } : {}),
      ...(toVal ? { to: toVal } : {}),
      spend: sp,
      spendAggregate: agg,
    });
  });
  // Spoke build lane hub-wide counted refused-request summary (PL F14, Section 10 Q1).
  // Registered before /api/runners/:id so the router matches it first.
  const refusedRequestsReady = () => {
    if (!refusedRequests) throw new HttpError(503, 'refused build requests log is not configured');
    return refusedRequests;
  };
  r.add('GET', '/api/runners/refusals', async ({ principal, query }) => {
    if (principal.kind === 'human') {
      if (principal.role !== 'hub-admin' || principal.binding !== 'hub') {
        throw new HttpError(403, 'hub-admin required');
      }
    } else if (principal.kind === 'assistant') {
      if (principal.tier !== 'restricted' || principal.binding !== 'hub') {
        throw new HttpError(403, 'restricted hub assistant required');
      }
      requireScope(principal, 'assistant:policy-read');
    } else {
      requireScope(principal, 'runners:read');
    }
    return refusedRequestsReady().getHubRefusalSummary({
      missingCapability: query.get('missingCapability') || query.get('capability') || null,
      since: query.get('since') || null,
    });
  });
  // Software Factory Phase 2 (unit S205): append-only eval run record, gated by
  // softwareFactory.enabled && softwareFactory.evalGate. Registered before /api/runners/:id.
  r.add('POST', '/api/runners/evals', async ({ principal, body }) => {
    requireScope(principal, 'runners:create');
    const sf = softwareFactory ?? runners?.cfg?.softwareFactory ?? null;
    const result = await recordEvalRun({
      audit,
      softwareFactory: sf,
      body,
      actor: actorOf(principal),
      slug: runners?.cfg?.hubSlug || hubSlug,
    });
    if (!result.enabled) {
      return { status: 200, body: { ok: true, enabled: false, recorded: false } };
    }
    return { status: 201, body: { ok: true, ...result } };
  });
  // Registered before /api/runners/:id (the router matches in registration order): a work-topology
  // unit 1 inert seam, 503 until unit 14's module is wired.
  r.add('GET', '/api/runners/lifecycle', async ({ principal, query }) => {
    requireScope(principal, 'runners:read');
    if (!lifecycleTelemetry)
      throw new HttpError(503, 'lifecycle telemetry is not configured (work-topology unit 14)');
    return lifecycleTelemetry.records({
      slug: query.get('slug') || undefined,
      limit: Number(query.get('limit')) || 100,
    });
  });
  r.add('GET', '/api/runners/:id', async ({ principal, params }) => {
    if (!(principal.kind === 'runner' && principal.runnerId === params.id))
      requireScope(principal, 'runners:read');
    return runnersReady().mustGet(params.id);
  });
  const runnerNotificationsReady = () => {
    if (!runnerNotifications)
      throw new HttpError(503, 'runner terminal notifications are not configured');
    return runnerNotifications;
  };
  r.add('GET', '/api/runners/:id/subscription', async ({ principal, params }) => {
    requireScope(principal, 'runners:read');
    const runner = runners ? await runners.get(params.id) : null;
    return runnerNotificationsReady().inspectForPrincipal(principal, params.id, { runner });
  });
  r.add('POST', '/api/runners/:id/subscription', async ({ principal, params, body }) => {
    requireScope(principal, 'runners:create');
    const runner = await runnersReady().mustGet(params.id);
    const out = await runnerNotificationsReady().subscribeForPrincipal(principal, runner, body);
    return { status: out.created ? 201 : 200, body: out };
  });
  // Same-tenant source read (spoke website authoring and governed app source). One allowlisted text
  // file from the tenant's content repository (default when `repo` is omitted) or an explicitly
  // configured secondary/app repository (`?repo=owner/name` with explicit `sourcePaths`) at `main`
  // or one 40-hex commit id, plus that commit id and the file's git blob id. Not a runner op: no
  // branch, push, merge, or publish. A branch name, a tag, or a short sha is refused. Tenant token
  // for this slug, or the hub token. Hub-agent and runner tokens are refused here
  // (requireTenantScope), and the route is not on HUMAN_ROUTES.
  r.add('GET', '/api/tenants/:slug/source', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    if (!tenantSource) throw new HttpError(503, 'source reads are not configured');
    await tenants.mustExist(params.slug);
    return tenantSource.read({
      slug: params.slug,
      repo: query.get('repo') || undefined,
      path: query.get('path'),
      ref: query.get('ref'),
      actor: actorOf(principal),
    });
  });
  // Session admission for a card dispatch. The spoke proxy calls this with the
  // gateway plugin's `x-axle-agent` (the OpenClaw session persona). The body is
  // `{ cardId }` only. `x-axle-persona` is not read. This path is not on the
  // spoke proxy allowlist, so a tool call cannot mint a grant by naming a persona.
  r.add('POST', '/api/tenants/:slug/dispatch-grants', async ({ principal, params, body, req }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    const cardId = grantCardId(body);
    const persona = admittedAgent(req.headers['x-axle-agent']);
    if (!cardId || !persona || !PERSONA_RE.test(persona))
      throw new HttpError(403, 'dispatch grant refused');
    const svc = runnersReady();
    await svc.grants.issue({
      slug: params.slug,
      persona,
      operation: CARD_READ,
      cardId,
    });
    return { status: 201, body: { ok: true } };
  });
  // ---- tenant-scoped runners (spoke wiki, docs/runbooks/spoke-wiki.md; card briefs, plan C60) ----
  // A tenant token (through its sidecar proxy) or the hub token; hub personas never. The repo is one of
  // the tenant's RUNNER_TENANT_REPOS entries (its content repository by default) and the ops are that
  // entry's ops on its paths, narrowed by the brief's `owns`, enforced before a Job exists; the runner is
  // recorded on the tenant. `x-axle-persona` names the actor. It does not authorize the card read.
  // The body is {card} only, except site_preview_push: pullRequest false, branch site-preview/<slug>,
  // task.kind edit, every op under site/. That shape pushes the preview branch and opens no pull request.
  r.add('POST', '/api/tenants/:slug/runners', async ({ principal, params, body, req }) => {
    if (principal.kind === 'hub-agent') {
      throw new HttpError(
        403,
        'token is not scoped to this tenant; hub-agent principals dispatch cards via POST /api/runners',
      );
    }
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    const svcRunners = runnersReady();
    if (!svcRunners.enabled && typeof svcRunners.directives?.create !== 'function')
      throw new HttpError(
        503,
        'runners are not configured (RUNNER_JOB_TEMPLATE_PATH / Kubernetes client)',
      );
    let dispatchExpectedOwner = '';
    if (issueOwnership && principal.kind === 'tenant') {
      const ownershipCaller = resolveSpokeOwnershipPrincipal(principal, req);
      dispatchExpectedOwner = ownerIdentityForPrincipal(ownershipCaller);
    }
    return {
      status: 201,
      body: await svcRunners.dispatchCard(body, principal, {
        slug: params.slug,
        route: 'tenant',
        // Spoke proxy forwards the turn's X-Axle-Actor. A brief field cannot name one.
        // A hub-agent turn also forwards the audit line. A person is an Entra object id.
        actor: req.headers['x-axle-actor'],
        hubAgentAudit: req.headers['x-axle-hub-agent-audit'],
        // Session persona stamped by the gateway plugin. Not x-axle-persona.
        admittedPersona: req.headers['x-axle-agent'],
        ...(dispatchExpectedOwner ? { expectedOwner: dispatchExpectedOwner } : {}),
        // Requester session from the same turn binding, stored only when it
        // names that persona. Absent or mismatched: the run posts nothing.
        requesterSession: requesterSessionFromTurn(
          req.headers['x-axle-turn'],
          admittedAgent(req.headers['x-axle-agent']),
        ),
      }),
    };
  });
  r.add('GET', '/api/tenants/:slug/runners', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    return runnersReady().list({
      slug: params.slug,
      status: query.get('status') || undefined,
      limit: Number(query.get('limit')) || 100,
    });
  });
  r.add('GET', '/api/tenants/:slug/runners/report', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    await tenants.mustExist(params.slug);
    const svc = runnersReady();
    const run = String(query.get('run') || '').trim();
    if (run) return svc.auditRecord({ runId: run, slug: params.slug });
    const range = reportTimeRange(query);
    const { spend: sp, spendAggregate: agg } = seatSpendSources();
    const toBound = sp?.enabled || agg?.enabled ? seatRangeTo(query, range) : range.to;
    return svc.metrics({
      slug: params.slug,
      limit: Number(query.get('limit')) || 200,
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
      ...(sp?.enabled ? { spend: sp } : {}),
      ...(agg?.enabled ? { spendAggregate: agg } : {}),
      ...(sp?.enabled || agg?.enabled ? (toBound ? { seatTo: toBound } : {}) : {}),
      ...(buildAcceptance ? { buildAcceptance } : {}),
    });
  });
  // Tenant-scoped cost per build and cost per accepted build over S121 date range (L217, L305, L401; PL F12).
  // Registered before /api/tenants/:slug/runners/:id.
  r.add('GET', '/api/tenants/:slug/runners/builds', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    await tenants.mustExist(params.slug);
    const svc = runnersReady();
    const range = reportTimeRange(query);
    return svc.builds({
      slug: params.slug,
      limit: Number(query.get('limit')) || 200,
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
      target: query.get('target') || undefined,
      track: query.get('track') || undefined,
      cardId: query.get('cardId') || undefined,
      buildId: query.get('buildId') || undefined,
      ...(buildAcceptance ? { buildAcceptance } : {}),
    });
  });
  // Tenant-scoped daily seat spend and tokens per day beside the ledger (L220; PL Q15a).
  // Registered before /api/tenants/:slug/runners/:id.
  r.add('GET', '/api/tenants/:slug/runners/seat-spend', async ({ principal, params, query }) => {
    if (principal.kind === 'hub-agent') {
      if (!hasScope(principal, 'runners:read') && !hasScope(principal, 'cost:read')) {
        throw new HttpError(403, 'scope runners:read or cost:read required');
      }
    } else {
      requireTenantOrScope(principal, params.slug, 'runners:read');
    }
    await tenants.mustExist(params.slug);
    const svc = runnersReady();
    const range = reportTimeRange(query);
    const { spend: sp, spendAggregate: agg } = seatSpendSources();
    const toVal = seatRangeTo(query, range);
    return svc.seatSpend({
      slug: params.slug,
      ...(range.from ? { from: range.from } : {}),
      ...(toVal ? { to: toVal } : {}),
      spend: sp,
      spendAggregate: agg,
    });
  });
  r.add('GET', '/api/tenants/:slug/runners/:id', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    const runner = await runnersReady().mustGet(params.id);
    if (runner.slug !== params.slug) throw new HttpError(404, 'unknown runner');
    return runner;
  });
  r.add('GET', '/api/tenants/:slug/runners/:id/subscription', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    await tenants.mustExist(params.slug);
    const runner = runners ? await runners.get(params.id) : null;
    return runnerNotificationsReady().inspectForPrincipal(principal, params.id, {
      slug: params.slug,
      runner,
    });
  });
  r.add(
    'POST',
    '/api/tenants/:slug/runners/:id/subscription',
    async ({ principal, params, body }) => {
      if (principal.kind === 'hub-agent') {
        throw new HttpError(
          403,
          'token is not scoped to this tenant; hub-agent principals subscribe via POST /api/runners/:id/subscription',
        );
      }
      requireTenantScope(principal, params.slug);
      await tenants.mustExist(params.slug);
      const runner = await runnersReady().mustGet(params.id);
      const out = await runnerNotificationsReady().subscribeForPrincipal(principal, runner, body, {
        slug: params.slug,
      });
      return { status: out.created ? 201 : 200, body: out };
    },
  );
  // Planning documents (spoke project workflow, documents provider `repo`): the briefing persona marks its draft PR
  // ready once the card review approved it; RUNNER_REPO_POLICIES readyPaths bound which PRs qualify.
  r.add('POST', '/api/runners/:id/ready', async ({ principal, params }) => {
    requireScope(principal, 'runners:create');
    return runnersReady().markReady(params.id, principal);
  });
  // Hub token only (merged #1062). The seam beneath (runners.cancel) also authorizes the
  // generation's dispatch owner and records an optional `reason` (work-topology unit 1, F22);
  // tenant tokens, bootstrap tokens, other hub-agent tokens and human principals are refused here.
  // The Job is deleted the same way a timeout deletes it. The branch and any pull request stay.
  r.add('POST', '/api/runners/:id/cancel', async ({ principal, params, body }) => {
    requireHub(principal);
    return runnersReady().cancel(params.id, principal, { reason: body?.reason });
  });
  r.add('POST', '/api/runners/:id/claim', async ({ principal, params }) =>
    runnersReady().claim(params.id, principal),
  );
  // Coding completion for the runner bootstrap only. The hub gateway runs the
  // subscription chain. The body is not a credential, and the answer is not one.
  r.add('POST', '/api/runners/:id/coding-turn', async ({ principal, params, body, req }) =>
    runnersReady().codingTurn(params.id, body, principal, {
      token: parseBearer(req.headers.authorization) || '',
      litellmFallback: acceptsClientLitellmFallback(req.headers[LITELLM_FALLBACK_HEADER]),
    }),
  );
  r.add('POST', '/api/runners/:id/github-token', async ({ principal, params }) =>
    runnersReady().refreshGithubToken(params.id, principal),
  );
  r.add('POST', '/api/runners/:id/progress', async ({ principal, params, body }) =>
    runnersReady().progress(params.id, validateRunnerProgressInput(body), principal),
  );
  r.add('POST', '/api/runners/:id/result', async ({ principal, params, body }) =>
    runnersReady().complete(params.id, validateRunnerResultInput(body), principal),
  );
  // ---- work-topology inert seams (agent runner work topology plan, unit 1) ----
  // These routes exist from unit 1 so every later unit ships as new modules plus at most one legacy
  // file; each answers 503 until its owning unit's module is constructed and wired in server.js.
  r.add('GET', '/api/cards/:cardId/dispatch-readiness', async ({ principal, params }) => {
    requireScope(principal, 'runners:read');
    if (!dispatchReadiness)
      throw new HttpError(503, 'dispatch readiness is not configured (work-topology unit 3)');
    return dispatchReadiness.readiness({ cardId: params.cardId });
  });
  r.add('POST', '/api/cards/lint', async ({ principal, body }) => {
    requireScope(principal, 'runners:create');
    if (!cardLint) throw new HttpError(503, 'card lint is not configured (work-topology unit 3)');
    return cardLint.lint(body);
  });
  r.add('GET', '/api/cards/:cardId/dispatch-state', async ({ principal, params }) => {
    requireScope(principal, 'runners:read');
    if (!dispatchState)
      throw new HttpError(503, 'dispatch state is not configured (work-topology unit 4)');
    return dispatchState.state({ cardId: params.cardId });
  });
  r.add('POST', '/api/runners/:id/plan/accept', async ({ principal, params, body }) => {
    requireScope(principal, 'runners:create');
    if (!scoutPlan)
      throw new HttpError(503, 'scout plan acceptance is not configured (work-topology unit 6)');
    return scoutPlan.accept(params.id, body, principal);
  });
  r.add('POST', '/api/runners/:id/continue', async ({ principal, params, body }) => {
    requireScope(principal, 'runners:create');
    if (!generations)
      throw new HttpError(503, 'generation continuation is not configured (work-topology unit 8)');
    return generations.continue(params.id, body, principal);
  });
  r.add('POST', '/api/runners/:id/redirect', async ({ principal, params, body }) => {
    requireScope(principal, 'runners:create');
    if (!generations)
      throw new HttpError(503, 'generation redirect is not configured (work-topology unit 8)');
    return generations.redirect(params.id, body, principal);
  });

  // ---- reviews (reviewer persona) ----
  const reviewsReady = () => {
    if (!reviews) throw new HttpError(503, 'reviews are not configured');
    return reviews;
  };
  const requireReviewRead = (principal) => {
    if (principal.kind === 'hub') return;
    if (hasScope(principal, 'reviews:post') || hasScope(principal, 'runners:read')) return;
    throw new HttpError(403, 'scope reviews:post or runners:read required');
  };
  // Tenant reviews (spoke wiki) are tenant content: a hub persona lists, reads, diffs or decides none of
  // them (the hub token, held by a human, may). The tenant reaches its own through the routes below.
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const hubSlugOf = () => (runners && runners.cfg && runners.cfg.hubSlug) || 'hub';
  const fenceTenantReview = (principal, review) => {
    if (principal.kind === 'hub-agent' && review.slug !== hubSlugOf())
      throw new HttpError(403, 'tenant reviews are not readable by hub personas');
  };
  r.add('GET', '/api/reviews', async ({ principal, query }) => {
    requireReviewRead(principal);
    const rows = await reviewsReady().list({
      status: query.get('status') || undefined,
      limit: Number(query.get('limit')) || 100,
    });
    return principal.kind === 'hub-agent' ? rows.filter((rv) => rv.slug === hubSlugOf()) : rows;
  });
  r.add('GET', '/api/reviews/:id', async ({ principal, params }) => {
    requireReviewRead(principal);
    const review = await reviewsReady().mustGet(params.id);
    fenceTenantReview(principal, review);
    return review;
  });
  r.add('GET', '/api/reviews/:id/diff', async ({ principal, params }) => {
    requireScope(principal, 'reviews:post');
    fenceTenantReview(principal, await reviewsReady().mustGet(params.id));
    return reviewsReady().diff(params.id);
  });
  // MC22 (merge-classes plan M3): a review row for any open PR on an allowlisted hub repo, whatever its author.
  // Runner PRs keep the requestForRunner path; self-review is refused inside requestManual (R4).
  r.add('POST', '/api/reviews', async ({ principal, body }) => {
    requireScope(principal, 'reviews:write');
    if (!body?.repo || !body?.prNumber) throw new HttpError(400, 'repo and prNumber are required');
    if (body.fresh !== undefined && typeof body.fresh !== 'boolean')
      throw new HttpError(400, 'fresh must be a boolean');
    if (body.reason !== undefined && typeof body.reason !== 'string')
      throw new HttpError(400, 'reason must be a string');
    return {
      status: 201,
      body: await reviewsReady().requestManual({
        repo: body.repo,
        prNumber: Number(body.prNumber),
        actor: actorOf(principal),
        principal,
        fresh: body.fresh === true,
        headSha: body.headSha ?? body.head_sha ?? undefined,
        reason: body.reason ?? undefined,
      }),
    };
  });
  const checkfixReady = () => {
    if (!checkfix) throw new HttpError(503, 'check-fix loop is not configured');
    checkfix.requireEnabled();
    return checkfix;
  };
  r.add('POST', '/api/reviews/:id/decision', async ({ principal, params, body }) => {
    requireScope(principal, 'reviews:post');
    const input = validateDecisionInput(body);
    fenceTenantReview(principal, await reviewsReady().mustGet(params.id));
    return reviewsReady().decide(params.id, input, principal, {
      callerKind: mergeCallerKind(principal, assistantQueue?.assistantAccounts),
    });
  });
  // Work-Topology unit 7 + Spoke Build Lane L219 (WT F19, PL F11): hub check-fix loop state & step.
  r.add('GET', '/api/reviews/:id/check-fix', async ({ principal, params }) => {
    requireReviewRead(principal);
    const review = await reviewsReady().mustGet(params.id);
    fenceTenantReview(principal, review);
    return checkfixReady().state(review);
  });
  r.add('POST', '/api/reviews/:id/check-fix', async ({ principal, params, body }) => {
    requireScope(principal, 'runners:create');
    const review = await reviewsReady().mustGet(params.id);
    fenceTenantReview(principal, review);
    return checkfixReady().step(review, { principal, input: body || {} });
  });
  // ---- tenant-scoped reviews (spoke wiki): the tenant's reviewer persona, through its sidecar proxy ----
  const tenantReview = async (principal, slug, id) => {
    requireTenantScope(principal, slug);
    const review = await reviewsReady().mustGet(id);
    if (review.slug !== slug) throw new HttpError(404, 'unknown review');
    return review;
  };
  r.add('GET', '/api/tenants/:slug/reviews', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    return reviewsReady().list({
      slug: params.slug,
      status: query.get('status') || undefined,
      repo: query.get('repo') || undefined,
      prNumber: query.get('prNumber') || query.get('pr') || undefined,
      headSha: query.get('headSha') || query.get('sha') || undefined,
      limit: Number(query.get('limit')) || 100,
    });
  });
  r.add('POST', '/api/tenants/:slug/reviews', async ({ principal, params, body }) => {
    requireTenantScope(principal, params.slug);
    await tenants.mustExist(params.slug);
    if (!body?.repo || !body?.prNumber) throw new HttpError(400, 'repo and prNumber are required');
    return {
      status: 201,
      body: await reviewsReady().requestTenantManual({
        slug: params.slug,
        repo: body.repo,
        prNumber: Number(body.prNumber),
        headSha: body.headSha ?? body.head_sha ?? undefined,
        actor: actorOf(principal),
        principal,
      }),
    };
  });
  r.add('GET', '/api/tenants/:slug/reviews/:id', async ({ principal, params }) =>
    tenantReview(principal, params.slug, params.id),
  );
  r.add('GET', '/api/tenants/:slug/reviews/:id/diff', async ({ principal, params, query }) => {
    await tenantReview(principal, params.slug, params.id);
    return reviewsReady().diff(params.id, {
      page: query.get('page') ?? undefined,
      offset: query.get('offset') ?? undefined,
      limit: query.get('limit') ?? undefined,
      headSha: query.get('headSha') || query.get('sha') || undefined,
    });
  });
  // Spoke Build Lane unit L207 (PRD section 8 phase 2, F11): structured check runs & commit statuses on the head sha.
  r.add('GET', '/api/tenants/:slug/reviews/:id/checks', async ({ principal, params, query }) => {
    const review = await tenantReview(principal, params.slug, params.id);
    return reviewsReady().checks(params.id, {
      review,
      headSha: query.get('headSha') || query.get('sha') || undefined,
    });
  });
  // Lookup pull evidence, paginated diffs, files, and checks by (repo, prNumber, headSha?) — covers external and merged PRs.
  r.add('GET', '/api/tenants/:slug/pulls/:number', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const rawNum = String(params.number || '').trim();
    if (!/^[1-9]\d*$/.test(rawNum)) throw new HttpError(400, 'invalid pull request number');
    const repo = query.get('repo') || null;
    if (repo != null && !REPO_RE.test(repo)) throw new HttpError(400, 'invalid repo');
    return reviewsReady().lookupPullEvidence(params.slug, Number(rawNum), {
      repo,
      headSha: query.get('headSha') || query.get('sha') || undefined,
    });
  });
  r.add('GET', '/api/tenants/:slug/pulls/:number/diff', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const rawNum = String(params.number || '').trim();
    if (!/^[1-9]\d*$/.test(rawNum)) throw new HttpError(400, 'invalid pull request number');
    const repo = query.get('repo') || null;
    if (repo != null && !REPO_RE.test(repo)) throw new HttpError(400, 'invalid repo');
    return reviewsReady().diffForPull(params.slug, Number(rawNum), {
      repo,
      headSha: query.get('headSha') || query.get('sha') || undefined,
      page: query.get('page') ?? undefined,
      offset: query.get('offset') ?? undefined,
      limit: query.get('limit') ?? undefined,
    });
  });
  r.add('GET', '/api/tenants/:slug/pulls/:number/files', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const rawNum = String(params.number || '').trim();
    if (!/^[1-9]\d*$/.test(rawNum)) throw new HttpError(400, 'invalid pull request number');
    const repo = query.get('repo') || null;
    if (repo != null && !REPO_RE.test(repo)) throw new HttpError(400, 'invalid repo');
    const { repo: resolvedRepo } = await reviewsReady().resolveTenantPullRepo(
      params.slug,
      Number(rawNum),
      { repo },
    );
    return reposReady().pullFiles({
      repo: resolvedRepo,
      number: Number(rawNum),
      headSha: query.get('headSha') || query.get('sha') || undefined,
      page: query.get('page') ?? undefined,
      perPage: query.get('per_page') ?? undefined,
      patchOffset: query.get('patchOffset') ?? undefined,
      patchLimit: query.get('patchLimit') ?? undefined,
      actor: actorOf(principal),
      spoke: true,
      slug: params.slug,
    });
  });
  r.add('GET', '/api/tenants/:slug/pulls/:number/checks', async ({ principal, params, query }) => {
    requireTenantScope(principal, params.slug);
    const rawNum = String(params.number || '').trim();
    if (!/^[1-9]\d*$/.test(rawNum)) throw new HttpError(400, 'invalid pull request number');
    const repo = query.get('repo') || null;
    if (repo != null && !REPO_RE.test(repo)) throw new HttpError(400, 'invalid repo');
    return reviewsReady().checksForPull(params.slug, Number(rawNum), {
      repo,
      headSha: query.get('headSha') || query.get('sha') || undefined,
    });
  });
  r.add('POST', '/api/tenants/:slug/reviews/:id/decision', async ({ principal, params, body }) => {
    const input = validateDecisionInput(body);
    await tenantReview(principal, params.slug, params.id);
    return reviewsReady().decide(params.id, input, principal, {
      callerKind: mergeCallerKind(principal, assistantQueue?.assistantAccounts),
    });
  });
  // Spoke Build Lane unit L219 (PL F11) + WT F19: machine-enforced check-fix loop on tenant routes.
  r.add('GET', '/api/tenants/:slug/reviews/:id/check-fix', async ({ principal, params }) => {
    const review = await tenantReview(principal, params.slug, params.id);
    return checkfixReady().state(review);
  });
  r.add('POST', '/api/tenants/:slug/reviews/:id/check-fix', async ({ principal, params, body }) => {
    const review = await tenantReview(principal, params.slug, params.id);
    return checkfixReady().step(review, { principal, input: body || {} });
  });

  // ---- spoke build lane acceptance bound to the exact commit SHA (PL F9, Q5c, unit L303) ----
  const buildAcceptanceReady = () => {
    if (!buildAcceptance) throw new HttpError(503, 'build acceptance is not configured');
    return buildAcceptance;
  };
  r.add(
    'GET',
    '/api/tenants/:slug/builds/:buildId/acceptance',
    async ({ principal, params, query }) => {
      if (principal.kind !== 'human') {
        requireTenantOrScope(principal, params.slug, 'runners:read');
      }
      await tenants.mustExist(params.slug);
      const currentCommitSha = query.get('currentCommitSha') || query.get('headSha') || null;
      const contentChanged = query.get('contentChanged') !== 'false';
      return buildAcceptanceReady().get(params.slug, params.buildId, {
        currentCommitSha,
        contentChanged,
      });
    },
  );
  r.add(
    'POST',
    '/api/tenants/:slug/builds/:buildId/accept',
    async ({ principal, params, body }) => {
      if (principal.kind === 'tenant' && principal.slug !== params.slug) {
        throw new HttpError(403, 'token is not scoped to this tenant');
      }
      await tenants.mustExist(params.slug);
      return buildAcceptanceReady().accept(params.slug, params.buildId, body, principal);
    },
  );

  // ---- spoke build lane built-artefact register & model-free scheduled checks (PL F13, Q10, N4) ----
  const artefactRegisterReady = () => {
    if (!artefactRegister) throw new HttpError(503, 'built-artefact register is not configured');
    return artefactRegister;
  };
  r.add('POST', '/api/tenants/:slug/builds/artefacts', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'runners:create');
    await tenants.mustExist(params.slug);
    const res = await artefactRegisterReady().registerBuiltArtefact(params.slug, body, {
      actor: actorOf(principal),
    });
    return { status: res.created ? 201 : 200, body: res.artefact };
  });
  r.add('GET', '/api/tenants/:slug/builds/artefacts', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    await tenants.mustExist(params.slug);
    const artefacts = await artefactRegisterReady().listBuiltArtefacts(params.slug, {
      target: query.get('target') || null,
      status: query.get('status') || null,
      limit: Number(query.get('limit')) || 200,
    });
    return { tenantSlug: params.slug, count: artefacts.length, artefacts };
  });
  // Registered before /api/tenants/:slug/builds/artefacts/:id so check-all matches statically.
  r.add(
    'POST',
    '/api/tenants/:slug/builds/artefacts/check-all',
    async ({ principal, params, body }) => {
      requireTenantOrScope(principal, params.slug, 'runners:create');
      await tenants.mustExist(params.slug);
      return artefactRegisterReady().runScheduledArtefactChecks(params.slug, {
        actor: actorOf(principal),
        target: body?.target || null,
        limit: Number(body?.limit) || 200,
      });
    },
  );
  r.add('GET', '/api/tenants/:slug/builds/artefacts/:id', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    await tenants.mustExist(params.slug);
    const art = await artefactRegisterReady().getBuiltArtefact(params.slug, params.id);
    if (!art) throw new HttpError(404, 'unknown built artefact');
    return art;
  });
  r.add('DELETE', '/api/tenants/:slug/builds/artefacts/:id', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'runners:create');
    await tenants.mustExist(params.slug);
    const deleted = await artefactRegisterReady().deleteBuiltArtefact(params.slug, params.id, {
      actor: actorOf(principal),
    });
    if (!deleted) throw new HttpError(404, 'unknown built artefact');
    return { deleted: true, id: params.id };
  });
  r.add('POST', '/api/tenants/:slug/builds/artefacts/:id/check', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'runners:create');
    await tenants.mustExist(params.slug);
    return artefactRegisterReady().runBuiltArtefactCheck(params.slug, params.id, {
      actor: actorOf(principal),
    });
  });

  // ---- spoke build lane counted refused-request log (PL F14, Section 10 Q1, N4) ----
  r.add('POST', '/api/tenants/:slug/builds/refusals', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'runners:create');
    await tenants.mustExist(params.slug);
    const record = await refusedRequestsReady().recordRefusedBuildRequest(params.slug, body, {
      actor: actorOf(principal),
    });
    return { status: 201, body: record };
  });
  r.add('GET', '/api/tenants/:slug/builds/refusals', async ({ principal, params, query }) => {
    requireTenantOrScope(principal, params.slug, 'runners:read');
    await tenants.mustExist(params.slug);
    return refusedRequestsReady().listTenantRefusedRequests(params.slug, {
      missingCapability: query.get('missingCapability') || query.get('capability') || null,
      since: query.get('since') || null,
      limit: Number(query.get('limit')) || 200,
    });
  });

  // ---- digest and docs (Fleet Operations Guide loop, ADR-006) ----
  // Reads accept `digest:read` or the older `telemetry:read`; posting accepts `digest:post` or
  // `requests:create` (persona tokens minted before these scopes existed need no re-issue).
  const requireAny = (principal, scopes) => {
    if (principal.kind === 'hub') return;
    requireHumanBinding(principal);
    if (scopes.some((sc) => hasScope(principal, sc))) return;
    throw new HttpError(403, `scope ${scopes.join(' or ')} required`);
  };
  const digestReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!digest || !digest.enabled)
      throw new HttpError(503, 'digest is not configured (GitHub App and DIGEST_REPOS required)');
    return digest;
  };
  r.add('GET', '/api/digest', async ({ principal, query }) => {
    requireAny(principal, ['digest:read', 'telemetry:read']);
    return digestReady().build(parseWindow(query));
  });
  r.add('POST', '/api/digest/post', async ({ principal, body }) => {
    requireAny(principal, ['digest:post', 'requests:create']);
    const window = parseWindow({ get: (k) => body?.[k] });
    const note = body.note == null ? '' : String(body.note);
    if (note.length > 300) throw new HttpError(400, 'note exceeds 300 chars');
    return {
      status: 201,
      body: await digestReady().post({ ...window, requestedBy: actorOf(principal), note }),
    };
  });
  const docsReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!docs || !docs.enabled)
      throw new HttpError(
        503,
        'docs proxy is not configured (GitHub App and DIGEST_REPOS or DOCS_EXTRA_REPOS required)',
      );
    return docs;
  };
  r.add('GET', '/api/docs', async ({ principal, query }) => {
    requireScope(principal, 'tenants:read');
    return docsReady().read({
      repo: query.get('repo'),
      path: query.get('path'),
      ref: query.get('ref'),
    });
  });
  // Directory listing (the product wiki's page set for `wiki-upkeep`, a runbook folder): same allowlist and scopes.
  r.add('GET', '/api/docs/list', async ({ principal, query }) => {
    requireScope(principal, 'tenants:read');
    return docsReady().list({
      repo: query.get('repo'),
      path: query.get('path'),
      ref: query.get('ref'),
    });
  });

  // ---- repositories, read-only (Stage-1 planning; repos.js) ----
  // `repos:read` (every role) or the older `tenants:read` (persona tokens minted before the scope existed).
  // {repo} is a repository name in REPOS_ORG or an URL-encoded owner/name; the allowlist decides (403).
  const reposReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!repos || !repos.enabled)
      throw new HttpError(
        503,
        'repository access is not configured (GitHub App and REPOS_ALLOWLIST required)',
      );
    return repos;
  };
  const requireReposRead = (principal) => requireAny(principal, ['repos:read', 'tenants:read']);
  r.add('GET', '/api/repos', async ({ principal }) => {
    requireReposRead(principal);
    return reposReady().list({ actor: actorOf(principal) });
  });
  r.add('GET', '/api/repos/:repo/tree', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().tree({
      repo: params.repo,
      path: query.get('path'),
      ref: query.get('ref'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/file', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().file({
      repo: params.repo,
      path: query.get('path'),
      ref: query.get('ref'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/search', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().search({
      repo: params.repo,
      q: query.get('q'),
      kind: query.get('kind'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/pulls-overview', async ({ principal, query }) => {
    requireReposRead(principal);
    return reposReady().pullsOverview({
      staleDays: query.get('stale_days'),
      detail: query.get('detail'),
      repo: query.get('repo'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/pulls', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().pulls({
      repo: params.repo,
      state: query.get('state'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      head: query.get('head'),
      base: query.get('base'),
      sort: query.get('sort'),
      direction: query.get('direction'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/pulls/:number', async ({ principal, params }) => {
    requireReposRead(principal);
    return reposReady().pull({
      repo: params.repo,
      number: params.number,
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/pulls/:number/files', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().pullFiles({
      repo: params.repo,
      number: params.number,
      headSha: query.get('headSha') || query.get('sha') || undefined,
      page: query.get('page'),
      perPage: query.get('per_page'),
      patchOffset: query.get('patchOffset') ?? undefined,
      patchLimit: query.get('patchLimit') ?? undefined,
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/pulls/:number/diff', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().pullDiff({
      repo: params.repo,
      number: params.number,
      headSha: query.get('headSha') || query.get('sha') || undefined,
      page: query.get('page') ?? undefined,
      offset: query.get('offset') ?? undefined,
      limit: query.get('limit') ?? undefined,
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/pulls/:number/comments', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().pullComments({
      repo: params.repo,
      number: params.number,
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/pulls/:number/reviews', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().pullReviews({
      repo: params.repo,
      number: params.number,
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  // Customer edges reach the platform repo through these routes. The bearer is that
  // edge's fleet GitHub App JWT (auth.js verifyPlatformEdge). This hub's fleet App
  // performs the GitHub call. Other principals use /api/repos. A platform-edge token
  // cannot call any other route (createHandler).
  const requirePlatformEdge = (principal) => {
    if (principal?.kind !== 'platform-edge')
      throw new HttpError(403, 'platform edge credential required');
  };
  r.add('POST', '/api/platform-repos/issues', async ({ principal, body }) => {
    requirePlatformEdge(principal);
    const issue = await reposReady().acceptDelegatedIssue({
      repo: body?.repo,
      title: body?.title,
      body: body?.body,
      labels: body?.labels,
      caller: body?.caller,
      affects: body?.affects,
      actor: actorOf(principal),
      edge: principal.caller,
    });
    // The customer edge records the filing watch from its authenticated principal.
    // This hub ignores body gateway, persona, and session so a caller cannot aim
    // a wake at the hub or another tenant, or bind another persona's session.
    return { status: 201, body: issue };
  });
  r.add('GET', '/api/platform-repos/tree', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    return reposReady().tree({
      repo: query.get('repo'),
      path: query.get('path'),
      ref: query.get('ref'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/platform-repos/file', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    return reposReady().file({
      repo: query.get('repo'),
      path: query.get('path'),
      ref: query.get('ref'),
      actor: actorOf(principal),
    });
  });
  // Documentation reads (docs_read / docs_list) of the platform repo. The issue allowlist is the
  // only repository this route serves, then the hub's docs proxy applies extension and scope rules.
  // A customer edge has already applied its own globs. The hub's GitHub App performs the read.
  r.add('GET', '/api/platform-repos/doc', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    const repo = reposReady().resolveIssue(query.get('repo'));
    return docsReady().read({ repo, path: query.get('path'), ref: query.get('ref') });
  });
  r.add('GET', '/api/platform-repos/doc-list', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    const repo = reposReady().resolveIssue(query.get('repo'));
    return docsReady().list({ repo, path: query.get('path'), ref: query.get('ref') });
  });
  r.add('GET', '/api/platform-repos/search', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    return reposReady().search({
      repo: query.get('repo'),
      q: query.get('q'),
      kind: query.get('kind'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
      forcePlatform: true,
    });
  });
  r.add('GET', '/api/platform-repos/issues', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    return reposReady().issues({
      repo: query.get('repo'),
      state: query.get('state'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      cursor: query.get('cursor'),
      from: query.get('from'),
      affects: query.get('affects'),
      label: query.get('label'),
      actor: actorOf(principal),
      forcePlatform: true,
    });
  });
  r.add(
    'POST',
    '/api/platform-repos/testbed-verify/issues/:number/report',
    async ({ principal, params, body }) => {
      requirePlatformEdge(principal);
      const result = await reposReady().reportTestbedVerify({
        repo: body?.repo,
        number: params.number,
        outcome: body?.outcome,
        build: body?.build,
        issueUrl: body?.issueUrl,
        checked: body?.checked,
        failed: body?.failed,
        notChecked: body?.notChecked,
        body: body?.body,
        caller: body?.caller || principal.caller,
        actor: actorOf(principal),
        edge: principal.caller,
      });
      return { status: 201, body: result };
    },
  );
  r.add(
    'GET',
    '/api/platform-repos/issues/:number/comments',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().issueComments({
        repo: query.get('repo'),
        number: params.number,
        page: query.get('page'),
        perPage: query.get('per_page'),
        actor: actorOf(principal),
        owner: query.get('owner') || principal.caller,
        forcePlatform: true,
      });
    },
  );
  r.add(
    'GET',
    '/api/platform-repos/issues/:number/events',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().issueEvents({
        repo: query.get('repo'),
        number: params.number,
        page: query.get('page'),
        perPage: query.get('per_page'),
        actor: actorOf(principal),
        owner: query.get('owner') || principal.caller,
        forcePlatform: true,
      });
    },
  );
  r.add(
    'POST',
    '/api/platform-repos/issues/:number/comments',
    async ({ principal, params, body }) => {
      requirePlatformEdge(principal);
      const comment = await reposReady().acceptDelegatedComment({
        repo: body?.repo,
        number: params.number,
        body: body?.body,
        caller: body?.caller,
        actor: actorOf(principal),
        edge: principal.caller,
      });
      return { status: 201, body: comment };
    },
  );
  r.add('GET', '/api/platform-repos/issues/:number', async ({ principal, params, query }) => {
    requirePlatformEdge(principal);
    return reposReady().issue({
      repo: query.get('repo'),
      number: params.number,
      actor: actorOf(principal),
      owner: query.get('owner') || principal.caller,
      forcePlatform: true,
    });
  });
  // Spoke comment and pull reads forwarded by a customer edge. Read-only. The hub's fleet
  // App performs the GitHub call. A named repository that is not on the spoke read allowlist
  // is refused here and is not replaced with the platform object.
  r.add('GET', '/api/platform-repos/spoke-reads/issues', async ({ principal, query }) => {
    requirePlatformEdge(principal);
    if (query.has('cursor')) {
      throw new HttpError(400, 'spoke issue lists use page and per_page; cursor is not supported');
    }
    return reposReady().readSpokeIssues({
      repo: query.get('repo'),
      state: query.get('state'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  r.add(
    'GET',
    '/api/platform-repos/spoke-reads/issues/:number/comments',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().readSpokeComments({
        repo: query.get('repo'),
        number: params.number,
        page: query.get('page'),
        perPage: query.get('per_page'),
        actor: actorOf(principal),
        owner: query.get('owner') || principal.caller,
      });
    },
  );
  r.add(
    'GET',
    '/api/platform-repos/spoke-reads/issues/:number',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().readSpokeIssue({
        repo: query.get('repo'),
        number: params.number,
        actor: actorOf(principal),
        owner: query.get('owner') || principal.caller,
      });
    },
  );
  r.add(
    'GET',
    '/api/platform-repos/spoke-reads/comments/:id',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().readSpokeComment({
        repo: query.get('repo'),
        id: params.id,
        actor: actorOf(principal),
        owner: query.get('owner') || principal.caller,
      });
    },
  );
  r.add(
    'GET',
    '/api/platform-repos/spoke-reads/pulls/:number/diff',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().pullDiff({
        repo: query.get('repo'),
        number: params.number,
        actor: actorOf(principal),
        spoke: true,
      });
    },
  );
  r.add(
    'GET',
    '/api/platform-repos/spoke-reads/pulls/:number',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().pull({
        repo: query.get('repo'),
        number: params.number,
        actor: actorOf(principal),
        spoke: true,
      });
    },
  );
  // Spoke coordination writes forwarded by a customer edge. The hub's fleet App performs
  // the GitHub call. Allowlist, ownership, footer, and the daily cap are checked again here.
  // The verified edge (principal.caller) is recorded with each write. A forwarded caller that names
  // a spoke hosted on this hub is refused, so an edge cannot write as that spoke.
  const spokeWriteCaller = (body, query) => {
    const raw = body?.caller || query?.get?.('caller') || '';
    return String(raw).trim();
  };
  r.add(
    'POST',
    '/api/platform-repos/spoke-writes/issues/:number/comments',
    async ({ principal, params, body }) => {
      requirePlatformEdge(principal);
      const out = await reposReady().spokeCreateComment({
        repo: body?.repo,
        number: params.number,
        body: body?.body,
        slug: spokeWriteCaller(body),
        edge: principal.caller ?? '',
        persona: body?.persona || null,
        actor: actorOf(principal),
        audit: { audit: `spoke ${spokeWriteCaller(body)}`, for: spokeWriteCaller(body) },
      });
      return { status: 201, body: out };
    },
  );
  r.add(
    'PATCH',
    '/api/platform-repos/spoke-writes/comments/:id',
    async ({ principal, params, body }) => {
      requirePlatformEdge(principal);
      return reposReady().spokeUpdateComment({
        repo: body?.repo,
        id: params.id,
        body: body?.body,
        slug: spokeWriteCaller(body),
        edge: principal.caller ?? '',
        persona: body?.persona || null,
        actor: actorOf(principal),
        audit: { audit: `spoke ${spokeWriteCaller(body)}`, for: spokeWriteCaller(body) },
      });
    },
  );
  r.add(
    'DELETE',
    '/api/platform-repos/spoke-writes/comments/:id',
    async ({ principal, params, query }) => {
      requirePlatformEdge(principal);
      return reposReady().spokeDeleteComment({
        repo: query.get('repo'),
        id: params.id,
        slug: spokeWriteCaller(null, query),
        edge: principal.caller ?? '',
        actor: actorOf(principal),
        audit: {
          audit: `spoke ${spokeWriteCaller(null, query)}`,
          for: spokeWriteCaller(null, query),
        },
      });
    },
  );
  r.add(
    'POST',
    '/api/platform-repos/spoke-writes/issues/:number/labels',
    async ({ principal, params, body }) => {
      requirePlatformEdge(principal);
      return reposReady().spokeSetLabels({
        repo: body?.repo,
        number: params.number,
        add: body?.add,
        remove: body?.remove,
        slug: spokeWriteCaller(body),
        edge: principal.caller ?? '',
        actor: actorOf(principal),
        audit: { audit: `spoke ${spokeWriteCaller(body)}`, for: spokeWriteCaller(body) },
      });
    },
  );
  r.add('GET', '/api/repos/:repo/issues', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().issues({
      repo: params.repo,
      state: query.get('state'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      cursor: query.get('cursor'),
      from: query.get('from'),
      affects: query.get('affects'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/issues/:number', async ({ principal, params }) => {
    requireReposRead(principal);
    return reposReady().issue({
      repo: params.repo,
      number: params.number,
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/issues/:number/comments', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().issueComments({
      repo: params.repo,
      number: params.number,
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/comments/:id', async ({ principal, params }) => {
    requireReposRead(principal);
    return reposReady().getComment({
      repo: params.repo,
      id: params.id,
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/commits', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().commits({
      repo: params.repo,
      sha: query.get('sha'),
      path: query.get('path'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/branches', async ({ principal, params, query }) => {
    requireReposRead(principal);
    return reposReady().branches({
      repo: params.repo,
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });

  // Writes: hub-agent scope repos:write, or a hub-admin human bound to hub (by role, not repos:write).
  // Not on a human confirmation path. Spoke tokens are refused before a merge.
  // The audit line is the header the sidecar already forwards, or body.audit for a direct call.
  // requireHumanRoute already checked role and binding for the human.
  const requireReposWrite = (
    principal,
    { allowCodingAgent = false, allowAuditor = false } = {},
  ) => {
    if (principal.kind === 'tenant' || principal.kind === 'runner')
      throw new HttpError(403, 'spoke agents and tenant tokens cannot write hub repositories');
    if (principal.kind === CODING_AGENT_KIND) {
      if (
        allowCodingAgent &&
        principal.binding === 'hub' &&
        SAFE_AGENT_TOOL_RE.test(String(principal.agentTool || ''))
      ) {
        return;
      }
      throw new HttpError(403, 'coding-agent lane cannot perform this repository write');
    }
    if (principal.kind === AUDITOR_KIND) {
      if (allowAuditor && principal.binding === 'hub') return;
      throw new HttpError(403, 'auditor lane cannot perform this repository write');
    }
    if (principal.kind === 'human') {
      if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (principal.kind === 'observer') {
      if (!effectiveObserverRepoWritesEnabled || principal.binding !== 'hub') {
        throw new HttpError(403, 'observer repository writes are disabled on this hub');
      }
      requireAny(principal, ['repos:write']);
      return;
    }
    requireAny(principal, ['repos:write']);
  };
  const repoAudit = (principal, req, body) =>
    reposReady().writeContext(principal, req.headers['x-axle-hub-agent-audit'] || body?.audit);
  r.add('PATCH', '/api/repos/:repo/comments/:id', async ({ principal, params, body, req }) => {
    requireReposWrite(principal);
    const audit = repoAudit(principal, req, body);
    return reposReady().updateComment({
      repo: params.repo,
      id: params.id,
      body: body?.body,
      actor: actorOf(principal),
      audit,
    });
  });
  r.add('DELETE', '/api/repos/:repo/comments/:id', async ({ principal, params, req }) => {
    requireReposWrite(principal);
    const audit = repoAudit(principal, req, null);
    return reposReady().deleteComment({
      repo: params.repo,
      id: params.id,
      actor: actorOf(principal),
      audit,
    });
  });
  r.add(
    'POST',
    '/api/repos/:repo/issues/:number/comments',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal, { allowCodingAgent: true, allowAuditor: true });
      const audit = repoAudit(principal, req, body);
      const result = await reposReady().comment({
        repo: params.repo,
        number: params.number,
        body: body?.body,
        actor: actorOf(principal),
        audit,
        principal,
      });
      if (issueWatcher && result?.id) {
        await issueWatcher.safeRecordOwnComment({
          repo: result.repo || params.repo,
          number: params.number,
          commentId: result.id,
        });
      }
      return { status: 201, body: result };
    },
  );
  // Status comment on an issue labeled from:<caller> or affects:<caller> (repos_issue_comment).
  // Same callers as issue creation. Opt-out by default on the platform hub unless
  // REPOS_ISSUE_COMMENT_ENABLED is off, this caller is in REPOS_ISSUE_COMMENT_OPT_OUT, or a
  // non-empty REPOS_ISSUE_COMMENT_CALLERS excludes it. Close, reopen, relabel, assign, and
  // edit are refused here. The general-allowlist comment route above is unchanged.
  r.add(
    'POST',
    '/api/repos/:repo/issues/:number/coordination',
    async ({ principal, params, body }) => {
      if (!hubIssueCaller(principal)) {
        throw new HttpError(403, 'spoke agents and tenant tokens cannot comment here');
      }
      if (principal.kind === 'hub-agent') requireAny(principal, ['repos:write']);
      if (principal.kind === 'assistant' && assistantSessions?.consumeWrite && principal.jti) {
        await assistantSessions.consumeWrite(principal.jti);
      }
      const result = await reposReady().issueCoordination({
        repo: params.repo,
        number: params.number,
        body: body?.body,
        action: body?.action,
        actor: actorOf(principal),
        principal,
      });
      if (issueWatcher && result?.id) {
        await issueWatcher.safeRecordOwnComment({
          repo: result.repo || params.repo,
          number: params.number,
          commentId: result.id,
        });
      }
      return { status: 201, body: result };
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/issues/:number/testbed-verify-report',
    async ({ principal, params, body }) => {
      if (principal?.kind === 'hub-agent') {
        requireAny(principal, ['repos:write']);
      } else if (principal?.kind !== 'hub') {
        throw new HttpError(403, 'hub token or hub-agent with repos:write required');
      }
      if (observerDeploymentTier !== 'testbed') {
        throw new HttpError(403, 'testbed verification reports are restricted to testbed hubs');
      }
      const result = await reposReady().reportTestbedVerify({
        repo: params.repo,
        number: params.number,
        outcome: body?.outcome,
        build: body?.build,
        issueUrl: body?.issueUrl,
        checked: body?.checked,
        failed: body?.failed,
        notChecked: body?.notChecked,
        body: body?.body,
        caller: body?.caller,
        actor: actorOf(principal),
      });
      return { status: 201, body: result };
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/comments',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return {
        status: 201,
        body: await reposReady().comment({
          repo: params.repo,
          number: params.number,
          body: body?.body,
          actor: actorOf(principal),
          audit,
        }),
      };
    },
  );
  // Create an issue (repos_issue_create). On for every hub agent and hub admin assistant, on every
  // edge, with no per-spoke opt-in. Allowlist REPOS_ISSUE_ALLOWLIST (default brightwire-ai/axle),
  // from:<REPOS_ISSUE_FROM> applied here, title and body redacted, daily cap, audit row.
  // A customer edge (issueFrom other than hub) also opens a hub support request. Plain spoke agents
  // are refused; they use /api/tenants/:slug/hub-issue, which is on unless the kill switch or an
  // opt-out says otherwise.
  r.add('POST', '/api/repos/:repo/issues', async ({ principal, params, body, req }) => {
    if (!hubIssueCaller(principal)) {
      throw new HttpError(
        403,
        'spoke agents and tenant tokens cannot file here; a plain spoke agent uses hub_issue_file',
      );
    }
    if (principal.kind === 'hub-agent') requireAny(principal, ['repos:write']);
    if (principal.kind === 'assistant' && assistantSessions?.consumeWrite && principal.jti) {
      await assistantSessions.consumeWrite(principal.jti);
    }
    // A customer edge must be able to link the support request before GitHub is asked.
    if (reposReady().linksSupportRequest && !requests)
      throw new HttpError(503, 'hub support requests are not configured');
    const session = filingSessionForPersona(
      req?.headers?.['x-axle-session'],
      principal.persona || '',
    );
    const filingGateway = principal.slug || hubSlug;
    const issue = await reposReady().createIssue({
      repo: params.repo,
      title: body?.title,
      body: body?.body,
      labels: body?.labels,
      requestId: body?.requestId,
      affects: body?.affects,
      actor: actorOf(principal),
      principal,
      session,
    });
    if (!reposReady().linksSupportRequest) {
      if (issueWatcher) {
        await issueWatcher.safeRecordFiled({
          repo: issue.repo,
          number: issue.number,
          principal,
          requestId: body?.requestId || '',
          labels: issue.labels || [],
          gatewaySlug: filingGateway,
          session,
        });
      }
      return { status: 201, body: issue };
    }
    let request;
    try {
      request = await requests.create(
        hubSlug,
        {
          kind: 'support',
          summary: redactSecrets(spokeIssueSummary(body?.title, issue.number)).text,
          payload: {
            [SPOKE_ISSUE_MARKER]: {
              repo: issue.repo,
              number: issue.number,
              url: issue.url,
              filedBy: actorOf(principal),
              caller: reposReady().cfg.issueFrom,
              filedAt: new Date().toISOString(),
            },
          },
        },
        principal,
      );
    } catch (err) {
      const detail =
        err instanceof HttpError
          ? err.message
          : String(err?.message || 'support request failed').slice(0, 200);
      throw new HttpError(
        502,
        `issue ${issue.url} was filed but the hub support request was not linked (${detail})`,
        {
          repo: issue.repo,
          number: issue.number,
          url: issue.url,
        },
      );
    }
    if (issueWatcher) {
      await issueWatcher.safeRecordFiled({
        repo: issue.repo,
        number: issue.number,
        principal,
        requestId: request.id,
        labels: issue.labels || [],
        gatewaySlug: filingGateway,
        session,
      });
    }
    return {
      status: 201,
      body: { ...issue, requestId: request.id, requestStatus: request.status },
    };
  });
  // Opt-out GitHub issue watch inspection and per-issue mute/unmute (issue-watch.js).
  const issueWatcherReady = () => {
    if (!issueWatcher) throw new HttpError(503, 'issue watch is not configured');
    return issueWatcher;
  };
  r.add('GET', '/api/issues/watches', async ({ principal, query }) => {
    if (!hubIssueCaller(principal)) {
      throw new HttpError(403, 'spoke agents and tenant tokens cannot read issue watches');
    }
    if (principal.kind === 'hub-agent') requireAny(principal, ['repos:read', 'repos:write']);
    const includeClosed = query.get('include_closed') === 'true';
    const includeMuted = query.get('include_muted') !== 'false';
    const limit = Number(query.get('limit') || 100);
    const watches = await issueWatcherReady().list({ includeClosed, includeMuted, limit });
    return { enabled: issueWatcherReady().enabled, count: watches.length, watches };
  });
  r.add('POST', '/api/issues/watches/:id/mute', async ({ principal, params }) => {
    if (!hubIssueCaller(principal)) {
      throw new HttpError(403, 'spoke agents and tenant tokens cannot mute issue watches');
    }
    if (principal.kind === 'hub-agent') requireAny(principal, ['repos:write']);
    if (principal.kind === 'assistant' && assistantSessions?.consumeWrite && principal.jti) {
      await assistantSessions.consumeWrite(principal.jti);
    }
    return issueWatcherReady().setMuted(params.id, { muted: true, actor: actorOf(principal) });
  });
  r.add('POST', '/api/issues/watches/:id/unmute', async ({ principal, params }) => {
    if (!hubIssueCaller(principal)) {
      throw new HttpError(403, 'spoke agents and tenant tokens cannot unmute issue watches');
    }
    if (principal.kind === 'hub-agent') requireAny(principal, ['repos:write']);
    if (principal.kind === 'assistant' && assistantSessions?.consumeWrite && principal.jti) {
      await assistantSessions.consumeWrite(principal.jti);
    }
    return issueWatcherReady().setMuted(params.id, { muted: false, actor: actorOf(principal) });
  });
  r.add('POST', '/api/repos/:repo/pulls', async ({ principal, body, params, req }) => {
    requireReposWrite(principal, { allowCodingAgent: true });
    const audit = repoAudit(principal, req, body);
    return {
      status: 201,
      body: await reposReady().openPull({
        repo: params.repo,
        title: body?.title,
        head: body?.head,
        base: body?.base,
        body: body?.body,
        draft: body?.draft,
        actor: actorOf(principal),
        audit,
        principal,
      }),
    };
  });
  r.add('POST', '/api/repos/:repo/issues/:number', async ({ principal, params, body, req }) => {
    requireReposWrite(principal);
    const audit = repoAudit(principal, req, body);
    return reposReady().setIssueState({
      repo: params.repo,
      number: params.number,
      state: body?.state,
      actor: actorOf(principal),
      audit,
    });
  });
  r.add('POST', '/api/repos/:repo/pulls/:number', async ({ principal, params, body, req }) => {
    requireReposWrite(principal);
    const audit = repoAudit(principal, req, body);
    return reposReady().setPullState({
      repo: params.repo,
      number: params.number,
      state: body?.state,
      actor: actorOf(principal),
      audit,
    });
  });
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/draft',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return reposReady().setDraft({
        repo: params.repo,
        number: params.number,
        draft: true,
        actor: actorOf(principal),
        audit,
      });
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/ready',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return reposReady().setDraft({
        repo: params.repo,
        number: params.number,
        draft: false,
        actor: actorOf(principal),
        audit,
      });
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/reviewers',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return reposReady().requestReviews({
        repo: params.repo,
        number: params.number,
        reviewers: body?.reviewers,
        actor: actorOf(principal),
        audit,
      });
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/reviews',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return {
        status: 201,
        body: await reposReady().submitReview({
          repo: params.repo,
          number: params.number,
          event: body?.event,
          body: body?.body,
          actor: actorOf(principal),
          callerKind: mergeCallerKind(principal, assistantQueue?.assistantAccounts),
          audit,
        }),
      };
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/issues/:number/labels',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return reposReady().setLabels({
        repo: params.repo,
        number: params.number,
        add: body?.add,
        remove: body?.remove,
        actor: actorOf(principal),
        audit,
      });
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/update-branch',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      const audit = repoAudit(principal, req, body);
      return reposReady().updateBranch({
        repo: params.repo,
        number: params.number,
        expectedHeadSha: body?.expectedHeadSha,
        actor: actorOf(principal),
        audit,
      });
    },
  );
  r.add('POST', '/api/repos/:repo/branches', async ({ principal, params, body, req }) => {
    requireReposWrite(principal);
    const audit = repoAudit(principal, req, body);
    return {
      status: 201,
      body: await reposReady().createBranch({
        repo: params.repo,
        name: body?.name,
        from: body?.from,
        actor: actorOf(principal),
        audit,
      }),
    };
  });
  r.add(
    'POST',
    '/api/repos/:repo/pulls/:number/merge',
    async ({ principal, params, body, req }) => {
      requireReposWrite(principal);
      if (principal?.kind === 'observer' && effectiveTestbedLeaseEnabled && testbedLeases) {
        await testbedLeases.assertNoConflictingLease(principal, {
          operation: 'repos_pull_merge',
          target: `${params.repo}#${params.number}`,
        });
      }
      const audit = repoAudit(principal, req, body);
      return reposReady().merge({
        repo: params.repo,
        number: params.number,
        sha: body?.sha,
        actor: actorOf(principal),
        audit,
        callerKind: mergeCallerKind(principal, assistantQueue?.assistantAccounts),
      });
    },
  );
  const requireHubWorkflowCaller = (principal) => {
    if (principal?.kind === 'hub') return;
    if (
      principal?.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    )
      return;
    if (
      principal?.kind === 'observer' &&
      principal.binding === 'hub' &&
      effectiveObserverWorkflowDispatchEnabled &&
      hasScope(principal, 'repos:workflow-dispatch')
    )
      return;
    throw new HttpError(403, 'workflow dispatch and run listing are limited to hub-admin sessions');
  };
  r.add(
    'POST',
    '/api/repos/:repo/workflows/:workflow/dispatch',
    async ({ principal, params, body, req }) => {
      requireHubWorkflowCaller(principal);
      if (principal?.kind === 'observer' && effectiveTestbedLeaseEnabled && testbedLeases) {
        await testbedLeases.assertNoConflictingLease(principal, {
          operation: 'repos_workflow_dispatch',
          target: `${params.repo}/${params.workflow}`,
        });
      }
      const audit = repoAudit(principal, req, body);
      return {
        status: 202,
        body: await reposReady().dispatchWorkflow({
          repo: params.repo,
          workflow: params.workflow,
          inputs: body?.inputs,
          actor: actorOf(principal),
          audit,
        }),
      };
    },
  );
  r.add(
    'GET',
    '/api/repos/:repo/workflows/:workflow/runs',
    async ({ principal, params, query }) => {
      requireHubWorkflowCaller(principal);
      return reposReady().workflowRuns({
        repo: params.repo,
        workflow: params.workflow,
        limit: query.get('limit'),
        actor: actorOf(principal),
      });
    },
  );
  // Phase 3 GitHub Platform Extensions (default-off; GITHUB_PLATFORM_EXTENSIONS_ENABLED === 'true').
  const requireExtRead = (principal) => {
    if (
      principal.kind === 'tenant' ||
      principal.kind === 'runner' ||
      principal.kind === 'coding-agent' ||
      principal.kind === 'auditor' ||
      principal.kind === 'assistant'
    ) {
      throw new HttpError(
        403,
        `${principal.kind} principal cannot access GitHub platform extensions`,
      );
    }
    if (principal.kind === 'human') {
      if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (principal.kind === 'observer') {
      if (principal.binding !== 'hub') {
        throw new HttpError(403, 'observer principal must be bound to hub');
      }
      if (!hasScope(principal, 'repos:read')) {
        throw new HttpError(403, 'scope repos:read required');
      }
      return;
    }
    if (principal.kind === 'mcp-github') {
      if (principal.slug !== 'hub' || principal.binding !== 'hub') {
        throw new HttpError(
          403,
          'spoke mcp-github callers cannot access hub GitHub platform extensions',
        );
      }
    }
    if (principal.kind === 'hub') return;
    requireHumanBinding(principal);
    if (hasScope(principal, 'repos:read')) return;
    throw new HttpError(403, 'scope repos:read required');
  };
  const requireExtWrite = (principal) => {
    if (
      principal.kind === 'tenant' ||
      principal.kind === 'runner' ||
      principal.kind === 'coding-agent' ||
      principal.kind === 'auditor' ||
      principal.kind === 'assistant' ||
      principal.kind === 'observer'
    ) {
      throw new HttpError(
        403,
        `${principal.kind} principal cannot write GitHub platform extensions`,
      );
    }
    if (principal.kind === 'human') {
      if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
      throw new HttpError(403, 'human principal not accepted on this route');
    }
    if (principal.kind === 'mcp-github') {
      if (principal.slug !== 'hub' || principal.binding !== 'hub') {
        throw new HttpError(
          403,
          'spoke mcp-github callers cannot write hub GitHub platform extensions',
        );
      }
    }
    if (principal.kind === 'hub') return;
    requireHumanBinding(principal);
    if (hasScope(principal, 'repos:write')) return;
    throw new HttpError(403, 'scope repos:write required');
  };
  const githubExtensionsReady = () => {
    if (!githubExtensions?.enabled) {
      const msg =
        githubExtensions && !githubExtensions.cfg?.enabled
          ? 'GitHub platform extensions are disabled (GITHUB_PLATFORM_EXTENSIONS_ENABLED is not true)'
          : 'GitHub platform extensions are not configured';
      throw new HttpError(503, msg);
    }
    return githubExtensions;
  };
  r.add('GET', '/api/repos/:repo/projects', async ({ principal, params, query }) => {
    requireExtRead(principal);
    return githubExtensionsReady().listProjects({
      repo: params.repo,
      projectNumber: query.get('project_number'),
      limit: query.get('limit'),
      cursor: query.get('cursor'),
      actor: actorOf(principal),
    });
  });
  r.add(
    'GET',
    '/api/repos/:repo/issues/:number/sub-issues',
    async ({ principal, params, query }) => {
      requireExtRead(principal);
      return githubExtensionsReady().listSubIssues({
        repo: params.repo,
        number: params.number,
        page: query.get('page'),
        perPage: query.get('per_page'),
        actor: actorOf(principal),
      });
    },
  );
  r.add(
    'POST',
    '/api/repos/:repo/issues/:number/sub-issues',
    async ({ principal, params, body, req }) => {
      requireExtWrite(principal);
      const ext = githubExtensionsReady();
      const audit = reposReady().writeContext(
        principal,
        req.headers['x-axle-hub-agent-audit'] || body?.audit,
      );
      const out = await ext.linkSubIssue({
        repo: params.repo,
        number: params.number,
        subIssueNumber: body?.subIssueNumber,
        actor: actorOf(principal),
        audit,
      });
      return { status: 201, body: out };
    },
  );
  r.add('POST', '/api/repos/:repo/check-runs', async ({ principal, params, body, req }) => {
    requireExtWrite(principal);
    const ext = githubExtensionsReady();
    const audit = reposReady().writeContext(
      principal,
      req.headers['x-axle-hub-agent-audit'] || body?.audit,
    );
    const out = await ext.upsertCheckRun({
      repo: params.repo,
      checkRunId: body?.checkRunId,
      name: body?.name,
      headSha: body?.headSha,
      status: body?.status,
      conclusion: body?.conclusion,
      title: body?.title,
      summary: body?.summary,
      text: body?.text,
      detailsUrl: body?.detailsUrl,
      externalId: body?.externalId,
      actor: actorOf(principal),
      audit,
    });
    return { status: body?.checkRunId ? 200 : 201, body: out };
  });
  r.add('PATCH', '/api/repos/:repo/check-runs/:id', async ({ principal, params, body, req }) => {
    requireExtWrite(principal);
    const ext = githubExtensionsReady();
    const audit = reposReady().writeContext(
      principal,
      req.headers['x-axle-hub-agent-audit'] || body?.audit,
    );
    return ext.upsertCheckRun({
      repo: params.repo,
      checkRunId: params.id,
      name: body?.name,
      headSha: body?.headSha,
      status: body?.status,
      conclusion: body?.conclusion,
      title: body?.title,
      summary: body?.summary,
      text: body?.text,
      detailsUrl: body?.detailsUrl,
      externalId: body?.externalId,
      actor: actorOf(principal),
      audit,
    });
  });
  r.add('GET', '/api/repos/:repo/deployments', async ({ principal, params, query }) => {
    requireExtRead(principal);
    return githubExtensionsReady().listDeployments({
      repo: params.repo,
      environment: query.get('environment'),
      ref: query.get('ref'),
      deploymentId: query.get('deployment_id'),
      page: query.get('page'),
      perPage: query.get('per_page'),
      actor: actorOf(principal),
    });
  });
  r.add('GET', '/api/repos/:repo/discussions', async ({ principal, params, query }) => {
    requireExtRead(principal);
    return githubExtensionsReady().listDiscussions({
      repo: params.repo,
      discussionNumber: query.get('discussion_number'),
      categoryId: query.get('category_id'),
      limit: query.get('limit'),
      cursor: query.get('cursor'),
      actor: actorOf(principal),
    });
  });
  // Confirmed 1-click Hub Pulse release adoption & merge (hub-realm hub-admin human only; MFA enforced by OIDC).
  const requireHubHumanAdmin = (principal) => {
    if (
      principal?.kind === 'human' &&
      principal.role === 'hub-admin' &&
      principal.binding === 'hub'
    ) {
      return;
    }
    throw new HttpError(403, 'hub-realm hub-admin human session required');
  };
  const autoUpdateReady = () => {
    if (!releaseAutoUpdate) {
      throw new HttpError(503, 'release auto-update settings not configured');
    }
    return releaseAutoUpdate;
  };
  r.add('GET', '/api/hub/releases/auto-update', async ({ principal }) => {
    const canRead =
      principal?.kind === 'hub' ||
      (principal?.kind === 'human' &&
        principal.role === 'hub-admin' &&
        principal.binding === 'hub');
    if (!canRead) {
      throw new HttpError(403, 'hub-realm hub-admin human session or hub token required');
    }
    return autoUpdateReady().get();
  });
  r.add('POST', '/api/hub/releases/auto-update', async ({ principal, body }) => {
    requireHubHumanAdmin(principal);
    const svc = autoUpdateReady();
    const preview = await svc.previewChange({
      mode: body?.mode,
      autoMerge: body?.autoMerge,
    });
    const confirmationId =
      typeof body?.confirmationId === 'string' ? body.confirmationId.trim() : '';
    if (!confirmationId) {
      throw new HttpError(403, 'confirmationId required for release.auto-update.set');
    }
    try {
      confirmations.consume({
        id: confirmationId,
        subject: principal.subject,
        action: RELEASE_AUTO_UPDATE_ACTION,
        payloadHash: releaseAutoUpdatePayloadHash(preview),
        resource: releaseAutoUpdateResource(hubSlug),
      });
    } catch (err) {
      throw new HttpError(err.status || 403, err.message);
    }
    return svc.set({
      mode: preview.mode,
      autoMerge: preview.autoMerge,
      actor: actorOf(principal),
    });
  });
  r.add('POST', '/api/hub/releases/adopt', async ({ principal, body, req }) => {
    requireHubHumanAdmin(principal);
    const target = reposReady().previewReleaseAdopt({
      repo: body?.repo,
      workflow: body?.workflow,
      version: body?.version,
      digest: body?.digest,
      downgrade: body?.downgrade === true,
    });
    const confirmationId =
      typeof body?.confirmationId === 'string' ? body.confirmationId.trim() : '';
    if (!confirmationId) {
      throw new HttpError(403, 'confirmationId required for release.adopt');
    }
    try {
      confirmations.consume({
        id: confirmationId,
        subject: principal.subject,
        action: RELEASE_ADOPT_ACTION,
        payloadHash: releaseAdoptPayloadHash(target),
        resource: releaseAdoptResource(target.repo, target.version),
      });
    } catch (err) {
      throw new HttpError(err.status || 403, err.message);
    }
    const audit = repoAudit(principal, req, body);
    const dispatchedAtMs = Date.now();
    const dispatchedAt = new Date(dispatchedAtMs).toISOString();
    const out = await reposReady().dispatchWorkflow({
      repo: target.repo,
      workflow: target.workflow,
      inputs: target.inputs,
      actor: actorOf(principal),
      audit,
    });
    let runId = out.runId != null ? String(out.runId) : null;
    let url = out.url || null;
    if (!runId) {
      try {
        const listed = await reposReady().workflowRuns({
          repo: target.repo,
          workflow: target.workflow,
          limit: 5,
          actor: actorOf(principal),
        });
        const match = (listed.runs || []).find((run) => {
          if (run.event && run.event !== 'workflow_dispatch') return false;
          const t = Date.parse(run.createdAt || '');
          return Number.isFinite(t) && t >= dispatchedAtMs - 10_000;
        });
        if (match?.id != null) {
          runId = String(match.id);
          url = match.url || url;
        }
      } catch {
        // Correlation can finish on the next live poll.
      }
    }
    return {
      status: 202,
      body: {
        repo: target.repo,
        workflow: target.workflow,
        ref: target.ref,
        version: target.version,
        digest: target.digest,
        downgrade: target.downgrade,
        runId,
        url,
        dispatchedAt,
      },
    };
  });
  r.add('POST', '/api/hub/releases/merge', async ({ principal, body, req }) => {
    requireHubHumanAdmin(principal);
    const target = await reposReady().previewReleaseMerge({
      repo: body?.repo,
      number: body?.number,
      sha: body?.sha,
    });
    const confirmationId =
      typeof body?.confirmationId === 'string' ? body.confirmationId.trim() : '';
    if (!confirmationId) {
      throw new HttpError(403, 'confirmationId required for release.merge');
    }
    try {
      confirmations.consume({
        id: confirmationId,
        subject: principal.subject,
        action: RELEASE_MERGE_ACTION,
        payloadHash: releaseMergePayloadHash(target),
        resource: releaseMergeResource(target.repo, target.number),
      });
    } catch (err) {
      throw new HttpError(err.status || 403, err.message);
    }
    const audit = repoAudit(principal, req, body);
    if (target.draft) {
      await reposReady().setDraft({
        repo: target.repo,
        number: target.number,
        draft: false,
        actor: actorOf(principal),
        audit,
      });
    }
    return reposReady().merge({
      repo: target.repo,
      number: target.number,
      sha: target.sha,
      actor: actorOf(principal),
      audit,
      callerKind: mergeCallerKind(principal, assistantQueue?.assistantAccounts),
    });
  });

  // ---- diagnostics, read-only (hub-agent capabilities plan 4.2; PRD 9.2 Kubernetes row; diagnostics.js) ----
  // Personas never hold kubectl (ADR-006 (3)); pods, capped/redacted logs, events and Argo CD state come
  // through here as summaries. Scope `diagnostics:read`, or the older `directives:diagnostic` for persona
  // tokens minted before it existed. The tenant aliases also admit the tenant's own token (spoke
  // self-diagnosis through the sidecar proxy), never another tenant's. Namespaces outside the allowlist
  // (tenant namespaces + DIAG_PLATFORM_NAMESPACES) are 404 inside diagnostics.js.
  const diagReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!diagnostics || !diagnostics.enabled)
      throw new HttpError(503, 'diagnostics not available (no cluster access)');
    return diagnostics;
  };
  const requireDiag = (p) => {
    if (p.kind === 'hub') return;
    if (
      p.kind === 'hub-agent' &&
      (hasScope(p, 'diagnostics:read') || hasScope(p, 'directives:diagnostic'))
    )
      return;
    if (p.kind === 'human' || p.kind === 'observer') return requireScope(p, 'diagnostics:read');
    throw new HttpError(403, 'scope diagnostics:read required');
  };
  r.add('GET', '/api/diagnostics/namespaces', async ({ principal }) => {
    requireDiag(principal);
    let namespaces = await diagReady().namespaces();
    if (principal.kind === 'observer' && Array.isArray(namespaces)) {
      const all = await tenants.list();
      const hidden = new Set(
        all
          .filter((t) => t.slug !== 'hub' && !isObserverOptedIn(t, 'config'))
          .map((t) => tenantNamespaceOf(t)),
      );
      namespaces = namespaces.filter(
        (ns) => !hidden.has(typeof ns === 'string' ? ns : ns?.namespace),
      );
    }
    return { count: namespaces.length, namespaces };
  });
  r.add('GET', '/api/diagnostics/namespaces/:ns/pods', async ({ principal, params }) => {
    requireDiag(principal);
    return diagReady().pods(validateNamespaceName(params.ns));
  });
  r.add(
    'GET',
    '/api/diagnostics/namespaces/:ns/pods/:pod/logs',
    async ({ principal, params, query }) => {
      requireDiag(principal);
      return diagReady().logs(validateNamespaceName(params.ns), params.pod, query, principal);
    },
  );
  r.add('GET', '/api/diagnostics/namespaces/:ns/events', async ({ principal, params, query }) => {
    requireDiag(principal);
    return diagReady().events(validateNamespaceName(params.ns), query);
  });
  r.add('GET', '/api/diagnostics/argocd/applications', async ({ principal, query }) => {
    requireDiag(principal);
    return diagReady().argoApplications({ name: query.get('name') || undefined });
  });
  r.add('GET', '/api/diagnostics/argocd/applications/:name', async ({ principal, params }) => {
    requireDiag(principal);
    return diagReady().argoApplications({ name: params.name });
  });
  r.add(
    'POST',
    '/api/diagnostics/argocd/applications/:name/refresh',
    async ({ principal, params, body }) => {
      if (
        principal.kind !== 'hub' &&
        !(principal.kind === 'hub-agent' && hasScope(principal, 'directives:diagnostic'))
      ) {
        throw new HttpError(403, 'scope directives:diagnostic required');
      }
      return diagReady().refreshArgoApplication(params.name, body, principal);
    },
  );
  // Tenant aliases: the slug resolves to the tenant namespace (override or prefix+slug). Hub passes, the
  // tenant's own token passes, a hub-agent by scope; the namespace allowlist still applies.
  const tenantDiagNamespace = async (principal, slug) => {
    if (principal.kind === 'hub-agent') requireDiag(principal);
    else if (principal.kind === 'human' || principal.kind === 'observer')
      requireTenantOrScope(principal, slug, 'diagnostics:read');
    else requireTenantScope(principal, slug);
    const svcDiag = diagReady();
    await tenants.mustExist(slug);
    return svcDiag.namespaceForSlug(slug);
  };
  r.add('GET', '/api/tenants/:slug/pods', async ({ principal, params }) => {
    const ns = await tenantDiagNamespace(principal, params.slug);
    return diagnostics.pods(ns);
  });
  r.add('GET', '/api/tenants/:slug/pods/:pod/logs', async ({ principal, params, query }) => {
    const ns = await tenantDiagNamespace(principal, params.slug);
    return diagnostics.logs(ns, params.pod, query, principal);
  });
  r.add('GET', '/api/tenants/:slug/events', async ({ principal, params, query }) => {
    const ns = await tenantDiagNamespace(principal, params.slug);
    return diagnostics.events(ns, query);
  });
  r.add('GET', '/api/tenants/:slug/applications', async ({ principal, params }) => {
    await tenantDiagNamespace(principal, params.slug);
    return diagReady().tenantApplications(params.slug);
  });

  // ---- identity providers (plan keycloak-idp-sso K4) ----
  r.add('GET', '/api/tenants/:slug/identity-providers', async ({ principal, params }) => {
    requireTenantOrScope(principal, params.slug, 'identity:read');
    const t = await tenants.mustExist(params.slug);
    const host = await svc.hubDomain();
    const brokerRedirectUri = (alias) =>
      `https://auth.${host}/realms/client-${t.slug}/broker/${alias}/endpoint`;
    // In v1 we return the desired state from the fleet read model if available,
    // plus the redirect URI Casey needs for GCP.
    const f = await svc.getFleetValues();
    const tr = (f?.keycloak?.realmBootstrap?.tenantRealms || []).find(
      (r) => r.slug === params.slug,
    );
    const providers = (tr?.identityProviders || []).map((p) => ({
      ...p,
      brokerRedirectUri: brokerRedirectUri(p.alias || p.providerId),
    }));
    return { slug: t.slug, providers };
  });

  r.add('POST', '/api/tenants/:slug/identity-providers', async ({ principal, params, body }) => {
    requireTenantOrScope(principal, params.slug, 'identity:write');
    await tenants.mustExist(params.slug);
    if (!body.provider) throw new HttpError(400, 'provider is required');
    const kind = body.enabled === false ? 'idp-disable' : 'idp-enable';
    const summary = `${body.enabled === false ? 'disable' : 'enable'} ${body.provider} IdP`;
    const payload = { provider: body.provider, hostedDomain: body.hostedDomain || '' };
    // A blank tenantId is ignored like a blank hostedDomain (form clients send empty fields); a microsoft enable
    // without one still gets validateRequestInput's 400, which also refuses non-string values.
    if (body.tenantId) payload.tenantId = body.tenantId;
    const input = validateRequestInput({ kind, summary, payload });
    return { status: 201, body: await requests.create(params.slug, input, principal) };
  });

  // ---- Microsoft Foundry reads (docs/design/foundry-control.md). GET only. foundry:read. No credential. ----
  const foundryReady = () => {
    if (!foundry) throw new HttpError(503, FOUNDRY_NOT_CONFIGURED);
    return foundry;
  };
  r.add('GET', '/api/foundry/models', async ({ principal, query }) => {
    requireScope(principal, 'foundry:read');
    return foundryReady().models(query, principal);
  });
  r.add('GET', '/api/foundry/availability', async ({ principal, query }) => {
    requireScope(principal, 'foundry:read');
    return foundryReady().availability(query, principal);
  });
  r.add('GET', '/api/foundry/deployments', async ({ principal, query }) => {
    requireScope(principal, 'foundry:read');
    return foundryReady().deployments(query, principal);
  });
  r.add('GET', '/api/foundry/quota', async ({ principal, query }) => {
    requireScope(principal, 'foundry:read');
    return foundryReady().quota(query, principal);
  });

  // ---- LiteLLM management (docs/plan/llm-proxy-management-plan.md; PRD 12.1 policies; llmproxy.js) ----
  // Reads take `llmproxy:read` or the older `cost:read` / `directives:diagnostic`; reconcile and probe take
  // `llmproxy:reconcile` or the older `policy:propose` (Model Ops and Governance; persona tokens minted before
  // the scopes existed need no re-issue). Tenant and runner tokens never. Nothing here returns a key or token.
  const LLMPROXY_READ = ['llmproxy:read', 'cost:read', 'directives:diagnostic'];
  const LLMPROXY_WRITE = ['llmproxy:reconcile', 'policy:propose'];
  const llmproxyReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!llmproxy || !llmproxy.enabled)
      throw new HttpError(503, 'llm-proxy management not configured (LITELLM_ADMIN_KEY)');
    return llmproxy;
  };
  r.add('GET', '/api/llm-proxy/health', async ({ principal }) => {
    requireAny(principal, LLMPROXY_READ);
    return llmproxyReady().health();
  });
  r.add('GET', '/api/llm-proxy/models', async ({ principal }) => {
    requireAny(principal, LLMPROXY_READ);
    return llmproxyReady().models();
  });
  r.add('GET', '/api/llm-proxy/keys', async ({ principal }) => {
    requireAny(principal, LLMPROXY_READ);
    return llmproxyReady().keys();
  });
  r.add('GET', '/api/llm-proxy/allowlist', async ({ principal }) => {
    requireAny(principal, LLMPROXY_READ);
    return llmproxyReady().allowlist();
  });
  r.add('POST', '/api/llm-proxy/reconcile', async ({ principal, body }) => {
    requireAny(principal, LLMPROXY_WRITE);
    const svc = llmproxyReady();
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean')
      throw new HttpError(400, 'dryRun must be a boolean');
    let aliases = null;
    if (body.aliases !== undefined && body.aliases !== null) {
      if (!Array.isArray(body.aliases) || body.aliases.length > 50)
        throw new HttpError(400, 'aliases must be an array of at most 50 key aliases');
      for (const a of body.aliases)
        if (typeof a !== 'string' || !ALIAS_RE.test(a))
          throw new HttpError(400, `invalid key alias ${String(a).slice(0, 80)}`);
      aliases = [...new Set(body.aliases)];
    }
    return svc.reconcile({ dryRun: body.dryRun === true, aliases }, principal);
  });
  r.add('POST', '/api/llm-proxy/probe', async ({ principal, body }) => {
    requireAny(principal, LLMPROXY_WRITE);
    const svc = llmproxyReady();
    if (typeof body.model !== 'string' || !MODEL_RE.test(body.model))
      throw new HttpError(400, 'model is required (LiteLLM model alias)');
    if (body.maxTokens !== undefined && !Number.isInteger(body.maxTokens))
      throw new HttpError(400, 'maxTokens must be an integer');
    return svc.probe({ model: body.model, maxTokens: body.maxTokens ?? 1 }, principal);
  });
  // Budget reconcile (docs/prd/budget-control-plane.md phase 1; llmbudget.js): GET is the dry-run plan (fleet
  // budgets vs LiteLLM teams / key caps), POST applies it (409 while LLM_BUDGET_SYNC_MODE=off) and records the
  // spoke-cap thresholds. Same scopes as the allowlist routes.
  const llmbudgetReady = () => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!llmbudget || !llmbudget.enabled)
      throw new HttpError(
        503,
        'budget reconcile not configured (LITELLM_ADMIN_KEY, GitHub App, FLEET_REPO)',
      );
    return llmbudget;
  };
  const budgetSlugs = (v) => {
    if (v === undefined || v === null) return null;
    if (!Array.isArray(v) || v.length > 50)
      throw new HttpError(400, 'slugs must be an array of at most 50 tenant slugs');
    for (const s of v)
      if (typeof s !== 'string' || !SLUG_RE.test(s))
        throw new HttpError(400, `invalid slug ${String(s).slice(0, 80)}`);
    return [...new Set(v)];
  };
  const isHubAdminHuman = (principal) =>
    principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub';
  r.add('GET', '/api/llm-proxy/budgets', async ({ principal }) => {
    if (!isHubAdminHuman(principal)) requireAny(principal, LLMPROXY_READ);
    return llmbudgetReady().reconcile({ dryRun: true }, principal);
  });
  r.add('POST', '/api/llm-proxy/budgets/policy', async ({ principal, body }) => {
    if (!isHubAdminHuman(principal)) requireAny(principal, LLMPROXY_WRITE);
    if (!llmbudget?.llm?.enabled) {
      throw new HttpError(503, 'llm-proxy budget controls not configured (LITELLM_ADMIN_KEY)');
    }
    const out = await llmbudget.applyPolicyChange(body, principal);
    fleetSpend?.invalidateCache?.();
    return out;
  });
  r.add('POST', '/api/llm-proxy/budgets/reconcile', async ({ principal, body }) => {
    if (!isHubAdminHuman(principal)) requireAny(principal, LLMPROXY_WRITE);
    const svc = llmbudgetReady();
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean')
      throw new HttpError(400, 'dryRun must be a boolean');
    const out = await svc.reconcile(
      { dryRun: body.dryRun === true, slugs: budgetSlugs(body.slugs) },
      principal,
    );
    if (body.dryRun !== true) fleetSpend?.invalidateCache?.();
    return out;
  });
  r.add('POST', '/api/tenants/:slug/llm-key', async ({ principal, params, body }) => {
    if (
      principal.kind !== 'hub' &&
      !(
        principal.kind === 'hub-agent' &&
        principal.role === 'admin' &&
        hasScope(principal, 'secrets:provision') &&
        hasScope(principal, 'llmproxy:reconcile')
      )
    ) {
      throw new HttpError(
        403,
        'hub token or admin persona with secrets:provision and llmproxy:reconcile required',
      );
    }
    if (!llmkeyprovision) throw new HttpError(503, 'LiteLLM key provisioning is not configured');
    return llmkeyprovision.provision(params.slug, body, principal);
  });

  // ---- hub fleet read models (docs/plan/hub-pulse-plan.md section 3 pages 1, 2, 4; 4.5 datasets; card HP03) ----
  // Read-only, for hub Pulse (human hub-admin) and hub personas. Scope `fleet:read`; spend also takes `cost:read`
  // (Model Ops), keys also `llmproxy:read`. `shape=rows` answers the flat array the dataset producer's `kind: rows`
  // reads. A source that cannot be read is named under `unavailable` (status) or makes the route 503 with a
  // `reason` when nothing is left to show. Every read is audited on the hub stream with counts only.
  const fleetAudit = (principal, event, subject, data) =>
    audit.append({ slug: hubSlug, event, actor: actorOf(principal), subject, data });
  const unavailableKeys = (out) => Object.keys(out.unavailable || {});
  r.add('GET', '/api/fleet/status', async ({ principal, query }) => {
    requireAny(principal, ['fleet:read']);
    const shape = parseShape(query);
    if (!fleetStatus)
      throw new HttpError(503, 'fleet status unavailable', { reason: 'not configured' });
    const out = await fleetStatus.status();
    let view = out;
    if (principal.kind === 'observer' && Array.isArray(out?.tenants)) {
      const all = await tenants.list();
      const allowed = new Set(all.filter((t) => isObserverOptedIn(t, 'config')).map((t) => t.slug));
      view = { ...out, tenants: out.tenants.filter((t) => allowed.has(t.slug)) };
    }
    await fleetAudit(principal, 'fleet.read', 'fleet/status', {
      shape,
      tenants: view.tenants.length,
      hub: view.hub.length,
      unavailable: unavailableKeys(view),
    });
    if (shape === 'rows') return fleetStatus.rows(view);
    if (canReadPulseUrl(principal)) return view;
    return {
      ...view,
      tenants: view.tenants.map(({ pulseUrl: _pu, pulseEnabled: _pe, ...rest }) => rest),
    };
  });
  r.add('GET', '/api/fleet/spend', async ({ principal, query }) => {
    requireAny(principal, ['fleet:read', 'cost:read']);
    const shape = parseShape(query);
    const since = parseFleetSince(query);
    if (!fleetSpend)
      throw new HttpError(503, 'fleet spend unavailable', { reason: 'not configured' });
    const res = await fleetSpend.read(since);
    await fleetAudit(principal, 'spend.read', 'fleet/spend', {
      shape,
      since,
      tenants: res.out.tenants.length,
      groups: res.out.groups.length,
      truncated: res.out.truncated,
      unavailable: unavailableKeys(res.out),
    });
    return shape === 'rows' ? fleetSpend.rows(res) : res.out;
  });
  // Cloud cost report (docs/prd/cloud-cost-review-prd.md F4, docs/plan/cloud-cost-review-plan.md 4.5,
  // unit CC1): the read-only provider adapters behind one report, `cloud-cost-report.v1`. The service
  // is injected by the caller (tests) or built once from env settings on first use; absent settings are
  // not an error but `unavailable` reasons, so the route answers 200 with whatever sections could be
  // built. Scopes like fleet/spend (`cost:read` for Model Ops and governance, `fleet:read` for the
  // reliability persona and the signed-in hub admin), audited `cost.read` (counts only), cached 60 s,
  // `shape=rows` for the `cloud-cost` dataset producer.
  let envCloudCost = null;
  const cloudCostService = () => {
    if (cloudCost) return cloudCost;
    envCloudCost ||= createCloudCostFromEnv({ fleetSpend, hubSlug });
    return envCloudCost;
  };
  r.add('GET', '/api/fleet/cloud-cost', async ({ principal, query }) => {
    requireAny(principal, ['fleet:read', 'cost:read']);
    const shape = parseShape(query);
    const since = parseCloudCostSince(query);
    const provider = parseCloudCostProvider(query);
    const svc = cloudCostService();
    const out = await svc.read(since, provider);
    await fleetAudit(principal, 'cost.read', 'fleet/cloud-cost', {
      shape,
      since,
      provider: out.provider,
      spendRows: Array.isArray(out.spend) ? out.spend.length : 0,
      unavailable: unavailableKeys(out),
    });
    return shape === 'rows' ? svc.rows(out) : out;
  });
  // Cloud power inventory (issue #2238 part b). Read-only. Azure lists resources
  // that carry this installation's ownership mark. Another provider answers
  // "not supported yet" and is not queried. No stop or start call.
  let envCloudPower = null;
  const cloudPowerService = () => {
    if (cloudPower) return cloudPower;
    envCloudPower ||= createCloudPowerFromEnv();
    return envCloudPower;
  };
  r.add('GET', '/api/fleet/cloud-power', async ({ principal, query }) => {
    assertCloudPowerCaller(principal);
    const svc = cloudPowerService();
    const provider = parseCloudPowerProvider(query, svc.provider);
    const out = await svc.read(provider);
    await fleetAudit(principal, 'cloud-power.read', 'fleet/cloud-power', {
      provider: out.provider,
      resources: Array.isArray(out.resources) ? out.resources.length : 0,
      unavailable: Array.isArray(out.unavailable) ? out.unavailable.length : 0,
      runnerInstalled: Boolean(out.runner?.installed),
      reason: out.reason || null,
    });
    return out;
  });
  r.add('GET', '/api/fleet/projects', async ({ principal, query }) => {
    requireAny(principal, ['fleet:read']);
    const shape = parseShape(query);
    if (!fleetProjects)
      throw new HttpError(503, 'fleet projects unavailable', { reason: 'not configured' });
    const out = await fleetProjects.read();
    await fleetAudit(principal, 'fleet.read', 'fleet/projects', {
      shape,
      tenants: out.tenants.length,
      boards: out.tenants.reduce((n, t) => n + t.boards.length, 0),
      unavailable: unavailableKeys(out),
    });
    return shape === 'rows' ? fleetProjects.rows(out) : out;
  });
  r.add('GET', '/api/llm/keys', async ({ principal, query }) => {
    requireAny(principal, ['fleet:read', 'llmproxy:read']);
    const shape = parseShape(query);
    if (!llmkeys) throw new HttpError(503, 'llm keys unavailable', { reason: 'not configured' });
    const out = await llmkeys.read();
    await fleetAudit(principal, 'llm.read', 'llm/keys', { shape, keys: out.count });
    return shape === 'rows' ? llmkeys.rows(out) : out;
  });

  r.confirmations = confirmations;
  return r;
}

function confirmationPage(row, auth = {}) {
  const esc = (value) =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
    );
  const id = esc(row.id);
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const issuer = esc(auth.issuer || '');
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const clientId = esc(auth.clientId || '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Confirm operator action</title></head>
<body>
<h1>Confirm this action</h1>
<p>Action: ${esc(row.action)}</p>
<p>Resource: ${esc(row.resource)}</p>
<p>Expires: ${esc(new Date(row.expiresAt).toISOString())}</p>
<button id="accept" type="button">Accept</button>
<p id="result"></p>
<script>
const issuer = ${JSON.stringify(auth.issuer || '')};
const clientId = ${JSON.stringify(auth.clientId || '')};
const confirmId = ${JSON.stringify(row.id)};
function b64url(bytes) { return btoa(String.fromCharCode(...bytes)).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,''); }
async function challenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}
function redirectUri() {
  const host = location.hostname;
  if (host === '127.0.0.1' || host === 'localhost') return location.origin;
  return location.origin + '/confirm';
}
async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  sessionStorage.setItem('axle_pkce_verifier', verifier);
  const redirect = redirectUri();
  const url = new URL(issuer.replace(/\\/$/, '') + '/protocol/openid-connect/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirect);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid');
  url.searchParams.set('code_challenge', await challenge(verifier));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', confirmId);
  location.href = url.toString();
}
async function finishLogin() {
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const verifier = sessionStorage.getItem('axle_pkce_verifier');
  if (!code || !verifier || !issuer) return;
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), client_id: clientId, code_verifier: verifier });
  const res = await fetch(issuer.replace(/\\/$/, '') + '/protocol/openid-connect/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  const json = await res.json().catch(() => ({}));
  if (json.access_token) sessionStorage.setItem('axle_access_token', json.access_token);
  sessionStorage.removeItem('axle_pkce_verifier');
  history.replaceState({}, '', '/confirm?id=' + encodeURIComponent(confirmId));
}
document.getElementById('accept').onclick = async () => {
  if (issuer && clientId && !sessionStorage.getItem('axle_access_token')) { await login(); return; }
  const token = sessionStorage.getItem('axle_access_token') || '';
  const res = await fetch('/api/confirmations/${id}/accept', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
  const body = await res.json().catch(() => ({}));
  document.getElementById('result').textContent = res.ok ? 'Accepted. Return to your assistant and retry the decision.' : (body.error || 'Could not accept');
};
finishLogin();
</script>
</body></html>`;
}

/** node:http request handler. */
export function createHandler({
  router,
  authenticator,
  readiness,
  hooks = {},
  confirmationAuth = null,
}) {
  const hookRouter = new Router();
  for (const [pattern, fn] of Object.entries(hooks)) hookRouter.add('POST', pattern, fn);
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const started = Date.now();
    let principal;
    try {
      if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true });
      if (url.pathname === '/readyz') {
        const ready = await readiness();
        return sendJson(res, ready ? 200 : 503, { ready });
      }
      if (url.pathname === '/openapi.yaml' || url.pathname === '/openapi') {
        return sendJson(res, 200, {
          spec: '/openapi.yaml is shipped in the image at /app/openapi.yaml',
        });
      }
      const confirmCallback =
        req.method === 'GET' &&
        url.pathname === '/' &&
        (url.searchParams.has('code') || url.searchParams.has('state'));
      if (req.method === 'GET' && (url.pathname === '/confirm' || confirmCallback)) {
        const row = router.confirmations?.get(
          url.searchParams.get('id') || url.searchParams.get('state'),
        );
        const html = row
          ? confirmationPage(row, confirmationAuth || {})
          : '<!doctype html><title>Confirmation</title><p>Unknown or expired confirmation.</p>';
        res.writeHead(row ? 200 : 404, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/hub/assistant/jwks') {
        res.setHeader('cache-control', 'public, max-age=60');
        return sendJson(res, 200, router.assistantSessions?.jwks() || { keys: [] });
      }
      // Inbound webhooks authenticate with their own shared secret (the caller
      // cannot send a bearer token); every other /api path needs a token first.
      // Keys are exact paths or patterns with `:slug` (tenant hooks, e.g. /api/tenants/:slug/hooks/planka).
      authenticator.assertGatewayAuditRoute?.(req, url.pathname);
      authenticator.assertMcpGithubRoute?.(req, url.pathname);
      authenticator.assertMcpPageforgeRoute?.(req, url.pathname);
      const hookMatch = hookRouter.match(req.method, url.pathname);
      if (hookMatch.pathMatched && !hookMatch.route) throw new HttpError(405, 'method not allowed');
      if (hookMatch.route) {
        const { body, rawBody } = await readJsonWithRaw(req);
        const out = await hookMatch.route.handlers[0]({
          req,
          body,
          rawBody,
          query: url.searchParams,
          headers: req.headers,
          params: hookMatch.params,
        });
        const hookStatus = out.status || 200;
        const hookBody =
          hookStatus === 401 || hookStatus === 403
            ? stampRefusalBody(hookStatus, out.body ?? {}, {
                message: typeof out.body?.error === 'string' ? out.body.error : '',
                details: out.body && typeof out.body === 'object' ? out.body : undefined,
              })
            : (out.body ?? {});
        sendJson(res, hookStatus, hookBody);
        log.info(
          'request',
          hookStatus === 401 || hookStatus === 403
            ? {
                method: req.method,
                path: url.pathname,
                status: hookStatus,
                ms: Date.now() - started,
                reason: hookBody.code,
                principal: 'anonymous',
              }
            : {
                method: req.method,
                path: url.pathname,
                status: hookStatus,
                ms: Date.now() - started,
                principal: 'webhook',
              },
        );
        return;
      }
      // The handle is accepted only on this read path and never enters a URL or log.
      // With the queue flag off the path is not special: it answers like any other
      // path (401 without a credential), so a hub that has not enabled it is unchanged.
      const turnRead =
        req.method === 'GET' &&
        /^\/api\/hub\/assistant\/turns\/[^/]+$/.test(url.pathname) &&
        router.assistantTurns?.enabled === true;
      if (turnRead) {
        const id = url.pathname.slice('/api/hub/assistant/turns/'.length);
        const out = await router.assistantTurns.read(id, req.headers['x-assistant-turn-handle']);
        res.setHeader('cache-control', 'no-store');
        return sendJson(res, 200, out);
      }
      const turnCreate = req.method === 'POST' && url.pathname === '/api/hub/assistant/turns';
      const hubAgentList = req.method === 'GET' && url.pathname === '/api/hub/chat-agents';
      const hubAgentTurn = req.method === 'POST' && url.pathname === '/api/hub/chat-agents/turns';
      const assistantDoor = turnCreate
        ? router.assistantTurns?.resolveDoor(req.headers['x-assistant-door']) || null
        : hubAgentList || hubAgentTurn
          ? router.hubAgentChat?.resolveDoor(req.headers['x-assistant-door']) || null
          : null;
      // Authenticate before routing or consuming a body, including disabled doors.
      try {
        principal = await authenticator.authenticate(req, { assistantDoor });
      } catch (err) {
        if (turnCreate && assistantDoor && err.status === 403)
          await router.assistantTurns.refused(err.assistantPrincipal, assistantDoor.door, 'auth');
        if ((hubAgentList || hubAgentTurn) && assistantDoor && err.status === 403)
          await router.hubAgentChat.refused(err.assistantPrincipal, assistantDoor.door, 'auth');
        throw err;
      }
      // Ingest service credentials have no access to any other protected path or method.
      if (
        principal.kind === 'gateway-audit' &&
        (req.method !== 'POST' || url.pathname !== SPECIALIST_AUDIT_PATH)
      )
        throw new HttpError(403, 'gateway audit credential is ingest-only');
      if (principal.kind === 'platform-edge' && !url.pathname.startsWith('/api/platform-repos'))
        throw new HttpError(403, 'platform edge credential is platform-repo only');
      if (principal.kind === 'mcp-github') {
        const scope = mcpGithubRouteScope(url.pathname);
        if (!scope) {
          throw new HttpError(403, 'mcp-github credential is restricted to repository routes');
        }
        if (scope.scope === 'hub' && (principal.slug !== 'hub' || principal.binding !== 'hub')) {
          throw new HttpError(403, 'mcp-github hub repository routes require X-Axle-Tenant: hub');
        }
        if (scope.scope === 'spoke' && principal.slug !== scope.slug) {
          throw new HttpError(403, 'mcp-github X-Axle-Tenant does not match route tenant slug');
        }
      }
      if (principal.kind === 'mcp-planka') {
        const scope = mcpPlankaRouteScope(url.pathname);
        if (!scope || req.method !== 'POST') {
          throw new HttpError(403, 'mcp-planka credential is restricted to issue ownership routes');
        }
        if (principal.slug !== scope.slug) {
          throw new HttpError(403, 'mcp-planka X-Axle-Tenant does not match route tenant slug');
        }
      }
      if (principal.kind === 'mcp-pageforge') {
        const scope = mcpPageforgeRouteScope(url.pathname);
        if (!scope || (scope.scope === 'render' && req.method !== 'POST')) {
          throw new HttpError(
            403,
            'mcp-pageforge credential is restricted to PageForge and diagram render routes',
          );
        }
        if (principal.slug !== scope.slug) {
          throw new HttpError(403, 'mcp-pageforge X-Axle-Tenant does not match route tenant slug');
        }
      }
      const { route, params, pathMatched } = router.match(req.method, url.pathname);
      if (!route)
        throw new HttpError(
          pathMatched ? 405 : 404,
          pathMatched ? 'method not allowed' : 'not found',
        );
      if (
        principal.kind === 'module' &&
        (req.method !== 'POST' ||
          route.pattern !== '/api/tenants/:slug/render/html' ||
          params.slug !== principal.slug ||
          !principal.scopes.includes('renders:module'))
      )
        throw new HttpError(403, 'module credential permits own-tenant HTML only');
      try {
        requireHumanRoute(principal, route.method, route.pattern, params);
        requireAssistantRoute(principal, route.method, route.pattern);
        requireObserverRoute(principal, route.method, route.pattern, {
          handoffEnabled: Boolean(router.observerHandoffEnabled),
          testbedVerifyEnabled: Boolean(router.observerTestbedVerifyEnabled),
          testbedLeaseEnabled: Boolean(router.observerTestbedLeaseEnabled),
          allowWorkflowDispatch: Boolean(router.observerAllowWorkflowDispatch),
          allowRepoWrites: Boolean(router.observerAllowRepoWrites),
        });
        requirePartnerTelemetryRoute(principal, route.method, route.pattern);
        await router.checkObserverTenantOptIn?.(principal, route.pattern, params);
        await router.checkPartnerTelemetryTenantOptIn?.(principal, route.pattern, params);
      } catch (err) {
        if (turnCreate && principal.kind === 'human' && err.status === 403)
          await router.assistantTurns?.refused(principal, req.headers['x-assistant-door'], 'auth');
        if ((hubAgentList || hubAgentTurn) && principal.kind === 'human' && err.status === 403)
          await router.hubAgentChat?.refused(principal, req.headers['x-assistant-door'], 'auth');
        throw err;
      }
      let body;
      try {
        body = ['POST', 'PUT', 'PATCH'].includes(req.method)
          ? await readJson(req, requestBodyLimit(route.pattern))
          : {};
      } catch (err) {
        if (turnCreate && err.status === 413)
          await router.assistantTurns?.refused(
            principal,
            req.headers['x-assistant-door'],
            'too_large',
          );
        if (hubAgentTurn && err.status === 413)
          await router.hubAgentChat?.refused(
            principal,
            req.headers['x-assistant-door'],
            'too_large',
          );
        throw err;
      }
      let out = await route.handlers[0]({
        req,
        res,
        principal,
        params,
        body,
        query: url.searchParams,
      });
      if (res.headersSent) {
        log.info('request', {
          method: req.method,
          path: url.pathname,
          status: res.statusCode || 200,
          ms: Date.now() - started,
          principal: principal.kind,
          slug: principal.slug,
          persona: principal.persona || undefined,
          actor:
            principal.kind === 'human' ||
            principal.kind === 'observer' ||
            principal.kind === 'partner-telemetry'
              ? actorOf(principal)
              : undefined,
        });
        return;
      }
      let status = 200;
      if (
        out &&
        typeof out === 'object' &&
        'status' in out &&
        typeof out.status === 'number' &&
        ('body' in out || out.status === 204)
      ) {
        status = out.status;
        out = out.body;
      }
      if (status === 401 || status === 403) {
        const refusalBody = stampRefusalBody(status, out ?? {}, {
          message: typeof out?.error === 'string' ? out.error : '',
          details: out && typeof out === 'object' ? out : undefined,
        });
        if (status === 401) res.setHeader('www-authenticate', 'Bearer');
        sendJson(res, status, refusalBody);
        log.info('request', {
          method: req.method,
          path: url.pathname,
          status,
          ms: Date.now() - started,
          reason: refusalBody.code,
          principal: refusalPrincipalKind(principal, null),
        });
        return;
      }
      if (status === 204) {
        res.writeHead(204);
        res.end();
      } else {
        sendJson(res, status, out ?? {});
      }
      log.info('request', {
        method: req.method,
        path: url.pathname,
        status,
        ms: Date.now() - started,
        principal: principal.kind,
        slug: principal.slug,
        persona: principal.persona || undefined,
        actor:
          principal.kind === 'human' || principal.kind === 'observer'
            ? actorOf(principal)
            : undefined,
      });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      const payload = { error: err instanceof HttpError ? err.message : 'internal error' };
      if (err instanceof HttpError && err.details && typeof err.details === 'object')
        Object.assign(payload, err.details);
      if (status === 401 || status === 403) {
        const body = stampRefusalBody(status, payload, err);
        log.info('request', {
          method: req.method,
          path: url.pathname,
          status,
          ms: Date.now() - started,
          reason: body.code,
          principal: refusalPrincipalKind(principal, err),
        });
        if (res.headersSent) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (status === 401) res.setHeader('www-authenticate', 'Bearer');
        sendJson(res, status, body);
        return;
      }
      if (status >= 500)
        log.error('request failed', { method: req.method, path: url.pathname, error: err.message });
      else
        log.info('request', {
          method: req.method,
          path: url.pathname,
          status,
          ms: Date.now() - started,
        });
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      sendJson(res, status, payload);
      if (status === 413) res.once('finish', () => req.destroy());
    }
  };
}
