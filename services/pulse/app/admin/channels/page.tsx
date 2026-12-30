import { notFound, redirect } from 'next/navigation';
import { ADMIN_REAUTH, ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubChannelsView } from '@/components/hub/channels-view';
import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { loadHubChannels } from '@/lib/hub/channels';
import { hubCaller } from '@/lib/hub/human-token';
import { getServiceUrls, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Channels · Pulse' };

const SUBTITLE =
  'Messaging channel configuration and app packages for Microsoft Teams, Mattermost, and Slack.';

/**
 * Hub Channels Admin page (/admin/channels).
 * Hub mode only (404 on spokes), Pulse admin (`hub-admins`) only.
 */
export default async function HubChannelsPage() {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin%2Fchannels');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Channels" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const caller = await hubCaller();
  const cfg = getConfig();
  const serviceUrls = getServiceUrls();
  const integrationsEnabled = Boolean(cfg.features.integrations);
  const model = await loadHubChannels(caller.humanToken ? { humanToken: caller.humanToken } : {}, {
    integrationsEnabled,
    serviceUrls,
  });
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Channels" subtitle={SUBTITLE}>
        <a href="/admin" className="text-sm font-semibold text-brand-purple underline">
          Back to Admin
        </a>
      </HubHeader>
      {caller.humanState === 'reauth' ? <HubNotice role="status">{ADMIN_REAUTH}</HubNotice> : null}
      <HubChannelsView
        isAdmin
        integrationsEnabled={integrationsEnabled}
        controlApiConfigured={cfg.controlApi.tokenPresent}
        teamsTargets={model.teamsTargets}
        rosterError={model.rosterError}
        mattermostUrl={model.mattermostUrl}
        slackUrl={model.slackUrl}
      />
    </div>
  );
}
