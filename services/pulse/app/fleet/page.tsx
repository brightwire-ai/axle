import { FleetView } from '@/components/hub/fleet-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { getTenantLinks } from '@/lib/config';
import { diagnosticGate } from '@/lib/hub/diagnostic-gate';
import { loadFleet } from '@/lib/hub/fleet';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Fleet · Pulse' };

export default async function FleetPage() {
  if (!(await hubViewer('/fleet'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const caller = await hubCaller();
  const model = await loadFleet(caller.humanToken ? { humanToken: caller.humanToken } : {});
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Fleet"
        subtitle="Tenant and hub health from the Control API. Hub admins can run a diagnostic on an unhealthy tenant."
      />
      <FleetView
        model={model}
        diagnostic={diagnosticGate(caller, '/fleet')}
        showPulseLinks={caller.admin}
        tenantLinks={caller.admin ? getTenantLinks() : null}
      />
    </div>
  );
}
