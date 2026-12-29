import { KpiCard } from '@/components/kpi-card';
import type { ControlApiRequest } from '@/lib/control-api-types';
import { ageHours, formatAge } from '@/lib/hub/control-api';
import type { HumanPrincipalState } from '@/lib/hub/human-session';
import { safeSignInPath } from '@/lib/hub/model-auth-gate';
import { PLAIN } from '@/lib/hub/notices';
import { NEEDS_HUMAN_LIMIT, type QueueModel, RUNNER_LIMIT, safeHref } from '@/lib/hub/queue';
import { DecisionControl, type DecisionGate } from './decision-control';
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

export const REQUEST_COLUMNS = ['Tenant', 'Kind', 'Request', 'Age', 'Links', 'Decision'];
export const REVIEW_COLUMNS = ['Tenant', 'Repository', 'Pull request', 'Routine path', 'Age'];
export const RUNNER_COLUMNS = ['Runner', 'Tenant', 'Repository', 'Status', 'Age', 'Pull request'];
export const BREAKGLASS_COLUMNS = ['Tenant', 'Requester', 'Ticket', 'Granted', 'Expires'];
export const TICKET_COLUMNS = ['Ticket', 'Tenant', 'Category', 'Severity', 'Status', 'Age'];
export const VIEWER_DECISION_HINT = PLAIN.viewerDecision.text;
export const REAUTH_DECISION_HINT = 'Decisions run as you, and your hub sign-in has expired.';
export const RETRY_DECISION_HINT =
  'Decisions run as you, and your hub sign-in could not be refreshed just now. Reload the page to try again.';
export const NEEDS_HUMAN_TRUNCATED = `Only the newest ${NEEDS_HUMAN_LIMIT} Needs Admin requests were returned, so the oldest may be missing from this list. Decide some and reload, or check the Control API.`;
export const RUNNERS_TRUNCATED = `Only the newest ${RUNNER_LIMIT} runners were read, so older failures may be missing.`;
export const QUEUE_SIGN_IN = '/auth/signin?callbackUrl=%2Fqueue';

/** Who may decide (HP02): a Pulse admin with a live hub sign-in. The route handler and the Control API check again. */
export function decisionGate(caller: {
  admin: boolean;
  humanState: HumanPrincipalState;
}): DecisionGate {
  if (!caller.admin) return { enabled: false, reason: VIEWER_DECISION_HINT };
  if (caller.humanState === 'retry') return { enabled: false, reason: RETRY_DECISION_HINT };
  if (caller.humanState !== 'active')
    return { enabled: false, reason: REAUTH_DECISION_HINT, signIn: QUEUE_SIGN_IN };
  return { enabled: true };
}

const short = (id: string) => id.slice(0, 8);
const reqL = cellLabels(REQUEST_COLUMNS);
const revL = cellLabels(REVIEW_COLUMNS);
const runL = cellLabels(RUNNER_COLUMNS);
const bgL = cellLabels(BREAKGLASS_COLUMNS);
const tkL = cellLabels(TICKET_COLUMNS);

/** Links a reviewer needs; for site-publish the reviewed commit and dev build when the payload has them. */
function RequestLinks({ r }: { r: ControlApiRequest }) {
  const p = r.payload ?? {};
  const pr = (r.application as { pr?: { url?: unknown; number?: unknown } } | null | undefined)?.pr;
  const dev = safeHref(p.devUrl ?? p.previewUrl ?? (p.dev as { url?: unknown } | undefined)?.url);
  const links = [
    typeof p.sha === 'string' && /^[0-9a-f]{7,40}$/.test(p.sha) ? (
      <span key="sha">
        sha <code>{p.sha.slice(0, 8)}</code>
      </span>
    ) : null,
    dev ? (
      <ExtLink key="dev" href={dev}>
        Dev build
      </ExtLink>
    ) : null,
    safeHref(p.cardUrl) ? (
      <ExtLink key="card" href={safeHref(p.cardUrl)}>
        Card
      </ExtLink>
    ) : null,
    safeHref(pr?.url) ? (
      <ExtLink key="pr" href={safeHref(pr?.url)}>
        PR{typeof pr?.number === 'number' ? ` #${pr.number}` : ''}
      </ExtLink>
    ) : null,
  ].filter(Boolean);
  return links.length ? <span className="flex flex-wrap gap-x-3">{links}</span> : <>—</>;
}

function Waiting({ model, gate }: { model: QueueModel; gate: DecisionGate }) {
  const { needsHuman, reviews, runners, breakglass, now, truncated } = model;
  return (
    <>
      <section aria-label="Requests in Needs Admin" className="space-y-2">
        {needsHuman.ok && truncated?.needsHuman ? (
          <HubNotice>{NEEDS_HUMAN_TRUNCATED}</HubNotice>
        ) : null}
        {!needsHuman.ok ? (
          <HubNotice what="Requests" notice={needsHuman.notice} />
        ) : (
          <HubTable
            caption="Requests in Needs Admin, oldest first"
            columns={REQUEST_COLUMNS}
            stack
            count={needsHuman.data.length}
            empty="Nothing is waiting in Needs Admin."
          >
            {needsHuman.data.map((r) => (
              <tr key={r.id} className={rowCls} data-request={r.id}>
                <th scope="row" {...reqL(0)} className={`${cell} font-semibold`}>
                  {r.slug}
                </th>
                <td {...reqL(1)} className={cell}>
                  {r.kind}
                </td>
                {/* Support summaries are ticket bodies: hub surfaces show their id only (plan amendment G3). */}
                <td {...reqL(2)} className={`${cell} max-w-md wrap-anywhere`}>
                  <code>{short(r.id)}</code>
                  {r.kind !== 'support' && r.summary ? (
                    <span className="block">{r.summary}</span>
                  ) : null}
                </td>
                <td {...reqL(3)} className={cell}>
                  {formatAge(ageHours(r.createdAt, now))}
                </td>
                <td {...reqL(4)} className={cell}>
                  <RequestLinks r={r} />
                </td>
                <td {...reqL(5)} className={cell}>
                  <DecisionControl requestId={r.id} gate={gate} />
                </td>
              </tr>
            ))}
          </HubTable>
        )}
      </section>
      <section aria-label="Open reviews">
        {!reviews.ok ? (
          <HubNotice what="Reviews" notice={reviews.notice} />
        ) : (
          <HubTable
            caption="Open reviews"
            columns={REVIEW_COLUMNS}
            stack
            count={reviews.data.length}
            empty="No reviews are pending."
          >
            {reviews.data.map((rv) => (
              <tr key={rv.id} className={rowCls}>
                <th scope="row" {...revL(0)} className={`${cell} font-semibold`}>
                  {rv.slug}
                </th>
                <td {...revL(1)} className={cell}>
                  {rv.repo ?? '—'}
                </td>
                <td {...revL(2)} className={cell}>
                  <ExtLink href={safeHref(rv.prUrl)}>
                    {rv.prNumber ? `#${rv.prNumber}` : 'PR'}
                  </ExtLink>
                </td>
                <td {...revL(3)} className={cell}>
                  {rv.routine ? 'Routine' : 'Not routine (human-only review)'}
                </td>
                <td {...revL(4)} className={cell}>
                  {formatAge(ageHours(rv.createdAt, now))}
                </td>
              </tr>
            ))}
          </HubTable>
        )}
      </section>
      <section aria-label="Runners">
        {runners.ok && truncated?.runners ? <HubNotice>{RUNNERS_TRUNCATED}</HubNotice> : null}
        {!runners.ok ? (
          <HubNotice what="Runners" notice={runners.notice} />
        ) : (
          <HubTable
            caption="Runners in flight, and failed in the last 7 days"
            columns={RUNNER_COLUMNS}
            stack
            count={runners.data.length}
            empty="No runners in flight or failed."
          >
            {runners.data.map((rn) => (
              <tr key={rn.id} className={rowCls}>
                <th scope="row" {...runL(0)} className={`${cell} font-semibold`}>
                  <code>{short(rn.id)}</code>
                </th>
                <td {...runL(1)} className={cell}>
                  {rn.slug ?? '—'}
                </td>
                <td {...runL(2)} className={cell}>
                  {rn.repo ?? '—'}
                </td>
                <td {...runL(3)} className={cell}>
                  <StateBadge label={rn.status} tone={toneOf(rn.status)} />
                </td>
                <td {...runL(4)} className={cell}>
                  {formatAge(ageHours(rn.createdAt, now))}
                </td>
                <td {...runL(5)} className={cell}>
                  {safeHref(rn.pr?.url) ? (
                    <ExtLink href={safeHref(rn.pr?.url)}>
                      {rn.pr?.number ? `#${rn.pr.number}` : 'PR'}
                    </ExtLink>
                  ) : (
                    'None'
                  )}
                </td>
              </tr>
            ))}
          </HubTable>
        )}
      </section>
      <section aria-label="Break-glass windows">
        {!breakglass.ok ? (
          <HubNotice what="Break-glass" notice={breakglass.notice} />
        ) : (
          <HubTable
            caption="Open break-glass windows"
            columns={BREAKGLASS_COLUMNS}
            stack
            count={breakglass.data.length}
            empty="No break-glass window is open."
          >
            {breakglass.data.map((g) => (
              <tr key={g.id} className={rowCls}>
                <th scope="row" {...bgL(0)} className={`${cell} font-semibold`}>
                  {g.slug}
                </th>
                <td {...bgL(1)} className={cell}>
                  {g.requester ?? '—'}
                </td>
                <td {...bgL(2)} className={cell}>
                  {g.ticket ?? '—'}
                </td>
                <td {...bgL(3)} className={cell}>
                  {g.grantedAt ?? '—'}
                </td>
                <td {...bgL(4)} className={cell}>
                  {g.expiresAt ?? '—'}
                </td>
              </tr>
            ))}
          </HubTable>
        )}
      </section>
    </>
  );
}

function Tickets({ model, showSupportLink }: { model: QueueModel; showSupportLink: boolean }) {
  const { tickets } = model;
  if (!tickets.ok) return <HubNotice what="Tickets" notice={tickets.notice} />;
  const { rows, metrics } = tickets.data;
  return (
    <>
      <section aria-label="Ticket metrics" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Open"
          value={metrics.open}
          tone={metrics.open ? 'degraded' : 'healthy'}
          icon="support_agent"
        />
        <KpiCard label="Oldest open" value={formatAge(metrics.oldestOpenHours)} icon="schedule" />
        <KpiCard label="Opened in 7 d" value={metrics.opened7d} icon="add_circle" />
        <KpiCard label="Closed in 7 d" value={metrics.closed7d} icon="task_alt" />
      </section>
      <p className="text-xs text-brand-ink-soft">
        From the latest {metrics.sample} requests. Ticket text stays with the tenant and the hub
        agents.
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <ExportLink href="/api/hub/export/tickets" />
        {showSupportLink ? (
          <a
            href="/support"
            className="touch-target text-sm font-semibold text-brand-purple underline"
          >
            Open full Support page
          </a>
        ) : null}
      </div>
      <HubTable
        caption="Support tickets (spoke to hub), oldest first"
        columns={TICKET_COLUMNS}
        stack
        count={rows.length}
        empty="No support tickets."
      >
        {rows.map((t) => (
          <tr key={t.id} className={rowCls}>
            <th scope="row" {...tkL(0)} className={`${cell} font-semibold`}>
              <code>{short(t.id)}</code>
            </th>
            <td {...tkL(1)} className={cell}>
              {t.slug}
            </td>
            <td {...tkL(2)} className={cell}>
              {t.category}
            </td>
            <td {...tkL(3)} className={cell}>
              {t.severity}
            </td>
            <td {...tkL(4)} className={cell}>
              <StateBadge label={requestStatusLabel(t.status)} tone={toneOf(t.status)} />
            </td>
            <td {...tkL(5)} className={cell}>
              {formatAge(t.ageHours)}
            </td>
          </tr>
        ))}
      </HubTable>
    </>
  );
}

export function QueueView({
  model,
  view,
  gate = { enabled: false, reason: VIEWER_DECISION_HINT },
  hubAdmin,
}: {
  model: QueueModel;
  view: 'waiting' | 'tickets';
  gate?: DecisionGate;
  hubAdmin?: boolean;
}) {
  const gateSignIn = safeSignInPath(gate.signIn);
  const showSupportLink = hubAdmin ?? gate.enabled;
  return (
    <>
      {!gate.enabled && gateSignIn && gate.reason ? (
        <HubNotice>
          {gate.reason}{' '}
          <a href={gateSignIn} className="font-semibold text-brand-purple underline">
            Sign in again
          </a>
        </HubNotice>
      ) : null}
      <HubTabs
        label="Queue view"
        items={[
          { href: '/queue', label: 'Waiting on me', current: view === 'waiting' },
          { href: '/queue?view=tickets', label: 'Tickets', current: view === 'tickets' },
        ]}
      />
      {view === 'tickets' ? (
        <Tickets model={model} showSupportLink={showSupportLink} />
      ) : (
        <Waiting model={model} gate={gate} />
      )}
    </>
  );
}
