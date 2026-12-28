import { redirect } from 'next/navigation';
import { cell, Notice, rowCls, StackTable } from '@/components/shared/pulse-ui';
import { SpecialistActorAudit } from '@/components/specialists/actor-audit';
import { SpecialistDecision } from '@/components/specialists/decision-buttons';
import { auth } from '@/lib/auth';
import { hasRole, isAdmin, type PulseUser } from '@/lib/auth-types';
import { ControlApiError, controlApi, type SpecialistRow } from '@/lib/control-api';
import { pulseMode } from '@/lib/modules';
import { liveChannelText, proposedChannelText } from '@/lib/specialist-channel';
import { proposedSeatText, seatStatusText } from '@/lib/specialist-planka-seat';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Specialists · Pulse' };

function line(row: SpecialistRow) {
  const spec =
    row.proposal && row.status === 'pending' ? { ...row.spec, ...row.proposal } : row.spec;
  // What waits for approval is on row.proposal, also for an already-active seat.
  const extra = row.proposal?.extraTools?.length ? row.proposal.extraTools.join(', ') : '';
  const bind = proposedChannelText(
    row.status === 'pending' ? null : row.spec?.channel,
    row.proposal,
  );
  // The seat identity comes from row.proposal against the live grant, also when the seat is already active.
  const seat = proposedSeatText(
    row.status === 'active' ? row.spec?.plankaSeat : null,
    row.proposal,
  );
  const tools = [extra, bind, seat].filter(Boolean).join('; ') || 'none waiting';
  const data = spec?.dataAccess?.join(', ') || 'workspace';
  const channel =
    row.status === 'active' ? liveChannelText(row.spec?.channel, row.channelState) : '—';
  return {
    name: spec?.name || row.id,
    data,
    tools,
    channel,
    planka: seatStatusText(row.plankaSeat),
    tier: spec?.modelTier || 'plan',
    delegate: spec?.delegate || '',
  };
}

export default async function SpecialistsPage() {
  if (pulseMode() === 'hub') redirect('/fleet');
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fspecialists');
  const canDecide = hasRole(user, 'spoke-admin');
  let rows: SpecialistRow[] = [];
  let relay =
    'A spoke admin approves extra tool grants and channel bindings on this page. Main cannot approve its own grant.';
  let approver = 'spoke-admin';
  let notice: string | null = null;
  try {
    const body = await controlApi().listSpecialists();
    rows = body.specialists || [];
    if (body.approvalSurface?.relay) relay = body.approvalSurface.relay;
    if (body.approvalSurface?.approver) approver = body.approvalSurface.approver;
  } catch (err) {
    notice =
      err instanceof ControlApiError ? err.message.slice(0, 200) : 'Specialists are not available.';
  }
  const waiting = rows.filter((r) => r.proposal);
  return (
    <div className="space-y-6 py-6">
      <h1 className="text-2xl font-semibold text-brand-purple">Specialists</h1>
      <p className="text-sm text-brand-ink-soft">{relay}</p>
      {approver === 'hub-admin' ? (
        <Notice>
          This workspace has no spoke-admins group. A hub admin approves proposals on hub Pulse,
          Fleet, this spoke, Specialists.
        </Notice>
      ) : null}
      {notice ? <Notice role="alert" tone="error" notice={notice} /> : null}
      {rows.length > 0 ? (
        <StackTable
          caption="Specialists"
          captionSrOnly
          columns={[
            'Seat',
            'Status',
            'Lane',
            'Reads',
            'Channel',
            'Planka identity',
            'Idle',
            'Proposal',
          ]}
          count={rows.length}
          empty="No specialists yet. Main creates one when you ask."
        >
          {rows.map((row) => {
            const view = line(row);
            return (
              <tr key={row.id} className={rowCls}>
                <th scope="row" className={`${cell} font-normal`}>
                  {view.name} <span className="text-brand-ink-soft">({row.id})</span>
                </th>
                <td className={cell}>{row.status}</td>
                <td className={cell}>{view.tier}</td>
                <td className={cell}>{view.data}</td>
                <td className={cell}>{view.channel}</td>
                <td className={cell}>{view.planka}</td>
                <td className={cell}>{row.idle ? '14 days' : 'recent'}</td>
                <td className={cell}>{row.proposal ? view.tools : '—'}</td>
              </tr>
            );
          })}
        </StackTable>
      ) : !notice ? (
        <Notice>No specialists yet. Main creates one when you ask.</Notice>
      ) : null}
      {isAdmin(user) ? <SpecialistActorAudit /> : null}
      {canDecide && approver === 'spoke-admin'
        ? waiting.map((row) => (
            <section key={row.id} className="space-y-2">
              <h2 className="text-lg font-semibold">{row.id}</h2>
              <p className="text-sm">Waiting: {line(row).tools}</p>
              <SpecialistDecision
                action={`/api/specialists/${row.id}/decision`}
                id={row.id}
                touchTarget
              />
            </section>
          ))
        : null}
    </div>
  );
}
