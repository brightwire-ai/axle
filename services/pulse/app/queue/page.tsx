import { HubHeader } from '@/components/hub/hub-ui';
import { decisionGate, QueueView } from '@/components/hub/queue-view';
import { hubViewer, redirectExpiredHubSession, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadQueue } from '@/lib/hub/queue';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Queue · Pulse' };

export default async function QueuePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hubViewer('/queue'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const view = (await searchParams).view === 'tickets' ? 'tickets' : 'waiting';
  // The admin's token stays on the server: the client gets the model and a boolean gate only.
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/queue');
  }
  const model = await loadQueue(caller.humanToken ? { humanToken: caller.humanToken } : {});
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Queue"
        subtitle="What is waiting on a human, oldest first. Hub admins decide here as themselves."
      />
      <QueueView model={model} view={view} gate={decisionGate(caller)} />
    </div>
  );
}
