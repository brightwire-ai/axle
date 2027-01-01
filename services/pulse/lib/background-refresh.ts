/** Marks a timer-driven `router.refresh()` so middleware does not treat it as user activity. */
export const PULSE_BACKGROUND_HEADER = 'x-pulse-background';

/**
 * How long after a timer tick RSC fetches are still attributed to that tick. `router.refresh()`
 * dispatches inside `startTransition`, and the RSC fetch itself runs only after an `await`
 * (cache-busting hash), so the request is issued in a later task, not synchronously.
 */
export const BACKGROUND_REFRESH_WINDOW_MS = 10_000;

export function isBackgroundRefresh(headers: Headers): boolean {
  return headers.get(PULSE_BACKGROUND_HEADER) === '1';
}

function requestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (input instanceof Request) {
    input.headers.forEach((value, key) => {
      if (!headers.has(key)) headers.set(key, value);
    });
  }
  return headers;
}

/** Next.js App Router data requests carry `rsc: 1`; prefetches add `next-router-prefetch`. */
function isRouterDataRequest(headers: Headers): boolean {
  return headers.get('rsc') === '1' && !headers.has('next-router-prefetch');
}

interface FetchPatch {
  original: typeof fetch;
  patched: typeof fetch;
  /** Deadlines (ms) until which router data requests are tagged; one per pending timer tick. */
  deadlines: number[];
}

const patches = new WeakMap<object, FetchPatch>();

function installPatch(win: Window & typeof globalThis): FetchPatch {
  const existing = patches.get(win);
  // Re-install if something else replaced window.fetch after we patched it.
  if (existing && win.fetch === existing.patched) return existing;
  const original = win.fetch.bind(win);
  const patch: FetchPatch = { original, patched: original, deadlines: existing?.deadlines ?? [] };
  patch.patched = ((input: RequestInfo | URL, init?: RequestInit) => {
    const now = Date.now();
    patch.deadlines = patch.deadlines.filter((d) => d > now);
    if (patch.deadlines.length > 0 && isRouterDataRequest(requestHeaders(input, init))) {
      const headers = requestHeaders(input, init);
      headers.set(PULSE_BACKGROUND_HEADER, '1');
      return original(input, { ...init, headers });
    }
    return original(input, init);
  }) as typeof fetch;
  win.fetch = patch.patched;
  patches.set(win, patch);
  return patch;
}

/**
 * Run `refresh` (a timer-driven `router.refresh()`) and tag the router data fetches it causes
 * with `x-pulse-background: 1`. The tag stays armed for a short window because the fetch is
 * issued asynchronously; prefetches and non-router requests are never tagged.
 */
export function runBackgroundRefresh(refresh: () => void): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
    refresh();
    return;
  }
  const patch = installPatch(window);
  patch.deadlines.push(Date.now() + BACKGROUND_REFRESH_WINDOW_MS);
  refresh();
}
