import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../auth', () => ({ auth: vi.fn() }));

import { getServiceUrls } from '../modules';
import { buildNavItems } from '../nav';
import { CSRF_HEADER, checkContentLength, checkTenantUser, verifyCsrf } from '../pageforge/authz';
import { extractExportedXml, parseBridgeMessage, resolveEditorConfig } from '../pageforge/editor';

describe('PageForge 2.0 nav-leak prevention, authz, CSRF, and N4/N5 bridge', () => {
  it('never leaks PULSE_DRAWIO_EDITOR_URL as a nav link-out when flag is false or true', () => {
    for (const flag of ['false', 'true']) {
      const env = {
        PULSE_DRAWIO_EDITOR_URL: 'https://drawio.example.com',
        FEATURE_PAGEFORGE: flag,
        BOARDS_URL: 'https://boards.example.com',
      };
      const urls = getServiceUrls(env);
      expect(urls['pulse-drawio-editor']).toBeUndefined();
      expect(Object.keys(urls)).toEqual(['boards']);
      const items = buildNavItems({
        mode: 'spoke',
        features: { dashboards: false, pageforge: flag === 'true' },
        modules: [],
        serviceUrls: urls,
      });
      expect(items.some((i) => /drawio/i.test(i.label) || /drawio/i.test(i.href))).toBe(false);
    }
  });

  it('enforces Decision 3: real tenant users may write; unauth and read-only operators refused', () => {
    expect(() => checkTenantUser(undefined, { write: false })).toThrow(/Sign in/i);
    expect(() =>
      checkTenantUser(
        { id: 'op-1', email: 'op@example.com', roles: ['pulse-viewer'], operator: true },
        { write: true },
      ),
    ).toThrow(/Read-only/i);
    expect(() =>
      checkTenantUser(
        { id: 'pv-1', email: 'pv@example.com', roles: ['pulse-viewer'], viewerOnly: true },
        { write: true },
      ),
    ).toThrow(/Read-only/i);
    expect(
      checkTenantUser(
        { id: 'u-1', email: 'alice@example.com', roles: ['pulse-viewer'] },
        { write: true },
      ).label,
    ).toBe('alice@example.com');
  });

  it('enforces CSRF header, same-origin check, and pre-body Content-Length cap', () => {
    const noHeader = new Request('https://pulse.example.com/api/pageforge/diagrams', {
      method: 'POST',
      headers: { origin: 'https://pulse.example.com' },
    });
    expect(() => verifyCsrf(noHeader, 'https://pulse.example.com')).toThrow(/csrf/i);

    const crossOrigin = new Request('https://pulse.example.com/api/pageforge/diagrams', {
      method: 'POST',
      headers: { [CSRF_HEADER]: '1', origin: 'https://evil.example.com' },
    });
    expect(() => verifyCsrf(crossOrigin, 'https://pulse.example.com')).toThrow(/Cross-origin/i);

    const ok = new Request('https://pulse.example.com/api/pageforge/diagrams', {
      method: 'POST',
      headers: { [CSRF_HEADER]: '1', origin: 'https://pulse.example.com' },
    });
    expect(() => verifyCsrf(ok, 'https://pulse.example.com')).not.toThrow();

    const big = new Request('https://pulse.example.com/api/pageforge/diagrams', {
      method: 'POST',
      headers: { 'content-length': '5000000' },
    });
    expect(() => checkContentLength(big, 2 * 1024 * 1024)).toThrow(/exceeds/i);
  });

  it('refuses unset, insecure, or same-origin draw.io editor URLs', () => {
    expect(resolveEditorConfig('', 'https://pulse.example.com').configured).toBe(false);
    expect(
      resolveEditorConfig('http://drawio.example.com', 'https://pulse.example.com').configured,
    ).toBe(false);
    expect(
      resolveEditorConfig('https://pulse.example.com', 'https://pulse.example.com').configured,
    ).toBe(false);
    const valid = resolveEditorConfig('https://drawio.example.com', 'https://pulse.example.com');
    expect(valid.configured).toBe(true);
    expect(valid.editorOrigin).toBe('https://drawio.example.com');
    expect(valid.iframeUrl).toContain('offline=1');
    expect(valid.iframeUrl).toContain('stealth=1');
  });

  it('validates postMessage origin, source window, and diagramId strictly', () => {
    const win = { id: 'iframe-1' };
    const otherWin = { id: 'iframe-2' };
    expect(
      parseBridgeMessage(
        {
          origin: 'https://evil.example.com',
          source: win,
          data: JSON.stringify({ event: 'save', xml: '<mxfile/>' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      ),
    ).toBeNull();
    expect(
      parseBridgeMessage(
        {
          origin: 'https://drawio.example.com',
          source: otherWin,
          data: JSON.stringify({ event: 'save', xml: '<mxfile/>' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      ),
    ).toBeNull();
    expect(
      parseBridgeMessage(
        {
          origin: 'https://drawio.example.com',
          source: win,
          data: JSON.stringify({ event: 'save', xml: '<mxfile/>', diagramId: 'diag-2' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      ),
    ).toBeNull();
    expect(
      parseBridgeMessage(
        {
          origin: 'https://drawio.example.com',
          source: win,
          data: JSON.stringify({ event: 'save', xml: '<mxfile/>', diagramId: 'diag-1' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      )?.event,
    ).toBe('save');
    expect(
      parseBridgeMessage(
        {
          origin: 'https://drawio.example.com',
          source: win,
          data: JSON.stringify({ event: 'init' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      )?.event,
    ).toBe('init');
    expect(
      parseBridgeMessage(
        {
          origin: 'https://drawio.example.com',
          source: win,
          data: JSON.stringify({ event: 'load' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      )?.event,
    ).toBe('load');
    expect(
      parseBridgeMessage(
        {
          origin: 'https://drawio.example.com',
          source: win,
          data: JSON.stringify({ event: 'export', format: 'xml', xml: '<mxfile/>' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      ),
    ).toEqual({ event: 'export', format: 'xml', xml: '<mxfile/>' });
    expect(
      parseBridgeMessage(
        {
          origin: 'https://evil.example.com',
          source: win,
          data: JSON.stringify({ event: 'load' }),
        },
        'https://drawio.example.com',
        win,
        'diag-1',
      ),
    ).toBeNull();
  });

  it('extracts XML from either xml or data bridge fields', () => {
    expect(extractExportedXml({ event: 'export', format: 'xml', data: '<mxfile/>' })).toBe(
      '<mxfile/>',
    );
    expect(extractExportedXml({ event: 'export', format: 'xml', xml: '<mxGraphModel/>' })).toBe(
      '<mxGraphModel/>',
    );
    expect(extractExportedXml({ event: 'export', format: 'xml', xml: '   ', data: '' })).toBeNull();
  });

  it('compresses drawio-editor assets and exposes editor readiness for pulse-render', () => {
    const nginxPath = fileURLToPath(
      new URL('../../../drawio-editor/nginx.conf.template', import.meta.url),
    );
    const nginx = readFileSync(nginxPath, 'utf8');
    expect(nginx).toMatch(/^\s*gzip\s+on;/m);
    expect(nginx).toMatch(/^\s*gzip_proxied\s+any;/m);
    expect(nginx).toMatch(/^\s*gzip_vary\s+on;/m);
    expect(nginx).toMatch(/application\/javascript/);
    expect(nginx).toMatch(/text\/css/);
    expect(nginx).toMatch(/text\/xml/);
    expect(nginx).toMatch(/application\/xml/);

    const clientPath = fileURLToPath(
      new URL('../../components/pageforge/drawio-editor-client.tsx', import.meta.url),
    );
    const client = readFileSync(clientPath, 'utf8');
    expect(client).toContain('data-pageforge-drawio-ready=');
    expect(client).toContain("msg.event === 'load'");
    expect(client).toContain('setEditorReady(true)');
    expect(client).toMatch(/attempts\s*>=\s*60/);
  });
});
