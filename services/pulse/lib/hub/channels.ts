import { buildHubTeamsTargets, type TeamsPackageTarget } from '@/lib/integrations/teams-targets';
import { hubSlug, type TenantRecord } from './admin';
import { type HubClientOptions, type HubResult, hubClient } from './control-api';
import { safeHref } from './queue';

/**
 * Hub Channels Admin read model (/admin/channels).
 * Loads active spoke targets for Microsoft Teams packages when the integrations
 * feature is enabled, plus read-only link status for Mattermost and Slack.
 */
export interface HubChannelsModel {
  teamsTargets: TeamsPackageTarget[];
  rosterError: string | null;
  mattermostUrl: string | null;
  slackUrl: string | null;
}

export async function loadHubChannels(
  opts: HubClientOptions = {},
  context: { integrationsEnabled: boolean; serviceUrls?: Record<string, string> } = {
    integrationsEnabled: true,
  },
): Promise<HubChannelsModel> {
  const serviceUrls = context.serviceUrls ?? {};
  const mattermostUrl = safeHref(serviceUrls.mattermost ?? serviceUrls.threads);
  const slackUrl = safeHref(serviceUrls.slack);

  if (!context.integrationsEnabled) {
    return {
      teamsTargets: [],
      rosterError: null,
      mattermostUrl,
      slackUrl,
    };
  }

  const tenants = await hubClient(opts).read<TenantRecord[]>('/api/tenants', {
    scope: 'tenants:read',
  });
  const tenantsResult: HubResult<TenantRecord[]> =
    tenants.ok && !Array.isArray(tenants.data)
      ? { ok: false, status: 502, notice: 'Not available: the tenants answer was malformed.' }
      : tenants;

  const teamsTargets = buildHubTeamsTargets(hubSlug(), tenantsResult.ok ? tenantsResult.data : []);

  return {
    teamsTargets,
    rosterError: tenantsResult.ok ? null : tenantsResult.notice,
    mattermostUrl,
    slackUrl,
  };
}
