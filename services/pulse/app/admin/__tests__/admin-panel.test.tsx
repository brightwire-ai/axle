// @vitest-environment jsdom
/**
 * Issue #2296 repro tests for spoke AdminPanel (R5 & R6):
 * - R5: Tenant (Control API) card must always settle to data or a plain notice — never endless "Loading…".
 * - R5b: 403 responses preserve the server's message instead of claiming pulse-admin is required for reads.
 * - R6: Modules panel lists every enabled module including docs, rag-api, and twenty.
 */

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminPanel } from '../admin-panel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

const BASE_PROPS = {
  isAdmin: false,
  tenant: { slug: 'acme', displayName: 'Acme Corp', profile: 'standard' },
  modules: ['docs', 'planka', 'rag-api', 'twenty'],
  features: { dashboards: true, integrations: false },
  controlApiConfigured: true,
  accountUrl: 'https://auth.example.test/realms/client-acme/account/',
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('AdminPanel Tenant card and Modules list (#2296 R5, R6)', () => {
  it('R5: shows a plain notice instead of endless Loading… when /api/admin/tenant returns empty tenant', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/admin/tenant') {
          return new Response(JSON.stringify({ tenant: null }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await act(async () => {
      root.render(createElement(AdminPanel, BASE_PROPS));
    });
    await flush();

    const tenantSection = [...container.querySelectorAll('section')].find((s) =>
      s.textContent?.includes('Tenant (Control API)'),
    );
    expect(tenantSection).toBeTruthy();
    expect(tenantSection?.textContent).not.toContain('Loading…');
    expect(tenantSection?.textContent).toMatch(/unavailable|not available/i);
  });

  it('R5: preserves the server 403 error message on read routes instead of hardcoding pulse-admin', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/admin/tenant') {
          return new Response(JSON.stringify({ error: 'Forbidden: pulse-viewer role required' }), {
            status: 403,
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await act(async () => {
      root.render(createElement(AdminPanel, BASE_PROPS));
    });
    await flush();

    const tenantSection = [...container.querySelectorAll('section')].find((s) =>
      s.textContent?.includes('Tenant (Control API)'),
    );
    expect(tenantSection?.textContent).toContain('Forbidden: pulse-viewer role required');
    expect(tenantSection?.textContent).not.toContain('pulse-admin role required');
  });

  it('R6: lists all enabled modules including docs, rag-api, and twenty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/admin/tenant') {
          return new Response(JSON.stringify({ tenant: { slug: 'acme', status: 'active' } }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await act(async () => {
      root.render(createElement(AdminPanel, BASE_PROPS));
    });
    await flush();

    const modulesSection = [...container.querySelectorAll('section')].find(
      (s) => s.querySelector('h2')?.textContent === 'Modules',
    );
    expect(modulesSection?.textContent).toContain('docs');
    expect(modulesSection?.textContent).toContain('rag-api');
    expect(modulesSection?.textContent).toContain('twenty');
    expect(modulesSection?.textContent).toContain('planka');
  });
});
