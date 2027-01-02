import 'server-only';
import { getConfig } from '@/lib/config';
import { hubCaller } from '@/lib/hub/human-token';
import { loadToday } from '@/lib/hub/today';
import type { TodayModel } from '@/lib/hub/today-model';

/** Load the Hub Today model the same way the home page and `/api/hub/today` do. */
export async function loadTodayPageModel(): Promise<{
  model: TodayModel;
  enabledModules?: string[];
}> {
  const caller = await hubCaller();
  const { modules } = getConfig();
  const enabledModules = modules.length > 0 ? modules : undefined;
  const model = await loadToday({
    ...(caller.humanToken ? { humanToken: caller.humanToken } : {}),
    admin: caller.admin,
    ...(enabledModules ? { enabledModules } : {}),
  });
  return { model, ...(enabledModules ? { enabledModules } : {}) };
}
