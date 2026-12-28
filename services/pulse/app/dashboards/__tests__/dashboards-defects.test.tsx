// @vitest-environment jsdom
/**
 * Issue #2296 repro tests for /dashboards (R4) and viewerOnly render sessions:
 * - R4: /dashboards renders a clear empty state immediately (never blank), and handles
 *   client-side 403 / non-JSON / storage failures with a plain notice.
 * - viewerOnly: DashboardHeader skips /api/dashboards/list so scoped render sessions
 *   do not trigger console 403s.
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  session: { user: { id: 'user-1', roles: ['pulse-viewer'] } } as {
    user: { id: string; roles: string[]; operator?: boolean; viewerOnly?: boolean };
  } | null,
  listResult: { items: [], sections: [] } as {
    items: unknown[];
    sections: string[];
  },
  listError: null as Error | null,
}));

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/lib/auth', () => ({
  auth: async () => mocks.session,
}));
vi.mock('@/lib/dashboards/store', () => ({
  listDashboards: async () => {
    if (mocks.listError) throw mocks.listError;
    return mocks.listResult;
  },
}));

import { DashboardHeader } from '@/components/dashboards/dashboard-header';
import { DashboardManager } from '@/components/dashboards/manager';
import DashboardsPage from '../page';

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

beforeEach(() => {
  process.env.FEATURE_DASHBOARDS = 'true';
  mocks.session = { user: { id: 'user-1', roles: ['pulse-viewer'] } };
  mocks.listResult = { items: [], sections: [] };
  mocks.listError = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  delete process.env.FEATURE_DASHBOARDS;
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('/dashboards empty state and error handling (#2296 R4)', () => {
  it('renders an explicit empty state in SSR HTML when the workspace has no dashboards', async () => {
    const el = await DashboardsPage();
    const html = renderToStaticMarkup(el);
    expect(html).toContain('No shared dashboards yet.');
    expect(html).not.toContain('animate-pulse');
  });

  it('renders a plain notice in SSR HTML when dashboard storage cannot be read', async () => {
    mocks.listError = new Error('Dashboards bucket unavailable');
    const el = await DashboardsPage();
    const html = renderToStaticMarkup(el);
    expect(html).toContain('Dashboards bucket unavailable');
    expect(html).toContain('role="alert"');
  });

  it('shows a plain notice (not a JSON parse error) when /api/dashboards/list answers non-JSON 403', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>Forbidden</html>', { status: 403 })),
    );
    await act(async () => {
      root.render(createElement(DashboardManager, { isAdmin: false }));
    });
    await flush();
    expect(container.textContent).not.toContain('Unexpected token');
    expect(container.textContent).toMatch(/permission|forbidden|403/i);
  });
});

describe('DashboardHeader under viewerOnly render sessions (#2296)', () => {
  it('does not fetch /api/dashboards/list when viewerOnly is true', async () => {
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ items: [] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => {
      root.render(
        createElement(DashboardHeader, {
          section: 'projects',
          id: 'overview',
          title: 'Overview',
          visibility: 'shared',
          isAdmin: false,
          viewerOnly: true,
        }),
      );
    });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
