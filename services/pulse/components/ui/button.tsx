import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-brand-purple/40 focus-visible:ring-offset-brand-surface disabled:pointer-events-none disabled:opacity-50 cursor-pointer',
  {
    variants: {
      variant: {
        default:
          'bg-brand-purple text-brand-surface hover:bg-brand-purple-mid shadow-[var(--shadow-brand-sm)]',
        secondary:
          'bg-brand-surface-low text-brand-purple hover:bg-brand-surface-mid border border-brand-border',
        accent:
          'bg-brand-gold text-brand-gold-deep hover:bg-brand-gold/90 shadow-[var(--shadow-brand-sm)]',
        ghost: 'bg-transparent text-brand-purple hover:bg-brand-surface-mid',
        outline:
          'border border-brand-border bg-transparent text-brand-purple hover:bg-brand-surface-mid',
        destructive: 'bg-[var(--color-status-down-fg)] text-white hover:bg-[#5a1010]',
      },
      size: {
        default: 'h-10 px-5 py-2',
        sm: 'h-8 px-3 text-xs',
        lg: 'h-11 px-7',
        icon: 'h-10 w-10',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp className={cn(buttonVariants({ variant, size }), className)} ref={ref} {...props} />
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
