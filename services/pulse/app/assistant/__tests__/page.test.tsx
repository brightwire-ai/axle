/**
 * /assistant (Hub Admin Assistant, HAA phase 4d): hub mode only (404 on spokes), Keycloak hub-realm
 * hub-admins role required (non-admin viewers receive ADMIN_REQUIRED without reading Control API),
 * and tokens stay strictly on the server.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HubAssistantModel } from '@/lib/hub/assistant';

const SECRET_HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.SUPER_SECRET_HUMAN_TOKEN.sig';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
  humanState: 'none' as 'active' | 'reauth' | 'retry' | 'none',
  chatUrl: 'https://hub-chat.example.test' as string | undefined,
  loads: [] as { humanToken?: string }[],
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
    admin: Boolean(state.user?.roles.includes('pulse-admin')),
    humanState: state.humanState,
    humanToken: state.humanToken,
  }),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: {
      slug: 'hub',
      displayName: 'Hub',
      profile: 'hub',
      publicUrl: 'https://hub-pulse.example.test',
    },
    modules: ['fleet', 'hub-admin'],
    features: {},
    controlApi: { tokenPresent: true },
  }),
}));
vi.mock('@/lib/hub/approvals', () => ({
  loadApprovals: async () => ({ approvals: [], notice: null }),
}));
vi.mock('@/lib/hub/assistant', () => ({
  loadHubAssistant: async (opts: { humanToken?: string }): Promise<HubAssistantModel> => {
    state.loads.push({ humanToken: opts.humanToken });
    return {
      hubSlug: 'hub',
      modelAuthReportedAt: '2026-12-08T14:55:00.000Z',
      modelAuthStale: false,
      modelAuthNotice: null,
      status: {
        ok: true,
        data: {
          enabled: true,
          availability: 'online',
          reportedAt: '2026-12-08T14:59:00.000Z',
          failoverOrder: ['cursor', 'claude', 'codex'],
          defaultModels: { cursor: 'composer-2' },
          responders: [
            {
              name: 'hub-vm',
              routeType: 'queue',
              status: 'online',
              activeClaims: 0,
              reportedAt: '2026-12-08T14:58:50.000Z',
              cooldownUntil: null,
              kinds: ['turn'],
            },
          ],
          turns: [],
          subscriptions: [],
        },
      },
      subscriptions: [
        {
          id: 'cursor',
          label: 'Cursor Agent',
          status: 'connected',
          defaultModel: 'composer-2',
          cooldownUntil: null,
          accountEmail: null,
          quota: null,
          message: 'Connected via token-safe OAuth.',
        },
        {
          id: 'claude',
          label: 'Claude Code',
          status: 'auth-missing',
          defaultModel: null,
          cooldownUntil: null,
          accountEmail: null,
          quota: null,
          message: 'Not signed in.',
        },
        {
          id: 'codex',
          label: 'OpenAI Codex',
          status: 'connected',
          defaultModel: 'gpt-5.4',
          cooldownUntil: null,
          accountEmail: 'ops@example.test',
          quota: 'Plus · 5h 12%',
          message: 'Connected via token-safe OAuth.',
        },
      ],
    };
  },
}));

import HubAssistantPage from '../page';

const render = async () => renderToStaticMarkup(await HubAssistantPage());

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CHAT_URL;
  state.user = null;
  state.humanToken = null;
  state.humanState = 'none';
  state.chatUrl = 'https://hub-chat.example.test';
  state.loads = [];
});

describe('/assistant page gate and rendering', () => {
  it('returns 404 (notFound) in spoke mode without reading Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'admin', roles: ['pulse-admin'] };
    await expect(render()).rejects.toThrow('NOT_FOUND');
    expect(state.loads).toEqual([]);
  });

  it('redirects a signed-out user to /auth/signin with callbackUrl=/assistant', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(render()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fassistant');
    expect(state.loads).toEqual([]);
  });

  it('refuses a non-admin viewer with the standard ADMIN_REQUIRED message and loads nothing', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    const html = await render();
    expect(html).toContain('role="alert"');
    expect(html).toContain('This page is for hub admins');
    expect(html).toContain('title="Hub realm group `hub-admins`."');
    expect(html).not.toContain('<iframe');
    expect(html).not.toContain('AI Model Subscriptions');
    expect(state.loads).toEqual([]);
  });

  it('renders full-screen launch button without iframe, prefers ASSISTANT_CHAT_URL, links to Admin and /models#hub-assistant, and never leaks tokens', async () => {
    process.env.PULSE_MODE = 'hub';
    process.env.CHAT_URL = 'https://threads.example.test';
    process.env.ASSISTANT_CHAT_URL = 'https://hub-chat.example.test';
    state.user = { id: 'admin', roles: ['pulse-admin'] };
    state.humanToken = SECRET_HUMAN_TOKEN;
    state.humanState = 'active';
    const html = await render();

    expect(html).toContain('Hub Admin Assistant');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('href="https://hub-chat.example.test/"');
    expect(html).toContain('Open full screen');
    expect(html).toContain('href="/admin"');
    expect(html).toContain('online');
    expect(html).toContain('Responders &amp; Queue');
    expect(html).toContain('hub-vm');
    expect(html).toContain('AI Model Subscriptions');
    expect(html).toContain('Cursor Agent');
    expect(html).toContain('composer-2');
    expect(html).toContain('Claude Code');
    expect(html).toContain('OpenAI Codex');
    expect(html).toContain('href="/models#hub-assistant"');
    expect(html).toContain('Manage subscriptions, models &amp; failover →');
    // Server read used humanToken, and it must never leak into rendered HTML.
    expect(state.loads).toEqual([{ humanToken: SECRET_HUMAN_TOKEN }]);
    expect(html).not.toContain(SECRET_HUMAN_TOKEN);
    delete process.env.ASSISTANT_CHAT_URL;
  });

  it('shows unconfigured fallback when CHAT_URL is absent', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'admin', roles: ['pulse-admin'] };
    state.humanToken = SECRET_HUMAN_TOKEN;
    state.humanState = 'active';
    const html = await render();

    expect(html).not.toContain('<iframe');
    expect(html).toContain('Hub Open WebUI is not configured yet');
    expect(html).toContain('Responders &amp; Queue');
    expect(html).toContain('AI Model Subscriptions');
  });
});
