import { redirect } from 'next/navigation';
import { HubHeader } from '@/components/hub/hub-ui';
import { ModelUsageTabs, WindowSelector } from '@/components/hub/model-usage-chrome';
import { ModelUsageOverview } from '@/components/hub/model-usage-overview';
import { MeteredSpendSection, SubscriptionSection } from '@/components/model-usage-view';
import { Notice } from '@/components/shared/pulse-ui';
import { auth } from '@/lib/auth';
import { hasRole, isAdmin, isViewer, type PulseUser } from '@/lib/auth-types';
import { ControlApiError, controlApi } from '@/lib/control-api';
import { loadBudgetPlan } from '@/lib/hub/budgets-control';
import { hubCaller, hubReadOptions } from '@/lib/hub/human-token';
import { buildOverviewSummary } from '@/lib/hub/model-usage-analytics';
import { loadLlmCatalog, loadSpend, parseSpendWindow, unavailableText } from '@/lib/hub/spend';
import type { ModelAuthTenant } from '@/lib/model-auth';
import { meteredFromTenantSpend, quotaWarnings, subscriptionAccounts } from '@/lib/model-usage';
import { pulseMode } from '@/lib/modules';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Model usage · Pulse' };

function hubSlug(): string {
  const v = (process.env.PULSE_TENANT_SLUG || 'hub').trim();
  return /^[a-z][a-z0-9-]{0,40}$/.test(v) ? v : 'hub';
}

function spendNotice(err: unknown): string {
  if (err instanceof ControlApiError) return err.message.slice(0, 200);
  return 'Gateway spend telemetry is not available right now.';
}

function statusNotice(err: unknown): string {
  if (err instanceof ControlApiError) return err.message.slice(0, 200);
  return 'Subscription telemetry is not available right now.';
}

export default async function ModelUsagePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth();
  const user = session?.user as PulseUser | undefined;
  if (!user) redirect('/auth/signin?callbackUrl=%2Fmodel-usage');
  const mode = pulseMode();
  const canView = isViewer(user) || hasRole(user, 'spoke-admin') || hasRole(user, 'hub-admin');
  if (!canView) {
    return mode === 'hub' ? (
      <p role="alert">A Pulse viewer role is required to view this page.</p>
    ) : (
      <Notice role="alert" tone="error">
        A Pulse viewer role is required to view this page.
      </Notice>
    );
  }

  const includeEmail = mode === 'hub' ? hasRole(user, 'hub-admin') : isAdmin(user);
  let tenant: ModelAuthTenant | null = null;
  let subNotice: string | null = null;
  let subNoticeTone: 'neutral' | 'error' = 'error';
  try {
    tenant = await controlApi().getModelAuth();
  } catch (err) {
    subNotice = statusNotice(err);
    if (err instanceof ControlApiError && (err.status === 0 || err.status === 404)) {
      subNoticeTone = 'neutral';
    }
  }
  const accounts = subscriptionAccounts(tenant, { includeEmail });
  const warnings = quotaWarnings(accounts, user.roles, mode);

  if (mode === 'hub') {
    const params = searchParams ? await searchParams : {};
    const window = parseSpendWindow(params.window);
    const readOpts = await hubReadOptions();
    const caller = await hubCaller();
    const [spendModel, catalogRes, budgetPlanRes] = await Promise.all([
      loadSpend(window, readOpts, { series: true }),
      loadLlmCatalog(readOpts),
      caller.admin && caller.humanToken
        ? loadBudgetPlan({ humanToken: caller.humanToken })
        : Promise.resolve(null),
    ]);

    const spendData = spendModel.spend.ok ? spendModel.spend.data : null;
    const summary = buildOverviewSummary({
      spend: spendData,
      series: spendModel.series?.ok ? spendModel.series.data : null,
      catalog: catalogRes.ok ? catalogRes.data : null,
      budgetPlan: budgetPlanRes?.ok ? budgetPlanRes.data : null,
      quotaWarnings: warnings,
      hubSlug: hubSlug(),
    });
    const unavailable =
      spendData?.unavailable && Object.keys(spendData.unavailable).length > 0
        ? unavailableText(spendData.unavailable)
        : null;

    return (
      <div className="space-y-6 py-6">
        <HubHeader
          title="Model usage"
          subtitle="Enterprise AI governance across metered API providers, fixed-seat subscriptions, token volume, and fleet budget guardrails."
        >
          <WindowSelector basePath="/model-usage" current={window} />
        </HubHeader>
        <ModelUsageTabs current="overview" window={window} />
        <ModelUsageOverview
          window={window}
          summary={summary}
          subscriptions={accounts}
          subscriptionStale={tenant?.stale === true}
          spendNotice={spendModel.spend.ok ? null : spendModel.spend.notice}
          subNotice={subNotice}
          truncated={Boolean(spendData?.truncated)}
          unavailableNotice={unavailable}
          isAdmin={caller.admin}
        />
      </div>
    );
  }

  let metered = null;
  let dollarNotice: string | null = null;
  let dollarNoticeTone: 'neutral' | 'error' = 'error';
  try {
    metered = meteredFromTenantSpend(await controlApi().getSpend('24h'));
  } catch (err) {
    dollarNotice = spendNotice(err);
    if (err instanceof ControlApiError && (err.status === 0 || err.status === 404)) {
      dollarNoticeTone = 'neutral';
    }
  }

  return (
    <div className="space-y-8 py-6">
      <HubHeader
        title="Model usage"
        subtitle="Metered gateway spend in dollars and linked subscription quota as percent used. Credentials remain on the gateway."
      />
      <MeteredSpendSection spend={metered} notice={dollarNotice} noticeTone={dollarNoticeTone} />
      <SubscriptionSection
        accounts={accounts}
        warnings={warnings}
        stale={tenant?.stale === true}
        notice={subNotice}
        noticeTone={subNoticeTone}
      />
    </div>
  );
}
