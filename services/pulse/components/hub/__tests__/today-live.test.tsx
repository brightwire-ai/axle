// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TodayModel } from '@/lib/hub/today-model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const loadTodayFromApi = vi.fn();
vi.mock('@/lib/hub/today-refresh', () => ({
  loadTodayFromApi: (...args: unknown[]) => loadTodayFromApi(...args),
  todaySessionExpiredPath: () => '/api/auth/session-expired?callbackUrl=%2F',
}));
vi.mock('@/components/hub/today-view', () => ({
  asOfUtc: (now: number) => `as-of-${now}`,
  TodayView: ({ model }: { model: TodayModel }) =>
    createElement('p', { 'data-today': true }, `today-${model.now}`),
}));

import { TodayLive } from '../today-live';

const initial = { now: 1 } as TodayModel;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  loadTodayFromApi.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

describe('TodayLive refresh', () => {
  it('updates the rendered model after a successful refresh', async () => {
    loadTodayFromApi.mockResolvedValue({ now: 2 });
    await act(async () => {
      root?.render(createElement(TodayLive, { model: initial }));
    });
    expect(container?.textContent).toContain('today-1');
    const button = container?.querySelector('button');
    expect(button).not.toBeNull();
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(container?.textContent).toContain('today-2');
    expect(container?.textContent).not.toContain('today-1');
  });

  it('keeps the current model when a refresh rejects', async () => {
    const rejections: unknown[] = [];
    const onReject = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', onReject);
    loadTodayFromApi.mockRejectedValue(new Error('network down'));
    try {
      await act(async () => {
        root?.render(createElement(TodayLive, { model: initial }));
      });
      expect(container?.textContent).toContain('today-1');
      const button = container?.querySelector('button');
      expect(button).not.toBeNull();
      await act(async () => {
        button?.click();
        await Promise.resolve();
      });
      expect(container?.textContent).toContain('today-1');
      expect(rejections).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onReject);
    }
  });

  it('keeps the current model when the refresh callback throws before returning a promise', async () => {
    const rejections: unknown[] = [];
    const onReject = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', onReject);
    loadTodayFromApi.mockImplementation(() => {
      throw new Error('sync refresh failed');
    });
    try {
      await act(async () => {
        root?.render(createElement(TodayLive, { model: initial }));
      });
      const button = container?.querySelector('button');
      expect(button).not.toBeNull();
      await act(async () => {
        button?.click();
        await Promise.resolve();
      });
      expect(container?.textContent).toContain('today-1');
      expect(rejections).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onReject);
    }
  });
});
