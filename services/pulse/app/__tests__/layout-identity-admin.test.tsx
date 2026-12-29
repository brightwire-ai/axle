import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  session: null as null | {
    user: { id: string; roles: string[]; groups?: string[]; viewerOnly?: boolean };
    operator?: boolean;
  },
  identityAdmin: {
    allowed: false,
    reason: 'not-admin' as 'console-role' | 'operator-group' | 'missing-console-role' | 'not-admin',
    roles: [] as string[],
    operatorGroup: null as string | null,
  },
}));

vi.mock('next/font/google', () => ({
  Manrope: () => ({ variable: '--font-manrope' }),
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
}));
vi.mock('@/lib/auth', () => ({
  auth: async () => state.session,
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubIdentityAdminAccess: async () => state.identityAdmin,
}));
vi.mock('@/lib/brand/remote', () => ({
  loadBrandAsync: async () => ({
    slug: 'hub',
    displayName: 'Example Hub',
    usedDefaults: false,
    logoSrc: '/brand-icon.png',
    cssVars: { '--color-brand-purple': '#123456' },
  }),
}));
vi.mock('@/components/session-provider', () => ({
  SessionProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/operator-banner', () => ({
  OperatorBanner: () => null,
}));
vi.mock('@/components/sidebar', () => ({
  Sidebar: ({ initialState }: { initialState: Record<string, unknown> }) => (
    <div data-testid="sidebar" data-state={JSON.stringify(initialState)} />
  ),
}));

import RootLayout from '../layout';

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.IDENTITY_URL;
  delete process.env.ARGO_URL;
  state.session = null;
  state.identityAdmin = {
    allowed: false,
    reason: 'not-admin',
    roles: [],
    operatorGroup: null,
  };
});

describe('RootLayout Keycloak Identity admin gating (#2380)', () => {
  it('omits serviceUrls.identity from window.__PULSE for viewers and unauthorized hub admins', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.IDENTITY_URL = 'https://auth.example.test/admin/hub/console/';
    process.env.ARGO_URL = 'https://argocd.example.test';

    state.session = { user: { id: 'v', roles: ['pulse-viewer'], groups: ['hub-viewers'] } };
    state.identityAdmin = {
      allowed: false,
      reason: 'not-admin',
      roles: [],
      operatorGroup: null,
    };
    const viewerHtml = renderToStaticMarkup(await RootLayout({ children: <p>ok</p> }));
    expect(viewerHtml).not.toContain('auth.example.test');
    expect(viewerHtml).toContain('argocd.example.test');
    expect(viewerHtml).toContain('"identityAdminAccess":false');
    expect(viewerHtml).toContain('"hubAdmin":false');

    state.session = { user: { id: 'a', roles: ['pulse-admin'], groups: ['hub-admins'] } };
    state.identityAdmin = {
      allowed: false,
      reason: 'missing-console-role',
      roles: [],
      operatorGroup: null,
    };
    const adminNoConsoleHtml = renderToStaticMarkup(await RootLayout({ children: <p>ok</p> }));
    expect(adminNoConsoleHtml).not.toContain('auth.example.test');
    expect(adminNoConsoleHtml).toContain('argocd.example.test');
    expect(adminNoConsoleHtml).toContain('"identityAdminAccess":false');
    expect(adminNoConsoleHtml).toContain('"hubAdmin":true');
  });

  it('sets hubAdmin=false for operator and viewerOnly sessions even when roles include pulse-admin', async () => {
    process.env.PULSE_MODE = 'hub';
    state.session = {
      user: { id: 'op', roles: ['pulse-admin'], groups: ['hub-admins'] },
      operator: true,
    };
    const opHtml = renderToStaticMarkup(await RootLayout({ children: <p>ok</p> }));
    expect(opHtml).toContain('"hubAdmin":false');

    state.session = {
      user: { id: 'vo', roles: ['pulse-admin'], viewerOnly: true },
    };
    const voHtml = renderToStaticMarkup(await RootLayout({ children: <p>ok</p> }));
    expect(voHtml).toContain('"hubAdmin":false');
  });

  it('includes serviceUrls.identity, identityAdminAccess=true, and hubAdmin=true for an authorized console operator', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.IDENTITY_URL = 'https://auth.example.test/admin/hub/console/';
    process.env.ARGO_URL = 'https://argocd.example.test';
    state.session = { user: { id: 'a', roles: ['pulse-admin'], groups: ['hub-admins'] } };
    state.identityAdmin = {
      allowed: true,
      reason: 'console-role',
      roles: ['view-users'],
      operatorGroup: null,
    };

    const html = renderToStaticMarkup(await RootLayout({ children: <p>ok</p> }));
    expect(html).toContain('https://auth.example.test/admin/hub/console/');
    expect(html).toContain('"identityAdminAccess":true');
    expect(html).toContain('"hubAdmin":true');
  });
});
