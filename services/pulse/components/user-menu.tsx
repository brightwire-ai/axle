'use client';

import { useSession } from 'next-auth/react';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export function UserMenu() {
  const { data: session } = useSession();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, []);

  if (!session?.user) return null;

  const user = session.user as { name?: string; email?: string; roles?: string[] };
  const initials = (user.name ?? user.email ?? '?')
    .split(/[\s@]/)
    .slice(0, 2)
    .map((s) => s[0]?.toUpperCase() ?? '')
    .join('');

  const isAdmin = user.roles?.includes('pulse-admin');

  return (
    <div className="relative" ref={ref}>
      {/** biome-ignore lint/a11y/useButtonType: default button type is existing behavior */}
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-purple text-xs font-bold text-brand-gold transition-all hover:brightness-110"
        title={user.name ?? user.email ?? 'User'}
      >
        {initials}
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-2 w-56 rounded-xl border border-brand-border bg-brand-surface-low p-3 shadow-lg">
          <div className="mb-2 border-b border-brand-border pb-2">
            <p className="text-sm font-semibold text-brand-ink truncate">{user.name}</p>
            <p className="text-xs text-brand-ink-soft truncate">{user.email}</p>
            <span
              className={cn(
                'mt-1 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider',
                isAdmin ? 'bg-brand-purple/10 text-brand-purple' : 'bg-amber-100 text-amber-700',
              )}
            >
              {isAdmin ? 'Admin' : 'Viewer'}
            </span>
          </div>
          {/** biome-ignore lint/a11y/useButtonType: default button type is existing behavior */}
          <button
            onClick={() => (window.location.href = '/api/auth/federated-logout')}
            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-brand-ink-soft transition-colors hover:bg-brand-surface-mid hover:text-red-600"
          >
            <span className="material-symbol text-base">logout</span>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
