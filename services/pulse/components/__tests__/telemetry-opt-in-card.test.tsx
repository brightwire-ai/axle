// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelemetryOptInCard } from '../telemetry-opt-in-card';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const calls: { url: string; method: string; body: unknown }[] = [];

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method, body });
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            slug: 'acme',
            telemetryOptIn: 'off',
            updatedAt: null,
            updatedBy: '',
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          slug: 'acme',
          telemetryOptIn: body.level,
          updatedAt: '2026-12-16T03:00:00.000Z',
          updatedBy: 'human:admin@example.com via pulse',
        }),
        { status: 200 },
      );
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 4; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
};

describe('TelemetryOptInCard (U2)', () => {
  it('loads default off state, lets admin choose config, and saves via PATCH', async () => {
    await act(async () => {
      root.render(
        createElement(TelemetryOptInCard, {
          apiUrl: '/api/admin/telemetry-opt-in',
          canEdit: true,
        }),
      );
    });
    await flush();
    expect(calls[0]).toEqual({ url: '/api/admin/telemetry-opt-in', method: 'GET', body: null });
    const configRadio = container.querySelector('input[value="config"]') as HTMLInputElement;
    expect(configRadio.checked).toBe(false);
    await act(async () => {
      configRadio.click();
    });
    const saveBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Save preference',
    ) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      saveBtn.click();
    });
    await flush();
    expect(calls[1]).toEqual({
      url: '/api/admin/telemetry-opt-in',
      method: 'PATCH',
      body: { level: 'config' },
    });
    expect(container.textContent).toContain('Saved: platform improvement opt-in is now "config".');
  });
});
