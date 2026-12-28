'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import type {
  SiteReviewCompare,
  SiteReviewHistory,
  SiteReviewStatus,
} from '@/lib/control-api-types';
import { cn } from '@/lib/utils';
import { formatWhen, sameSha, shortSha } from '@/lib/website/format';
import { annotateTimeline, filterTimeline, type TimelineEntry } from '@/lib/website/timeline';
import { Panel, readJson } from './ui';

const EVENT_LABELS: Record<string, string> = {
  'site.published': 'Production release',
  'site.dev-built': 'Dev build',
};

/** Presentational timeline: newest first, served marker, rollback label, pick two to compare. */
export function TimelineView({
  entries,
  selected,
  onSelect,
  compare,
  compareError,
}: {
  entries: TimelineEntry[];
  selected: string[];
  onSelect: (id: string) => void;
  compare: SiteReviewCompare | null;
  compareError?: string | null;
}) {
  return (
    <div className="space-y-3">
      {entries.length ? (
        <ol className="divide-y divide-brand-border text-sm">
          {entries.map((e) => {
            const picked = selected.includes(e.id);
            return (
              <li
                key={e.id}
                className={cn(
                  'flex flex-col gap-1 py-2 sm:flex-row sm:items-start sm:gap-4',
                  picked && 'bg-brand-surface-mid/60',
                )}
              >
                <label className="touch-target flex shrink-0 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={picked}
                    disabled={!e.sha}
                    onChange={() => onSelect(e.id)}
                    aria-label={`Compare ${EVENT_LABELS[e.event] ?? e.event} ${shortSha(e.sha)}`}
                  />
                  <span className="font-mono text-xs text-brand-muted">{formatWhen(e.at)}</span>
                </label>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-brand-purple/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-brand-purple">
                      {e.env === 'unknown' ? 'env unknown' : e.env}
                    </span>
                    <span className="font-semibold text-brand-purple">
                      {EVENT_LABELS[e.event] ?? e.event}
                    </span>
                    <span className="font-mono text-xs">{shortSha(e.sha)}</span>
                    {e.ref && (
                      <span className="font-mono text-xs text-brand-ink-soft">{e.ref}</span>
                    )}
                    {e.publishedAt && (
                      <span className="text-xs text-brand-ink-soft">
                        published {formatWhen(e.publishedAt)}
                      </span>
                    )}
                    {e.tag && (
                      <span className="font-mono text-xs text-brand-ink-soft">{e.tag}</span>
                    )}
                    {e.currentlyServed && (
                      <span className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-emerald-800">
                        currently served
                      </span>
                    )}
                    {e.rollbackOf && (
                      <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-800">
                        rollback to {e.rollbackOf}
                      </span>
                    )}
                    {e.build === 'failed' && (
                      <span className="text-xs font-semibold text-red-700">build failed</span>
                    )}
                    {e.verify && e.verify.result !== 'unknown' && (
                      <span className="text-xs text-brand-ink-soft">verify {e.verify.result}</span>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-brand-ink-soft">
                    {e.approver?.identity ? (
                      <>
                        approved by {e.approver.identity}
                        {e.approver.channel ? ` via ${e.approver.channel}` : ''}
                      </>
                    ) : null}
                    {e.requestId ? (
                      <span className="ml-2 font-mono">request {e.requestId.slice(0, 8)}</span>
                    ) : null}
                    {e.prs.map((p, i) =>
                      p.url ? (
                        <a
                          // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                          key={i}
                          href={p.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="touch-target ml-2 text-brand-purple hover:underline"
                        >
                          {p.number ? `#${p.number}` : 'PR'}
                        </a>
                      ) : null,
                    )}
                  </div>
                  {e.changedRoutes.length > 0 && (
                    <div className="mt-0.5 truncate font-mono text-[11px] text-brand-muted">
                      {e.changedRoutes.map((r) => r.route ?? r.path).join('  ')}
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <Notice>No history entries match.</Notice>
      )}
      {compareError && <Notice role="alert" tone="error" notice={compareError} />}
      {compare && (
        <div className="rounded-xl border border-brand-border bg-brand-surface p-3">
          <h3 className="text-xs font-bold uppercase tracking-wide text-brand-muted">
            Changed between {shortSha(compare.a)} and {shortSha(compare.b)}
          </h3>
          {compare.changedRoutes.length ? (
            <ul className="mt-1 font-mono text-sm">
              {compare.changedRoutes.map((r, i) => (
                <li
                  key={`${r.route ?? r.path}-${
                    // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                    i
                  }`}
                >
                  {r.route ?? r.path}
                </li>
              ))}
            </ul>
          ) : (
            <Notice className="mt-1">No site/** changes between these versions.</Notice>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Releases & Rollback panel (#2508): defaults to clean production releases with inline
 * Compare with Live and Roll back to this version actions. Full technical audit activity
 * (dev builds, request events, arbitrary compare) lives behind an opt-in toggle.
 */
export function TimelinePanel({
  status,
  canRollback = false,
  onRollback,
}: {
  status: SiteReviewStatus;
  canRollback?: boolean;
  onRollback?: (sha: string, entry: TimelineEntry) => void;
}) {
  const [history, setHistory] = useState<SiteReviewHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showTechnical, setShowTechnical] = useState(false);
  const [env, setEnv] = useState<'all' | 'dev' | 'prod'>('all');
  const [route, setRoute] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [compare, setCompare] = useState<SiteReviewCompare | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [liveCompareFor, setLiveCompareFor] = useState<string | null>(null);
  const [liveCompare, setLiveCompare] = useState<SiteReviewCompare | null>(null);
  const [liveCompareBusy, setLiveCompareBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/website/history', { cache: 'no-store' })
      .then((r) => readJson<{ history?: SiteReviewHistory }>(r))
      .then((b) => !cancelled && setHistory(b.history ?? { entries: [] }))
      .catch(
        (e) =>
          !cancelled && setError(e instanceof Error ? e.message : 'Could not load the history'),
      );
    return () => {
      cancelled = true;
    };
  }, []);

  const annotated = useMemo(
    () => annotateTimeline(history?.entries ?? [], status),
    [history, status],
  );
  const releases = useMemo(
    () => annotated.filter((e) => e.event === 'site.published' && e.sha),
    [annotated],
  );
  const shown = useMemo(() => filterTimeline(annotated, { env, route }), [annotated, env, route]);
  const liveSha =
    status.live.sha ?? status.prod.release?.sha ?? status.prod.manifest?.source?.sha ?? null;

  const onSelect = useCallback(
    (id: string) => {
      setCompare(null);
      setCompareError(null);
      setSelected((cur) => {
        const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-2);
        if (next.length === 2) {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const [x, y] = next.map((n) => annotated.find((e) => e.id === n)!);
          const [older, newer] =
            (Date.parse(x.at ?? '') || 0) <= (Date.parse(y.at ?? '') || 0) ? [x, y] : [y, x];
          fetch(
            `/api/website/compare?a=${encodeURIComponent(older.sha ?? '')}&b=${encodeURIComponent(newer.sha ?? '')}`,
            { cache: 'no-store' },
          )
            .then((r) => readJson<{ compare?: SiteReviewCompare }>(r))
            .then((b) => setCompare(b.compare ?? null))
            .catch((e) => setCompareError(e instanceof Error ? e.message : 'Compare failed'));
        }
        return next;
      });
    },
    [annotated],
  );

  const compareWithLive = useCallback(
    async (sha: string) => {
      if (!liveSha) return;
      if (liveCompareFor === sha) {
        setLiveCompareFor(null);
        setLiveCompare(null);
        return;
      }
      setLiveCompareFor(sha);
      setLiveCompare(null);
      setLiveCompareBusy(true);
      setCompareError(null);
      try {
        const body = await readJson<{ compare?: SiteReviewCompare }>(
          await fetch(
            `/api/website/compare?a=${encodeURIComponent(sha)}&b=${encodeURIComponent(liveSha)}`,
            { cache: 'no-store' },
          ),
        );
        setLiveCompare(body.compare ?? null);
      } catch (e) {
        setCompareError(e instanceof Error ? e.message : 'Could not compare with live');
      } finally {
        setLiveCompareBusy(false);
      }
    },
    [liveSha, liveCompareFor],
  );

  return (
    <Panel
      title={showTechnical ? 'Versions and technical activity' : 'Production releases'}
      id="timeline"
      actions={
        <button
          type="button"
          onClick={() => setShowTechnical((v) => !v)}
          className="touch-target text-xs font-semibold text-brand-purple hover:underline"
        >
          {showTechnical ? 'Show production releases only' : 'Show full technical activity'}
        </button>
      }
    >
      {error ? (
        <Notice role="alert" tone="error" notice={error} />
      ) : !history ? (
        <p className="text-sm text-brand-muted">Loading releases…</p>
      ) : showTechnical ? (
        <div>
          <div className="mb-3 flex flex-wrap items-end gap-3">
            <label className="flex flex-col text-xs font-semibold text-brand-muted">
              Environment
              <select
                value={env}
                onChange={(e) => setEnv(e.target.value as 'all' | 'dev' | 'prod')}
                className="touch-target mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-ink"
              >
                <option value="all">Dev and production</option>
                <option value="prod">Production</option>
                <option value="dev">Dev</option>
              </select>
            </label>
            <label className="flex flex-col text-xs font-semibold text-brand-muted">
              Route
              <input
                value={route}
                onChange={(e) => setRoute(e.target.value)}
                placeholder="/blog/hello/"
                className="touch-target mt-1 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 font-mono text-sm text-brand-ink"
              />
            </label>
            <p className="text-xs text-brand-muted">
              Tick two entries to compare their changed routes.
            </p>
          </div>
          <TimelineView
            entries={shown}
            selected={selected}
            onSelect={onSelect}
            compare={compare}
            compareError={compareError}
          />
        </div>
      ) : releases.length === 0 ? (
        <Notice>No production releases recorded yet.</Notice>
      ) : (
        <div className="space-y-2">
          {compareError && <Notice role="alert" tone="error" notice={compareError} />}
          <ol className="divide-y divide-brand-border text-sm">
            {releases.map((e) => {
              const sha = e.sha as string;
              const isLive = e.currentlyServed || (Boolean(liveSha) && sameSha(sha, liveSha));
              const headline =
                e.prs?.[0]?.title ??
                (e.changedRoutes.length > 0
                  ? `${e.changedRoutes.length} page${e.changedRoutes.length === 1 ? '' : 's'} updated`
                  : `Release ${shortSha(sha)}`);
              const comparingThis = liveCompareFor === sha;
              return (
                <li key={e.id} className="space-y-2 py-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-brand-ink">{headline}</span>
                        {isLive && (
                          <span className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-emerald-800">
                            Live now
                          </span>
                        )}
                        {e.rollbackOf && (
                          <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-800">
                            Rollback to {e.rollbackOf}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-brand-muted">
                        <span>{formatWhen(e.at)}</span>
                        {e.approver?.identity && <span>· approved by {e.approver.identity}</span>}
                        {e.changedRoutes.length > 0 && (
                          <span>
                            · {e.changedRoutes.length} page
                            {e.changedRoutes.length === 1 ? '' : 's'}
                          </span>
                        )}
                        <span className="font-mono">· {shortSha(sha)}</span>
                      </div>
                    </div>

                    {!isLive && (
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {liveSha && (
                          <button
                            type="button"
                            onClick={() => void compareWithLive(sha)}
                            className="touch-target rounded-full border border-brand-border px-3 py-1.5 text-xs font-semibold text-brand-purple hover:bg-brand-surface-mid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40"
                          >
                            {comparingThis ? 'Hide diff' : 'Compare with Live'}
                          </button>
                        )}
                        {canRollback && onRollback && (
                          <button
                            type="button"
                            onClick={() => onRollback(sha, e)}
                            className="touch-target rounded-full bg-brand-purple px-3.5 py-1.5 text-xs font-semibold text-brand-surface hover:bg-brand-purple-mid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40"
                          >
                            Roll back to this version
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {comparingThis && (
                    <div className="rounded-xl border border-brand-border bg-brand-surface p-3 text-xs">
                      {liveCompareBusy ? (
                        <p className="text-brand-muted">Comparing with live release…</p>
                      ) : liveCompare?.changedRoutes.length ? (
                        <>
                          <p className="font-semibold text-brand-ink">
                            Pages that differ from Live ({liveCompare.changedRoutes.length}):
                          </p>
                          <ul className="mt-1 space-y-0.5 font-mono text-brand-ink-soft">
                            {liveCompare.changedRoutes.map((r, i) => (
                              <li
                                key={`${r.route ?? r.path}-${
                                  // biome-ignore lint/suspicious/noArrayIndexKey: route/path order preserved
                                  i
                                }`}
                              >
                                {r.route ?? r.path}
                              </li>
                            ))}
                          </ul>
                        </>
                      ) : (
                        <p className="text-brand-muted">
                          No page differences reported between this release and Live.
                        </p>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </Panel>
  );
}
