import { HubHeader } from '@/components/hub/hub-ui';
import { SupportView } from '@/components/hub/support-view';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadSupport, parseSupportFilter } from '@/lib/hub/support';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Support · Pulse' };

export default async function SupportPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hubViewer('/support'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const filter = parseSupportFilter((await searchParams).filter);
  const caller = await hubCaller();
  const model = await loadSupport(caller.humanToken ? { humanToken: caller.humanToken } : {});
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Support"
        subtitle="Spoke-to-hub support tickets, hub-agent response status, and linked platform GitHub issues. Read-only."
      />
      <SupportView
        model={model}
        filter={filter}
        reauth={caller.admin && caller.humanState === 'reauth'}
      />
    </div>
  );
}
