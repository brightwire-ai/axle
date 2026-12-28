import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold tracking-wide',
  {
    variants: {
      variant: {
        default: 'bg-brand-purple text-brand-surface',
        secondary: 'bg-brand-surface-mid text-brand-purple',
        outline: 'border border-brand-border text-brand-purple',
        gold: 'bg-brand-gold text-brand-gold-deep',
        healthy: 'bg-[var(--color-status-healthy-bg)] text-[var(--color-status-healthy)]',
        degraded: 'bg-[var(--color-status-degraded-bg)] text-[var(--color-status-degraded-fg)]',
        down: 'bg-[var(--color-status-down-bg)] text-[var(--color-status-down-fg)]',
        unknown: 'bg-[var(--color-status-unknown-bg)] text-[var(--color-status-unknown-fg)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
