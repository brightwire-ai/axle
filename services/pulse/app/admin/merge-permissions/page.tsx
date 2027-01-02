import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { MergePermissionsView } from '@/components/hub/merge-permissions-view';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { redirectExpiredHubSession } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadMergePermissions } from '@/lib/hub/merge-permissions';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Merge permissions · Pulse' };

const SUBTITLE =
  'Pull request merge permissions computed from the live Control API policy and security floor. Changes open a draft fleet PR (never a live toggle).';

/**
 * Hub Merge Permissions (AX13 v1/v2, PRD hub-admin-assistant-kit 9.15):
 * Hub mode only (404 on spokes), Pulse admin (`hub-admins`) only. Reads
 * `GET /api/hub/merge-permissions` and opens draft fleet policy PRs via
 * `POST /api/hub/merge-permissions/propose-pr` as the signed-in hub admin.
 */
export default async function HubMergePermissionsPage() {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Fmerge-permissions');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Merge permissions" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/admin/merge-permissions');
  }
  const result = await loadMergePermissions(
    caller.humanToken ? { humanToken: caller.humanToken } : {},
  );
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Merge permissions" subtitle={SUBTITLE}>
        <a href="/admin" className="text-sm font-semibold text-brand-purple underline">
          Back to Admin
        </a>
      </HubHeader>
      <MergePermissionsView result={result} reauth={caller.humanState === 'reauth'} />
    </div>
  );
}
