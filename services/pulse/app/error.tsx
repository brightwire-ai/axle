'use client';

import { Button } from '@/components/ui/button';

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex min-h-[50vh] items-center justify-center">
      <div className="max-w-md text-center">
        <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-[var(--color-status-down-bg)] text-[var(--color-status-down-fg)]">
          <span className="material-symbol text-3xl">report</span>
        </div>
        <h1 className="text-2xl font-extrabold text-brand-purple">Something went wrong</h1>
        <p className="mt-2 text-sm text-brand-ink-soft">
          {error.message || 'An unexpected error occurred while rendering this view.'}
        </p>
        {error.digest && (
          <p className="mt-2 text-xs font-mono text-brand-muted">digest: {error.digest}</p>
        )}
        <div className="mt-6 flex justify-center gap-2">
          <Button onClick={reset}>
            <span className="material-symbol text-base">refresh</span>
            Try again
          </Button>
        </div>
      </div>
    </div>
  );
}
