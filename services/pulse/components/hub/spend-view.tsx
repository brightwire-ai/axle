import { ChartHoverLayer } from '@/components/dashboards/v2/hover';
import { formatUsd } from '@/lib/hub/control-api';
import { buildCostStory } from '@/lib/hub/costs';
import {
  type FleetSpend,
  SPEND_WINDOWS,
  type SpendBucket,
  type SpendModel,
  STATE_LABEL,
  spendState,
  unavailableText,
} from '@/lib/hub/spend';
import type { ModelAuthTenant } from '@/lib/model-auth';
import { FleetCostSection, HubCostSection } from './cost-charts';
import { cell, ExportLink, HubNotice, HubTable, HubTabs, rowCls, StateBadge } from './hub-ui';

export { STATE_LABEL };

export const BUDGET_COLUMNS = [
  'Tenant',
  'Window spend',
  'Requests',
  'Monthly budget',
  'Soft alert line',
  'Budget state',
  'LiteLLM team cap',
  'Team spend this period',
];
export const MODEL_COLUMNS = ['Tenant', 'Model', 'Spend', 'Requests'];
export const KEY_COLUMNS = ['Tenant', 'Key alias', 'Spend', 'Requests'];
export const PERSONA_COLUMNS = ['Tenant', 'Persona', 'Spend', 'Requests'];
export const USER_COLUMNS = ['Tenant', 'User', 'Spend', 'Requests'];
export const HUB_KEY_COLUMNS = [
  'Key alias',
  'Keys',
  'Spend',
  'Max budget',
  'Budget period',
  'Resets',
  'Blocked',
];

const STATE_TONE = {
  'hard-stop': 'down',
  unknown: 'unknown',
  'key-capped': 'degraded',
  'soft-alert': 'degraded',
  within: 'healthy',
  'no-budget': 'unknown',
} as const;

type Tenant = FleetSpend['tenants'][number];

/** CSV export of one Spend table for the current window. */
export const spendExportHref = (
  window: string,
  table: 'tenants' | 'models' | 'keys' | 'personas' | 'users',
) => `/api/hub/export/spend?window=${encodeURIComponent(window)}&table=${table}`;

/** Team spend against the cap; the bar is decoration, the text carries the numbers and the soft-alert marker. */
function TeamMeter({ budget }: { budget: Tenant['budget'] }) {
  const team = budget?.team;
  if (!team || team.maxBudget == null)
    return <>{team?.spend != null ? formatUsd(team.spend) : '—'}</>;
  const pct = team.maxBudget > 0 ? Math.round(((team.spend ?? 0) / team.maxBudget) * 100) : 0;
  const alertPct = budget?.alertPercent ?? 80;
  return (
    <div className="min-w-40">
      {formatUsd(team.spend)} of {formatUsd(team.maxBudget)} ({pct}%)
      <div aria-hidden className="relative mt-1 h-2 rounded-full bg-brand-surface-mid">
        <div
          className="h-2 rounded-full bg-brand-purple"
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
        <div
          className="absolute top-[-2px] h-3 w-0.5 bg-brand-gold-deep"
          style={{ left: `${Math.min(alertPct, 100)}%` }}
        />
      </div>
      {team.budgetResetAt ? (
        <span className="block text-xs text-brand-ink-soft">
          Resets {team.budgetResetAt.slice(0, 10)}
        </span>
      ) : null}
    </div>
  );
}

function bucketRows(
  tenants: Tenant[],
  pick: (t: Tenant) => Record<string, SpendBucket> | undefined,
) {
  return tenants
    .flatMap((t) =>
      Object.entries(pick(t) ?? {}).map(([name, b]) => ({ slug: t.slug, name, ...b })),
    )
    .sort((a, b) => b.spendUsd - a.spendUsd);
}

function BucketTable({
  caption,
  columns,
  rows,
  label,
}: {
  caption: string;
  columns: string[];
  rows: ReturnType<typeof bucketRows>;
  label?: (name: string) => string;
}) {
  return (
    <HubTable
      caption={caption}
      columns={columns}
      count={rows.length}
      empty="No spend in this window."
    >
      {rows.map((r) => (
        <tr key={`${r.slug}/${r.name}`} className={rowCls}>
          <th scope="row" className={`${cell} font-semibold`}>
            {r.slug}
          </th>
          <td className={cell}>{label ? label(r.name) : r.name}</td>
          <td className={cell}>{formatUsd(r.spendUsd)}</td>
          <td className={cell}>{r.requests ?? '—'}</td>
        </tr>
      ))}
    </HubTable>
  );
}

export function SpendView({
  model,
  hubSlug = 'hub',
  modelAuth,
  authNotice,
  basePath = '/model-usage/budgets',
}: {
  model: SpendModel;
  hubSlug?: string;
  /** Per-tenant model sign-ins for the subscription waterfall (hub admins only; the page reads them). */
  modelAuth?: Record<string, ModelAuthTenant | null>;
  /** Why the waterfall is not shown (viewer, or a tenant read that failed). */
  authNotice?: string | null;
  /** Base route for the window switcher tabs. */
  basePath?: string;
}) {
  const { spend, hubKeys } = model;
  const unavailable = spend.ok ? Object.entries(spend.data.unavailable ?? {}) : [];
  const story = buildCostStory({
    spend: spend.ok ? spend.data : null,
    days: model.series?.ok ? model.series.data : null,
    hubKeys: hubKeys.ok ? hubKeys.data : [],
    hubSlug,
    modelAuth,
  });
  return (
    <>
      <HubTabs
        label="Spend window"
        items={SPEND_WINDOWS.map((w) => ({
          href: `${basePath}?window=${w}`,
          label: w,
          current: w === model.window,
        }))}
      />
      <nav aria-label="Cost sections" className="flex flex-wrap gap-3 text-sm">
        <a href="#fleet-costs" className="touch-target font-semibold text-brand-purple underline">
          Fleet costs
        </a>
        <a href="#hub-costs" className="touch-target font-semibold text-brand-purple underline">
          Hub costs
        </a>
      </nav>
      <p
        role="note"
        className="rounded-xl border border-brand-gold bg-brand-surface-soft p-3 text-sm"
      >
        <strong>Attribution caveat:</strong> <code>unattributed</code> is spend with no{' '}
        <code>agent:&lt;seat&gt;</code> tag (including rows still stamped <code>agent:unknown</code>
        ). Named personas and human users come from request tags.
      </p>
      {authNotice ? <HubNotice>{authNotice}</HubNotice> : null}
      {!spend.ok ? (
        <HubNotice notice={spend.notice} />
      ) : (
        <>
          {spend.data.truncated && (
            <HubNotice>The LiteLLM page walk was truncated: totals are lower bounds.</HubNotice>
          )}
          {unavailable.length > 0 && (
            <HubNotice>Partly available: {unavailableText(spend.data.unavailable)}.</HubNotice>
          )}
        </>
      )}
      <div className="dv2-root dv2-width-full" data-theme="light">
        {spend.ok ? <FleetCostSection story={story} series={model.series} /> : null}
        <HubCostSection story={story} series={model.series} />
        <ChartHoverLayer />
      </div>
      {!spend.ok ? null : (
        <>
          <ExportLink
            href={spendExportHref(model.window, 'tenants')}
            label="Export spend vs budget (CSV)"
          />
          <HubTable
            caption={`Spend vs budget (${model.window} window)`}
            columns={BUDGET_COLUMNS}
            count={spend.data.tenants.length}
            empty="No tenants."
          >
            {spend.data.tenants.map((t) => {
              const state = spendState(t.budget);
              const b = t.budget;
              return (
                <tr key={t.slug} className={rowCls}>
                  <th scope="row" className={`${cell} font-semibold`}>
                    {t.slug}
                  </th>
                  <td className={cell}>{formatUsd(t.spendUsd)}</td>
                  <td className={cell}>{t.requests ?? '—'}</td>
                  <td className={cell}>
                    {formatUsd(b?.monthlyUsd)}
                    {b?.source ? (
                      <span className="block text-xs text-brand-ink-soft">from {b.source}</span>
                    ) : null}
                  </td>
                  <td className={cell}>
                    {b?.softAlertUsd != null
                      ? `${formatUsd(b.softAlertUsd)} (${b.alertPercent ?? 80}%)`
                      : '—'}
                  </td>
                  <td className={cell}>
                    <StateBadge label={STATE_LABEL[state]} tone={STATE_TONE[state]} />
                    {state === 'unknown' && b?.budgetUnknown ? (
                      <span className="block text-xs text-brand-ink-soft">{b.budgetUnknown}</span>
                    ) : null}
                    {b?.keyCapped?.length ? (
                      <span className="block text-xs text-brand-ink-soft">
                        Capped: {b.keyCapped.join(', ')}
                      </span>
                    ) : null}
                  </td>
                  <td className={cell}>
                    {formatUsd(b?.team?.maxBudget)}
                    {b?.team?.budgetDuration ? (
                      <span className="block text-xs text-brand-ink-soft">
                        per {b.team.budgetDuration}
                      </span>
                    ) : null}
                  </td>
                  <td className={cell}>
                    <TeamMeter budget={b} />
                  </td>
                </tr>
              );
            })}
          </HubTable>
          <ExportLink
            href={spendExportHref(model.window, 'models')}
            label="Export spend by model (CSV)"
          />
          <BucketTable
            caption="Spend by model"
            columns={MODEL_COLUMNS}
            rows={bucketRows(spend.data.tenants, (t) => t.byModel)}
          />
          <ExportLink
            href={spendExportHref(model.window, 'keys')}
            label="Export spend by key (CSV)"
          />
          <BucketTable
            caption="Spend by key"
            columns={KEY_COLUMNS}
            rows={bucketRows(spend.data.tenants, (t) => t.byKey)}
          />
          <ExportLink
            href={spendExportHref(model.window, 'personas')}
            label="Export spend by persona (CSV)"
          />
          <BucketTable
            caption="Spend by persona"
            columns={PERSONA_COLUMNS}
            rows={bucketRows(spend.data.tenants, (t) => t.byPersona)}
            label={(n) =>
              n === 'unattributed'
                ? 'unattributed (no agent tag, including end_user agent:unknown)'
                : n
            }
          />
          <ExportLink
            href={spendExportHref(model.window, 'users')}
            label="Export spend by user (CSV)"
          />
          <BucketTable
            caption="Spend by user"
            columns={USER_COLUMNS}
            rows={bucketRows(spend.data.tenants, (t) => t.byUser)}
          />
        </>
      )}
      {!hubKeys.ok ? (
        <HubNotice what="Hub keys" notice={hubKeys.notice} />
      ) : (
        <HubTable
          caption="Hub keys"
          columns={HUB_KEY_COLUMNS}
          count={hubKeys.data.length}
          empty="No hub keys."
        >
          {hubKeys.data.map((k) => (
            <tr key={k.alias} className={rowCls}>
              <th scope="row" className={`${cell} font-semibold`}>
                {k.alias}
              </th>
              <td className={cell}>{k.count}</td>
              <td className={cell}>{formatUsd(k.spend)}</td>
              <td className={cell}>{formatUsd(k.maxBudget)}</td>
              <td className={cell}>{k.budgetDuration ?? '—'}</td>
              <td className={cell}>{k.budgetResetAt ? k.budgetResetAt.slice(0, 10) : '—'}</td>
              <td className={cell}>{k.blocked ? 'Blocked' : 'No'}</td>
            </tr>
          ))}
        </HubTable>
      )}
    </>
  );
}
