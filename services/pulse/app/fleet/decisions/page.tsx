import { notFound } from 'next/navigation';
import { HubHeader } from '@/components/hub/hub-ui';
import { LifecycleDecisionsView } from '@/components/hub/lifecycle-decisions-view';
import { hubCaller } from '@/lib/hub/human-token';
import { loadLifecycleDecisions } from '@/lib/hub/lifecycle-decisions';
import { isSpokeLifecycleDecisionsEnabled, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Decisions · Pulse' };

export default async function FleetDecisionsPage() {
  if (pulseMode() !== 'hub' || !isSpokeLifecycleDecisionsEnabled()) notFound();
  const caller = await hubCaller();
  if (!caller.admin) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Decisions" subtitle="Spoke commissioning and decommissioning review." />
        <p role="alert">Hub admin role required.</p>
      </div>
    );
  }
  const model = await loadLifecycleDecisions({
    humanToken: caller.humanToken,
    history: true,
  });
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Decisions"
        subtitle="Review pending spoke commissioning and decommissioning. Approval does not execute the change."
      />
      <LifecycleDecisionsView
        decisions={model.decisions}
        retired={model.retired}
        notice={model.notice}
        canDecide={Boolean(caller.humanToken)}
      />
    </div>
  );
}
