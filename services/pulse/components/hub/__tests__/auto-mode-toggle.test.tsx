// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HubAssistantSettings } from '@/lib/hub/assistant-settings';
import { AutoModeToggle } from '../auto-mode-toggle';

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

function makeSettings(overrides: Partial<HubAssistantSettings> = {}): HubAssistantSettings {
  return {
    deploymentId: 'hub',
    needsAdminAutoMode: false,
    effectiveMode: 'off',
    configured: false,
    source: 'default',
    defaultMode: 'off',
    updatedBy: null,
    updatedAt: null,
    behavior: {
      off: 'Wait for explicit admin approval.',
      on: 'Handle routine low-risk items.',
      permissionsNote: 'High-risk and human-only approvals remain enforced server-side.',
      guardrails: ['Production rollouts', 'Secret writes', 'Policy expansion'],
    },
    ...overrides,
  };
}

describe('AutoModeToggle (#95)', () => {
  it('renders OFF by default with explicit guardrails, confirms on enable, and sends audited PUT with surface', async () => {
    const updated = makeSettings({
      needsAdminAutoMode: true,
      effectiveMode: 'on',
      configured: true,
      source: 'stored',
      updatedBy: 'human:admin@example.test via pulse',
      updatedAt: '2026-12-29T12:05:00Z',
    });
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify(updated), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const el = mount();
    await act(async () => {
      root?.render(
        createElement(AutoModeToggle, {
          initialResult: { ok: true, data: makeSettings() },
          surface: 'pulse-support',
        }),
      );
    });

    expect(el.querySelector('[data-testid="auto-mode-badge"]')?.textContent).toBe(
      'Auto mode: Off (default)',
    );
    expect(el.querySelector('[data-testid="auto-mode-guardrails"]')?.textContent).toContain(
      'High-risk & human-only approvals remain enforced',
    );
    expect(el.textContent).toContain('Production rollouts');

    // First click opens inline confirmation (does not call PUT immediately).
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="auto-mode-action"]')?.click();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(el.querySelector('[data-testid="auto-mode-confirm"]')).not.toBeNull();

    // Confirm click calls audited PUT with surface: 'pulse-support'.
    await act(async () => {
      el.querySelector<HTMLButtonElement>('[data-testid="auto-mode-confirm-enable"]')?.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(reqInit.method).toBe('PUT');
    expect(JSON.parse(String(reqInit.body))).toEqual({
      needsAdminAutoMode: true,
      surface: 'pulse-support',
    });
    expect(el.querySelector('[data-testid="auto-mode-badge"]')?.textContent).toBe('Auto mode: On');
    expect(el.querySelector('[data-testid="auto-mode-updated-by"]')?.textContent).toContain(
      'human:admin@example.test via pulse',
    );
    expect(el.querySelector('[data-testid="auto-mode-updated-at"]')?.textContent).toBe(
      '2026-12-29T12:05:00Z',
    );
  });

  it('disables toggle and renders sign-in link when reauth is required', async () => {
    const el = mount();
    await act(async () => {
      root?.render(
        createElement(AutoModeToggle, {
          initialResult: { ok: true, data: makeSettings() },
          surface: 'pulse-support',
          reauth: true,
          signInHref: '/auth/signin?callbackUrl=%2Fsupport',
        }),
      );
    });
    expect(el.querySelector<HTMLButtonElement>('[data-testid="auto-mode-action"]')?.disabled).toBe(
      true,
    );
    expect(el.innerHTML).toContain('href="/auth/signin?callbackUrl=%2Fsupport"');
  });
});
