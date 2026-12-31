/**
 * Unified `/models` page: renders grouped `#hub-assistant`, `#hub`, and `#spokes` sections using
 * the shared `<ModelAuthView />`, enforces strict viewer gating (`includeEmail: caller.admin`,
 * zero actions for viewers, zero emails, zero tokens sent to client).
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UnifiedModelsPageData } from '@/lib/hub/model-auth';

const SECRET_HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.MODELS_PAGE_SECRET_TOKEN.sig';

const state = vi.hoisted(() => ({
  viewer: true,
  admin: true,
  humanToken: null as string | null,
  humanState: 'active' as 'active' | 'reauth' | 'retry' | 'none',
  loads: [] as { includeEmail: boolean; humanToken?: string }[],
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));
vi.mock('@/lib/hub/gate', () => ({
  hubViewer: async () => state.viewer,
  redirectExpiredHubSession: async (path: string) => {
    throw new Error(`REDIRECT /auth/signin?callbackUrl=${encodeURIComponent(path)}`);
  },
  VIEWER_REQUIRED: 'Viewer role required.',
}));
vi.mock('@/lib/hub/human-token', () => ({
  hubCaller: async () => ({
    viewer: state.viewer,
    admin: state.admin,
    humanState: state.humanState,
    humanToken: state.humanToken,
  }),
}));
vi.mock('@/lib/hub/model-auth', () => ({
  loadUnifiedModels: async (opts: {
    includeEmail: boolean;
    humanToken?: string;
  }): Promise<UnifiedModelsPageData> => {
    state.loads.push({ includeEmail: opts.includeEmail, humanToken: opts.humanToken });
    if (!opts.includeEmail || !opts.humanToken) {
      return {
        error: {
          ok: false,
          status: 403,
          notice: 'Model sign-ins are visible to hub admins only.',
        },
        assistantRows: [],
        assistantFailoverOrder: ['cursor', 'claude', 'codex'],
        hubFailoverOrder: ['xai', 'openai'],
        hubChain: ['xai/grok-4.7', 'openai/gpt-5.6-sol', 'litellm/default'],
        hubRows: [],
        spokeRows: [],
        hubSlug: 'hub',
      };
    }
    return {
      error: null,
      hubSlug: 'hub',
      assistantFailoverOrder: ['claude', 'cursor', 'codex'],
      assistantRows: [
        {
          key: 'hub-assistant/claude',
          slug: 'hub-assistant',
          provider: 'claude',
          providerLabel: 'Claude Code',
          kind: 'claude',
          agents: ['main'],
          state: 'ok',
          expiresAt: null,
          cooldownUntil: null,
          quota: null,
          accountEmail: 'ops@example.test',
          reportedAt: '2026-12-08T15:00:00.000Z',
          reportedAgeMin: 1,
          stale: false,
        },
        {
          key: 'hub-assistant/cursor',
          slug: 'hub-assistant',
          provider: 'cursor',
          providerLabel: 'Cursor Agent',
          kind: 'cursor',
          agents: ['main'],
          state: 'cooldown',
          expiresAt: null,
          cooldownUntil: '2026-12-08T16:00:00.000Z',
          quota: null,
          accountEmail: null,
          reportedAt: '2026-12-08T15:00:00.000Z',
          reportedAgeMin: 1,
          stale: false,
        },
        {
          key: 'hub-assistant/codex',
          slug: 'hub-assistant',
          provider: 'codex',
          providerLabel: 'OpenAI Codex',
          kind: 'openai',
          agents: ['main'],
          state: 'signin-required',
          expiresAt: null,
          cooldownUntil: null,
          quota: null,
          accountEmail: null,
          reportedAt: '2026-12-08T15:00:00.000Z',
          reportedAgeMin: 1,
          stale: false,
        },
      ],
      hubFailoverOrder: ['xai', 'openai'],
      hubChain: ['xai/grok-4.7', 'openai/gpt-5.6-sol', 'litellm/default'],
      hubRows: [
        {
          key: 'hub/openai-codex',
          slug: 'hub',
          provider: 'openai-codex',
          providerLabel: 'ChatGPT (OpenAI)',
          kind: 'openai',
          agents: ['main'],
          state: 'ok',
          expiresAt: null,
          cooldownUntil: null,
          quota: 'Pro',
          accountEmail: 'hub@example.test',
          reportedAt: '2026-12-08T15:00:00.000Z',
          reportedAgeMin: 1,
          stale: false,
        },
      ],
      spokeRows: [
        {
          key: 'sample-spoke/xai',
          slug: 'sample-spoke',
          provider: 'xai',
          providerLabel: 'SuperGrok (xAI)',
          kind: 'xai',
          agents: ['main'],
          state: 'ok',
          expiresAt: null,
          cooldownUntil: null,
          quota: null,
          accountEmail: 'spoke@example.test',
          reportedAt: '2026-12-08T15:00:00.000Z',
          reportedAgeMin: 1,
          stale: false,
        },
      ],
      spokeGroups: [
        {
          slug: 'sample-spoke',
          rows: [
            {
              key: 'sample-spoke/xai',
              slug: 'sample-spoke',
              provider: 'xai',
              providerLabel: 'SuperGrok (xAI)',
              kind: 'xai',
              agents: ['main'],
              state: 'ok',
              expiresAt: null,
              cooldownUntil: null,
              quota: null,
              accountEmail: 'spoke@example.test',
              reportedAt: '2026-12-08T15:00:00.000Z',
              reportedAgeMin: 1,
              stale: false,
            },
          ],
          failoverOrder: ['xai', 'openai'],
          chain: ['xai/grok-4.7', 'litellm/default'],
        },
        {
          slug: 'unpaired-spoke',
          rows: [
            {
              key: 'unpaired-spoke/xai',
              slug: 'unpaired-spoke',
              provider: 'xai',
              providerLabel: 'SuperGrok (xAI)',
              kind: 'xai',
              agents: ['main'],
              state: 'unknown',
              expiresAt: null,
              cooldownUntil: null,
              quota: null,
              accountEmail: null,
              reportedAt: null,
              reportedAgeMin: null,
              stale: false,
              notConnected: true,
              availability: {
                kind: 'sidecar-too-old',
                reason: 'Sidecar too old / no capabilities report (no status report received yet).',
              },
            },
          ],
          failoverOrder: ['xai', 'openai'],
          chain: ['litellm/default'],
        },
      ],
    };
  },
}));

import ModelsPage from '../page';

afterEach(() => {
  state.viewer = true;
  state.admin = true;
  state.humanToken = null;
  state.humanState = 'active';
  state.loads = [];
});

describe('/models unified page', () => {
  it('renders #hub-assistant, #hub, and #spokes sections for hub admins with failover controls and never leaks tokens', async () => {
    state.humanToken = SECRET_HUMAN_TOKEN;
    const html = renderToStaticMarkup(await ModelsPage());

    expect(html).toContain('id="hub-assistant"');
    expect(html).toContain('id="hub"');
    expect(html).toContain('id="spokes"');
    expect(html).toContain('Hub Admin Assistant');
    expect(html).toContain('Google Antigravity');
    expect(html).toContain('Hub Agents');
    expect(html).toContain('Spokes');
    expect(html).toContain('data-spoke-gateway="unpaired-spoke"');
    expect(html).toContain('Sidecar too old / no capabilities report');
    expect(html).toContain('hub credentials are never copied');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Cursor Agent');
    expect(html).toContain('OpenAI Codex');
    expect(html).toContain('ChatGPT (OpenAI)');
    expect(html).toContain('SuperGrok (xAI)');
    expect(html).toContain('Save failover order');
    expect(html).toContain('LiteLLM (final fallback)');
    expect(html).toContain('Live fallback sequence:');
    expect(html).toContain('xai/grok-4.7');
    expect(html).toContain('openai/gpt-5.6-sol');
    expect(html).toContain('litellm/default');
    expect(html).toContain('Clear cooldown');
    expect(html).toContain('ops@example.test');
    expect(state.loads).toEqual([{ includeEmail: true, humanToken: SECRET_HUMAN_TOKEN }]);
    expect(html).not.toContain(SECRET_HUMAN_TOKEN);
  });

  it('enforces strict viewer gating: includeEmail false, zero action buttons, zero emails, zero tokens', async () => {
    state.admin = false;
    state.humanToken = null;
    state.humanState = 'none';
    const html = renderToStaticMarkup(await ModelsPage());

    expect(html).toContain('Model sign-ins are visible to hub admins only.');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('ops@example.test');
    expect(html).not.toContain('Save failover order');
    expect(state.loads).toEqual([{ includeEmail: false, humanToken: undefined }]);
  });

  it('redirects an admin whose hub sign-in expired (reauth) without loading Control API state, and shows banner for none', async () => {
    state.admin = true;
    state.humanToken = null;
    state.humanState = 'reauth';
    await expect(ModelsPage()).rejects.toThrow('REDIRECT /auth/signin?callbackUrl=%2Fmodels');
    expect(state.loads).toEqual([]);

    state.humanState = 'none';
    const html = renderToStaticMarkup(await ModelsPage());
    expect(html).toContain(
      'Your hub sign-in has expired: sign in again to connect or change subscriptions',
    );
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fmodels"');
  });
});
