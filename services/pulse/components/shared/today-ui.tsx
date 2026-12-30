import Link from 'next/link';
import type { ReactNode } from 'react';

/**
 * Shared Today home UI primitives promoted from components/hub/today-view.tsx.
 * Works in both Server and Client Components with no server-only or token imports.
 */

/** "As of 12:00 UTC" for the page stamp. */
export function asOfUtc(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `As of ${hh}:${mm} UTC`;
}

export function TileCard({
  id,
  title,
  icon,
  href,
  linkLabel,
  children,
}: {
  id: string;
  title: string;
  icon: string;
  href: string;
  linkLabel: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={`tile-${id}`}
      data-tile={id}
      className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)] sm:p-5"
    >
      <h2 id={`tile-${id}`} className="flex items-center gap-2 text-lg font-bold text-brand-purple">
        <span className="material-symbol text-xl" aria-hidden>
          {icon}
        </span>
        {title}
      </h2>
      <div className="flex-1 space-y-3 text-sm">{children}</div>
      <Link
        href={href}
        className="touch-target inline-flex items-center gap-1 text-sm font-medium text-brand-purple hover:text-brand-purple/80"
      >
        {linkLabel}
        <span className="material-symbol text-sm" aria-hidden>
          arrow_forward
        </span>
      </Link>
    </section>
  );
}

export function TodayBig({ children }: { children: ReactNode }) {
  return <p className="text-2xl font-extrabold text-brand-purple">{children}</p>;
}
