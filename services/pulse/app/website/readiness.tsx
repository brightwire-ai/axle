import { routeUrl } from '@/lib/website/format';
import type { ReadinessItem } from '@/lib/website/readiness';
import { Badge, ExtLink, Panel } from './ui';

/** Readiness summary (PRD F12): hard failures block approval, advisory checks are labelled advisory. */
export function ReadinessView({
  items,
  devUrl,
}: {
  items: ReadinessItem[];
  devUrl: string | null;
}) {
  return (
    <Panel title="Release readiness" id="readiness">
      <ul className="divide-y divide-brand-border text-sm">
        {items.map((i) => (
          <li key={i.id} className="py-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                status={i.ok ? 'healthy' : i.severity === 'hard' ? 'down' : 'degraded'}
                label={i.ok ? 'ok' : i.severity === 'hard' ? 'blocks approval' : 'advisory'}
              />
              <span className="font-semibold text-brand-ink">{i.label}</span>
              {!i.ok && i.severity === 'advisory' && (
                <span className="text-[10px] uppercase text-brand-muted">
                  advisory, does not block
                </span>
              )}
            </div>
            <p className="mt-1 text-brand-ink-soft">{i.summary}</p>
            {i.problems.length > 0 && (
              <ul className="mt-1 space-y-0.5 font-mono text-xs">
                {i.problems.slice(0, 20).map((p, n) => {
                  const href = routeUrl(devUrl, p.route);
                  return (
                    <li
                      key={`${p.route}-${p.detail}-${
                        // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                        n
                      }`}
                    >
                      {href ? (
                        <ExtLink href={href}>{p.route}</ExtLink>
                      ) : (
                        <span>{p.route ?? '(site-wide)'}</span>
                      )}
                      {p.detail ? <span className="text-brand-muted"> → {p.detail}</span> : null}
                    </li>
                  );
                })}
                {i.problems.length > 20 && (
                  <li className="text-brand-muted">and {i.problems.length - 20} more</li>
                )}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/**
 * Compact readiness summary for the Overview rail (#2508): one calm green pill when everything
 * passes (details collapsible), auto-expanded only for failing or advisory items.
 */
export function CompactReadinessCard({
  items,
  devUrl,
  onPreview,
}: {
  items: ReadinessItem[];
  devUrl: string | null;
  onPreview?: (route: string) => void;
}) {
  const hardFailures = items.filter((i) => !i.ok && i.severity === 'hard');
  const advisories = items.filter((i) => !i.ok && i.severity === 'advisory');
  const issues = [...hardFailures, ...advisories];

  if (issues.length === 0) {
    return (
      <Panel title="Readiness checks" id="readiness">
        <details className="group text-sm">
          <summary className="touch-target flex cursor-pointer list-none items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 font-medium text-emerald-800">
              <Badge status="healthy" label="ok" />
              All readiness checks passed
            </span>
            <span className="text-xs font-semibold text-brand-purple group-open:hidden">
              Details
            </span>
            <span className="hidden text-xs font-semibold text-brand-purple group-open:inline">
              Hide
            </span>
          </summary>
          <ul className="mt-3 divide-y divide-brand-border text-xs text-brand-ink-soft">
            {items.map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-2 py-1.5">
                <span className="font-medium text-brand-ink">{i.label}</span>
                <span className="text-emerald-800">ok</span>
              </li>
            ))}
          </ul>
        </details>
      </Panel>
    );
  }

  return (
    <Panel title="Readiness checks" id="readiness">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
        {hardFailures.length > 0 ? (
          <Badge
            status="down"
            label={`${hardFailures.length} blocking issue${hardFailures.length === 1 ? '' : 's'}`}
          />
        ) : (
          <Badge
            status="degraded"
            label={`${advisories.length} advisory note${advisories.length === 1 ? '' : 's'}`}
          />
        )}
      </div>
      <ul className="divide-y divide-brand-border text-sm">
        {issues.map((i) => (
          <li key={i.id} className="py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-brand-ink">{i.label}</span>
              <span className="text-[10px] uppercase text-brand-muted">
                {i.severity === 'hard' ? 'blocks publish' : 'advisory'}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-brand-ink-soft">{i.summary}</p>
            {i.problems.length > 0 && (
              <ul className="mt-1 space-y-0.5 font-mono text-xs">
                {i.problems.slice(0, 10).map((p, n) => {
                  const href = routeUrl(devUrl, p.route);
                  return (
                    <li
                      key={`${p.route}-${p.detail}-${
                        // biome-ignore lint/suspicious/noArrayIndexKey: index key keeps order stable
                        n
                      }`}
                    >
                      {p.route && onPreview ? (
                        <button
                          type="button"
                          onClick={() => onPreview(p.route as string)}
                          className="touch-target text-brand-purple underline-offset-2 hover:underline"
                        >
                          {p.route}
                        </button>
                      ) : href ? (
                        <ExtLink href={href}>{p.route}</ExtLink>
                      ) : (
                        <span>{p.route ?? '(site-wide)'}</span>
                      )}
                      {p.detail ? <span className="text-brand-muted"> → {p.detail}</span> : null}
                    </li>
                  );
                })}
                {i.problems.length > 10 && (
                  <li className="text-brand-muted">and {i.problems.length - 10} more</li>
                )}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </Panel>
  );
}
