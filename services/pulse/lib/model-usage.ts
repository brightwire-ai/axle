/**
 * Model usage view model (hub and spoke Pulse).
 *
 * Section 1 is LiteLLM metered spend in dollars (the existing cost story on the hub,
 * the tenant spend buckets on a spoke). Section 2 is subscription quota: percent of
 * the current window, reset time, tokens per agent, and quota-exhausted fallbacks.
 * Subscription rows are never shown as dollars.
 *
 * A shared OAuth profile is reported once per agent. Totals are the max per agent
 * and the max fallback count, not a sum.
 */

import type { TenantSpend, TenantSpendBucket } from './control-api';
import {
  deriveState,
  type ModelAuthProviderKind,
  type ModelAuthState,
  type ModelAuthTenant,
  providerKind,
  providerLabel,
  toMs,
  worstState,
} from './model-auth';

export const QUOTA_WARN_PERCENT = 80;

export interface QuotaWindowView {
  label: string;
  usedPercent: number;
  resetAt: number | null;
}

export interface AgentTokenView {
  agentId: string;
  prompt: number;
  completion: number;
  total: number;
}

export interface SubscriptionAccount {
  key: string;
  provider: string;
  label: string;
  plan: string | null;
  email: string | null;
  windows: QuotaWindowView[];
  exhausted: boolean;
  fallbacks: number;
  tokensByAgent: AgentTokenView[];
  /** At least one window is at or over QUOTA_WARN_PERCENT, or the provider said the quota is used up. */
  warn: boolean;
}

export interface MeteredRow {
  name: string;
  spendUsd: number;
  requests: number;
}

export interface MeteredSpend {
  since: string | null;
  until: string | null;
  windowSpendUsd: number | null;
  byAgent: MeteredRow[];
  byModel: MeteredRow[];
  truncated: boolean;
}

export function maySeeQuotaWarning(
  roles: readonly string[] | undefined,
  mode: 'hub' | 'spoke',
): boolean {
  const has = (role: string) => Boolean(roles?.includes(role));
  if (mode === 'hub') return has('hub-admin');
  return has('spoke-admin') || has('pulse-admin');
}

function finite(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function count(v: unknown): number {
  const n = finite(v);
  if (n === null || n < 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

function windowsOf(usage: { windows?: unknown[] | null } | null | undefined): QuotaWindowView[] {
  if (!usage || !Array.isArray(usage.windows)) return [];
  const out: QuotaWindowView[] = [];
  for (const raw of usage.windows) {
    if (!raw || typeof raw !== 'object') continue;
    const w = raw as Record<string, unknown>;
    const pct = finite(w.usedPercent);
    if (pct === null) continue;
    let resetAt = finite(w.resetAt);
    if (resetAt === null && typeof w.resetAt === 'string' && Number.isFinite(Date.parse(w.resetAt)))
      resetAt = Date.parse(w.resetAt);
    out.push({
      label: String(w.label || 'window').slice(0, 24),
      usedPercent: Math.min(100, Math.max(0, pct)),
      resetAt: resetAt && resetAt > 0 ? Math.round(resetAt) : null,
    });
  }
  return out;
}

function mergeWindows(current: QuotaWindowView[], incoming: QuotaWindowView[]): QuotaWindowView[] {
  const byLabel = new Map<string, QuotaWindowView>();
  for (const w of [...current, ...incoming]) {
    const prev = byLabel.get(w.label);
    if (!prev || w.usedPercent >= prev.usedPercent) byLabel.set(w.label, { ...prev, ...w });
  }
  return [...byLabel.values()];
}

function tokensOf(
  usage:
    | {
        tokensByAgent?:
          | { agentId?: string; prompt?: number; completion?: number; total?: number }[]
          | null;
      }
    | null
    | undefined,
): AgentTokenView[] {
  if (!usage || !Array.isArray(usage.tokensByAgent)) return [];
  const out: AgentTokenView[] = [];
  for (const row of usage.tokensByAgent) {
    if (!row || typeof row.agentId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.agentId))
      continue;
    out.push({
      agentId: row.agentId,
      prompt: count(row.prompt),
      completion: count(row.completion),
      total: count(row.total),
    });
  }
  return out;
}

function maxTokens(current: AgentTokenView[], incoming: AgentTokenView[]): AgentTokenView[] {
  const byId = new Map<string, AgentTokenView>();
  for (const row of [...current, ...incoming]) {
    const prev = byId.get(row.agentId);
    if (!prev) byId.set(row.agentId, { ...row });
    else
      byId.set(row.agentId, {
        agentId: row.agentId,
        prompt: Math.max(prev.prompt, row.prompt),
        completion: Math.max(prev.completion, row.completion),
        total: Math.max(prev.total, row.total),
      });
  }
  return [...byId.values()].sort((a, b) => b.total - a.total || a.agentId.localeCompare(b.agentId));
}

/** One row per linked subscription account. Email is omitted unless includeEmail is set. */
export function subscriptionAccounts(
  tenant: ModelAuthTenant | null,
  opts: { includeEmail: boolean },
): SubscriptionAccount[] {
  const grouped = new Map<string, SubscriptionAccount>();
  for (const agent of tenant?.agents ?? []) {
    for (const provider of agent.providers ?? []) {
      const usage = provider.usage;
      const kind = providerKind(provider.provider) ?? provider.provider;
      const email =
        typeof provider.accountEmail === 'string' && provider.accountEmail
          ? provider.accountEmail
          : null;
      const key = `${kind}|${(email ?? '').toLowerCase()}`;
      const windows = windowsOf(usage);
      const tokens = tokensOf(usage);
      const fallbacks = count(usage?.fallbacks);
      const exhausted = usage?.exhausted === true;
      const plan =
        typeof usage?.plan === 'string' && usage.plan.trim()
          ? usage.plan.trim().slice(0, 80)
          : null;
      const prev = grouped.get(key);
      if (!prev) {
        grouped.set(key, {
          key,
          provider: provider.provider,
          label: providerLabel(provider.provider),
          plan,
          email: opts.includeEmail ? email : null,
          windows,
          exhausted,
          fallbacks,
          tokensByAgent: tokens,
          warn: false,
        });
      } else {
        prev.windows = mergeWindows(prev.windows, windows);
        prev.tokensByAgent = maxTokens(prev.tokensByAgent, tokens);
        prev.fallbacks = Math.max(prev.fallbacks, fallbacks);
        prev.exhausted = prev.exhausted || exhausted;
        if (!prev.plan && plan) prev.plan = plan;
        if (opts.includeEmail && !prev.email && email) prev.email = email;
      }
    }
  }
  const accounts = [...grouped.values()].sort(
    (a, b) => a.label.localeCompare(b.label) || (a.email ?? '').localeCompare(b.email ?? ''),
  );
  return accounts.map((account, i) => {
    account.warn =
      account.exhausted || account.windows.some((w) => w.usedPercent >= QUOTA_WARN_PERCENT);
    if (!opts.includeEmail)
      account.key = `${providerKind(account.provider) ?? account.provider}|${i}`;
    return account;
  });
}

export function quotaWarnings(
  accounts: readonly SubscriptionAccount[],
  roles: readonly string[] | undefined,
  mode: 'hub' | 'spoke',
): string[] {
  if (!maySeeQuotaWarning(roles, mode)) return [];
  return accounts
    .filter((a) => a.warn)
    .map((a) => {
      const hot = a.windows.filter((w) => w.usedPercent >= QUOTA_WARN_PERCENT);
      if (hot.length) {
        const bits = hot.map((w) => `${w.label} ${Math.round(w.usedPercent)}%`).join(', ');
        return `${a.label} is at ${bits} of its current quota.`;
      }
      return `${a.label} reported that its included quota is used up. The percent was not in the provider response.`;
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Subscription waterfall (hub cost pages: the chat chain beside the LiteLLM dollars)
//
// The chat chain is xAI subscription -> OpenAI subscription -> litellm/default. These rows are percent of the
// quota window and state only; a subscription has no dollar price to show next to the proxy spend.

export interface SubscriptionProviderView {
  /** Stable React key. */
  key: string;
  provider: string;
  label: string;
  plan: string | null;
  state: ModelAuthState;
  /** Latest cooldown / disabled-until still in the future (ISO), when the state is a cooldown. */
  cooldownUntil: string | null;
  windows: QuotaWindowView[];
  fallbacks: number;
}

/** Chain order: xai first, then openai, then anything else the gateway reported. */
const WATERFALL_ORDER: readonly ModelAuthProviderKind[] = ['xai', 'openai'];

/**
 * One row per linked subscription account (provider and account), worst state across the agents that share it,
 * quota windows merged to the higher percent. Empty when the tenant reported no sign-in.
 */
export function waterfallProviders(
  tenant: ModelAuthTenant | null | undefined,
  now = Date.now(),
): SubscriptionProviderView[] {
  if (!tenant || typeof tenant !== 'object') return [];
  const grouped = new Map<
    string,
    {
      kind: string;
      provider: string;
      plan: string | null;
      states: ModelAuthState[];
      cooldown: number[];
      windows: QuotaWindowView[];
      fallbacks: number;
    }
  >();
  for (const agent of Array.isArray(tenant.agents) ? tenant.agents : []) {
    if (!agent || typeof agent.agentId !== 'string') continue;
    for (const p of Array.isArray(agent.providers) ? agent.providers : []) {
      if (!p || typeof p.provider !== 'string' || !p.provider) continue;
      const kind = providerKind(p.provider) ?? p.provider;
      const email =
        typeof p.accountEmail === 'string' && p.accountEmail ? p.accountEmail.toLowerCase() : '';
      const g = grouped.get(`${kind}|${email}`) ?? {
        kind,
        provider: p.provider,
        plan: null,
        states: [],
        cooldown: [],
        windows: [],
        fallbacks: 0,
      };
      g.states.push(deriveState(p, now));
      const cd = Math.max(toMs(p.health?.cooldownUntil) ?? 0, toMs(p.health?.disabledUntil) ?? 0);
      if (cd > now) g.cooldown.push(cd);
      const plan =
        typeof p.usage?.plan === 'string' && p.usage.plan.trim()
          ? p.usage.plan.trim().slice(0, 80)
          : null;
      if (!g.plan && plan) g.plan = plan;
      g.windows = mergeWindows(g.windows, windowsOf(p.usage));
      g.fallbacks = Math.max(g.fallbacks, count(p.usage?.fallbacks));
      grouped.set(`${kind}|${email}`, g);
    }
  }
  const rank = (kind: string) => {
    const i = WATERFALL_ORDER.indexOf(kind as ModelAuthProviderKind);
    return i === -1 ? WATERFALL_ORDER.length : i;
  };
  return [...grouped.values()]
    .sort((a, b) => rank(a.kind) - rank(b.kind) || a.provider.localeCompare(b.provider))
    .map((g, i) => ({
      key: `${g.kind}|${i}`,
      provider: g.provider,
      label: providerLabel(g.provider),
      plan: g.plan,
      state: worstState(g.states),
      cooldownUntil: g.cooldown.length ? new Date(Math.max(...g.cooldown)).toISOString() : null,
      windows: g.windows,
      fallbacks: g.fallbacks,
    }));
}

function bucketRows(bucket: Record<string, TenantSpendBucket> | undefined): MeteredRow[] {
  return Object.entries(bucket ?? {})
    .map(([name, b]) => ({
      name,
      spendUsd: finite(b?.spendUsd) ?? 0,
      requests: count(b?.requests),
    }))
    .filter((r) => r.name)
    .sort((a, b) => b.spendUsd - a.spendUsd || a.name.localeCompare(b.name));
}

/** Spoke LiteLLM spend. Persona buckets are the agent rows. */
export function meteredFromTenantSpend(body: TenantSpend | null | undefined): MeteredSpend {
  return {
    since: typeof body?.since === 'string' ? body.since : null,
    until: typeof body?.until === 'string' ? body.until : null,
    windowSpendUsd: finite(body?.windowSpendUsd),
    byAgent: bucketRows(body?.byPersona),
    byModel: bucketRows(body?.byModel),
    truncated: body?.truncated === true,
  };
}

export function formatReset(resetAt: number | null): string {
  if (resetAt === null) return 'Reset time not reported';
  const d = new Date(resetAt);
  if (Number.isNaN(d.getTime())) return 'Reset time not reported';
  return `Resets ${d.toISOString().replace('T', ' ').slice(0, 16)} UTC`;
}

export function formatPercent(usedPercent: number): string {
  const rounded = Math.round(usedPercent * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}
