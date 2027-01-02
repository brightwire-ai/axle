'use client';

import { useEffect } from 'react';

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

/**
 * Timer refresh loads fresh Today data with a request-scoped background header.
 * The manual button is user activity and reloads without that header.
 */
export function AutoRefresh({
  intervalMs = REFRESH_MS,
  onRefresh,
}: {
  intervalMs?: number;
  onRefresh: (background: boolean) => void | Promise<void>;
}) {
  useEffect(
    () =>
      startAutoRefresh(
        document,
        () =>
          void Promise.resolve()
            .then(() => onRefresh(true))
            .catch(() => undefined),
        intervalMs,
      ),
    [onRefresh, intervalMs],
  );
  return (
    <button
      type="button"
      onClick={() =>
        void Promise.resolve()
          .then(() => onRefresh(false))
          .catch(() => undefined)
      }
      className="touch-target inline-flex items-center gap-1 rounded-full border border-brand-border px-3 py-1 text-sm font-semibold text-brand-purple hover:bg-brand-surface-soft"
    >
      <span className="material-symbol text-base" aria-hidden>
        refresh
      </span>
      Refresh
    </button>
  );
}
