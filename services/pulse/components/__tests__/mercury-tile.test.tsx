// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CREDENTIALS_URL } from '@/components/integration-credentials';
import { IntegrationsPanel } from '@/components/integrations-panel';
import { MercuryTile, MercuryTileView } from '@/components/mercury-tile';
import { MERCURY_READONLY, MERCURY_TEST_URL } from '@/lib/integrations/mercury';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SENTINEL = 'secret-token-fixture-SHOULD-NOT-SHOW-99';
const cnf = 'cnf_00000000000000000000000000000001';

describe('MercuryTileView', () => {
  it('renders for a permitted tenant; a viewer sees the read-only copy and no buttons', () => {
    const html = renderToStaticMarkup(
      createElement(MercuryTileView, {
        status: 'not configured',
        isAdmin: false,
        canConnect: false,
      }),
    );
    expect(html).toContain('aria-label="Connect Mercury"');
    expect(html).toContain('Mercury');
    expect(html).toContain(MERCURY_READONLY);
    expect(html).toContain('not configured');
    expect(html).toContain('cannot move money');
    expect(html).not.toContain('<button');
  });

  it('an admin sees Connect and Test', () => {
    const html = renderToStaticMarkup(
      createElement(MercuryTileView, {
        status: 'healthy',
        checkedAt: '2026-12-07T12:05:00.000Z',
        pass: true,
        detail: 'mercury_status passed. The read-only token is present for this workspace.',
        isAdmin: true,
        canConnect: true,
      }),
    );
    expect(html).toContain('>Connect<');
    expect(html).toContain('>Test<');
    expect(html).toContain('Test passed.');
    expect(html).toContain('Last check 2026-12-07 12:05 UTC');
    expect(html).toContain('healthy');
  });

  it('the integrations panel shows the tile on a spoke and leaves it off otherwise', () => {
    const viewer = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: false,
        controlApiConfigured: false,
        showMercury: true,
        credentialGate: { enabled: false },
      }),
    );
    expect(viewer).toContain('data-integration="mercury"');
    expect(viewer).toContain('Read-only.');
    expect(viewer).not.toContain('<button');
    const hub = renderToStaticMarkup(
      createElement(IntegrationsPanel, {
        isAdmin: true,
        controlApiConfigured: false,
        credentialGate: { enabled: true },
      }),
    );
    expect(hub).not.toContain('data-integration="mercury"');
  });
});

describe('MercuryTile save and test', () => {
  let container: HTMLDivElement;
  let root: Root;
  const calls: { url: string; body: Record<string, unknown> | null }[] = [];

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    calls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        calls.push({ url: String(url), body });
        const json = (b: unknown, status = 200) =>
          new Response(JSON.stringify(b), {
            status,
            headers: { 'content-type': 'application/json' },
          });
        if (String(url).endsWith('/mercury') && (!init?.method || init.method === 'GET'))
          return json({ permitted: true, status: 'not configured', checkedAt: null });
        if (body?.step === 'preview')
          return json({
            server: 'mercury',
            tenant: 'acme',
            items: [
              {
                key: 'MERCURY_BANK_TOKEN',
                name: 'int--mercury--acme--MERCURY_BANK_TOKEN',
                ok: true,
                exists: false,
                versionCount: 0,
                effect: 'Creates it.',
                confirmationId: cnf,
                expiresAt: 1_800_000_000_000,
              },
            ],
          });
        if (body?.step === 'confirm') {
          return json({
            server: 'mercury',
            tenant: 'acme',
            skipped: ['MERCURY_API_TOKEN'],
            results: [
              {
                key: 'MERCURY_BANK_TOKEN',
                name: 'int--mercury--acme--MERCURY_BANK_TOKEN',
                ok: true,
                version: '1',
                createdAt: '2026-12-07T12:00:00.000Z',
              },
            ],
          });
        }
        if (String(url).endsWith('/mercury/test'))
          return json({
            pass: false,
            status: 'error',
            detail: `refused ${SENTINEL}`,
            checkedAt: '2026-12-07T12:05:00.000Z',
            token: SENTINEL,
            authorization: `Bearer ${SENTINEL}`,
          });
        return json({ error: 'nope' }, 404);
      }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 6; i += 1)
      await act(async () => {
        await Promise.resolve();
      });
  };
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find(
      (b) => b.textContent === label,
    ) as HTMLButtonElement;

  it('saves only MERCURY_BANK_TOKEN, then shows a scrubbed test failure', async () => {
    await act(async () => {
      root.render(
        createElement(MercuryTile, {
          isAdmin: true,
          controlApiConfigured: true,
          gate: { enabled: true },
        }),
      );
    });
    await flush();
    expect(container.textContent).toContain('Mercury');
    expect(container.querySelectorAll('button').length).toBeGreaterThan(0);
    await act(async () => {
      button('Connect').click();
    });
    const field = container.querySelector(
      'input[data-credential-key="MERCURY_BANK_TOKEN"]',
    ) as HTMLInputElement;
    field.value = SENTINEL;
    await act(async () => {
      container.querySelector('form')?.requestSubmit();
    });
    await flush();
    const confirm = calls.find((c) => c.body?.step === 'confirm');
    expect(calls.find((c) => c.body?.step === 'preview')).toMatchObject({
      url: CREDENTIALS_URL,
      body: { step: 'preview', server: 'mercury', keys: ['MERCURY_BANK_TOKEN'] },
    });
    expect(confirm).toMatchObject({
      url: CREDENTIALS_URL,
      body: {
        step: 'confirm',
        server: 'mercury',
        values: { MERCURY_BANK_TOKEN: SENTINEL },
        confirmationIds: { MERCURY_BANK_TOKEN: cnf },
      },
    });
    expect(Object.keys((confirm?.body?.values ?? {}) as object)).toEqual(['MERCURY_BANK_TOKEN']);
    expect(JSON.stringify(confirm?.body)).not.toContain('MERCURY_API_TOKEN');
    expect(container.textContent).toContain('Token saved, version 1, 2026-12-07 12:00 UTC');
    expect(container.textContent).toContain('configured');
    expect(document.body.innerHTML).not.toContain(SENTINEL);
    expect(container.querySelector('input')).toBeNull();

    await act(async () => {
      button('Test').click();
    });
    await flush();
    expect(calls.some((c) => c.url === MERCURY_TEST_URL && c.body && !('value' in c.body))).toBe(
      true,
    );
    expect(container.textContent).toContain('Test failed.');
    expect(container.textContent).toContain('[redacted]');
    expect(container.textContent).toContain('Last check 2026-12-07 12:05 UTC');
    expect(document.body.innerHTML).not.toContain(SENTINEL);
  });

  it('hides the tile when Mercury is not permitted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ permitted: false, status: 'not configured' }), {
            status: 200,
          }),
      ),
    );
    await act(async () => {
      root.render(
        createElement(MercuryTile, {
          isAdmin: true,
          controlApiConfigured: true,
          gate: { enabled: true },
        }),
      );
    });
    await flush();
    expect(container.querySelector('[data-integration="mercury"]')).toBeNull();
    expect(container.textContent).not.toContain('Connect');
  });
});
