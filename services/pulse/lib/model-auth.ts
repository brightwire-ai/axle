/**
 * Model sign-ins (subscription OAuth: ChatGPT/Codex device code, SuperGrok): the Control API status shape and the
 * pure view models for hub Pulse (MS03, `/models` and the tenant detail section) and spoke Pulse (MS04/MS04b, Admin ->
 * Status tile). Shared by server and client code, so nothing here reads a token or calls the Control API.
 *
 * Contract: model-auth v1 (Control API MS01). `GET /api/tenants/:slug/model-auth` -> ModelAuthTenant,
 * `GET /api/fleet/model-auth` -> {tenants: ModelAuthTenant[]}. Tokens never leave the gateway. Each spoke signs in
 * with its own account (MS04b), so the Control API returns the email to the tenant itself; Pulse shows it to that
 * spoke's pulse-admins and hub admins only (stripped for viewers).
 */

export type ModelAuthState = 'ok' | 'cooldown' | 'signin-required' | 'expiring' | 'unknown';
export const MODEL_AUTH_STATES: readonly ModelAuthState[] = [
  'ok',
  'cooldown',
  'signin-required',
  'expiring',
  'unknown',
];

/** Model-auth directive types Pulse may send; every other directive type stays unrouted from hub Pulse. */
export const MODEL_AUTH_DIRECTIVE_TYPES = [
  'model-auth-login',
  'model-auth-logout',
  'model-auth-refresh',
  'model-auth-clear-cooldown',
] as const;
export type ModelAuthDirectiveType = (typeof MODEL_AUTH_DIRECTIVE_TYPES)[number];
export const isModelAuthDirectiveType = (t: unknown): t is ModelAuthDirectiveType =>
  typeof t === 'string' && (MODEL_AUTH_DIRECTIVE_TYPES as readonly string[]).includes(t);

import {
  ASSISTANT_UNAVAILABLE_PROVIDERS,
  type AssistantProviderId,
  GATEWAY_DISPLAY_PROVIDERS,
  type GatewayProviderId,
  type ModelAuthProviderKind,
  REGISTRY_ALL_PROVIDER_KINDS,
  REGISTRY_ASSISTANT_PROVIDERS,
  REGISTRY_AUTH_CHOICES,
  REGISTRY_GATEWAY_PROVIDERS,
  REGISTRY_PROVIDER_LABELS,
  REGISTRY_SPOKE_PROVIDER_KINDS,
  REGISTRY_SPOKE_PROVIDER_NAMES,
  REGISTRY_VERIFICATION_HOSTS,
} from './model-providers';

export {
  ASSISTANT_UNAVAILABLE_PROVIDERS,
  type AssistantProviderId,
  GATEWAY_DISPLAY_PROVIDERS,
  type GatewayProviderId,
  type ModelAuthProviderKind,
};

export const HUB_ASSISTANT_SLUG = 'hub-assistant';
export const isHubAssistantSlug = (slug: string | null | undefined): boolean =>
  slug === HUB_ASSISTANT_SLUG;

export const ASSISTANT_PROVIDERS: readonly AssistantProviderId[] = REGISTRY_ASSISTANT_PROVIDERS;
export const DEFAULT_ASSISTANT_FAILOVER_ORDER: readonly AssistantProviderId[] =
  REGISTRY_ASSISTANT_PROVIDERS;
export const GATEWAY_PROVIDERS: readonly GatewayProviderId[] = REGISTRY_GATEWAY_PROVIDERS;
export const DEFAULT_GATEWAY_FAILOVER_ORDER: readonly GatewayProviderId[] =
  REGISTRY_GATEWAY_PROVIDERS;
export const ASSISTANT_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are intentionally rejected in one-time codes
export const AUTH_CODE_RE = /^[^\s\u0000-\u001f\u007f]{4,256}$/;

/** Contract agentId pattern (Control API validates it again). Logout may also use `*` (every agent). */
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Saved profile ids (`openai:ada@example.com`, `openai-codex:…`, `xai:…`, `cursor:…`, `claude:…`, `antigravity:…`). Same shape as the Control API. */
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}:[A-Za-z0-9._%+@-]{1,200}$/;
const MAX_LOGOUT_PROFILES = 16;

/** Sign-in providers Pulse supports from the browser, with their model-auth authChoice string. */
export const ALL_PROVIDER_KINDS: readonly ModelAuthProviderKind[] = REGISTRY_ALL_PROVIDER_KINDS;
export const AUTH_CHOICES: Record<ModelAuthProviderKind, string> = REGISTRY_AUTH_CHOICES;
const PROVIDER_LABELS: Record<ModelAuthProviderKind, string> = REGISTRY_PROVIDER_LABELS;

export interface ModelAuthHealth {
  cooldownUntil?: number | string | null;
  disabledUntil?: number | string | null;
  disabledReason?: string | null;
}

/**
 * A picker model list (C90.1): the ids the signed-in subscription exposes (`models`) or the ids the running gateway
 * image serves (`gatewayModels`); `{error}` when the sidecar could not read it.
 */
export interface ModelAuthModelList {
  ids?: string[] | null;
  readAt?: string | null;
  error?: string | null;
}

export interface ModelAuthProviderStatus {
  provider: string;
  status?: string | null;
  /** Subscription default-model picker inputs (C90.1); present only while the subscription is signed in. */
  models?: ModelAuthModelList | null;
  gatewayModels?: ModelAuthModelList | null;
  defaultModel?: string | null;
  priority?: number | null;
  /** Derived by the Control API; Pulse derives it again when absent or unknown. */
  state?: string | null;
  reasonCode?: string | null;
  expiresAt?: number | string | null;
  cooldownUntil?: number | string | null;
  health?: ModelAuthHealth | null;
  accountEmail?: string | null;
  quota?: Record<string, string | number | boolean> | null;
  usage?: {
    plan?: string | null;
    windows?: unknown[] | null;
    tokensByAgent?:
      | { agentId?: string; prompt?: number; completion?: number; total?: number }[]
      | null;
    fallbacks?: number | null;
    exhausted?: boolean | null;
  } | null;
}

export interface ModelAuthAgent {
  agentId: string;
  chain?: string[] | null;
  providers: ModelAuthProviderStatus[];
}

/** One subscription family the gateway image can serve, with the sidecar's egress probe. */
export interface ModelAuthCapability {
  family: string;
  egress?: {
    checkedAt?: string | null;
    hosts?: { host: string; ok: boolean; reason?: string | null }[] | null;
  } | null;
}

/** One seat's model policy as the chain reconciler reports it. */
export interface ModelAuthSeat {
  agentId: string;
  policy: string;
  model?: string | null;
}

export interface ModelAuthTenant {
  slug: string;
  reportedAt: string | null;
  stale: boolean;
  agents: ModelAuthAgent[];
  lastDirective?: unknown;
  transport?: 'pull' | 'k8s';
  failoverOrder?: string[];
  defaultModels?: Record<string, string>;
  /** Null or absent: the gateway sidecar does not report it (an older sidecar). */
  capabilities?: ModelAuthCapability[] | null;
  seats?: ModelAuthSeat[] | null;
  /** `hub`: only Hub Pulse may change this spoke's subscriptions; its own Pulse is read-only. */
  management?: 'hub' | 'spoke';
  /** How a coding job on this gateway is billed. Absent on an older Control API. */
  codingRoute?: CodingRouteView | null;
  /** Per-role subscription refs. A missing role inherits the gateway default. */
  roleModels?: Record<string, string>;
  /** Roles whose saved pin is not currently offered. Safe for a viewer: role ids only. */
  unavailableRoleModels?: string[];
  /** Active default-model save PRs awaiting checks/review or gateway reconciliation, keyed by family. */
  pendingSaves?: Partial<Record<ModelAuthProviderKind, PendingDefaultModelSave>> | null;
}

export const ROLE_MODEL_IDS = ['main', 'reviewer', 'engineering', 'coding'] as const;

/** Narrow a saved role-model map. Only gateway subscription refs for the known roles. */
export function roleModelsView(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const role of ROLE_MODEL_IDS) {
    const ref = (raw as Record<string, unknown>)[role];
    if (typeof ref === 'string' && /^(?:xai|openai)\/[A-Za-z0-9._:-]+$/.test(ref)) out[role] = ref;
  }
  return out;
}

export interface CodingRouteView {
  route: 'subscription' | 'litellm';
  model: string | null;
  apiCharge: boolean;
  reason: string;
  notices: string[];
}

/** Narrow a Control API `codingRoute`. Null when the field is absent or not a route. */
export function codingRouteView(raw: unknown): CodingRouteView | null {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!o || (o.route !== 'subscription' && o.route !== 'litellm')) return null;
  const notices = (Array.isArray(o.notices) ? o.notices : [])
    .filter((n): n is string => typeof n === 'string' && n.length > 0 && n.length <= 400)
    .slice(0, 4);
  const model =
    typeof o.model === 'string' && o.model.length > 0 && o.model.length <= 160 ? o.model : null;
  return {
    route: o.route,
    model,
    apiCharge: o.apiCharge === true,
    reason: typeof o.reason === 'string' ? o.reason.slice(0, 40) : '',
    notices,
  };
}

/** The subscription families a gateway reports it can serve, in display order; empty when it reports none. */
export function servedFamilies(t: ModelAuthTenant | null | undefined): GatewayProviderId[] {
  const caps = Array.isArray(t?.capabilities) ? t.capabilities : [];
  return (REGISTRY_SPOKE_PROVIDER_KINDS as readonly GatewayProviderId[]).filter((f) =>
    caps.some((c) => c?.family === f),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Seat policy: which seats take the subscription default and which keep a policy of their own

export const SEAT_POLICY_NOTES: Record<string, string> = {
  coding: 'coding seat; stays on the coding alias',
  tier: 'specialist on its own model tier',
  kept: 'kept as written',
  pinned: 'pinned chain',
  unmanaged: 'own model, not a managed seat',
};

export interface SeatSummary {
  inherits: string[];
  separate: { agentId: string; policy: string; note: string; model: string | null }[];
}

const seatText = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;

/** From a status answer's `seats`; null when the gateway does not report seat policies. */
export function seatSummary(t: { seats?: unknown } | null | undefined): SeatSummary | null {
  const seats = Array.isArray(t?.seats) ? t.seats : null;
  if (!seats?.length) return null;
  const out: SeatSummary = { inherits: [], separate: [] };
  for (const raw of seats.slice(0, 64)) {
    const seat = raw as ModelAuthSeat | null;
    const agentId = seatText(seat?.agentId, 64);
    const policy = seatText(seat?.policy, 32);
    if (!agentId || !policy) continue;
    if (policy === 'subscription') out.inherits.push(agentId);
    else
      out.separate.push({
        agentId,
        policy,
        note: SEAT_POLICY_NOTES[policy] ?? 'separate policy',
        model: seatText(seat?.model, 200),
      });
  }
  return out.inherits.length || out.separate.length ? out : null;
}

/** The Control API's own summary (`{source, inherits, separate}` on the connect preflight), narrowed for display. */
export function seatSummaryView(raw: unknown): SeatSummary | null {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!o) return null;
  const inherits = (Array.isArray(o.inherits) ? o.inherits : [])
    .map((v) => seatText(v, 64))
    .filter((v): v is string => Boolean(v))
    .slice(0, 64);
  const separate = (Array.isArray(o.separate) ? o.separate : [])
    .slice(0, 64)
    .map((v) => {
      const s = v as Record<string, unknown> | null;
      const agentId = seatText(s?.agentId, 64);
      const policy = seatText(s?.policy, 32);
      if (!agentId || !policy) return null;
      return {
        agentId,
        policy,
        note: seatText(s?.note, 120) ?? SEAT_POLICY_NOTES[policy] ?? 'separate policy',
        model: seatText(s?.model, 200),
      };
    })
    .filter((v): v is SeatSummary['separate'][number] => Boolean(v));
  return inherits.length || separate.length ? { inherits, separate } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Connect preflight: what a hub admin sees before asking a subscription owner to authorize

export const EGRESS_STATES = [
  'ok',
  'blocked',
  'rollout-pending',
  'unreachable',
  'unknown',
] as const;
export type EgressState = (typeof EGRESS_STATES)[number];

export interface ConnectPreflightView {
  slug: string;
  family: GatewayProviderId;
  target: 'hub' | 'spoke';
  /** False: the gateway image cannot serve this family. Null: the gateway does not report it. */
  supported: boolean | null;
  connection: string;
  agentId: string;
  reportedAt: string | null;
  stale: boolean;
  egress: {
    state: EgressState;
    required: string[];
    refused: string[];
    failing: string[];
    checkedAt: string | null;
    fleetPath: string | null;
    /** Host patterns the fleet allowlist still lacks; null when the fleet could not be read. */
    fleetMissing: string[] | null;
    /** True when the spoke chart predates AXLE_EGRESS_PROXY_URL so no live egress probe ran. */
    probeUnavailable?: boolean;
    changeAvailable: boolean;
  };
  seats: SeatSummary | null;
  ready: boolean;
}

const HOST_TEXT_RE = /^[a-z0-9.-]{1,253}$/;
const hostList = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [])
    .filter((h): h is string => typeof h === 'string' && HOST_TEXT_RE.test(h))
    .slice(0, 16);

/** Narrow the Control API preflight to what the dialog renders; null when it is not a preflight. */
export function connectPreflightView(raw: unknown): ConnectPreflightView | null {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!o || typeof o.slug !== 'string') return null;
  const family = normalizeGatewayProvider(typeof o.family === 'string' ? o.family : null);
  const egress =
    o.egress && typeof o.egress === 'object' ? (o.egress as Record<string, unknown>) : null;
  if (!family || !egress) return null;
  const state = EGRESS_STATES.find((s) => s === egress.state) ?? 'unknown';
  const live =
    egress.live && typeof egress.live === 'object'
      ? (egress.live as Record<string, unknown>)
      : null;
  const fleet =
    egress.fleet && typeof egress.fleet === 'object'
      ? (egress.fleet as Record<string, unknown>)
      : null;
  const agentId = typeof o.agentId === 'string' && AGENT_ID_RE.test(o.agentId) ? o.agentId : 'main';
  return {
    slug: o.slug,
    family,
    target: o.target === 'hub' ? 'hub' : 'spoke',
    supported: typeof o.supported === 'boolean' ? o.supported : null,
    connection: seatText(o.connection, 32) ?? 'unknown',
    agentId,
    reportedAt: toIso(o.reportedAt),
    stale: Boolean(o.stale),
    egress: {
      state,
      required: hostList(egress.required),
      refused: hostList(egress.refused),
      failing: hostList(egress.failing),
      checkedAt: toIso(live?.checkedAt),
      fleetPath: seatText(fleet?.path, 200),
      fleetMissing: Array.isArray(fleet?.missing) ? hostList(fleet.missing) : null,
      ...(egress.probeUnavailable === true ? { probeUnavailable: true } : {}),
      changeAvailable: egress.changeAvailable === true,
    },
    seats: seatSummaryView(o.seats),
    // Fail closed: only an explicit `ready: true` on a fresh report lets the dialog start the owner's sign-in.
    ready: o.ready === true && !o.stale && state !== 'blocked' && state !== 'rollout-pending',
  };
}

/** Normalize a provider id to its Hub Admin Assistant harness id (`cursor` | `claude` | `codex`), or null. */
export function normalizeAssistantProvider(
  raw: string | null | undefined,
): AssistantProviderId | null {
  const p = (raw ?? '').trim().toLowerCase();
  if (!p) return null;
  if (p === 'cursor' || p === 'cursor-agent' || p.startsWith('cursor-') || p.startsWith('cursor/'))
    return 'cursor';
  if (p === 'claude' || p === 'claude-code' || p.startsWith('claude-') || p.startsWith('claude/'))
    return 'claude';
  if (
    p === 'codex' ||
    p.startsWith('codex-') ||
    p === 'openai' ||
    p.startsWith('openai-') ||
    p.startsWith('openai/')
  )
    return 'codex';
  if (
    p === 'antigravity' ||
    p === 'agy' ||
    p === 'google-antigravity' ||
    p.startsWith('antigravity-') ||
    p.startsWith('antigravity/')
  )
    return 'antigravity';
  return null;
}

/** Normalize a Hub Admin Assistant failover order into a full ordered list of all three providers. */
export function normalizeAssistantFailoverOrder(input: unknown): AssistantProviderId[] {
  const out: AssistantProviderId[] = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      const id = normalizeAssistantProvider(typeof item === 'string' ? item : null);
      if (id && !out.includes(id)) out.push(id);
    }
  }
  for (const id of DEFAULT_ASSISTANT_FAILOVER_ORDER) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Strict validator for a failover order payload: non-empty unique subset of `['cursor', 'claude', 'codex']`. */
export function validateAssistantFailoverOrder(raw: unknown): AssistantProviderId[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ASSISTANT_PROVIDERS.length)
    return null;
  const seen = new Set<AssistantProviderId>();
  const out: AssistantProviderId[] = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !(ASSISTANT_PROVIDERS as readonly string[]).includes(item) ||
      seen.has(item as AssistantProviderId)
    )
      return null;
    seen.add(item as AssistantProviderId);
    out.push(item as AssistantProviderId);
  }
  return out;
}

/** Normalize a gateway provider id (`xai*` -> `xai`, `openai*` -> `openai`), or null. */
export function normalizeGatewayProvider(raw: string | null | undefined): GatewayProviderId | null {
  const p = (raw ?? '').trim().toLowerCase();
  if (!p) return null;
  if (p === 'xai' || p.startsWith('xai-') || p.startsWith('xai/')) return 'xai';
  if (p === 'openai' || p.startsWith('openai-') || p.startsWith('openai/')) return 'openai';
  return null;
}

/** Normalize a gateway failover order into a full ordered list of `['xai', 'openai']`. */
export function normalizeGatewayFailoverOrder(input: unknown): GatewayProviderId[] {
  const out: GatewayProviderId[] = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      const id = normalizeGatewayProvider(typeof item === 'string' ? item : null);
      if (id && !out.includes(id)) out.push(id);
    }
  }
  for (const id of DEFAULT_GATEWAY_FAILOVER_ORDER) {
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** Strict validator for a gateway failover order payload: non-empty unique subset of `['xai', 'openai']`. */
export function validateGatewayFailoverOrder(raw: unknown): GatewayProviderId[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > GATEWAY_PROVIDERS.length) return null;
  const seen = new Set<GatewayProviderId>();
  const out: GatewayProviderId[] = [];
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      !(GATEWAY_PROVIDERS as readonly string[]).includes(item) ||
      seen.has(item as GatewayProviderId)
    )
      return null;
    seen.add(item as GatewayProviderId);
    out.push(item as GatewayProviderId);
  }
  return normalizeGatewayFailoverOrder(out);
}

/** Extract the live effective model fallback chain reported by a gateway tenant (prefers `main`). */
export function effectiveFallbackChain(tenant: ModelAuthTenant | null | undefined): string[] {
  if (!tenant || !Array.isArray(tenant.agents)) return [];
  const main = tenant.agents.find(
    (a) => a.agentId === 'main' && Array.isArray(a.chain) && a.chain.length > 0,
  );
  const picked =
    main ?? tenant.agents.find((a) => Array.isArray(a.chain) && a.chain.length > 0) ?? null;
  if (!picked?.chain) return [];
  return picked.chain.filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== '');
}

/** Map a provider id to a browser sign-in kind (`openai` | `xai` | `cursor` | `claude`); null otherwise. */
export function providerKind(provider: string | null | undefined): ModelAuthProviderKind | null {
  const p = (provider ?? '').trim().toLowerCase();
  if (
    p === 'openai' ||
    p.startsWith('openai-') ||
    p.startsWith('openai/') ||
    p === 'codex' ||
    p.startsWith('codex-')
  )
    return 'openai';
  if (p === 'xai' || p.startsWith('xai-') || p.startsWith('xai/')) return 'xai';
  if (p === 'cursor' || p.startsWith('cursor-') || p.startsWith('cursor/')) return 'cursor';
  if (p === 'claude' || p.startsWith('claude-') || p.startsWith('claude/')) return 'claude';
  if (
    p === 'antigravity' ||
    p === 'agy' ||
    p === 'google-antigravity' ||
    p.startsWith('antigravity-') ||
    p.startsWith('antigravity/')
  )
    return 'antigravity';
  return null;
}

export function providerLabel(provider: string): string {
  const p = (provider ?? '').trim().toLowerCase();
  if (p === 'codex') return 'OpenAI Codex';
  const kind = providerKind(provider);
  return kind ? PROVIDER_LABELS[kind] : provider;
}

/** Epoch ms from a contract time (gateway ms or ISO string); null when absent or unreadable. */
export function toMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function toIso(v: unknown): string | null {
  const ms = toMs(v);
  return ms === null ? null : new Date(ms).toISOString();
}

/** `2026-10-08 14:05 UTC`; "—" when unknown. Same text on server and client. */
export function formatUtc(v: unknown): string {
  const iso = toIso(v);
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '—';
}

const COOLDOWN_REASONS = new Set(['billing', 'rate_limit']);
const SIGNIN_REASONS = new Set(['auth', 'auth_permanent']);

/** Contract state rule; the Control API's `state` wins when it is one of the five. */
export function deriveState(p: ModelAuthProviderStatus, now = Date.now()): ModelAuthState {
  if (typeof p.state === 'string' && (MODEL_AUTH_STATES as readonly string[]).includes(p.state))
    return p.state as ModelAuthState;
  const status = (p.status ?? '').toLowerCase();
  const reason = (p.health?.disabledReason ?? '').toLowerCase();
  if (
    status === 'expired' ||
    status === 'missing' ||
    status === 'signin-required' ||
    SIGNIN_REASONS.has(reason)
  )
    return 'signin-required';
  if (status === 'cooldown') return 'cooldown';
  const until = Math.max(
    toMs(p.health?.cooldownUntil) ?? 0,
    toMs(p.health?.disabledUntil) ?? 0,
    toMs(p.cooldownUntil) ?? 0,
  );
  if (until > now && (!reason || COOLDOWN_REASONS.has(reason))) return 'cooldown';
  if (status === 'expiring') return 'expiring';
  if (status === 'ok' || status === 'static') return 'ok';
  return 'unknown';
}

/** Higher is worse: a grouped row shows its worst agent. */
const SEVERITY: Record<ModelAuthState, number> = {
  ok: 0,
  unknown: 1,
  expiring: 2,
  cooldown: 3,
  'signin-required': 4,
};
export const worstState = (states: ModelAuthState[]): ModelAuthState =>
  states.reduce<ModelAuthState>(
    (w, s) => (SEVERITY[s] > SEVERITY[w] ? s : w),
    states.length ? 'ok' : 'unknown',
  );

export const STATE_LABELS: Record<ModelAuthState, string> = {
  ok: 'ok',
  cooldown: 'cooldown',
  'signin-required': 'signin-required',
  expiring: 'expiring',
  unknown: 'unknown',
};

/** Status-badge tone for a state (components/status-badge PodStatus). */
export function stateTone(s: ModelAuthState): 'healthy' | 'degraded' | 'down' | 'unknown' {
  if (s === 'ok') return 'healthy';
  if (s === 'expiring' || s === 'cooldown') return 'degraded';
  if (s === 'signin-required') return 'down';
  return 'unknown';
}

/** `Plus · 5h 42% · week 10%` from the gateway usage windows; tolerant of shape, at most three windows. */
export function quotaSummary(usage: ModelAuthProviderStatus['usage']): string | null {
  if (!usage || typeof usage !== 'object') return null;
  const parts: string[] = [];
  if (typeof usage.plan === 'string' && usage.plan) parts.push(usage.plan.slice(0, 40));
  const windows = Array.isArray(usage.windows) ? usage.windows : [];
  for (const w of windows.slice(0, 3)) {
    if (!w || typeof w !== 'object') continue;
    const o = w as Record<string, unknown>;
    const label = [o.label, o.name, o.window, o.id].find((v) => typeof v === 'string' && v) as
      | string
      | undefined;
    const pctRaw = [o.usedPercent, o.percentUsed, o.percent, o.used_percent].find(
      (v) => typeof v === 'number' && Number.isFinite(v),
    ) as number | undefined;
    const pct =
      pctRaw ??
      (typeof o.used === 'number' && typeof o.limit === 'number' && o.limit > 0
        ? (o.used / o.limit) * 100
        : undefined);
    if (!label && pct === undefined) continue;
    parts.push(
      `${(label ?? 'window').slice(0, 24)}${pct !== undefined ? ` ${Math.round(pct)}%` : ''}`,
    );
  }
  return parts.length ? parts.join(' · ') : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Hub rows (MS03)

/** Explicit availability state for a provider row on Hub Pulse `/models`. */
export type ProviderAvailability =
  | { kind: 'connected' }
  | { kind: 'ready-to-connect'; egressUnverified?: boolean }
  | {
      kind: 'unavailable-on-target';
      reason: string;
      alternateHref?: string;
      alternateLabel?: string;
    }
  | { kind: 'plugin-not-loaded'; reason: string; family: GatewayProviderId }
  | {
      kind: 'egress-blocked';
      reason: string;
      refusedHosts: string[];
      family: GatewayProviderId;
    }
  | { kind: 'stale-report'; reason: string; reportedAt: string | null }
  | { kind: 'sidecar-too-old'; reason: string };

export interface ModelAuthRow {
  /** Stable React key. */
  key: string;
  slug: string;
  provider: string;
  providerLabel: string;
  /** openai | xai when Pulse can start a sign-in for it; null otherwise (row shows no Sign in / Sign out). */
  kind: ModelAuthProviderKind | null;
  agents: string[];
  state: ModelAuthState;
  /** Earliest token expiry across the agents (ISO). */
  expiresAt: string | null;
  /** Latest cooldown / disabled-until in the future (ISO). */
  cooldownUntil: string | null;
  quota: string | null;
  /** Hub admins only; null for viewers (stripped before the row reaches the client). */
  accountEmail: string | null;
  reportedAt: string | null;
  /** Minutes since reportedAt at load time (null when unknown). */
  reportedAgeMin: number | null;
  stale: boolean;
  /**
   * True for a family the gateway can serve and that has no sign-in at all: the row exists so a hub
   * admin can connect it. Absent on every reported provider.
   */
  notConnected?: boolean;
  /** Explicit availability and plain-language blocker reason from the shared provider registry. */
  availability?: ProviderAvailability;
  /** Active default-model save PR awaiting checks/review or reconciliation for this provider family. */
  pendingSave?: PendingDefaultModelSave | null;
}

/** Format a flat assistant quota record (`{ plan, remaining, ... }`) into a compact summary string. */
function assistantQuotaSummary(quota: ModelAuthProviderStatus['quota']): string | null {
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(quota).slice(0, 3)) {
    if (v === null || v === undefined || v === '') continue;
    parts.push(`${k}: ${String(v).slice(0, 40)}`);
  }
  return parts.length ? parts.join(' · ') : null;
}

/** One row per tenant and provider, agents listed, worst state shown. */
export function modelAuthRows(
  tenants: ModelAuthTenant[],
  opts: { includeEmail: boolean; now?: number },
): ModelAuthRow[] {
  const now = opts.now ?? Date.now();
  const rows: ModelAuthRow[] = [];
  for (const t of tenants) {
    if (!t || typeof t.slug !== 'string') continue;
    const byProvider = new Map<
      string,
      {
        agents: string[];
        states: ModelAuthState[];
        expires: number[];
        cooldown: number[];
        quota: string | null;
        email: string | null;
      }
    >();
    for (const a of Array.isArray(t.agents) ? t.agents : []) {
      if (!a || typeof a.agentId !== 'string') continue;
      for (const p of Array.isArray(a.providers) ? a.providers : []) {
        if (!p || typeof p.provider !== 'string' || !p.provider) continue;
        const g = byProvider.get(p.provider) ?? {
          agents: [],
          states: [],
          expires: [],
          cooldown: [],
          quota: null,
          email: null,
        };
        if (!g.agents.includes(a.agentId)) g.agents.push(a.agentId);
        g.states.push(deriveState(p, now));
        const exp = toMs(p.expiresAt);
        if (exp !== null) g.expires.push(exp);
        const cd = Math.max(
          toMs(p.health?.cooldownUntil) ?? 0,
          toMs(p.health?.disabledUntil) ?? 0,
          toMs(p.cooldownUntil) ?? 0,
        );
        if (cd > now) g.cooldown.push(cd);
        g.quota ??= quotaSummary(p.usage) ?? assistantQuotaSummary(p.quota);
        if (opts.includeEmail && typeof p.accountEmail === 'string' && p.accountEmail)
          g.email ??= p.accountEmail.slice(0, 120);
        byProvider.set(p.provider, g);
      }
    }
    const reportedAt = typeof t.reportedAt === 'string' ? t.reportedAt : null;
    const reportedAgeMin =
      toMs(t.reportedAt) === null
        ? null
        : Math.max(0, Math.round((now - (toMs(t.reportedAt) as number)) / 60_000));
    // A family the gateway serves and nobody has signed in to: one row to connect it from.
    const unconnected = isHubAssistantSlug(t.slug)
      ? []
      : servedFamilies(t).filter(
          (f) => ![...byProvider.keys()].some((provider) => providerKind(provider) === f),
        );
    for (const family of unconnected)
      rows.push({
        key: `${t.slug}/${family}`,
        slug: t.slug,
        provider: family,
        providerLabel: providerLabel(family),
        kind: family,
        agents: ['main'],
        state: 'unknown',
        expiresAt: null,
        cooldownUntil: null,
        quota: null,
        accountEmail: null,
        reportedAt,
        reportedAgeMin,
        stale: Boolean(t.stale),
        notConnected: true,
      });
    for (const [provider, g] of [...byProvider.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const kind = providerKind(provider);
      const pendingSave = kind
        ? pendingDefaultModelSaveView(t.pendingSaves?.[kind], kind, reportedDefaultModel(t, kind))
        : null;
      rows.push({
        key: `${t.slug}/${provider}`,
        slug: t.slug,
        provider,
        providerLabel: providerLabel(provider),
        kind,
        agents: [...g.agents].sort((x, y) =>
          x === 'main' ? -1 : y === 'main' ? 1 : x.localeCompare(y),
        ),
        state: worstState(g.states),
        expiresAt: g.expires.length ? new Date(Math.min(...g.expires)).toISOString() : null,
        cooldownUntil: g.cooldown.length ? new Date(Math.max(...g.cooldown)).toISOString() : null,
        quota: g.quota,
        accountEmail: opts.includeEmail ? g.email : null,
        reportedAt: typeof t.reportedAt === 'string' ? t.reportedAt : null,
        reportedAgeMin:
          toMs(t.reportedAt) === null
            ? null
            : Math.max(0, Math.round((now - (toMs(t.reportedAt) as number)) / 60_000)),
        stale: Boolean(t.stale),
        ...(pendingSave ? { pendingSave } : {}),
      });
    }
  }
  return rows;
}

/**
 * Canonical rows for an OpenClaw gateway (`hub` or a spoke) on Hub Pulse `/models` and `/fleet/<slug>`
 *: always renders all four model providers from `schemas/model-providers.v1.json`
 * (xAI, OpenAI, Anthropic, Google), never hiding one. Unavailable providers carry an explicit
 * plain-language `availability` reason and target fix action.
 */
export function gatewayModelAuthRows(
  tenant: ModelAuthTenant | null | undefined,
  opts: { slug: string; hubSlug?: string; includeEmail: boolean; now?: number },
): ModelAuthRow[] {
  const now = opts.now ?? Date.now();
  const slug = tenant?.slug || opts.slug;
  const isHub = slug === (opts.hubSlug ?? 'hub');
  const reportedAt = typeof tenant?.reportedAt === 'string' ? tenant.reportedAt : null;
  const reportedAgeMin =
    toMs(reportedAt) === null
      ? null
      : Math.max(0, Math.round((now - (toMs(reportedAt) as number)) / 60_000));
  const rawReported = tenant
    ? modelAuthRows([tenant], { includeEmail: opts.includeEmail, now }).filter(
        (r) => !r.notConnected,
      )
    : [];
  const byFamily = new Map<string, ModelAuthRow>();
  for (const r of rawReported) {
    const fam = normalizeGatewayProvider(r.provider) ?? r.provider.toLowerCase();
    if (!byFamily.has(fam)) byFamily.set(fam, r);
  }
  const caps = Array.isArray(tenant?.capabilities) ? tenant.capabilities : null;
  const rows: ModelAuthRow[] = [];

  for (const entry of GATEWAY_DISPLAY_PROVIDERS) {
    const family = entry.gateway.family ?? entry.id;
    if (!entry.gateway.supported) {
      const existing = byFamily.get(family) ?? byFamily.get(entry.id);
      if (existing) {
        rows.push({ ...existing, availability: { kind: 'connected' } });
        continue;
      }
      rows.push({
        key: `${slug}/${entry.id}`,
        slug,
        provider: entry.id,
        providerLabel: entry.displayName,
        kind: null,
        agents: ['main'],
        state: 'unknown',
        expiresAt: null,
        cooldownUntil: null,
        quota: null,
        accountEmail: null,
        reportedAt,
        reportedAgeMin,
        stale: false,
        availability: {
          kind: 'unavailable-on-target',
          reason:
            entry.gateway.unavailableReason ??
            'Not available as a subscription on OpenClaw gateways.',
          alternateHref: '#hub-assistant',
          alternateLabel: 'Use on Hub Admin Assistant',
        },
      });
      continue;
    }

    const gwFamily = family as GatewayProviderId;
    const existing = byFamily.get(gwFamily);
    if (existing) {
      rows.push({ ...existing, availability: { kind: 'connected' } });
      continue;
    }

    const baseRow: ModelAuthRow = {
      key: `${slug}/${gwFamily}`,
      slug,
      provider: gwFamily,
      providerLabel: entry.gateway.label ?? providerLabel(gwFamily),
      kind: gwFamily,
      agents: ['main'],
      state: 'unknown',
      expiresAt: null,
      cooldownUntil: null,
      quota: null,
      accountEmail: null,
      reportedAt,
      reportedAgeMin,
      stale: Boolean(tenant?.stale && reportedAt),
      notConnected: true,
    };

    if (!tenant || !reportedAt || caps === null) {
      rows.push({
        ...baseRow,
        stale: false,
        availability: {
          kind: 'sidecar-too-old',
          reason: reportedAt
            ? 'Sidecar too old / no capabilities report. You can still run Connect preflight, or upgrade the spoke chart and sidecar image for live capability checks.'
            : 'Sidecar too old / no capabilities report (no status report received yet).',
        },
      });
      continue;
    }

    if (tenant.stale) {
      rows.push({
        ...baseRow,
        availability: {
          kind: 'stale-report',
          reason: `Stale report (last reported ${formatUtc(reportedAt)}). Refresh status before connecting.`,
          reportedAt,
        },
      });
      continue;
    }

    const cap = caps.find((c) => c?.family === gwFamily) ?? null;
    if (!cap) {
      rows.push({
        ...baseRow,
        availability: {
          kind: 'plugin-not-loaded',
          reason: `Provider plugin (${gwFamily}) is not loaded on this gateway (gateway.bundledProviderPlugins).`,
          family: gwFamily,
        },
      });
      continue;
    }

    const refusedHosts = (cap.egress?.hosts ?? [])
      .filter((h) => !h.ok && h.reason === 'denied')
      .map((h) => h.host);
    if (refusedHosts.length > 0) {
      rows.push({
        ...baseRow,
        availability: {
          kind: 'egress-blocked',
          reason: `Egress blocked for ${refusedHosts.join(', ')}.`,
          refusedHosts,
          family: gwFamily,
        },
      });
      continue;
    }

    rows.push({
      ...baseRow,
      availability: {
        kind: 'ready-to-connect',
        egressUnverified: !cap.egress && !isHub,
      },
    });
  }

  return rows;
}

/**
 * Canonical rows for the Hub Admin Assistant (`hub-assistant`) section on `/models`: always lists all four
 * active HAA harnesses (`cursor`, `claude`, `codex`, `antigravity`) in failover priority order, plus any
 * registry provider unavailable on HAA (such as `xai`) as a disabled row with a plain-language reason.
 */
export function assistantModelAuthRows(
  tenant: ModelAuthTenant | null | undefined,
  opts: { includeEmail: boolean; now?: number; failoverOrder?: readonly AssistantProviderId[] },
): { rows: ModelAuthRow[]; failoverOrder: AssistantProviderId[] } {
  const now = opts.now ?? Date.now();
  const failoverOrder = normalizeAssistantFailoverOrder(
    opts.failoverOrder ?? tenant?.failoverOrder,
  );
  const rawRows = tenant ? modelAuthRows([tenant], { includeEmail: opts.includeEmail, now }) : [];
  const byAssistantId = new Map<AssistantProviderId, ModelAuthRow>();
  for (const r of rawRows) {
    const aid = normalizeAssistantProvider(r.provider);
    if (!aid) continue;
    const prev = byAssistantId.get(aid);
    if (!prev || prev.state === 'unknown') {
      byAssistantId.set(aid, {
        ...r,
        key: `${HUB_ASSISTANT_SLUG}/${aid}`,
        slug: HUB_ASSISTANT_SLUG,
        provider: aid,
        providerLabel: providerLabel(aid),
        kind: providerKind(aid),
        agents: r.agents.length ? r.agents : ['main'],
        availability: { kind: 'connected' },
      });
    }
  }
  const reportedAt = typeof tenant?.reportedAt === 'string' ? tenant.reportedAt : null;
  const reportedAgeMin =
    toMs(reportedAt) === null
      ? null
      : Math.max(0, Math.round((now - (toMs(reportedAt) as number)) / 60_000));
  const stale = Boolean(tenant?.stale && reportedAt);

  const rows: ModelAuthRow[] = failoverOrder.map((aid) => {
    const existing = byAssistantId.get(aid);
    if (existing) return existing;
    return {
      key: `${HUB_ASSISTANT_SLUG}/${aid}`,
      slug: HUB_ASSISTANT_SLUG,
      provider: aid,
      providerLabel: providerLabel(aid),
      kind: providerKind(aid),
      agents: ['main'],
      state: 'signin-required',
      expiresAt: null,
      cooldownUntil: null,
      quota: null,
      accountEmail: null,
      reportedAt,
      reportedAgeMin,
      stale,
      availability: { kind: 'connected' },
    };
  });

  for (const entry of ASSISTANT_UNAVAILABLE_PROVIDERS) {
    rows.push({
      key: `${HUB_ASSISTANT_SLUG}/${entry.id}`,
      slug: HUB_ASSISTANT_SLUG,
      provider: entry.id,
      providerLabel: entry.displayName,
      kind: null,
      agents: ['main'],
      state: 'unknown',
      expiresAt: null,
      cooldownUntil: null,
      quota: null,
      accountEmail: null,
      reportedAt,
      reportedAgeMin,
      stale: false,
      availability: {
        kind: 'unavailable-on-target',
        reason:
          entry.assistant.unavailableReason ??
          'Not available as a Hub Admin Assistant subscription.',
        alternateHref: '#hub',
        alternateLabel: 'Use on OpenClaw gateways',
      },
    });
  }

  return { rows, failoverOrder };
}

// ---------------------------------------------------------------------------------------------------------------
// Directive progress (sign-in dialog)

export type DirectiveStage =
  | 'starting'
  | 'device-code'
  | 'browser-link'
  | 'awaiting-code'
  | 'waiting'
  | 'saving';
const STAGES: readonly DirectiveStage[] = [
  'starting',
  'device-code',
  'browser-link',
  'awaiting-code',
  'waiting',
  'saving',
];
const LINK_STAGES = new Set<DirectiveStage>(['device-code', 'browser-link', 'awaiting-code']);
const TERMINAL = new Set(['done', 'failed', 'timed-out', 'rejected']);

/** What the dialog shows for one model-auth directive; built on the server from the Control API record. */
export interface ModelAuthDirectiveView {
  id: string;
  type: ModelAuthDirectiveType;
  status: string;
  terminal: boolean;
  /** Ended by Cancel (status `failed`, result {cancelled: true}): shown as "Cancelled", not as an error. */
  cancelled: boolean;
  stage: DirectiveStage | null;
  /** https only on an allowlisted provider host; null otherwise. */
  verificationUrl: string | null;
  userCode: string | null;
  codeExpiresAt: string | null;
  /** A safe one-line message: progress message, or the result/failure text. */
  message: string | null;
  result: {
    provider: string | null;
    status: string | null;
    expiresAt: string | null;
    accountEmail: string | null;
  } | null;
}

const line = (v: unknown, max = 300): string | null =>
  typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : null;

/** Provider sign-in hosts a verification link may point at (the Control API enforces the same list). */
export const VERIFICATION_HOSTS: readonly string[] = REGISTRY_VERIFICATION_HOSTS;

export function safeHttpsUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    const u = new URL(v);
    const host = u.hostname.toLowerCase();
    const allowed = VERIFICATION_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && allowed
      ? u.toString()
      : null;
  } catch {
    return null;
  }
}

/** Control API directive record -> dialog view; null when it is not a model-auth directive. */
export function directiveView(d: unknown): ModelAuthDirectiveView | null {
  if (!d || typeof d !== 'object') return null;
  const o = d as Record<string, unknown>;
  if (typeof o.id !== 'string' || !isModelAuthDirectiveType(o.type)) return null;
  const status = typeof o.status === 'string' ? o.status : 'unknown';
  const terminal = TERMINAL.has(status);
  const progress =
    o.progress && typeof o.progress === 'object' ? (o.progress as Record<string, unknown>) : null;
  const stage =
    progress && STAGES.includes(progress.stage as DirectiveStage)
      ? (progress.stage as DirectiveStage)
      : null;
  const result =
    o.result && typeof o.result === 'object' ? (o.result as Record<string, unknown>) : null;
  // The code and link are only meaningful while the directive runs; the Control API strips them after, so do we.
  const liveLink = !terminal && stage !== null && LINK_STAGES.has(stage);
  const liveCode = !terminal && stage === 'device-code';
  const userCode = liveCode ? line(progress?.userCode, 32) : null;
  const failure = status === 'failed' || status === 'timed-out' || status === 'rejected';
  const message = failure
    ? ((result?.cancelled === true ? 'Cancelled.' : null) ??
      line(result?.message) ??
      line(result?.error) ??
      line(result?.reason) ??
      (status === 'timed-out'
        ? 'The sign-in timed out before it finished.'
        : 'The sign-in did not complete.'))
    : terminal
      ? line(result?.message)
      : line(progress?.message);
  return {
    id: o.id,
    type: o.type,
    status,
    terminal,
    cancelled: terminal && result?.cancelled === true,
    stage,
    verificationUrl: liveLink ? safeHttpsUrl(progress?.verificationUrl) : null,
    userCode: userCode && /^[A-Za-z0-9-]{4,32}$/.test(userCode) ? userCode : null,
    codeExpiresAt: liveLink ? toIso(progress?.expiresAt) : null,
    message,
    result:
      status === 'done' && result
        ? {
            provider: line(result.provider, 40),
            status: line(result.status, 40),
            expiresAt: toIso(result.expiresAt),
            accountEmail: line(result.accountEmail, 120),
          }
        : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Directive input (hub MS03 and spoke MS04b route handlers)

export interface ModelAuthActionInput {
  type?: unknown;
  agentId?: unknown;
  provider?: unknown;
  /** Logout only. Omitted: every removable sign-in for the provider. */
  profileIds?: unknown;
  /** Clear-cooldown only. One subscription profile id (`<provider>:<account>`). */
  profileId?: unknown;
}

export interface ModelAuthDirectiveParams {
  agentId?: string;
  authChoice?: string;
  provider?: string;
  profileIds?: string[];
  profileId?: string;
}

export type ModelAuthBuild =
  | { ok: true; type: ModelAuthDirectiveType; params: ModelAuthDirectiveParams }
  | { ok: false; error: string };

/** Match a profile id's prefix against Control API's LOGOUT_PROVIDERS family rule. */
function profileFamily(
  profileId: string,
  allowedKinds: readonly ModelAuthProviderKind[],
): ModelAuthProviderKind | null {
  const idx = profileId.indexOf(':');
  if (idx <= 0) return null;
  const prefix = profileId.slice(0, idx).toLowerCase();
  for (const f of allowedKinds) if (prefix === f || prefix.startsWith(`${f}-`)) return f;
  return null;
}

/** Profile ids for a logout, or null when omitted. `false` when the list is present but not valid for `kind`. */
function logoutProfileIds(
  raw: unknown,
  kind: ModelAuthProviderKind,
  allowedKinds: readonly ModelAuthProviderKind[],
): string[] | null | false {
  if (raw == null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LOGOUT_PROFILES) return false;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id !== 'string' || !PROFILE_ID_RE.test(id) || seen.has(id)) return false;
    if (profileFamily(id, allowedKinds) !== kind) return false;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export interface BuildModelAuthDirectiveOptions {
  allowedKinds?: readonly ModelAuthProviderKind[];
  allowClearCooldown?: boolean;
}

/**
 * Body -> the directive Pulse sends. Only the model-auth types, only the contract params, built here (the
 * browser never chooses the authChoice string or adds params). Logout may name `profileIds` and `agentId: "*"`.
 */
export function buildModelAuthDirective(
  input: ModelAuthActionInput | null,
  opts: BuildModelAuthDirectiveOptions = {},
): ModelAuthBuild {
  const allowedKinds = opts.allowedKinds ?? ALL_PROVIDER_KINDS;
  const allowClearCooldown = opts.allowClearCooldown ?? true;
  if (
    !input ||
    !isModelAuthDirectiveType(input.type) ||
    (input.type === 'model-auth-clear-cooldown' && !allowClearCooldown)
  )
    return {
      ok: false,
      error:
        'type must be model-auth-login, model-auth-logout, model-auth-refresh or model-auth-clear-cooldown',
    };
  const rawAgent = typeof input.agentId === 'string' ? input.agentId : undefined;
  const allAgents = input.type === 'model-auth-logout' && rawAgent === '*';
  if (rawAgent !== undefined && !allAgents && !AGENT_ID_RE.test(rawAgent))
    return { ok: false, error: 'agentId is not a valid agent id' };
  const agentId = allAgents ? '*' : rawAgent;
  if (input.type === 'model-auth-refresh')
    return { ok: true, type: input.type, params: agentId ? { agentId } : {} };
  if (!agentId) return { ok: false, error: 'agentId is required' };
  if (input.type === 'model-auth-clear-cooldown') {
    const rawProfile = typeof input.profileId === 'string' ? input.profileId.trim() : '';
    if (rawProfile) {
      if (!PROFILE_ID_RE.test(rawProfile) || !profileFamily(rawProfile, allowedKinds))
        return { ok: false, error: 'profileId must be a valid subscription profile id' };
      return { ok: true, type: input.type, params: { agentId, profileId: rawProfile } };
    }
    const kind = providerKind(typeof input.provider === 'string' ? input.provider : null);
    if (!kind || !allowedKinds.includes(kind))
      return { ok: false, error: 'profileId or a supported subscription provider is required' };
    return { ok: true, type: input.type, params: { agentId, profileId: `${kind}:default` } };
  }
  const kind = providerKind(typeof input.provider === 'string' ? input.provider : null);
  if (!kind || !allowedKinds.includes(kind))
    return {
      ok: false,
      error:
        'provider must be an OpenAI, xAI, Cursor, Claude, or Google Antigravity subscription provider',
    };
  if (input.type === 'model-auth-login')
    return { ok: true, type: input.type, params: { agentId, authChoice: AUTH_CHOICES[kind] } };
  const profileIds = logoutProfileIds(input.profileIds, kind, allowedKinds);
  if (profileIds === false)
    return { ok: false, error: 'profileIds must be profile ids for that provider' };
  return {
    ok: true,
    type: input.type,
    params: profileIds ? { agentId, provider: kind, profileIds } : { agentId, provider: kind },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Spoke tile (MS04 read-only, MS04b actions for the spoke's own pulse-admins)
//
// Each spoke signs in with its own subscription account (Casey, 2026-10-08). Viewers see one plain line per reported
// provider and no email. Pulse admins also see the signed-in account email, a line for each provider that can be
// connected from the browser (ChatGPT, SuperGrok) even when nothing is reported yet, and the actions.

export const SPOKE_PROVIDER_NAMES: Record<ModelAuthProviderKind, string> =
  REGISTRY_SPOKE_PROVIDER_NAMES;
export const SPOKE_PROVIDER_KINDS: readonly ModelAuthProviderKind[] = REGISTRY_SPOKE_PROVIDER_KINDS;

export interface SpokeSubscriptionLine {
  provider: string;
  /** openai | xai when Pulse can sign in for it from the browser. */
  kind: ModelAuthProviderKind | null;
  label: string;
  state: ModelAuthState;
  /** False when the provider is not in the report at all (admins only: "Not connected"). */
  connected: boolean;
  message: string;
  /** Pulse admins only; null for viewers. The account is the tenant's own (MS04b). */
  accountEmail: string | null;
  /** Default-model picker (C90.1): pulse-admins only, one per signed-in subscription; null otherwise. */
  picker?: SubscriptionModelPicker | null;
  /** The subscription's effective default model as the gateway reports it; null when not reported. */
  defaultModel?: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Subscription default-model picker (C90.1, Admin -> Integrations)

export interface SubscriptionModelOption {
  id: string;
  /** The fleet's current default for this subscription. */
  current: boolean;
  /** False when the running gateway image does not list the id (or that list could not be read): shown, not submittable. */
  submittable: boolean;
  reason: string | null;
}

export type PendingDefaultModelSaveState =
  | 'pending-review'
  | 'pending-checks'
  | 'checks-not-started'
  | 'checks-unavailable'
  | 'queued'
  | 'merged'
  | 'failed-checks'
  | 'behind-base'
  | 'head-moved'
  | 'draft'
  | 'not-merged'
  | 'expired'
  | 'closed';

export interface PendingDefaultModelSave {
  family: ModelAuthProviderKind;
  state: PendingDefaultModelSaveState;
  applied: false;
  reconciled: false;
  merged: boolean;
  mergeSha?: string | null;
  currentModel: string | null;
  requestedModel: string;
  outstanding: string[];
  reason: string | null;
  pr: {
    number: number;
    url: string;
    branch?: string;
    sha?: string;
  };
  updatedAt?: string | null;
}

const PENDING_SAVE_STATES = new Set<PendingDefaultModelSaveState>([
  'pending-review',
  'pending-checks',
  'checks-not-started',
  'checks-unavailable',
  'queued',
  'merged',
  'failed-checks',
  'behind-base',
  'head-moved',
  'draft',
  'not-merged',
  'expired',
  'closed',
]);

export function safePendingPrUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

/**
 * Validate and narrow a Control API pending default-model save record for one family.
 * Returns null once the pull request is merged and the gateway reports `requestedModel` as current,
 * or when malformed. Keeps an open unmerged pull request visible even if `currentModel` already
 * matches `requestedModel`. Always keeps `applied: false` and `reconciled: false`.
 */
export function pendingDefaultModelSaveView(
  raw: unknown,
  family: ModelAuthProviderKind,
  currentModel?: string | null,
): PendingDefaultModelSave | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.reconciled === true || o.state === 'closed') return null;
  const state =
    typeof o.state === 'string' && PENDING_SAVE_STATES.has(o.state as PendingDefaultModelSaveState)
      ? (o.state as PendingDefaultModelSaveState)
      : null;
  const requestedModel = typeof o.requestedModel === 'string' ? o.requestedModel.trim() : '';
  if (!state || !requestedModel || !MODEL_REF_RE.test(requestedModel)) return null;
  const merged = o.merged === true || state === 'merged';
  if (merged && currentModel && currentModel === requestedModel) return null;
  const prObj =
    o.pr && typeof o.pr === 'object' && !Array.isArray(o.pr)
      ? (o.pr as Record<string, unknown>)
      : null;
  const prNumber =
    prObj &&
    typeof prObj.number === 'number' &&
    Number.isSafeInteger(prObj.number) &&
    prObj.number > 0
      ? prObj.number
      : null;
  const prUrl = prObj ? safePendingPrUrl(prObj.url) : null;
  if (!prNumber || !prUrl) return null;
  const reportedCurrent =
    typeof currentModel === 'string' && MODEL_REF_RE.test(currentModel)
      ? currentModel
      : typeof o.currentModel === 'string' && MODEL_REF_RE.test(o.currentModel)
        ? o.currentModel
        : null;
  const outstanding = Array.isArray(o.outstanding)
    ? [
        ...new Set(
          o.outstanding.filter(
            (name): name is string => typeof name === 'string' && name.length > 0,
          ),
        ),
      ]
    : [];
  const reason =
    typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim().slice(0, 400) : null;
  return {
    family,
    state,
    applied: false,
    reconciled: false,
    merged,
    ...(typeof o.mergeSha === 'string' && o.mergeSha ? { mergeSha: o.mergeSha } : {}),
    currentModel: reportedCurrent,
    requestedModel,
    outstanding,
    reason,
    pr: {
      number: prNumber,
      url: prUrl,
      ...(typeof prObj?.branch === 'string' && prObj.branch ? { branch: prObj.branch } : {}),
      ...(typeof prObj?.sha === 'string' && prObj.sha ? { sha: prObj.sha } : {}),
    },
    ...(typeof o.updatedAt === 'string' && o.updatedAt ? { updatedAt: o.updatedAt } : {}),
  };
}

export interface SubscriptionModelPicker {
  kind: ModelAuthProviderKind;
  /** False when the subscription's model list could not be read: the control is disabled and `reason` says why. */
  enabled: boolean;
  reason: string | null;
  current: string | null;
  options: SubscriptionModelOption[];
  /** Active default-model save PR awaiting checks/review or gateway reconciliation. */
  pendingSave?: PendingDefaultModelSave | null;
}

/** Why a disabled selector cannot change the default. The parenthetical is the reported error, not a guess. */
export function unreadableCatalogueReason(error?: string | null): string {
  const why =
    typeof error === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(error) ? error : 'not-readable';
  return `The subscription model list could not be read (${why}), so this default cannot be changed. Nothing is saved until a list is reported.`;
}

export const PICKER_UNREADABLE = unreadableCatalogueReason('not-readable');
export const PICKER_NOT_ON_GATEWAY = 'not available in this workspace yet';
export const PICKER_UNCONFIRMED = 'cannot be confirmed for this workspace yet';

export type DefaultModelScope = 'hub' | 'spoke' | 'assistant';

/** Which gateway a default-model control writes. An omitted scope follows the slug, never a spoke labeled as the hub. */
export function defaultModelScope(
  slug: string,
  explicit?: DefaultModelScope | null,
): DefaultModelScope {
  if (explicit) return explicit;
  if (isHubAssistantSlug(slug)) return 'assistant';
  if (slug === 'hub') return 'hub';
  return 'spoke';
}

/** The line the picker shows so a hub save is not mistaken for a spoke, or the reverse. */
export function defaultModelTargetLine(slug: string, scope: DefaultModelScope): string | null {
  if (scope === 'assistant') return null;
  if (scope === 'hub') {
    return `Target: hub gateway (${slug}). Fleet file hub/agents-values.yaml. This does not change a spoke.`;
  }
  return `Target: spoke gateway (${slug}). Fleet file spokes/${slug}/values.yaml and its egress allowlist. This does not change the hub gateway.`;
}

/** Hub Save confirmation. Names the fleet file and the seats the reconciler leads; the fallback stays. */
export function hubDefaultSavedText(input: {
  model: string;
  path?: string | null;
  seats?: string[] | null;
  unchanged?: string[] | null;
}): string {
  const bare = input.model.includes('/')
    ? input.model.slice(input.model.indexOf('/') + 1)
    : input.model;
  const seats = input.seats?.length ? ` for ${input.seats.join(', ')}` : '';
  const file = input.path ? ` Fleet file ${input.path}.` : '';
  const unchanged = input.unchanged?.length ? ` Unchanged: ${input.unchanged.join(', ')}.` : '';
  return `${bare} is now the hub default${seats}.${file} The LiteLLM fallback tail is unchanged.${unchanged}`;
}
const MODEL_REF_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9._:-]{1,120}$/;

const refList = (
  l: ModelAuthModelList | null | undefined,
  re: RegExp = MODEL_REF_RE,
): string[] | null =>
  l && Array.isArray(l.ids)
    ? l.ids.filter((id): id is string => typeof id === 'string' && re.test(id))
    : null;

/**
 * The picker for one subscription from the status report: the first signed-in provider entry of that family
 * (`main` first) that reports a model list. Options are the subscription's ids (never the gateway catalog, never a
 * made-up list); the current default is marked and added when absent; on hub/spoke gateways an id the running
 * gateway image does not list is shown but not submittable; on `hub-assistant` all CLI-reported models are
 * submittable and `defaultModels` overrides `defaultModel`. Null when not signed in or no picker fields.
 */
export function subscriptionModelPicker(
  t: ModelAuthTenant | null | undefined,
  kind: ModelAuthProviderKind,
  now = Date.now(),
): SubscriptionModelPicker | null {
  const isAssistant = isHubAssistantSlug(t?.slug);
  const idRe = isAssistant ? ASSISTANT_MODEL_ID_RE : MODEL_REF_RE;
  const agents = Array.isArray(t?.agents) ? [...t.agents] : [];
  agents.sort((a, b) => (a?.agentId === 'main' ? -1 : b?.agentId === 'main' ? 1 : 0));
  let entry: ModelAuthProviderStatus | null = null;
  let fallback: ModelAuthProviderStatus | null = null;
  for (const a of agents) {
    for (const p of Array.isArray(a?.providers) ? a.providers : []) {
      if (!p || providerKind(p.provider) !== kind || !p.models || typeof p.models !== 'object')
        continue;
      const state = deriveState(p, now);
      const active = isAssistant
        ? state === 'ok' || state === 'expiring' || state === 'cooldown'
        : state === 'ok' || state === 'expiring';
      if (!active) continue;
      if (refList(p.models, idRe) && !entry) entry = p;
      fallback ??= p;
    }
  }
  const p = entry ?? fallback;
  if (!p) return null;
  const assistantId = isAssistant ? normalizeAssistantProvider(kind) : null;
  const savedDefault = assistantId ? t?.defaultModels?.[assistantId] : null;
  const rawCurrent = savedDefault ?? p.defaultModel;
  const current = typeof rawCurrent === 'string' && idRe.test(rawCurrent) ? rawCurrent : null;
  const ids = refList(p.models, idRe);
  const pendingSave = isAssistant
    ? null
    : pendingDefaultModelSaveView(t?.pendingSaves?.[kind], kind, current);
  if (!ids)
    return {
      kind,
      enabled: false,
      reason: unreadableCatalogueReason(p.models?.error),
      current,
      options: [],
      ...(pendingSave ? { pendingSave } : {}),
    };
  const all = current && !ids.includes(current) ? [...ids, current] : [...ids];
  if (isAssistant) {
    return {
      kind,
      enabled: true,
      reason: null,
      current,
      options: all.map((id) => ({
        id,
        current: id === current,
        submittable: true,
        reason: null,
      })),
    };
  }
  const known = refList(p.gatewayModels, MODEL_REF_RE);
  const options = all.map((id) => {
    const submittable = known ? known.includes(id) : false;
    return {
      id,
      current: id === current,
      submittable,
      reason: submittable ? null : known ? PICKER_NOT_ON_GATEWAY : PICKER_UNCONFIRMED,
    };
  });
  return {
    kind,
    enabled: true,
    reason: null,
    current,
    options,
    ...(pendingSave ? { pendingSave } : {}),
  };
}

export interface SpokeSubscriptionTile {
  lines: SpokeSubscriptionLine[];
  reportedAt: string | null;
  stale: boolean;
  /** True for the spoke's pulse-admins: Sign in / Sign in again / Sign out / Refresh. */
  canManage: boolean;
  /**
   * True when hub admins manage this spoke's subscriptions from Hub Pulse: the tile is read-only for
   * everyone, with connection health and the effective default model still shown.
   */
  managedByHub?: boolean;
}

export const SPOKE_MANAGED_BY_HUB_NOTE =
  'Your Brightwire administrator manages these subscriptions. Ask them to connect a subscription or change its default model.';

/** The effective default model the gateway reports for one subscription (`main` first); null when none. */
export function reportedDefaultModel(
  t: ModelAuthTenant | null | undefined,
  kind: ModelAuthProviderKind,
): string | null {
  const agents = Array.isArray(t?.agents) ? [...t.agents] : [];
  agents.sort((a, b) => (a?.agentId === 'main' ? -1 : b?.agentId === 'main' ? 1 : 0));
  for (const a of agents)
    for (const p of Array.isArray(a?.providers) ? a.providers : [])
      if (
        p &&
        providerKind(p.provider) === kind &&
        typeof p.defaultModel === 'string' &&
        MODEL_REF_RE.test(p.defaultModel)
      )
        return p.defaultModel;
  return null;
}

export const SPOKE_STALE_NOTICE =
  'This status may be out of date: the workspace has not reported recently.';
export const SPOKE_FALLBACK_NOTE =
  "Your assistant uses your subscription first and falls back to Brightwire's pay-as-you-go models when it's used up.";

/** Spoke text per state, in plain language. Built from the state only; never from the account email. */
export function spokeLineMessage(
  state: ModelAuthState,
  cooldownUntil: string | null,
  opts: { admin?: boolean; connected?: boolean } = {},
): string {
  if (opts.connected === false)
    return "Not connected. Your assistant uses Brightwire's pay-as-you-go models.";
  if (state === 'ok' || state === 'expiring') return 'Signed in';
  if (state === 'cooldown')
    return `Subscription limit reached until ${formatUtc(cooldownUntil)}. Your assistant uses Brightwire's pay-as-you-go models until then.`;
  if (state === 'signin-required')
    return opts.admin
      ? 'Sign-in needed. Sign in again to keep using your subscription.'
      : 'Sign-in needed. Ask your Pulse admin to sign in again.';
  return 'Status not known yet';
}

/**
 * The agent a spoke sign-in is for: the tenant's main agent, unless the status report lists exactly one agent with
 * a browser sign-in provider (openai / xai) and that agent is not `main`; then that one. Spoke admins never pick an
 * agent (MS04b, kept simple on purpose).
 */
// Spoke sign-ins always target `main`: its credentials live in the gateway's shared auth store, which every seat
// reads through, so one sign-in serves the whole spoke (and the MS10 chain reconciler sees it for every seat). A
// pilot agent's agent-local sign-in (e.g. Brightwire `oauth-pilot`, 2026-09-28) must not capture the button.
export function spokeSignInAgent(_t?: ModelAuthTenant | null): string {
  return 'main';
}

/**
 * Null (tile hidden) when there is no report object, or for a viewer when the tenant reported no subscription
 * provider. `admin` adds the account email, the not-connected lines and `canManage`.
 */
export function spokeTile(
  t: ModelAuthTenant | null | undefined,
  now = Date.now(),
  opts: { admin?: boolean } = {},
): SpokeSubscriptionTile | null {
  if (!t || typeof t !== 'object') return null;
  const admin = Boolean(opts.admin);
  const managedByHub = t.management === 'hub';
  const canManage = admin && !managedByHub;
  const rows = modelAuthRows(
    [
      {
        ...t,
        slug: typeof t.slug === 'string' ? t.slug : 'tenant',
        agents: Array.isArray(t.agents) ? t.agents : [],
      },
    ],
    { includeEmail: admin, now },
  ).filter((r) => !r.notConnected);
  const lines: SpokeSubscriptionLine[] = rows.map((r) => ({
    provider: r.provider,
    kind: r.kind,
    label: r.providerLabel,
    state: r.state,
    connected: true,
    message: spokeLineMessage(r.state, r.cooldownUntil, { admin: canManage }),
    accountEmail: admin ? r.accountEmail : null,
    // The picker is a write control: none once the hub manages this spoke's subscriptions.
    picker: canManage && r.kind ? subscriptionModelPicker(t, r.kind, now) : null,
    ...(managedByHub && r.kind ? { defaultModel: reportedDefaultModel(t, r.kind) } : {}),
  }));
  if (admin) {
    for (const kind of SPOKE_PROVIDER_KINDS) {
      if (lines.some((l) => l.kind === kind)) continue;
      lines.push({
        provider: kind,
        kind,
        label: providerLabel(kind),
        state: 'unknown',
        connected: false,
        message: spokeLineMessage('unknown', null, { admin, connected: false }),
        accountEmail: null,
      });
    }
  }
  if (!lines.length) return null;
  return {
    lines,
    reportedAt: typeof t.reportedAt === 'string' ? t.reportedAt : null,
    stale: Boolean(t.stale),
    canManage,
    ...(managedByHub ? { managedByHub: true } : {}),
  };
}

/** `Spoke Pulse sign-in by admin@tenant.example` (the Control API records the actor itself too). */
export function spokeDirectiveReason(
  type: ModelAuthDirectiveType,
  email: string | null | undefined,
): string {
  const verb =
    type === 'model-auth-login'
      ? 'sign-in'
      : type === 'model-auth-logout'
        ? 'sign-out'
        : 'status refresh';
  const who =
    typeof email === 'string' && email.trim() ? email.trim().slice(0, 200) : 'a Pulse admin';
  return `Spoke Pulse ${verb} by ${who}`;
}

const ACTOR_EMAIL_RE = /^[^\s@<>()]+@[^\s@<>()]+$/;

/** The `actor` body field the Control API records for a tenant-token model-auth directive; null without an email. */
export function pulseActor(
  user: { email?: string | null; name?: string | null } | null | undefined,
): { email: string; name?: string } | null {
  const email = typeof user?.email === 'string' ? user.email.trim() : '';
  if (!email || email.length > 200 || !ACTOR_EMAIL_RE.test(email)) return null;
  const name =
    typeof user?.name === 'string'
      ? user.name
          // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .trim()
          .slice(0, 200)
      : '';
  return name ? { email, name } : { email };
}
