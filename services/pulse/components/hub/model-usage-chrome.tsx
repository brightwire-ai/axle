import type { ReactNode } from 'react';
import { formatUsd } from '@/lib/hub/control-api';
import { SPEND_WINDOWS, type SpendWindow } from '@/lib/hub/spend';
import { cn } from '@/lib/utils';

/**
 * Shared executive chrome for the 4-tab HubPulse Model Usage console:
 *   /model-usage             Overview
 *   /model-usage/attribution Usage & Attribution
 *   /model-usage/budgets     Budgets & Guardrails
 *   /model-usage/trends      Trends & Forecasting
 */

export type ModelUsageTab = 'overview' | 'attribution' | 'budgets' | 'trends';

export const MODEL_USAGE_TABS: readonly {
  id: ModelUsageTab;
  href: string;
  label: string;
  icon: string;
}[] = [
  { id: 'overview', href: '/model-usage', label: 'Overview', icon: 'dashboard' },
  {
    id: 'attribution',
    href: '/model-usage/attribution',
    label: 'Usage & Attribution',
    icon: 'pie_chart',
  },
  {
    id: 'budgets',
    href: '/model-usage/budgets',
    label: 'Budgets & Guardrails',
    icon: 'shield',
  },
  {
    id: 'trends',
    href: '/model-usage/trends',
    label: 'Trends & Forecasting',
    icon: 'trending_up',
  },
] as const;

export function ModelUsageTabs({
  current,
  window,
}: {
  current: ModelUsageTab;
  window?: SpendWindow;
}) {
  const qs = window && window !== '24h' ? `?window=${window}` : '';
  return (
    <nav
      aria-label="Model usage pages"
      className="flex flex-wrap items-center gap-1.5 border-b border-brand-border pb-3"
    >
      {MODEL_USAGE_TABS.map((t) => {
        const href = t.id === 'trends' ? t.href : `${t.href}${qs}`;
        const active = t.id === current;
        return (
          <a
            key={t.id}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'touch-target inline-flex md:min-h-10 items-center gap-1.5 rounded-full border px-4 py-1.5 text-sm font-semibold transition-colors',
              active
                ? 'border-brand-purple bg-brand-purple text-white shadow-brand-sm'
                : 'border-brand-border bg-white text-brand-ink hover:border-brand-purple-mid hover:bg-brand-surface-low',
            )}
          >
            <span className="material-symbol text-base" aria-hidden>
              {t.icon}
            </span>
            {t.label}
          </a>
        );
      })}
    </nav>
  );
}

export function WindowSelector({ basePath, current }: { basePath: string; current: SpendWindow }) {
  return (
    <nav
      aria-label="Reporting window"
      className="inline-flex items-center rounded-full border border-brand-border bg-brand-surface-low p-1"
    >
      {SPEND_WINDOWS.map((w) => {
        const active = w === current;
        return (
          <a
            key={w}
            href={`${basePath}?window=${w}`}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-semibold transition-colors',
              active
                ? 'bg-brand-purple text-white shadow-brand-sm'
                : 'text-brand-ink-soft hover:text-brand-purple',
            )}
          >
            {w === '24h' ? '24h' : w === '7d' ? '7 days' : '30 days'}
          </a>
        );
      })}
    </nav>
  );
}

export function ExecKpiCard({
  label,
  value,
  sub,
  tone = 'default',
  icon,
  children,
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: 'default' | 'healthy' | 'warning' | 'critical';
  icon?: string;
  children?: ReactNode;
}) {
  const accent =
    tone === 'critical'
      ? 'border-[var(--color-status-down-fg)]/30 bg-[var(--color-status-down-bg)]/35'
      : tone === 'warning'
        ? 'border-brand-gold bg-[var(--color-status-degraded-bg)]/45'
        : tone === 'healthy'
          ? 'border-[var(--color-status-healthy)]/25 bg-white'
          : 'border-brand-border bg-white';
  return (
    <div className={cn('rounded-2xl border p-4 shadow-brand-sm', accent)}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wide text-brand-ink-soft">
          {label}
        </span>
        {icon ? (
          <span className="material-symbol text-lg text-brand-purple-mid" aria-hidden>
            {icon}
          </span>
        ) : null}
      </div>
      <div className="mt-1.5 text-2xl font-extrabold tracking-tight text-brand-purple tabular-nums">
        {value}
      </div>
      {sub ? <p className="mt-1 text-xs text-brand-ink-soft">{sub}</p> : null}
      {children ? <div className="mt-2.5">{children}</div> : null}
    </div>
  );
}

export function BudgetProgressBar({
  spend,
  cap,
  alertPercent = 80,
  compact = false,
}: {
  spend: number | null;
  cap: number | null;
  alertPercent?: number;
  compact?: boolean;
}) {
  if (cap == null || !(cap > 0)) {
    return (
      <span className="text-xs text-brand-muted">
        {spend != null ? `${formatUsd(spend)} spent · no cap` : 'No cap configured'}
      </span>
    );
  }
  const actual = spend ?? 0;
  const pct = (actual / cap) * 100;
  const clamped = Math.min(Math.max(pct, 0), 100);
  const marker = Math.min(Math.max(alertPercent, 1), 99);
  const fill =
    pct >= 100
      ? 'var(--color-status-down-fg)'
      : pct >= alertPercent
        ? '#c98500'
        : 'var(--color-brand-purple)';
  return (
    <div className={compact ? 'min-w-36' : 'w-full'}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-semibold text-brand-ink tabular-nums">
          {formatUsd(actual)}{' '}
          <span className="font-normal text-brand-ink-soft">of {formatUsd(cap)}</span>
        </span>
        <span
          className={cn(
            'font-semibold tabular-nums',
            pct >= 100
              ? 'text-[var(--color-status-down-fg)]'
              : pct >= alertPercent
                ? 'text-brand-gold-deep'
                : 'text-brand-purple',
          )}
        >
          {Math.round(pct)}%
        </span>
      </div>
      <div aria-hidden className="relative mt-1 h-2 w-full rounded-full bg-brand-surface-mid">
        <div
          className="h-2 rounded-full transition-all"
          style={{ width: `${clamped}%`, backgroundColor: fill }}
        />
        <div
          className="absolute top-[-2px] h-3 w-0.5 bg-brand-gold-deep"
          style={{ left: `${marker}%` }}
          title={`Soft alert at ${alertPercent}%`}
        />
      </div>
    </div>
  );
}
