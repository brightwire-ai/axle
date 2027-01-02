import { redirect } from 'next/navigation';
import { ADMIN_REQUIRED, ADMIN_REQUIRED_DETAIL, HubAdminView } from '@/components/hub/admin-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { ObserverTokensTile } from '@/components/hub/observer-tokens-tile';
import { IntegrationsPanel } from '@/components/integrations-panel';
import { auth } from '@/lib/auth';
import { isAdmin, type PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { hubSlug, loadHubAdmin, parseAuditFilters } from '@/lib/hub/admin';
import { redirectExpiredHubSession } from '@/lib/hub/gate';
import { hubCaller, hubIdentityAdminAccess } from '@/lib/hub/human-token';
import { buildHubTeamsTargets, HUB_TEAMS_PACKAGE_URL } from '@/lib/integrations/teams-targets';
import { getServiceUrls } from '@/lib/modules';

const SUBTITLE =
  'Read-only hub administration: audit stream, tenants, break-glass, releases and hub workloads, read as you.';

/**
 * Hub Admin (docs/plan/hub-pulse-plan.md section 3 page 12, read-only first cut). Rendered by app/admin/page.tsx in
 * hub mode only; the spoke tenant console there is unchanged. Pulse admin role (hub realm group `hub-admins`) only:
 * the Control API reads below are human-preferred and a viewer's token would be refused anyway.
 */
export async function HubAdminPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = (await auth())?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fadmin');
  if (!isAdmin(user)) {
    return (
      <div className="space-y-6 py-6">
        <HubHeader title="Admin" subtitle={SUBTITLE} />
        <p role="alert" title={ADMIN_REQUIRED_DETAIL}>
          {ADMIN_REQUIRED}
        </p>
      </div>
    );
  }
  const params = await searchParams;
  // ?prefix=&actor=&q=&from=&to=&tenant= (and the older ?event=), validated; ignored values are named on the page.
  const { filters, errors } = parseAuditFilters(params);
  const showAll = (Array.isArray(params.all) ? params.all[0] : params.all) === '1';
  // The admin's token stays on the server: the view gets the read model and console access summary only.
  const caller = await hubCaller();
  if (caller.admin && caller.humanState === 'reauth') {
    await redirectExpiredHubSession('/admin');
  }
  const identityAdmin = await hubIdentityAdminAccess(user, caller.humanToken);
  const cfg = getConfig();
  const serviceUrls = getServiceUrls();
  const mcpUrl = serviceUrls.mcp || serviceUrls['mcp-axle'] || null;
  const model = {
    ...(await loadHubAdmin(filters, caller.humanToken ? { humanToken: caller.humanToken } : {}, {
      showAll,
    })),
    filterErrors: errors,
  };
  const teamsTargets = buildHubTeamsTargets(
    model.hubSlug ?? hubSlug(),
    model.tenants.ok ? model.tenants.data : [],
  );
  return (
    <div className="space-y-8 py-6">
      <HubHeader title="Admin" subtitle={SUBTITLE}>
        <nav aria-label="Admin sections" className="flex flex-wrap items-center gap-4 text-sm">
          <a
            href="/admin/hub-admin-assistant"
            className="font-semibold text-brand-purple underline"
          >
            Hub Admin Assistant
          </a>
          <a href="/assistant" className="font-semibold text-brand-purple underline">
            Assistant status &amp; turns
          </a>
          <a href="/admin/releases" className="font-semibold text-brand-purple underline">
            Releases &amp; GitHub
          </a>
          <a href="/admin/secrets" className="font-semibold text-brand-purple underline">
            Secrets (names only)
          </a>
          <a href="/admin/merge-permissions" className="font-semibold text-brand-purple underline">
            Merge permissions
          </a>
          <a href="/admin/github" className="font-semibold text-brand-purple underline">
            GitHub governance
          </a>
          <a href="/models#hub-assistant" className="font-semibold text-brand-purple underline">
            Models &amp; failover
          </a>
        </nav>
      </HubHeader>
      {cfg.features.integrations ? (
        <div className="space-y-4">
          <IntegrationsPanel
            isAdmin
            controlApiConfigured={cfg.controlApi.tokenPresent}
            packageUrl={HUB_TEAMS_PACKAGE_URL}
            permissionsUrl="/api/hub/integrations/microsoft-permissions"
            haaAccessUrl="/api/hub/integrations/haa-access"
            teamsTargets={teamsTargets}
            rosterError={model.tenants.ok ? null : model.tenants.notice}
          />
          <ObserverTokensTile mcpUrl={mcpUrl} />
        </div>
      ) : null}
      <HubAdminView
        model={model}
        serviceUrls={serviceUrls}
        reauth={caller.humanState === 'reauth'}
        identityAdmin={identityAdmin}
      />
    </div>
  );
}
