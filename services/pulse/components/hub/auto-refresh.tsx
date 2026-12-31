'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { runBackgroundRefresh } from '@/lib/background-refresh';

/** Today refreshes every two minutes while the tab is visible. */
export const REFRESH_MS = 120_000;

/** The slice of `document` the timer needs (a fake in tests). */
export interface VisibilitySource {
  visibilityState: string;
  addEventListener(type: 'visibilitychange', fn: () => void): void;
  removeEventListener(type: 'visibilitychange', fn: () => void): void;
}

/**
 * Call `refresh` every `intervalMs` while `doc` is visible. Hidden: the timer stops, so a background tab makes no
 * Control API reads. Visible again: refresh at once if a tick was missed, then resume. Returns the cleanup.
 */
export function startAutoRefresh(
  doc: VisibilitySource,
  refresh: () => void,
  intervalMs = REFRESH_MS,
  now: () => number = Date.now,
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  let last = now();
  const tick = () => {
    last = now();
    refresh();
  };
  const start = () => {
    if (timer === null) timer = setInterval(tick, intervalMs);
  };
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const onVisibility = () => {
    if (doc.visibilityState === 'hidden') return stop();
    if (now() - last >= intervalMs) tick();
    start();
  };
  doc.addEventListener('visibilitychange', onVisibility);
  if (doc.visibilityState !== 'hidden') start();
  return () => {
    stop();
    doc.removeEventListener('visibilitychange', onVisibility);
  };
}

/** Re-renders the server page on a timer (router.refresh keeps client state) and offers a manual refresh. */
export function AutoRefresh({ intervalMs = REFRESH_MS }: { intervalMs?: number }) {
  const router = useRouter();
  useEffect(
    () =>
      startAutoRefresh(document, () => runBackgroundRefresh(() => router.refresh()), intervalMs),
    [router, intervalMs],
  );
  return (
    <button
      type="button"
      onClick={() => router.refresh()}
      className="touch-target inline-flex items-center gap-1 rounded-full border border-brand-border px-3 py-1 text-sm font-semibold text-brand-purple hover:bg-brand-surface-soft"
    >
      <span className="material-symbol text-base" aria-hidden>
        refresh
      </span>
      Refresh
    </button>
  );
}
