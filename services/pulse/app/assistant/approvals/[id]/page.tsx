import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { PendingApprovals } from '@/components/hub/pending-approvals';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { loadApproval } from '@/lib/hub/approvals';
import { hubCaller } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Approval · Pulse' };

export default async function AssistantApprovalPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  const { id } = await params;
  if (!user)
    redirect(`/auth/signin?callbackUrl=${encodeURIComponent(`/assistant/approvals/${id}`)}`);
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Approval" subtitle="Verified hub admin approval" />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const caller = await hubCaller();
  const loaded = await loadApproval(id, { humanToken: caller.humanToken });
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Approval"
        subtitle="Verified hub admin session. Chat text alone never approves."
      >
        <a href="/assistant" className="text-sm font-semibold text-brand-purple underline">
          ← Back to Assistant
        </a>
      </HubHeader>
      {loaded.notice ? <p role="status">{loaded.notice}</p> : null}
      {loaded.item ? <PendingApprovals initial={[loaded.item]} /> : <p>Approval not found.</p>}
    </div>
  );
}
