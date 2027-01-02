// @vitest-environment jsdom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoRefresh } from '../auto-refresh';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Caller() {
  const [label, setLabel] = useState('stale-model');
  return createElement(
    'div',
    null,
    createElement('p', { 'data-model': true }, label),
    createElement(AutoRefresh, {
      defaultIntervalSecs: 30,
      onRefresh: async () => {
        setLabel('fresh-model');
      },
    }),
  );
}

function FailingCaller() {
  const [label] = useState('stale-model');
  return createElement(
    'div',
    null,
    createElement('p', { 'data-model': true }, label),
    createElement(AutoRefresh, {
      defaultIntervalSecs: 30,
      onRefresh: async () => {
        throw new Error('refresh failed');
      },
    }),
  );
}

function SyncThrowCaller() {
  const [label] = useState('stale-model');
  return createElement(
    'div',
    null,
    createElement('p', { 'data-model': true }, label),
    createElement(AutoRefresh, {
      defaultIntervalSecs: 30,
      onRefresh: () => {
        throw new Error('sync refresh failed');
      },
    }),
  );
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  vi.useFakeTimers();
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
  vi.useRealTimers();
});

describe('AutoRefresh caller refresh', () => {
  it('updates the caller’s rendered data on a timer tick', async () => {
    await act(async () => {
      root?.render(createElement(Caller));
    });
    expect(container?.textContent).toContain('stale-model');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(container?.textContent).toContain('fresh-model');
    expect(container?.textContent).not.toContain('stale-model');
  });

  it('keeps the current model and clears refreshing when the callback rejects', async () => {
    const rejections: unknown[] = [];
    const onReject = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', onReject);
    try {
      await act(async () => {
        root?.render(createElement(FailingCaller));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(container?.textContent).toContain('stale-model');
      expect(container?.querySelector('.animate-spin')).toBeNull();
      expect(rejections).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onReject);
    }
  });

  it('clears refreshing when the callback throws before returning a promise', async () => {
    await act(async () => {
      root?.render(createElement(SyncThrowCaller));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(container?.textContent).toContain('stale-model');
    expect(container?.querySelector('.animate-spin')).toBeNull();
  });
});
