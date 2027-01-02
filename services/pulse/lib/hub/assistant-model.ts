/**
 * Pure, client-safe view models for Hub Pulse `/assistant` (HAA phase 4d + unified model-auth).
 *
 * Security invariant: OAuth tokens, refresh tokens, API keys, prompt text, reply bodies, and turn handles
 * NEVER enter this model, browser state, or logs. Every normalizer uses an explicit field allowlist.
 */

import {
  ASSISTANT_MODEL_ID_RE,
  type AssistantProviderId,
  DEFAULT_ASSISTANT_FAILOVER_ORDER,
  deriveState,
  formatUtc,
  type ModelAuthTenant,
  normalizeAssistantFailoverOrder,
  normalizeAssistantProvider,
  providerLabel,
  quotaSummary,
  toIso,
  toMs,
} from '@/lib/model-auth';

export type AssistantAvailability = 'online' | 'working' | 'quota-cooldown' | 'offline';

export const ASSISTANT_AVAILABILITY_LABELS: Record<AssistantAvailability, string> = {
  online: 'online',
  working: 'working',
  'quota-cooldown': 'quota-cooldown',
  offline: 'offline',
};

export function availabilityTone(
  a: AssistantAvailability,
): 'healthy' | 'degraded' | 'down' | 'unknown' {
  if (a === 'online') return 'healthy';
  if (a === 'working' || a === 'quota-cooldown') return 'degraded';
  return 'down';
}

export interface AssistantResponderRow {
  name: string;
  routeType: 'queue' | 'webhook';
  status: AssistantAvailability;
  activeClaims: number;
  reportedAt: string | null;
  cooldownUntil: string | null;
  kinds: string[];
}

export interface AssistantTurnRow {
  id: string;
  postId: string;
  kind: string;
  door: string | null;
  rule: string | null;
  status: 'pending' | 'waking' | 'acked' | 'handled';
  responder: string | null;
  createdAt: string | null;
  receivedAt: string | null;
  ackedAt: string | null;
  wakingUntil: string | null;
  replyState: string | null;
  closedReason: string | null;
  progress: string | null;
  stuck: boolean;
}

export type HaaProviderId = AssistantProviderId;

export const DEFAULT_FAILOVER_ORDER: readonly HaaProviderId[] = DEFAULT_ASSISTANT_FAILOVER_ORDER;

export type HaaSubscriptionStatus = 'connected' | 'quota-cooldown' | 'auth-missing';

export interface ReportedHarnessStatus {
  provider: HaaProviderId;
  status: HaaSubscriptionStatus;
  cooldownUntil: string | null;
  accountEmail: string | null;
  defaultModel: string | null;
}

export interface AssistantStatusPayload {
  enabled: boolean;
  availability: AssistantAvailability;
  responders: AssistantResponderRow[];
  turns: AssistantTurnRow[];
  failoverOrder: HaaProviderId[];
  defaultModels: Partial<Record<HaaProviderId, string>>;
  reportedAt: string | null;
  subscriptions: ReportedHarnessStatus[];
}

export interface HaaSubscriptionItem {
  id: HaaProviderId;
  label: string;
  status: HaaSubscriptionStatus;
  defaultModel: string | null;
  cooldownUntil: string | null;
  accountEmail: string | null;
  quota: string | null;
  message: string;
}

export interface HaaSubscriptionSummary {
  /** Active primary provider (first connected provider in failover order), or null when none are connected. */
  primary: HaaSubscriptionItem | null;
  /** Active default model for the primary provider (null when using the CLI's default). */
  activeModel: string | null;
  /** Ordered failover chain (matching `failoverOrder`). */
  failoverOrder: HaaSubscriptionItem[];
  /** Subscriptions currently in quota cooldown. */
  cooldowns: HaaSubscriptionItem[];
}

export const TURN_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;

export const TOKEN_SAFETY_NOTE =
  'OAuth tokens stay strictly on the responder host or gateway and never enter Hub Pulse, browser state, or logs.';

const VALID_AVAIL = new Set<AssistantAvailability>([
  'online',
  'working',
  'quota-cooldown',
  'offline',
]);
const VALID_TURN_STATUS = new Set<AssistantTurnRow['status']>([
  'pending',
  'waking',
  'acked',
  'handled',
]);
const VALID_SUB_STATUS = new Set<HaaSubscriptionStatus>([
  'connected',
  'quota-cooldown',
  'auth-missing',
]);

function safeString(v: unknown, max = 120): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function safeModelId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return ASSISTANT_MODEL_ID_RE.test(trimmed) ? trimmed : null;
}

export function mapProviderToHaaId(raw: string | null | undefined): HaaProviderId | null {
  return normalizeAssistantProvider(raw);
}

export function normalizeFailoverOrder(input: unknown): HaaProviderId[] {
  return normalizeAssistantFailoverOrder(input);
}

/** Validate a configured Hub Open WebUI URL: relative `/` or `https://` without credentials. */
export function safeChatUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!v || v.length > 500) return null;
  if (v.startsWith('/') && !v.startsWith('//')) {
    return /^\/[A-Za-z0-9./_-]*$/.test(v) ? v : null;
  }
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Resolve the Hub Admin Assistant Open WebUI URL from configured service URLs.
 * Prefers dedicated `assistant-chat` (`ASSISTANT_CHAT_URL`) so hubs that keep Mattermost
 * on `chat` (`CHAT_URL`) do not collide; falls back to `chat` on Open WebUI-first hubs.
 */
export function resolveAssistantChatUrl(
  serviceUrls: Record<string, string | undefined> | null | undefined,
): string | null {
  if (!serviceUrls) return null;
  const dedicated = safeChatUrl(serviceUrls['assistant-chat'] ?? serviceUrls.assistantchat);
  if (dedicated) return dedicated;
  return safeChatUrl(serviceUrls.chat);
}

/**
 * Build the direct Open WebUI OIDC login URL so an authenticated hub admin lands
 * straight in the shared Keycloak SSO flow instead of Open WebUI's sign-in button page (#96).
 */
export function assistantChatSsoUrl(chatUrl: string | null | undefined): string | null {
  const valid = safeChatUrl(chatUrl);
  if (!valid) return null;
  if (valid.startsWith('/')) {
    return `${valid.replace(/\/+$/, '')}/oauth/oidc/login`;
  }
  const url = new URL(valid);
  const basePath = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${basePath}/oauth/oidc/login`;
}

/** True when `chatUrl` is relative or shares the same origin as `pulsePublicUrl`. */
export function isSameOriginChat(
  chatUrl: string | null,
  pulsePublicUrl: string | null | undefined,
): boolean {
  if (!chatUrl) return false;
  if (chatUrl.startsWith('/')) return true;
  if (!pulsePublicUrl) return false;
  try {
    return new URL(chatUrl).origin === new URL(pulsePublicUrl).origin;
  } catch {
    return false;
  }
}

/** Explicit allowlist normalizer for Control API `/api/hub/assistant/status`. Never forwards secrets/tokens. */
export function sanitizeAssistantStatus(raw: unknown): AssistantStatusPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const availability = VALID_AVAIL.has(o.availability as AssistantAvailability)
    ? (o.availability as AssistantAvailability)
    : 'offline';

  const responders: AssistantResponderRow[] = [];
  if (Array.isArray(o.responders)) {
    for (const item of o.responders) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const name = safeString(r.name, 64);
      if (!name) continue;
      const status = VALID_AVAIL.has(r.status as AssistantAvailability)
        ? (r.status as AssistantAvailability)
        : 'offline';
      responders.push({
        name,
        routeType: r.routeType === 'webhook' ? 'webhook' : 'queue',
        status,
        activeClaims:
          typeof r.activeClaims === 'number' && Number.isFinite(r.activeClaims)
            ? Math.max(0, Math.floor(r.activeClaims))
            : 0,
        reportedAt: toIso(r.reportedAt),
        cooldownUntil: toIso(r.cooldownUntil),
        kinds: Array.isArray(r.kinds)
          ? r.kinds.filter((k): k is string => typeof k === 'string').slice(0, 8)
          : [],
      });
    }
  }

  const turns: AssistantTurnRow[] = [];
  if (Array.isArray(o.turns)) {
    for (const item of o.turns) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const t = item as Record<string, unknown>;
      const id = safeString(t.id, 128);
      if (!id) continue;
      const status = VALID_TURN_STATUS.has(t.status as AssistantTurnRow['status'])
        ? (t.status as AssistantTurnRow['status'])
        : 'pending';
      turns.push({
        id,
        postId: safeString(t.postId, 128) ?? '',
        kind: safeString(t.kind, 32) ?? 'turn',
        door: safeString(t.door, 48),
        rule: safeString(t.rule, 64),
        status,
        responder: safeString(t.responder, 64),
        createdAt: toIso(t.createdAt),
        receivedAt: toIso(t.receivedAt),
        ackedAt: toIso(t.ackedAt),
        wakingUntil: toIso(t.wakingUntil),
        replyState: safeString(t.replyState, 32),
        closedReason: safeString(t.closedReason, 64),
        progress: safeString(t.progress, 240),
        stuck: t.stuck === true,
      });
    }
  }

  const defaultModels: Partial<Record<HaaProviderId, string>> = {};
  if (o.defaultModels && typeof o.defaultModels === 'object' && !Array.isArray(o.defaultModels)) {
    for (const [k, v] of Object.entries(o.defaultModels as Record<string, unknown>)) {
      const id = mapProviderToHaaId(k);
      const model = safeModelId(v);
      if (id && model) defaultModels[id] = model;
    }
  }

  const subscriptions: ReportedHarnessStatus[] = [];
  if (Array.isArray(o.subscriptions)) {
    for (const item of o.subscriptions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      const provider = mapProviderToHaaId(typeof s.provider === 'string' ? s.provider : null);
      if (!provider) continue;
      const status = VALID_SUB_STATUS.has(s.status as HaaSubscriptionStatus)
        ? (s.status as HaaSubscriptionStatus)
        : 'auth-missing';
      subscriptions.push({
        provider,
        status,
        cooldownUntil: toIso(s.cooldownUntil),
        accountEmail: safeString(s.accountEmail, 120),
        defaultModel: safeModelId(s.defaultModel),
      });
    }
  }

  return {
    enabled: o.enabled === true,
    availability,
    responders,
    turns,
    failoverOrder: normalizeFailoverOrder(o.failoverOrder),
    defaultModels,
    reportedAt: toIso(o.reportedAt),
    subscriptions,
  };
}

export function subscriptionTone(
  status: HaaSubscriptionStatus,
): 'healthy' | 'degraded' | 'down' | 'unknown' {
  if (status === 'connected') return 'healthy';
  if (status === 'quota-cooldown') return 'degraded';
  return 'down';
}

export function formatCooldownRemaining(
  untilIso: string | null | undefined,
  now = Date.now(),
): string | null {
  const end = toMs(untilIso);
  if (end === null || end <= now) return null;
  const totalSeconds = Math.ceil((end - now) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/**
 * Build the HAA AI Model Subscriptions list in failover priority order by merging Control API
 * `hub-assistant` model-auth status and responder-reported harness statuses. Strict allowlist: no tokens.
 */
export function buildHaaSubscriptions({
  modelAuth = null,
  status = null,
  order,
  now = Date.now(),
}: {
  modelAuth?: ModelAuthTenant | null;
  status?: AssistantStatusPayload | null;
  order?: readonly HaaProviderId[];
  now?: number;
}): HaaSubscriptionItem[] {
  const failoverOrder = normalizeFailoverOrder(
    order ?? modelAuth?.failoverOrder ?? status?.failoverOrder,
  );

  const byModelAuth = new Map<
    HaaProviderId,
    {
      status: HaaSubscriptionStatus;
      cooldownUntil: string | null;
      accountEmail: string | null;
      quota: string | null;
      defaultModel: string | null;
    }
  >();
  for (const agent of Array.isArray(modelAuth?.agents) ? modelAuth.agents : []) {
    for (const p of Array.isArray(agent?.providers) ? agent.providers : []) {
      const id = mapProviderToHaaId(p?.provider);
      if (!id) continue;
      const derived = deriveState(p, now);
      const mapped: HaaSubscriptionStatus =
        derived === 'ok' || derived === 'expiring'
          ? 'connected'
          : derived === 'cooldown'
            ? 'quota-cooldown'
            : 'auth-missing';
      const cdMs = Math.max(
        toMs(p.health?.cooldownUntil) ?? 0,
        toMs(p.health?.disabledUntil) ?? 0,
        toMs(p.cooldownUntil) ?? 0,
      );
      const cooldownUntil = cdMs > now ? new Date(cdMs).toISOString() : null;
      const existing = byModelAuth.get(id);
      if (!existing || (existing.status === 'auth-missing' && mapped !== 'auth-missing')) {
        byModelAuth.set(id, {
          status: mapped,
          cooldownUntil,
          accountEmail: safeString(p.accountEmail, 120),
          quota: quotaSummary(p.usage),
          defaultModel: safeModelId(p.defaultModel),
        });
      }
    }
  }

  const byReported = new Map<HaaProviderId, ReportedHarnessStatus>();
  for (const s of status?.subscriptions ?? []) {
    byReported.set(s.provider, s);
  }

  return failoverOrder.map((id) => {
    const ma = byModelAuth.get(id);
    const rep = byReported.get(id);

    const subStatus: HaaSubscriptionStatus = ma?.status ?? rep?.status ?? 'auth-missing';
    const cooldownUntil =
      subStatus === 'quota-cooldown' ? (ma?.cooldownUntil ?? rep?.cooldownUntil ?? null) : null;
    const accountEmail = ma?.accountEmail ?? rep?.accountEmail ?? null;
    const quota = ma?.quota ?? null;
    const defaultModel =
      safeModelId(modelAuth?.defaultModels?.[id]) ??
      safeModelId(status?.defaultModels?.[id]) ??
      ma?.defaultModel ??
      rep?.defaultModel ??
      null;

    let message: string;
    if (subStatus === 'connected') {
      message = 'Connected via token-safe OAuth.';
    } else if (subStatus === 'quota-cooldown') {
      const rem = formatCooldownRemaining(cooldownUntil, now);
      message = cooldownUntil
        ? `Quota cooldown until ${formatUtc(cooldownUntil)}${rem ? ` (${rem} remaining)` : ''}.`
        : 'Quota cooldown active.';
    } else {
      message = 'Not signed in.';
    }

    return {
      id,
      label: providerLabel(id),
      status: subStatus,
      defaultModel,
      cooldownUntil,
      accountEmail,
      quota,
      message,
    };
  });
}

/** Compact summary for Panel 3 on `/assistant`: active primary provider, active model, failover order, and cooldowns. */
export function summarizeHaaSubscriptions(
  subscriptions: readonly HaaSubscriptionItem[],
): HaaSubscriptionSummary {
  const primary = subscriptions.find((s) => s.status === 'connected') ?? null;
  const activeModel = primary?.defaultModel ?? null;
  const cooldowns = subscriptions.filter((s) => s.status === 'quota-cooldown');
  return {
    primary,
    activeModel,
    failoverOrder: [...subscriptions],
    cooldowns,
  };
}
