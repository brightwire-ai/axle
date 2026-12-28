// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VALUES_WRITE_ONLY } from '@/lib/hub/secret-entry-copy';
import type { HubSecretsModel } from '@/lib/hub/secrets';
import { EMPTY_SECRET_FILTERS, toSecretRow } from '@/lib/hub/secrets';
import { SecretEntryControl } from '../secret-entry-control';
import { ENTRY_INTRO, HubSecretsView } from '../secrets-view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NAME = 'tenant--acme--WEBHOOK_TOKEN';
const CNF = `cnf_${'c'.repeat(32)}`;
const VALUE = 'fixture-value-form-23';

let container: HTMLDivElement;
let root: Root;
const calls: { url: string; body: Record<string, unknown> }[] = [];
let answer: () => Response;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  calls.length = 0;
  answer = () =>
    new Response(
      JSON.stringify({ name: NAME, version: '4', createdAt: '2026-10-09T12:34:00.000Z' }),
      { status: 200 },
    );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, body });
      if (body.step === 'preview') {
        return new Response(
          JSON.stringify({
            name: NAME,
            family: 'tenant',
            server: null,
            tenant: 'acme',
            mode: 'placeholder',
            exists: true,
            versionCount: 0,
            effect: 'Adds a new version to the placeholder.',
            auditEvent: 'secret.value.set',
            auditStream: 'acme',
            confirmationId: CNF,
            expiresAt: 1_800_000_000_000,
          }),
          { status: 200 },
        );
      }
      return answer();
    }),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 5; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
};
const button = (label: string) =>
  [...container.querySelectorAll('button')].find(
    (b) => b.textContent === label,
  ) as HTMLButtonElement;

async function openAndType(value: string) {
  await act(async () => {
    root.render(createElement(SecretEntryControl, { name: NAME, gate: { enabled: true } }));
  });
  await act(async () => {
    button('Enter value').click();
  });
  await flush();
  const input = container.querySelector('input[type="password"]') as HTMLInputElement;
  input.value = value;
  return input;
}

describe('SecretEntryControl', () => {
  it('preview first: the name, what happens, the audit event and the write-only copy; a password field with no autocomplete', async () => {
    const input = await openAndType('');
    expect(calls).toEqual([
      { url: '/api/hub/secrets/value', body: { step: 'preview', name: NAME } },
    ]);
    expect(container.textContent).toContain(`Enter a value for ${NAME}`);
    expect(container.textContent).toContain('Adds a new version to the placeholder.');
    expect(container.textContent).toContain('secret.value.set');
    expect(container.textContent).toContain(VALUES_WRITE_ONLY);
    expect(input.type).toBe('password');
    expect(input.getAttribute('autocomplete')).toBe('off');
    expect(container.querySelector('form')?.getAttribute('autocomplete')).toBe('off');
    expect(input.getAttribute('value')).toBeNull();
  });

  it('confirm sends the value once in a POST body, clears the field, and shows only the version and time', async () => {
    const input = await openAndType(VALUE);
    let seenDuringSend = '';
    answer = () => {
      seenDuringSend = input.value;
      return new Response(
        JSON.stringify({ name: NAME, version: '4', createdAt: '2026-10-09T12:34:00.000Z' }),
        { status: 200 },
      );
    };
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      container.querySelector('form')!.requestSubmit();
    });
    await flush();
    // The field is cleared before the answer arrives.
    expect(seenDuringSend).toBe('');
    expect(calls[1]).toEqual({
      url: '/api/hub/secrets/value',
      body: { step: 'confirm', name: NAME, confirmationId: CNF, value: VALUE, note: '' },
    });
    expect(calls.every((c) => !c.url.includes('?') && !c.url.includes(VALUE))).toBe(true);
    expect(container.textContent).toContain('Saved: version 4 at 2026-10-09 12:34 UTC.');
    expect(container.innerHTML).not.toContain(VALUE);
    expect(document.body.innerHTML).not.toContain(VALUE);
  });

  it('an error after submit never shows the value and leaves no field holding it', async () => {
    const input = await openAndType(VALUE);
    answer = () =>
      new Response(JSON.stringify({ error: 'The Control API returned 409: generated secret' }), {
        status: 409,
      });
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      container.querySelector('form')!.requestSubmit();
    });
    await flush();
    expect(input.value).toBe('');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('409');
    expect(document.body.innerHTML).not.toContain(VALUE);
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it('an empty value is not sent; Cancel clears the field', async () => {
    await openAndType('   ');
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      container.querySelector('form')!.requestSubmit();
    });
    expect(calls).toHaveLength(1);
    const input = await openAndType(VALUE);
    await act(async () => {
      button('Cancel').click();
    });
    expect(input.value).toBe('');
    expect(document.body.innerHTML).not.toContain(VALUE);
  });

  it('disabled gate: a disabled button with the reason and the sign-in link; no call', () => {
    const html = renderToStaticMarkup(
      createElement(SecretEntryControl, {
        name: NAME,
        gate: { enabled: false, reason: 'Sign in again', signIn: '/auth/signin' },
      }),
    );
    expect(html).toContain('disabled');
    expect(html).toContain('href="/auth/signin"');
    expect(calls).toEqual([]);
  });
});

describe('HubSecretsView entry controls', () => {
  const rows = [
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    toSecretRow({
      name: 'tenant--acme--WEBHOOK_TOKEN',
      family: 'tenant',
      labels: { 'axle-kind': 'placeholder' },
      noEnabledVersion: true,
    })!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    toSecretRow({
      name: 'tenant--acme--SIGNING_KEY',
      family: 'tenant',
      labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'generate' },
      noEnabledVersion: false,
    })!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    toSecretRow({
      name: 'platform--hub--OPENAI_KEY',
      family: 'platform',
      labels: { 'axle-kind': 'placeholder' },
      protected: true,
    })!,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    toSecretRow({
      name: 'tenant--acme--LIVE_KEY',
      family: 'tenant',
      labels: {},
      noEnabledVersion: false,
    })!,
  ];
  const model: HubSecretsModel = {
    filters: EMPTY_SECRET_FILTERS,
    result: {
      ok: true,
      data: {
        rows,
        truncated: false,
        missing: [
          {
            name: 'int--outlook--acme--CLIENT_ID',
            tenant: 'acme',
            source: 'externalsecret',
            ref: 'mcp/outlook-acme',
            reason: 'absent',
          },
          {
            name: 'tenant--acme--ABSENT',
            tenant: 'acme',
            source: 'request',
            ref: 'req-1',
            reason: 'absent',
          },
        ],
        missingTruncated: false,
        unavailable: {},
      },
    },
  };
  const count = (html: string) => (html.match(/>Enter value</g) ?? []).length;

  it('admin gate: Enter value on the placeholder and on the missing integration credential only, and the write-only copy', () => {
    const html = renderToStaticMarkup(
      createElement(HubSecretsView, { model, entry: { enabled: true } }),
    );
    expect(count(html)).toBe(2);
    expect(html).toContain(ENTRY_INTRO.slice(0, 40));
    expect(html).toContain('write-only: nobody can view them in Pulse after saving');
  });

  it('no gate (viewer or not passed): no entry control and no entry copy', () => {
    const html = renderToStaticMarkup(createElement(HubSecretsView, { model }));
    expect(count(html)).toBe(0);
    expect(html).not.toContain(ENTRY_INTRO.slice(0, 40));
  });
});
