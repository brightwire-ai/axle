/**
 * Hub Pulse client for the Control API (docs/plan/hub-pulse-plan.md 2.3; HP02). Server-side only.
 *
 * Two principals, chosen per route by HUB_ROUTES below and nowhere else:
 *   human    the signed-in hub admin's Keycloak access token (aud `control-api`, group `hub-admins`), so the Control
 *            API records the person as the actor (`human:<email> via pulse`). Only for routes on the Control API's
 *            HUMAN_ROUTES that the `hub-admin` role's scopes allow.
 *   service  CONTROL_API_TOKEN (`axh_pulse_...`), read-only scopes, for the reads a human principal cannot make.
 * Reads prefer the human token when the caller has one and fall back to the service token. Writes go through
 * `hubWrite()` only, which takes the human token and nothing else: there is no service-token write path.
 *
 * Every call resolves to a `HubResult` instead of throwing, so one refused route renders an inline notice in its
 * page section, never a crash.
 */

import { MODEL_AUTH_DIRECTIVE_TYPES } from '@/lib/model-auth';

export type HubResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      notice: string;
      error?: string;
      details?: Record<string, unknown>;
    };

export interface HubClientOptions {
  baseUrl?: string;
  /** Service token; defaults to CONTROL_API_TOKEN. */
  token?: string;
  /** The signed-in hub admin's access token (lib/hub/human-token.ts). Reads marked `human-preferred` use it. */
  humanToken?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type HubPrincipal = 'human' | 'service';

/**
 * How a Control API route is called:
 *   human-preferred  on HUMAN_ROUTES and within the hub-admin scopes: the human token when present, else the service token
 *   service          not reachable by the human principal: always the service token
 *   human-only       a write (hubWrite), or a read only the admin may make (the sign-in progress): the human
 *                    token or nothing
 */
export type HubRouteAuth = 'human-preferred' | 'service' | 'human-only';

export interface HubRoute {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Control API route pattern, `:param` segments as in services/control-api/src/app.js. */
  pattern: string;
  auth: HubRouteAuth;
  /** Scope the route checks (hub-admin scope for human routes, service-token scope otherwise). */
  scope: string;
  /**
   * A POST that is routed only for these body `type` values (the Control API route serves more types than Pulse
   * may send). Without a matching body the path stays unrouted, so a generic directive never leaves Pulse.
   */
  bodyTypes?: readonly string[];
  /**
   * A POST that is routed only for these body `name` values (e.g. MCP-style tool calls on `/api/hub/mentions`,
   * narrowed to `mention_queue_admin` so Pulse never invokes responder polling or reply tools).
   */
  bodyNames?: readonly string[];
}

/**
 * The only Control API routes hub Pulse calls, and with which principal. A route missing here is refused by the
 * client before any request leaves Pulse. Human entries must stay a subset of the Control API's HUMAN_ROUTES and
 * of scopes.js HUB_ADMIN_SCOPES (lib/hub/__tests__/routing.test.ts reads both files and fails on drift).
 */
export const HUB_ROUTES: readonly HubRoute[] = Object.freeze([
  // Reads the hub admin can make as themself (audited with their identity).
  { method: 'GET', pattern: '/api/tenants', auth: 'human-preferred', scope: 'tenants:read' },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/breakglass',
    auth: 'human-preferred',
    scope: 'audit:read',
  },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/audit',
    auth: 'human-preferred',
    scope: 'audit:read',
  },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/requests',
    auth: 'human-preferred',
    scope: 'requests:read',
  },
  // Hub Teams package (#1188). The spoke download is /api/admin/*, which hub mode 404s. This route is already
  // on HUMAN_ROUTES (binding tenant; a hub-admin binding may read any slug, including hub).
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/teams/package',
    auth: 'human-preferred',
    scope: 'requests:read',
  },
  // Tenant detail page (/fleet/<slug>): the registry record and the tenant namespace's pods and events (no logs).
  { method: 'GET', pattern: '/api/tenants/:slug', auth: 'human-preferred', scope: 'tenants:read' },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/specialists',
    auth: 'human-preferred',
    scope: 'tenants:read',
  },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/pods',
    auth: 'human-preferred',
    scope: 'diagnostics:read',
  },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/events',
    auth: 'human-preferred',
    scope: 'diagnostics:read',
  },
  { method: 'GET', pattern: '/api/requests', auth: 'human-preferred', scope: 'requests:read' },
  { method: 'GET', pattern: '/api/requests/:id', auth: 'human-preferred', scope: 'requests:read' },
  { method: 'GET', pattern: '/api/fleet/status', auth: 'human-preferred', scope: 'fleet:read' },
  { method: 'GET', pattern: '/api/fleet/spend', auth: 'human-preferred', scope: 'fleet:read' },
  { method: 'GET', pattern: '/api/fleet/cloud-cost', auth: 'human-preferred', scope: 'fleet:read' },
  { method: 'GET', pattern: '/api/fleet/projects', auth: 'human-preferred', scope: 'fleet:read' },
  { method: 'GET', pattern: '/api/llm/keys', auth: 'human-preferred', scope: 'fleet:read' },
  // Hub Admin page (plan section 3 page 12, read-only): releases and the hub's own workloads.
  { method: 'GET', pattern: '/api/releases', auth: 'human-preferred', scope: 'releases:read' },
  {
    method: 'GET',
    pattern: '/api/diagnostics/namespaces/:ns/pods',
    auth: 'human-preferred',
    scope: 'diagnostics:read',
  },
  {
    method: 'GET',
    pattern: '/api/diagnostics/argocd/applications',
    auth: 'human-preferred',
    scope: 'diagnostics:read',
  },
  // Hub Secrets page (/admin/secrets, PULSE-SECRETS): names and metadata only (`?view=metadata`), never values. On the
  // Control API's HUMAN_ROUTES with `secrets:read-meta` in the hub-admin scopes; audited there as `secrets.list`.
  { method: 'GET', pattern: '/api/secrets', auth: 'human-preferred', scope: 'secrets:read-meta' },
  // Reads the human principal cannot make (not on HUMAN_ROUTES): the Pulse service token.
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/telemetry',
    auth: 'service',
    scope: 'telemetry:read',
  },
  // Read-only model sign-in overview: states only, no account, quota or model list.
  // On HUMAN_ROUTES (fleet:read) so hub admins read as themselves and viewers use the Pulse service token.
  {
    method: 'GET',
    pattern: '/api/fleet/model-auth/overview',
    auth: 'human-preferred',
    scope: 'fleet:read',
  },
  { method: 'GET', pattern: '/api/reviews', auth: 'service', scope: 'runners:read' },
  { method: 'GET', pattern: '/api/runners', auth: 'service', scope: 'runners:read' },
  // Writes: request decisions with the Control API's one-use confirmation (app.js consumeHumanConfirmation).
  { method: 'POST', pattern: '/api/confirmations', auth: 'human-only', scope: 'requests:approve' },
  {
    method: 'POST',
    pattern: '/api/confirmations/:id/accept',
    auth: 'human-only',
    scope: 'requests:approve',
  },
  {
    method: 'POST',
    pattern: '/api/requests/:id/approve',
    auth: 'human-only',
    scope: 'requests:approve',
  },
  {
    method: 'POST',
    pattern: '/api/requests/:id/reject',
    auth: 'human-only',
    scope: 'requests:approve',
  },
  // Secret entry (Casey, 2026-10-09): the admin types a value for a placeholder or an integration credential on
  // /admin/secrets. Confirmed through the two confirmation routes above (action `secret.value.set`, bound to the
  // person and the name); the value goes in this POST body only and the answer is {name, version, createdAt}.
  {
    method: 'POST',
    pattern: '/api/secrets/:name/value',
    auth: 'human-only',
    scope: 'secrets:write-value',
  },
  // Hub Pulse Secrets refactor (#2303): hub-realm hub-admin only create + audited view/copy.
  {
    method: 'POST',
    pattern: '/api/secrets/create',
    auth: 'human-only',
    scope: 'secrets:write-value',
  },
  {
    method: 'POST',
    pattern: '/api/secrets/:name/reveal',
    auth: 'human-only',
    scope: 'secrets:read-meta',
  },
  // Model sign-ins (MS03; contract model-auth v1, Control API #767). Every model-auth route needs a hub-realm
  // hub-admin human (the Control API answers 403 to other humans and to the Pulse service token), so all of them are
  // human-only and viewers get a "hub admins only" notice without a call. The sign-in, sign-out and refresh directives and
  // the progress read and cancel are the admin's own: the Control API admits a hub-realm hub-admin human by role
  // (app.js HUB_ADMIN_DIRECTIVE_ROUTES, not HUMAN_ROUTES) and only for run-diagnostic and the model-auth types; Pulse
  // narrows the POST to the three model-auth types (`bodyTypes`), so a generic directive stays unrouted. Cancel
  // fails on the Control API for any other type.
  { method: 'GET', pattern: '/api/fleet/model-auth', auth: 'human-only', scope: 'model-auth' },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/model-auth',
    auth: 'human-only',
    scope: 'model-auth',
  },
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/directives/:id',
    auth: 'human-only',
    scope: 'model-auth',
  },
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/directives',
    auth: 'human-only',
    scope: 'model-auth',
    bodyTypes: MODEL_AUTH_DIRECTIVE_TYPES,
  },
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/directives/:id/cancel',
    auth: 'human-only',
    scope: 'model-auth',
  },
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/directives/:id/code',
    auth: 'human-only',
    scope: 'model-auth',
  },
  {
    method: 'PUT',
    pattern: '/api/tenants/:slug/model-auth/failover',
    auth: 'human-only',
    scope: 'model-auth',
  },
  // Run diagnostic (HP18; Control API #744): the same hub-admin role route admits `run-diagnostic` for a hub-realm
  // hub-admin human on any tenant (no confirmation step on the server). Narrowed to that one type here; the status is
  // read back on GET /api/tenants/:slug/directives/:id above, which the Control API serves for run-diagnostic too.
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/directives',
    auth: 'human-only',
    scope: 'run-diagnostic',
    bodyTypes: ['run-diagnostic'],
  },
  // Connect a never-connected subscription: the preflight read and the scoped egress change. Hub-admin
  // role routes (app.js HUB_ADMIN_DIRECTIVE_ROUTES); the egress change is a hub-admin human only.
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/model-auth/connect',
    auth: 'human-only',
    scope: 'model-auth',
  },
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/model-auth/egress',
    auth: 'human-only',
    scope: 'model-auth',
  },
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/model-auth/plugin',
    auth: 'human-only',
    scope: 'model-auth',
  },
  // Runtime specialist proposals. Hub-admin role route (app.js). The handler refuses the call when the
  // spoke has a spoke-admins group; that spoke's admin decides on the tenant Pulse.
  {
    method: 'POST',
    pattern: '/api/tenants/:slug/specialists/:id/decision',
    auth: 'human-only',
    scope: 'specialists',
  },
  // Hub Admin Assistant (/assistant, HAA phase 4d): hub-realm hub-admin only. Read-only responder/turn summary
  // plus admin release of stuck turns via mention_queue_admin only.
  {
    method: 'GET',
    pattern: '/api/hub/assistant/status',
    auth: 'human-only',
    scope: 'assistant',
  },
  // Hub Admin Assistant setup & per-deployment Needs Admin Auto mode (/admin/hub-admin-assistant, #2405):
  // hub-realm human hub-admin ONLY (read and write).
  {
    method: 'GET',
    pattern: '/api/hub/admin/assistant/settings',
    auth: 'human-only',
    scope: 'assistant',
  },
  {
    method: 'PUT',
    pattern: '/api/hub/admin/assistant/settings',
    auth: 'human-only',
    scope: 'assistant',
  },
  {
    method: 'GET',
    pattern: '/api/hub/support/overview',
    auth: 'human-only',
    scope: 'requests:read',
  },
  {
    method: 'POST',
    pattern: '/api/hub/support/requests/:id/approve',
    auth: 'human-only',
    scope: 'requests:approve',
  },
  {
    method: 'POST',
    pattern: '/api/hub/mentions',
    auth: 'human-only',
    scope: 'mentions:ack',
    bodyNames: ['mention_queue_admin'],
  },
  // Merge permissions matrix (/admin/merge-permissions, AX13, PRD 9.15): hub-realm hub-admin only.
  // GET reads the resolved matrix; POST opens a draft fleet policy PR (never a live toggle).
  {
    method: 'GET',
    pattern: '/api/hub/merge-permissions',
    auth: 'human-only',
    scope: 'merge-permissions',
  },
  {
    method: 'POST',
    pattern: '/api/hub/merge-permissions/propose-pr',
    auth: 'human-only',
    scope: 'merge-permissions',
  },
  // Pulse GitHub Governance (/admin/github, #2325): hub-realm hub-admin/owner only.
  // GET reads repo status, velocity, and policy; POST opens an owner-gated draft policy PR.
  {
    method: 'GET',
    pattern: '/api/hub/github/governance',
    auth: 'human-only',
    scope: 'github-governance',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/governance/propose-pr',
    auth: 'human-only',
    scope: 'github-governance',
  },
  // Platform Capabilities & opt-ins easy-button (/admin/github, #2506): hub-admin with coreApproval only.
  // GET reads live capability states; POST opens a signed GitOps fleet PR updating hub/values.yaml.
  {
    method: 'GET',
    pattern: '/api/hub/github/capabilities',
    auth: 'human-only',
    scope: 'github-capabilities',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/capabilities/propose-pr',
    auth: 'human-only',
    scope: 'github-capabilities',
  },
  // Azure publish-runner GitHub App Manifest wizard (/admin/github, #2607): hub-admin human only.
  {
    method: 'GET',
    pattern: '/api/hub/github/publish-runner/status',
    auth: 'human-only',
    scope: 'publish-runner',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/publish-runner/convert',
    auth: 'human-only',
    scope: 'publish-runner',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/publish-runner/discover-installation',
    auth: 'human-only',
    scope: 'publish-runner',
  },
  // Deployment GitHub App onboarding & drift view (/admin/github, #1875): hub-admin human only.
  {
    method: 'GET',
    pattern: '/api/hub/github/deployment-app/status',
    auth: 'human-only',
    scope: 'deployment-github-app',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/deployment-app/convert',
    auth: 'human-only',
    scope: 'deployment-github-app',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/deployment-app/discover-installation',
    auth: 'human-only',
    scope: 'deployment-github-app',
  },
  {
    method: 'POST',
    pattern: '/api/hub/github/deployment-app/import',
    auth: 'human-only',
    scope: 'deployment-github-app',
  },
  // Read-only observer MCP tokens (Hub Pulse Admin -> Integrations): hub-realm hub-admin human only.
  {
    method: 'GET',
    pattern: '/api/observer-tokens',
    auth: 'human-only',
    scope: 'observer-tokens',
  },
  {
    method: 'POST',
    pattern: '/api/observer-tokens',
    auth: 'human-only',
    scope: 'observer-tokens',
  },
  {
    method: 'POST',
    pattern: '/api/observer-tokens/consent-approve',
    auth: 'human-only',
    scope: 'observer-tokens',
  },
  {
    method: 'POST',
    pattern: '/api/observer-tokens/:id/revoke',
    auth: 'human-only',
    scope: 'observer-tokens',
  },
  // Hub Releases & GitHub page (/admin/releases): signed release manifests, fleet/platform repos,
  // open fleet/adopt PRs, hub-filed platform issues, and adopt-release workflow runs.
  {
    method: 'GET',
    pattern: '/api/releases/manifests',
    auth: 'human-preferred',
    scope: 'releases:read',
  },
  { method: 'GET', pattern: '/api/repos', auth: 'human-preferred', scope: 'repos:read' },
  {
    method: 'GET',
    pattern: '/api/repos/pulls-overview',
    auth: 'human-preferred',
    scope: 'repos:read',
  },
  {
    method: 'GET',
    pattern: '/api/repos/:repo/pulls',
    auth: 'human-preferred',
    scope: 'repos:read',
  },
  {
    method: 'GET',
    pattern: '/api/repos/:repo/issues',
    auth: 'human-preferred',
    scope: 'repos:read',
  },
  {
    method: 'GET',
    pattern: '/api/repos/:repo/issues/:number',
    auth: 'human-preferred',
    scope: 'repos:read',
  },
  {
    method: 'GET',
    pattern: '/api/repos/:repo/workflows/:workflow/runs',
    auth: 'human-only',
    scope: 'workflows',
  },
  // Confirmed 1-click Hub Pulse release adoption, merge, and opt-in auto-update policy (hub-realm hub-admin human only).
  {
    method: 'GET',
    pattern: '/api/hub/releases/auto-update',
    auth: 'human-only',
    scope: 'releases:adopt',
  },
  {
    method: 'POST',
    pattern: '/api/hub/releases/auto-update',
    auth: 'human-only',
    scope: 'releases:adopt',
  },
  {
    method: 'POST',
    pattern: '/api/hub/releases/adopt',
    auth: 'human-only',
    scope: 'releases:adopt',
  },
  {
    method: 'POST',
    pattern: '/api/hub/releases/merge',
    auth: 'human-only',
    scope: 'releases:adopt',
  },
  // Fail-closed testbed verification leases (#2529): hub-realm hub-admin human only.
  {
    method: 'GET',
    pattern: '/api/testbed/leases',
    auth: 'human-only',
    scope: 'testbed-leases',
  },
  {
    method: 'DELETE',
    pattern: '/api/testbed/leases/:id',
    auth: 'human-only',
    scope: 'testbed-leases',
  },
  // Spoke-level "Help improve Axle" platform improvement opt-in (U2).
  {
    method: 'GET',
    pattern: '/api/tenants/:slug/telemetry-opt-in',
    auth: 'human-only',
    scope: 'telemetry-opt-in',
  },
  {
    method: 'PATCH',
    pattern: '/api/tenants/:slug/telemetry-opt-in',
    auth: 'human-only',
    scope: 'telemetry-opt-in',
  },
  // Model Usage & Budgets Control Plane: provider catalog + hybrid fine-grained budget guardrails.
  {
    method: 'GET',
    pattern: '/api/llm-proxy/models',
    auth: 'human-preferred',
    scope: 'llmproxy:read',
  },
  {
    method: 'GET',
    pattern: '/api/llm-proxy/budgets',
    auth: 'human-only',
    scope: 'budgets',
  },
  {
    method: 'POST',
    pattern: '/api/llm-proxy/budgets/policy',
    auth: 'human-only',
    scope: 'budgets',
  },
  {
    method: 'POST',
    pattern: '/api/llm-proxy/budgets/reconcile',
    auth: 'human-only',
    scope: 'budgets',
  },
  {
    method: 'GET',
    pattern: '/api/hub/spoke-lifecycle/decisions',
    auth: 'human-only',
    scope: 'lifecycle-decisions',
  },
  {
    method: 'GET',
    pattern: '/api/hub/spoke-lifecycle/decisions/:id',
    auth: 'human-only',
    scope: 'lifecycle-decisions',
  },
  {
    method: 'POST',
    pattern: '/api/hub/spoke-lifecycle/decisions',
    auth: 'human-only',
    scope: 'lifecycle-decisions',
  },
  {
    method: 'POST',
    pattern: '/api/hub/spoke-lifecycle/decisions/:id/decide',
    auth: 'human-only',
    scope: 'lifecycle-decisions',
  },
]);

const routeRe = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split('/')
      .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('/')}$`,
  );
const ROUTE_RES = HUB_ROUTES.map((r) => ({ route: r, re: routeRe(r.pattern) }));

/** The HUB_ROUTES entry for a method and path (query ignored), or null. A `bodyTypes` route also needs a listed `body.type`. */
export function matchHubRoute(
  method: string,
  path: string,
  body?: Record<string, unknown> | null,
): HubRoute | null {
  const pathname = path.split('?')[0];
  const bodyOk = (r: HubRoute) =>
    (!r.bodyTypes || (typeof body?.type === 'string' && r.bodyTypes.includes(body.type))) &&
    (!r.bodyNames || (typeof body?.name === 'string' && r.bodyNames.includes(body.name)));
  // Several entries may share a pattern with different `bodyTypes`; the first whose types admit the body wins.
  return (
    ROUTE_RES.find((x) => x.route.method === method && x.re.test(pathname) && bodyOk(x.route))
      ?.route ?? null
  );
}

/** Which principal calls `route`; null when the route needs a human and there is none (fail closed). */
export function principalFor(route: HubRoute, hasHuman: boolean): HubPrincipal | null {
  if (route.auth === 'service') return 'service';
  if (route.auth === 'human-only') return hasHuman ? 'human' : null;
  return hasHuman ? 'human' : 'service';
}

export interface HubReadOptions {
  /** Scope the route needs; named in the 403 notice so the token re-mint can be specified. */
  scope?: string;
  /** Replaces the 403 notice when the route is not gated by a scope the token could hold. */
  forbidden?: string;
  /**
   * When true, attach parsed JSON error code and detail fields on failure (same shape as `hubWrite`).
   * Server-side BFF routes only; default false so existing SSR read models stay unchanged.
   */
  includeErrorDetails?: boolean;
}

export const NOT_CONFIGURED =
  'Not available: the hub Control API is not configured (CONTROL_API_URL / CONTROL_API_TOKEN).';
export const NOT_ROUTED =
  'Not available: Pulse does not call this Control API route (not in HUB_ROUTES).';
export const HUMAN_REQUIRED =
  'Sign in again: this action runs as you, and Pulse holds no valid hub sign-in for you.';

/** A tenant slug the hub may put into a URL; remote slugs are never trusted as path segments. */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

const errorText = (body: { error?: unknown } | null) =>
  typeof body?.error === 'string' ? body.error.slice(0, 200) : '';

/** Notice for a refused call made with the hub admin's own token (401 sign-in, 403 group or scope). */
export function humanNotice(
  status: number,
  body: { error?: unknown; reason?: unknown } | null,
): string {
  const why = errorText(body);
  if (status === 401)
    return `Your hub sign-in was not accepted by the Control API (401${why ? `: ${why}` : ''}). Sign in again; if it repeats, the hub realm client \`pulse\` is missing the \`control-api\` audience.`;
  if (status === 403)
    return `The Control API refused this for your account (403${why ? `: ${why}` : ''}). Hub admin actions need the hub realm group \`hub-admins\`.`;
  return hubNotice(status, body);
}

export function hubNotice(
  status: number,
  body: { error?: unknown; reason?: unknown } | null,
  opts: HubReadOptions = {},
): string {
  if (status === 401) return 'Not available: the Control API rejected the Pulse token (401).';
  if (status === 403)
    return (
      opts.forbidden ??
      (opts.scope
        ? `Not available: the Pulse token lacks \`${opts.scope}\`.`
        : 'Not available: the Pulse token is not allowed to read this (403).')
    );
  if (status === 404) return 'Not available: this Control API does not serve the route yet (404).';
  const why =
    typeof body?.reason === 'string'
      ? body.reason
      : typeof body?.error === 'string'
        ? body.error
        : '';
  if (status === 503)
    return `Not available: ${why || 'the Control API source is not configured'} (503).`;
  return `Not available: the Control API returned ${status}${why ? ` (${why})` : ''}.`;
}

async function call(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ res: Response; body: unknown } | null> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      ...init,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { res, body };
}

const objectBody = (body: unknown) =>
  body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;

export function hubClient(opts: HubClientOptions = {}) {
  const baseUrl = (opts.baseUrl ?? process.env.CONTROL_API_URL ?? '').replace(/\/+$/, '');
  const token = (opts.token ?? process.env.CONTROL_API_TOKEN ?? '').trim();
  const humanToken = (opts.humanToken ?? '').trim();
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    configured: Boolean(baseUrl && token),
    /** Which principal a GET of `path` would use (null: not routed). */
    principalFor(path: string): HubPrincipal | null {
      const route = matchHubRoute('GET', path);
      return route ? principalFor(route, Boolean(humanToken)) : null;
    },
    async read<T>(path: string, readOpts: HubReadOptions = {}): Promise<HubResult<T>> {
      const route = matchHubRoute('GET', path);
      if (!route) return { ok: false, status: 0, notice: NOT_ROUTED };
      const principal = principalFor(route, Boolean(humanToken));
      if (!principal) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
      const bearer = principal === 'human' ? humanToken : token;
      if (!baseUrl || !bearer) return { ok: false, status: 0, notice: NOT_CONFIGURED };
      const out = await call(
        fetchImpl,
        `${baseUrl}${path}`,
        { headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' } },
        opts.timeoutMs ?? 10_000,
      );
      if (!out)
        return { ok: false, status: 0, notice: 'Not available: the Control API did not answer.' };
      const { res, body } = out;
      if (!res.ok) {
        const err = objectBody(body) as { error?: unknown; reason?: unknown } | null;
        const notice =
          principal === 'human' && (res.status === 401 || res.status === 403)
            ? humanNotice(res.status, err)
            : hubNotice(res.status, err, readOpts);
        if (readOpts.includeErrorDetails && err) {
          const { error, ...details } = err;
          return {
            ok: false,
            status: res.status,
            notice,
            ...(typeof error === 'string' ? { error: error.slice(0, 300) } : {}),
            ...(Object.keys(details).length ? { details } : {}),
          };
        }
        return {
          ok: false,
          status: res.status,
          notice,
        };
      }
      if (body === null)
        return {
          ok: false,
          status: 502,
          notice: 'Not available: the Control API answered without JSON.',
        };
      return { ok: true, data: body as T };
    },
  };
}

export interface HubWriteOptions {
  baseUrl?: string;
  /** The signed-in hub admin's access token. Required: a write never falls back to the service token. */
  humanToken: string | null | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Write HTTP method (defaults to POST; PUT for idempotent updates, DELETE for lease force-release). */
  method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
}

/** A refused write keeps the Control API's error text and any detail fields (e.g. `confirmationId`). */
export type HubWriteResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      notice: string;
      error?: string;
      details?: Record<string, unknown>;
    };

/**
 * The only write path from hub Pulse to the Control API. POST or PUT as the signed-in hub admin, on a `human-only`
 * HUB_ROUTES entry, with the human access token. No service token is read or accepted here, so a missing or
 * expired human token fails closed (401, "sign in again") before any request is sent.
 */
export async function hubWrite<T>(
  opts: HubWriteOptions,
  path: string,
  body: Record<string, unknown> = {},
): Promise<HubWriteResult<T>> {
  const method = opts.method ?? 'POST';
  const route = matchHubRoute(method, path, body);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!route || route.auth !== 'human-only') return { ok: false, status: 0, notice: NOT_ROUTED };
  const humanToken = (opts.humanToken ?? '').trim();
  if (!humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  const baseUrl = (opts.baseUrl ?? process.env.CONTROL_API_URL ?? '').replace(/\/+$/, '');
  if (!baseUrl) return { ok: false, status: 0, notice: NOT_CONFIGURED };
  const reqInit: RequestInit =
    method === 'DELETE'
      ? {
          method,
          headers: {
            authorization: `Bearer ${humanToken}`,
            accept: 'application/json',
          },
        }
      : {
          method,
          headers: {
            authorization: `Bearer ${humanToken}`,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        };
  const out = await call(
    opts.fetchImpl ?? fetch,
    `${baseUrl}${path}`,
    reqInit,
    opts.timeoutMs ?? 30_000,
  );
  if (!out)
    return {
      ok: false,
      status: 0,
      notice:
        'The Control API did not answer; nothing was recorded by Pulse. Check the request before retrying.',
    };
  const { res, body: resBody } = out;
  const obj = objectBody(resBody);
  if (!res.ok) {
    const { error, ...details } = obj ?? {};
    const err = obj as { error?: unknown; reason?: unknown } | null;
    const notice =
      res.status === 401 || res.status === 403
        ? humanNotice(res.status, err)
        : `The Control API returned ${res.status}${typeof error === 'string' ? `: ${error.slice(0, 300)}` : ''}.`;
    return {
      ok: false,
      status: res.status,
      notice,
      ...(typeof error === 'string' ? { error: error.slice(0, 300) } : {}),
      ...(Object.keys(details).length ? { details } : {}),
    };
  }
  if (resBody === null)
    return { ok: false, status: 502, notice: 'The Control API answered without JSON.' };
  return { ok: true, data: resBody as T };
}

export type HubClient = ReturnType<typeof hubClient>;

/** Hours since an ISO timestamp, for "age" columns; null when unknown. */
export function ageHours(iso: string | null | undefined, now = Date.now()): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, (now - t) / 3_600_000) : null;
}

export function formatAge(hours: number | null | undefined): string {
  if (hours === null || hours === undefined || !Number.isFinite(hours)) return '—';
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} d`;
}

export function formatUsd(n: number | null | undefined): string {
  return typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(2)}` : '—';
}
