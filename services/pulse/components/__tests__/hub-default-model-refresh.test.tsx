// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

import { DefaultModelControl } from '@/components/hub/model-auth-view';
import type { PendingDefaultModelSave, SubscriptionModelPicker } from '@/lib/model-auth';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_PICKER: SubscriptionModelPicker = {
  kind: 'openai',
  enabled: true,
  reason: null,
  current: 'openai/gpt-5.6-sol',
  options: [
    { id: 'openai/gpt-5.6-sol', current: true, submittable: true, reason: null },
    { id: 'openai/gpt-5.5', current: false, submittable: true, reason: null },
  ],
};

const PENDING_REVIEW: PendingDefaultModelSave = {
  family: 'openai',
  state: 'pending-review',
  applied: false,
  reconciled: false,
  merged: false,
  currentModel: 'openai/gpt-5.6-sol',
  requestedModel: 'openai/gpt-5.5',
  outstanding: ['axle/independent-review'],
  reason: 'checks are still pending on the head commit (axle/independent-review)',
  pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
};

const MERGED_AWAITING: PendingDefaultModelSave = {
  family: 'openai',
  state: 'merged',
  applied: false,
  reconciled: false,
  merged: true,
  currentModel: 'openai/gpt-5.6-sol',
  requestedModel: 'openai/gpt-5.5',
  outstanding: [],
  reason: 'pull request merged; waiting for the gateway to reconcile',
  pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
};

describe('DefaultModelControl refresh reconciliation', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 202,
        json: async () => ({
          model: 'openai/gpt-5.5',
          from: 'openai/gpt-5.6-sol',
          currentModel: 'openai/gpt-5.6-sol',
          requestedModel: 'openai/gpt-5.5',
          merged: false,
          applied: false,
          reconciled: false,
          state: 'pending-review',
          outstanding: ['axle/independent-review'],
          reason: 'checks are still pending on the head commit (axle/independent-review)',
          pr: { number: 41, url: 'https://github.example/org/fleet/pull/41' },
        }),
      })),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('updates livePending immediately when server pendingSave prop transitions on refresh and clears on reconcile', async () => {
    await act(async () => {
      root.render(
        createElement(DefaultModelControl, {
          slug: 'acme',
          family: 'openai',
          picker: BASE_PICKER,
          pendingSave: null,
        }),
      );
    });

    const select = container.querySelector('select') as HTMLSelectElement;
    expect(select).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      setter?.call(select, 'openai/gpt-5.5');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const button = container.querySelector('button') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => {
      button.click();
    });
    expect(container.textContent).toContain('Pending independent review');
    expect(container.textContent).toContain('fleet pull request #41');

    // Refresh arrives with the same pending state from the server.
    await act(async () => {
      root.render(
        createElement(DefaultModelControl, {
          slug: 'acme',
          family: 'openai',
          picker: BASE_PICKER,
          pendingSave: PENDING_REVIEW,
        }),
      );
    });
    expect(container.textContent).toContain('Pending independent review');

    // Subsequent refresh arrives after PR merge (still awaiting gateway reconcile).
    await act(async () => {
      root.render(
        createElement(DefaultModelControl, {
          slug: 'acme',
          family: 'openai',
          picker: BASE_PICKER,
          pendingSave: MERGED_AWAITING,
        }),
      );
    });
    expect(container.textContent).toContain('Pull request merged (awaiting reconcile)');
    expect(container.textContent).not.toContain('Pending independent review');

    // Final refresh arrives after gateway reconciliation: pendingSave is null and current is updated.
    await act(async () => {
      root.render(
        createElement(DefaultModelControl, {
          slug: 'acme',
          family: 'openai',
          picker: {
            ...BASE_PICKER,
            current: 'openai/gpt-5.5',
            options: [
              { id: 'openai/gpt-5.6-sol', current: false, submittable: true, reason: null },
              { id: 'openai/gpt-5.5', current: true, submittable: true, reason: null },
            ],
          },
          pendingSave: null,
        }),
      );
    });
    expect(container.querySelector('[data-default-model-pending="acme/openai"]')).toBeNull();
  });
});
