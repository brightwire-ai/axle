import { TodayLive } from '@/components/hub/today-live';
import { hubViewer, VIEWER_REQUIRED } from '@/lib/hub/gate';
import { loadTodayPageModel } from '@/lib/hub/today-page';

/**
 * Hub home (`/` in hub mode): Today. Hub admins read as themselves, viewers with the Pulse service token; each tile
 * shows what that principal can read. The admin's token stays on the server: the view gets the model only.
 */
export async function HubToday() {
  if (!(await hubViewer('/'))) return <p role="alert">{VIEWER_REQUIRED}</p>;
  const { model, enabledModules } = await loadTodayPageModel();
  return <TodayLive key={model.now} model={model} enabledModules={enabledModules} />;
}
