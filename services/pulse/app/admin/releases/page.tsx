import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { ReleasesView } from '@/components/hub/releases-view';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { redirectExpiredHubSession } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadHubReleases } from '@/lib/hub/releases';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Releases & GitHub · Pulse' };

const SUBTITLE =
  'Compare live Argo CD chart and image pins against signed releases, and view fleet PRs, workflow runs, and platform issues filed by this hub.';

/**
 * Hub Releases & GitHub Admin page (/admin/releases).
 * Hub mode only (404 on spokes), Pulse admin (`hub-admins`) only.
 */
export default async function HubReleasesPage() {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Freleases');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Releases & GitHub" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/admin/releases');
  }
  const model = await loadHubReleases(caller.humanToken ? { humanToken: caller.humanToken } : {});
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Releases & GitHub" subtitle={SUBTITLE}>
        <a href="/admin" className="text-sm font-semibold text-brand-purple underline">
          Back to Admin
        </a>
      </HubHeader>
      <ReleasesView model={model} reauth={caller.humanState === 'reauth'} />
    </div>
  );
}
