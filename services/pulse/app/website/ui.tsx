import { type PodStatus, StatusBadge } from '@/components/status-badge';
import { cn } from '@/lib/utils';

/** Card section in the admin console style (app/admin/admin-panel.tsx Panel). */
export function Panel({
  title,
  children,
  id,
  actions,
}: {
  title: string;
  children: React.ReactNode;
  id?: string;
  actions?: React.ReactNode;
}) {
  return (
    <section
      aria-labelledby={id ? `${id}-title` : undefined}
      className="min-w-0 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]"
    >
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2
          id={id ? `${id}-title` : undefined}
          className="text-xs font-bold uppercase tracking-wide text-brand-muted"
        >
          {title}
        </h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Label / value rows; a missing value reads "unknown" (never guessed). */
export function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="space-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-3">
          <dt className="text-brand-muted">{k}</dt>
          <dd className="min-w-0 truncate text-right font-mono">
            {v ?? <span className="text-brand-muted">unknown</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ExtLink({
  href,
  children,
  className,
}: {
  href: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'touch-target',
        className ?? 'text-brand-purple underline-offset-2 hover:underline',
      )}
    >
      {children}
    </a>
  );
}

export function Badge({ status, label }: { status: PodStatus; label: string }) {
  return <StatusBadge status={status} label={label} />;
}

/** Parse a BFF answer; throws a readable Error for non-2xx (the BFF never forwards upstream bodies). */
export async function readJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  const text = await res.text();
  if (res.status === 401) throw new Error('Session expired: sign in again');
  if (res.status === 404) throw new Error('Website review is not enabled for this workspace');
  let body: { error?: string } & Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    if (res.status === 403) {
      throw new Error('Forbidden: this session does not have permission to view website status.');
    }
    throw new Error(`Unexpected response (HTTP ${res.status})`);
  }
  if (res.status === 403) {
    throw new Error(
      body?.error || 'Forbidden: this session does not have permission to view website status.',
    );
  }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body as T;
}
