/** Marks a timer-driven `router.refresh()` so middleware does not treat it as user activity. */
export const PULSE_BACKGROUND_HEADER = 'x-pulse-background';

export function isBackgroundRefresh(headers: Headers): boolean {
  return headers.get(PULSE_BACKGROUND_HEADER) === '1';
}

function headersWithBackground(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (input instanceof Request) {
    input.headers.forEach((value, key) => {
      if (!headers.has(key)) headers.set(key, value);
    });
  }
  headers.set(PULSE_BACKGROUND_HEADER, '1');
  return headers;
}

/** Run `refresh` and tag the fetch it starts with `x-pulse-background: 1`. */
export function runBackgroundRefresh(refresh: () => void): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
    refresh();
    return;
  }
  const original = window.fetch.bind(window);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    window.fetch = original;
  };
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    restore();
    return original(input, { ...init, headers: headersWithBackground(input, init) });
  }) as typeof fetch;
  try {
    refresh();
  } finally {
    queueMicrotask(restore);
  }
}
