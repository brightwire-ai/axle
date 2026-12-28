import {
  type AssistantProviderId,
  AUTH_CODE_RE,
  assistantModelAuthRows,
  type CodingRouteView,
  type ConnectPreflightView,
  codingRouteView,
  connectPreflightView,
  directiveView,
  effectiveFallbackChain,
  type GatewayProviderId,
  gatewayModelAuthRows,
  HUB_ASSISTANT_SLUG,
  isHubAssistantSlug,
  type ModelAuthBuild,
  type ModelAuthDirectiveType,
  type ModelAuthDirectiveView,
  type ModelAuthRow,
  type ModelAuthTenant,
  modelAuthRows,
  normalizeAssistantFailoverOrder,
  normalizeGatewayFailoverOrder,
  normalizeGatewayProvider,
  roleModelsView,
  type SeatSummary,
  seatSummary,
  validateAssistantFailoverOrder,
  validateGatewayFailoverOrder,
} from '@/lib/model-auth';
import {
  HUMAN_REQUIRED,
  type HubClientOptions,
  type HubResult,
  type HubWriteOptions,
  type HubWriteResult,
  hubClient,
  hubWrite,
  SLUG_RE,
} from './control-api';

/**
 * Model sign-ins on hub Pulse (MS03). Reads: `GET /api/fleet/model-auth` and `GET /api/tenants/:slug/model-auth`
 * (human-only). Writes: model-auth directives, one-time code exchange, and hub-assistant failover order, as the
 * signed-in hub admin, through hubWrite. Server-only callers (pages and route handlers): the client gets rows and
 * views, no token.
 */

export interface ModelAuthModel {
  rows: HubResult<ModelAuthRow[]>;
  /** Tenants whose last report is older than the Control API's stale window. */
  staleTenants: string[];
}

export interface GatewayTargetGroup {
  slug: string;
  rows: ModelAuthRow[];
  failoverOrder: GatewayProviderId[];
  chain: string[];
  /** Which seats take the subscription default and which keep their own policy; null when not reported. */
  seats?: SeatSummary | null;
  /** Coding-job billing route for this gateway; null when the Control API did not report one. */
  codingRoute?: CodingRouteView | null;
  /** Saved per-role subscription refs. A missing role inherits. */
  roleModels?: Record<string, string>;
  /** Roles whose saved pin is not currently offered by this gateway. */
  unavailableRoleModels?: string[];
  /** False when the gateway does not report which subscriptions it can serve (an older sidecar). */
  reportsCapabilities?: boolean;
}

export interface UnifiedModelsPageData {
  /** Refusal / upstream error when the fleet read failed (e.g. viewer 403). */
  error: Extract<HubResult<ModelAuthRow[]>, { ok: false }> | null;
  assistantRows: ModelAuthRow[];
  assistantFailoverOrder: AssistantProviderId[];
  hubRows: ModelAuthRow[];
  hubFailoverOrder?: GatewayProviderId[];
  hubChain?: string[];
  hubSeats?: SeatSummary | null;
  hubCodingRoute?: CodingRouteView | null;
  hubRoleModels?: Record<string, string>;
  hubUnavailableRoleModels?: string[];
  spokeRows: ModelAuthRow[];
  spokeGroups?: GatewayTargetGroup[];
  hubSlug: string;
  /** True when this is the redacted overview (a viewer, or an admin without a usable hub sign-in). */
  readOnly?: boolean;
}

const asTenants = (data: unknown): ModelAuthTenant[] | null => {
  const list = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { tenants?: unknown }).tenants)
      ? (data as { tenants: unknown[] }).tenants
      : null;
  return list
    ? (list.filter(
        (t) => t && typeof t === 'object' && typeof (t as { slug?: unknown }).slug === 'string',
      ) as ModelAuthTenant[])
    : null;
};

/** Viewers (and admins without a usable hub sign-in) see this instead of the table: the Control API serves admins only. */
export const HUB_ADMINS_ONLY = 'Model sign-ins are visible to hub admins only.';

function modelOf(result: HubResult<unknown>, includeEmail: boolean, now: number): ModelAuthModel {
  if (!result.ok && result.status === 403)
    return {
      rows: { ok: false, status: 403, notice: `${HUB_ADMINS_ONLY} ${result.notice}` },
      staleTenants: [],
    };
  if (!result.ok) {
    // 404: a Control API without the model-auth routes yet, or a tenant that never reported.
    const notice =
      result.status === 404
        ? 'No model sign-in status has been reported yet (or this Control API does not serve it yet).'
        : result.notice;
    return { rows: { ok: false, status: result.status, notice }, staleTenants: [] };
  }
  const tenants = asTenants(result.data);
  if (!tenants)
    return {
      rows: {
        ok: false,
        status: 502,
        notice: 'Not available: the model sign-in answer was malformed.',
      },
      staleTenants: [],
    };
  return {
    rows: { ok: true, data: modelAuthRows(tenants, { includeEmail, now }) },
    staleTenants: tenants.filter((t) => t.stale).map((t) => t.slug),
  };
}

const adminsOnly = (): ModelAuthModel => ({
  rows: { ok: false, status: 403, notice: HUB_ADMINS_ONLY },
  staleTenants: [],
});

/** `includeEmail` is the caller's hub-admin flag; without it (or without the admin's token) nothing is read. */
export async function loadFleetModelAuth(
  opts: HubClientOptions & { includeEmail: boolean; now?: number },
): Promise<ModelAuthModel> {
  if (!opts.includeEmail || !opts.humanToken) return adminsOnly();
  const result = await hubClient(opts).read<unknown>('/api/fleet/model-auth', {
    scope: 'fleet:read',
  });
  return modelOf(result, opts.includeEmail, opts.now ?? Date.now());
}

/**
 * Unified `/models` loader, partitioning rows into Hub Admin Assistant (`#hub-assistant`), Hub Agents (`#hub`), and
 * Spokes (`#spokes`). Every gateway target (`hub` and every spoke) renders all four model providers from the shared
 * provider registry, never silently hiding an unavailable provider. A hub admin with a usable hub
 * sign-in reads fleet model-auth and the `hub-assistant` preferences/status with their own token. Everyone else
 * reads the redacted overview with the Pulse service token: states, expiry, cooldown, default model,
 * served families and seat policies; no account, quota or model list, and `readOnly` is set.
 */
export async function loadUnifiedModels(
  opts: HubClientOptions & { includeEmail: boolean; hubSlug?: string; now?: number },
): Promise<UnifiedModelsPageData> {
  const now = opts.now ?? Date.now();
  const hubSlug = opts.hubSlug ?? 'hub';
  const readOnly = !opts.includeEmail || !opts.humanToken;
  const includeEmail = !readOnly;
  const none = (
    error: Extract<HubResult<ModelAuthRow[]>, { ok: false }>,
  ): UnifiedModelsPageData => ({
    error,
    assistantRows: [],
    assistantFailoverOrder: normalizeAssistantFailoverOrder(null),
    hubRows: [],
    spokeRows: [],
    hubSlug,
  });
  // The overview is a service read: never send a human token on this path.
  const client = hubClient(readOnly ? { ...opts, humanToken: null } : opts);
  const [fleetRes, assistantRes] = readOnly
    ? [
        await client.read<unknown>('/api/fleet/model-auth/overview', { scope: 'fleet:read' }),
        { ok: false, status: 0, notice: '' } as HubResult<ModelAuthTenant>,
      ]
    : await Promise.all([
        client.read<unknown>('/api/fleet/model-auth', { scope: 'fleet:read' }),
        client.read<ModelAuthTenant>(`/api/tenants/${HUB_ASSISTANT_SLUG}/model-auth`, {
          scope: 'telemetry:read',
        }),
      ]);
  if (readOnly && !fleetRes.ok) return none({ ok: false, status: 403, notice: HUB_ADMINS_ONLY });
  const fleetModel = modelOf(fleetRes, includeEmail, now);
  if (!fleetModel.rows.ok) return none(fleetModel.rows);
  const fleetTenants = asTenants(fleetRes.ok ? fleetRes.data : null) ?? [];
  const assistantTenant = assistantRes.ok
    ? assistantRes.data
    : (fleetTenants.find((t) => isHubAssistantSlug(t.slug)) ?? null);
  const { rows: assistantRows, failoverOrder: assistantFailoverOrder } = assistantModelAuthRows(
    assistantTenant,
    { includeEmail, now },
  );
  const hubTenant = fleetTenants.find((t) => t.slug === hubSlug) ?? null;
  const hubRows = gatewayModelAuthRows(hubTenant, { slug: hubSlug, hubSlug, includeEmail, now });
  const hubFailoverOrder = normalizeGatewayFailoverOrder(hubTenant?.failoverOrder);
  const hubChain = effectiveFallbackChain(hubTenant);
  const spokeSlugs = [
    ...new Set(
      fleetTenants.map((t) => t.slug).filter((s) => !isHubAssistantSlug(s) && s !== hubSlug),
    ),
  ].sort();
  const spokeGroups: GatewayTargetGroup[] = spokeSlugs.map((slug) => {
    const tenant = fleetTenants.find((t) => t.slug === slug) ?? null;
    return {
      slug,
      rows: gatewayModelAuthRows(tenant, { slug, hubSlug, includeEmail, now }),
      failoverOrder: normalizeGatewayFailoverOrder(tenant?.failoverOrder),
      chain: effectiveFallbackChain(tenant),
      seats: seatSummary(tenant),
      codingRoute: codingRouteView(tenant?.codingRoute),
      roleModels: roleModelsView(tenant?.roleModels),
      unavailableRoleModels: Array.isArray(tenant?.unavailableRoleModels)
        ? tenant.unavailableRoleModels.filter((role) => typeof role === 'string')
        : [],
      reportsCapabilities: Array.isArray(tenant?.capabilities),
    };
  });
  const spokeRows = spokeGroups.flatMap((g) => g.rows);
  return {
    error: null,
    assistantRows,
    assistantFailoverOrder,
    hubRows,
    hubFailoverOrder,
    hubChain,
    hubSeats: seatSummary(hubTenant),
    hubCodingRoute: codingRouteView(hubTenant?.codingRoute),
    hubRoleModels: roleModelsView(hubTenant?.roleModels),
    hubUnavailableRoleModels: Array.isArray(hubTenant?.unavailableRoleModels)
      ? hubTenant.unavailableRoleModels.filter((role) => typeof role === 'string')
      : [],
    spokeRows,
    spokeGroups,
    hubSlug,
    ...(readOnly ? { readOnly: true } : {}),
  };
}

// ---- Connect a never-connected subscription ----

export type ConnectPreflightResult =
  | { ok: true; data: ConnectPreflightView }
  | { ok: false; status: number; notice: string };

/**
 * The preflight a hub admin reads before asking a subscription owner to authorize: whether the gateway serves the
 * family, the spoke's live egress to the provider hosts, what the fleet allowlist lacks, and the seats that would
 * take the default. Read with the admin's own token.
 */
export async function readConnectPreflight(
  opts: HubClientOptions,
  slug: string,
  family: unknown,
): Promise<ConnectPreflightResult> {
  const kind = normalizeGatewayProvider(typeof family === 'string' ? family : null);
  if (!SLUG_RE.test(slug) || isHubAssistantSlug(slug) || !kind)
    return { ok: false, status: 404, notice: 'Unknown tenant or provider.' };
  if (!opts.humanToken) return { ok: false, status: 401, notice: HUMAN_REQUIRED };
  const r = await hubClient(opts).read<unknown>(
    `/api/tenants/${slug}/model-auth/connect?family=${kind}`,
    { scope: 'telemetry:read' },
  );
  if (!r.ok) return r;
  const view = connectPreflightView(r.data);
  return view
    ? { ok: true, data: view }
    : { ok: false, status: 502, notice: 'Not available: the connect preflight was malformed.' };
}

export interface SubscriptionEgressSaved {
  merged: boolean;
  reason: string | null;
  path: string | null;
  added: string[];
  pr: { number: number; url: string } | null;
}

export type SubscriptionEgressResult =
  | { ok: true; data: SubscriptionEgressSaved }
  | { ok: false; status: number; notice: string };

const HOST_PATTERN_RE = /^[a-z0-9.-]{1,253}$/;
const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;

/**
 * The scoped fleet change the admin approves in the Connect dialog: one pull request that adds only this family's
 * subscription host class to the spoke's egress allowlist, merged by the Control API once its checks are green. As
 * the signed-in hub admin; the wait for the checks is long.
 */
export async function saveSubscriptionEgress(
  opts: HubWriteOptions,
  slug: string,
  family: unknown,
): Promise<SubscriptionEgressResult> {
  const kind = normalizeGatewayProvider(typeof family === 'string' ? family : null);
  if (!SLUG_RE.test(slug) || isHubAssistantSlug(slug) || !kind)
    return { ok: false, status: 404, notice: 'Unknown tenant or provider.' };
  const r = await hubWrite<Record<string, unknown>>(
    { ...opts, timeoutMs: opts.timeoutMs ?? 330_000 },
    `/api/tenants/${slug}/model-auth/egress`,
    { family: kind },
  );
  if (!r.ok) {
    if (r.status === 409 && /already lists/.test(r.error ?? ''))
      return {
        ok: false,
        status: 409,
        notice:
          'The fleet allowlist already lists these hosts. The change has not reached the spoke yet; recheck after its next sync.',
      };
    if (r.status === 503 || r.status === 404)
      return {
        ok: false,
        status: 409,
        notice: 'Fleet changes from Hub Pulse are not configured for this deployment.',
      };
    return {
      ok: false,
      status: r.status,
      notice: r.error && r.status === 409 ? r.error : r.notice,
    };
  }
  const d = r.data;
  const pr = d.pr && typeof d.pr === 'object' ? (d.pr as Record<string, unknown>) : null;
  const url = typeof pr?.url === 'string' && PR_URL_RE.test(pr.url) ? pr.url : null;
  return {
    ok: true,
    data: {
      merged: d.merged === true,
      reason: typeof d.reason === 'string' ? d.reason.slice(0, 300) : null,
      path: typeof d.path === 'string' ? d.path.slice(0, 200) : null,
      added: (Array.isArray(d.added) ? d.added : [])
        .filter((h): h is string => typeof h === 'string' && HOST_PATTERN_RE.test(h))
        .slice(0, 16),
      pr: url && typeof pr?.number === 'number' ? { number: pr.number, url } : null,
    },
  };
}

export interface ProviderPluginSaved {
  merged: boolean;
  reason: string | null;
  path: string | null;
  added: string[];
  pr: { number: number; url: string } | null;
}

export type ProviderPluginResult =
  | { ok: true; data: ProviderPluginSaved }
  | { ok: false; status: number; notice: string };

/**
 * Scoped fleet change that enables one bundled OpenClaw gateway provider plugin (`openai` | `xai`) in the
 * target's values file (`spokes/<slug>/values.yaml` or `hub/agents-values.yaml`), merged once fleet checks pass.
 */
export async function saveProviderPlugin(
  opts: HubWriteOptions,
  slug: string,
  family: unknown,
): Promise<ProviderPluginResult> {
  const kind = normalizeGatewayProvider(typeof family === 'string' ? family : null);
  if (!SLUG_RE.test(slug) || isHubAssistantSlug(slug) || !kind)
    return { ok: false, status: 404, notice: 'Unknown tenant or gateway provider.' };
  const r = await hubWrite<Record<string, unknown>>(
    { ...opts, timeoutMs: opts.timeoutMs ?? 330_000 },
    `/api/tenants/${slug}/model-auth/plugin`,
    { family: kind },
  );
  if (!r.ok) {
    if (r.status === 409 && /already enables/.test(r.error ?? ''))
      return {
        ok: false,
        status: 409,
        notice:
          'The fleet values file already enables this provider plugin. The change has not rolled out to the gateway yet; recheck after its next sync.',
      };
    if (r.status === 503 || r.status === 404)
      return {
        ok: false,
        status: 409,
        notice: 'Fleet changes from Hub Pulse are not configured for this deployment.',
      };
    return {
      ok: false,
      status: r.status,
      notice: r.error && r.status === 409 ? r.error : r.notice,
    };
  }
  const d = r.data;
  const pr = d.pr && typeof d.pr === 'object' ? (d.pr as Record<string, unknown>) : null;
  const url = typeof pr?.url === 'string' && PR_URL_RE.test(pr.url) ? pr.url : null;
  return {
    ok: true,
    data: {
      merged: d.merged === true,
      reason: typeof d.reason === 'string' ? d.reason.slice(0, 300) : null,
      path: typeof d.path === 'string' ? d.path.slice(0, 200) : null,
      added: (Array.isArray(d.added) ? d.added : [])
        .filter((h): h is string => typeof h === 'string' && /^[a-z0-9-]+$/.test(h))
        .slice(0, 8),
      pr: url && typeof pr?.number === 'number' ? { number: pr.number, url } : null,
    },
  };
}

/**
 * The raw tenant model-auth answer (contract model-auth v1), for views that need more than the MS03 rows (the
 * subscription waterfall on the cost pages). Admins only, like every model-auth read.
 */
export async function readTenantModelAuth(
  slug: string,
  opts: HubClientOptions & { includeEmail: boolean },
): Promise<HubResult<ModelAuthTenant>> {
  if (!SLUG_RE.test(slug))
    return { ok: false, status: 404, notice: 'Not available: unknown tenant.' };
  if (!opts.includeEmail || !opts.humanToken)
    return { ok: false, status: 403, notice: HUB_ADMINS_ONLY };
  return hubClient(opts).read<ModelAuthTenant>(`/api/tenants/${slug}/model-auth`, {
    scope: 'telemetry:read',
  });
}

export async function loadTenantModelAuth(
  slug: string,
  opts: HubClientOptions & { includeEmail: boolean; hubSlug?: string; now?: number },
): Promise<ModelAuthModel> {
  const now = opts.now ?? Date.now();
  const result = await readTenantModelAuth(slug, opts);
  if (!result.ok) return modelOf(result, opts.includeEmail, now);
  if (isHubAssistantSlug(slug)) {
    const { rows } = assistantModelAuthRows(result.data, { includeEmail: opts.includeEmail, now });
    return {
      rows: { ok: true, data: rows },
      staleTenants: result.data.stale ? [slug] : [],
    };
  }
  return {
    rows: {
      ok: true,
      data: gatewayModelAuthRows(result.data, {
        slug,
        hubSlug: opts.hubSlug,
        includeEmail: opts.includeEmail,
        now,
      }),
    },
    staleTenants: result.data.stale ? [slug] : [],
  };
}

export {
  buildModelAuthDirective,
  type ModelAuthActionInput,
  type ModelAuthBuild,
} from '@/lib/model-auth';

const VERB: Record<ModelAuthDirectiveType, string> = {
  'model-auth-login': 'Pulse sign-in',
  'model-auth-logout': 'Pulse sign-out',
  'model-auth-refresh': 'Pulse status refresh',
  'model-auth-clear-cooldown': 'Pulse clear cooldown',
};

/** `Pulse sign-in by casey@example.com` (the Control API also records the human actor itself). */
export function directiveReason(
  type: ModelAuthDirectiveType,
  email: string | null | undefined,
): string {
  const who =
    typeof email === 'string' && email.trim() ? email.trim().slice(0, 200) : 'a hub admin';
  return `${VERB[type]} by ${who}`;
}

export type ModelAuthActionResult =
  | { ok: true; data: ModelAuthDirectiveView }
  | { ok: false; status: number; notice: string };

export type ModelAuthCodeResult =
  | { ok: true; data: { accepted: true } }
  | { ok: false; status: number; notice: string };

export type ModelAuthFailoverResult =
  | {
      ok: true;
      data: {
        slug: string;
        failoverOrder: AssistantProviderId[];
        defaultModels: Record<string, string>;
      };
    }
  | { ok: false; status: number; notice: string };

function actionNotice(
  r: Extract<HubWriteResult<unknown> | HubResult<unknown>, { ok: false }>,
  what: 'start' | 'read',
): string {
  if (r.status === 409)
    return 'Another model sign-in action is already running for this tenant. Wait for it to finish, then try again.';
  if (r.status === 404)
    return what === 'start'
      ? 'The Control API does not know this tenant, or does not serve model sign-ins yet (404).'
      : 'This sign-in is no longer known to the Control API (404).';
  return r.notice;
}

export async function startModelAuthDirective(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  slug: string,
  build: Extract<ModelAuthBuild, { ok: true }>,
  actorEmail: string | null | undefined,
): Promise<ModelAuthActionResult> {
  if (!SLUG_RE.test(slug)) return { ok: false, status: 404, notice: 'Unknown tenant.' };
  const r = await hubWrite<unknown>(opts, `/api/tenants/${slug}/directives`, {
    type: build.type,
    reason: directiveReason(build.type, actorEmail),
    params: build.params,
  });
  if (!r.ok) return { ok: false, status: r.status, notice: actionNotice(r, 'start') };
  const view = directiveView(r.data);
  return view
    ? { ok: true, data: view }
    : {
        ok: false,
        status: 502,
        notice: 'The Control API answered with something other than a model sign-in directive.',
      };
}

export const DIRECTIVE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export async function readModelAuthDirective(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  slug: string,
  id: string,
): Promise<ModelAuthActionResult> {
  if (!SLUG_RE.test(slug) || !DIRECTIVE_ID_RE.test(id))
    return { ok: false, status: 404, notice: 'Unknown sign-in.' };
  const r = await hubClient({
    baseUrl: opts.baseUrl,
    fetchImpl: opts.fetchImpl,
    humanToken: opts.humanToken,
    token: '',
  }).read<unknown>(`/api/tenants/${slug}/directives/${id}`);
  if (!r.ok) return { ok: false, status: r.status, notice: actionNotice(r, 'read') };
  const view = directiveView(r.data);
  // Any other directive type is not Pulse's to show.
  return view
    ? { ok: true, data: view }
    : { ok: false, status: 404, notice: 'This is not a model sign-in directive.' };
}

export async function cancelModelAuthDirective(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  slug: string,
  id: string,
): Promise<ModelAuthActionResult> {
  if (!SLUG_RE.test(slug) || !DIRECTIVE_ID_RE.test(id))
    return { ok: false, status: 404, notice: 'Unknown sign-in.' };
  const r = await hubWrite<unknown>(opts, `/api/tenants/${slug}/directives/${id}/cancel`, {});
  if (!r.ok)
    return {
      ok: false,
      status: r.status,
      notice: r.status === 409 ? 'This sign-in had already finished.' : actionNotice(r, 'read'),
    };
  const view = directiveView(r.data);
  return view
    ? { ok: true, data: view }
    : { ok: false, status: 404, notice: 'This is not a model sign-in directive.' };
}

/**
 * Submit a one-time OAuth confirmation code for a running `hub-assistant` directive (Claude Code code-paste flow).
 * The code is forwarded directly to the Control API single-read slot and never echoed or logged.
 */
export async function submitModelAuthCode(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  slug: string,
  id: string,
  rawCode: unknown,
): Promise<ModelAuthCodeResult> {
  if (!SLUG_RE.test(slug) || !DIRECTIVE_ID_RE.test(id))
    return { ok: false, status: 404, notice: 'Unknown sign-in.' };
  if (!isHubAssistantSlug(slug))
    return { ok: false, status: 400, notice: 'Code submission is restricted to hub-assistant.' };
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!AUTH_CODE_RE.test(code))
    return {
      ok: false,
      status: 400,
      notice: 'Confirmation code must be 4–256 non-whitespace characters.',
    };
  const r = await hubWrite<unknown>(opts, `/api/tenants/${slug}/directives/${id}/code`, { code });
  if (!r.ok) {
    return {
      ok: false,
      status: r.status,
      notice:
        r.status === 409
          ? 'This sign-in is not waiting for a confirmation code yet (or has already finished).'
          : actionNotice(r, 'read'),
    };
  }
  return { ok: true, data: { accepted: true } };
}

/** Persist the Hub Admin Assistant failover priority order via `PUT /api/tenants/hub-assistant/model-auth/failover`. */
export async function saveAssistantFailover(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  rawOrder: unknown,
): Promise<ModelAuthFailoverResult> {
  const failoverOrder = validateAssistantFailoverOrder(rawOrder);
  if (!failoverOrder) {
    return {
      ok: false,
      status: 400,
      notice:
        'failoverOrder must be a non-empty unique list of cursor, claude, codex, antigravity.',
    };
  }
  const r = await hubWrite<{
    slug?: string;
    failoverOrder?: unknown;
    defaultModels?: Record<string, string>;
  }>({ ...opts, method: 'PUT' }, `/api/tenants/${HUB_ASSISTANT_SLUG}/model-auth/failover`, {
    failoverOrder,
  });
  if (!r.ok) return { ok: false, status: r.status, notice: actionNotice(r, 'start') };
  const savedOrder = validateAssistantFailoverOrder(r.data?.failoverOrder) ?? failoverOrder;
  const defaultModels =
    r.data?.defaultModels &&
    typeof r.data.defaultModels === 'object' &&
    !Array.isArray(r.data.defaultModels)
      ? r.data.defaultModels
      : {};
  return {
    ok: true,
    data: {
      slug: HUB_ASSISTANT_SLUG,
      failoverOrder: savedOrder,
      defaultModels,
    },
  };
}

export type GatewayFailoverResult =
  | {
      ok: true;
      data: {
        slug: string;
        failoverOrder: GatewayProviderId[];
        refreshed: boolean;
      };
    }
  | { ok: false; status: number; notice: string };

/** Persist a gateway target's (`hub` or spoke) failover priority order (`['xai', 'openai']` or `['openai', 'xai']`). */
export async function saveGatewayFailover(
  opts: { humanToken: string | null | undefined; baseUrl?: string; fetchImpl?: typeof fetch },
  slug: string,
  rawOrder: unknown,
): Promise<GatewayFailoverResult> {
  if (!SLUG_RE.test(slug) || isHubAssistantSlug(slug)) {
    return { ok: false, status: 404, notice: 'Unknown tenant.' };
  }
  const failoverOrder = validateGatewayFailoverOrder(rawOrder);
  if (!failoverOrder) {
    return {
      ok: false,
      status: 400,
      notice: 'failoverOrder must be a non-empty unique list of xai, openai.',
    };
  }
  const r = await hubWrite<{
    slug?: string;
    failoverOrder?: unknown;
    refreshed?: boolean;
  }>({ ...opts, method: 'PUT' }, `/api/tenants/${slug}/model-auth/failover`, {
    failoverOrder,
  });
  if (!r.ok) return { ok: false, status: r.status, notice: actionNotice(r, 'start') };
  const savedOrder = validateGatewayFailoverOrder(r.data?.failoverOrder) ?? failoverOrder;
  return {
    ok: true,
    data: {
      slug,
      failoverOrder: savedOrder,
      refreshed: r.data?.refreshed === true,
    },
  };
}
