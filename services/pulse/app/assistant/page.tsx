import { notFound, redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL } from '@/components/hub/admin-view';
import { HubAssistantView } from '@/components/hub/assistant-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { PendingApprovals } from '@/components/hub/pending-approvals';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { loadApprovals } from '@/lib/hub/approvals';
import { loadHubAssistant } from '@/lib/hub/assistant';
import { resolveAssistantChatUrl } from '@/lib/hub/assistant-model';
import { hubCaller } from '@/lib/hub/human-token';
import { modelAuthGate } from '@/lib/hub/model-auth-gate';
import { getServiceUrls, pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Hub Admin Assistant · Pulse' };

const SUBTITLE =
  'Hub Open WebUI chat front door, outbound responder queue health, and token-safe AI model subscription failover.';

/**
 * Hub Admin Assistant (/assistant, HAA phase 4d). Rendered in hub mode only (404 on spokes).
 * Requires Keycloak hub-realm `hub-admins` role (Pulse admin); non-admin viewers receive the
 * standard ADMIN_REQUIRED notice matching hub-admin-page.tsx without reading Control API state.
 */
export default async function HubAssistantPage() {
  if (pulseMode() !== 'hub') notFound();
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fassistant');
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

  // The admin's hub-realm token stays strictly on the server; only sanitized view models reach the client.
  const caller = await hubCaller();
  const model = await loadHubAssistant({
    ...(caller.humanToken ? { humanToken: caller.humanToken } : {}),
    includeEmail: true,
  });
  const chatUrl = resolveAssistantChatUrl(getServiceUrls());
  const pulsePublicUrl = getConfig().tenant.publicUrl;
  const approvals = await loadApprovals({
    ...(caller.humanToken ? { humanToken: caller.humanToken } : {}),
  });

  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Hub Admin Assistant" subtitle={SUBTITLE}>
        <a href="/admin" className="text-sm font-semibold text-brand-purple underline">
          ← Back to Admin
        </a>
      </HubHeader>
      <PendingApprovals initial={approvals.approvals} />
      <HubAssistantView
        initialModel={model}
        chatUrl={chatUrl}
        pulsePublicUrl={pulsePublicUrl}
        gate={modelAuthGate(caller, '/assistant')}
      />
    </div>
  );
}
