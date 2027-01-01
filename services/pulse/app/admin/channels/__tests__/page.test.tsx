/**
 * /admin/channels: hub mode only, Pulse admin role only, Teams targets read as the admin,
 * and read-only Mattermost/Slack status sections.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { json } from '@/lib/hub/__tests__/fixtures';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
  humanState: 'none' as 'active' | 'reauth' | 'none',
  features: { integrations: true } as Record<string, boolean>,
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
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { slug: 'hub', displayName: 'Hub', profile: 'hub' },
    modules: ['hub-admin'],
    features: state.features,
    controlApi: { tokenPresent: true },
  }),
}));

import HubChannelsPage from '../page';

const render = async () => renderToStaticMarkup(await HubChannelsPage());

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
    return (
      state.answer ??
      (() =>
        json([
          { slug: 'hub', displayName: 'Hub', profile: 'hub', status: 'active' },
          { slug: 'operations', displayName: 'Operations', profile: 'standard', status: 'active' },
          {
            slug: 'retired-spoke',
            displayName: 'Retired',
            profile: 'standard',
            status: 'decommissioned',
          },
        ]))
    )();
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  delete process.env.MATTERMOST_URL;
  delete process.env.SLACK_URL;
  state.user = null;
  state.humanToken = null;
  state.humanState = 'none';
  state.features = { integrations: true };
  state.calls = [];
  state.answer = null;
});

describe('/admin/channels', () => {
  it('is not found outside hub mode', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    await expect(render()).rejects.toThrow('NOT_FOUND');
  });

  it('redirects a signed-out user back here after sign-in', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fadmin%2Fchannels');
  });

  it('tells a viewer the page is for hub admins and reads nothing', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    state.humanToken = 'eyJh.viewer.sig';
    const html = await render();
    expect(html).toContain('role="alert"');
    expect(html).toContain('This page is for hub admins');
    expect(html).not.toContain('data-channel-section="teams"');
    expect(state.calls).toEqual([]);
  });

  it('renders Microsoft Teams, Mattermost, and Slack sections for an admin and reads tenants as the admin', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'a', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = await render();
    expect(state.calls).toEqual([{ path: '/api/tenants', bearer: 'eyJh.human.sig' }]);
    expect(html).toContain('<h1 class="text-3xl font-bold text-brand-purple">Channels</h1>');
    expect(html).toContain('href="/admin"');
    expect(html).toContain('Back to Admin');
    expect(html).toContain('data-channel-section="teams"');
    expect(html).toContain('data-teams-slug="hub"');
    expect(html).toContain('data-teams-slug="operations"');
    expect(html).not.toContain('data-teams-slug="retired-spoke"');
    expect(html).toContain('data-channel-section="mattermost"');
    expect(html).toContain('Mattermost is not configured for this hub yet.');
    expect(html).toContain('data-channel-section="slack"');
    expect(html).toContain('Slack is not configured for this hub yet.');
    expect(html).not.toContain('axh_pulse_service');
    expect(html).not.toContain('eyJh.human.sig');
  });

  it('surfaces the roster error notice while still rendering the hub Teams tile', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'a', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    state.answer = () => json({ error: 'boom' }, 503);
    const html = await render();
    expect(html).toContain('Could not list spoke Teams packages:');
    expect(html).toContain('data-teams-slug="hub"');
    expect(html).not.toContain('data-teams-slug="operations"');
  });

  it('skips Control API calls and shows Teams disabled notice when integrations feature is off', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.features = { integrations: false };
    state.user = { id: 'a', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = await render();
    expect(state.calls).toEqual([]);
    expect(html).toContain('data-channel-section="teams"');
    expect(html).toContain('integrations feature is turned off');
    expect(html).toContain('Mattermost is not configured for this hub yet.');
    expect(html).toContain('Slack is not configured for this hub yet.');
  });

  it('warns when the admin sign-in expired', async () => {
    process.env.PULSE_MODE = 'hub';
    stubFetch();
    state.user = { id: 'a', roles: ['pulse-admin'] };
    state.humanState = 'reauth';
    const html = await render();
    expect(html).toContain('Your hub sign-in has expired');
  });

  it('shows Mattermost as configured with its link when MATTERMOST_URL is set while Slack stays not configured', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.MATTERMOST_URL = 'https://mattermost.example.test';
    stubFetch();
    state.features = { integrations: false };
    state.user = { id: 'a', roles: ['pulse-admin'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = await render();
    expect(html).toContain('data-channel="mattermost"');
    expect(html).toContain('Mattermost is configured for this hub.');
    expect(html).toContain('href="https://mattermost.example.test/"');
    expect(html).toContain('Slack is not configured for this hub yet.');
  });
});
