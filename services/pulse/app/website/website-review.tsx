'use client';

import { useCallback, useEffect, useState } from 'react';
import { Notice } from '@/components/shared/pulse-ui';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { WebsitePageGroup } from '@/lib/config';
import type {
  SitePromoteResult,
  SiteReviewCompare,
  SiteReviewStatus,
} from '@/lib/control-api-types';
import { SPOKE_PLAIN } from '@/lib/shared/notices';
import { cn } from '@/lib/utils';
import { formatWhen, routeUrl, sameSha, shortSha } from '@/lib/website/format';
import { requestSha } from '@/lib/website/publish-status';
import { readiness, readinessBlock } from '@/lib/website/readiness';
import type { TimelineEntry } from '@/lib/website/timeline';
import { InventoryPanel } from './inventory';
import { PreviewFrame } from './preview-frame';
import { PublishTracker } from './publish-tracker';
import { CompactReadinessCard } from './readiness';
import type { Viewer } from './review-panel';
import { TimelinePanel } from './timeline';
import { ExtLink, Facts, Panel, readJson } from './ui';

export interface WebsiteReviewProps {
  tenant: { slug: string; displayName: string };
  /** This Pulse's public origin (sign-in return target); null when unset. */
  pulseUrl: string | null;
  pageGroups: WebsitePageGroup[];
  controlApiConfigured: boolean;
  /** Request to follow after an approval (?request=<id>). */
  trackRequestId?: string | null;
  /** Shown once after the step-up flow could not continue (?stepup=expired). */
  stepupNotice?: string | null;
}

type ModalState =
  | { kind: 'publish' }
  | { kind: 'rollback'; sha: string; entry: TimelineEntry }
  | { kind: 'reject'; requestId: string }
  | { kind: 'cancel'; requestId: string }
  | null;

const primaryBtn =
  'touch-target inline-flex items-center gap-1.5 rounded-full bg-brand-purple px-5 py-2 text-sm font-semibold text-brand-surface hover:bg-brand-purple-mid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40 disabled:cursor-not-allowed disabled:opacity-50';
const secondaryBtn =
  'touch-target inline-flex items-center gap-1.5 rounded-full border border-brand-border bg-brand-surface px-4 py-2 text-sm font-semibold text-brand-purple hover:bg-brand-surface-mid focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40 disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Refactored Pulse Website page (#2508):
 * - Compact header with quick links
 * - Single plain-language status banner above the fold (persistent rollout tracking)
 * - 3 focused tabs: Overview (default preview + rail), Pages & Content (lazy), Releases & Rollback (lazy)
 */
export function WebsiteReview({
  tenant,
  pulseUrl,
  pageGroups,
  controlApiConfigured,
  trackRequestId,
  stepupNotice,
}: WebsiteReviewProps) {
  const [status, setStatus] = useState<SiteReviewStatus | null>(null);
  const [loaded, setLoaded] = useState(!controlApiConfigured);
  const [viewer, setViewer] = useState<Viewer>({ email: null, isPublisher: false });
  const [previewPath, setPreviewPath] = useState('/');
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'overview' | 'pages' | 'releases'>('overview');
  const [activeRequestId, setActiveRequestId] = useState<string | null>(trackRequestId ?? null);

  // Non-blocking promote state (site-promote start -> continue polling).
  const [promote, setPromote] = useState<SitePromoteResult | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);

  // Inline confirmation modal state (publish, rollback, request changes, cancel).
  const [modal, setModal] = useState<ModalState>(null);
  const [modalNote, setModalNote] = useState('');
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalNeedSignIn, setModalNeedSignIn] = useState(false);
  const [rollbackDiff, setRollbackDiff] = useState<SiteReviewCompare | null>(null);
  const [rollbackDiffBusy, setRollbackDiffBusy] = useState(false);

  const load = useCallback(async () => {
    if (!controlApiConfigured) return;
    try {
      const body = await readJson<{ status?: SiteReviewStatus; viewer?: Viewer }>(
        await fetch('/api/website/status', { cache: 'no-store' }),
      );
      setStatus(body.status ?? null);
      if (body.viewer) setViewer(body.viewer);
      setError(null);
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not load the website status');
    } finally {
      setLoaded(true);
    }
  }, [controlApiConfigured]);

  useEffect(() => {
    void load();
  }, [load]);

  // Keep tracking active rollout across refreshes via server-side activePublish.
  useEffect(() => {
    if (!activeRequestId && status?.activePublish?.id) {
      setActiveRequestId(status.activePublish.id);
    }
  }, [activeRequestId, status?.activePublish?.id]);

  // Poll status every 15 s while a publish request awaits a decision.
  const waiting = status?.pending?.status === 'open' || status?.pending?.status === 'needs-human';
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [waiting, load]);

  // Poll `site-promote continue` every 10 s while an open promotion PR is waiting on checks/review.
  useEffect(() => {
    if (promote?.action !== 'pr' || promote.merged || !promote.pr?.number) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch('/api/website/promote', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'continue',
            sha: promote.sha ?? undefined,
            pr: promote.pr?.number,
          }),
        });
        const body = (await res.json().catch(() => ({}))) as {
          promote?: SitePromoteResult;
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          setPromoteError(body.error || 'Could not check promotion progress.');
          return;
        }
        if (body.promote) {
          setPromote(body.promote);
          setPromoteError(null);
          if (body.promote.merged || body.promote.request?.id) {
            void load();
          }
        }
      } catch (e) {
        if (!cancelled)
          setPromoteError(e instanceof Error ? e.message : 'Could not check promotion progress.');
      }
    }, 10_000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [promote, load]);

  // Load diff when opening the rollback modal.
  useEffect(() => {
    if (modal?.kind !== 'rollback') {
      setRollbackDiff(null);
      setRollbackDiffBusy(false);
      return;
    }
    const liveSha =
      status?.live.sha ?? status?.prod.release?.sha ?? status?.prod.manifest?.source?.sha ?? null;
    if (!liveSha || sameSha(liveSha, modal.sha)) {
      setRollbackDiff(null);
      return;
    }
    let cancelled = false;
    setRollbackDiffBusy(true);
    fetch(
      `/api/website/compare?a=${encodeURIComponent(modal.sha)}&b=${encodeURIComponent(liveSha)}`,
      { cache: 'no-store' },
    )
      .then((r) => readJson<{ compare?: SiteReviewCompare }>(r))
      .then((b) => !cancelled && setRollbackDiff(b.compare ?? null))
      .catch(() => !cancelled && setRollbackDiff(null))
      .finally(() => !cancelled && setRollbackDiffBusy(false));
    return () => {
      cancelled = true;
    };
  }, [modal, status?.live.sha, status?.prod.release?.sha, status?.prod.manifest?.source?.sha]);

  const startPromote = useCallback(async () => {
    setPromoting(true);
    setPromoteError(null);
    setActionNotice(null);
    try {
      const res = await fetch('/api/website/promote', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'start' }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        promote?: SitePromoteResult;
        error?: string;
      };
      if (!res.ok) {
        setPromoteError(body.error || 'Could not start promotion.');
        return;
      }
      if (body.promote) {
        setPromote(body.promote);
        if (body.promote.action === 'request' || body.promote.merged) {
          void load();
        }
      }
    } catch (e) {
      setPromoteError(e instanceof Error ? e.message : 'Could not start promotion.');
    } finally {
      setPromoting(false);
    }
  }, [load]);

  const openModal = useCallback((next: ModalState) => {
    setModalNote('');
    setModalError(null);
    setModalNeedSignIn(false);
    setModal(next);
  }, []);

  const submitModal = useCallback(async () => {
    if (!modal || !status) return;
    setModalBusy(true);
    setModalError(null);
    setModalNeedSignIn(false);
    try {
      if (modal.kind === 'publish' || modal.kind === 'rollback') {
        const intent = modal.kind;
        const sha =
          intent === 'rollback'
            ? modal.sha
            : (status.dev.manifest?.source?.sha ?? status.candidate.sha ?? '');
        const res = await fetch('/api/website/publish/link', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ intent, sha }),
        });
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
          request?: { id?: string; status?: string | null };
        };
        if (!res.ok) {
          if (res.status === 409 && /sign in/i.test(body.error ?? '')) setModalNeedSignIn(true);
          setModalError(body.error || 'The request could not be completed.');
          return;
        }
        const id = body.request?.id ?? null;
        if (id && (viewer.isPublisher || body.request?.status === 'applied')) {
          setActiveRequestId(id);
        }
        setActionNotice(
          intent === 'rollback'
            ? viewer.isPublisher
              ? 'Rollback approved and rolling out to production.'
              : 'Rollback requested. A spoke-admin can approve it above.'
            : viewer.isPublisher
              ? 'Publish approved and rolling out to production.'
              : 'Publish requested. A spoke-admin can approve it above.',
        );
        setModal(null);
        void load();
        return;
      }

      const res = await fetch('/api/website/publish/inline', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: modal.requestId,
          action: modal.kind,
          note: modalNote.trim(),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        needSignIn?: boolean;
      };
      if (!res.ok) {
        if (body.needSignIn) setModalNeedSignIn(true);
        setModalError(body.error || 'Could not update the request.');
        return;
      }
      setActionNotice(
        modal.kind === 'cancel'
          ? 'Publish request cancelled. Nothing was published.'
          : 'Change feedback sent on the request.',
      );
      setModal(null);
      setActiveRequestId(null);
      void load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'The action failed.');
    } finally {
      setModalBusy(false);
    }
  }, [modal, modalNote, status, viewer.isPublisher, load]);

  const items = status ? readiness(status) : [];
  const blockReason = status ? readinessBlock(items) : null;
  const canRequest = viewer.canRequest ?? viewer.isPublisher;
  const canCancel = Boolean(viewer.canCancel || viewer.isPublisher);
  const changedRoutes = status?.candidate.changedRoutes ?? [];
  const devSha = status?.dev.manifest?.source?.sha ?? status?.candidate.sha ?? null;
  const liveSha =
    status?.live.sha ?? status?.prod.release?.sha ?? status?.prod.manifest?.source?.sha ?? null;
  const hasDiff = Boolean(devSha && (!liveSha || !sameSha(devSha, liveSha)));
  const pending = status?.pending ?? null;
  const pendingMatchesDev = Boolean(pending && devSha && sameSha(requestSha(pending), devSha));
  const devFailed = status
    ? status.dev.status === 'failed' || Boolean(status.dev.manifest?.failed)
    : false;
  const promoteInFlight = Boolean(promote && promote.action === 'pr' && !promote.merged);

  const trackedId = activeRequestId;
  const showActiveBanner = Boolean(status && trackedId && !pending);

  return (
    <div className="space-y-5 pb-10">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-brand-gold-deep">
            Website
          </p>
          <h1 className="mt-1 text-3xl font-extrabold text-brand-purple">
            {tenant.displayName} website
          </h1>
        </div>
        {status && (
          <div className="flex flex-wrap items-center gap-2">
            {status.prod.url && (
              <ExtLink href={status.prod.url} className={secondaryBtn}>
                <span aria-hidden className="material-symbol text-base">
                  public
                </span>
                View Live Site
              </ExtLink>
            )}
            {status.dev.url && (
              <ExtLink href={status.dev.url} className={secondaryBtn}>
                <span aria-hidden className="material-symbol text-base">
                  preview
                </span>
                Open Dev Preview
              </ExtLink>
            )}
          </div>
        )}
      </header>

      {!controlApiConfigured && (
        <Notice
          tone="warn"
          notice={SPOKE_PLAIN.websiteControlApiNotConfigured.text}
          detail={SPOKE_PLAIN.websiteControlApiNotConfigured.detail}
        />
      )}
      {error && <Notice role="alert" tone="error" notice={error} />}
      {stepupNotice && <Notice tone="warn">{stepupNotice}</Notice>}
      {actionNotice && <Notice>{actionNotice}</Notice>}

      {!status &&
        !error &&
        controlApiConfigured &&
        (loaded ? (
          <Notice>Website status is unavailable right now.</Notice>
        ) : (
          <p className="text-sm text-brand-muted">Loading website status…</p>
        ))}

      {status && (
        <>
          {/* Single plain-language status banner above the fold */}
          <div className="space-y-3">
            {showActiveBanner && trackedId && (
              <PublishTracker requestId={trackedId} status={status} onStatus={setStatus} />
            )}

            {devFailed && (
              <section
                aria-label="Dev build error"
                className="rounded-[var(--radius-card)] border border-red-200 bg-red-50 p-4 text-sm text-red-900"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-semibold">
                    Latest dev update failed to build — Dev still shows the previous version.
                  </p>
                </div>
                <details className="mt-2 text-xs">
                  <summary className="touch-target cursor-pointer font-semibold text-red-800">
                    View build error details
                  </summary>
                  <div className="mt-2 space-y-1.5 rounded-lg border border-red-200 bg-white/80 p-3">
                    {status.dev.manifest?.failed?.sha && (
                      <p>
                        Failed commit:{' '}
                        <span className="font-mono">
                          {shortSha(status.dev.manifest.failed.sha)}
                        </span>
                      </p>
                    )}
                    <p className="whitespace-pre-wrap break-words">
                      {status.dev.manifest?.failed?.reason ?? 'Build failure reason unavailable.'}
                    </p>
                    {Boolean(status.dev.manifest?.failed?.errorTail.length) && (
                      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">
                        {status.dev.manifest?.failed?.errorTail.join('\n')}
                      </pre>
                    )}
                  </div>
                </details>
              </section>
            )}

            {promoteInFlight && promote && (
              <section
                aria-label="Promotion progress"
                className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)]"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-brand-purple">
                      Preparing release — checking CI and review
                    </p>
                    <p className="text-xs text-brand-ink-soft">
                      {promote.reason ||
                        'Your dev changes are open for automated checks and independent review before going live.'}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] font-semibold">
                      <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-emerald-800">
                        1. PR opened
                      </span>
                      <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-amber-800">
                        2. Checks &amp; review
                      </span>
                      <span className="rounded-full bg-brand-surface-mid px-2.5 py-0.5 text-brand-muted">
                        3. Ready to approve
                      </span>
                    </div>
                  </div>
                  {promote.pr?.url && (
                    <ExtLink href={promote.pr.url} className={secondaryBtn}>
                      View PR #{promote.pr.number}
                    </ExtLink>
                  )}
                </div>
                {promoteError && (
                  <Notice role="alert" tone="error" notice={promoteError} className="mt-2" />
                )}
              </section>
            )}

            {!showActiveBanner && !promoteInFlight && pending && (
              <section
                aria-label="Pending approval"
                className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius-card)] border border-amber-300 bg-amber-50/70 p-4"
              >
                <div className="space-y-0.5">
                  <p className="text-sm font-semibold text-brand-ink">
                    Ready for approval
                    {changedRoutes.length > 0
                      ? ` · ${changedRoutes.length} page${changedRoutes.length === 1 ? '' : 's'} changed`
                      : ''}
                  </p>
                  <p className="text-xs text-brand-ink-soft">
                    {pendingMatchesDev
                      ? 'This matches the dev build shown below. Nothing changes on the live site until approved.'
                      : 'A previous update is waiting for a decision. Cancel it to publish a newer build.'}
                  </p>
                  {promoteError && (
                    <Notice role="alert" tone="error" notice={promoteError} className="mt-2" />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {viewer.isPublisher && pendingMatchesDev && (
                    <button
                      type="button"
                      disabled={Boolean(blockReason) || devFailed || status.frozen}
                      onClick={() => openModal({ kind: 'publish' })}
                      className={primaryBtn}
                    >
                      <span aria-hidden className="material-symbol text-base">
                        verified
                      </span>
                      Approve &amp; Go Live
                    </button>
                  )}
                  {viewer.isPublisher && (
                    <button
                      type="button"
                      onClick={() => openModal({ kind: 'reject', requestId: pending.id })}
                      className={secondaryBtn}
                    >
                      Request changes
                    </button>
                  )}
                  {canCancel && (
                    <button
                      type="button"
                      onClick={() => openModal({ kind: 'cancel', requestId: pending.id })}
                      className={secondaryBtn}
                    >
                      Cancel request
                    </button>
                  )}
                </div>
              </section>
            )}

            {!showActiveBanner && !promoteInFlight && !pending && hasDiff && (
              <section
                aria-label="Draft changes on dev"
                className="flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)]"
              >
                <div className="space-y-0.5">
                  <p className="text-sm font-semibold text-brand-purple">
                    {changedRoutes.length > 0
                      ? `${changedRoutes.length} page${changedRoutes.length === 1 ? '' : 's'} updated on Dev`
                      : 'Updates ready on Dev'}
                    {status.dev.manifest?.builtAt
                      ? ` · Built ${formatWhen(status.dev.manifest.builtAt)}`
                      : ''}
                  </p>
                  <p className="text-xs text-brand-ink-soft">
                    {status.candidate.onMain === false
                      ? 'This preview will be checked and reviewed automatically before going live.'
                      : 'Review the preview below, then publish when you are ready.'}
                  </p>
                  {promoteError && (
                    <Notice role="alert" tone="error" notice={promoteError} className="mt-2" />
                  )}
                  {blockReason && (
                    <Notice tone="warn" className="mt-2">
                      {blockReason}
                    </Notice>
                  )}
                </div>
                {canRequest && (
                  <button
                    type="button"
                    disabled={promoting || devFailed || Boolean(blockReason) || status.frozen}
                    onClick={() => {
                      if (status.candidate.onMain === false) {
                        void startPromote();
                      } else {
                        openModal({ kind: 'publish' });
                      }
                    }}
                    className={primaryBtn}
                  >
                    <span aria-hidden className="material-symbol text-base">
                      {status.candidate.onMain === false ? 'rocket_launch' : 'publish'}
                    </span>
                    {promoting
                      ? 'Starting…'
                      : status.candidate.onMain === false
                        ? 'Prepare & Publish'
                        : viewer.isPublisher
                          ? 'Publish to production'
                          : 'Request publish'}
                  </button>
                )}
              </section>
            )}

            {!showActiveBanner && !promoteInFlight && !pending && !hasDiff && !devFailed && (
              <section
                aria-label="Website status"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] border border-emerald-200 bg-emerald-50/70 px-4 py-3"
              >
                <p className="text-sm font-semibold text-emerald-900">
                  Live and Dev are in sync
                  {status.prod.manifest?.builtAt
                    ? ` · Last published ${formatWhen(status.prod.manifest.builtAt)}`
                    : ''}
                </p>
              </section>
            )}
          </div>

          {/* 3 Focused Tabs */}
          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v as 'overview' | 'pages' | 'releases')}
            className="space-y-4"
          >
            <TabsList className="max-w-full overflow-x-auto">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="pages">Pages &amp; Content</TabsTrigger>
              <TabsTrigger value="releases">Releases &amp; Rollback</TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="mt-0">
              <div className="grid gap-4 lg:grid-cols-12">
                <div className="min-w-0 lg:col-span-8">
                  <PreviewFrame
                    devUrl={status.dev.url}
                    pulseUrl={pulseUrl}
                    path={previewPath}
                    routes={changedRoutes}
                    onPathChange={setPreviewPath}
                  />
                </div>
                <div className="min-w-0 space-y-4 lg:col-span-4">
                  <Panel title="What's changing" id="changed-routes">
                    {changedRoutes.length ? (
                      <ul className="divide-y divide-brand-border text-sm">
                        {changedRoutes.map((r, i) => {
                          const label = r.route ?? r.path;
                          const isAsset = r.kind === 'asset';
                          const statusText = r.kind ?? 'page';
                          return (
                            <li
                              key={`${label}-${
                                // biome-ignore lint/suspicious/noArrayIndexKey: order preserved
                                i
                              }`}
                              className="flex items-center justify-between gap-2 py-2"
                            >
                              {r.route && !isAsset ? (
                                <button
                                  type="button"
                                  onClick={() => setPreviewPath(r.route as string)}
                                  className={cn(
                                    'touch-target inline-flex max-w-full flex-1 items-center justify-start overflow-hidden text-left font-mono text-xs hover:underline md:min-w-0',
                                    previewPath === r.route
                                      ? 'font-bold text-brand-purple'
                                      : 'text-brand-ink',
                                  )}
                                >
                                  <span className="min-w-0 flex-1 truncate text-left">
                                    {r.route}
                                  </span>
                                </button>
                              ) : (
                                <span className="min-w-0 truncate font-mono text-xs text-brand-ink-soft">
                                  {label}
                                </span>
                              )}
                              <span className="shrink-0 rounded-full bg-brand-purple/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-brand-purple">
                                {statusText}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <Notice>
                        {!status.candidate.changedRoutesKnown
                          ? 'Changed pages unavailable right now.'
                          : 'No pending page changes between Dev and Live.'}
                      </Notice>
                    )}
                  </Panel>

                  <CompactReadinessCard
                    items={items}
                    devUrl={status.dev.url}
                    onPreview={setPreviewPath}
                  />

                  <details className="rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-4 shadow-[var(--shadow-brand-sm)]">
                    <summary className="touch-target cursor-pointer text-xs font-bold uppercase tracking-wide text-brand-muted">
                      Technical details
                    </summary>
                    <div className="mt-4 space-y-4">
                      <IdentityPanels status={status} />
                      <ChangesPanel status={status} onPreview={setPreviewPath} />
                      {status.warnings.length > 0 && (
                        <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                          {status.warnings.map((w) => (
                            <p key={w}>{w}</p>
                          ))}
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="pages" className="mt-0">
              {activeTab === 'pages' && <InventoryPanel status={status} pageGroups={pageGroups} />}
            </TabsContent>

            <TabsContent value="releases" className="mt-0">
              {activeTab === 'releases' && (
                <TimelinePanel
                  status={status}
                  canRollback={viewer.isPublisher}
                  onRollback={(sha, entry) => openModal({ kind: 'rollback', sha, entry })}
                />
              )}
            </TabsContent>
          </Tabs>
        </>
      )}

      {/* Shared inline confirmation modal */}
      {modal && status && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="website-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
        >
          <div className="w-full max-w-lg space-y-4 rounded-[var(--radius-card)] border border-brand-border bg-brand-surface p-6 shadow-xl">
            <h2 id="website-modal-title" className="text-xl font-extrabold text-brand-purple">
              {modal.kind === 'publish'
                ? viewer.isPublisher
                  ? 'Publish to production'
                  : 'Request publish'
                : modal.kind === 'rollback'
                  ? 'Roll back production'
                  : modal.kind === 'cancel'
                    ? 'Cancel publish request'
                    : 'Request changes'}
            </h2>

            {modal.kind === 'publish' && (
              <div className="space-y-3 text-sm text-brand-ink-soft">
                <p>
                  This publishes the reviewed dev build to{' '}
                  <strong className="text-brand-ink">
                    {status.prod.url ? new URL(status.prod.url).host : 'production'}
                  </strong>
                  .
                </p>
                {changedRoutes.length > 0 && (
                  <div className="max-h-40 overflow-auto rounded-lg border border-brand-border bg-brand-surface-low p-3 font-mono text-xs">
                    {changedRoutes.slice(0, 20).map((r, i) => (
                      <div
                        key={`${r.route ?? r.path}-${
                          // biome-ignore lint/suspicious/noArrayIndexKey: order preserved
                          i
                        }`}
                      >
                        {r.route ?? r.path}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {modal.kind === 'rollback' && (
              <div className="space-y-3 text-sm text-brand-ink-soft">
                <p>
                  Restore production to{' '}
                  <strong className="text-brand-ink">
                    {modal.entry.prs?.[0]?.title ?? `Release ${shortSha(modal.sha)}`}
                  </strong>{' '}
                  ({formatWhen(modal.entry.at)}).
                </p>
                {rollbackDiffBusy ? (
                  <p className="text-xs text-brand-muted">Checking which pages will change…</p>
                ) : rollbackDiff?.changedRoutes.length ? (
                  <div className="max-h-40 overflow-auto rounded-lg border border-brand-border bg-brand-surface-low p-3 text-xs">
                    <p className="mb-1 font-semibold text-brand-ink">
                      Pages that will revert or change ({rollbackDiff.changedRoutes.length}):
                    </p>
                    <ul className="space-y-0.5 font-mono">
                      {rollbackDiff.changedRoutes.slice(0, 20).map((r, i) => (
                        <li
                          key={`${r.route ?? r.path}-${
                            // biome-ignore lint/suspicious/noArrayIndexKey: order preserved
                            i
                          }`}
                        >
                          {r.route ?? r.path}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}

            {(modal.kind === 'reject' || modal.kind === 'cancel') && (
              <label className="block space-y-1 text-xs font-semibold text-brand-muted">
                {modal.kind === 'cancel'
                  ? 'Why cancel this request?'
                  : 'What should change before publishing?'}
                <textarea
                  value={modalNote}
                  onChange={(e) => setModalNote(e.target.value)}
                  rows={3}
                  maxLength={1000}
                  required
                  className="mt-1 w-full rounded-lg border border-brand-border bg-brand-surface-low px-3 py-2 text-sm text-brand-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-purple/40"
                />
              </label>
            )}

            {modalError && <Notice role="alert" tone="error" notice={modalError} />}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={modalBusy}
                onClick={() => setModal(null)}
                className={secondaryBtn}
              >
                Close
              </button>
              {modalNeedSignIn ? (
                <a
                  href={`/auth/signin?callbackUrl=${encodeURIComponent('/website')}`}
                  className={primaryBtn}
                >
                  Sign in again
                </a>
              ) : (
                <button
                  type="button"
                  disabled={
                    modalBusy ||
                    (modal.kind === 'cancel' && modalNote.trim().length < 1) ||
                    (modal.kind === 'reject' && modalNote.trim().length < 3)
                  }
                  onClick={() => void submitModal()}
                  className={primaryBtn}
                >
                  {modalBusy
                    ? 'Working…'
                    : modal.kind === 'publish'
                      ? viewer.isPublisher
                        ? 'Confirm & Publish'
                        : 'Submit Request'
                      : modal.kind === 'rollback'
                        ? 'Confirm Rollback'
                        : modal.kind === 'cancel'
                          ? 'Confirm Cancel'
                          : 'Send Feedback'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** Technical identity cards (kept exported for unit tests and shown inside collapsed Technical details). */
export function IdentityPanels({ status }: { status: SiteReviewStatus }) {
  const dev = status.dev.manifest;
  const prod = status.prod.manifest;
  const pending = status.pending;
  const pendingSha =
    typeof pending?.payload?.sha === 'string' ? (pending.payload.sha as string) : null;
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Panel title="Dev build" id="dev-build">
        <Facts
          rows={[
            [
              'Address',
              status.dev.url ? (
                // biome-ignore lint/correctness/useJsxKeyInIterable: list render identity is existing
                <ExtLink href={status.dev.url}>{new URL(status.dev.url).host}</ExtLink>
              ) : null,
            ],
            ['Build status', status.dev.status],
            ['Built', dev?.builtAt ? formatWhen(dev.builtAt) : null],
            ['Currently served commit', dev?.source?.sha ? shortSha(dev.source.sha) : null],
            ['Branch', dev?.source?.ref ?? null],
          ]}
        />
        {(status.dev.status === 'failed' || dev?.failed) && (
          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <p className="mb-2 font-semibold">
              The last build attempt failed.{' '}
              {dev?.source?.sha
                ? 'The dev site still serves the previous build.'
                : 'No served commit is reported.'}
            </p>
            <Facts
              rows={[
                ['Failed attempted commit', dev?.failed?.sha ? shortSha(dev.failed.sha) : null],
              ]}
            />
            <p className="mt-2 whitespace-pre-wrap break-words">
              {dev?.failed?.reason ?? 'Build failure reason unavailable.'}
            </p>
            {Boolean(dev?.failed?.errorTail.length) && (
              <div className="mt-2">
                <p className="font-semibold">Error tail (redacted)</p>
                <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words">
                  {dev?.failed?.errorTail.join('\n')}
                </pre>
              </div>
            )}
          </div>
        )}
        {status.stale && (
          <p className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <span className="font-semibold">Newer commit on main.</span> The dev build is behind the
            content repository; the next build will pick it up.
          </p>
        )}
      </Panel>
      <Panel title="Production" id="prod-build">
        <Facts
          rows={[
            [
              'Address',
              status.prod.url ? (
                // biome-ignore lint/correctness/useJsxKeyInIterable: list render identity is existing
                <ExtLink href={status.prod.url}>{new URL(status.prod.url).host}</ExtLink>
              ) : null,
            ],
            ['Release tag', status.prod.release?.tag ?? status.live.tag],
            [
              'Release commit',
              status.prod.release?.sha || status.live.sha
                ? shortSha(status.prod.release?.sha ?? status.live.sha)
                : null,
            ],
            ['Built', prod?.builtAt ? formatWhen(prod.builtAt) : null],
          ]}
        />
      </Panel>
      <Panel title="Pending publish" id="pending">
        {pending ? (
          <Facts
            rows={[
              ['Request', <span key="r">{pending.id.slice(0, 8)}</span>],
              ['State', pending.status],
              ['Commit', pendingSha ? shortSha(pendingSha) : null],
              [
                'Matches dev build',
                pendingSha && dev?.source?.sha
                  ? sameSha(pendingSha, dev.source.sha)
                    ? 'yes'
                    : 'no: dev serves another commit'
                  : null,
              ],
            ]}
          />
        ) : (
          <Notice>No site-publish request is waiting.</Notice>
        )}
        {status.waiting.filter((w) => w.id !== pending?.id).length > 0 && (
          <div className="mt-3 text-xs text-brand-ink-soft">
            <p className="font-semibold">
              {status.waiting.filter((w) => w.id !== pending?.id).length} more publish request
              {status.waiting.filter((w) => w.id !== pending?.id).length === 1 ? '' : 's'} waiting
            </p>
            <ul className="mt-1 space-y-0.5">
              {status.waiting
                .filter((w) => w.id !== pending?.id)
                .map((w) => (
                  <li key={w.id}>
                    <span className="font-mono">{w.id.slice(0, 8)}</span>{' '}
                    {w.sha ? shortSha(w.sha) : ''} · {w.status}
                    {w.createdAt ? ` · filed ${formatWhen(w.createdAt)}` : ''}
                  </li>
                ))}
            </ul>
          </div>
        )}
        {status.staleWaiting.length > 0 && (
          <p className="mt-2 text-xs text-brand-muted">
            Skipped, already live in production (
            {status.staleWaiting
              .map((w) => `${w.id.slice(0, 8)} ${w.sha ? shortSha(w.sha) : ''}`)
              .join(', ')}
            ): these waiting requests name a commit production already serves, so they do not hold
            the slot.
          </p>
        )}
      </Panel>
    </div>
  );
}

/** Technical changes & merged PR list (kept exported for unit tests and Technical details). */
export function ChangesPanel({
  status,
  onPreview,
}: {
  status: SiteReviewStatus;
  onPreview?: (route: string) => void;
}) {
  const routes = status.candidate.changedRoutes;
  const prs = status.candidate.prs;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel
        title={`Changed since the live release (${shortSha(status.live.sha)} → ${shortSha(status.candidate.sha)})`}
        id="changed-routes-tech"
      >
        {routes.length ? (
          <ul className="divide-y divide-brand-border text-sm">
            {routes.map((r, i) => {
              const dev = routeUrl(status.dev.url, r.route);
              return (
                <li
                  key={`${r.route ?? r.path}-${
                    // biome-ignore lint/suspicious/noArrayIndexKey: index key is the existing render identity
                    i
                  }`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
                >
                  {r.route ? (
                    <span className="min-w-0 break-all font-mono">{r.route}</span>
                  ) : (
                    <span className="min-w-0 break-all font-mono text-brand-ink-soft">
                      {r.path}
                    </span>
                  )}
                  {r.kind && (
                    <span className="rounded-full bg-brand-purple/10 px-2 py-0.5 text-[10px] font-semibold uppercase text-brand-purple">
                      {r.kind}
                    </span>
                  )}
                  {dev && r.route && onPreview && (
                    <button
                      type="button"
                      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
                      onClick={() => onPreview(r.route!)}
                      className="touch-target ml-auto text-xs font-semibold text-brand-purple hover:underline"
                    >
                      Preview<span className="sr-only"> {r.route} in the frame</span>
                    </button>
                  )}
                  {dev && (
                    <ExtLink
                      href={dev}
                      className={
                        onPreview
                          ? 'text-xs font-semibold text-brand-purple hover:underline'
                          : 'ml-auto text-xs font-semibold text-brand-purple hover:underline'
                      }
                    >
                      Open on dev
                    </ExtLink>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          <Notice>
            {!status.candidate.changedRoutesKnown
              ? 'Changed routes unknown: the read model could not compare the live release with the dev build.'
              : status.candidate.sha
                ? 'No site/** changes between the live release and the dev build.'
                : 'Changed routes unknown: the read model reported no candidate commit.'}
          </Notice>
        )}
      </Panel>
      <Panel title="Merged pull requests" id="prs">
        {prs.length ? (
          <ul className="divide-y divide-brand-border text-sm">
            {prs.map((p, i) => (
              <li
                key={`${p.number ?? i}`}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
              >
                {p.url ? (
                  <ExtLink href={p.url}>{p.number ? `#${p.number}` : 'PR'}</ExtLink>
                ) : (
                  <span>{p.number ? `#${p.number}` : 'PR'}</span>
                )}
                <span className="min-w-0 flex-1 truncate">{p.title ?? 'untitled'}</span>
                <span className="text-xs text-brand-muted">{p.author ?? ''}</span>
              </li>
            ))}
          </ul>
        ) : (
          <Notice>No merged pull requests reported for this change.</Notice>
        )}
      </Panel>
    </div>
  );
}
