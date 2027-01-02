/**
 * /fleet/<slug>: hub only (the `/fleet` hub prefix 404s on spokes in the middleware and again in hubViewer), viewer
 * role, Control API slug regex or 404 before any read.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isGatedPath } from '@/lib/modules';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  loads: [] as { slug: string; humanToken?: string }[],
  found: true,
  humanState: null as null | 'active' | 'reauth' | 'retry' | 'none',
  humanToken: 'eyJ.human' as string | null,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: () => ({ refresh: () => {} }),
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => {
    const admin = Boolean(state.user?.roles.includes('pulse-admin'));
    return {
      viewer: true,
      admin,
      humanState: state.humanState ?? (admin ? 'active' : 'none'),
      humanToken: state.humanToken,
    };
  },
}));
vi.mock('@/lib/hub/model-auth', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/model-auth')>();
  const { modelAuthRows } = await import('@/lib/model-auth');
  return {
    ...real,
    loadTenantModelAuth: async (slug: string, opts: { includeEmail: boolean }) =>
      !opts.includeEmail
        ? { staleTenants: [], rows: { ok: false, status: 403, notice: real.HUB_ADMINS_ONLY } }
        : {
            staleTenants: [],
            rows: {
              ok: true,
              data: modelAuthRows(
                [
                  {
                    slug,
                    reportedAt: '2026-10-08T12:00:00Z',
                    stale: false,
                    agents: [
                      {
                        agentId: 'main',
                        providers: [
                          {
                            provider: 'openai-codex',
                            status: 'ok',
                            accountEmail: 'ops@brightwire.example',
                          },
                        ],
                      },
                    ],
                  },
                ],
                { includeEmail: opts.includeEmail },
              ),
            },
          },
  };
});
vi.mock('@/lib/hub/tenant-detail', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/tenant-detail')>();
  const denied = { ok: false as const, status: 503, notice: 'Not available: test (503).' };
  return {
    ...real,
    loadTenantDetail: async (slug: string, opts: { humanToken?: string }) => {
      state.loads.push({ slug, ...opts });
      if (!state.found) return { found: false };
      return {
        found: true,
        model: {
          slug,
          now: 0,
          header: {
            ok: true,
            data: {
              slug,
              displayName: 'Brightwire',
              profile: null,
              status: null,
              pack: { name: null, version: null, pin: null, drift: null },
              chart: null,
              telemetry: null,
              partial: null,
              partialDetail: null,
            },
          },
          argo: denied,
          requests: denied,
          audit: denied,
          spend: denied,
          projects: denied,
          pods: denied,
          events: denied,
        },
      };
    },
  };
});

import TenantDetailPage from '../page';

const render = async (slug: string) =>
  renderToStaticMarkup(await TenantDetailPage({ params: Promise.resolve({ slug }) }));

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.PULSE_TENANT_LINKS;
  state.user = null;
  state.loads = [];
  state.found = true;
  state.humanState = null;
  state.humanToken = 'eyJ.human';
});

describe('/fleet/<slug> gate', () => {
  it('is under the hub prefix: spokes 404 it in the middleware', () => {
    expect(isGatedPath('/fleet/brightwire', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/fleet/brightwire', { PULSE_MODE: 'hub' })).toBe(false);
  });

  it('404s on a spoke even if the middleware were bypassed', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    await expect(render('brightwire')).rejects.toThrow('NOT_FOUND');
    expect(state.loads).toEqual([]);
  });

  it('404s any slug outside the Control API slug regex, before any read', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    for (const slug of [
      'Brightwire',
      'a',
      '-x-',
      'bad_slug',
      'x'.repeat(33),
      '..',
      'brightwire%2F..',
      'brightwire-',
    ]) {
      await expect(render(slug)).rejects.toThrow('NOT_FOUND');
    }
    expect(state.loads).toEqual([]);
  });

  it('redirects a signed-out user to sign-in, back to the tenant page', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render('brightwire')).rejects.toThrow(
      'REDIRECT /auth/signin?callbackUrl=%2Ffleet%2Fbrightwire',
    );
  });

  it('needs the viewer role', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'x', roles: [] };
    const html = await render('brightwire');
    expect(html).toContain('role="alert"');
    expect(state.loads).toEqual([]);
  });

  it('404s an unknown tenant', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.found = false;
    await expect(render('ghost-tenant')).rejects.toThrow('NOT_FOUND');
  });

  it('renders the detail for a viewer, each section degrading on its own', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const html = await render('brightwire');
    expect(html).toContain('Brightwire (brightwire)');
    expect(html).toContain('href="/fleet"');
    expect(html).toContain('Argo: Not available right now: test.');
    expect(html).toContain('Pods: Not available right now: test.');
    expect(state.loads).toEqual([{ slug: 'brightwire', humanToken: 'eyJ.human' }]);
    // Model sign-ins section: hub admins only (the Control API serves no one else), no account email.
    expect(html).toContain('aria-label="Model sign-ins"');
    expect(html).toContain('Model sign-ins are visible to hub admins only.');
    expect(html).not.toContain('ChatGPT (OpenAI)');
    expect(html).not.toContain('ops@brightwire.example');
    expect(html).not.toContain('>Sign in</button>');
    expect(html).not.toContain('>Actions</th>');
  });

  it('links the tenant Pulse, boards and threads from PULSE_TENANT_LINKS (HP16.1)', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect(await render('brightwire')).toContain('The tenant Pulse address is not set up yet');
    process.env.PULSE_TENANT_LINKS = JSON.stringify({
      pulse: 'https://{slug}-pulse.axle.example',
      boards: 'https://{slug}-boards.axle.example',
      threads: 'https://{slug}-threads.axle.example',
    });
    const html = await render('brightwire');
    expect(html).toContain('href="https://brightwire-pulse.axle.example"');
    expect(html).toContain('href="https://brightwire-boards.axle.example"');
    expect(html).toContain('href="https://brightwire-threads.axle.example"');
    expect(html).not.toContain('not set up yet (ask the hub admin)');
  });

  it('Run diagnostic (HP18): a plain hint for a viewer, the action for a hub admin', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const viewer = await render('brightwire');
    expect(viewer).toContain('aria-label="Diagnostic"');
    expect(viewer).toContain('Running a diagnostic is for hub admins.');
    expect(viewer).not.toContain('>Run diagnostic</button>');
    state.user = { id: 'c', roles: ['pulse-admin'] };
    const admin = await render('brightwire');
    expect(admin).toContain('>Run diagnostic</button>');
    expect(admin).not.toMatch(/<button[^>]*disabled=""[^>]*>Run diagnostic/);
  });

  it('gives a hub admin the account email and the sign-in actions in the Model sign-ins section', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    const html = await render('brightwire');
    expect(html).toContain('ChatGPT (OpenAI)');
    expect(html).toContain('ops@brightwire.example');
    expect(html).toContain('>Sign in</button>');
    expect(html).toContain('>Sign out</button>');
    expect(html).toContain('>Refresh</button>');
  });

  it('redirects on reauth without loading tenant state, and shows banner for none', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanState = 'reauth';
    state.humanToken = null;
    await expect(render('sample-spoke')).rejects.toThrow(
      'REDIRECT /auth/signin?callbackUrl=%2Ffleet%2Fsample-spoke',
    );
    expect(state.loads).toEqual([]);

    state.humanState = 'none';
    const html = await render('sample-spoke');
    const noticeMatch = html.match(/<div[^>]*role="status"[^>]*>[\s\S]*?<\/div>/);
    expect(noticeMatch?.[0]).toContain(
      'Your hub sign-in has expired: sign in again to connect or change subscriptions.',
    );
    expect(noticeMatch?.[0]).toContain('href="/auth/signin?callbackUrl=%2Ffleet%2Fsample-spoke"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Sign in<\/button>/);
  });
});
