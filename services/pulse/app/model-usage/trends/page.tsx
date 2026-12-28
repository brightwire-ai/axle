import { HubHeader } from '@/components/hub/hub-ui';
import { ModelUsageTabs } from '@/components/hub/model-usage-chrome';
import { SpendTrendsView } from '@/components/hub/spend-trends-view';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubReadOptions } from '@/lib/hub/human-token';
import { loadSpendTrends } from '@/lib/hub/spend-trends';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Model usage · Trends & Forecasting · Pulse' };

/** Hub LLM cost & token trends: 30 d daily trajectories, burn-rate anomalies, month-to-date pace, and projections. */
export default async function ModelUsageTrendsPage() {
  if (!(await hubViewer('/model-usage/trends'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const model = await loadSpendTrends(await hubReadOptions());
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Model usage"
        subtitle="30-day cost and token trajectories, burn-rate anomaly detection, month-end projections, and hub gateway breakdown."
      />
      <ModelUsageTabs current="trends" />
      <SpendTrendsView model={model} />
    </div>
  );
}
