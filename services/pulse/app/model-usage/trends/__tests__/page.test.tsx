/** /model-usage/trends: hub only, viewer or admin, reads as the caller (human token when there is one). */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isGatedPath } from '@/lib/modules';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  loads: [] as unknown[],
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
  hubReadOptions: async () =>
    state.user?.roles.includes('pulse-admin') ? { humanToken: 'eyJ.human' } : {},
}));
vi.mock('@/lib/hub/spend-trends', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/spend-trends')>();
  const { FLEET_SPEND_30D, NOW, spendRows30d } = await import('@/lib/hub/__tests__/fixtures');
  return {
    ...real,
    loadSpendTrends: async (opts: unknown) => {
      state.loads.push(opts);
      return {
        trends: {
          ok: true,
          data: real.buildTrends(
            FLEET_SPEND_30D as never,
            // biome-ignore lint/style/noNonNullAssertion: test fixture
            real.parseSpendRows(spendRows30d())!,
            NOW,
          ),
        },
      };
    },
  };
});

import ModelUsageTrendsPage from '../page';

const render = async () => renderToStaticMarkup(await ModelUsageTrendsPage());

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.user = null;
  state.loads = [];
});

describe('/model-usage/trends gate', () => {
  it('is gated on a spoke and open on a hub', () => {
    expect(isGatedPath('/model-usage/trends', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/model-usage/trends', { PULSE_MODE: 'hub' })).toBe(false);
    expect(isGatedPath('/model-usage/budgets', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/model-usage/budgets', { PULSE_MODE: 'hub' })).toBe(false);
    expect(isGatedPath('/model-usage', { PULSE_MODE: 'spoke' })).toBe(false);
  });
  it('404s on a spoke', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(state.loads).toEqual([]);
  });
  it('redirects a signed-out user back to the page', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render()).rejects.toThrow(
      'REDIRECT /auth/signin?callbackUrl=%2Fmodel-usage%2Ftrends',
    );
  });
  it('needs the viewer role; nothing is read without it', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'x', roles: [] };
    expect(await render()).toContain('role="alert"');
    expect(state.loads).toEqual([]);
  });
  it('renders for a viewer with the service token and for an admin as themself', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const viewer = await render();
    expect(viewer).toContain('Model usage');
    expect(viewer).toContain('data-chart="fleet-daily"');
    state.user = { id: 'c', roles: ['pulse-admin'] };
    const admin = await render();
    expect(admin).toContain('data-chart="hub-daily"');
    expect(state.loads).toEqual([{}, { humanToken: 'eyJ.human' }]);
    expect(admin).not.toContain('eyJ.human');
  });
});
