import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { type PodStatus, StatusBadge } from '@/components/status-badge';
import { sectionNotice } from '@/lib/shared/notices';
import { cn } from '@/lib/utils';

/**
 * Shared Pulse UI patterns (#2299, promoted from components/hub/hub-ui.tsx):
 * mobile stacking card tables, plain-language notices with Details disclosure,
 * 44 px touch-target CSV export and external links, status badges, and tab nav.
 *
 * Works in both Server Components (Hub pages, Spoke pages) and Client Components
 * without importing any server-only or token modules.
 */

export function PageHeader({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-3xl font-bold text-brand-purple">{title}</h1>
        <p className="text-sm text-brand-ink-soft">{subtitle}</p>
      </div>
      {children}
    </div>
  );
}

const NOTICE_TONE_CLS = {
  neutral:
    'rounded-xl border border-brand-border bg-brand-surface-soft p-3 text-sm text-brand-ink-soft',
  error: 'rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800',
  warn: 'rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900',
} as const;

/**
 * Inline section notice (empty state, missing access, forbidden, or error): the rest of the page still renders.
 * Pass `notice` (a technical notice, optionally with a section name in `what`) to show the plain wording from
 * lib/shared/notices.ts, with the technical text in a title attribute and a "Details" disclosure; or pass children
 * for text that is already plain (with an optional `detail`).
 *
 * Default props (`role="status"`, `tone="neutral"`) keep HubNotice's exact markup unchanged.
 */
export function Notice({
  children,
  notice,
  what,
  detail,
  heading,
  icon: iconOverride,
  role = 'status',
  tone = 'neutral',
  className,
  'data-testid': testId,
}: {
  children?: ReactNode;
  notice?: string;
  what?: string;
  detail?: string | null;
  heading?: ReactNode;
  icon?: string;
  role?: 'status' | 'alert';
  tone?: 'neutral' | 'error' | 'warn';
  className?: string;
  'data-testid'?: string;
}) {
  const plain = notice !== undefined ? sectionNotice(what, notice) : null;
  const tech = plain?.detail ?? detail ?? null;
  const icon = iconOverride ?? (tone === 'error' ? 'error' : tone === 'warn' ? 'warning' : 'info');
  return (
    <div
      role={role}
      title={tech ?? undefined}
      data-testid={testId}
      className={className ? cn(NOTICE_TONE_CLS[tone], className) : NOTICE_TONE_CLS[tone]}
    >
      {heading ? (
        <h2 className="mb-1 flex items-center gap-1.5 text-base font-bold text-brand-purple">
          <span className="material-symbol text-lg" aria-hidden>
            {icon}
          </span>
          {heading}
        </h2>
      ) : null}
      <p>
        {heading ? null : (
          <span className="material-symbol mr-1 align-middle text-base" aria-hidden>
            {icon}
          </span>
        )}
        {plain ? (
          <>
            {plain.text}
            {children ? <> {children}</> : null}
          </>
        ) : (
          children
        )}
      </p>
      {tech ? (
        <details className="mt-1 text-xs">
          <summary className="touch-target cursor-pointer">Details</summary>
          <p className="mt-1 break-words font-mono">{tech}</p>
        </details>
      ) : null}
    </div>
  );
}

/**
 * Semantic table: caption, `scope="col"` headers; rows supply `th scope="row"` for their first cell. Below the md
 * breakpoint each row renders as a card (app/globals.css `.hub-stack`, HP18) that names each value with its column:
 * cells get a `data-label` from `columns` by position unless they set one (cellLabels). `stack={false}` keeps the
 * table, scrolling sideways inside its border, on every width.
 */
export function StackTable({
  caption,
  columns,
  children,
  empty,
  count,
  stack = true,
  captionSrOnly = false,
}: {
  caption: string;
  columns: readonly string[];
  children: ReactNode;
  empty: ReactNode;
  count: number;
  stack?: boolean;
  captionSrOnly?: boolean;
}) {
  return (
    // `relative`: sr-only live regions inside a scrolled cell are positioned here, not against the page.
    <div
      className={cn(
        'relative overflow-x-auto rounded-xl border border-brand-border',
        stack && 'hub-stack-wrap',
      )}
    >
      <table className={cn('w-full text-left text-sm', stack && 'hub-stack')}>
        <caption
          className={captionSrOnly ? 'sr-only' : 'p-3 text-left font-semibold text-brand-purple'}
        >
          {caption}
        </caption>
        <thead className="bg-brand-surface-soft">
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col" className="p-3 whitespace-nowrap">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {count === 0 ? (
            <tr className="border-t border-brand-border">
              <td colSpan={columns.length} className="p-3 text-brand-ink-soft">
                {empty}
              </td>
            </tr>
          ) : stack ? (
            labelCells(children, columns)
          ) : (
            children
          )}
        </tbody>
      </table>
    </div>
  );
}

type CellProps = { 'data-label'?: string; colSpan?: number; children?: ReactNode };

/** Adds the column name as `data-label` to each `td`/`th` of each `tr` (by position, colSpan aware) that has none. */
export function labelCells(rows: ReactNode, columns: readonly string[]): ReactNode {
  return Children.map(rows, (tr) => {
    if (!isValidElement<CellProps>(tr) || tr.type !== 'tr') return tr;
    let i = 0;
    const cells = Children.map(tr.props.children, (c) => {
      if (!isValidElement<CellProps>(c) || (c.type !== 'td' && c.type !== 'th')) return c;
      const label = columns[i];
      i += c.props.colSpan ?? 1;
      return c.props['data-label'] !== undefined || label === undefined
        ? c
        : cloneElement(c as ReactElement<CellProps>, { 'data-label': label });
    });
    return cloneElement(tr, undefined, cells);
  });
}

export const cell = 'p-3 align-top';

/** `data-label` props for the cells of a stacked table, by column index: `{...label(2)}`. */
export function cellLabels(columns: readonly string[]) {
  return (i: number) => ({ 'data-label': columns[i] });
}
export const rowCls = 'border-t border-brand-border';

/** Status as text first; the badge colour only repeats it. */
export function StateBadge({ label, tone }: { label: string; tone: PodStatus }) {
  return <StatusBadge status={tone} label={label} className="normal-case" />;
}

/**
 * Display labels for Control API request statuses.
 * Wire value `needs-human` remains unchanged across API payloads, query params, and DB rows (#2403).
 */
export const REQUEST_STATUS_LABELS: Readonly<Record<string, string>> = {
  'needs-human': 'Needs Admin',
};

export function requestStatusLabel(status: string | null | undefined): string {
  const s = String(status ?? '');
  return REQUEST_STATUS_LABELS[s.toLowerCase()] ?? s;
}

const GOOD = new Set(['healthy', 'ok', 'synced', 'active', 'within', 'succeeded', 'approved']);
const WARN = new Set([
  'degraded',
  'progressing',
  'outofsync',
  'warning',
  'soft-alert',
  'suspended',
  'queued',
  'running',
  'pending',
  'needs-human',
  'open',
]);
const BAD = new Set([
  'down',
  'missing',
  'error',
  'failed',
  'timed-out',
  'hard-stop',
  'critical',
  'unhealthy',
]);

export function toneOf(state: string | null | undefined): PodStatus {
  const s = (state ?? '').toLowerCase();
  if (GOOD.has(s)) return 'healthy';
  if (WARN.has(s)) return 'degraded';
  if (BAD.has(s)) return 'down';
  return 'unknown';
}

export function Flag({ on, yes, no }: { on: boolean | null | undefined; yes: string; no: string }) {
  if (on === null || on === undefined) return <span className="text-brand-ink-soft">Unknown</span>;
  return (
    <span className={cn(on && 'font-semibold text-[var(--color-status-down-fg)]')}>
      {on ? yes : no}
    </span>
  );
}

export function ExtLink({ href, children }: { href: string | null; children: ReactNode }) {
  if (!href) return <>{children}</>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className="touch-target text-brand-purple underline"
    >
      {children}
    </a>
  );
}

/** "Export CSV" download link for a Pulse table (route handlers under /api/hub/export or /api/admin/export). */
export function ExportLink({ href, label = 'Export CSV' }: { href: string; label?: string }) {
  return (
    <a
      href={href}
      download
      className="touch-target inline-flex md:min-h-10 items-center gap-1 text-sm font-semibold text-brand-purple underline"
    >
      <span className="material-symbol text-base" aria-hidden>
        download
      </span>
      {label}
    </a>
  );
}

/** Server-rendered tab/filter links (no client JS); the current one carries aria-current. */
export function TabLinks({
  label,
  items,
}: {
  label: string;
  items: { href: string; label: string; current: boolean }[];
}) {
  return (
    <nav aria-label={label} className="flex flex-wrap gap-2">
      {items.map((i) => (
        <a
          key={i.href}
          href={i.href}
          aria-current={i.current ? 'page' : undefined}
          className={cn(
            'touch-target rounded-full border px-3 py-1 text-sm font-semibold',
            i.current
              ? 'border-brand-purple bg-brand-purple text-brand-surface'
              : 'border-brand-border text-brand-purple',
          )}
        >
          {i.label}
        </a>
      ))}
    </nav>
  );
}
