import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PULSE_BACKGROUND_HEADER } from '@/lib/background-refresh';
import { loadTodayFromApi, TODAY_REFRESH_PATH } from '@/lib/hub/today-refresh';

type FetchCall = { input: RequestInfo | URL; init?: RequestInit };

function headerOf(call: FetchCall, name: string): string | null {
  return new Headers(call.init?.headers).get(name);
}

let calls: FetchCall[];

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(JSON.stringify({ now: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('loadTodayFromApi', () => {
  it('marks a timer reload and leaves a manual reload unmarked', async () => {
    await loadTodayFromApi(true);
    await loadTodayFromApi(false);
    expect(calls.map((c) => c.input)).toEqual([TODAY_REFRESH_PATH, TODAY_REFRESH_PATH]);
    expect(headerOf(calls[0], PULSE_BACKGROUND_HEADER)).toBe('1');
    expect(headerOf(calls[1], PULSE_BACKGROUND_HEADER)).toBeNull();
  });

  it('returns expired on 401 so the tab can clear cookies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    expect(await loadTodayFromApi(true)).toBe('expired');
  });

  it('returns null when the reload fails or the body is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      }),
    );
    await expect(loadTodayFromApi(true)).resolves.toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not-json', { status: 200 })),
    );
    await expect(loadTodayFromApi(false)).resolves.toBeNull();
  });
});
