/** Marks a timer-driven `router.refresh()` so middleware does not treat it as user activity. */
export const PULSE_BACKGROUND_HEADER = 'x-pulse-background';
/** Per-refresh nonce so middleware can tell a timer refresh from a later interactive request. */
export const PULSE_BACKGROUND_NONCE_HEADER = 'x-pulse-background-id';

/**
 * Safety cap for an in-flight timer refresh. The patch disarms as soon as the
 * matching RSC fetches settle, so a later user navigation is not tagged.
 */
export const BACKGROUND_REFRESH_WINDOW_MS = 10_000;

export function isBackgroundRefresh(headers: Headers): boolean {
  return (
    headers.get(PULSE_BACKGROUND_HEADER) === '1' ||
    Boolean(headers.get(PULSE_BACKGROUND_NONCE_HEADER))
  );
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

function requestPathname(input: RequestInfo | URL): string {
  try {
    if (typeof input === 'string') return new URL(input, 'http://local.invalid').pathname;
    if (input instanceof URL) return input.pathname;
    if (typeof Request !== 'undefined' && input instanceof Request) {
      return new URL(input.url).pathname;
    }
  } catch {
    return '';
  }
  return '';
}

function newNonce(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `bg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

interface FetchPatch {
  original: typeof fetch;
  patched: typeof fetch;
  refreshPath: string | null;
  nonce: string | null;
  inflight: number;
  sawRequest: boolean;
  safetyTimer: ReturnType<typeof setTimeout> | null;
}

const patches = new WeakMap<object, FetchPatch>();

function disarm(patch: FetchPatch): void {
  patch.refreshPath = null;
  patch.nonce = null;
  patch.inflight = 0;
  patch.sawRequest = false;
  if (patch.safetyTimer !== null) {
    clearTimeout(patch.safetyTimer);
    patch.safetyTimer = null;
  }
}

function installPatch(win: Window & typeof globalThis): FetchPatch {
  const existing = patches.get(win);
  // Re-install if something else replaced window.fetch after we patched it.
  if (existing && win.fetch === existing.patched) return existing;
  const original = win.fetch.bind(win);
  const patch: FetchPatch = {
    original,
    patched: original,
    refreshPath: existing?.refreshPath ?? null,
    nonce: existing?.nonce ?? null,
    inflight: existing?.inflight ?? 0,
    sawRequest: existing?.sawRequest ?? false,
    safetyTimer: existing?.safetyTimer ?? null,
  };
  patch.patched = ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = requestHeaders(input, init);
    const path = requestPathname(input);
    if (
      patch.nonce &&
      patch.refreshPath !== null &&
      path === patch.refreshPath &&
      isRouterDataRequest(headers)
    ) {
      headers.set(PULSE_BACKGROUND_HEADER, '1');
      headers.set(PULSE_BACKGROUND_NONCE_HEADER, patch.nonce);
      patch.inflight += 1;
      patch.sawRequest = true;
      return Promise.resolve(original(input, { ...init, headers })).finally(() => {
        patch.inflight = Math.max(0, patch.inflight - 1);
        if (patch.sawRequest && patch.inflight === 0) disarm(patch);
      });
    }
    return original(input, init);
  }) as typeof fetch;
  win.fetch = patch.patched;
  patches.set(win, patch);
  return patch;
}

/**
 * Run `refresh` (a timer-driven `router.refresh()`) and tag only the RSC
 * fetches for the current path with `x-pulse-background: 1` and a per-refresh
 * nonce. Interactive navigations to another path are left unmarked so they
 * still slide `lastActivityAt`.
 */
export function runBackgroundRefresh(refresh: () => void): void {
  if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
    refresh();
    return;
  }
  const patch = installPatch(window);
  disarm(patch);
  patch.refreshPath = window.location?.pathname ?? '';
  patch.nonce = newNonce();
  patch.safetyTimer = setTimeout(() => disarm(patch), BACKGROUND_REFRESH_WINDOW_MS);
  refresh();
}
