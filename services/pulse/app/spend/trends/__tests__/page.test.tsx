/** Legacy /spend/trends route: gated to hub viewers and redirects to /model-usage/trends. */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isGatedPath } from '@/lib/modules';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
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

import SpendTrendsRedirectPage from '../page';

const render = async () => renderToStaticMarkup(await SpendTrendsRedirectPage());

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.user = null;
});

describe('/spend/trends legacy redirect gate', () => {
  it('is under the hub prefix', () => {
    expect(isGatedPath('/spend/trends', { PULSE_MODE: 'spoke' })).toBe(true);
    expect(isGatedPath('/spend/trends', { PULSE_MODE: 'hub' })).toBe(false);
  });
  it('404s on a spoke', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'c', roles: ['pulse-admin'] };
    await expect(render()).rejects.toThrow('NOT_FOUND');
  });
  it('redirects a signed-out user back to the page', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fspend%2Ftrends');
  });
  it('needs the viewer role before redirecting', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'x', roles: [] };
    expect(await render()).toContain('role="alert"');
  });
  it('redirects hub viewers to /model-usage/trends', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    await expect(render()).rejects.toThrow('REDIRECT /model-usage/trends');
  });
});
