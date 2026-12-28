import { AutoRefresh } from '@/components/hub/auto-refresh';
import { HubHeader } from '@/components/hub/hub-ui';
import { asOfUtc, TodayView } from '@/components/hub/today-view';
import { getConfig } from '@/lib/config';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { hubCaller } from '@/lib/hub/human-token';
import { loadToday, todaySubtitle } from '@/lib/hub/today';

/**
 * Hub home (`/` in hub mode): Today. Hub admins read as themselves, viewers with the Pulse service token; each tile
 * shows what that principal can read. The admin's token stays on the server: the view gets the model only.
 */
export async function HubToday() {
  if (!(await hubViewer('/'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const caller = await hubCaller();
  const { modules } = getConfig();
  const enabledModules = modules.length > 0 ? modules : undefined;
  const model = await loadToday({
    ...(caller.humanToken ? { humanToken: caller.humanToken } : {}),
    admin: caller.admin,
    ...(enabledModules ? { enabledModules } : {}),
  });
  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Today" subtitle={todaySubtitle(enabledModules)}>
        <div className="flex items-center gap-3">
          <p className="text-sm text-brand-ink-soft" data-as-of>
            <time dateTime={new Date(model.now).toISOString()}>{asOfUtc(model.now)}</time>
          </p>
          <AutoRefresh />
        </div>
      </HubHeader>
      <TodayView model={model} enabledModules={enabledModules} />
    </div>
  );
}
