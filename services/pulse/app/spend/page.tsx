import { CloudCostView } from '@/components/hub/cloud-cost-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { loadCloudCost, parseCloudCostWindow } from '@/lib/hub/cloud-cost';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubReadOptions } from '@/lib/hub/human-token';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Cloud spend · Pulse' };

/**
 * Hub Cloud Spend (/spend): GCP BigQuery billing export or Azure Cost Management depending on
 * AXLE_CLOUD_PROVIDER. Read-only through the Control API (`GET /api/fleet/cloud-cost`).
 * Fleet LiteLLM spend and caps live under /model-usage.
 */
export default async function SpendPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hubViewer('/spend'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const model = await loadCloudCost(
    parseCloudCostWindow((await searchParams).window),
    await hubReadOptions(),
  );
  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Cloud spend"
        subtitle="Infrastructure cost across services, namespaces, and SKUs from GCP or Azure billing, with daily trends, burn rate, and spike alerts. Read from the Control API."
      />
      <CloudCostView model={model} />
    </div>
  );
}
