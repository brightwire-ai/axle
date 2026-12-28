// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrawioEditorClient } from '../drawio-editor-client';
import { PageForgeFolderBrowser } from '../folder-browser';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) =>
    React.createElement('a', { href, ...rest }, children),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EDITOR_ORIGIN = 'https://drawio.example.com';
const INITIAL_XML = '<mxfile><diagram id="d1"><mxGraphModel/></diagram></mxfile>';
const EXPORTED_DATA_XML =
  '<mxfile><diagram id="d1"><mxGraphModel>from-data</mxGraphModel></diagram></mxfile>';
const EXPORTED_XML =
  '<mxfile><diagram id="d1"><mxGraphModel>from-xml</mxGraphModel></diagram></mxfile>';

describe('PageForge draw.io Save and Rename behavior', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('saves via export(xml), accepts data or xml payloads, and avoids iframe reload', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (init?.method === 'PUT') {
        const rev = body.expectedVersion === 'v1' ? 'r2' : 'r3';
        const ver = body.expectedVersion === 'v1' ? 'v2' : 'v3';
        return new Response(
          JSON.stringify({
            diagram: {
              id: 'diag-1',
              title: 'Initial Title',
              folderId: 'root',
              currentRevId: rev,
              updatedAt: '2026-12-28T20:00:00Z',
              updatedBy: 'alice@example.com',
              url: '/pageforge/diagrams/diag-1',
              revisions: [
                {
                  revId: rev,
                  createdAt: '2026-12-28T20:00:00Z',
                  createdBy: 'alice@example.com',
                  bytes: String(body.xml).length,
                },
              ],
            },
            version: ver,
            revId: rev,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (init?.method === 'PATCH') {
        return new Response(
          JSON.stringify({
            diagram: {
              id: 'diag-1',
              title: body.title,
              folderId: 'root',
              currentRevId: 'r3',
              updatedAt: '2026-12-28T20:01:00Z',
              updatedBy: 'alice@example.com',
              url: '/pageforge/diagrams/diag-1',
              revisions: [
                {
                  revId: 'r3',
                  createdAt: '2026-12-28T20:00:00Z',
                  createdBy: 'alice@example.com',
                  bytes: 64,
                },
              ],
            },
            version: 'v4',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${init?.method}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        <DrawioEditorClient
          diagramId="diag-1"
          initialDiagram={{
            id: 'diag-1',
            title: 'Initial Title',
            folderId: 'root',
            currentRevId: 'r1',
            updatedAt: '2026-12-28T19:00:00Z',
            updatedBy: 'alice@example.com',
            url: '/pageforge/diagrams/diag-1',
            revisions: [
              {
                revId: 'r1',
                createdAt: '2026-12-28T19:00:00Z',
                createdBy: 'alice@example.com',
                bytes: INITIAL_XML.length,
              },
            ],
          }}
          initialVersion="v1"
          initialXml={INITIAL_XML}
          editor={{
            configured: true,
            editorOrigin: EDITOR_ORIGIN,
            iframeUrl: `${EDITOR_ORIGIN}/?embed=1&proto=json`,
          }}
          canWrite={true}
          fullscreen={false}
        />,
      );
    });

    const iframe = container.querySelector('iframe') as HTMLIFrameElement;
    const postMessageMock = vi.fn();
    Object.defineProperty(iframe, 'contentWindow', {
      value: { postMessage: postMessageMock },
      configurable: true,
    });
    const fakeSource = iframe.contentWindow;

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: EDITOR_ORIGIN,
          source: fakeSource,
          data: JSON.stringify({ event: 'init' }),
        }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: EDITOR_ORIGIN,
          source: fakeSource,
          data: JSON.stringify({ event: 'load' }),
        }),
      );
    });

    const loadCallsBefore = postMessageMock.mock.calls.filter(
      (c) => JSON.parse(String(c[0])).action === 'load',
    ).length;
    expect(loadCallsBefore).toBe(1);

    const saveBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Save',
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    const firstSaveReq = JSON.parse(String(postMessageMock.mock.calls.at(-1)?.[0]));
    expect(firstSaveReq).toEqual({ action: 'export', format: 'xml', diagramId: 'diag-1' });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: EDITOR_ORIGIN,
          source: fakeSource,
          data: JSON.stringify({ event: 'export', format: 'xml', data: EXPORTED_DATA_XML }),
        }),
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstPut = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(firstPut.xml).toBe(EXPORTED_DATA_XML);
    expect(firstPut.expectedVersion).toBe('v1');

    const statusMsg = JSON.parse(String(postMessageMock.mock.calls.at(-1)?.[0]));
    expect(statusMsg).toEqual({ action: 'status', message: 'Saved', modified: false });

    // Bridge effect must NOT reload the iframe after save.
    const loadCallsAfter = postMessageMock.mock.calls.filter(
      (c) => JSON.parse(String(c[0])).action === 'load',
    ).length;
    expect(loadCallsAfter).toBe(1);

    // Second save using `xml` field must send the updated expectedVersion v2.
    await act(async () => {
      saveBtn.click();
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: EDITOR_ORIGIN,
          source: fakeSource,
          data: JSON.stringify({ event: 'export', format: 'xml', xml: EXPORTED_XML }),
        }),
      );
    });
    const secondPut = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(secondPut.xml).toBe(EXPORTED_XML);
    expect(secondPut.expectedVersion).toBe('v2');

    // Rename inline uses PATCH with expectedVersion v3 and updates heading.
    const renameBtn = container.querySelector(
      'button[aria-label="Rename diagram"]',
    ) as HTMLButtonElement;
    await act(async () => {
      renameBtn.click();
    });
    const input = container.querySelector('input[aria-label="Diagram title"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'Renamed Title');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = input.closest('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const patchBody = JSON.parse(String(fetchMock.mock.calls[2][1]?.body));
    expect(fetchMock.mock.calls[2][1]?.method).toBe('PATCH');
    expect(patchBody).toEqual({ title: 'Renamed Title', expectedVersion: 'v3' });
    expect(container.querySelector('h1')?.textContent).toBe('Renamed Title');
  });

  it('preserves asset kind when renaming in the folder browser even if PATCH omits kind', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/pageforge/folders') {
        return new Response(JSON.stringify({ folders: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.startsWith('/api/pageforge/assets?')) {
        return new Response(
          JSON.stringify({
            assets: [
              {
                id: 'diag-1',
                kind: 'diagrams',
                title: 'Imported Diagram',
                folderId: 'root',
                currentRevId: 'r1',
                updatedAt: '2026-12-28T19:00:00Z',
                updatedBy: 'alice@example.com',
                url: '/pageforge/diagrams/diag-1',
                version: 'v1',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            diagram: {
              id: 'diag-1',
              title: body.title,
              folderId: 'root',
              currentRevId: 'r1',
              updatedAt: '2026-12-28T20:02:00Z',
              updatedBy: 'alice@example.com',
              url: '/pageforge/diagrams/diag-1',
            },
            version: 'v2',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(<PageForgeFolderBrowser canWrite={true} />);
    });

    const renameBtn = container.querySelector(
      'button[aria-label="Rename Imported Diagram"]',
    ) as HTMLButtonElement;
    await act(async () => {
      renameBtn.click();
    });
    const input = container.querySelector(
      'input[aria-label="New title for Imported Diagram"]',
    ) as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'Renamed Diagram');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = input.closest('form') as HTMLFormElement;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    const patchCall = fetchMock.mock.calls.find((c) => c[1]?.method === 'PATCH');
    expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
      title: 'Renamed Diagram',
      expectedVersion: 'v1',
    });
    const badges = [...container.querySelectorAll('span')].map((s) => s.textContent?.trim());
    expect(container.textContent).toContain('Renamed Diagram');
    expect(badges).toContain('draw.io');
    expect(badges).not.toContain('Mermaid');
    const dlLink = [...container.querySelectorAll('a')].find((a) =>
      a.textContent?.includes('Download'),
    );
    expect(dlLink?.getAttribute('href')).toContain('/api/pageforge/diagrams/diag-1/');
  });
});
