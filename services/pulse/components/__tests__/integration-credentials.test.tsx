// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CREDENTIALS_VIEWER_NOTICE,
  CREDENTIALS_WRITE_ONLY,
  tenantCredentialServer,
} from '@/lib/integrations/credential-catalog';
import {
  CREDENTIALS_URL,
  CredentialForm,
  IntegrationCredentials,
} from '../integration-credentials';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SENTINEL = 'fixture-value-form-sentinel-77';
const OTHER = 'fixture-value-form-other-78';
const cnf = (n: number) => `cnf_${n.toString(16).padStart(32, '0')}`;
// biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
const OUTLOOK = tenantCredentialServer('outlook')!;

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
      JSON.stringify({
        server: 'outlook',
        tenant: 'acme',
        skipped: ['TENANT_ID'],
        results: [
          {
            key: 'CLIENT_ID',
            name: 'int--outlook--acme--CLIENT_ID',
            ok: true,
            version: '2',
            createdAt: '2026-10-09T12:34:00.000Z',
          },
          {
            key: 'CLIENT_SECRET',
            name: 'int--outlook--acme--CLIENT_SECRET',
            ok: true,
            version: '5',
            createdAt: '2026-10-09T12:35:00.000Z',
          },
        ],
      }),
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
            server: 'outlook',
            tenant: 'acme',
            items: OUTLOOK.keys.map((key, i) => ({
              key,
              name: `int--outlook--acme--${key}`,
              ok: true,
              exists: i > 0,
              versionCount: i,
              effect: 'x',
              confirmationId: cnf(i + 1),
              expiresAt: 1_800_000_000_000,
            })),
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
const field = (key: string) =>
  container.querySelector(`input[data-credential-key="${key}"]`) as HTMLInputElement;

async function openAndType(values: Record<string, string>) {
  await act(async () => {
    root.render(createElement(CredentialForm, { server: OUTLOOK }));
  });
  await act(async () => {
    button('Enter credentials').click();
  });
  await flush();
  for (const [k, v] of Object.entries(values)) field(k).value = v;
}

describe('CredentialForm', () => {
  it('preview first: one password field per declared key, no autocomplete, the write-only copy', async () => {
    await openAndType({});
    expect(calls).toEqual([
      {
        url: CREDENTIALS_URL,
        body: {
          step: 'preview',
          server: 'outlook',
          keys: ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'],
        },
      },
    ]);
    for (const key of ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET']) {
      expect(field(key).type).toBe('password');
      expect(field(key).getAttribute('autocomplete')).toBe('off');
      expect(field(key).getAttribute('value')).toBeNull();
    }
    expect(container.querySelector('form')?.getAttribute('autocomplete')).toBe('off');
    expect(container.textContent).toContain(CREDENTIALS_WRITE_ONLY);
  });

  it('confirm sends the filled values once in a POST body, clears every field first, and shows saved, version N, time', async () => {
    await openAndType({ CLIENT_ID: OTHER, CLIENT_SECRET: SENTINEL });
    const inputs = ['TENANT_ID', 'CLIENT_ID', 'CLIENT_SECRET'].map(field);
    let seen: string[] = [];
    const ok = answer;
    answer = () => {
      seen = inputs.map((i) => i.value);
      return ok();
    };
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      container.querySelector('form')!.requestSubmit();
    });
    await flush();
    expect(seen).toEqual(['', '', '']);
    expect(calls[1]).toEqual({
      url: CREDENTIALS_URL,
      body: {
        step: 'confirm',
        server: 'outlook',
        values: { CLIENT_ID: OTHER, CLIENT_SECRET: SENTINEL },
        confirmationIds: { CLIENT_ID: cnf(2), CLIENT_SECRET: cnf(3) },
      },
    });
    expect(calls.every((c) => !c.url.includes('?'))).toBe(true);
    expect(container.textContent).toContain('CLIENT_ID: saved, version 2, 2026-10-09 12:34 UTC');
    expect(container.textContent).toContain(
      'CLIENT_SECRET: saved, version 5, 2026-10-09 12:35 UTC',
    );
    expect(container.textContent).toContain('Unchanged: TENANT_ID.');
    expect(document.body.innerHTML).not.toContain(SENTINEL);
    expect(document.body.innerHTML).not.toContain(OTHER);
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it('an error never shows the value and leaves no field holding it', async () => {
    await openAndType({ CLIENT_SECRET: SENTINEL });
    const input = field('CLIENT_SECRET');
    answer = () =>
      new Response(JSON.stringify({ error: 'The Control API returned 409.' }), { status: 409 });
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      container.querySelector('form')!.requestSubmit();
    });
    await flush();
    expect(input.value).toBe('');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('409');
    expect(document.body.innerHTML).not.toContain(SENTINEL);
  });

  it('nothing typed: nothing is sent; Cancel clears every field', async () => {
    await openAndType({ CLIENT_SECRET: '   ' });
    await act(async () => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      container.querySelector('form')!.requestSubmit();
    });
    expect(calls).toHaveLength(1);
    await openAndType({ TENANT_ID: OTHER, CLIENT_SECRET: SENTINEL });
    const inputs = ['TENANT_ID', 'CLIENT_SECRET'].map(field);
    await act(async () => {
      button('Cancel').click();
    });
    expect(inputs.map((i) => i.value)).toEqual(['', '']);
    expect(document.body.innerHTML).not.toContain(SENTINEL);
    expect(calls.filter((c) => c.body.step === 'confirm')).toEqual([]);
  });
});

describe('IntegrationCredentials', () => {
  it('admin gate: a form per tenant server (Microsoft 365, Google, others) with the write-only copy', () => {
    const html = renderToStaticMarkup(
      createElement(IntegrationCredentials, { gate: { enabled: true } }),
    );
    expect(html).toContain('Use your own credentials');
    for (const s of ['outlook', 'sharepoint', 'ms-teams', 'gmail', 'gdrive', 'serpapi'])
      expect(html).toContain(`(${s})`);
    expect(html).not.toContain('(planka)');
    expect(html).toContain('Values are write-only: nobody can view them in Pulse after saving.');
    expect((html.match(/>Enter credentials</g) ?? []).length).toBe(11);
  });

  it('viewers and refused gates see a notice and no form; reauth links to sign-in', () => {
    const viewer = renderToStaticMarkup(
      createElement(IntegrationCredentials, {
        gate: { enabled: false, reason: CREDENTIALS_VIEWER_NOTICE },
      }),
    );
    expect(viewer).toContain(CREDENTIALS_VIEWER_NOTICE);
    expect(viewer).not.toContain('Enter credentials');
    const reauth = renderToStaticMarkup(
      createElement(IntegrationCredentials, {
        gate: {
          enabled: false,
          reason: 'Sign in again',
          signIn: '/auth/signin?callbackUrl=%2Fadmin',
        },
      }),
    );
    expect(reauth).toContain('href="/auth/signin?callbackUrl=%2Fadmin"');
    expect(calls).toEqual([]);
  });
});
