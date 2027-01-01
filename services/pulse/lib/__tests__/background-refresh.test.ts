import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_REFRESH_WINDOW_MS,
  PULSE_BACKGROUND_HEADER,
  runBackgroundRefresh,
} from '../background-refresh';

type FetchCall = { input: RequestInfo | URL; init?: RequestInit };

function headerOf(call: FetchCall, name: string): string | null {
  const headers = new Headers(call.init?.headers);
  if (call.input instanceof Request && !headers.has(name)) return call.input.headers.get(name);
  return headers.get(name);
}

let calls: FetchCall[];
let fakeWindow: { fetch: typeof fetch; location: { pathname: string } };

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  fakeWindow = { fetch: fetchImpl, location: { pathname: '/models' } };
  vi.stubGlobal('window', fakeWindow);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('runBackgroundRefresh', () => {
  it('marks a refresh fetch issued synchronously', async () => {
    runBackgroundRefresh(() => {
      void fakeWindow.fetch('/models', { headers: { RSC: '1' } });
    });
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
  });

  it('marks the router.refresh() RSC fetch when it is issued after async scheduling', async () => {
    // Mirrors Next.js: router.refresh() dispatches in startTransition and the RSC fetch happens
    // only after an awaited cache-busting hash, i.e. in a later task.
    runBackgroundRefresh(() => {
      setTimeout(() => {
        void Promise.resolve().then(() =>
          fakeWindow.fetch('/models?_rsc=abc', {
            headers: { rsc: '1', 'next-router-state-tree': '%5B%5D' },
          }),
        );
      }, 0);
    });
    await vi.advanceTimersByTimeAsync(5);
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
  });

  it('marks a deferred RSC fetch passed as a Request object', async () => {
    runBackgroundRefresh(() => {});
    await vi.advanceTimersByTimeAsync(1);
    void fakeWindow.fetch(new Request('http://pulse.test/models', { headers: { rsc: '1' } }));
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
  });

  it('does not mark an interactive RSC navigation during the refresh window', async () => {
    runBackgroundRefresh(() => {});
    await vi.advanceTimersByTimeAsync(1);
    void fakeWindow.fetch('/queue', {
      headers: { rsc: '1', 'next-router-state-tree': '%5B%5D' },
    });
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBeNull();
  });

  it('does not mark non-router requests or prefetches during the window', async () => {
    runBackgroundRefresh(() => {});
    await vi.advanceTimersByTimeAsync(1);
    void fakeWindow.fetch('/api/models');
    void fakeWindow.fetch('/other', { headers: { rsc: '1', 'next-router-prefetch': '1' } });
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBeNull();
    expect(headerOf(calls[1], PULSE_BACKGROUND_HEADER)).toBeNull();
  });

  it('stops marking router requests after the window, so later user activity slides the session', async () => {
    runBackgroundRefresh(() => {});
    await vi.advanceTimersByTimeAsync(BACKGROUND_REFRESH_WINDOW_MS + 1);
    void fakeWindow.fetch('/queue', { headers: { rsc: '1' } });
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBeNull();
  });

  it('keeps caller-supplied headers and init fields on a marked request', async () => {
    runBackgroundRefresh(() => {});
    void fakeWindow.fetch('/models', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { rsc: '1' },
    });
    expect(calls[0].init?.credentials).toBe('same-origin');
    expect(headerOf(calls[0], 'rsc')).toBe('1');
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
  });
});
