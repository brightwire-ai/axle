import type { ReactNode } from 'react';
import { BarChartView, themeFromBrand } from '@/components/dashboards/v2/charts';
import { formatUsd } from '@/lib/hub/control-api';
import { CHAIN_FALLBACK_NOTE, FALLBACK_NOTE } from '@/lib/hub/costs';
import {
  formatPercent,
  formatReset,
  type MeteredSpend,
  QUOTA_WARN_PERCENT,
  type SubscriptionAccount,
} from '@/lib/model-usage';

const THEME = themeFromBrand('#331956', 'light');

function ChartFrame({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <figure className="dv2-block dv2-frame dv2-frame-chart">
      <figcaption className="dv2-block-head">
        <h3>{title}</h3>
        {subtitle ? <p>{subtitle}</p> : null}
      </figcaption>
      {children}
    </figure>
  );
}

/** Spoke LiteLLM dollars. The hub page embeds HubCostSection instead. */
export function MeteredSpendSection({
  spend,
  notice,
}: {
  spend: MeteredSpend | null;
  notice: string | null;
}) {
  const agents = (spend?.byAgent ?? []).map((r) => ({ agent: r.name, spend_usd: r.spendUsd }));
  const models = (spend?.byModel ?? [])
    .slice(0, 8)
    .map((r) => ({ model: r.name, spend_usd: r.spendUsd }));
  return (
    <section className="dv2-section" id="metered-spend" aria-labelledby="metered-spend-title">
      <header className="dv2-section-head">
        <h2 id="metered-spend-title">LiteLLM spend</h2>
        <p>
          Metered spend in dollars for this workspace, by agent and model. This is the pay-as-you-go
          key, not a subscription price.
        </p>
      </header>
      {notice ? (
        <p role="status" className="dv2-unavailable">
          {notice}
        </p>
      ) : null}
      {spend ? (
        <>
          <p className="text-sm font-semibold">
            Window total {spend.windowSpendUsd == null ? '—' : formatUsd(spend.windowSpendUsd)}
            {spend.since ? ` since ${spend.since}` : ''}.
          </p>
          {spend.truncated ? (
            <p className="dv2-note">The spend log walk was truncated: totals are lower bounds.</p>
          ) : null}
          {agents.length === 0 && models.length === 0 ? (
            <p className="dv2-empty">No LiteLLM spend in this window.</p>
          ) : (
            <div
              className="dv2-columns"
              style={{ ['--dv2-cols' as string]: 'minmax(0, 1fr) minmax(0, 1fr)' }}
            >
              {agents.length > 0 ? (
                <ChartFrame
                  title="Spend by agent"
                  subtitle="Persona on the tenant spend log. Unattributed means the call had no persona."
                >
                  <BarChartView
                    rows={agents}
                    spec={{
                      kind: 'bar',
                      x: 'agent',
                      y: 'spend_usd',
                      orient: 'horizontal',
                      format: 'usd',
                      labels: 'ends',
                    }}
                    theme={THEME}
                  />
                </ChartFrame>
              ) : null}
              {models.length > 0 ? (
                <ChartFrame
                  title="Spend by model"
                  subtitle="LiteLLM model name. default is an approximation of fallback spend, not a confirmed count."
                >
                  <BarChartView
                    rows={models}
                    spec={{
                      kind: 'bar',
                      x: 'model',
                      y: 'spend_usd',
                      orient: 'horizontal',
                      format: 'usd',
                      labels: 'ends',
                    }}
                    theme={THEME}
                  />
                </ChartFrame>
              ) : null}
            </div>
          )}
          <p className="dv2-note">{FALLBACK_NOTE}</p>
        </>
      ) : null}
    </section>
  );
}

function WindowRow({ account }: { account: SubscriptionAccount }) {
  if (!account.windows.length) {
    return (
      <p>{account.exhausted ? 'Quota used up. Percent not reported.' : 'No quota snapshot yet.'}</p>
    );
  }
  return (
    <ul className="space-y-2">
      {account.windows.map((w) => (
        <li key={w.label}>
          <p className="text-sm font-semibold">
            {w.label} · {formatPercent(w.usedPercent)} used
          </p>
          <div className="mt-1 h-2 rounded-full bg-brand-surface-soft" aria-hidden>
            <div
              className="h-2 rounded-full"
              style={{
                width: `${Math.min(w.usedPercent, 100)}%`,
                background: w.usedPercent >= QUOTA_WARN_PERCENT ? '#c98500' : '#331956',
              }}
            />
          </div>
          <p className="text-xs text-brand-ink-soft">{formatReset(w.resetAt)}</p>
        </li>
      ))}
    </ul>
  );
}

export function SubscriptionSection({
  accounts,
  warnings,
  stale,
  notice,
}: {
  accounts: SubscriptionAccount[];
  warnings: string[];
  stale: boolean;
  notice: string | null;
}) {
  return (
    <section className="space-y-4" id="subscriptions" aria-labelledby="subscriptions-title">
      <header>
        <h2 id="subscriptions-title" className="text-xl font-bold text-brand-purple">
          Subscriptions
        </h2>
        <p className="text-sm text-brand-ink-soft">
          Linked ChatGPT and SuperGrok accounts, as percent of the current quota window. Not a
          dollar price. {CHAIN_FALLBACK_NOTE}
        </p>
      </header>
      {notice ? (
        <p role="status" className="rounded-xl border border-brand-border bg-white p-3 text-sm">
          {notice}
        </p>
      ) : null}
      {stale ? (
        <p
          role="status"
          className="rounded-xl border border-brand-gold bg-brand-surface-soft p-3 text-sm"
        >
          The last model sign-in report is stale. Percents and token totals are from that report.
        </p>
      ) : null}
      {warnings.map((text) => (
        <p
          key={text}
          role="status"
          className="rounded-xl border border-brand-gold bg-brand-surface-soft p-3 text-sm"
        >
          {text}
        </p>
      ))}
      {accounts.length === 0 && !notice ? (
        <p className="text-sm text-brand-ink-soft">
          No linked subscription account has been reported yet.
        </p>
      ) : null}
      <div className="grid gap-4 md:grid-cols-2">
        {accounts.map((account) => (
          <article
            key={account.key}
            className="rounded-2xl border border-brand-border bg-white p-4"
          >
            <h3 className="font-bold text-brand-purple">{account.label}</h3>
            <p className="text-xs text-brand-ink-soft">
              {[account.plan, account.email].filter(Boolean).join(' · ') || account.provider}
            </p>
            <div className="mt-3">
              <WindowRow account={account} />
            </div>
            <p className="mt-3 text-sm">Quota-exhausted fallbacks: {account.fallbacks}</p>
            {account.tokensByAgent.length > 0 ? (
              <table className="mt-2 w-full text-sm">
                <caption className="sr-only">Tokens by agent for {account.label}</caption>
                <thead>
                  <tr className="text-left text-xs text-brand-ink-soft">
                    <th scope="col">Agent</th>
                    <th scope="col">Prompt</th>
                    <th scope="col">Completion</th>
                    <th scope="col">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {account.tokensByAgent.map((row) => (
                    <tr key={row.agentId}>
                      <th scope="row" className="font-semibold">
                        {row.agentId}
                      </th>
                      <td className="tabular-nums">{row.prompt}</td>
                      <td className="tabular-nums">{row.completion}</td>
                      <td className="tabular-nums">{row.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="mt-2 text-xs text-brand-ink-soft">No per-agent token totals yet.</p>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
