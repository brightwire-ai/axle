import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchBackground,
  isBackgroundRefresh,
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
let originalFetch: typeof fetch;

beforeEach(() => {
  calls = [];
  originalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    return new Response(null, { status: 200 });
  }) as unknown as typeof fetch;
  vi.stubGlobal('fetch', originalFetch);
  vi.stubGlobal('window', {
    fetch: originalFetch,
    location: { pathname: '/models', href: 'http://pulse.test/models' },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchBackground', () => {
  it('attaches the background header to that request only and leaves window.fetch unpatched', async () => {
    const before = window.fetch;
    await fetchBackground('/api/hub/today', { cache: 'no-store' });
    expect(window.fetch).toBe(before);
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
    expect(isBackgroundRefresh(new Headers(calls[0].init?.headers))).toBe(true);

    await fetch('/queue', { headers: { rsc: '1' } });
    expect(calls).toHaveLength(2);
    expect(headerOf(calls[1], PULSE_BACKGROUND_HEADER)).toBeNull();
  });

  it('marks every sequential request from one refresh run', async () => {
    await runBackgroundRefresh(async () => {
      await fetchBackground('/api/hub/today');
      await fetchBackground('/api/hub/queue');
      await fetchBackground('/api/hub/fleet');
    });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(headerOf(call, PULSE_BACKGROUND_HEADER)).toBe('1');
    }
  });

  it('keeps overlapping refresh runs marked independently of each other', async () => {
    let releaseFirst: ((value: Response) => void) | undefined;
    const first = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    originalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      if (calls.length === 1) return first;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', originalFetch);

    const older = runBackgroundRefresh(async () => {
      await fetchBackground('/api/hub/today');
    });
    const newer = runBackgroundRefresh(async () => {
      await fetchBackground('/api/hub/today');
    });
    expect(calls).toHaveLength(2);
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
    expect(headerOf(calls[1], PULSE_BACKGROUND_HEADER)).toBe('1');
    releaseFirst?.(new Response(null, { status: 200 }));
    await older;
    await newer;
    await fetchBackground('/api/hub/today');
    expect(headerOf(calls[2], PULSE_BACKGROUND_HEADER)).toBe('1');
  });

  it('does not mark an interactive navigation during or after a refresh', async () => {
    let release: ((value: Response) => void) | undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    originalFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      if (String(input).includes('/api/hub/today')) return pending;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    vi.stubGlobal('fetch', originalFetch);

    const refresh = runBackgroundRefresh(async () => {
      await fetchBackground('/api/hub/today');
    });
    await fetch('/queue', { headers: { rsc: '1', 'next-router-state-tree': '%5B%5D' } });
    expect(headerOf(calls[1], PULSE_BACKGROUND_HEADER)).toBeNull();
    release?.(new Response(null, { status: 200 }));
    await refresh;
    await fetch('/models', { headers: { rsc: '1' } });
    expect(headerOf(calls[2], PULSE_BACKGROUND_HEADER)).toBeNull();
  });

  it('keeps caller-supplied headers and init fields on a marked request', async () => {
    await fetchBackground('/api/hub/today', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    });
    expect(calls[0].init?.credentials).toBe('same-origin');
    expect(headerOf(calls[0], 'accept')).toBe('application/json');
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
  });
});
