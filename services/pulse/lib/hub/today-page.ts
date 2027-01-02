import 'server-only';
import { getConfig } from '@/lib/config';
import { type HubCaller, hubCaller, hubReadOptionsFor } from '@/lib/hub/human-token';
import { loadToday } from '@/lib/hub/today';
import type { TodayModel } from '@/lib/hub/today-model';

/** Load the Hub Today model the same way the home page and `/api/hub/today` do. */
export async function loadTodayPageModel(caller?: HubCaller): Promise<{
  model: TodayModel;
  enabledModules?: string[];
}> {
  const resolved = caller ?? (await hubCaller());
  const { modules } = getConfig();
  const enabledModules = modules.length > 0 ? modules : undefined;
  const model = await loadToday({
    ...hubReadOptionsFor(resolved),
    admin: resolved.admin,
    ...(enabledModules ? { enabledModules } : {}),
  });
  return { model, ...(enabledModules ? { enabledModules } : {}) };
}
