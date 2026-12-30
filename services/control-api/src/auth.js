// Token authentication and scope enforcement (PRD 12.2).
//
// Principals:
//   hub        the single hub token from HUB_TOKEN (fleet operator / admin);
//              bypasses scopes and is the only identity for admin routes
//   gateway-audit  optional dedicated file/env credential; all-tenant metadata ingest only,
//              refused on every other protected path/method (including pre-auth hooks).
//   mcp-github optional dedicated file/env credential for the internal mcp-github server;
//              restricted to /api/tenants/:slug/hub-repo/*, /api/tenants/:slug/hub-issue,
//              and (with X-Axle-Tenant: hub) /api/repos/*; binds slug and optional persona.
//   mcp-pageforge  optional dedicated file/env credential for the internal mcp-pageforge server;
//                  restricted to /api/tenants/:slug/pageforge(/*) and POST
//                  /api/tenants/:slug/render/(drawio|diagram) with X-Axle-Tenant === :slug;
//                  binds slug and optional persona.
//   hub-agent  a per-persona token minted by POST /api/tokens (kind hub-agent);
//              carries a role and its scopes; access is per scope, never per slug
//   tenant     a per-tenant token minted by POST /api/tenants/:slug/tokens; stored
//              as sha256 at rest, scoped to exactly one slug
//   runner     a single-purpose runner bootstrap token minted with a runner
//              record (POST /api/runners); resolves to {runnerId, slug} while the
//              runner is queued|running and the token has not expired
//   human      a person (the IT operator, ADR-010 (1)): a Keycloak access token from a configured realm,
//              verified offline by oidc.js; role operator | hub-admin from its group, binding `hub` or
//              `tenant:<slug>` from the issuing realm; accepted only on the operator route list (app.js
//              HUMAN_ROUTES); actor `human:<email> via <client>`. No OIDC configuration = no human principal.
//   service-account  a Keycloak client-credentials token whose service account is in hub-admins.
//              Not a person: no email, no human scopes, no operator routes. Mention wait, read, and ack
//              are allowed only when mentionRouter.queue.callers lists the client id. Actor
//              `service-account:<clientId>`.
//
// Public health routes need no credential. Assistant turn reads take a turn-scoped
// handle at the request boundary; inbound hooks use their own proof. There is no
// dev-mode fallback: the server refuses to start without HUB_TOKEN.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.js';
import { looksLikeJwt } from './oidc.js';
import {
  looksLikeObserverToken,
  looksLikePartnerTelemetryToken,
  PARTNER_TELEMETRY_ALLOWED_SCOPES,
  PARTNER_TELEMETRY_ROLE,
} from './scopes.js';

export { looksLikeObserverToken, looksLikePartnerTelemetryToken };

export function sha256Hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Constant-time string comparison over sha256 digests (lengths may differ). */
export function safeEqual(a, b) {
  const da = createHash('sha256').update(String(a), 'utf8').digest();
  const db = createHash('sha256').update(String(b), 'utf8').digest();
  return timingSafeEqual(da, db);
}

export function parseBearer(header) {
  if (typeof header !== 'string') return null;
  const m = /^Bearer\s+([A-Za-z0-9\-._~+/=]+)\s*$/.exec(header);
  return m ? m[1] : null;
}

function withAccessKind(status, message, accessKind) {
  const err = new HttpError(status, message);
  if (accessKind) err.accessKind = accessKind;
  return err;
}

/** Mint a tenant token. Prefix makes leaked tokens recognisable to redaction. */
export function mintTenantToken(slug) {
  const token = `axt_${slug}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256Hex(token) };
}

/** A registry-backed module credential grants only own-tenant HTML rendering. */
export function mintModuleToken(slug) {
  const token = `axm_${slug}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256Hex(token) };
}

export const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const TENANT_SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

/**
 * Route scope allowed for the dedicated internal `mcp-github` credential:
 * - 'hub':   /api/repos and /api/repos/* (requires X-Axle-Tenant: hub)
 * - 'spoke': /api/tenants/:slug/hub-issue and /api/tenants/:slug/hub-repo(/*) (requires X-Axle-Tenant === :slug)
 * - null:    every other route (fail closed 403)
 */
export function mcpGithubRouteScope(pathname) {
  const path = String(pathname || '');
  if (path === '/api/repos' || path.startsWith('/api/repos/')) return { scope: 'hub', slug: 'hub' };
  const spokeMatch = /^\/api\/tenants\/([^/]+)\/(hub-issue|hub-repo)(\/.*)?$/.exec(path);
  if (spokeMatch) {
    let routeSlug;
    try {
      routeSlug = decodeURIComponent(spokeMatch[1]);
    } catch {
      return null;
    }
    return { scope: 'spoke', slug: routeSlug };
  }
  return null;
}

/**
 * Route scope allowed for the dedicated internal `mcp-planka` credential (#2575):
 * strictly `/api/tenants/:slug/issue-ownership/(reserve|bind-card|handoff|release|verify)`
 * with `X-Axle-Tenant === :slug`. Every other route fails closed 403.
 */
export function mcpPlankaRouteScope(pathname) {
  const path = String(pathname || '');
  const m =
    /^\/api\/tenants\/([^/]+)\/issue-ownership\/(reserve|bind-card|handoff|release|verify)\/?$/.exec(
      path,
    );
  if (!m) return null;
  let routeSlug;
  try {
    routeSlug = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  return { slug: routeSlug, op: m[2] };
}

/**
 * Route scope allowed for the dedicated internal `mcp-pageforge` credential:
 * strictly `/api/tenants/:slug/pageforge(/*)` and `/api/tenants/:slug/render/(drawio|diagram)`
 * with `X-Axle-Tenant === :slug`. Every other route fails closed 403.
 */
export function mcpPageforgeRouteScope(pathname) {
  const path = String(pathname || '');
  const pfMatch = /^\/api\/tenants\/([^/]+)\/pageforge(\/.*)?$/.exec(path);
  if (pfMatch) {
    let routeSlug;
    try {
      routeSlug = decodeURIComponent(pfMatch[1]);
    } catch {
      return null;
    }
    if (pfMatch[2] && /(?:^|\/)\.\.(?:\/|$)/.test(pfMatch[2])) return null;
    return { scope: 'pageforge', slug: routeSlug };
  }
  const renderMatch = /^\/api\/tenants\/([^/]+)\/render\/(drawio|diagram)\/?$/.exec(path);
  if (renderMatch) {
    let routeSlug;
    try {
      routeSlug = decodeURIComponent(renderMatch[1]);
    } catch {
      return null;
    }
    return { scope: 'render', slug: routeSlug, kind: renderMatch[2] };
  }
  return null;
}

/** Mint a hub-agent token: axh_<persona>_<43 base64url chars>. */
export function mintHubAgentToken(persona) {
  if (!PERSONA_RE.test(persona)) throw new TypeError('invalid persona');
  const token = `axh_${persona}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256Hex(token) };
}

/** Mint a runner bootstrap token: axr_<runner id prefix>_<43 base64url chars>. */
export function mintRunnerBootstrapToken(runnerId) {
  const token = `axr_${String(runnerId).slice(0, 8)}_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256Hex(token) };
}

/** Mint a read-only observer MCP token: axo_<43 base64url chars>. */
export function mintObserverToken() {
  const token = `axo_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256Hex(token) };
}

/** Mint a telemetry-only partner MCP token: axp_<43 base64url chars>. */
export function mintPartnerTelemetryToken() {
  const token = `axp_${randomBytes(32).toString('base64url')}`;
  return { token, hash: sha256Hex(token) };
}

/**
 * Build the authenticator. `lookupTenantToken(hash)` resolves a stored token
 * row: { id, slug, kind?, role?, persona?, scopes?, label? } or null (kind defaults to
 * tenant). `lookupRunnerToken(hash)` (optional) resolves a live runner bootstrap
 * token: { runnerId, slug } or null.
 */
export function createAuthenticator({
  hubToken,
  gatewayAuditToken = '',
  mcpGithubToken = '',
  mcpPlankaToken = '',
  mcpPageforgeToken = '',
  lookupTenantToken,
  lookupRunnerToken = null,
  oidc = null,
  verifyPlatformEdge = null,
  verifyAssistantSession = null,
  observerTokensEnabled = false,
  partnerTelemetryEnabled = false,
}) {
  if (!hubToken) throw new Error('authenticator requires hubToken');

  if (
    gatewayAuditToken &&
    (gatewayAuditToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(gatewayAuditToken) ||
      /^(axh_|axt_|axr_|axo_|axp_)/.test(gatewayAuditToken) ||
      safeEqual(gatewayAuditToken, hubToken))
  )
    throw new Error('gateway audit token must be dedicated, opaque and at least 32 characters');

  if (
    mcpGithubToken &&
    (mcpGithubToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(mcpGithubToken) ||
      /^(axh_|axt_|axr_|axo_|axm_|axp_)/.test(mcpGithubToken) ||
      safeEqual(mcpGithubToken, hubToken) ||
      (gatewayAuditToken && safeEqual(mcpGithubToken, gatewayAuditToken)))
  )
    throw new Error('mcp-github token must be dedicated, opaque and at least 32 characters');

  if (
    mcpPlankaToken &&
    (mcpPlankaToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(mcpPlankaToken) ||
      /^(axh_|axt_|axr_|axo_|axm_|axp_)/.test(mcpPlankaToken) ||
      safeEqual(mcpPlankaToken, hubToken) ||
      (gatewayAuditToken && safeEqual(mcpPlankaToken, gatewayAuditToken)) ||
      (mcpGithubToken && safeEqual(mcpPlankaToken, mcpGithubToken)))
  )
    throw new Error('mcp-planka token must be dedicated, opaque and at least 32 characters');

  if (
    mcpPageforgeToken &&
    (mcpPageforgeToken.length < 32 ||
      !/^[A-Za-z0-9_~+/=-]+$/.test(mcpPageforgeToken) ||
      /^(axh_|axt_|axr_|axo_|axm_|axp_)/.test(mcpPageforgeToken) ||
      safeEqual(mcpPageforgeToken, hubToken) ||
      (gatewayAuditToken && safeEqual(mcpPageforgeToken, gatewayAuditToken)) ||
      (mcpGithubToken && safeEqual(mcpPageforgeToken, mcpGithubToken)) ||
      (mcpPlankaToken && safeEqual(mcpPageforgeToken, mcpPlankaToken)))
  )
    throw new Error('mcp-pageforge token must be dedicated, opaque and at least 32 characters');

  function assertGatewayAuditRoute(
    req,
    pathname = new URL(req.url || '/', 'http://localhost').pathname,
  ) {
    if (
      gatewayAuditToken &&
      safeEqual(parseBearer(req.headers.authorization) || '', gatewayAuditToken) &&
      (req.method !== 'POST' || pathname !== '/api/specialist-audit')
    )
      throw withAccessKind(403, 'gateway audit credential is ingest-only', 'gateway-audit');
  }

  function assertMcpGithubRoute(
    req,
    pathname = new URL(req.url || '/', 'http://localhost').pathname,
  ) {
    if (
      !mcpGithubToken ||
      !safeEqual(parseBearer(req.headers.authorization) || '', mcpGithubToken)
    ) {
      return;
    }
    const route = mcpGithubRouteScope(pathname);
    if (!route) {
      throw new HttpError(403, 'mcp-github credential is restricted to repository routes');
    }
  }

  function assertMcpPlankaRoute(
    req,
    pathname = new URL(req.url || '/', 'http://localhost').pathname,
  ) {
    if (
      !mcpPlankaToken ||
      !safeEqual(parseBearer(req.headers.authorization) || '', mcpPlankaToken)
    ) {
      return;
    }
    const route = mcpPlankaRouteScope(pathname);
    if (!route || req.method !== 'POST') {
      throw new HttpError(403, 'mcp-planka credential is restricted to issue ownership routes');
    }
  }

  function assertMcpPageforgeRoute(
    req,
    pathname = new URL(req.url || '/', 'http://localhost').pathname,
  ) {
    if (
      !mcpPageforgeToken ||
      !safeEqual(parseBearer(req.headers.authorization) || '', mcpPageforgeToken)
    ) {
      return;
    }
    const route = mcpPageforgeRouteScope(pathname);
    if (!route || (route.scope === 'render' && req.method !== 'POST')) {
      throw new HttpError(
        403,
        'mcp-pageforge credential is restricted to PageForge and diagram render routes',
      );
    }
  }

  async function authenticate(req, { assistantDoor = null } = {}) {
    assertGatewayAuditRoute(req);
    assertMcpGithubRoute(req);
    assertMcpPlankaRoute(req);
    assertMcpPageforgeRoute(req);
    const token = parseBearer(req.headers.authorization);
    if (!token) throw new HttpError(401, 'authentication required');
    if (gatewayAuditToken && safeEqual(token, gatewayAuditToken))
      return { kind: 'gateway-audit', slug: null };
    if (mcpPageforgeToken && safeEqual(token, mcpPageforgeToken)) {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      const route = mcpPageforgeRouteScope(pathname);
      if (!route || (route.scope === 'render' && req.method !== 'POST')) {
        throw new HttpError(
          403,
          'mcp-pageforge credential is restricted to PageForge and diagram render routes',
        );
      }
      const rawTenant = String(req.headers['x-axle-tenant'] || '')
        .trim()
        .toLowerCase();
      if (!rawTenant || (rawTenant !== 'hub' && !TENANT_SLUG_RE.test(rawTenant))) {
        throw new HttpError(403, 'mcp-pageforge credential requires valid X-Axle-Tenant header');
      }
      if (rawTenant !== route.slug) {
        throw new HttpError(403, 'mcp-pageforge X-Axle-Tenant does not match route tenant slug');
      }
      const rawPersona = String(req.headers['x-axle-persona'] || '')
        .trim()
        .toLowerCase();
      if (rawPersona && !PERSONA_RE.test(rawPersona)) {
        throw new HttpError(400, 'invalid X-Axle-Persona header');
      }
      return {
        kind: 'mcp-pageforge',
        slug: rawTenant,
        persona: rawPersona || '',
        binding: rawTenant === 'hub' ? 'hub' : `tenant:${rawTenant}`,
      };
    }
    if (mcpPlankaToken && safeEqual(token, mcpPlankaToken)) {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      const route = mcpPlankaRouteScope(pathname);
      if (!route || req.method !== 'POST') {
        throw new HttpError(403, 'mcp-planka credential is restricted to issue ownership routes');
      }
      const rawTenant = String(req.headers['x-axle-tenant'] || '')
        .trim()
        .toLowerCase();
      if (!rawTenant || (rawTenant !== 'hub' && !TENANT_SLUG_RE.test(rawTenant))) {
        throw new HttpError(403, 'mcp-planka credential requires valid X-Axle-Tenant header');
      }
      if (rawTenant !== route.slug) {
        throw new HttpError(403, 'mcp-planka X-Axle-Tenant does not match route tenant slug');
      }
      const rawPersona = String(req.headers['x-axle-persona'] || '')
        .trim()
        .toLowerCase();
      if (rawPersona && !PERSONA_RE.test(rawPersona)) {
        throw new HttpError(400, 'invalid X-Axle-Persona header');
      }
      const rawActorKind = String(req.headers['x-axle-actor-kind'] || '')
        .trim()
        .toLowerCase();
      const actorKind = rawActorKind === 'human' ? 'human' : 'autonomous';
      const directHuman =
        String(req.headers['x-axle-direct-human'] || '')
          .trim()
          .toLowerCase() === 'true';
      const humanEmail = String(req.headers['x-axle-human-email'] || '')
        .trim()
        .toLowerCase();
      const humanSubject = String(req.headers['x-axle-human-subject'] || '').trim();
      return {
        kind: 'mcp-planka',
        slug: rawTenant,
        persona: rawPersona || '',
        actorKind,
        directHuman,
        humanEmail,
        humanSubject,
        binding: rawTenant === 'hub' ? 'hub' : `tenant:${rawTenant}`,
      };
    }
    if (mcpGithubToken && safeEqual(token, mcpGithubToken)) {
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      const route = mcpGithubRouteScope(pathname);
      if (!route) {
        throw new HttpError(403, 'mcp-github credential is restricted to repository routes');
      }
      const rawTenant = String(req.headers['x-axle-tenant'] || '')
        .trim()
        .toLowerCase();
      if (!rawTenant || (rawTenant !== 'hub' && !TENANT_SLUG_RE.test(rawTenant))) {
        throw new HttpError(403, 'mcp-github credential requires valid X-Axle-Tenant header');
      }
      if (route.scope === 'hub' && rawTenant !== 'hub') {
        throw new HttpError(403, 'mcp-github hub repository routes require X-Axle-Tenant: hub');
      }
      if (route.scope === 'spoke' && rawTenant !== route.slug) {
        throw new HttpError(403, 'mcp-github X-Axle-Tenant does not match route tenant slug');
      }
      const rawPersona = String(req.headers['x-axle-persona'] || '')
        .trim()
        .toLowerCase();
      if (rawPersona && !PERSONA_RE.test(rawPersona)) {
        throw new HttpError(400, 'invalid X-Axle-Persona header');
      }
      const isHub = rawTenant === 'hub';
      return {
        kind: 'mcp-github',
        slug: rawTenant,
        persona: rawPersona || '',
        role: isHub ? 'hub-mcp-github' : 'spoke-mcp-github',
        scopes: isHub ? ['repos:read', 'repos:write'] : [],
        binding: isHub ? 'hub' : `tenant:${rawTenant}`,
      };
    }
    if (safeEqual(token, hubToken)) return { kind: 'hub', slug: null };
    // A JWT is a platform-edge credential, a Control API–signed assistant row token, or a Keycloak token.
    // Axle's own opaque tokens (axt_/axh_/axr_) never contain dots.
    if (looksLikeJwt(token)) {
      // A customer edge signs platform-repo calls with its fleet GitHub App key.
      // That JWT has a numeric iss. Human OIDC tokens do not, and fall through.
      if (verifyPlatformEdge) {
        const platform = await verifyPlatformEdge(token);
        if (platform?.refused)
          throw withAccessKind(
            platform.status || 403,
            platform.message || 'platform credential refused',
            'platform-edge',
          );
        if (platform) return platform;
      }
      // AX2 row-scoped restricted assistant JWT signed by this Control API's Ed25519 key.
      if (verifyAssistantSession) {
        const assistant = await verifyAssistantSession(token);
        if (assistant) return assistant;
      }
      if (!oidc) throw new HttpError(401, 'invalid token');
      // The request boundary supplies this context only for the exact door routes (PRD N13).
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      const createTurn = req.method === 'POST' && pathname === '/api/hub/assistant/turns';
      const hubAgentDoorRoute =
        assistantDoor?.hubAgents?.enabled === true &&
        ((req.method === 'GET' && pathname === '/api/hub/chat-agents') ||
          (req.method === 'POST' && pathname === '/api/hub/chat-agents/turns'));
      const door = createTurn || hubAgentDoorRoute ? assistantDoor : null;
      const allowSpokeUsers =
        req.method === 'POST' && /^\/api\/tenants\/[^/]+\/turn-token$/.test(pathname);
      const principal = await oidc.verify(token, { door, allowSpokeUsers });
      if (
        door &&
        (!door.clientId ||
          !door.audience ||
          principal.kind !== 'human' ||
          principal.binding !== 'hub' ||
          principal.role !== 'hub-admin' ||
          principal.authorizedParty !== door.clientId ||
          !principal.audiences?.includes(door.audience))
      ) {
        const error = new HttpError(403, 'assistant turn identity refused');
        // Only the audit boundary reads this verified identity; it is never response details.
        error.assistantPrincipal = principal;
        error.accessKind = principal.kind;
        throw error;
      }
      return principal;
    }
    const hash = sha256Hex(token);
    const found = await lookupTenantToken(hash);
    if (found) {
      if (found.kind === 'observer') {
        if (!observerTokensEnabled) {
          throw new HttpError(403, 'observer tokens are disabled on this hub');
        }
        return {
          kind: 'observer',
          slug: found.slug,
          tokenId: found.id,
          role: found.role || 'hub-observer',
          label: found.label || '',
          persona: '',
          scopes: Array.isArray(found.scopes) ? [...found.scopes] : [],
          binding: 'hub',
        };
      }
      if (found.kind === 'partner-telemetry') {
        if (!partnerTelemetryEnabled) {
          throw new HttpError(403, 'partner telemetry tokens are disabled on this hub');
        }
        const rawScopes = Array.isArray(found.scopes) ? found.scopes : [];
        return {
          kind: 'partner-telemetry',
          slug: found.slug,
          tokenId: found.id,
          role: found.role || PARTNER_TELEMETRY_ROLE,
          label: found.label || '',
          persona: '',
          scopes: rawScopes.filter((s) => PARTNER_TELEMETRY_ALLOWED_SCOPES.includes(s)),
          binding: 'hub',
        };
      }
      const kind =
        found.kind === 'hub-agent' ? 'hub-agent' : found.kind === 'module' ? 'module' : 'tenant';
      // A tenant token is one per spoke (the sidecar's). The sidecar loopback proxy sets
      // `x-axle-persona` from the OpenClaw session's agent id (the tool caller), lower-cases it, and
      // drops a value that is not a persona id. The header names the actor in the audit trail
      // (`tenant:<slug>/<persona>`). It does not authorize a card read or a board membership change.
      // A persona-scoped card read consumes a server-held dispatch grant instead.
      // Specialist create, update and retire are the exception: persona `main` may write
      // (assertSpecialistWriter). A bare worker spawned on main's own id runs as main, so its
      // control-api tool call still presents persona main. That is main's session, not a second
      // authority. A worker spawned as any other seat does not receive this header as main, and a
      // non-main persona cannot write specialists.
      const header =
        kind === 'tenant'
          ? String(req.headers['x-axle-persona'] || '')
              .trim()
              .toLowerCase()
          : '';
      const persona =
        kind === 'tenant' ? (PERSONA_RE.test(header) ? header : '') : found.persona || '';
      const rawAgent =
        kind === 'tenant'
          ? String(req.headers['x-axle-agent'] || '')
              .trim()
              .toLowerCase()
          : '';
      const admittedAgent = kind === 'tenant' && PERSONA_RE.test(rawAgent) ? rawAgent : '';
      return {
        kind,
        slug: found.slug,
        tokenId: found.id,
        role: found.role || '',
        persona,
        ...(kind === 'tenant' ? { admittedAgent } : {}),
        scopes: Array.isArray(found.scopes) ? [...found.scopes] : [],
      };
    }
    if (lookupRunnerToken) {
      const runner = await lookupRunnerToken(hash);
      if (runner)
        return {
          kind: 'runner',
          slug: runner.slug,
          runnerId: runner.runnerId,
          role: '',
          persona: '',
          scopes: [],
        };
    }
    throw new HttpError(401, 'invalid token');
  }

  return { authenticate, assertGatewayAuditRoute, assertMcpGithubRoute, assertMcpPageforgeRoute };
}

/**
 * A human principal bound to one tenant realm may act only on that tenant; hub-wide routes need binding `hub`
 * (R1: a tenant-realm user never acts as a hub operator). No-op for every other principal kind.
 */
export function requireHumanBinding(principal, slug = null) {
  if (principal?.kind !== 'human') return;
  if (principal.binding === 'hub') return;
  if (slug && principal.binding === `tenant:${slug}`) return;
  throw new HttpError(
    403,
    slug
      ? 'operator token is not bound to this tenant'
      : 'tenant-bound operator token on a hub route',
  );
}

/** Hub-only routes: every other token gets 403 (plan 5.3 "a spoke token cannot call hub routes"). */
export function requireHub(principal) {
  if (principal.kind !== 'hub') throw new HttpError(403, 'hub token required');
}

/** Tenant-scoped routes: hub may act on any slug; a tenant or mcp-github token only on its own. */
export function requireTenantScope(principal, slug) {
  if (principal.kind === 'hub') return;
  if (principal.kind === 'tenant' && principal.slug === slug) return;
  if (principal.kind === 'mcp-github' && principal.slug === slug) return;
  throw new HttpError(403, 'token is not scoped to this tenant');
}

/** True when the principal holds the scope (hub always does). */
export function hasScope(principal, scope) {
  if (principal.kind === 'hub') return true;
  if (principal.kind === 'mcp-github') {
    return (
      principal.binding === 'hub' &&
      principal.slug === 'hub' &&
      Array.isArray(principal.scopes) &&
      principal.scopes.includes(scope)
    );
  }
  if (principal.kind === 'partner-telemetry') {
    return (
      principal.binding === 'hub' &&
      PARTNER_TELEMETRY_ALLOWED_SCOPES.includes(scope) &&
      Array.isArray(principal.scopes) &&
      principal.scopes.includes(scope)
    );
  }
  return (
    (principal.kind === 'hub-agent' ||
      principal.kind === 'human' ||
      principal.kind === 'assistant' ||
      principal.kind === 'observer') &&
    Array.isArray(principal.scopes) &&
    principal.scopes.includes(scope)
  );
}

/**
 * Scoped routes: hub passes; a hub-agent passes iff its token carries the
 * scope; tenant and runner tokens never do.
 */
export function requireScope(principal, scope) {
  if (principal.kind === 'hub') return;
  if (principal.kind === 'hub-agent') {
    if (hasScope(principal, scope)) return;
    throw new HttpError(403, `scope ${scope} required`);
  }
  if (principal.kind === 'mcp-github') {
    if (principal.binding !== 'hub' || principal.slug !== 'hub')
      throw new HttpError(403, 'mcp-github principal must be bound to hub');
    if (hasScope(principal, scope)) return;
    throw new HttpError(403, `scope ${scope} required`);
  }
  if (principal.kind === 'human') {
    if (!hasScope(principal, scope)) throw new HttpError(403, `scope ${scope} required`);
    return requireHumanBinding(principal);
  }
  if (principal.kind === 'assistant') {
    if (principal.binding !== 'hub')
      throw new HttpError(403, 'assistant principal must be bound to hub');
    if (hasScope(principal, scope)) return;
    throw new HttpError(403, `scope ${scope} required`);
  }
  if (principal.kind === 'observer') {
    if (principal.binding !== 'hub')
      throw new HttpError(403, 'observer principal must be bound to hub');
    if (hasScope(principal, scope)) return;
    throw new HttpError(403, `scope ${scope} required`);
  }
  if (principal.kind === 'partner-telemetry') {
    if (principal.binding !== 'hub')
      throw new HttpError(403, 'partner telemetry principal must be bound to hub');
    if (hasScope(principal, scope)) return;
    throw new HttpError(403, `scope ${scope} required`);
  }
  throw new HttpError(403, `hub token or scope ${scope} required`);
}

export const requireHubOrScope = requireScope;

/**
 * Tenant routes that hub agents may also reach by scope: hub passes; a tenant
 * token only on its own slug; a hub-agent by scope; runners never.
 */
export function requireTenantOrScope(principal, slug, scope) {
  if (principal.kind === 'hub-agent') return requireScope(principal, scope);
  if (principal.kind === 'assistant') return requireScope(principal, scope);
  if (principal.kind === 'observer') return requireScope(principal, scope);
  if (principal.kind === 'partner-telemetry') return requireScope(principal, scope);
  if (principal.kind === 'human') {
    if (!hasScope(principal, scope)) throw new HttpError(403, `scope ${scope} required`);
    return requireHumanBinding(principal, slug);
  }
  return requireTenantScope(principal, slug);
}

/** Audit actor string for a principal (PRD 12.4: every event names who acted). */
export function actorOf(principal) {
  switch (principal?.kind) {
    case 'hub':
      return 'hub';
    case 'hub-agent':
      return `hub-agent:${principal.persona || 'unknown'}`;
    case 'tenant':
      return principal.persona
        ? `tenant:${principal.slug}/${principal.persona}`
        : `tenant:${principal.slug}`;
    case 'mcp-github':
      return principal.persona
        ? `mcp-github:${principal.slug}/${principal.persona}`
        : `mcp-github:${principal.slug}`;
    case 'mcp-planka':
      return principal.directHuman && principal.humanEmail
        ? `mcp-planka:human:${principal.humanEmail}`
        : principal.persona
          ? `mcp-planka:${principal.slug}/${principal.persona}`
          : `mcp-planka:${principal.slug}`;
    case 'mcp-pageforge':
      return principal.persona
        ? `mcp-pageforge:${principal.slug}/${principal.persona}`
        : `mcp-pageforge:${principal.slug}`;
    case 'module':
      return `module:${principal.slug}:${principal.tokenId}`;
    case 'observer':
      return principal.label
        ? `observer:${principal.tokenId} (${principal.label})`
        : `observer:${principal.tokenId || 'unknown'}`;
    case 'partner-telemetry':
      return principal.label
        ? `partner-telemetry:${principal.tokenId} (${principal.label})`
        : `partner-telemetry:${principal.tokenId || 'unknown'}`;
    case 'runner':
      return `runner:${principal.runnerId}`;
    case 'human':
      return `human:${principal.email} via ${principal.client || 'unknown'}`;
    case 'service-account':
      return `service-account:${principal.client || 'unknown'}`;
    case 'assistant':
      return `assistant:${principal.client || 'unknown'}`;
    case 'platform-edge':
      return `platform-edge:${principal.caller || principal.appId || 'unknown'}`;
    default:
      return principal?.requester || String(principal?.kind || 'unknown');
  }
}
