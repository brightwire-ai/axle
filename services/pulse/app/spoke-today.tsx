import { redirect } from 'next/navigation';
import { AutoRefresh } from '@/components/shared/auto-refresh';
import { Notice, PageHeader } from '@/components/shared/pulse-ui';
import { asOfUtc } from '@/components/shared/today-ui';
import { SpokeTodayView, type SpokeWorkspaceCard } from '@/components/spoke/today-view';
import { auth } from '@/lib/auth';
import { hasRole, isViewer, type PulseUser } from '@/lib/auth-types';
import { getConfig } from '@/lib/config';
import { VIEWER_REQUIRED } from '@/lib/hub/gate';
import { websiteMode } from '@/lib/modules';
import { buildNavItems, PRIMARY_SERVICES, TEAMS_SERVICE } from '@/lib/nav';
import { loadSpokeToday, spokeTodaySubtitle } from '@/lib/spoke/today';

/**
 * Spoke home (`/` in spoke mode): Today. Mirrors app/hub-today.tsx using only
 * spoke-scoped Control API reads and tenant dashboards.
 */
export async function SpokeToday() {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2F');
  const canView = isViewer(user) || hasRole(user, 'spoke-admin');
  if (!canView) {
    return (
      <Notice role="alert" tone="error">
        {VIEWER_REQUIRED}
      </Notice>
    );
  }

  const cfg = getConfig();
  const dashboardsEnabled = Boolean(cfg.features.dashboards);
  const websiteEnabled = websiteMode() === 'review';

  const model = await loadSpokeToday({
    tenantName: cfg.tenant.displayName,
    profile: cfg.tenant.profile,
    moduleCount: cfg.modules.length,
    controlApiConfigured: cfg.controlApi.tokenPresent,
    userId: user.id,
    userRoles: user.roles,
    dashboardsEnabled,
    websiteEnabled,
  });

  const descriptions: Record<string, string> = {
    ...Object.fromEntries(PRIMARY_SERVICES.map((svc) => [svc.label, svc.description])),
    [TEAMS_SERVICE.label]: TEAMS_SERVICE.description,
    Dashboards: 'Data dashboards authored by your team and agents, backed by your datasets.',
    Wiki: 'The current state of the company: strategy, customers, product, people and tools.',
    PageForge: 'Structured folders for diagrams, Mermaid visuals, and marketing assets.',
    Website: 'Review the dev website, what changed, and what production serves.',
    'Model usage':
      'Metered gateway spend, subscription quotas and model activity for your workspace.',
    Specialists: 'Review workspace specialists, channel bindings, seat approvals and actor audit.',
    Admin: 'Tenant status, audit stream and change requests through the Control API.',
  };

  const cards: SpokeWorkspaceCard[] = buildNavItems({
    mode: 'spoke',
    features: cfg.features,
    modules: cfg.modules,
    serviceUrls: cfg.serviceUrls,
  }).map((item) => ({
    title: item.label,
    description:
      descriptions[item.label] ??
      (item.external ? `Open ${item.label} in a new tab.` : `Open ${item.label}.`),
    icon: item.icon,
    href: item.href,
    action: `Open ${item.label}`,
    external: item.external,
  }));

  return (
    <div className="space-y-8 py-6">
      <PageHeader
        title="Today"
        subtitle={spokeTodaySubtitle(cfg.tenant.displayName, {
          dashboards: dashboardsEnabled,
          website: websiteEnabled,
        })}
      >
        <div className="flex items-center gap-3">
          <p className="text-sm text-brand-ink-soft" data-as-of>
            <time dateTime={new Date(model.now).toISOString()}>{asOfUtc(model.now)}</time>
          </p>
          <AutoRefresh />
        </div>
      </PageHeader>
      <SpokeTodayView model={model} cards={cards} />
    </div>
  );
}
