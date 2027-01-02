import { fetchBackground } from '@/lib/background-refresh';
import type { TodayModel } from '@/lib/hub/today-model';

export const TODAY_REFRESH_PATH = '/api/hub/today';

export type TodayRefreshResult = TodayModel | 'expired' | null;

/**
 * Reload the Today model. Timer ticks pass `background: true` so middleware
 * does not slide `lastActivityAt`; a manual Refresh omits the header and slides.
 */
export async function loadTodayFromApi(background: boolean): Promise<TodayRefreshResult> {
  const init: RequestInit = { cache: 'no-store', credentials: 'same-origin' };
  try {
    const res = background
      ? await fetchBackground(TODAY_REFRESH_PATH, init)
      : await fetch(TODAY_REFRESH_PATH, init);
    if (res.status === 401) return 'expired';
    if (!res.ok) return null;
    return (await res.json()) as TodayModel;
  } catch {
    return null;
  }
}

export function todaySessionExpiredPath(): string {
  return `/api/auth/session-expired?callbackUrl=${encodeURIComponent('/')}`;
}
