import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

export type KpiTone = 'neutral' | 'healthy' | 'degraded' | 'down' | 'accent';

const TONE_STYLES: Record<KpiTone, { ring: string; icon: string; value: string }> = {
  neutral: {
    ring: 'ring-brand-border',
    icon: 'bg-brand-surface-mid text-brand-purple',
    value: 'text-brand-purple',
  },
  healthy: {
    ring: 'ring-[#cfe6cd]',
    icon: 'bg-[var(--color-status-healthy-bg)] text-[var(--color-status-healthy)]',
    value: 'text-[var(--color-status-healthy)]',
  },
  degraded: {
    ring: 'ring-[#f3e5b6]',
    icon: 'bg-[var(--color-status-degraded-bg)] text-[var(--color-status-degraded-fg)]',
    value: 'text-[var(--color-status-degraded-fg)]',
  },
  down: {
    ring: 'ring-[#eec0c0]',
    icon: 'bg-[var(--color-status-down-bg)] text-[var(--color-status-down-fg)]',
    value: 'text-[var(--color-status-down-fg)]',
  },
  accent: {
    ring: 'ring-[#f3dba0]',
    icon: 'bg-brand-gold text-brand-gold-deep',
    value: 'text-brand-gold-deep',
  },
};

interface KpiCardProps {
  label: string;
  value: number | string;
  tone?: KpiTone;
  icon?: string;
  hint?: string;
  trend?: { direction: 'up' | 'down' | 'flat'; label: string };
  className?: string;
}

export function KpiCard({
  label,
  value,
  tone = 'neutral',
  icon,
  hint,
  trend,
  className,
}: KpiCardProps) {
  const styles = TONE_STYLES[tone];
  return (
    <Card className={cn('p-6 ring-1 ring-inset', styles.ring, className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex flex-col gap-2 min-w-0">
          <span className="text-xs font-semibold uppercase tracking-wider text-brand-muted">
            {label}
          </span>
          <span className={cn('text-4xl font-bold tabular-nums leading-none', styles.value)}>
            {value}
          </span>
          {hint && <span className="text-xs text-brand-ink-soft mt-1">{hint}</span>}
          {trend && (
            <span
              className={cn(
                'text-xs font-medium mt-1',
                trend.direction === 'up' && 'text-[var(--color-status-healthy)]',
                trend.direction === 'down' && 'text-[var(--color-status-down-fg)]',
                trend.direction === 'flat' && 'text-brand-muted',
              )}
            >
              {trend.label}
            </span>
          )}
        </div>
        {icon && (
          <div
            className={cn(
              'flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl',
              styles.icon,
            )}
          >
            <span className="material-symbol text-2xl">{icon}</span>
          </div>
        )}
      </div>
    </Card>
  );
}
