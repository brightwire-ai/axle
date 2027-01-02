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
});
