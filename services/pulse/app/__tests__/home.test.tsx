/** `/`: the hub renders Today (viewer role); the spoke landing is unchanged and reads nothing from the hub. */

import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mode: 'hub' as 'hub' | 'spoke',
  user: null as null | { id: string; roles: string[] },
  admin: false,
  humanToken: null as string | null,
  loads: [] as Record<string, unknown>[],
  spokeLoads: [] as Record<string, unknown>[],
  modules: [] as string[],
  serviceUrls: {} as Record<string, string>,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    mode: state.mode,
    tenant: { slug: 'brightwire', displayName: 'Brightwire', profile: 'standard' },
    features: {},
    modules: state.modules,
    serviceUrls: state.serviceUrls,
    controlApi: { url: 'http://control-api:8080', tokenPresent: true },
  }),
}));
vi.mock('@/lib/modules', async (orig) => {
  const real = await orig<typeof import('@/lib/modules')>();
  return { ...real, websiteMode: () => 'off' };
});
vi.mock('@/lib/spoke/today', async (orig) => {
  const real = await orig<typeof import('@/lib/spoke/today')>();
  return {
    ...real,
    loadSpokeToday: async (opts: Record<string, unknown>) => {
      state.spokeLoads.push(opts);
      return {
        now: Date.parse('2026-10-06T12:34:00Z'),
        tenantName: 'Brightwire',
        features: { dashboards: false, website: false },
        waiting: {
          requests: {
            ok: true as const,
            data: { open: 0, needsAdmin: 0, oldestHours: null, top: [] },
          },
          specialists: {
            ok: true as const,
            data: { total: 0, pendingProposals: 0, approver: 'spoke-admin', proposals: [] },
          },
        },
        workspace: {
          ok: true as const,
          data: { status: 'active', profile: 'standard', packVersion: '0.4.2', moduleCount: 0 },
        },
        modelUsage: {
          spend: {
            ok: true as const,
            data: { spend24h: 0, requests: 0, truncated: false },
          },
          subscriptions: {
            ok: true as const,
            data: { total: 0, connected: 0, stale: false, warnings: [], providers: [] },
          },
        },
        dashboards: null,
        website: null,
      };
    },
  };
});
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({
    viewer: true,
    admin: state.admin,
    humanState: state.humanToken ? 'active' : 'none',
    humanToken: state.humanToken,
  }),
}));
vi.mock('@/lib/hub/today', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/today')>();
  const no = { ok: false as const, notice: 'Spend unavailable — sign in as a hub admin.' };
  return {
    ...real,
    loadToday: async (opts: Record<string, unknown>) => {
      state.loads.push(opts);
      return {
        now: Date.parse('2026-10-06T12:34:00Z'),
        waiting: {
          needsHuman: { ok: true, data: { count: 0, oldestHours: null, top: [] } },
          breakglass: no,
          tickets: no,
        },
        fleet: {
          ok: true,
          data: { total: 2, healthy: 2, problems: [], hubProblems: [], partial: null },
        },
        spend: no,
        projects: no,
      };
    },
  };
});

import Home from '../page';

const render = async () => {
  process.env.PULSE_MODE = state.mode;
  // Home returns <HubToday /> in hub mode: an async server component, resolved here as Next would.
  const el = Home() as ReactElement<
    Record<string, unknown>,
    (p: Record<string, unknown>) => ReactNode | Promise<ReactNode>
  >;
  const isAsync = typeof el.type === 'function' && el.type.constructor.name === 'AsyncFunction';
  return renderToStaticMarkup((isAsync ? await el.type(el.props) : el) as ReactElement);
};

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.mode = 'hub';
  state.user = null;
  state.admin = false;
  state.humanToken = null;
  state.loads = [];
  state.spokeLoads = [];
  state.modules = [];
  state.serviceUrls = {};
});

describe('/ on the hub', () => {
  it('renders Today with the as-of stamp and a refresh button', async () => {
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const html = await render();
    expect(html).toContain('>Today</h1>');
    expect(html).toContain('As of 12:34 UTC');
    expect(html).toContain('dateTime="2026-10-06T12:34:00.000Z"');
    expect(html).toContain('>Refresh</button>');
    expect(html).toContain('All healthy');
    expect(html).toContain('Spend unavailable — sign in as a hub admin.');
    expect(html).not.toContain('Welcome to Pulse');
  });

  it('reads as the admin when there is a hub sign-in, with the service token for a viewer', async () => {
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.admin = true;
    state.humanToken = 'eyJ.human';
    await render();
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.admin = false;
    state.humanToken = null;
    await render();
    expect(state.loads).toEqual([{ humanToken: 'eyJ.human', admin: true }, { admin: false }]);
  });

  it('passes configured modules to Today and hides disabled tiles', async () => {
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.modules = ['fleet', 'spend', 'hub-admin'];
    const html = await render();
    expect(state.loads).toEqual([
      { admin: false, enabledModules: ['fleet', 'spend', 'hub-admin'] },
    ]);
    expect(html).toContain('Fleet health and cost at a glance.');
    expect(html).toContain('data-tile="fleet"');
    expect(html).toContain('data-tile="spend"');
    expect(html).not.toContain('data-tile="waiting"');
    expect(html).not.toContain('data-tile="projects"');
  });

  it('needs a viewer role and a sign-in', async () => {
    state.user = { id: 'x', roles: [] };
    expect(await render()).toContain('role="alert"');
    state.user = null;
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2F');
    expect(state.loads).toEqual([]);
  });
});

describe('/ on a spoke', () => {
  it('renders the spoke Today home and reads nothing from the hub loader', async () => {
    state.mode = 'spoke';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const html = await render();
    expect(html).toContain('>Today</h1>');
    expect(html).toContain('As of 12:34 UTC');
    expect(html).toContain('dateTime="2026-10-06T12:34:00.000Z"');
    expect(html).toContain('>Refresh</button>');
    expect(html).toContain('data-tile="waiting"');
    expect(html).toContain('data-tile="workspace"');
    expect(html).toContain('data-tile="model-usage"');
    expect(html).toContain('Nothing waiting');
    expect(html).not.toContain('Welcome to Pulse');
    expect(state.loads).toEqual([]);
    expect(state.spokeLoads).toHaveLength(1);
  });

  it('needs a viewer or spoke-admin role and a sign-in on a spoke', async () => {
    state.mode = 'spoke';
    state.user = { id: 'x', roles: [] };
    expect(await render()).toContain('role="alert"');
    expect(state.spokeLoads).toEqual([]);
    state.user = null;
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2F');
    expect(state.spokeLoads).toEqual([]);
  });

  it('gives Model usage and Specialists real descriptions instead of placeholder copy (#2296 R3)', async () => {
    state.mode = 'spoke';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const html = await render();
    expect(html).toContain('data-card="model usage"');
    expect(html).toContain('data-card="specialists"');
    expect(html).not.toContain('Open Model usage.');
    expect(html).not.toContain('Open Specialists.');
  });
});

describe('Sign home tile', () => {
  it.each(['sign', 'documenso'])('renders %s with description and external URL', async (key) => {
    state.mode = 'spoke';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.serviceUrls = { [key]: 'https://sign.example.test' };
    const html = await render();
    expect(html).toContain('href="https://sign.example.test"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('>Sign</');
    expect(html).toContain('Send and sign documents.');
  });
  it('hides the tile without a URL', async () => {
    state.mode = 'spoke';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect(await render()).not.toContain('>Sign</');
  });
});
