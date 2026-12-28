/**
 * /admin/secrets (PULSE-SECRETS): hub mode only, Pulse admin role only, read as the admin, names and metadata only.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { json } from '@/lib/hub/__tests__/fixtures';
import { LEAK_MARKERS, SECRETS_ANSWER } from '@/lib/hub/__tests__/secrets-fixtures';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
  humanState: 'none' as 'active' | 'reauth' | 'none',
  calls: [] as { path: string; bearer: string }[],
  answer: null as null | (() => Response),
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
}));

import HubSecretsPage from '../page';

const render = async (sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await HubSecretsPage({ searchParams: Promise.resolve(sp) }));

function stubFetch() {
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    state.calls.push({
      path: u.pathname + u.search,
      bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      ),
    });
    return (state.answer ?? (() => json(SECRETS_ANSWER)))();
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  state.user = null;
  state.humanToken = null;
  state.humanState = 'none';
  state.calls = [];
  state.answer = null;
});

describe('/admin/secrets', () => {
  it('is not found outside hub mode', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    await expect(render()).rejects.toThrow('NOT_FOUND');
  });
  it('redirects a signed-out user back here after sign-in', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fadmin%2Fsecrets');
  });
  it('tells a viewer the page is for hub admins, and reads nothing', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.humanToken = 'eyJh.viewer.sig';
    const html = await render();
    expect(html).toContain('role="alert"');
    expect(html).toContain('This page is for hub admins');
    expect(html).not.toContain('platform--hub-agents');
    expect(state.calls).toEqual([]);
  });
  it('renders names and metadata for an admin, read as the admin, and nothing that looks like a value', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = await render({ prefix: 'platform', q: 'TOKEN' });
    expect(state.calls).toEqual([
      { path: '/api/secrets?view=metadata&prefix=platform--&q=TOKEN', bearer: 'eyJh.human.sig' },
    ]);
    expect(html).toContain('<h1 class="text-3xl font-bold text-brand-purple">Secrets</h1>');
    expect(html).toContain('Secret values are never read or shown here');
    for (const col of [
      'Name',
      'Scope',
      'Tenant',
      'Labels',
      'Versions',
      'Latest version',
      'Created',
      'Last rotated',
    ])
      expect(html).toContain(`>${col}</th>`);
    expect(html).toContain('platform--hub-agents--CONTROL_API_TOKEN_X');
    expect(html).toContain('int--serpapi--acme--SERPAPI_API_KEY');
    expect(html).toContain('Tenant (integration: serpapi)');
    expect(html).toContain('managed-by: control-api');
    expect(html).toContain('None yet');
    expect(html).toContain('data-label="Last rotated"');
    for (const m of LEAK_MARKERS) expect(html).not.toContain(m);
    expect(html).not.toMatch(/owner-note|annotation|payload/i);
    expect(html).not.toContain('axh_pulse_service');
    expect(html).not.toContain('eyJh.human.sig');
  });
  it("reads nothing when the admin's sign-in lapsed, and says so in plain words", async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanState = 'reauth';
    const html = await render({ tenant: '../etc' });
    expect(state.calls).toEqual([]);
    expect(html).toContain('Your hub sign-in has expired');
    expect(html).toContain('The tenant was ignored');
    expect(html).toContain('Sign in again: this runs as you');
  });
  it('shows a refused read as a plain notice, technical text only in the details', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.answer = () => json({ error: 'human principal not accepted on this route' }, 403);
    const html = await render();
    expect(html).toContain('Secrets: The hub refused this for your account.');
  });
});
