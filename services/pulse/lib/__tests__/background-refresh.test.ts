import { afterEach, describe, expect, it, vi } from 'vitest';
import { PULSE_BACKGROUND_HEADER, runBackgroundRefresh } from '../background-refresh';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runBackgroundRefresh', () => {
  it('marks the refresh fetch so middleware can skip the activity slide', async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get(PULSE_BACKGROUND_HEADER)).toBe('1');
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchImpl);
    vi.stubGlobal('window', { fetch: fetchImpl });

    runBackgroundRefresh(() => {
      void window.fetch('/models', { headers: { RSC: '1' } });
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
