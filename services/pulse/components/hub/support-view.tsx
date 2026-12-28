import { KpiCard } from '@/components/kpi-card';
import type { PodStatus } from '@/components/status-badge';
import { formatAge } from '@/lib/hub/control-api';
import {
  filterSupportRows,
  SUPPORT_TICKETS_LIMIT,
  type SupportFilter,
  type SupportModel,
  type SupportTicketRow,
} from '@/lib/hub/support';
import { TenantLink } from './fleet-view';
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
];

export const SUPPORT_SIGN_IN = '/auth/signin?callbackUrl=%2Fsupport';
export const SUPPORT_TRUNCATED = `Only the newest ${SUPPORT_TICKETS_LIMIT} support requests were returned, so older tickets may be omitted.`;

const short = (id: string) => id.slice(0, 8);
const colL = cellLabels(SUPPORT_COLUMNS);

function severityTone(severity: string): PodStatus {
  const s = severity.toLowerCase();
  if (s === 'critical' || s === 'high' || s === 'sev1' || s === 'p0') return 'down';
  if (s === 'warning' || s === 'medium' || s === 'sev2' || s === 'p1') return 'degraded';
  if (s === 'info' || s === 'low') return 'healthy';
  return 'unknown';
}

function HubResponseCell({ row }: { row: SupportTicketRow }) {
  const countSuffix = row.commentCount > 1 ? ` · ${row.commentCount} comments` : '';
  const ageSuffix =
    row.lastCommentAgeHours !== null ? ` · ${formatAge(row.lastCommentAgeHours)} ago` : '';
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
    case 'needs-human':
      return 'No support tickets in Needs Admin.';
    case 'unanswered':
      return 'Every open support ticket has a hub response.';
    case 'escalated':
      return 'No support tickets are waiting on an open GitHub issue.';
    case 'closed':
      return 'No closed support tickets in this window.';
    default:
      return 'No support tickets.';
  }
}

/**
 * Dedicated Hub Pulse Support view (/support, issue #2332).
 * Strictly read-only, G3-compliant (never renders ticket summary or evidence bodies).
 */
export function SupportView({
  model,
  filter = 'all',
  reauth = false,
}: {
  model: SupportModel;
  filter?: SupportFilter;
  reauth?: boolean;
}) {
  const { tickets, issueLookupNotice, truncated } = model;

  return (
    <div className="space-y-6">
      {reauth ? (
        <HubNotice>
          Your hub sign-in has expired, so this page read with the Pulse service token.{' '}
          <a className="touch-target text-brand-purple underline" href={SUPPORT_SIGN_IN}>
            Sign in again
          </a>
        </HubNotice>
      ) : null}

      {!tickets.ok ? (
        <HubNotice what="Support tickets" notice={tickets.notice} />
      ) : (
        (() => {
          const { rows, metrics } = tickets.data;
          const visible = filterSupportRows(rows, filter);
          const closedCount = rows.length - metrics.open;
          const openIssueValue =
            metrics.unresolvedIssueCount > 0 && metrics.waitingOnOpenIssue === 0
              ? '—'
              : metrics.waitingOnOpenIssue;
          const openIssueSub =
            metrics.unresolvedIssueCount > 0
              ? metrics.unresolvedIssueCount === metrics.linkedIssueCount
                ? `${metrics.linkedIssueCount} linked · status unavailable`
                : `${metrics.linkedIssueCount} linked · ${metrics.unresolvedIssueCount} status unavailable`
              : metrics.linkedIssueCount > 0
                ? `${metrics.linkedIssueCount} linked total`
                : 'No linked issues';

          return (
            <>
              <section
                aria-label="Support metrics"
                className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
              >
                <KpiCard
                  label="Open"
                  value={metrics.open}
                  tone={metrics.open ? 'degraded' : 'healthy'}
                  icon="support_agent"
                />
                <KpiCard
                  label="Needs Admin"
                  value={metrics.needsHuman}
                  tone={metrics.needsHuman ? 'down' : 'healthy'}
                  icon="pending_actions"
                />
                <KpiCard
                  label="Unanswered"
                  value={metrics.unanswered}
                  hint="Open, no hub-agent reply"
                  tone={metrics.unanswered ? 'degraded' : 'healthy'}
                  icon="mark_chat_unread"
                />
                <KpiCard
                  label="Open GitHub issue"
                  value={openIssueValue}
                  hint={openIssueSub}
                  tone={metrics.waitingOnOpenIssue ? 'degraded' : 'healthy'}
                  icon="bug_report"
                />
                <KpiCard
                  label="Oldest open"
                  value={formatAge(metrics.oldestOpenHours)}
                  icon="schedule"
                />
                <KpiCard label="Opened in 7 d" value={metrics.opened7d} icon="add_circle" />
                <KpiCard label="Closed in 7 d" value={metrics.closed7d} icon="task_alt" />
              </section>

              {truncated ? <HubNotice>{SUPPORT_TRUNCATED}</HubNotice> : null}
              {issueLookupNotice ? (
                <HubNotice what="GitHub issues" notice={issueLookupNotice} />
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <HubTabs
                  label="Support ticket filter"
                  items={[
                    { href: '/support', label: `All (${rows.length})`, current: filter === 'all' },
                    {
                      href: '/support?filter=open',
                      label: `Open (${metrics.open})`,
                      current: filter === 'open',
                    },
                    {
                      href: '/support?filter=needs-human',
                      label: `Needs Admin (${metrics.needsHuman})`,
                      current: filter === 'needs-human',
                    },
                    {
                      href: '/support?filter=unanswered',
                      label: `Unanswered (${metrics.unanswered})`,
                      current: filter === 'unanswered',
                    },
                    {
                      href: '/support?filter=escalated',
                      label: `Open GitHub issue (${metrics.waitingOnOpenIssue})`,
                      current: filter === 'escalated',
                    },
                    {
                      href: '/support?filter=closed',
                      label: `Closed (${closedCount})`,
                      current: filter === 'closed',
                    },
                  ]}
                />
                <ExportLink href="/api/hub/export/tickets" />
              </div>

              <p className="text-xs text-brand-ink-soft">
                From the latest {metrics.sample} support requests. Ticket summaries and evidence
                stay with the tenant and the hub agents. Read-only view.
              </p>

              <HubTable
                caption="Support tickets (spoke to hub), oldest open first"
                columns={SUPPORT_COLUMNS}
                stack
                count={visible.length}
                empty={emptyMessageFor(filter, rows.length)}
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
                      {t.severity !== '—' ? (
                        <StateBadge label={t.severity} tone={severityTone(t.severity)} />
                      ) : (
                        '—'
                      )}
                    </td>
                    <td {...colL(4)} className={cell}>
                      <StateBadge label={requestStatusLabel(t.status)} tone={toneOf(t.status)} />
                    </td>
                    <td {...colL(5)} className={`${cell} whitespace-nowrap`}>
                      {formatAge(t.ageHours)}
                    </td>
                    <td {...colL(6)} className={cell}>
                      <HubResponseCell row={t} />
                    </td>
                    <td {...colL(7)} className={`${cell} max-w-xs wrap-anywhere text-xs`}>
                      {t.outcome ?? '—'}
                    </td>
                    <td {...colL(8)} className={cell}>
                      <GitHubIssueCell row={t} />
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
