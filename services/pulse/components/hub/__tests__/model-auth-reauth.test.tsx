// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

import { safeSignInPath } from '@/lib/hub/model-auth-gate';
import type { ModelAuthRow } from '@/lib/model-auth';
import { HubAssistantView } from '../assistant-view';
import { DefaultModelControl, ModelAuthView, modelAuthGate } from '../model-auth-view';
import { decisionGate, QueueView } from '../queue-view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  globalThis.fetch = originalFetch;
});

function mount(): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  return container;
}

const HAA_ROW: ModelAuthRow = {
  key: 'hub-assistant/codex',
  slug: 'hub-assistant',
  provider: 'codex',
  providerLabel: 'OpenAI Codex',
  kind: 'openai',
  agents: ['main'],
  state: 'cooldown',
  expiresAt: null,
  cooldownUntil: '2026-12-14T22:00:00.000Z',
  quota: null,
  accountEmail: 'ops@example.test',
  reportedAt: '2026-12-14T21:00:00.000Z',
  reportedAgeMin: 1,
  stale: false,
};

function makeAssistantProps(
  gate = modelAuthGate({ admin: true, humanState: 'active' }, '/assistant'),
) {
  return {
    initialModel: {
      hubSlug: 'hub',
      status: {
        ok: true as const,
        data: {
          enabled: true,
          availability: 'online' as const,
          failoverOrder: ['cursor' as const, 'claude' as const, 'codex' as const],
          defaultModels: {},
          reportedAt: '2026-12-14T21:00:00.000Z',
          subscriptions: [],
          responders: [],
          turns: [
            {
              id: 'turn-123456',
              postId: 'post-1',
              kind: 'mention',
              door: 'openwebui',
              rule: null,
              status: 'acked' as const,
              responder: 'hub-vm',
              createdAt: '2026-12-14T21:00:00.000Z',
              receivedAt: '2026-12-14T21:00:00.000Z',
              ackedAt: '2026-12-14T21:00:00.000Z',
              wakingUntil: null,
              replyState: null,
              closedReason: null,
              progress: null,
              stuck: true,
            },
          ],
        },
      },
      subscriptions: [],
      modelAuthReportedAt: null,
      modelAuthStale: false,
      modelAuthNotice: null,
    },
    chatUrl: null,
    gate,
  };
}

describe('safeSignInPath', () => {
  it('allows relative paths and rejects javascript:, protocol-relative, absolute, and control-char URLs', () => {
    expect(safeSignInPath('/auth/signin?callbackUrl=%2Fmodels')).toBe(
      '/auth/signin?callbackUrl=%2Fmodels',
    );
    expect(safeSignInPath('/auth/signin')).toBe('/auth/signin');
    expect(safeSignInPath('javascript:alert(1)')).toBeNull();
    expect(safeSignInPath('JAVASCRIPT:alert(1)')).toBeNull();
    expect(safeSignInPath('//evil.example/auth')).toBeNull();
    expect(safeSignInPath('/\\evil.example/auth')).toBeNull();
    expect(safeSignInPath('https://evil.example/auth')).toBeNull();
    expect(safeSignInPath('/auth/signin\r\nX-Injected: 1')).toBeNull();
    expect(safeSignInPath('/auth/signin\u0000')).toBeNull();
    expect(safeSignInPath('')).toBeNull();
    expect(safeSignInPath(null)).toBeNull();
    expect(safeSignInPath(undefined)).toBeNull();
  });
});

describe('Pulse re-auth handling (#2217)', () => {
  it('shows inline message and sign-in link when POST /api/hub/model-auth/[slug]/directives returns 401 reauth on Sign in', async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: 'Sign in again to Pulse to act as yourself.',
            reauth: true,
            signInPath: '/auth/signin?callbackUrl=%2Fmodels',
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const el = mount();

    await act(async () => {
      root?.render(
        createElement(ModelAuthView, {
          rows: { ok: true, data: [HAA_ROW] },
          gate: modelAuthGate({ admin: true, humanState: 'active' }),
          showTenant: false,
          showEmail: true,
          pickers: { 'hub-assistant/openai': null },
        }),
      );
    });

    const signInBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Sign in',
    );
    expect(signInBtn).toBeDefined();

    await act(async () => {
      signInBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/hub/model-auth/hub-assistant/directives',
      expect.objectContaining({ method: 'POST' }),
    );
    const alerts = Array.from(document.body.querySelectorAll('[role="alert"]'));
    const alert = alerts.find((a) =>
      a.textContent?.includes('Sign in again to Pulse to act as yourself.'),
    );
    expect(alert).toBeDefined();
    const link = alert?.querySelector('a[href="/auth/signin?callbackUrl=%2Fmodels"]');
    expect(link?.textContent).toContain('Sign in again');
  });

  it('shows inline message and sign-in link on Clear cooldown 401 reauth', async () => {
    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: 'Sign in again to Pulse to act as yourself.',
            reauth: true,
            signInPath: '/auth/signin?callbackUrl=%2Fmodels',
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ),
    ) as unknown as typeof fetch;

    const el = mount();

    await act(async () => {
      root?.render(
        createElement(ModelAuthView, {
          rows: { ok: true, data: [HAA_ROW] },
          gate: modelAuthGate({ admin: true, humanState: 'active' }),
          showTenant: false,
          showEmail: true,
          pickers: { 'hub-assistant/openai': null },
        }),
      );
    });

    const clearBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Clear cooldown',
    );
    expect(clearBtn).toBeDefined();

    await act(async () => {
      clearBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Sign in again to Pulse to act as yourself.');
    expect(alert?.querySelector('a[href="/auth/signin?callbackUrl=%2Fmodels"]')).not.toBeNull();
  });

  it('shows inline message and sign-in link on DefaultModelControl Save 401 reauth', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'Sign in again to Pulse to act as yourself.',
          reauth: true,
          signInPath: '/auth/signin?callbackUrl=%2Fmodels',
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const el = mount();

    await act(async () => {
      root?.render(
        createElement(DefaultModelControl, {
          slug: 'hub-assistant',
          family: 'openai',
          picker: {
            kind: 'openai',
            enabled: true,
            reason: null,
            current: 'gpt-5.4',
            options: [
              { id: 'gpt-5.4', current: true, submittable: true, reason: null },
              { id: 'o3', current: false, submittable: true, reason: null },
            ],
          },
        }),
      );
    });

    const select = el.querySelector('select');
    expect(select).not.toBeNull();
    await act(async () => {
      if (select) {
        select.value = 'o3';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    const saveBtn = Array.from(el.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Save',
    );
    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Sign in again to Pulse to act as yourself.');
    expect(alert?.querySelector('a[href="/auth/signin?callbackUrl=%2Fmodels"]')).not.toBeNull();
  });

  it('rejects unsafe signInPath values in ModelAuthView and DefaultModelControl', async () => {
    for (const badPath of ['javascript:alert(1)', '//evil.example/auth']) {
      globalThis.fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: 'Sign in again to Pulse to act as yourself.',
              reauth: true,
              signInPath: badPath,
            }),
            { status: 401, headers: { 'content-type': 'application/json' } },
          ),
        ),
      ) as unknown as typeof fetch;

      const el = mount();
      await act(async () => {
        root?.render(
          createElement(ModelAuthView, {
            rows: { ok: true, data: [HAA_ROW] },
            gate: modelAuthGate({ admin: true, humanState: 'active' }),
            showTenant: false,
            showEmail: true,
            pickers: { 'hub-assistant/openai': null },
          }),
        );
      });

      const signInBtn = Array.from(el.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Sign in',
      );
      await act(async () => {
        signInBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const dialogAlerts = Array.from(document.body.querySelectorAll('[role="alert"]'));
      const dialogAlert = dialogAlerts.find((a) =>
        a.textContent?.includes('Sign in again to Pulse to act as yourself.'),
      );
      expect(dialogAlert).toBeDefined();
      expect(dialogAlert?.querySelector('a')).toBeNull();

      const clearBtn = Array.from(el.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Clear cooldown',
      );
      await act(async () => {
        clearBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const alert = el.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Sign in again to Pulse to act as yourself.');
      expect(alert?.querySelector('a')).toBeNull();

      await act(async () => {
        root?.unmount();
      });
      root = null;
      container?.remove();
      container = null;
    }

    for (const badPath of ['javascript:alert(1)', '//evil.example/auth']) {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'Sign in again to Pulse to act as yourself.',
            reauth: true,
            signInPath: badPath,
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ) as unknown as typeof fetch;

      const el = mount();
      await act(async () => {
        root?.render(
          createElement(DefaultModelControl, {
            slug: 'hub-assistant',
            family: 'openai',
            picker: {
              kind: 'openai',
              enabled: true,
              reason: null,
              current: 'gpt-5.4',
              options: [
                { id: 'gpt-5.4', current: true, submittable: true, reason: null },
                { id: 'o3', current: false, submittable: true, reason: null },
              ],
            },
          }),
        );
      });

      const select = el.querySelector('select');
      await act(async () => {
        if (select) {
          select.value = 'o3';
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      const saveBtn = Array.from(el.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Save',
      );
      await act(async () => {
        saveBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const alert = el.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Sign in again to Pulse to act as yourself.');
      expect(alert?.querySelector('a')).toBeNull();

      await act(async () => {
        root?.unmount();
      });
      root = null;
      container?.remove();
      container = null;
    }
  });

  it('QueueView renders a top reauth banner with sign-in link when an admin needs reauth', () => {
    const html = renderToStaticMarkup(
      createElement(QueueView, {
        model: {
          now: Date.now(),
          needsHuman: { ok: true, data: [] },
          reviews: { ok: true, data: [] },
          runners: { ok: true, data: [] },
          breakglass: { ok: true, data: [] },
          tickets: {
            ok: true,
            data: {
              rows: [],
              metrics: { open: 0, oldestOpenHours: null, opened7d: 0, closed7d: 0, sample: 0 },
            },
          },
        },
        view: 'waiting',
        gate: decisionGate({ admin: true, humanState: 'reauth' }),
      }),
    );
    expect(html).toContain('your hub sign-in has expired');
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Fqueue"');
  });

  it('HubAssistantView shows sign-in link when turn release returns 401 reauth', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: 'Sign in again to Pulse to act as yourself.',
          reauth: true,
          signInPath: '/auth/signin?callbackUrl=%2Fassistant',
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const el = mount();
    await act(async () => {
      root?.render(createElement(HubAssistantView, makeAssistantProps()));
    });

    const releaseBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Release'),
    );
    expect(releaseBtn).toBeDefined();

    await act(async () => {
      releaseBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Sign in again to Pulse to act as yourself.');
    expect(alert?.querySelector('a[href="/auth/signin?callbackUrl=%2Fassistant"]')).not.toBeNull();
  });

  it('HubAssistantView rejects unsafe signInPath in release errors and disabled gate banner', async () => {
    for (const badPath of ['javascript:alert(1)', '//evil.example/auth']) {
      globalThis.fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: 'Sign in again to Pulse to act as yourself.',
            reauth: true,
            signInPath: badPath,
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      ) as unknown as typeof fetch;

      const el = mount();
      await act(async () => {
        root?.render(createElement(HubAssistantView, makeAssistantProps()));
      });

      const releaseBtn = Array.from(el.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Release'),
      );
      await act(async () => {
        releaseBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const alert = el.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('Sign in again to Pulse to act as yourself.');
      expect(alert?.querySelector('a')).toBeNull();

      await act(async () => {
        root?.unmount();
      });
      root = null;
      container?.remove();
      container = null;

      const bannerHtml = renderToStaticMarkup(
        createElement(
          HubAssistantView,
          makeAssistantProps({
            actions: 'disabled',
            reason: 'Expired',
            signIn: badPath,
          }),
        ),
      );
      expect(bannerHtml).toContain('Expired');
      expect(bannerHtml).not.toContain('Sign in again');
      expect(bannerHtml).not.toContain(badPath);
    }
  });
});
