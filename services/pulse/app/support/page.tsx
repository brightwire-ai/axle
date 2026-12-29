import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { SupportView } from '@/components/hub/support-view';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { loadAssistantSettings } from '@/lib/hub/assistant-settings';
import { hubCaller } from '@/lib/hub/human-token';
import { loadSupportOverview, parseSupportFilter } from '@/lib/hub/support';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Support · Pulse' };

const SUBTITLE =
  'Hub-admin support ticket queues, live KPIs, verified approvals, and opt-in Auto mode.';

/**
 * Hub Pulse Support dashboard (/support, #95).
 * Strictly hub-mode only (404 on spokes) and hub-admin only (fail-closed: viewers, operators,
 * and viewerOnly sessions receive ADMIN_REQUIRED with zero Control API reads; expired/missing
 * human sign-in never falls back to the Pulse service token).
 */
export default async function SupportPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (pulseMode() !== 'hub') notFound();
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fsupport');

  const operator =
    (session as { operator?: unknown } | null)?.operator === true || user.operator === true;
  const viewerOnly = user.viewerOnly === true;
  if (!isAdmin(user) || operator || viewerOnly) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Support" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }

  const filter = parseSupportFilter((await searchParams).filter);
  const caller = await hubCaller();
  const approverLabel = user.email ?? user.name ?? null;

  if (!caller.humanToken) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Support" subtitle={SUBTITLE} />
        <SupportView
          model={null}
          initialSettings={null}
          filter={filter}
          sessionState={caller.humanState}
          approverLabel={approverLabel}
          reauth={caller.humanState === 'reauth' || caller.humanState === 'none'}
        />
      </div>
    );
  }

  const [overviewModel, settingsResult] = await Promise.all([
    loadSupportOverview({ humanToken: caller.humanToken }),
    loadAssistantSettings({ humanToken: caller.humanToken }),
  ]);

  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Support" subtitle={SUBTITLE} />
      <SupportView
        model={overviewModel}
        initialSettings={settingsResult}
        filter={filter}
        sessionState={caller.humanState}
        approverLabel={approverLabel}
      />
    </div>
  );
}
