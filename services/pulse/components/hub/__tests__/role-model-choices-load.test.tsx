// @vitest-environment jsdom

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoleModelChoices } from '../role-model-choices';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const flush = async () => {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

describe('role model choices load failures', () => {
  it('shows a re-auth error and no picker when the role-model GET is 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 401,
        json: async () => ({
          error:
            'Sign in again: this action runs as you, and Pulse holds no valid hub sign-in for you.',
          reauth: true,
        }),
      })),
    );
    await act(async () => {
      root.render(
        createElement(RoleModelChoices, {
          slug: 'spoke-a',
          canSave: true,
          roleModels: {},
        }),
      );
    });
    await flush();
    expect(container.textContent).toContain('Sign in again');
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelectorAll('[data-role-model]')).toHaveLength(0);
  });

  it('shows a retry error and no picker when the role-model GET is 503', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 503,
        json: async () => ({
          error:
            'Your hub sign-in could not be refreshed just now (the sign-in service did not answer). Nothing was started; try again in a moment.',
        }),
      })),
    );
    await act(async () => {
      root.render(
        createElement(RoleModelChoices, {
          slug: 'spoke-a',
          canSave: true,
          roleModels: { engineering: 'openai/gpt-5.6-sol' },
        }),
      );
    });
    await flush();
    expect(container.textContent).toContain('could not be refreshed');
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(container.querySelectorAll('[data-role-model]')).toHaveLength(0);
    expect(container.textContent).not.toContain('openai/gpt-5.6-sol');
  });
});
