// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  status: 'authenticated' as 'authenticated' | 'unauthenticated' | 'loading',
  pathname: '/models',
  providerProps: null as Record<string, unknown> | null,
}));

vi.mock('next/navigation', () => ({ usePathname: () => state.pathname }));
vi.mock('next-auth/react', () => ({
  SessionProvider: (props: Record<string, unknown> & { children: React.ReactNode }) => {
    state.providerProps = props;
    return props.children;
  },
  useSession: () => ({ status: state.status }),
}));

import { SessionProvider } from '../session-provider';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
const assign = vi.fn();

beforeEach(() => {
  state.status = 'authenticated';
  state.pathname = '/models';
  state.providerProps = null;
  assign.mockClear();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { assign, search: '?tab=hub' },
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe('SessionProvider expiry watcher', () => {
  it('polls every 5 minutes and on window focus, and redirects when unauthenticated on a protected page', async () => {
    state.status = 'unauthenticated';
    await act(async () => {
      root?.render(createElement(SessionProvider, null, createElement('p', null, 'child')));
    });
    expect(state.providerProps?.refetchOnWindowFocus).toBe(true);
    expect(state.providerProps?.refetchInterval).toBe(300);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(
      '/api/auth/session-expired?callbackUrl=%2Fmodels%3Ftab%3Dhub',
    );
  });

  it('does not redirect on /auth/signin or while loading or authenticated', async () => {
    state.status = 'unauthenticated';
    state.pathname = '/auth/signin';
    await act(async () => {
      root?.render(createElement(SessionProvider, null, createElement('p', null, 'child')));
    });
    expect(assign).not.toHaveBeenCalled();

    state.pathname = '/models';
    state.status = 'loading';
    await act(async () => {
      root?.render(createElement(SessionProvider, null, createElement('p', null, 'child')));
    });
    expect(assign).not.toHaveBeenCalled();

    state.status = 'authenticated';
    await act(async () => {
      root?.render(createElement(SessionProvider, null, createElement('p', null, 'child')));
    });
    expect(assign).not.toHaveBeenCalled();
  });
});
