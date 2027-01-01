import type { ReactNode } from 'react';
import { BarChartView, themeFromBrand } from '@/components/dashboards/v2/charts';
import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import { CHAIN_FALLBACK_NOTE, FALLBACK_NOTE } from '@/lib/hub/costs';
import {
  formatPercent,
  formatReset,
  type MeteredSpend,
  QUOTA_WARN_PERCENT,
  type SubscriptionAccount,
} from '@/lib/model-usage';
import { formatUsd } from '@/lib/shared/format';

const THEME = themeFromBrand('#331956', 'light');

const BENIGN_NOTICE =
  /\b(?:not configured|not set up|not enabled|not connected|not available yet)\b/i;

function resolveNoticeTone(
  notice: string,
  explicit?: 'neutral' | 'warn' | 'error',
): 'neutral' | 'warn' | 'error' {
  if (explicit) return explicit;
  return BENIGN_NOTICE.test(notice) ? 'neutral' : 'error';
}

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
  noticeTone,
}: {
  spend: MeteredSpend | null;
  notice: string | null;
  noticeTone?: 'neutral' | 'warn' | 'error';
}) {
  const resolvedTone = notice ? resolveNoticeTone(notice, noticeTone) : 'neutral';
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
        <Notice
          role={resolvedTone === 'error' ? 'alert' : 'status'}
          tone={resolvedTone}
          notice={notice}
        />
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
            <Notice>No LiteLLM spend in this window.</Notice>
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
                    spoke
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
                    spoke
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
  noticeTone,
}: {
  accounts: SubscriptionAccount[];
  warnings: string[];
  stale: boolean;
  notice: string | null;
  noticeTone?: 'neutral' | 'warn' | 'error';
}) {
  const resolvedTone = notice ? resolveNoticeTone(notice, noticeTone) : 'neutral';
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
        <Notice
          role={resolvedTone === 'error' ? 'alert' : 'status'}
          tone={resolvedTone}
          notice={notice}
        />
      ) : null}
      {stale ? (
        <Notice tone="warn">
          The last model sign-in report is stale. Percents and token totals are from that report.
        </Notice>
      ) : null}
      {warnings.map((text) => (
        <Notice key={text} tone="warn">
          {text}
        </Notice>
      ))}
      {accounts.length === 0 && !notice ? (
        <Notice>No linked subscription account has been reported yet.</Notice>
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
              <div className="mt-2">
                <StackTable
                  caption={`Tokens by agent for ${account.label}`}
                  captionSrOnly
                  columns={['Agent', 'Prompt', 'Completion', 'Total']}
                  count={account.tokensByAgent.length}
                  empty="No per-agent token totals yet."
                >
                  {account.tokensByAgent.map((row) => (
                    <tr key={row.agentId} className={rowCls}>
                      <th scope="row" className={`${cell} font-semibold`}>
                        {row.agentId}
                      </th>
                      <td className={`${cell} tabular-nums`}>{row.prompt}</td>
                      <td className={`${cell} tabular-nums`}>{row.completion}</td>
                      <td className={`${cell} tabular-nums`}>{row.total}</td>
                    </tr>
                  ))}
                </StackTable>
              </div>
            ) : (
              <p className="mt-2 text-xs text-brand-ink-soft">No per-agent token totals yet.</p>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
