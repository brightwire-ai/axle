'use client';

import { ExtLink } from '@/components/hub/hub-ui';
import { TeamsPackageCard } from '@/components/integrations-panel';
import { StatusBadge } from '@/components/status-badge';
import { HUB_TEAMS_PACKAGE_URL, type TeamsPackageTarget } from '@/lib/integrations/teams-targets';

/**
 * Hub Admin Channels view (/admin/channels).
 * Groups Microsoft Teams app-package tiles (hub and active spokes) alongside
 * read-only status sections for Mattermost and Slack.
 */
export interface HubChannelsViewProps {
  isAdmin: boolean;
  integrationsEnabled: boolean;
  controlApiConfigured: boolean;
  teamsTargets: TeamsPackageTarget[];
  rosterError?: string | null;
  mattermostUrl?: string | null;
  slackUrl?: string | null;
}

const CARD_CLS =
  'rounded-[var(--radius-card)] border border-brand-border bg-brand-surface-low p-5 shadow-[var(--shadow-brand-sm)]';

/** Client-safe check allowing only valid https:// URLs. */
function safeExternalUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function ReadOnlyChannelCard({
  channelId,
  title,
  icon,
  href,
}: {
  channelId: 'mattermost' | 'slack';
  title: string;
  icon: string;
  href: string | null;
}) {
  return (
    <section data-channel={channelId} className={CARD_CLS}>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-bold text-brand-purple">
          <span className="material-symbol text-lg">{icon}</span>
          {title}
        </h3>
        <StatusBadge
          status={href ? 'healthy' : 'unknown'}
          label={href ? 'configured' : 'not configured'}
        />
      </div>
      {href ? (
        <div className="space-y-2 text-sm text-brand-ink-soft">
          <p>
            {title} is configured for this hub. Channel settings are read-only here and managed in
            fleet configuration.
          </p>
          <p>
            <ExtLink href={href}>Open {title}</ExtLink>
          </p>
        </div>
      ) : (
        <p className="text-sm text-brand-ink-soft">
          {title} is not configured for this hub yet. Read-only status and channel settings will
          appear here once {title} is enabled.
        </p>
      )}
    </section>
  );
}

export function HubChannelsView({
  isAdmin,
  integrationsEnabled,
  controlApiConfigured,
  teamsTargets,
  rosterError,
  mattermostUrl,
  slackUrl,
}: HubChannelsViewProps) {
  const hasTargets = Array.isArray(teamsTargets) && teamsTargets.length > 0;
  const mattermostHref = safeExternalUrl(mattermostUrl);
  const slackHref = safeExternalUrl(slackUrl);

  return (
    <div className="space-y-8">
      <section aria-label="Microsoft Teams" data-channel-section="teams" className="space-y-4">
        <div>
          <h2 className="text-xl font-semibold text-brand-purple">Microsoft Teams</h2>
          <p className="text-sm text-brand-ink-soft">
            Download Teams app packages for the hub and active spokes, with install and update
            steps.
          </p>
        </div>
        {!integrationsEnabled ? (
          <div className="grid gap-4 lg:grid-cols-2">
            <section data-channel="teams" className={CARD_CLS}>
              <div className="mb-3 flex items-center justify-between gap-3">
                <h3 className="flex items-center gap-2 text-base font-bold text-brand-purple">
                  <span className="material-symbol text-lg">groups</span>
                  Microsoft Teams
                </h3>
                <StatusBadge status="unknown" label="not configured" />
              </div>
              <p className="text-sm text-brand-ink-soft">
                Microsoft Teams package downloads are disabled while the integrations feature is
                turned off for this hub.
              </p>
            </section>
          </div>
        ) : (
          <div className="space-y-4">
            {rosterError ? (
              <p
                role="alert"
                className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
              >
                Could not list spoke Teams packages: {rosterError}
              </p>
            ) : null}
            <div className="grid gap-4 lg:grid-cols-2">
              {hasTargets ? (
                teamsTargets.map((target) => (
                  <TeamsPackageCard
                    key={`${target.slug}:${target.packageUrl}`}
                    isAdmin={isAdmin}
                    controlApiConfigured={controlApiConfigured}
                    packageUrl={target.packageUrl}
                    targetLabel={target.label}
                    targetSlug={target.slug}
                    targetKind={target.kind}
                  />
                ))
              ) : (
                <TeamsPackageCard
                  isAdmin={isAdmin}
                  controlApiConfigured={controlApiConfigured}
                  packageUrl={HUB_TEAMS_PACKAGE_URL}
                />
              )}
            </div>
          </div>
        )}
      </section>

      <section aria-label="Mattermost" data-channel-section="mattermost" className="space-y-4">
        <h2 className="text-xl font-semibold text-brand-purple">Mattermost</h2>
        <div className="grid gap-4 lg:grid-cols-2">
          <ReadOnlyChannelCard
            channelId="mattermost"
            title="Mattermost"
            icon="forum"
            href={mattermostHref}
          />
        </div>
      </section>

      <section aria-label="Slack" data-channel-section="slack" className="space-y-4">
        <h2 className="text-xl font-semibold text-brand-purple">Slack</h2>
        <div className="grid gap-4 lg:grid-cols-2">
          <ReadOnlyChannelCard channelId="slack" title="Slack" icon="tag" href={slackHref} />
        </div>
      </section>
    </div>
  );
}
