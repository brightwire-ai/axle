import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { AssistantSettingsView } from '@/components/hub/assistant-settings-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { loadAssistantSettings } from '@/lib/hub/assistant-settings';
import { hubCaller } from '@/lib/hub/human-token';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Hub Admin Assistant · Admin · Pulse' };

const SUBTITLE =
  'Configure per-deployment Needs Admin Auto mode for the Hub Admin Assistant. Defaults to Off for unconfigured deployments and grants no additional permissions.';

/**
 * Hub Admin -> Hub Admin Assistant setup page (#2405).
 * Hub mode only (404 on spokes), authorized hub admin (`hub-admins`) only.
 */
export default async function HubAdminAssistantPage() {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Fhub-admin-assistant');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Hub Admin Assistant" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const caller = await hubCaller();
  const reauth = caller.humanState === 'reauth';
  const result = reauth
    ? null
    : await loadAssistantSettings(caller.humanToken ? { humanToken: caller.humanToken } : {});
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Hub Admin Assistant" subtitle={SUBTITLE}>
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <a href="/admin" className="font-semibold text-brand-purple underline">
            Back to Admin
          </a>
          <a href="/assistant" className="font-semibold text-brand-purple underline">
            Assistant status &amp; turns
          </a>
        </div>
      </HubHeader>
      <AssistantSettingsView initialResult={result} reauth={reauth} />
    </div>
  );
}
