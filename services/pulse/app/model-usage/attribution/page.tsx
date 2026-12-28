import { AttributionView } from '@/components/hub/attribution-view';
import { HubHeader, HubNotice } from '@/components/hub/hub-ui';
import { ModelUsageTabs, WindowSelector } from '@/components/hub/model-usage-chrome';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller, hubReadOptions } from '@/lib/hub/human-token';
import { buildAttributionDataset } from '@/lib/hub/model-usage-analytics';
import { loadLlmCatalog, loadSpend, parseSpendWindow, unavailableText } from '@/lib/hub/spend';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Model usage · Usage & Attribution · Pulse' };

/** Interactive FinOps attribution across workspaces, providers, models, agents, scheduled jobs, human end-users, and keys. */
export default async function ModelUsageAttributionPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await hubViewer('/model-usage/attribution'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const window = parseSpendWindow((await searchParams).window);
  const readOpts = await hubReadOptions();
  const [spendModel, catalogRes, caller] = await Promise.all([
    loadSpend(window, readOpts),
    loadLlmCatalog(readOpts),
    hubCaller(),
  ]);
  const spendData = spendModel.spend.ok ? spendModel.spend.data : null;
  const dataset = buildAttributionDataset(spendData, catalogRes.ok ? catalogRes.data : null);
  const unavailable =
    spendData?.unavailable && Object.keys(spendData.unavailable).length > 0
      ? unavailableText(spendData.unavailable)
      : null;

  return (
    <div className="space-y-6 py-6">
      <HubHeader
        title="Model usage"
        subtitle="Fine-grained token and cost showback across workspaces, model providers, models, autonomous agents, scheduled jobs, and human end-users."
      >
        <WindowSelector basePath="/model-usage/attribution" current={window} />
      </HubHeader>
      <ModelUsageTabs current="attribution" window={window} />
      {!spendModel.spend.ok ? (
        <HubNotice what="Usage attribution" notice={spendModel.spend.notice} />
      ) : null}
      {spendData?.truncated ? (
        <HubNotice>
          Spend log results hit the read cap for this window; attribution totals are lower bounds.
        </HubNotice>
      ) : null}
      {unavailable ? <HubNotice>Partially available: {unavailable}.</HubNotice> : null}
      <AttributionView window={window} dataset={dataset} isAdmin={caller.admin} />
    </div>
  );
}
