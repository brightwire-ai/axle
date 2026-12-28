/**
 * /fleet: hub only, viewer role; Open Pulse links are shown to hub admins only (#2165).
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FleetStatus } from '@/lib/hub/fleet';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  fleet: null as null | FleetStatus,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => {
    const admin = Boolean(state.user?.roles.includes('pulse-admin'));
    return { viewer: true, admin, humanState: admin ? 'active' : 'none', humanToken: 'eyJ.human' };
  },
}));
vi.mock('@/lib/hub/fleet', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/fleet')>();
  return {
    ...real,
    loadFleet: async () => ({
      source: 'status',
      status:
        state.fleet ??
        ({
          generatedAt: '2026-10-06T12:00:00Z',
          pins: { sha: 'abc', chart: '0.5.0' },
          tenants: [
            {
              slug: 'alpha-spoke',
              profile: 'standard',
              status: 'active',
              pulseUrl: 'https://alpha-spoke-pulse.example.test',
              pulseEnabled: true,
            },
            {
              slug: 'beta-spoke',
              profile: 'lite',
              status: 'active',
              pulseUrl: null,
              pulseEnabled: false,
            },
          ],
          hub: [],
          unavailable: {},
        } satisfies FleetStatus),
    }),
  };
});

import FleetPage from '../page';

const savedMode = process.env.PULSE_MODE;
const savedLinks = process.env.PULSE_TENANT_LINKS;

afterEach(() => {
  state.user = null;
  state.fleet = null;
  if (savedMode === undefined) delete process.env.PULSE_MODE;
  else process.env.PULSE_MODE = savedMode;
  if (savedLinks === undefined) delete process.env.PULSE_TENANT_LINKS;
  else process.env.PULSE_TENANT_LINKS = savedLinks;
});

async function render() {
  return renderToStaticMarkup(await FleetPage());
}

describe('/fleet page (#2165)', () => {
  it('shows spoke Open Pulse links to hub admins only, never to viewers, and omits disabled Pulse spokes', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.PULSE_TENANT_LINKS = JSON.stringify({
      pulse: 'https://{slug}-pulse.example.test',
    });

    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const viewerHtml = await render();
    expect(viewerHtml).not.toContain('Open Pulse');
    expect(viewerHtml).not.toContain('alpha-spoke-pulse.example.test');

    state.user = { id: 'a', roles: ['pulse-admin'] };
    const adminHtml = await render();
    expect(adminHtml).toMatch(
      /<a [^>]*href="https:\/\/alpha-spoke-pulse\.example\.test"[^>]*>Open Pulse<\/a>/,
    );
    expect(adminHtml).not.toContain('beta-spoke-pulse.example.test');
  });

  it('omits Open Pulse links for hub admins when both registration pulseUrl and PULSE_TENANT_LINKS are unset', async () => {
    process.env.PULSE_MODE = 'hub';
    delete process.env.PULSE_TENANT_LINKS;
    state.fleet = {
      generatedAt: '2026-10-06T12:00:00Z',
      pins: { sha: 'abc', chart: '0.5.0' },
      tenants: [
        {
          slug: 'alpha-spoke',
          profile: 'standard',
          status: 'active',
        },
      ],
      hub: [],
      unavailable: {},
    };
    state.user = { id: 'a', roles: ['pulse-admin'] };
    const html = await render();
    expect(html).not.toContain('Open Pulse');
  });
});
