'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { KpiCard } from '@/components/kpi-card';
import type { PodStatus } from '@/components/status-badge';
import type { HubAssistantSettings } from '@/lib/hub/assistant-settings';
import type { HubResult } from '@/lib/hub/control-api';
import type { HumanPrincipalState } from '@/lib/hub/human-session';
import type { SupportOverviewModel } from '@/lib/hub/support';
import {
  filterSupportRows,
  formatDurationMs,
  formatEscalationPercent,
  formatSupportAge,
  SUPPORT_TICKETS_LIMIT,
  type SupportFilter,
  type SupportTicketRow,
} from '@/lib/hub/support-model';
import { ApprovalActionCard } from './approval-action-card';
import { AutoModeToggle } from './auto-mode-toggle';
import {
  cell,
  cellLabels,
  ExportLink,
  ExtLink,
  HubNotice,
  HubTable,
  HubTabs,
  requestStatusLabel,
  rowCls,
  StateBadge,
  toneOf,
} from './hub-ui';

export const SUPPORT_COLUMNS = [
  'Ticket',
  'Tenant',
  'Category',
  'Severity',
  'Status',
  'Age',
  'Hub response',
  'Outcome',
  'GitHub issue',
  'Risk / Approval',
];

export const SUPPORT_SIGN_IN = '/auth/signin?callbackUrl=%2Fsupport';
export const SUPPORT_TRUNCATED = `Only the newest ${SUPPORT_TICKETS_LIMIT} support tickets were returned, so older tickets may be omitted.`;
const AUTO_REFRESH_MS = 30_000;
const SLUG_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;

const short = (id: string) => id.slice(0, 8);
const colL = cellLabels(SUPPORT_COLUMNS);

function severityTone(severity: string): PodStatus {
  const s = severity.toLowerCase();
  if (s === 'critical' || s === 'high' || s === 'sev1' || s === 'p0') return 'down';
  if (s === 'warning' || s === 'medium' || s === 'sev2' || s === 'p1') return 'degraded';
  if (s === 'info' || s === 'low') return 'healthy';
  return 'unknown';
}

function SafeTenantLink({ slug }: { slug: string }) {
  if (!SLUG_RE.test(slug)) return <>{slug}</>;
  return (
    <Link href={`/fleet/${slug}`} className="touch-target text-brand-purple underline">
      {slug}
    </Link>
  );
}

function HubResponseCell({ row }: { row: SupportTicketRow }) {
  const countSuffix = row.commentCount > 1 ? ` · ${row.commentCount} comments` : '';
  const ageSuffix =
    row.lastCommentAgeHours !== null ? ` · ${formatSupportAge(row.lastCommentAgeHours)} ago` : '';
  if (row.responseState === 'hub-agent') {
    return (
      <div className="space-y-0.5">
        <StateBadge label="Responded" tone="healthy" />
        <span className="block text-xs text-brand-ink-soft">
          {row.lastCommentBy}
          {ageSuffix}
          {countSuffix}
        </span>
      </div>
    );
  }
  if (row.responseState === 'hub-admin') {
    return (
      <div className="space-y-0.5">
        <StateBadge label="Hub admin" tone="healthy" />
        <span className="block text-xs text-brand-ink-soft">
          {row.lastCommentBy}
          {ageSuffix}
          {countSuffix}
        </span>
      </div>
    );
  }
  if (row.responseState === 'awaiting-hub') {
    return (
      <div className="space-y-0.5">
        <StateBadge label="Awaiting hub" tone={row.isOpen ? 'degraded' : 'unknown'} />
        <span className="block text-xs text-brand-ink-soft">
          {row.lastCommentBy ? `Last: ${row.lastCommentBy}` : 'No hub-agent reply'}
          {ageSuffix}
          {row.commentCount > 0
            ? ` · ${row.commentCount} ${row.commentCount === 1 ? 'comment' : 'comments'}`
            : ''}
        </span>
      </div>
    );
  }
  return <StateBadge label="None" tone={row.isOpen ? 'degraded' : 'unknown'} />;
}

function GitHubIssueCell({ row }: { row: SupportTicketRow }) {
  const li = row.linkedIssue;
  if (li) {
    const stateTone: PodStatus =
      li.state === 'open' ? 'degraded' : li.state === 'closed' ? 'healthy' : 'unknown';
    const stateLabel = li.state ?? 'unknown';
    return (
      <div className="flex flex-wrap items-center gap-1.5" title={li.title ?? undefined}>
        {li.url ? <ExtLink href={li.url}>{li.label}</ExtLink> : <code>{li.label}</code>}
        {li.kind === 'issue' ? <StateBadge label={stateLabel} tone={stateTone} /> : null}
      </div>
    );
  }
  if (row.displayRef) {
    return <code className="text-xs">{row.displayRef}</code>;
  }
  return <>—</>;
}

function emptyMessageFor(filter: SupportFilter, total: number): string {
  if (total === 0) return 'No support tickets.';
  switch (filter) {
    case 'open':
      return 'No open support tickets.';
    case 'in-progress':
      return 'No support tickets currently in progress.';
    case 'needs-admin':
      return 'No support tickets in Needs Admin.';
    case 'resolved':
      return 'No resolved support tickets in this window.';
    case 'escalated':
      return 'No escalated support tickets.';
    default:
      return 'No support tickets.';
  }
}

export interface SupportViewProps {
  model: SupportOverviewModel | null;
  initialSettings?: HubResult<HubAssistantSettings> | null;
  filter?: SupportFilter;
  sessionState?: HumanPrincipalState;
  approverLabel?: string | null;
  /** Legacy shorthand for sessionState === 'reauth'. */
  reauth?: boolean;
}

/**
 * Interactive Hub Pulse Support dashboard (/support, issue #95).
 * Hub-admin-only, G3-compliant (never renders customer ticket summaries or evidence bodies),
 * with opt-in Auto mode panel, 30s live refresh (auto-paused during mutations), 6 live KPI cards,
 * 5 queue views + All, and one-click/two-step verified approval cards on Needs Admin rows.
 */
export function SupportView({
  model: initialModel,
  initialSettings = null,
  filter = 'all',
  sessionState,
  approverLabel = null,
  reauth = false,
}: SupportViewProps) {
  const [model, setModel] = useState<SupportOverviewModel | null>(initialModel);
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [refreshErr, setRefreshErr] = useState<string | null>(null);
  const [busyCount, setBusyCount] = useState<number>(0);

  const effectiveState: HumanPrincipalState =
    sessionState ?? (reauth ? 'reauth' : initialModel ? 'active' : 'reauth');
  const isReauth = effectiveState === 'reauth' || effectiveState === 'none' || reauth;
  const isRetry = effectiveState === 'retry';
  const sessionActive = !isReauth && !isRetry;
  const pausedForMutation = busyCount > 0;

  const handleCardBusyChange = useCallback((busy: boolean) => {
    setBusyCount((prev) => Math.max(0, prev + (busy ? 1 : -1)));
  }, []);

  const refreshOverview = useCallback(async () => {
    if (!sessionActive) return;
    setRefreshing(true);
    setRefreshErr(null);
    try {
      const res = await fetch('/api/hub/support/overview', { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as
        | (SupportOverviewModel & { error?: string })
        | null;
      if (!res.ok || !data || !('overview' in data)) {
        setRefreshErr(data?.error ?? `Could not refresh Support overview (HTTP ${res.status}).`);
        return;
      }
      setModel(data);
    } catch {
      setRefreshErr('Could not reach Hub Pulse to refresh Support tickets.');
    } finally {
      setRefreshing(false);
    }
  }, [sessionActive]);

  useEffect(() => {
    if (!sessionActive || !autoRefresh || pausedForMutation) return;
    const timer = setInterval(() => {
      void refreshOverview();
    }, AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [sessionActive, autoRefresh, pausedForMutation, refreshOverview]);

  return (
    <div className="space-y-6">
      {isReauth ? (
        <HubNotice role="alert" tone="warn">
          Your hub admin sign-in has expired. Sign in again to view support tickets, approve
          actions, or change Auto mode (no service-token fallback is used).{' '}
          <a className="touch-target font-semibold text-brand-purple underline" href={SUPPORT_SIGN_IN}>
            Sign in again
          </a>
        </HubNotice>
      ) : null}

      {isRetry ? (
        <HubNotice role="status" tone="warn">
          Your hub sign-in could not be refreshed just now. Reload the page in a moment to view
          support tickets and run approvals.
        </HubNotice>
      ) : null}

      <div className="space-y-3">
        <AutoModeToggle
          initialResult={initialSettings}
          surface="pulse-support"
          reauth={isReauth}
          retry={isRetry}
          signInHref={SUPPORT_SIGN_IN}
          compact
        />

        <div
          data-testid="support-live-refresh-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-border bg-brand-surface-low px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 font-semibold text-brand-ink">
              <input
                type="checkbox"
                data-testid="auto-refresh-toggle"
                checked={autoRefresh}
                disabled={!sessionActive}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              <span>Live refresh (30s)</span>
            </label>
            {pausedForMutation ? (
              <span
                data-testid="auto-refresh-paused"
                className="rounded-full bg-amber-100 px-2 py-0.5 font-semibold text-amber-900"
              >
                Paused during approval
              </span>
            ) : null}
            {model?.generatedAt ? (
              <span className="text-brand-ink-soft">
                Updated <code className="font-mono">{model.generatedAt}</code>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            data-testid="support-refresh-btn"
            disabled={!sessionActive || refreshing}
            onClick={() => void refreshOverview()}
            className="touch-target min-h-9 rounded-lg border border-brand-border bg-brand-surface px-3 py-1 font-semibold text-brand-purple hover:bg-brand-surface-soft disabled:cursor-not-allowed disabled:opacity-50"
          >
            {refreshing ? 'Refreshing…' : 'Refresh now'}
          </button>
        </div>

        {refreshErr ? (
          <HubNotice role="alert" tone="error">
            {refreshErr}
          </HubNotice>
        ) : null}
      </div>

      {!model ? null : !model.overview.ok ? (
        <HubNotice what="Support overview" notice={model.overview.notice} />
      ) : (
        (() => {
          const { rows, kpis } = model.overview.data;
          const visible = filterSupportRows(rows, filter);
          const ttfrHint =
            kpis.timeToFirstResponseMs.sample > 0
              ? `p95 ${formatDurationMs(kpis.timeToFirstResponseMs.p95)} · n=${kpis.timeToFirstResponseMs.sample}`
              : 'No responses yet';
          const ttrHint =
            kpis.timeToResolutionMs.sample > 0
              ? `p95 ${formatDurationMs(kpis.timeToResolutionMs.p95)} · n=${kpis.timeToResolutionMs.sample}`
              : 'No resolutions yet';
          const resolutionValue = `${kpis.resolutionVolume.autoResolved} auto / ${kpis.resolutionVolume.adminApproved} admin`;
          const resolutionHint =
            kpis.resolutionVolume.other > 0
              ? `Auto-resolved vs admin-approved (+${kpis.resolutionVolume.other} other)`
              : 'Auto-resolved vs admin-approved';
          const escalationHint = `${kpis.escalationRate.escalated} of ${kpis.escalationRate.total} tickets`;

          return (
            <>
              <section
                aria-label="Support KPIs"
                className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
              >
                <KpiCard
                  label="Open"
                  value={kpis.openCount}
                  hint={`${kpis.inProgressCount} in progress`}
                  tone={kpis.openCount ? 'degraded' : 'healthy'}
                  icon="support_agent"
                />
                <KpiCard
                  label="Awaiting admin approval"
                  value={kpis.awaitingAdminApproval}
                  hint="Needs Admin queue"
                  tone={kpis.awaitingAdminApproval ? 'down' : 'healthy'}
                  icon="pending_actions"
                />
                <KpiCard
                  label="Time to first response"
                  value={formatDurationMs(kpis.timeToFirstResponseMs.median)}
                  hint={ttfrHint}
                  icon="schedule"
                />
                <KpiCard
                  label="Time to resolution"
                  value={formatDurationMs(kpis.timeToResolutionMs.median)}
                  hint={ttrHint}
                  icon="task_alt"
                />
                <KpiCard
                  label="Resolution volume"
                  value={resolutionValue}
                  hint={resolutionHint}
                  icon="auto_awesome"
                />
                <KpiCard
                  label="Escalation rate"
                  value={formatEscalationPercent(kpis.escalationRate)}
                  hint={escalationHint}
                  tone={kpis.escalationRate.escalated ? 'degraded' : 'healthy'}
                  icon="warning"
                />
              </section>

              {model.truncated ? <HubNotice>{SUPPORT_TRUNCATED}</HubNotice> : null}
              {model.issueLookupNotice ? (
                <HubNotice what="GitHub issues" notice={model.issueLookupNotice} />
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <HubTabs
                  label="Support queue filter"
                  items={[
                    {
                      href: '/support?filter=open',
                      label: `Open (${kpis.openCount})`,
                      current: filter === 'open',
                    },
                    {
                      href: '/support?filter=in-progress',
                      label: `In Progress (${kpis.inProgressCount})`,
                      current: filter === 'in-progress',
                    },
                    {
                      href: '/support?filter=needs-admin',
                      label: `Needs Admin (${kpis.awaitingAdminApproval})`,
                      current: filter === 'needs-admin',
                    },
                    {
                      href: '/support?filter=resolved',
                      label: `Resolved (${kpis.resolvedCount})`,
                      current: filter === 'resolved',
                    },
                    {
                      href: '/support?filter=escalated',
                      label: `Escalated (${kpis.escalatedCount})`,
                      current: filter === 'escalated',
                    },
                    {
                      href: '/support',
                      label: `All (${rows.length})`,
                      current: filter === 'all',
                    },
                  ]}
                />
                <ExportLink href="/api/hub/export/tickets" />
              </div>

              <p className="text-xs text-brand-ink-soft">
                Showing {visible.length} of {rows.length} support tickets. Ticket summaries and
                evidence stay with the tenant and the hub agents. Approvals run under your verified
                hub-admin session and are durably audited.
              </p>

              <HubTable
                caption="Support tickets (spoke to hub), oldest open first"
                columns={SUPPORT_COLUMNS}
                stack
                count={visible.length}
                empty={emptyMessageFor(filter, rows.length)}
              >
                {visible.map((t) => (
                  <tr
                    key={t.id}
                    className={rowCls}
                    data-ticket={t.id}
                    data-queue-state={t.queueState}
                  >
                    <th scope="row" {...colL(0)} className={`${cell} font-semibold`} title={t.id}>
                      <code>{short(t.id)}</code>
                      {t.cardRef?.url ? (
                        <span className="mt-0.5 block text-xs font-normal">
                          <ExtLink href={t.cardRef.url}>Board card</ExtLink>
                        </span>
                      ) : null}
                    </th>
                    <td {...colL(1)} className={cell}>
                      <SafeTenantLink slug={t.slug} />
                    </td>
                    <td {...colL(2)} className={cell}>
                      {t.category}
                    </td>
                    <td {...colL(3)} className={cell}>
                      {t.severity !== '—' ? (
                        <StateBadge label={t.severity} tone={severityTone(t.severity)} />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td {...colL(4)} className={cell}>
                      <div className="space-y-1">
                        <StateBadge
                          label={requestStatusLabel(t.status)}
                          tone={toneOf(t.status)}
                        />
                        {t.escalationReason ? (
                          <span className="block text-[11px] text-brand-ink-soft">
                            Escalation: <code>{t.escalationReason}</code>
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td {...colL(5)} className={`${cell} whitespace-nowrap`}>
                      {formatSupportAge(t.ageHours)}
                    </td>
                    <td {...colL(6)} className={cell}>
                      <HubResponseCell row={t} />
                    </td>
                    <td {...colL(7)} className={`${cell} max-w-xs wrap-anywhere text-xs`}>
                      {t.outcome ?? '—'}
                      {t.resolutionSource ? (
                        <span className="mt-0.5 block text-[11px] text-brand-ink-soft">
                          Resolved via: {t.resolutionSource}
                        </span>
                      ) : null}
                    </td>
                    <td {...colL(8)} className={cell}>
                      <GitHubIssueCell row={t} />
                    </td>
                    <td {...colL(9)} className={`${cell} min-w-60`}>
                      {t.pendingApproval ? (
                        <ApprovalActionCard
                          approval={t.pendingApproval}
                          surface="pulse-support"
                          compact
                          disabled={!sessionActive}
                          approverLabel={approverLabel}
                          signInHref={SUPPORT_SIGN_IN}
                          onBusyChange={handleCardBusyChange}
                          onResolved={() => void refreshOverview()}
                        />
                      ) : (
                        <span className="text-xs text-brand-ink-soft">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </HubTable>
            </>
          );
        })()
      )}
    </div>
  );
}
