import Link from 'next/link';
import { notFound } from 'next/navigation';
import { HubHeader } from '@/components/hub/hub-ui';
import { SpecialistDecision } from '@/components/specialists/decision-buttons';
import { hubClient, SLUG_RE } from '@/lib/hub/control-api';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import {
  liveChannelText,
  proposedChannelText,
  type SpecialistChannel,
  type SpecialistChannelState,
} from '@/lib/specialist-channel';
import {
  proposedSeatText,
  type SeatProposalFields,
  type SpecialistPlankaSeat,
  type SpecialistPlankaSeatState,
  seatStatusText,
} from '@/lib/specialist-planka-seat';

export const dynamic = 'force-dynamic';

interface SpecialistRow {
  id: string;
  status: string;
  idle?: boolean;
  spec?: {
    name?: string;
    modelTier?: string;
    dataAccess?: string[];
    extraTools?: string[];
    channel?: SpecialistChannel | null;
    plankaSeat?: SpecialistPlankaSeat | null;
  };
  proposal?:
    | ({
        extraTools?: string[];
        channel?: SpecialistChannel | null;
        channelRequestedBy?: string | null;
      } & SeatProposalFields)
    | null;
  channelState?: SpecialistChannelState | null;
  plankaSeat?: SpecialistPlankaSeatState | null;
}

/** Everything a proposal waits for: extra tools, a channel binding and the seat's Planka identity (from row.proposal). */
function waitingText(row: SpecialistRow): string {
  return [
    row.proposal?.extraTools?.join(', '),
    proposedChannelText(row.status === 'pending' ? null : row.spec?.channel, row.proposal),
    proposedSeatText(row.status === 'active' ? row.spec?.plankaSeat : null, row.proposal),
  ]
    .filter(Boolean)
    .join('; ');
}

interface ListBody {
  specialists?: SpecialistRow[];
  approvalSurface?: { approver?: string; relay?: string } | null;
}

export default async function HubSpecialistsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  if (!SLUG_RE.test(slug)) notFound();
  if (!(await hubViewer(`/fleet/${slug}/specialists`)))
    return <p role="alert">{VIEWER_REQUIRED}</p>;
  const caller = await hubCaller();
  const read = await hubClient(
    caller.humanToken ? { humanToken: caller.humanToken } : {},
  ).read<ListBody>(`/api/tenants/${slug}/specialists`);
  const rows = read.ok ? read.data.specialists || [] : [];
  const surface = read.ok ? read.data.approvalSurface : null;
  const canDecide = Boolean(caller.admin) && surface?.approver === 'hub-admin';
  return (
    <div className="space-y-6 py-6">
      <p className="text-sm">
        <Link href={`/fleet/${slug}`} className="text-brand-purple underline">
          {slug}
        </Link>{' '}
        / Specialists
      </p>
      <HubHeader
        title={`${slug} specialists`}
        subtitle="Seats the spoke main agent created. Extra tool grants and channel bindings wait for an admin."
      />
      {read.ok ? null : <p role="alert">{read.notice}</p>}
      <p className="text-sm text-brand-ink-soft">
        {surface?.relay || 'Main cannot approve its own extra-tool grant.'}
      </p>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left">
            <th>Seat</th>
            <th>Status</th>
            <th>Lane</th>
            <th>Reads</th>
            <th>Channel</th>
            <th>Planka identity</th>
            <th>Idle</th>
            <th>Proposal</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="border-t">
              <td className="py-2">
                {row.spec?.name || row.id} ({row.id})
              </td>
              <td>{row.status}</td>
              <td>{row.spec?.modelTier || 'plan'}</td>
              <td>{(row.spec?.dataAccess || []).join(', ') || 'workspace'}</td>
              <td>
                {row.status === 'active'
                  ? liveChannelText(row.spec?.channel, row.channelState)
                  : '—'}
              </td>
              <td>{seatStatusText(row.plankaSeat)}</td>
              <td>{row.idle ? '14 days' : 'recent'}</td>
              <td>{waitingText(row) || '—'}</td>
            </tr>
          ))}
          {read.ok && rows.length === 0 ? (
            <tr>
              <td colSpan={8} className="py-3">
                No specialists.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {canDecide
        ? rows
            .filter((r) => r.proposal)
            .map((row) => (
              <section key={row.id} className="space-y-2">
                <h2 className="text-lg font-semibold">{row.id}</h2>
                <p className="text-sm">Waiting: {waitingText(row) || '—'}</p>
                <SpecialistDecision
                  action={`/api/hub/fleet/${slug}/specialists/${row.id}/decision`}
                  id={row.id}
                />
              </section>
            ))
        : null}
    </div>
  );
}
