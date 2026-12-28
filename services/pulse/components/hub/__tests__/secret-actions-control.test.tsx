// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddSecretControl, SecretRevealControl } from '../secret-actions-control';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NAME = 'tenant--acme--CUSTOM_API_KEY';
const VALUE = 'fixture-revealed-secret-84a2';

let container: HTMLDivElement;
let root: Root;
const calls: { url: string; body: Record<string, unknown> }[] = [];
const copiedValues: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  calls.length = 0;
  copiedValues.length = 0;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: vi.fn(async (v: string) => {
        copiedValues.push(v);
      }),
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, body });
      if (url === '/api/hub/secrets/reveal') {
        return new Response(JSON.stringify({ name: body.name, value: VALUE, mode: body.mode }), {
          status: 200,
        });
      }
      if (url === '/api/hub/secrets/create') {
        return new Response(
          JSON.stringify({
            name: body.name,
            family: 'tenant',
            kind: body.generate ? 'generate' : 'human',
            version: '1',
            createdAt: '2026-12-15T12:00:00.000Z',
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 4; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
};

const button = (label: string) =>
  [...container.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  ) as HTMLButtonElement;

describe('SecretRevealControl (#2303)', () => {
  it('SSR never contains secret values and renders only Copy and View buttons', () => {
    const html = renderToStaticMarkup(
      createElement(SecretRevealControl, { name: NAME, gate: { enabled: true } }),
    );
    expect(html).toContain('>Copy<');
    expect(html).toContain('>View<');
    expect(html).not.toContain(VALUE);
  });

  it('Copy fetches with mode=copy, copies to clipboard, and never renders plaintext in the DOM', async () => {
    await act(async () => {
      root.render(createElement(SecretRevealControl, { name: NAME, gate: { enabled: true } }));
    });
    await act(async () => {
      button('Copy').click();
    });
    await flush();
    expect(calls).toEqual([{ url: '/api/hub/secrets/reveal', body: { name: NAME, mode: 'copy' } }]);
    expect(copiedValues).toEqual([VALUE]);
    expect(container.textContent).toContain('Copied');
    expect(container.innerHTML).not.toContain(VALUE);
  });

  it('View fetches with mode=view, displays the value, hides on Hide or after 30s auto-mask', async () => {
    await act(async () => {
      root.render(createElement(SecretRevealControl, { name: NAME, gate: { enabled: true } }));
    });
    await act(async () => {
      button('View').click();
    });
    await flush();
    expect(calls).toEqual([{ url: '/api/hub/secrets/reveal', body: { name: NAME, mode: 'view' } }]);
    expect(container.querySelector('[data-testid="revealed-secret"]')?.textContent).toBe(VALUE);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(container.querySelector('[data-testid="revealed-secret"]')).toBeNull();
    expect(container.innerHTML).not.toContain(VALUE);
  });
});

describe('AddSecretControl (#2303)', () => {
  it('opens pre-filled for a missing secret, submits value once, clears input, and never keeps plaintext', async () => {
    await act(async () => {
      root.render(
        createElement(AddSecretControl, {
          gate: { enabled: true },
          initialName: NAME,
          label: 'Add secret',
        }),
      );
    });
    await act(async () => {
      button('Add secret').click();
    });
    const input = container.querySelector('input[type="password"]') as HTMLInputElement;
    input.value = VALUE;
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: form exists when open
      container.querySelector('form')!.requestSubmit();
    });
    await flush();
    expect(calls).toEqual([{ url: '/api/hub/secrets/create', body: { name: NAME, value: VALUE } }]);
    expect(input.value).toBe('');
    expect(container.textContent).toContain(`Created ${NAME} (version 1)`);
    expect(container.innerHTML).not.toContain(VALUE);
  });
});
