'use client';

import { useCallback, useState } from 'react';
import { AutoRefresh } from '@/components/hub/auto-refresh';
import { HubHeader } from '@/components/hub/hub-ui';
import { asOfUtc, TodayView } from '@/components/hub/today-view';
import { type TodayModel, todaySubtitle } from '@/lib/hub/today-model';
import { loadTodayFromApi, todaySessionExpiredPath } from '@/lib/hub/today-refresh';

/** Client Today home: timer refresh loads `/api/hub/today` and updates this state. */
export function TodayLive({
  model: initial,
  enabledModules,
}: {
  model: TodayModel;
  enabledModules?: readonly string[];
}) {
  const [model, setModel] = useState(initial);

  const refresh = useCallback(async (background: boolean) => {
    try {
      const next = await loadTodayFromApi(background);
      if (next === 'expired') {
        window.location.assign(todaySessionExpiredPath());
        return;
      }
      if (next) setModel(next);
    } catch {
      // Keep the current model when a reload fails.
    }
  }, []);

  return (
    <div className="space-y-6 py-6">
      <HubHeader title="Today" subtitle={todaySubtitle(enabledModules)}>
        <div className="flex items-center gap-3">
          <p className="text-sm text-brand-ink-soft" data-as-of>
            <time dateTime={new Date(model.now).toISOString()}>{asOfUtc(model.now)}</time>
          </p>
          <AutoRefresh onRefresh={refresh} />
        </div>
      </HubHeader>
      <TodayView model={model} enabledModules={enabledModules} />
    </div>
  );
}
