/**
 * /admin is shared: spokes keep the tenant console (AdminPanel, /api/admin/* with the tenant token); the hub renders
 * the read-only hub Admin page for the Pulse admin role and a notice for everyone else.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; groups?: string[] },
  humanToken: null as string | null,
  humanState: 'none' as 'active' | 'reauth' | 'none',
  identityAdmin: {
    allowed: false,
    reason: 'missing-console-role' as
      | 'console-role'
      | 'operator-group'
      | 'missing-console-role'
      | 'not-admin',
    roles: [] as string[],
    operatorGroup: null as string | null,
  },
  features: {} as Record<string, boolean>,
  loads: [] as { filters: Record<string, string>; humanToken?: string }[],
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({
    viewer: true,
    admin: true,
    humanState: state.humanState,
    humanToken: state.humanToken,
  }),
  hubIdentityAdminAccess: async () => state.identityAdmin,
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { slug: 'tenant-a-energy', displayName: 'Tenant A Energy', profile: 'standard' },
    modules: ['planka'],
    features: state.features,
    controlApi: { tokenPresent: true },
  }),
  issuerUrl: () => 'https://auth.example.test/realms/tenant-a-energy',
}));
vi.mock('../admin-panel', () => ({
  AdminPanel: (p: { isAdmin: boolean; tenant: { slug: string } }) => (
    <div data-testid="spoke-admin-panel">
      spoke console {p.tenant.slug} admin={String(p.isAdmin)}
    </div>
  ),
}));
vi.mock('@/lib/hub/admin', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/admin')>();
  const denied = { ok: false as const, status: 503, notice: 'Not available: test (503).' };
  return {
    ...real,
    loadHubAdmin: async (filters: { prefix: string }, opts: { humanToken?: string }) => {
      state.loads.push({ filters, ...opts });
      const prefix = filters.prefix;
      return {
        prefix,
        now: 0,
        audit: { ok: true, data: [] },
        tenants: denied,
        breakglass: denied,
        releases: denied,
        adopts: denied,
        pods: [{ namespace: 'hub', result: denied }],
        argo: denied,
      };
    },
  };
});

import AdminPage from '../page';

const render = async (sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve(sp) }));

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.IDENTITY_URL;
  state.user = null;
  state.humanToken = null;
  state.humanState = 'none';
  state.identityAdmin = {
    allowed: false,
    reason: 'missing-console-role',
    roles: [],
    operatorGroup: null,
  };
  state.features = {};
  state.loads = [];
});

describe('/admin on a spoke', () => {
  it('renders the tenant console unchanged and reads nothing from the hub', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    const html = await render();
    expect(html).toContain('spoke console tenant-a-energy admin=true');
    expect(html).not.toContain('Hub audit stream');
    expect(state.loads).toEqual([]);
  });
  it('still redirects a signed-out user to sign-in', async () => {
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fadmin');
  });
});

describe('/admin on the hub', () => {
  it('renders the hub Admin page for a Pulse admin, read as the admin', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = await render({ event: 'token.' });
    expect(html).toContain('<h1 class="text-3xl font-bold text-brand-purple">Admin</h1>');
    expect(html).toContain('Hub audit stream');
    // Plain wording on the page, the technical notice in the details.
    expect(html).toContain('Not available right now: test.');
    expect(html).not.toContain('spoke console');
    expect(state.loads).toEqual([
      {
        filters: { prefix: 'token.', actor: '', q: '', from: '', to: '', tenant: '' },
        humanToken: 'eyJh.human.sig',
      },
    ]);
  });
  it('tells a viewer that Admin needs hub-admins, without reading anything', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const html = await render();
    expect(html).toContain('role="alert"');
    expect(html).toContain('This page is for hub admins');
    expect(html).toContain('title="Hub realm group `hub-admins`."');
    expect(html).not.toContain('Hub audit stream');
    expect(html).not.toContain('spoke console');
    expect(state.loads).toEqual([]);
  });
  it('redirects a signed-out user back to /admin after sign-in', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fadmin');
  });
  it("warns when the admin's sign-in lapsed and reads fell back to the service token", async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanState = 'reauth';
    const html = await render({ event: '%bad' });
    expect(html).toContain('Your hub sign-in has expired');
    expect(html).toContain('The event prefix was ignored');
    expect(state.loads).toEqual([
      { filters: { prefix: '', actor: '', q: '', from: '', to: '', tenant: '' } },
    ]);
  });
  it('passes the HP18 audit search params, validated, to the read model', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = await render({
      prefix: 'request',
      actor: 'casey',
      q: 'abc',
      from: '2026-10-01',
      to: '2026-10-08',
      tenant: 'tenant-a-energy',
    });
    expect(state.loads).toEqual([
      {
        filters: {
          prefix: 'request.',
          actor: 'casey',
          q: 'abc',
          from: '2026-10-01',
          to: '2026-10-08',
          tenant: 'tenant-a-energy',
        },
        humanToken: 'eyJh.human.sig',
      },
    ]);
    expect(html).toContain('role="search"');
    state.loads = [];
    const bad = await render({ tenant: '../etc', from: 'yesterday', actor: 'x'.repeat(200) });
    expect(state.loads).toEqual([
      {
        filters: { prefix: '', actor: '', q: '', from: '', to: '', tenant: '' },
        humanToken: 'eyJh.human.sig',
      },
    ]);
    expect(bad).toContain('The tenant was ignored');
    expect(bad).toContain('date was ignored');
    expect(bad).toContain('The actor filter was ignored');
  });

  it('gates the Keycloak console link on /admin by verified console access (#2380)', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.IDENTITY_URL = 'https://auth.example.test/admin/hub/console/';

    // Viewer never sees the Keycloak console URL.
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const viewerHtml = await render();
    expect(viewerHtml).not.toContain('auth.example.test');

    // Hub admin without Keycloak realm-management roles gets the explanation instead of a broken 403 link.
    state.user = { id: 'c', roles: ['pulse-admin'], groups: ['hub-admins'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    state.identityAdmin = {
      allowed: false,
      reason: 'missing-console-role',
      roles: [],
      operatorGroup: null,
    };
    const withoutConsole = await render();
    expect(withoutConsole).not.toContain('href="https://auth.example.test/admin/hub/console/"');
    expect(withoutConsole).toContain('access not granted for this account');
    expect(withoutConsole).toContain('realm-management');

    // Authorized console operator sees the clickable link and verified roles.
    state.identityAdmin = {
      allowed: true,
      reason: 'console-role',
      roles: ['view-realm', 'view-users'],
      operatorGroup: null,
    };
    const withConsole = await render();
    expect(withConsole).toContain('href="https://auth.example.test/admin/hub/console/"');
    expect(withConsole).toContain('Keycloak console access verified: view-realm, view-users');
  });

  it('links to /admin/channels and omits Microsoft Teams tiles from the Admin overview', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    state.features = { integrations: true };
    const html = await render();
    expect(html).toContain('href="/admin/channels"');
    expect(html).toContain('>Channels<');
    expect(html).not.toContain('data-integration="teams"');
    expect(html).not.toContain('Microsoft Teams');
    expect(html).not.toContain('Could not list spoke Teams packages');
    expect(html).toContain('Hub audit stream');
    expect(html).toContain('Microsoft permissions');
    expect(html).toContain('Hub Admin Assistant access');
  });
});
