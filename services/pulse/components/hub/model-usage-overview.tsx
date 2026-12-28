import { formatUsd } from '@/lib/hub/control-api';
import {
  formatCostPerMillion,
  formatExactInt,
  formatTokens,
  type OverviewSummary,
} from '@/lib/hub/model-usage-analytics';
import { type SpendWindow, STATE_LABEL } from '@/lib/hub/spend';
import {
  formatPercent,
  formatReset,
  QUOTA_WARN_PERCENT,
  type SubscriptionAccount,
} from '@/lib/model-usage';
import { HubNotice, StateBadge } from './hub-ui';
import { BudgetProgressBar, ExecKpiCard } from './model-usage-chrome';

const STATE_TONE = {
  'hard-stop': 'down',
  unknown: 'unknown',
  'key-capped': 'degraded',
  'soft-alert': 'degraded',
  within: 'healthy',
  'no-budget': 'unknown',
} as const;

const EXHAUSTION_BADGE: Record<string, { label: string; cls: string }> = {
  block: {
    label: 'Hard stop',
    cls: 'border-brand-border bg-brand-surface-low text-brand-purple',
  },
  'warn-only': {
    label: 'Warn only',
    cls: 'border-brand-gold bg-[var(--color-status-degraded-bg)] text-brand-gold-deep',
  },
  throttle: {
    label: 'Throttle',
    cls: 'border-brand-purple-mid/30 bg-brand-surface-mid text-brand-purple',
  },
};

export interface OverviewViewProps {
  window: SpendWindow;
  summary: OverviewSummary;
  subscriptions: SubscriptionAccount[];
  subscriptionStale: boolean;
  spendNotice: string | null;
  subNotice: string | null;
  truncated: boolean;
  unavailableNotice: string | null;
  isAdmin: boolean;
}

export function ModelUsageOverview({
  window,
  summary,
  subscriptions,
  subscriptionStale,
  spendNotice,
  subNotice,
  truncated,
  unavailableNotice,
  isAdmin,
}: OverviewViewProps) {
  const windowLabel =
    window === '24h' ? 'last 24h' : window === '7d' ? 'last 7 days' : 'last 30 days';
  const hasPromptSplit = summary.promptTokens > 0 || summary.completionTokens > 0;
  const promptPct =
    hasPromptSplit && summary.promptTokens + summary.completionTokens > 0
      ? Math.round((summary.promptTokens / (summary.promptTokens + summary.completionTokens)) * 100)
      : null;

  const budgetTone =
    summary.spokesAtCap > 0
      ? 'critical'
      : summary.spokesSoftAlert > 0 || (summary.overallUtilizationPct ?? 0) >= 80
        ? 'warning'
        : 'healthy';

  return (
    <div className="space-y-8">
      {/* Notices & degraded data banners */}
      {spendNotice ? <HubNotice what="Metered spend" notice={spendNotice} /> : null}
      {truncated ? (
        <HubNotice>
          Spend log results hit the read cap for this window; totals shown are lower bounds.
        </HubNotice>
      ) : null}
      {unavailableNotice ? <HubNotice>Partially available: {unavailableNotice}.</HubNotice> : null}

      {/* Executive KPI Strip */}
      <section
        aria-label="Executive AI usage summary"
        className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
      >
        <ExecKpiCard
          label={`Metered spend (${windowLabel})`}
          value={formatUsd(summary.windowSpendUsd)}
          sub={`${formatExactInt(summary.totalRequests)} metered API request${summary.totalRequests === 1 ? '' : 's'} across ${summary.spokesTotal} workspace${summary.spokesTotal === 1 ? '' : 's'}`}
          icon="payments"
        />

        <ExecKpiCard
          label={`Tokens processed (${windowLabel})`}
          value={formatTokens(summary.totalTokens)}
          sub={
            summary.costPer1M != null
              ? `Blended ${formatCostPerMillion(summary.windowSpendUsd, summary.totalTokens)} · ${formatExactInt(summary.totalTokens)} exact`
              : `${formatExactInt(summary.totalTokens)} exact tokens`
          }
          icon="token"
        >
          {promptPct != null ? (
            <div className="space-y-1">
              <div className="flex justify-between text-[11px] text-brand-ink-soft tabular-nums">
                <span>
                  Input {promptPct}% ({formatTokens(summary.promptTokens)})
                </span>
                <span>
                  Output {100 - promptPct}% ({formatTokens(summary.completionTokens)})
                </span>
              </div>
              <div
                className="flex h-1.5 overflow-hidden rounded-full bg-brand-surface-mid"
                aria-hidden
              >
                <div className="bg-brand-purple" style={{ width: `${promptPct}%` }} />
                <div className="bg-brand-gold" style={{ width: `${100 - promptPct}%` }} />
              </div>
            </div>
          ) : null}
        </ExecKpiCard>

        <ExecKpiCard
          label="Fleet budget utilization"
          value={
            summary.overallUtilizationPct != null
              ? `${Math.round(summary.overallUtilizationPct)}%`
              : 'No caps'
          }
          sub={`${summary.spokesWithin} within · ${summary.spokesSoftAlert} alert · ${summary.spokesAtCap} at cap`}
          tone={budgetTone}
          icon="shield"
        >
          {summary.totalMonthlyBudgetUsd > 0 ? (
            <BudgetProgressBar
              spend={summary.totalPeriodSpendUsd}
              cap={summary.totalMonthlyBudgetUsd}
              alertPercent={80}
            />
          ) : null}
        </ExecKpiCard>

        <ExecKpiCard
          label="Active model providers"
          value={String(summary.providers.length + subscriptions.length)}
          sub={`${summary.providers.length} metered API · ${subscriptions.length} seat subscription${subscriptions.length === 1 ? '' : 's'}`}
          icon="hub"
        >
          <a
            href="/models"
            className="inline-flex items-center gap-1 text-xs font-semibold text-brand-purple underline"
          >
            Manage sign-ins &amp; failover
            <span className="material-symbol text-sm" aria-hidden>
              arrow_forward
            </span>
          </a>
        </ExecKpiCard>
      </section>

      {/* Governance Alerts & Action Queue */}
      {summary.alerts.length > 0 ? (
        <section
          aria-labelledby="governance-alerts-heading"
          className="rounded-2xl border border-brand-border bg-white p-5 shadow-brand-sm"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="material-symbol text-xl text-brand-gold-deep" aria-hidden>
                notifications_active
              </span>
              <h2 id="governance-alerts-heading" className="text-lg font-bold text-brand-purple">
                Active governance alerts ({summary.alerts.length})
              </h2>
            </div>
            <span className="text-xs text-brand-ink-soft">
              Real-time budget guardrails, burn spikes, quota pressure, and GitOps drift
            </span>
          </div>
          <ul className="space-y-2.5">
            {summary.alerts.map((alert) => (
              <li
                key={alert.id}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3 text-sm ${
                  alert.severity === 'critical'
                    ? 'border-[var(--color-status-down-fg)]/35 bg-[var(--color-status-down-bg)]/40'
                    : alert.severity === 'warning'
                      ? 'border-brand-gold bg-[var(--color-status-degraded-bg)]/45'
                      : 'border-brand-border bg-brand-surface-low'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <StateBadge
                      label={
                        alert.severity === 'critical'
                          ? 'Action required'
                          : alert.severity === 'warning'
                            ? 'Warning'
                            : 'Drift'
                      }
                      tone={
                        alert.severity === 'critical'
                          ? 'down'
                          : alert.severity === 'warning'
                            ? 'degraded'
                            : 'unknown'
                      }
                    />
                    <span className="font-semibold text-brand-ink">{alert.title}</span>
                  </div>
                  <p className="mt-1 text-xs text-brand-ink-soft">{alert.detail}</p>
                </div>
                <a
                  href={alert.href}
                  className="touch-target inline-flex shrink-0 items-center gap-1 rounded-full border border-brand-purple bg-white px-3 py-1.5 text-xs font-semibold text-brand-purple hover:bg-brand-purple hover:text-white"
                >
                  {alert.actionLabel}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Multi-Provider Matrix: Metered APIs + Seat Subscriptions */}
      <section aria-labelledby="multi-provider-heading" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="multi-provider-heading" className="text-xl font-bold text-brand-purple">
              Multi-provider visibility
            </h2>
            <p className="text-sm text-brand-ink-soft">
              Unified telemetry across pay-as-you-go API providers routed through the model gateway
              and fixed-seat enterprise subscriptions. Subscription quotas are tracked by window
              utilization, never fabricated as dollar prices.
            </p>
          </div>
          <a
            href={`/model-usage/attribution?window=${window}`}
            className="text-sm font-semibold text-brand-purple underline"
          >
            Explore full model &amp; token attribution →
          </a>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          {/* Metered API Providers */}
          <div className="rounded-2xl border border-brand-border bg-white p-5 shadow-brand-sm">
            <div className="mb-4 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-brand-purple">
                  Metered API providers ({windowLabel})
                </h3>
                <p className="text-xs text-brand-ink-soft">
                  Pay-as-you-go gateway spend, token volume, and unit cost by upstream provider
                </p>
              </div>
              <span className="rounded-full border border-brand-border bg-brand-surface-low px-2.5 py-0.5 text-xs font-semibold text-brand-purple">
                {summary.providers.length} active
              </span>
            </div>

            {summary.providers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-brand-border bg-brand-surface-low p-6 text-center text-sm text-brand-ink-soft">
                No metered API spend recorded in this window.
              </div>
            ) : (
              <ul className="space-y-4">
                {summary.providers.map((p) => (
                  <li
                    key={p.id}
                    className="rounded-xl border border-brand-border/80 bg-brand-surface-low/50 p-3.5"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <div>
                        <span className="font-bold text-brand-purple">{p.label}</span>
                        <span className="ml-2 text-xs text-brand-ink-soft">
                          {p.models.length} model{p.models.length === 1 ? '' : 's'} ·{' '}
                          {p.tenantCount} workspace{p.tenantCount === 1 ? '' : 's'}
                        </span>
                      </div>
                      <div className="text-right tabular-nums">
                        <span className="font-bold text-brand-ink">{formatUsd(p.spendUsd)}</span>
                        <span className="ml-1.5 text-xs text-brand-ink-soft">
                          ({p.sharePct.toFixed(1)}%)
                        </span>
                      </div>
                    </div>
                    <div
                      aria-hidden
                      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-brand-surface-mid"
                    >
                      <div
                        className="h-full rounded-full bg-brand-purple"
                        style={{ width: `${Math.min(Math.max(p.sharePct, 2), 100)}%` }}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-brand-ink-soft tabular-nums">
                      <span>
                        <strong className="text-brand-ink">{formatTokens(p.tokens)}</strong> tokens
                        {' · '}
                        {formatExactInt(p.requests)} req
                      </span>
                      <span>{formatCostPerMillion(p.spendUsd, p.tokens)}</span>
                    </div>
                    {p.models.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {p.models.slice(0, 4).map((m) => (
                          <span
                            key={m.name}
                            className="rounded-md border border-brand-border bg-white px-2 py-0.5 text-[11px] text-brand-ink-soft"
                          >
                            {m.name} · {formatUsd(m.spendUsd)}
                          </span>
                        ))}
                        {p.models.length > 4 ? (
                          <span className="rounded-md bg-brand-surface-mid px-2 py-0.5 text-[11px] text-brand-ink-soft">
                            +{p.models.length - 4} more
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Seat-Based Subscriptions */}
          <div className="rounded-2xl border border-brand-border bg-white p-5 shadow-brand-sm">
            <div className="mb-4 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-bold text-brand-purple">Fixed-seat subscriptions</h3>
                <p className="text-xs text-brand-ink-soft">
                  Linked ChatGPT / Codex, SuperGrok, Claude, and Cursor quota windows &amp;
                  per-agent token usage
                </p>
              </div>
              <span className="rounded-full border border-brand-border bg-brand-surface-low px-2.5 py-0.5 text-xs font-semibold text-brand-purple">
                {subscriptions.length} linked
              </span>
            </div>

            {subNotice ? <HubNotice>{subNotice}</HubNotice> : null}
            {subscriptionStale ? (
              <p
                role="status"
                className="mb-3 rounded-xl border border-brand-gold bg-brand-surface-low p-2.5 text-xs text-brand-gold-deep"
              >
                The latest subscription telemetry report is stale. Window percents and token totals
                reflect the last received snapshot.
              </p>
            ) : null}

            {subscriptions.length === 0 && !subNotice ? (
              <div className="rounded-xl border border-dashed border-brand-border bg-brand-surface-low p-6 text-center text-sm text-brand-ink-soft">
                <p>No linked subscription accounts have reported telemetry yet.</p>
                <a
                  href="/models"
                  className="mt-2 inline-block font-semibold text-brand-purple underline"
                >
                  Connect a provider in Models &amp; Subscriptions →
                </a>
              </div>
            ) : (
              <div className="space-y-3.5">
                {subscriptions.map((account) => (
                  <article
                    key={account.key}
                    className="rounded-xl border border-brand-border/80 bg-brand-surface-low/50 p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <h4 className="font-bold text-brand-purple">{account.label}</h4>
                        <p className="text-xs text-brand-ink-soft">
                          {[account.plan, account.email].filter(Boolean).join(' · ') ||
                            account.provider}
                        </p>
                      </div>
                      <StateBadge
                        label={
                          account.exhausted
                            ? 'Quota exhausted'
                            : account.warn
                              ? 'Near limit'
                              : 'Healthy'
                        }
                        tone={account.exhausted ? 'down' : account.warn ? 'degraded' : 'healthy'}
                      />
                    </div>

                    {account.windows.length > 0 ? (
                      <ul className="mt-3 space-y-2">
                        {account.windows.map((w) => (
                          <li key={w.label}>
                            <div className="flex items-baseline justify-between text-xs">
                              <span className="font-semibold text-brand-ink">
                                {w.label} window · {formatPercent(w.usedPercent)} used
                              </span>
                              <span className="text-brand-ink-soft">{formatReset(w.resetAt)}</span>
                            </div>
                            <div
                              aria-hidden
                              className="mt-1 h-1.5 w-full rounded-full bg-brand-surface-mid"
                            >
                              <div
                                className="h-1.5 rounded-full"
                                style={{
                                  width: `${Math.min(w.usedPercent, 100)}%`,
                                  backgroundColor:
                                    w.usedPercent >= QUOTA_WARN_PERCENT ? '#c98500' : '#331956',
                                }}
                              />
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-2 text-xs text-brand-ink-soft">
                        {account.exhausted
                          ? 'Included quota exhausted (provider did not report an exact percent).'
                          : 'No quota window snapshot reported yet.'}
                      </p>
                    )}

                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-brand-border/60 pt-2 text-xs text-brand-ink-soft">
                      <span>Quota-exhausted fallbacks: {account.fallbacks}</span>
                      {account.tokensByAgent.length > 0 ? (
                        <span className="tabular-nums">
                          {formatTokens(account.tokensByAgent.reduce((s, r) => s + r.total, 0))}{' '}
                          tokens across {account.tokensByAgent.length} agent
                          {account.tokensByAgent.length === 1 ? '' : 's'}
                        </span>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Workspace (Hub + Spokes) Budget Health Grid */}
      <section aria-labelledby="workspace-health-heading" className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 id="workspace-health-heading" className="text-xl font-bold text-brand-purple">
              Hub &amp; spoke budget health
            </h2>
            <p className="text-sm text-brand-ink-soft">
              Live period spend against monthly guardrails, ranked by budget pressure.
            </p>
          </div>
          <a
            href="/model-usage/budgets"
            className="touch-target inline-flex items-center gap-1.5 rounded-full border border-brand-purple bg-brand-purple px-4 py-1.5 text-xs font-semibold text-white hover:bg-brand-purple-mid"
          >
            <span className="material-symbol text-sm" aria-hidden>
              tune
            </span>
            {isAdmin ? 'Configure budgets & guardrails' : 'View budgets & guardrails'}
          </a>
        </div>

        {summary.spokeHealth.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-brand-border bg-white p-8 text-center text-sm text-brand-ink-soft">
            No hub or spoke spend telemetry is available yet.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {summary.spokeHealth.map((s) => {
              const ex = EXHAUSTION_BADGE[s.onExhaustion] ?? EXHAUSTION_BADGE.block;
              return (
                <article
                  key={s.slug}
                  className="flex flex-col justify-between rounded-2xl border border-brand-border bg-white p-4 shadow-brand-sm"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <h3 className="font-bold text-brand-purple">{s.slug}</h3>
                          {s.isHub ? (
                            <span className="rounded-full bg-brand-surface-mid px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-brand-purple">
                              Hub
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-xs text-brand-ink-soft tabular-nums">
                          {windowLabel}: {formatUsd(s.windowSpendUsd)} · {formatTokens(s.tokens)}{' '}
                          tokens
                        </p>
                      </div>
                      <StateBadge label={STATE_LABEL[s.state]} tone={STATE_TONE[s.state]} />
                    </div>

                    <div className="mt-3">
                      <BudgetProgressBar
                        spend={s.periodSpendUsd}
                        cap={s.capUsd}
                        alertPercent={s.alertPercent}
                      />
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-brand-border/60 pt-2.5 text-xs">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${ex.cls}`}
                      >
                        {ex.label}
                      </span>
                      {s.resetAt ? (
                        <span className="text-brand-ink-soft">Resets {s.resetAt.slice(0, 10)}</span>
                      ) : null}
                    </div>
                    <a
                      href={`/model-usage/budgets?target=${encodeURIComponent(s.slug)}`}
                      className="font-semibold text-brand-purple underline"
                    >
                      {isAdmin ? 'Edit guardrail' : 'Inspect'}
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Footer Cross-Navigation */}
      <footer className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-brand-border bg-brand-surface-low px-4 py-3 text-xs text-brand-ink-soft">
        <span>
          Looking for cloud infrastructure costs (GCP / Azure compute, storage, networking)?
        </span>
        <a href="/spend" className="font-semibold text-brand-purple underline">
          Open Cloud spend →
        </a>
      </footer>
    </div>
  );
}
