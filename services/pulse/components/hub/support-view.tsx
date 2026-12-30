'use client';

import { KpiCard } from '@/components/kpi-card';
import type { HubAssistantSettings } from '@/lib/hub/assistant-settings';
import type { HubResult } from '@/lib/hub/control-api';
import type { SupportOverviewModel } from '@/lib/hub/support';
import {
  filterSupportTickets,
  formatDurationMs,
  formatEscalationPercent,
  type SupportFilter,
} from '@/lib/hub/support-model';
import { TenantLink } from './fleet-view';
import {
  cell,
  cellLabels,
  HubNotice,
  HubTable,
  HubTabs,
  requestStatusLabel,
  rowCls,
  StateBadge,
  toneOf,
} from './hub-ui';
import { SupportApproveButton } from './support-approve-button';
import { SupportAutoModePanel } from './support-auto-mode';

export const SUPPORT_COLUMNS = [
  'Ticket',
  'Tenant',
  'Category',
  'Severity',
  'Status',
  'Queue',
  'Approval',
];

export const SUPPORT_SIGN_IN = '/auth/signin?callbackUrl=%2Fsupport';

const short = (id: string) => id.slice(0, 8);
const colL = cellLabels(SUPPORT_COLUMNS);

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

export function SupportView({
  model,
  filter = 'all',
  reauth = false,
  retry = false,
  settings = null,
}: {
  model: SupportOverviewModel | null;
  filter?: SupportFilter;
  reauth?: boolean;
  retry?: boolean;
  settings?: HubResult<HubAssistantSettings> | null;
}) {
  return (
    <div className="space-y-6">
      {reauth ? (
        <HubNotice>
          Your hub admin sign-in has expired. Sign in again to view Support. No service-token
          fallback is used.{' '}
          <a className="touch-target text-brand-purple underline" href={SUPPORT_SIGN_IN}>
            Sign in again
          </a>
        </HubNotice>
      ) : null}
      {retry ? (
        <HubNotice>
          Your hub sign-in could not be refreshed just now. Support did not load. Try again in a
          moment.
        </HubNotice>
      ) : null}

      <SupportAutoModePanel initialResult={settings} reauth={reauth || retry} />

      {!model || reauth || retry ? null : !model.overview.ok ? (
        <HubNotice what="Support overview" notice={model.overview.notice} />
      ) : (
        (() => {
          const { tickets, kpis, queues, truncated } = model.overview.data;
          const visible = filterSupportTickets(tickets, filter);
          return (
            <>
              <section
                aria-label="Support KPIs"
                className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
              >
                <KpiCard
                  label="Open"
                  value={kpis.openCount}
                  tone={kpis.openCount ? 'degraded' : 'healthy'}
                  icon="support_agent"
                />
                <KpiCard
                  label="Awaiting admin approval"
                  value={kpis.awaitingAdminApproval}
                  tone={kpis.awaitingAdminApproval ? 'down' : 'healthy'}
                  icon="pending_actions"
                />
                <KpiCard
                  label="Time to first response"
                  value={formatDurationMs(kpis.timeToFirstResponseMs.median)}
                  hint={`p90 ${formatDurationMs(kpis.timeToFirstResponseMs.p90)}`}
                  icon="schedule"
                />
                <KpiCard
                  label="Time to resolution"
                  value={formatDurationMs(kpis.timeToResolutionMs.median)}
                  hint={`p90 ${formatDurationMs(kpis.timeToResolutionMs.p90)}`}
                  icon="task_alt"
                />
                <KpiCard
                  label="Auto vs admin resolved"
                  value={`${kpis.resolutionVolume.autoResolved} / ${kpis.resolutionVolume.adminApproved}`}
                  hint="Auto-resolved vs admin-approved"
                  icon="smart_toy"
                />
                <KpiCard
                  label="Escalation rate"
                  value={formatEscalationPercent(kpis.escalationRate)}
                  hint={`${kpis.escalationRate.escalated} of ${kpis.escalationRate.total}`}
                  icon="priority_high"
                />
              </section>

              {truncated ? (
                <HubNotice>Only the newest support requests were returned.</HubNotice>
              ) : null}

              <HubTabs
                label="Support ticket filter"
                items={[
                  { href: '/support', label: `All (${tickets.length})`, current: filter === 'all' },
                  {
                    href: '/support?filter=open',
                    label: `Open (${queues.open})`,
                    current: filter === 'open',
                  },
                  {
                    href: '/support?filter=in-progress',
                    label: `In Progress (${queues.inProgress})`,
                    current: filter === 'in-progress',
                  },
                  {
                    href: '/support?filter=needs-human',
                    label: `Needs Admin (${queues.needsAdmin})`,
                    current: filter === 'needs-admin',
                  },
                  {
                    href: '/support?filter=resolved',
                    label: `Resolved (${queues.resolved})`,
                    current: filter === 'resolved',
                  },
                  {
                    href: '/support?filter=escalated',
                    label: `Escalated (${queues.escalated})`,
                    current: filter === 'escalated',
                  },
                ]}
              />

              <p className="text-xs text-brand-ink-soft">
                Metadata only. Ticket summaries and evidence stay with the tenant and the hub
                agents.
              </p>

              <HubTable
                caption="Support tickets (spoke to hub)"
                columns={SUPPORT_COLUMNS}
                stack
                count={visible.length}
                empty={emptyMessageFor(filter, tickets.length)}
              >
                {visible.map((t) => (
                  <tr key={t.id} className={rowCls} data-ticket={t.id}>
                    <th scope="row" {...colL(0)} className={`${cell} font-semibold`} title={t.id}>
                      <code>{short(t.id)}</code>
                    </th>
                    <td {...colL(1)} className={cell}>
                      <TenantLink slug={t.slug} />
                    </td>
                    <td {...colL(2)} className={cell}>
                      {t.category}
                    </td>
                    <td {...colL(3)} className={cell}>
                      {t.severity}
                    </td>
                    <td {...colL(4)} className={cell}>
                      <StateBadge label={requestStatusLabel(t.status)} tone={toneOf(t.status)} />
                    </td>
                    <td {...colL(5)} className={cell}>
                      {t.queueState === 'needs-admin' ? 'Needs Admin' : t.queueState}
                    </td>
                    <td {...colL(6)} className={cell}>
                      {t.pendingApproval ? (
                        <SupportApproveButton approval={t.pendingApproval} disabled={reauth} />
                      ) : (
                        '—'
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
