import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreviewFrameView } from '@/app/website/preview-frame';
import {
  controlsFor,
  devSignInUrl,
  FRAME_WIDTHS,
  PROBE_TIMEOUT_MS,
  probeDevManifest,
} from '../website/probe';

const DEV = 'https://site-dev.sample.example.test';
const PULSE = 'https://sample-pulse.example.test';

function fetchReturning(res: Response | Error | 'hang') {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (res === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    }
    if (res instanceof Error) throw res;
    return res;
  }) as unknown as typeof fetch;
}

describe('credentialed dev manifest probe (plan 2.4, WR03 CORS)', () => {
  afterEach(() => vi.useRealTimers());

  it('fetches <dev>/.manifest.json with credentials include, mode cors and manual redirects', async () => {
    const f = fetchReturning(
      new Response(
        JSON.stringify({ builtAt: '2026-09-29T10:00:00Z', source: { sha: 'abc1234def' } }),
        { status: 200 },
      ),
    );
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    await probeDevManifest(DEV + '/', { fetchImpl: f });
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0];
    expect(url).toBe(`${DEV}/.manifest.json`);
    expect(init).toMatchObject({
      credentials: 'include',
      mode: 'cors',
      redirect: 'manual',
      cache: 'no-store',
    });
  });
  it('signed-in: a JSON manifest; carries the build identity', async () => {
    const r = await probeDevManifest(DEV, {
      fetchImpl: fetchReturning(
        new Response(
          JSON.stringify({ builtAt: '2026-09-29T10:00:00Z', source: { sha: 'abc1234def' } }),
          { status: 200 },
        ),
      ),
    });
    expect(r.state).toBe('signed-in');
    expect(r.manifest).toMatchObject({
      builtAt: '2026-09-29T10:00:00Z',
      source: { sha: 'abc1234def' },
    });
  });
  it('needs-sign-in: oauth2-proxy redirects (opaque redirect) or answers 401/403', async () => {
    const opaque = {
      type: 'opaqueredirect',
      status: 0,
      ok: false,
      text: async () => '',
    } as unknown as Response;
    expect((await probeDevManifest(DEV, { fetchImpl: fetchReturning(opaque) })).state).toBe(
      'needs-sign-in',
    );
    expect(
      (
        await probeDevManifest(DEV, {
          fetchImpl: fetchReturning(new Response('', { status: 401 })),
        })
      ).state,
    ).toBe('needs-sign-in');
    expect(
      (
        await probeDevManifest(DEV, {
          fetchImpl: fetchReturning(new Response('', { status: 403 })),
        })
      ).state,
    ).toBe('needs-sign-in');
  });
  it('blocked: CORS or network refusal, a non-JSON answer, or a server error', async () => {
    expect(
      (await probeDevManifest(DEV, { fetchImpl: fetchReturning(new TypeError('Failed to fetch')) }))
        .state,
    ).toBe('blocked');
    expect(
      (
        await probeDevManifest(DEV, {
          fetchImpl: fetchReturning(new Response('<html>login</html>', { status: 200 })),
        })
      ).state,
    ).toBe('blocked');
    expect(
      (
        await probeDevManifest(DEV, {
          fetchImpl: fetchReturning(new Response('', { status: 502 })),
        })
      ).state,
    ).toBe('blocked');
  });
  it('timeout: no answer within 10 s', async () => {
    vi.useFakeTimers();
    expect(PROBE_TIMEOUT_MS).toBe(10_000);
    const p = probeDevManifest(DEV, { fetchImpl: fetchReturning('hang') });
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).state).toBe('timeout');
  });
  it('blocked without a dev URL (never probes a guessed host)', async () => {
    const f = fetchReturning(new Response('{}'));
    expect((await probeDevManifest(null, { fetchImpl: f })).state).toBe('blocked');
    expect(f).not.toHaveBeenCalled();
  });
});

describe('controls per probe state', () => {
  it('signed-in shows the frame; needs-sign-in leads with Sign in; blocked and timeout lead with Open dev site', () => {
    expect(controlsFor('probing')).toMatchObject({
      frame: false,
      signIn: false,
      openDev: true,
      retry: false,
    });
    expect(controlsFor('signed-in')).toMatchObject({
      frame: true,
      signIn: false,
      openDev: true,
      primary: 'frame',
    });
    expect(controlsFor('needs-sign-in')).toMatchObject({
      frame: false,
      signIn: true,
      openDev: true,
      primary: 'signIn',
    });
    expect(controlsFor('blocked')).toMatchObject({
      frame: false,
      signIn: true,
      openDev: true,
      retry: true,
      primary: 'openDev',
    });
    expect(controlsFor('timeout')).toMatchObject({
      frame: false,
      signIn: true,
      openDev: true,
      retry: true,
      primary: 'openDev',
    });
  });
  it('Sign in to dev is a top-level oauth2-proxy start that returns to Pulse /website', () => {
    expect(devSignInUrl(DEV, PULSE)).toBe(
      `${DEV}/oauth2/start?rd=${encodeURIComponent(`${PULSE}/website`)}`,
    );
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    expect(devSignInUrl(DEV + '/', PULSE + '/')).toBe(
      `${DEV}/oauth2/start?rd=${encodeURIComponent(`${PULSE}/website`)}`,
    );
    expect(devSignInUrl(null, PULSE)).toBeNull();
  });
  it('Desktop is 1280 px and Mobile 390 px', () => {
    expect(FRAME_WIDTHS).toEqual({ desktop: 1280, mobile: 390 });
  });
});

describe('PreviewFrameView', () => {
  const base = {
    devUrl: DEV,
    pulseUrl: PULSE,
    path: '/',
    mode: 'desktop' as const,
    onMode: () => {},
    onRetry: () => {},
    onCopy: () => {},
    onFrameLoad: () => {},
    copied: false,
  };
  it('signed-in renders the frame at the chosen width (a width, not a scale) and the manifest identity', () => {
    const html = renderToStaticMarkup(
      createElement(PreviewFrameView, {
        ...base,
        state: 'signed-in',
        manifest: { builtAt: '2026-09-29T10:00:00Z', source: { sha: 'abc1234def' } },
      }),
    );
    expect(html).toContain('<iframe');
    expect(html).toContain('width:1280px');
    expect(html).not.toContain('scale(');
    expect(html).toContain('src="https://site-dev.sample.example.test/"');
    expect(html).toContain('title="Dev website preview, Desktop 1280 px"');
    expect(html).toContain('abc1234d');
    const mobile = renderToStaticMarkup(
      createElement(PreviewFrameView, {
        ...base,
        mode: 'mobile',
        state: 'signed-in',
        manifest: null,
      }),
    );
    expect(mobile).toContain('width:390px');
    expect(mobile).toContain('title="Dev website preview, Mobile 390 px"');
  });
  it('needs-sign-in renders a top-level Sign in to dev link and no frame', () => {
    const html = renderToStaticMarkup(
      createElement(PreviewFrameView, { ...base, state: 'needs-sign-in', manifest: null }),
    );
    expect(html).not.toContain('<iframe');
    expect(html).toContain(
      `href="${DEV}/oauth2/start?rd=${encodeURIComponent(`${PULSE}/website`).replace(/&/g, '&amp;')}"`,
    );
    expect(html).toContain('target="_top"');
    expect(html).toContain('Sign in to dev');
  });
  it('blocked and timeout offer Open dev site in a new tab and Try again', () => {
    for (const state of ['blocked', 'timeout'] as const) {
      const html = renderToStaticMarkup(
        createElement(PreviewFrameView, { ...base, state, manifest: null }),
      );
      expect(html).not.toContain('<iframe');
      expect(html).toMatch(
        /href="https:\/\/site-dev\.sample\.example\.test\/"[^>]*target="_blank"/,
      );
      expect(html).toContain('Open dev site');
      expect(html).toContain('Try again');
    }
  });
  it('labels the mode control, frame, status and actions; focus order is mode, frame, then actions', () => {
    const html = renderToStaticMarkup(
      createElement(PreviewFrameView, { ...base, state: 'signed-in', manifest: null }),
    );
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Preview width"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Copy link');
    const mode = html.indexOf('role="radiogroup"');
    const frame = html.indexOf('<iframe');
    const actions = html.indexOf('Copy link');
    expect(mode).toBeGreaterThan(-1);
    expect(mode).toBeLessThan(frame);
    expect(frame).toBeLessThan(actions);
  });
});
