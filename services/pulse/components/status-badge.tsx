import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
export type PodStatus = 'healthy' | 'degraded' | 'down' | 'unknown';

const LABELS: Record<PodStatus, string> = {
  healthy: 'Healthy',
  degraded: 'Degraded',
  down: 'Down',
  unknown: 'Unknown',
};

const DOT_COLORS: Record<PodStatus, string> = {
  healthy: 'bg-[#3a8a4f]',
  degraded: 'bg-[var(--color-status-degraded-fg)]',
  down: 'bg-[var(--color-status-down-fg)]',
  unknown: 'bg-[var(--color-status-unknown-fg)]',
};

interface StatusBadgeProps {
  status: PodStatus;
  label?: string;
  /**
   * Visible text below lg when the label is long. Defaults to the part before ": " ("Hard stop: the team is over its
   * cap…" shows "Hard stop"); the full label stays in the accessible name and the title.
   */
  shortLabel?: string;
  className?: string;
  pulse?: boolean;
}

/** Labels longer than this may wrap: they get a rounded rectangle instead of a pill. */
const PILL_MAX = 20;

/** The part of a long label shown on narrow screens, or null when the label is short enough as it is. */
export function badgeShortLabel(label: string, shortLabel?: string): string | null {
  if (shortLabel) return shortLabel === label ? null : shortLabel;
  if (label.length <= PILL_MAX) return null;
  const i = label.indexOf(': ');
  return i > 0 ? label.slice(0, i) : null;
}

/** Status as colour plus text: the dot and tint repeat the label, never replace it. */
export function StatusBadge({ status, label, shortLabel, className, pulse }: StatusBadgeProps) {
  const text = label ?? LABELS[status];
  const brief = badgeShortLabel(text, shortLabel);
  const long = text.length > PILL_MAX;
  return (
    <Badge
      variant={status}
      data-status-badge=""
      title={brief ? text : undefined}
      // Short labels never wrap (a pill); long ones may wrap, so they get a rounded rectangle and stay inside the cell.
      className={cn(
        'uppercase',
        long ? 'max-w-full whitespace-normal rounded-md' : 'whitespace-nowrap',
        brief && 'max-lg:rounded-full max-lg:whitespace-nowrap',
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          'inline-block h-2 w-2 shrink-0 rounded-full',
          DOT_COLORS[status],
          pulse && status !== 'healthy' && 'pulse-soft',
        )}
      />
      {brief ? (
        <>
          <span aria-hidden className="lg:hidden">
            {brief}
          </span>
          <span className="max-lg:sr-only">{text}</span>
        </>
      ) : (
        text
      )}
    </Badge>
  );
}
