/**
 * /admin/hub-admin-assistant page gate & rendering tests (#2405):
 * hub mode only (404 on spokes), redirect when signed out, hub-admin only,
 * displays effective mode + both behavior explanations + permissions guardrail note.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_MODE_OFF_EXPLANATION,
  AUTO_MODE_ON_EXPLANATION,
  AUTO_MODE_PERMISSIONS_NOTE,
  type HubAssistantSettings,
} from '@/lib/hub/assistant-settings';
import type { HubResult } from '@/lib/hub/control-api';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; groups?: string[] },
  humanToken: null as string | null,
  humanState: 'none' as 'active' | 'reauth' | 'none',
  result: {
    ok: true,
    data: {
      deploymentId: 'hub-dep-1',
      needsAdminAutoMode: false,
      effectiveMode: 'off',
      configured: false,
      source: 'default',
      defaultMode: 'off',
      updatedBy: null,
      updatedAt: null,
      behavior: {
        off: 'Surface the decision to the admin and wait for explicit approval. Entering Needs Admin alone never triggers an assistant response or disposition.',
        on: 'The assistant reviews evidence, responds to routine items within its existing authority, records the outcome on the relevant ticket or card, and tells the admin what it did. If evidence or authority is missing, leave the item pending and identify the decision needed.',
        permissionsNote:
          'Toggling Auto mode grants no additional permissions. Protected actions, tenant exclusions, and human-only approval rules remain enforced server-side.',
      },
    },
  } as HubResult<HubAssistantSettings>,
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
    admin: true,
    humanState: state.humanState,
    humanToken: state.humanToken,
  }),
}));
vi.mock('@/lib/hub/assistant-settings', async (orig) => {
  const real = await orig<typeof import('@/lib/hub/assistant-settings')>();
  return {
    ...real,
    loadAssistantSettings: async (opts: { humanToken?: string } = {}) => {
      state.loads.push(opts);
      return state.result;
    },
  };
});

import HubAdminAssistantPage from '../page';

afterEach(() => {
  delete process.env.PULSE_MODE;
  state.user = null;
  state.humanToken = null;
  state.humanState = 'none';
  state.loads = [];
  state.result = {
    ok: true,
    data: {
      deploymentId: 'hub-dep-1',
      needsAdminAutoMode: false,
      effectiveMode: 'off',
      configured: false,
      source: 'default',
      defaultMode: 'off',
      updatedBy: null,
      updatedAt: null,
      behavior: {
        off: AUTO_MODE_OFF_EXPLANATION,
        on: AUTO_MODE_ON_EXPLANATION,
        permissionsNote: AUTO_MODE_PERMISSIONS_NOTE,
      },
    },
  };
});

describe('/admin/hub-admin-assistant', () => {
  it('404s on spokes without reading settings', async () => {
    process.env.PULSE_MODE = 'spoke';
    state.user = { id: 'a', roles: ['pulse-admin'] };
    await expect(HubAdminAssistantPage()).rejects.toThrow('NOT_FOUND');
    expect(state.loads).toEqual([]);
  });

  it('redirects signed-out users to sign-in with callbackUrl', async () => {
    process.env.PULSE_MODE = 'hub';
    await expect(HubAdminAssistantPage()).rejects.toThrow(
      'REDIRECT /auth/signin?callbackUrl=%2Fadmin%2Fhub-admin-assistant',
    );
  });

  it('blocks non-admin viewers without reading Control API', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const html = renderToStaticMarkup(await HubAdminAssistantPage());
    expect(html).toContain('role="alert"');
    expect(html).toContain('This page is for hub admins');
    expect(state.loads).toEqual([]);
  });

  it('renders effective mode, both behavior explanations before saving, and permissions guardrail note for hub admins', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'], groups: ['hub-admins'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    const html = renderToStaticMarkup(await HubAdminAssistantPage());
    expect(html).toContain('Hub Admin Assistant');
    expect(html).toContain('Auto mode: Off (default)');
    expect(html).toContain('Auto mode off (default)');
    expect(html).toContain('Auto mode on');
    expect(html).toContain('never triggers an assistant response or disposition');
    expect(html).toContain('responds to routine items within its existing authority');
    expect(html).toContain('grants no additional permissions');
    expect(html).toContain('href="/admin"');
    expect(html).toContain('href="/assistant"');
    expect(state.loads).toEqual([{ humanToken: 'eyJh.human.sig' }]);
  });

  it('reflects persisted Auto mode On state on reload', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'], groups: ['hub-admins'] };
    state.humanToken = 'eyJh.human.sig';
    state.humanState = 'active';
    state.result = {
      ok: true,
      data: {
        deploymentId: 'hub-dep-1',
        needsAdminAutoMode: true,
        effectiveMode: 'on',
        configured: true,
        source: 'stored',
        defaultMode: 'off',
        updatedBy: 'human:admin@example.test via pulse',
        updatedAt: '2026-12-20T00:05:00.000Z',
        behavior: {
          off: AUTO_MODE_OFF_EXPLANATION,
          on: AUTO_MODE_ON_EXPLANATION,
          permissionsNote: AUTO_MODE_PERMISSIONS_NOTE,
        },
      },
    };
    const html = renderToStaticMarkup(await HubAdminAssistantPage());
    expect(html).toContain('Auto mode: On');
    expect(html).toContain('human:admin@example.test via pulse');
    expect(html).toContain('2026-12-20T00:05:00.000Z');
  });

  it('skips Control API call and renders a clickable sign-in link when human sign-in needs reauth', async () => {
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'c', roles: ['pulse-admin'], groups: ['hub-admins'] };
    state.humanToken = null;
    state.humanState = 'reauth';
    const html = renderToStaticMarkup(await HubAdminAssistantPage());
    expect(html).toContain('Your hub sign-in has expired');
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fadmin%2Fhub-admin-assistant"');
    expect(state.loads).toEqual([]);
  });
});
