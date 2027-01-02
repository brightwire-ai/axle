// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutoRefresh } from '../auto-refresh';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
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

describe('Hub AutoRefresh synchronous throw', () => {
  it('keeps the page usable when the refresh callback throws before returning a promise', async () => {
    const rejections: unknown[] = [];
    const onReject = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', onReject);
    try {
      await act(async () => {
        root?.render(
          createElement(AutoRefresh, {
            onRefresh: () => {
              throw new Error('sync refresh failed');
            },
          }),
        );
      });
      const button = container?.querySelector('button');
      expect(button).not.toBeNull();
      await act(async () => {
        button?.click();
        await Promise.resolve();
      });
      expect(container?.querySelector('button')).not.toBeNull();
      expect(rejections).toEqual([]);
    } finally {
      window.removeEventListener('unhandledrejection', onReject);
    }
  });
});
