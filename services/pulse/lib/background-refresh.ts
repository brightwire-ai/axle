/** Marks a timer-driven data request so middleware does not treat it as user activity. */
export const PULSE_BACKGROUND_HEADER = 'x-pulse-background';

export function isBackgroundRefresh(headers: Headers): boolean {
  return headers.get(PULSE_BACKGROUND_HEADER) === '1';
}

function requestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (typeof Request !== 'undefined' && input instanceof Request) {
    input.headers.forEach((value, key) => {
      if (!headers.has(key)) headers.set(key, value);
    });
  }
  return headers;
}

/**
 * Fetch one URL with `x-pulse-background: 1` on that request only. Callers
 * attach the header themselves; there is no shared timer window or fetch patch.
 */
export function fetchBackground(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = requestHeaders(input, init);
  headers.set(PULSE_BACKGROUND_HEADER, '1');
  return fetch(input, {
    ...init,
    headers,
    credentials: init?.credentials ?? 'same-origin',
  });
}

/**
 * Run a timer-driven refresh loader. The loader must issue its own
 * `fetchBackground` calls (or otherwise attach the background header to each
 * request). Interactive navigations stay unmarked and still slide the session.
 */
export async function runBackgroundRefresh(refresh: () => void | Promise<void>): Promise<void> {
  await refresh();
}
