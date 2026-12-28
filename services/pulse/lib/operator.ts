/**
 * Hub-admin operator sign-in (MS11). The Control API's `tenants.pulse_render` tool (services/control-api/src/
 * pulserender.js) mints a one-time ticket for a hub-realm hub admin and has the tenant gateway's headless browser load
 * `/auth/operator?ticket=…&next=<path>` on this Pulse. The `axle-operator` Credentials provider consumes the ticket
 * through `POST /api/tenants/<slug>/pulse/operator-tickets/consume` with this Pulse's own Control API token
 * (CONTROL_API_TOKEN: the tenant token on a spoke, the hub-agent `pulse` viewer token on the hub) and signs in a
 * viewer-only session that lasts 15 minutes.
 *
 * Read-only by construction:
 *   - the user carries `roles: ["pulse-viewer"]` and `operator: true`; isAdmin() is false for an operator, so
 *     requireRole("admin") and every isAdmin() gate refuse it;
 *   - the middleware refuses every non-GET request of an operator session (POST reads excepted: dataset queries and the
 *     kiosk bridge), so no write route, server action or email-based approval can run through this path;
 *   - the session holds no Keycloak token (`hub` is never set), so hub human-only Control API writes fail closed.
 *
 * The provider is registered only when the Control API is configured (CONTROL_API_URL and CONTROL_API_TOKEN).
 * The consume call is not on lib/hub/control-api.ts HUB_ROUTES: that client has no service-token write path by design,
 * and the consume is part of sign-in, not a page read; this module is its only caller.
 */

export const OPERATOR_PROVIDER_ID = 'axle-operator';
export const OPERATOR_NAME = 'Brightwire hub admin';
export const OPERATOR_SESSION_SECONDS = 15 * 60;
export const OPERATOR_BANNER = 'Viewing as Brightwire hub admin (read-only)';
export const VIEWER_ONLY_BANNER = 'Dashboard render preview (read-only)';
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

export interface OperatorUser {
  id: string;
  email: string;
  name: string;
  roles: string[];
  operator: true;
  viewerOnly?: boolean;
  allowedPath?: string;
  scope?: string;
}

export interface OperatorScope {
  viewerOnly?: boolean;
  allowedPath?: string;
}

export interface OperatorDeps {
  baseUrl?: string;
  token?: string;
  slug?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DASHBOARD_SCOPED_PATH_RE =
  /^\/dashboards\/(?:preview(?:\/[a-z0-9][a-z0-9-]{0,63})?|[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63})$/;

/**
 * True only for a clean, normalized Pulse dashboard pathname (`/dashboards/<section>/<id>` or
 * `/dashboards/preview`). Rejects `/admin`, traversal, percent-encoding, query strings, and other routes.
 */
export function isDashboardScopedPath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return false;
  if (
    raw.includes('..') ||
    raw.includes('//') ||
    raw.includes('\\') ||
    raw.includes('?') ||
    raw.includes('#') ||
    raw.includes('%') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    return false;
  }
  return DASHBOARD_SCOPED_PATH_RE.test(raw);
}

function deps(d: OperatorDeps = {}) {
  return {
    baseUrl: (d.baseUrl ?? process.env.CONTROL_API_URL ?? '').replace(/\/+$/, ''),
    token: (d.token ?? process.env.CONTROL_API_TOKEN ?? '').trim(),
    slug: d.slug ?? process.env.PULSE_TENANT_SLUG ?? '',
    fetchImpl: d.fetchImpl ?? fetch,
    timeoutMs: d.timeoutMs ?? 10_000,
  };
}

/** The provider exists only when this Pulse can call the Control API. */
export function operatorProviderEnabled(d: OperatorDeps = {}): boolean {
  const x = deps(d);
  return Boolean(x.baseUrl && x.token && x.slug);
}

/**
 * Where to go after sign-in: a same-origin path only. Absolute and protocol-relative URLs, backslashes, control
 * characters and the auth routes themselves fall back to "/".
 */
export function safeNextPath(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return '/';
  if (
    !raw.startsWith('/') ||
    raw.startsWith('//') ||
    raw.includes('\\') ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    /[\u0000-\u001f\u007f]/.test(raw)
  )
    return '/';
  let u: URL;
  try {
    u = new URL(raw, 'http://pulse.invalid');
  } catch {
    return '/';
  }
  if (u.origin !== 'http://pulse.invalid') return '/';
  if (u.pathname.startsWith('/auth/operator') || u.pathname.startsWith('/api/auth')) return '/';
  return `${u.pathname}${u.search}`;
}

/** authorize() of the `axle-operator` provider: consume the ticket, or null (Auth.js then refuses the sign-in). */
export async function authorizeOperator(
  credentials: Partial<Record<string, unknown>> | undefined,
  d: OperatorDeps = {},
): Promise<OperatorUser | null> {
  const ticket = typeof credentials?.ticket === 'string' ? credentials.ticket : '';
  if (!TICKET_RE.test(ticket)) return null;
  const x = deps(d);
  if (!x.baseUrl || !x.token || !x.slug) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), x.timeoutMs);
  try {
    const res = await x.fetchImpl(
      `${x.baseUrl}/api/tenants/${encodeURIComponent(x.slug)}/pulse/operator-tickets/consume`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${x.token}`,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ticket }),
        signal: ctrl.signal,
        cache: 'no-store',
      },
    );
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as {
      email?: unknown;
      role?: unknown;
      viewerOnly?: unknown;
      allowedPath?: unknown;
      scope?: unknown;
    } | null;
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    if (!email || body?.role !== 'viewer') return null;
    if (body.viewerOnly === true) {
      if (!isDashboardScopedPath(body.allowedPath)) return null;
      const scope =
        typeof body.scope === 'string' && body.scope.trim()
          ? body.scope.trim()
          : 'dashboard-render';
      return {
        id: `operator:${email}`,
        email,
        name: 'Dashboard renderer',
        roles: ['pulse-viewer'],
        operator: true,
        viewerOnly: true,
        allowedPath: body.allowedPath,
        scope,
      };
    }
    return {
      id: `operator:${email}`,
      email,
      name: OPERATOR_NAME,
      roles: ['pulse-viewer'],
      operator: true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** True for an operator user or token (session.user.operator / token.operator). */
export function isOperator(x: { operator?: unknown } | null | undefined): boolean {
  return x?.operator === true;
}

/** Methods an operator session may use; POST only on read endpoints that take a query body. */
const OPERATOR_READ_POSTS = [
  /^\/api\/datasets\/[^/]+\/query$/,
  /^\/kiosk-api\/[^/]+$/,
  /^\/api\/auth\/signout$/,
];
/** Scoped viewer-only dashboard render sessions never reach kiosk bridges; dataset queries and signout only. */
const VIEWER_ONLY_READ_POSTS = [/^\/api\/datasets\/[^/]+\/query$/, /^\/api\/auth\/signout$/];

export function operatorMayRequest(
  method: string,
  pathname: string,
  scope?: OperatorScope,
): boolean {
  const m = method.toUpperCase();
  if (scope?.viewerOnly === true || scope?.allowedPath !== undefined) {
    if (!isDashboardScopedPath(scope.allowedPath)) return false;
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') {
      return pathname === scope.allowedPath;
    }
    if (m === 'POST') {
      return VIEWER_ONLY_READ_POSTS.some((re) => re.test(pathname));
    }
    return false;
  }
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true;
  return m === 'POST' && OPERATOR_READ_POSTS.some((re) => re.test(pathname));
}
